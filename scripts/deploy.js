import "dotenv/config";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { ethers } from "ethers";
import { DEV_OWNER_KEY, DEV_RELAYER_KEY, loadConfig, resolveKey } from "../src/config.js";
import { connect, loadArtifact } from "../src/chain.js";
import { consoleLogger, errorText } from "../src/log.js";

/** Deploys a bridge on each chain, links the two, and writes the deployments file. */
export async function deploy(config, logger = consoleLogger) {
  const artifact = loadArtifact();

  const sides = {};
  for (const key of ["A", "B"]) {
    sides[key] = { ...config.chains[key], ...(await connect(config.chains[key].rpcUrl)) };
  }
  const { A, B } = sides;
  if (A.chainId === B.chainId) throw new Error("Both RPC endpoints report the same chain id");

  const chains = [A, B];
  const ownerKey = resolveKey(config.ownerKey, DEV_OWNER_KEY, chains, "OWNER_PRIVATE_KEY");
  const relayerAddress = config.relayerAddress
    ? ethers.getAddress(config.relayerAddress)
    : new ethers.Wallet(resolveKey(config.relayerKey, DEV_RELAYER_KEY, chains, "RELAYER_PRIVATE_KEY")).address;

  const result = {};
  try {
    for (const side of chains) {
      side.owner = new ethers.NonceManager(new ethers.Wallet(ownerKey, side.provider));
      const ownerAddress = await side.owner.getAddress();
      if (ownerAddress === relayerAddress) {
        logger.info(`WARNING ${side.name}: owner and relayer share one key; use separate keys in production`);
      }
      const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, side.owner);
      side.bridge = await factory.deploy(ownerAddress, relayerAddress);
      const receipt = await side.bridge.deploymentTransaction().wait();
      side.address = await side.bridge.getAddress();
      side.deployBlock = receipt.blockNumber;
      logger.info(`${side.name}: bridge deployed to ${side.address}`);
    }

    for (const [local, remote] of [[A, B], [B, A]]) {
      await (await local.bridge.linkRemote(remote.chainId, remote.address)).wait();
      logger.info(`${local.name}: linked to ${remote.name}`);
    }

    for (const [key, side] of Object.entries(sides)) {
      result[key] = { chainId: side.chainId, address: side.address, deployBlock: side.deployBlock };
    }
  } finally {
    chains.forEach((side) => side.provider.destroy());
  }

  fs.writeFileSync(config.deploymentsFile, JSON.stringify(result, null, 2));
  logger.info(`Addresses saved to ${config.deploymentsFile}`);
  return result;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  deploy(loadConfig()).catch((error) => {
    consoleLogger.error(errorText(error));
    process.exitCode = 1;
  });
}
