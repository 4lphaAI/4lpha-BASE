import { createPublicClient, http, keccak256, stringToBytes, parseAbi, parseUnits, decodeFunctionData, encodeFunctionData, decodeEventLog, decodeAbiParameters, encodeAbiParameters,
  toEventSelector, toHex, type AbiEvent, type Address, type Chain, type Hex } from "viem";
import { bsc, base as baseChain } from "viem/chains";
import { entryPoint07Abi } from "viem/account-abstraction";
import { BASE_CHAIN_ID, BASE_ENTRYPOINT_07, BASE_USDC, HANDLE_OPS_07, EP07_ACCOUNT_DEPLOYED, EP07_BEFORE_EXECUTION, EP07_DEPOSITED, EP07_POST_OP_REVERT_REASON,
  EP07_USER_OPERATION_EVENT, EP07_USER_OPERATION_PREFUND_TOO_LOW, EP07_USER_OPERATION_REVERT_REASON, BASE_RECEIPT_WAIT_MS, baseLaneFactor, baseToLane, baseTokenDecimals, type BaseAgenticConfig } from "./base.js";
import { bankrHash, bankrIdempotencyKey, bankrRequestDigest, bankrSwapFields } from "./bankr.js";
import { acquireAgenticFence } from "./obligations.js";
import { createTradfiV2ReceiptReader, type TradfiLatestReceiptObservation, type TradfiReceiptLog, type TradfiReceiptObservation } from "../trade/receipt.js";
import type { TradeReceiptFill } from "../trade/execute.js";
import type { ExecutionJournal, JournalResolutionEvidence } from "../store/journal.js";
import { encodeJsonbParam } from "../store/codec.js";
import type { TradePositionStore } from "../store/tradePositions.js";
import { USDT_56 } from "../trade/settlement.js";
import { isTradeScheduleSettings } from "../trade/settings.js";
import { CMC_PERMIT2 } from "../trade/cmcCapability.js";
import { AGENTIC_RECEIPT_TAG, agenticAddress, isFinalityCandidate, type AgenticOrder, type AgenticFence, type BoundBlock, type FinalCheckInput } from "./domain.js";
import { type BawRunner, bawOrderId } from "./baw.js";
import { decryptAgenticSession, type AgenticStore } from "./store.js";
import { EARN_PRODUCTS, EARN_USDT, type EarnProtocol } from "./earnAdapter.js";
import { venusWei } from "./earn.js";
import { agreedBaseHead, canonicalBlock, inBaseHistory, numberedBaseHeader, type AgreedHeader, type ReceiptHead } from "./baseHistory.js";
import { gridShapeOf } from "./grid.js";
import { isGridArmSwap, type GridArmLatestWitness } from "./gridArmLatest.js";

export type { AgreedHeader } from "./baseHistory.js";
type BlockHashAnswer = { kind: "pending" } | { kind: "hash"; hash: Hex } | { kind: "unavailable" };

function boundIdentity(row: AgenticOrder): { number: bigint; hash: Hex } | null {
  const block = row.boundBlock;
  if (block == null || typeof block.number !== "string" || !/^\d{1,78}$/u.test(block.number)) return null;
  const hash = bankrHash(block.hash);
  return hash === null ? null : { number: BigInt(block.number), hash };
}

const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)",
  "function symbol() view returns (string)", "function uiMultiplier() view returns (uint256)", "function approve(address,uint256) returns (bool)"]);
const TRANSFER = keccak256(stringToBytes("Transfer(address,address,uint256)"));
const APPROVAL = keccak256(stringToBytes("Approval(address,address,uint256)"));
/** bStock companion event emitted with each bStock Transfer (3 topics, 2 data words), seen in buy tx 0x819312ad1a1df0b94411d74750ae895aaa7b9ea514d9504bd39631bddf040129 log 229. */
const BSTOCK_COMPANION_EVENT = "0x0226a2f5c1ae0e071aeec3d4ebafcefdc5c549be11f40ed27e76e802acccf374";
const V3_POOL = parseAbi(["function token0() view returns (address)", "function token1() view returns (address)", "function fee() view returns (uint24)",
  "function tickSpacing() view returns (int24)", "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint32 feeProtocol, bool unlocked)"]);
/** AGENTIC-EARN-SPEC 3.2: the supply-side reads of the two Earn products (vUSDT: balance x stored exchange rate; Aave aToken: balance), and the pin reads that name each receipt token's underlying and pool. */
const EARN_ABI = parseAbi(["function underlying() view returns (address)", "function UNDERLYING_ASSET_ADDRESS() view returns (address)", "function POOL() view returns (address)",
  "function exchangeRateStored() view returns (uint256)"]);
/** The Aave v3 `getReserveData` return struct; `aTokenAddress` is word 8 of the return data counted from zero (word 9 is the stable debt token). */
const AAVE_POOL = [{ type: "function", name: "getReserveData", stateMutability: "view", inputs: [{ name: "asset", type: "address" }],
  outputs: [{ type: "tuple", components: [{ name: "configuration", type: "uint256" }, { name: "liquidityIndex", type: "uint128" }, { name: "currentLiquidityRate", type: "uint128" },
    { name: "variableBorrowIndex", type: "uint128" }, { name: "currentVariableBorrowRate", type: "uint128" }, { name: "currentStableBorrowRate", type: "uint128" },
    { name: "lastUpdateTimestamp", type: "uint40" }, { name: "id", type: "uint16" }, { name: "aTokenAddress", type: "address" }, { name: "stableDebtTokenAddress", type: "address" },
    { name: "variableDebtTokenAddress", type: "address" }, { name: "interestRateStrategyAddress", type: "address" }, { name: "accruedToTreasury", type: "uint128" },
    { name: "unbacked", type: "uint128" }, { name: "isolationModeTotalDebt", type: "uint128" }] }] }] as const;
type AgenticMinedReceipt<Observation = TradfiReceiptObservation | TradfiLatestReceiptObservation> = { observation: Observation; from: Address; to: Address; input: Hex; senderNonce?: number; nativeValue?: bigint };
export type AgenticReceipt = AgenticMinedReceipt<TradfiReceiptObservation>;
export type AgenticLatestReceipt = AgenticMinedReceipt<TradfiLatestReceiptObservation>;
/** Both RPCs agreed on every value at one common finalized block (rule 8). */
export type AgenticEarnBalances = { block: bigint; usdt: bigint; vBalance: bigint; vRate: bigint; venusWei: bigint; aaveWei: bigint };
export type AgenticEarnPins = Readonly<Record<EarnProtocol, boolean>>;
/** A pinned Pancake V3 pool read on the two RPCs at their common finalized block (Agentic DCA, AGENTIC-DCA-SPEC 3.1). */
export type AgenticPoolState = { token0: Address; token1: Address; fee: number; tickSpacing: number; sqrtPriceX96: bigint; tick: number; block: bigint };
export type AgenticChain = {
  at?(head: ReceiptHead): AgenticChain;
  block?(tag?: ReceiptHead): Promise<AgreedHeader>;
  blockHashAt?(number: bigint, finalized?: AgreedHeader): Promise<BlockHashAnswer>;
  entryPointNonce?(W: Address, key: bigint, finalized: AgreedHeader): Promise<bigint>;
  balance(W: Address, token: Address | null): Promise<bigint>;
  metadata(token: Address): Promise<{ decimals: number; symbol: string }>;
  multiplier(token: Address): Promise<bigint>;
  code(W: Address): Promise<Hex>;
  nonce(W: Address): Promise<bigint>;
  receipt(hash: Hex): Promise<AgenticReceipt | null>;
  /** GRID-OPEN-LATEST-SPEC: the explicit Base Grid half-swap reader. General resolution uses `receipt`. */
  receiptLatest?(hash: Hex): Promise<AgenticLatestReceipt | null>;
  /** Optional so the Agentic AI and Schedule fixtures stay valid; a missing method is a failed pool read for the DCA lane (fail closed). */
  poolState?(pool: Address): Promise<AgenticPoolState>;
  /** Optional for the same reason; a missing or throwing method is a failed read for Earn (no action, the sign-out waits). */
  earnBalances?(W: Address): Promise<AgenticEarnBalances>;
  earnPins?(): Promise<AgenticEarnPins>;
  /** CORE-SPEC 6.1 (Base only, the `dispose` dry run): W's EntryPoint operations and token flows since `fromBlock`; null is "evidence unavailable". */
  entryPointLogs?(W: Address, fromBlock: bigint, tokens: readonly Address[], through?: AgreedHeader, chunkSize?: 100 | 2000, diagnostic?: (reason: string) => void): Promise<readonly AgenticChainLog[] | null>;
  /** CORE-SPEC 7.1 (Base only): the pre-send anchor, `min(latest_1, latest_2) - 1` on the two RPCs, both answering chain id 8453. Absent or throwing: the executor seals. */
  anchor?(): Promise<bigint>;
  portfolioBuyCandidate?(wallet: Address, anchor: bigint, startMs: number, endMs: number, diagnostic?: (reason: string) => void, spendToken?: Address): Promise<(AgenticChainLog & { windowEnd?: AgreedHeader }) | null>;
  /** TRADING-INSTANT-SPEC 4.6: a Base balance at the instance's head, at or above the receipt watermark. */
  balanceFrom?(W: Address, token: Address, after: bigint, dependencies?: readonly BoundBlock[]): Promise<bigint | null>;
  /**
   * PORTFOLIO-SPEC 4.3 (Base only): every token's balance at one common block `n` of the two RPCs, in lane units and in
   * the order given; null when `n < after`, when the two RPCs disagree, or on any throw. One valuation reads its cash and all its stocks here.
   */
  balancesFrom?(W: Address, tokens: readonly Address[], after: bigint, dependencies?: readonly BoundBlock[]): Promise<{ block: bigint; blockHash?: Hex; balances: readonly bigint[] } | null>;
  /**
   * HIRE-FLOW-SPEC 2.1 (HF-D3, amending FUNDING-READ-SPEC 2.1): the hire's funding balances, USDC in lane units and ETH in wei,
   * both read by hash at one common `latest` header of the two RPCs; any disagreement throws.
   */
  fundingBalances?(W: Address): Promise<{ usdcLane: bigint; ethWei: bigint; block: bigint }>;
};
/** One log of `entryPointLogs`, as both RPCs returned it. */
export type AgenticChainLog = { address: Address; topics: readonly Hex[]; data: Hex; blockNumber: bigint; blockHash: Hex; transactionHash: Hex; logIndex: bigint };

/** TRADING-INSTANT-SPEC 4.6: a missing committed receipt block makes the wallet's balance unavailable. */
export function committedSwapBlock(orders: readonly AgenticOrder[]): bigint | null {
  let highest = 0n;
  for (const order of orders) {
    if (order.kind !== "swap" || order.outcome !== "committed") continue;
    const block = (order.evidence as { proof?: { observation?: { receipt?: { blockNumber?: unknown } } } } | null)?.proof?.observation?.receipt?.blockNumber;
    if (typeof block !== "bigint" || block < 0n) return null;
    if (block > highest) highest = block;
  }
  return highest;
}

export function portfolioDependencies(orders: readonly AgenticOrder[]): BoundBlock[] {
  return orders.flatMap(o => isFinalityCandidate(o) && o.boundBlock ? [o.boundBlock] : []);
}

/**
 * CORE-SPEC 6.1. Without `base` this is the BSC reader exactly. With the Base configuration: viem `base` and chain id 8453;
 * balances scaled to lane units and metadata checked against the boundary table (5.2), so no raw 6- or 8-place amount
 * reaches a lane; the multiplier is a constant (a Bankr swap counts token units, FINDINGS 1.17, 1.19); receipts carry the
 * per-log identity of 6.4; and the Pancake, Venus and Aave reads are absent so their callers fail closed.
 */
