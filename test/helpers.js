import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ethers } from "ethers";
import { ROOT, loadConfig } from "../src/config.js";
import { connect, loadArtifact } from "../src/chain.js";
import { deploy } from "../scripts/deploy.js";

const HARDHAT = path.join(ROOT, "node_modules/hardhat/dist/src/cli.js");

export const quietLogger = { info() {}, error() {} };

export function recordingLogger() {
  const lines = [];
  return { lines, info: (m) => lines.push(m), error: (m) => lines.push(m) };
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export function spawnNode(script, args = [], env = {}) {
  const child = spawn(process.execPath, [script, ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.output = "";
  child.stdout.on("data", (d) => (child.output += d));
  child.stderr.on("data", (d) => (child.output += d));
  child.stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill();
    await exited;
  };
  return child;
}

export async function waitFor(condition, { timeoutMs = 30_000, intervalMs = 100, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition().catch(() => false)) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(intervalMs);
  }
}

/** Two throw-away Hardhat nodes with a linked deployment and an isolated state dir. */
export async function startEnvironment(extraEnv = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-"));
  const ports = { A: await freePort(), B: await freePort() };
  const nodes = [
    spawnNode(HARDHAT, ["node", "--port", String(ports.A), "--chain-id", "1337"]),
    spawnNode(HARDHAT, ["node", "--port", String(ports.B), "--chain-id", "1338"]),
  ];
  const env = {
    RPC_URL_A: `http://127.0.0.1:${ports.A}`,
    RPC_URL_B: `http://127.0.0.1:${ports.B}`,
    DEPLOYMENTS_FILE: path.join(directory, "deployments.json"),
    STATE_DIR: path.join(directory, "state"),
    POLL_MS: "100",
    ...extraEnv,
  };
  const chains = {};
  const stop = async () => {
    Object.values(chains).forEach((c) => c.provider.destroy());
    await Promise.all(nodes.map((n) => n.stop()));
    fs.rmSync(directory, { recursive: true, force: true });
  };

  try {
    const config = loadConfig(env);
    for (const key of ["A", "B"]) {
      await waitFor(async () => Boolean(await rawRpc(config.chains[key].rpcUrl, "eth_chainId")), {
        label: `node ${key}`,
        timeoutMs: 60_000,
      });
    }
    const deployments = await deploy(config, quietLogger);
    const { abi } = loadArtifact();
    for (const key of ["A", "B"]) {
      const { provider } = await connect(config.chains[key].rpcUrl);
      const accounts = await provider.send("eth_accounts", []);
      // #0 is the owner, #1 the relayer; users start at #2.
      const owner = await provider.getSigner(accounts[0]);
      const relayer = await provider.getSigner(accounts[1]);
      const users = await Promise.all(accounts.slice(2, 12).map((a) => provider.getSigner(a)));
      const bridge = new ethers.Contract(deployments[key].address, abi, provider);
      chains[key] = { provider, bridge, owner, relayer, users, ...deployments[key] };
    }
    return { env, config, deployments, chains, directory, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function rawRpc(url, method) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }),
  });
  return (await response.json()).result;
}

export async function send(chain, text, user = 0) {
  const payload = typeof text === "string" ? ethers.toUtf8Bytes(text) : text;
  const tx = await chain.bridge.connect(chain.users[user]).sendMessage(payload);
  return tx.wait();
}

/** Submits `count` messages into a single source block. */
export async function burst(chain, count, text = (i) => `m${i}`) {
  const { provider, users, bridge } = chain;
  await provider.send("evm_setAutomine", [false]);
  const nonces = await Promise.all(users.map((u) => u.getNonce("pending")));
  for (let i = 0; i < count; i++) {
    const j = i % users.length;
    await bridge.connect(users[j]).sendMessage(ethers.toUtf8Bytes(text(i)), { nonce: nonces[j]++, gasLimit: 200_000 });
  }
  await provider.send("evm_mine", []);
  await provider.send("evm_setAutomine", [true]);
}

export const received = (chain) => chain.bridge.queryFilter("MessageReceived", 0, "latest");

export async function drain(lane) {
  let total = 0;
  for (;;) {
    const { delivered, behind } = await lane.tick();
    total += delivered;
    if (!behind) return total;
  }
}
