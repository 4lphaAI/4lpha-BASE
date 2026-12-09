<div align="center">

<img src="web/public/4lpha_logo_180.png" alt="4lpha" width="96" />

# 4lpha Base

**Hosted agents that trade tokenized US stocks on Base, from your own Bankr wallet.**

Pick a strategy, give 4lpha an API key of your own Bankr account, fund the wallet with USDC, and an agent buys, sells, rebalances or provides liquidity in Coinbase tokenized stocks (NVDAc, GOOGLc, MSFTc, TSLAc and more) around the clock on Base mainnet. Your computer does not need to stay on.

[Live app](https://base.4lpha.tech) · [Deploy an agent](https://base.4lpha.tech/deploy/trading) · [Usage so far](#usage-so-far) · [Agents running now](#agents-running-now) · [On-chain proof](#on-chain-proof) · [Builder Code](#builder-code)

<img src="web/public/design/protocols/base.png" alt="Base" height="28" /> &nbsp; <img src="web/public/design/protocols/bankr.png" alt="Bankr" height="28" /> &nbsp; <img src="web/public/design/protocols/usdc.png" alt="USDC" height="28" /> &nbsp; <img src="web/public/design/protocols/aerodrome.svg" alt="Aerodrome" height="28" /> &nbsp; <img src="web/public/design/protocols/aave.png" alt="Aave" height="28" />

Built for Base **Stocks Maxxing**, track **Agentic Stock Finance**.

</div>

> **Not available to U.S. persons.** Every stock trade runs through the user's own Bankr account, and Bankr refuses tokenized stocks to users in the United States, the United Kingdom and sanctioned regions: without its location check, a stock swap is answered 403 `region_unverified` before any order is placed, and the agent holds. The hire step also asks every owner to confirm they are not a U.S. person and not located in those regions.

---

## What 4lpha Base is

Tokenized stocks put US equities on Base 24/7, but someone still has to decide when to buy, when to take profit, when to rebalance and where to place liquidity. 4lpha hands that work to a hosted agent that trades from the user's own wallet.

- **Your funds stay in your Bankr wallet.** Bankr generates and holds the wallet key. 4lpha never sees a private key and nothing is deposited to 4lpha.
- **You connect with an API key you create at bankr.bot.** 4lpha stores it encrypted (AES-256-GCM), decrypts it only at the moment of a Bankr request, never logs it and never returns it to the browser.
- **The hard stops are yours, at Bankr:** revoke the key, pause the wallet, or lower the daily and per-transaction limits. 4lpha's own Pause and Remove are a refusal on our server, on top of that.
- **Every agent has a public, read-only page** addressed by its wallet. Anyone can see what it bought, sold and holds, with a link to each transaction on Basescan.
- **Agents trade only 11 pinned stocks**, chosen from our own quote scans of Bankr's routes, never a token outside that list.
- **Seven agents:** Schedule buy, Auto DCA, AI Trade, Smart Portfolio, Grid, Custom LP and Lending Health Guard. Six of them are running live on mainnet today.

Everything specific to Base (6-decimal USDC, 8-decimal stocks, slow finality, smart-account wallets, Aerodrome and Aave V4) is handled below the strategies, in the Bankr adapter, the Base chain reader and the receipt verifier.

---

## Usage so far

Counted from Base mainnet on 2026-12-09, up to block 68,188,422 (14:54 UTC). Every transaction is listed with its action, its amounts and a Basescan link in [`metrics/onchain-ledger.csv`](metrics/onchain-ledger.csv), and the method is in [`METRICS.md`](METRICS.md). All 396 receipts and every swap amount were checked again against the chain: 395 transactions succeeded, and one Grid shift reverted; it is counted because it was sent and paid gas.

> **Disclosure.** All of this activity comes from the 4lpha team's own wallets and money: live tests, gate runs and the agents we hired in production. There are no outside users yet.

| Metric | Campaign period (Nov 5 to Dec 5, 11:59 pm EST) | To date (Dec 9, 14:54 UTC) |
|---|---|---|
| Onchain transactions | **282** | **396** |
| Tokenized stock swap volume | **915.08 USDC** in 63 swaps | **1,036.44 USDC** in 88 swaps |
| of which swaps by agent wallets | 909.17 USDC in 61 swaps (37 buys, 24 sells) | 991.38 USDC in 84 swaps (51 buys, 33 sells) |
| of which collateral swaps for the Lending tests | 5.91 USDC in 2 swaps | 45.06 USDC in 4 swaps |
| Average agent swap | 14.90 USDC | 11.80 USDC |
| Liquidity placed in Aerodrome Slipstream positions (LP and Grid) | 364.24 USDC and 2.13 NVDAc, in 60 transactions | 648.50 USDC and 4.32 NVDAc, in 89 transactions |
| Aave V4 debt repaid by the Health Guard reserve | 0.30 USDC | 1.93 USDC |
| Stocks traded | NVDAc, GOOGLc, MSFTc, TSLAc, METAc | NVDAc, GOOGLc, MSFTc, TSLAc, METAc |
| Wallets that held tokenized stocks | 6 | 6 |
| Agent wallets | 6 | 7 |
| Daily active agent wallets | average 2.18, peak 4, over 11 active days | average 2.36, peak 4, over 14 active days |
| Weekly active agent wallets | 2, 1 and 5 (weeks of Nov 16, Nov 23, Nov 30) | 2, 1, 5 and 4 (adds the week of Dec 7) |
| Transactions per agent wallet | 44.5 on average | 52.9 on average |
| Users | 1 (our team) | 1 (our team) |

- **Volume** is the USDC side of every stock swap, buys and sells added. Liquidity placed in pools is shown on its own row and not added to volume, because each Grid shift withdraws the old ranges and places the same capital again.
- **Active wallets** count the agent wallets with at least one transaction that UTC day, or that week (weeks start on Monday). **Transactions per agent wallet** leave out ETH gas top-ups and the Builder Code test.
- The campaign column ends at the deadline printed in the submission form's conditions; our first mainnet transaction was on Nov 18.

## Builder Code

Our Base Builder Code is **`bc_7ox56pmj`**. Base's attribution checker recognises it on a transaction we send ourselves: [this transaction](https://basescan.org/tx/0x4d29f3a637fc4630d5acf24c190392451698554daaf930ca92215ad0151d1344) carries only our ERC-8021 suffix and is read as attributed to `bc_7ox56pmj`.

The agents' transactions are different, because 4lpha never sends them itself. Every order goes through the user's own Bankr wallet, and Bankr writes its own Builder Code, `bc_i85qhgg2`, into every transaction it sends: inside the user operation for a swap, after the calldata for a raw contract call. We measured that a code placed in front of Bankr's is still followed by it, and the checker reads only the last code. So the volume in [Usage so far](#usage-so-far) is attributed onchain to Bankr's code, not to `bc_7ox56pmj`.

That is why this README proves our usage by the agents' wallet addresses and transaction hashes instead: every figure above can be recomputed from those wallets on Basescan, or row by row from the ledger.

---

## Agents running now

Read on **2026-12-09 at about 14:00 UTC** from the public API and each agent's page. The list changes as hires start and end: check it yourself with the commands under [Check it yourself](#check-it-yourself).

> **Disclosure.** All six agents were hired by the 4lpha team through the production web app, on the team's own Bankr accounts, with the team's own money. They are not outside users. The Grid agent runs on the same Bankr wallet as our early mainnet probes.

| Agent | Strategy and settings | Started (UTC) | On chain so far | State at the snapshot | Links |
|---|---|---|---|---|---|
| **TradFi Schedule Agent** | Schedule buy: 3 USDC of NVDAc every 24 h, 100 USDC budget, 30 days, keep the holdings at term end | 2026-12-02 12:31 | 4 verified buys | Running. 1 order is held for review and waits for the operator | [Agent page](https://base.4lpha.tech/agentic/0x74ff978cff355d6175f92e69937e3151adbe29b0) · [Wallet](https://basescan.org/address/0x74ff978cff355d6175f92e69937e3151adbe29b0) |
| **TradFi DCA Agent** | Auto DCA on NVDAc: 105 USDC, base order 25 USDC, up to 4 levels of 20 USDC starting 0.5 % lower, take profit 1 % above the average cost, 30 days | 2026-12-03 09:14 | Base order and 3 DCA levels filled | Running. Take profit resting at 151.87 USDC | [Agent page](https://base.4lpha.tech/agentic/0x1d18750722183838967ee023ba5a477f09359271) · [Wallet](https://basescan.org/address/0x1d18750722183838967ee023ba5a477f09359271) |
| **TradFi Portfolio Agent** | Smart Portfolio, 100 USDC: GOOGLc 35 %, NVDAc 30 %, MSFTc 20 %, TSLAc 15 %; checks every 8 h, rebalances past 1 % drift, 30 days | 2026-12-03 00:59 | 4 opening buys, then 8 rebalances (25 swaps) | Running | [Agent page](https://base.4lpha.tech/agentic/0xed97cd59dc74b454672a83000b8dcdbb0a2ab7dc) · [Wallet](https://basescan.org/address/0xed97cd59dc74b454672a83000b8dcdbb0a2ab7dc) |
| **Grid Agent 01** | Grid on the Aerodrome Slipstream NVDAc/USDC pool: 150 USDC, 50 % deployed, a buy rung and a sell rung 10 ticks wide, re-anchored on every cross, at most 16 shifts a day, 30 days | 2026-12-02 13:14 | 55 committed shifts, each after a filled rung | **Held for review.** One shift had no clear answer on 2026-12-07 at 17:35 UTC; the agent waits for the operator, and its two rungs stay open in the pool | [Agent page](https://base.4lpha.tech/agentic/0x5d76f7752f7b95e7f7e73fd87a062e0de36abc7d) · [Wallet](https://basescan.org/address/0x5d76f7752f7b95e7f7e73fd87a062e0de36abc7d) |
| **LP Agent 01** | Custom LP: one unstaked NVDAc/USDC position on Aerodrome Slipstream, 50 USDC, automatic rebalancing, 30 days | 2026-12-06 05:42 | Position opened, then rotated twice (withdraw, swap, mint) | Running, position NFT #6836226 | [Agent page](https://base.4lpha.tech/agentic/0xf59714bd4de7f2e17d2e6a5d89aef524d4ee82bd) · [Wallet](https://basescan.org/address/0xf59714bd4de7f2e17d2e6a5d89aef524d4ee82bd) |
| **Lending Agent 01** | Health Guard for an Aave V4 loan (NVDAc collateral, USDC debt). Reserve wallet B holds a 10 USDC budget, keeps 20 % liquid and earns on the rest in the Equities USDC vault; it repays borrower A's debt when the health factor falls below 1.40, back toward 1.60 | 2026-12-07 13:49 | 8 USDC into the vault, 1.633449 USDC of A's debt repaid | Running. Health factor 1.62, debt 8.37 USDC | [Agent page](https://base.4lpha.tech/agentic/0x71d4c8fd6fc0a7d6821dfc37d9b61a6fa8521ba3) · [Wallet B](https://basescan.org/address/0x71d4c8fd6fc0a7d6821dfc37d9b61a6fa8521ba3) · [Borrower A](https://basescan.org/address/0x5f68f040ce9c7e4980b3a4d3a5dde17ea9db9fb6) |

**AI Trade** is built and audited, but no AI Trade hire is running at the moment.

**Results so far, plainly.** These hires are days old, and NVDAc fell about 13 % between their starts (about 152 to 155 USDC) and the snapshot (about 133), so the NVDAc-heavy agents are down on paper. Grid: about -10 % of its 150 USDC, against about -15 % for putting the whole 150 USDC into NVDAc at the start (the page's HODL benchmark). Smart Portfolio: about -9 %. Auto DCA: about -9 %, with the take profit still waiting. A few days of results say nothing about whether a strategy beats holding.

### Check it yourself

No wallet, no login, no key.

```bash
# Agents running right now (wallet, name, kind, paused, start time)
curl -s https://base.4lpha.tech/api/agentic/running
```

```bash
# One agent's public view: settings, positions, orders, and every transaction hash
curl -s https://base.4lpha.tech/api/agentic/wallets/0x74ff978cff355d6175f92e69937e3151adbe29b0
```

In Windows PowerShell 5.1 use `curl.exe`.

---

## On-chain proof

Every hash in this section was checked on **2026-12-09** against a public Base RPC: the receipt exists and its status is success, and for the six agent tables the receipt also names the agent's wallet. A selection per agent is shown; the agent pages list 128 transaction hashes between them at the snapshot, all of them successful, and each wallet's Basescan page shows the rest of its history.

How to read them: a **Bankr swap** is sent by Bankr's bundler through EntryPoint 0.7, so the transaction's `from` is the bundler, and the agent's wallet appears in the token transfers and in the `UserOperationEvent`. A **raw contract call** (Grid, LP and Lending steps) is a plain transaction from the agent's wallet, which pays its own gas in ETH.

### Schedule buy · `0x74ff…29b0`

| Time (UTC) | Action | Tx |
|---|---|---|
| 2026-12-02 12:32 | Buy: 3 USDC to 0.01937819 NVDAc | [0x27b7…91bf6](https://basescan.org/tx/0x27b7beda6296084b6810525de4ee753f1e3a811471400426793a829159391bf6) |
| 2026-12-03 12:32 | Buy: 3 USDC to 0.02037275 NVDAc | [0xcd06…98fa7](https://basescan.org/tx/0xcd0691fe62d7d8a5dab6124008f98a7361a0ac80dc8ab835894b81a87e898fa7) |
| 2026-12-04 12:32 | Buy: 3 USDC to 0.02068731 NVDAc | [0x6b00…21d03](https://basescan.org/tx/0x6b008c6a14017ef5663a9278c9925133babdfda77d071699893040043fe21d03) |
| 2026-12-05 12:34 | Buy: 3 USDC to 0.02230952 NVDAc | [0x36f2…8336a](https://basescan.org/tx/0x36f236de0ce6814e1a1861e9b0929fcfa63c14e0f5282b1a894a149ca7c8336a) |

### Auto DCA · `0x1d18…9271`

| Time (UTC) | Action | Tx |
|---|---|---|
| 2026-12-03 09:16 | Base order: 25 USDC to 0.16425533 NVDAc | [0x3747…b1cb8](https://basescan.org/tx/0x3747c90c4776507ac48c14bd7be4ebd680fb93a04bb9b7ec982ec46fe62b1cb8) |
| 2026-12-03 09:27 | DCA level 1: 20 USDC to 0.13194860 NVDAc | [0x70d6…3902d](https://basescan.org/tx/0x70d69fd42788e46516cb143437a2e5bb7e9801b253c4e0f0f0b0b45669e3902d) |
| 2026-12-03 12:36 | DCA level 2: 20 USDC to 0.13365739 NVDAc | [0xd056…76375](https://basescan.org/tx/0xd056cbd46aa51eff4c143852eeb469b6225d6625aee359c58dfe4a6dd9376375) |
| 2026-12-03 12:38 | DCA level 3: 20 USDC to 0.13543575 NVDAc | [0x08b1…8ba00](https://basescan.org/tx/0x08b1f6b4caf99f41b8e754af6c5560083f8f34746858e7a221021caa8d68ba00) |

Average cost after level 3: 150.36 USDC per NVDAc; take profit resting at 151.87.

### Smart Portfolio · `0xed97…b7dc`

| Time (UTC) | Action | Tx |
|---|---|---|
| 2026-12-03 01:00 | Opening buy: 35 USDC to 0.11963018 GOOGLc | [0x7100…c1a47](https://basescan.org/tx/0x710022317b357d42bb4ef8b4ca0a4b6c49be661319c00cdc05fa5ef3765c1a47) |
| 2026-12-03 03:36 | Opening buy: 29.92 USDC to 0.19543239 NVDAc | [0x4ecc…6da28](https://basescan.org/tx/0x4ecc2c1f0b0a77eb4e8e4d91d2d4e42dd7ce55c6566ba34cdc681cfc2d76da28) |
| 2026-12-03 03:37 | Opening buy: 19.87 USDC to 0.04155077 MSFTc | [0xf580…3629a](https://basescan.org/tx/0xf580ccf60849ed63c581930b9b839135f50ed807971b5172de867586a8d3629a) |
| 2026-12-03 03:38 | Opening buy: 14.86 USDC to 0.03467131 TSLAc | [0x7831…18a4b](https://basescan.org/tx/0x783170d0ffb7cb5acbdb2f9845e4d57e076135a94bc6847acfaedc7521e18a4b) |
| 2026-12-07 17:01 | Rebalance sell: 0.00352392 GOOGLc (about 1.01 USDC) | [0x7917…8985c](https://basescan.org/tx/0x7917c1f1ce434a8f861ac6782f5eae2ed46e4d7836d9e08221dae4b8ef48985c) |
| 2026-12-07 17:02 | Rebalance sell: 0.00122924 MSFTc (about 0.55 USDC) | [0x9b2b…3d828d2](https://basescan.org/tx/0x9b2bd3cba8c6e164cc2d8a4d198e7535402baaaace88e851bc7a3e24d3d828d2) |
| 2026-12-07 17:03 | Rebalance buy: 1.10 USDC to 0.00296789 TSLAc | [0xa11e…d9987e](https://basescan.org/tx/0xa11edfa8b83ddd9bd0ff1732c94496d125944dca65f8013bb14c795042d9987e) |
| 2026-12-07 17:04 | Rebalance buy: 0.47 USDC to 0.00356574 NVDAc | [0x097a…90a05](https://basescan.org/tx/0x097a960fd9d9b1aa7e526e31e22ea74108e99e59419769a3dc82300fb1d90a05) |
| 2026-12-08 17:01 | Rebalance sell: 0.00104922 MSFTc (about 0.49 USDC) | [0x69f5…74033](https://basescan.org/tx/0x69f540399216656bec61961a92e80bd9219966460e9ff9ce871a6a8030074033) |
| 2026-12-08 17:02 | Rebalance buy: 0.49 USDC to 0.00374057 NVDAc | [0xcd7b…2ffab](https://basescan.org/tx/0xcd7b31d40da66deb37fe7cb875f2d792102254e9adf7fd0a2a9813db0fa2ffab) |

### Grid · `0x5d76…bc7d`

Each shift is one position-manager `multicall` that empties the old rungs and mints two new ones around the price. The price shown is the edge of the rung that filled.

| Time (UTC) | Action | Tx |
|---|---|---|
| 2026-12-02 14:11 | Shift after the buy rung filled near 154.34 USDC | [0xc23d…0b0c6](https://basescan.org/tx/0xc23dc4fbb7aaba84a0956db3c5e32aa7d5147a30d73393848d0fdd2616c0b0c6) |
| 2026-12-02 14:30 | Shift after the buy rung filled near 153.57 USDC | [0x4ec3…66d02](https://basescan.org/tx/0x4ec3a513afc0c6dd92753f6d7d2b396c8b4ea024b7393f99d6e706a078a66d02) |
| 2026-12-02 15:58 | Shift after the sell rung filled near 151.43 USDC | [0x81c9…759f0](https://basescan.org/tx/0x81c9cb5bde1bc3b249ad5fa6d5564abc64729fd94c3857c45fe85932e07759f0) |
| 2026-12-04 02:47 | Standing allowance refill to the position manager | [0x620e…c9962](https://basescan.org/tx/0x620e6de45588347b772761e25892ced0b6dfbcb5e4da424d87d2fbaece5c9962) |
| 2026-12-07 15:57 | Shift after the sell rung filled near 131.91 USDC | [0x1e99…dd926](https://basescan.org/tx/0x1e994d1f96980f51a18ae2098519cdcbe516efa8c2e1cbbd974a6b435dedd926) |
| 2026-12-07 17:24 | Shift after the buy rung filled near 130.73 USDC (last committed shift) | [0xfec1…a9214](https://basescan.org/tx/0xfec114f848cd5f80ae367e209c6d2368242b2e547b4610b5b19de9fc647a9214) |

### Custom LP · `0xf597…82bd`

Every step of the LP agent is its own recorded transaction. The swap goes through Bankr's swap endpoint; approvals, withdrawals and mints are raw calls to the Slipstream position manager.

| Time (UTC) | Step | Transactions |
|---|---|---|
| 2026-12-06 05:42 to 06:03 | Open: swap to the target mix, two approvals, mint the position | [swap](https://basescan.org/tx/0x55b8a14be8bc612ad7d61d0a898b43939f9125a807e345536095a0e10eeb8a81) · [approve](https://basescan.org/tx/0x633a0f859771b635608afc83b749f622f7956399f12368ab18d3f0466de0f5fa) · [approve](https://basescan.org/tx/0x2d47b5996d5dadcbb422de3480a07fcb222c926b178b27751f49e6b1dd5e6470) · [mint](https://basescan.org/tx/0x120883880749a32a087f291d4b434211d70764d15fab309d4cbfa38c9aa93746) |
| 2026-12-06 14:47 to 15:34 | Rotation 1: withdraw, swap back to the target mix, two approvals, mint a new range | [withdraw](https://basescan.org/tx/0xe12903ac877b67106133b0a2809abf2f52b9b68c155463ed0bf9473cdbd3e2a5) · [swap](https://basescan.org/tx/0xc1c94e68e9673e9d83333dccb5829857959ee09b6b82b69b9dead2306a817dca) · [approve](https://basescan.org/tx/0x1c7d40aa0229d51f76c4c4c7c24d37bd3ec5727154838f72c52965aaf6d0a537) · [approve](https://basescan.org/tx/0xd6c24e70b662f3d2c5b74c72da9bd0ee9d5dcdc965170b8c9c91b9b678c434f1) · [mint](https://basescan.org/tx/0x238d867485efa4d5be6ec551f63bf5f7c0b9aafd27347fcdb37ea3656418ad00) |
| 2026-12-07 10:38 to 10:39 | Rotation 2: the same five steps in about a minute | [withdraw](https://basescan.org/tx/0xa955aea49b00686dd845c97b746c9e796425d8309a59fa5ee3c7fcae759c5bea) · [swap](https://basescan.org/tx/0x2a337e8cc51f9ca56fed4e201a08f137f5eb0a2d3a3ce60cfa2cb4b76cf7ace5) · [approve](https://basescan.org/tx/0xadb2842d12803e5f55f7f515844a1dada960406dc4ea14213b214b6da6a4a817) · [approve](https://basescan.org/tx/0x27a5a1efd6d2950069f05d1484ce0adc2eea7b499b006105509f5a7e0552d536) · [mint](https://basescan.org/tx/0xc349bca78a242caf97666240d7a06819fac2a696abfd07d66096af199a3d640d) |

### Lending Health Guard · reserve `0x71d4…1ba3`, borrower `0x5f68…9fb6`

Wallet A holds the NVDAc collateral and the USDC debt on Aave V4 and has authorized the official Giver to accept third-party repayment. The agent runs on the separate Bankr wallet B.

| Time (UTC) | Action | Tx |
|---|---|---|
| 2026-12-07 13:50 | Approve USDC to the Equities vault | [0x8204…e56c3](https://basescan.org/tx/0x82043ff891dcbbe8f7c33041e67d622f494cf6e3653718147d0c5affcd6e56c3) |
| 2026-12-07 13:50 | Deposit 8 USDC of the reserve into the vault | [0x72cf…0f924](https://basescan.org/tx/0x72cf7b8b6c03f45bdfc54c7dcaa7494fe0c74517c99a6d89b53a61a3b020f924) |
| 2026-12-07 14:25 | Approve USDC for the repayment | [0xa3da…3d17f](https://basescan.org/tx/0xa3dad5ff6a25db97fe11779c65d661d7870afa3d131bc4a5a7f33e019263d17f) |
| 2026-12-07 14:25 | Repay 1.633449 USDC of A's debt through the Giver | [0x6c70…0c49f](https://basescan.org/tx/0x6c705c6a7f2c930661ca26ec35859b503d3179d2ff0153929cd041cb0f10c49f) |

### Earlier mainnet probes and gates

Before any strategy went live, every unknown about Bankr and Base was settled by a small live test of our own. The full record, with what each one proved and what it left open, is kept in our findings log (`FINDINGS.md` section 1, in the development repository); the ids below refer to it.

| Date | What it proved | Transactions |
|---|---|---|
| 2026-11-18 | A personal Bankr wallet buys a B20 stock through the API with a key: 3 USDC to 0.01856609 NVDAc, three and a half hours before the US open (FINDINGS 1.1, 1.12) | [buy](https://basescan.org/tx/0xc6dba7aba258448918b46a31b3fb83689dd9d2e6d19f01f302dd05ddd709ccd6) |
| 2026-11-18 | A raw contract call through `POST /wallet/submit` works once the account enables it (1.3) | [approve](https://basescan.org/tx/0x7a876df621b49a614982bdf4cb67aa8bf4ebe56d56085aa9867403d40a98dfb2) |
| 2026-11-22 | A repeated idempotency key does not swap twice, and both directions fill on a Sunday (1.19, 1.21) | [buy](https://basescan.org/tx/0x5238c6d8ffb8003409be58649cd3aef58de43e9089cd0e2299b596962540e07c) · [sell](https://basescan.org/tx/0x9e24c4a8eb0bb3db6a50a3a44c310d659b930204fb4cce639f76db20ca11c06b) |
| 2026-11-23 | Gate L5: the first hired agent bought and sold a stock end to end, books equal to the chain to the unit (1.24) | [buy](https://basescan.org/tx/0x5761855c8d35aeba711759e16b3ff7e309bfc3999e938e4425622d087da60d9c) · [sell](https://basescan.org/tx/0xb2e797c74991eda9188162ec1cf3b3e99a93adcbe9f1a5241e8f75bfb2b699d8) |
| 2026-11-23 | Gate L7: an order whose answer was lost is recovered from chain evidence, never re-sent (1.27) | [swap](https://basescan.org/tx/0x1b7188d6cd87c485691d6b57ee528b78e70fc4b7b0174e8b0ed2e914057b3edc) · [sell](https://basescan.org/tx/0xb3ef109fff95b17b0a59b4d7700015fb81d306f474147ca5839824a8067a04d9) |
| 2026-11-23 | Gate L6: revoking the key at bankr.bot ends the hire; the wallet keeps its funds (1.28) | no transaction |
| 2026-11-28 | Probe P0.11: a Slipstream position opens and closes through Bankr raw calls (1.29) | [mint](https://basescan.org/tx/0x517c48cb8473d86e8c1b7b2cb3d75a044d22d4d6e6d37d6d2c3094a22c84bf13) · [close](https://basescan.org/tx/0x217beeb5a489ef06b9b1b903baa642992f2cb57c68d157675b19d000a85ac9e3) |
| 2026-11-30 | Probe P0.12, borrower side on Aave V4: supply NVDAc, borrow USDC, enable the Giver (1.34) | [supply](https://basescan.org/tx/0xd732dc3aba06a5a6b187c3fbcee9425a3057fd242fa2b498e2ea230103989f5c) · [borrow](https://basescan.org/tx/0xdc672730d9529201639e4529e44ae8893d1ac0df516f695cc2ee5fa23004fc08) · [Giver](https://basescan.org/tx/0x4667d048baa8c1f7a3c61d92eccb04fcb6b8e1eab35abadefa7ff4aa82c6604f) |
| 2026-11-30 | Probe P0.12, reserve side: vault deposit, repayment for A through the Giver, redemption (1.35) | [deposit](https://basescan.org/tx/0x5d6c1bda492b2c31ae73c5ac40cba95c7eb6a232e2a2eb36dcebd84d2ddfd282) · [repay](https://basescan.org/tx/0x403db5405907a1a409653982b6f110f297b4380ce6c78b4ddc49ff44305b1b52) · [redeem](https://basescan.org/tx/0x1b1f1d0a33e4b74dfd83173b03c6ace4e9f0239651333db317afe621d6644a90) |

---

## The seven agents

| Agent | What it does | Live hire today |
|---|---|---|
| **Schedule buy** | Buys a fixed USDC amount of one stock on a fixed interval (from 3 USDC a buy) and keeps the holdings at term end. | Yes |
| **Auto DCA** | A base order, DCA levels at set price steps below it (from 0.5 %) and a take profit. A level the price has already passed is skipped, never bought at market. | Yes |
| **AI Trade** | Reads market signals for the pinned stocks and lets an LLM on Bankr's LLM Gateway (Qwen3.8 Flash or GLM-5.3 Flash) choose entries and exits inside hard limits: capital caps, up to 10 positions, minimum sizes. The owner picks sell all or keep at term end. | No (built and audited) |
| **Smart Portfolio** | Holds a weighted basket of pinned stocks and rebalances back to target on a timer when the drift passes the owner's threshold. | Yes |
| **Grid** | Two range positions on a stock/USDC Slipstream pool, a buy rung below the price and a sell rung above it. When one fills, both are re-anchored around the new price. Needs a little ETH for gas and the Bankr switch for arbitrary contract calls. | Yes (held at the snapshot) |
| **Custom LP** | One unstaked stock/USDC position with automatic rebalancing and fee compounding into the same NFT. At term end or Remove, both assets return to the wallet without selling. Minimum 10 USDC. | Yes |
| **Lending Health Guard** | Watches an existing stock-backed USDC loan on Aave V4. A separate reserve wallet keeps part of its budget liquid, earns on the rest in the Equities USDC vault, and repays the loan through the Giver when the health factor falls to the trigger. | Yes |

Terms are 7 or 30 days. Funds and holdings stay in the wallet when a hire ends.

### Hiring an agent

1. Open [Deploy](https://base.4lpha.tech/deploy/trading), pick a strategy and a stock or basket, and set the budget, term and limits.
2. Use a dedicated Bankr account (Bankr's own advice) and fund its wallet with USDC on Base. Complete Bankr's location check at bankr.bot (valid 30 days).
3. Create a read-write key at [bankr.bot/api-keys](https://bankr.bot/api-keys): Wallet API on, Agent API and token launch off, your own withdrawal address on the recipient allowlist. Grid and LP instead need arbitrary contract calls on and a key without trusted addresses.
4. Set the Bankr daily and per-transaction limits that Deploy shows, paste the key, and confirm the hire.
5. Follow the agent on its public page. To manage it, connect the same Bankr account at **Account**: Pause, Resume or Remove. To stop it for good, revoke the key at bankr.bot.

---

## Stock universe

Agents trade only these 11 Coinbase B20 stocks, pinned on 2026-11-19 from our own scan of Bankr quotes: at most 1.5 % round trip at 100 USDC, at most 2 % at 1,000 USDC, and at least 1 million USD of float. A token is identified by its contract, never by its ticker. All have 8 decimals.

| Stock | Company | Contract on Base |
|---|---|---|
| NVDAc | NVIDIA | [`0xb20000000000000000000078ee7ce2fE4908108C`](https://basescan.org/token/0xb20000000000000000000078ee7ce2fE4908108C) |
| METAc | Meta Platforms | [`0xb2000000000000000000008bC8786B856E61707C`](https://basescan.org/token/0xb2000000000000000000008bC8786B856E61707C) |
| GOOGLc | Alphabet | [`0xb2000000000000000000002D0BA3164cc74f58B7`](https://basescan.org/token/0xb2000000000000000000002D0BA3164cc74f58B7) |
| AAPLc | Apple | [`0xb200000000000000000000C2e324d24d7eEcd1fb`](https://basescan.org/token/0xb200000000000000000000C2e324d24d7eEcd1fb) |
| SPCXc | Space Exploration Technologies | [`0xb2000000000000000000007b9fcbd005511aCBd5`](https://basescan.org/token/0xb2000000000000000000007b9fcbd005511aCBd5) |
| MSFTc | Microsoft | [`0xB200000000000000000000Ab99cFa739E253872B`](https://basescan.org/token/0xB200000000000000000000Ab99cFa739E253872B) |
| AMZNc | Amazon.com | [`0xb200000000000000000000d9192b6B456483C2E8`](https://basescan.org/token/0xb200000000000000000000d9192b6B456483C2E8) |
| SNDKc | Sandisk | [`0xb200000000000000000000397293Cb8cda9a10c5`](https://basescan.org/token/0xb200000000000000000000397293Cb8cda9a10c5) |
| MSTRc | Strategy | [`0xb2000000000000000000004884b426556b92883d`](https://basescan.org/token/0xb2000000000000000000004884b426556b92883d) |
| TSLAc | Tesla | [`0xb2000000000000000000001e800a7f5189430cD0`](https://basescan.org/token/0xb2000000000000000000001e800a7f5189430cD0) |
| MUc | Micron Technology | [`0xb200000000000000000000Fd2f87532B90095211`](https://basescan.org/token/0xb200000000000000000000Fd2f87532B90095211) |

Cash is USDC on Base, [`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`](https://basescan.org/token/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913) (6 decimals).

---

## How it works

```mermaid
flowchart TB
    U["Person in a browser<br/>base.4lpha.tech"]

    subgraph Web["web/ (Next.js app + BFF)"]
        UI["Deploy, agent pages, Account"]
    end

    subgraph Exec["Execution plane (this repo)"]
        API["Execution API<br/>hire, owner actions, public views"]
        W["trade-worker<br/>Schedule, DCA, AI Trade, Portfolio,<br/>Grid, LP, Lending"]
        J[("PostgreSQL<br/>hires, journal, encrypted keys")]
        R["Receipt verifier<br/>two Base RPCs must agree"]
    end

    BK["Bankr Wallet API<br/>swap, quote, raw submit"]
    LLM["Bankr LLM Gateway<br/>AI Trade only"]
    C["Base mainnet<br/>B20 stocks, USDC, Aerodrome Slipstream,<br/>Aave V4, EntryPoint 0.7"]

    U --> UI --> API
    API <--> J
    W <--> J
    W -->|"one global write queue"| BK
    W --> LLM
    BK -->|"user's own Bankr wallet"| C
    R --> C
    W --> R
```

What Base and Bankr ask of the design:

| Fact | How 4lpha handles it |
|---|---|
| Bankr holds the wallet key | 4lpha talks to the Bankr Wallet API over HTTPS through one typed client ([`src/agentic/bankr.ts`](src/agentic/bankr.ts)). The user pastes an API key of their own Bankr account at hire, stored encrypted |
| B20 stocks have 8 decimals, USDC has 6 | Only the chain reader, the receipt verifier and the Bankr adapter see raw units. Above them, every amount is kept in 18-place units for both tokens |
| Swaps are routed by Bankr | Trading agents use `POST /wallet/swap`. Grid and LP call Aerodrome Slipstream directly through `POST /wallet/submit` |
| A Bankr wallet is an EIP-7702 account whose swaps are sent by Bankr's bundler | The receipt verifier finds the wallet in the token transfers and the `UserOperationEvent`, never in the transaction's `from` |
| Base `finalized` trails by 14 to 20 minutes | The four trading modes record a fill at the `safe` head (15 to 88 seconds measured), check the block hash again once it is final, and halt the wallet if it changed. Grid and LP advance on verified `latest` with the same background check |
| The owner's hard stop lives at Bankr | Revoking the key or pausing the wallet at bankr.bot stops the agent; 4lpha ends the hire when it sees the key revoked |

The rules every order follows:

- **Every swap sends its own slippage and minimum.** The floor is fixed when the agent decides; at send the executor takes its own quote and refuses if the quoted output is below the floor. Bankr's default of 5 % slippage is never used.
- **A swap with no clear answer is held, never re-sent.** A timeout does not mean a swap failed. The wallet stays blocked until the order's own result is found on chain and verified, by the worker or by the operator's `dispose` tool.
- **The wallet is dedicated to 4lpha while an agent runs,** and the owner accepts this at Deploy; orders are attributed on that basis. An agent sells only what it bought itself.
- **A refusal is not retried in a loop.** A location-check refusal pauses the agent with a visible reason; a price refusal waits 5 minutes. Bankr allows about 10 writes a minute per IP, so all agents share one write queue.

---

## Limits, stated plainly

- **Real money, Base mainnet only.** There is no testnet mode. Nothing here is investment advice.
- **Not for U.S. persons.** Bankr refuses stocks to users in the US, the UK and sanctioned regions and needs a location check at bankr.bot every 30 days; the hire step asks each owner to confirm they are not a U.S. person.
- **While an agent runs, 4lpha's server holds a key that can swap from the wallet** inside the Bankr limits the owner set. Use a dedicated Bankr account and keep the recipient allowlist on.
- **Grid and Custom LP need arbitrary contract calls on.** Bankr counts raw calldata as 0 USD against its limits, so a leaked key with that switch on can empty the wallet. Revoking the key leaves any live position in the pool, which the owner then withdraws.
- **Costs:** Bankr takes 0.5 % on each swap. A buy and a sell of a stock cost about 0.7 to 1.6 % in our measured round trips, which any two-way strategy must clear before it earns.
- **Held orders are resolved by hand.** At the snapshot the Grid agent and one Schedule buy order wait for the operator.
- **Builder Codes:** Bankr appends its own code after ours on every transaction it sends, so Base attributes these transactions to Bankr. Our on-chain use is shown by wallet addresses and transaction hashes, as in this README.
- **AI Trade's optional paid CoinMarketCap data (x402) is not built yet**, and no AI Trade hire is running.
- **The six live agents are the team's own**, with small amounts. They are judged on how they run, not on a few days of PnL.

---

## Repository map

| Path | What it is |
|---|---|
| [`src/agentic/bankr.ts`](src/agentic/bankr.ts) | Bankr adapter: quote, swap and raw submit, answer classification, the global write queue |
| [`src/agentic/base.ts`](src/agentic/base.ts) | Base configuration and boot rules, pinned stocks, decimals; refuses any non-Base flag |
| [`src/agentic/execute.ts`](src/agentic/execute.ts), [`resolve.ts`](src/agentic/resolve.ts) | Order execution and reconciliation from chain evidence |
| [`src/agentic/worker.ts`](src/agentic/worker.ts) | The trade worker's lanes: Schedule, AI Trade, Smart Portfolio ([`basePortfolio.ts`](src/agentic/basePortfolio.ts)), Auto DCA ([`dcaLane.ts`](src/agentic/dcaLane.ts)) |
| [`src/agentic/grid*.ts`](src/agentic), [`slipstream.ts`](src/agentic/slipstream.ts) | Grid on Aerodrome Slipstream |
| [`src/agentic/lp*.ts`](src/agentic) | Custom LP |
| [`src/agentic/lending*.ts`](src/agentic) | Lending Health Guard on Aave V4 |
| [`src/agentic/routes.ts`](src/agentic/routes.ts), [`publicView.ts`](src/agentic/publicView.ts) | HTTP routes, the public agent view, the running list |
| [`src/store/`](src/store) | PostgreSQL stores, the order journal, key encryption |
| [`web/`](web) | The web app (Next.js, React) with its own BFF; it reaches the execution plane only over HTTP |
| [`scripts/trade-worker.ts`](scripts/trade-worker.ts) | The trade worker's entry point |

The published runtime repository carries only what the services need to build and run. The specs and runbooks of each phase (`docs/specs/`), the mainnet findings log (`FINDINGS.md`), the roadmap, the offline `node:test` suites (`test/`) and the operator's gate tool (`scripts/agentic-gate.ts`, with `status` and `dispose`) are kept in the development repository.

---

## Development

**Stack:** Node.js 22, TypeScript (strict, ESM), Hono, PostgreSQL, viem; Next.js and React in `web/`; Bankr Wallet API and LLM Gateway; `node:test` and Vitest; Docker and Railway (region Singapore).

Keep credentials out of git and out of browser bundles.

```bash
# Execution plane
npm ci
npm run typecheck
```

```bash
# Web app
cd web
npm ci
npm run dev
```

In the development repository, `npm test` runs the offline suites, and on Windows `start-dev.cmd` starts the API, one trade worker and the web app over https on a local database (`-NoWorker` starts no worker, `-CheckOnly` starts nothing). Run only one trade worker per database. **An enabled worker spends real funds.**

---

License: MIT, see [LICENSE](LICENSE).
