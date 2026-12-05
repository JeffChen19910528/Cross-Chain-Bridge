import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const LOCAL_CHAIN_IDS = new Set([1337, 1338, 31337]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

// Hardhat's publicly known test accounts #0 and #1. They are only ever used
// when every configured chain is a loopback Hardhat node (see resolveKey).
export const DEV_OWNER_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
export const DEV_RELAYER_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

function integer(env, name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function loadConfig(env = process.env) {
  return {
    chains: {
      A: { name: "Chain A", rpcUrl: env.RPC_URL_A || "http://127.0.0.1:8545" },
      B: { name: "Chain B", rpcUrl: env.RPC_URL_B || "http://127.0.0.1:8546" },
    },
    deploymentsFile: path.resolve(ROOT, env.DEPLOYMENTS_FILE || "deployments.json"),
    stateDir: path.resolve(ROOT, env.STATE_DIR || ".relayer-state"),
    ownerKey: env.OWNER_PRIVATE_KEY || undefined,
    relayerKey: env.RELAYER_PRIVATE_KEY || undefined,
    relayerAddress: env.RELAYER_ADDRESS || undefined,
    logMessages: env.LOG_MESSAGES === "true",
    relayer: {
      // undefined = decide per chain: 0 on local nodes, 12 elsewhere.
      confirmations: integer(env, "CONFIRMATIONS", undefined, 0, 10_000),
      pollMs: integer(env, "POLL_MS", 500, 50, 600_000),
      batchSize: integer(env, "BATCH_SIZE", 100, 1, 256),
      batchBytes: integer(env, "BATCH_BYTES", 32_768, 4096, 131_072),
      pipeline: integer(env, "PIPELINE", 4, 1, 16),
      blockRange: integer(env, "BLOCK_RANGE", 1000, 1, 100_000),
      txTimeoutMs: integer(env, "TX_TIMEOUT_MS", 60_000, 1000, 3_600_000),
    },
  };
}

export function isLocalChain({ rpcUrl, chainId }) {
  return LOCAL_CHAIN_IDS.has(Number(chainId)) && LOOPBACK_HOSTS.has(new URL(rpcUrl).hostname);
}

/** Returns the configured key, or the public dev key only if every chain is local. */
export function resolveKey(configured, devKey, chains, variableName) {
  if (configured) {
    if (!/^(0x)?[0-9a-fA-F]{64}$/.test(configured)) {
      // Deliberately does not echo the value.
      throw new Error(`${variableName} is not a 32-byte hex private key`);
    }
    return configured.startsWith("0x") ? configured : `0x${configured}`;
  }
  if (chains.every(isLocalChain)) return devKey;
  throw new Error(`${variableName} must be set: public Hardhat keys are only allowed on local nodes`);
}

export function loadDeployments(file) {
  if (!fs.existsSync(file)) {
    throw new Error(`${file} not found. Run "npm run deploy" first.`);
  }
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
