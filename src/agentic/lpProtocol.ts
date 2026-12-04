import { encodeFunctionData, toEventSelector, type Address, type Hex } from "viem";
import { agenticAddress } from "./domain.js";
import { lpOwned, readLpMutationLogs, type LpChainState } from "./lpChain.js";
import { lpRangeValid, type LpAmounts, type LpRange } from "./lpMath.js";
import {
  GRID_COLLECT_MAX, GRID_TICK_SPACING, GRID_TOPICS, GRID_USDC, NFPM_ABI, SLIPSTREAM_NFPM, ZERO_WORD,
  encodeGridApprove, encodeGridInner, encodeGridMulticall, gridInputCarries, gridPoolFor, gridTickTopic,
  gridWord, readGridPoolPins, readGridPosition, wordTopic, type GridChain, type GridCollectCall,
  type GridHeader, type GridLog,
} from "./slipstream.js";

export const SLIPSTREAM_TOPICS = {
  ...GRID_TOPICS,
  increaseLiquidity: GRID_TOPICS.nfpmMinted,
} as const;
if (toEventSelector("IncreaseLiquidity(uint256,uint128,uint256,uint256,int24,int24)") !== SLIPSTREAM_TOPICS.increaseLiquidity) {
  throw new Error("LP_EVENT_SIGNATURE");
}

type LpFunding = { readonly range: LpRange; readonly amounts: LpAmounts; readonly minimum: LpAmounts; readonly deadline: bigint };
export type LpRawPlan =
  | { readonly kind: "approve"; readonly token: Address; readonly amount: bigint }
  | ({ readonly kind: "mint" } & LpFunding)
  | ({ readonly kind: "increase"; readonly tokenId: bigint; readonly liquidity: bigint } & LpFunding)
  | { readonly kind: "withdraw"; readonly tokenId: bigint; readonly liquidity: bigint; readonly range: LpRange; readonly minimum: LpAmounts; readonly deadline: bigint }
  | { readonly kind: "collect"; readonly tokenId: bigint; readonly liquidity: bigint; readonly range: LpRange };
type LpCall = { readonly to: Address; readonly data: Hex; readonly value: 0n };
const zero = { amount0: 0n, amount1: 0n };
const uint256Max = (1n << 256n) - 1n;

function bothPositive(amounts: LpAmounts): boolean { return amounts.amount0 > 0n && amounts.amount1 > 0n; }
function anyPositive(amounts: LpAmounts): boolean { return amounts.amount0 > 0n || amounts.amount1 > 0n; }
function validAmounts(amounts: LpAmounts): boolean {
  return amounts.amount0 >= 0n && amounts.amount1 >= 0n && amounts.amount0 <= uint256Max && amounts.amount1 <= uint256Max;
}
function within(amounts: LpAmounts, bound: LpAmounts): boolean { return amounts.amount0 <= bound.amount0 && amounts.amount1 <= bound.amount1; }
function eq(a: string | null | undefined, b: string): boolean { return a?.toLowerCase() === b.toLowerCase(); }