export function createAgenticChain(rpcUrls: readonly string[], base?: BaseAgenticConfig): AgenticChain {
  const urls = rpcUrls.slice(0, 2);
  if (new Set(urls).size !== 2) throw new Error("AGENTIC_RPC_REQUIREMENTS");
  const chainId = base === undefined ? 56 : BASE_CHAIN_ID;
  const rpcChain: Chain = base === undefined ? bsc : baseChain;
  const clients = urls.map(url => createPublicClient({ chain: rpcChain, transport: http(url, { timeout: 15_000, retryCount: 0 }) }));
  const reader = createTradfiV2ReceiptReader({ rpcUrls: urls, ...(base === undefined ? {} : { network: { chain: rpcChain, chainId: BASE_CHAIN_ID }, clients }) });
  async function block(tag: "finalized" | "safe" = "finalized"): Promise<bigint> {
    const ids = await Promise.all(clients.map(c => c.getChainId()));
    if (ids.some(id => id !== chainId)) throw new Error("AGENTIC_RPC_DISAGREEMENT");
    const heads = await Promise.all(clients.map(c => c.getBlock({ blockTag: tag })));
    if (heads.some(h => typeof h.number !== "bigint" || h.hash == null)) throw new Error("AGENTIC_RPC_DISAGREEMENT");
    const number = heads.reduce((n, h) => h.number! < n ? h.number! : n, heads[0]!.number!);
    const common = await Promise.all(clients.map(c => c.getBlock({ blockNumber: number })));
    if (common.some(b => b.number !== number || b.hash == null || b.hash !== common[0]!.hash)) throw new Error("AGENTIC_RPC_DISAGREEMENT");
    return number;
  }
  function agree<T extends string | number | bigint>(values: T[]): T {
    if (values.length !== 2 || values[0] !== values[1]) throw new Error("AGENTIC_RPC_DISAGREEMENT");
    return values[0]!;
  }
  async function receipt<O extends TradfiReceiptObservation | TradfiLatestReceiptObservation>(hash: Hex, read: (hash: Hex) => Promise<O | null>): Promise<AgenticMinedReceipt<O> | null> {
    try {
      const observation = await read(hash);
      if (observation === null) return null;
      const txs = await Promise.all(clients.map(c => c.getTransaction({ hash })));
      const first = txs[0]!;
      if (first.to === null || txs.some(t => t.from.toLowerCase() !== first.from.toLowerCase() || t.to?.toLowerCase() !== first.to?.toLowerCase()
        || t.input !== first.input || t.blockHash !== observation.receipt.blockHash || t.blockNumber !== observation.receipt.blockNumber
        || t.hash.toLowerCase() !== hash.toLowerCase())) return null;
      if ("latestBlock" in observation && txs.some(t => t.to?.toLowerCase() !== observation.transaction.to?.toLowerCase()
        || t.input.toLowerCase() !== observation.transaction.input.toLowerCase()
        || t.transactionIndex === null || BigInt(t.transactionIndex) !== observation.transaction.transactionIndex)) return null;
      if (txs.some(t => t.nonce !== first.nonce || t.value !== first.value)) return null;
      return { observation, from: agenticAddress(first.from), to: agenticAddress(first.to), input: first.input, senderNonce: first.nonce, nativeValue: first.value };
    } catch { return null; }
  }
  const chain: AgenticChain = {
    async balance(W, token) { const n = await block(); return agree(await Promise.all(clients.map(c => token === null
      ? c.getBalance({ address: W, blockNumber: n }) : c.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [W], blockNumber: n })))); },
    async metadata(token) { const n = await block(); const decimals = agree(await Promise.all(clients.map(c => c.readContract({ address: token, abi: ERC20, functionName: "decimals", blockNumber: n }))));
      const symbol = agree(await Promise.all(clients.map(c => c.readContract({ address: token, abi: ERC20, functionName: "symbol", blockNumber: n })))); return { decimals, symbol }; },
    async multiplier(token) { const n = await block(); return agree(await Promise.all(clients.map(c => c.readContract({ address: token, abi: ERC20, functionName: "uiMultiplier", blockNumber: n })))); },
    async code(W) { const n = await block(); return agree(await Promise.all(clients.map(async c => await c.getCode({ address: W, blockNumber: n }) ?? "0x"))); },
    async nonce(W) { const n = await block(); return BigInt(agree(await Promise.all(clients.map(c => c.getTransactionCount({ address: W, blockNumber: n }))))); },
    async poolState(pool) {
      const n = await block();
      const read = async <T extends string | number | bigint>(work: (c: (typeof clients)[number]) => Promise<T>): Promise<T> => agree(await Promise.all(clients.map(work)));
      const slots = await Promise.all(clients.map(c => c.readContract({ address: pool, abi: V3_POOL, functionName: "slot0", blockNumber: n })));
      const sqrtPriceX96 = agree(slots.map(slot => slot[0])), tick = agree(slots.map(slot => Number(slot[1])));
      return { token0: agenticAddress(await read(c => c.readContract({ address: pool, abi: V3_POOL, functionName: "token0", blockNumber: n }))),
        token1: agenticAddress(await read(c => c.readContract({ address: pool, abi: V3_POOL, functionName: "token1", blockNumber: n }))),
        fee: await read(c => c.readContract({ address: pool, abi: V3_POOL, functionName: "fee", blockNumber: n })),
        tickSpacing: await read(c => c.readContract({ address: pool, abi: V3_POOL, functionName: "tickSpacing", blockNumber: n })),
        sqrtPriceX96, tick, block: n };
    },
    async earnBalances(W) {
      const n = await block();
      const venus = EARN_PRODUCTS.find(p => p.protocol === "venus")!.receiptToken, aave = EARN_PRODUCTS.find(p => p.protocol === "aave-v3")!.receiptToken;
      const read = async (address: Address, functionName: "balanceOf", args: [Address]): Promise<bigint> => agree(await Promise.all(clients.map(c =>
        c.readContract({ address, abi: ERC20, functionName, args, blockNumber: n }))));
      const usdt = await read(EARN_USDT, "balanceOf", [W]), vBalance = await read(venus, "balanceOf", [W]), aaveWei = await read(aave, "balanceOf", [W]);
      const vRate = agree(await Promise.all(clients.map(c => c.readContract({ address: venus, abi: EARN_ABI, functionName: "exchangeRateStored", blockNumber: n }))));
      return { block: n, usdt, vBalance, vRate, venusWei: venusWei(vBalance, vRate), aaveWei };
    },
    async earnPins() {
      const n = await block();
      const venus = EARN_PRODUCTS.find(p => p.protocol === "venus")!, aave = EARN_PRODUCTS.find(p => p.protocol === "aave-v3")!;
      const same = async (work: (c: (typeof clients)[number]) => Promise<string>): Promise<string | null> => {
        try { return agenticAddress(agree(await Promise.all(clients.map(work)))); } catch { return null; }
      };
      const venusOk = await same(c => c.readContract({ address: venus.receiptToken, abi: EARN_ABI, functionName: "underlying", blockNumber: n })) === EARN_USDT;
      const aaveOk = await same(c => c.readContract({ address: aave.receiptToken, abi: EARN_ABI, functionName: "UNDERLYING_ASSET_ADDRESS", blockNumber: n })) === EARN_USDT
        && await same(c => c.readContract({ address: aave.receiptToken, abi: EARN_ABI, functionName: "POOL", blockNumber: n })) === aave.pool
        && await same(async c => (await c.readContract({ address: aave.pool!, abi: AAVE_POOL, functionName: "getReserveData", args: [EARN_USDT], blockNumber: n })).aTokenAddress) === aave.receiptToken;
      return { venus: venusOk, "aave-v3": aaveOk };
    },
    receipt: hash => receipt(hash, reader.readFinalized),
  };
  if (base === undefined) return chain;
  const finalized = at("finalized"), safe = at("safe"), latest = at("latest");
  return finalized;

  function at(headTag: ReceiptHead): AgenticChain {
    const read = <T extends string | number | bigint>(work: (c: (typeof clients)[number]) => Promise<T>): Promise<T> =>
      Promise.all(clients.map(work)).then(agree);
    const readHead = (tag = headTag) => agreedBaseHead(clients, tag);
    const pinnedBalance = (W: Address, token: Address, header: AgreedHeader) => read(c => c.readContract({
      address: token, abi: ERC20, functionName: "balanceOf", args: [W], ...canonicalBlock(header.hash) }));
    const receiptReader = headTag === "finalized" ? reader
      : createTradfiV2ReceiptReader({ rpcUrls: urls, clients, network: { chain: baseChain, chainId: BASE_CHAIN_ID }, head: headTag });
    return {
    at: head => head === "latest" ? latest : head === "safe" ? safe : finalized,
    block: readHead,
    async portfolioBuyCandidate(wallet, anchor, startMs, endMs, diagnostic, spendToken = BASE_USDC) {
      const stop = (reason: string) => { diagnostic?.(reason); return null; };
      const final = await readHead();
      if (final.number <= anchor) return stop(`waiting-${headTag}-anchor`);
      // Bound work even if this order is revisited days later. Require the whole send window to be final.
      const end = final.number > anchor + 2_000n ? await numberedBaseHeader(clients, anchor + 2_000n) : final;
      if (end !== final && !await inBaseHistory(clients, end, final, end)) return null;
      const timestamp = (hash: Hex) => read(async c => {
        const block = await c.getBlock({ blockHash: hash });
        if (block.hash?.toLowerCase() !== hash || typeof block.timestamp !== "bigint") throw new Error("AGENTIC_RPC_DISAGREEMENT");
        return block.timestamp;
      });
      if (await timestamp(end.hash) <= BigInt(Math.floor(endMs / 1000))) return stop(`waiting-${headTag}-window`);
      let upper = end, low = anchor;
      while (upper.number - low > 100n) {
        const mid = await numberedBaseHeader(clients, (low + upper.number) / 2n);
        if (await timestamp(mid.hash) > BigInt(Math.floor(endMs / 1000))) upper = mid;
        else low = mid.number;
      }
      if (upper !== end && !await inBaseHistory(clients, upper, final, upper)) return null;
      let logFailure: string | undefined;
      let ops = await finalized.entryPointLogs!(wallet, anchor, [spendToken], upper, 100, reason => { logFailure = reason; });
      if (ops === null && (logFailure === "rpc-log-limit" || logFailure === "rpc-log-unavailable")) {
        // The receipt RPCs can serve a finalized transaction but refuse eth_getLogs. The
        // independent readers must agree over the same finalized range, including its end hash.
        const archiveUrls = ["https://base-rpc.publicnode.com", "https://base.gateway.tenderly.co"];
        const archive = createAgenticChain(archiveUrls, base);
        const head = await archive.block!(headTag);
        const boundary = await archive.blockHashAt!(upper.number, head);
        if (boundary.kind !== "hash" || boundary.hash !== upper.hash) return stop(`archive-${headTag}-boundary-unverified`);
        ops = await archive.entryPointLogs!(wallet, anchor, [spendToken], upper, 100, diagnostic);
        if (ops === null) return stop("archive-log-unavailable");
      }
      if (ops === null && logFailure) return stop(logFailure);
      if (ops === null || ops.length > 64) return null;
      let candidate: AgenticChainLog | null = null;
      for (const op of ops) {
        const entryPoint = lower(op.address) === lower(BASE_ENTRYPOINT_07) && op.topics[0] === EP07_USER_OPERATION_EVENT;
        const debit = lower(op.address) === lower(spendToken) && op.topics[0] === TRANSFER && op.topics[1] && namesWallet(op.topics[1], wallet);
        if (!entryPoint && !debit) continue;
        const second = await timestamp(op.blockHash);
        if (second < BigInt(Math.floor(startMs / 1000)) || second > BigInt(Math.floor(endMs / 1000))) continue;
        if (candidate !== null && (candidate.transactionHash !== op.transactionHash || entryPoint && candidate.topics[0] === EP07_USER_OPERATION_EVENT)) return null;
        // A bundled swap also has a USDC debit. Keep the operation event as its identity.
        if (candidate === null || entryPoint) candidate = op;
      }
      if (headTag === "latest" && !await inBaseHistory(clients, upper, await readHead())) return stop("window-replaced");
      return candidate ? { ...candidate, windowEnd: upper } : stop("no-wallet-operation-in-window");
    },
    ...(headTag === "safe" ? {} : {
      async blockHashAt(number: bigint, F?: AgreedHeader): Promise<BlockHashAnswer> {
        try {
          const header = F ?? await readHead();
          if (number > header.number) return { kind: "pending" };
          const numbered = await numberedBaseHeader(clients, number);
          return await inBaseHistory(clients, numbered, header, numbered) ? { kind: "hash", hash: numbered.hash } : { kind: "unavailable" };
        } catch { return { kind: "unavailable" }; }
      },
      entryPointNonce: (W: Address, key: bigint, F: AgreedHeader) => read(c => c.readContract({
        address: BASE_ENTRYPOINT_07, abi: entryPoint07Abi, functionName: "getNonce", args: [W, key], ...canonicalBlock(F.hash) })),
    }),
    async balance(W, token) {
      const factor = baseLaneFactor(token), header = await readHead();
      return token === null ? read(c => c.getBalance({ address: W, ...canonicalBlock(header.hash) })) : await pinnedBalance(W, token, header) * factor;
    },
    async metadata(token) {
      const expected = baseTokenDecimals(token), pin = canonicalBlock((await readHead()).hash);
      const decimals = await read(c => c.readContract({ address: token, abi: ERC20, functionName: "decimals", ...pin }));
      if (decimals !== expected) throw new Error("AGENTIC_TOKEN_DECIMALS");
      const symbol = await read(c => c.readContract({ address: token, abi: ERC20, functionName: "symbol", ...pin }));
      return { decimals: 18, symbol };
    },
    async multiplier(token) { if (baseTokenDecimals(token) !== 8) throw new Error("AGENTIC_TOKEN_UNPINNED"); return 10n ** 18n; },
    async code(W) { const pin = canonicalBlock((await readHead()).hash); return read(async c => await c.getCode({ address: W, ...pin }) ?? "0x"); },
    async nonce(W) { const pin = canonicalBlock((await readHead()).hash); return BigInt(await read(c => c.getTransactionCount({ address: W, ...pin }))); },
    receipt: hash => receipt(hash, receiptReader.readFinalized),
    ...(headTag === "finalized" ? { receiptLatest: (hash: Hex) => receipt(hash, reader.readLatest) } : {}),
    async balanceFrom(W, token, after, dependencies) {
      const factor = baseLaneFactor(token), header = await readHead();
      if (header.number < after) return null;
      for (const block of dependencies ?? []) if (!await inBaseHistory(clients, { number: BigInt(block.number), hash: block.hash }, header)) return null;
      return await pinnedBalance(W, token, header) * factor;
    },
    // PORTFOLIO-SPEC 4.3: the block is chosen once, before the first balance, so an owner swap between two reads is seen on both sides or neither.
    async balancesFrom(W, tokens, after, dependencies) {
      try {
        const factors = tokens.map(token => baseLaneFactor(token)), header = await readHead();
        if (header.number < after) return null;
        for (const block of dependencies ?? []) if (!await inBaseHistory(clients, { number: BigInt(block.number), hash: block.hash }, header)) return null;
        const balances: bigint[] = [];
        for (const [index, token] of tokens.entries()) {
          balances.push(await pinnedBalance(W, token, header) * factors[index]!);
        }
        return { block: header.number, ...(headTag === "latest" ? { blockHash: header.hash } : {}), balances };
      } catch { return null; }
    },
    // HIRE-FLOW-SPEC 2.1: the two RPCs' `safe` heads trailed `latest` by up to 115 s on 2026-12-02, so funding reads the agreed `latest`
    // header (whatever this view's own tag), by hash, so neither RPC can answer from another block.
    // Audit H01: the common header is the lower of the two `latest` heads, which both RPCs serve with one hash; the higher RPC is never
    // asked for blocks above the lower one's head (a lagging node answers null there), and its `requireCanonical` read below still has
    // to accept that hash as part of its own canonical chain.
    async fundingBalances(W) {
      const ids = await Promise.all(clients.map(c => c.getChainId()));
      if (ids.some(id => id !== BASE_CHAIN_ID)) throw new Error("AGENTIC_RPC_DISAGREEMENT");
      const heads = await Promise.all(clients.map(c => c.getBlock({ blockTag: "latest" })));
      if (heads.some(h => typeof h.number !== "bigint" || h.hash == null)) throw new Error("AGENTIC_RPC_DISAGREEMENT");
      const number = heads.reduce((n, h) => h.number! < n ? h.number! : n, heads[0]!.number!);
      const header = await numberedBaseHeader(clients, number);
      if (heads.some(h => h.number === number && h.hash!.toLowerCase() !== header.hash)) throw new Error("AGENTIC_RPC_DISAGREEMENT");
      const factor = baseLaneFactor(BASE_USDC), pin = canonicalBlock(header.hash);
      const [usdc, ethWei] = await Promise.all([
        read(c => c.readContract({ address: BASE_USDC, abi: ERC20, functionName: "balanceOf", args: [W], ...pin })),
        read(c => c.getBalance({ address: W, ...pin })),
      ]);
      return { usdcLane: usdc * factor, ethWei, block: header.number };
    },
    async anchor() {
      const ids = await Promise.all(clients.map(c => c.getChainId()));
      if (ids.some(id => id !== chainId)) throw new Error("AGENTIC_RPC_DISAGREEMENT");
      const heads = await Promise.all(clients.map(c => c.getBlockNumber({ cacheTime: 0 })));
      return (heads[0]! < heads[1]! ? heads[0]! : heads[1]!) - 1n;
    },
    async entryPointLogs(W, fromBlock, tokens, through, chunkSize = 2000, diagnostic) {
      try {
        const header = through ?? await readHead(), head = header.number;
        const wallet = ("0x" + W.slice(2).toLowerCase().padStart(64, "0")) as Hex;
        const filters = [{ address: [BASE_ENTRYPOINT_07], topics: [EP07_USER_OPERATION_EVENT, null, wallet] }];
        if (tokens.length > 0) filters.push({ address: [...tokens], topics: [TRANSFER, wallet] }, { address: [...tokens], topics: [TRANSFER, null, wallet] });
        const identity = (log: AgenticChainLog | readonly AgenticChainLog[]) => JSON.stringify(log, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value);
        const reads = await Promise.all(clients.map(async c => {
          const logs = new Map<string, AgenticChainLog>();
          for (let start = fromBlock; start <= head; start += BigInt(chunkSize)) {
            const last = start + BigInt(chunkSize) - 1n;
            const end = last < head ? last : head;
            for (const filter of filters) {
              for (const log of await c.request({ method: "eth_getLogs", params: [{ ...filter, fromBlock: toHex(start), toBlock: toHex(end) }] })) {
                if (log.removed || log.blockNumber === null || log.blockHash === null || log.transactionHash === null || log.logIndex === null) return null;
                const row = { address: agenticAddress(log.address), topics: log.topics.map(t => t.toLowerCase() as Hex), data: log.data.toLowerCase() as Hex,
                  blockNumber: BigInt(log.blockNumber), blockHash: log.blockHash.toLowerCase() as Hex, transactionHash: log.transactionHash.toLowerCase() as Hex, logIndex: BigInt(log.logIndex) };
                const coordinate = `${row.blockNumber}:${row.logIndex}`, previous = logs.get(coordinate);
                if (previous !== undefined && identity(previous) !== identity(row)) return null;
                logs.set(coordinate, row);
              }
            }
          }
          return [...logs.values()].sort((a, b) => a.blockNumber === b.blockNumber ? Number(a.logIndex - b.logIndex) : a.blockNumber < b.blockNumber ? -1 : 1);
        }));
        const [first, second] = reads;
        if (first == null || second == null || identity(first) !== identity(second)) { diagnostic?.("rpc-log-disagreement"); return null; }
        if (through !== undefined) {
          // D01: even an empty scan over numbered blocks must still describe F.
          if (first.length === 0 && fromBlock <= head && (await numberedBaseHeader(clients, head)).hash !== header.hash) return null;
          for (const log of first) {
            if (log.blockNumber < fromBlock || !await inBaseHistory(clients, { number: log.blockNumber, hash: log.blockHash }, header)) return null;
          }
        }
        return first;
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        diagnostic?.(message.includes("AGENTIC_RPC_DISAGREEMENT") ? "rpc-log-disagreement"
          : /limit|too many|range|429/i.test(message) ? "rpc-log-limit" : "rpc-log-unavailable");
        return null;
      }
    },
  };
  }
}

/** CORE-SPEC 9.2: every Base RPC (the two receipt RPCs and the logs RPC) must answer chain id 8453 at boot. */
export async function checkBaseRpcChainIds(rpcUrls: readonly string[]): Promise<void> {
  const ids = await Promise.all(rpcUrls.map(url => createPublicClient({ chain: baseChain, transport: http(url, { timeout: 15_000, retryCount: 0 }) }).getChainId().catch(() => null)));
  if (ids.some(id => id !== BASE_CHAIN_ID)) throw new Error("BASE_AGENTIC_CONFIG-AGENTIC_BASE_RPC_URLS");
}

export async function verifyAgenticSwap(chain: AgenticChain, order: AgenticOrder, hash: Hex, partial = false): Promise<{
  fill: TradeReceiptFill; input: bigint; output: bigint; evidence: AgenticReceipt;
} | null> {
  const proof = await chain.receipt(hash);
  if (proof === null || agenticAddress(proof.from) !== agenticAddress(order.walletAddress) || proof.observation.receipt.status !== 1n || order.fromToken === null || order.toToken === null) return null;
  const fromToken = agenticAddress(order.fromToken), toToken = agenticAddress(order.toToken);
  const walletTopic = "0x" + order.walletAddress.slice(2).toLowerCase().padStart(64, "0");
  let input = 0n, output = 0n;
  let index: bigint | null = null;
  for (const log of proof.observation.receipt.logs) {
    if (!log.topics.some(t => t.toLowerCase() === walletTopic)) continue;
    const token = agenticAddress(log.address);
    if (log.removed === true || token !== fromToken && token !== toToken) return null;
    if (log.topics[0]?.toLowerCase() === BSTOCK_COMPANION_EVENT) {
      if (log.topics.length !== 3 || !/^0x[0-9a-f]{128}$/i.test(log.data)) return null;
      continue; // an accompanying record, never an input or an output
    }
    if (log.topics[0] !== TRANSFER && log.topics[0] !== APPROVAL || log.topics.length !== 3 || !/^0x[0-9a-f]{64}$/i.test(log.data)) return null;
    if (log.topics[0] !== TRANSFER) continue;
    const amount = BigInt(log.data);
    if (token === fromToken && log.topics[1]?.toLowerCase() === walletTopic) input += amount;
    if (token === toToken && log.topics[2]?.toLowerCase() === walletTopic) { output += amount; index ??= log.logIndex; }
  }
  const intended = BigInt(order.side === "sell" ? order.intendedRaw! : order.amountAtomic!);
  if (input <= 0n || output <= 0n || index === null || (!partial && input !== intended) || partial && input > intended) return null;
  const key = `56|${hash.toLowerCase()}|${order.walletAddress.toLowerCase()}|${index}|${AGENTIC_RECEIPT_TAG}`;
  return { input, output, evidence: proof, fill: order.side === "buy"
    ? { side: "buy", entryWei: input, tokenAmount: output, fillStatus: "verified", receiptAttributable: true, verifiedEntryAtomic: input, receiptOwnershipKey: key }
    : { side: "sell", exitWei: output, fillStatus: "verified", receiptOwnershipKey: key } };
}

/* ---- Base: binding an order to its UserOperation (CORE-SPEC 6.3) ------------------------------------------------------
 * The outer transaction is Bankr's bundler's (FINDINGS 1.17), so the BSC test `from === W` never holds and one bundle can
 * carry several operations. An order is bound to ONE UserOperation of a supported `handleOps` bundle, and its flows are the
 * Transfers inside that operation's own log range. Every shape this does not positively recognise is a hold, never a commit
 * and never a rollback. Both verifiers are read-only: the binding is reserved only by the commit order of 7.2. */

