import { randomUUID } from "node:crypto";
import type { Hex } from "viem";
import { spotSwapOutput } from "../lp/rails.js";
import { getAmountsForLiquidity, getLiquidityForAmounts, getMintAmountsForLiquidity } from "../lp/tickMath.js";
import { BANKR_REFUSALS, GRID_REFUSALS, bankrCredentialRef, bankrHash, bankrIdempotencyKey, bankrSwapRequest, type BankrResult, type BankrRunner } from "./bankr.js";
import { BANKR_HOLD_RETRY_MS, BANKR_REQUOTE_MARGIN_BPS, BANKR_WRITE_GRANT_EXPIRY_MS, BANKR_WRITE_SPACING_MS, BASE_CHAIN_ID, BASE_TRADE_CONFIG,
  baseLaneFactor, baseToLane, bankrRequoteCandidate, bankrSlippageBps, type BaseAgenticConfig } from "./base.js";
import { agenticUiString, type AgenticFence, type AgenticWallet } from "./domain.js";
import { recordAgenticConnection } from "./execute.js";
import { lpFreshHead, lpMarketEligible, readLpState } from "./lpChain.js";
import { LP_MIN_GAS_WEI, LP_PRICE_IMPACT_BPS, LP_SLIPPAGE_BPS, lpBreachSide, lpCompoundEligible, lpDecreaseMinimum, lpExitAllowed,
  lpMintMinimum, lpObserveBreach, lpRotateMintRange, lpRotateRange, lpSwapPlan, type LpAmounts, type LpRange } from "./lpMath.js";
import { buildLpCall, verifyLpReceipt, type LpRawPlan } from "./lpProtocol.js";
import { LP_EMPTY_PAIR, LP_EVENTS_KEPT, lpProjection, lpWireAnchor, type AgenticLpRun, type LpEvent, type LpOperation, type LpPair, type LpPlan, type LpRecordedStep } from "./lpRun.js";
import { verifyAgenticReverted, verifyLpBankrSwap, type AgenticChain } from "./resolve.js";
import { GRID_USDC, readGridBalance, type GridChain, type GridHeader } from "./slipstream.js";
import type { AgenticStore, LpDisposition } from "./store.js";

type LpDeps = { store: AgenticStore; chain: GridChain; bankrChain: AgenticChain; runner: BankrRunner; base: BaseAgenticConfig;
  masterKey: Buffer; holder: string; canClaim: () => boolean; enabled: boolean };
type LpState = Awaited<ReturnType<typeof readLpState>>;
const raw = (pair: LpPair): LpAmounts => ({ amount0: BigInt(pair.amount0), amount1: BigInt(pair.amount1) });
const wire = (pair: LpAmounts): LpPair => ({ amount0: pair.amount0.toString(), amount1: pair.amount1.toString() });
const add = (a: LpPair, b: LpAmounts): LpPair => wire({ amount0: BigInt(a.amount0) + b.amount0, amount1: BigInt(a.amount1) + b.amount1 });
const subtract = (a: LpPair, b: LpAmounts): LpPair => add(a, { amount0: -b.amount0, amount1: -b.amount1 });
const includes = (available: LpAmounts, required: LpAmounts): boolean => available.amount0 >= required.amount0 && available.amount1 >= required.amount1;
const ticks = ({ tickLower, tickUpper }: LpRange): LpRange => ({ tickLower, tickUpper });
const openingRange = (row: AgenticWallet): LpRange => ({ tickLower: row.hireParams!.settings.lpLowerTick!, tickUpper: row.hireParams!.settings.lpUpperTick! });
const operation = (kind: LpOperation["kind"], range: LpRange, assets: LpPair = LP_EMPTY_PAIR): LpOperation =>
  ({ kind, range: ticks(range), assets, swapped: false, withdrawn: false, collected: false, side: null });
/**
 * An error's first line for the log, every URL of any scheme removed (an RPC or database endpoint can carry a key or a
 * password; audit R4 P03), cut to 80 characters.
 */
export function lpLogReason(error: unknown): string {
  return String((error as Error)?.message ?? error).split("\n")[0]!.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/giu, "[url]").slice(0, 80);
}

/** LP-SAMPLING-SPEC 2.4: one log line when the reason a breach is (not) progressing changes for an agent, never per sample. */
const breachReasons = new Map<string, string>();
export function noteLpBreach(agentId: string, reason: string, log: (line: string) => void = line => console.warn(line)): void {
  const kind = reason.split(" ")[0]!;
  if (breachReasons.get(agentId) === kind) return;
  breachReasons.set(agentId, kind);
  log(`lp_breach ${agentId} ${reason}`);
}

/**
 * LP-SAMPLING-SPEC 2.7: a ready breach confirmed again at a newer common head, for the same NFT, range and side, moves to that
 * head; the ready sample becomes `lastObservation`, which dispatch still proves canonical. The 30 s freshness rules then
 * judge an observation read in this step, not one taken before the fee read and the write grant.
 */
export function refreshReadyBreach(run: AgenticLpRun, state: Pick<LpState, "head" | "market">, mode: "swapless" | "swapped"): void {
  const breach = run.breach, position = run.position;
  if (breach === null || !breach.ready || position === null || breach.tokenId !== position.tokenId
    || breach.tickLower !== position.tickLower || breach.tickUpper !== position.tickUpper
    || lpBreachSide(position, state.market.tick, mode) !== breach.side || state.head.number <= BigInt(breach.block)) return;
  // Audit L01: only within LP_READY_REFRESH_MAX_MS of the ORIGINAL ready sample. A ready rotate held longer (a pause, a
  // refusal wait, a witness wait) is not refreshed, so the 30 s rules drop it and a new hold must build.
  const readyAtMs = breach.readyAtMs ?? breach.timeMs, readyBlock = breach.readyBlock ?? breach.block, readyHash = breach.readyHash ?? breach.hash;
  const timeMs = Number(state.head.timestamp) * 1_000;
  if (timeMs - readyAtMs > LP_READY_REFRESH_MAX_MS) return;
  // Audit L02: lastObservation stays the original ready sample through every refresh, so dispatch proves it canonical.
  run.lastObservation = { number: readyBlock, hash: readyHash };
  run.breach = { ...breach, block: state.head.number.toString(), hash: state.head.hash, timeMs, readyAtMs, readyBlock, readyHash };
}
/** Audit L01: how long after the original ready sample a ready breach may still be confirmed at a newer head. */
export const LP_READY_REFRESH_MAX_MS = 120_000;

/**
 * LP-SAMPLING-SPEC 2.13: a raw submit (not a swap) answered HTTP 400 with a well-formed JSON object that is no known class
 * (classifier reason `other`) and carries no hash member of any kind: refused before sending. Anything else stays held (D20).
 */
export function submitRefusedBeforeSend(planKind: string, result: BankrResult): boolean {
  const meta = result.meta;
  return planKind !== "swap" && result.kind === "no-response" && meta?.cls === "unknown" && meta.httpStatus === 400 && meta.reason === "other"
    && meta.answer !== undefined && meta.bareRefusal === true
    // Every member known (an unlisted member could be a hash under another name) and none of them a hash or a request id; the
    // adapter judged the values too (audit R5 Q01, `bankrBareRefusal`).
    && !meta.answer.keys.some(key => key.startsWith("other:") || ["hash", "txHash", "transactionHash", "approvalTxHash", "requestId"].includes(key));
}

