import type { Address } from "viem";
import { getAmountsForLiquidity, getSqrtRatioAtTick } from "../lp/tickMath.js";
import type { TradePositionStore } from "../store/tradePositions.js";
import type { TradeSettings } from "../trade/settings.js";
import { BASE_PINNED_STOCKS } from "./base.js";
import { agenticAddress, type AgenticOrder, type AgenticWallet } from "./domain.js";
import type { AgenticStore } from "./store.js";
import { GRID_HOLD_CODES, GRID_MIN_MINUTES_BETWEEN_EXITS, GRID_RAILS, GRID_SHIFT_GAS_WEI, gridShapeOf, isGridKind, isGridShiftSkipReason, type GridHoldCode, type GridRung, type GridShiftSkipReason, type GridStep, type GridWitness } from "./grid.js";
import { gridArmLatestOrderState, gridShiftLatestScope, isGridArmSwap } from "./gridArmLatest.js";
import { GRID_TICK_SPACING, GRID_TOPICS, GRID_USDC, SLIPSTREAM_NFPM, ZERO_WORD, gridTickTopic, gridWord, readGridBalance, readGridPool, readGridPosition, wordTopic, type GridChain, type GridHeader } from "./slipstream.js";

/**
 * GRID-SPEC 10, GRID-INTERFACE 4 and addendum A5: the `grid` block of a grid hire's public view. Every chain value is read at one `latest`
 * block by hash; a failed read leaves its own field null (the caller turns a throw into a null block). No number is invented: a value
 * that cannot be computed is null.
 */

const Q192 = 1n << 192n;
/** A5: USDC per one stock token at a sqrt price (token0 USDC 6 places, token1 the stock 8), before the B20 multiplier, 6 decimals. */
function usdcPerStock(sqrtPriceX96: bigint): string {
  const micro = 100n * 1_000_000n * Q192 / (sqrtPriceX96 * sqrtPriceX96);
  return `${micro / 1_000_000n}.${(micro % 1_000_000n).toString().padStart(6, "0")}`;
}
const priceAtTick = (tick: number): string => usdcPerStock(getSqrtRatioAtTick(tick));
/** Raw stock valued in raw USDC at a sqrt price (token0 per token1 = Q192 / P^2). */
const stockInUsdc = (stockRaw: bigint, sqrtPriceX96: bigint): bigint => stockRaw * Q192 / (sqrtPriceX96 * sqrtPriceX96);
const stepOf = (o: AgenticOrder): GridStep | null => typeof o.gridStep === "object" && o.gridStep !== null ? o.gridStep as GridStep : null;
const max0 = (v: bigint): bigint => v < 0n ? 0n : v;
const GRID_VIEW_ORDERS = 50;
const CLOSED_CODE = /^[a-z][a-z0-9-]{0,40}$/u;
const HEX_WORD = /^0x[0-9a-fA-F]{64}$/u;
const LANE_PER_USDC_RAW = 10n ** 12n;

/** Rolling-witness refusal codes share the private result field with execution diagnostics. */
function publicGridSkipReason(order: AgenticOrder): GridShiftSkipReason | "grid-came-back" | null {
  const result = order.cliResult;
  if (order.outcome !== "rolled-back" || order.txHash !== null || (result !== "grid-came-back" && !isGridShiftSkipReason(result))) return null;
  const decision = order.gridDecision as { cause?: unknown } | null | undefined;
  return order.kind === "grid-shift" || gridShiftLatestScope(order) === "refill" || order.kind === "grid-approve" && decision?.cause === "refill" ? result : null;
}

/**
 * GRID-DETAIL-HOTFIX H2: the wallet's raw USDC and stock at hire. `hireFacts.grid` carries them from this hotfix on. A hire recorded
 * before has only the USDC the gate read (`factsRead.usdtWei`, lane units, written at stage gated and not rewritten once bound) and no
 * stock read at all: its stock at hire is taken as 0 (the assumption is the hotfix's, stated in its report). Null when neither exists.
 */