/** The hold codes a Base verification can give (7.2 T17, T19). `op-already-bound` is the store's (6.3 rule 10). */
export type BankrHoldCode = "unsupported-bundle" | "foreign-flow" | "chain-verification" | "answer-mismatch" | "partial-sell" | "accepted-then-failed";
/** CORE-SPEC 6.6: the order's own flows, written once into `evidence.flows` at commit; `logIndices` are the attributable Transfers. */
export type BankrFlows = { inputLane: bigint; outputLane: bigint; inputRaw: bigint; outputRaw: bigint; logIndices: readonly bigint[] };
/** `null` from either verifier is an unreadable receipt (absence, error or RPC disagreement, T16): it only delays. */
export type BankrSwapVerdict<Proof extends AgenticMinedReceipt = AgenticReceipt> =
  | { kind: "fill"; fill: TradeReceiptFill; input: bigint; output: bigint; userOpHash: Hex; opNonce: bigint; flows: BankrFlows; evidence: Proof }
  | { kind: "hold"; code: BankrHoldCode; evidence: Proof };
export type BankrRevertVerdict =
  | { kind: "reverted"; userOpHash: Hex; evidence: AgenticReceipt }
  | { kind: "hold"; code: "unsupported-bundle" | "chain-verification"; evidence: AgenticReceipt };

type PackedUserOperation = { sender: Address; nonce: bigint; initCode: Hex; callData: Hex; accountGasLimits: Hex; preVerificationGas: bigint; gasFees: Hex; paymasterAndData: Hex };
const PACKED_FIELDS = [{ type: "address" }, { type: "uint256" }, { type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "bytes32" }, { type: "bytes32" }] as const;
const EP_EVENTS = new Map<string, AbiEvent>();
for (const item of entryPoint07Abi) if (item.type === "event") EP_EVENTS.set(toEventSelector(item), item);
const EP_DELIMITED = new Set([EP07_USER_OPERATION_REVERT_REASON, EP07_POST_OP_REVERT_REASON, EP07_USER_OPERATION_PREFUND_TOO_LOW]);
const lower = (value: string): string => value.toLowerCase();
/** A topic naming W: its low 20 bytes are W, whatever the high bytes, so a dirty address topic is found and then fails the canonical check. */
const namesWallet = (topic: Hex, W: Address): boolean => topic.length === 66 && lower(topic.slice(26)) === lower(W.slice(2));

/**
 * 6.3 rule 3: EntryPoint 0.7's `UserOperationLib.hash` and `getUserOpHash`, from the decoded PACKED fields. viem's
 * `getUserOperationHash` takes an unpacked operation and is not used.
 */
export function bankrUserOpHash(op: PackedUserOperation): Hex {
  const inner = keccak256(encodeAbiParameters(PACKED_FIELDS, [op.sender, op.nonce, keccak256(op.initCode), keccak256(op.callData),
    op.accountGasLimits, op.preVerificationGas, op.gasFees, keccak256(op.paymasterAndData)]));
  return keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "address" }, { type: "uint256" }], [inner, BASE_ENTRYPOINT_07, BigInt(BASE_CHAIN_ID)]));
}

/**
 * 6.3 rule 2: an EntryPoint log decoded with viem `decodeEventLog` against `entryPoint07Abi`, then re-encoded: its topics and
 * data must come back byte for byte (`decodeEventLog` alone ignores extra topics and, for the zero-argument
 * `BeforeExecution`, the data; it does not check the dynamic tail of the revert reasons). Null for anything else.
 */
function entryPointEvent(log: TradfiReceiptLog): { name: string; args: Readonly<Record<string, unknown>> } | null {
  const [topic0, ...rest] = log.topics;
  const item = topic0 === undefined ? undefined : EP_EVENTS.get(lower(topic0));
  if (topic0 === undefined || item === undefined) return null;
  try {
    decodeEventLog({ abi: entryPoint07Abi, data: log.data, topics: [topic0, ...rest], strict: true });
    const indexed = item.inputs.filter(input => input.indexed === true), plain = item.inputs.filter(input => input.indexed !== true);
    if (rest.length !== indexed.length) return null;
    const values = decodeAbiParameters(plain, log.data);
    if (lower(encodeAbiParameters(plain, values)) !== lower(log.data)) return null;
    const args: Record<string, unknown> = {};
    plain.forEach((input, k) => { args[input.name!] = values[k]; });
    for (const [k, input] of indexed.entries()) {
      const value = decodeAbiParameters([input], rest[k]!)[0];
      if (lower(encodeAbiParameters([input], [value])) !== lower(rest[k]!)) return null;
      args[input.name!] = value;
    }
    return { name: item.name, args };
  } catch { return null; }
}

/** 6.3 rule 1: an ERC-20 `Transfer` or `Approval` has exactly 3 topics, address topics with 12 zero bytes, exactly 32 bytes of data. */
const canonicalTokenLog = (log: TradfiReceiptLog): boolean => log.topics.length === 3
  && log.topics.slice(1).every(topic => /^0x0{24}[0-9a-f]{40}$/iu.test(topic)) && /^0x[0-9a-f]{64}$/iu.test(log.data);

type BankrBinding = { userOpHash: Hex; opNonce: bigint; success: boolean; after: bigint; before: bigint };

/**
 * 6.3 rules 1 to 5 and 9: the supported shape, W's one operation, and the order's range. Returns W's log range (strictly
 * between `after` and `before`) and its decoded `success`, or null (`unsupported-bundle`).
 */
type BankrSwapEvidenceOrder = Pick<AgenticOrder, "walletAddress" | "fromToken" | "toToken" | "side" | "amountAtomic" | "intendedRaw" | "anchorBlock" | "txHash" | "returnedOrderId" | "rawSold" | "rawReceived">;

function bindBankrOperation(proof: AgenticMinedReceipt, order: BankrSwapEvidenceOrder, hash: Hex, dedicatedBuy = false): BankrBinding | null {
  const { receipt: R, transaction: T } = proof.observation, H = lower(hash);
  const head = "latestBlock" in proof.observation ? proof.observation.latestBlock : proof.observation.finalizedBlock;
  // Rule 1: the receipt and transaction are one, every log is canonical in place and carries its own identity (6.4).
  if (R.status !== 1n || lower(R.transactionHash) !== H || lower(T.hash) !== H || R.transactionIndex !== T.transactionIndex
    || R.blockNumber !== T.blockNumber || lower(R.blockHash) !== lower(T.blockHash)) return null;
  const indices = new Set<bigint>();
  for (const log of R.logs) {
    if (log.removed === true || log.transactionHash?.toLowerCase() !== H || log.blockHash?.toLowerCase() !== lower(R.blockHash)
      || log.logIndex < 0n || indices.has(log.logIndex)) return null;
    indices.add(log.logIndex);
  }
  const cited = order.txHash ?? order.returnedOrderId;
  if (order.anchorBlock == null || BigInt(order.anchorBlock) > R.blockNumber || R.blockNumber > head.number
    || cited !== null && lower(cited) !== H) return null;
  // A wallet-signed router buy is one transaction. Its transaction hash and sender nonce bind the complete log range.
  if (dedicatedBuy && proof.observation.chainId === BASE_CHAIN_ID && (order.side === "buy" && lower(order.fromToken ?? "") === lower(BASE_USDC)
      || order.side === "sell" && lower(order.toToken ?? "") === lower(BASE_USDC))
    && lower(proof.from) === lower(order.walletAddress) && lower(T.to ?? "") === "0x5567954cd026cebfe486062cb75848e0f1c12e58"
    && lower(proof.to) === lower(T.to!) && proof.input === T.input && lower(T.input).startsWith("0xf9e4bab4")
    && proof.nativeValue === 0n && proof.senderNonce !== undefined && Number.isSafeInteger(proof.senderNonce) && proof.senderNonce >= 0
    && !R.logs.some(log => lower(log.address) === lower(BASE_ENTRYPOINT_07))) {
    return { userOpHash: H as Hex, opNonce: BigInt(proof.senderNonce), success: true, after: -1n,
      before: R.logs.reduce((max, log) => log.logIndex >= max ? log.logIndex + 1n : max, 0n) };
  }
  if (T.to === null || agenticAddress(T.to) !== agenticAddress(BASE_ENTRYPOINT_07) || !lower(T.input).startsWith(HANDLE_OPS_07)) return null;
  let ops: readonly PackedUserOperation[];
  try {
    const call = decodeFunctionData({ abi: entryPoint07Abi, data: T.input });
    if (call.functionName !== "handleOps") return null;
    // CORE-SPEC 18: the calldata itself is canonical, so trailing or non-canonical bytes are unsupported too.
    if (lower(encodeFunctionData({ abi: entryPoint07Abi, functionName: "handleOps", args: call.args })) !== lower(T.input)) return null;
    ops = call.args[0];
  } catch { return null; }
  if (ops.length === 0) return null;
  const hashes = ops.map(bankrUserOpHash);
  // Rule 2: validation events, one BeforeExecution, then per operation its revert reasons and its UserOperationEvent; nothing after.
  // Rule 5: the delimiters d_{-1} = BeforeExecution and d_i = U_i bound each operation's range.
  const entryPoint = R.logs.filter(log => agenticAddress(log.address) === agenticAddress(BASE_ENTRYPOINT_07)).sort((a, b) => a.logIndex < b.logIndex ? -1 : 1);
  const delimiters: bigint[] = [], success: boolean[] = [];
  for (const log of entryPoint) {
    const event = entryPointEvent(log), topic0 = lower(log.topics[0] ?? "");
    const i = delimiters.length - 1;
    if (event === null || i === ops.length) return null;
    if (i < 0) {
      if (topic0 === EP07_BEFORE_EXECUTION) delimiters.push(log.logIndex);
      else if (topic0 !== EP07_ACCOUNT_DEPLOYED && topic0 !== EP07_DEPOSITED) return null;
      continue;
    }
    if (EP_DELIMITED.has(topic0 as Hex)) { if (lower(String(event.args["userOpHash"])) !== hashes[i]) return null; continue; }
    if (topic0 !== EP07_USER_OPERATION_EVENT) return null;
    // Rule 3: the event names the operation the calldata carries.
    if (lower(String(event.args["userOpHash"])) !== hashes[i] || agenticAddress(String(event.args["sender"]) as Address) !== agenticAddress(ops[i]!.sender)
      || event.args["nonce"] !== ops[i]!.nonce || typeof event.args["success"] !== "boolean") return null;
    success.push(event.args["success"]);
    delimiters.push(log.logIndex);
  }
  if (delimiters.length !== ops.length + 1) return null;
  // Rule 4: exactly one operation of W.
  const mine = ops.flatMap((op, k) => agenticAddress(op.sender) === agenticAddress(order.walletAddress) ? [k] : []);
  if (mine.length !== 1) return null;
  // Rule 9: inside [anchor_block, agreed head], and H is the hash this order cites (its reserved binding, else its own
  // answer); a row with neither (a `dispose` witness, 7.4) is checked against its witness by the caller.
  const k = mine[0]!;
  return { userOpHash: hashes[k]!, opNonce: ops[k]!.nonce, success: success[k]!, after: delimiters[k]!, before: delimiters[k + 1]! };
}

/** The order fields a Base verification needs; a row without them is held (BSC returned null for it). */
function baseOrderReady(order: BankrSwapEvidenceOrder): boolean {
  return order.fromToken !== null && order.toToken !== null && (order.side === "buy" && order.amountAtomic !== null || order.side === "sell" && order.intendedRaw !== null);
}

/**
 * CORE-SPEC 6.3 (`verifyAgenticSwap` on Base, in place of the BSC `from === W` rule): the two-RPC receipt of H at its judging head
 * bound to W's one UserOperation with `success = true`, and the order's flows from that operation's range only (rules 6 to
 * 8, 11). The BSC `verifyAgenticSwap` above stays for every BSC caller.
 */
export async function verifyBankrSwap(chain: AgenticChain, order: AgenticOrder, hash: Hex): Promise<BankrSwapVerdict | null> {
  const proof = await chain.receipt(hash);
  return proof === null ? null : bankrSwapVerdict(proof, order, hash, order.receiptHead === "latest" || order.side === "buy" && priorEvidence(order)["dedicatedPortfolioBuy"] === true);
}

export async function verifyLpBankrSwap(chain: AgenticChain, order: BankrSwapEvidenceOrder, hash: Hex, latest: boolean): Promise<BankrSwapVerdict<AgenticMinedReceipt> | null> {
  const proof = latest ? await chain.receiptLatest?.(hash) : await chain.receipt(hash);
  if (proof == null) return null;
  if (proof.observation.chainId !== BASE_CHAIN_ID) return { kind: "hold", code: "chain-verification", evidence: proof };
  return bankrSwapVerdict(proof, order, hash);
}

function bankrSwapVerdict<Proof extends AgenticMinedReceipt>(proof: Proof, order: BankrSwapEvidenceOrder, hash: Hex, dedicatedBuy = false): BankrSwapVerdict<Proof> {
  const hold = (code: BankrHoldCode): BankrSwapVerdict<Proof> => ({ kind: "hold", code, evidence: proof });
  if (!baseOrderReady(order)) return hold("chain-verification");
  const bound = bindBankrOperation(proof, order, hash, dedicatedBuy);
  if (bound === null) return hold("unsupported-bundle");
  if (!bound.success) return hold("accepted-then-failed");
  const W = order.walletAddress, from = lower(order.fromToken!), to = lower(order.toToken!);
  let inputRaw = 0n, outputRaw = 0n, first: bigint | null = null, foreign = false, misdirected = false;
  const logIndices: bigint[] = [];
  for (const log of proof.observation.receipt.logs) {
    const emitter = lower(log.address), topic0 = lower(log.topics[0] ?? "");
    if (emitter === lower(BASE_ENTRYPOINT_07) || !log.topics.some(topic => namesWallet(topic, W))) continue;
    const tokenLog = (emitter === from || emitter === to) && (topic0 === TRANSFER || topic0 === APPROVAL);
    if (tokenLog && !canonicalTokenLog(log)) return hold("unsupported-bundle");
    // Rule 7: a flow of the order's tokens touching W outside W's range is not attributable in Phase 1.
    if (log.logIndex <= bound.after || log.logIndex >= bound.before) { foreign ||= tokenLog && topic0 === TRANSFER; continue; }
    // Rule 6: inside W's range only the order's own Transfers and Approvals may name W.
    if (!tokenLog) { misdirected = true; continue; }
    if (topic0 === APPROVAL) continue;
    const out = namesWallet(log.topics[1]!, W), into = namesWallet(log.topics[2]!, W), amount = BigInt(log.data);
    if (emitter === from && into || emitter === to && out) { misdirected = true; continue; }
    if (emitter === from && out) { inputRaw += amount; logIndices.push(log.logIndex); }
    if (emitter === to && into) { outputRaw += amount; logIndices.push(log.logIndex); first ??= log.logIndex; }
  }
  if (foreign) return hold("foreign-flow");
  if (misdirected) return hold("chain-verification");
  // Rule 8, as the BSC verifier: a positive input and output with an attributable output Transfer, and the exact input.
  const input = baseToLane(order.fromToken, inputRaw), output = baseToLane(order.toToken, outputRaw);
  const intended = BigInt(order.side === "sell" ? order.intendedRaw! : order.amountAtomic!);
  if (inputRaw <= 0n || outputRaw <= 0n || first === null) return hold("chain-verification");
  if (input !== intended) return hold(order.side === "sell" && input < intended ? "partial-sell" : "chain-verification");
  // Each raw answer amount that was recorded must equal its raw flow (6.6).
  const differs = (recorded: string | null | undefined, flow: bigint): boolean => recorded !== null && recorded !== undefined && (!/^\d{1,78}$/u.test(recorded) || BigInt(recorded) !== flow);
  if (differs(order.rawSold, inputRaw) || differs(order.rawReceived, outputRaw)) return hold("answer-mismatch");
  // Rule 11: the first attributable output Transfer of W's range keys the receipt, as BSC's `index ??= log.logIndex`.
  return { kind: "fill", input, output, userOpHash: bound.userOpHash, opNonce: bound.opNonce, evidence: proof, flows: { inputLane: input, outputLane: output, inputRaw, outputRaw, logIndices },
    fill: bankrFill(order, hash, first, input, output) };
}

function bankrFill(order: BankrSwapEvidenceOrder, hash: Hex, first: bigint, input: bigint, output: bigint): TradeReceiptFill {
  const key = `${BASE_CHAIN_ID}|${lower(hash)}|${lower(order.walletAddress)}|${first}|${AGENTIC_RECEIPT_TAG}`;
  return order.side === "buy"
      ? { side: "buy", entryWei: input, tokenAmount: output, fillStatus: "verified", receiptAttributable: true, verifiedEntryAtomic: input, receiptOwnershipKey: key }
      : { side: "sell", exitWei: output, fillStatus: "verified", receiptOwnershipKey: key };
}

