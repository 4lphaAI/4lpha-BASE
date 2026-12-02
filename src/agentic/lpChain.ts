import { decodeFunctionResult, type Address, type Hex } from "viem";
import { priceDeviationBps } from "../lp/rails.js";
import { getSqrtRatioAtTick, MAX_SQRT_RATIO, MAX_TICK, MIN_SQRT_RATIO, MIN_TICK } from "../lp/tickMath.js";
import { agenticAddress } from "./domain.js";
import { LP_MAX_HEAD_AGE_MS, LP_MIN_CARDINALITY, LP_MIN_GAS_WEI, LP_SPOT_TWAP_BPS, LP_TWAP_SECONDS, type LpAmounts, type LpRange } from "./lpMath.js";
import {
  GRID_COLLECT_MAX, GRID_TICK_SPACING, GRID_TOPICS, GRID_USDC, NFPM_ABI, SLIPSTREAM_NFPM, ZERO_WORD,
  encodeGridInner, gridCanonical, gridPoolFor, readGridAllowance, readGridBalance, readGridPool,
  readGridPoolPins, readGridPosition, readGridSlot0, wordTopic, type GridChain, type GridHeader,
  type GridLog, type GridPoolRead, type GridPositionRead,
} from "./slipstream.js";

export type LpChainState = {
  readonly head: GridHeader;
  readonly stock: Address;
  readonly wallet: Address;
  readonly pool: Address;
  readonly market: GridPoolRead;
  readonly balance: LpAmounts;
  readonly allowance: LpAmounts;
  readonly gasWei: bigint;
  readonly position: GridPositionRead | null;
  readonly fees: LpAmounts | null;
  readonly feeHistoryCheckpoint?: LpFeeHistoryCheckpoint;
};
export type LpFeeHistoryCheckpoint = { readonly tokenId: bigint; readonly block: bigint; readonly hash: Hex };
const feeHistoryCache = new WeakMap<GridChain, Map<bigint, LpFeeHistoryCheckpoint>>();

export function lpFreshHead(head: GridHeader, nowMs: number): boolean {
  const age = nowMs - Number(head.timestamp) * 1_000;
  return Number.isSafeInteger(nowMs) && age >= -2_000 && age <= LP_MAX_HEAD_AGE_MS;
}

export function lpMarketEligible(state: LpChainState): boolean {
  const { market } = state;
  return state.gasWei >= LP_MIN_GAS_WEI && market.unlocked && market.observationCardinality >= LP_MIN_CARDINALITY
    && market.liquidity >= 1_000_000_000_000n && market.twapTick >= MIN_TICK && market.twapTick <= MAX_TICK
    && market.tick >= MIN_TICK && market.tick < MAX_TICK
    && market.sqrtPriceX96 >= MIN_SQRT_RATIO && market.sqrtPriceX96 < MAX_SQRT_RATIO
    && market.sqrtPriceX96 >= getSqrtRatioAtTick(market.tick) && market.sqrtPriceX96 <= getSqrtRatioAtTick(market.tick + 1)
    && priceDeviationBps(market.sqrtPriceX96, getSqrtRatioAtTick(market.twapTick)) <= BigInt(LP_SPOT_TWAP_BPS);
}

export function lpOwned(position: GridPositionRead | null, wallet: Address, stock: Address, range?: LpRange, liquidity?: bigint):
  position is Extract<GridPositionRead, { kind: "owned" }> {
  return position?.kind === "owned" && agenticAddress(position.owner) === agenticAddress(wallet)
    && agenticAddress(position.token0) === GRID_USDC && agenticAddress(position.token1) === agenticAddress(stock)
    && position.tickSpacing === GRID_TICK_SPACING && (liquidity === undefined || liquidity === position.liquidity)
    && (range === undefined || range.tickLower === position.tickLower && range.tickUpper === position.tickUpper);
}