/** Rebuild the only exact encoding that the persisted plan authorizes. */
export function buildLpCall(plan: LpRawPlan, { stock, wallet }: Pick<LpChainState, "stock" | "wallet">): LpCall {
  if (gridPoolFor(stock) === null) throw new Error("LP_POOL_PIN");
  if (plan.kind === "approve") {
    if ((!eq(plan.token, GRID_USDC) && !eq(plan.token, stock)) || plan.amount <= 0n || plan.amount >= uint256Max) throw new Error("LP_APPROVAL");
    return { to: agenticAddress(plan.token), data: encodeGridApprove(SLIPSTREAM_NFPM, plan.amount), value: 0n };
  }
  if (!lpRangeValid(plan.range)) throw new Error("LP_CALL_RANGE");
  if ("tokenId" in plan && (plan.tokenId <= 0n || plan.tokenId > uint256Max || plan.liquidity <= 0n || plan.liquidity > GRID_COLLECT_MAX)) {
    throw new Error("LP_CALL_POSITION");
  }
  if ("deadline" in plan && (plan.deadline <= 0n || plan.deadline > uint256Max || !validAmounts(plan.minimum) || !anyPositive(plan.minimum))) {
    throw new Error("LP_CALL_FLOOR");
  }
  const collect = (tokenId: bigint): GridCollectCall => ({
    fn: "collect", tokenId, recipient: wallet, amount0Max: GRID_COLLECT_MAX, amount1Max: GRID_COLLECT_MAX,
  });
  if (plan.kind === "collect") return { to: SLIPSTREAM_NFPM, data: encodeGridInner(collect(plan.tokenId)), value: 0n };
  if (plan.kind === "withdraw") return { to: SLIPSTREAM_NFPM, data: encodeGridMulticall([
    { fn: "decreaseLiquidity", tokenId: plan.tokenId, liquidity: plan.liquidity, amount0Min: plan.minimum.amount0,
      amount1Min: plan.minimum.amount1, deadline: plan.deadline },
    collect(plan.tokenId),
  ]), value: 0n };
  if (!validAmounts(plan.amounts) || !within(plan.minimum, plan.amounts)
    || (plan.amounts.amount0 > 0n) !== (plan.minimum.amount0 > 0n)
    || (plan.amounts.amount1 > 0n) !== (plan.minimum.amount1 > 0n)
    || plan.kind === "increase" && !bothPositive(plan.minimum)) throw new Error("LP_CALL_FLOOR");
  const funding = { amount0Desired: plan.amounts.amount0, amount1Desired: plan.amounts.amount1,
    amount0Min: plan.minimum.amount0, amount1Min: plan.minimum.amount1, deadline: plan.deadline };
  if (plan.kind === "increase") return {
    to: SLIPSTREAM_NFPM, value: 0n, data: encodeFunctionData({
      abi: NFPM_ABI, functionName: "increaseLiquidity", args: [{ tokenId: plan.tokenId, ...funding }],
    }),
  };
  return { to: SLIPSTREAM_NFPM, value: 0n, data: encodeGridMulticall([{
    fn: "mint", token0: GRID_USDC, token1: stock, tickSpacing: GRID_TICK_SPACING, ...plan.range,
    ...funding, recipient: wallet, sqrtPriceX96: 0n,
  }]) };
}

export type LpReceiptVerdict =
  | { readonly status: "pending" | "disputed" }
  | { readonly status: "reverted"; readonly head: GridHeader }
  | ({ readonly status: "verified"; readonly head: GridHeader; readonly tokenId: bigint | null;
       readonly liquidity: bigint; readonly principal0: bigint; readonly principal1: bigint } & LpAmounts);
type Effect = { tokenId: bigint | null; liquidity: bigint; amounts: LpAmounts; principal: LpAmounts };
type VerifyInput = { readonly plan: LpRawPlan; readonly wallet: Address; readonly stock: Address; readonly hash: Hex;
  readonly head: "latest" | "finalized"; readonly anchor?: Pick<GridHeader, "number" | "hash"> };

