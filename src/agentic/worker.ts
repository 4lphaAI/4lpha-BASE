import type { Address } from "viem";
import { scheduleAnchorMs, scheduleLedger, type ScheduleIntervalSec } from "../trade/schedule.js";
import { isFinalityCandidate } from "./domain.js";
import type { AgentStore } from "../store/agents.js";
import type { TradeSettingsRecord, TradeSettingsStore } from "../store/tradeSettings.js";
import type { TradePositionStore } from "../store/tradePositions.js";
import type { ExecutionJournal } from "../store/journal.js";
import { runTradeWorkerOnce, type TradeExecutorInput, type TradeExecutorResult, type TradeWorkerDeps } from "../trade/worker.js";
import type { ExecuteTradeDeps } from "../trade/execute.js";
import { tradeExecutionIdentity } from "../trade/execute.js";
import { freshNativeCostFacts, nativeCostToUsdtAtomic } from "../trade/cost.js";
import { WBNB_56 } from "../ops/venues.js";
import { USDT_56 } from "../trade/settlement.js";
import { isTradeDcaSettings, isTradeGridSettings, isTradeLendingSettings, isTradeLpSettings, isTradePortfolioSettings, isTradeScheduleSettings, isTradfiAiSettings, parseTradeSettings } from "../trade/settings.js";
import { runAgenticLpStep } from "./lpLane.js";
import { runAgenticLendingStep } from "./lendingLane.js";
import { runAgenticGridStep, type GridLaneOptions } from "./gridLane.js";
import { isGridArmSwap } from "./gridArmLatest.js";
import { GRID_LATEST_SAMPLE_MS } from "./grid.js";
import type { GridChain } from "./slipstream.js";
import { agenticLastActivityMs, agenticUsesPaidIdleKeepAlive, projectAgenticSessionFacts, type AgenticWallet } from "./domain.js";
import { agenticDcaEnabled, agenticEarnEnabled, agenticMemeEnabled } from "./config.js";
import { runAgenticDcaStep } from "./dcaLane.js";
import { earnBlocksSignOut, runAgenticEarnStep } from "./earnLane.js";
import type { EarnProduct } from "./earnAdapter.js";
import { runAgenticMemeStep } from "./memeLane.js";
import { memeJevConfig } from "./memeJev.js";
import { bawConnectionSignal, type BawRunner } from "./baw.js";
import { BankrRunner, bankrCredentialRef } from "./bankr.js";
import { decryptAgenticSession, type AgenticStore } from "./store.js";
import type { AgenticInstanceManager } from "./instances.js";
import { acquireAgenticFence } from "./obligations.js";
import { committedSwapBlock, gridArmSwapAnswerHash, reconcileBankrFinality, resolveAgenticOrder, storedBankrFill, verifyAgenticSwap, type AgenticChain } from "./resolve.js";
import { executeAgenticTrade, readAgenticSettings, type AgenticExecutionDeps, type AgenticExecutionOptions } from "./execute.js";
import type { AgenticCmc } from "./cmc.js";
import { bankrScheduleQuote, createAgenticRfqStocks, createBankrRfqStocks } from "./rfq.js";
import { createBaseAi, type BaseAiInput } from "./baseAi.js";
import { createBasePortfolio } from "./basePortfolio.js";
import { BASE_CHAIN_ID, BASE_NO_DATA_PLANE, BASE_TRADE_CONFIG, BASE_USDC, BASE_WORKER_READINESS, type BaseAgenticConfig } from "./base.js";

export type AgenticLifecycleDeps = { store: AgenticStore; agents: AgentStore; settings: TradeSettingsStore;
  positions: TradePositionStore; runner: BawRunner; masterKey: Buffer; instance: AgenticInstanceManager;
  /** AGENTIC-EARN-SPEC 3.9: the chain reader of the sign-out guard of an earn hire; absent reads as a failed read, so such a hire is never signed out. */
  chain?: AgenticChain;
  /** CORE-SPEC 9.3, 4.7: the validated Base configuration; absent on every other configuration. */
  base?: BaseAgenticConfig;
  /** GRID-SPEC 6.1: the hash-pinned Base reader of the grid lane; absent, no grid step runs (a grid row's orders stay as they are). */
  gridChain?: GridChain;
  /** AGENTIC_GRID_ENABLED of this process (GRID-SPEC 4.5): off, no arm or shift starts; recovery, resolution, the close and the ending run regardless. */
  gridEnabled?: boolean; lpEnabled?: boolean; lendingEnabled?: boolean };

const isGridRow = (row: AgenticWallet): boolean => row.hireParams !== null && isTradeGridSettings(row.hireParams.settings);
const isLpRow = (row: AgenticWallet): boolean => row.hireParams !== null && isTradeLpSettings(row.hireParams.settings);
const isLendingRow = (row: AgenticWallet): boolean => row.hireParams !== null && isTradeLendingSettings(row.hireParams.settings);
const completedSchedule = (row: AgenticWallet): boolean => row.state === "ended" && row.endReason === "schedule-completed";

async function finishSchedule(input: AgenticCycleInput, row: AgenticWallet): Promise<boolean> {
  const W = row.walletAddress, id = row.agentId;
  if (!W || !id || !row.hireFacts || row.state !== "bound" || !row.hireParams || !isTradeScheduleSettings(row.hireParams.settings)) return false;
  const facts = row.hireFacts;
  const result = await input.settings.withEntryFence(W, id, async sql => {
    const settings = await input.settings.get(W, id, sql);
    const parsed = settings && parseTradeSettings(settings.params);
    if (!parsed?.ok) return null;
    const s = parsed.value.effective;
    if (!isTradeScheduleSettings(s) || !s.capitalQuoteWei || !s.scheduleIntervalSec || !s.scheduleEndKind) return null;
    const intents = await input.worker.intents.listSchedule(W, id, sql);
    if (!intents.length || intents.some(i => i.state !== "projected")) return null;
    const ledger = scheduleLedger({ anchorMs: scheduleAnchorMs(s.scheduleFirstAtSec, facts.acceptedAtMs),
      intervalSec: s.scheduleIntervalSec as ScheduleIntervalSec, nowMs: await input.store.now(), ttlSec: facts.termSec,
      entryWei: BigInt(s.entryWei), capitalQuoteWei: BigInt(s.capitalQuoteWei), platformFeeBps: 0,
      endKind: s.scheduleEndKind, endRuns: s.scheduleEndRuns ?? null, endAtSec: s.scheduleEndAtSec ?? null, intents });
    if (ledger.finished !== "budget" && ledger.finished !== "runs") return null;
    const verified = new Set((await input.positions.listOpen(W, id, sql)).filter(p => p.fillStatus === "verified").map(p => p.positionId));
    if (!intents.every(i => verified.has(i.positionId))) return null;
    const fence = await input.store.acquireFence(W, input.instance.row.instanceId);
    if (!fence) return null;
    try {
      if (await input.store.walletObligations(W) || (await input.store.orders(W)).some(o => o.agentId === id && isFinalityCandidate(o))) return null;
      if (!await input.store.renewFence(fence)) return null;
      return await input.store.patchWallet(row, { state: "ending", endReason: "schedule-completed" });
    } finally { await input.store.releaseFence(fence); }
  });
  if (result.kind !== "allowed" || result.value === null) return false;
  await resumeAgenticEnding(input, result.value);
  return true;
}