/** Run log (2026-12-05): keeps the last LP_EVENTS_KEPT failed dispatches; display only. */
function recordLpEvent(run: AgenticLpRun, event: LpEvent): void {
  run.events = [...(run.events ?? []), event].slice(-LP_EVENTS_KEPT);
}

const exitAllowed = (run: AgenticLpRun, now: number, holdMs: number): boolean =>
  lpExitAllowed(run.exits, now, holdMs) && (run.openedAt == null || lpExitAllowed([run.openedAt], now, holdMs));

export function newLpRun(row: AgenticWallet): AgenticLpRun {
  const { stock, pool } = row.hireFacts!.lp!;
  return { version: 0, agentId: row.agentId!, wallet: row.walletAddress!, stock, pool, phase: "opening", position: null,
    operation: operation("open", openingRange(row), { amount0: (BigInt(row.hireParams!.settings.capitalQuoteWei!) / baseLaneFactor(GRID_USDC)).toString(), amount1: "0" }),
    step: null, fees: null, claimedFees: LP_EMPTY_PAIR, compounded: LP_EMPTY_PAIR, residual: LP_EMPTY_PAIR,
    lastAction: null, witnesses: [], transactions: [], breach: null, lastObservation: null, exits: [], nextWriteAt: 0, parked: null, hold: null };
}

function persistPlan(plan: LpRawPlan): Exclude<LpPlan, { kind: "swap" }> {
  switch (plan.kind) {
    case "approve": return { ...plan, amount: plan.amount.toString() };
    case "withdraw": return { ...plan, range: ticks(plan.range), tokenId: plan.tokenId.toString(), liquidity: plan.liquidity.toString(), minimum: wire(plan.minimum), deadline: plan.deadline.toString() };
    case "collect": return { ...plan, range: ticks(plan.range), tokenId: plan.tokenId.toString(), liquidity: plan.liquidity.toString() };
    case "mint": return { ...plan, range: ticks(plan.range), amounts: wire(plan.amounts), minimum: wire(plan.minimum), deadline: plan.deadline.toString() };
    case "increase": return { ...plan, range: ticks(plan.range), tokenId: plan.tokenId.toString(), liquidity: plan.liquidity.toString(), amounts: wire(plan.amounts), minimum: wire(plan.minimum), deadline: plan.deadline.toString() };
  }
}

function rawPlan(plan: Exclude<LpPlan, { kind: "swap" }>): LpRawPlan {
  switch (plan.kind) {
    case "approve": return { ...plan, amount: BigInt(plan.amount) };
    case "withdraw": return { ...plan, tokenId: BigInt(plan.tokenId), liquidity: BigInt(plan.liquidity), minimum: raw(plan.minimum), deadline: BigInt(plan.deadline) };
    case "collect": return { ...plan, tokenId: BigInt(plan.tokenId), liquidity: BigInt(plan.liquidity) };
    case "mint": return { ...plan, amounts: raw(plan.amounts), minimum: raw(plan.minimum), deadline: BigInt(plan.deadline) };
    case "increase": return { ...plan, tokenId: BigInt(plan.tokenId), liquidity: BigInt(plan.liquidity), amounts: raw(plan.amounts), minimum: raw(plan.minimum), deadline: BigInt(plan.deadline) };
  }
}

async function checkWitnesses(chain: GridChain, run: AgenticLpRun, head: GridHeader): Promise<"clear" | "pending" | "wait" | "reorg"> {
  const open = run.witnesses.filter(w => !w.finalized);
  if (open.length === 0) return "clear";
  const finalized = await chain.header("finalized");
  if (finalized.number > head.number || finalized.number === head.number && finalized.hash !== head.hash) return "wait";
  for (const witness of open) {
    const number = BigInt(witness.number);
    if (number > head.number) return "wait";
    const canonical = await chain.headerByNumber(number);
    if (canonical === null) return "wait";
    if (canonical.hash !== witness.hash) return "reorg";
    if (finalized.number === number && finalized.hash !== witness.hash) return "reorg";
    if (finalized.number >= number) {
      const canonicalFinal = await chain.headerByNumber(finalized.number);
      if (canonicalFinal === null || canonicalFinal.hash !== finalized.hash) return "wait";
      witness.finalized = true;
    }
  }
  return open.some(w => !w.finalized) ? "pending" : "clear";
}

function swapEvidence(run: AgenticLpRun, step: LpRecordedStep, plan: Extract<LpPlan, { kind: "swap" }>) {
  const fromToken = plan.tokenIn === 0 ? GRID_USDC : run.stock, toToken = plan.tokenIn === 0 ? run.stock : GRID_USDC;
  const side = plan.tokenIn === 0 ? "buy" as const : "sell" as const, input = baseToLane(fromToken, BigInt(plan.input)).toString();
  return { walletAddress: run.wallet, fromToken, toToken, side, amountAtomic: input, intendedRaw: input,
    anchorBlock: plan.anchor, txHash: step.hash, returnedOrderId: step.hash, rawSold: step.rawSold ?? null, rawReceived: step.rawReceived ?? null };
}

const stepAnchor = (step: LpRecordedStep) => ({ number: BigInt(step.anchor.number), hash: step.anchor.hash });

function refusalCode(answer: BankrResult): string | null {
  if (answer.kind !== "cli-error") return null;
  if (answer.name === "SESSION_EXPIRED") return "key-revoked";
  return BANKR_REFUSALS.find(r => r.name === answer.name)?.hold ?? GRID_REFUSALS.find(r => r.name === answer.name)?.hold
    ?? (answer.meta?.cls === "AGENTIC_QUOTE_REFUSED" ? "quote-refused" : null);
}

/**
 * Operator ruling 2026-12-05 ("Release + S6 refusal", LP-SAMPLING-SPEC 2.11): ONE release of ONE held LP swap, an exception to
 * D20 for this run only (as the Smart Portfolio S8 rollback of 2026-12-03). The rotate swap after withdraw `afterTx` got Bankr
 * `400 slippage_exceeded` (S8 before 2.10), so it is held with no hash. Released only when: it is exactly that run, agent and
 * wallet, the step is a held swap with no hash and reason `unknown` in a rotate that has withdrawn and not swapped, the last
 * recorded transaction is `afterTx`, the release was not consumed, the common finalized head is at least
 * LP_RELEASE_WINDOW_SECONDS after the step's anchor (the send window is final), and at both the finalized and the latest head the
 * wallet holds exactly the step's operation assets plus the residual in each token (no token moved). Then the step is cleared,
 * the release recorded once, and the rotate prepares a new swap.
 */
export const LP_SWAP_RELEASE_ONCE = { agentId: "agentic-1b776dc05491f8f8ca7e", wallet: "0xf59714bd4de7f2e17d2e6a5d89aef524d4ee82bd",
  afterTx: "0xb966e0f91cb74077aefbfdaa9ccc0be332110a29d3c8858eb4a00c75de0a3608" } as const;
