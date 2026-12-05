// Integration and resilience tests for the relayer against two real local nodes.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
import { DEV_RELAYER_KEY, loadConfig, resolveKey } from "../src/config.js";
import { sanitize } from "../src/log.js";
import { createLanes } from "../src/relayer/create.js";
import { batchEnd } from "../src/relayer/lane.js";
import { burst, drain, received, recordingLogger, send, startEnvironment, waitFor } from "./helpers.js";

let env, A, B, relayers;
beforeEach(async () => {
  env = await startEnvironment({ LOG_MESSAGES: "true" });
  ({ A, B } = env.chains);
  relayers = [];
});
afterEach(async () => {
  relayers.forEach((r) => r.close());
  await env?.stop();
});

async function relayer(overrides = {}) {
  const logger = recordingLogger();
  const created = await createLanes(loadConfig({ ...env.env, ...overrides }), logger);
  relayers.push(created);
  return { ...created, logger, aToB: created.lanes[0], bToA: created.lanes[1] };
}

const texts = async (chain) => (await received(chain)).map((e) => ethers.toUtf8String(e.args.payload));

test("delivers in both directions and preserves sender and content", async () => {
  await send(A, "from A 跨鏈", 3);
  await send(B, "from B");
  const { aToB, bToA } = await relayer();
  assert.equal(await drain(aToB), 1);
  assert.equal(await drain(bToA), 1);
  assert.deepEqual(await texts(B), ["from A 跨鏈"]);
  assert.deepEqual(await texts(A), ["from B"]);
  const [sent] = await A.bridge.queryFilter("MessageSent", 0, "latest");
  const [got] = await received(B);
  assert.equal(got.args.messageId, sent.args.messageId);
  assert.equal(got.args.sender, A.users[3].address);
});

test("a one-block burst is batched into few transactions with nothing lost", async () => {
  await burst(A, 250);
  const { aToB } = await relayer({ PIPELINE: "4" });
  assert.equal(await drain(aToB), 250);
  const events = await received(B);
  assert.equal(events.length, 250);
  assert.equal(new Set(events.map((e) => e.transactionHash)).size, 3);
});

test("pipelined batches use consecutive nonces and can share one target block", async () => {
  await burst(A, 200);
  const { aToB } = await relayer({ BATCH_SIZE: "50" });
  await B.provider.send("evm_setAutomine", [false]);
  await B.provider.send("evm_setIntervalMining", [1000]);
  assert.equal(await drain(aToB), 200);
  const events = await received(B);
  assert.equal(events.length, 200);
  assert.equal(new Set(events.map((e) => e.transactionHash)).size, 4);
  assert.ok(new Set(events.map((e) => e.blockNumber)).size < 4);
});

test("messages sent while the relayer is down are recovered, without duplicates", async () => {
  await send(A, "one");
  const first = await relayer();
  await drain(first.aToB);
  await send(A, "two");
  await send(A, "three");
  const second = await relayer();
  assert.equal(await drain(second.aToB), 2);
  assert.deepEqual(await texts(B), ["one", "two", "three"]);
});

test("losing or corrupting the checkpoint never double-delivers", async () => {
  await send(A, "once");
  const first = await relayer();
  await drain(first.aToB);
  fs.writeFileSync(first.aToB.store.file, "{ corrupted");
  const second = await relayer();
  assert.equal(await drain(second.aToB), 0);
  fs.rmSync(env.env.STATE_DIR, { recursive: true, force: true });
  const third = await relayer();
  assert.equal(await drain(third.aToB), 0);
  assert.equal((await received(B)).length, 1);
});

test("a source reorg is detected and replacement blocks are rescanned", async () => {
  const { aToB } = await relayer();
  await send(A, "kept");
  await drain(aToB);
  const snapshot = await A.provider.send("evm_snapshot", []);
  await send(A, "orphaned");
  await drain(aToB);
  await A.provider.send("evm_revert", [snapshot]);
  await send(A, "dropped nonce reuse");
  await send(A, "after reorg");
  await drain(aToB);
  // Nonce 2 had already been consumed before the reorg (why public chains need confirmations).
  assert.deepEqual(await texts(B), ["kept", "orphaned", "after reorg"]);
});