async function revokeAgenticAgent(deps: AgenticLifecycleDeps, row: AgenticWallet): Promise<void> {
  if (row.agentId === null) return;
  const agent = await deps.agents.getAgentById(row.agentId);
  if (agent?.status === "armed") await deps.agents.transitionAgentStatus({ ownerAddress: agent.ownerAddress, agentId: agent.id,
    expectedStatus: "armed", expectedRowVersion: agent.rowVersion, status: "revoked" });
}

export async function resumeAgenticEnding(deps: AgenticLifecycleDeps, row: AgenticWallet): Promise<void> {
  if (row.state !== "ending" || row.walletAddress === null) return;
  if (isLpRow(row) || isLendingRow(row)) return;
  await revokeAgenticAgent(deps, row);
  // GRID-SPEC 9.1, invariant 11: a grid hire's key is deleted only by `endGridHire`, which waits for its positions; both key-deleting
  // branches below (the maximum time and the Base deadline) would delete it while positions are open, so a grid row never reaches them.
  if (isGridRow(row)) { await deps.store.endGridHire(row); return; }
  const now = await deps.store.now(), maximum = row.hireFacts?.signInMaxTimeMs;
  if (maximum === undefined || !Number.isSafeInteger(maximum) || row.acceptedAt === null || maximum <= row.acceptedAt + 3_600_000) {
    console.error("agentic_logout_no_max_time"); return;
  }
  // A stored end reason (stop-loss) is kept; AI, Schedule and portfolio rows reach here with none and write term-ended as before.
  if (now >= maximum) { await deps.store.patchWallet(row, { state: "ended", sessionCiphertext: null, endReason: row.endReason ?? "term-ended", endStage: "logged-out-by-max-time" }); return; }
  const open = (await deps.store.orders(row.walletAddress)).filter(o => o.outcome === "open" && o.holdReason === null);
  if (deps.base !== undefined) {
    // CORE-SPEC 4.7: no Bankr call at term end. 4lpha deletes its copy of the key once no unheld order of W is open, waiting at
    // most until hireEndMs + 30 min; the page tells the owner to revoke the key. Claims need `bound`, so no order starts meanwhile.
    if (open.length > 0 && now < row.hireEndMs! + 1_800_000) return;
    await deps.store.patchWallet(row, { state: "ended", sessionCiphertext: null, endReason: row.endReason ?? "term-ended", endStage: "key-deleted" });
    return;
  }
  if (open.length > 0 && now < row.hireEndMs! + 1_800_000 || row.logout !== null && now - row.logout.lastAtMs < 600_000) return;
  const fence = await acquireAgenticFence(deps.store, row.walletAddress, deps.instance.row.instanceId);
  if (fence === null) return;
  try {
    const current = await deps.store.getWallet(row.pairingId);
    if (current?.state !== "ending" || current.sessionCiphertext === null || current.logout !== null && now - current.logout.lastAtMs < 600_000) return;
    row = current;
    // AGENTIC-EARN-SPEC 3.9: an earn hire is never signed out while an earn row is open, a product holds dust or more, or the chain read fails. The max-time end above stays first, so the wait is bounded.
    if (row.hireFacts?.earn !== undefined && await earnBlocksSignOut(deps, row)) return;
    if (await deps.store.renewFence(fence) === null) return;
    await deps.runner.run(["auth", "signout"], decryptAgenticSession(row, deps.masterKey));
    const attempted = await deps.store.patchWallet(row, { endStage: "signout-attempted", logout: { attempts: (row.logout?.attempts ?? 0) + 1, lastAtMs: now, lastResult: "unverified" } });
    if (attempted === null || await deps.store.renewFence(fence) === null) return;
    row = attempted;
    const result = await deps.runner.run(["wallet", "status"], decryptAgenticSession(row, deps.masterKey));
    if (bawConnectionSignal(result) === "U") await deps.store.patchWallet(row, { state: "ended", sessionCiphertext: null, endReason: row.endReason ?? "term-ended", endStage: "logged-out-verified",
      logout: { attempts: row.logout!.attempts, lastAtMs: now, lastResult: "verified" } });
    else {
      await deps.store.patchWallet(row, { endStage: "verify", logout: { attempts: row.logout!.attempts, lastAtMs: now, lastResult: "unverified" } });
      if (now - row.hireEndMs! >= 86_400_000) console.error("agentic_logout_pending");
    }
  } finally { await deps.store.releaseFence(fence); }
}

export type AgenticTradeWorkerDeps = Omit<TradeWorkerDeps, "executor"> & {
  readonly executor: { execute(input: TradeExecutorInput, options?: AgenticExecutionOptions): Promise<TradeExecutorResult> };
};