/** TRADING-INSTANT-SPEC 4.4, B15: recover the completed proof without consulting the chain again. */
export function storedBankrFill(order: AgenticOrder, hash: Hex): TradeReceiptFill | null {
  if (order.outcome !== "committed" || bankrHash(order.txHash) !== lower(hash) || bankrHash(order.userOpHash) === null
    || order.side === null || !baseOrderReady(order)) return null;
  const evidence = order.evidence as { flows?: Partial<BankrFlows>; proof?: AgenticReceipt } | null;
  const flows = evidence?.flows, receipt = evidence?.proof?.observation?.receipt;
  if (typeof flows?.inputLane !== "bigint" || flows.inputLane <= 0n || typeof flows.outputLane !== "bigint" || flows.outputLane <= 0n
    || typeof flows.inputRaw !== "bigint" || flows.inputRaw <= 0n || typeof flows.outputRaw !== "bigint" || flows.outputRaw <= 0n
    || !Array.isArray(flows.logIndices) || bankrHash(receipt?.transactionHash) !== lower(hash) || !Array.isArray(receipt?.logs)) return null;
  if (order.disposition == null && order.boundBlock != null
    && (receipt.blockNumber?.toString() !== order.boundBlock.number || bankrHash(receipt.blockHash) !== order.boundBlock.hash)) return null;
  try {
    if (baseToLane(order.fromToken!, flows.inputRaw) !== flows.inputLane || baseToLane(order.toToken!, flows.outputRaw) !== flows.outputLane) return null;
    const output = receipt.logs.find((log: TradfiReceiptLog) => lower(log.address) === lower(order.toToken!) && lower(log.topics[0] ?? "") === TRANSFER
      && typeof log.logIndex === "bigint" && flows.logIndices!.includes(log.logIndex) && log.topics[2] !== undefined && namesWallet(log.topics[2], order.walletAddress));
    return output === undefined ? null : bankrFill(order, hash, output.logIndex, flows.inputLane, flows.outputLane);
  } catch { return null; }
}

/**
 * CORE-SPEC 6.3 `verifyAgenticReverted`: rules 1 to 5 and 9 with W's operation decoded `success = false`, and no
 * `from_token` Transfer out of W anywhere in the receipt. A success or a debit holds `chain-verification` (T19).
 */
export async function verifyAgenticReverted(chain: AgenticChain, order: BankrSwapEvidenceOrder, hash: Hex): Promise<BankrRevertVerdict | null> {
  const proof = await chain.receipt(hash);
  if (proof === null) return null;
  if (!baseOrderReady(order)) return { kind: "hold", code: "chain-verification", evidence: proof };
  const bound = bindBankrOperation(proof, order, hash);
  if (bound === null) return { kind: "hold", code: "unsupported-bundle", evidence: proof };
  let debit = false;
  for (const log of proof.observation.receipt.logs) {
    if (lower(log.address) !== lower(order.fromToken!) || lower(log.topics[0] ?? "") !== TRANSFER || !log.topics.some(topic => namesWallet(topic, order.walletAddress))) continue;
    if (!canonicalTokenLog(log)) return { kind: "hold", code: "unsupported-bundle", evidence: proof };
    debit ||= namesWallet(log.topics[1]!, order.walletAddress);
  }
  if (bound.success || debit) return { kind: "hold", code: "chain-verification", evidence: proof };
  return { kind: "reverted", userOpHash: bound.userOpHash, evidence: proof };
}

/** Display only: the raw bStock quantity a COMMITTED swap moved, re-read from the receipt stored with it (the Transfer logs
 *  `verifyAgenticSwap` summed): received for a buy, sent for a sell. Null when the order is not committed or carries no receipt. */
export function agenticExecutedQuantity(order: AgenticOrder | undefined): bigint | null {
  if (order?.outcome !== "committed" || order.fromToken === null || order.toToken === null || order.side === null) return null;
  // A resolver commit stores the receipt itself; an operator disposition (scripts/agentic-gate.ts dispose) stores it under `proof`.
  type Stored = { observation?: { receipt?: { logs?: unknown } } };
  const evidence = order.evidence as (Stored & { proof?: Stored }) | null;
  const logs = (evidence?.observation ?? evidence?.proof?.observation)?.receipt?.logs;
  if (!Array.isArray(logs)) return null;
  const token = order.side === "buy" ? order.toToken : order.fromToken;
  const walletTopic = "0x" + order.walletAddress.slice(2).toLowerCase().padStart(64, "0");
  let quantity = 0n;
  for (const log of logs as ({ address?: unknown; topics?: unknown; data?: unknown; removed?: unknown } | null)[]) {
    if (log === null || typeof log !== "object" || log.removed === true || typeof log.address !== "string" || !Array.isArray(log.topics) || log.topics.length !== 3 || typeof log.data !== "string"
      || !/^0x[0-9a-f]{64}$/iu.test(log.data) || String(log.topics[0]).toLowerCase() !== TRANSFER.toLowerCase() || log.address.toLowerCase() !== token.toLowerCase()) continue;
    if (String(log.topics[order.side === "buy" ? 2 : 1]).toLowerCase() === walletTopic) quantity += BigInt(log.data);
  }
  return quantity > 0n ? quantity : null;
}

export async function verifyAgenticApproval(chain: AgenticChain, W: Address, hash: Hex): Promise<AgenticReceipt | null> {
  const proof = await chain.receipt(hash);
  if (proof === null || agenticAddress(proof.from) !== agenticAddress(W) || agenticAddress(proof.to) !== agenticAddress(USDT_56) || ![0n, 1n].includes(proof.observation.receipt.status)) return null;
  try { const decoded = decodeFunctionData({ abi: ERC20, data: proof.input });
    return decoded.functionName === "approve" && agenticAddress(decoded.args[0] as Address) === agenticAddress(CMC_PERMIT2) ? proof : null;
  } catch { return null; }
}

export function agenticResolutionEvidence(order: AgenticOrder, at: number, disposition: string, proof?: AgenticReceipt): JournalResolutionEvidence {
  return { action: "resolveUnknown", at, ownerAddress: order.walletAddress,
    observedBlock: proof?.observation.receipt.blockNumber.toString() ?? "0", serverBlock: proof?.observation.finalizedBlock.number.toString() ?? null,
    checks: [{ name: "agentic-dispatch", result: disposition }, ...(proof === undefined ? [] : [
      { name: `${proof.observation.head ?? "finalized"}-two-rpc`, result: proof.observation.receipt.blockHash }, { name: "sender", result: proof.from }])],
    legs: [], logAbsence: { checked: false, detail: "not-used" }, disposition };
}

export async function terminalizeAgenticOrder(store: AgenticStore, journal: ExecutionJournal, row: AgenticOrder): Promise<AgenticOrder | null> {
  if (row.outcome !== "open" || !["sealed", "not-started"].includes(row.dispatch)) return row;
  if (row.kind === "swap") {
    const entry = await journal.get(row.idempotencyKey);
    if (entry === null) throw new Error("AGENTIC_JOURNAL_MISSING");
    if (entry.state === "COMMITTED") { console.error("agentic_sealed_but_committed", row.idempotencyKey); return store.patchOrder(row, { holdReason: "sealed-but-committed" }); }
    if (entry.state === "UNKNOWN") await journal.resolveUnknown(row.idempotencyKey, agenticResolutionEvidence(row, await store.now(), "dispatch-" + row.dispatch));
    else if (entry.state !== "ROLLED_BACK") await journal.markRolledBack(row.idempotencyKey, "dispatch-" + row.dispatch);
  }
  return store.patchOrder(row, { outcome: "rolled-back" });
}

export async function agenticList(runner: BawRunner, store: AgenticStore, master: Buffer, agentId: string, f: AgenticFence,
  args: readonly string[]): Promise<{ rows: Record<string, unknown>[]; total: number } | null> {
  const wallet = await store.byAgent(agentId);
  if (wallet === null || !["bound", "ending", "hiring"].includes(wallet.state) || wallet.sessionCiphertext === null) return null;
  const rows: Record<string, unknown>[] = [];
  let total = 0;
  for (let page = 1; page <= 5; page += 1) {
    if (await store.renewFence(f) === null) return null;
    const result = await runner.run(["market-order", "list", ...args, "--binanceChainId", "56", "--page", String(page), "--pageSize", "100"], decryptAgenticSession(wallet, master));
    if (result.kind !== "ok" || typeof result.data !== "object" || result.data === null) return null;
    const data = result.data as { total: number; page: number; pageSize: number; list: Record<string, unknown>[] };
    if (data.total > 500 || data.page !== page || data.pageSize !== 100) return null;
    total = data.total; rows.push(...data.list);
    if (page * 100 >= total) return rows.length >= total ? { rows, total } : null;
  }
  return null;
}

/* ---- Base: the order state machine after the answer (CORE-SPEC 7.2 to 7.4) ---------------------------------------------
 * One branch keyed on `response` and `returned_order_id` replaces the BSC list resolution. Every commit follows the commit
 * order (binding, journal, completeFill) and every rollback the rollback order (journal, then the order with any cooldown),
 * each journal step idempotent; only the evidence of 7.3 releases a reservation, never elapsed time or a hash hint. */

type BankrDeps = { store: AgenticStore; journal: ExecutionJournal; chain: AgenticChain; positions: Pick<TradePositionStore, "insertRun"> };

type FinalityCursor = Pick<AgenticOrder, "createdAt" | "idempotencyKey">;
const byAge = (a: FinalityCursor, b: FinalityCursor) => a.createdAt - b.createdAt || a.idempotencyKey.localeCompare(b.idempotencyKey);

/** TRADING-INSTANT-SPEC 6.1 to 6.3: a verdict depends only on the stored binding and agreed finalized history. */
export async function reconcileBankrFinality(deps: Pick<BankrDeps, "store" | "chain"> & { holder: string;
  cursors?: Map<Address, FinalityCursor> }, W: Address): Promise<void> {
  const { store, cursors } = deps;
  if (!(await store.orders(W)).some(isFinalityCandidate)) { cursors?.delete(W); return; }
  const acquired = await store.acquireFence(W, deps.holder);
  if (acquired === null) return;
  const fence = acquired;
  try {
    const rows = (await store.orders(W)).filter(isFinalityCandidate).sort(byAge);
    const valid: { row: AgenticOrder; number: bigint; hash: Hex }[] = [];
    async function write(row: AgenticOrder, value: Omit<Extract<FinalCheckInput, { ok: true }>, "atMs">
      | Omit<Extract<FinalCheckInput, { ok: false }>, "atMs">): Promise<boolean> {
      if (await store.renewFence(fence) === null) return false;
      const current = await store.getOrder(row.idempotencyKey);
      if (current === null || !isFinalityCandidate(current) || current.outcome !== row.outcome
        || encodeJsonbParam(current.boundBlock) !== encodeJsonbParam(row.boundBlock)) return true;
      if (await store.writeFinalCheck(row, fence, { ...value, atMs: await store.now() }) && !value.ok) {
        console.error("agentic_finality_mismatch", row.idempotencyKey, W, value.stored ?? null, value.found ?? null);
      }
      return true;
    }
    for (const row of rows) {
      const block = boundIdentity(row);
      if (block !== null) valid.push({ row, ...block });
      else if (!await write(row, { v: 1, ok: false, detail: "evidence-missing",
        ...(row.userOpHash == null ? {} : { userOpHash: row.userOpHash }) })) return;
    }
    if (valid.length === 0) return;
    const chain = deps.chain.at?.("finalized") ?? deps.chain;
    if (chain.block === undefined || chain.blockHashAt === undefined || await store.renewFence(fence) === null) return;
    let F: AgreedHeader;
    try { F = await chain.block("finalized"); } catch { return; }
    const provisional = valid.filter(x => x.row.boundBlock?.head === "latest" && x.number > F.number);
    if (provisional.length) {
      const latest = await chain.block("latest").catch(() => null);
      if (latest === null) return;
      for (const { row, number, hash } of provisional) {
        if (number > latest.number) continue;
        const observed = await chain.blockHashAt(number, latest).catch((): BlockHashAnswer => ({ kind: "unavailable" }));
        if (observed.kind === "hash" && observed.hash !== hash && !await write(row, {
          v: 1, ok: false, detail: "block-replaced", stored: hash, found: observed.hash, block: number.toString(),
        })) return;
      }
    }
    const eligible = valid.filter(x => x.number <= F.number);
    const cursor = cursors?.get(W);
    const split = cursor === undefined ? 0 : eligible.findIndex(x => byAge(x.row, cursor) > 0);
    const rotated = split <= 0 ? eligible : [...eligible.slice(split), ...eligible.slice(0, split)];
    for (const { row, number, hash } of cursors === undefined ? rotated : rotated.slice(0, 10)) {
      if (await store.renewFence(fence) === null) return;
      cursors?.set(W, { createdAt: row.createdAt, idempotencyKey: row.idempotencyKey });
      const answer = await chain.blockHashAt(number, F).catch((): BlockHashAnswer => ({ kind: "unavailable" }));
      if (answer.kind !== "hash") continue;
      const found = lower(answer.hash) as Hex;
      if (!await write(row, found === hash ? { v: 1, ok: true, block: number.toString(), hash }
        : { v: 1, ok: false, block: number.toString(), stored: hash, found, detail: "block-replaced" })) return;
    }
  } finally { await store.releaseFence(fence); }
}

/** TRADING-INSTANT-SPEC 6.5: all preview evidence uses one finalized head. */
export async function bankrFinalityEvidence(chain: AgenticChain, row: AgenticOrder): Promise<Record<string, unknown>> {
  const block = boundIdentity(row), opNonce = row.boundBlock?.opNonce;
  const packed = typeof opNonce === "string" && /^\d{1,78}$/u.test(opNonce) ? BigInt(opNonce) : null;
  const anchor = row.anchorBlock != null && Number.isSafeInteger(row.anchorBlock) && row.anchorBlock >= 0 ? BigInt(row.anchorBlock) : null;
  const operationHash = bankrHash(row.userOpHash ?? null);
  const unavailable = { block: block === null ? "evidence-missing" : "unavailable", nonce: "unavailable", events: "unavailable" };
  if (chain.block === undefined || (block === null && packed === null && (anchor === null || operationHash === null))) return unavailable;
  const F = await chain.block("finalized").catch(() => null);
  if (F === null) return unavailable;
  const key = packed === null ? null : packed >> 64n;
  const mask = (1n << 64n) - 1n;
  const [currentBlock, currentNonce, events] = await Promise.all([
    block === null ? null : chain.blockHashAt?.(block.number, F).catch(() => null),
    key === null ? null : chain.entryPointNonce?.(row.walletAddress, key, F).catch(() => null),
    anchor === null || operationHash === null ? null : chain.entryPointLogs?.(row.walletAddress, anchor, [], F).catch(() => null),
  ]);
  const nonce = currentNonce == null || packed === null || currentNonce >> 64n !== key ? "unavailable"
    : { key, operationSequence: packed & mask, currentSequence: currentNonce & mask,
      state: currentNonce < packed ? "below" : currentNonce === packed ? "equal" : "above" };
  return { finalized: F, block: currentBlock ?? unavailable.block, nonce, fromBlock: row.anchorBlock ?? null, toBlock: F.number,
    events: events == null ? "unavailable" : events.filter(log => lower(log.address) === lower(BASE_ENTRYPOINT_07)
      && lower(log.topics[0] ?? "") === EP07_USER_OPERATION_EVENT && lower(log.topics[1] ?? "") === operationHash) };
}
/** The order's own evidence object, kept under every Base write (a T9 hint, a captured simulated answer). */
const priorEvidence = (row: AgenticOrder): Record<string, unknown> => typeof row.evidence === "object" && row.evidence !== null && !Array.isArray(row.evidence) ? row.evidence as Record<string, unknown> : {};
const holdBankr = async (store: AgenticStore, row: AgenticOrder, code: string): Promise<null> => {
  if (row.holdReason !== code) await store.patchOrder(row, { holdReason: code });
  return null;
};

/**
 * CORE-SPEC 7.2, the journal steps (the one rule): a commit step from PENDING applies markInProgress then markCommitted, from
 * IN_PROGRESS markCommitted, from UNKNOWN advanceUnknown; an already COMMITTED journal is skipped only when its txHash is H.
 * A rollback step from PENDING or IN_PROGRESS applies markRolledBack, from UNKNOWN resolveUnknown; a reached target is
 * skipped. Meeting the opposite terminal state (or any other state) is `conflict`, and the caller holds `journal-conflict`.
 */
async function bankrJournalStep(journal: ExecutionJournal, row: AgenticOrder, step: { commit: Hex; proof?: AgenticReceipt } | { rollback: string; proof?: AgenticReceipt }, at: number): Promise<"ok" | "conflict"> {
  const key = row.idempotencyKey, entry = await journal.get(key);
  if (entry === null) throw new Error("AGENTIC_JOURNAL_MISSING");
  if ("commit" in step) {
    if (entry.state === "COMMITTED") return entry.externalRef.txHash?.toLowerCase() === step.commit ? "ok" : "conflict";
    if (entry.state === "PENDING") { await journal.markInProgress(key, {}); await journal.markCommitted(key, { txHash: step.commit }); return "ok"; }
    if (entry.state === "IN_PROGRESS") { await journal.markCommitted(key, { txHash: step.commit }); return "ok"; }
    if (entry.state === "UNKNOWN" && step.proof !== undefined) { await journal.advanceUnknown(key, agenticResolutionEvidence(row, at, "chain-verified", step.proof), { txHash: step.commit }); return "ok"; }
    return "conflict";
  }
  if (entry.state === "ROLLED_BACK") return "ok";
  if (entry.state === "PENDING" || entry.state === "IN_PROGRESS") { await journal.markRolledBack(key, step.rollback); return "ok"; }
  if (entry.state === "UNKNOWN") { await journal.resolveUnknown(key, agenticResolutionEvidence(row, at, step.rollback, step.proof)); return "ok"; }
  return "conflict";
}

/** CORE-SPEC 6.5, T16: an unreadable receipt only delays; `receipt-missing` labels the order once BASE_RECEIPT_WAIT_MS has passed since `created_at`. */
async function bankrReceiptWait(store: AgenticStore, row: AgenticOrder): Promise<null> {
  if (await store.now() - row.createdAt >= BASE_RECEIPT_WAIT_MS) await holdBankr(store, row, "receipt-missing");
  return null;
}

/**
 * Verify at the judging head, bind under the wallet fence, commit the journal, then store the verified flows.
 * GRID-OPEN-LATEST-SPEC: the opening half swap stores its latest witness with those flows.
 */
