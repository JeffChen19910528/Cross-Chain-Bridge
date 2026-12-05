import { setTimeout as delay } from "node:timers/promises";
import { ethers } from "ethers";
import { errorText, sanitize } from "../log.js";

const MAX_BACKOFF_MS = 30_000;

/**
 * Greedy, order-preserving split of messages into a batch limited by count and
 * payload bytes. Returns the end index (exclusive). Each message is visited once,
 * so chunking a whole backlog is O(n).
 */
export function batchEnd(messages, start, maxCount, maxBytes) {
  let bytes = 0;
  let end = start;
  while (end < messages.length && end - start < maxCount) {
    bytes += ethers.dataLength(messages[end].payload);
    if (bytes > maxBytes && end > start) break;
    end++;
  }
  return end;
}

/**
 * One direction of the bridge: pulls MessageSent logs from `source` by block range
 * and delivers them to `target` in batches.
 *
 * Guarantees at-least-once submission; the target contract turns that into
 * exactly-once processing. The checkpoint only advances after every message in the
 * range is confirmed on the target.
 */
export class Lane {
  constructor({ name, source, target, signer, store, options, logger, logMessages = false }) {
    this.name = name;
    this.source = source; // { provider, bridge, deployBlock, confirmations }
    this.target = target; // { provider, bridge (connected to signer), confirmations }
    this.signer = signer;
    this.store = store;
    this.options = options;
    this.logger = logger;
    this.logMessages = logMessages;
    this.range = options.blockRange;
    this.batchSize = options.batchSize;
    this.lastSubmission = null;
  }

  /** Latest checkpoint still on the canonical chain, rewinding past any that are not. */
  async resumeBlock() {
    const history = this.store.load();
    let index = history.length - 1;
    while (index >= 0) {
      const block = await this.source.provider.getBlock(history[index].block);
      if (block?.hash === history[index].hash) break;
      index--;
    }
    if (index < history.length - 1) {
      this.logger.error(`[${this.name}] source chain history changed (reorg or node reset); rescanning`);
      this.store.replace(history.slice(0, index + 1));
    }
    return index >= 0 ? history[index].block : this.source.deployBlock - 1;
  }

  /** Processes at most one block range. `behind` means more confirmed blocks are waiting. */
  async tick(signal) {
    const from = (await this.resumeBlock()) + 1;
    const safeHead = (await this.source.provider.getBlockNumber()) - this.source.confirmations;
    if (safeHead < from) return { delivered: 0, behind: false };

    const to = Math.min(safeHead, from + this.range - 1);
    const anchor = await this.source.provider.getBlock(to);
    const messages = await this.fetchMessages(from, to);
    if ((await this.source.provider.getBlock(to))?.hash !== anchor.hash) {
      throw new Error(`block ${to} changed while scanning`);
    }

    const delivered = await this.deliver(messages, signal);
    this.store.push({ block: to, hash: anchor.hash });
    return { delivered, behind: to < safeHead };
  }

  async fetchMessages(from, to) {
    try {
      const logs = await this.source.bridge.queryFilter("MessageSent", from, to);
      this.range = Math.min(this.options.blockRange, this.range * 2);
      return logs.map((log) => ({ nonce: log.args.nonce, sender: log.args.sender, payload: log.args.payload }));
    } catch (error) {
      // Many RPC providers cap the size of a log query.
      this.range = Math.max(1, this.range >> 1);
      throw error;
    }
  }

  /**
   * Splits the backlog into batches and keeps up to `pipeline` of them in flight,
   * so throughput is not limited to one batch per target block.
   */
  async deliver(messages, signal) {
    let delivered = 0;
    for (let start = 0; start < messages.length; ) {
      signal?.throwIfAborted();
      const window = [];
      let largest = 1;
      try {
        while (window.length < this.options.pipeline && start < messages.length) {
          const end = batchEnd(messages, start, this.batchSize, this.options.batchBytes);
          const chunk = messages.slice(start, end);
          largest = Math.max(largest, chunk.length);
          const pending = await this.unprocessed(chunk);
          if (pending.length > 0) window.push(pending);
          start = end;
        }
        if (window.length > 0) await this.submit(window);
      } catch (error) {
        // Shrink in case a batch itself is the problem (e.g. gas limit).
        this.batchSize = Math.max(1, largest >> 1);
        throw error;
      }
      this.batchSize = Math.min(this.options.batchSize, this.batchSize * 2);
      delivered += window.reduce((sum, batch) => sum + batch.length, 0);
    }
    return delivered;
  }

