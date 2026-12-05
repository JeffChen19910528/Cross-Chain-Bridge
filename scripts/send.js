// Usage: npm run send -- <A|B> [message]
import "dotenv/config";
import { ethers } from "ethers";
import { DEV_OWNER_KEY, loadConfig, loadDeployments, resolveKey } from "../src/config.js";
import { connect, loadArtifact } from "../src/chain.js";
import { errorText } from "../src/log.js";

async function main() {
  const [from = "A", text] = process.argv.slice(2);
  const key = from.toUpperCase();
  const config = loadConfig();
  const chain = config.chains[key];
  if (!chain) throw new Error('Source chain must be "A" or "B"');

  const deployment = loadDeployments(config.deploymentsFile)[key];
  const { provider, chainId } = await connect(chain.rpcUrl);
  if (chainId !== deployment.chainId) throw new Error(`Unexpected chain id ${chainId}`);

  const privateKey = resolveKey(config.ownerKey, DEV_OWNER_KEY, [{ ...chain, chainId }], "OWNER_PRIVATE_KEY");
  const bridge = new ethers.Contract(deployment.address, loadArtifact().abi, new ethers.Wallet(privateKey, provider));

  const message = text ?? `Hello from ${chain.name}! (timestamp: ${Date.now()})`;
  const tx = await bridge.sendMessage(ethers.toUtf8Bytes(message), { value: await bridge.fee() });
  console.log("Transaction hash:", tx.hash);
  await tx.wait();
  console.log("Message sent successfully. Check your relayer!");
  provider.destroy();
}

main().catch((error) => {
  console.error(errorText(error));
  process.exitCode = 1;
});
