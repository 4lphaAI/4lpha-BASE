# 4lpha Base: onchain metrics

Every number below is counted from Base mainnet and can be checked transaction by transaction in [`metrics/onchain-ledger.csv`](metrics/onchain-ledger.csv): one row per wallet and transaction, with the action, the USDC and stock amounts, and a Basescan link. Read on 2026-12-09; the last block counted is 68,188,422 (14:54 UTC).

> **Disclosure.** All of this activity comes from wallets of the 4lpha team, with the team's own money: live tests, gate runs and the agents we hired in production. There are no outside users yet.

## Summary

The campaign ran from 2026-11-05 to 2026-12-05 at 11:59 pm EST. Our first mainnet transaction was on 2026-11-18.

| Metric | Campaign period (to Dec 5, 11:59 pm EST) | To date (Dec 9, 14:54 UTC) |
|---|---|---|
| Onchain transactions | **282** | **396** |
| Stock trading volume | **915.08 USDC** | **1,036.44 USDC** |
| of which agent swaps | 909.17 USDC in 61 swaps (37 buys, 24 sells) | 991.38 USDC in 84 swaps (51 buys, 33 sells) |
| of which borrower-side collateral swaps (Lending) | 5.91 USDC in 2 swaps | 45.06 USDC in 4 swaps |
| Liquidity placed in Aerodrome Slipstream positions (LP and Grid) | 364.24 USDC and 2.12517307 NVDAc, in 60 transactions | 648.50 USDC and 4.32402209 NVDAc, in 89 transactions |
| Aave V4 debt repaid by the Health Guard reserve | 0.30 USDC (1 repayment) | 1.93 USDC (2 repayments) |
| USDC funding deposits into agent wallets | 585.20 USDC (15 deposits) | 636.03 USDC (17 deposits) |
| Stocks traded | NVDAc, GOOGLc, MSFTc, TSLAc, METAc | NVDAc, GOOGLc, MSFTc, TSLAc, METAc |
| Wallets that held tokenized stocks | 6 | 6 |
| Agent wallets | 6 | 7 |
| Users | 1 (our team) | 1 (our team) |
| Daily active agent wallets | average 2.18, peak 4, over 11 active days | average 2.36, peak 4, over 14 active days |
| Weekly active agent wallets | 2, 1 and 5 (weeks starting Nov 16, Nov 23 and Nov 30) | 2, 1, 5 and 4 (adds the week starting Dec 7) |
| Average transactions per agent wallet | 44.5 | 52.9 |

Notes on the rows:

- **Volume** is the USDC side of every stock swap, buys and sells added. Liquidity placed in pools is shown on its own row and is not added to volume. Each Grid shift withdraws the old ranges and places new ones, so the same capital is counted again at every shift.
- **Daily and weekly active wallets** count the agent wallets with at least one transaction that UTC day or week. A day with only a held order and no transaction counts as inactive.
- **Funding deposits** include money moved back into a wallet after it was withdrawn, so they are larger than the capital at work.

## Wallets

| Wallet | Role |
|---|---|
| [`0x5d76…bc7d`](https://basescan.org/address/0x5d76f7752f7b95e7f7e73fd87a062e0de36abc7d) | Probe wallet: the first stock trades, the live gates, the LP probe and local Grid tests. Then the production Grid agent. |
| [`0x2f9b…2175`](https://basescan.org/address/0x2f9b85fbd4ee2d037308a8c5970870d56bcb2175) | Second probe wallet (signature-login test, transfers only) |
| [`0x74ff…29b0`](https://basescan.org/address/0x74ff978cff355d6175f92e69937e3151adbe29b0) | Reserve wallet of the Aave V4 probe, then local Trading tests, then the production Schedule buy agent |
| [`0x1d18…9271`](https://basescan.org/address/0x1d18750722183838967ee023ba5a477f09359271) | Production Auto DCA agent |
| [`0xed97…b7dc`](https://basescan.org/address/0xed97cd59dc74b454672a83000b8dcdbb0a2ab7dc) | Production Smart Portfolio agent |
| [`0xf597…82bd`](https://basescan.org/address/0xf59714bd4de7f2e17d2e6a5d89aef524d4ee82bd) | Production Custom LP agent (two hires) |
| [`0x71d4…1ba3`](https://basescan.org/address/0x71d4c8fd6fc0a7d6821dfc37d9b61a6fa8521ba3) | Production Lending Health Guard reserve wallet |
| [`0x5f68…9fb6`](https://basescan.org/address/0x5f68f040ce9c7e4980b3a4d3a5dde17ea9db9fb6) | The team's own wallet. It funds the agent wallets and is the borrower behind the Lending tests. Only its 4lpha-related transactions are counted. |

## How it was counted

1. **Logs.** We read every Base log from block 58,848,122 (2026-11-18 00:00 UTC) to block 68,188,422 from a public RPC. We kept these log types for the wallets above:
   - USDC, the 11 pinned stocks, the Aerodrome position NFT and the Aave Equities vault token: every `Transfer` from or to a wallet.
   - Every `Approval` the wallet gave.
   - Every EntryPoint 0.7 `UserOperationEvent` with the wallet as sender (Bankr swaps go through EntryPoint).
2. **ETH top-ups.** Plain ETH transfers emit no log. We found them through the wallets' ETH balance history (8 funding transactions).
3. **What the team's wallet adds.** Only its Aave V4 borrower steps (supply, borrow, repay, withdraw, the Giver grant) and the swaps that bought or sold the NVDAc collateral for them count, 16 transactions. So does one Builder Code test. Its personal transfers are left out.
4. **Grouping.** Transactions were grouped by hash, so a transfer between two of the wallets counts once. One Grid shift that reverted is included, because it was sent and paid gas.
5. **Receipt check.** We fetched the receipt of each of the 396 hashes: 395 succeeded and 1 reverted (the Grid shift above).
6. **Nonce check.** Each wallet's nonce matches the raw transactions found, up to 1 per wallet, the step that delegates the wallet as an EIP-7702 account. On the Grid wallet one more nonce is used than we can account for. It is most likely another reverted call. It could not be identified and is not counted.