  /** One eth_call for the whole chunk, evaluated at the target's confirmed depth. */
  async unprocessed(chunk) {
    const overrides = {};
    if (this.target.confirmations > 1) {
      overrides.blockTag = (await this.target.provider.getBlockNumber()) - this.target.confirmations + 1;
    }
    const status = await this.target.bridge.processedStatus(chunk.map((m) => m.nonce), overrides);
    return chunk.filter((_, i) => !status[i]);
  }

  /** Sends the batches with consecutive nonces, then waits for all of them to confirm. */
  async submit(batches) {
    const firstNonce = await this.signer.getNonce("latest");
    const fees = await this.fees(firstNonce);
    const sent = [];
    for (const [offset, batch] of batches.entries()) {
      const nonce = firstNonce + offset;
      const estimate = await this.target.bridge.receiveMessages.estimateGas(batch);
      const tx = await this.target.bridge.receiveMessages(batch, { nonce, ...fees, gasLimit: (estimate * 12n) / 10n });
      this.lastSubmission = { highestNonce: Math.max(nonce, this.lastSubmission?.highestNonce ?? 0), fees };
      sent.push({ tx, batch });
    }

    const outcomes = await Promise.allSettled(
      sent.map(({ tx }) => tx.wait(Math.max(1, this.target.confirmations), this.options.txTimeoutMs)),
    );
    const failure = outcomes.find((outcome) => outcome.status === "rejected");
    if (failure) throw failure.reason;

    for (const { tx, batch } of sent) this.report(tx, batch);
  }

  report(tx, batch) {
    const first = batch[0].nonce;
    const last = batch[batch.length - 1].nonce;
    this.logger.info(`[${this.name}] delivered ${batch.length} message(s), nonce ${first}..${last}, tx ${tx.hash}`);
    if (this.logMessages) {
      for (const m of batch) {
        this.logger.info(`[${this.name}]   #${m.nonce} from ${m.sender}: ${sanitize(decodePayload(m.payload))}`);
      }
    }
  }

  /** Current network fees, bumped by 25% if we are replacing a stuck transaction. */
  async fees(nonce) {
    const data = await this.target.provider.getFeeData();
    const fees =
      data.maxFeePerGas != null
        ? { maxFeePerGas: data.maxFeePerGas, maxPriorityFeePerGas: data.maxPriorityFeePerGas ?? 0n }
        : { gasPrice: data.gasPrice };
    if (this.lastSubmission && nonce <= this.lastSubmission.highestNonce) {
      for (const [field, previous] of Object.entries(this.lastSubmission.fees)) {
        const bumped = (previous * 125n) / 100n + 1n;
        if (fees[field] == null || fees[field] < bumped) fees[field] = bumped;
      }
    }
    return fees;
  }

  /** Poll until aborted. Any failure retries the same range with exponential backoff. */
  async run(signal) {
    let failures = 0;
    while (!signal.aborted) {
      let wait = 0;
      try {
        const { behind } = await this.tick(signal);
        failures = 0;
        if (!behind) wait = this.options.pollMs;
      } catch (error) {
        if (signal.aborted) break;
        failures++;
        wait = Math.min(MAX_BACKOFF_MS, this.options.pollMs * 2 ** Math.min(failures, 16));
        this.logger.error(`[${this.name}] attempt ${failures} failed, retrying in ${wait}ms: ${errorText(error)}`);
      }
      if (wait > 0) await delay(wait, undefined, { signal }).catch(() => {});
    }
  }
}

function decodePayload(payload) {
  try {
    return ethers.toUtf8String(payload);
  } catch {
    return payload; // arbitrary bytes are valid messages; show them as hex
  }
}
