import type { Address, Hex } from "viem";
import { agenticAddress, type AgenticOrder } from "./domain.js";
import type { AgenticStore, GridInventoryUpdate } from "./store.js";
import { GRID_TOPICS, SLIPSTREAM_NFPM, ZERO_WORD, gridCanonical, gridInputCarries, gridTickTopic, gridWord, readGridPool, readGridPosition, wordTopic,
  type GridChain, type GridHeader, type GridLog, type GridPositionRead, type GridReceipt, type GridTransaction } from "./slipstream.js";
import { GRID_RAILS, gridShapeOf, type GridCloseCause, type GridRole, type GridRung, type GridShape, type GridStep } from "./grid.js";
import { gridShiftLatestScope, isGridAcceptedBroadcast, isGridArmOrder, type GridArmLatestWitness } from "./gridArmLatest.js";

/**
 * GRID-SPEC 19 item 4, `gridResolve.ts`: the ONE verifier of a grid order (7.6), used by the lane and by `dispose`; its completion; the
 * nonce-history lookup of a hashless order (7.6 item 1, 7.7); and position reconciliation (7.9). Read-only except through the store's
 * completion, inventory and hold writes.
 */

export type GridVerifyDeps = { store: AgenticStore; chain: GridChain };
type Called = { id: string; decrease: { liquidity: string; amount0: string; amount1: string } | null; collect: { amount0: string; amount1: string };
  fees: { amount0: string; amount1: string } | null };
export type GridMinted = { id: string; role: GridRole; tickLower: number; tickUpper: number; liquidity: string; amount0: string; amount1: string };
export type GridVerdict =
  | { kind: "wait"; finalizedOnly?: true }
  | { kind: "hold"; reason: "chain-verification" }
  | { kind: "refuse"; reason: string }
  | { kind: "verified"; success: boolean; hash: Hex; block: number; minted: GridMinted[]; called: Called[]; feeSplitComplete: boolean; armSqrtPrice: string | null;
    gridArmLatest?: GridArmLatestWitness };

const lower = (value: string): string => value.toLowerCase();
const stepOf = (order: AgenticOrder): GridStep | null => typeof order.gridStep === "object" && order.gridStep !== null ? order.gridStep as GridStep : null;
async function hireShape(store: AgenticStore, agentId: string): Promise<{ W: Address; shape: GridShape; active: boolean } | null> {
  const wallet = await store.byAgent(agentId);
  const shape = wallet?.hireParams == null ? null : gridShapeOf(wallet.hireParams.settings);
  return wallet === null || wallet.walletAddress === null || shape === null ? null
    : { W: wallet.walletAddress, shape, active: wallet.state === "bound" || wallet.state === "ending" };
}
/** The calls of the plan that carry a deadline (any mint or decrease): only those may be completed hashless, and only after the deadline (7.6 item 1). */
export function gridDeadlineBearing(step: GridStep): boolean {
  return step.kind === "grid-arm" || step.kind === "grid-shift" || step.kind === "grid-close" && step.rows.some(r => r.disposition === "decrease+collect");
}
/** The ids a plan's transaction could change (exits and close calls); the ids an open order protects from a pass (W02). */
export function gridStepIds(step: GridStep | null, decision: unknown): string[] {
  if (step?.kind === "grid-shift") return step.exits.map(e => e.id);
  if (step?.kind === "grid-close") return step.rows.filter(r => r.disposition === "decrease+collect" || r.disposition === "collect").map(r => r.id);
  const exits = typeof decision === "object" && decision !== null ? (decision as { exits?: unknown }).exits : undefined;
  return Array.isArray(exits) ? exits.filter((e): e is string => typeof e === "string") : [];
}

/**
 * 7.6: the verifier. Automatic progress may use latest only after Bankr bound the hash to the requested order kind.
 * Operator disposition and hashless recovery use finalized. The fast-only modes leave failures to normal recovery.
 */