test("confirmations delay delivery until the block is deep enough", async () => {
  await send(A, "wait for depth");
  const { aToB } = await relayer({ CONFIRMATIONS: "1" });
  assert.equal(await drain(aToB), 0);
  await A.provider.send("evm_mine", []);
  assert.equal(await drain(aToB), 1);
});

test("arbitrary non-UTF-8 payloads are delivered instead of silently dropped", async () => {
  await send(A, new Uint8Array([0xff, 0xfe, 0x80, 0xc0]));
  await send(A, "after");
  const { aToB } = await relayer();
  assert.equal(await drain(aToB), 2);
  assert.equal((await received(B))[0].args.payload, "0xfffe80c0");
});

test("hostile payloads cannot forge log lines or drive the terminal", async () => {
  await send(A, "x\u001b[2J\r\n FAKE delivered\u009b31m‮");
  const { aToB, logger } = await relayer();
  await drain(aToB);
  assert.ok(logger.lines.some((line) => line.includes("FAKE delivered")));
  for (const line of logger.lines) assert.doesNotMatch(line, /[\p{C}\p{Zl}\p{Zp}]/u);
});

test("the running loop survives a paused target and catches up afterwards", async () => {
  await (await B.bridge.connect(B.owner).pause()).wait();
  await send(A, "queued while paused");
  const { aToB, logger } = await relayer();
  const controller = new AbortController();
  const running = aToB.run(controller.signal);
  try {
    await waitFor(async () => logger.lines.some((l) => l.includes("failed")), { label: "a failed attempt" });
    await (await B.bridge.connect(B.owner).unpause()).wait();
    await waitFor(async () => (await received(B)).length === 1, { label: "delivery after unpause" });
  } finally {
    controller.abort();
    await running;
  }
});

test("a small block range still drains a long backlog", async () => {
  for (let i = 0; i < 7; i++) await send(A, `r${i}`);
  const { aToB } = await relayer({ BLOCK_RANGE: "2" });
  assert.equal(await drain(aToB), 7);
});

test("refuses to start with an unauthorised key or a stale deployment", async () => {
  await assert.rejects(relayer({ RELAYER_PRIVATE_KEY: ethers.Wallet.createRandom().privateKey }), /not the authorised relayer/);
  const stale = path.join(env.directory, "stale.json");
  fs.writeFileSync(stale, JSON.stringify({ ...env.deployments, A: { ...env.deployments.A, chainId: 1 } }));
  await assert.rejects(relayer({ DEPLOYMENTS_FILE: stale }), /chain id/);
});

test("public dev keys are refused outside local chains", () => {
  const local = { rpcUrl: "http://127.0.0.1:8545", chainId: 1337 };
  assert.equal(resolveKey(undefined, DEV_RELAYER_KEY, [local], "K"), DEV_RELAYER_KEY);
  for (const chain of [{ ...local, chainId: 1 }, { ...local, rpcUrl: "https://rpc.example.org" }]) {
    assert.throws(() => resolveKey(undefined, DEV_RELAYER_KEY, [local, chain], "K"), /must be set/);
  }
  assert.throws(
    () => resolveKey("not-a-key-secret", DEV_RELAYER_KEY, [local], "K"),
    (error) => !error.message.includes("secret"),
  );
});

test("batching helper honours both limits and always makes progress", () => {
  const messages = [10, 10, 10, 100, 10].map((n) => ({ payload: new Uint8Array(n) }));
  assert.equal(batchEnd(messages, 0, 2, 1000), 2);
  assert.equal(batchEnd(messages, 0, 10, 25), 2);
  assert.equal(batchEnd(messages, 3, 10, 25), 4);
  assert.equal(sanitize("a".repeat(500)).length, 203);
});