export function createAgenticWorkerDeps(input: { shared: TradeWorkerDeps; agents: AgentStore; settings: TradeSettingsStore;
  execution: AgenticExecutionDeps; executorDeps: ExecuteTradeDeps; cmc: AgenticCmc;
  /** AGENTIC_RFQ_STOCKS_ENABLED of this worker (AGENTIC-RFQ-STOCKS E7): RFQ-only entries; absent is off. The quote source below is set either way so a held RFQ position keeps its exits and marks. */ rfq?: boolean;
  /**
   * Phase 2 spec (SCHEDULE-SPEC) 3.1: with the Base configuration the shared worker runs the Schedule lane for a bound Base hire:
   * ready, no data plane, the Base executor config and identity, the USDC balance read, the Bankr decision quote, the
   * Schedule-only listing that skips a cooling wallet (3.2) and stored fill recovery (TRADING-INSTANT-SPEC 4.4).
   */ base?: BaseAgenticConfig;
  /** AI-TRADE-SPEC 3.1: what the Base AI lane needs (`resolveBaseAi`). Read only with `base`; absent, no AI row is listed and every other lane is as before. */
  ai?: BaseAiInput }): AgenticTradeWorkerDeps {
  const { shared, execution, agents, settings, cmc } = input;
  const baseAi = input.base === undefined || input.ai === undefined ? undefined : createBaseAi(execution, input.ai);
  // PORTFOLIO-SPEC 3.1: whenever the Base configuration is present, whatever `ai` is (a portfolio needs neither a model nor the data plane).
  const basePortfolio = input.base === undefined ? undefined : createBasePortfolio({ store: execution.store, chain: execution.chain, intents: shared.intents });
  async function settingsPage(request: { limit: number; cursor: string | null }, projection: boolean) {
    const rows: TradeSettingsRecord[] = [];
    const now = await execution.store.now();
    const wallets = await execution.store.wallets();
    for (const wallet of wallets) {
      if (wallet.agentId === null || completedSchedule(wallet) || isLendingRow(wallet) || request.cursor !== null && wallet.agentId <= request.cursor) continue;
      const agent = await agents.getAgentById(wallet.agentId);
      if (agent?.custodyModel !== "binance-agentic" || !projection && (wallet.state !== "bound" || wallet.settingsHold !== null || agent.status !== "armed" || now >= wallet.hireEndMs!)) continue;
      const stored = await settings.get(agent.ownerAddress, agent.id);
      if (stored === null) continue;
      // The DCA lane step drives a DCA row; the shared entry listing would only answer dca-disabled for it every cycle (AGENTIC-DCA-SPEC 3.12). The projection listing is unchanged.
      if (!projection) { const parsed = parseTradeSettings(stored.params); if (parsed.ok && isTradeDcaSettings(parsed.value.effective)) continue; }
      // GRID-SPEC 4.2: a grid row is driven only by its own lane step; neither shared listing carries it (it holds no trade position).
      { const parsed = parseTradeSettings(stored.params); if (parsed.ok && (isTradeGridSettings(parsed.value.effective) || isTradeLpSettings(parsed.value.effective))) continue; }
      // AGENTIC-MEME-STOCKS-SPEC 9.2: a meme hire is driven only by its own lane step; with pinned = [] the shared lane would find no candidate anyway (PA1).
      if (!projection && wallet.hireFacts?.meme !== undefined) continue;
      if (!projection && input.base !== undefined) {
        // Phase 2 spec 3.2: Schedule only (defense in depth: other bodies are refused at hire), and no wallet that is cooling on any of its
        // pairing rows, the claim's own condition (`store.ts:545`) moved in front of the quotes. The claim stays the authority.
        // AI-TRADE-SPEC 5.2 check 1 amends it: an AI body too, with its own busy check; with the flag off only a hire that still holds something.
        const parsed = parseTradeSettings(stored.params);
        if (parsed.ok && isTradfiAiSettings(parsed.value.effective)) {
          if (baseAi !== undefined && !await baseAi.walletBusy(agent) && (baseAi.entries || (await shared.positions.listOpen(agent.ownerAddress, agent.id)).length > 0)) rows.push(stored);
          continue;
        }
        // PORTFOLIO-SPEC 3.2: a portfolio body with the flag on and the wallet free; with the flag off it holds and writes no run row.
        if (parsed.ok && isTradePortfolioSettings(parsed.value.effective)) {
          if (shared.portfolioEnabled === true && basePortfolio !== undefined && !await basePortfolio.walletBusy(agent)) rows.push(stored);
          continue;
        }
        if (!parsed.ok || !isTradeScheduleSettings(parsed.value.effective)) continue;
        if (wallets.some(w => w.walletAddress === wallet.walletAddress && w.nextWriteAt !== null && w.nextWriteAt !== undefined && w.nextWriteAt > now)) continue;
        // OWNER-SPEC 5.4: an agent paused (owner Pause or gate hold) or halted when the listing reads it costs no decision quote,
        // executor quote or write grant; the claim stays the authority (5.3).
        if (await execution.store.agentBlocked(agent.id, wallet.walletAddress!)) continue;
      }
      rows.push(stored);
    }
    rows.sort((a, b) => a.agentId.localeCompare(b.agentId));
    const hasMore = rows.length > request.limit, page = rows.slice(0, request.limit);
    return { rows: page, hasMore, cursor: hasMore ? page.at(-1)!.agentId : null };
  }
  // Phase 2 spec 3.1 item 4: on Base the executor reads the gate tool's trade config, chain 8453 and a provider registry that refuses.
  const executorDeps: ExecuteTradeDeps = input.base !== undefined
    ? { ...input.executorDeps, trade: BASE_TRADE_CONFIG, chainId: BASE_CHAIN_ID, providerRegistry: { get() { throw new Error("AGENTIC_NO_ALTANA_PROVIDER"); } } as unknown as ExecuteTradeDeps["providerRegistry"],
      agentStore: agents, settingsStore: settings }
    : { ...input.executorDeps, trade: { ...input.executorDeps.trade, feeBps: 0 }, agentStore: agents, settingsStore: settings };
  const base = input.base;
  const tradingChain = base === undefined ? execution.chain : execution.chain.at?.("safe") ?? execution.chain;
  return {
    agentStore: { async getAgentById(id) {
      const agent = await agents.getAgentById(id), wallet = await execution.store.byAgent(id);
      return agent?.custodyModel === "binance-agentic" && wallet?.hireFacts != null ? { ...agent, sessionFacts: projectAgenticSessionFacts(wallet) } : null;
    }, transitionAgentStatus: agents.transitionAgentStatus.bind(agents) },
    settingsStore: { get: settings.get.bind(settings), withEntryFence: settings.withEntryFence.bind(settings),
      listTradeAgentsForWorker: r => settingsPage(r, false),
      listTradeAgentsForProjection: r => settingsPage(r, true) },
    positions: shared.positions, intents: shared.intents, journal: shared.journal,
    ...(shared.killswitch === undefined ? {} : { killswitch: shared.killswitch }),
    // Phase 2 spec 3.1 items 1, 2 and 6: ready, no data plane (the constant rejects every read), and the Bankr decision quote.
    dataPlane: base !== undefined ? BASE_NO_DATA_PLANE : shared.dataPlane, readiness: base !== undefined ? BASE_WORKER_READINESS : shared.readiness, llmFor: shared.llmFor,
    ...(base === undefined ? {} : { base, bankrSchedule: { quote: q => bankrScheduleQuote(execution, q) },
      async getTokenBalanceAfter(request: Parameters<TradeWorkerDeps["provider"]["getTokenBalance"]>[0]) {
        try {
          const W = request.wallet.address.toLowerCase() as Address;
          const after = committedSwapBlock(await execution.store.orders(W));
          const token = request.token.toLowerCase() === USDT_56.toLowerCase() ? BASE_USDC : request.token;
          return after === null ? null : await tradingChain.balanceFrom?.(W, token, after) ?? null;
        } catch { return null; }
      } }),
    ...(baseAi === undefined ? {} : { baseAi }),
    ...(basePortfolio === undefined ? {} : { basePortfolio }),
    ...(shared.modelOverride === undefined ? {} : { modelOverride: shared.modelOverride }),
    // TRADFI-ENTRY-TIMING review M1: hosted-custody AI-trade agents run the same entry lane.
    ...(shared.entryTimingMode === undefined ? {} : { entryTimingMode: shared.entryTimingMode }),
    // TRADFI-EXIT-RULES review H1: the same agents run the same AI-trade exit lane (runTradeWorkerOnce -> runTradfiV2Exits).
    ...(shared.tradfiExitRulesMode === undefined ? {} : { tradfiExitRulesMode: shared.tradfiExitRulesMode }),
    rpcUrls: shared.rpcUrls, ...(shared.routeReader === undefined ? {} : { routeReader: shared.routeReader }),
    ...(shared.knownRwaAddresses === undefined ? {} : { knownRwaAddresses: shared.knownRwaAddresses }),
    // AI-TRADE-SPEC 3.4: on Base the quote source of the AI lane is Bankr's; the BSC flag is absent there and stays unread.
    rfqStocks: base !== undefined ? createBankrRfqStocks({ execution, entries: input.ai?.entries === true }) : createAgenticRfqStocks({ execution, entries: input.rfq === true }),
    ...(shared.verdictCache === undefined ? {} : { verdictCache: shared.verdictCache }),
    // Smart Portfolio runs through the shared worker on the same switch as Altana's; only the portfolio cycle reads it.
    ...(shared.portfolioEnabled === undefined ? {} : { portfolioEnabled: shared.portfolioEnabled }),
    forbiddenAddresses: shared.forbiddenAddresses, intervalMs: 60_000, platformFeeBps: 0,
    // Phase 2 spec 3.1 item 5 (core 5.3): on Base the worker's USDT_56 settlement label is read as USDC; the label is never sent.
    provider: { getTokenBalance: request => execution.chain.balance(request.wallet.address,
      base !== undefined && request.token.toLowerCase() === USDT_56.toLowerCase() ? BASE_USDC : request.token),
      getTokenMetadata: request => tradingChain.metadata(request.token),
      async readSpendInfos(request) {
        const row = (await execution.store.wallets()).find(w => w.walletAddress?.toLowerCase() === request.walletAddress.toLowerCase() && w.state === "bound");
        return row?.hireFacts === null || row?.hireFacts === undefined ? [] : [{ token: USDT_56, period: "day", periodCode: 2, limitWei: BigInt(row.hireFacts.quoteDayCapWei), currentSpentWei: 0n }];
      } },
    executorDeps, executor: { execute: (request, options) => executeAgenticTrade({ ...request, deps: executorDeps }, execution, options) },
    // Phase 2 spec 3.1 item 4: on Base exactly the gate tool's identity (`scripts/agentic-gate.ts`, order-once).
    executionIdentity: base !== undefined
      ? (agent, request) => tradeExecutionIdentity({ agentId: agent.id, chainId: BASE_CHAIN_ID, request, trade: BASE_TRADE_CONFIG, pancake: null, pancakeV3: null, uniswapV3: null, flapPortal: null })
      : (agent, request) => tradeExecutionIdentity({ agentId: agent.id, chainId: 56, request, trade: executorDeps.trade,
        pancake: executorDeps.pancake, pancakeV3: executorDeps.pancakeV3, uniswapV3: null, flapPortal: null }),
    entryBasisWei: (_agent, request) => request.side === "buy" ? request.amountWei : 0n,
    // Phase 2 spec 3.1 item 3: Bankr pays the swap gas (FINDINGS 1.17); defined so the Schedule entry's `=== undefined` check keeps its meaning.
    tradfiNativeCostUsdtAtomic: base !== undefined ? async () => 0n : async () => { const facts = freshNativeCostFacts(await shared.dataPlane.tokensBatch([WBNB_56, USDT_56]), Date.now());
      return facts === null ? null : nativeCostToUsdtAtomic(400_000_000_000_000n, facts); },
    v2DataBudgetReservedWei: agent => cmc.protectedExposure(agent.id), cmcNews: cmc.runtime.worker!.news,
    refreshCmcNews: r => cmc.enqueue(r.agent.id, r.heldTickers, r.shortlistedTickers, r.llmRequests),
    async recoverFill(intent, hash) {
      const row = await execution.store.getOrder(intent.idempotencyKey);
      if (base !== undefined) {
        // TRADING-INSTANT-SPEC 4.4 (J02): reuse just the order's stored verification.
        const fill = row === null ? null : storedBankrFill(row, hash);
        if (fill !== null) return fill;
        console.error("agentic_recover_fill_unverified", intent.side, hash);
        return intent.side === "buy" ? { side: "buy", entryWei: intent.entryWei, tokenAmount: null, fillStatus: "unverified", receiptAttributable: false }
          : { side: "sell", exitWei: null, fillStatus: "unverified" };
      }
      const partial = row !== null && typeof row.evidence === "object" && row.evidence !== null && "disposition" in row.evidence && row.evidence.disposition === "commit-partial";
      const fill = row === null ? null : await verifyAgenticSwap(execution.chain, row, hash, partial);
      // The unverified fallback below opens a position with no entry or amount: say so, so a receipt that cannot be verified here is visible.
      if (fill === null) console.error("agentic_recover_fill_unverified", intent.side, hash);
      return fill?.fill ?? (intent.side === "buy" ? { side: "buy", entryWei: intent.entryWei, tokenAmount: null, fillStatus: "unverified", receiptAttributable: false }
        : { side: "sell", exitWei: null, fillStatus: "unverified" });
    },
  };
}