/**
 * Operator ruling 2026-12-05 ("làm cả 3 đi", LP-SAMPLING-SPEC 2.13): ONE release of the held rotate MINT of the same run, after its
 * last approve `afterTx`. Bankr answered its raw submit HTTP 400 with an unrecognized body at 06:20:01 UTC; on chain the wallet
 * nonce (15) and both balances showed nothing sent. Same conditions as the swap release, plus: the mint's own deadline is past at
 * the finalized head, so a late inclusion of the old call would revert.
 */
export const LP_MINT_RELEASE_ONCE = { agentId: "agentic-1b776dc05491f8f8ca7e", wallet: "0xf59714bd4de7f2e17d2e6a5d89aef524d4ee82bd",
  afterTx: "0x8bc35f01f3bafdaab3f995f68e191f8ac779223de560df348d2329bf83f958c7", planKind: "mint" } as const;
export const LP_RELEASE_WINDOW_SECONDS = 300n;
export async function releaseRuledSwap(deps: Pick<LpDeps, "chain">, run: AgenticLpRun,
  pinned: { agentId: string; wallet: string; afterTx: string; planKind?: "swap" | "mint" } = LP_SWAP_RELEASE_ONCE): Promise<boolean> {
  const step = run.step, op = run.operation, kind = pinned.planKind ?? "swap";
  if (run.agentId !== pinned.agentId || run.wallet.toLowerCase() !== pinned.wallet || step === null || step.plan.kind !== kind
    || step.status !== "held" || step.hash !== null || step.reason !== "unknown" || op === null || op.kind !== "rotate" || !op.withdrawn
    || kind === "swap" && op.swapped || run.position !== null || run.transactions.at(-1)?.hash !== pinned.afterTx
    || (run.operatorReleases ?? []).includes(pinned.afterTx)) return false;
  const finalized = await deps.chain.header("finalized");
  if (finalized.timestamp < BigInt(step.anchor.timestamp) + LP_RELEASE_WINDOW_SECONDS) return false;
  if (step.plan.kind === "mint" && finalized.timestamp <= BigInt(step.plan.deadline)) return false;
  const expected = raw(add(op.assets, raw(run.residual)));
  const latest = await deps.chain.header("latest");
  for (const head of [finalized, latest]) {
    const [usdc, stock] = await Promise.all([readGridBalance(deps.chain, GRID_USDC, run.wallet, head.hash),
      readGridBalance(deps.chain, run.stock, run.wallet, head.hash)]);
    if (usdc !== expected.amount0 || stock !== expected.amount1) return false;
  }
  run.step = null;
  run.operatorReleases = [...(run.operatorReleases ?? []), pinned.afterTx];
  noteLpBreach(run.agentId, "operator-release");
  return true;
}

async function settle(deps: LpDeps, run: AgenticLpRun): Promise<boolean> {
  const step = run.step!, op = run.operation!;
  // Run log: a step that becomes held is recorded once (a held step is re-verified every pass and stays quiet).
  const hold = async (reason: string, why?: LpRecordedStep["reason"]): Promise<true> => {
    if (step.status !== "held") recordLpEvent(run, { atMs: await deps.store.now(), kind: `${op.kind}-${step.plan.kind}`, outcome: "held", reason, hash: step.hash });
    step.status = "held"; if (why !== undefined) step.reason = why; return true;
  };
  if (step.status === "dispatched") return hold("no-answer-recorded", "unknown");
  if (step.hash === null || step.reason === "split-swap" || step.reason === "failed-answer") return false;
  const plan = step.plan, latest = op.kind !== "close" && step.status === "broadcast";
  const priorTokenId = run.position?.tokenId ?? null;
  let userOpHash: Hex | undefined, principal: LpPair | undefined;
  let actual: LpAmounts, number: bigint, hash: Hex, tokenId: bigint | null = null, liquidity = 0n, atMs: number | undefined;
  if (plan.kind === "swap") {
    const verified = await verifyLpBankrSwap(deps.bankrChain, swapEvidence(run, step, plan), step.hash, latest);
    if (verified === null) return false;
    if (verified.kind !== "fill" || verified.flows.outputRaw < BigInt(plan.minimum)) return hold("swap-not-filled");
    if (run.transactions.some(tx => tx.userOpHash === verified.userOpHash)) return hold("duplicate-operation");
    userOpHash = verified.userOpHash;
    const receipt = verified.evidence.observation.receipt;
    if (receipt.blockNumber == null || receipt.blockHash == null) return false;
    number = receipt.blockNumber; hash = receipt.blockHash;
    const canonical = await deps.chain.headerByNumber(number), observed = await deps.chain.header(latest ? "latest" : "finalized");
    if (canonical === null || observed.number < number) return false;
    if (canonical.hash !== hash || observed.number === number && observed.hash !== hash || number <= BigInt(step.anchor.number)) {
      return hold("disputed", "disputed");
    }
    atMs = Number(canonical.timestamp) * 1_000;
    actual = plan.tokenIn === 0 ? { amount0: -verified.flows.inputRaw, amount1: verified.flows.outputRaw }
      : { amount0: verified.flows.outputRaw, amount1: -verified.flows.inputRaw };
    op.assets = add(op.assets, actual);
    op.swapped = true;
    op.range = op.swapRange ?? op.range;
  } else {
    const verified = await verifyLpReceipt(deps.chain, { plan: rawPlan(plan), wallet: run.wallet, stock: run.stock, hash: step.hash,
      head: latest ? "latest" : "finalized", anchor: stepAnchor(step) });
    if (verified.status === "pending") return false;
    if (verified.status !== "verified") return hold(verified.status);
    atMs = Number(verified.head.timestamp) * 1_000;
    actual = { amount0: verified.amount0, amount1: verified.amount1 };
    number = verified.head.number; hash = verified.head.hash; tokenId = verified.tokenId; liquidity = verified.liquidity;
    principal = wire({ amount0: verified.principal0, amount1: verified.principal1 });
    if (plan.kind === "withdraw") {
      op.assets = add(op.assets, actual); op.withdrawn = true; run.position = null; run.fees = null; run.feeCheckpoint = null;
      const excess = { amount0: actual.amount0 - verified.principal0, amount1: actual.amount1 - verified.principal1 };
      if (step.feeProven) run.claimedFees = add(run.claimedFees, excess);
      else if (excess.amount0 > 0n || excess.amount1 > 0n) run.feeAttributionIncomplete = true;
    } else if (plan.kind === "collect") {
      op.assets = add(op.assets, actual); op.collected = true; run.fees = null;
      run.claimedFees = add(run.claimedFees, actual);
      run.position = { ...run.position!, history: [...run.position!.history, step.hash] };
    } else if (plan.kind === "mint" || plan.kind === "increase") {
      op.assets = subtract(op.assets, actual);
      if (plan.kind === "mint") {
        run.position = { ...plan.range, tokenId: tokenId!.toString(), liquidity: liquidity.toString(), mintBlock: number.toString(), history: [step.hash] };
        run.parked = op.side;
        if (op.kind === "open") run.openedAt = Number(verified.head.timestamp) * 1_000;
      } else {
        run.position = { ...run.position!, liquidity: (BigInt(run.position!.liquidity) + liquidity).toString(),
          history: [...run.position!.history, step.hash] };
        run.compounded = add(run.compounded, actual);
      }
      run.residual = add(run.residual, raw(op.assets));
      if (op.kind === "compound") run.feeResidual = add(run.feeResidual ?? LP_EMPTY_PAIR, raw(op.assets));
      run.operation = null; run.breach = null; run.lastObservation = null; run.phase = "active";
      actual = { amount0: -actual.amount0, amount1: -actual.amount1 };
    }
  }
  run.transactions.push({ kind: `${op.kind}-${plan.kind}`, hash: step.hash, ...(atMs === undefined ? {} : { atMs }), plan, assetDelta: wire(actual), tokenIdBefore: priorTokenId,
    tokenIdAfter: run.position?.tokenId ?? null, liquidityAfter: run.position?.liquidity ?? null,
    ...(principal === undefined ? {} : { principal }), ...(userOpHash === undefined ? {} : { userOpHash }) });
  run.lastAction = run.transactions.at(-1)!.kind;
  run.witnesses.push({ number: number.toString(), hash, transactionHash: step.hash, finalized: !latest });
  run.step = null;
  return true;
}