async function bankrCommit(deps: BankrDeps, row: AgenticOrder, H: Hex, fence: AgenticFence, head: ReceiptHead,
  { disposition, confirming = false, latest, recovered }: { disposition?: BankrDisposition; confirming?: boolean; latest?: { onBlocked?(): void };
    recovered?: Extract<BankrSwapVerdict, { kind: "fill" }> } = {}): Promise<TradeReceiptFill | null> {
  const { store, journal, chain } = deps;
  const reader = chain.at?.(head) ?? (head === "finalized" ? chain : null);
  if (reader === null) return confirming ? null : bankrReceiptWait(store, row);
  let early: { verdict: Extract<BankrSwapVerdict<AgenticLatestReceipt>, { kind: "fill" }>; witness: GridArmLatestWitness } | undefined;
  const mined = latest === undefined ? null : await chain.receiptLatest?.(H) ?? null;
  if (mined !== null) {
    const verdict = bankrSwapVerdict(mined, row, H), { receiptBlock, receipt, latestBlock } = mined.observation;
    const block = Number(receiptBlock.number), blockHash = bankrHash(receiptBlock.hash);
    if (verdict.kind === "fill" && row.minOutAtomic !== null && verdict.output >= BigInt(row.minOutAtomic)
      && Number.isSafeInteger(block) && block >= 0 && receiptBlock.number === receipt.blockNumber
      && blockHash !== null && blockHash === bankrHash(receipt.blockHash)
      && (receiptBlock.number !== latestBlock.number || blockHash === bankrHash(latestBlock.hash))) {
      early = { verdict, witness: { state: "pending", block, blockHash, txHash: H } };
    } else latest?.onBlocked?.();
  }
  const canonical = recovered ?? (early === undefined ? await verifyBankrSwap(reader, row, H) : null);
  const verdict = early?.verdict ?? canonical;
  if (verdict === null) return confirming ? null : bankrReceiptWait(store, row);
  if (head === "latest") {
    const sent = row.bankrRequest ? bankrSwapFields(row.bankrRequest) : null;
    if (!sent || verdict.kind !== "fill" || row.minOutAtomic === null || verdict.output < BigInt(row.minOutAtomic)
      || verdict.flows.outputRaw < parseUnits(sent.minBuyAmount, baseTokenDecimals(row.toToken))) return null;
  }
  // T15 can finish only the existing binding. A contradictory replay cannot issue a new adverse verdict.
  if (row.boundBlock != null && disposition === undefined && (verdict.kind !== "fill"
    || lower(verdict.evidence.observation.receipt.blockHash) !== row.boundBlock.hash)) return null;
  if (verdict.kind === "hold") return head === "safe" ? bankrCommit(deps, row, H, fence, "finalized", { confirming: true }) : holdBankr(store, row, verdict.code);
  if (disposition !== undefined && (disposition.userOpHash !== verdict.userOpHash || row.txHash !== H || row.userOpHash !== verdict.userOpHash)) return null;
  const receipt = verdict.evidence.observation.receipt;
  const block: BoundBlock = { number: receipt.blockNumber.toString(), hash: lower(receipt.blockHash) as Hex, head, opNonce: verdict.opNonce.toString() };
  const bound = disposition === undefined
    ? await store.reserveBankrBinding(row, { txHash: H, userOpHash: verdict.userOpHash }, undefined,
      early === undefined ? { block, fence } : { gridArmLatest: early.witness, fence }) : row;
  if (bound === "op-already-bound") {
    if (early !== undefined) {
      latest?.onBlocked?.();
      return bankrCommit(deps, row, H, fence, "finalized");
    }
    return head === "safe" ? bankrCommit(deps, row, H, fence, "finalized", { confirming: true }) : holdBankr(store, row, "op-already-bound");
  }
  if (bound === null) return null;
  if (await store.renewFence(fence) === null) return null;
  const at = await store.now();
  const promote = (target: ExecutionJournal) => bankrJournalStep(target, bound,
    { commit: H, ...(canonical === null ? {} : { proof: canonical.evidence }) }, at);
  const journalStep = disposition === undefined && (bound.receiptHead != null || block.head !== "finalized")
    ? await store.withSafeBankrJournal(bound, fence, journal, promote) : await promote(journal);
  if (journalStep === null) return null;
  if (journalStep === "conflict") return holdBankr(store, bound, "journal-conflict");
  const completed = await store.completeFill(bound, { ...priorEvidence(bound), flows: verdict.flows, proof: verdict.evidence,
    ...(early === undefined ? {} : { gridArmLatest: early.witness }) }, verdict.output, H,
    { userOpHash: verdict.userOpHash, ...(disposition === undefined ? {} : { disposition: { hash: H, userOpHash: verdict.userOpHash, direction: "commit" } }) });
  if (completed === null) return null;
  if (row.minOutAtomic !== null && verdict.output < BigInt(row.minOutAtomic)) await deps.positions.insertRun({ agentId: row.agentId,
    ownerAddress: row.walletAddress, dryRun: false, reason: "agentic-fill-check", events: [{ stage: row.side === "buy" ? "buy" : "sell", code: "fill-below-minimum",
      elapsedMs: 0, token: row.side === "buy" ? row.toToken! : row.fromToken!, reason: `out=${verdict.output} min=${row.minOutAtomic}` }] });
  return verdict.fill;
}

/**
 * CORE-SPEC 7.2, the rollback order (T8, T15b, T18, the disposition rollback): (1) the journal rollback step; (2) one write of
 * the order `rolled-back`, with `next_write_at = dbnow + 300,000` when the rule requires a cooldown (a disposition rollback;
 * T8 wrote its own with the answer record). The wallet is released only by step (2), never before its cooldown.
 */
async function bankrRollback(deps: BankrDeps, row: AgenticOrder, code: string, cooldown: boolean, proof?: AgenticReceipt,
  disposition?: BankrDisposition): Promise<null> {
  const { store, journal } = deps;
  if (await bankrJournalStep(journal, row, { rollback: code, ...(proof === undefined ? {} : { proof }) }, await store.now()) === "conflict") return holdBankr(store, row, "journal-conflict");
  await store.patchOrder(row, { outcome: "rolled-back", holdReason: null, evidence: { ...priorEvidence(row), code, ...(proof === undefined ? {} : { proof }) } },
    cooldown ? { hold: null } : undefined, disposition);
  return null;
}

/** CORE-SPEC 7.4: the write-once disposition record, as `dispose` writes it. */
type BankrDisposition = { v: 1; direction: "commit" | "rollback"; branch: string; hash: Hex; userOpHash: Hex;
  block?: { number: string; hash: Hex }; witness: unknown; quiescence: null; recordedAtMs: number };
function bankrDispositionOf(value: unknown): BankrDisposition | null {
  if (typeof value !== "object" || value === null) return null;
  const d = value as Record<string, unknown>;
  return d["v"] === 1 && (d["direction"] === "commit" || d["direction"] === "rollback") && bankrHash(d["hash"]) !== null ? value as BankrDisposition : null;
}

/**
 * CORE-SPEC 7.2, the Base resolver for a swap after the shared prelude (T3 sweep, terminalize, earn and non-swap skips).
 * An open order with a disposition record is completed from that record first and takes no other row; then a reserved
 * binding finishes its commit (T15); then the null-response hold (T11), the journal step of T13, the hold rules, and the
 * branch on `response`: accepted (T14, T16, T17), rejected with a hash (T18, T19, T16), rejected without one (T8).
 */
async function resolveBankrOrder(deps: BankrDeps, row: AgenticOrder, fence: AgenticFence, latest?: { hash: Hex; onBlocked?(): void }): Promise<TradeReceiptFill | null> {
  const { store, journal, chain } = deps;
  // T21: terminal. T3b: a fresh unclaimed row is left alone until the T3 sweep finds it stale.
  if (row.outcome !== "open" || row.dispatch === "unclaimed") return null;
  const entry = await journal.get(row.idempotencyKey);
  if (entry === null) throw new Error("AGENTIC_JOURNAL_MISSING");
  if (row.disposition != null) {
    const disposition = bankrDispositionOf(row.disposition);
    if (disposition === null) return null;
    return disposition.direction === "commit" ? bankrCommit(deps, row, disposition.hash, fence, "finalized", { disposition })
      : bankrRollback(deps, row, "operator-landed-reverted", true, undefined, disposition);
  }
  if (row.finalCheck?.ok === false) return null;
  const latestFor = (H: Hex) => {
    if (latest?.hash !== H || row.boundBlock != null) return {};
    if (entry.state === "PENDING" || entry.state === "IN_PROGRESS" || entry.state === "COMMITTED") return { latest };
    latest.onBlocked?.();
    return {};
  };
  // T15: only the reserved binding finishes a commit (never `row.txHash` alone or the journal hash); both halves are one CAS.
  if (row.txHash !== null || row.userOpHash != null) return row.txHash === null || row.userOpHash == null ? holdBankr(store, row, "journal-conflict")
    : bankrCommit(deps, row, row.txHash, fence, row.boundBlock?.head ?? "finalized", latestFor(row.txHash));
  if (entry.state === "COMMITTED") return holdBankr(store, row, "journal-conflict");
  // T11: no recorded answer. Held unanswered, journal untouched (still PENDING); only `dispose` (refused, 7.4) or T11b leaves it.
  if (row.response === null) return holdBankr(store, row, "no-response");
  // T13: the journal step the executor would have applied after its answer record.
  if (entry.state === "PENDING") {
    if (row.response === "accepted") await journal.markInProgress(row.idempotencyKey, {});
    else await journal.markUnknown(row.idempotencyKey, row.cliResult ?? "no-response");
  }
  if (row.response === "no-response") {
    const end = priorEvidence(row)["portfolioAnswerAtMs"] ?? priorEvidence(row)["portfolioBuyAnswerAtMs"];
    const selling = row.receiptHead === "latest" && row.side === "sell";
    const cash = selling ? row.toToken : row.fromToken, stock = selling ? row.fromToken : row.toToken;
    if (typeof end === "number" && Number.isSafeInteger(end) && row.claimedAt !== null && end >= row.claimedAt && end - row.claimedAt <= 100_000
      && (row.side === "buy" || selling) && row.dispatch === "spawned" && row.holdReason === "no-response" && row.anchorBlock != null && row.minOutAtomic !== null
      && cash?.toLowerCase() === BASE_USDC.toLowerCase() && stock && row.toToken && row.fromToken && row.bankrRequest && bankrRequestDigest(row.bankrRequest) === row.bankrRequestDigest) {
      const wallet = await store.byAgent(row.agentId), sent = bankrSwapFields(row.bankrRequest);
      if (wallet?.state !== "bound" || wallet.walletAddress !== row.walletAddress || wallet.hireParams?.acceptedDedicatedWallet !== true
        || wallet.hireParams.settings.tradeMode !== "portfolio" || !wallet.hireParams.settings.portfolioTokens?.some(t => lower(t) === lower(stock))
        || sent?.idempotencyKey !== bankrIdempotencyKey(row.idempotencyKey) || lower(sent.toToken) !== lower(row.toToken) || lower(sent.fromToken) !== lower(row.fromToken)) return null;
      const head = row.receiptHead === "latest" ? "latest" : "finalized";
      const reader = deps.chain.at?.(head) ?? deps.chain;
      const op = await reader.portfolioBuyCandidate?.(row.walletAddress, BigInt(row.anchorBlock), row.claimedAt, end, undefined, row.fromToken);
      if (!op) return null;
      const fill = await verifyBankrSwap(reader, row, op.transactionHash);
      if (fill?.kind !== "fill" || fill.evidence.observation.chainId !== BASE_CHAIN_ID || fill.userOpHash !== (op.topics[0] === EP07_USER_OPERATION_EVENT ? op.topics[1] : op.transactionHash)
        || lower(fill.evidence.observation.receipt.blockHash) !== lower(op.blockHash) || fill.output < BigInt(row.minOutAtomic)
        || fill.flows.outputRaw < parseUnits(sent.minBuyAmount, baseTokenDecimals(row.toToken)) || await store.renewFence(fence) === null) return null;
      if (head === "latest" && op.windowEnd) {
        const boundary = await reader.blockHashAt?.(op.windowEnd.number);
        if (boundary?.kind !== "hash" || boundary.hash !== op.windowEnd.hash) return null;
      }
      return bankrCommit(deps, row, op.transactionHash, fence, head, { recovered: fill });
    }
    return holdBankr(store, row, "no-response");
  }
  // Held verdicts never change by time or retries (BSC I5); `receipt-missing` is a label, re-examined every pass.
  if (row.holdReason !== null && row.holdReason !== "receipt-missing") return null;
  const H = bankrHash(row.returnedOrderId);
  if (row.response === "accepted") return H === null ? holdBankr(store, row, "chain-verification")
    : bankrCommit(deps, row, H, fence, row.receiptHead ?? "finalized", latestFor(H));
  if (H === null) return bankrRollback(deps, row, "bankr-refused", false);
  const verdict = await verifyAgenticReverted(chain.at?.("finalized") ?? chain, row, H);
  if (verdict === null) return bankrReceiptWait(store, row);
  if (verdict.kind === "hold") return holdBankr(store, row, verdict.code);
  return bankrRollback(deps, row, "landed-reverted", false, verdict.evidence);
}

/** CORE-SPEC 7.4, the two witness sources: (a) the order's own S4 or S4r answer, (b) the gate's captured canonical result. Never a hash hint. */
function bankrWitnesses(row: AgenticOrder): { source: "answer" | "simulated"; cls: "S4" | "S4r"; hash: Hex }[] {
  const out: { source: "answer" | "simulated"; cls: "S4" | "S4r"; hash: Hex }[] = [];
  const own = bankrHash(row.returnedOrderId);
  if (own !== null && (row.response === "accepted" || row.response === "rejected")) out.push({ source: "answer", cls: row.response === "accepted" ? "S4" : "S4r", hash: own });
  const simulated = priorEvidence(row)["simulatedAnswer"] as Record<string, unknown> | undefined, hash = bankrHash(simulated?.["hash"]);
  if (hash !== null && (simulated?.["cls"] === "S4" || simulated?.["cls"] === "S4r")) out.push({ source: "simulated", cls: simulated["cls"], hash });
  return out;
}

/** Diagnostic only. A matching token flow cannot identify the off-chain swap request. */
export async function inspectHeldBankrSwap(chain: AgenticChain, orders: readonly AgenticOrder[], hash: Hex) {
  const held = orders.filter(o => o.kind === "swap" && o.outcome === "open" && o.response === "no-response" && o.holdReason === "no-response");
  if (held.length !== 1) throw new Error("AGENTIC_EXPECT_ONE_HELD_SWAP");
  const row = held[0]!;
  const reader = chain.at?.(row.receiptHead === "latest" ? "latest" : "finalized") ?? chain;
  const verdict = await verifyBankrSwap(reader, row, hash);
  const end = priorEvidence(row)["portfolioAnswerAtMs"] ?? priorEvidence(row)["portfolioBuyAnswerAtMs"];
  const request = row.bankrRequest ? bankrSwapFields(row.bankrRequest) : null;
  let discovery = "window-missing";
  if (row.claimedAt !== null && typeof end === "number" && row.anchorBlock != null && reader.portfolioBuyCandidate) {
    try {
      discovery = "no-verified-candidate";
      const candidate = await reader.portfolioBuyCandidate(row.walletAddress, BigInt(row.anchorBlock), row.claimedAt, end, reason => { discovery = reason; }, row.fromToken ?? BASE_USDC);
      if (candidate) discovery = candidate.transactionHash === hash ? "matched" : "different-hash";
    } catch { discovery = "rpc-read-failed"; }
  }
  const witnesses = bankrWitnesses(row);
  return { live: false, orderKey: row.idempotencyKey, bankrIdempotencyKey: bankrIdempotencyKey(row.idempotencyKey),
    requestDigest: row.bankrRequestDigest ?? null, hash, receipt: verdict?.kind === "fill" ? "verified" : verdict?.code ?? "unavailable",
    meetsMinimum: verdict?.kind === "fill" && row.minOutAtomic !== null ? verdict.output >= BigInt(row.minOutAtomic) : null,
    flows: verdict?.kind === "fill" ? verdict.flows : null,
    portfolioRecovery: { discovery, claimedAt: row.claimedAt, answerAt: typeof end === "number" ? end : null, anchorBlock: row.anchorBlock,
      dedicated: priorEvidence(row)["dedicatedPortfolioBuy"] === true, dispatch: row.dispatch,
      requestMatches: !!request && request.idempotencyKey === bankrIdempotencyKey(row.idempotencyKey) && bankrRequestDigest(row.bankrRequest!) === row.bankrRequestDigest,
      meetsSentMinimum: verdict?.kind === "fill" && request && row.toToken ? verdict.flows.outputRaw >= parseUnits(request.minBuyAmount, baseTokenDecimals(row.toToken)) : null },
    boundToOtherOrder: verdict?.kind === "fill" ? orders.some(o => o.idempotencyKey !== row.idempotencyKey && o.userOpHash?.toLowerCase() === verdict.userOpHash.toLowerCase()) : null,
    requestIdentity: witnesses.length === 0 ? "missing" : witnesses.every(w => w.hash === hash && w.cls === "S4") ? "matched" : "conflict" };
}

