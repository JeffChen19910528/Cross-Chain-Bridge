// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

/**
 * @title MessageBridge
 * @notice One endpoint of a two-chain message bridge. The same contract is
 *         deployed on both chains and each side is linked to the other once.
 *
 * Trust model: the `relayer` account is trusted to only deliver messages that
 * were really emitted by the linked remote bridge. The contract enforces
 * ordering-independent replay protection and domain separation, but it cannot
 * verify the remote chain's state on its own.
 */
contract MessageBridge is Ownable2Step, Pausable {
    /// @notice Upper bound on a payload, so a sender cannot force the relayer to burn unbounded gas.
    uint256 public constant MAX_PAYLOAD_BYTES = 4096;
    /// @notice Upper bound on messages per delivery transaction.
    uint256 public constant MAX_BATCH_SIZE = 256;

    struct Inbound {
        uint256 nonce;
        address sender;
        bytes payload;
    }

    uint256 public remoteChainId;
    address public remoteBridge;
    address public relayer;
    /// @notice Exact wei required per outbound message (anti-spam, 0 = free).
    uint256 public fee;
    /// @notice Nonce of the last outbound message. Nonces start at 1.
    uint256 public outboundNonce;

    /// @dev Inbound replay protection, 256 nonces per storage slot.
    mapping(uint256 => uint256) private processedBitmap;

    event MessageSent(bytes32 indexed messageId, uint256 indexed nonce, address indexed sender, bytes payload);
    event MessageReceived(bytes32 indexed messageId, uint256 indexed nonce, address indexed sender, bytes payload);
    event RemoteLinked(uint256 remoteChainId, address indexed remoteBridge);
    event RelayerUpdated(address indexed previousRelayer, address indexed newRelayer);
    event FeeUpdated(uint256 fee);
    event FeesWithdrawn(address indexed to, uint256 amount);

    error ZeroAddress();
    error InvalidRemote();
    error AlreadyLinked();
    error NotLinked();
    error NotRelayer();
    error PayloadTooLarge(uint256 length);
    error IncorrectFee(uint256 expected, uint256 actual);
    error InvalidBatchSize(uint256 size);
    error InvalidNonce();
    error WithdrawFailed();
    error RenounceDisabled();

    modifier onlyRelayer() {
        if (msg.sender != relayer) revert NotRelayer();
        _;
    }

    constructor(address initialOwner, address initialRelayer) Ownable(initialOwner) {
        _setRelayer(initialRelayer);
    }

    // ---------------------------------------------------------------- admin

    /// @notice Links this endpoint to its counterpart. Can only be done once, because
    ///         re-linking would let a new remote reuse already-consumed nonces.
    function linkRemote(uint256 chainId, address bridge) external onlyOwner {
        if (remoteBridge != address(0)) revert AlreadyLinked();
        if (bridge == address(0) || chainId == 0 || chainId == block.chainid) revert InvalidRemote();
        remoteChainId = chainId;
        remoteBridge = bridge;
        emit RemoteLinked(chainId, bridge);
    }

    function setRelayer(address newRelayer) external onlyOwner {
        _setRelayer(newRelayer);
    }

    function setFee(uint256 newFee) external onlyOwner {
        fee = newFee;
        emit FeeUpdated(newFee);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    function withdrawFees(address payable to) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        uint256 amount = address(this).balance;
        emit FeesWithdrawn(to, amount);
        (bool ok, ) = to.call{value: amount}("");
        if (!ok) revert WithdrawFailed();
    }

    /// @dev An ownerless bridge could never be unpaused or have its relayer rotated.
    function renounceOwnership() public view override onlyOwner {
        revert RenounceDisabled();
    }

    // ------------------------------------------------------------- messaging

    function sendMessage(bytes calldata payload) external payable whenNotPaused returns (uint256 nonce) {
        if (remoteBridge == address(0)) revert NotLinked();
        if (payload.length > MAX_PAYLOAD_BYTES) revert PayloadTooLarge(payload.length);
        if (msg.value != fee) revert IncorrectFee(fee, msg.value);

        nonce = ++outboundNonce;
        bytes32 messageId = computeMessageId(
            block.chainid, address(this), remoteChainId, remoteBridge, nonce, msg.sender, payload
        );
        emit MessageSent(messageId, nonce, msg.sender, payload);
    }

    /**
     * @notice Delivers a batch of messages from the remote bridge. Already-processed
     *         nonces are skipped rather than reverting, so retries are idempotent and
     *         one duplicate cannot block the rest of a batch. O(batch size).
     * @return delivered Number of messages newly processed.
     */
    function receiveMessages(Inbound[] calldata batch) external onlyRelayer whenNotPaused returns (uint256 delivered) {
        if (remoteBridge == address(0)) revert NotLinked();
        uint256 size = batch.length;
        if (size == 0 || size > MAX_BATCH_SIZE) revert InvalidBatchSize(size);

        uint256 srcChainId = remoteChainId;
        address srcBridge = remoteBridge;

        for (uint256 i = 0; i < size; ++i) {
            Inbound calldata m = batch[i];
            if (m.nonce == 0) revert InvalidNonce();
            if (m.payload.length > MAX_PAYLOAD_BYTES) revert PayloadTooLarge(m.payload.length);

            uint256 slot = m.nonce >> 8;
            uint256 mask = 1 << (m.nonce & 0xff);
            uint256 word = processedBitmap[slot];
            if (word & mask != 0) continue;
            processedBitmap[slot] = word | mask;
            ++delivered;

            emit MessageReceived(
                computeMessageId(srcChainId, srcBridge, block.chainid, address(this), m.nonce, m.sender, m.payload),
                m.nonce,
                m.sender,
                m.payload
            );
        }
    }

    // ----------------------------------------------------------------- views

    function isProcessed(uint256 nonce) public view returns (bool) {
        return processedBitmap[nonce >> 8] & (1 << (nonce & 0xff)) != 0;
    }

    /// @notice Bulk form of {isProcessed}, so the relayer needs one RPC call per batch.
    function processedStatus(uint256[] calldata nonces) external view returns (bool[] memory status) {
        status = new bool[](nonces.length);
        for (uint256 i = 0; i < nonces.length; ++i) {
            status[i] = isProcessed(nonces[i]);
        }
    }

    /// @notice Globally unique id: bound to both chains, both bridges, nonce, sender and content.
    function computeMessageId(
        uint256 srcChainId,
        address srcBridge,
        uint256 dstChainId,
        address dstBridge,
        uint256 nonce,
        address sender,
        bytes calldata payload
    ) public pure returns (bytes32) {
        return keccak256(
            abi.encode(srcChainId, srcBridge, dstChainId, dstBridge, nonce, sender, keccak256(payload))
        );
    }

    function _setRelayer(address newRelayer) private {
        if (newRelayer == address(0)) revert ZeroAddress();
        emit RelayerUpdated(relayer, newRelayer);
        relayer = newRelayer;
    }
}