export async function verifyGridOrder(deps: GridVerifyDeps, order: AgenticOrder, hash: Hex,
  mode: "finalized" | "opening-latest" | "opening-latest-only" | "shift-latest" | "shift-latest-only" = "finalized"): Promise<GridVerdict> {
  const step = stepOf(order), hire = await hireShape(deps.store, order.agentId);
  if (step === null || hire === null || order.finAnchorBlock == null || order.finAnchorHash == null || order.finAnchorNonce == null) return { kind: "hold", reason: "chain-verification" };
  // Item 1: order-hash agreement. A stored hash admits only itself.
  if (order.txHash !== null && lower(order.txHash) !== lower(hash)) return { kind: "refuse", reason: "hash-mismatch" };
  const { W, shape } = hire, chain = deps.chain;
  const scope = mode === "shift-latest" || mode === "shift-latest-only" ? gridShiftLatestScope(order) : undefined;
  const earlyEligible = hire.active && W === order.walletAddress && isGridAcceptedBroadcast(order)
    && (scope !== undefined || (mode === "opening-latest" || mode === "opening-latest-only") && isGridArmOrder(order));
  const fast = mode === "opening-latest-only" || mode === "shift-latest-only";
  if (fast && !earlyEligible) return { kind: "wait" };
  let tx: GridTransaction | null, receipt: GridReceipt | null;
  try { [tx, receipt] = await Promise.all([chain.transaction(hash), chain.receipt(hash)]); } catch { return { kind: "wait" }; }
  if (tx === null || receipt === null) return { kind: "wait" };
  const early = earlyEligible && receipt.status === "success";
  if (earlyEligible && !early) return { kind: "wait", finalizedOnly: true };
  // Item 3: a receipt at or below the agreed head for this result.
  try {
    const head = await chain.header(early ? "latest" : "finalized");
    if (receipt.blockNumber > head.number || tx.blockNumber !== receipt.blockNumber || lower(tx.blockHash) !== lower(receipt.blockHash)) return { kind: "wait" };
    if (receipt.blockNumber === head.number && lower(receipt.blockHash) !== lower(head.hash)) return { kind: "hold", reason: "chain-verification" };
    if (lower(tx.hash) !== lower(hash) || lower(receipt.transactionHash) !== lower(hash) || tx.transactionIndex !== receipt.transactionIndex
      || receipt.blockNumber < 0n || receipt.blockNumber > BigInt(Number.MAX_SAFE_INTEGER) || !/^0x[0-9a-f]{64}$/iu.test(receipt.blockHash)) return { kind: "hold", reason: "chain-verification" };
    // Item 2: canonical, above the finalized anchor whose hash is still canonical (so the receipt block descends from it).
    if (!await gridCanonical(chain, { number: receipt.blockNumber, hash: receipt.blockHash }) || receipt.blockNumber <= BigInt(order.finAnchorBlock)
      || !await gridCanonical(chain, { number: BigInt(order.finAnchorBlock), hash: order.finAnchorHash })) return { kind: "hold", reason: "chain-verification" };
    const latestCanonical = order.anchorBlock != null && order.anchorHash != null && await gridCanonical(chain, { number: BigInt(order.anchorBlock), hash: order.anchorHash });
    if (agenticAddress(tx.from) !== W || agenticAddress(receipt.from) !== W || tx.nonce < BigInt(order.finAnchorNonce)
      || latestCanonical && order.walletNoncePre !== null && tx.nonce < BigInt(order.walletNoncePre)
      || tx.to === null || receipt.to === null || agenticAddress(tx.to) !== agenticAddress(step.to) || agenticAddress(receipt.to) !== agenticAddress(step.to)
      || tx.value !== 0n || !gridInputCarries(tx.input, step.data)) return { kind: "hold", reason: "chain-verification" };
  } catch { return { kind: "wait" }; }
  const witness: GridArmLatestWitness | undefined = early ? { state: "pending", block: Number(receipt.blockNumber), blockHash: lower(receipt.blockHash) as Hex,
    txHash: lower(hash) as Hex, ...(scope === undefined ? {} : { scope }) } : undefined;
  const base = { hash: lower(hash) as Hex, block: Number(receipt.blockNumber), minted: [] as GridMinted[], called: [] as Called[], feeSplitComplete: true, armSqrtPrice: null,
    ...(witness === undefined ? {} : { gridArmLatest: witness }) };
  if (receipt.status === "reverted") return { kind: "verified", success: false, ...base };
  // Item 4 and 5: only allowed logs, positive evidence per planned item, minted ids from this transaction alone.
  const logs = [...receipt.logs].sort((a, b) => a.logIndex - b.logIndex);
  const ours = (log: GridLog): boolean => lower(log.transactionHash ?? receipt.transactionHash) === lower(receipt.transactionHash)
    && (!early || (log.blockNumber === undefined || log.blockNumber === receipt.blockNumber)
      && (log.blockHash === undefined || lower(log.blockHash) === lower(receipt.blockHash))
      && (log.transactionIndex === undefined || log.transactionIndex === receipt.transactionIndex));
  if (!logs.every(ours)) return { kind: "hold", reason: "chain-verification" };
  const tokens = new Set([lower(shape.stock), lower("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913")]), pool = lower(shape.pool), nfpm = lower(SLIPSTREAM_NFPM);
  const wWord = lower(wordTopic(W)), poolWord = lower(wordTopic(shape.pool)), nfpmWord = lower(wordTopic(SLIPSTREAM_NFPM));
  if (step.kind === "grid-approve") {
    const ok = logs.length === 1 && lower(logs[0]!.address) === lower(step.token) && logs[0]!.topics.length === 3 && lower(logs[0]!.topics[0]!) === GRID_TOPICS.approval
      && lower(logs[0]!.topics[1]!) === wWord && lower(logs[0]!.topics[2]!) === nfpmWord && gridWord(logs[0]!.data, 0) === BigInt(step.amount) && logs[0]!.data.length === 66;
    return ok ? { kind: "verified", success: true, ...base } : { kind: "hold", reason: "chain-verification" };
  }
  const decreases = new Map<string, { liquidity: bigint; amount0: bigint; amount1: bigint }>(), collects = new Map<string, { amount0: bigint; amount1: bigint }>();
  const pairs: { tickLower: number; tickUpper: number; liquidity: bigint; amount0: bigint; amount1: bigint; id: string | null }[] = [];
  for (const log of logs) {
    const address = lower(log.address), t0 = lower(log.topics[0] ?? ""), t = log.topics.map(lower);
    if (tokens.has(address)) {
      // A token Transfer between W and the pool only (a mint pays the pool, a collect pays W).
      if (t0 !== GRID_TOPICS.transfer || t.length !== 3 || log.data.length !== 66 || !(t[1] === wWord && t[2] === poolWord || t[1] === poolWord && t[2] === wWord)) return { kind: "hold", reason: "chain-verification" };
      continue;
    }
    if (address === pool) {
      if (t0 === GRID_TOPICS.poolMint) {
        if (t.length !== 4 || t[1] !== nfpmWord || gridWord(log.data, 3) === null || log.data.length !== 2 + 64 * 4 || gridWord(log.data, 0) !== BigInt(SLIPSTREAM_NFPM)) return { kind: "hold", reason: "chain-verification" };
        const tickLower = gridTickTopic(log.topics[2]!), tickUpper = gridTickTopic(log.topics[3]!);
        if (tickLower === null || tickUpper === null || pairs.some(p => p.id === null)) return { kind: "hold", reason: "chain-verification" };
        pairs.push({ tickLower, tickUpper, liquidity: gridWord(log.data, 1)!, amount0: gridWord(log.data, 2)!, amount1: gridWord(log.data, 3)!, id: null });
        continue;
      }
      if ((t0 === GRID_TOPICS.poolBurn || t0 === GRID_TOPICS.poolCollect) && t.length === 4 && t[1] === nfpmWord) continue;
      return { kind: "hold", reason: "chain-verification" };
    }
    if (address === nfpm) {
      if (t0 === GRID_TOPICS.transfer && t.length === 4 && t[1] === lower(ZERO_WORD) && t[2] === wWord && log.data === "0x") {
        const pending = pairs.at(-1);
        if (pending === undefined || pending.id !== null) return { kind: "hold", reason: "chain-verification" };
        pending.id = BigInt(log.topics[3]!).toString();
        continue;
      }
      if (t0 === GRID_TOPICS.nfpmDecrease && t.length === 2 && gridWord(log.data, 2) !== null && log.data.length === 2 + 64 * 3) {
        decreases.set(BigInt(log.topics[1]!).toString(), { liquidity: gridWord(log.data, 0)!, amount0: gridWord(log.data, 1)!, amount1: gridWord(log.data, 2)! });
        continue;
      }
      if (t0 === GRID_TOPICS.nfpmCollect && t.length === 2 && log.data.length === 2 + 64 * 3 && gridWord(log.data, 0) === BigInt(W)) {
        collects.set(BigInt(log.topics[1]!).toString(), { amount0: gridWord(log.data, 1)!, amount1: gridWord(log.data, 2)! });
        continue;
      }
      if (t0 === GRID_TOPICS.metadataUpdate && t.length === 1 || t0 === GRID_TOPICS.nfpmMinted && t.length === 2) continue;
      return { kind: "hold", reason: "chain-verification" };
    }
    return { kind: "hold", reason: "chain-verification" };
  }
  // Item 5 (T16, U06): one Mint/Transfer pair per encoded mint, in log order; ticks equal a planned target; a bijection; sellId < buyId only with two.
  const mints = step.kind === "grid-close" ? [] : step.mints;
  if (pairs.length !== mints.length || pairs.some(p => p.id === null)) return { kind: "hold", reason: "chain-verification" };
  const minted: GridMinted[] = [];
  for (const m of mints) {
    const matches = pairs.filter(p => p.tickLower === m.tickLower && p.tickUpper === m.tickUpper);
    if (matches.length !== 1) return { kind: "hold", reason: "chain-verification" };
    const p = matches[0]!;
    minted.push({ id: p.id!, role: m.role, tickLower: p.tickLower, tickUpper: p.tickUpper, liquidity: p.liquidity.toString(), amount0: p.amount0.toString(), amount1: p.amount1.toString() });
  }
  if (new Set(minted.map(m => m.id)).size !== minted.length) return { kind: "hold", reason: "chain-verification" };
  const sell = minted.find(m => m.role === "sell"), buy = minted.find(m => m.role === "buy");
  if (sell !== undefined && buy !== undefined && !(BigInt(sell.id) < BigInt(buy.id))) return { kind: "hold", reason: "chain-verification" };
  // Item 4: per exit DecreaseLiquidity and Collect of that id; per collect-only position its Collect.
  const calledIds = step.kind === "grid-shift" ? step.exits.map(e => ({ id: e.id, decrease: true }))
    : step.kind === "grid-close" ? step.rows.filter(r => r.disposition === "decrease+collect" || r.disposition === "collect").map(r => ({ id: r.id, decrease: r.disposition === "decrease+collect" })) : [];
  if (calledIds.some(c => !collects.has(c.id) || c.decrease !== decreases.has(c.id)) || [...decreases.keys(), ...collects.keys()].some(id => !calledIds.some(c => c.id === id))) return { kind: "hold", reason: "chain-verification" };
  // Item 6 (W09, X05, Y03): proceeds always; the fee split only with zero owed at the parent block and no earlier decrease of the id in this block.
  let parentHash: Hex | null = null;
  try { parentHash = (await chain.headerByHash(receipt.blockHash))?.parentHash ?? null; } catch { parentHash = null; }
  let feeSplitComplete = true;
  const called: Called[] = [];
  for (const c of calledIds) {
    const d = decreases.get(c.id) ?? null, k = collects.get(c.id)!;
    let fees: Called["fees"] = null;
    if (d !== null && parentHash !== null) {
      try {
        const before = await readGridPosition(chain, BigInt(c.id), parentHash);
        const earlier = (await chain.logs({ address: SLIPSTREAM_NFPM, topics: [GRID_TOPICS.nfpmDecrease, wordTopic(`0x${BigInt(c.id).toString(16).padStart(40, "0")}`)],
          fromBlock: receipt.blockNumber, toBlock: receipt.blockNumber })).some(l => {
            if (l.transactionHash !== undefined && lower(l.transactionHash) === lower(receipt.transactionHash)) return false;
            // Audit L1: another transaction's log without its index cannot be placed before or after ours: the split is unavailable.
            return l.transactionIndex === undefined || l.transactionIndex < receipt.transactionIndex;
          });
        if (before.kind === "owned" && before.owed0 === 0n && before.owed1 === 0n && !earlier && k.amount0 >= d.amount0 && k.amount1 >= d.amount1) {
          fees = { amount0: (k.amount0 - d.amount0).toString(), amount1: (k.amount1 - d.amount1).toString() };
        }
      } catch { fees = null; }
    }
    if (fees === null) feeSplitComplete = false;
    called.push({ id: c.id, decrease: d === null ? null : { liquidity: d.liquidity.toString(), amount0: d.amount0.toString(), amount1: d.amount1.toString() },
      collect: { amount0: k.amount0.toString(), amount1: k.amount1.toString() }, fees });
  }
  let armSqrtPrice: string | null = null;
  if (step.kind === "grid-arm") {
    try { armSqrtPrice = (await readGridPool(chain, shape.pool, step.anchor.hash, GRID_RAILS.twapWindowSeconds)).sqrtPriceX96.toString(); } catch { armSqrtPrice = null; }
  }
  return { kind: "verified", success: true, ...base, minted, called, feeSplitComplete, armSqrtPrice };
}