/** The `dispose` dry run's chain evidence (14.2 matrix, 6.1 `entryPointLogs`): W's operations and token flows since `anchor_block`, each operation with its bound order. */
async function bankrDisposeEvidence(deps: BankrDeps, row: AgenticOrder): Promise<unknown> {
  const logs = row.anchorBlock == null || row.fromToken === null || row.toToken === null || deps.chain.entryPointLogs === undefined ? null
    : await deps.chain.entryPointLogs(row.walletAddress, BigInt(row.anchorBlock), [row.fromToken, row.toToken]);
  if (logs === null) return "evidence-unavailable";
  const orders = await deps.store.orders();
  const word = (data: Hex, k: number): bigint => BigInt("0x" + (data.slice(2 + 64 * k, 2 + 64 * (k + 1)) || "0"));
  return {
    operations: logs.filter(l => lower(l.address) === lower(BASE_ENTRYPOINT_07) && lower(l.topics[0] ?? "") === EP07_USER_OPERATION_EVENT).map(l => ({
      transactionHash: l.transactionHash, blockNumber: l.blockNumber, endLogIndex: l.logIndex, userOpHash: l.topics[1] ?? null, success: word(l.data, 1) !== 0n,
      boundOrder: orders.find(o => o.userOpHash != null && lower(o.userOpHash) === lower(l.topics[1] ?? ""))?.idempotencyKey ?? null })),
    transfers: logs.filter(l => lower(l.topics[0] ?? "") === TRANSFER).map(l => ({ token: l.address, from: `0x${(l.topics[1] ?? "").slice(26)}`, to: `0x${(l.topics[2] ?? "").slice(26)}`,
      amountRaw: word(l.data, 0), transactionHash: l.transactionHash, blockNumber: l.blockNumber, logIndex: l.logIndex })),
  };
}

export type BankrDisposeBranch = { kind: "commit-tx" | "rollback-reverted"; hash: string };
/**
 * CORE-SPEC 7.4 `dispose` on Base, the code path the gate tool's `dispose` command calls (its parser, flags and output are the
 * 14.2 matrix, work package 9). `branch` null is the dry run: business state is never written, only the wallet fence (taken
 * and released here). Under the fence the order is reread and an eligible durable witness is required BEFORE anything else
 * (X01): a row whose `response` is null has none and is refused `AGENTIC_EVIDENCE_REQUIRED` without touching its claimant, so
 * a sender that resumes can still record its answer (T11b). Quiescence is therefore never reached in Phase 1 (`quiescence: null`).
 */
export async function disposeBankrOrder(deps: BankrDeps & { holder: string }, orderKey: string, branch: BankrDisposeBranch | null): Promise<Record<string, unknown>> {
  const { store } = deps;
  const chain = deps.chain.at?.("finalized") ?? deps.chain;
  const first = await store.getOrder(orderKey);
  if (first === null || first.kind !== "swap") throw new Error("AGENTIC_GATE_TARGET");
  const fence = await acquireAgenticFence(store, first.walletAddress, deps.holder);
  if (fence === null) throw new Error("agentic_wallet_busy");
  try {
    const row = await store.getOrder(orderKey);
    if (row === null) throw new Error("AGENTIC_GATE_TARGET");
    // 14.2: an unclaimed order is never disposed; the T3 sweep seals it with its cooldown.
    if (row.dispatch === "unclaimed") throw new Error("AGENTIC_DISPOSE_UNCLAIMED");
    const witnesses = bankrWitnesses(row);
    // The conflict rule (N02): two sources naming different hashes, or one hash with two outcomes.
    const conflict = witnesses.length === 2 && (witnesses[0]!.hash !== witnesses[1]!.hash || witnesses[0]!.cls !== witnesses[1]!.cls);
    if (branch === null) {
      return { orderKey: row.idempotencyKey, bankrIdempotencyKey: bankrIdempotencyKey(row.idempotencyKey), requestDigest: row.bankrRequestDigest ?? null,
        dispatch: row.dispatch, claimant: row.claimant, claimantInstance: row.claimant === null ? null : await store.getInstance(row.claimant), response: row.response,
        outcome: row.outcome, holdReason: row.holdReason, cliResult: row.cliResult, side: row.side, fromToken: row.fromToken, toToken: row.toToken, amountAtomic: row.amountAtomic,
        intendedRaw: row.intendedRaw, minOutAtomic: row.minOutAtomic, anchorBlock: row.anchorBlock ?? null, returnedOrderId: row.returnedOrderId, txHash: row.txHash,
        userOpHash: row.userOpHash ?? null, disposition: row.disposition ?? null, witnesses, conflict, hint: priorEvidence(row)["hint"] ?? null,
        chain: await bankrDisposeEvidence({ ...deps, chain }, row), live: false };
    }
    if (row.response === null) throw new Error("AGENTIC_EVIDENCE_REQUIRED");
    const H = bankrHash(branch.hash), needed = branch.kind === "commit-tx" ? "S4" : "S4r";
    const witness = H === null ? undefined : witnesses.find(w => w.hash === H && w.cls === needed);
    if (H === null || witness === undefined) throw new Error("AGENTIC_EVIDENCE_REQUIRED");
    let userOpHash: Hex, proof: AgenticReceipt;
    if (branch.kind === "commit-tx") {
      const verdict = await verifyBankrSwap(chain, row, H);
      if (verdict === null) throw new Error("AGENTIC_EVIDENCE_UNAVAILABLE");
      // A finalized reading that contradicts its S4 source (W's operation failed) is a conflict, never a commit.
      if (verdict.kind === "hold") throw new Error(verdict.code === "accepted-then-failed" ? "AGENTIC_WITNESS_CONFLICT" : "AGENTIC_SWAP_UNVERIFIED");
      if ((await store.orders()).some(o => o.idempotencyKey !== row.idempotencyKey && o.userOpHash != null && lower(o.userOpHash) === verdict.userOpHash)) throw new Error("AGENTIC_DISPOSITION_CONFLICT");
      userOpHash = verdict.userOpHash;
      proof = verdict.evidence;
    } else {
      const verdict = await verifyAgenticReverted(chain, row, H);
      if (verdict === null) throw new Error("AGENTIC_EVIDENCE_UNAVAILABLE");
      if (verdict.kind === "hold") {
        // A reading of W's operation as successful contradicts the S4r source; any other failure is unverified.
        const swap = await verifyBankrSwap(chain, row, H);
        throw new Error(swap !== null && (swap.kind === "fill" || swap.code !== "accepted-then-failed" && swap.code !== "unsupported-bundle") ? "AGENTIC_WITNESS_CONFLICT" : "AGENTIC_REVERT_UNVERIFIED");
      }
      userOpHash = verdict.userOpHash;
      proof = verdict.evidence;
    }
    if (conflict) throw new Error("AGENTIC_WITNESS_CONFLICT");
    if (row.disposition != null) throw new Error("AGENTIC_DISPOSITION_RECORDED");
    if (row.outcome !== "open") throw new Error("AGENTIC_DISPOSITION_BRANCH");
    const commit = branch.kind === "commit-tx";
    const receipt = proof.observation.receipt;
    const record: BankrDisposition = { v: 1, direction: commit ? "commit" : "rollback", branch: branch.kind, hash: H, userOpHash,
      block: { number: receipt.blockNumber.toString(), hash: receipt.blockHash }, witness, quiescence: null, recordedAtMs: await store.now() };
    const recorded = await store.reserveBankrBinding(row, commit ? { txHash: H, userOpHash } : null, record, { fence });
    if (recorded === null || recorded === "op-already-bound") throw new Error("AGENTIC_DISPOSITION_CONFLICT");
    // Then the commit order's steps 2 and 3, or the rollback order: the same completion the resolver makes from the record.
    await resolveBankrOrder(deps, recorded, fence);
    const after = await store.getOrder(orderKey);
    return { order: orderKey, disposition: branch.kind, outcome: after?.outcome ?? null, holdReason: after?.holdReason ?? null };
  } finally { await store.releaseFence(fence); }
}

/**
 * Operator ruling of 2026-12-03 ("làm cả 2 đi"): ONE manual rollback of ONE held Smart Portfolio buy, an exception to D20 for
 * this order only (as the P0.12 exception of 2026-11-30). Bankr answered its swap HTTP 400 with an unrecognized body (S8), so
 * no hash exists and the hashless reconcile finds no operation. The rollback is allowed only when, at the common finalized head:
 * the order is exactly the pinned key on the pinned wallet, still open, held `no-response`, with no hash, no witness and no
 * disposition; the whole send window is final and holds no wallet operation (`no-wallet-operation-in-window`); and the wallet's
 * balance of the bought stock is zero. Without `apply` it prints the checks and writes nothing.
 */
export const NO_OPERATION_ROLLBACK_ONCE = { orderKey: "0xf1eff7c274ee098e4a3917117d88732c209d4f84f988dd8877d37c73f0fceb0a",
  wallet: "0xed97cd59dc74b454672a83000b8dcdbb0a2ab7dc" } as const;
export async function disposeBankrNoOperationOnce(deps: BankrDeps & { holder: string }, orderKey: string, apply: boolean,
  pinned: { orderKey: string; wallet: string } = NO_OPERATION_ROLLBACK_ONCE): Promise<Record<string, unknown>> {
  if (orderKey !== pinned.orderKey) throw new Error("AGENTIC_EXCEPTION_NOT_AUTHORIZED");
  const { store, journal } = deps;
  const chain = deps.chain.at?.("finalized") ?? deps.chain;
  const first = await store.getOrder(orderKey);
  if (first === null || first.kind !== "swap" || first.walletAddress !== pinned.wallet) throw new Error("AGENTIC_GATE_TARGET");
  const fence = await acquireAgenticFence(store, first.walletAddress, deps.holder);
  if (fence === null) throw new Error("agentic_wallet_busy");
  try {
    const row = await store.getOrder(orderKey);
    if (row === null) throw new Error("AGENTIC_GATE_TARGET");
    const end = priorEvidence(row)["portfolioAnswerAtMs"];
    const shape = row.outcome === "open" && row.dispatch === "spawned" && row.response === "no-response" && row.holdReason === "no-response"
      && row.txHash === null && row.userOpHash == null && row.returnedOrderId === null && row.disposition == null && bankrWitnesses(row).length === 0
      && row.side === "buy" && lower(row.fromToken ?? "") === lower(BASE_USDC) && row.toToken !== null && row.claimedAt !== null && row.anchorBlock != null
      && typeof end === "number" && end >= row.claimedAt;
    if (!shape) throw new Error("AGENTIC_EXCEPTION_SHAPE");
    let discovery = "not-run";
    const candidate = await chain.portfolioBuyCandidate?.(row.walletAddress, BigInt(row.anchorBlock!), row.claimedAt!, end as number, reason => { discovery = reason; }, BASE_USDC);
    const header = await chain.block?.();
    const stockBalance = await chain.balance(row.walletAddress, row.toToken!);
    const checks = { noOperationInWindow: candidate === null && discovery === "no-wallet-operation-in-window", discovery,
      stockBalanceZero: stockBalance === 0n, finalizedBlock: header === undefined ? null : { number: header.number.toString(), hash: header.hash } };
    const ok = checks.noOperationInWindow && checks.stockBalanceZero && checks.finalizedBlock !== null;
    if (!apply) return { orderKey, agentId: row.agentId, wallet: row.walletAddress, toToken: row.toToken, amountAtomic: row.amountAtomic,
      claimedAt: row.claimedAt, answerAt: end, anchorBlock: row.anchorBlock, checks, eligible: ok, live: false };
    if (!ok) throw new Error("AGENTIC_EXCEPTION_EVIDENCE");
    const code = "operator-no-operation-once";
    if (await bankrJournalStep(journal, row, { rollback: code }, await store.now()) === "conflict") throw new Error("AGENTIC_DISPOSITION_CONFLICT");
    const done = await store.patchOrder(row, { outcome: "rolled-back", holdReason: null,
      evidence: { ...priorEvidence(row), code, noOperation: { ...checks, ruling: "2026-12-03", recordedAtMs: await store.now() } } }, { hold: null });
    if (done === null) throw new Error("AGENTIC_DISPOSITION_CONFLICT");
    const after = await store.getOrder(orderKey);
    return { order: orderKey, disposition: code, outcome: after?.outcome ?? null, holdReason: after?.holdReason ?? null, checks };
  } finally { await store.releaseFence(fence); }
}

/**
 * Operator ruling of 2026-12-05 ("Gỡ 1 lần"): ONE manual rollback of ONE held Smart Portfolio rebalance sell, an exception to
 * D20 for this order only. Bankr answered the sell HTTP 400 `slippage_exceeded` (S8 then; an S6 order refusal since a33f1ef,
 * which does not reach an order already held), so no hash exists and the hashless reconcile finds no operation. The rollback is
 * allowed only when, at the common finalized head: the order is exactly the pinned key on the pinned wallet, still open, held
 * `no-response`, with no hash, no witness and no disposition, sells the pinned stock for USDC, and its recorded answer is that
 * 400 `slippage_exceeded`; the whole send window is final and holds no wallet operation and no debit of the stock
 * (`no-wallet-operation-in-window`); and the wallet still holds exactly the pinned stock balance it held before the sell.
 * Without `apply` it prints the checks and writes nothing.
 */
export const SLIPPAGE_REFUSED_ROLLBACK_ONCE = { orderKey: "0x343dbf09358e8157c7abec40bd054b1d04691bc27d1615a80b580dc52f55c39b",
  wallet: "0xed97cd59dc74b454672a83000b8dcdbb0a2ab7dc", stock: "0xb2000000000000000000002d0ba3164cc74f58b7",
  stockBalance: 117_969_020_000_000_000n } as const;
export async function disposeBankrSlippageRefusedOnce(deps: BankrDeps & { holder: string }, orderKey: string, apply: boolean,
  pinned: { orderKey: string; wallet: string; stock: string; stockBalance: bigint } = SLIPPAGE_REFUSED_ROLLBACK_ONCE): Promise<Record<string, unknown>> {
  if (orderKey !== pinned.orderKey) throw new Error("AGENTIC_EXCEPTION_NOT_AUTHORIZED");
  const { store, journal } = deps;
  const chain = deps.chain.at?.("finalized") ?? deps.chain;
  const first = await store.getOrder(orderKey);
  if (first === null || first.kind !== "swap" || first.walletAddress !== pinned.wallet) throw new Error("AGENTIC_GATE_TARGET");
  const fence = await acquireAgenticFence(store, first.walletAddress, deps.holder);
  if (fence === null) throw new Error("agentic_wallet_busy");
  try {
    const row = await store.getOrder(orderKey);
    if (row === null) throw new Error("AGENTIC_GATE_TARGET");
    const prior = priorEvidence(row), end = prior["portfolioAnswerAtMs"];
    const answer = prior["answer"] as Record<string, unknown> | undefined;
    const shape = row.outcome === "open" && row.dispatch === "spawned" && row.response === "no-response" && row.holdReason === "no-response"
      && row.txHash === null && row.userOpHash == null && row.returnedOrderId === null && row.disposition == null && bankrWitnesses(row).length === 0
      && row.side === "sell" && lower(row.fromToken ?? "") === lower(pinned.stock) && lower(row.toToken ?? "") === lower(BASE_USDC)
      && row.claimedAt !== null && row.anchorBlock != null && typeof end === "number" && end >= row.claimedAt
      && answer?.["status"] === 400 && answer["error"] === "slippage_exceeded";
    if (!shape) throw new Error("AGENTIC_EXCEPTION_SHAPE");
    let discovery = "not-run";
    const candidate = await chain.portfolioBuyCandidate?.(row.walletAddress, BigInt(row.anchorBlock!), row.claimedAt!, end as number, reason => { discovery = reason; }, row.fromToken!);
    const header = await chain.block?.();
    const stockBalance = await chain.balance(row.walletAddress, row.fromToken!);
    const checks = { noOperationInWindow: candidate === null && discovery === "no-wallet-operation-in-window", discovery,
      stockBalance: stockBalance.toString(), stockBalanceUnchanged: stockBalance === pinned.stockBalance,
      finalizedBlock: header === undefined ? null : { number: header.number.toString(), hash: header.hash } };
    const ok = checks.noOperationInWindow && checks.stockBalanceUnchanged && checks.finalizedBlock !== null;
    if (!apply) return { orderKey, agentId: row.agentId, wallet: row.walletAddress, fromToken: row.fromToken, amountAtomic: row.amountAtomic,
      claimedAt: row.claimedAt, answerAt: end, anchorBlock: row.anchorBlock, answer: { status: answer?.["status"], error: answer?.["error"] }, checks, eligible: ok, live: false };
    if (!ok) throw new Error("AGENTIC_EXCEPTION_EVIDENCE");
    const code = "operator-slippage-refused-once";
    if (await bankrJournalStep(journal, row, { rollback: code }, await store.now()) === "conflict") throw new Error("AGENTIC_DISPOSITION_CONFLICT");
    const done = await store.patchOrder(row, { outcome: "rolled-back", holdReason: null,
      evidence: { ...prior, code, noOperation: { ...checks, ruling: "2026-12-05", recordedAtMs: await store.now() } } }, { hold: null });
    if (done === null) throw new Error("AGENTIC_DISPOSITION_CONFLICT");
    const after = await store.getOrder(orderKey);
    return { order: orderKey, disposition: code, outcome: after?.outcome ?? null, holdReason: after?.holdReason ?? null, checks };
  } finally { await store.releaseFence(fence); }
}

/**
 * Operator ruling of 2026-12-03 ("Ngoại lệ 1 lần"): ONE manual commit of ONE held Auto DCA level buy, an exception to D20 for
 * this swap only. Bankr answered the swap HTTP 504 after 30 s (S3), so the order holds no hash, yet the swap landed 29 s later
 * (the pinned transaction and user operation). The commit is allowed only when, at the common finalized head: the order sits
 * on the pinned wallet, is the wallet's only open swap, is still open and held `no-response` with no hash, no witness and no
 * disposition, buys the pinned stock with the pinned USDC amount, and carries its own intact Bankr request; the hire bound to
 * the wallet is that order's Auto DCA hire on that stock; the send window (claim to claim + 120 s) is final and holds exactly
 * two wallet operations, both pinned: Bankr's approval of exactly that USDC amount to the pinned spender (its receipt names
 * the wallet only in that Approval and its own successful user operation), then the swap, each found alone in its part of
 * the window (claim to the approval's second, the next second to the window's end); the swap receipt verifies as this
 * order's fill (exact input, output at or above both the order's `minOutAtomic` and the request's `minBuyAmount`); and no
 * other order is bound to the swap. It then writes the commit disposition and completes it through the resolver, as
 * `dispose --commit-tx` does. Without `apply` it prints the checks and writes nothing.
 */
