import { hkdfSync, randomUUID } from "node:crypto";
import type { Address, Hex } from "viem";
import { canonicalEncode } from "../auth/canonical.js";
import { encryptSecret, decryptSecret } from "../store/crypto.js";
import { encodeJsonbParam, decodeJsonb } from "../store/codec.js";
import type { AgentStore } from "../store/agents.js";
import { PostgresExecutionJournal, type ExecutionJournal, type JournalResolutionEvidence } from "../store/journal.js";
import { GRID_LANE_CHARGED, GRID_LATEST_MAX_AGE_MS, gridLatestWitnessFresh, gridSameCross, isGridKind, type GridCloseCause, type GridDispatchProof,
  type GridDisposition, type GridOrderKind, type GridPhase, type GridRun, type GridRung, type GridStep } from "./grid.js";
import type { AgenticLpRun } from "./lpRun.js";
import { lendingObligates, type AgenticLendingRun } from "./lendingRun.js";
import { splitLendingReserve } from "./lendingMath.js";
import { gridArmLatestOrderState, gridArmLatestState, gridArmLatestWitness, gridInventoryBlockedBy, gridShiftLatestScope, isGridAcceptedBroadcast, isGridArmOrder,
  isGridArmSwap, type GridArmLatestWitness } from "./gridArmLatest.js";
import type { TradeIntentStore } from "../store/tradeIntents.js";
import type { CmcBudgetStore } from "../store/tradeCmc.js";
import type { KillSwitch } from "../killswitch/killswitch.js";
import type { SqlClient } from "../store/sql.js";
import { agenticAddress, hasFinalityHalt, isFinalityCandidate, type BoundBlock, type FinalCheckInput, type AgenticWallet, type AgenticOrder, type AgenticFence, type AgenticInstance,
  type AgenticGateRun, type AgenticSession, type AgenticDcaRound, type AgenticDcaOrder, type AgenticMemePaper, type AgenticMemeLog, type AgenticOwnerSession } from "./domain.js";
import { BASE_PLANE_MARKER_DDL, BANKR_HOLD_RETRY_MS, BANKR_WRITE_GRANT_EXPIRY_MS, BANKR_WRITE_SPACING_MS, OWNER_FRESH_MS } from "./base.js";

const GRID_OPENING_RAW_SQL = (a: string): string => `(${a}kind='grid-arm' and ${a}grid_step->>'kind'='grid-arm'
  or ${a}kind='grid-approve' and ${a}grid_step->>'kind'='grid-approve' and ${a}grid_step->>'purpose'='arm')`;
const lpObligationSql = (run: string): string => `(${run}->>'phase' is distinct from 'closed' or ${run}->'step' is distinct from 'null'::jsonb
  or ${run}->'position' is distinct from 'null'::jsonb or ${run}->'operation' is distinct from 'null'::jsonb
  or ${run}->'hold' is distinct from 'null'::jsonb or jsonb_typeof(${run}->'witnesses') is distinct from 'array'
  or ${run}->'witnesses' @? '$[*] ? (@.finalized != true)')`;
const lendingObligationSql = (run: string): string => `(${run}->>'phase' is distinct from 'closed'
  or ${run}->'pending' is distinct from 'null'::jsonb or ${run}->'halt' is distinct from 'null'::jsonb
  or ${run}->>'sharesRaw' is distinct from '0' or ${run}->>'earnAllowanceRaw' is distinct from '0'
  or ${run}->>'repayAllowanceRaw' is distinct from '0' or jsonb_typeof(${run}->'effects') is distinct from 'array'
  or ${run}->'effects' @? '$[*] ? (@.finalized != true)')`;
function canWriteLendingRun(previous: AgenticLendingRun | null, next: AgenticLendingRun, fence: AgenticFence,
  opts: { grant?: number; notSent?: boolean; ownerSessionId?: string }): boolean {
  const pending = next.pending;
  if (next.phase === "closed" && lendingObligates(next)) return false;
  if (previous === null) return opts.grant === undefined && pending === null && next.effects.length === 0;
  if (previous.wallet !== next.wallet || previous.borrower !== next.borrower || previous.budgetUsdcRaw !== next.budgetUsdcRaw
    || previous.placed && !next.placed || previous.deposited && !next.deposited || previous.halt !== null && previous.halt !== next.halt
    || previous.phase === "closed" && next.phase !== "closed") return false;
  if (canonicalEncode(previous.settings) !== canonicalEncode(next.settings)) {
    const edited = { ...previous.settings, maxRepayUsdcRaw: next.settings.maxRepayUsdcRaw, version: next.settings.version };
    if (previous.placed || next.placed || previous.settings.version + 1 !== next.settings.version
      || canonicalEncode(edited) !== canonicalEncode(next.settings) || !/^[1-9][0-9]{0,77}$/.test(next.settings.maxRepayUsdcRaw)
      || BigInt(next.settings.maxRepayUsdcRaw) > BigInt(next.budgetUsdcRaw)) return false;
  }
  if (opts.ownerSessionId !== undefined && (!previous.continuationRequired || next.continuationRequired || previous.pending !== null)) return false;
  const prior = previous.pending, effect = next.effects.at(-1);
  if (next.effects.length < previous.effects.length || next.effects.length > previous.effects.length + 1
    || previous.effects.some((before, index) => {
      const after = next.effects[index]!;
      return before.finalized && !after.finalized || canonicalEncode({ ...before, finalized: after.finalized }) !== canonicalEncode(after);
    })) return false;
  if (next.effects.length > previous.effects.length && (prior?.hash === null || prior === null || effect?.hash !== prior.hash
    || effect.id !== prior.id || pending !== null || previous.effects.some(before => before.hash === effect.hash))) return false;
  if (opts.grant !== undefined) return previous.placed && previous.halt === null && prior === null && pending?.stage === "dispatched"
    && pending.hash === null && pending.claimant === fence.holder && pending.fenceToken === fence.token && boundedLendingClaim(previous, next, pending);
  if (prior === null) return pending === null;
  if (pending === null) return next.effects.length === previous.effects.length + 1
    || opts.notSent === true && prior.stage === "dispatched" && prior.claimant === fence.holder && prior.fenceToken === fence.token;
  if (canonicalEncode(prior) === canonicalEncode(pending)) return true;
  return canonicalEncode({ ...prior, stage: pending.stage, hash: pending.hash, ...(pending.reason === undefined ? {} : { reason: pending.reason }) })
    === canonicalEncode(pending) && (prior.hash === null || prior.hash === pending.hash)
    && (prior.stage !== "held" || pending.stage === "held") && pending.stage !== "dispatched";
}
function boundedLendingClaim(previous: AgenticLendingRun, next: AgenticLendingRun, pending: NonNullable<AgenticLendingRun["pending"]>): boolean {
  if (!/^(0|[1-9][0-9]{0,77})$/.test(pending.amountRaw)) return false;
  const amount = BigInt(pending.amountRaw), cash = BigInt(previous.cashUsdcRaw), shares = BigInt(previous.sharesRaw);
  const earn = BigInt(previous.earnAllowanceRaw), repay = BigInt(previous.repayAllowanceRaw);
  if (pending.kind === "clear-earn" || pending.kind === "clear-repay") return amount === 0n && (pending.kind === "clear-earn" ? earn : repay) > 0n;
  if (amount <= 0n) return false;
  if (pending.kind === "redeem") return next.phase === "retiring" && amount <= shares;
  if (pending.kind === "approve-earn" || pending.kind === "deposit") {
    const { supplied } = splitLendingReserve(BigInt(previous.budgetUsdcRaw), previous.settings.liquidBps);
    return next.phase === "arming" && !previous.deposited && amount === supplied && amount <= cash && (pending.kind === "deposit" ? earn === amount : earn === 0n);
  }
  const rescue = next.rescue;
  if (!previous.deposited || next.phase !== "rescuing" || rescue === null || rescue.paid || amount > BigInt(rescue.ceilingRaw)
    || amount > BigInt(previous.settings.maxRepayUsdcRaw) || amount > BigInt(previous.budgetUsdcRaw) - BigInt(previous.repaySpendUsdcRaw)) return false;
  if (pending.kind === "withdraw-rescue") return !rescue.withdrawn && repay === 0n && pending.maxShares !== undefined
    && /^[1-9][0-9]{0,77}$/.test(pending.maxShares) && BigInt(pending.maxShares) <= shares;
  return amount <= cash && (pending.kind === "repay" ? repay === amount : repay === 0n);
}
function lpObligates(run: AgenticLpRun): boolean {
  return run.phase !== "closed" || run.step !== null || run.position !== null || run.operation !== null || run.hold !== null
    || run.witnesses.some(witness => witness.finalized !== true);
}
const lpStrandedSql = (run: string): string => `(${run}->>'phase'='stranded' and ${run}->'step'='null'::jsonb
  and jsonb_typeof(${run}->'position')='object' and ${run}->'hold'='null'::jsonb
  and jsonb_typeof(${run}->'witnesses')='array' and not (${run}->'witnesses' @? '$[*] ? (@.finalized != true)'))`;
function lpStranded(run: AgenticLpRun): boolean {
  return run.phase === "stranded" && run.step === null && run.position !== null && run.hold === null
    && run.witnesses.every(witness => witness.finalized === true);
}
function actionableLpRefusal(code: string | null | undefined): boolean {
  return code != null && !["quote-refused", "key-revoked", "gas-low"].includes(code);
}

async function writeLpPause(tx: SqlClient, agentId: string, wallet: Address): Promise<void> {
  await tx.query(`insert into agent_pause(agent_id,owner_address,paused_at) values($1,$2,clock_timestamp())
    on conflict(agent_id) do update set owner_address=excluded.owner_address,paused_at=excluded.paused_at`, [agentId, wallet]);
}
function gridLatestPending(order: AgenticOrder): boolean {
  const witness = gridArmLatestOrderState(order);
  return witness !== null && witness !== "final";
}

/** "not-sent": a dispatched request that never reached Bankr. "operator-release": LP-SAMPLING-SPEC 2.11, the one ruled release of a
 * held hashless LP swap whose send window is final with no token movement. */
export type LpDisposition = "not-sent" | "operator-release";
function lpTransition(previous: AgenticLpRun | null, next: AgenticLpRun, fence: AgenticFence, grant?: number, disposition?: LpDisposition): boolean {
  const before = previous?.step ?? null, after = next.step;
  if (previous === null) {
    return grant === undefined && disposition === undefined && (after === null || after.status === "prepared")
      && next.position === null && next.transactions.length === 0 && next.witnesses.length === 0;
  }
  if (previous.agentId !== next.agentId || previous.wallet !== next.wallet || previous.stock !== next.stock || previous.pool !== next.pool
    || previous.hold !== null && next.hold !== previous.hold || previous.phase === "closed" && next.phase !== "closed") return false;
  const settled = after === null && before !== null && (before.status === "broadcast" || before.status === "held") && before.hash !== null;
  const appended = Number(settled);
  if (next.witnesses.length !== previous.witnesses.length + appended || next.transactions.length !== previous.transactions.length + appended
    || previous.transactions.some((tx, index) => canonicalEncode(tx) !== canonicalEncode(next.transactions[index]))) return false;
  if (previous.witnesses.some((witness, index) => {
    const updated = next.witnesses[index]!;
    return witness.number !== updated.number || witness.hash !== updated.hash || witness.transactionHash !== updated.transactionHash
      || witness.finalized && !updated.finalized;
  })) return false;
  if (settled) {
    const hash = before.hash!;
    const witness = next.witnesses.at(-1)!;
    if (next.transactions.at(-1)?.hash !== hash || witness.transactionHash !== hash || !/^0x[0-9a-f]{64}$/u.test(witness.hash)
      || !/^\d+$/u.test(witness.number) || BigInt(witness.number) <= BigInt(before.anchor.number)
      || previous.transactions.some(tx => tx.hash === hash) || before.status === "held" && !witness.finalized) return false;
  }
  if (grant !== undefined) {
    return disposition === undefined && Number.isSafeInteger(grant) && before?.status === "prepared" && after?.status === "dispatched"
      && previous.hold === null && next.hold === null && previous.operation !== null
      && before.id === after.id && canonicalEncode(before.plan) === canonicalEncode(after.plan)
      && after.hash === null && after.claimant === fence.holder && after.fenceToken === fence.token
      && canonicalEncode(next.position) === canonicalEncode(previous.position);
  }
  if (disposition === "operator-release") {
    // LP-SAMPLING-SPEC 2.11: only a held swap with no hash and reason `unknown`, in a rotate that has withdrawn and not swapped,
    // with no position, released to no step, recording exactly one more consumed release whose token is the run's last recorded
    // transaction (audit R3 N01: the store, not only the lane, pins the shape), with operation, position, transactions and
    // witnesses unchanged (no settlement is appended).
    const releases = previous.operatorReleases ?? [], nextReleases = next.operatorReleases ?? [], op = previous.operation;
    const lastTx = previous.transactions.at(-1)?.hash;
    // LP-SAMPLING-SPEC 2.13: a held rotate mint (after the swap, or with no swap needed) is released the same way.
    return !settled && grant === undefined && before?.status === "held" && before.hash === null
      && (before.plan.kind === "swap" && op !== null && !op.swapped || before.plan.kind === "mint")
      && before.reason === "unknown" && after === null && op !== null && op.kind === "rotate" && op.withdrawn
      && previous.position === null && lastTx !== undefined
      && nextReleases.length === releases.length + 1 && releases.every((tx, index) => nextReleases[index] === tx)
      && nextReleases.at(-1) === lastTx && !releases.includes(lastTx)
      && canonicalEncode(next.operation) === canonicalEncode(op)
      && canonicalEncode(next.position) === canonicalEncode(previous.position);
  }
  if (disposition !== undefined) {
    return !settled && before?.status === "dispatched" && before.hash === null && after === null
      && before.claimant === fence.holder && before.fenceToken === fence.token
      && canonicalEncode(next.position) === canonicalEncode(previous.position);
  }
  if (!settled && canonicalEncode(next.position) !== canonicalEncode(previous.position)) return false;
  if (before === null || before.status === "prepared") return after === null || after.status === "prepared";
  if (after === null) return settled;
  if (before.id !== after.id || canonicalEncode(before.plan) !== canonicalEncode(after.plan)
    || canonicalEncode(before.anchor) !== canonicalEncode(after.anchor) || before.claimant !== after.claimant || before.fenceToken !== after.fenceToken) return false;
  if (before.status === "dispatched" && after.status === "broadcast") return before.hash === null && after.hash !== null && /^0x[0-9a-f]{64}$/u.test(after.hash);
  if (before.status === "dispatched" && after.status === "held") return after.hash === null || /^0x[0-9a-f]{64}$/u.test(after.hash);
  return (after.status === "held" || before.status === "broadcast" && after.status === "broadcast") && before.hash === after.hash;
}
const GRID_SHIFT_SCOPE_SQL = (a: string): string => `(case when ${a}kind='grid-shift' and ${a}grid_step->>'kind'='grid-shift' then 'shift'
  when ${a}kind='grid-approve' and ${a}grid_step->>'kind'='grid-approve' and ${a}grid_step->>'purpose'='refill' then 'refill' end)`;
function gridLatestValidSql(a: string): string {
  const marker = `(${a}evidence->'gridArmLatest')`;
  const block = `(case when jsonb_typeof(${marker}->'block')='number' then (${marker}->>'block')::numeric end)`;
  return `coalesce(${a}outcome='committed' and ${block} between 0 and 9007199254740991 and trunc(${block})=${block}
    and ${marker}->>'blockHash' ~ '^0x[0-9a-fA-F]{64}$' and ${marker}->>'txHash' ~ '^0x[0-9a-fA-F]{64}$' and lower(${marker}->>'txHash')=lower(${a}tx_hash)
    and (not (${marker} ? 'scope') and (${GRID_OPENING_RAW_SQL(a)} or ${a}kind='swap' and ${a}side='buy'
      and left(${a}decision_id,length('grid-arm:' || ${a}agent_id || ':'))='grid-arm:' || ${a}agent_id || ':'
      and substr(${a}decision_id,length('grid-arm:' || ${a}agent_id || ':')+1) ~ '^[1-9][0-9]*$')
      or ${marker}->>'scope'=${GRID_SHIFT_SCOPE_SQL(a)}),false)`;
}
function gridLatestNonfinalSql(a: string): string {
  return `jsonb_typeof(${a}evidence)='object' and ${a}evidence ? 'gridArmLatest'
    and (not ${gridLatestValidSql(a)} or (${a}evidence->'gridArmLatest'->>'state') is distinct from 'final')`;
}

export const AGENTIC_DDL: readonly string[] = [
`create table if not exists agentic_wallets (
  pairing_id text primary key,                 -- UUID v4
  state text not null check (state in ('waiting','verified','paired','cleaning','hiring','bound','ending','ended','failed','expired')),
  wallet_address text, owner_address text,     -- W, both null until verified
  pairing_secret_hash text not null,
  qr jsonb,                                    -- {qrCodeId, urlForWeb, expireAtMs}
  code_hash text not null, code_attempts integer not null default 0, code_matched_at bigint,
  verified_at bigint, continuation_deadline bigint,   -- verified_at + 1 800 000 (§5.4)
  session_ciphertext text,                     -- §3.4
  facts_read jsonb,                            -- last raw status/settings/balances read (non-secret), readAtMs
  hire_op_id text unique, agent_id text unique, hire_params jsonb, hire_stage text,
  accepted_at bigint,                          -- written at stage accepted, before any gate work
  hire_facts jsonb,                            -- immutable once written (§7.2 stage gated)
  hire_end_ms bigint, entry_cutoff_ms bigint, term_end_action text check (term_end_action in ('sell-all','keep')),
  drain_requested_at bigint,
  settings_hold jsonb, entries_stopped jsonb,
  probe jsonb,                                 -- {lastAtMs, firstUAtMs|null, unreachableAtMs|null}
  end_reason text check (end_reason in ('owner-signed-out','term-ended')),
  end_blockers jsonb,                          -- {atMs, settingsHold, paused, halted, heldObligations}, written once in the CAS that leaves bound (§11.1, §11.3)
  end_stage text, logout jsonb,                -- §11.3 stages and attempts
  cleanup_reason text, failure text,
  version integer not null default 1, created_at bigint not null, updated_at bigint not null,
  check (state in ('waiting','failed','expired') or (wallet_address is not null and owner_address = wallet_address)),
  check (session_ciphertext is null or state in ('verified','paired','cleaning','hiring','bound','ending'))
);
create unique index if not exists agentic_wallets_active_wallet on agentic_wallets (wallet_address) where state in ('hiring','bound','ending');
`,
`create table if not exists agentic_orders (
  idempotency_key text primary key,            -- swaps: the journal key; signs: 'x402-sign:' || operation id
  kind text not null check (kind in ('swap','x402-sign')),
  wallet_address text not null, agent_id text not null, decision_id text,
  side text, from_token text, to_token text, amount_atomic text, intended_raw text, from_qty text,
  min_out_atomic text, binance_quote_out_atomic text, slippage_pct text, multiplier_pre text, multiplier_used text,
  list_snapshot jsonb,                         -- {takenAtMs, startTimeMs, ids:[...]}
  operation_id text, wallet_nonce_pre text,    -- signs (evidence only)
  quote_at bigint,                             -- database clock
  dispatch text not null check (dispatch in ('unclaimed','spawned','sealed','not-started')),
  claimed_at bigint, claimant text, fence_token bigint, claim_deadline bigint,   -- claimant = process instance id (§4.6)
  response text check (response in ('accepted','rejected','no-response')), cli_result text,
  returned_order_id text, listed_order_id text, tx_hash text, approve_tx_hash text,
  outcome text not null check (outcome in ('open','committed','rolled-back')),
  hold_reason text, evidence jsonb,
  fill_check text not null default 'none' check (fill_check in ('none','pending','ok','breached')),
  created_at bigint not null, updated_at bigint not null
);
create unique index if not exists agentic_orders_list_id on agentic_orders (wallet_address, listed_order_id) where listed_order_id is not null;
create index if not exists agentic_orders_tx_lookup on agentic_orders (tx_hash) where tx_hash is not null;
`,
`create table if not exists agentic_instances (
  instance_id text primary key,                -- random UUID generated at process start
  service text not null check (service in ('execution-api','trade-worker','agentic-gate')),
  host text not null, pid integer not null,
  machine_id text,                             -- Linux: /etc/machine-id; Windows: HKLM\SOFTWARE\Microsoft\Cryptography MachineGuid
  os_boot_marker text,                         -- Linux: /proc/sys/kernel/random/boot_id; Windows: Win32_OperatingSystem.LastBootUpTime (UTC ISO)
  railway_deployment_id text, railway_replica_id text,   -- RAILWAY_DEPLOYMENT_ID / RAILWAY_REPLICA_ID when set, else null
  check (railway_deployment_id is not null or (machine_id is not null and os_boot_marker is not null)),
  boot_at bigint not null, heartbeat_at bigint not null,   -- database clock
  retired_at bigint, retired_by text           -- retired_by: closed code ('dispose','exit')
);
`,
`create table if not exists agentic_wallet_fences(wallet_address text primary key, token bigint not null, holder text not null, lease_until bigint not null);`,
`create table if not exists agentic_gate_runs(run_id text primary key, gate text not null, agent_id text not null, wallet text not null, side text not null, max_dispatches integer not null, dispatches integer not null, max_notional_usdt text not null, max_cmc_payments integer not null, cmc_payments integer not null, cmc_operation_ids jsonb not null, deadline_ms bigint not null, created_at bigint not null, closed_at bigint);`,
// AGENTIC-DCA-SPEC 3.3 (Revisions 2, 2.2): appended last so the entries above keep their positions; every statement is idempotent.
`alter table agentic_orders drop constraint if exists agentic_orders_kind_check;
alter table agentic_orders add constraint agentic_orders_kind_check check (kind in ('swap','x402-sign','limit-place','limit-cancel','earn-deposit','earn-redeem','grid-approve','grid-arm','grid-shift','grid-close'));
alter table agentic_orders add column if not exists binance_answered_at bigint;
alter table agentic_wallets drop constraint if exists agentic_wallets_end_reason_check;
alter table agentic_wallets add constraint agentic_wallets_end_reason_check check (end_reason in ('owner-signed-out','term-ended','stop-loss','owner-removed','schedule-completed'));
create table if not exists agentic_dca_rounds (
  agent_id text not null, round_no integer not null, wallet_address text not null,
  phase text not null check (phase in ('starting','active','closing','settled','stopping','stopped','winding-down','ended','interrupted')),
  base_order_key text, p0_usdt_wei numeric, p0_stock_raw numeric,
  cost_usdt_wei numeric not null, stock_raw numeric not null,
  carried_cost_wei numeric not null, carried_stock_raw numeric not null,
  sold_stock_raw numeric not null default 0, proceeds_usdt_wei numeric not null default 0,
  realized_pnl_wei numeric, marked_pnl_wei numeric,
  stop_counter jsonb, tp_filled_at bigint, close_cause text check (close_cause in ('take-profit','stop-loss','term-end','owner-end')),
  fail_streak integer not null default 0, backoff_until_ms bigint, tp_due_at bigint, opened_at bigint not null, settled_at bigint,
  row_version integer not null default 1, created_at bigint not null, updated_at bigint not null,
  primary key (agent_id, round_no));
create table if not exists agentic_dca_orders (
  order_key text primary key,
  agent_id text not null, wallet_address text not null, round_no integer not null,
  role text not null check (role in ('level','tp','probe')), level_no integer, side text not null check (side in ('buy','sell')),
  price_num numeric not null, price_den numeric not null,
  trigger_sent text not null, qty_sent text not null, qty_atomic numeric not null, slippage_pct text not null,
  place_order_key text, cancel_order_key text, strategy_id text, list_status text, unit_qty text, unit_trigger text,
  state text not null check (state in ('planned','placing','resting','triggered','cancelling','filled','cancelled','expired','failed','skipped','below-range','held')),
  closed_by text check (closed_by in ('plane','binance','external')), hold_reason text,
  tx_hash text, fill_usdt_wei numeric, fill_stock_raw numeric, executor text check (executor in ('wallet','other')),
  row_version integer not null default 1, created_at bigint not null, updated_at bigint not null);
create unique index if not exists agentic_dca_orders_strategy on agentic_dca_orders (wallet_address, strategy_id) where strategy_id is not null;
drop index if exists agentic_dca_orders_tx;
create unique index if not exists agentic_dca_orders_wallet_tx on agentic_dca_orders (wallet_address, tx_hash) where tx_hash is not null;
create unique index if not exists agentic_dca_rounds_open on agentic_dca_rounds (agent_id) where phase not in ('settled','stopped','ended','interrupted');
`,
// AGENTIC-MEME-STOCKS-SPEC 8.2: the paper ledger and the decision log of paper meme hires, appended last (the rule above); nothing else reads or writes them.
`create table if not exists agentic_meme_paper (
  position_id text primary key,
  agent_id text not null, wallet_address text not null, token text not null,
  symbol text, quote_token text not null, quote_symbol text,
  venue_entry text not null check (venue_entry in ('flap-bonding','pancake-v2')),
  buy_tax_bps integer not null, sell_tax_bps integer not null, token_version integer not null,
  entry_usdt text not null, gas_buy_usdt text not null, bnb_usdt_e18 text not null,
  tokens text not null, cost_bps integer not null,
  status text not null check (status in ('open','closed')),
  last_mark_usdt text, last_mark_at bigint, peak_pnl_bps integer, mark_skips integer not null default 0,
  mark_count integer not null default 0, close_requested_at bigint,
  close_code text check (close_code in ('stop','trailing','dead-chart','smart-out','flow-flip','time','drain','ended')),
  exit_usdt text, gas_sell_usdt text, pnl_usdt text, closed_at bigint,
  opened_at bigint not null, version integer not null default 1);
create unique index if not exists agentic_meme_paper_open on agentic_meme_paper (agent_id, token) where status = 'open';
create table if not exists agentic_meme_log (
  id text primary key, agent_id text,
  kind text not null check (kind in ('market','cycle','signal','llm','entry','mark','exit')),
  token text, at_ms bigint not null, data jsonb not null);
create index if not exists agentic_meme_log_agent on agentic_meme_log (agent_id, at_ms);
create index if not exists agentic_meme_log_kind on agentic_meme_log (kind, at_ms);
`,
// JEV-MEME-BENCHMARK-PLAN 3.3: the Jev scan rows (kind `jev`, measurement only); appended last, idempotent (the DCA 3.3 constraint precedent above).
`alter table agentic_meme_log drop constraint if exists agentic_meme_log_kind_check;
alter table agentic_meme_log add constraint agentic_meme_log_kind_check check (kind in ('market','cycle','signal','llm','entry','mark','exit','jev'));
`,
// FOURMEME-CURVE-PAPER-SPEC 6.5: the Four.meme curve venue on the paper ledger; appended last, idempotent (the Jev constraint precedent above).
`alter table agentic_meme_paper drop constraint if exists agentic_meme_paper_venue_entry_check;
alter table agentic_meme_paper add constraint agentic_meme_paper_venue_entry_check check (venue_entry in ('flap-bonding','pancake-v2','fourmeme-bonding'));
`,
// CORE-SPEC 9.5 (Base): appended last, idempotent. A Bankr swap's outer transaction is the bundler's and can carry several
// UserOperations, so an order is unique by its UserOperation hash, not by tx_hash (the unique tx_hash index above is
// replaced by a lookup index; safe only because a Base database is always fresh and marked, 9.3).
`alter table agentic_orders add column if not exists bankr_request text;
alter table agentic_orders add column if not exists bankr_request_digest text;
alter table agentic_orders add column if not exists anchor_block bigint;
alter table agentic_orders add column if not exists user_op_hash text;
alter table agentic_orders add column if not exists approval_hash text;
alter table agentic_orders add column if not exists raw_sold text;
alter table agentic_orders add column if not exists raw_received text;
alter table agentic_orders add column if not exists disposition jsonb;
create unique index if not exists agentic_orders_user_op on agentic_orders (user_op_hash) where user_op_hash is not null;
alter table agentic_wallets add column if not exists next_write_at bigint;
create table if not exists bankr_write_slots (id text primary key, last_at bigint not null);
${BASE_PLANE_MARKER_DDL}
`,
// OWNER-SPEC 3.1: the owner sessions, appended last, idempotent (the 9.5 precedent above). No column holds a key or a ciphertext;
// the end reason `owner-removed` is added in place to the DCA entry's constraint (F8: every entry replays on every boot).
`create table if not exists agentic_owner_sessions (
  session_id text primary key,                   -- randomUUID()
  secret_hash text not null,                     -- sha256 hex of a 32-byte random secret
  wallet_address text not null check (wallet_address ~ '^0x[0-9a-f]{40}$'),
  key_received_at bigint not null,               -- conservative database-clock time of the receipt of the valid create body (3.4); never later than it while that clock advances steadily
  created_at bigint not null, expires_at bigint not null,   -- expires_at = key_received_at + 86,400,000
  revoked_at bigint);
create unique index if not exists agentic_owner_sessions_live on agentic_owner_sessions (wallet_address) where revoked_at is null;
`,
`create table if not exists agentic_dca_marks (
  agent_id text primary key, mid_num numeric not null, mid_den numeric not null check (mid_den > 0), at_ms bigint not null);
`,
// PORTFOLIO-SPEC 12: a Base portfolio's recorded shortfalls (4.1) and its last valuation for the page (10.2); appended last, idempotent.
`create table if not exists agentic_portfolio_out (
  agent_id text not null, token text not null check (token ~ '^0x[0-9a-f]{40}$'),
  out_lane numeric not null check (out_lane >= 0), at_ms bigint not null,
  primary key (agent_id, token));
create table if not exists agentic_portfolio_marks (
  agent_id text primary key, mark jsonb not null, at_ms bigint not null);
`,
// GRID-SPEC 5: the grid's order columns, its run and its rungs, appended last, idempotent. The four grid kinds are widened IN PLACE at the
// DCA entry's `agentic_orders_kind_check` above (5.1, S03: that entry replays on every boot, so a widening here would be undone by it).
`alter table agentic_orders add column if not exists grid_decision jsonb;
alter table agentic_orders add column if not exists grid_step jsonb;
alter table agentic_orders add column if not exists grid_digest text;
alter table agentic_orders add column if not exists anchor_hash text;
alter table agentic_orders add column if not exists fin_anchor_block bigint;
alter table agentic_orders add column if not exists fin_anchor_hash text;
alter table agentic_orders add column if not exists fin_anchor_nonce text;
alter table agentic_orders add column if not exists request_started_at bigint;
alter table agentic_orders add column if not exists grid_send_marker text;
alter table agentic_orders add column if not exists grid_dispatch_witness jsonb;
alter table agentic_orders add column if not exists grid_disposition text;
alter table agentic_orders drop constraint if exists agentic_orders_grid_disposition_check;
alter table agentic_orders add constraint agentic_orders_grid_disposition_check check (grid_disposition is null
  or grid_disposition in ('broadcast','unknown','refused','not-sent','validation','not-started','committed','reverted','expired'));
create unique index if not exists agentic_orders_grid_motion on agentic_orders (agent_id) where kind in ('grid-arm','grid-shift','grid-close') and outcome = 'open';
create unique index if not exists agentic_orders_grid_approve on agentic_orders (agent_id) where kind = 'grid-approve' and outcome = 'open';
create unique index if not exists agentic_orders_grid_hash on agentic_orders (lower(tx_hash)) where tx_hash is not null and kind in ('grid-approve','grid-arm','grid-shift','grid-close');
create index if not exists agentic_orders_grid_unresolved_receipt on agentic_orders (agent_id) where ${gridLatestNonfinalSql("")};
create table if not exists agentic_lp_runs (
  agent_id text primary key, wallet_address text not null, version integer not null, run jsonb not null
);
create index if not exists agentic_lp_runs_wallet on agentic_lp_runs(wallet_address);
alter table bankr_write_slots add column if not exists lp_claim_at bigint;
create table if not exists agentic_lending_runs (
  agent_id text primary key, wallet_address text not null, version integer not null, run jsonb not null
);
create index if not exists agentic_lending_runs_wallet on agentic_lending_runs(wallet_address);
alter table bankr_write_slots add column if not exists lending_claim_at bigint;
create table if not exists agentic_grid_runs (
  agent_id text primary key, wallet_address text not null,
  phase text not null check (phase in ('arming','armed','closing','closed','stranded')),
  arm_stock_raw numeric, arm_quote_raw numeric, arm_block bigint, arm_sqrt_price numeric,
  m_buy_raw numeric, m_sell_raw numeric, ceiling_usdc_raw numeric, ceiling_stock_raw numeric,
  standing_usdc_raw numeric, standing_stock_raw numeric,
  close_requested_at bigint, close_cause text check (close_cause in ('term-end','owner-removed','revoked')),
  inv_block bigint, inv_hash text, revoked_at bigint,
  created_at bigint not null, updated_at bigint not null,
  check ((inv_block is null) = (inv_hash is null)));
create table if not exists agentic_grid_rungs (
  agent_id text not null, token_id numeric not null, wallet_address text not null, role text not null check (role in ('buy','sell')),
  tick_lower integer not null, tick_upper integer not null, liquidity numeric not null, opened_block bigint not null,
  state text not null check (state in ('open','residual','closed')),
  close_reason text check (close_reason in ('shift','term-end','owner-removed','revoked','ownership-lost','emptied')),
  opened_by text, exited_by text, exited_block bigint, closed_by text,
  funded_seen_block bigint not null, inv_last_block bigint, inv_last_funded boolean,
  ev_block bigint, ev_block_ts bigint, ev_first_seen bigint, ev_prev_block bigint, ev_prev_block_ts bigint, ev_prev_first_seen bigint,
  ev_side text, ev_cross integer not null default 0, ev_relation text, ev_digest text, seen_at bigint,
  created_at bigint not null, updated_at bigint not null,
  primary key (agent_id, token_id));
create unique index if not exists agentic_grid_rungs_open_role on agentic_grid_rungs (agent_id, role) where state = 'open';
`,
`alter table agentic_orders add column if not exists receipt_head text check (receipt_head is null or receipt_head = 'safe');
alter table agentic_orders add column if not exists bound_block jsonb;
alter table agentic_orders add column if not exists final_check jsonb;`,
`do $$ begin
  if exists (select 1 from pg_constraint where conrelid='agentic_orders'::regclass and conname='agentic_orders_receipt_head_check') then
    alter table agentic_orders drop constraint agentic_orders_receipt_head_check;
    alter table agentic_orders add constraint agentic_orders_receipt_head_v2 check (receipt_head in ('safe','latest'));
  end if;
end $$;`,
];
const CLOCK = "(extract(epoch from clock_timestamp()) * 1000)::bigint";
const orderOpen = (o: AgenticOrder) => o.outcome === "open" || o.fillCheck === "pending";
const orderUnsettled = (o: AgenticOrder) => orderOpen(o) || isFinalityCandidate(o) || hasFinalityHalt(o);
/** TRADING-INSTANT-SPEC 4.4 (N07): normalize every memory insert at the common store boundary. */
class MemoryOrders extends Map<string, AgenticOrder> {
  override set(key: string, order: AgenticOrder): this {
    return super.set(key, { ...order, receiptHead: order.receiptHead ?? null, boundBlock: order.boundBlock ?? null, finalCheck: order.finalCheck ?? null });
  }
}
const haltSql = (alias: string) => `(${alias}.final_check->>'ok'='false' and ${alias}.final_check->'ack' is null)`;
const unsettledSql = (alias: string) => `(${alias}.outcome='open' or ${alias}.fill_check='pending' or
  (${alias}.bound_block->>'head' in ('safe','latest') and ${alias}.final_check is null) or ${haltSql(alias)})`;