/** The witness is the transaction block, including when the observation head is ahead of it. */
export async function verifyLpReceipt(chain: GridChain, { plan, wallet, stock, hash, head, anchor }: VerifyInput): Promise<LpReceiptVerdict> {
  let expected: LpCall;
  try { expected = buildLpCall(plan, { stock, wallet }); } catch { return { status: "disputed" }; }
  const pool = gridPoolFor(stock);
  if (pool === null || !/^0x[0-9a-f]{64}$/iu.test(hash)) return { status: "disputed" };
  try {
    const [tx, receipt, accepted] = await Promise.all([chain.transaction(hash), chain.receipt(hash), chain.header(head)]);
    if (tx === null || receipt === null || receipt.blockNumber > accepted.number) return { status: "pending" };
    if (!eq(tx.hash, hash) || !eq(receipt.transactionHash, hash) || tx.blockNumber !== receipt.blockNumber
      || !eq(tx.blockHash, receipt.blockHash) || tx.transactionIndex !== receipt.transactionIndex
      || !eq(tx.from, wallet) || !eq(receipt.from, wallet) || !eq(tx.to, expected.to) || !eq(receipt.to, expected.to)
      || tx.value !== expected.value || !gridInputCarries(tx.input, expected.data)) return { status: "disputed" };
    const block = await chain.headerByNumber(receipt.blockNumber);
    if (block === null) return { status: "pending" };
    if (block.number !== receipt.blockNumber || !eq(block.hash, receipt.blockHash)
      || block.number === accepted.number && !eq(accepted.hash, block.hash)) return { status: "disputed" };
    if (anchor !== undefined) {
      const observed = await chain.headerByNumber(anchor.number);
      if (observed === null) return { status: "pending" };
      if (observed.number !== anchor.number || block.number <= anchor.number || !eq(observed.hash, anchor.hash)) return { status: "disputed" };
    }
    if (receipt.status === "reverted") return head === "finalized" ? { status: "reverted", head: block } : { status: "pending" };
    if ("deadline" in plan && block.timestamp > plan.deadline) return { status: "disputed" };
    const logs = [...receipt.logs].sort((a, b) => a.logIndex - b.logIndex);
    if (logs.some((log, i) => log.blockNumber !== receipt.blockNumber || !eq(log.blockHash, block.hash)
      || !eq(log.transactionHash, hash) || log.transactionIndex !== tx.transactionIndex
      || !Number.isSafeInteger(log.logIndex) || log.logIndex < 0 || i > 0 && log.logIndex === logs[i - 1]!.logIndex)) return { status: "disputed" };
    const effect = proveEffects(plan, logs, wallet, stock, pool);
    if (effect === null) return { status: "disputed" };
    if (plan.kind !== "approve") {
      const pin = await readGridPoolPins(chain, pool, stock, block.hash, null);
      if (!pin.ok) return { status: pin.reason === "pool-unreadable" ? "pending" : "disputed" };
      if (effect.tokenId === null) return { status: "disputed" };
      const after = await readGridPosition(chain, effect.tokenId, block.hash);
      if (!lpOwned(after, wallet, stock, plan.range, effect.liquidity)) return { status: "disputed" };
      if (plan.kind !== "mint") {
        if (plan.kind === "collect" && anchor === undefined) return { status: "disputed" };
        const before = await readGridPosition(chain, plan.tokenId, block.parentHash);
        if (!lpOwned(before, wallet, stock, plan.range, plan.liquidity)) return { status: "disputed" };
      }
      // Block-end liquidity cannot distinguish an outside top-up followed by a decrease.
      // Isolate all mutations of this NFT between the dispatch observation and the receipt.
      let fromBlock = plan.kind === "mint" || anchor === undefined ? block.number : anchor.number + 1n;
      const expectedMutations = logs.filter(log => eq(log.address, SLIPSTREAM_NFPM) && !eq(log.topics[0], GRID_TOPICS.metadataUpdate));
      let confirmedMutations = 0;
      while (fromBlock <= block.number) {
        const toBlock = fromBlock + 63n < block.number ? fromBlock + 63n : block.number;
        const mutations = await readLpMutationLogs(chain, effect.tokenId, fromBlock, toBlock);
        const all = [...mutations.transfers, ...mutations.decreases, ...mutations.increases, ...mutations.collects];
        if (all.some(log => !eq(log.transactionHash, hash) || log.blockNumber !== block.number
          || !eq(log.blockHash, block.hash) || log.transactionIndex !== tx.transactionIndex
          || !expectedMutations.some(expected => expected.logIndex === log.logIndex && eq(expected.address, log.address)
            && expected.data === log.data && expected.topics.length === log.topics.length
            && expected.topics.every((topic, index) => eq(topic, log.topics[index]!))))) return { status: "disputed" };
        if (new Set(all.map(log => log.logIndex)).size !== all.length) return { status: "disputed" };
        confirmedMutations += all.length;
        fromBlock = toBlock + 1n;
      }
      if (confirmedMutations !== expectedMutations.length) return { status: "pending" };
    }
    const canonical = await chain.headerByNumber(block.number);
    if (canonical === null) return { status: "pending" };
    if (!eq(canonical.hash, block.hash)) return { status: "disputed" };
    return { status: "verified", head: block, tokenId: effect.tokenId, liquidity: effect.liquidity - (plan.kind === "increase" ? plan.liquidity : 0n),
      ...effect.amounts, principal0: effect.principal.amount0, principal1: effect.principal.amount1 };
  } catch { return { status: "pending" }; }
}