async function getState(deps: LpDeps, run: AgenticLpRun, ending: boolean, readFees = false): Promise<LpState> {
  const p = run.position, checkpoint = run.feeCheckpoint;
  const state = await readLpState(deps.chain, { stock: run.stock, wallet: run.wallet, head: ending ? "finalized" : "latest", closing: ending,
    ...(p === null ? {} : { tokenId: BigInt(p.tokenId), expectedLiquidity: BigInt(p.liquidity), expectedRange: p,
      ...(readFees ? { readFees: true, historyFromBlock: BigInt(p.mintBlock), historyTransactions: p.history,
        ...(checkpoint == null ? {} : { historyCheckpoint: { tokenId: BigInt(checkpoint.tokenId), block: BigInt(checkpoint.block), hash: checkpoint.hash } }) } : {}) }) });
  const proved = state.feeHistoryCheckpoint;
  if (proved !== undefined) run.feeCheckpoint = { tokenId: proved.tokenId.toString(), block: proved.block.toString(), hash: proved.hash };
  return state;
}

async function quoteSwap(deps: LpDeps, row: AgenticWallet, run: AgenticLpRun, id: string, swap: NonNullable<ReturnType<typeof lpSwapPlan>>, head: GridHeader): Promise<LpPlan | null> {
  const s = row.hireParams!.settings, from = swap.tokenIn === 0 ? GRID_USDC : run.stock, to = swap.tokenIn === 0 ? run.stock : GRID_USDC;
  const slippage = bankrSlippageBps(s.slippageBps, Math.min(LP_SLIPPAGE_BPS, BASE_TRADE_CONFIG.maxSlippageBps));
  const amount = agenticUiString(baseToLane(from, swap.amountIn));
  const credential = bankrCredentialRef(row, deps.masterKey);
  const read = async (bps: number) => {
    const answer = await deps.runner.run(["market-order", "quote", "--fromToken", from, "--toToken", to, "--fromTokenQty", amount,
      "--slippageBps", String(bps), "--chain", String(BASE_CHAIN_ID)], credential);
    if (answer.meta?.cls === "AGENTIC_QUOTE_REFUSED") {
      run.nextWriteAt = await deps.store.now() + BANKR_HOLD_RETRY_MS;
      run.refusal = refusalCode(answer);
    }
    await recordAgenticConnection(deps.store, run.agentId, answer, deps.base);
    return answer.kind === "ok" && answer.meta?.cls === "ok" ? answer.data as { toCoinAmount: string; minBuyAmount: string; minBuyRaw: string; quoteId?: string } : null;
  };
  let quote = await read(slippage), sent = slippage;
  if (quote === null) return null;
  const quoted = BigInt(quote.toCoinAmount), maxImpact = BigInt(LP_PRICE_IMPACT_BPS);
  if (quoted < swap.spotOutput * (10_000n - maxImpact) / 10_000n) return null;
  const floor = quoted * BigInt(10_000 - slippage) / 10_000n;
  if (floor === 0n) return null;
  const next = bankrRequoteCandidate({ outRaw: BigInt(quote.toCoinAmount), minRaw: BigInt(quote.minBuyRaw), minOutWei: baseToLane(to, floor), factor: baseLaneFactor(to),
    slippageBps: sent, marginBps: BANKR_REQUOTE_MARGIN_BPS });
  if (next.kind === "seal") return null;
  if (next.kind === "requote") { sent = next.slippageBps; quote = await read(sent); }
  if (quote === null || BigInt(quote.minBuyRaw) < floor) return null;
  return { kind: "swap", tokenIn: swap.tokenIn, input: swap.amountIn.toString(), minimum: quote.minBuyRaw, anchor: Number(head.number),
    request: bankrSwapRequest({ amount, fromChain: "base", fromToken: from, toChain: "base", toToken: to, idempotencyKey: bankrIdempotencyKey(id),
      minBuyAmount: quote.minBuyAmount, ...(quote.quoteId === undefined ? {} : { quoteId: quote.quoteId }), slippageBps: sent }) };
}

function accumulateResidual(run: AgenticLpRun): void {
  if (run.operation !== null) {
    const free = raw(run.operation.assets);
    run.residual = add(run.residual, free);
    if (run.operation.kind === "compound") run.feeResidual = add(run.feeResidual ?? LP_EMPTY_PAIR, free);
  }
  run.operation = null;
}

async function observe(deps: LpDeps, row: AgenticWallet, run: AgenticLpRun, state: LpState, now: number): Promise<void> {
  const position = run.position!, s = row.hireParams!.settings, mode = s.lpArMode === "swapless" ? "swapless" : "swapped";
  const side = lpBreachSide(position, state.market.tick, mode), old = run.breach;
  const canonical = old === null || (await deps.chain.headerByNumber(BigInt(old.block)))?.hash === old.hash;
  const prior = old === null || !canonical ? null : { ...old, block: BigInt(old.block), tokenId: BigInt(old.tokenId) };
  const holdMs = s.lpHoldMinutes! * 60_000;
  const sample = lpObserveBreach(prior, { tickLower: position.tickLower, tickUpper: position.tickUpper, tokenId: BigInt(position.tokenId),
    block: state.head.number, hash: state.head.hash, timeMs: Number(state.head.timestamp) * 1_000, side }, holdMs);
  if (sample.block !== prior?.block) run.lastObservation = prior === null ? null : { number: prior.block.toString(), hash: prior.hash };
  // A sample is always the hold's own observation: never carry a refresh's original-ready fields into it (audit L01).
  const { readyAtMs: _readyAtMs, readyBlock: _readyBlock, readyHash: _readyHash, ...observed } = sample as typeof sample & { readyAtMs?: number; readyBlock?: string; readyHash?: string };
  run.breach = { ...observed, block: sample.block.toString(), tokenId: sample.tokenId.toString() };
  if (side !== null) {
    const gap = prior !== null && prior.side === side && sample.block !== prior.block && sample.sinceMs === sample.timeMs ? sample.timeMs - prior.timeMs : null;
    if (sample.ready && exitAllowed(run, now, holdMs)) {
      noteLpBreach(run.agentId, "ready");
      run.operation = operation("rotate", position);
      run.phase = "rotating";
    } else noteLpBreach(run.agentId, sample.ready ? "exit-spacing" : gap !== null ? `gap ${gap}ms` : `out-of-range ${side} count ${sample.count}`);
    return;
  }
  noteLpBreach(run.agentId, "cleared");
  if (!s.lpAcEnabled || !exitAllowed(run, now, holdMs) || state.market.tick <= position.tickLower || state.market.tick >= position.tickUpper) return;
  const feeState = await getState(deps, run, false, true);
  if (!lpMarketEligible(feeState) || !lpFreshHead(feeState.head, now) || feeState.fees === null) return;
  run.fees = wire(feeState.fees);
  if (lpCompoundEligible(position, feeState.market.tick, feeState.fees, feeState.market.sqrtPriceX96,
    BigInt(s.capitalQuoteWei!) / baseLaneFactor(GRID_USDC), s.lpAcFeePercent!)) {
    run.operation = operation("compound", position);
    run.phase = "compounding";
  }
}