/** AGENTIC-MEME-STOCKS-SPEC 17 (R3.2): with the meme flag on, the lane starts each cycle at this phase of the minute, just after the data plane writes the closed bar. */
export const AGENTIC_LANE_ALIGN_OFFSET_MS = 25_000;
/** 17: the pause after a cycle. Not aligned (meme flag off) it is exactly the legacy rule; aligned it is never later than that and lands the next start on the 25 s phase. */
export function agenticLaneSleepMs(nowMs: number, startMs: number, aligned: boolean): number {
  const legacy = Math.max(0, 60_000 - (nowMs - startMs));
  if (!aligned) return legacy;
  const untilSlot = (((AGENTIC_LANE_ALIGN_OFFSET_MS - (nowMs % 60_000)) % 60_000) + 60_000) % 60_000;
  // Audit F-B: when the slot passed during this cycle, shorten this sleep by the overshoot so the next cycle starts before the slot; never later than legacy.
  if (untilSlot <= legacy) return untilSlot;
  return Math.max(0, legacy - (60_000 - untilSlot));
}

type AgenticCycleInput = AgenticLifecycleDeps & { execution: AgenticExecutionDeps; worker: AgenticTradeWorkerDeps; cmc: AgenticCmc; journal: ExecutionJournal;
  /** AGENTIC_DCA_ENABLED of this process; absent reads the environment (the boot already refused an invalid value). */ dcaEnabled?: boolean;
  /** AGENTIC_MEME_STOCKS_ENABLED of this process (paper meme entries only); absent reads the environment. */ memeEnabled?: boolean;
  /** AGENTIC_EARN_ENABLED of this process (earn deposits only; redeems and the sign-out guard run regardless); absent reads the environment. */ earnEnabled?: boolean;
  /** Test seam: the Earn product table. Production never passes it, so the null-pinned constants of earnAdapter.ts apply. */ earnProducts?: readonly EarnProduct[];
  /** CORE-SPEC 9.3: with the Base configuration the cycle never calls the Earn, DCA and meme steps (none is composed on Base). */ base?: BaseAgenticConfig };