type LpStateInput = { readonly stock: Address; readonly wallet: Address; readonly tokenId?: bigint; readonly expectedLiquidity?: bigint;
  readonly expectedRange?: LpRange; readonly readFees?: boolean; readonly historyFromBlock?: bigint; readonly historyTransactions?: readonly Hex[];
  readonly historyCheckpoint?: LpFeeHistoryCheckpoint;
  readonly head?: "latest" | "finalized"; readonly closing?: boolean };

/** Finance reads agree across both RPCs and are pinned by EIP-1898 to this one canonical block hash. */
export async function readLpState(chain: GridChain, input: LpStateInput): Promise<LpChainState> {
  const stock = agenticAddress(input.stock), wallet = agenticAddress(input.wallet);
  const pool = gridPoolFor(stock);
  if (pool === null) throw new Error("LP_POOL_PIN");
  const head = await chain.header(input.head ?? "latest");
  const marketRead = input.closing ? readGridSlot0(chain, pool, head.hash).then(slot => ({
    ...slot, observationCardinality: 0, unlocked: false, liquidity: 0n, twapTick: slot.tick, tickCumulatives: [0n, 0n] as const,
  })) : readGridPool(chain, pool, head.hash, LP_TWAP_SECONDS);
  const [pin, market, balance0, balance1, allowance0, allowance1, gasWei, position] = await Promise.all([
    readGridPoolPins(chain, pool, stock, head.hash, null), marketRead,
    readGridBalance(chain, GRID_USDC, wallet, head.hash), readGridBalance(chain, stock, wallet, head.hash),
    readGridAllowance(chain, GRID_USDC, wallet, head.hash), readGridAllowance(chain, stock, wallet, head.hash), chain.balanceAt(wallet, head.hash),
    input.tokenId === undefined ? null : readGridPosition(chain, input.tokenId, head.hash),
  ]);
  if (!pin.ok) throw new Error("LP_POOL_PIN");
  if (input.tokenId !== undefined && !lpOwned(position, wallet, stock, input.expectedRange, input.expectedLiquidity)) throw new Error("LP_POSITION_CHANGED");
  const feeRead = input.readFees ? await readLpCollectible(chain, input, head).catch(() => null) : null;
  if (!await gridCanonical(chain, head)) throw new Error("LP_STATE_REPLACED");
  return { head, stock, wallet, pool, market, balance: { amount0: balance0, amount1: balance1 },
    allowance: { amount0: allowance0, amount1: allowance1 }, gasWei, position, fees: feeRead?.fees ?? null,
    ...(feeRead === null ? {} : { feeHistoryCheckpoint: feeRead.checkpoint }) };
}

const tokenIdTopic = (id: bigint): Hex => `0x${id.toString(16).padStart(64, "0")}`;
type LpMutationLogs = Readonly<{
  transfers: readonly GridLog[]; decreases: readonly GridLog[]; increases: readonly GridLog[]; collects: readonly GridLog[];
}>;
export async function readLpMutationLogs(chain: GridChain, tokenId: bigint, fromBlock: bigint, toBlock: bigint): Promise<LpMutationLogs> {
  const id = tokenIdTopic(tokenId);
  const listen = (topics: readonly (Hex | null)[]) => chain.logs({ address: SLIPSTREAM_NFPM, topics, fromBlock, toBlock });
  const [transfers, decreases, increases, collects] = await Promise.all([
    listen([GRID_TOPICS.transfer, null, null, id]), listen([GRID_TOPICS.nfpmDecrease, id]),
    listen([GRID_TOPICS.nfpmMinted, id]), listen([GRID_TOPICS.nfpmCollect, id]),
  ]);
  const checks = [[transfers, GRID_TOPICS.transfer, 3], [decreases, GRID_TOPICS.nfpmDecrease, 1],
    [increases, GRID_TOPICS.nfpmMinted, 1], [collects, GRID_TOPICS.nfpmCollect, 1]] as const;
  for (const [logs, signature, idIndex] of checks) {
    if (logs.some(log => agenticAddress(log.address) !== SLIPSTREAM_NFPM || log.topics[0]?.toLowerCase() !== signature
      || log.topics[idIndex]?.toLowerCase() !== id || log.blockNumber === undefined || log.blockNumber < fromBlock || log.blockNumber > toBlock
      || log.transactionHash === undefined || log.blockHash === undefined || log.transactionIndex === undefined)) throw new Error("LP_FEE_HISTORY");
  }
  return { transfers, decreases, increases, collects };
}