function hireWallet(row: AgenticWallet): { usdc: bigint; stock: bigint } | null {
  const g = row.hireFacts?.grid;
  if (g?.walletUsdcRaw !== undefined && g.walletStockRaw !== undefined && /^\d+$/u.test(g.walletUsdcRaw) && /^\d+$/u.test(g.walletStockRaw)) {
    return { usdc: BigInt(g.walletUsdcRaw), stock: BigInt(g.walletStockRaw) };
  }
  const f = row.factsRead;
  if (f !== null && "walletApi" in f && /^\d+$/u.test(f.usdtWei)) return { usdc: BigInt(f.usdtWei) / LANE_PER_USDC_RAW, stock: 0n };
  return null;
}

/** H6: one rung's amounts inside its range at the view's price and its owed fees, raw (token0 USDC, token1 the stock); null when unread. */
function rungAmounts(p: { amount0: bigint; amount1: bigint; owed0: bigint; owed1: bigint } | null): { amount0Raw: string | null; amount1Raw: string | null; owed0Raw: string | null; owed1Raw: string | null } {
  return p === null ? { amount0Raw: null, amount1Raw: null, owed0Raw: null, owed1Raw: null }
    : { amount0Raw: p.amount0.toString(), amount1Raw: p.amount1.toString(), owed0Raw: p.owed0.toString(), owed1Raw: p.owed1.toString() };
}

type ViewRung = Pick<GridRung, "tokenId" | "role" | "tickLower" | "tickUpper" | "liquidity" | "createdAt" | "closeReason" | "invLastBlock" | "invLastFunded"> & {
  state: GridRung["state"] | "pending";
};

/** Pair the pool Mint with the following NFPM mint Transfer, in receipt order (GRID-SPEC 7.6). */
async function pendingRungs(chain: GridChain, order: AgenticOrder, W: Address, pool: Address, latest: GridHeader, tick: number | null): Promise<ViewRung[]> {
  if (order.txHash === null) return [];
  const receipt = await chain.receipt(order.txHash);
  if (receipt?.status !== "success" || receipt.blockNumber > latest.number || receipt.transactionHash.toLowerCase() !== order.txHash.toLowerCase()
    || (order.kind !== "grid-arm" && order.kind !== "grid-shift")) return [];
  const block = receipt.blockNumber === latest.number ? latest : await chain.headerByNumber(receipt.blockNumber);
  if (block?.hash.toLowerCase() !== receipt.blockHash.toLowerCase()) return [];
  const step = stepOf(order);
  const planned = step?.kind === "grid-arm" || step?.kind === "grid-shift" ? step.mints : [];
  const rows: ViewRung[] = [];
  let mint: { tickLower: number; tickUpper: number; liquidity: string } | null = null;
  for (const log of [...receipt.logs].sort((a, b) => a.logIndex - b.logIndex)) {
    if (log.transactionHash !== undefined && log.transactionHash.toLowerCase() !== receipt.transactionHash.toLowerCase()) return [];
    const [event, indexedOwner, recipient, id] = log.topics.map(t => t.toLowerCase());
    if (event === GRID_TOPICS.poolMint) {
      if (mint !== null || log.address.toLowerCase() !== pool || indexedOwner !== wordTopic(SLIPSTREAM_NFPM) || log.topics.length !== 4
        || log.data.length !== 2 + 64 * 4 || gridWord(log.data, 0) !== BigInt(SLIPSTREAM_NFPM)) return [];
      const tickLower = gridTickTopic(log.topics[2]!), tickUpper = gridTickTopic(log.topics[3]!);
      if (tickLower === null || tickUpper === null || tickLower >= tickUpper) return [];
      mint = { tickLower, tickUpper, liquidity: gridWord(log.data, 1)!.toString() };
    } else if (log.address.toLowerCase() === SLIPSTREAM_NFPM && event === GRID_TOPICS.transfer) {
      if (mint === null || indexedOwner !== ZERO_WORD || recipient !== wordTopic(W) || id === undefined || !HEX_WORD.test(id) || log.topics.length !== 4 || log.data !== "0x") return [];
      const { tickLower, tickUpper } = mint;
      const role = planned.find(m => m.tickLower === tickLower && m.tickUpper === tickUpper)?.role
        ?? (tick === null ? null : tick < tickLower ? "buy" : tick >= tickUpper ? "sell" : null);
      if (role === null) return [];
      rows.push({ ...mint, tokenId: BigInt(id).toString(), role, state: "pending", createdAt: Number(block.timestamp * 1000n),
        closeReason: null, invLastBlock: null, invLastFunded: null });
      mint = null;
    }
  }
  return mint === null ? rows : [];
}