async function prepare(deps: LpDeps, row: AgenticWallet, run: AgenticLpRun, state: LpState, id: string): Promise<LpPlan | null> {
  const op = run.operation!, p = run.position, s = row.hireParams!.settings;
  const { tick, sqrtPriceX96 } = state.market;
  const deadline = (op.kind === "close" ? (await deps.chain.header("latest")).timestamp : state.head.timestamp) + 90n;
  if (op.kind === "close" || op.kind === "rotate" && !op.withdrawn) {
    if (p === null) return null;
    if (op.kind === "rotate") {
      const mode = s.lpArMode === "swapless" ? "swapless" : "swapped";
      const prior = run.breach;
      if (prior === null || !prior.ready || prior.side !== lpBreachSide(p, tick, mode)
        || (await deps.chain.headerByNumber(BigInt(prior.block)))?.hash !== prior.hash
        || Number(state.head.timestamp) * 1_000 - prior.timeMs > 30_000) {
        noteLpBreach(run.agentId, "rotate-stale");
        return null;
      }
    }
    const liquidity = BigInt(p.liquidity);
    return persistPlan({ kind: "withdraw", liquidity, range: p, tokenId: BigInt(p.tokenId), deadline,
      minimum: lpDecreaseMinimum(p, liquidity, sqrtPriceX96, s.slippageBps) });
  }
  if (op.kind === "compound" && !op.collected) {
    if (p === null || state.fees === null || !lpCompoundEligible(p, tick, state.fees, sqrtPriceX96,
      BigInt(s.capitalQuoteWei!) / baseLaneFactor(GRID_USDC), s.lpAcFeePercent!)) return null;
    return persistPlan({ kind: "collect", range: p, tokenId: BigInt(p.tokenId), liquidity: BigInt(p.liquidity) });
  }
  let amounts = raw(op.assets);
  if (!includes(state.balance, amounts)) return null;
  const target = op.kind === "rotate" && !op.swapped
    ? lpRotateRange(op.range, tick, sqrtPriceX96, amounts, s.lpArMode === "swapless" ? "swapless" : "swapped")
    // LP-SAMPLING-SPEC 2.12 (as BSC): after the swap, a two-sided rotate mint re-chooses its centered range at the fresh tick.
    : op.kind === "rotate" && op.side === null ? { range: lpRotateMintRange(op.range, tick) }
    : { range: op.range, ...(op.side === null ? {} : { side: op.side }) };
  const range = target.range;
  op.side = target.side ?? null;
  if (op.side === null && (tick <= range.tickLower || tick >= range.tickUpper)) return null;
  if (op.side !== null) amounts = op.side === "above" ? { amount0: amounts.amount0, amount1: 0n } : { amount0: 0n, amount1: amounts.amount1 };
  if (op.side === null && !op.swapped) {
    const swap = lpSwapPlan(amounts, range, sqrtPriceX96);
    if (swap !== null) {
      const plan = await quoteSwap(deps, row, run, id, swap, state.head);
      if (plan !== null) op.swapRange = range;
      return plan;
    }
  }
  const minimum = lpMintMinimum(amounts, range, sqrtPriceX96, op.side ?? undefined, s.slippageBps);
  if (state.allowance.amount0 < amounts.amount0) return persistPlan({ kind: "approve", token: GRID_USDC, amount: amounts.amount0 });
  if (state.allowance.amount1 < amounts.amount1) return persistPlan({ kind: "approve", token: run.stock, amount: amounts.amount1 });
  return op.kind === "compound"
    ? persistPlan({ kind: "increase", tokenId: BigInt(p!.tokenId), liquidity: BigInt(p!.liquidity), range, amounts, minimum, deadline })
    : persistPlan({ kind: "mint", range, amounts, minimum, deadline });
}

/** LP-SAMPLING-SPEC 2.14: the first failed check of a send-time revalidation, or null when the plan is still sendable. */
async function stillSendableWhy(deps: LpDeps, row: AgenticWallet, run: AgenticLpRun, state: LpState, now: number): Promise<string | null> {
  const { plan, anchor } = run.step!, op = run.operation!;
  const { tick } = state.market;
  if (state.head.number < BigInt(anchor.number)) return "head-behind-anchor";
  if ((await deps.chain.headerByNumber(BigInt(anchor.number)))?.hash !== anchor.hash) return "anchor-replaced";
  if (op.kind !== "close" && !lpFreshHead(state.head, now)) return `stale-head-${Math.round((now - Number(state.head.timestamp) * 1_000) / 1_000)}s`;
  if (op.kind !== "close" && !lpMarketEligible(state)) return "market-ineligible";
  if (await stillSendable(deps, row, run, state, now)) return null;
  if (plan.kind !== "mint" && plan.kind !== "increase") return plan.kind;
  const assets = raw(op.assets), amounts = raw(plan.amounts), { tickLower, tickUpper } = plan.range;
  if (!includes(state.balance, assets)) return "balance";
  const eligibleRange = op.side === "above" ? tick < tickLower : op.side === "below" ? tick >= tickUpper : tick > tickLower && tick < tickUpper;
  if (!eligibleRange) return "range";
  if (state.head.timestamp + 5n >= BigInt(plan.deadline)) return `deadline-${state.head.timestamp + 90n - BigInt(plan.deadline)}s`;
  if (!includes(assets, amounts)) return "amounts";
  if (!includes(state.allowance, amounts)) return "allowance";
  return "minimum";
}