const noMismatchSql = "(final_check is null or final_check->>'ok'='true')";
const noSafeHeadSql = "(coalesce(receipt_head,'') not in ('safe','latest') and coalesce(bound_block->>'head','') not in ('safe','latest'))";
const WC = {
  pairingId: "pairing_id", state: "state", walletAddress: "wallet_address", ownerAddress: "owner_address",
  pairingSecretHash: "pairing_secret_hash", qr: "qr", codeHash: "code_hash", codeAttempts: "code_attempts",
  codeMatchedAt: "code_matched_at", verifiedAt: "verified_at", continuationDeadline: "continuation_deadline",
  sessionCiphertext: "session_ciphertext", factsRead: "facts_read", hireOpId: "hire_op_id", agentId: "agent_id",
  hireParams: "hire_params", hireStage: "hire_stage", acceptedAt: "accepted_at", hireFacts: "hire_facts",
  hireEndMs: "hire_end_ms", entryCutoffMs: "entry_cutoff_ms", termEndAction: "term_end_action",
  drainRequestedAt: "drain_requested_at", settingsHold: "settings_hold", entriesStopped: "entries_stopped",
  probe: "probe", endReason: "end_reason", endBlockers: "end_blockers", endStage: "end_stage", logout: "logout",
  cleanupReason: "cleanup_reason", failure: "failure", version: "version", createdAt: "created_at", updatedAt: "updated_at",
  nextWriteAt: "next_write_at",
} satisfies Record<keyof AgenticWallet, string>;
const OC = {
  idempotencyKey: "idempotency_key", kind: "kind", walletAddress: "wallet_address", agentId: "agent_id",
  decisionId: "decision_id", side: "side", fromToken: "from_token", toToken: "to_token", amountAtomic: "amount_atomic",
  intendedRaw: "intended_raw", fromQty: "from_qty", minOutAtomic: "min_out_atomic", binanceQuoteOutAtomic: "binance_quote_out_atomic",
  slippagePct: "slippage_pct", multiplierPre: "multiplier_pre", multiplierUsed: "multiplier_used", listSnapshot: "list_snapshot",
  operationId: "operation_id", walletNoncePre: "wallet_nonce_pre", quoteAt: "quote_at", dispatch: "dispatch", claimedAt: "claimed_at",
  claimant: "claimant", fenceToken: "fence_token", claimDeadline: "claim_deadline", response: "response", cliResult: "cli_result",
  returnedOrderId: "returned_order_id", listedOrderId: "listed_order_id", txHash: "tx_hash", approveTxHash: "approve_tx_hash",
  bankrRequest: "bankr_request", bankrRequestDigest: "bankr_request_digest", anchorBlock: "anchor_block", userOpHash: "user_op_hash",
  approvalHash: "approval_hash", rawSold: "raw_sold", rawReceived: "raw_received", disposition: "disposition",
  receiptHead: "receipt_head", boundBlock: "bound_block", finalCheck: "final_check",
  gridDecision: "grid_decision", gridStep: "grid_step", gridDigest: "grid_digest", anchorHash: "anchor_hash", finAnchorBlock: "fin_anchor_block",
  finAnchorHash: "fin_anchor_hash", finAnchorNonce: "fin_anchor_nonce", requestStartedAt: "request_started_at", gridSendMarker: "grid_send_marker",
  gridDisposition: "grid_disposition", gridDispatchWitness: "grid_dispatch_witness",
  outcome: "outcome", holdReason: "hold_reason", evidence: "evidence", fillCheck: "fill_check", createdAt: "created_at", updatedAt: "updated_at",
} satisfies Record<keyof AgenticOrder, string>;
const RC = { agentId: "agent_id", roundNo: "round_no", walletAddress: "wallet_address", phase: "phase", baseOrderKey: "base_order_key", p0UsdtWei: "p0_usdt_wei",
  p0StockRaw: "p0_stock_raw", costUsdtWei: "cost_usdt_wei", stockRaw: "stock_raw", carriedCostWei: "carried_cost_wei", carriedStockRaw: "carried_stock_raw",
  soldStockRaw: "sold_stock_raw", proceedsUsdtWei: "proceeds_usdt_wei", realizedPnlWei: "realized_pnl_wei", markedPnlWei: "marked_pnl_wei", stopCounter: "stop_counter",
  tpFilledAt: "tp_filled_at", closeCause: "close_cause", failStreak: "fail_streak", backoffUntilMs: "backoff_until_ms", tpDueAt: "tp_due_at", openedAt: "opened_at",
  settledAt: "settled_at", rowVersion: "row_version", createdAt: "created_at", updatedAt: "updated_at" } satisfies Record<keyof AgenticDcaRound, string>;
const DC = { orderKey: "order_key", agentId: "agent_id", walletAddress: "wallet_address", roundNo: "round_no", role: "role", levelNo: "level_no", side: "side",
  priceNum: "price_num", priceDen: "price_den", triggerSent: "trigger_sent", qtySent: "qty_sent", qtyAtomic: "qty_atomic", slippagePct: "slippage_pct",
  placeOrderKey: "place_order_key", cancelOrderKey: "cancel_order_key", strategyId: "strategy_id", listStatus: "list_status", unitQty: "unit_qty", unitTrigger: "unit_trigger",
  state: "state", closedBy: "closed_by", holdReason: "hold_reason", txHash: "tx_hash", fillUsdtWei: "fill_usdt_wei", fillStockRaw: "fill_stock_raw", executor: "executor",
  rowVersion: "row_version", createdAt: "created_at", updatedAt: "updated_at" } satisfies Record<keyof AgenticDcaOrder, string>;
const FC = { walletAddress: "wallet_address", token: "token", holder: "holder", leaseUntil: "lease_until" } satisfies Record<keyof AgenticFence, string>;
const IC = { instanceId: "instance_id", service: "service", host: "host", pid: "pid", machineId: "machine_id", osBootMarker: "os_boot_marker",
  railwayDeploymentId: "railway_deployment_id", railwayReplicaId: "railway_replica_id", bootAt: "boot_at", heartbeatAt: "heartbeat_at",
  retiredAt: "retired_at", retiredBy: "retired_by" } satisfies Record<keyof AgenticInstance, string>;
const GC = { runId: "run_id", gate: "gate", agentId: "agent_id", wallet: "wallet", side: "side", maxDispatches: "max_dispatches",
  dispatches: "dispatches", maxNotionalUsdt: "max_notional_usdt", maxCmcPayments: "max_cmc_payments", cmcPayments: "cmc_payments",
  cmcOperationIds: "cmc_operation_ids", deadlineMs: "deadline_ms", createdAt: "created_at", closedAt: "closed_at" } satisfies Record<keyof AgenticGateRun, string>;
const MC = { positionId: "position_id", agentId: "agent_id", walletAddress: "wallet_address", token: "token", symbol: "symbol", quoteToken: "quote_token", quoteSymbol: "quote_symbol",
  venueEntry: "venue_entry", buyTaxBps: "buy_tax_bps", sellTaxBps: "sell_tax_bps", tokenVersion: "token_version", entryUsdt: "entry_usdt", gasBuyUsdt: "gas_buy_usdt",
  bnbUsdtE18: "bnb_usdt_e18", tokens: "tokens", costBps: "cost_bps", status: "status", lastMarkUsdt: "last_mark_usdt", lastMarkAt: "last_mark_at", peakPnlBps: "peak_pnl_bps",
  markSkips: "mark_skips", markCount: "mark_count", closeRequestedAt: "close_requested_at", closeCode: "close_code", exitUsdt: "exit_usdt", gasSellUsdt: "gas_sell_usdt",
  pnlUsdt: "pnl_usdt", closedAt: "closed_at", openedAt: "opened_at", version: "version" } satisfies Record<keyof AgenticMemePaper, string>;
const LC = { id: "id", agentId: "agent_id", kind: "kind", token: "token", atMs: "at_ms", data: "data" } satisfies Record<keyof AgenticMemeLog, string>;
const SC = { sessionId: "session_id", secretHash: "secret_hash", walletAddress: "wallet_address", keyReceivedAt: "key_received_at", createdAt: "created_at",
  expiresAt: "expires_at", revokedAt: "revoked_at" } satisfies Record<keyof AgenticOwnerSession, string>;
/**
 * OWNER-SPEC 3.2: the narrow projections of the owner handlers; no hire ciphertext and no other wallet's row is ever in them.
 * `live` and `fresh` are the two deadline predicates of the statement's own clock (V01); `fresh` is false for a missing or foreign session.
 */
export type AgenticOwnerAuth = { dbnow: number; live: boolean; fresh: boolean;
  session: Pick<AgenticOwnerSession, "sessionId" | "secretHash" | "walletAddress" | "keyReceivedAt" | "expiresAt" | "revokedAt"> | null;
  target: { pairingId: string; version: number; agentId: string | null; state: AgenticWallet["state"] } | null };
const JSON_FIELDS = new Set(["qr", "factsRead", "hireParams", "hireFacts", "settingsHold", "entriesStopped", "probe", "endBlockers", "logout", "listSnapshot", "evidence", "cmcOperationIds", "stopCounter", "data", "disposition", "gridDecision", "gridStep", "gridDispatchWitness", "boundBlock", "finalCheck"]);
const NUMBERS = new Set(["codeAttempts", "codeMatchedAt", "verifiedAt", "continuationDeadline", "acceptedAt", "hireEndMs", "entryCutoffMs",
  "drainRequestedAt", "version", "createdAt", "updatedAt", "quoteAt", "claimedAt", "claimDeadline", "leaseUntil", "pid", "bootAt",
  "heartbeatAt", "retiredAt", "maxDispatches", "dispatches", "maxCmcPayments", "cmcPayments", "deadlineMs", "closedAt",
  "roundNo", "levelNo", "rowVersion", "failStreak", "tpFilledAt", "backoffUntilMs", "tpDueAt", "openedAt", "settledAt", "lastMarkAt", "closeRequestedAt", "atMs", "anchorBlock", "nextWriteAt", "keyReceivedAt", "expiresAt", "revokedAt", "finAnchorBlock", "requestStartedAt"]);
type Columns = Readonly<Record<string, string>>;
export type AgenticSources = { agents: AgentStore; journal: ExecutionJournal; intents: TradeIntentStore; cmc: CmcBudgetStore; killswitch: KillSwitch; base?: true };
type AgenticObligationReads = { intents: Pick<TradeIntentStore, "listUnsettled">; cmc: Pick<CmcBudgetStore, "listPendingAttempts"> };

function decoded<T>(row: Record<string, unknown>, columns: Columns): T {
  return Object.fromEntries(Object.entries(columns).map(([key, column]) => {
    const value = row[column];
    return [key, value === null ? null : JSON_FIELDS.has(key) ? decodeJsonb(value) : NUMBERS.has(key) ? Number(value) : value];
  })) as T;
}

function parameters(row: object, columns: Columns): { keys: string[]; values: unknown[]; slots: string[] } {
  const entries = Object.entries(row).filter(([key]) => Object.hasOwn(columns, key));
  return { keys: entries.map(([key]) => columns[key]!),
    values: entries.map(([key, value]: [string, unknown]) => JSON_FIELDS.has(key) && value !== null ? encodeJsonbParam(value) : value),
    slots: entries.map(([key], index) => `$${index + 1}${JSON_FIELDS.has(key) ? "::jsonb" : ""}`) };
}

export function encryptAgenticSession(session: AgenticSession, master: Buffer, pairingId: string, W: Address): string {
  const key = Buffer.from(hkdfSync("sha256", master, Buffer.from("4lpha-agentic-session-v1"), Buffer.from(canonicalEncode({ pairingId, W })), 32));
  return encryptSecret(JSON.stringify(session), key);
}

export function decryptAgenticSession(row: AgenticWallet, master: Buffer): AgenticSession {
  try {
    if (row.walletAddress === null || row.sessionCiphertext === null) throw new Error();
    const key = Buffer.from(hkdfSync("sha256", master, Buffer.from("4lpha-agentic-session-v1"),
      Buffer.from(canonicalEncode({ pairingId: row.pairingId, W: row.walletAddress })), 32));
    const value: unknown = JSON.parse(decryptSecret(row.sessionCiphertext, key));
    if (typeof value !== "object" || value === null) throw new Error();
    const p = value as Record<string, unknown>;
    if (p["v"] !== 1 || typeof p["instanceId"] !== "string" || !/^[0-9a-f]{64}$/.test(p["instanceId"])
      || typeof p["sessionJson"] !== "string") throw new Error();
    return { v: 1, instanceId: p["instanceId"], sessionJson: p["sessionJson"] };
  } catch { throw new Error("AGENTIC_SESSION_DECRYPT"); }
}

/** CORE-SPEC 4.1: the decrypted Bankr credential. */
export type BankrCredential = { v: 1; apiKey: string };

/**
 * CORE-SPEC 4.1: the Bankr API key at rest. The arguments keep the order of the BSC call (`hkdfSync(digest, ikm, salt, info,
 * keylen)`): the fixed versioned label is the salt, the canonical pairing and wallet the info, so a ciphertext opens only
 * for its own pairing and W. Called once, in the connect handler, after admission (4.2).
 */
export function encryptBankrCredential(credential: BankrCredential, master: Buffer, pairingId: string, W: Address): string {
  const key = Buffer.from(hkdfSync("sha256", master, Buffer.from("4lpha-bankr-key-v1"), Buffer.from(canonicalEncode({ pairingId, W })), 32));
  return encryptSecret(JSON.stringify(credential), key);
}

/**
 * CORE-SPEC 4.1, B1: only `BankrRunner.start` calls this, immediately before its `fetch`. Exactly the keys `v` and `apiKey`,
 * `v === 1` and a key of the 4.1 format, else `BANKR_CREDENTIAL_DECRYPT`, which never carries the key or the ciphertext.
 */
export function decryptBankrCredential(row: AgenticWallet, master: Buffer): BankrCredential {
  try {
    if (row.walletAddress === null || row.sessionCiphertext === null) throw new Error();
    const key = Buffer.from(hkdfSync("sha256", master, Buffer.from("4lpha-bankr-key-v1"),
      Buffer.from(canonicalEncode({ pairingId: row.pairingId, W: row.walletAddress })), 32));
    const value: unknown = JSON.parse(decryptSecret(row.sessionCiphertext, key));
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error();
    const p = value as Record<string, unknown>;
    if (Object.keys(p).sort().join(",") !== "apiKey,v" || p["v"] !== 1 || typeof p["apiKey"] !== "string" || !/^bk_[\x21-\x7E]{8,512}$/u.test(p["apiKey"])) throw new Error();
    return { v: 1, apiKey: p["apiKey"] };
  } catch { throw new Error("BANKR_CREDENTIAL_DECRYPT"); }
}

export class AgenticStore {
  readonly #sql: SqlClient | null;
  readonly #deps: AgenticSources | AgenticObligationReads | null;
  get #isBase(): boolean { return this.#deps !== null && "base" in this.#deps && this.#deps.base === true; }
  get #sources(): AgenticSources {
    if (this.#deps === null || !("agents" in this.#deps)) throw new Error("AGENTIC_STORE_SOURCES");
    return this.#deps;
  }
  readonly #now: () => number;
  readonly #wallets = new Map<string, AgenticWallet>();
  readonly #orders = new MemoryOrders();
  readonly #fences = new Map<string, AgenticFence>();
  readonly #instances = new Map<string, AgenticInstance>();
  readonly #runs = new Map<string, AgenticGateRun>();
  readonly #ownerSessions = new Map<string, AgenticOwnerSession>();
  #writeSlotAt: number | null = null;
  #turn: Promise<void> = Promise.resolve();