type GridActivity = "arming" | "armed";
type GridWake = (pairingId: string, activity: GridActivity, delayMs?: number) => void;

async function runBaseLpStep(input: AgenticCycleInput, row: AgenticWallet, reconcileOnly: boolean): Promise<void> {
  if (input.base === undefined || input.gridChain === undefined || !(input.runner instanceof BankrRunner) || input.execution.gateRunId !== undefined || !isLpRow(row)) return;
  await runAgenticLpStep({ store: input.store, chain: input.gridChain, bankrChain: input.execution.chain, runner: input.runner, base: input.base,
    masterKey: input.masterKey, holder: input.instance.row.instanceId, canClaim: () => input.instance.canClaim, enabled: input.lpEnabled === true }, row, reconcileOnly);
}

async function runBaseLendingStep(input: AgenticCycleInput, row: AgenticWallet, reconcileOnly: boolean): Promise<void> {
  if (input.base === undefined || input.gridChain === undefined || !(input.runner instanceof BankrRunner) || input.execution.gateRunId !== undefined || !isLendingRow(row)) return;
  await runAgenticLendingStep({ store: input.store, chain: input.gridChain, runner: input.runner, instance: input.instance, base: input.base,
    masterKey: input.masterKey, enabled: input.lendingEnabled === true }, row, reconcileOnly);
}

async function runBaseGridStep(input: AgenticCycleInput, row: AgenticWallet, options: GridLaneOptions): Promise<AgenticWallet> {
  if (input.base === undefined || input.gridChain === undefined || !(input.runner instanceof BankrRunner) || !isGridRow(row)
    || !["bound", "ending", "ended"].includes(row.state)) return row;
  return runAgenticGridStep({ store: input.store, positions: input.positions, instance: input.instance, worker: input.worker,
    execution: input.execution, runner: input.runner, gridChain: input.gridChain, masterKey: input.masterKey, base: input.base,
    gridEnabled: input.gridEnabled === true }, row, options);
}