export const LANDED_COMMIT_ONCE = { wallet: "0x1d18750722183838967ee023ba5a477f09359271",
  txHash: "0xd056cbd46aa51eff4c143852eeb469b6225d6625aee359c58dfe4a6dd9376375",
  userOpHash: "0xcc38ebb0b857f066c643b14eb26f7340878c9261465cdb7a536f281f10360ae8",
  approvalTxHash: "0x436fbd0b10f033a6680f41bf91d722b9b90c93f1c9d90728efb94ad2cb39c0f0",
  approvalAtMs: Date.parse("2026-12-03T09:53:04Z"), spender: "0x5567954cd026cebfe486062cb75848e0f1c12e58",
  stock: "0xb20000000000000000000078ee7ce2fe4908108c", amountAtomic: "20000000000000000000" } as const;
export const LANDED_COMMIT_WINDOW_MS = 120_000;
export type LandedCommitPin = { wallet: string; txHash: string; userOpHash: string; approvalTxHash: string; approvalAtMs: number; spender: string;
  stock: string; amountAtomic: string };
/** The pinned approval's receipt: successful, and naming the wallet only in one USDC Approval of exactly `raw` to the spender and in one successful user operation of the wallet. */
export function landedApprovalUserOp(proof: AgenticReceipt | null, A: Hex, W: Address, spender: string, raw: bigint, anchor: bigint): Hex | null {
  if (proof === null || proof.observation.chainId !== BASE_CHAIN_ID) return null;
  const R = proof.observation.receipt;
  if (R.status !== 1n || lower(R.transactionHash) !== A || R.blockNumber < anchor) return null;
  let approvals = 0, userOp: Hex | null = null;
  for (const log of R.logs) {
    if (log.removed === true || !log.topics.some(topic => namesWallet(topic, W))) continue;
    const emitter = lower(log.address), topic0 = lower(log.topics[0] ?? "");
    if (emitter === lower(BASE_USDC) && topic0 === APPROVAL && log.topics.length === 3 && namesWallet(log.topics[1]!, W)
      && lower(log.topics[2]!.slice(26)) === lower(spender.slice(2)) && /^0x[0-9a-f]{64}$/iu.test(log.data) && BigInt(log.data) === raw) { approvals += 1; continue; }
    if (emitter === lower(BASE_ENTRYPOINT_07) && topic0 === EP07_USER_OPERATION_EVENT && log.topics.length === 4 && namesWallet(log.topics[2]!, W)
      && userOp === null && log.data.length >= 130 && BigInt("0x" + log.data.slice(66, 130)) === 1n) { userOp = lower(log.topics[1]!) as Hex; continue; }
    return null;
  }
  return approvals === 1 ? userOp : null;
}
export async function disposeBankrLandedOnce(deps: BankrDeps & { holder: string }, orderKey: string, apply: boolean,
  pinned: LandedCommitPin = LANDED_COMMIT_ONCE): Promise<Record<string, unknown>> {
  const { store } = deps;
  const chain = deps.chain.at?.("finalized") ?? deps.chain;
  const H = bankrHash(pinned.txHash), U = bankrHash(pinned.userOpHash), A = bankrHash(pinned.approvalTxHash);
  if (H === null || U === null || A === null || !Number.isSafeInteger(pinned.approvalAtMs)) throw new Error("AGENTIC_EXCEPTION_NOT_AUTHORIZED");
  const first = await store.getOrder(orderKey);
  if (first === null || first.kind !== "swap" || lower(first.walletAddress) !== lower(pinned.wallet)) throw new Error("AGENTIC_EXCEPTION_NOT_AUTHORIZED");
  const fence = await acquireAgenticFence(store, first.walletAddress, deps.holder);
  if (fence === null) throw new Error("agentic_wallet_busy");
  try {
    const row = await store.getOrder(orderKey);
    if (row === null) throw new Error("AGENTIC_GATE_TARGET");
    const sent = row.bankrRequest ? bankrSwapFields(row.bankrRequest) : null;
    const shape = row.outcome === "open" && row.dispatch === "spawned" && row.response === "no-response" && row.holdReason === "no-response"
      && row.txHash === null && row.userOpHash == null && row.returnedOrderId === null && row.disposition == null && row.boundBlock == null
      && bankrWitnesses(row).length === 0 && row.side === "buy" && lower(row.fromToken ?? "") === lower(BASE_USDC)
      && lower(row.toToken ?? "") === lower(pinned.stock) && row.amountAtomic === pinned.amountAtomic && row.minOutAtomic !== null
      && row.claimedAt !== null && row.anchorBlock != null && row.bankrRequest != null && bankrRequestDigest(row.bankrRequest) === row.bankrRequestDigest
      && sent !== null && sent.idempotencyKey === bankrIdempotencyKey(row.idempotencyKey)
      && lower(sent.fromToken) === lower(BASE_USDC) && lower(sent.toToken) === lower(pinned.stock);
    if (!shape) throw new Error("AGENTIC_EXCEPTION_SHAPE");
    const wallet = await store.byAgent(row.agentId), settings = wallet?.hireParams?.settings;
    const entry = await deps.journal.get(row.idempotencyKey);
    const others = (await store.orders()).filter(o => o.idempotencyKey !== row.idempotencyKey);
    // The window in two contiguous parts on whole seconds (the discovery compares block seconds): [claim, approval], [approval + 1 s, end].
    let approvalDiscovery = "not-run", discovery = "not-run";
    const end = row.claimedAt! + LANDED_COMMIT_WINDOW_MS, anchor = BigInt(row.anchorBlock!);
    const ordered = row.claimedAt! <= pinned.approvalAtMs && pinned.approvalAtMs + 1_000 <= end;
    const approvalOp = !ordered ? null : await chain.portfolioBuyCandidate?.(row.walletAddress, anchor, row.claimedAt!, pinned.approvalAtMs,
      reason => { approvalDiscovery = reason; }, BASE_USDC) ?? null;
    const op = !ordered ? null : await chain.portfolioBuyCandidate?.(row.walletAddress, anchor, pinned.approvalAtMs + 1_000, end,
      reason => { discovery = reason; }, BASE_USDC) ?? null;
    const approvalUserOp = landedApprovalUserOp(await chain.receipt(A), A, row.walletAddress, pinned.spender, BigInt(row.amountAtomic!) / baseLaneFactor(BASE_USDC), anchor);
    const verdict = await verifyBankrSwap(chain, row, H);
    const fill = verdict?.kind === "fill" ? verdict : null;
    const checks = {
      dcaHire: wallet?.state === "bound" && lower(wallet.walletAddress ?? "") === lower(row.walletAddress) && settings?.tradeMode === "dca"
        && lower(settings.dcaToken ?? "") === lower(pinned.stock),
      onlyOpenSwap: !others.some(o => o.kind === "swap" && o.outcome === "open" && lower(o.walletAddress) === lower(row.walletAddress)),
      journalOpen: entry?.state === "UNKNOWN" || entry?.state === "PENDING",
      approvalAlone: approvalOp !== null && lower(approvalOp.transactionHash) === A && approvalUserOp !== null
        && approvalOp.topics[0] === EP07_USER_OPERATION_EVENT && lower(approvalOp.topics[1] ?? "") === approvalUserOp,
      approvalDiscovery: approvalOp === null ? (ordered ? approvalDiscovery : "window-order") : lower(approvalOp.transactionHash),
      uniqueOperationInWindow: op !== null && lower(op.transactionHash) === H
        && (op.topics[0] === EP07_USER_OPERATION_EVENT ? lower(op.topics[1] ?? "") === U : false),
      discovery: op === null ? (ordered ? discovery : "window-order") : lower(op.transactionHash),
      receiptVerified: fill !== null && fill.evidence.observation.chainId === BASE_CHAIN_ID && lower(fill.userOpHash) === U
        && (op === null || lower(fill.evidence.observation.receipt.blockHash) === lower(op.blockHash)),
      verdict: verdict === null ? "unavailable" : verdict.kind === "fill" ? "fill" : verdict.code,
      meetsMinimum: fill !== null && fill.output >= BigInt(row.minOutAtomic!) && fill.flows.outputRaw >= parseUnits(sent!.minBuyAmount, baseTokenDecimals(row.toToken!)),
      operationUnbound: !others.some(o => bankrHash(o.userOpHash) === U || bankrHash(o.txHash) === H || bankrHash(o.returnedOrderId) === H),
      output: fill === null ? null : { inputRaw: fill.flows.inputRaw.toString(), outputRaw: fill.flows.outputRaw.toString(), minOutAtomic: row.minOutAtomic,
        minBuyAmount: sent!.minBuyAmount, block: fill.evidence.observation.receipt.blockNumber.toString() },
    };
    const ok = checks.dcaHire && checks.onlyOpenSwap && checks.journalOpen && checks.approvalAlone && checks.uniqueOperationInWindow && checks.receiptVerified
      && checks.meetsMinimum && checks.operationUnbound;
    if (!apply) return { orderKey, agentId: row.agentId, wallet: row.walletAddress, toToken: row.toToken, amountAtomic: row.amountAtomic,
      claimedAt: row.claimedAt, windowEndMs: end, anchorBlock: row.anchorBlock, txHash: H, userOpHash: U, checks, eligible: ok, live: false };
    if (!ok || fill === null) throw new Error("AGENTIC_EXCEPTION_EVIDENCE");
    const receipt = fill.evidence.observation.receipt;
    const record: BankrDisposition = { v: 1, direction: "commit", branch: "operator-landed-once", hash: H, userOpHash: fill.userOpHash,
      block: { number: receipt.blockNumber.toString(), hash: lower(receipt.blockHash) as Hex },
      witness: { source: "operator-chain-evidence", ruling: "2026-12-03", approval: A, window: { startMs: row.claimedAt, approvalAtMs: pinned.approvalAtMs, endMs: end } },
      quiescence: null, recordedAtMs: await store.now() };
    const recorded = await store.reserveBankrBinding(row, { txHash: H, userOpHash: fill.userOpHash }, record, { fence });
    if (recorded === null || recorded === "op-already-bound") throw new Error("AGENTIC_DISPOSITION_CONFLICT");
    await resolveBankrOrder(deps, recorded, fence);
    const after = await store.getOrder(orderKey);
    return { order: orderKey, disposition: "operator-landed-once", outcome: after?.outcome ?? null, holdReason: after?.holdReason ?? null, txHash: H, checks };
  } finally { await store.releaseFence(fence); }
}

/**
 * Operator ruling of 2026-12-09 ("Gỡ 1 lần"): ONE manual commit of ONE held Schedule buy, an exception to D20 for this swap only.
 * The trade worker that claimed it exited mid-swap (a redeploy), so the order holds `no-response` with no hash and no witness,
 * yet the swap landed. The commit is allowed only when, at the common finalized head: the order is exactly the pinned key on the
 * pinned wallet, the wallet's only open swap, still open and held `no-response` with no hash, no witness and no disposition, buys
 * the pinned stock with the pinned USDC amount, and carries its own intact Bankr request; the hire bound to the wallet is that
 * order's Schedule hire on that stock; the send window (claim to claim + 120 s) is final and holds exactly three wallet
 * operations, all pinned, each found alone in its part of the window (claim to the approval's second, the next second to the
 * failed operation's second, the next second to the window's end): Bankr's approval of exactly that USDC amount to the pinned
 * spender, a failed operation whose receipt names the wallet only in its own revert reason and its own unsuccessful user
 * operation (so it moved nothing), then the swap; the swap receipt verifies as this order's fill (exact input, output at or
 * above both the order's `minOutAtomic` and the request's `minBuyAmount`); and no other order is bound to the swap. It then
 * writes the commit disposition and completes it through the resolver, as `dispose --commit-tx` does. Without `apply` it
 * prints the checks and writes nothing.
 */
export const SCHEDULE_LANDED_COMMIT_ONCE = { orderKey: "0x66cd5ce8ce1d4ebff04ff67f80098e7999d358b082a50fd4da16940f2c88077d",
  wallet: "0x74ff978cff355d6175f92e69937e3151adbe29b0",
  txHash: "0x3ae9bc203411e22f1de29d35d9391ace88207c169baa2cf2de4055f5ec5fd636",
  userOpHash: "0xd741795e0a9fdd371ab2281b66d0fdc39d3abd7164d1c3611219bb058f2b1401",
  approvalTxHash: "0x5b8ee510930fd11ba01033b59fa8b8f6ed7db3c249703214707502ee3fd39c6f",
  approvalAtMs: Date.parse("2026-12-06T12:31:52Z"),
  failedTxHash: "0x73e2878cf06cbb00a2bcb22b671c82f8a721ae3b1a310c03a2612637f8cc9477",
  failedUserOpHash: "0xfaf2da2b23f0f07bb3b79093c0db0083ecbdd476e2d3e0bc3fd75dda747bdd9b",
  failedAtMs: Date.parse("2026-12-06T12:32:13Z"),
  spender: "0x5567954cd026cebfe486062cb75848e0f1c12e58",
  stock: "0xb20000000000000000000078ee7ce2fe4908108c", amountAtomic: "3000000000000000000" } as const;
export type ScheduleLandedCommitPin = { orderKey: string; wallet: string; txHash: string; userOpHash: string; approvalTxHash: string; approvalAtMs: number;
  failedTxHash: string; failedUserOpHash: string; failedAtMs: number; spender: string; stock: string; amountAtomic: string };