type Event = { readonly log: GridLog; readonly topics: readonly Hex[]; readonly data: Hex };
function words(event: Event, topics: number, count: number): readonly bigint[] | null {
  if (event.topics.length !== topics || event.data.length !== 2 + 64 * count || !/^0x[0-9a-f]*$/iu.test(event.data)) return null;
  return Array.from({ length: count }, (_, index) => gridWord(event.data, index)!);
}
function rangeMatches(event: Event, range: LpRange): boolean {
  return event.topics.length === 4 && event.topics[1] === wordTopic(SLIPSTREAM_NFPM)
    && gridTickTopic(event.topics[2]!) === range.tickLower && gridTickTopic(event.topics[3]!) === range.tickUpper;
}
function uintWord(value: bigint): Hex { return `0x${value.toString(16).padStart(64, "0")}`; }
function flow(events: readonly Event[], amount: bigint, from: Address, to: Address): boolean {
  return amount === 0n ? events.length === 0 : events.length === 1 && events[0]!.topics[0] === GRID_TOPICS.transfer
    && events[0]!.topics[1] === wordTopic(from) && events[0]!.topics[2] === wordTopic(to) && words(events[0]!, 3, 1)?.[0] === amount;
}

/** LP-SAMPLING-SPEC 2.9: how far a manager Collect amount may exceed what the pool paid (rounding, raw units of either token). */
export const LP_COLLECT_ROUNDING_RAW = 1_000n;
function collectRounding(asked: bigint, paid: bigint): boolean { return asked >= paid && asked - paid <= LP_COLLECT_ROUNDING_RAW; }