export async function runAgenticCycle(input: AgenticCycleInput,
  options: { dryRun?: boolean; reconciliationOnly?: boolean; cmcOnly?: boolean; gridShiftLatest?: true; onGridWake?: GridWake;
    /** LP-SAMPLING-SPEC 2.7: the lane's reserve loop steps LP wallets, so the cycle leaves them to it (no fence contention). */ lpInReserve?: true;
    finalityCursors?: NonNullable<Parameters<typeof reconcileBankrFinality>[0]["cursors"]> } = {}): Promise<void> {
  const { store, instance } = input;
  // 17: the meme cycle row logs this cycle's start phase.
  const cycleStartMs = Date.now();
  if (input.execution.gateRunId !== undefined && !options.reconciliationOnly) {
    const run = await store.getRun(input.execution.gateRunId);
    if (run === null || run.closedAt !== null || await store.now() >= run.deadlineMs) throw new Error("AGENTIC_GATE_CLOSED");
  }
  const wallets = await store.wallets();
  const resolvable = new Set(wallets.filter(w => w.hireFacts !== null).map(w => w.agentId));
  const reconciled = new Set<Address>();
  const allowGridOpeningLatest = input.base !== undefined && input.gridChain !== undefined && input.execution.gateRunId === undefined
    && !options.dryRun && !options.reconciliationOnly && !options.cmcOnly;
  const gridAgents = new Set(allowGridOpeningLatest ? wallets.filter(w => w.hireFacts !== null && isGridRow(w)).map(w => w.agentId) : []);
  const openingBlocked = new Set<string>();
  for (let row of wallets) {
    if (completedSchedule(row)) continue;
    if (row.agentId === null || row.walletAddress === null || row.hireFacts === null) continue;
    if (input.execution.gateRunId !== undefined && (await store.getRun(input.execution.gateRunId))?.agentId !== row.agentId) continue;
    const agentId = row.agentId;
    try {
      let now = await store.now();
      const lending = isLendingRow(row);
      if (!lending && !options.reconciliationOnly && row.state === "bound" && row.termEndAction === "sell-all" && row.drainRequestedAt === null && now >= row.entryCutoffMs!) {
        await input.settings.requestDrain(row.walletAddress, row.agentId);
        for (const p of await input.positions.listOpen(row.walletAddress, row.agentId)) await input.positions.requestExit(row.walletAddress, row.agentId, p.positionId);
        row = await store.patchWallet(row, { drainRequestedAt: now }) ?? row;
      }
      if (!options.reconciliationOnly && row.state === "bound" && now >= row.hireEndMs!) {
        const stopped = input.base !== undefined && row.hireParams !== null && isTradeDcaSettings(row.hireParams.settings)
          && (await store.dcaRounds(row.agentId!)).at(-1)?.phase === "stopped";
        row = await store.leaveBound(row, stopped ? "stop-loss" : "term-ended") ?? row;
        if (!isLpRow(row) && !lending) await revokeAgenticAgent(input, row);
      }
      // GRID-SPEC 9.3 (T01): for a grid hire the confirmation probe also runs in `ending`, while its run is not `closed` or `stranded`.
      const gridProbe = async (r: AgenticWallet): Promise<boolean> => input.base !== undefined && r.state === "ending"
        && (isGridRow(r) && !["closed", "stranded"].includes((await store.gridRun(r.agentId!))?.phase ?? "closed")
          || (isLpRow(r) || isLendingRow(r)) && r.endReason !== "owner-signed-out");
      if (!options.reconciliationOnly && (row.state === "bound" || await gridProbe(row)) && (row.probe?.firstUAtMs != null && now - row.probe.firstUAtMs >= 60_000 || now - (row.probe?.lastAtMs ?? 0) >= 300_000)) {
        const fence = await acquireAgenticFence(store, row.walletAddress!, instance.row.instanceId);
        if (fence !== null) try {
          row = await store.byAgent(row.agentId!) ?? row;
          if ((row.state === "bound" || await gridProbe(row)) && await store.renewFence(fence) !== null) {
            const confirmation = row.probe?.firstUAtMs != null && now - row.probe.firstUAtMs >= 60_000;
            // CORE-SPEC 4.7: on Base the owner end is a revoked key, `GET /wallet/me` case (1) of 3.4 (401 `Invalid API key`).
            let signal: "U" | "connected" | "unreachable";
            if (input.base !== undefined) {
              if (!(input.runner instanceof BankrRunner)) throw new Error("AGENTIC_BANKR_RUNNER");
              const cls = (await input.runner.run(["wallet", "status"], bankrCredentialRef(row, input.masterKey))).meta?.cls;
              signal = cls === "U" ? "U" : cls === "unreachable" ? "unreachable" : "connected";
            } else signal = bawConnectionSignal(await input.runner.run(["wallet", "status"], decryptAgenticSession(row, input.masterKey)));
            now = await store.now();
            // 9.3: a grid hire never calls `leaveBound("owner-signed-out")` (it ends the hire and clears the key at once): `markGridRevoked` keeps the key for `endGridHire`.
            if (signal === "U" && confirmation && input.base !== undefined && isGridRow(row)) row = await store.markGridRevoked(row) ?? row;
            else if (signal === "U" && confirmation && (isLpRow(row) || lending)) row = await store.patchWallet(row, { state: "ending", endReason: "owner-signed-out" }) ?? row;
            else if (signal === "U" && confirmation) { row = await store.leaveBound(row, "owner-signed-out") ?? row; await revokeAgenticAgent(input, row); }
            else {
              row = await store.patchWallet(row, { probe: { lastAtMs: now, firstUAtMs: signal === "U" ? row.probe?.firstUAtMs ?? now : null,
                unreachableAtMs: signal === "unreachable" ? now : null,
                ...(row.probe?.keepAliveAtMs === undefined ? {} : { keepAliveAtMs: row.probe.keepAliveAtMs }) } }) ?? row;
              // A hire with no paid CMC calls would otherwise sit idle through a postponement or a finished schedule and let Binance's 48 h
              // inactivity sign-out end it. Its own orders count as activity; the read-only list below is discarded and never a connection signal.
              // A portfolio also pays a CMC call when idle, but only a quoted swap (measured to reset the timer) postpones this free read; a failing paid attempt never does.
              // CORE-SPEC 3.1 R19: a Bankr key has no inactivity sign-out, so Base has no keep-alive read.
              const paid = row.hireParams !== null && agenticUsesPaidIdleKeepAlive(row.hireParams.settings);
              if (input.base === undefined && signal === "connected" && (row.hireFacts?.hireSizing.cmcNewsEnabled !== true || paid)
                && now - (paid ? Math.max(row.probe?.keepAliveAtMs ?? row.acceptedAt ?? now, agenticLastActivityMs({ acceptedAt: row.acceptedAt ?? now, agentId: row.agentId!,
                  orders: await store.orders(row.walletAddress!), settledAttemptsCreatedAt: [] }, ["swap-quote"]))
                  // AGENTIC-EARN-SPEC R11.12: an earn row is not Binance activity for the free clock (a refused redeem writes a row every few minutes).
                  : Math.max(row.probe?.keepAliveAtMs ?? row.acceptedAt ?? now, ...(await store.orders(row.walletAddress!)).filter(o => o.kind !== "earn-deposit" && o.kind !== "earn-redeem").map(o => o.createdAt))) >= 43_200_000) {
                const current = await store.byAgent(row.agentId!);
                if (current?.state === "bound" && await store.renewFence(fence) !== null) {
                  await input.runner.run(["market-order", "list", "--binanceChainId", "56", "--page", "1", "--pageSize", "1"], decryptAgenticSession(current, input.masterKey));
                  row = await store.patchWallet(current, { probe: { ...(current.probe ?? { lastAtMs: now, firstUAtMs: null, unreachableAtMs: null }), keepAliveAtMs: now } }) ?? current;
                }
              }
            }
          }
        } finally { await store.releaseFence(fence); }
      }
      if (lending) {
        if (!options.dryRun && !options.cmcOnly) await runBaseLendingStep(input, row, options.reconciliationOnly === true);
        const current = await store.byAgent(agentId);
        if (current?.state === "ended") await revokeAgenticAgent(input, current);
        continue;
      }
      if (!options.reconciliationOnly && row.state === "bound" && row.settingsHold !== null) {
        const fence = await acquireAgenticFence(store, row.walletAddress!, instance.row.instanceId);
        if (fence !== null) try {
          // CORE-SPEC 4.6: on Base the retest clears or re-arms the hold itself by its holdId CAS; a reread-then-clear here could
          // clear a newer hold, so only the BSC path clears after the read.
          if (await readAgenticSettings({ ...input.execution, ...(input.base === undefined ? {} : { base: input.base }) }, row.agentId!, fence) !== null && input.base === undefined) {
            const current = await store.byAgent(row.agentId!);
            if (current?.state === "bound" && current.settingsHold !== null) await store.patchWallet(current, { settingsHold: null });
          }
        } finally { await store.releaseFence(fence); }
      }
      const W = row.walletAddress!;
      if (input.base === undefined || !reconciled.has(W)) {
        reconciled.add(W);
        const allWalletOrders = input.base !== undefined && input.execution.gateRunId === undefined;
        for (const order of (await store.orders(W)).filter(o => (allWalletOrders ? resolvable.has(o.agentId) : o.agentId === row.agentId)
          && (o.outcome === "open" || o.fillCheck === "pending"))) {
          const fence = await acquireAgenticFence(store, W, instance.row.instanceId);
          if (fence !== null) {
            const latest = gridAgents.has(order.agentId) && isGridArmSwap(order);
            try {
              await resolveAgenticOrder({ ...input.execution, journal: input.journal, order, fence,
                ...(latest ? { gridArmLatest: true, onGridArmLatestBlocked: () => { openingBlocked.add(order.agentId); } } : {}) });
            }
            catch (error) {
              if (input.base === undefined) throw error;
              if (latest) openingBlocked.add(order.agentId);
              console.error("agentic_order_resolve_failed", order.idempotencyKey);
            } finally { await store.releaseFence(fence); }
          }
        }
        if (input.base !== undefined) await reconcileBankrFinality({ store, chain: input.execution.chain, holder: instance.row.instanceId,
          ...(options.finalityCursors === undefined ? {} : { cursors: options.finalityCursors }) }, W);
      }
      // The Agentic Earn step (AGENTIC-EARN-SPEC 3.4): after the generic resolver and before the DCA step, so a redeem lands before a fire and before the shared worker in the same cycle; earn hires only.
      if (input.base === undefined && row.hireFacts?.earn?.v === 1 && ["bound", "ending", "ended"].includes(row.state)) {
        row = await runAgenticEarnStep({ store, positions: input.positions, runner: input.runner, masterKey: input.masterKey, instance, chain: input.execution.chain,
          worker: input.worker, cmc: input.cmc, killswitch: input.worker.killswitch, earnEnabled: input.earnEnabled ?? agenticEarnEnabled(process.env),
          ...(input.earnProducts === undefined ? {} : { products: input.earnProducts }), ...(input.execution.gateRunId === undefined ? {} : { gateRunId: input.execution.gateRunId }) }, row, options);
      }
      // The Agentic DCA step (AGENTIC-DCA-SPEC R21.6): after the generic resolver and before the logout stages, for bound, ending and ended DCA rows; it returns the row it last wrote.
      if (row.hireParams !== null && isTradeDcaSettings(row.hireParams.settings) && ["bound", "ending", "ended"].includes(row.state)) {
        row = await runAgenticDcaStep({ store, positions: input.positions, runner: input.runner, masterKey: input.masterKey, instance, chain: input.execution.chain, execution: input.execution,
          worker: input.worker, cmc: input.cmc, journal: input.journal, dcaEnabled: input.dcaEnabled ?? agenticDcaEnabled(process.env) }, row, options);
      }
      // AGENTIC-MEME-STOCKS-SPEC 8.1 / 9.2: the paper meme step, beside the DCA step, for bound, ending and ended meme rows; it returns the row it last read.
      if (input.base === undefined && row.hireFacts?.meme !== undefined && ["bound", "ending", "ended"].includes(row.state)) {
        // JEV-MEME-BENCHMARK-PLAN 3.4: the shadow is the trade-worker's own env (flag exactly true plus a key); otherwise no field and no request.
        const jevConfig = memeJevConfig(process.env), jev = jevConfig === undefined ? {} : { jev: jevConfig };
        row = (await runAgenticMemeStep({ store, positions: input.positions, runner: input.runner, masterKey: input.masterKey, instance, chain: input.execution.chain,
          worker: input.worker, memeEnabled: input.memeEnabled ?? agenticMemeEnabled(process.env), cycleStartMs, ...jev }, row, options)).row;
      }
      // GRID-SPEC 6.1: the grid step, after the generic resolver loop (which leaves grid orders to it) and before the ending stage, for bound, ending and ended grid rows.
      const pairingId = row.pairingId;
      row = await runBaseGridStep(input, row, { ...options, ...(gridAgents.has(agentId) ? { gridArmLatest: true } : {}),
        ...(options.onGridWake === undefined ? {} : {
          onOpeningProgress: (canContinue: boolean) => {
            if (canContinue && !openingBlocked.has(agentId)) options.onGridWake?.(pairingId, "arming");
          },
          onShiftProgress: (delayMs?: number) => options.onGridWake?.(pairingId, "armed", delayMs),
        }) });
      if (!options.dryRun && !options.cmcOnly && options.lpInReserve !== true) await runBaseLpStep(input, row, options.reconciliationOnly === true);
      if (!options.reconciliationOnly && row.state === "ending") await resumeAgenticEnding(input, row);
      if (row.state === "ended") await revokeAgenticAgent(input, row);
    } catch { console.error("agentic_cycle_wallet_failed"); }
  }
  if (!options.reconciliationOnly && !options.cmcOnly) {
    const run = input.execution.gateRunId === undefined ? null : await store.getRun(input.execution.gateRunId);
    const worker = run !== null && (run.side === "none" || run.dispatches >= run.maxDispatches)
      ? { ...input.worker, settingsStore: { ...input.worker.settingsStore, listTradeAgentsForWorker: async () => ({ rows: [], hasMore: false, cursor: null }) } } : input.worker;
    await runTradeWorkerOnce(worker, { dryRun: options.dryRun ?? false });
  }
  for (const row of await store.wallets()) if (row.agentId !== null) {
    if (isLendingRow(row) || completedSchedule(row)) continue;
    if (input.execution.gateRunId !== undefined && (await store.getRun(input.execution.gateRunId))?.agentId !== row.agentId) continue;
    try {
      if (input.base && !options.dryRun && !options.reconciliationOnly && !options.cmcOnly && !input.execution.gateRunId
        && await finishSchedule(input, row)) continue;
      if (!options.reconciliationOnly && !options.dryRun) await input.cmc.refresh(row.agentId);
      await input.cmc.reconcile(row.agentId);
    }
    catch { console.error("agentic_cmc_cycle_failed"); }
  }
}

