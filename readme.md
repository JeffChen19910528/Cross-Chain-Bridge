# 🚀 Cross-Chain Bridge

一個最小可行的跨鏈訊息橋接範例：兩條本地 Hardhat 鏈 + 一個批次化 Relayer。

安全檢測與壓力測試結果見 [docs/security-report.md](docs/security-report.md)。

## 專案結構

```
.
├── contracts/MessageBridge.sol   兩條鏈共用的橋接合約
├── src/
│   ├── config.js, chain.js, log.js
│   └── relayer/                  掃描 → 批次 → 送出 → 記錄進度
├── scripts/                      deploy.js、send.js、stress.js
└── test/                         合約安全測試與 relayer 整合測試
```

## 運作方式

1. `sendMessage(bytes)` 發出帶有遞增 `nonce` 的 `MessageSent` 事件；`messageId` 綁定兩條鏈的 chainId、兩端合約、nonce、發送者與內容。
2. Relayer 依**區塊範圍**讀取事件（不是即時訂閱），停機期間的訊息重啟後會補送。
3. 以 `processedStatus()` 一次查詢整批狀態，再用 `receiveMessages()` 批次送出，最多 4 筆交易同時在途。
4. 目標鏈確認後才寫入進度檔（`.relayer-state/`）。進度檔遺失只會重新掃描，合約保證不重複處理。

| 項目 | 複雜度 / 成本 |
|---|---|
| 重放檢查 | O(1)，bitmap，每 256 則共用一個 storage slot |
| 處理 k 則訊息 | O(k) 運算，約 ⌈k/100⌉ 筆交易（原本為 k 筆） |
| 重啟後補送 | 只掃描上次進度之後的區塊 |

## 啟動流程

需求：Node.js 22.13 以上。

```bash
npm install
npm run compile
```

（可選）`cp .env.example .env` 調整設定；本地節點不需要任何設定。

```bash
npm run node:a      # Terminal 1：Chain A，port 8545，chainId 1337
npm run node:b      # Terminal 2：Chain B，port 8546，chainId 1338
npm run deploy      # Terminal 3：部署並互相連結兩端合約
npm run relayer     # Terminal 3：啟動 Relayer
npm run send -- A "Hello from A"    # Terminal 4：A → B
npm run send -- B "Hello from B"    # Terminal 4：B → A
```

要在 Relayer 終端看到訊息內容，設定 `LOG_MESSAGES=true`。

## 測試

```bash
npm test        # 合約安全測試 + relayer 整合測試（自動啟動臨時節點）
npm run stress  # 端到端壓力測試（1 秒出塊）
```

## 上線前必讀

本專案是範例，**尚不適合承載真實資產**：

- 目標鏈**信任單一 Relayer**。Relayer 私鑰外洩即可偽造任意訊息。正式環境需要多簽驗證者或 light client 驗證。
- Owner 與 Relayer 必須使用不同的私鑰，Owner 建議使用多簽錢包。
- 設定 `fee`（`setFee`），否則任何人都能免費發訊息、讓 Relayer 付 gas。
- 依目標鏈調整 `CONFIRMATIONS`；比確認深度更深的 reorg 無法自動復原。
- 發現異常時 Owner 可呼叫 `pause()`。
- 正式部署前請委託第三方審計。
