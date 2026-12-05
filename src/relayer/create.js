import { ethers } from "ethers";
import { DEV_RELAYER_KEY, isLocalChain, loadDeployments, resolveKey } from "../config.js";
import { connect, loadArtifact } from "../chain.js";
import { CheckpointStore } from "./checkpoints.js";
import { Lane } from "./lane.js";

/** Connects both chains, verifies the deployment, and builds one Lane per direction. */
export async function createLanes(config, logger) {
  const deployments = loadDeployments(config.deploymentsFile);
  const { abi } = loadArtifact();

  const sides = {};
  for (const key of ["A", "B"]) {
    const chain = config.chains[key];
    const deployment = deployments[key];
    const { provider, chainId } = await connect(chain.rpcUrl);
    if (chainId !== deployment.chainId) {
      throw new Error(`${chain.name}: RPC reports chain id ${chainId}, deployment expects ${deployment.chainId}`);
    }
    if ((await provider.getCode(deployment.address)) === "0x") {
      throw new Error(`${chain.name}: no contract at ${deployment.address}. Run "npm run deploy" again.`);
    }
    const confirmations = config.relayer.confirmations ?? (isLocalChain({ ...chain, chainId }) ? 0 : 12);
    sides[key] = { ...chain, ...deployment, provider, chainId, confirmations };
  }

  const key = resolveKey(config.relayerKey, DEV_RELAYER_KEY, Object.values(sides), "RELAYER_PRIVATE_KEY");

  for (const side of Object.values(sides)) {
    side.signer = new ethers.Wallet(key, side.provider);
    side.bridge = new ethers.Contract(side.address, abi, side.signer);
  }

  const { A, B } = sides;
  for (const [local, remote] of [[A, B], [B, A]]) {
    const [linked, linkedChain, relayer] = await Promise.all([
      local.bridge.remoteBridge(),
      local.bridge.remoteChainId(),
      local.bridge.relayer(),
    ]);
    if (linked !== remote.address || Number(linkedChain) !== remote.chainId) {
      throw new Error(`${local.name}: bridge is not linked to the ${remote.name} deployment`);
    }
    if (relayer !== local.signer.address) {
      throw new Error(`${local.name}: ${local.signer.address} is not the authorised relayer`);
    }
  }

  const lanes = [[A, B], [B, A]].map(([source, target]) => {
    const identity = `${source.chainId}:${source.address}->${target.chainId}:${target.address}`;
    return new Lane({
      name: `${source.name} -> ${target.name}`,
      source,
      target,
      signer: target.signer,
      store: new CheckpointStore(config.stateDir, identity),
      options: config.relayer,
      logger,
      logMessages: config.logMessages,
    });
  });

  return { lanes, sides, close: () => Object.values(sides).forEach((side) => side.provider.destroy()) };
}