type ScheduledGridWork = { activity: GridActivity; due: number };

async function runGridFastPass(input: AgenticCycleInput, pending: Map<string, ScheduledGridWork>, onGridWake: GridWake): Promise<void> {
  const { store, instance } = input;
  const due = [...pending].filter(([, work]) => work.due <= Date.now());
  for (const [pairingId, { activity }] of due) {
    if (!instance.canClaim) return;
    pending.delete(pairingId);
    try {
      const row = await store.getWallet(pairingId), now = await store.now();
      if (row === null || row.agentId === null || row.walletAddress === null || row.state !== "bound" || !isGridRow(row)
        || row.entryCutoffMs === null || now >= row.entryCutoffMs || row.hireEndMs === null || now >= row.hireEndMs
        || row.settingsHold !== null || row.entriesStopped !== null || row.probe?.firstUAtMs != null || (row.nextWriteAt ?? 0) > now) continue;
      const onShiftProgress = (delayMs?: number): void => onGridWake(pairingId, "armed", delayMs);
      if (activity === "armed") {
        await runBaseGridStep(input, row, { shiftOnly: true, gridShiftLatest: true, onShiftProgress });
        continue;
      }
      const run = await store.gridRun(row.agentId);
      if (run?.phase !== "arming" || run.revokedAt !== null || await store.agentBlocked(row.agentId, row.walletAddress)) continue;
      const orders = await store.orders(row.walletAddress);
      const armSwap = orders.find(o => o.agentId === row.agentId && o.outcome === "open" && isGridArmSwap(o));
      if (armSwap !== undefined) {
        if (gridArmSwapAnswerHash(armSwap) === null || !instance.canClaim) continue;
        const fence = await acquireAgenticFence(store, row.walletAddress, instance.row.instanceId);
        if (fence === null) continue;
        let blocked = false;
        try {
          if (!instance.canClaim) continue;
          await resolveAgenticOrder({ ...input.execution, journal: input.journal, order: armSwap, fence, gridArmLatest: true,
            onGridArmLatestBlocked: () => { blocked = true; } });
        } finally { await store.releaseFence(fence); }
        const after = await store.getOrder(armSwap.idempotencyKey);
        if (blocked || after === null || after.outcome === "rolled-back" || after.fillCheck === "breached"
          || after.outcome === "open" && gridArmSwapAnswerHash(after) === null) continue;
      }
      if (!instance.canClaim) return;
      await runBaseGridStep(input, row, { openingOnly: true, gridArmLatest: true, gridShiftLatest: true, onShiftProgress,
        onOpeningProgress: canContinue => { if (canContinue) onGridWake(pairingId, "arming"); } });
    } catch { console.error("agentic_grid_fast_pass_failed"); }
  }
}