/** The pinned failed operation's receipt: a successful bundle that names the wallet only in its own revert reason and in one unsuccessful user operation of the wallet. */
export function landedFailedUserOp(proof: AgenticReceipt | null, F: Hex, W: Address, anchor: bigint): Hex | null {
  if (proof === null || proof.observation.chainId !== BASE_CHAIN_ID) return null;
  const R = proof.observation.receipt;
  if (R.status !== 1n || lower(R.transactionHash) !== F || R.blockNumber < anchor) return null;
  let userOp: Hex | null = null, reasons = 0;
  for (const log of R.logs) {
    if (log.removed === true || !log.topics.some(topic => namesWallet(topic, W))) continue;
    const emitter = lower(log.address), topic0 = lower(log.topics[0] ?? "");
    if (emitter !== lower(BASE_ENTRYPOINT_07) || log.topics.length < 3 || !namesWallet(log.topics[2]!, W)) return null;
    if (topic0 === EP07_USER_OPERATION_REVERT_REASON) { reasons += 1; continue; }
    if (topic0 === EP07_USER_OPERATION_EVENT && log.topics.length === 4 && userOp === null && log.data.length >= 130
      && BigInt("0x" + log.data.slice(66, 130)) === 0n) { userOp = lower(log.topics[1]!) as Hex; continue; }
    return null;
  }
  return reasons <= 1 ? userOp : null;
}
export async function disposeBankrScheduleLandedOnce(deps: BankrDeps & { holder: string }, orderKey: string, apply: boolean,
  pinned: ScheduleLandedCommitPin = SCHEDULE_LANDED_COMMIT_ONCE): Promise<Record<string, unknown>> {
  if (orderKey !== pinned.orderKey) throw new Error("AGENTIC_EXCEPTION_NOT_AUTHORIZED");
  const { store } = deps;
  const chain = deps.chain.at?.("finalized") ?? deps.chain;
  const H = bankrHash(pinned.txHash), U = bankrHash(pinned.userOpHash), A = bankrHash(pinned.approvalTxHash);
  const F = bankrHash(pinned.failedTxHash), FU = bankrHash(pinned.failedUserOpHash);
  if (H === null || U === null || A === null || F === null || FU === null || !Number.isSafeInteger(pinned.approvalAtMs) || !Number.isSafeInteger(pinned.failedAtMs)) {
    throw new Error("AGENTIC_EXCEPTION_NOT_AUTHORIZED");
  }
  const first = await store.getOrder(orderKey);
  if (first === null || first.kind !== "swap" || lower(first.walletAddress) !== lower(pinned.wallet)) throw new Error("AGENTIC_EXCEPTION_NOT_AUTHORIZED");
  const fence = await acquireAgenticFence(store, first.walletAddress, deps.holder);
  if (fence === null) throw new Error("agentic_wallet_busy");
  try {
    const row = await store.getOrder(orderKey);
    if (row === null) throw new Error("AGENTIC_GATE_TARGET");
    const sent = row.bankrRequest ? bankrSwapFields(row.bankrRequest) : null;
    const shape = row.outcome === "open" && row.dispatch === "spawned" && row.response === "no-response" && row.holdReason === "no-response"
      && row.txHash === null && row.userOpHash == null && row.returnedOrderId === null && row.disposition == null && row.boundBlock == null
      && bankrWitnesses(row).length === 0 && row.side === "buy" && lower(row.fromToken ?? "") === lower(BASE_USDC)
      && lower(row.toToken ?? "") === lower(pinned.stock) && row.amountAtomic === pinned.amountAtomic && row.minOutAtomic !== null
      && row.claimedAt !== null && row.anchorBlock != null && row.bankrRequest != null && bankrRequestDigest(row.bankrRequest) === row.bankrRequestDigest
      && sent !== null && sent.idempotencyKey === bankrIdempotencyKey(row.idempotencyKey)
      && lower(sent.fromToken) === lower(BASE_USDC) && lower(sent.toToken) === lower(pinned.stock);
    if (!shape) throw new Error("AGENTIC_EXCEPTION_SHAPE");
    const wallet = await store.byAgent(row.agentId), settings = wallet?.hireParams?.settings;
    const entry = await deps.journal.get(row.idempotencyKey);
    const others = (await store.orders()).filter(o => o.idempotencyKey !== row.idempotencyKey);
    // The window in three contiguous parts on whole seconds (the discovery compares block seconds):
    // [claim, approval], [approval + 1 s, failed], [failed + 1 s, end].
    const discovery = { approval: "not-run", failed: "not-run", swap: "not-run" };
    const end = row.claimedAt! + LANDED_COMMIT_WINDOW_MS, anchor = BigInt(row.anchorBlock!);
    const ordered = row.claimedAt! <= pinned.approvalAtMs && pinned.approvalAtMs + 1_000 <= pinned.failedAtMs && pinned.failedAtMs + 1_000 <= end;
    const find = (startMs: number, endMs: number, part: keyof typeof discovery) => !ordered ? Promise.resolve(null)
      : chain.portfolioBuyCandidate?.(row.walletAddress, anchor, startMs, endMs, reason => { discovery[part] = reason; }, BASE_USDC) ?? Promise.resolve(null);
    const approvalOp = await find(row.claimedAt!, pinned.approvalAtMs, "approval") ?? null;
    const failedOp = await find(pinned.approvalAtMs + 1_000, pinned.failedAtMs, "failed") ?? null;
    const op = await find(pinned.failedAtMs + 1_000, end, "swap") ?? null;
    const approvalUserOp = landedApprovalUserOp(await chain.receipt(A), A, row.walletAddress, pinned.spender, BigInt(row.amountAtomic!) / baseLaneFactor(BASE_USDC), anchor);
    const failedUserOp = landedFailedUserOp(await chain.receipt(F), F, row.walletAddress, anchor);
    const verdict = await verifyBankrSwap(chain, row, H);
    const fill = verdict?.kind === "fill" ? verdict : null;
    const opIs = (found: AgenticChainLog | null, tx: Hex, userOp: Hex | null) => found !== null && userOp !== null && lower(found.transactionHash) === tx
      && found.topics[0] === EP07_USER_OPERATION_EVENT && lower(found.topics[1] ?? "") === userOp;
    const checks = {
      scheduleHire: wallet?.state === "bound" && lower(wallet.walletAddress ?? "") === lower(row.walletAddress) && settings !== undefined
        && isTradeScheduleSettings(settings) && lower(settings.scheduleToken ?? "") === lower(pinned.stock),
      onlyOpenSwap: !others.some(o => o.kind === "swap" && o.outcome === "open" && lower(o.walletAddress) === lower(row.walletAddress)),
      journalOpen: entry?.state === "UNKNOWN" || entry?.state === "PENDING",
      windowOrdered: ordered,
      approvalAlone: opIs(approvalOp, A, approvalUserOp),
      failedAlone: failedUserOp === FU && opIs(failedOp, F, failedUserOp),
      uniqueOperationInWindow: opIs(op, H, U),
      discovery: { approval: approvalOp === null ? discovery.approval : lower(approvalOp.transactionHash), failed: failedOp === null ? discovery.failed : lower(failedOp.transactionHash),
        swap: op === null ? discovery.swap : lower(op.transactionHash) },
      receiptVerified: fill !== null && fill.evidence.observation.chainId === BASE_CHAIN_ID && lower(fill.userOpHash) === U
        && (op === null || lower(fill.evidence.observation.receipt.blockHash) === lower(op.blockHash)),
      verdict: verdict === null ? "unavailable" : verdict.kind === "fill" ? "fill" : verdict.code,
      meetsMinimum: fill !== null && fill.output >= BigInt(row.minOutAtomic!) && fill.flows.outputRaw >= parseUnits(sent!.minBuyAmount, baseTokenDecimals(row.toToken!)),
      operationUnbound: !others.some(o => bankrHash(o.userOpHash) === U || bankrHash(o.txHash) === H || bankrHash(o.returnedOrderId) === H),
      output: fill === null ? null : { inputRaw: fill.flows.inputRaw.toString(), outputRaw: fill.flows.outputRaw.toString(), minOutAtomic: row.minOutAtomic,
        minBuyAmount: sent!.minBuyAmount, block: fill.evidence.observation.receipt.blockNumber.toString() },
    };
    const ok = checks.scheduleHire && checks.onlyOpenSwap && checks.journalOpen && checks.windowOrdered && checks.approvalAlone && checks.failedAlone
      && checks.uniqueOperationInWindow && checks.receiptVerified && checks.meetsMinimum && checks.operationUnbound;
    if (!apply) return { orderKey, agentId: row.agentId, wallet: row.walletAddress, toToken: row.toToken, amountAtomic: row.amountAtomic,
      claimedAt: row.claimedAt, windowEndMs: end, anchorBlock: row.anchorBlock, txHash: H, userOpHash: U, checks, eligible: ok, live: false };
    if (!ok || fill === null) throw new Error("AGENTIC_EXCEPTION_EVIDENCE");
    const receipt = fill.evidence.observation.receipt;
    const record: BankrDisposition = { v: 1, direction: "commit", branch: "operator-schedule-landed-once", hash: H, userOpHash: fill.userOpHash,
      block: { number: receipt.blockNumber.toString(), hash: lower(receipt.blockHash) as Hex },
      witness: { source: "operator-chain-evidence", ruling: "2026-12-09", approval: A, failed: F,
        window: { startMs: row.claimedAt, approvalAtMs: pinned.approvalAtMs, failedAtMs: pinned.failedAtMs, endMs: end } },
      quiescence: null, recordedAtMs: await store.now() };
    const recorded = await store.reserveBankrBinding(row, { txHash: H, userOpHash: fill.userOpHash }, record, { fence });
    if (recorded === null || recorded === "op-already-bound") throw new Error("AGENTIC_DISPOSITION_CONFLICT");
    await resolveBankrOrder(deps, recorded, fence);
    const after = await store.getOrder(orderKey);
    return { order: orderKey, disposition: "operator-schedule-landed-once", outcome: after?.outcome ?? null, holdReason: after?.holdReason ?? null, txHash: H, checks };
  } finally { await store.releaseFence(fence); }
}

/** GRID-OPEN-LATEST-SPEC: only a successful answer naming this exact opening order's hash can be read ahead of finality. */
export function gridArmSwapAnswerHash(order: AgenticOrder): Hex | null {
  if (!isGridArmSwap(order) || order.outcome !== "open" || order.dispatch !== "spawned" || order.response !== "accepted" || order.disposition != null
    || order.holdReason !== null && order.holdReason !== "receipt-missing") return null;
  const hash = bankrHash(order.returnedOrderId);
  if (hash === null || (order.txHash === null ? order.userOpHash != null : bankrHash(order.txHash) !== hash || bankrHash(order.userOpHash) === null)) return null;
  return hash;
}

async function gridArmSwapLatestHash(store: AgenticStore, order: AgenticOrder): Promise<Hex | null> {
  const hash = gridArmSwapAnswerHash(order);
  if (hash === null) return null;
  const [wallet, run] = await Promise.all([store.byAgent(order.agentId), store.gridRun(order.agentId)]);
  if (wallet?.state !== "bound" || wallet.walletAddress !== order.walletAddress || wallet.hireParams === null
    || run?.phase !== "arming" || run.walletAddress !== order.walletAddress) return null;
  const shape = gridShapeOf(wallet.hireParams.settings);
  return shape !== null && order.side === "buy" && order.fromToken?.toLowerCase() === lower(BASE_USDC) && order.toToken?.toLowerCase() === shape.stock
    && order.amountAtomic === baseToLane(BASE_USDC, shape.capitalRaw / 2n).toString() ? hash : null;
}

export async function resolveAgenticOrder(input: { store: AgenticStore; journal: ExecutionJournal; chain: AgenticChain;
  runner: BawRunner; masterKey: Buffer; order: AgenticOrder; fence: AgenticFence; positions: Pick<TradePositionStore, "insertRun">;
  /** CORE-SPEC 9.3: the validated Base configuration; absent on every other configuration. */ base?: BaseAgenticConfig;
  /** GRID-OPEN-LATEST-SPEC: only the hosted opening lane opts into provisional success. */
  gridArmLatest?: true; onGridArmLatestBlocked?: () => void }): Promise<TradeReceiptFill | null> {
  const { store, journal, chain, runner, masterKey, fence } = input;
  let row = await store.getOrder(input.order.idempotencyKey);
  if (row === null) return null;
  if (input.base !== undefined && row.finalCheck?.ok === false && row.disposition == null) return null;
  // GRID-SPEC 7.5: a grid order is swept, resolved and sealed only by the grid lane (`gridLane.ts`); its `quote_at` is always null, so the
  // swap sweep below would seal it without its journal, disposition or marker rules.
  if (row.kind === "grid-approve" || row.kind === "grid-arm" || row.kind === "grid-shift" || row.kind === "grid-close") return null;
  if (row.dispatch === "unclaimed" && (row.quoteAt === null || row.quoteAt < await store.now() - 30_000)) {
    // CORE-SPEC 4.6, 7.2 T3: on Base the sweep cannot know whether a refusal happened, so it writes the conservative
    // next_write_at (no code, no hold) in the same transaction as the seal.
    row = await store.patchOrder(row, { dispatch: "sealed" }, input.base === undefined ? undefined : { hold: null });
  }
  if (row === null) return null;
  if (["sealed", "not-started"].includes(row.dispatch)) { await terminalizeAgenticOrder(store, journal, row); return null; }
  // AGENTIC-EARN-SPEC R11.9: an earn row is held and resolved only by the earn step (earnLane.ts); a stale unclaimed one was still sealed above.
  if (row.kind === "earn-deposit" || row.kind === "earn-redeem") return null;
  if (row.kind !== "swap") {
    // AGENTIC-RECEIPT-WAIT-2 A: an approve-unverified sign is re-examined every pass with ONE receipt read: unreadable waits, a read approve
    // commits as dispose --approve-tx would, a read receipt that is not that approve holds chain-verification (terminal).
    if (row.kind === "x402-sign" && row.outcome === "open" && row.dispatch === "spawned" && row.response === "accepted"
      && row.holdReason === "approve-unverified" && row.approveTxHash !== null) {
      const hash = row.approveTxHash, read = await chain.receipt(hash);
      if (read !== null) {
        const proof = await verifyAgenticApproval({ ...chain, receipt: async () => read }, row.walletAddress, hash);
        await store.patchOrder(row, proof === null ? { holdReason: "chain-verification" }
          : { outcome: "committed", holdReason: null, evidence: { disposition: "approve-receipt", proof, quiescence: null } });
      }
      return null;
    }
    if (row.outcome === "open" && row.dispatch === "spawned" && row.holdReason === null) await store.patchOrder(row, {
      holdReason: row.response === null || row.response === "no-response" ? "no-response" : "sign-recovery" });
    return null;
  }
  if (input.base !== undefined) {
    const hash = input.gridArmLatest === true && row.receiptHead == null && chain.receiptLatest !== undefined ? await gridArmSwapLatestHash(store, row) : null;
    return resolveBankrOrder(input, row, fence, hash === null ? undefined : { hash, ...(input.onGridArmLatestBlocked === undefined ? {} : { onBlocked: input.onGridArmLatestBlocked }) });
  }
  if (row.outcome === "rolled-back") return null;
  const journalEntry = await journal.get(row.idempotencyKey);
  const committedHash = row.txHash ?? journalEntry?.externalRef.txHash ?? null;
  if (journalEntry?.state === "COMMITTED" && committedHash !== null) {
    if ((await store.orders()).some(o => o.idempotencyKey !== row!.idempotencyKey && o.txHash === committedHash)) {
      await store.patchOrder(row, { holdReason: "tx-already-bound" }); return null;
    }
    if (row.outcome === "open" && (row.response === null || row.response === "no-response") && row.evidence === null) {
      await store.patchOrder(row, { holdReason: "disposition-repair" }); return null;
    }
    const partial = typeof row.evidence === "object" && row.evidence !== null && "disposition" in row.evidence && row.evidence.disposition === "commit-partial";
    const recovered = await verifyAgenticSwap(chain, row, committedHash, partial);
    if (recovered === null) return null;
    if (row.outcome !== "committed" || row.fillCheck === "pending") {
      const completed = await store.completeFill(row, row.evidence ?? recovered.evidence, recovered.output, committedHash);
      if (completed !== null && row.minOutAtomic !== null && recovered.output < BigInt(row.minOutAtomic)) await input.positions.insertRun({ agentId: row.agentId,
        ownerAddress: row.walletAddress, dryRun: false, reason: "agentic-fill-check", events: [{ stage: row.side === "buy" ? "buy" : "sell", code: "fill-below-minimum",
          elapsedMs: 0, token: row.side === "buy" ? row.toToken! : row.fromToken!, reason: `out=${recovered.output} min=${row.minOutAtomic}` }] });
    }
    return recovered.fill;
  }
  if (row.response === null || row.response === "no-response") { await store.patchOrder(row, { holdReason: "no-response" }); return null; }
  // AGENTIC-RECEIPT-WAIT F1: receipt-missing is re-examined every pass like no-list-row (a hold from an unreadable receipt, not a verdict).
  if (row.holdReason !== null && row.holdReason !== "no-list-row" && row.holdReason !== "receipt-missing") return null;
  if (row.listSnapshot === null) return null;
  const listed = await agenticList(runner, store, masterKey, row.agentId, fence, ["--startTime", String(row.listSnapshot.startTimeMs), "--fromToken", row.fromToken!, "--toToken", row.toToken!]);
  if (listed === null) return null;
  const bound = (await store.orders(row.walletAddress)).filter(o => o.idempotencyKey !== row!.idempotencyKey).map(o => o.listedOrderId);
  const candidates = listed.rows.filter(r => !row!.listSnapshot!.ids.includes(bawOrderId(r["orderId"])!) && !bound.includes(bawOrderId(r["orderId"])));
  if (candidates.length === 0) { if (await store.now() - row.createdAt >= 1_800_000) await store.patchOrder(row, { holdReason: "no-list-row" }); return null; }
  if (candidates.length !== 1) { await store.patchOrder(row, { holdReason: "multiple-new-rows" }); return null; }
  const match = candidates[0]!;
  row = await store.patchOrder(row, { listedOrderId: bawOrderId(match["orderId"]), holdReason: null });
  if (row === null) return null;
  if (match["status"] === "PENDING") return null;
  const hash = typeof match["txHash"] === "string" && /^0x[0-9a-f]{64}$/i.test(match["txHash"]) ? match["txHash"].toLowerCase() as Hex : null;
  if (match["status"] === "FINISHED" && hash !== null) {
    if ((await store.orders()).some(o => o.idempotencyKey !== row!.idempotencyKey && o.txHash === hash)) { await store.patchOrder(row, { holdReason: "tx-already-bound" }); return null; }
    // AGENTIC-RECEIPT-WAIT F1: an unreadable receipt (null read, any cause) waits 30 min from created_at before a hold; a read receipt is judged
    // once, the full and the partial check on that one object, so a second flaky read cannot turn a valid receipt into a hold.
    const unread = await chain.receipt(hash);
    if (unread === null) { if (await store.now() - row.createdAt >= 1_800_000) await store.patchOrder(row, { holdReason: "receipt-missing" }); return null; }
    const read: AgenticChain = { ...chain, receipt: async () => unread };
    const fill = await verifyAgenticSwap(read, row, hash);
    if (fill === null) {
      const partial = row.side === "sell" ? await verifyAgenticSwap(read, row, hash, true) : null;
      await store.patchOrder(row, { holdReason: partial !== null && partial.input < BigInt(row.intendedRaw!) ? "partial-sell" : "chain-verification" }); return null;
    }
    const entry = await journal.get(row.idempotencyKey);
    if (entry?.state === "UNKNOWN") await journal.advanceUnknown(row.idempotencyKey, agenticResolutionEvidence(row, await store.now(), "chain-verified", fill.evidence), { txHash: hash });
    else if (entry?.state !== "COMMITTED") await journal.markCommitted(row.idempotencyKey, { txHash: hash });
    const completed = await store.completeFill(row, fill.evidence, fill.output, hash);
    if (completed === null) return null;
    if (row.minOutAtomic !== null && fill.output < BigInt(row.minOutAtomic)) await input.positions.insertRun({ agentId: row.agentId,
      ownerAddress: row.walletAddress, dryRun: false, reason: "agentic-fill-check", events: [{ stage: row.side === "buy" ? "buy" : "sell", code: "fill-below-minimum",
        elapsedMs: 0, token: row.side === "buy" ? row.toToken! : row.fromToken!, reason: `out=${fill.output} min=${row.minOutAtomic}` }] });
    return fill.fill;
  }
  if (match["status"] === "FAILED") {
    const proof = hash === null ? null : await chain.receipt(hash);
    // AGENTIC-RECEIPT-WAIT F1: FAILED with a hash and an unreadable receipt waits like the FINISHED branch; a read receipt decides.
    if (hash !== null && proof === null) { if (await store.now() - row.createdAt >= 1_800_000) await store.patchOrder(row, { holdReason: "receipt-missing" }); return null; }
    const rollback = hash === null && row.response === "rejected" || proof !== null && proof.from === row.walletAddress && proof.observation.receipt.status === 0n;
    if (!rollback) { await store.patchOrder(row, { holdReason: "accepted-then-failed" }); return null; }
    const entry = await journal.get(row.idempotencyKey);
    if (entry?.state === "UNKNOWN") await journal.resolveUnknown(row.idempotencyKey, agenticResolutionEvidence(row, await store.now(), hash === null ? "binance-rejected" : "landed-reverted", proof ?? undefined));
    else if (entry?.state !== "ROLLED_BACK") await journal.markRolledBack(row.idempotencyKey, "binance-rejected");
    await store.patchOrder(row, { outcome: "rolled-back", evidence: proof ?? { code: "binance-rejected" } });
  }
  return null;
}