/** No decrease is legal while an NFT is active. Prove its creation and each subsequent manager mutation. */
async function readLpCollectible(chain: GridChain, input: LpStateInput, head: GridHeader):
  Promise<{ fees: LpAmounts; checkpoint: LpFeeHistoryCheckpoint }> {
  const { tokenId, historyFromBlock, historyTransactions, wallet } = input;
  if (tokenId === undefined || historyFromBlock === undefined || historyFromBlock < 1n || historyFromBlock > head.number
    || historyTransactions === undefined || historyTransactions.length === 0) throw new Error("LP_FEE_HISTORY");
  const approved = new Set(historyTransactions.map(hash => hash.toLowerCase()));
  const cache = feeHistoryCache.get(chain) ?? new Map<bigint, LpFeeHistoryCheckpoint>();
  feeHistoryCache.set(chain, cache);
  const known = cache.get(tokenId) ?? input.historyCheckpoint;
  const resume = known !== undefined && known.tokenId === tokenId && known.block >= historyFromBlock && known.block <= head.number
    && await gridCanonical(chain, { number: known.block, hash: known.hash });
  let mintCount = resume ? 1 : 0;
  let fromBlock = resume ? known.block + 1n : historyFromBlock;
  let span = 1_000n;
  // Some Base RPCs cap log spans below 2,000 blocks. Shrink on refusal and retain only canonical coverage.
  while (fromBlock <= head.number) {
    const toBlock = fromBlock + span - 1n < head.number ? fromBlock + span - 1n : head.number;
    const tail = await chain.headerByNumber(toBlock);
    if (tail === null || tail.number !== toBlock) throw new Error("LP_FEE_HISTORY");
    let mutations: LpMutationLogs;
    try { mutations = await readLpMutationLogs(chain, tokenId, fromBlock, toBlock); }
    catch (error) {
      if (span <= 64n) throw error;
      span = (span + 1n) / 2n;
      continue;
    }
    if (!await gridCanonical(chain, tail)) throw new Error("LP_FEE_HISTORY");
    const { transfers, decreases, increases, collects } = mutations;
    const isKnown = (hash: Hex | undefined) => hash !== undefined && approved.has(hash.toLowerCase());
    if (decreases.length > 0 || [...increases, ...collects].some(log => !isKnown(log.transactionHash))) {
      throw new Error("LP_FEE_HISTORY");
    }
    for (const transfer of transfers) {
      if (transfer.blockNumber !== historyFromBlock || transfer.topics.length !== 4 || transfer.data !== "0x"
        || transfer.topics[1]?.toLowerCase() !== ZERO_WORD || transfer.topics[2]?.toLowerCase() !== wordTopic(wallet)
        || !isKnown(transfer.transactionHash)
        || !increases.some(log => log.transactionHash === transfer.transactionHash)) throw new Error("LP_FEE_HISTORY");
      mintCount++;
    }
    fromBlock = toBlock + 1n;
    if (mintCount === 1) {
      cache.delete(tokenId);
      cache.set(tokenId, { tokenId, block: tail.number, hash: tail.hash });
      if (cache.size > 256) cache.delete(cache.keys().next().value!);
    }
  }
  if (mintCount !== 1) throw new Error("LP_FEE_HISTORY");
  const data = encodeGridInner({ fn: "collect", tokenId, recipient: wallet, amount0Max: GRID_COLLECT_MAX, amount1Max: GRID_COLLECT_MAX });
  const result = await chain.call(SLIPSTREAM_NFPM, data, head.hash, wallet);
  if (!result.ok || result.data.length !== 130) throw new Error("LP_FEE_READ");
  const [amount0, amount1] = decodeFunctionResult({ abi: NFPM_ABI, functionName: "collect", data: result.data });
  return { fees: { amount0, amount1 }, checkpoint: { tokenId, block: head.number, hash: head.hash } };
}
