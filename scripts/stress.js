// End-to-end stress test: real relayer process, two local nodes.
// Usage: npm run stress            (STRESS_LARGE=5000 npm run stress to go bigger)
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ethers } from "ethers";
import { ROOT } from "../src/config.js";
import { burst, received, send, spawnNode, startEnvironment, waitFor } from "../test/helpers.js";

const RELAYER = path.join(ROOT, "src/relayer/main.js");
const BLOCK_MS = 1000;
const LARGE = Number(process.env.STRESS_LARGE || 2000);

async function startRelayer(env) {
  const child = spawnNode(RELAYER, [], env.env);
  await waitFor(async () => child.output.includes("listening"), { label: "relayer start" });
  return child;
}

async function intervalMining(env) {
  for (const chain of Object.values(env.chains)) {
    await chain.provider.send("evm_setAutomine", [false]);
    await chain.provider.send("evm_setIntervalMining", [BLOCK_MS]);
  }
}

async function blockTimes(chain, events) {
  const cache = new Map();
  const times = new Map();
  for (const event of events) {
    if (!cache.has(event.blockNumber)) cache.set(event.blockNumber, (await chain.provider.getBlock(event.blockNumber)).timestamp);
    times.set(event.args.nonce, cache.get(event.blockNumber));
  }
  return times;
}

const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];

/** Waits until `expected` messages arrived (or progress stalls) and verifies exactly-once. */
async function measure(env, expected, startedAt, extra = () => ({})) {
  let events = [];
  let lastChange = Date.now();
  while (events.length < expected && Date.now() - lastChange < 20_000) {
    const now = await received(env.chains.B);
    if (now.length !== events.length) lastChange = Date.now();
    events = now;
    await delay(200);
  }
  const ms = lastChange - startedAt;
  // End-to-end latency: source block timestamp -> target block timestamp, per message.
  const sentAt = await blockTimes(env.chains.A, await env.chains.A.bridge.queryFilter("MessageSent", 0, "latest"));
  const gotAt = await blockTimes(env.chains.B, events);
  const latency = [...gotAt].map(([nonce, time]) => time - sentAt.get(nonce)).sort((a, b) => a - b);
  const transactions = [...new Set(events.map((e) => e.transactionHash))];
  let gas = 0n;
  for (const hash of transactions) gas += (await env.chains.B.provider.getTransactionReceipt(hash)).gasUsed;
  return {
    sent: expected,
    delivered: events.length,
    lost: expected - events.length,
    duplicates: events.length - new Set(events.map((e) => e.args.nonce)).size,
    seconds: +(ms / 1000).toFixed(1),
    msgPerSec: +(events.length / (ms / 1000)).toFixed(1),
    relayTxs: transactions.length,
    gasPerMsg: events.length ? Number(gas / BigInt(events.length)) : 0,
    ...extra(latency),
  };
}

async function scenario(name, body) {
  const env = await startEnvironment({ POLL_MS: "500" });
  const processes = [];
  try {
    const result = await body(env, async () => {
      const child = await startRelayer(env);
      processes.push(child);
      return child;
    });
    console.log(name.padEnd(30), JSON.stringify(result));
    return result.lost === 0 && result.duplicates === 0;
  } finally {
    await Promise.all(processes.map((p) => p.stop()));
    await env.stop();
  }
}

const results = [];

results.push(await scenario("sequential-50 automine", async (env, relayer) => {
  await relayer();
  const startedAt = Date.now();
  for (let i = 0; i < 50; i++) await send(env.chains.A, `s${i}`);
  return measure(env, 50, startedAt);
}));

for (const count of [100, 500, LARGE]) {
  results.push(await scenario(`burst-${count} 1s-blocks`, async (env, relayer) => {
    await burst(env.chains.A, count);
    await intervalMining(env);
    const startedAt = Date.now();
    await relayer();
    return measure(env, count, startedAt);
  }));
}

results.push(await scenario("sustained load 20s", async (env, relayer) => {
  await relayer();
  await intervalMining(env);
  const { bridge, users } = env.chains.A;
  const nonces = await Promise.all(users.map((u) => u.getNonce("pending")));
  const startedAt = Date.now();
  let total = 0;
  // One concurrent sender per account, so the load generator is not the bottleneck.
  await Promise.all(users.map(async (user, j) => {
    while (Date.now() - startedAt < 20_000) {
      await bridge.connect(user).sendMessage(ethers.toUtf8Bytes(`u${j}`), { nonce: nonces[j]++, gasLimit: 200_000 });
      total++;
    }
  }));
  const offeredPerSec = +(total / ((Date.now() - startedAt) / 1000)).toFixed(1);
  return measure(env, total, startedAt, (latency) => ({
    offeredPerSec,
    latencyP50s: percentile(latency, 0.5),
    latencyP99s: percentile(latency, 0.99),
  }));
}));

results.push(await scenario("relayer killed mid-backlog", async (env, relayer) => {
  await burst(env.chains.A, 1000);
  await intervalMining(env);
  const startedAt = Date.now();
  const first = await relayer();
  await waitFor(async () => (await received(env.chains.B)).length > 0, { label: "first batch" });
  await first.stop();
  const atKill = (await received(env.chains.B)).length;
  await relayer();
  return { deliveredAtKill: atKill, ...(await measure(env, 1000, startedAt)) };
}));

const passed = results.every(Boolean);
console.log(passed ? "\nPASS: every message delivered exactly once" : "\nFAIL: loss or duplication detected");
process.exitCode = passed ? 0 : 1;