async function stillSendable(deps: LpDeps, row: AgenticWallet, run: AgenticLpRun, state: LpState, now: number): Promise<boolean> {
  const { plan, anchor } = run.step!, op = run.operation!, position = run.position;
  const { tick, sqrtPriceX96 } = state.market, s = row.hireParams!.settings;
  if (state.head.number < BigInt(anchor.number) || (await deps.chain.headerByNumber(BigInt(anchor.number)))?.hash !== anchor.hash) return false;
  if (op.kind !== "close" && (!lpFreshHead(state.head, now) || !lpMarketEligible(state))) return false;
  const inRange = (r: LpRange): boolean => tick > r.tickLower && tick < r.tickUpper;
  const withinDeadline = (deadline: string): boolean => state.head.timestamp + 5n < BigInt(deadline);
  const holdMs = s.lpHoldMinutes! * 60_000;
  if (plan.kind === "withdraw") {
    if (position === null || !withinDeadline(plan.deadline)
      || !includes(getAmountsForLiquidity(sqrtPriceX96, position.tickLower, position.tickUpper, BigInt(plan.liquidity)), raw(plan.minimum))) return false;
    if (op.kind === "close") return true;
    const { breach, lastObservation } = run, mode = s.lpArMode === "swapless" ? "swapless" : "swapped";
    return exitAllowed(run, now, holdMs) && breach?.ready === true && lastObservation !== null
      && breach.side === lpBreachSide(position, tick, mode) && Number(state.head.timestamp) * 1_000 - breach.timeMs <= 30_000
      && (await deps.chain.headerByNumber(BigInt(breach.block)))?.hash === breach.hash
      && (await deps.chain.headerByNumber(BigInt(lastObservation.number)))?.hash === lastObservation.hash;
  }
  if (plan.kind === "collect") return position !== null && state.fees !== null && exitAllowed(run, now, holdMs)
    && lpCompoundEligible(position, tick, state.fees, sqrtPriceX96, BigInt(s.capitalQuoteWei!) / baseLaneFactor(GRID_USDC), s.lpAcFeePercent!);
  const assets = raw(op.assets);
  if (!includes(state.balance, assets)) return false;
  if (plan.kind === "swap") {
    if (now - Number(BigInt(anchor.timestamp)) * 1_000 > 30_000 || !inRange(op.swapRange ?? op.range)) return false;
    const observed = spotSwapOutput({ amountInAfterFee: BigInt(plan.input), sqrtPriceX96, tokenInIsToken0: plan.tokenIn === 0 }) * 9_950n / 10_000n;
    const slippage = Math.min(s.slippageBps, LP_SLIPPAGE_BPS, BASE_TRADE_CONFIG.maxSlippageBps);
    return observed > 0n && BigInt(plan.minimum) >= observed * BigInt(10_000 - LP_PRICE_IMPACT_BPS - slippage) / 10_000n;
  }
  if (plan.kind === "approve") return BigInt(plan.amount) <= (plan.token === GRID_USDC ? assets.amount0 : assets.amount1)
    && (op.kind !== "open" && op.kind !== "compound" || inRange(op.range));
  const eligibleRange = op.side === "above" ? tick < plan.range.tickLower : op.side === "below" ? tick >= plan.range.tickUpper : inRange(plan.range);
  const amounts = raw(plan.amounts), { tickLower, tickUpper } = plan.range;
  const liquidity = getLiquidityForAmounts(sqrtPriceX96, tickLower, tickUpper, amounts.amount0, amounts.amount1);
  return eligibleRange && withinDeadline(plan.deadline) && includes(assets, amounts)
    && includes(state.allowance, amounts) && includes(getMintAmountsForLiquidity(sqrtPriceX96, tickLower, tickUpper, liquidity), raw(plan.minimum));
}