export async function agenticGridPublicView(input: { store: AgenticStore; positions: TradePositionStore; chain?: GridChain; row: AgenticWallet; s: TradeSettings; W: Address;
  agentId: string; orders: readonly AgenticOrder[] }): Promise<Record<string, unknown>> {
  const { store, row, s, W, agentId } = input;
  const shape = gridShapeOf(s);
  if (shape === null) throw new Error("GRID_VIEW_SHAPE");
  const [run, recorded] = await Promise.all([store.gridRun(agentId), store.gridRungs(agentId)]);
  const rungs: ViewRung[] = [...recorded];
  const grid = input.orders.filter(o => o.kind === "grid-approve" || o.kind === "grid-arm" || o.kind === "grid-shift" || o.kind === "grid-close");
  const lastClose = grid.filter(o => o.kind === "grid-close").sort((a, b) => a.createdAt - b.createdAt).at(-1);
  const closePlan = lastClose === undefined ? null : stepOf(lastClose);
  const floorWait = new Set(closePlan?.kind === "grid-close" ? closePlan.rows.filter(r => r.disposition === "floor-wait").map(r => r.id) : []);
  // Chain reads at one latest block by hash; each failure only nulls its own field.
  let head: GridHeader | null = null, tick: number | null = null, sqrt: bigint | null = null, usdc: bigint | null = null, stock: bigint | null = null, eth: bigint | null = null;
  // GRID-DETAIL-HOTFIX H6: the amounts inside the range at the current price and the owed fees, kept apart; PnL sums both.
  const inside = new Map<string, { amount0: bigint; amount1: bigint; owed0: bigint; owed1: bigint }>();
  if (input.chain !== undefined) {
    try {
      head = await input.chain.header("latest");
      const pool = await readGridPool(input.chain, shape.pool, head.hash, GRID_RAILS.twapWindowSeconds);
      sqrt = pool.sqrtPriceX96;
      tick = pool.tick;
    } catch { sqrt = null; }
    if (head !== null) {
      const latest = head.hash;
      const seen = new Set(recorded.map(r => r.tokenId));
      for (const order of grid.filter(o => o.outcome === "open")) {
        try {
          for (const r of await pendingRungs(input.chain, order, W, shape.pool, head, tick)) {
            if (!seen.has(r.tokenId)) { rungs.push(r); seen.add(r.tokenId); }
          }
        } catch { /* An unavailable receipt adds no rows. */ }
      }
      try { [usdc, stock] = await Promise.all([readGridBalance(input.chain, GRID_USDC, W, latest), readGridBalance(input.chain, shape.stock, W, latest)]); } catch { usdc = null; stock = null; }
      try { eth = await input.chain.balanceAt(W, latest); } catch { eth = null; }
      for (const r of rungs.filter(r => r.state !== "closed")) {
        try {
          const p = await readGridPosition(input.chain, BigInt(r.tokenId), latest);
          if (p.kind !== "owned" || p.owner !== W || sqrt === null || (r.state === "pending" &&
            (p.token0 !== GRID_USDC || p.token1 !== shape.stock || p.tickSpacing !== GRID_TICK_SPACING || p.tickLower !== r.tickLower || p.tickUpper !== r.tickUpper))) continue;
          const a = getAmountsForLiquidity(sqrt, p.tickLower, p.tickUpper, p.liquidity);
          inside.set(r.tokenId, { ...a, owed0: p.owed0, owed1: p.owed1 });
        } catch { /* Leave unread amounts unknown. */ }
      }
    }
  }
  // GRID-DETAIL-HOTFIX H2: PnL attributed to the agent. A Bankr wallet is the user's, not dedicated as a BSC agent wallet is, so the
  // wallet's other funds at hire (its USDC above the capital, all its stock) are set aside: the agent holds what is left of the wallet's
  // USDC and stock plus its live positions (inside the range and owed), at the pool price, less the capital. Null when any part is unread
  // or the hire-time figures are unknown. Law 1 still applies: a later deposit or withdrawal by the owner moves the figure, as on BSC.
  const live = rungs.filter(r => r.state !== "closed");
  const held = live.every(r => inside.has(r.tokenId));
  const atHire = hireWallet(row);
  const otherUsdc = atHire === null ? null : max0(atHire.usdc - shape.capitalRaw), otherStock = atHire?.stock ?? null;
  const gross = sqrt === null || usdc === null || stock === null || !held || otherUsdc === null || otherStock === null ? null
    : usdc - otherUsdc + stockInUsdc(stock - otherStock, sqrt)
      + live.reduce((sum, r) => { const p = inside.get(r.tokenId)!; return sum + p.amount0 + p.owed0 + stockInUsdc(p.amount1 + p.owed1, sqrt!); }, 0n) - shape.capitalRaw;
  const grossBps = gross === null || shape.capitalRaw <= 0n ? null : Number(gross * 10_000n / shape.capitalRaw);
  // Fees from the committed orders' own evidence: exact only where every called position's split was proven (7.6 item 6).
  let fees = 0n, complete = true;
  for (const o of grid.filter(o => o.outcome === "committed")) {
    const state = gridArmLatestOrderState(o);
    if (state === "orphaned" || state === "invalid") { complete = false; continue; }
    const called = (o.evidence as { called?: { fees: { amount0: string; amount1: string } | null }[] } | null)?.called ?? [];
    for (const c of called) {
      if (c.fees === null) { complete = false; continue; }
      fees += BigInt(c.fees.amount0) + (sqrt === null ? 0n : stockInUsdc(BigInt(c.fees.amount1), sqrt));
      if (sqrt === null && BigInt(c.fees.amount1) > 0n) complete = false;
    }
  }
  // HODL: the whole capital in stock at the arm price, valued now (null without the arm price or the current one).
  const hodl = run?.armSqrtPrice == null || sqrt === null ? null : (() => {
    const armSqrt = BigInt(run.armSqrtPrice!), allStock = shape.capitalRaw * armSqrt * armSqrt / Q192, value = stockInUsdc(allStock, sqrt);
    // H3: the gain in basis points of the capital, as BSC's tile shows it (truncated toward zero).
    const gain = value - shape.capitalRaw;
    return { valueUsdcRaw: value.toString(), gainUsdcRaw: gain.toString(), gainBps: shape.capitalRaw <= 0n ? null : Number(gain * 10_000n / shape.capitalRaw) };
  })();
  // Fills: the committed shift's far edge, with its completion time preserved when the receipt witness is finalized.
  const fills = grid.filter(o => {
    if (o.kind !== "grid-shift" || o.outcome !== "committed" || o.txHash === null) return false;
    const state = gridArmLatestOrderState(o);
    return state !== "invalid" && state !== "orphaned";
  }).map(o => {
    const w = (stepOf(o) as { witness?: GridWitness } | null)?.witness;
    return w === undefined ? null : { atMs: o.updatedAt, role: w.role, price: priceAtTick(w.role === "buy" ? w.range.tickUpper : w.range.tickLower), txHash: o.txHash! };
  }).filter((f): f is NonNullable<typeof f> => f !== null);
  let usage: { count: number; latestClaimedAt: number | null } | null = null;
  try { usage = await store.gridShiftUsage(agentId); } catch { usage = null; }
  const heldApprove = grid.find(o => o.kind === "grid-approve" && o.outcome === "open" && o.holdReason !== null);
  const heldMotion = grid.some(o => o.kind !== "grid-approve" && o.outcome === "open" && o.holdReason !== null);
  let last: string | null = null;
  try { last = (await input.positions.listRuns(W, agentId, 1))[0]?.reason ?? null; } catch { last = null; }
  const known = (code: string | null): GridHoldCode | null => code !== null && (GRID_HOLD_CODES as readonly string[]).includes(code) ? code as GridHoldCode : null;
  // H1: while the run arms on a bound hire, the lane's plain wait (`grid-waiting`, or no code yet) reads as `grid-arming`; any real hold wins.
  const arming = row.state === "bound" && (run === null || run.phase === "arming");
  const latestStates = input.orders.map(gridArmLatestOrderState);
  const witnessHold = latestStates.some(s => s === "orphaned" || s === "invalid");
  const holdCode: GridHoldCode | null = witnessHold ? "held" : run?.phase === "stranded" ? "stranded" : heldMotion ? "held" : heldApprove !== undefined ? "approval-unresolved"
    : run?.phase === "closing" ? (known(last) === "grid-close-floor" || known(last) === "grid-close-check" ? known(last) : "closing")
    : row.entriesStopped !== null && row.state === "bound" ? "entries-stopped" : run?.phase === "closed" ? null
    : arming && (known(last) === null || known(last) === "grid-waiting") ? "grid-arming"
    : !arming && (last === "grid-arming" || last === "grid-waiting" && latestStates.includes("pending")) ? null : known(last);
  return {
    pool: shape.pool, token: shape.stock, symbol: BASE_PINNED_STOCKS.find(x => agenticAddress(x.address) === shape.stock)?.symbol ?? null,
    phase: run?.phase ?? "arming", gapTicks: shape.gapTicks, widthTicks: shape.widthTicks, deployPctBps: shape.deployPctBps, shiftsPerDay: shape.shiftsPerDay,
    rungs: rungs.filter(r => r.state !== "pending" || inside.has(r.tokenId)).map(r => ({ role: r.role, tokenId: r.tokenId, tickLower: r.tickLower, tickUpper: r.tickUpper,
      // A5: token0 is USDC, so the lower USDC price comes from the upper tick.
      lowerPrice: priceAtTick(r.tickUpper), upperPrice: priceAtTick(r.tickLower), liquidity: r.liquidity, state: r.state, closeReason: r.closeReason,
      invLastBlock: r.invLastBlock === null ? null : String(r.invLastBlock), invLastFunded: r.invLastFunded, floorWait: r.state !== "closed" && floorWait.has(r.tokenId),
      // H6: the row's age and its chain amounts at the view's block (null for a closed or unread rung).
      openedAtMs: r.createdAt, ...rungAmounts(r.state === "closed" ? null : inside.get(r.tokenId) ?? null) })),
    poolPriceUsdc: sqrt !== null && sqrt > 0n ? usdcPerStock(sqrt) : null,
    estimatedShiftGasWei: GRID_SHIFT_GAS_WEI.toString(),
    buffer: { usdcRaw: usdc?.toString() ?? null, stockRaw: stock?.toString() ?? null, ethWei: eth?.toString() ?? null, nextShiftGasWei: (4n * GRID_SHIFT_GAS_WEI).toString() },
    lanes: { shiftsLast24h: usage?.count ?? 0, shiftsPerDay: shape.shiftsPerDay,
      nextAllowedAtMs: usage?.latestClaimedAt == null ? null : usage.latestClaimedAt + GRID_MIN_MINUTES_BETWEEN_EXITS * 60_000 },
    pnl: { grossUsdcRaw: gross?.toString() ?? null, grossBps, feesUsdcRaw: complete ? fees.toString() : null, feeSplitComplete: complete },
    hodl, fills,
    // H5: the run log of a grid hire, its orders (the arm swap included), newest first. Skip reasons are closed codes.
    orders: input.orders.filter(o => isGridKind(o.kind) || isGridArmSwap(o)).sort((a, b) => b.createdAt - a.createdAt || b.idempotencyKey.localeCompare(a.idempotencyKey))
      .slice(0, GRID_VIEW_ORDERS).map(o => ({ kind: isGridArmSwap(o) ? "arm-swap" : o.kind, outcome: o.outcome, disposition: o.gridDisposition ?? null,
        holdReason: o.holdReason !== null && CLOSED_CODE.test(o.holdReason) ? o.holdReason : null, skipReason: publicGridSkipReason(o),
        createdAtMs: o.createdAt, updatedAtMs: o.updatedAt,
        txHash: o.txHash !== null && HEX_WORD.test(o.txHash) ? o.txHash : null })), ceilings: run?.ceilingUsdcRaw == null || run.ceilingStockRaw == null ? null : { usdcRaw: run.ceilingUsdcRaw, stockRaw: run.ceilingStockRaw },
    holdCode,
    // Y07: `hashReturned` false means the approve is held for good (D20) and a new hire on this wallet is not possible.
    approvalUnresolved: heldApprove === undefined ? null : { hashReturned: heldApprove.txHash !== null },
    stranded: run?.phase === "stranded" && run.revokedAt !== null ? { revokedAtMs: run.revokedAt } : null,
  };
}