/** 7.6 completion: the verdict applied by the store's one completion CAS, with every effect of section 8. */
export async function completeGridVerdict(deps: GridVerifyDeps, order: AgenticOrder, v: Extract<GridVerdict, { kind: "verified" }>): Promise<AgenticOrder | "hash-taken" | null> {
  const step = stepOf(order)!;
  const now = await deps.store.now();
  const minted: GridRung[] = v.minted.map(m => ({ agentId: order.agentId, tokenId: m.id, walletAddress: order.walletAddress, role: m.role, tickLower: m.tickLower, tickUpper: m.tickUpper,
    liquidity: m.liquidity, openedBlock: v.block, state: "open", closeReason: null, openedBy: order.idempotencyKey, exitedBy: null, exitedBlock: null, closedBy: null,
    // Y02: the verified positive Mint event is the first funded sighting.
    fundedSeenBlock: v.block, invLastBlock: null, invLastFunded: null, evBlock: null, evBlockTs: null, evFirstSeen: null, evPrevBlock: null, evPrevBlockTs: null, evPrevFirstSeen: null,
    evSide: null, evCross: 0, evRelation: null, evDigest: null, seenAt: null, createdAt: now, updatedAt: now }));
  const run = step.kind === "grid-arm" ? { armBlock: v.block, armSqrtPrice: v.armSqrtPrice }
    : step.kind === "grid-approve" && step.purpose === "refill" ? { standing: step.token === agenticAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913") ? "usdc" as const : "stock" as const, raw: step.amount } : undefined;
  return deps.store.completeGridOrder({ key: order.idempotencyKey, hash: v.hash, success: v.success, called: v.success ? v.called.map(c => c.id) : [], exitedBlock: v.block, minted: v.success ? minted : [],
    evidence: { ...(typeof order.evidence === "object" && order.evidence !== null ? order.evidence : {}), v: 1, hash: v.hash, block: v.block, success: v.success,
      minted: v.minted, called: v.called, feeSplitComplete: v.feeSplitComplete, ...(v.gridArmLatest === undefined ? {} : { gridArmLatest: v.gridArmLatest }) },
    ...(run === undefined ? {} : { run }) });
}

/**
 * 7.7 lookup (also the lane's hashless candidate search, 7.6 item 1): from the finalized anchor (block, nonce) to the current finalized
 * head, each positive nonce change located by binary search, and for each block with a positive delta every transaction from W in it,
 * matched to the delta's nonces exactly once. Anything else (another sender's EIP-7702 authorization, an archival gap, a disagreement) is
 * `unexplained`. Null when a read fails.
 */
export async function gridNonceLookup(chain: GridChain, W: Address, from: { block: number; nonce: bigint }, to: GridHeader): Promise<{ txs: GridTransaction[]; unexplained: boolean } | null> {
  try {
    const nonceAtNumber = async (n: bigint): Promise<bigint> => {
      const h = await chain.headerByNumber(n);
      if (h === null) throw new Error("GRID_LOOKUP_HEADER");
      return chain.nonceAt(W, h.hash);
    };
    const end = await chain.nonceAt(W, to.hash);
    if (end < from.nonce) return { txs: [], unexplained: true };
    const txs: GridTransaction[] = [];
    let unexplained = false, lo = BigInt(from.block);
    for (let k = from.nonce; k < end;) {
      // The first block whose nonce exceeds k.
      let a = lo, b = to.number;
      while (a < b) { const mid = (a + b) / 2n; if (await nonceAtNumber(mid) > k) b = mid; else a = mid + 1n; }
      const after = await nonceAtNumber(a), before = a === 0n ? 0n : await nonceAtNumber(a - 1n), block = await chain.blockTransactions(a);
      if (block === null) return null;
      const mine = block.filter(t => agenticAddress(t.from) === agenticAddress(W) && t.nonce >= before && t.nonce < after).sort((x, y) => x.nonce < y.nonce ? -1 : 1);
      const delta = after - before;
      if (BigInt(mine.length) !== delta || mine.some((t, i) => t.nonce !== before + BigInt(i))) unexplained = true;
      txs.push(...mine);
      k = after; lo = a + 1n;
    }
    return { txs, unexplained };
  } catch { return null; }
}

/** 7.6 item 1: the hashless candidates of an order, transactions from W after the finalized anchor that carry its calldata, hashes bound to other orders excluded. */
export async function gridHashlessCandidates(deps: GridVerifyDeps, order: AgenticOrder): Promise<GridTransaction[] | null> {
  const step = stepOf(order);
  if (step === null || order.finAnchorBlock == null || order.finAnchorNonce == null) return null;
  let fin: GridHeader;
  try { fin = await deps.chain.header("finalized"); } catch { return null; }
  const found = await gridNonceLookup(deps.chain, order.walletAddress, { block: order.finAnchorBlock, nonce: BigInt(order.finAnchorNonce) }, fin);
  if (found === null) return null;
  const bound = new Set((await deps.store.orders()).filter(o => o.idempotencyKey !== order.idempotencyKey && o.txHash !== null).map(o => lower(o.txHash!)));
  return found.txs.filter(t => t.to !== null && agenticAddress(t.to) === agenticAddress(step.to) && gridInputCarries(t.input, step.data) && !bound.has(lower(t.hash)));
}

/* ---- The gate tool's `dispose` of a grid order (7.7) ---- */

export type GridDisposeBranch = { kind: "commit-tx" | "rollback-reverted"; hash: Hex } | { kind: "rollback-expired" } | null;
/**
 * 7.7: `dispose` of a grid order under the wallet fence. Without a branch, a read-only report with the nonce-history lookup. `--commit-tx`
 * and `--rollback-reverted`: `verifyGridOrder` and its completion, order-hash agreement included, each requiring its own outcome; a
 * hashless order is accepted only when its plan carries a deadline, `finalized` is past it and the hash is the unique candidate (W03, X03:
 * never an approve or a collect-only close). `--rollback-expired` (GD3): only a deadline-bearing order with no stored hash, the finalized
 * anchor canonical, `finalized` past the deadline, every nonce change explained and none carrying the calldata, and no position the
 * transaction could decrease having lost liquidity since the pinned block (X04). Every refusal throws a closed code; nothing else is written.
 */
export async function disposeGridOrder(deps: GridVerifyDeps & { holder: string }, orderKey: string, branch: GridDisposeBranch): Promise<Record<string, unknown>> {
  const { store, chain } = deps;
  const first = await store.getOrder(orderKey);
  if (first === null || !["grid-approve", "grid-arm", "grid-shift", "grid-close"].includes(first.kind)) throw new Error("AGENTIC_GATE_TARGET");
  const fence = await store.acquireFence(first.walletAddress, deps.holder);
  if (fence === null) throw new Error("agentic_wallet_busy");
  try {
    const order = (await store.getOrder(orderKey))!, step = stepOf(order);
    if (step === null || order.finAnchorBlock == null || order.finAnchorNonce == null || order.finAnchorHash == null) throw new Error("AGENTIC_GRID_NO_PLAN");
    const fin = await chain.header("finalized");
    if (branch === null) {
      const lookup = await gridNonceLookup(chain, order.walletAddress, { block: order.finAnchorBlock, nonce: BigInt(order.finAnchorNonce) }, fin);
      return { orderKey, kind: order.kind, dispatch: order.dispatch, response: order.response, outcome: order.outcome, holdReason: order.holdReason, gridDisposition: order.gridDisposition ?? null,
        txHash: order.txHash, deadline: step.deadline, deadlinePassed: step.deadline !== null && fin.timestamp > BigInt(step.deadline), deadlineBearing: gridDeadlineBearing(step),
        anchor: { block: order.anchorBlock ?? null, hash: order.anchorHash ?? null }, finAnchor: { block: order.finAnchorBlock, hash: order.finAnchorHash, nonce: order.finAnchorNonce },
        walletNoncePre: order.walletNoncePre, finalized: { number: fin.number.toString(), hash: fin.hash, timestamp: fin.timestamp.toString() },
        lookup: lookup === null ? "evidence-unavailable" : { unexplained: lookup.unexplained, txs: lookup.txs.map(t => ({ hash: t.hash, nonce: t.nonce.toString(), block: t.blockNumber.toString(),
          to: t.to, carriesCalldata: t.to !== null && agenticAddress(t.to) === agenticAddress(step.to) && gridInputCarries(t.input, step.data) })) }, live: false };
    }
    if (order.outcome !== "open") throw new Error("AGENTIC_DISPOSITION_BRANCH");
    if (branch.kind === "rollback-expired") {
      if (!gridDeadlineBearing(step) || step.deadline === null) throw new Error("AGENTIC_GRID_NO_DEADLINE");
      if (order.txHash !== null) throw new Error("AGENTIC_GRID_HASH_RETURNED");
      if (!await gridCanonical(chain, { number: BigInt(order.finAnchorBlock), hash: order.finAnchorHash })) throw new Error("AGENTIC_GRID_ANCHOR_ORPHANED");
      if (fin.timestamp <= BigInt(step.deadline)) throw new Error("AGENTIC_GRID_DEADLINE_NOT_PASSED");
      const lookup = await gridNonceLookup(chain, order.walletAddress, { block: order.finAnchorBlock, nonce: BigInt(order.finAnchorNonce) }, fin);
      if (lookup === null || lookup.unexplained) throw new Error("AGENTIC_GRID_NONCE_UNEXPLAINED");
      if (lookup.txs.some(t => gridInputCarries(t.input, step.data))) throw new Error("AGENTIC_GRID_CALLDATA_LANDED");
      if (order.anchorHash == null) throw new Error("AGENTIC_GRID_NO_PLAN");
      // X04: only the ids the encoded transaction could decrease; rows listed without a call are not part of this check.
      const decreased = step.kind === "grid-shift" ? step.exits.map(e => e.id) : step.kind === "grid-close" ? step.rows.filter(r => r.disposition === "decrease+collect").map(r => r.id) : [];
      for (const id of decreased) {
        const [then, now] = await Promise.all([readGridPosition(chain, BigInt(id), order.anchorHash), readGridPosition(chain, BigInt(id), fin.hash)]);
        if (then.kind !== "owned" || now.kind !== "owned" || now.liquidity < then.liquidity) throw new Error("AGENTIC_GRID_LIQUIDITY_MOVED");
      }
      const expired = await store.expireGridOrder(orderKey, "dispose-rollback-expired");
      if (expired === null) throw new Error("AGENTIC_DISPOSITION_CONFLICT");
      return { order: orderKey, disposition: "rollback-expired", outcome: expired.outcome, gridDisposition: expired.gridDisposition ?? null };
    }
    const hash = lower(branch.hash) as Hex;
    if (!/^0x[0-9a-f]{64}$/u.test(hash)) throw new Error("AGENTIC_EVIDENCE_REQUIRED");
    if (order.txHash !== null && lower(order.txHash) !== hash) throw new Error("AGENTIC_GRID_HASH_MISMATCH");
    if (order.txHash === null) {
      // W03, X03: a hashless order without a deadline (an approve, a collect-only close) is released only by its own returned hash (D20).
      if (!gridDeadlineBearing(step) || step.deadline === null) throw new Error("AGENTIC_GRID_HASHLESS_NO_DEADLINE");
      if (fin.timestamp <= BigInt(step.deadline)) throw new Error("AGENTIC_GRID_DEADLINE_NOT_PASSED");
      const candidates = await gridHashlessCandidates(deps, order);
      if (candidates === null) throw new Error("AGENTIC_EVIDENCE_UNAVAILABLE");
      if (candidates.length !== 1 || lower(candidates[0]!.hash) !== hash) throw new Error("AGENTIC_GRID_CANDIDATE");
    }
    const verdict = await verifyGridOrder(deps, order, hash);
    if (verdict.kind === "wait") throw new Error("AGENTIC_EVIDENCE_UNAVAILABLE");
    if (verdict.kind !== "verified") throw new Error("AGENTIC_GRID_UNVERIFIED");
    if (verdict.success !== (branch.kind === "commit-tx")) throw new Error("AGENTIC_WITNESS_CONFLICT");
    const done = await completeGridVerdict(deps, order, verdict);
    if (done === null || done === "hash-taken") throw new Error("AGENTIC_DISPOSITION_CONFLICT");
    return { order: orderKey, disposition: branch.kind, outcome: done.outcome, gridDisposition: done.gridDisposition ?? null };
  } finally { await store.releaseFence(fence); }
}

/* ---- Position reconciliation (7.9) ---- */

export type GridInventoryRead = GridPositionRead | { kind: "failed" } | { kind: "burned" };
/**
 * 7.9, the transition table and nothing else (V01): an `open` row closes on another owner, a proven burn or L = 0 with owed 0, becomes
 * `residual` at L = 0 with owed left, and stays `open` whatever its balances otherwise; a `residual` row closes on another owner, a proven
 * burn or L = 0 with owed 0, and is otherwise unchanged. A failed read changes nothing and keeps the row's last values (Y06). Rows named by
 * an unresolved order are not touched (W02). The store applies the bounds of X01 and X02 again in the same transaction.
 */
export function gridInventoryUpdates(rows: readonly GridRung[], reads: ReadonlyMap<string, GridInventoryRead>, W: Address, closeCause: GridCloseCause | null,
  exitedKinds: ReadonlyMap<string, AgenticOrder["kind"]>, protectedIds: ReadonlySet<string>): GridInventoryUpdate[] {
  const out: GridInventoryUpdate[] = [];
  for (const r of rows) {
    if (r.state === "closed" || protectedIds.has(r.tokenId)) continue;
    const read = reads.get(r.tokenId) ?? { kind: "failed" as const };
    const its = r.exitedBy === null ? "emptied" as const : exitedKinds.get(r.exitedBy) === "grid-shift" ? "shift" as const
      : exitedKinds.get(r.exitedBy) === "grid-close" ? closeCause ?? "emptied" : "emptied" as const;
    const reason = r.state === "open" ? "emptied" as const : its;
    if (read.kind === "failed" || read.kind === "absent") { out.push({ tokenId: r.tokenId, from: r.state, read: false, funded: false }); continue; }
    if (read.kind === "burned") { out.push({ tokenId: r.tokenId, from: r.state, read: true, funded: false, to: "closed", closeReason: reason }); continue; }
    if (read.owner !== W) { out.push({ tokenId: r.tokenId, from: r.state, read: true, funded: false, to: "closed", closeReason: "ownership-lost" }); continue; }
    const owed = read.owed0 > 0n || read.owed1 > 0n, funded = read.liquidity > 0n || owed;
    if (read.liquidity === 0n && !owed) out.push({ tokenId: r.tokenId, from: r.state, read: true, funded: false, to: "closed", closeReason: reason });
    else if (read.liquidity === 0n && r.state === "open") out.push({ tokenId: r.tokenId, from: "open", read: true, funded, to: "residual" });
    else out.push({ tokenId: r.tokenId, from: r.state, read: true, funded });
  }
  return out;
}

/**
 * 7.9 burn proof (U07, V10): `ownerOf` reverted and an NFPM `Transfer` of that id to the zero address exists in a finalized block at or after
 * `opened_block`, at a log position after the id's mint `Transfer` in canonical order. A revert without that evidence is a read failure.
 */
export async function gridBurnProven(chain: GridChain, W: Address, tokenId: string, openedBlock: number, finNumber: bigint): Promise<boolean> {
  const id = wordTopic(`0x${BigInt(tokenId).toString(16).padStart(40, "0")}`);
  const position = (l: GridLog): [bigint, number] => [l.blockNumber ?? -1n, l.logIndex];
  const after = (a: [bigint, number], b: [bigint, number]): boolean => a[0] > b[0] || a[0] === b[0] && a[1] > b[1];
  let mint: [bigint, number] | null = null;
  for (let start = BigInt(openedBlock); start <= finNumber; start += 10_000n) {
    const end = start + 9_999n < finNumber ? start + 9_999n : finNumber;
    if ((end - BigInt(openedBlock)) / 10_000n > 400n) return false;
    const logs = await chain.logs({ address: SLIPSTREAM_NFPM, topics: [GRID_TOPICS.transfer, null, null, id], fromBlock: start, toBlock: end });
    for (const l of [...logs].sort((a, b) => after(position(a), position(b)) ? 1 : -1)) {
      if (l.topics.length !== 4 || l.blockNumber === undefined) continue;
      if (mint === null && lower(l.topics[1]!) === lower(ZERO_WORD) && lower(l.topics[2]!) === lower(wordTopic(W))) mint = position(l);
      else if (mint !== null && lower(l.topics[2]!) === lower(ZERO_WORD) && after(position(l), mint)) return true;
    }
  }
  return false;
}
