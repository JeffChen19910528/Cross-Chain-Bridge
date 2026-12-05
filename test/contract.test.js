// Security tests for the contract: each case is an attack or misuse that must fail.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { loadArtifact } from "../src/chain.js";
import { burst, received, send, startEnvironment } from "./helpers.js";

let env, A, B;
before(async () => {
  env = await startEnvironment();
  ({ A, B } = env.chains);
});
after(() => env?.stop());

const inbound = (nonce, sender, text = "hello") => ({ nonce, sender, payload: ethers.toUtf8Bytes(text) });

async function rejects(promise, errorName) {
  await assert.rejects(promise, (error) => {
    const name = error.revert?.name ?? B.bridge.interface.parseError(error.data ?? "0x")?.name;
    assert.equal(name, errorName);
    return true;
  });
}

test("identical messages in the same block get distinct ids", async () => {
  await burst(A, 2, () => "pay 1");
  const events = await A.bridge.queryFilter("MessageSent", 0, "latest");
  assert.equal(events.length, 2);
  assert.notEqual(events[0].args.messageId, events[1].args.messageId);
});

test("only the relayer can deliver", async () => {
  const attacker = B.users[0];
  await rejects(B.bridge.connect(attacker).receiveMessages.staticCall([inbound(1, attacker.address)]), "NotRelayer");
  await rejects(B.bridge.connect(B.owner).receiveMessages.staticCall([inbound(1, attacker.address)]), "NotRelayer");
});

test("replayed and in-batch duplicate nonces are processed once", async () => {
  const bridge = B.bridge.connect(B.relayer);
  const message = inbound(5000, B.users[0].address);
  await (await bridge.receiveMessages([message, message])).wait();
  assert.equal(await bridge.receiveMessages.staticCall([message]), 0n);
  await (await bridge.receiveMessages([message, inbound(5001, B.users[0].address)])).wait();
  const nonces = (await received(B)).map((e) => e.args.nonce);
  assert.deepEqual(nonces, [5000n, 5001n]);
});

test("replay bitmap is exact across word boundaries", async () => {
  const bridge = B.bridge.connect(B.relayer);
  await (await bridge.receiveMessages([255, 256, 512].map((n) => inbound(n, B.users[0].address)))).wait();
  assert.deepEqual([...(await bridge.processedStatus([254, 255, 256, 257, 511, 512]))], [false, true, true, false, false, true]);
});

test("message id is bound to both chains and both bridges", async () => {
  const args = [1337n, A.address, 1338n, B.address, 1n, A.users[0].address, "0x01"];
  const base = await B.bridge.computeMessageId(...args);
  // Both bridges may share one address (same deployer on fresh chains), so use an unrelated one.
  const other = A.users[1].address;
  for (const [index, value] of [[0, 1n], [1, other], [2, 1n], [3, other], [4, 2n], [5, other], [6, "0x02"]]) {
    const changed = args.with(index, value);
    assert.notEqual(await B.bridge.computeMessageId(...changed), base, `argument ${index}`);
  }
});

test("oversized payloads and batches are rejected", async () => {
  await rejects(A.bridge.connect(A.users[0]).sendMessage.staticCall(new Uint8Array(4097)), "PayloadTooLarge");
  await send(A, new Uint8Array(4096));
  const relayer = B.bridge.connect(B.relayer);
  await rejects(relayer.receiveMessages.staticCall([]), "InvalidBatchSize");
  const many = Array.from({ length: 257 }, (_, i) => inbound(i + 1, B.users[0].address));
  await rejects(relayer.receiveMessages.staticCall(many), "InvalidBatchSize");
  await rejects(relayer.receiveMessages.staticCall([inbound(0, B.users[0].address)]), "InvalidNonce");
});

test("admin functions are owner-only and the remote cannot be re-pointed", async () => {
  const attacker = A.bridge.connect(A.users[0]);
  for (const call of [
    attacker.setRelayer.staticCall(A.users[0].address),
    attacker.setFee.staticCall(1),
    attacker.pause.staticCall(),
    attacker.withdrawFees.staticCall(A.users[0].address),
    attacker.linkRemote.staticCall(1, A.users[0].address),
  ]) {
    await rejects(call, "OwnableUnauthorizedAccount");
  }
  const owner = A.bridge.connect(A.owner);
  await rejects(owner.linkRemote.staticCall(1338, A.users[0].address), "AlreadyLinked");
  await rejects(owner.setRelayer.staticCall(ethers.ZeroAddress), "ZeroAddress");
  await rejects(owner.renounceOwnership.staticCall(), "RenounceDisabled");
});

test("an unlinked bridge accepts nothing", async () => {
  const { abi, bytecode } = loadArtifact();
  const factory = new ethers.ContractFactory(abi, bytecode, A.owner);
  const fresh = await factory.deploy(A.owner.address, A.relayer.address);
  await fresh.waitForDeployment();
  await rejects(fresh.sendMessage.staticCall("0x00"), "NotLinked");
  await rejects(fresh.connect(A.relayer).receiveMessages.staticCall([inbound(1, A.owner.address)]), "NotLinked");
  await rejects(fresh.linkRemote.staticCall(1337, B.address), "InvalidRemote");
});

test("pause stops both directions", async () => {
  const bridge = B.bridge.connect(B.owner);
  await (await bridge.pause()).wait();
  await rejects(bridge.connect(B.users[0]).sendMessage.staticCall("0x00"), "EnforcedPause");
  await rejects(bridge.connect(B.relayer).receiveMessages.staticCall([inbound(9, B.owner.address)]), "EnforcedPause");
  await (await bridge.unpause()).wait();
});

test("anti-spam fee is enforced and withdrawable only by the owner", async () => {
  const owner = A.bridge.connect(A.owner);
  await (await owner.setFee(1000)).wait();
  const user = A.bridge.connect(A.users[0]);
  await rejects(user.sendMessage.staticCall("0x00"), "IncorrectFee");
  await rejects(user.sendMessage.staticCall("0x00", { value: 1001 }), "IncorrectFee");
  await (await user.sendMessage("0x00", { value: 1000 })).wait();
  assert.equal(await A.provider.getBalance(A.address), 1000n);
  await (await owner.withdrawFees(A.users[1].address)).wait();
  assert.equal(await A.provider.getBalance(A.address), 0n);
  await (await owner.setFee(0)).wait();
});