/** LP-SAMPLING-SPEC 2: each LP or lending wallet is stepped beside the main cycle, this often (start to start). */
export const AGENTIC_RESERVE_PASS_MS = 5_000;
/** LP-SAMPLING-SPEC 2.6: how often the reserve loop looks for a wallet that is due, and when a step is logged as slow. */
export const AGENTIC_RESERVE_TICK_MS = 1_000;
export const AGENTIC_RESERVE_SLOW_MS = 15_000;

/** LP-SAMPLING-SPEC 2.6: the wallets to start now: none already running, each at least one interval after its last start. */
export function reserveDueIds(ids: readonly string[], inFlight: ReadonlySet<string>, lastStart: ReadonlyMap<string, number>, nowMs: number,
  intervalMs: number = AGENTIC_RESERVE_PASS_MS): string[] {
  return ids.filter(id => !inFlight.has(id) && nowMs - (lastStart.get(id) ?? Number.NEGATIVE_INFINITY) >= intervalMs);
}

export function startAgenticLane(input: AgenticCycleInput, options: { dryRun: boolean; once: boolean;
  /** LP-SAMPLING-SPEC 2.5, test seam: the main cycle. Production never passes it. */ cycle?: typeof runAgenticCycle }) {
  const cycle = options.cycle ?? runAgenticCycle;
  let stopping = false;
  let wake: (() => void) | null = null;
  let reserveWake: (() => void) | null = null;
  // 17: aligned is this process's meme flag, read once at boot (no new flag).
  const aligned = input.memeEnabled ?? agenticMemeEnabled(process.env);
  const finalityCursors: NonNullable<Parameters<typeof runAgenticCycle>[1]>["finalityCursors"] = options.once ? undefined : new Map();
  // The full cycle discovers hires and runs recovery. The same scheduler advances accepted opening work and samples eligible armed grids.
  const hostedGrid = !options.dryRun && input.base !== undefined && input.gridChain !== undefined && input.gridEnabled === true
    && input.execution.gateRunId === undefined && input.runner instanceof BankrRunner;
  const fastGrid = hostedGrid && !options.once;
  const fastLp = !options.dryRun && !options.once && input.lpEnabled === true && input.base !== undefined && input.gridChain !== undefined
    && input.execution.gateRunId === undefined && input.runner instanceof BankrRunner;
  const hostedLending = !options.dryRun && !options.once && input.base !== undefined && input.gridChain !== undefined
    && input.execution.gateRunId === undefined && input.runner instanceof BankrRunner;
  let fastLending = hostedLending && input.lendingEnabled === true;
  const pending = new Map<string, ScheduledGridWork>();
  const onGridWake: GridWake = (pairingId, activity, delayMs = GRID_LATEST_SAMPLE_MS) => {
    pending.set(pairingId, { activity, due: Date.now() + Math.max(GRID_LATEST_SAMPLE_MS, delayMs) });
  };
  // LP-SAMPLING-SPEC 2.1: the LP and lending steps run in their own loop, so a main cycle that fills the minute no longer
  // spaces LP samples past LP_MAX_HEAD_AGE_MS. Each step still takes the wallet fence and checks canClaim (2.2).
  // 2.6: each wallet runs on its own clock, so a slow step of one wallet (a lending reserve, a full fee history read)
  // never spaces another wallet's samples.
  const reserveDone = (async () => {
    if (!fastLp && !hostedLending) return;
    const inFlight = new Map<string, Promise<void>>(), lastStart = new Map<string, number>();
    while (!stopping) {
      if (fastLp || fastLending) {
        try {
          const rows = (await input.store.wallets()).filter(row => fastLp && isLpRow(row) || fastLending && isLendingRow(row));
          const byId = new Map(rows.map(row => [row.pairingId, row]));
          for (const id of reserveDueIds([...byId.keys()], new Set(inFlight.keys()), lastStart, Date.now())) {
            if (stopping || !input.instance.canClaim) break;
            const row = byId.get(id)!, started = Date.now();
            lastStart.set(id, started);
            inFlight.set(id, (async () => {
              try {
                if (isLpRow(row)) await runBaseLpStep(input, row, row.state === "bound" && input.lpEnabled !== true);
                else await runBaseLendingStep(input, row, false);
              } catch { console.error("agentic_reserve_fast_pass_failed"); }
              const ms = Date.now() - started;
              if (ms > AGENTIC_RESERVE_SLOW_MS) console.warn(`agentic_reserve_step_slow ${row.agentId ?? id} ${ms}ms`);
            })().finally(() => { inFlight.delete(id); }));
          }
        } catch { console.error("agentic_reserve_fast_pass_failed"); }
      }
      if (stopping) break;
      await new Promise<void>(resolve => { const timer = setTimeout(resolve, AGENTIC_RESERVE_TICK_MS); reserveWake = () => { clearTimeout(timer); resolve(); }; });
      reserveWake = null;
    }
    await Promise.all(inFlight.values());
  })();
  const mainDone = (async () => {
    let nextCycleAt = 0;
    do {
      const start = Date.now();
      if (start >= nextCycleAt) {
        pending.clear();
        try { await cycle(input, { dryRun: options.dryRun, ...(hostedGrid ? { gridShiftLatest: true } : {}), ...(fastLp ? { lpInReserve: true as const } : {}),
          ...(fastGrid ? { onGridWake } : {}), ...(finalityCursors === undefined ? {} : { finalityCursors }) });
          if (hostedLending && !input.lendingEnabled) fastLending = (await input.store.wallets()).some(row => isLendingRow(row) && (row.state === "bound" || row.state === "ending"));
        }
        catch { console.error("agentic_lane_failed"); }
        const now = Date.now();
        nextCycleAt = now + agenticLaneSleepMs(now, start, aligned);
      } else if (fastGrid) await runGridFastPass(input, pending, onGridWake);
      if (stopping || options.once) break;
      let next = nextCycleAt;
      for (const work of pending.values()) next = Math.min(next, work.due);
      const delay = Math.max(0, next - Date.now());
      await new Promise<void>(resolve => { const timer = setTimeout(resolve, delay); wake = () => { clearTimeout(timer); resolve(); }; });
      wake = null;
    } while (!stopping);
  })();
  const done = Promise.all([mainDone, reserveDone]).then(() => undefined);
  const halt = (): void => { stopping = true; input.instance.stopClaiming(); wake?.(); reserveWake?.(); };
  return { done, stop: halt, async close() {
    halt(); await done; await input.instance.finish(); await input.cmc.runtime.close();
  } };
}