async function send(deps: LpDeps, row: AgenticWallet, fence: AgenticFence, run: AgenticLpRun, ending: boolean): Promise<void> {
  const previous = structuredClone(run), step = run.step!, plan = step.plan;
  const command = plan.kind === "swap" ? ["market-order", "swap", "--request", plan.request, "--chain", String(BASE_CHAIN_ID)]
    : (() => {
      const call = buildLpCall(rawPlan(plan), run);
      return ["wallet", "submit", "--to", call.to, "--data", call.data, "--description", `4lpha Custom LP ${plan.kind}`, "--chain", String(BASE_CHAIN_ID)];
    })();
  const prepared = await deps.runner.prepare(command, bankrCredentialRef(row, deps.masterKey));
  try {
    // Revalidate a prepared plan against new common state. A moving head alone is normal.
    if (!deps.canClaim() || await deps.store.renewFence(fence) === null) return;
    // LP-SAMPLING-SPEC 2.8: the write grant expires after BANKR_WRITE_GRANT_EXPIRY_MS (5 s). A withdraw or collect reads the
    // fee history (seconds to tens of seconds live) BEFORE the grant; after the grant only the ordinary state read runs, as
    // for every other step, so the plan is still revalidated against state read after the grant. Fees only grow, so the
    // amounts and checkpoint of the earlier read stand. Read after the grant, a withdraw's grant had always expired.
    const feeRead = plan.kind === "collect" || plan.kind === "withdraw" ? await getState(deps, run, ending, true) : null;
    const update = async (before: AgenticLpRun, sendGrant?: number, disposition?: "not-sent") => {
      run.version = before.version + 1;
      if (await deps.store.putLpRun(row, fence, before, run, sendGrant, disposition)) return true;
      // Remove may change the version during the provider request. The old request still owns
      // its result under the original fence and run revision, including after the hire enters ending.
      if (sendGrant !== undefined || before.step?.status !== "dispatched") return false;
      const current = await deps.store.getWallet(row.pairingId);
      return current !== null && current.version !== row.version && current.agentId === row.agentId
        && deps.store.putLpRun(current, fence, before, run, undefined, disposition);
    };
    // LP-SAMPLING-SPEC 2.15: the witnesses of earlier provisional steps are checked BEFORE the grant. While they wait for
    // finality each one costs a two-RPC header read; after the grant those reads pushed the dispatch write past the 5 s grant,
    // the store refused it with no trace, and every step after a provisional one waited about 20 minutes for finality.
    const witness = await checkWitnesses(deps.chain, run, await deps.chain.header("latest"));
    if (witness === "reorg") { run.hold = "reorg"; await update(previous); return; }
    if (witness === "wait" || ending && witness === "pending") return;
    // The dispatch write needs at least 105 s of fence lease: renew it after the slow reads, then take the grant.
    if (!deps.canClaim() || await deps.store.renewFence(fence) === null) return;
    const startedAt = performance.now(), grant = await deps.store.grantBankrWriteSlot();
    if (grant === null) return;
    const fresh = await getState(deps, run, ending, false);
    const state: LpState = feeRead === null ? fresh
      : { ...fresh, fees: feeRead.fees, ...(feeRead.feeHistoryCheckpoint === undefined ? {} : { feeHistoryCheckpoint: feeRead.feeHistoryCheckpoint }) };
    const latest = ending ? await deps.chain.header("latest") : state.head;
    const now = await deps.store.now();
    if (run.operation?.kind === "rotate" && plan.kind === "withdraw") {
      refreshReadyBreach(run, state, row.hireParams!.settings.lpArMode === "swapless" ? "swapless" : "swapped");
    }
    // LP-SAMPLING-SPEC 2.14: the refusal names its first failed check (a thrown check names its error, URLs removed).
    const why = await stillSendableWhy(deps, row, run, state, now).catch((error: unknown) => `threw ${lpLogReason(error)}`.slice(0, 60));
    if (why !== null) {
      noteLpBreach(run.agentId, `send-refused ${plan.kind} ${why}`);
      recordLpEvent(run, { atMs: now, kind: `${run.operation?.kind ?? "lp"}-${plan.kind}`, outcome: "send-refused", reason: `checks-before-send.${why}`.replace(/[^A-Za-z0-9_.-]+/gu, "_").slice(0, 60), hash: null });
      run.step = null; await update(previous); return;
    }
    if (ending && plan.kind === "withdraw" && latest.timestamp >= BigInt(plan.deadline) - 5n) {
      run.step = null; await update(previous); return;
    }
    const boundary = await deps.chain.header("latest");
    if ((await deps.chain.headerByNumber(state.head.number))?.hash !== state.head.hash
      || !ending && (boundary.number < state.head.number || !lpFreshHead(boundary, await deps.store.now()))) return;
    step.anchor = lpWireAnchor(state.head);
    if (plan.kind === "withdraw") step.feeProven = state.feeHistoryCheckpoint !== undefined;
    if (!deps.canClaim()) return;
    // LP-SAMPLING-SPEC 2.15: past the grant the store refuses the dispatch write. Say so and prepare again from fresh state,
    // instead of leaving the plan prepared to be resent until its deadline.
    // The store judges the grant on the database clock (grant >= clock - BANKR_WRITE_GRANT_EXPIRY_MS), so this does too.
    const grantMs = await deps.store.now() - grant;
    if (grantMs > BANKR_WRITE_GRANT_EXPIRY_MS) {
      noteLpBreach(run.agentId, `grant-expired ${plan.kind} ${grantMs}ms`);
      const kind = `${run.operation?.kind ?? "lp"}-${plan.kind}`, last = run.events?.at(-1);
      if (last?.kind !== kind || last.outcome !== "send-refused" || !last.reason.startsWith("grant-expired")) {
        recordLpEvent(run, { atMs: now, kind, outcome: "send-refused", reason: `grant-expired-${grantMs}ms`, hash: null });
      }
      run.step = null; await update(previous); return;
    }
    step.status = "dispatched"; step.claimant = fence.holder; step.fenceToken = fence.token;
    run.refusal = null;
    const charged = run.operation?.kind === "rotate" && plan.kind === "withdraw" || run.operation?.kind === "compound" && plan.kind === "collect";
    if (charged) run.exits = [...run.exits.filter(t => t > now - 86_400_000), now];
    if (!await update(previous, grant)) { noteLpBreach(run.agentId, `dispatch-write-refused ${plan.kind}`); return; }
    const sent = structuredClone(run);
    if (!deps.canClaim() || performance.now() - startedAt > BANKR_WRITE_GRANT_EXPIRY_MS) {
      run.step = null;
      if (charged) run.exits.pop();
      await update(sent, undefined, "not-sent");
      return;
    }
    const result = await prepared.start(), cls = result.meta?.cls;
    const data = result.kind === "ok" ? result.data as Record<string, unknown> : {};
    const returned = cls === "broadcast" ? bankrHash(data["transactionHash"]) : cls === "S4" || cls === "S4r" ? bankrHash(data["hash"]) : null;
    if (returned !== null && !run.transactions.some(tx => tx.hash === returned)) {
      if (data["approvalTxHash"] != null) step.reason = "split-swap";
      else if (cls === "S4r") step.reason = "failed-answer";
      step.status = step.reason === undefined ? "broadcast" : "held";
      step.hash = returned;
      if (typeof data["amountSoldRaw"] === "string") step.rawSold = data["amountSoldRaw"];
      if (typeof data["amountReceivedRaw"] === "string") step.rawReceived = data["amountReceivedRaw"];
    } else if (result.kind === "not-started" || cls === "not-sent" || cls === "refused" || cls === "validation" || cls === "S6") {
      run.step = null;
      if (charged) run.exits.pop();
      run.nextWriteAt = now + (cls === "refused" || cls === "S6" ? BANKR_HOLD_RETRY_MS : BANKR_WRITE_SPACING_MS);
      run.refusal = refusalCode(result);
      recordLpEvent(run, { atMs: now, kind: `${run.operation?.kind ?? "lp"}-${plan.kind}`, outcome: "refused",
        reason: (result.kind === "cli-error" ? result.name : String(cls ?? result.kind)).slice(0, 60), hash: null });
    } else if (submitRefusedBeforeSend(plan.kind, result)) {
      // Operator ruling 2026-12-05 ("làm cả 3 đi", LP-SAMPLING-SPEC 2.13): by Bankr's submit docs a call that is mined and reverts
      // answers 400 WITH its transactionHash, and a wallet short of gas answers 400 with none; a 400 JSON object carrying no hash
      // member at all was refused before sending. Released and retried after BANKR_HOLD_RETRY_MS, never paused. LP raw calls only.
      run.step = null;
      if (charged) run.exits.pop();
      run.nextWriteAt = now + BANKR_HOLD_RETRY_MS;
      run.refusal = null;
      const error = result.meta?.answer?.error;
      recordLpEvent(run, { atMs: now, kind: `${run.operation?.kind ?? "lp"}-${plan.kind}`, outcome: "refused",
        reason: `SUBMIT_400${error == null || error === "unrecognized" ? "" : `_${error.replace(/[^A-Za-z0-9_.-]+/gu, "_")}`}`.slice(0, 60), hash: null });
    } else {
      step.status = "held"; step.reason = "unknown";
      recordLpEvent(run, { atMs: now, kind: `${run.operation?.kind ?? "lp"}-${plan.kind}`, outcome: "held", reason: "no-clear-answer", hash: null });
    }
    await update(sent, undefined, run.step === null ? "not-sent" : undefined);
    await recordAgenticConnection(deps.store, run.agentId, result, deps.base);
  } finally { await prepared.close(); }
}