function proveEffects(plan: LpRawPlan, logs: readonly GridLog[], wallet: Address, stock: Address, pool: Address): Effect | null {
  const events: Event[] = logs.map(log => ({ log, topics: log.topics.map(topic => topic.toLowerCase() as Hex), data: log.data.toLowerCase() as Hex }));
  if (events.some(event => event.topics.some(topic => !/^0x[0-9a-f]{64}$/u.test(topic)))) return null;
  if (plan.kind === "approve") {
    const event = events[0];
    return events.length === 1 && event !== undefined && eq(event.log.address, plan.token) && event.topics[0] === GRID_TOPICS.approval
      && event.topics[1] === wordTopic(wallet) && event.topics[2] === wordTopic(SLIPSTREAM_NFPM)
      && words(event, 3, 1)?.[0] === plan.amount ? { tokenId: null, liquidity: 0n, amounts: zero, principal: zero } : null;
  }
  const token0 = events.filter(event => eq(event.log.address, GRID_USDC));
  const token1 = events.filter(event => eq(event.log.address, stock));
  const pools = events.filter(event => eq(event.log.address, pool));
  const manager = events.filter(event => eq(event.log.address, SLIPSTREAM_NFPM));
  if (events.length !== token0.length + token1.length + pools.length + manager.length) return null;
  const managerTopic = (topic: Hex) => manager.filter(event => event.topics[0] === topic);
  const poolTopic = (topic: Hex) => pools.filter(event => event.topics[0] === topic);
  if (plan.kind === "mint" || plan.kind === "increase") {
    const [mint] = poolTopic(GRID_TOPICS.poolMint), [increase] = managerTopic(SLIPSTREAM_TOPICS.increaseLiquidity);
    const [creation] = managerTopic(GRID_TOPICS.transfer);
    const metadata = managerTopic(GRID_TOPICS.metadataUpdate);
    if (mint === undefined || increase === undefined || pools.length !== 1 || metadata.length > 1
      || manager.length !== 1 + Number(plan.kind === "mint") + metadata.length || !rangeMatches(mint, plan.range)
      || mint.log.logIndex >= increase.log.logIndex) return null;
    const minted = words(mint, 4, 4), increased = words(increase, 2, 5);
    if (minted === null || increased === null || minted[0] !== BigInt(SLIPSTREAM_NFPM)
      || minted[1] !== increased[0] || minted[2] !== increased[1] || minted[3] !== increased[2]
      || gridTickTopic(uintWord(increased[3]!)) !== plan.range.tickLower || gridTickTopic(uintWord(increased[4]!)) !== plan.range.tickUpper) return null;
    const tokenId = BigInt(increase.topics[1]!);
    if (plan.kind === "mint" && (creation === undefined || creation.topics[1] !== ZERO_WORD || creation.topics[2] !== wordTopic(wallet)
      || creation.topics[3] !== uintWord(tokenId) || words(creation, 4, 0) === null
      || creation.log.logIndex < mint.log.logIndex || creation.log.logIndex > increase.log.logIndex)) return null;
    if (plan.kind === "increase" && (creation !== undefined || tokenId !== plan.tokenId)) return null;
    if (metadata.some(event => words(event, 1, 1)?.[0] !== tokenId)) return null;
    const amounts = { amount0: minted[2]!, amount1: minted[3]! };
    const liquidity = minted[1]! + (plan.kind === "increase" ? plan.liquidity : 0n);
    if (tokenId <= 0n || minted[1]! <= 0n || liquidity > GRID_COLLECT_MAX || !within(plan.minimum, amounts) || !within(amounts, plan.amounts)
      || !flow(token0, amounts.amount0, wallet, pool) || !flow(token1, amounts.amount1, wallet, pool)) return null;
    return { tokenId, liquidity, amounts, principal: zero };
  }
  const [collect] = managerTopic(GRID_TOPICS.nfpmCollect), [poolCollect] = poolTopic(GRID_TOPICS.poolCollect);
  const [decrease] = managerTopic(GRID_TOPICS.nfpmDecrease);
  const burns = poolTopic(GRID_TOPICS.poolBurn);
  const withdrawal = plan.kind === "withdraw";
  const metadata = managerTopic(GRID_TOPICS.metadataUpdate);
  if (collect === undefined || poolCollect === undefined || metadata.length > 1 + Number(withdrawal) || manager.length !== 1 + Number(withdrawal) + metadata.length
    || pools.length !== burns.length + 1 || burns.length > 1 + Number(withdrawal) || !rangeMatches(poolCollect, plan.range)
    || collect.topics[1] !== uintWord(plan.tokenId) || poolCollect.log.logIndex >= collect.log.logIndex
    || metadata.some(event => words(event, 1, 1)?.[0] !== plan.tokenId)) return null;
  const collected = words(collect, 2, 3), poolCollected = words(poolCollect, 4, 3);
  // LP-SAMPLING-SPEC 2.9: Slipstream's manager emits the amounts it asked the pool for; the pool pays its own rounded amounts,
  // observed 2 and 3 raw units lower (rotate withdraw 0xb966e0f9...3608, 2026-12-04). The pool's amounts are what moved, and
  // `flow` below requires them to equal the two Transfer events. The manager's may exceed them by at most LP_COLLECT_ROUNDING_RAW.
  if (collected === null || poolCollected === null || collected[0] !== BigInt(wallet) || poolCollected[0] !== BigInt(wallet)
    || !collectRounding(collected[1]!, poolCollected[1]!) || !collectRounding(collected[2]!, poolCollected[2]!)) return null;
  const amounts = { amount0: poolCollected[1]!, amount1: poolCollected[2]! };
  if (!flow(token0, amounts.amount0, pool, wallet) || !flow(token1, amounts.amount1, pool, wallet)
    || amounts.amount0 > GRID_COLLECT_MAX || amounts.amount1 > GRID_COLLECT_MAX) return null;
  let principal = zero;
  const nonZeroBurns = burns.filter(burn => words(burn, 4, 3)?.[0] !== 0n);
  if (burns.some(burn => !rangeMatches(burn, plan.range) || words(burn, 4, 3) === null || burn.log.logIndex > poolCollect.log.logIndex
    || words(burn, 4, 3)?.[0] === 0n && (words(burn, 4, 3)?.[1] !== 0n || words(burn, 4, 3)?.[2] !== 0n))) return null;
  if (withdrawal) {
    const [burn] = nonZeroBurns;
    if (decrease === undefined || burn === undefined || nonZeroBurns.length !== 1 || decrease.topics[1] !== uintWord(plan.tokenId)
      || burn.log.logIndex >= decrease.log.logIndex || decrease.log.logIndex >= poolCollect.log.logIndex) return null;
    const decreased = words(decrease, 2, 3), burned = words(burn, 4, 3);
    if (decreased === null || burned === null || decreased[0] !== plan.liquidity || burned.some((value, index) => value !== decreased[index])) return null;
    principal = { amount0: decreased[1]!, amount1: decreased[2]! };
    if (!within(plan.minimum, principal) || !within(principal, amounts)) return null;
  } else if (decrease !== undefined || nonZeroBurns.length > 0 || !bothPositive(amounts)) return null;
  return { tokenId: plan.tokenId, liquidity: withdrawal ? 0n : plan.liquidity, amounts, principal };
}