  constructor(sql: SqlClient | null, sources: AgenticSources | AgenticObligationReads | null, now: () => number = Date.now) {
    this.#sql = sql; this.#deps = sources; this.#now = now;
  }
  async initialize(): Promise<void> { if (this.#sql !== null) for (const ddl of AGENTIC_DDL) await this.#sql.query(ddl); }
  async close(): Promise<void> { await this.#sql?.close(); }
  async now(): Promise<number> {
    if (this.#sql === null) return this.#now();
    return Number((await this.#sql.query<{ ms: string }>(`select ${CLOCK} as ms`)).rows[0]!.ms);
  }
  async #locked<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.#turn;
    let release!: () => void;
    this.#turn = new Promise(resolve => { release = resolve; });
    await previous;
    try { return await work(); } finally { release(); }
  }
  async #select<T>(table: string, columns: Columns, where = "", params: readonly unknown[] = []): Promise<T[]> {
    const result = await this.#sql!.query<Record<string, unknown>>(`select * from ${table} ${where}`, params);
    return result.rows.map(row => decoded<T>(row, columns));
  }
  async #insert(table: string, columns: Columns, row: object, tx: SqlClient = this.#sql!): Promise<boolean> {
    const p = parameters(row, columns);
    return (await tx.query(`insert into ${table} (${p.keys.join(",")}) values (${p.slots.join(",")}) on conflict do nothing returning *`, p.values)).rows.length === 1;
  }
  async #update<T>(table: string, columns: Columns, patch: object, where: string, values: readonly unknown[], tx: SqlClient = this.#sql!): Promise<T | null> {
    const p = parameters(patch, columns);
    const shifted = where.replace(/\$(\d+)/g, (_match: string, index: string) => `$${Number(index) + p.values.length}`);
    const result = await tx.query<Record<string, unknown>>(`update ${table} set ${p.keys.map((k, i) => k + "=" + p.slots[i]!).join(",")} where ${shifted} returning *`, [...p.values, ...values]);
    return result.rows[0] === undefined ? null : decoded<T>(result.rows[0], columns);
  }
  async wallets(): Promise<AgenticWallet[]> { return this.#sql === null ? structuredClone([...this.#wallets.values()]) : this.#select("agentic_wallets", WC); }
  async getWallet(id: string): Promise<AgenticWallet | null> {
    return this.#sql === null ? structuredClone(this.#wallets.get(id) ?? null) : (await this.#select<AgenticWallet>("agentic_wallets", WC, "where pairing_id=$1", [id]))[0] ?? null;
  }
  async byAgent(id: string): Promise<AgenticWallet | null> {
    return (await this.wallets()).find(row => row.agentId === id) ?? null;
  }
  async createWallet(row: AgenticWallet): Promise<boolean> {
    if (this.#sql !== null) return this.#sql.transaction(async tx => {
      await tx.query("select pg_advisory_xact_lock(hashtext('agentic-pairing-slots'))");
      const count = await tx.query<{ n: string }>("select count(*)::text as n from agentic_wallets where state in ('waiting','verified','paired')");
      return Number(count.rows[0]!.n) < 8 && this.#insert("agentic_wallets", WC, row, tx);
    });
    return this.#locked(async () => {
      if ([...this.#wallets.values()].filter(w => ["waiting", "verified", "paired"].includes(w.state)).length >= 8 || this.#wallets.has(row.pairingId)
        || [...this.#wallets.values()].some(w => row.hireOpId !== null && w.hireOpId === row.hireOpId || row.agentId !== null && w.agentId === row.agentId
          || ["hiring", "bound", "ending"].includes(row.state) && ["hiring", "bound", "ending"].includes(w.state) && w.walletAddress === row.walletAddress)) return false;
      this.#wallets.set(row.pairingId, structuredClone(row)); return true;
    });
  }
  async patchWallet(row: AgenticWallet, patch: Partial<AgenticWallet>): Promise<AgenticWallet | null> {
    const updatedAt = await this.now();
    const transitions: Record<AgenticWallet["state"], readonly AgenticWallet["state"][]> = {
      waiting: ["verified", "failed", "expired"], verified: ["paired", "cleaning"], paired: ["hiring", "cleaning"],
      hiring: ["bound", "cleaning"], bound: ["ending", "ended"], ending: ["ended"], cleaning: ["failed", "expired"],
      ended: [], failed: [], expired: [],
    };
    const replacement = (current: AgenticWallet): AgenticWallet => {
      const next = { ...current, ...patch, version: current.version + 1, updatedAt };
      if (next.state !== current.state && !transitions[current.state].includes(next.state)) throw new Error("AGENTIC_STATE_TRANSITION");
      for (const key of ["walletAddress", "ownerAddress", "hireOpId", "agentId", "hireParams", "termEndAction", "hireFacts", "hireEndMs", "entryCutoffMs", "acceptedAt"] as const) {
        if (current[key] !== null && canonicalEncode(current[key]) !== canonicalEncode(next[key])) throw new Error("AGENTIC_IMMUTABLE_HIRE");
      }
      if (current.sessionCiphertext !== null && next.sessionCiphertext !== null && current.sessionCiphertext !== next.sessionCiphertext) throw new Error("AGENTIC_IMMUTABLE_SESSION");
      if (["failed", "expired", "ended", "waiting"].includes(next.state) && next.sessionCiphertext !== null) throw new Error("AGENTIC_SESSION_STATE");
      if (!["waiting", "failed", "expired"].includes(next.state) && (next.walletAddress === null || next.ownerAddress !== next.walletAddress)) throw new Error("AGENTIC_WALLET_IDENTITY");
      return next;
    };
    // TRADING-INSTANT-SPEC 6.4: only the guarded methods can enter these states on Base.
    if (row.hireParams?.settings.tradeMode === "lp" && patch.state === "ended") return null;
    if (row.hireParams?.settings.tradeMode === "lending" && ["bound", "ending"].includes(row.state)
      && (patch.state === "ended" || patch.sessionCiphertext === null)) return null;
    const guardedState = this.#isBase && (patch.state === "hiring" || patch.state === "bound") ? patch.state : null;
    if (this.#sql !== null) {
      const next = replacement(row);
      if (["hiring", "bound", "ending"].includes(next.state) && (await this.wallets()).some(w => w.pairingId !== row.pairingId && w.walletAddress === next.walletAddress && ["hiring", "bound", "ending"].includes(w.state))) return null;
      return this.#update("agentic_wallets", WC, { ...patch, version: next.version, updatedAt },
        "pairing_id=$1 and version=$2" + (guardedState === null ? "" : " and state=$3"),
        [row.pairingId, row.version, ...(guardedState === null ? [] : [guardedState])]);
    }
    return this.#locked(async () => {
      const current = this.#wallets.get(row.pairingId);
      if (current?.version !== row.version) return null;
      const next = replacement(current);
      if (this.#isBase && next.state !== current.state && (next.state === "hiring" || next.state === "bound")) return null;
      if ([...this.#wallets.values()].some(w => w.pairingId !== row.pairingId && (next.hireOpId !== null && w.hireOpId === next.hireOpId || next.agentId !== null && w.agentId === next.agentId))) return null;
      if (["hiring", "bound", "ending"].includes(next.state) && [...this.#wallets.values()].some(w => w.pairingId !== row.pairingId && w.walletAddress === next.walletAddress && ["hiring", "bound", "ending"].includes(w.state))) return null;
      this.#wallets.set(row.pairingId, structuredClone(next)); return structuredClone(next);
    });
  }
  async acceptHire(row: AgenticWallet, patch: Pick<AgenticWallet, "hireOpId" | "agentId" | "hireParams" | "termEndAction">, base = false): Promise<AgenticWallet | "wallet-unsettled" | null> {
    // TRADING-INSTANT-SPEC 6.4 (L09): report the reason from the same snapshot as the acceptance CAS.
    const guarded = this.#isBase || base;
    if (guarded && this.#sql !== null) {
      const result = await this.#sql.query<{ wallet: Record<string, unknown> | null }>(`with n as materialized (select ${CLOCK} as ms),
        candidate as materialized (select w.pairing_id,w.version, n.ms,
          (exists(select 1 from agentic_orders o where o.wallet_address=w.wallet_address and ${unsettledSql("o")})
            or exists(select 1 from agentic_lp_runs lp where lp.wallet_address=w.wallet_address and ${lpObligationSql("lp.run")})
            or exists(select 1 from agentic_lending_runs l where l.wallet_address=w.wallet_address and ${lendingObligationSql("l.run")})) as unsettled
          from agentic_wallets w,n where w.pairing_id=$1 and w.version=$2 and w.state='paired'
          and w.code_matched_at is not null and w.continuation_deadline>n.ms
          and not exists(select 1 from agentic_wallets x where x.wallet_address=w.wallet_address and x.pairing_id<>w.pairing_id and x.state in ('hiring','bound','ending'))
          for update of w),
        accepted as (update agentic_wallets w set state='hiring',hire_op_id=$3,agent_id=$4,hire_params=$5::jsonb,term_end_action=$6,
          hire_stage='accepted',accepted_at=c.ms,updated_at=c.ms,version=w.version+1 from candidate c
          where w.pairing_id=c.pairing_id and w.version=c.version and not c.unsettled returning w.*)
        select to_jsonb(a) as wallet from accepted a union all select null from candidate where unsettled`,
      [row.pairingId, row.version, patch.hireOpId, patch.agentId, encodeJsonbParam(patch.hireParams), patch.termEndAction]);
      const answer = result.rows[0];
      return answer === undefined ? null : answer.wallet === null ? "wallet-unsettled" : decoded(answer.wallet, WC);
    }
    if (this.#sql !== null) {
      const result = await this.#sql.query<Record<string, unknown>>(`with n as materialized (select ${CLOCK} as ms)
        update agentic_wallets w set state='hiring',hire_op_id=$3,agent_id=$4,hire_params=$5::jsonb,term_end_action=$6,
          hire_stage='accepted',accepted_at=n.ms,updated_at=n.ms,version=version+1 from n
        where pairing_id=$1 and version=$2 and state='paired' and code_matched_at is not null and continuation_deadline>n.ms
          and not exists(select 1 from agentic_wallets x where x.wallet_address=w.wallet_address and x.pairing_id<>w.pairing_id and x.state in ('hiring','bound','ending')) returning w.*`,
      [row.pairingId, row.version, patch.hireOpId, patch.agentId, encodeJsonbParam(patch.hireParams), patch.termEndAction]);
      return result.rows[0] === undefined ? null : decoded(result.rows[0], WC);
    }
    if (guarded) return this.#locked(async () => {
      const current = this.#wallets.get(row.pairingId), now = this.#now();
      if (current?.version !== row.version || current.state !== "paired" || current.codeMatchedAt === null
        || current.continuationDeadline === null || current.continuationDeadline <= now) return null;
      if ([...this.#wallets.values()].some(w => w.pairingId !== row.pairingId && (w.walletAddress === current.walletAddress
        && ["hiring", "bound", "ending"].includes(w.state) || patch.hireOpId !== null && patch.hireOpId === w.hireOpId
        || patch.agentId !== null && patch.agentId === w.agentId))) return null;
      if ([...this.#orders.values()].some(o => o.walletAddress === current.walletAddress && orderUnsettled(o))
        || [...this.#lpRuns.values()].some(run => run.wallet === current.walletAddress && lpObligates(run))
        || [...this.#lendingRuns.values()].some(run => run.wallet === current.walletAddress && lendingObligates(run))) return "wallet-unsettled";
      const accepted: AgenticWallet = { ...current, ...patch, state: "hiring", hireStage: "accepted", acceptedAt: now, updatedAt: now, version: current.version + 1 };
      this.#wallets.set(row.pairingId, structuredClone(accepted)); return structuredClone(accepted);
    });
    if (row.state !== "paired" || row.codeMatchedAt === null || row.continuationDeadline === null || row.continuationDeadline <= this.#now()) return null;
    return this.patchWallet(row, { ...patch, state: "hiring", hireStage: "accepted", acceptedAt: this.#now() });
  }
  async orders(W?: Address): Promise<AgenticOrder[]> {
    return this.#sql === null ? structuredClone([...this.#orders.values()].filter(o => W === undefined || o.walletAddress === W))
      : this.#select("agentic_orders", OC, W === undefined ? "" : "where wallet_address=$1", W === undefined ? [] : [W]);
  }
  /** TRADING-INSTANT-SPEC 6.4: classify the activation refusal in the locked turn that would bind the hire. */
  async activateBaseHire(row: AgenticWallet, f: AgenticFence): Promise<AgenticWallet | "wallet-unsettled" | null> {
    if (row.walletAddress !== f.walletAddress || row.state !== "hiring") return null;
    if (this.#sql !== null) return this.#sql.transaction(async tx => {
      if (!await this.#lockCurrentFence(tx, f)) return null;
      const result = await tx.query<{ wallet: Record<string, unknown> | null }>(`with candidate as materialized (
        select w.pairing_id,w.version,(exists(select 1 from agentic_orders o where o.wallet_address=w.wallet_address
          and ${unsettledSql("o")}) or exists(select 1 from agentic_lp_runs lp where lp.wallet_address=w.wallet_address
          and ${lpObligationSql("lp.run")}) or exists(select 1 from agentic_lending_runs l where l.wallet_address=w.wallet_address
          and ${lendingObligationSql("l.run")})) as unsettled from agentic_wallets w
        where w.pairing_id=$1 and w.version=$2 and w.state='hiring' and w.wallet_address=$3 for update of w),
        activated as (update agentic_wallets w set state='bound',hire_stage='active',updated_at=${CLOCK},version=w.version+1
          from candidate c where w.pairing_id=c.pairing_id and w.version=c.version and not c.unsettled returning w.*)
        select to_jsonb(a) as wallet from activated a union all select null from candidate where unsettled`, [row.pairingId, row.version, f.walletAddress]);
      const answer = result.rows[0];
      return answer === undefined ? null : answer.wallet === null ? "wallet-unsettled" : decoded(answer.wallet, WC);
    });
    return this.#locked(async () => {
      const current = this.#wallets.get(row.pairingId);
      if (current?.version !== row.version || current.state !== "hiring" || current.walletAddress !== f.walletAddress || !this.#currentFence(f)) return null;
      if ([...this.#orders.values()].some(o => o.walletAddress === f.walletAddress && orderUnsettled(o))
        || [...this.#lpRuns.values()].some(run => run.wallet === f.walletAddress && lpObligates(run))
        || [...this.#lendingRuns.values()].some(run => run.wallet === f.walletAddress && lendingObligates(run))) return "wallet-unsettled";
      const next: AgenticWallet = { ...current, state: "bound", hireStage: "active", version: current.version + 1, updatedAt: this.#now() };
      this.#wallets.set(row.pairingId, structuredClone(next)); return structuredClone(next);
    });
  }
  async getOrder(key: string): Promise<AgenticOrder | null> {
    if (this.#sql !== null) return (await this.#select<AgenticOrder>("agentic_orders", OC, "where idempotency_key=$1", [key]))[0] ?? null;
    const row = this.#orders.get(key);
    return row === undefined ? null : structuredClone(row);
  }
  // CORE-SPEC 9.5: the twin of agentic_orders_user_op (unique by UserOperation hash; tx_hash is a lookup only).
  #uniqueOrder(row: AgenticOrder): boolean {
    // GRID-SPEC 5.1: the three grid indexes too (one open arm, shift or close per hire; one open approve per hire; a grid hash bound once).
    const motion = (o: AgenticOrder): boolean => o.kind === "grid-arm" || o.kind === "grid-shift" || o.kind === "grid-close";
    const grid = (o: AgenticOrder): boolean => motion(o) || o.kind === "grid-approve";
    return ![...this.#orders.values()].some(o => o.idempotencyKey !== row.idempotencyKey &&
      (row.userOpHash != null && o.userOpHash === row.userOpHash || row.listedOrderId !== null && o.walletAddress === row.walletAddress && o.listedOrderId === row.listedOrderId
        || grid(row) && grid(o) && row.txHash !== null && o.txHash !== null && row.txHash.toLowerCase() === o.txHash.toLowerCase()
        || row.outcome === "open" && o.outcome === "open" && row.agentId === o.agentId && (motion(row) && motion(o) || row.kind === "grid-approve" && o.kind === "grid-approve")));
  }
  async createOrder(row: AgenticOrder): Promise<boolean> {
    // TRADING-INSTANT-SPEC 6.4 (D04): Base swaps need T1's atomic reservation and fence.
    if (this.#isBase && row.kind === "swap") return false;
    if (this.#sql !== null) return this.#insert("agentic_orders", OC, row);
    return this.#locked(async () => { if (this.#orders.has(row.idempotencyKey) || !this.#uniqueOrder(row)) return false;
      this.#orders.set(row.idempotencyKey, structuredClone(row)); return true; });
  }
  async #lockCurrentFence(tx: SqlClient, f: AgenticFence): Promise<boolean> {
    return (await tx.query(`select 1 from agentic_wallet_fences where wallet_address=$1 and holder=$2 and token=$3 and lease_until>=${CLOCK}+5000 for update`,
      [f.walletAddress, f.holder, f.token])).rows.length === 1;
  }
  #currentFence(f: AgenticFence): boolean {
    const current = this.#fences.get(f.walletAddress);
    return current?.holder === f.holder && current.token === f.token && current.leaseUntil >= this.#now() + 5000;
  }
  /** TRADING-INSTANT-SPEC 5.1 (L02): hold the fence and order through ordinary journal promotion. */
  async withSafeBankrJournal<T>(row: AgenticOrder, f: AgenticFence, journal: ExecutionJournal,
    promote: (journal: ExecutionJournal) => Promise<T>): Promise<T | null> {
    if (row.walletAddress !== f.walletAddress || row.boundBlock == null) return null;
    if (this.#sql !== null) {
      if (!(journal instanceof PostgresExecutionJournal)) throw new Error("AGENTIC_JOURNAL_BACKEND");
      return this.#sql.transaction(async tx => {
        if (!await this.#lockCurrentFence(tx, f)) return null;
        const order = await tx.query(`select 1 from agentic_orders where idempotency_key=$1 and wallet_address=$2
          and outcome='open' and disposition is null and ${noMismatchSql} and bound_block=$3::jsonb for update`,
        [row.idempotencyKey, f.walletAddress, encodeJsonbParam(row.boundBlock)]);
        return order.rows.length === 0 ? null : promote(journal.usingTransaction(tx));
      });
    }
    return this.#locked(async () => {
      const current = this.#orders.get(row.idempotencyKey);
      if (!this.#currentFence(f) || current?.walletAddress !== f.walletAddress || current.outcome !== "open"
        || current.disposition != null || current.finalCheck?.ok === false
        || encodeJsonbParam(current.boundBlock) !== encodeJsonbParam(row.boundBlock)) return null;
      return promote(journal);
    });
  }
  async beginSwap(row: AgenticOrder, input: Parameters<ExecutionJournal["beginWithSpend"]>[0], sinceMs: number): ReturnType<ExecutionJournal["beginWithSpend"]>;
  async beginSwap(row: AgenticOrder, input: Parameters<ExecutionJournal["beginWithSpend"]>[0], sinceMs: number,
    fence: AgenticFence | undefined): Promise<Awaited<ReturnType<ExecutionJournal["beginWithSpend"]>> | null>;
  async beginSwap(row: AgenticOrder, input: Parameters<ExecutionJournal["beginWithSpend"]>[0], sinceMs: number,
    fence?: AgenticFence): Promise<Awaited<ReturnType<ExecutionJournal["beginWithSpend"]>> | null> {
    // TRADING-INSTANT-SPEC 6.4 (L04): the store's plane requires a fence even when the caller omits it.
    if (this.#sources.base === true && fence === undefined) throw new Error("AGENTIC_SWAP_FENCE_REQUIRED");
    if (this.#sql !== null) return this.#sql.transaction(async tx => {
      // TRADING-INSTANT-SPEC 6.4 (M03): Remove and takeover serialize with both T1 inserts.
      if (fence !== undefined && (fence.walletAddress !== row.walletAddress
        || (await tx.query("select 1 from agentic_wallets where agent_id=$1 and wallet_address=$2 and state='bound' for update",
          [row.agentId, row.walletAddress])).rows.length !== 1 || !await this.#lockCurrentFence(tx, fence))) return null;
      const result = await this.#sources.journal.beginWithSpend(input, sinceMs, tx);
      if (result.created && !await this.#insert("agentic_orders", OC, row, tx)) throw new Error("AGENTIC_ORDER_INSERT");
      return result;
    });
    return this.#locked(async () => {
      if (fence !== undefined && (fence.walletAddress !== row.walletAddress || !this.#currentFence(fence)
        || ![...this.#wallets.values()].some(w => w.agentId === row.agentId && w.walletAddress === row.walletAddress && w.state === "bound"))) return null;
      const journal = this.#sources.journal;
      if (journal.snapshotLandingResolutionTransaction === undefined || journal.restoreLandingResolutionTransaction === undefined) throw new Error("AGENTIC_MEMORY_TRANSACTION");
      const snapshot = journal.snapshotLandingResolutionTransaction([row.idempotencyKey]);
      try {
        const result = await journal.beginWithSpend(input, sinceMs);
        if (result.created) {
          if (this.#orders.has(row.idempotencyKey) || !this.#uniqueOrder(row)) throw new Error("AGENTIC_ORDER_INSERT");
          this.#orders.set(row.idempotencyKey, structuredClone(row));
        }
        return result;
      } catch (error) { journal.restoreLandingResolutionTransaction(snapshot); throw error; }
    });
  }
  /**
   * `cooldown` (CORE-SPEC 4.6, B8, Base only): the record of an actionable refusal (the T8 answer record, the T2 seal of an S6
   * executor quote, the T3 sweep) also writes, in the same transaction or locked turn, `next_write_at = dbnow + 300,000` on
   * the order's wallet row and, for a hold kind, a new hold `{ code, holdId, atMs: dbnow }`. The order CAS failing writes
   * neither; a failure of the wallet write rolls the order record back.
   */
  async patchOrder(row: AgenticOrder, patch: Partial<AgenticOrder>, cooldown?: { hold: string | null },
    rollbackDisposition?: { hash: Hex; userOpHash: Hex }): Promise<AgenticOrder | null> {
    if ("receiptHead" in patch || "boundBlock" in patch || "finalCheck" in patch) throw new Error("AGENTIC_IMMUTABLE_ORDER_EVIDENCE");
    const next = { ...row, ...patch, updatedAt: await this.now() };
    // CORE-SPEC 7.1, B2: the canonical request R is written once; 7.2 T10, T11b: an answer record never lands on a row that
    // already carries a disposition record. Both clauses are neutral for BSC rows, which never write either field.
    const once = "bankrRequest" in patch, answer = "response" in patch;
    // TRADING-INSTANT-SPEC 5.1 (D05): a safe-head swap can only commit through completeFill.
    const committing = this.#isBase && patch.outcome === "committed" && row.outcome !== "committed";
    if (this.#sql !== null) {
      const update = (tx: SqlClient): Promise<AgenticOrder | null> => this.#update("agentic_orders", OC, { ...patch, updatedAt: next.updatedAt },
        "idempotency_key=$1 and dispatch=$2 and claimant is not distinct from $3 and outcome=$4 and response is not distinct from $5"
          + (once ? " and bankr_request is null" : "") + (answer ? " and disposition is null" : "")
          + (committing ? ` and (kind<>'swap' or ${noSafeHeadSql})` : "")
          + (rollbackDisposition === undefined ? ` and ${noMismatchSql}`
            : " and disposition->>'direction'='rollback' and disposition->>'hash'=$6 and disposition->>'userOpHash'=$7"),
        [row.idempotencyKey, row.dispatch, row.claimant, row.outcome, row.response,
          ...(rollbackDisposition === undefined ? [] : [rollbackDisposition.hash, rollbackDisposition.userOpHash])], tx);
      if (cooldown === undefined) return update(this.#sql);
      return this.#sql.transaction(async tx => {
        const updated = await update(tx);
        if (updated !== null) await tx.query(`with n as materialized (select ${CLOCK} as ms)
          update agentic_wallets w set next_write_at=n.ms+${BANKR_HOLD_RETRY_MS},
            settings_hold=case when $2::text is null then w.settings_hold else jsonb_build_object('code',$2::text,'holdId',$3::text,'atMs',n.ms) end,
            version=w.version+1,updated_at=n.ms from n where w.agent_id=$1`, [row.agentId, cooldown.hold, randomUUID()]);
        return updated;
      });
    }
    return this.#locked(async () => {
      const current = this.#orders.get(row.idempotencyKey);
      if (current === undefined || current.dispatch !== row.dispatch || current.claimant !== row.claimant || current.outcome !== row.outcome || current.response !== row.response
        || once && current.bankrRequest != null || answer && current.disposition != null) return null;
      if (committing && current.kind === "swap" && (current.receiptHead != null || isFinalityCandidate(current))) return null;
      if (rollbackDisposition === undefined) {
        if (current.finalCheck?.ok === false) return null;
      } else {
        const saved = current.disposition as { direction?: unknown; hash?: unknown; userOpHash?: unknown } | null | undefined;
        if (saved?.direction !== "rollback" || saved.hash !== rollbackDisposition.hash || saved.userOpHash !== rollbackDisposition.userOpHash) return null;
      }
      const updated = { ...current, ...patch, updatedAt: next.updatedAt };
      if (!this.#uniqueOrder(updated)) return null;
      if (cooldown !== undefined) {
        const now = this.#now();
        for (const w of [...this.#wallets.values()].filter(w => w.agentId === row.agentId)) {
          this.#wallets.set(w.pairingId, { ...w, nextWriteAt: now + BANKR_HOLD_RETRY_MS, version: w.version + 1, updatedAt: now,
            ...(cooldown.hold === null ? {} : { settingsHold: { code: cooldown.hold, holdId: randomUUID(), atMs: now } }) });
        }
      }
      this.#orders.set(row.idempotencyKey, structuredClone(updated)); return structuredClone(updated);
    });
  }
  async acquireFence(W: Address, holder: string): Promise<AgenticFence | null> {
    W = agenticAddress(W);
    if (this.#sql !== null) {
      const result = await this.#sql.query<Record<string, unknown>>(`insert into agentic_wallet_fences(wallet_address,token,holder,lease_until)
        values($1,1,$2,${CLOCK}+120000) on conflict(wallet_address) do update set token=agentic_wallet_fences.token+1,holder=$2,lease_until=${CLOCK}+120000
        where agentic_wallet_fences.lease_until<${CLOCK} returning *`, [W, holder]);
      return result.rows[0] === undefined ? null : decoded(result.rows[0], FC);
    }
    return this.#locked(async () => {
      const old = this.#fences.get(W);
      if (old !== undefined && old.leaseUntil >= this.#now()) return null;
      const row = { walletAddress: W, token: String(BigInt(old?.token ?? "0") + 1n), holder, leaseUntil: this.#now() + 120_000 };
      this.#fences.set(W, row); return structuredClone(row);
    });
  }
  async renewFence(f: AgenticFence): Promise<AgenticFence | null> {
    if (this.#sql !== null) {
      const result = await this.#sql.query<Record<string, unknown>>(`update agentic_wallet_fences set lease_until=${CLOCK}+120000 where wallet_address=$1 and holder=$2 and token=$3 and lease_until>=${CLOCK} returning *`, [f.walletAddress, f.holder, f.token]);
      return result.rows[0] === undefined ? null : decoded(result.rows[0], FC);
    }
    return this.#locked(async () => {
      const row = this.#fences.get(f.walletAddress);
      if (row === undefined || row.holder !== f.holder || row.token !== f.token || row.leaseUntil < this.#now()) return null;
      row.leaseUntil = this.#now() + 120_000; return structuredClone(row);
    });
  }
  async releaseFence(f: AgenticFence): Promise<void> {
    if (this.#sql !== null) { await this.#sql.query("update agentic_wallet_fences set lease_until=0 where wallet_address=$1 and holder=$2 and token=$3", [f.walletAddress, f.holder, f.token]); return; }
    await this.#locked(async () => { const row = this.#fences.get(f.walletAddress); if (row?.holder === f.holder && row.token === f.token) row.leaseUntil = 0; });
  }
  async registerInstance(row: AgenticInstance): Promise<void> {
    if (row.railwayDeploymentId === null && (row.machineId === null || row.osBootMarker === null)) throw new Error("AGENTIC_HOST_IDENTITY");
    if (this.#sql !== null) { await this.#insert("agentic_instances", IC, row); return; }
    this.#instances.set(row.instanceId, structuredClone(row));
  }
  async getInstance(id: string): Promise<AgenticInstance | null> {
    return this.#sql === null ? structuredClone(this.#instances.get(id) ?? null) : (await this.#select<AgenticInstance>("agentic_instances", IC, "where instance_id=$1", [id]))[0] ?? null;
  }
  async heartbeat(id: string): Promise<boolean> {
    if (this.#sql !== null) return (await this.#sql.query(`update agentic_instances set heartbeat_at=${CLOCK} where instance_id=$1 and retired_at is null returning instance_id`, [id])).rows.length === 1;
    const row = this.#instances.get(id); if (row === undefined || row.retiredAt !== null) return false;
    row.heartbeatAt = this.#now(); return true;
  }
  async retire(id: string, by: "dispose" | "exit"): Promise<void> {
    if (this.#sql !== null) { await this.#sql.query(`update agentic_instances set retired_at=coalesce(retired_at,${CLOCK}),retired_by=$2 where instance_id=$1 and (retired_at is null or $2='exit')`, [id, by]); return; }
    const row = this.#instances.get(id); if (row !== undefined && (row.retiredAt === null || by === "exit")) { row.retiredAt ??= this.#now(); row.retiredBy = by; }
  }

  async walletObligations(W: Address, exempt: { orderKey?: string; decisionId?: string; operationId?: string; lendingAgentId?: string } = {}): Promise<boolean> {
    if (await this.lpWalletObligations(W) || await this.lendingWalletObligations(W, exempt.lendingAgentId)) return true;
    if ((await this.orders(W)).some(o => {
      const witness = gridArmLatestOrderState(o);
      return hasFinalityHalt(o) || witness !== null && witness !== "final" || o.idempotencyKey !== exempt.orderKey && orderOpen(o);
    })) return true;
    for (const w of (await this.wallets()).filter(w => w.walletAddress === W && w.agentId !== null)) {
      if (this.#deps === null) throw new Error("AGENTIC_STORE_SOURCES");
      if ((await this.#deps.intents.listUnsettled(W, w.agentId!)).some(i => i.decisionId !== exempt.decisionId)) return true;
      if (this.#deps.cmc.listPendingAttempts === undefined) throw new Error("AGENTIC_CMC_OBLIGATIONS_UNREADABLE");
      if ((await this.#deps.cmc.listPendingAttempts(w.agentId!, W)).some(a => a.operationId !== exempt.operationId)) return true;
    }
    return false;
  }
  /** The admission predicates shared by the connect route and the keyless Base gate. */
  async walletAdmission(W: Address, base: boolean): Promise<"" | "wallet_in_use" | "wallet_obligations" | "wallet_unsettled"> {
    if ((await this.wallets()).some(r => r.walletAddress === W && ["hiring", "bound", "ending"].includes(r.state))) return "wallet_in_use";
    if (await this.walletObligations(W)) return "wallet_obligations";
    if (base && await this.walletUnsettled(W)) return "wallet_unsettled";
    return "";
  }
  /** TRADING-INSTANT-SPEC 6.4: the wallet-wide rehire barrier has no decision exemptions. */
  async walletUnsettled(W: Address): Promise<boolean> {
    if (await this.lpWalletObligations(W) || await this.lendingWalletObligations(W)) return true;
    if (this.#sql !== null) return (await this.#sql.query(`select 1 from agentic_orders o where o.wallet_address=$1 and ${unsettledSql("o")} limit 1`, [W])).rows.length !== 0;
    return [...this.#orders.values()].some(o => o.walletAddress === W && orderUnsettled(o));
  }
  async unfinalBuys(W: Address, token: Address): Promise<boolean> {
    if (this.#sql !== null) return (await this.#sql.query(`select 1 from agentic_orders o where o.wallet_address=$1 and o.side='buy'
      and lower(o.to_token)=$2 and o.bound_block->>'head' in ('safe','latest') and (o.final_check is null or ${haltSql("o")}) limit 1`,
    [W, token.toLowerCase()])).rows.length !== 0;
    return [...this.#orders.values()].some(o => o.walletAddress === W && o.side === "buy" && o.toToken?.toLowerCase() === token.toLowerCase()
      && (o.boundBlock?.head === "safe" || o.boundBlock?.head === "latest") && (o.finalCheck == null || hasFinalityHalt(o)));
  }
  /** TRADING-INSTANT-SPEC 6.2: a verdict does not change the order's business timestamp. */
  async writeFinalCheck(row: AgenticOrder, f: AgenticFence, value: FinalCheckInput): Promise<boolean> {
    if ("ack" in value || !isFinalityCandidate(row) || row.walletAddress !== f.walletAddress) return false;
    const patch = { finalCheck: { ...value }, ...(row.outcome === "open" && !value.ok ? { holdReason: "chain-verification" } : {}) };
    if (this.#sql !== null) return this.#sql.transaction(async tx => {
      if (!await this.#lockCurrentFence(tx, f)) return false;
      return await this.#update("agentic_orders", OC, patch,
        "idempotency_key=$1 and outcome=$2 and bound_block=$3::jsonb and final_check is null and wallet_address=$4",
        [row.idempotencyKey, row.outcome, encodeJsonbParam(row.boundBlock), f.walletAddress], tx) !== null;
    });
    return this.#locked(async () => {
      const current = this.#orders.get(row.idempotencyKey);
      if (current === undefined || current.walletAddress !== f.walletAddress || current.finalCheck != null || current.outcome !== row.outcome || !this.#currentFence(f)
        || encodeJsonbParam(current.boundBlock) !== encodeJsonbParam(row.boundBlock)) return false;
      this.#orders.set(row.idempotencyKey, { ...current, ...structuredClone(patch) }); return true;
    });
  }
  async acknowledgeFinalCheck(key: string, attest: string): Promise<"acknowledged" | "AGENTIC_FINALITY_NOT_MISMATCHED" | "AGENTIC_FINALITY_ACKED"> {
    if (this.#sql !== null) {
      const result = await this.#sql.query<{ status: "acknowledged" | "AGENTIC_FINALITY_ACKED" }>(`with target as materialized (
          select idempotency_key,final_check from agentic_orders where idempotency_key=$1 and final_check->>'ok'='false' for update),
        written as (update agentic_orders o set final_check=jsonb_set(o.final_check,'{ack}',jsonb_build_object('atMs',${CLOCK},'attest',$2::text))
          from target t where o.idempotency_key=t.idempotency_key and t.final_check->'ack' is null returning o.idempotency_key)
        select 'acknowledged' as status from written union all select 'AGENTIC_FINALITY_ACKED' from target where final_check->'ack' is not null`, [key, attest]);
      return result.rows[0]?.status ?? "AGENTIC_FINALITY_NOT_MISMATCHED";
    }
    return this.#locked(async () => {
      const row = this.#orders.get(key);
      if (row?.finalCheck?.ok !== false) return "AGENTIC_FINALITY_NOT_MISMATCHED";
      if (row.finalCheck.ack != null) return "AGENTIC_FINALITY_ACKED";
      row.finalCheck = { ...row.finalCheck, ack: { atMs: this.#now(), attest } };
      return "acknowledged";
    });
  }
  async #memoryAllowed(row: AgenticOrder, f: AgenticFence, margin: number, journalRequired: boolean): Promise<boolean> {
    const now = this.#now();
    const instance = this.#instances.get(f.holder);
    const fence = this.#fences.get(f.walletAddress);
    const wallet = [...this.#wallets.values()].find(w => w.agentId === row.agentId);
    const [agent, halted, paused, journal] = await Promise.all([this.#sources.agents.getAgentById(row.agentId), this.#sources.killswitch.isHalted(),
      this.#sources.killswitch.isAgentPaused(row.agentId, row.walletAddress), journalRequired ? this.#sources.journal.get(row.idempotencyKey) : Promise.resolve(null)]);
    const deadline = row.kind === "swap" && row.side === "buy" ? wallet?.entryCutoffMs : wallet?.hireEndMs;
    return instance !== undefined && instance.service !== "execution-api" && instance.retiredAt === null && instance.heartbeatAt >= now - 30_000
      && row.walletAddress === f.walletAddress && wallet?.walletAddress === row.walletAddress
      && fence?.holder === f.holder && fence.token === f.token && fence.leaseUntil >= now + margin
      && wallet?.state === "bound" && wallet.settingsHold === null && deadline !== null && deadline !== undefined && now + 5_000 < deadline
      && (row.kind !== "swap" || row.side !== "buy" || wallet.entriesStopped === null && wallet.drainRequestedAt === null)
      && agent?.status === "armed" && agent.custodyModel === "binance-agentic" && !halted && !paused
      && (!journalRequired || journal?.state === "PENDING");
  }
  /** `bankr` (CORE-SPEC 7.1, Base only): the write-slot grant time `g` and the pre-send anchor block; a row holding R is claimable only with it. */
  async claimOrder(row: AgenticOrder, f: AgenticFence, bankr?: { grantAt: number; anchorBlock: number }): Promise<AgenticOrder | null> {
    if (this.#sql !== null) {
      const result = await this.#sql.query<Record<string, unknown>>(AGENTIC_CLAIM_SQL, [row.idempotencyKey, f.holder, f.token, row.kind, bankr?.grantAt ?? null, bankr?.anchorBlock ?? null]);
      return result.rows[0] === undefined ? null : decoded(result.rows[0], OC);
    }
    return this.#locked(async () => {
      const current = this.#orders.get(row.idempotencyKey);
      if (current === undefined || current.kind !== row.kind || current.walletAddress !== row.walletAddress || current.agentId !== row.agentId || current.decisionId !== row.decisionId) return null;
      if ([...this.#orders.values()].some(o => o.walletAddress === row.walletAddress && (hasFinalityHalt(o) || o.idempotencyKey !== row.idempotencyKey && orderOpen(o)))) return null;
      for (const w of [...this.#wallets.values()].filter(w => w.walletAddress === row.walletAddress && w.agentId !== null)) {
        if ((await this.#sources.intents.listUnsettled(row.walletAddress, w.agentId!)).some(i => i.decisionId !== row.decisionId)) return null;
      }
      // CORE-SPEC 7.1 (the AGENTIC_CLAIM_SQL clauses, predicate by predicate): a row holding R needs a grant no older than 5 s
      // and a 105 s lease; a row without R takes no grant; no row of the wallet address may carry next_write_at > now (4.6).
      const bankrRow = current?.bankrRequest != null;
      if (bankrRow !== (bankr !== undefined) || bankr !== undefined && this.#now() > bankr.grantAt + BANKR_WRITE_GRANT_EXPIRY_MS
        || [...this.#wallets.values()].some(w => w.walletAddress === row.walletAddress && w.nextWriteAt != null && w.nextWriteAt > this.#now())) return null;
      if (current?.dispatch !== "unclaimed" || current.outcome !== "open" || row.kind === "swap" && (current.quoteAt === null || current.quoteAt < this.#now() - 30_000)
        || !await this.#memoryAllowed(current, f, row.kind === "swap" ? bankrRow ? 105_000 : 35_000 : 75_000, row.kind === "swap")) return null;
      const w = [...this.#wallets.values()].find(w => w.agentId === row.agentId)!;
      const next = { ...current, dispatch: "spawned" as const, claimedAt: this.#now(), claimant: f.holder, fenceToken: f.token,
        claimDeadline: row.kind === "swap" && row.side === "buy" ? w.entryCutoffMs : w.hireEndMs, updatedAt: this.#now(), ...(bankr === undefined ? {} : { anchorBlock: bankr.anchorBlock }) };
      this.#orders.set(row.idempotencyKey, next); return structuredClone(next);
    });
  }
  async payCheck(agentId: string, f: AgenticFence, operationId?: string, orderKey?: string): Promise<boolean> {
    void operationId;
    if (this.#sql !== null) return (await this.#sql.query(AGENTIC_PAY_CHECK_SQL, [agentId, f.holder, f.token, orderKey ?? null])).rows.length === 1;
    if ([...this.#orders.values()].some(o => o.walletAddress === f.walletAddress && (hasFinalityHalt(o) || o.idempotencyKey !== orderKey && orderOpen(o)))) return false;
    for (const w of [...this.#wallets.values()].filter(w => w.walletAddress === f.walletAddress && w.agentId !== null)) {
      if ((await this.#sources.intents.listUnsettled(f.walletAddress, w.agentId!)).length !== 0) return false;
    }
    const w = [...this.#wallets.values()].find(w => w.agentId === agentId);
    if (w === undefined) return false;
    return this.#memoryAllowed({ agentId, walletAddress: f.walletAddress, kind: "x402-sign", side: null, idempotencyKey: orderKey ?? "" } as AgenticOrder, f, 30_000, false);
  }
  async createRun(row: AgenticGateRun): Promise<boolean> {
    if (this.#sql !== null) return this.#insert("agentic_gate_runs", GC, row);
    if (this.#runs.has(row.runId)) return false; this.#runs.set(row.runId, structuredClone(row)); return true;
  }

  /* ---- Owner door (OWNER-SPEC 3.2): narrow projections only; none returns a hire ciphertext, each memory twin is one turn of #locked ---- */
  /** W's agent id and state only, in the stated order: active first, then accepted_at descending, then pairing_id ascending (the public view's row when untied). */
  async ownerEntryHire(W: Address): Promise<{ agentId: string; state: AgenticWallet["state"] } | null> {
    if (this.#sql !== null) {
      const result = await this.#sql.query<{ agent_id: string; state: AgenticWallet["state"] }>(`select agent_id, state from agentic_wallets
        where wallet_address=$1 and agent_id is not null and hire_facts is not null and state in ('bound','ending','ended')
        order by state in ('bound','ending') desc, accepted_at desc nulls last, pairing_id collate "C" asc limit 1`, [W]);
      return result.rows[0] === undefined ? null : { agentId: result.rows[0].agent_id, state: result.rows[0].state };
    }
    return this.#locked(async () => {
      const active = (w: AgenticWallet): number => Number(["bound", "ending"].includes(w.state));
      const row = [...this.#wallets.values()].filter(w => w.walletAddress === W && w.agentId !== null && w.hireFacts !== null && ["bound", "ending", "ended"].includes(w.state))
        .sort((a, b) => active(b) - active(a) || (b.acceptedAt ?? 0) - (a.acceptedAt ?? 0) || (a.pairingId < b.pairingId ? -1 : a.pairingId > b.pairingId ? 1 : 0))[0];
      return row === undefined ? null : { agentId: row.agentId!, state: row.state };
    });
  }
  /** 3.2, 3.6: under W's advisory lock, revoke every unrevoked session of W, then insert; with `onlyWallets` and W outside it, nothing is written. */
  async createOwnerSession(row: Omit<AgenticOwnerSession, "createdAt" | "revokedAt">, onlyWallets?: readonly Address[]): Promise<"created" | "full"> {
    const W = row.walletAddress;
    if (this.#sql !== null) return this.#sql.transaction(async tx => {
      await tx.query("select pg_advisory_xact_lock(hashtext('agentic-owner:' || $1))", [W]);
      if (onlyWallets !== undefined && !onlyWallets.includes(W)) return "full";
      const at = Number((await tx.query<{ ms: string }>(`select ${CLOCK} as ms`)).rows[0]!.ms);
      await tx.query("update agentic_owner_sessions set revoked_at=$2 where wallet_address=$1 and revoked_at is null", [W, at]);
      if (!await this.#insert("agentic_owner_sessions", SC, { ...row, createdAt: at, revokedAt: null }, tx)) throw new Error("AGENTIC_OWNER_SESSION_INSERT");
      return "created";
    });
    return this.#locked(async () => {
      if (onlyWallets !== undefined && !onlyWallets.includes(W)) return "full";
      if (this.#ownerSessions.has(row.sessionId)) throw new Error("AGENTIC_OWNER_SESSION_INSERT");
      const at = this.#now();
      for (const s of this.#ownerSessions.values()) if (s.walletAddress === W && s.revokedAt === null) s.revokedAt = at;
      this.#ownerSessions.set(row.sessionId, { ...row, createdAt: at, revokedAt: null }); return "created";
    });
  }
  /**
   * 3.5, 3.3: one statement: the session's six fields, `dbnow` and, computed on that instant in the statement itself, `live`
   * (before `expires_at`) and `fresh` (W's own session before `key_received_at + 1,800,000`), which the caller consumes in that
   * order (authentication, then freshness; V01); and with a target the `pairing_id`, `version`, `agent_id` and `state` of W's row
   * so selected, null if none.
   */
  async authenticateOwner(sessionId: string, W: Address, target?: { hire: string } | { pairingId: string }): Promise<AgenticOwnerAuth> {
    const hire = target !== undefined && "hire" in target ? target.hire : null, pairingId = target !== undefined && "pairingId" in target ? target.pairingId : null;
    if (this.#sql !== null) {
      const r = (await this.#sql.query<Record<string, string | null> & { live: boolean; fresh: boolean }>(`with n as materialized (select ${CLOCK} as ms)
        select n.ms as dbnow, coalesce(n.ms<s.expires_at,false) as live, coalesce(s.wallet_address=$2 and n.ms<s.key_received_at+${OWNER_FRESH_MS},false) as fresh, s.session_id, s.secret_hash, s.wallet_address, s.key_received_at, s.expires_at, s.revoked_at, t.pairing_id, t.version, t.agent_id, t.state
        from n left join agentic_owner_sessions s on s.session_id=$1
        left join agentic_wallets t on t.wallet_address=$2 and ($3::text is not null and t.agent_id=$3 or $4::text is not null and t.pairing_id=$4)`, [sessionId, W, hire, pairingId])).rows[0]!;
      return { dbnow: Number(r["dbnow"]), live: r.live, fresh: r.fresh,
        session: r["session_id"] === null ? null : { sessionId: r["session_id"]!, secretHash: r["secret_hash"]!, walletAddress: r["wallet_address"] as Address,
          keyReceivedAt: Number(r["key_received_at"]), expiresAt: Number(r["expires_at"]), revokedAt: r["revoked_at"] === null ? null : Number(r["revoked_at"]) },
        target: r["pairing_id"] === null ? null : { pairingId: r["pairing_id"]!, version: Number(r["version"]), agentId: r["agent_id"] ?? null, state: r["state"] as AgenticWallet["state"] } };
    }
    return this.#locked(async () => {
      const s = this.#ownerSessions.get(sessionId), dbnow = this.#now();
      const t = hire === null && pairingId === null ? undefined : [...this.#wallets.values()].find(w => w.walletAddress === W && (hire !== null ? w.agentId === hire : w.pairingId === pairingId));
      return { dbnow, live: s !== undefined && dbnow < s.expiresAt, fresh: s !== undefined && s.walletAddress === W && dbnow < s.keyReceivedAt + OWNER_FRESH_MS,
        session: s === undefined ? null : { sessionId: s.sessionId, secretHash: s.secretHash, walletAddress: s.walletAddress, keyReceivedAt: s.keyReceivedAt, expiresAt: s.expiresAt, revokedAt: s.revokedAt },
        target: t === undefined ? null : { pairingId: t.pairingId, version: t.version, agentId: t.agentId, state: t.state } };
    });
  }
  async revokeOwnerSession(sessionId: string): Promise<void> {
    if (this.#sql !== null) { await this.#sql.query(`update agentic_owner_sessions set revoked_at=coalesce(revoked_at,${CLOCK}) where session_id=$1`, [sessionId]); return; }
    await this.#locked(async () => { const s = this.#ownerSessions.get(sessionId); if (s !== undefined) s.revokedAt ??= this.#now(); });
  }
  /**
   * 5.2, OI8: Remove, its own statement (`leaveBound` is unchanged): `bound -> ended`, `owner-removed`, the hire's ciphertext
   * null, `end_blockers` as `leaveBound` writes them, conditioned on a live and fresh session of the same wallet on the same
   * database-clock instant as the CAS. Returns only `state` and `agent_id`; null when nothing matched.
   */
  async endHireByOwner(input: { pairingId: string; version: number; sessionId: string }): Promise<{ state: AgenticWallet["state"]; agentId: string | null } | null> {
    if (this.#sql !== null) return this.#sql.transaction(async tx => {
      // TRADING-INSTANT-SPEC 6.4 (M03): take a fresh order snapshot after waiting for any in-flight T1.
      if ((await tx.query("select 1 from agentic_wallets where pairing_id=$1 and version=$2 and state='bound' and coalesce(hire_params->'settings'->>'tradeMode','') not in ('lp','lending') for update",
        [input.pairingId, input.version])).rows.length !== 1) return null;
      const result = await tx.query<{ state: AgenticWallet["state"]; agent_id: string | null }>(`with n as materialized (select ${CLOCK} as ms)
        update agentic_wallets w set state='ended',end_reason='owner-removed',session_ciphertext=null,
          end_blockers=jsonb_build_object('atMs',n.ms,'settingsHold',settings_hold is not null,
            'paused',exists(select 1 from agent_pause p where p.agent_id=w.agent_id),
            'halted',exists(select 1 from global_halt where id='global'),
            'heldObligations',(select count(*) from agentic_orders o where o.wallet_address=w.wallet_address and (o.outcome='open' or o.fill_check='pending' or ${haltSql("o")}))),
          version=version+1,updated_at=n.ms from n where pairing_id=$1 and version=$2 and state='bound'
          and exists(select 1 from agentic_owner_sessions s where s.session_id=$3 and s.wallet_address=w.wallet_address and s.revoked_at is null
            and n.ms<s.expires_at and n.ms<s.key_received_at+${OWNER_FRESH_MS}) returning w.state, w.agent_id`, [input.pairingId, input.version, input.sessionId]);
      return result.rows[0] === undefined ? null : { state: result.rows[0].state, agentId: result.rows[0].agent_id };
    });
    return this.#locked(async () => {
      const current = this.#wallets.get(input.pairingId), s = this.#ownerSessions.get(input.sessionId), now = this.#now();
      if (current === undefined || current.version !== input.version || current.state !== "bound" || ["lp", "lending"].includes(current.hireParams?.settings.tradeMode ?? "")
        || s === undefined || s.walletAddress !== current.walletAddress
        || s.revokedAt !== null || now >= s.expiresAt || now >= s.keyReceivedAt + OWNER_FRESH_MS) return null;
      const [paused, halted] = await Promise.all([this.#sources.killswitch.isAgentPaused(current.agentId!, current.walletAddress!), this.#sources.killswitch.isHalted()]);
      // patchWallet's rules hold by construction (it is not re-entered under the lock): `bound -> ended` is a listed transition,
      // no immutable hire field changes, and the ended row's ciphertext is null.
      const next: AgenticWallet = { ...current, state: "ended", endReason: "owner-removed", sessionCiphertext: null, version: current.version + 1, updatedAt: now,
        endBlockers: { atMs: now, settingsHold: current.settingsHold !== null, paused, halted,
          heldObligations: [...this.#orders.values()].filter(o => o.walletAddress === current.walletAddress && (orderOpen(o) || hasFinalityHalt(o))).length } };
      this.#wallets.set(input.pairingId, structuredClone(next)); return { state: next.state, agentId: next.agentId };
    });
  }
  /** 3.2: the kill-switch delegates, one call each on the store's own kill switch (no new dependency). */
  async agentPaused(agentId: string, W: Address): Promise<boolean> { return this.#sources.killswitch.isAgentPaused(agentId, W); }
  async agentBlocked(agentId: string, W: Address): Promise<boolean> { return this.#sources.killswitch.isBlocked(agentId, W); }
  async #rawReservePauseMode(agentId: string, W: Address): Promise<boolean> {
    // Owner actions use only a mode predicate. They never load a hire row or its ciphertext.
    return this.#sql === null
      ? [...this.#wallets.values()].some(w => w.agentId === agentId && w.walletAddress === W && ["lp", "lending"].includes(w.hireParams?.settings.tradeMode ?? ""))
      : (await this.#sql.query(`select 1 from agentic_wallets where agent_id=$1 and wallet_address=$2
          and hire_params->'settings'->>'tradeMode' in ('lp','lending') limit 1`, [agentId, W])).rows.length !== 0;
  }
  async pauseAgent(agentId: string, W: Address): Promise<void> {
    if (!await this.#rawReservePauseMode(agentId, W)) {
      await this.#sources.killswitch.pauseAgent(agentId, W);
      return;
    }
    // The raw reserve dispatch row and the owner Pause commit in a definite order.
    // A claim already committed can still record its response.
    if (this.#sql === null) {
      await this.#locked(() => this.#sources.killswitch.pauseAgent(agentId, W));
      return;
    }
    await this.#sql.transaction(async tx => {
      await AgenticStore.#gridLock(tx, W);
      await writeLpPause(tx, agentId, W);
    });
  }
  async unpauseAgent(agentId: string, W: Address): Promise<void> {
    if (!await this.#rawReservePauseMode(agentId, W)) {
      await this.#sources.killswitch.unpauseAgent(agentId, W);
      return;
    }
    if (this.#sql === null) {
      await this.#locked(() => this.#sources.killswitch.unpauseAgent(agentId, W));
      return;
    }
    await this.#sql.transaction(async tx => {
      await AgenticStore.#gridLock(tx, W);
      await tx.query("delete from agent_pause where agent_id=$1 and owner_address=$2", [agentId, W]);
    });
  }
  async halted(): Promise<boolean> { return this.#sources.killswitch.isHalted(); }
  /**
   * CORE-SPEC 8.1: one grant of the global Bankr write queue, or null while the last grant is younger than the spacing.
   * PostgreSQL: one statement on the database clock, read once, so every process of the plane shares the one row; memory:
   * the same rule in one locked turn. The grant time is what the claim later compares (7.1). Placed after `createRun`,
   * outside the pinned pre-DCA method slice (`test/agentic.dca.store.test.ts` PIN2).
   */
  async grantBankrWriteSlot(): Promise<number | null> {
    if (this.#sql !== null) {
      const result = await this.#sql.query<{ last_at: string }>(BANKR_WRITE_SLOT_SQL);
      return result.rows[0] === undefined ? null : Number(result.rows[0].last_at);
    }
    return this.#locked(async () => {
      const now = this.#now();
      if (this.#writeSlotAt !== null && this.#writeSlotAt > now - BANKR_WRITE_SPACING_MS) return null;
      this.#writeSlotAt = now; return now;
    });
  }
  /**
   * CORE-SPEC 4.6: the one retest write of a Base hold, a CAS on its `holdId` (replacing the BSC reread-then-clear): `clear`
   * sets `settings_hold` null (a passed or write-tested retest), otherwise re-arms its `atMs` to the database clock (a failed
   * read-tested retest). A hold written meanwhile has another `holdId` and is never touched. Null when nothing matched.
   */
  async retestBankrHold(pairingId: string, holdId: string, clear: boolean): Promise<AgenticWallet | null> {
    if (this.#sql !== null) {
      const result = await this.#sql.query<Record<string, unknown>>(`with n as materialized (select ${CLOCK} as ms)
        update agentic_wallets w set settings_hold=case when $3::boolean then null else jsonb_set(w.settings_hold,'{atMs}',to_jsonb(n.ms)) end,
          version=w.version+1,updated_at=n.ms from n where w.pairing_id=$1 and w.settings_hold->>'holdId'=$2 returning w.*`, [pairingId, holdId, clear]);
      return result.rows[0] === undefined ? null : decoded(result.rows[0], WC);
    }
    return this.#locked(async () => {
      const current = this.#wallets.get(pairingId), now = this.#now();
      if (current?.settingsHold?.holdId !== holdId) return null;
      const next: AgenticWallet = { ...current, settingsHold: clear ? null : { ...current.settingsHold, atMs: now }, version: current.version + 1, updatedAt: now };
      this.#wallets.set(pairingId, structuredClone(next)); return structuredClone(next);
    });
  }
  /**
   * CORE-SPEC 7.2 commit order step (1) and 7.4 disposition record: ONE CAS on the still-open order as read (dispatch,
   * claimant, response) that reserves the binding `(tx_hash = H, user_op_hash = h_W)`, each empty or already equal, and,
   * for `dispose`, writes the disposition record once (`disposition is null`); a rollback record carries no binding.
   * `op-already-bound` when another order holds that operation (the unique index of 9.5, or its memory twin), so the caller
   * can hold with that code (6.3 rule 10); null when the CAS lost. Placed after `createRun`, outside the PIN2 slice.
   */
  async reserveBankrBinding(row: AgenticOrder, binding: { txHash: Hex; userOpHash: Hex } | null, disposition?: unknown,
    proof?: { block?: BoundBlock; gridArmLatest?: GridArmLatestWitness; fence: AgenticFence }): Promise<AgenticOrder | "op-already-bound" | null> {
    if (binding === null && disposition === undefined) throw new Error("AGENTIC_BINDING_EMPTY");
    const at = await this.now();
    const ordinary = disposition === undefined;
    const block = ordinary ? proof?.block : undefined;
    const latest = proof?.gridArmLatest;
    const fence = proof?.fence;
    if (proof !== undefined && fence == null) return null;
    // GRID-OPEN-LATEST-SPEC: only the Grid half swap may bind from a latest witness. It is stored with the fill.
    const eligibleLatest = (o: AgenticOrder) => isGridArmSwap(o) && o.receiptHead == null && o.boundBlock == null
      && o.dispatch === "spawned" && o.response === "accepted" && o.returnedOrderId?.toLowerCase() === binding?.txHash
      && (o.holdReason === null || o.holdReason === "receipt-missing");
    if (latest !== undefined && (!this.#isBase || !ordinary || block !== undefined || binding === null || !eligibleLatest(row)
      || latest.state !== "pending" || latest.scope !== undefined || latest.txHash !== binding.txHash
      || gridArmLatestWitness({ gridArmLatest: latest }) === null)) return null;
    // D05: ordinary Base bindings need a current wallet fence and a receipt block tuple.
    if (this.#isBase && ordinary && (fence === undefined || block === undefined && latest === undefined)) return null;
    if (block !== undefined && (binding === null || (block.head !== "safe" && block.head !== "finalized" && !(block.head === "latest" && row.receiptHead === "latest"))
      || !/^\d{1,78}$/u.test(block.number) || !/^\d{1,78}$/u.test(block.opNonce) || !/^0x[0-9a-f]{64}$/u.test(block.hash))) return null;
    const patch: Partial<AgenticOrder> = { ...(binding ?? {}), ...(ordinary ? {} : { disposition }),
      ...(block === undefined ? {} : { boundBlock: block }), updatedAt: at };
    if (this.#sql !== null) {
      try {
        const bind = (tx: SqlClient) => this.#update<AgenticOrder>("agentic_orders", OC, patch,
          "idempotency_key=$1 and dispatch=$2 and claimant is not distinct from $3 and outcome='open' and response is not distinct from $4 and wallet_address=$5 and disposition is null"
          + (binding === null ? "" : " and (tx_hash is null or tx_hash=$6) and (user_op_hash is null or user_op_hash=$7)")
          + (ordinary ? ` and ${noMismatchSql}` : "") + (block === undefined ? "" : " and (bound_block is null or bound_block=$8::jsonb)")
          + (block?.head === "latest" ? " and receipt_head='latest'" : "")
          + (latest === undefined ? "" : " and receipt_head is null and bound_block is null and lower(returned_order_id)=$6"
            + " and (hold_reason is null or hold_reason='receipt-missing') and kind='swap' and side='buy' and decision_id=$8 and agent_id=$9"),
        [row.idempotencyKey, row.dispatch, row.claimant, row.response, row.walletAddress, ...(binding === null ? [] : [binding.txHash, binding.userOpHash]),
          ...(block === undefined ? [] : [encodeJsonbParam(block)]), ...(latest === undefined ? [] : [row.decisionId, row.agentId])], tx);
        if (fence === undefined) return await bind(this.#sql);
        return await this.#sql.transaction(async tx => fence.walletAddress === row.walletAddress
          && await this.#lockCurrentFence(tx, fence) ? bind(tx) : null);
      } catch (error) { if (AgenticStore.#duplicate(error)) return "op-already-bound"; throw error; }
    }
    return this.#locked(async () => {
      const current = this.#orders.get(row.idempotencyKey);
      if (current === undefined || current.walletAddress !== row.walletAddress || current.dispatch !== row.dispatch || current.claimant !== row.claimant || current.outcome !== "open" || current.response !== row.response
        || binding !== null && (current.txHash !== null && current.txHash !== binding.txHash || current.userOpHash != null && current.userOpHash !== binding.userOpHash)
        || current.disposition != null || ordinary && current.finalCheck?.ok === false
        || block?.head === "latest" && current.receiptHead !== "latest"
        || block !== undefined && current.boundBlock != null && encodeJsonbParam(current.boundBlock) !== encodeJsonbParam(block)
        || latest !== undefined && (!eligibleLatest(current) || current.decisionId !== row.decisionId || current.agentId !== row.agentId)
        || fence !== undefined && (fence.walletAddress !== row.walletAddress || !this.#currentFence(fence))) return null;
      if (binding !== null && [...this.#orders.values()].some(o => o.idempotencyKey !== row.idempotencyKey && o.userOpHash === binding.userOpHash)) return "op-already-bound";
      const updated = { ...current, ...patch };
      this.#orders.set(row.idempotencyKey, structuredClone(updated)); return structuredClone(updated);
    });
  }
  async getRun(id: string): Promise<AgenticGateRun | null> {
    return this.#sql === null ? structuredClone(this.#runs.get(id) ?? null) : (await this.#select<AgenticGateRun>("agentic_gate_runs", GC, "where run_id=$1", [id]))[0] ?? null;
  }
  async consumeRun(id: string, kind: "dispatch" | "cmc"): Promise<boolean> {
    const field = kind === "dispatch" ? "dispatches" : "cmc_payments";
    const maximum = kind === "dispatch" ? "max_dispatches" : "max_cmc_payments";
    if (this.#sql !== null) return (await this.#sql.query(`update agentic_gate_runs set ${field}=${field}+1 where run_id=$1 and closed_at is null and ${CLOCK}<deadline_ms and ${field}<${maximum} returning run_id`, [id])).rows.length === 1;
    return this.#locked(async () => { const row = this.#runs.get(id);
      if (row === undefined || row.closedAt !== null || this.#now() >= row.deadlineMs) return false;
      if (kind === "dispatch") { if (row.dispatches >= row.maxDispatches) return false; row.dispatches += 1; }
      else { if (row.cmcPayments >= row.maxCmcPayments) return false; row.cmcPayments += 1; }
      return true; });
  }
  async bindRunOperation(id: string, operationId: string): Promise<void> {
    if (this.#sql !== null) { await this.#sql.query("update agentic_gate_runs set cmc_operation_ids=cmc_operation_ids || to_jsonb($2::text) where run_id=$1 and not (cmc_operation_ids @> to_jsonb($2::text))", [id, operationId]); return; }
    const row = this.#runs.get(id); if (row !== undefined && !row.cmcOperationIds.includes(operationId)) row.cmcOperationIds = [...row.cmcOperationIds, operationId];
  }
  async closeRun(id: string): Promise<void> {
    if (this.#sql !== null) { await this.#sql.query(`update agentic_gate_runs set closed_at=coalesce(closed_at,${CLOCK}) where run_id=$1`, [id]); return; }
    const row = this.#runs.get(id); if (row !== undefined) row.closedAt ??= this.#now();
  }
  async leaveBound(row: AgenticWallet, reason: "owner-signed-out" | "term-ended" | "stop-loss"): Promise<AgenticWallet | null> {
    if (reason === "owner-signed-out" && row.hireParams?.settings.tradeMode === "lending") return this.patchWallet(row, { state: "ending", endReason: reason });
    if (this.#sql !== null) {
      const result = await this.#sql.query<Record<string, unknown>>(`with n as materialized (select ${CLOCK} as ms)
        update agentic_wallets w set state=$3,end_reason=case when $3='ended' then 'owner-signed-out' when $4='stop-loss' then 'stop-loss' else end_reason end,
          session_ciphertext=case when $3='ended' then null else session_ciphertext end,
          end_blockers=jsonb_build_object('atMs',n.ms,'settingsHold',settings_hold is not null,
            'paused',exists(select 1 from agent_pause p where p.agent_id=w.agent_id),
            'halted',exists(select 1 from global_halt where id='global'),
            'heldObligations',(select count(*) from agentic_orders o where o.wallet_address=w.wallet_address and (o.outcome='open' or o.fill_check='pending' or ${haltSql("o")}))),
          version=version+1,updated_at=n.ms from n where pairing_id=$1 and version=$2 and state='bound' returning w.*`,
      [row.pairingId, row.version, reason === "owner-signed-out" ? "ended" : "ending", reason]);
      return result.rows[0] === undefined ? null : decoded(result.rows[0], WC);
    }
    const [paused, halted] = await Promise.all([this.#sources.killswitch.isAgentPaused(row.agentId!, row.walletAddress!), this.#sources.killswitch.isHalted()]);
    return this.patchWallet(row, { state: reason === "owner-signed-out" ? "ended" : "ending",
      ...(reason === "owner-signed-out" ? { endReason: reason, sessionCiphertext: null } : {}),
      ...(reason === "stop-loss" ? { endReason: "stop-loss" as const } : {}),
      endBlockers: { atMs: this.#now(), settingsHold: row.settingsHold !== null, paused, halted,
        heldObligations: (await this.orders(row.walletAddress!)).filter(o => orderOpen(o) || hasFinalityHalt(o)).length } });
  }
  /** `binding` (CORE-SPEC 7.2 commit order step 3, Base only): the CAS also requires the reserved `tx_hash = H` and `user_op_hash = h_W`. */
  async completeFill(row: AgenticOrder, evidence: unknown, out: bigint, txHash: Hex | null = row.txHash,
    binding?: { userOpHash: Hex; disposition?: { hash: Hex; userOpHash: Hex; direction: "commit" } }): Promise<AgenticOrder | null> {
    const breached = row.minOutAtomic !== null && out < BigInt(row.minOutAtomic);
    const at = await this.now();
    const patch: Partial<AgenticOrder> = { outcome: "committed", txHash, evidence, fillCheck: row.side === "buy" && breached ? "breached" : "ok", holdReason: null, updatedAt: at };
    const disposition = binding?.disposition;
    if (disposition !== undefined && (disposition.hash !== txHash || disposition.userOpHash !== binding?.userOpHash)) return null;
    if (this.#sql !== null) return this.#sql.transaction(async tx => {
      const result = await this.#update<AgenticOrder>("agentic_orders", OC, patch,
        "idempotency_key=$1 and dispatch=$2 and claimant is not distinct from $3 and outcome=$4"
        + (binding === undefined ? "" : " and tx_hash=$5 and user_op_hash=$6")
        + (disposition === undefined ? ` and disposition is null and ${noMismatchSql}`
          + (this.#isBase ? ` and (${noSafeHeadSql}${binding === undefined ? "" : " or bound_block is not null"})` : "")
          : " and disposition->>'direction'='commit' and disposition->>'hash'=$5 and disposition->>'userOpHash'=$6"),
        [row.idempotencyKey, row.dispatch, row.claimant, row.outcome, ...(binding === undefined ? [] : [txHash, binding.userOpHash])], tx);
      if (result !== null && breached && row.side === "buy") await tx.query("update agentic_wallets set entries_stopped=$2::jsonb,version=version+1,updated_at=$3 where agent_id=$1",
        [row.agentId, encodeJsonbParam({ reason: "fill-below-minimum", out: out.toString(), min: row.minOutAtomic, atMs: at }), at]);
      return result;
    });
    return this.#locked(async () => {
      const current = this.#orders.get(row.idempotencyKey);
      if (current === undefined || current.dispatch !== row.dispatch || current.claimant !== row.claimant || current.outcome !== row.outcome || !this.#uniqueOrder({ ...current, ...patch })
        || binding !== undefined && (current.txHash !== txHash || current.userOpHash !== binding.userOpHash)) return null;
      if (disposition === undefined) {
        if (current.disposition != null || current.finalCheck?.ok === false) return null;
        if (this.#isBase && (current.receiptHead != null || isFinalityCandidate(current)) && (current.boundBlock == null || binding === undefined)) return null;
      } else {
        const saved = current.disposition as Partial<typeof disposition> | null | undefined;
        if (saved?.direction !== disposition.direction || saved.hash !== disposition.hash || saved.userOpHash !== disposition.userOpHash) return null;
      }
      const result = { ...current, ...patch };
      this.#orders.set(row.idempotencyKey, result);
      if (breached && row.side === "buy") {
        const w = [...this.#wallets.values()].find(w => w.agentId === row.agentId);
        if (w !== undefined) { w.entriesStopped = { reason: "fill-below-minimum", out: out.toString(), min: row.minOutAtomic!, atMs: at }; w.version += 1; w.updatedAt = at; }
      }
      return structuredClone(result);
    });
  }

  /* ---- Agentic DCA (AGENTIC-DCA-SPEC 3.3): rounds and orders, every write a row_version CAS under the wallet fence ---- */
  readonly #dcaRounds = new Map<string, AgenticDcaRound>();
  readonly #dcaOrders = new Map<string, AgenticDcaOrder>();
  static #duplicate(error: unknown): boolean { return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "23505"; }
  readonly #dcaMarks = new Map<string, { num: bigint; den: bigint; atMs: number }>();
  async putDcaMark(agentId: string, mark: { num: bigint; den: bigint; atMs: number }): Promise<void> {
    if (mark.den <= 0n) throw new Error("AGENTIC_DCA_MARK_DENOMINATOR");
    if (this.#sql === null) { await this.#locked(async () => { this.#dcaMarks.set(agentId, { ...mark }); }); return; }
    await this.#sql.query(`insert into agentic_dca_marks (agent_id,mid_num,mid_den,at_ms) values ($1,$2,$3,$4)
      on conflict (agent_id) do update set mid_num=excluded.mid_num,mid_den=excluded.mid_den,at_ms=excluded.at_ms`, [agentId, String(mark.num), String(mark.den), mark.atMs]);
  }
  async dcaMark(agentId: string) {
    if (this.#sql === null) return structuredClone(this.#dcaMarks.get(agentId) ?? null);
    const row = (await this.#sql.query<{ mid_num: string; mid_den: string; at_ms: string }>("select mid_num,mid_den,at_ms from agentic_dca_marks where agent_id=$1", [agentId])).rows[0];
    return row ? { num: BigInt(row.mid_num), den: BigInt(row.mid_den), atMs: Number(row.at_ms) } : null;
  }
  /* ---- Base Smart Portfolio (PORTFOLIO-SPEC 12): the recorded shortfalls of 4.1 and the mark of 10.2 ---- */
  readonly #portfolioOut = new Map<string, { outLane: bigint; atMs: number }>();
  readonly #portfolioMarks = new Map<string, { mark: unknown; atMs: number }>();
  /** 4.1: every recorded shortfall of the agent, lowercase token to lane units. */
  async portfolioOut(agentId: string): Promise<ReadonlyMap<string, bigint>> {
    if (this.#sql === null) return new Map([...this.#portfolioOut].filter(([key]) => key.startsWith(`${agentId}|`)).map(([key, row]) => [key.slice(agentId.length + 1), row.outLane]));
    const rows = await this.#sql.query<{ token: string; out_lane: string }>("select token,out_lane from agentic_portfolio_out where agent_id=$1", [agentId]);
    return new Map(rows.rows.map(row => [row.token, BigInt(row.out_lane)]));
  }
  /** 12: one upsert that keeps the greater value (`out` never falls); true when the row now holds at least `outLane`. */
  async raiseOut(agentId: string, token: Address, outLane: bigint): Promise<boolean> {
    if (outLane < 0n) throw new Error("AGENTIC_PORTFOLIO_OUT_NEGATIVE");
    const key = token.toLowerCase(), at = await this.now();
    if (this.#sql === null) return this.#locked(async () => {
      const row = this.#portfolioOut.get(`${agentId}|${key}`);
      if (row === undefined || row.outLane < outLane) this.#portfolioOut.set(`${agentId}|${key}`, { outLane, atMs: at });
      return true;
    });
    const result = await this.#sql.query<{ out_lane: string }>(`insert into agentic_portfolio_out (agent_id,token,out_lane,at_ms) values ($1,$2,$3,$4)
      on conflict (agent_id,token) do update set out_lane=greatest(agentic_portfolio_out.out_lane,excluded.out_lane),at_ms=excluded.at_ms returning out_lane`, [agentId, key, outLane.toString(), at]);
    return result.rows[0] !== undefined && BigInt(result.rows[0].out_lane) >= outLane;
  }
  /** 10.2: the stored mark as written (decimal strings, lowercase addresses) and its valuation time; the reader parses it. */
  async portfolioMark(agentId: string): Promise<{ mark: unknown; atMs: number } | null> {
    if (this.#sql === null) return structuredClone(this.#portfolioMarks.get(agentId) ?? null);
    const row = (await this.#sql.query<{ mark: unknown; at_ms: string }>("select mark,at_ms from agentic_portfolio_marks where agent_id=$1", [agentId])).rows[0];
    return row === undefined ? null : { mark: row.mark, atMs: Number(row.at_ms) };
  }
  async putPortfolioMark(agentId: string, mark: unknown, atMs: number): Promise<void> {
    if (this.#sql === null) { await this.#locked(async () => { this.#portfolioMarks.set(agentId, structuredClone({ mark, atMs })); }); return; }
    await this.#sql.query(`insert into agentic_portfolio_marks (agent_id,mark,at_ms) values ($1,$2::jsonb,$3)
      on conflict (agent_id) do update set mark=excluded.mark,at_ms=excluded.at_ms`, [agentId, JSON.stringify(mark), atMs]);
  }
  #dcaTxTaken(wallet: Address, hash: string | null | undefined, exceptKey: string): boolean {
    return hash != null && [...this.#dcaOrders.values()].some(o => o.walletAddress === wallet && o.txHash === hash && o.orderKey !== exceptKey);
  }
  async dcaRounds(agentId: string): Promise<AgenticDcaRound[]> {
    return this.#sql === null ? structuredClone([...this.#dcaRounds.values()].filter(r => r.agentId === agentId).sort((a, b) => a.roundNo - b.roundNo))
      : this.#select<AgenticDcaRound>("agentic_dca_rounds", RC, "where agent_id=$1 order by round_no", [agentId]);
  }
  async dcaOrders(agentId: string, roundNo?: number): Promise<AgenticDcaOrder[]> {
    const rows = this.#sql === null ? structuredClone([...this.#dcaOrders.values()].filter(o => o.agentId === agentId && (roundNo === undefined || o.roundNo === roundNo)))
      : await this.#select<AgenticDcaOrder>("agentic_dca_orders", DC, roundNo === undefined ? "where agent_id=$1" : "where agent_id=$1 and round_no=$2", roundNo === undefined ? [agentId] : [agentId, roundNo]);
    return rows.sort((a, b) => a.createdAt - b.createdAt || a.orderKey.localeCompare(b.orderKey));
  }
  async getDcaOrder(key: string): Promise<AgenticDcaOrder | null> {
    return this.#sql === null ? structuredClone(this.#dcaOrders.get(key) ?? null) : (await this.#select<AgenticDcaOrder>("agentic_dca_orders", DC, "where order_key=$1", [key]))[0] ?? null;
  }
  async insertDcaRound(row: AgenticDcaRound): Promise<boolean> {
    if (this.#sql !== null) return this.#insert("agentic_dca_rounds", RC, row);
    return this.#locked(async () => {
      const open = (r: AgenticDcaRound): boolean => !["settled", "stopped", "ended", "interrupted"].includes(r.phase);
      if (this.#dcaRounds.has(`${row.agentId}:${row.roundNo}`) || open(row) && [...this.#dcaRounds.values()].some(r => r.agentId === row.agentId && open(r))) return false;
      this.#dcaRounds.set(`${row.agentId}:${row.roundNo}`, structuredClone(row)); return true;
    });
  }
  async patchDcaRound(row: AgenticDcaRound, patch: Partial<AgenticDcaRound>): Promise<AgenticDcaRound | null> {
    const at = await this.now(), next = { ...patch, rowVersion: row.rowVersion + 1, updatedAt: at };
    if (this.#sql !== null) {
      try { return await this.#update<AgenticDcaRound>("agentic_dca_rounds", RC, next, "agent_id=$1 and round_no=$2 and row_version=$3", [row.agentId, row.roundNo, row.rowVersion]); }
      catch (error) { if (AgenticStore.#duplicate(error)) return null; throw error; }
    }
    return this.#locked(async () => {
      const current = this.#dcaRounds.get(`${row.agentId}:${row.roundNo}`);
      if (current === undefined || current.rowVersion !== row.rowVersion) return null;
      const updated = { ...current, ...next };
      this.#dcaRounds.set(`${row.agentId}:${row.roundNo}`, structuredClone(updated)); return structuredClone(updated);
    });
  }
  async patchDcaOrder(row: AgenticDcaOrder, patch: Partial<AgenticDcaOrder>): Promise<AgenticDcaOrder | null> {
    const at = await this.now(), next = { ...patch, rowVersion: row.rowVersion + 1, updatedAt: at };
    if (this.#sql !== null) {
      try { return await this.#update<AgenticDcaOrder>("agentic_dca_orders", DC, next, "order_key=$1 and row_version=$2", [row.orderKey, row.rowVersion]); }
      catch (error) { if (AgenticStore.#duplicate(error)) return null; throw error; }
    }
    return this.#locked(async () => {
      const current = this.#dcaOrders.get(row.orderKey);
      if (current === undefined || current.rowVersion !== row.rowVersion) return null;
      const updated = { ...current, ...next };
      if ([...this.#dcaOrders.values()].some(o => o.orderKey !== row.orderKey && updated.strategyId !== null && o.walletAddress === updated.walletAddress && o.strategyId === updated.strategyId)
        || this.#dcaTxTaken(updated.walletAddress, updated.txHash, row.orderKey)) return null;
      this.#dcaOrders.set(row.orderKey, structuredClone(updated)); return structuredClone(updated);
    });
  }
  /** A level recorded as `skipped` or `below-range`: no dispatch row, nothing sent. */
  async insertDcaOrder(row: AgenticDcaOrder): Promise<boolean> {
    if (this.#sql !== null) return this.#insert("agentic_dca_orders", DC, row);
    return this.#locked(async () => { if (this.#dcaOrders.has(row.orderKey) || this.#dcaTxTaken(row.walletAddress, row.txHash, row.orderKey)) return false; this.#dcaOrders.set(row.orderKey, structuredClone(row)); return true; });
  }
  /** R3.5 booking: the order `filled` with its own swap's flows and the round ledger in ONE transaction; one DCA order per transaction hash (the unique index). */
  async bookDcaFill(input: { order: AgenticDcaOrder; orderPatch: Partial<AgenticDcaOrder>; round: AgenticDcaRound; roundPatch: Partial<AgenticDcaRound>;
    entriesStopped: NonNullable<AgenticWallet["entriesStopped"]> | null }): Promise<AgenticDcaOrder | null> {
    const { order, round } = input, at = await this.now();
    const orderNext = { ...input.orderPatch, rowVersion: order.rowVersion + 1, updatedAt: at }, roundNext = { ...input.roundPatch, rowVersion: round.rowVersion + 1, updatedAt: at };
    const hash = input.orderPatch.txHash ?? null;
    if (this.#sql !== null) {
      try {
        return await this.#sql.transaction(async tx => {
          const booked = await this.#update<AgenticDcaOrder>("agentic_dca_orders", DC, orderNext, "order_key=$1 and row_version=$2", [order.orderKey, order.rowVersion], tx);
          if (booked === null) throw new Error("AGENTIC_DCA_BOOK_CONFLICT");
          if (await this.#update<AgenticDcaRound>("agentic_dca_rounds", RC, roundNext, "agent_id=$1 and round_no=$2 and row_version=$3", [round.agentId, round.roundNo, round.rowVersion], tx) === null) throw new Error("AGENTIC_DCA_BOOK_CONFLICT");
          if (input.entriesStopped !== null) await tx.query("update agentic_wallets set entries_stopped=$2::jsonb,version=version+1,updated_at=$3 where agent_id=$1",
            [order.agentId, encodeJsonbParam(input.entriesStopped), at]);
          return booked;
        });
      } catch (error) { if (AgenticStore.#duplicate(error) || error instanceof Error && ["AGENTIC_DCA_BOOK_CONFLICT"].includes(error.message)) return null; throw error; }
    }
    return this.#locked(async () => {
      const currentOrder = this.#dcaOrders.get(order.orderKey), currentRound = this.#dcaRounds.get(`${round.agentId}:${round.roundNo}`);
      if (currentOrder === undefined || currentRound === undefined || currentOrder.rowVersion !== order.rowVersion || currentRound.rowVersion !== round.rowVersion
        || hash !== null && this.#dcaTxTaken(input.orderPatch.walletAddress ?? currentOrder.walletAddress, hash, order.orderKey)) return null;
      const updated = { ...currentOrder, ...orderNext };
      this.#dcaOrders.set(order.orderKey, structuredClone(updated)); this.#dcaRounds.set(`${round.agentId}:${round.roundNo}`, structuredClone({ ...currentRound, ...roundNext }));
      if (input.entriesStopped !== null) {
        const w = [...this.#wallets.values()].find(w => w.agentId === order.agentId);
        if (w !== undefined) { w.entriesStopped = structuredClone(input.entriesStopped); w.version += 1; w.updatedAt = at; }
      }
      return structuredClone(updated);
    });
  }

  /* ---- Agentic meme paper (AGENTIC-MEME-STOCKS-SPEC 8.2): the lane is the only writer, except `meme-close` setting close_requested_at; every update a version CAS ---- */
  readonly #memePaper = new Map<string, AgenticMemePaper>();
  readonly #memeLog = new Map<string, AgenticMemeLog>();
  async paperList(agentId: string): Promise<AgenticMemePaper[]> {
    const rows = this.#sql === null ? structuredClone([...this.#memePaper.values()].filter(r => r.agentId === agentId))
      : await this.#select<AgenticMemePaper>("agentic_meme_paper", MC, "where agent_id=$1", [agentId]);
    return rows.sort((a, b) => a.openedAt - b.openedAt || a.positionId.localeCompare(b.positionId));
  }
  async paperOpen(agentId: string): Promise<AgenticMemePaper[]> { return (await this.paperList(agentId)).filter(r => r.status === "open"); }
  /** False on a duplicate id or a second open row of the same agent and token. */
  async insertPaper(row: AgenticMemePaper): Promise<boolean> {
    if (this.#sql !== null) return this.#insert("agentic_meme_paper", MC, row);
    return this.#locked(async () => {
      if (this.#memePaper.has(row.positionId) || row.status === "open" && [...this.#memePaper.values()].some(r => r.agentId === row.agentId && r.token === row.token && r.status === "open")) return false;
      this.#memePaper.set(row.positionId, structuredClone(row)); return true;
    });
  }
  async patchPaper(row: AgenticMemePaper, patch: Partial<AgenticMemePaper>): Promise<AgenticMemePaper | null> {
    const next = { ...patch, version: row.version + 1 };
    if (this.#sql !== null) return this.#update<AgenticMemePaper>("agentic_meme_paper", MC, next, "position_id=$1 and version=$2", [row.positionId, row.version]);
    return this.#locked(async () => {
      const current = this.#memePaper.get(row.positionId);
      if (current === undefined || current.version !== row.version) return null;
      const updated = { ...current, ...next };
      this.#memePaper.set(row.positionId, structuredClone(updated)); return structuredClone(updated);
    });
  }
  /** A duplicate id is a no-op (false). */
  async insertMemeLog(row: AgenticMemeLog): Promise<boolean> {
    if (this.#sql !== null) return this.#insert("agentic_meme_log", LC, row);
    return this.#locked(async () => { if (this.#memeLog.has(row.id)) return false; this.#memeLog.set(row.id, structuredClone(row)); return true; });
  }
  /** One agent's rows (`agentId` null: every row, the global `market` rows included) with `sinceMs <= at_ms <= untilMs`, oldest first. */
  async memeLog(agentId: string | null, sinceMs: number, untilMs: number): Promise<AgenticMemeLog[]> {
    const rows = this.#sql === null ? structuredClone([...this.#memeLog.values()].filter(r => (agentId === null || r.agentId === agentId) && r.atMs >= sinceMs && r.atMs <= untilMs))
      : await this.#select<AgenticMemeLog>("agentic_meme_log", LC, agentId === null ? "where at_ms>=$1 and at_ms<=$2" : "where agent_id=$3 and at_ms>=$1 and at_ms<=$2",
        agentId === null ? [sinceMs, untilMs] : [sinceMs, untilMs, agentId]);
    return rows.sort((a, b) => a.atMs - b.atMs || a.id.localeCompare(b.id));
  }

  /* ---- Agentic Earn (AGENTIC-EARN-SPEC 3.12, 36): one claim CAS for an earn row, outside the PIN2 slices; the memory twin mirrors EARN_CLAIM_SQL predicate by predicate ---- */
  async claimEarnOrder(row: AgenticOrder, f: AgenticFence): Promise<AgenticOrder | null> {
    if (row.kind !== "earn-deposit" && row.kind !== "earn-redeem") return null;
    if (this.#sql !== null) {
      const result = await this.#sql.query<Record<string, unknown>>(EARN_CLAIM_SQL, [row.idempotencyKey, f.holder, f.token, row.kind]);
      return result.rows[0] === undefined ? null : decoded(result.rows[0], OC);
    }
    return this.#locked(async () => {
      const current = this.#orders.get(row.idempotencyKey), now = this.#now();
      if (current === undefined || current.kind !== row.kind || current.dispatch !== "unclaimed" || current.outcome !== "open" || current.createdAt < now - 60_000) return null;
      const instance = this.#instances.get(f.holder), fence = this.#fences.get(current.walletAddress);
      const wallet = [...this.#wallets.values()].find(w => w.agentId === current.agentId && w.walletAddress === current.walletAddress);
      const deposit = current.kind === "earn-deposit";
      const [agent, halted, paused] = await Promise.all([this.#sources.agents.getAgentById(current.agentId), this.#sources.killswitch.isHalted(),
        this.#sources.killswitch.isAgentPaused(current.agentId, current.walletAddress)]);
      const signInMax = wallet?.hireFacts?.signInMaxTimeMs;
      if (instance === undefined || !["trade-worker", "agentic-gate"].includes(instance.service) || instance.retiredAt !== null || instance.heartbeatAt < now - 30_000
        || fence === undefined || fence.holder !== f.holder || fence.token !== f.token || fence.leaseUntil < now + 75_000
        || wallet === undefined || wallet.hireFacts?.earn === undefined || wallet.sessionCiphertext === null || signInMax === undefined
        || (deposit ? !(wallet.state === "bound" && wallet.settingsHold === null && wallet.entriesStopped === null && wallet.drainRequestedAt === null && wallet.hireEndMs !== null && now + 5_000 < wallet.hireEndMs - 86_400_000)
          : !(["bound", "ending"].includes(wallet.state) && now + 5_000 < signInMax - 1_800_000))
        || agent?.custodyModel !== "binance-agentic" || !(agent.status === "armed" || !deposit && agent.status === "revoked") || halted || paused) return null;
      if ([...this.#orders.values()].some(o => o.walletAddress === current.walletAddress && o.idempotencyKey !== current.idempotencyKey && (o.outcome === "open" || o.fillCheck === "pending"))) return null;
      for (const w of [...this.#wallets.values()].filter(w => w.walletAddress === current.walletAddress && w.agentId !== null)) {
        if ((await this.#sources.intents.listUnsettled(current.walletAddress, w.agentId!)).length !== 0) return null;
      }
      const next = { ...current, dispatch: "spawned" as const, claimedAt: now, claimant: f.holder, fenceToken: f.token, updatedAt: now,
        claimDeadline: deposit ? wallet.hireEndMs! - 86_400_000 : signInMax - 1_800_000 };
      this.#orders.set(row.idempotencyKey, next); return structuredClone(next);
    });
  }

  /* ---- Base LP grid (GRID-SPEC 5): the run, the rungs and the grid orders. After `createRun`, outside the PIN2 slice. Every write that
   * revokes a send permission takes the wallet's advisory lock (5.4, T05); the memory store's one locked turn is that lock. ---- */
  readonly #gridRuns = new Map<string, GridRun>();
  readonly #lpRuns = new Map<string, AgenticLpRun>();
  #lpClaimAt: number | null = null;

  async lpWalletObligations(W: Address): Promise<boolean> {
    if (this.#sql === null) return [...this.#lpRuns.values()].some(run => run.wallet === W && lpObligates(run));
    return (await this.#sql.query(`select 1 from agentic_lp_runs where wallet_address=$1 and ${lpObligationSql("run")} limit 1`, [W])).rows.length !== 0;
  }

  async lpRun(agentId: string): Promise<AgenticLpRun | null> {
    if (this.#sql === null) return structuredClone(this.#lpRuns.get(agentId) ?? null);
    return (await this.#sql.query<{ run: AgenticLpRun }>("select run from agentic_lp_runs where agent_id=$1", [agentId])).rows[0]?.run ?? null;
  }

  /** The LP state, effects and receipt witness advance together under one fenced revision. */
  async putLpRun(row: AgenticWallet, fence: AgenticFence, previous: AgenticLpRun | null, next: AgenticLpRun, grant?: number, disposition?: LpDisposition): Promise<boolean> {
    if (row.walletAddress !== fence.walletAddress || next.agentId !== row.agentId || next.wallet !== row.walletAddress
      || next.stock !== row.hireFacts?.lp?.stock || next.pool !== row.hireFacts.lp.pool
      || next.version !== (previous?.version ?? -1) + 1 || !lpTransition(previous, next, fence, grant, disposition)) return false;
    const ending = row.state === "ending";
    const mustPause = grant === undefined && actionableLpRefusal(next.refusal)
      && next.nextWriteAt > (previous?.nextWriteAt ?? 0);
    const closeRefused = ending && actionableLpRefusal(previous?.refusal);
    // A Remove or revocation after the durable claim must not discard that
    // claim's reply. Allow only the recorded dispatch envelope to advance.
    const capture = grant === undefined && previous?.step?.status === "dispatched";
    if (grant !== undefined && ending !== (next.operation?.kind === "close")
      || grant !== undefined && ending && next.step?.plan.kind !== "withdraw") return false;
    if (this.#sql !== null) return this.#sql.transaction(async tx => {
      await AgenticStore.#gridLock(tx, fence.walletAddress);
      const locked = await tx.query(`select 1 from agentic_wallets w join agentic_wallet_fences f using(wallet_address)
        where w.pairing_id=$1 and (w.version=$2 or $7::boolean) and w.state in ('bound','ending')
          and w.wallet_address=$8 and w.agent_id=$9 and w.hire_params->'settings'->>'tradeMode'='lp'
          and f.holder=$3 and f.token=$4 and f.lease_until>${CLOCK}
          and ($5::bigint is null or ($5>=${CLOCK}-${BANKR_WRITE_GRANT_EXPIRY_MS} and w.session_ciphertext is not null
            and f.lease_until>=${CLOCK}+105000 and not exists(select 1 from global_halt where id='global')
            and exists(select 1 from agentic_instances i where i.instance_id=f.holder and i.service='trade-worker'
              and i.retired_at is null and i.heartbeat_at>=${CLOCK}-30000)
            and exists(select 1 from agents a where a.id=w.agent_id and a.custody_model='binance-agentic' and a.status='armed')
            and not exists(select 1 from agentic_orders o where o.wallet_address=w.wallet_address
              and (o.outcome='open' or o.fill_check='pending' or ${haltSql("o")} or ${gridLatestNonfinalSql("o.")}))
            and not exists(select 1 from trade_intents t join agentic_wallets other on other.agent_id=t.agent_id
              where other.wallet_address=w.wallet_address and t.state='pending')
            and not exists(select 1 from agentic_lp_runs lp where lp.wallet_address=w.wallet_address and lp.agent_id<>w.agent_id
              and ${lpObligationSql("lp.run")})
            and ($6::boolean and w.state='ending' and w.end_reason is distinct from 'owner-signed-out'
              and (not $10::boolean or not exists(select 1 from agent_pause p where p.agent_id=w.agent_id))
              or not $6::boolean and w.state='bound' and w.hire_end_ms>${CLOCK} and w.settings_hold is null and w.entries_stopped is null
              and w.probe->>'firstUAtMs' is null and not exists(select 1 from agent_pause p where p.agent_id=w.agent_id))))
        for update of w,f`, [row.pairingId, row.version, fence.holder, fence.token, grant ?? null, ending, capture, next.wallet, next.agentId, closeRefused]);
      if (locked.rows.length !== 1) return false;
      if (grant !== undefined && (await tx.query(`update bankr_write_slots set lp_claim_at=$1 where id='global'
        and last_at=$1 and lp_claim_at is distinct from $1 and exists(select 1 from agentic_lp_runs lp
          where lp.agent_id=$2 and lp.version=$3 and lp.run=$4::jsonb) returning 1`,
      [grant, next.agentId, previous!.version, JSON.stringify(previous)])).rows.length !== 1) return false;
      const written = previous === null
        ? await tx.query("insert into agentic_lp_runs(agent_id,wallet_address,version,run) values($1,$2,$3,$4::jsonb) on conflict do nothing returning 1",
          [next.agentId, next.wallet, next.version, JSON.stringify(next)])
        : await tx.query("update agentic_lp_runs set version=$2,run=$3::jsonb where agent_id=$1 and version=$4 and run=$5::jsonb returning 1",
          [next.agentId, next.version, JSON.stringify(next), previous.version, JSON.stringify(previous)]);
      if (written.rows.length !== 1) return false;
      if (mustPause) await writeLpPause(tx, next.agentId, next.wallet);
      return true;
    });
    return this.#locked(async () => {
      const w = this.#wallets.get(row.pairingId), f = this.#fences.get(fence.walletAddress), now = this.#now();
      if (w === undefined || w.version !== row.version && !capture || w.walletAddress !== next.wallet || w.agentId !== next.agentId
        || w.hireParams?.settings.tradeMode !== "lp" || !["bound", "ending"].includes(w.state)
        || f?.holder !== fence.holder || f.token !== fence.token || f.leaseUntil <= now
        || canonicalEncode(this.#lpRuns.get(next.agentId) ?? null) !== canonicalEncode(previous)) return false;
      if (grant !== undefined) {
        const instance = this.#instances.get(fence.holder), agent = await this.#sources.agents.getAgentById(next.agentId);
        if (grant !== this.#writeSlotAt || grant === this.#lpClaimAt || now > grant + BANKR_WRITE_GRANT_EXPIRY_MS
          || w.sessionCiphertext === null || f.leaseUntil < now + 105_000 || instance?.service !== "trade-worker"
          || instance.retiredAt !== null || instance.heartbeatAt < now - 30_000
          || agent?.custodyModel !== "binance-agentic" || agent.status !== "armed" || await this.#sources.killswitch.isHalted()
          || [...this.#orders.values()].some(o => o.walletAddress === w.walletAddress
            && (orderOpen(o) || hasFinalityHalt(o) || gridLatestPending(o)))
          || [...this.#lpRuns.values()].some(run => run.wallet === next.wallet && run.agentId !== next.agentId && lpObligates(run))
          || (ending ? w.state !== "ending" || w.endReason === "owner-signed-out"
            || closeRefused && await this.#sources.killswitch.isAgentPaused(next.agentId, next.wallet)
            : w.state !== "bound" || w.hireEndMs === null || now >= w.hireEndMs || w.settingsHold !== null || w.entriesStopped !== null
              || w.probe?.firstUAtMs != null || await this.#sources.killswitch.isAgentPaused(next.agentId, next.wallet))) return false;
        for (const hire of this.#wallets.values()) {
          if (hire.walletAddress === next.wallet && hire.agentId !== null && (await this.#sources.intents.listUnsettled(next.wallet, hire.agentId)).length > 0) return false;
        }
        this.#lpClaimAt = grant;
      }
      const saved = structuredClone(next);
      if (mustPause) await this.#sources.killswitch.pauseAgent(next.agentId, next.wallet);
      this.#lpRuns.set(next.agentId, saved);
      return true;
    });
  }

  async endLpHire(row: AgenticWallet, fence: AgenticFence): Promise<AgenticWallet | null> {
    if (row.agentId === null || row.walletAddress !== fence.walletAddress || row.state !== "ending") return null;
    if (this.#sql !== null) return this.#sql.transaction(async tx => {
      await AgenticStore.#gridLock(tx, fence.walletAddress);
      if (!await this.#lockCurrentFence(tx, fence)) return null;
      const result = await tx.query(`update agentic_wallets w set state='ended',session_ciphertext=null,end_stage='key-deleted',
        end_reason=coalesce(end_reason,'term-ended'),version=w.version+1,updated_at=${CLOCK}
        from agentic_lp_runs lp where w.pairing_id=$1 and w.version=$2 and w.state='ending' and lp.agent_id=w.agent_id
        and w.wallet_address=$3 and w.agent_id=$4 and w.hire_params->'settings'->>'tradeMode'='lp'
        and (not ${lpObligationSql("lp.run")} or w.end_reason='owner-signed-out' and ${lpStrandedSql("lp.run")})
        and not exists(select 1 from agentic_orders o where o.wallet_address=w.wallet_address
          and (o.outcome='open' or o.fill_check='pending' or ${haltSql("o")} or ${gridLatestNonfinalSql("o.")}))
        and not exists(select 1 from trade_intents t join agentic_wallets other on other.agent_id=t.agent_id
          where other.wallet_address=w.wallet_address and t.state='pending') returning w.*`, [row.pairingId, row.version, fence.walletAddress, row.agentId]);
      return result.rows[0] === undefined ? null : decoded<AgenticWallet>(result.rows[0], WC);
    });
    return this.#locked(async () => {
      const w = this.#wallets.get(row.pairingId), run = this.#lpRuns.get(row.agentId!);
      if (w?.version !== row.version || w.state !== "ending" || w.walletAddress !== fence.walletAddress || w.agentId !== row.agentId
        || w.hireParams?.settings.tradeMode !== "lp" || run === undefined
        || lpObligates(run) && !(w.endReason === "owner-signed-out" && lpStranded(run)) || !this.#currentFence(fence)
        || [...this.#orders.values()].some(o => o.walletAddress === fence.walletAddress
          && (orderOpen(o) || hasFinalityHalt(o) || gridLatestPending(o)))) return null;
      for (const hire of this.#wallets.values()) {
        if (hire.walletAddress === fence.walletAddress && hire.agentId !== null
          && (await this.#sources.intents.listUnsettled(fence.walletAddress, hire.agentId)).length > 0) return null;
      }
      const ended = { ...w, state: "ended" as const, sessionCiphertext: null, endStage: "key-deleted" as const,
        endReason: w.endReason ?? "term-ended" as const, version: w.version + 1, updatedAt: this.#now() };
      this.#wallets.set(row.pairingId, ended);
      return structuredClone(ended);
    });
  }
  readonly #gridRungs = new Map<string, GridRung>();
  readonly #lendingRuns = new Map<string, AgenticLendingRun>();
  #lendingClaimAt: number | null = null;

  async lendingRun(agentId: string): Promise<AgenticLendingRun | null> {
    if (this.#sql === null) return structuredClone(this.#lendingRuns.get(agentId) ?? null);
    return (await this.#sql.query<{ run: AgenticLendingRun }>("select run from agentic_lending_runs where agent_id=$1", [agentId])).rows[0]?.run ?? null;
  }

  async lendingWalletObligations(W: Address, exempt?: string): Promise<boolean> {
    if (this.#sql === null) return [...this.#lendingRuns.values()].some(run => run.wallet === W && run.agentId !== exempt && lendingObligates(run));
    return (await this.#sql.query(`select 1 from agentic_lending_runs where wallet_address=$1 and agent_id is distinct from $2
      and ${lendingObligationSql("run")} limit 1`, [W, exempt ?? null])).rows.length > 0;
  }

  /** LENDING-SPEC 5. Only a fenced CAS may record a dispatch or apply the single result of that dispatch. */
  async putLendingRun(row: AgenticWallet, fence: AgenticFence, previous: AgenticLendingRun | null, next: AgenticLendingRun,
    opts: { grant?: number; notSent?: boolean; ownerSessionId?: string; placementSessionId?: string } = {}): Promise<boolean> {
    const { grant, ownerSessionId, placementSessionId } = opts, ending = row.state === "ending";
    if (row.walletAddress !== fence.walletAddress || row.walletAddress !== next.wallet || row.agentId !== next.agentId
      || row.hireFacts?.lending?.borrower !== next.borrower || row.hireParams?.settings.tradeMode !== "lending"
      || next.version !== (previous?.version ?? -1) + 1 || !canWriteLendingRun(previous, next, fence, opts)) return false;
    if (grant !== undefined && await this.walletObligations(next.wallet, { lendingAgentId: next.agentId })) return false;
    const capture = grant === undefined && ownerSessionId === undefined && previous?.pending !== null && previous?.pending !== undefined;
    const placement = !ending && (previous?.placed !== true && next.placed || (previous?.settings.version ?? 1) !== next.settings.version);
    const clearance = next.pending?.kind === "clear-earn" || next.pending?.kind === "clear-repay";
    if (grant !== undefined && (next.pending === null || ending && !(clearance || next.pending.kind === "redeem")
      || !ending && next.pending.kind === "redeem")) return false;
    if (this.#sql !== null) return this.#sql.transaction(async tx => {
      await AgenticStore.#gridLock(tx, fence.walletAddress);
      const locked = await tx.query(`select 1 from agentic_wallets w join agentic_wallet_fences f using(wallet_address)
        where w.pairing_id=$1 and (w.version=$2 or $7::boolean) and w.state in ('bound','ending')
        and w.wallet_address=$8 and w.agent_id=$9 and w.hire_params->'settings'->>'tradeMode'='lending'
        and f.holder=$3 and f.token=$4 and f.lease_until>${CLOCK}
        and ($5::bigint is null or ($5>=${CLOCK}-${BANKR_WRITE_GRANT_EXPIRY_MS} and w.session_ciphertext is not null
          and f.lease_until>=${CLOCK}+105000 and w.settings_hold is null and w.probe->>'firstUAtMs' is null
          and not exists(select 1 from global_halt where id='global')
          and exists(select 1 from agentic_instances i where i.instance_id=f.holder and i.service='trade-worker'
            and i.retired_at is null and i.heartbeat_at>=${CLOCK}-30000)
          and exists(select 1 from agents a where a.id=w.agent_id and a.custody_model='binance-agentic' and a.status='armed')
          and not exists(select 1 from agentic_orders o where o.wallet_address=w.wallet_address and ${unsettledSql("o")})
          and not exists(select 1 from trade_intents t join agentic_wallets other on other.agent_id=t.agent_id
            where other.wallet_address=w.wallet_address and t.state='pending')
          and not exists(select 1 from agentic_lp_runs lp where lp.wallet_address=w.wallet_address and ${lpObligationSql("lp.run")})
          and not exists(select 1 from agentic_lending_runs l where l.wallet_address=w.wallet_address and l.agent_id<>w.agent_id
            and ${lendingObligationSql("l.run")})
          and ($6::boolean and w.state='ending' and w.end_reason is distinct from 'owner-signed-out'
            or not $6::boolean and w.state='bound' and w.entries_stopped is null
              and ($10::boolean or w.hire_end_ms>${CLOCK} and not exists(select 1 from agent_pause p where p.agent_id=w.agent_id)))))
        for update of w,f`, [row.pairingId, row.version, fence.holder, fence.token, grant ?? null, ending, capture, next.wallet, next.agentId,
        clearance]);
      if (locked.rows.length !== 1) return false;
      if (grant !== undefined && (await tx.query(`update bankr_write_slots set lending_claim_at=$1 where id='global'
        and last_at=$1 and lending_claim_at is distinct from $1 and exists(select 1 from agentic_lending_runs l
          where l.agent_id=$2 and l.version=$3 and l.run=$4::jsonb) returning 1`,
      [grant, next.agentId, previous!.version, encodeJsonbParam(previous)])).rows.length !== 1) return false;
      // Check the continuation deadline or owner proof at the statement that commits authority (OWNER-SPEC V01).
      const authParams = [row.pairingId, placement, ownerSessionId ?? null, placementSessionId ?? null];
      const authorized = (start: number) => `exists(select 1 from agentic_wallets w where w.pairing_id=$${start}
        and (not $${start + 1}::boolean or w.state='bound' and w.hire_end_ms>${CLOCK} and w.session_ciphertext is not null
          and w.settings_hold is null and w.probe->>'firstUAtMs' is null and not exists(select 1 from agent_pause p where p.agent_id=w.agent_id)
          and ($${start + 3}::text is null and w.continuation_deadline>${CLOCK} or exists(select 1 from agentic_owner_sessions s where s.session_id=$${start + 3}
            and s.wallet_address=w.wallet_address and s.revoked_at is null and s.expires_at>${CLOCK} and s.key_received_at+${OWNER_FRESH_MS}>${CLOCK})))
        and ($${start + 2}::text is null or w.state='ending' and exists(select 1 from agentic_owner_sessions s where s.session_id=$${start + 2}
          and s.wallet_address=w.wallet_address and s.revoked_at is null and s.expires_at>${CLOCK} and s.key_received_at+${OWNER_FRESH_MS}>${CLOCK})))`;
      const written = previous === null
        ? await tx.query(`insert into agentic_lending_runs(agent_id,wallet_address,version,run) select $1,$2,$3,$4::jsonb
          where ${authorized(5)} on conflict do nothing returning 1`, [next.agentId, next.wallet, next.version, encodeJsonbParam(next), ...authParams])
        : await tx.query(`update agentic_lending_runs set version=$2,run=$3::jsonb where agent_id=$1 and version=$4 and run=$5::jsonb
          and ${authorized(6)} returning 1`, [next.agentId, next.version, encodeJsonbParam(next), previous.version, encodeJsonbParam(previous), ...authParams]);
      return written.rows.length === 1;
    });
    return this.#locked(async () => {
      const w = this.#wallets.get(row.pairingId), f = this.#fences.get(fence.walletAddress), now = this.#now();
      if (w === undefined || w.version !== row.version && !capture || w.walletAddress !== next.wallet || w.agentId !== next.agentId
        || w.hireParams?.settings.tradeMode !== "lending" || !["bound", "ending"].includes(w.state)
        || f?.holder !== fence.holder || f.token !== fence.token || f.leaseUntil <= now
        || canonicalEncode(this.#lendingRuns.get(next.agentId) ?? null) !== canonicalEncode(previous)) return false;
      if (placement && (w.state !== "bound" || w.hireEndMs === null || w.hireEndMs <= now || w.sessionCiphertext === null
        || w.settingsHold !== null || w.probe?.firstUAtMs != null || await this.#sources.killswitch.isAgentPaused(next.agentId, next.wallet))) return false;
      if (placement) {
        const s = placementSessionId === undefined ? null : this.#ownerSessions.get(placementSessionId);
        const proofNow = this.#now();
        if (w.hireEndMs! <= proofNow || (placementSessionId === undefined ? w.continuationDeadline === null || w.continuationDeadline <= proofNow
          : s == null || s.walletAddress !== next.wallet || s.revokedAt !== null || s.expiresAt <= proofNow || s.keyReceivedAt + OWNER_FRESH_MS <= proofNow)) return false;
      }
      if (ownerSessionId !== undefined) {
        const s = this.#ownerSessions.get(ownerSessionId);
        if (w.state !== "ending" || s === undefined || s.walletAddress !== next.wallet || s.revokedAt !== null
          || s.expiresAt <= now || s.keyReceivedAt + OWNER_FRESH_MS <= now) return false;
      }
      if (grant !== undefined) {
        const instance = this.#instances.get(fence.holder), agent = await this.#sources.agents.getAgentById(next.agentId);
        if (grant !== this.#writeSlotAt || grant === this.#lendingClaimAt || now > grant + BANKR_WRITE_GRANT_EXPIRY_MS || w.sessionCiphertext === null
          || w.settingsHold !== null || w.probe?.firstUAtMs != null || f.leaseUntil < now + 105_000 || instance?.service !== "trade-worker"
          || instance.retiredAt !== null || instance.heartbeatAt < now - 30_000
          || agent?.custodyModel !== "binance-agentic" || agent.status !== "armed" || await this.#sources.killswitch.isHalted()
          || [...this.#orders.values()].some(o => o.walletAddress === w.walletAddress && orderUnsettled(o))
          || [...this.#lpRuns.values()].some(run => run.wallet === next.wallet && lpObligates(run))
          || [...this.#lendingRuns.values()].some(run => run.wallet === next.wallet && run.agentId !== next.agentId && lendingObligates(run))
          || (ending ? w.state !== "ending" || w.endReason === "owner-signed-out" : w.state !== "bound" || w.entriesStopped !== null
            || !clearance && (w.hireEndMs === null || now >= w.hireEndMs || await this.#sources.killswitch.isAgentPaused(next.agentId, next.wallet)))) return false;
        for (const hire of this.#wallets.values()) {
          if (hire.walletAddress === next.wallet && hire.agentId !== null && (await this.#sources.intents.listUnsettled(next.wallet, hire.agentId)).length > 0) return false;
        }
        this.#lendingClaimAt = grant;
      }
      this.#lendingRuns.set(next.agentId, structuredClone(next));
      return true;
    });
  }

  async endLendingHire(row: AgenticWallet, fence: AgenticFence): Promise<AgenticWallet | null> {
    if (row.agentId === null || row.walletAddress !== fence.walletAddress || row.state !== "ending"
      || await this.walletObligations(fence.walletAddress)) return null;
    if (this.#sql !== null) return this.#sql.transaction(async tx => {
      await AgenticStore.#gridLock(tx, fence.walletAddress);
      if (!await this.#lockCurrentFence(tx, fence)) return null;
      const result = await tx.query(`update agentic_wallets w set state='ended',session_ciphertext=null,end_stage='key-deleted',
        end_reason=coalesce(end_reason,'term-ended'),version=w.version+1,updated_at=${CLOCK}
        from agentic_lending_runs l where w.pairing_id=$1 and w.version=$2 and w.state='ending' and l.agent_id=w.agent_id
        and w.wallet_address=$3 and w.hire_params->'settings'->>'tradeMode'='lending' and not ${lendingObligationSql("l.run")}
        and not exists(select 1 from agentic_orders o where o.wallet_address=w.wallet_address and ${unsettledSql("o")})
        and not exists(select 1 from trade_intents t join agentic_wallets other on other.agent_id=t.agent_id
          where other.wallet_address=w.wallet_address and t.state='pending') returning w.*`, [row.pairingId, row.version, fence.walletAddress]);
      return result.rows[0] === undefined ? null : decoded<AgenticWallet>(result.rows[0], WC);
    });
    return this.#locked(async () => {
      const w = this.#wallets.get(row.pairingId), run = this.#lendingRuns.get(row.agentId!);
      if (w?.version !== row.version || w.state !== "ending" || w.walletAddress !== fence.walletAddress || w.agentId !== row.agentId
        || w.hireParams?.settings.tradeMode !== "lending" || run === undefined || lendingObligates(run) || !this.#currentFence(fence)
        || [...this.#orders.values()].some(o => o.walletAddress === fence.walletAddress && orderUnsettled(o))) return null;
      const ended: AgenticWallet = { ...w, state: "ended", sessionCiphertext: null, endStage: "key-deleted",
        endReason: w.endReason ?? "term-ended", version: w.version + 1, updatedAt: this.#now() };
      this.#wallets.set(row.pairingId, ended);
      return structuredClone(ended);
    });
  }

  async continueLendingRetirement(target: NonNullable<AgenticOwnerAuth["target"]>, W: Address, sessionId: string, holder: string): Promise<boolean> {
    if (target.state !== "ending" || target.agentId === null) return false;
    const fence = await this.acquireFence(W, holder);
    if (fence === null) return false;
    try {
      const [row, previous] = await Promise.all([this.getWallet(target.pairingId), this.lendingRun(target.agentId)]);
      if (row === null || row.version !== target.version || row.agentId !== target.agentId || row.walletAddress !== W
        || row.endReason === "owner-signed-out" || previous === null || previous.halt !== null || previous.pending !== null || !previous.continuationRequired) return false;
      const next: AgenticLendingRun = { ...previous, version: previous.version + 1, continuationRequired: false, phase: "retiring", reason: null, nextWriteAt: 0 };
      return await this.putLendingRun(row, fence, previous, next, { ownerSessionId: sessionId });
    } finally { await this.releaseFence(fence); }
  }

  /** Owner-side placement uses the same row identity and version, and never receives the encrypted key. */
  async lendingPlacementWallet(pairingId: string): Promise<AgenticWallet | null> {
    const row = await this.getWallet(pairingId);
    return row === null || row.hireFacts?.lending === undefined ? null : { ...row, sessionCiphertext: null };
  }
  static #gridLock(tx: SqlClient, W: Address): Promise<unknown> { return tx.query("select pg_advisory_xact_lock(hashtextextended('grid:' || $1, 0))", [W]); }
  async gridOpenOrders(agentId: string): Promise<AgenticOrder[]> {
    const orders = this.#sql === null ? structuredClone([...this.#orders.values()].filter(o => o.agentId === agentId && o.outcome === "open" && isGridKind(o.kind)))
      : await this.#select<AgenticOrder>("agentic_orders", OC, "where agent_id=$1 and outcome='open' and kind in ('grid-approve','grid-arm','grid-shift','grid-close')", [agentId]);
    return orders.sort((a, b) => a.createdAt - b.createdAt || a.idempotencyKey.localeCompare(b.idempotencyKey));
  }
  async countGridOrders(agentId: string, kind: GridOrderKind): Promise<number> {
    if (this.#sql === null) return [...this.#orders.values()].filter(o => o.agentId === agentId && o.kind === kind).length;
    return Number((await this.#sql.query<{ count: string }>("select count(*) as count from agentic_orders where agent_id=$1 and kind=$2", [agentId, kind])).rows[0]!.count);
  }
  async gridWalletCooling(W: Address, now: number): Promise<boolean> {
    if (this.#sql === null) return [...this.#wallets.values()].some(w => w.walletAddress === W && w.nextWriteAt != null && w.nextWriteAt > now);
    return (await this.#sql.query("select 1 from agentic_wallets where wallet_address=$1 and next_write_at>$2 limit 1", [W, now])).rows.length > 0;
  }
  async gridArmLatestOrders(agentId: string, unresolvedOnly = false): Promise<AgenticOrder[]> {
    return this.#sql === null ? structuredClone([...this.#orders.values()].filter(o => {
      if (o.agentId !== agentId) return false;
      const state = gridArmLatestOrderState(o);
      return state !== null && (!unresolvedOnly || state !== "final");
    })) : this.#select("agentic_orders", OC, `where agent_id=$1 and ${unresolvedOnly ? gridLatestNonfinalSql("") : "jsonb_typeof(evidence)='object' and evidence ? 'gridArmLatest'"}`, [agentId]);
  }
  /** Only the exact pending witness read by the caller may change, preserving the rest of the order evidence. */
  async transitionGridArmLatest(order: AgenticOrder, expected: GridArmLatestWitness, state: "final" | "orphaned"): Promise<boolean> {
    if (expected.state !== "pending") return false;
    if (this.#sql !== null) return this.#sql.transaction(async tx => {
      await AgenticStore.#gridLock(tx, order.walletAddress);
      const changed = await tx.query(`update agentic_orders set evidence=jsonb_set(evidence,'{gridArmLatest,state}',to_jsonb($4::text)),
        updated_at=case when kind='grid-shift' then updated_at else ${CLOCK} end
        where idempotency_key=$1 and wallet_address=$2 and ${gridLatestValidSql("")} and evidence->'gridArmLatest'=$3::jsonb returning 1`,
      [order.idempotencyKey, order.walletAddress, encodeJsonbParam(expected), state]);
      return changed.rows.length === 1;
    });
    return this.#locked(async () => {
      const current = this.#orders.get(order.idempotencyKey), witness = gridArmLatestWitness(current?.evidence);
      if (current === undefined || current.walletAddress !== order.walletAddress || gridArmLatestOrderState(current) !== "pending" || witness?.state !== "pending"
        || canonicalEncode(witness) !== canonicalEncode(expected)) return false;
      current.evidence = { ...(current.evidence as Record<string, unknown>), gridArmLatest: { ...witness, state } };
      if (current.kind !== "grid-shift") current.updatedAt = this.#now();
      return true;
    });
  }
  #gridArmLatestBlocked(agentId: string, allowPending = false): boolean {
    return [...this.#orders.values()].some(o => {
      if (o.agentId !== agentId) return false;
      const state = gridArmLatestOrderState(o);
      return state !== null && state !== "final" && !(allowPending && state === "pending");
    });
  }
  async #gridSelect<T>(table: "agentic_grid_runs" | "agentic_grid_rungs", where: string, params: readonly unknown[], tx: SqlClient = this.#sql!): Promise<T[]> {
    const columns = table === "agentic_grid_runs" ? GRR : GRG, numbers = table === "agentic_grid_runs" ? GRID_RUN_NUMBERS : GRID_RUNG_NUMBERS;
    return (await tx.query<Record<string, unknown>>(`select * from ${table} ${where}`, params)).rows.map(row => gridDecoded<T>(row, columns, numbers));
  }
  async #gridDbNow(tx: SqlClient): Promise<number> { return Number((await tx.query<{ ms: string }>(`select ${CLOCK} as ms`)).rows[0]!.ms); }
  /**
   * The journal move of a grid order, in the order's own transaction. PostgreSQL: the journal row lives in the same database (the claim
   * statements read it), so the state is written beside the order; a row not in an allowed source state rolls the whole write back.
   */
  async #gridJournal(tx: SqlClient | null, key: string, to: "IN_PROGRESS" | "UNKNOWN" | "ROLLED_BACK" | "COMMITTED", note: string, txHash?: Hex): Promise<void> {
    const from = to === "IN_PROGRESS" ? ["PENDING"] : to === "UNKNOWN" ? ["PENDING", "IN_PROGRESS"] : ["PENDING", "IN_PROGRESS", "UNKNOWN"];
    if (tx !== null) {
      const result = await tx.query(`update execution_journal set state=$2, last_error=coalesce($3::text,last_error),
        external_ref=case when $4::text is null then external_ref else coalesce(external_ref,'{}'::jsonb) || jsonb_build_object('txHash',$4::text) end, updated_at=now()
        where idempotency_key=$1 and (state=$2 or state=any($5::text[])) returning idempotency_key`, [key, to, note.slice(0, 200), txHash ?? null, from]);
      if (result.rows.length !== 1) throw new Error("GRID_JOURNAL_STATE");
      return;
    }
    const journal = this.#sources.journal, entry = await journal.get(key);
    if (entry === null) throw new Error("GRID_JOURNAL_MISSING");
    if (entry.state === to) return;
    if (!from.includes(entry.state)) throw new Error("GRID_JOURNAL_STATE");
    const evidence: JournalResolutionEvidence = { action: "resolveUnknown", at: this.#now(), ownerAddress: entry.ownerAddress, observedBlock: "0", serverBlock: null,
      checks: [{ name: "grid-disposition", result: note }], legs: [], logAbsence: { checked: false, detail: "not-used" }, disposition: note };
    if (to === "IN_PROGRESS") await journal.markInProgress(key, txHash === undefined ? {} : { txHash });
    else if (to === "UNKNOWN") await journal.markUnknown(key, note);
    else if (to === "ROLLED_BACK") { if (entry.state === "UNKNOWN") await journal.resolveUnknown(key, evidence); else await journal.markRolledBack(key, note); }
    else if (entry.state === "UNKNOWN") await journal.advanceUnknown(key, evidence, txHash === undefined ? {} : { txHash });
    else await journal.markCommitted(key, txHash === undefined ? {} : { txHash });
  }

  async gridRun(agentId: string): Promise<GridRun | null> {
    if (this.#sql === null) return structuredClone(this.#gridRuns.get(agentId) ?? null);
    return (await this.#gridSelect<GridRun>("agentic_grid_runs", "where agent_id=$1", [agentId]))[0] ?? null;
  }
  /** Every rung of a hire (closed rows included), by token id. */
  async gridRungs(agentId: string): Promise<GridRung[]> {
    const rows = this.#sql === null ? structuredClone([...this.#gridRungs.values()].filter(r => r.agentId === agentId))
      : await this.#gridSelect<GridRung>("agentic_grid_rungs", "where agent_id=$1", [agentId]);
    return rows.sort(compareGridTokenId);
  }
  /** The open-role index bounds the hot path's current positions to two rows. */
  async gridOpenPositions(agentId: string): Promise<GridRung[]> {
    return this.#sql === null ? structuredClone([...this.#gridRungs.values()].filter(r => r.agentId === agentId && r.state === "open")).sort(compareGridTokenId)
      : this.#gridSelect<GridRung>("agentic_grid_rungs", "where agent_id=$1 and state='open' order by token_id", [agentId]);
  }
  /** 5.3: the first write, `insert ... on conflict do nothing` (phase `arming`); the run as it is after. */
  async ensureGridRun(agentId: string, W: Address): Promise<GridRun> {
    if (this.#sql !== null) {
      await this.#sql.query(`with n as materialized (select ${CLOCK} as ms) insert into agentic_grid_runs (agent_id,wallet_address,phase,created_at,updated_at)
        select $1,$2,'arming',n.ms,n.ms from n on conflict (agent_id) do nothing`, [agentId, W]);
      return (await this.gridRun(agentId))!;
    }
    return this.#locked(async () => {
      if (!this.#gridRuns.has(agentId)) this.#gridRuns.set(agentId, gridRunRow(agentId, W, "arming", this.#now()));
      return structuredClone(this.#gridRuns.get(agentId)!);
    });
  }
  /** 6.2 step 3: the arm fill, the exact amounts and the ceilings, written once (`arm_stock_raw is null`). */
  async setGridArmFill(agentId: string, f: { armStockRaw: bigint; armQuoteRaw: bigint; mBuy: bigint; mSell: bigint; ceilingUsdc: bigint; ceilingStock: bigint }): Promise<GridRun | null> {
    const patch = { armStockRaw: f.armStockRaw.toString(), armQuoteRaw: f.armQuoteRaw.toString(), mBuyRaw: f.mBuy.toString(), mSellRaw: f.mSell.toString(),
      ceilingUsdcRaw: f.ceilingUsdc.toString(), ceilingStockRaw: f.ceilingStock.toString() };
    if (this.#sql !== null) {
      const r = await this.#sql.query<Record<string, unknown>>(`with n as materialized (select ${CLOCK} as ms) update agentic_grid_runs set arm_stock_raw=$2,arm_quote_raw=$3,m_buy_raw=$4,
        m_sell_raw=$5,ceiling_usdc_raw=$6,ceiling_stock_raw=$7,updated_at=n.ms from n where agent_id=$1 and arm_stock_raw is null returning agentic_grid_runs.*`,
        [agentId, patch.armStockRaw, patch.armQuoteRaw, patch.mBuyRaw, patch.mSellRaw, patch.ceilingUsdcRaw, patch.ceilingStockRaw]);
      return r.rows[0] === undefined ? null : gridDecoded<GridRun>(r.rows[0], GRR, GRID_RUN_NUMBERS);
    }
    return this.#locked(async () => {
      const run = this.#gridRuns.get(agentId);
      if (run === undefined || run.armStockRaw !== null) return null;
      Object.assign(run, patch, { updatedAt: this.#now() }); return structuredClone(run);
    });
  }
  /** A phase move between named phases (closing to closed or stranded); never out of `closed` or `stranded`. */
  async setGridPhase(agentId: string, from: readonly GridPhase[], to: GridPhase): Promise<GridRun | null> {
    if (this.#sql !== null) {
      const r = await this.#sql.query<Record<string, unknown>>(`with n as materialized (select ${CLOCK} as ms) update agentic_grid_runs set phase=$2,updated_at=n.ms from n
        where agent_id=$1 and phase=any($3::text[]) and phase not in ('closed','stranded') returning agentic_grid_runs.*`, [agentId, to, [...from]]);
      return r.rows[0] === undefined ? null : gridDecoded<GridRun>(r.rows[0], GRR, GRID_RUN_NUMBERS);
    }
    return this.#locked(async () => {
      const run = this.#gridRuns.get(agentId);
      if (run === undefined || !from.includes(run.phase) || run.phase === "closed" || run.phase === "stranded") return null;
      run.phase = to; run.updatedAt = this.#now(); return structuredClone(run);
    });
  }

  /**
   * 5.1 (S18): the insertion of a grid order with its PENDING journal row, under the hire's run-row lock: no other open grid order of the
   * hire, except that a `grid-close` may sit beside a held `grid-approve`. The unique indexes stay the backstop. False when refused.
   */
  async insertGridOrder(order: AgenticOrder, journal: Parameters<ExecutionJournal["begin"]>[0]): Promise<boolean> {
    const allowed = (others: readonly Pick<AgenticOrder, "kind" | "holdReason">[]): boolean =>
      others.length === 0 || order.kind === "grid-close" && others.every(o => o.kind === "grid-approve" && o.holdReason !== null);
    if (this.#sql !== null) {
      try {
        return await this.#sql.transaction(async tx => {
          if ((await tx.query("select agent_id from agentic_grid_runs where agent_id=$1 for update", [order.agentId])).rows.length !== 1) return false;
          const open = await tx.query<{ kind: AgenticOrder["kind"]; hold_reason: string | null }>(`select kind,hold_reason from agentic_orders where agent_id=$1 and outcome='open'
            and kind in ('grid-approve','grid-arm','grid-shift','grid-close')`, [order.agentId]);
          if (!allowed(open.rows.map(r => ({ kind: r.kind, holdReason: r.hold_reason })))) return false;
          const begun = await this.#sources.journal.beginWithSpend(journal, order.createdAt, tx);
          if (!begun.created) return false;
          if (!await this.#insert("agentic_orders", OC, order, tx)) throw new Error("GRID_ORDER_INSERT");
          return true;
        });
      } catch (error) { if (AgenticStore.#duplicate(error) || error instanceof Error && error.message === "GRID_ORDER_INSERT") return false; throw error; }
    }
    return this.#locked(async () => {
      if (!this.#gridRuns.has(order.agentId) || this.#orders.has(order.idempotencyKey) || !this.#uniqueOrder(order)) return false;
      if (!allowed([...this.#orders.values()].filter(o => o.agentId === order.agentId && o.outcome === "open" && isGridKind(o.kind)))) return false;
      if (await this.#sources.journal.get(order.idempotencyKey) !== null) return false;
      await this.#sources.journal.begin(journal);
      this.#orders.set(order.idempotencyKey, structuredClone(order)); return true;
    });
  }
  /** 7.1, 7.2 step 2: the plan written ONCE while unclaimed (`grid_step is null`), with its digest and anchors; a loser gets null and rereads. */
  async writeGridStep(key: string, step: unknown, digest: string, a: { anchorBlock: number; anchorHash: Hex; finAnchorBlock: number; finAnchorHash: Hex; finAnchorNonce: string; walletNoncePre: string }): Promise<AgenticOrder | null> {
    const patch = { gridStep: step, gridDigest: digest, ...a };
    if (this.#sql !== null) {
      const at = await this.now();
      return this.#update<AgenticOrder>("agentic_orders", OC, { ...patch, updatedAt: at }, "idempotency_key=$1 and dispatch='unclaimed' and outcome='open' and grid_step is null", [key]);
    }
    return this.#locked(async () => {
      const o = this.#orders.get(key);
      if (o === undefined || o.dispatch !== "unclaimed" || o.outcome !== "open" || o.gridStep != null) return null;
      Object.assign(o, structuredClone(patch), { updatedAt: this.#now() }); return structuredClone(o);
    });
  }
  /**
   * "Sealed" (5.1, W06): in ONE transaction `dispatch = 'sealed'`, `outcome = 'rolled-back'`, the journal ROLLED_BACK and the named
   * disposition, each mode with its own conditional (7.2, 7.4, 7.5). A refusal's cooldown (7.4, U14) writes `next_write_at` and a
   * hold in the same transaction, in every wallet state. The marker and answer modes take the wallet's advisory lock first, then run
   * as a separate statement with a fresh snapshot (W07). Null when the conditional lost.
   */
  async sealGridOrder(key: string, mode: GridSealMode, disposition: GridDisposition, opts: { note: string; digest?: string; claimant?: string; fenceToken?: string;
    marker?: string; cooldownMs?: number; hold?: string | null; response?: "rejected" } ): Promise<AgenticOrder | null> {
    if (this.#sql !== null) return this.#sql.transaction(async tx => {
      const first = (await tx.query<{ wallet_address: Address; agent_id: string }>("select wallet_address,agent_id from agentic_orders where idempotency_key=$1", [key])).rows[0];
      if (first === undefined) return null;
      if (mode === "marker" || mode === "answer") await AgenticStore.#gridLock(tx, first.wallet_address);
      const condition = gridSealCondition(mode, opts);
      const r = await tx.query<Record<string, unknown>>(`with n as materialized (select ${CLOCK} as ms) update agentic_orders o set dispatch='sealed',outcome='rolled-back',
        grid_disposition=$2,cli_result=$3,hold_reason=null,response=coalesce($4::text,o.response),updated_at=n.ms from n where o.idempotency_key=$1 and o.outcome='open' and ${condition.sql} returning o.*`,
        [key, disposition, opts.note, opts.response ?? null, ...condition.params]);
      if (r.rows[0] === undefined) return null;
      await this.#gridJournal(tx, key, "ROLLED_BACK", `grid-${disposition}:${opts.note}`);
      if (opts.cooldownMs !== undefined) await tx.query(`with n as materialized (select ${CLOCK} as ms) update agentic_wallets w set next_write_at=n.ms+$2::bigint,
        settings_hold=case when $3::text is null then w.settings_hold else jsonb_build_object('code',$3::text,'holdId',$4::text,'atMs',n.ms) end,
        version=w.version+1,updated_at=n.ms from n where w.agent_id=$1`, [first.agent_id, opts.cooldownMs, opts.hold ?? null, randomUUID()]);
      return decoded<AgenticOrder>(r.rows[0], OC);
    });
    return this.#locked(async () => {
      const o = this.#orders.get(key), now = this.#now();
      if (o === undefined || o.outcome !== "open" || !gridSealMatches(mode, o, now, opts)) return null;
      await this.#gridJournal(null, key, "ROLLED_BACK", `grid-${disposition}:${opts.note}`);
      Object.assign(o, { dispatch: "sealed", outcome: "rolled-back", gridDisposition: disposition, cliResult: opts.note, holdReason: null, response: opts.response ?? o.response, updatedAt: now });
      if (opts.cooldownMs !== undefined) for (const w of [...this.#wallets.values()].filter(w => w.agentId === o.agentId)) {
        Object.assign(w, { nextWriteAt: now + opts.cooldownMs, version: w.version + 1, updatedAt: now,
          ...(opts.hold == null ? {} : { settingsHold: { code: opts.hold, holdId: randomUUID(), atMs: now } }) });
      }
      return structuredClone(o);
    });
  }
  /** 5.4: `GRID_CLAIM_SQL`; the memory twin evaluates the same matrix in one locked turn. */
  async claimGridOrder(key: string, f: AgenticFence, grantAt: number, digest: string, gridShiftLatest = false): Promise<AgenticOrder | null> {
    if (this.#sql !== null) {
      const r = await this.#sql.query<Record<string, unknown>>(GRID_CLAIM_SQL, [key, f.holder, f.token, digest, grantAt, gridShiftLatest]);
      return r.rows[0] === undefined ? null : decoded(r.rows[0], OC);
    }
    return this.#locked(async () => {
      const o = this.#orders.get(key), now = this.#now(), fence = this.#fences.get(f.walletAddress), journal = await this.#sources.journal.get(key);
      if (o === undefined || !isGridKind(o.kind) || o.dispatch !== "unclaimed" || o.outcome !== "open" || o.createdAt < now - 60_000 || o.requestStartedAt != null || o.gridSendMarker != null
        || journal?.state !== "PENDING" || now > grantAt + BANKR_WRITE_GRANT_EXPIRY_MS
        || [...this.#wallets.values()].some(w => w.walletAddress === o.walletAddress && w.nextWriteAt != null && w.nextWriteAt > now)
        || fence === undefined || fence.walletAddress !== o.walletAddress || fence.holder !== f.holder || fence.token !== f.token || fence.leaseUntil < now + 105_000
        || !await this.#gridMatrix(o, f.holder, digest, now, gridShiftLatest)) return null;
      Object.assign(o, { dispatch: "spawned", claimedAt: now, claimant: f.holder, fenceToken: f.token, updatedAt: now });
      return structuredClone(o);
    });
  }
  /**
   * 5.4, 7.2 step 7 (T05, U02, U11): `GRID_SEND_SQL` in its own transaction, on the client that first holds the wallet's advisory lock, as
   * a separate statement after it, so its snapshot and its clock are taken after the lock. Only a returned row (the commit acknowledged:
   * `transaction` throws on any failure of the statement or the commit) grants the fetch; any throw is "no clear answer" for the caller.
   */
  async sendGridOrder(key: string, claimant: string, fenceToken: string, marker: string, digest: string, gridShiftLatest = false,
    proof?: GridDispatchProof): Promise<AgenticOrder | null> {
    if (proof !== undefined && (!gridShiftLatest || !gridLatestWitnessFresh(proof.witness, proof.checkedAtMs)
      || !Number.isSafeInteger(proof.checkedAtMs) || !Number.isSafeInteger(proof.validThroughMs) || proof.checkedAtMs > proof.validThroughMs
      || proof.validThroughMs > Math.min(proof.witness.heads[0][1], proof.witness.latest!.timestamps[0] * 1_000) + GRID_LATEST_MAX_AGE_MS)) return null;
    if (this.#sql !== null) return this.#sql.transaction(async tx => {
      const first = (await tx.query<{ wallet_address: Address }>("select wallet_address from agentic_orders where idempotency_key=$1", [key])).rows[0];
      if (first === undefined) return null;
      await AgenticStore.#gridLock(tx, first.wallet_address);
      const r = await tx.query<Record<string, unknown>>(GRID_SEND_SQL, [key, claimant, fenceToken, digest, marker, gridShiftLatest,
        proof === undefined ? null : encodeJsonbParam(proof.witness), proof?.checkedAtMs ?? null, proof?.validThroughMs ?? null]);
      return r.rows[0] === undefined ? null : decoded<AgenticOrder>(r.rows[0], OC);
    });
    return this.#locked(async () => {
      const o = this.#orders.get(key), now = this.#now(), fence = this.#fences.get(o?.walletAddress ?? "");
      if (o === undefined || !isGridKind(o.kind) || o.dispatch !== "spawned" || o.outcome !== "open" || o.requestStartedAt != null || o.gridSendMarker != null
        || o.claimant !== claimant || o.fenceToken !== fenceToken || o.claimedAt === null || o.claimedAt < now - 5_000
        || fence === undefined || fence.holder !== claimant || fence.token !== fenceToken || fence.leaseUntil < now + 65_000
        || !await this.#gridMatrix(o, claimant, digest, now, gridShiftLatest)) return null;
      const step = o.gridStep as GridStep | null;
      const cross = gridShiftLatest && (o.kind === "grid-shift" && step?.kind === "grid-shift"
        || o.kind === "grid-approve" && step?.kind === "grid-approve" && step.purpose === "refill" && step.refill?.kind === "cross");
      if (cross) {
        const trigger = step?.kind === "grid-shift" ? step.witness : step?.kind === "grid-approve" && step.refill?.kind === "cross" ? step.refill.witness : undefined;
        if (proof === undefined || trigger === undefined || !gridSameCross(trigger, proof.witness) || now < proof.checkedAtMs || now > proof.validThroughMs) return null;
      } else if (proof !== undefined) return null;
      Object.assign(o, { requestStartedAt: now, gridSendMarker: marker, gridDispatchWitness: structuredClone(proof?.witness ?? null), updatedAt: now });
      return structuredClone(o);
    });
  }
  /** 7.4 broadcast: the hash bound (lowercase, unique among grid orders), `response = 'accepted'`, the journal IN_PROGRESS; `hash-taken` on the unique index. */
  async recordGridBroadcast(key: string, marker: string, hash: Hex): Promise<AgenticOrder | "hash-taken" | null> {
    const h = hash.toLowerCase() as Hex;
    if (this.#sql !== null) {
      try {
        return await this.#sql.transaction(async tx => {
          const r = await tx.query<Record<string, unknown>>(`with n as materialized (select ${CLOCK} as ms) update agentic_orders set tx_hash=$3,returned_order_id=$3,response='accepted',
            grid_disposition='broadcast',cli_result='broadcast',updated_at=n.ms from n where idempotency_key=$1 and grid_send_marker=$2 and outcome='open' and tx_hash is null and response is null
            returning agentic_orders.*`, [key, marker, h]);
          if (r.rows[0] === undefined) return null;
          await this.#gridJournal(tx, key, "IN_PROGRESS", "broadcast", h);
          return decoded<AgenticOrder>(r.rows[0], OC);
        });
      } catch (error) { if (AgenticStore.#duplicate(error)) return "hash-taken"; throw error; }
    }
    return this.#locked(async () => {
      const o = this.#orders.get(key);
      if (o === undefined || o.gridSendMarker !== marker || o.outcome !== "open" || o.txHash !== null || o.response !== null) return null;
      const next = { ...o, txHash: h, returnedOrderId: h, response: "accepted" as const, gridDisposition: "broadcast" as const, cliResult: "broadcast", updatedAt: this.#now() };
      if (!this.#uniqueOrder(next)) return "hash-taken";
      await this.#gridJournal(null, key, "IN_PROGRESS", "broadcast", h);
      this.#orders.set(key, next); return structuredClone(next);
    });
  }
  /**
   * A hold of an open grid order. `unknown` (7.4, 7.5): `response = 'no-response'`, disposition `unknown`, journal UNKNOWN; a verdict hold
   * (7.6: `chain-verification`) changes only `hold_reason`. `when`: the sender's own marker, the 90 s sweep of a started request with no
   * answer, or any open order.
   */
  async holdGridOrder(key: string, reason: string, opts: { unknown: boolean; when: "marker" | "sweep" | "any"; marker?: string }): Promise<AgenticOrder | null> {
    if (this.#sql !== null) return this.#sql.transaction(async tx => {
      const cond = opts.when === "marker" ? "grid_send_marker=$4::text and response is null and tx_hash is null"
        : opts.when === "sweep" ? "dispatch='spawned' and grid_send_marker is not null and request_started_at<n.ms-90000 and response is null and tx_hash is null" : "true";
      const r = await tx.query<Record<string, unknown>>(`with n as materialized (select ${CLOCK} as ms) update agentic_orders set hold_reason=$2,
        response=case when $3::boolean then 'no-response' else response end, grid_disposition=case when $3::boolean then 'unknown' else grid_disposition end,
        updated_at=n.ms from n where idempotency_key=$1 and outcome='open' and (hold_reason is distinct from $2::text or $3::boolean and grid_disposition is distinct from 'unknown') and ${cond}
        returning agentic_orders.*`, opts.when === "marker" ? [key, reason, opts.unknown, opts.marker ?? null] : [key, reason, opts.unknown]);
      if (r.rows[0] === undefined) return null;
      if (opts.unknown) await this.#gridJournal(tx, key, "UNKNOWN", reason);
      return decoded<AgenticOrder>(r.rows[0], OC);
    });
    return this.#locked(async () => {
      const o = this.#orders.get(key), now = this.#now();
      if (o === undefined || o.outcome !== "open" || o.holdReason === reason && (!opts.unknown || o.gridDisposition === "unknown")) return null;
      if (opts.when === "marker" && (o.gridSendMarker !== opts.marker || o.response !== null || o.txHash !== null)) return null;
      if (opts.when === "sweep" && (o.dispatch !== "spawned" || o.gridSendMarker == null || o.requestStartedAt == null || o.requestStartedAt >= now - 90_000 || o.response !== null || o.txHash !== null)) return null;
      if (opts.unknown) await this.#gridJournal(null, key, "UNKNOWN", reason);
      Object.assign(o, { holdReason: reason, updatedAt: now, ...(opts.unknown ? { response: "no-response", gridDisposition: "unknown" } : {}) });
      return structuredClone(o);
    });
  }
  /**
   * 7.6, 8: ONE completion CAS matching `tx_hash is null or lower(tx_hash) = lower(hash)`, `outcome = 'open'` and `request_started_at is not
   * null`, binding the hash, with every effect in the same transaction (replay-safe): the journal; each called position to `residual` with
   * `exited_by` and `exited_block` (exits leave `open` before the replacements are inserted, so the open-role index holds); the minted rows
   * inserted by id (`on conflict do nothing`); the run's arm facts or standing allowance. `hash-taken` on the unique hash index.
   */
  async completeGridOrder(input: { key: string; hash: Hex; success: boolean; evidence: unknown; called: readonly string[]; exitedBlock: number;
    minted: readonly GridRung[]; run?: { armBlock: number; armSqrtPrice: string | null } | { standing: "usdc" | "stock"; raw: string } }): Promise<AgenticOrder | "hash-taken" | null> {
    const h = input.hash.toLowerCase() as Hex, disposition: GridDisposition = input.success ? "committed" : "reverted";
    const early = gridArmLatestState(input.evidence) !== null, witness = early ? gridArmLatestWitness(input.evidence) : null;
    if (early && (!input.success || witness?.state !== "pending" || witness.txHash.toLowerCase() !== h || witness.block !== input.exitedBlock)) return null;
    if (witness?.scope === "shift" && (input.called.length === 0 || input.minted.length === 0
      || new Set(input.called).size !== input.called.length || new Set(input.minted.map(m => m.role)).size !== input.minted.length
      || new Set(input.minted.map(m => m.tokenId)).size !== input.minted.length || input.minted.some(m => input.called.includes(m.tokenId)))) return null;
    if (this.#sql !== null) {
      try {
        return await this.#sql.transaction(async tx => {
          if (early) {
            const first = (await tx.query<{ wallet_address: Address }>("select wallet_address from agentic_orders where idempotency_key=$1", [input.key])).rows[0];
            if (first === undefined) return null;
            await AgenticStore.#gridLock(tx, first.wallet_address);
          }
          const r = await tx.query<Record<string, unknown>>(`with n as materialized (select ${CLOCK} as ms) update agentic_orders set outcome=$3,tx_hash=$2,grid_disposition=$4,
            evidence=$5::jsonb,hold_reason=null,updated_at=n.ms from n where idempotency_key=$1 and outcome='open' and request_started_at is not null
            and (tx_hash is null or lower(tx_hash)=lower($2))
            and (not $6::boolean or lower(tx_hash)=lower($2) and lower(returned_order_id)=lower($2) and response='accepted' and grid_disposition='broadcast'
              and hold_reason is null and (($7::text is null and ${GRID_OPENING_RAW_SQL("agentic_orders.")}) or $7::text=${GRID_SHIFT_SCOPE_SQL("agentic_orders.")})
              and exists(select 1 from agentic_wallets w where w.agent_id=agentic_orders.agent_id
                and w.wallet_address=agentic_orders.wallet_address and w.state in ('bound','ending') and w.hire_params->'settings'->>'tradeMode'='grid')
              and not exists(select 1 from agentic_orders witness where witness.agent_id=agentic_orders.agent_id and ${GRID_LATEST_NONFINAL_SQL}
                and not (${GRID_LATEST_VALID_SQL} and (witness.evidence->'gridArmLatest'->>'state') is not distinct from 'pending'))
              and ($7::text is distinct from 'shift' or (select count(*) from agentic_grid_rungs r where r.agent_id=agentic_orders.agent_id and r.state='open')=cardinality($8::numeric[])
                and not exists(select 1 from agentic_grid_rungs r where r.agent_id=agentic_orders.agent_id and r.state='open' and r.token_id<>all($8::numeric[]))))
            returning agentic_orders.*`, [input.key, h, input.success ? "committed" : "rolled-back", disposition, encodeJsonbParam(input.evidence), early, witness?.scope ?? null, [...input.called]]);
          const row = r.rows[0] === undefined ? null : decoded<AgenticOrder>(r.rows[0], OC);
          if (row === null) return null;
          await this.#gridJournal(tx, input.key, input.success ? "COMMITTED" : "ROLLED_BACK", disposition, h);
          if (!input.success) return row;
          const at = await this.#gridDbNow(tx);
          if (input.called.length > 0) await tx.query(`update agentic_grid_rungs set state='residual',exited_by=$3,exited_block=$4,updated_at=$5
            where agent_id=$1 and token_id=any($2::numeric[]) and state in ('open','residual')`, [row.agentId, [...input.called], input.key, input.exitedBlock, at]);
          // Replay-safe by id; an insert that conflicted on anything but its own id (the open-role index) would lose a funded position, so it throws (rolls back).
          for (const m of input.minted) if (!await this.#insert("agentic_grid_rungs", GRG, { ...m, createdAt: at, updatedAt: at }, tx)
            && (witness?.scope === "shift" || (await tx.query("select 1 from agentic_grid_rungs where agent_id=$1 and token_id=$2", [m.agentId, m.tokenId])).rows.length !== 1)) throw new Error("GRID_RUNG_OPEN_ROLE");
          if (input.run !== undefined && "armBlock" in input.run) await tx.query(`update agentic_grid_runs set arm_block=$2,arm_sqrt_price=$3,
            phase=case when phase='arming' then 'armed' else phase end,updated_at=$4 where agent_id=$1`, [row.agentId, input.run.armBlock, input.run.armSqrtPrice, at]);
          if (input.run !== undefined && "standing" in input.run) await tx.query(`update agentic_grid_runs set ${input.run.standing === "usdc" ? "standing_usdc_raw" : "standing_stock_raw"}=$2,updated_at=$3
            where agent_id=$1`, [row.agentId, input.run.raw, at]);
          return row;
        });
      } catch (error) { if (AgenticStore.#duplicate(error)) return "hash-taken"; throw error; }
    }
    return this.#locked(async () => {
      const o = this.#orders.get(input.key), now = this.#now();
      if (o === undefined || o.outcome !== "open" || o.requestStartedAt == null || o.txHash !== null && o.txHash.toLowerCase() !== h) return null;
      if (early && (!isGridAcceptedBroadcast(o) || (witness?.scope === undefined ? !isGridKind(o.kind) || !isGridArmOrder(o) : witness.scope !== gridShiftLatestScope(o))
        || this.#gridArmLatestBlocked(o.agentId, true) || ![...this.#wallets.values()].some(w => w.agentId === o.agentId && w.walletAddress === o.walletAddress
          && (w.state === "bound" || w.state === "ending") && w.hireParams?.settings.tradeMode === "grid"))) return null;
      if (witness?.scope === "shift") {
        const existing = [...this.#gridRungs.values()].filter(r => r.agentId === o.agentId && r.state === "open");
        if (existing.length !== input.called.length || existing.some(r => !input.called.includes(r.tokenId))) return null;
        if (input.minted.some(m => this.#gridRungs.has(`${m.agentId}|${m.tokenId}`))) throw new Error("GRID_RUNG_OPEN_ROLE");
      }
      const next: AgenticOrder = { ...o, outcome: input.success ? "committed" : "rolled-back", txHash: h, gridDisposition: disposition, evidence: structuredClone(input.evidence), holdReason: null, updatedAt: now };
      if (!this.#uniqueOrder(next)) return "hash-taken";
      if (input.success && input.minted.some(m => this.#gridRungs.has(`${m.agentId}|${m.tokenId}`) ? false
        : m.state === "open" && [...this.#gridRungs.values()].some(r => r.agentId === m.agentId && r.role === m.role && r.state === "open" && !input.called.includes(r.tokenId)))) throw new Error("GRID_RUNG_OPEN_ROLE");
      await this.#gridJournal(null, input.key, input.success ? "COMMITTED" : "ROLLED_BACK", disposition, h);
      this.#orders.set(input.key, next);
      if (input.success) {
        for (const r of this.#gridRungs.values()) if (r.agentId === o.agentId && input.called.includes(r.tokenId) && (r.state === "open" || r.state === "residual")) {
          Object.assign(r, { state: "residual", exitedBy: input.key, exitedBlock: input.exitedBlock, updatedAt: now });
        }
        for (const m of input.minted) if (!this.#gridRungs.has(`${m.agentId}|${m.tokenId}`)) this.#gridRungs.set(`${m.agentId}|${m.tokenId}`, { ...structuredClone(m), createdAt: now, updatedAt: now });
        const run = this.#gridRuns.get(o.agentId);
        if (run !== undefined && input.run !== undefined && "armBlock" in input.run) Object.assign(run, { armBlock: input.run.armBlock, armSqrtPrice: input.run.armSqrtPrice,
          phase: run.phase === "arming" ? "armed" : run.phase, updatedAt: now });
        if (run !== undefined && input.run !== undefined && "standing" in input.run) Object.assign(run, input.run.standing === "usdc" ? { standingUsdcRaw: input.run.raw } : { standingStockRaw: input.run.raw }, { updatedAt: now });
      }
      return structuredClone(next);
    });
  }
  /** 7.7 `--rollback-expired` (GD3): an open hashless grid order with a deadline rolled back with disposition `expired` (it charges the lane, U16). */
  async expireGridOrder(key: string, note: string): Promise<AgenticOrder | null> {
    if (this.#sql !== null) return this.#sql.transaction(async tx => {
      const r = await tx.query<Record<string, unknown>>(`with n as materialized (select ${CLOCK} as ms) update agentic_orders set outcome='rolled-back',grid_disposition='expired',
        hold_reason=null,cli_result=$2,updated_at=n.ms from n where idempotency_key=$1 and outcome='open' and tx_hash is null and request_started_at is not null returning agentic_orders.*`, [key, note]);
      if (r.rows[0] === undefined) return null;
      await this.#gridJournal(tx, key, "ROLLED_BACK", `grid-expired:${note}`);
      return decoded<AgenticOrder>(r.rows[0], OC);
    });
    return this.#locked(async () => {
      const o = this.#orders.get(key);
      if (o === undefined || o.outcome !== "open" || o.txHash !== null || o.requestStartedAt == null) return null;
      await this.#gridJournal(null, key, "ROLLED_BACK", `grid-expired:${note}`);
      Object.assign(o, { outcome: "rolled-back", gridDisposition: "expired", holdReason: null, cliResult: note, updatedAt: this.#now() }); return structuredClone(o);
    });
  }
  /** D-8 (T15, U16): the hire's charged shifts claimed in the last 24 hours (database clock) and the latest of their `claimed_at`. */
  async gridShiftUsage(agentId: string): Promise<{ count: number; latestClaimedAt: number | null }> {
    const charged = [...GRID_LANE_CHARGED];
    if (this.#sql !== null) {
      const r = (await this.#sql.query<{ n: string; latest: string | null }>(`with n as materialized (select ${CLOCK} as ms) select count(*)::text as n, max(o.claimed_at)::text as latest
        from agentic_orders o, n where o.agent_id=$1 and o.kind='grid-shift' and o.claimed_at is not null and o.claimed_at>=n.ms-86400000 and o.grid_disposition=any($2::text[])`, [agentId, charged])).rows[0]!;
      return { count: Number(r.n), latestClaimedAt: r.latest === null ? null : Number(r.latest) };
    }
    const now = this.#now();
    const rows = [...this.#orders.values()].filter(o => o.agentId === agentId && o.kind === "grid-shift" && o.claimedAt !== null && o.claimedAt >= now - 86_400_000
      && o.gridDisposition != null && GRID_LANE_CHARGED.has(o.gridDisposition));
    return { count: rows.length, latestClaimedAt: rows.length === 0 ? null : Math.max(...rows.map(o => o.claimedAt!)) };
  }
  /** 6.3: this cycle's evidence of open rungs (the evidence fields and `seen_at` only; never a lifecycle change). */
  async writeGridEvidence(agentId: string, patches: readonly { tokenId: string; patch: Partial<GridRung> }[]): Promise<void> {
    for (const { tokenId, patch } of patches) {
      const p = Object.fromEntries(Object.entries(patch).filter(([k]) => GRID_EVIDENCE_KEYS.has(k)));
      if (this.#sql !== null) {
        const keys = Object.keys(p);
        if (keys.length === 0) continue;
        await this.#sql.query(`update agentic_grid_rungs set ${keys.map((k, i) => `${GRG[k as keyof GridRung]}=$${i + 3}`).join(",")},updated_at=${CLOCK}
          where agent_id=$1 and token_id=$2 and state='open'`, [agentId, tokenId, ...keys.map(k => p[k])]);
        continue;
      }
      await this.#locked(async () => { const r = this.#gridRungs.get(`${agentId}|${tokenId}`); if (r?.state === "open") Object.assign(r, p, { updatedAt: this.#now() }); });
    }
  }
  /** X01, Y01: every funded sighting raises `funded_seen_block` (greatest, never lowered), whatever else the reading path does. */
  async raiseGridFundedSeen(agentId: string, sightings: readonly { tokenId: string; block: number }[]): Promise<void> {
    for (const s of sightings) {
      if (this.#sql !== null) { await this.#sql.query(`update agentic_grid_rungs set funded_seen_block=greatest(funded_seen_block,$3),updated_at=${CLOCK} where agent_id=$1 and token_id=$2`, [agentId, s.tokenId, s.block]); continue; }
      await this.#locked(async () => { const r = this.#gridRungs.get(`${agentId}|${s.tokenId}`); if (r !== undefined && s.block > r.fundedSeenBlock) { r.fundedSeenBlock = s.block; r.updatedAt = this.#now(); } });
    }
  }
  /**
   * 7.9 (W01, X01, X02, Y06): one inventory pass at finalized head F, applied only when F is not older than the run's watermark (a null
   * watermark, a higher head, or the same head with the same hash), in one transaction with the watermark write. Each update names the
   * state it read; a move to `closed` also requires F at or above `funded_seen_block` and, with an exit receipt, `exited_block`.
   */
  async applyGridInventory(agentId: string, F: { number: number; hash: Hex }, updates: readonly GridInventoryUpdate[]): Promise<boolean> {
    if (this.#sql !== null) return this.#sql.transaction(async tx => {
      const mark = await tx.query(`update agentic_grid_runs set inv_block=$2,inv_hash=$3,updated_at=${CLOCK} where agent_id=$1
        and not exists(select 1 from agentic_orders witness where witness.agent_id=$1 and ${GRID_INVENTORY_BLOCK_SQL})
        and (inv_block is null and inv_hash is null or inv_block<$2 or inv_block=$2 and inv_hash=$3) returning agent_id`, [agentId, F.number, F.hash]);
      if (mark.rows.length !== 1) return false;
      for (const u of updates) {
        await tx.query(`update agentic_grid_rungs set inv_last_block=coalesce($4,inv_last_block),inv_last_funded=coalesce($5,inv_last_funded),
          funded_seen_block=case when $5::boolean then greatest(funded_seen_block,$3) else funded_seen_block end,
          state=case when $6::text is null then state when $6='closed' and ($3<funded_seen_block or exited_block is not null and $3<exited_block) then state else $6 end,
          close_reason=case when $6::text='closed' and $3>=funded_seen_block and (exited_block is null or $3>=exited_block) then $7 else close_reason end,
          closed_by=case when $6::text='closed' and $3>=funded_seen_block and (exited_block is null or $3>=exited_block) then $8 else closed_by end,
          updated_at=${CLOCK} where agent_id=$1 and token_id=$2 and state=$9`,
          [agentId, u.tokenId, F.number, u.read ? F.number : null, u.read ? u.funded : null, u.to ?? null, u.closeReason ?? null, u.to === "closed" ? `inventory:${F.number}` : null, u.from]);
      }
      return true;
    });
    return this.#locked(async () => {
      const run = this.#gridRuns.get(agentId);
      if (run === undefined || [...this.#orders.values()].some(o => o.agentId === agentId && gridInventoryBlockedBy(o)) || !(run.invBlock === null && run.invHash === null || run.invBlock !== null && run.invBlock < F.number || run.invBlock === F.number && run.invHash === F.hash)) return false;
      Object.assign(run, { invBlock: F.number, invHash: F.hash, updatedAt: this.#now() });
      for (const u of updates) {
        const r = this.#gridRungs.get(`${agentId}|${u.tokenId}`);
        if (r === undefined || r.state !== u.from) continue;
        if (u.read) { r.invLastBlock = F.number; r.invLastFunded = u.funded; if (u.funded && F.number > r.fundedSeenBlock) r.fundedSeenBlock = F.number; }
        if (u.to !== undefined && !(u.to === "closed" && (F.number < r.fundedSeenBlock || r.exitedBlock !== null && F.number < r.exitedBlock))) {
          r.state = u.to;
          if (u.to === "closed") { r.closeReason = u.closeReason ?? null; r.closedBy = `inventory:${F.number}`; }
        }
        r.updatedAt = this.#now();
      }
      return true;
    });
  }
  /**
   * 6.5, 9.2, 9.3 (T02): the close request, under the wallet's advisory lock: an idempotent upsert that moves `arming` or `armed` to
   * `closing`, never moves `closed` or `stranded`, keeps the first cause. `ending` (Remove, a confirmed revocation) moves the wallet
   * `bound` to `ending` in the same transaction, keeping the ciphertext; `revoked` also writes `revoked_at` (9.3).
   */
  async requestGridClose(agentId: string, W: Address, cause: GridCloseCause, opts: { ending?: { pairingId: string; version?: number; sessionId?: string }; revoked?: boolean } = {}):
    Promise<{ run: GridRun | null; wallet: AgenticWallet | null }> {
    if (this.#sql !== null) return this.#sql.transaction(async tx => {
      await AgenticStore.#gridLock(tx, W);
      let wallet: AgenticWallet | null = null;
      if (opts.ending !== undefined) {
        const session = `($3::text is null or exists(select 1 from agentic_owner_sessions s where s.session_id=$3::text and s.wallet_address=w.wallet_address
          and s.revoked_at is null and n.ms<s.expires_at and n.ms<s.key_received_at+${OWNER_FRESH_MS}))`;
        const w = await tx.query<Record<string, unknown>>(`with n as materialized (select ${CLOCK} as ms) update agentic_wallets w set state='ending',
          end_blockers=jsonb_build_object('atMs',n.ms,'settingsHold',settings_hold is not null,'paused',exists(select 1 from agent_pause p where p.agent_id=w.agent_id),
            'halted',exists(select 1 from global_halt where id='global'),
            'heldObligations',(select count(*) from agentic_orders o where o.wallet_address=w.wallet_address and (o.outcome='open' or o.fill_check='pending'))),
          version=version+1,updated_at=n.ms from n where w.pairing_id=$1 and w.state='bound' and ($2::integer is null or w.version=$2)
          and w.hire_params->'settings'->>'tradeMode'='grid' and ${session} returning w.*`, [opts.ending.pairingId, opts.ending.version ?? null, opts.ending.sessionId ?? null]);
        if (w.rows[0] === undefined) return { run: null, wallet: null };
        wallet = decoded<AgenticWallet>(w.rows[0], WC);
      }
      const r = await tx.query<Record<string, unknown>>(`with n as materialized (select ${CLOCK} as ms) insert into agentic_grid_runs (agent_id,wallet_address,phase,close_requested_at,close_cause,revoked_at,created_at,updated_at)
        select $1,$2,'closing',n.ms,$3,case when $4::boolean then n.ms else null end,n.ms,n.ms from n
        on conflict (agent_id) do update set phase=case when agentic_grid_runs.phase in ('arming','armed') then 'closing' else agentic_grid_runs.phase end,
          close_requested_at=case when agentic_grid_runs.phase in ('closed','stranded') then agentic_grid_runs.close_requested_at else coalesce(agentic_grid_runs.close_requested_at,excluded.close_requested_at) end,
          close_cause=case when agentic_grid_runs.phase in ('closed','stranded') then agentic_grid_runs.close_cause else coalesce(agentic_grid_runs.close_cause,excluded.close_cause) end,
          revoked_at=case when $4::boolean then coalesce(agentic_grid_runs.revoked_at,excluded.revoked_at) else agentic_grid_runs.revoked_at end,
          updated_at=excluded.updated_at returning agentic_grid_runs.*`, [agentId, W, cause, opts.revoked === true]);
      return { run: gridDecoded<GridRun>(r.rows[0]!, GRR, GRID_RUN_NUMBERS), wallet };
    });
    return this.#locked(async () => {
      const now = this.#now();
      let wallet: AgenticWallet | null = null;
      if (opts.ending !== undefined) {
        const w = this.#wallets.get(opts.ending.pairingId), s = opts.ending.sessionId === undefined ? null : this.#ownerSessions.get(opts.ending.sessionId);
        if (w === undefined || w.state !== "bound" || opts.ending.version !== undefined && w.version !== opts.ending.version || w.hireParams?.settings.tradeMode !== "grid"
          || opts.ending.sessionId !== undefined && (s == null || s.walletAddress !== w.walletAddress || s.revokedAt !== null || now >= s.expiresAt || now >= s.keyReceivedAt + OWNER_FRESH_MS)) return { run: null, wallet: null };
        const [paused, halted] = await Promise.all([this.#sources.killswitch.isAgentPaused(w.agentId!, w.walletAddress!), this.#sources.killswitch.isHalted()]);
        Object.assign(w, { state: "ending", version: w.version + 1, updatedAt: now, endBlockers: { atMs: now, settingsHold: w.settingsHold !== null, paused, halted,
          heldObligations: [...this.#orders.values()].filter(o => o.walletAddress === w.walletAddress && (o.outcome === "open" || o.fillCheck === "pending")).length } });
        wallet = structuredClone(w);
      }
      const run = this.#gridRuns.get(agentId) ?? gridRunRow(agentId, W, "closing", now);
      if (run.phase !== "closed" && run.phase !== "stranded") {
        if (run.phase === "arming" || run.phase === "armed") run.phase = "closing";
        run.closeRequestedAt ??= now; run.closeCause ??= cause;
      }
      if (opts.revoked === true) run.revokedAt ??= now;
      run.updatedAt = now; this.#gridRuns.set(agentId, run);
      return { run: structuredClone(run), wallet };
    });
  }
  /**
   * 9.2 (U04): Remove. The mode is read from `hire_params -> settings ->> 'tradeMode'` (never the ciphertext); a grid hire's close request
   * moves the wallet to `ending` in the same transaction under the session checks of `endHireByOwner`; any other hire is `endHireByOwner`.
   */
  async removeByOwner(input: { pairingId: string; version: number; sessionId: string }): Promise<{ state: AgenticWallet["state"]; agentId: string | null; grid: boolean } | null> {
    const mode = this.#sql !== null
      ? (await this.#sql.query<{ mode: string | null; agent_id: string | null; wallet_address: Address | null }>("select hire_params->'settings'->>'tradeMode' as mode,agent_id,wallet_address from agentic_wallets where pairing_id=$1", [input.pairingId])).rows[0]
      : ((w: AgenticWallet | undefined) => w === undefined ? undefined : { mode: w.hireParams?.settings.tradeMode ?? null, agent_id: w.agentId, wallet_address: w.walletAddress })(this.#wallets.get(input.pairingId));
    if (mode === undefined) return null;
    if (mode.mode === "lp" || mode.mode === "lending") {
      if (this.#sql !== null) {
        const result = await this.#sql.query<{ agent_id: string }>(`with n as materialized (select ${CLOCK} as ms)
          update agentic_wallets w set state='ending',end_reason='owner-removed',version=version+1,updated_at=n.ms from n
          where w.pairing_id=$1 and w.version=$2 and w.state='bound' and w.hire_params->'settings'->>'tradeMode'=$4
          and exists(select 1 from agentic_owner_sessions s where s.session_id=$3 and s.wallet_address=w.wallet_address and s.revoked_at is null
            and n.ms<s.expires_at and n.ms<s.key_received_at+${OWNER_FRESH_MS}) returning w.agent_id`, [input.pairingId, input.version, input.sessionId, mode.mode]);
        return result.rows[0] === undefined ? null : { state: "ending", agentId: result.rows[0].agent_id, grid: true };
      }
      return this.#locked(async () => {
        const w = this.#wallets.get(input.pairingId), s = this.#ownerSessions.get(input.sessionId), now = this.#now();
        if (w?.state !== "bound" || w.version !== input.version || s === undefined || s.walletAddress !== w.walletAddress
          || s.revokedAt !== null || now >= s.expiresAt || now >= s.keyReceivedAt + OWNER_FRESH_MS) return null;
        Object.assign(w, { state: "ending", endReason: "owner-removed", version: w.version + 1, updatedAt: now });
        return { state: "ending", agentId: w.agentId, grid: true };
      });
    }
    if (mode.mode !== "grid") { const ended = await this.endHireByOwner(input); return ended === null ? null : { ...ended, grid: false }; }
    if (mode.agent_id === null || mode.wallet_address === null) return null;
    const out = await this.requestGridClose(mode.agent_id, mode.wallet_address, "owner-removed", { ending: input });
    return out.wallet === null ? null : { state: out.wallet.state, agentId: out.wallet.agentId, grid: true };
  }
  /**
   * 5.4 (T05): the grid lane's fence acquisition (a replacement of another holder's expired fence revokes that holder's send permission), under
   * the wallet's advisory lock, so it is ordered strictly before or after any `GRID_SEND_SQL`. Retried for at most 5 s, as `acquireAgenticFence`.
   */
  async acquireGridFence(W: Address, holder: string): Promise<AgenticFence | null> {
    W = agenticAddress(W);
    const start = process.hrtime.bigint();
    do {
      const fence = this.#sql === null ? await this.acquireFence(W, holder) : await this.#sql.transaction(async tx => {
        await AgenticStore.#gridLock(tx, W);
        const result = await tx.query<Record<string, unknown>>(`insert into agentic_wallet_fences(wallet_address,token,holder,lease_until)
          values($1,1,$2,${CLOCK}+120000) on conflict(wallet_address) do update set token=agentic_wallet_fences.token+1,holder=$2,lease_until=${CLOCK}+120000
          where agentic_wallet_fences.lease_until<${CLOCK} returning *`, [W, holder]);
        return result.rows[0] === undefined ? null : decoded<AgenticFence>(result.rows[0], FC);
      });
      if (fence !== null) return fence;
      await new Promise<void>(resolve => setTimeout(resolve, 100));
    } while (Number(process.hrtime.bigint() - start) < 5_000_000_000);
    return null;
  }
  /** 9.3 (T01): a confirmed revocation of a grid hire: `revoked_at`, `bound` to `ending` keeping the ciphertext, the close request `revoked`. */
  async markGridRevoked(row: AgenticWallet): Promise<AgenticWallet | null> {
    if (row.agentId === null || row.walletAddress === null) return null;
    // The version CAS of the `bound` to `ending` move is retried once on a fresh read, so a concurrent write never leaves a revoked hire bound.
    for (let attempt = 0, current: AgenticWallet | null = row; attempt < 2 && current?.state === "bound"; attempt += 1, current = await this.getWallet(row.pairingId)) {
      const out = await this.requestGridClose(row.agentId, row.walletAddress, "revoked", { ending: { pairingId: row.pairingId, version: current.version }, revoked: true });
      if (out.wallet !== null) return out.wallet;
    }
    await this.requestGridClose(row.agentId, row.walletAddress, "revoked", { revoked: true });
    return this.getWallet(row.pairingId);
  }
  /**
   * 9.1: the ONE terminal operation of a grid hire, in one transaction under the wallet's advisory lock: the run `closed` with no `open`
   * or `residual` row, or `stranded`; no order of the wallet open or `fill_check = 'pending'` except a held `grid-approve` of this hire;
   * no pending intent. `stranded` ends `owner-signed-out` (W10); `closed` maps its cause. Null while it must wait.
   */
  async endGridHire(row: AgenticWallet): Promise<AgenticWallet | null> {
    if (row.agentId === null || row.walletAddress === null) return null;
    if (this.#sql !== null) return this.#sql.transaction(async tx => {
      await AgenticStore.#gridLock(tx, row.walletAddress!);
      const r = await tx.query<Record<string, unknown>>(`with n as materialized (select ${CLOCK} as ms), g as (select phase,close_cause from agentic_grid_runs where agent_id=$2)
        update agentic_wallets w set state='ended',session_ciphertext=null,end_stage='key-deleted',version=version+1,updated_at=n.ms,
          end_reason=(select case when g.phase='stranded' then 'owner-signed-out' when g.close_cause='term-end' then 'term-ended' when g.close_cause='owner-removed' then 'owner-removed'
            else 'owner-signed-out' end from g)
        from n where w.pairing_id=$1 and w.state='ending' and w.agent_id=$2
          and exists(select 1 from g where g.phase='stranded' or g.phase='closed' and not exists(select 1 from agentic_grid_rungs x where x.agent_id=$2 and x.state in ('open','residual')))
          and not exists(select 1 from agentic_orders witness where witness.agent_id=$2 and ${GRID_LATEST_NONFINAL_SQL})
          and not exists(select 1 from agentic_orders o where o.wallet_address=w.wallet_address and (o.outcome='open' or o.fill_check='pending')
            and not (o.kind='grid-approve' and o.agent_id=$2 and o.outcome='open' and o.hold_reason is not null and o.fill_check<>'pending'))
          and not exists(select 1 from trade_intents t where t.state='pending' and t.agent_id in (select h.agent_id from agentic_wallets h where h.wallet_address=w.wallet_address and h.agent_id is not null))
        returning w.*`, [row.pairingId, row.agentId]);
      return r.rows[0] === undefined ? null : decoded<AgenticWallet>(r.rows[0], WC);
    });
    return this.#locked(async () => {
      const w = this.#wallets.get(row.pairingId), run = this.#gridRuns.get(row.agentId!), now = this.#now();
      if (w === undefined || w.state !== "ending" || w.agentId !== row.agentId || run === undefined || this.#gridArmLatestBlocked(row.agentId!)) return null;
      if (!(run.phase === "stranded" || run.phase === "closed" && ![...this.#gridRungs.values()].some(r => r.agentId === row.agentId && (r.state === "open" || r.state === "residual")))) return null;
      if ([...this.#orders.values()].some(o => o.walletAddress === w.walletAddress && (o.outcome === "open" || o.fillCheck === "pending")
        && !(o.kind === "grid-approve" && o.agentId === row.agentId && o.outcome === "open" && o.holdReason !== null && o.fillCheck !== "pending"))) return null;
      for (const h of [...this.#wallets.values()].filter(h => h.walletAddress === w.walletAddress && h.agentId !== null)) {
        if ((await this.#sources.intents.listUnsettled(w.walletAddress!, h.agentId!)).length !== 0) return null;
      }
      const reason = run.phase === "stranded" ? "owner-signed-out" : run.closeCause === "term-end" ? "term-ended" : run.closeCause === "owner-removed" ? "owner-removed" : "owner-signed-out";
      Object.assign(w, { state: "ended", sessionCiphertext: null, endStage: "key-deleted", endReason: reason, version: w.version + 1, updatedAt: now });
      return structuredClone(w);
    });
  }
  /** 5.4 (memory twin of GRID_MATRIX): the same conjuncts, read inside the one locked turn (the kill switch included, 5.4). */
  async #gridMatrix(o: AgenticOrder, claimant: string, digest: string | null, now: number, gridShiftLatest: boolean): Promise<boolean> {
    const close = o.kind === "grid-close", wallet = [...this.#wallets.values()].find(w => w.agentId === o.agentId && w.walletAddress === o.walletAddress);
    const run = this.#gridRuns.get(o.agentId), instance = this.#instances.get(claimant);
    if (wallet === undefined || wallet.sessionCiphertext === null || run === undefined || run.revokedAt !== null || instance === undefined || digest === null || o.gridDigest !== digest) return false;
    if (isGridArmOrder(o) && wallet.probe?.firstUAtMs != null) return false;
    if (close ? !["bound", "ending"].includes(wallet.state) : !(wallet.state === "bound" && wallet.settingsHold === null && wallet.entriesStopped === null
      && wallet.entryCutoffMs !== null && now + 5_000 < wallet.entryCutoffMs)) return false;
    const phase = o.kind === "grid-approve" ? ["arming", "armed"] : o.kind === "grid-arm" ? ["arming"] : o.kind === "grid-shift" ? ["armed"] : ["closing"];
    if (!phase.includes(run.phase) || instance.service !== "trade-worker" || instance.retiredAt !== null || instance.heartbeatAt < now - 30_000) return false;
    if (this.#gridArmLatestBlocked(o.agentId, run.phase === "arming" && isGridArmOrder(o) || gridShiftLatest && run.phase === "armed" && gridShiftLatestScope(o) !== undefined)) return false;
    const [agent, halted, paused] = await Promise.all([this.#sources.agents.getAgentById(o.agentId), this.#sources.killswitch.isHalted(), this.#sources.killswitch.isAgentPaused(o.agentId, o.walletAddress)]);
    if (agent?.custodyModel !== "binance-agentic" || !(agent.status === "armed" || close && agent.status === "revoked") || halted || !close && paused) return false;
    if ([...this.#orders.values()].some(x => x.walletAddress === o.walletAddress && (x.fillCheck === "pending" || x.idempotencyKey !== o.idempotencyKey && x.outcome === "open"
      && !(close && x.kind === "grid-approve" && x.agentId === o.agentId && x.holdReason !== null)))) return false;
    for (const w of [...this.#wallets.values()].filter(w => w.walletAddress === o.walletAddress && w.agentId !== null)) {
      if ((await this.#sources.intents.listUnsettled(o.walletAddress, w.agentId!)).length !== 0) return false;
    }
    return true;
  }
}

/* ---- Grid rows (GRID-SPEC 5.2, 5.3): columns, decoding, the seal conditionals ---- */

const GRR = { agentId: "agent_id", walletAddress: "wallet_address", phase: "phase", armStockRaw: "arm_stock_raw", armQuoteRaw: "arm_quote_raw", armBlock: "arm_block",
  armSqrtPrice: "arm_sqrt_price", mBuyRaw: "m_buy_raw", mSellRaw: "m_sell_raw", ceilingUsdcRaw: "ceiling_usdc_raw", ceilingStockRaw: "ceiling_stock_raw",
  standingUsdcRaw: "standing_usdc_raw", standingStockRaw: "standing_stock_raw", closeRequestedAt: "close_requested_at", closeCause: "close_cause", invBlock: "inv_block",
  invHash: "inv_hash", revokedAt: "revoked_at", createdAt: "created_at", updatedAt: "updated_at" } satisfies Record<keyof GridRun, string>;
const GRG = { agentId: "agent_id", tokenId: "token_id", walletAddress: "wallet_address", role: "role", tickLower: "tick_lower", tickUpper: "tick_upper", liquidity: "liquidity",
  openedBlock: "opened_block", state: "state", closeReason: "close_reason", openedBy: "opened_by", exitedBy: "exited_by", exitedBlock: "exited_block", closedBy: "closed_by",
  fundedSeenBlock: "funded_seen_block", invLastBlock: "inv_last_block", invLastFunded: "inv_last_funded", evBlock: "ev_block", evBlockTs: "ev_block_ts", evFirstSeen: "ev_first_seen",
  evPrevBlock: "ev_prev_block", evPrevBlockTs: "ev_prev_block_ts", evPrevFirstSeen: "ev_prev_first_seen", evSide: "ev_side", evCross: "ev_cross", evRelation: "ev_relation",
  evDigest: "ev_digest", seenAt: "seen_at", createdAt: "created_at", updatedAt: "updated_at" } satisfies Record<keyof GridRung, string>;
const GRID_RUN_NUMBERS: ReadonlySet<string> = new Set(["armBlock", "closeRequestedAt", "invBlock", "revokedAt", "createdAt", "updatedAt"]);
const GRID_RUNG_NUMBERS: ReadonlySet<string> = new Set(["tickLower", "tickUpper", "openedBlock", "exitedBlock", "fundedSeenBlock", "invLastBlock", "evBlock", "evBlockTs", "evFirstSeen",
  "evPrevBlock", "evPrevBlockTs", "evPrevFirstSeen", "evCross", "seenAt", "createdAt", "updatedAt"]);
const GRID_EVIDENCE_KEYS: ReadonlySet<string> = new Set(["evBlock", "evBlockTs", "evFirstSeen", "evPrevBlock", "evPrevBlockTs", "evPrevFirstSeen", "evSide", "evCross", "evRelation", "evDigest", "seenAt"]);
/** Numeric amounts and ids stay decimal strings (`decoded()` would run `Number()` on nothing here); block numbers and times are safe integers. */
function gridDecoded<T>(row: Record<string, unknown>, columns: Readonly<Record<string, string>>, numbers: ReadonlySet<string>): T {
  return Object.fromEntries(Object.entries(columns).map(([key, column]) => {
    const value = row[column];
    return [key, value === null || value === undefined ? null : numbers.has(key) ? Number(value) : typeof value === "number" || typeof value === "bigint" ? String(value) : value];
  })) as T;
}
function compareGridTokenId(a: GridRung, b: GridRung): number {
  const left = BigInt(a.tokenId), right = BigInt(b.tokenId);
  return left < right ? -1 : left > right ? 1 : 0;
}
function gridRunRow(agentId: string, W: Address, phase: GridPhase, now: number): GridRun {
  return { agentId, walletAddress: W, phase, armStockRaw: null, armQuoteRaw: null, armBlock: null, armSqrtPrice: null, mBuyRaw: null, mSellRaw: null, ceilingUsdcRaw: null,
    ceilingStockRaw: null, standingUsdcRaw: null, standingStockRaw: null, closeRequestedAt: null, closeCause: null, invBlock: null, invHash: null, revokedAt: null, createdAt: now, updatedAt: now };
}
export type GridSealMode = "build" | "prepare" | "late" | "marker" | "answer" | "sweep-unclaimed" | "sweep-spawned";
export type GridInventoryUpdate = { tokenId: string; from: GridRung["state"]; read: boolean; funded: boolean; to?: GridRung["state"]; closeReason?: GridRung["closeReason"] };
/** The seal conditionals of 7.2, 7.4 and 7.5, each beside `outcome = 'open'`; parameters from $5 on (an unused parameter has no type in PostgreSQL). */
function gridSealCondition(mode: GridSealMode, opts: { digest?: string; claimant?: string; fenceToken?: string; marker?: string }): { sql: string; params: unknown[] } {
  switch (mode) {
    case "build": return { sql: "o.dispatch='unclaimed' and o.grid_step is null and o.request_started_at is null", params: [] };
    case "prepare": return { sql: "o.dispatch='unclaimed' and o.grid_digest=$5::text and o.request_started_at is null", params: [opts.digest ?? null] };
    case "late": return { sql: "o.dispatch='spawned' and o.claimant=$5::text and o.fence_token=$6::bigint and o.grid_send_marker is null and o.request_started_at is null",
      params: [opts.claimant ?? null, opts.fenceToken ?? null] };
    case "marker": return { sql: "o.grid_send_marker=$5::text and o.tx_hash is null and o.response is null", params: [opts.marker ?? null] };
    case "answer": return { sql: "o.grid_send_marker=$5::text and o.request_started_at is not null and o.tx_hash is null and o.response is null", params: [opts.marker ?? null] };
    case "sweep-unclaimed": return { sql: "o.dispatch='unclaimed' and o.created_at<n.ms-60000", params: [] };
    case "sweep-spawned": return { sql: "o.dispatch='spawned' and o.grid_send_marker is null and o.request_started_at is null and o.claimed_at<n.ms-30000", params: [] };
  }
}
function gridSealMatches(mode: GridSealMode, o: AgenticOrder, now: number, opts: { digest?: string; claimant?: string; fenceToken?: string; marker?: string }): boolean {
  switch (mode) {
    case "build": return o.dispatch === "unclaimed" && o.gridStep == null && o.requestStartedAt == null;
    case "prepare": return o.dispatch === "unclaimed" && opts.digest !== undefined && o.gridDigest === opts.digest && o.requestStartedAt == null;
    case "late": return o.dispatch === "spawned" && o.claimant === opts.claimant && o.fenceToken === opts.fenceToken && o.gridSendMarker == null && o.requestStartedAt == null;
    case "marker": return opts.marker !== undefined && o.gridSendMarker === opts.marker && o.txHash === null && o.response === null;
    case "answer": return opts.marker !== undefined && o.gridSendMarker === opts.marker && o.requestStartedAt != null && o.txHash === null && o.response === null;
    case "sweep-unclaimed": return o.dispatch === "unclaimed" && o.createdAt < now - 60_000;
    case "sweep-spawned": return o.dispatch === "spawned" && o.gridSendMarker == null && o.requestStartedAt == null && o.claimedAt !== null && o.claimedAt < now - 30_000;
  }
}

/**
 * GRID-SPEC 5.4: the one matrix of `GRID_CLAIM_SQL` and `GRID_SEND_SQL` ($1 key, $2 claimant, $3 fence token, $4 digest). Common: the key
 * present, `revoked_at is null` (T01), no halt, no pending intent, no pending fill check of the wallet, a live trade-worker (never the gate
 * tool, invariant 13), the digest; per kind the wallet state, run phase, agent status, pause, settings hold, `entries_stopped` (T03), time,
 * and the other open orders of the wallet (a close may sit beside a held approve of its hire).
 */
const GRID_LATEST_VALID_SQL = gridLatestValidSql("witness.");
const GRID_LATEST_NONFINAL_SQL = gridLatestNonfinalSql("witness.");
/** Hotfix 2026-12-02, `gridInventoryBlockedBy`'s SQL: every nonfinal witness except a valid pending shift or refill witness. */
const GRID_INVENTORY_BLOCK_SQL = `${GRID_LATEST_NONFINAL_SQL} and not (${gridLatestValidSql("witness.")}
  and witness.evidence->'gridArmLatest' ? 'scope' and (witness.evidence->'gridArmLatest'->>'state')='pending')`;
const GRID_MATRIX = `exists(select 1 from agentic_wallets w where w.agent_id=o.agent_id and w.wallet_address=o.wallet_address and w.session_ciphertext is not null
   and (o.kind='grid-close' and w.state in ('bound','ending')
     or o.kind<>'grid-close' and w.state='bound' and w.settings_hold is null and w.entries_stopped is null and n.ms+5000<w.entry_cutoff_ms)
   and (not coalesce(${GRID_OPENING_RAW_SQL("o.")},false) or w.probe->>'firstUAtMs' is null))
 and exists(select 1 from agentic_grid_runs r where r.agent_id=o.agent_id and r.revoked_at is null
   and (o.kind='grid-approve' and r.phase in ('arming','armed') or o.kind='grid-arm' and r.phase='arming' or o.kind='grid-shift' and r.phase='armed' or o.kind='grid-close' and r.phase='closing'))
 and exists(select 1 from agents a where a.id=o.agent_id and a.custody_model='binance-agentic' and (a.status='armed' or o.kind='grid-close' and a.status='revoked'))
 and not exists(select 1 from global_halt where id='global')
 and (o.kind='grid-close' or not exists(select 1 from agent_pause p where p.agent_id=o.agent_id))
 and exists(select 1 from agentic_instances i where i.instance_id=$2 and i.service='trade-worker' and i.retired_at is null and i.heartbeat_at>=n.ms-30000)
 and o.grid_digest is not null and o.grid_digest=$4::text
 and not exists(select 1 from agentic_orders witness where witness.agent_id=o.agent_id and ${GRID_LATEST_NONFINAL_SQL}
   and not (${GRID_LATEST_VALID_SQL} and coalesce(witness.evidence->'gridArmLatest'->>'state'='pending',false)
     and exists(select 1 from agentic_grid_runs r where r.agent_id=o.agent_id
       and (r.phase='arming' and ${GRID_OPENING_RAW_SQL("o.")} or r.phase='armed' and $6::boolean and ${GRID_SHIFT_SCOPE_SQL("o.")} is not null))))
 and not exists(select 1 from trade_intents t where t.state='pending' and t.agent_id in (select h.agent_id from agentic_wallets h where h.wallet_address=o.wallet_address and h.agent_id is not null))
 and not exists(select 1 from agentic_orders x where x.wallet_address=o.wallet_address and x.fill_check='pending')
 and not exists(select 1 from agentic_orders x where x.wallet_address=o.wallet_address and x.idempotency_key<>o.idempotency_key and x.outcome='open'
   and not (o.kind='grid-close' and x.kind='grid-approve' and x.agent_id=o.agent_id and x.hold_reason is not null))`;

/**
 * GRID-SPEC 5.4: the claim. Beside the matrix: `unclaimed`, open, created within 60 s, a PENDING journal row, the write-slot grant within
 * `BANKR_WRITE_GRANT_EXPIRY_MS` ($5), no future `next_write_at` on any row of the wallet for every kind, the close included (U14), and the
 * claimant's fence with at least 105 s of lease. It sets `spawned` (U02). Placed before `AGENTIC_CLAIM_SQL`, outside its pinned text.
 */
export const GRID_CLAIM_SQL = `with n as materialized (select ${CLOCK} as ms)
update agentic_orders o set dispatch='spawned',claimed_at=n.ms,claimant=$2,fence_token=$3,updated_at=n.ms
from n where o.idempotency_key=$1 and o.kind in ('grid-approve','grid-arm','grid-shift','grid-close') and o.dispatch='unclaimed' and o.outcome='open'
 and o.created_at>=n.ms-60000 and o.request_started_at is null and o.grid_send_marker is null
 and exists(select 1 from execution_journal j where j.idempotency_key=o.idempotency_key and j.state='PENDING')
 and n.ms<=$5::bigint+${BANKR_WRITE_GRANT_EXPIRY_MS}
 and not exists(select 1 from agentic_wallets x where x.wallet_address=o.wallet_address and x.next_write_at>n.ms)
 and exists(select 1 from agentic_wallet_fences f where f.wallet_address=o.wallet_address and f.holder=$2 and f.token=$3 and f.lease_until>=n.ms+105000)
 and ${GRID_MATRIX} returning o.*`;

/**
 * GRID-SPEC 5.4, 7.3: the one-time send permission. It consumes the claim: `request_started_at` and the marker from null (V09), `spawned`,
 * the same claimant and fence token, claimed within 5 s, the live fence row with at least 65 s of lease, the matrix again. Run by
 * `sendGridOrder` after the wallet's advisory lock, as its own statement.
 */
const GRID_SEND_CROSS_REQUIRED = `($6::boolean and (o.kind='grid-shift' and o.grid_step->>'kind'='grid-shift'
  or o.kind='grid-approve' and o.grid_step->>'kind'='grid-approve' and o.grid_step->>'purpose'='refill'
    and coalesce(o.grid_step->'refill'->>'kind'='cross',false)))`;
const GRID_SEND_TRIGGER = `(case when o.kind='grid-shift' then o.grid_step->'witness' else o.grid_step->'refill'->'witness' end)`;
export const GRID_SEND_SQL = `with n as materialized (select ${CLOCK} as ms)
update agentic_orders o set request_started_at=n.ms,grid_send_marker=$5,grid_dispatch_witness=$7::jsonb,updated_at=n.ms
from n where o.idempotency_key=$1 and o.kind in ('grid-approve','grid-arm','grid-shift','grid-close') and o.dispatch='spawned' and o.outcome='open'
 and o.request_started_at is null and o.grid_send_marker is null and o.claimant=$2 and o.fence_token=$3 and o.claimed_at>=n.ms-5000
 and (${GRID_SEND_CROSS_REQUIRED} and n.ms between $8::bigint and $9::bigint and $7::jsonb is not null
   and $7::jsonb->>'tokenId'=${GRID_SEND_TRIGGER}->>'tokenId' and $7::jsonb->>'role'=${GRID_SEND_TRIGGER}->>'role'
   and $7::jsonb->'range'=${GRID_SEND_TRIGGER}->'range' and $7::jsonb->'latest'->>'scope'=${GRID_SEND_TRIGGER}->'latest'->>'scope'
   or not ${GRID_SEND_CROSS_REQUIRED} and $7::jsonb is null)
 and exists(select 1 from agentic_wallet_fences f where f.wallet_address=o.wallet_address and f.holder=$2 and f.token=$3 and f.lease_until>=n.ms+65000)
 and ${GRID_MATRIX} returning o.*`;

/**
 * CORE-SPEC 8.1: the grant statement; `n.ms` is the one database-clock instant both the comparison and the write use.
 * Placed before `AGENTIC_CLAIM_SQL`, outside the pinned claim text (`agentic.earn.claim` CL6, `agentic.dca.store` PIN2).
 */
export const BANKR_WRITE_SLOT_SQL = `with n as materialized (select ${CLOCK} as ms)
insert into bankr_write_slots (id, last_at) select 'global', n.ms from n
on conflict (id) do update set last_at = excluded.last_at
where bankr_write_slots.last_at <= excluded.last_at - ${BANKR_WRITE_SPACING_MS}
returning last_at`;

/** AGENTIC-EARN-SPEC 3.12: the earn claim. A deposit needs a bound hire with no hold, entries open and more than 24 h before the end; a redeem also runs while `ending`, on a revoked agent and under a hold, up to 30 min before the Binance maximum sign-in time. */
export const EARN_CLAIM_SQL = `with n as materialized (select ${CLOCK} as ms)
update agentic_orders o set dispatch='spawned',claimed_at=n.ms,claimant=$2,fence_token=$3,updated_at=n.ms,
 claim_deadline=(select case when o.kind='earn-deposit' then w.hire_end_ms-86400000
   else (w.hire_facts->>'signInMaxTimeMs')::bigint-1800000 end from agentic_wallets w where w.agent_id=o.agent_id)
from n where o.idempotency_key=$1 and o.kind=$4 and o.kind in ('earn-deposit','earn-redeem')
 and o.dispatch='unclaimed' and o.outcome='open' and o.created_at>=n.ms-60000
 and exists(select 1 from agentic_instances i where i.instance_id=$2 and i.service in ('trade-worker','agentic-gate') and i.retired_at is null and i.heartbeat_at>=n.ms-30000)
 and exists(select 1 from agentic_wallet_fences f where f.wallet_address=o.wallet_address and f.holder=$2 and f.token=$3 and f.lease_until>=n.ms+75000)
 and exists(select 1 from agentic_wallets w where w.agent_id=o.agent_id and w.wallet_address=o.wallet_address
   and w.hire_facts->'earn' is not null and w.session_ciphertext is not null
   and (o.kind='earn-deposit' and w.state='bound' and w.settings_hold is null and w.entries_stopped is null
        and w.drain_requested_at is null and n.ms+5000<w.hire_end_ms-86400000
     or o.kind='earn-redeem' and w.state in ('bound','ending') and n.ms+5000<(w.hire_facts->>'signInMaxTimeMs')::bigint-1800000))
 and exists(select 1 from agents a where a.id=o.agent_id and a.custody_model='binance-agentic'
   and (a.status='armed' or o.kind='earn-redeem' and a.status='revoked'))
 and not exists(select 1 from global_halt where id='global') and not exists(select 1 from agent_pause p where p.agent_id=o.agent_id)
 and not exists(select 1 from agentic_orders x where x.wallet_address=o.wallet_address and x.idempotency_key<>o.idempotency_key and (x.outcome='open' or x.fill_check='pending'))
 and not exists(select 1 from trade_intents i where i.state='pending' and i.agent_id in (select h.agent_id from agentic_wallets h where h.wallet_address=o.wallet_address and h.agent_id is not null)) returning o.*`;

export const AGENTIC_CLAIM_SQL = `with n as materialized (select ${CLOCK} as ms)
update agentic_orders o set dispatch='spawned',claimed_at=n.ms,claimant=$2,fence_token=$3,anchor_block=$6::bigint,
 claim_deadline=(select case when o.kind='swap' and o.side='buy' then w.entry_cutoff_ms else w.hire_end_ms end from agentic_wallets w where w.agent_id=o.agent_id),updated_at=n.ms
from n where o.idempotency_key=$1 and o.kind=$4 and o.dispatch='unclaimed' and o.outcome='open'
 and (o.kind='x402-sign' or o.quote_at>=n.ms-30000)
 and ($5::bigint is null and o.bankr_request is null or o.bankr_request is not null and n.ms<=$5::bigint+${BANKR_WRITE_GRANT_EXPIRY_MS})
 and not exists(select 1 from agentic_wallets x where x.wallet_address=o.wallet_address and x.next_write_at>n.ms)
 and exists(select 1 from agentic_instances i where i.instance_id=$2 and i.service in ('trade-worker','agentic-gate') and i.retired_at is null and i.heartbeat_at>=n.ms-30000)
 and exists(select 1 from agentic_wallet_fences f where f.wallet_address=o.wallet_address and f.holder=$2 and f.token=$3 and f.lease_until>=n.ms+case when o.kind<>'swap' then 75000 when o.bankr_request is null then 35000 else 105000 end)
 and exists(select 1 from agentic_wallets w where w.agent_id=o.agent_id and w.state='bound' and w.settings_hold is null
   and (o.kind='x402-sign' or o.side='sell' or (w.entries_stopped is null and w.drain_requested_at is null))
   and n.ms+5000<case when o.kind='swap' and o.side='buy' then w.entry_cutoff_ms else w.hire_end_ms end)
 and exists(select 1 from agents a where a.id=o.agent_id and a.status='armed' and a.custody_model='binance-agentic')
 and not exists(select 1 from global_halt where id='global') and not exists(select 1 from agent_pause p where p.agent_id=o.agent_id)
 and (o.kind='x402-sign' or exists(select 1 from execution_journal j where j.idempotency_key=o.idempotency_key and j.state='PENDING'))
 and not exists(select 1 from agentic_orders x where x.wallet_address=o.wallet_address and x.idempotency_key<>o.idempotency_key and (x.outcome='open' or x.fill_check='pending'))
 and not exists(select 1 from agentic_orders x where x.wallet_address=o.wallet_address and ${haltSql("x")})
 and not exists(select 1 from trade_intents i where i.state='pending' and i.decision_id is distinct from o.decision_id and i.agent_id in (select h.agent_id from agentic_wallets h where h.wallet_address=o.wallet_address and h.agent_id is not null)) returning o.*`;

export const AGENTIC_PAY_CHECK_SQL = `with n as materialized (select ${CLOCK} as ms)
select w.agent_id from agentic_wallets w,n where w.agent_id=$1 and w.state='bound' and w.settings_hold is null and n.ms+5000<w.hire_end_ms
 and exists(select 1 from agentic_instances i where i.instance_id=$2 and i.service in ('trade-worker','agentic-gate') and i.retired_at is null and i.heartbeat_at>=n.ms-30000)
 and exists(select 1 from agentic_wallet_fences f where f.wallet_address=w.wallet_address and f.holder=$2 and f.token=$3 and f.lease_until>=n.ms+30000)
 and exists(select 1 from agents a where a.id=w.agent_id and a.status='armed' and a.custody_model='binance-agentic')
 and not exists(select 1 from global_halt where id='global') and not exists(select 1 from agent_pause p where p.agent_id=w.agent_id)
 and not exists(select 1 from agentic_orders x where x.wallet_address=w.wallet_address and x.idempotency_key is distinct from $4 and (x.outcome='open' or x.fill_check='pending'))
 and not exists(select 1 from agentic_orders x where x.wallet_address=w.wallet_address and ${haltSql("x")})
 and not exists(select 1 from trade_intents i where i.state='pending' and i.agent_id in (select h.agent_id from agentic_wallets h where h.wallet_address=w.wallet_address and h.agent_id is not null))`;