export async function runAgenticLpStep(deps: LpDeps, input: AgenticWallet, reconcileOnly = false): Promise<void> {
  if (input.walletAddress === null || input.agentId === null || input.hireFacts?.lp === undefined || !["bound", "ending"].includes(input.state)) return;
  const fence = await deps.store.acquireFence(input.walletAddress, deps.holder);
  if (fence === null) return;
  try {
    const row = await deps.store.getWallet(input.pairingId);
    if (row === null || row.agentId !== input.agentId || !["bound", "ending"].includes(row.state)) return;
    let previous = await deps.store.lpRun(row.agentId);
    if (previous === null && (reconcileOnly || row.state === "bound" && !deps.enabled)) return;
    const run = previous === null ? newLpRun(row) : structuredClone(previous);
    const save = async (disposition?: LpDisposition): Promise<boolean> => {
      run.version = (previous?.version ?? -1) + 1;
      if (!await deps.store.putLpRun(row, fence, previous, run, undefined, disposition)) return false;
      previous = structuredClone(run);
      return true;
    };
    const ending = row.state === "ending", revoked = row.endReason === "owner-signed-out";
    if (run.hold !== null) return;
    if (run.phase === "stranded") {
      if (ending) await deps.store.endLpHire(row, fence);
      return;
    }
    const latest = await deps.chain.header("latest");
    const witness = await checkWitnesses(deps.chain, run, latest);
    if (witness === "reorg") { run.hold = "reorg"; await save(); return; }
    if (witness === "wait") return;
    if (run.step !== null && run.step.status !== "prepared") {
      if (await releaseRuledSwap(deps, run) || await releaseRuledSwap(deps, run, LP_MINT_RELEASE_ONCE)) { await save("operator-release"); return; }
      if (await settle(deps, run)) await save();
      return;
    }
    if (reconcileOnly) {
      if (previous?.witnesses.some((w, i) => w.finalized !== run.witnesses[i]?.finalized)) await save();
      return;
    }
    if (!ending && run.observer !== deps.holder) {
      run.observer = deps.holder;
      run.breach = null;
      run.lastObservation = null;
      if (run.operation?.kind === "rotate" && !run.operation.withdrawn) {
        run.step = null;
        accumulateResidual(run);
        run.phase = "active";
      }
    }
    if (ending) {
      if (witness === "pending") { await save(); return; }
      if (run.operation?.kind !== "close") {
        run.step = null;
        // Before a first write the accepted budget is free wallet capital, not a recovered position.
        if (run.operation?.kind === "open" && !run.operation.swapped) run.operation = null;
        accumulateResidual(run);
        run.phase = "closing";
        run.refusal = null;
      }
      if (run.position === null && run.step === null) {
        accumulateResidual(run); run.phase = "closed";
        if (await save()) await deps.store.endLpHire(row, fence);
        return;
      }
      if (revoked) {
        run.phase = "stranded"; run.step = null;
        if (await save()) await deps.store.endLpHire(row, fence);
        return;
      }
      if (run.operation?.kind === "close" && run.refusal != null && await deps.store.agentPaused(run.agentId, run.wallet)) return;
      run.operation ??= operation("close", run.position!);
    } else if (!deps.enabled || await deps.store.agentBlocked(run.agentId, run.wallet)) return;
    const now = await deps.store.now();
    if (run.nextWriteAt > now || !deps.canClaim()) return;
    const readingFees = run.operation?.kind === "compound" && !run.operation.collected
      || run.operation?.kind === "rotate" && !run.operation.withdrawn || run.operation?.kind === "close";
    let state: LpState;
    try { state = await getState(deps, run, ending, readingFees); }
    catch (error) {
      // First line only, every URL removed: an RPC error names its endpoint, and a keyed endpoint must never reach the log.
      const reason = lpLogReason(error);
      noteLpBreach(run.agentId, `read-failed ${reason}`);
      run.breach = null;
      if (run.operation?.kind === "compound") { run.step = null; accumulateResidual(run); run.phase = "active"; }
      await save();
      return;
    }
    if (ending ? state.gasWei < LP_MIN_GAS_WEI : !lpFreshHead(state.head, now) || !lpMarketEligible(state)) {
      if (!ending) noteLpBreach(run.agentId, lpFreshHead(state.head, now) ? "ineligible" : "stale-head");
      run.breach = null; await save(); return;
    }
    if (run.operation === null) { await observe(deps, row, run, state, now); await save(); return; }
    if (run.step !== null) {
      if (await save()) await send(deps, row, fence, run, ending);
      return;
    }
    const op = run.operation;
    if (op.kind === "compound" && (state.market.tick <= op.range.tickLower || state.market.tick >= op.range.tickUpper)) {
      accumulateResidual(run); run.phase = "active"; await save(); return;
    }
    if (op.kind === "rotate" && !op.withdrawn) refreshReadyBreach(run, state, row.hireParams!.settings.lpArMode === "swapless" ? "swapless" : "swapped");
    const id = randomUUID();
    let plan: LpPlan | null = null;
    try { plan = await prepare(deps, row, run, state, id); }
    catch (error) {
      // Readable state with unsafe sizing can be reconsidered on the next eligible block. LP-SAMPLING-SPEC 2.12: say why, once.
      noteLpBreach(run.agentId, `prepare-failed ${lpLogReason(error)}`);
    }
    if (plan === null) {
      if (op.kind === "rotate" && !op.withdrawn || op.kind === "compound") { accumulateResidual(run); run.phase = "active"; }
      await save();
      return;
    }
    run.step = { id, plan, status: "prepared", hash: null, claimant: null, fenceToken: null, anchor: lpWireAnchor(state.head) };
    if (await save()) await send(deps, row, fence, run, ending);
  } finally { await deps.store.releaseFence(fence); }
}

/** Gate-only recovery for the exact known hash. Neither preview nor disposition sends a transaction. */
export async function disposeLpRevert(deps: Pick<LpDeps, "store" | "chain" | "bankrChain" | "holder">, row: AgenticWallet, assertedHash?: Hex) {
  if (row.agentId === null || row.walletAddress === null || row.hireFacts?.lp === undefined) return { status: "unavailable" };
  const fence = assertedHash === undefined ? null : await deps.store.acquireGridFence(row.walletAddress, deps.holder);
  if (assertedHash !== undefined && fence === null) return { status: "wallet-busy" };
  try {
    const run = await deps.store.lpRun(row.agentId), current = await deps.store.getWallet(row.pairingId);
    if (run === null || current === null || !["bound", "ending"].includes(current.state)) return { status: "unavailable" };
    const step = run.step, view = lpProjection(run), hash = step?.hash;
    if (step === null || hash == null || run.hold !== null || step.reason === "split-swap"
      || step.status !== "broadcast" && step.status !== "held") return { status: "unresolved", lp: view };
    if (assertedHash !== undefined && hash !== assertedHash) return { status: "hash-mismatch", lp: view };
    const latest = await deps.chain.header("latest"), next = structuredClone(run);
    const ancestors = await checkWitnesses(deps.chain, next, latest);
    if (ancestors !== "clear") return { status: "unresolved", lp: view };
    const finalized = await deps.chain.header("finalized"), plan = step.plan;
    let number: bigint, blockHash: Hex;
    if (plan.kind === "swap") {
      const revert = await verifyAgenticReverted(deps.bankrChain.at?.("finalized") ?? deps.bankrChain, swapEvidence(run, step, plan), hash);
      if (revert?.kind !== "reverted" || revert.evidence.observation.chainId !== BASE_CHAIN_ID) return { status: "unresolved", lp: view };
      number = revert.evidence.observation.receipt.blockNumber; blockHash = revert.evidence.observation.receipt.blockHash;
    } else {
      const revert = await verifyLpReceipt(deps.chain, { plan: rawPlan(plan), wallet: run.wallet, stock: run.stock, hash, head: "finalized", anchor: stepAnchor(step) });
      if (revert.status !== "reverted") return { status: "unresolved", lp: view };
      number = revert.head.number; blockHash = revert.head.hash;
    }
    if (number > finalized.number || (await deps.chain.headerByNumber(number))?.hash !== blockHash
      || (await deps.chain.headerByNumber(finalized.number))?.hash !== finalized.hash) return { status: "unresolved", lp: view };
    if (fence === null) return { status: "reverted-finalized", lp: view };
    if (current.state === "bound") await deps.store.pauseAgent(run.agentId, run.wallet);
    next.step = null;
    next.version++;
    next.lastAction = "verified-revert";
    next.transactions.push({ kind: "verified-revert", hash });
    next.witnesses.push({ number: number.toString(), hash: blockHash, transactionHash: hash, finalized: true });
    return await deps.store.putLpRun(current, fence, run, next) ? { status: "revert-recorded", lp: lpProjection(next) } : { status: "conflict", lp: view };
  } finally { if (fence !== null) await deps.store.releaseFence(fence); }
}
