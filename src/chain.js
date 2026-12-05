import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
import { ROOT } from "./config.js";

export function loadArtifact() {
  const file = path.join(ROOT, "artifacts/contracts/MessageBridge.sol/MessageBridge.json");
  if (!fs.existsSync(file)) {
    throw new Error(`${file} not found. Run "npm run compile" first.`);
  }
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export async function connect(rpcUrl, { timeoutMs = 15_000 } = {}) {
  const request = new ethers.FetchRequest(rpcUrl);
  request.timeout = timeoutMs;

  const probe = new ethers.JsonRpcProvider(request, undefined, { staticNetwork: ethers.Network.from(1) });
  let chainId;
  try {
    chainId = Number(await probe.send("eth_chainId", []));
  } finally {
    probe.destroy();
  }

  // cacheTimeout -1: stale cached nonces / block numbers cause failed submissions.
  const network = ethers.Network.from(chainId);
  const provider = new ethers.JsonRpcProvider(request, network, { staticNetwork: network, cacheTimeout: -1 });
  provider.pollingInterval = 100;
  return { provider, chainId };
}
