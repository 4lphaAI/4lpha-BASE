import type { Address, Hex } from "viem";
import type { ExecuteTradeInput, ExecuteTradeResult } from "../trade/execute.js";
import { tradfiV2SwapRefusal } from "../trade/execute.js";
import { USDT_56 } from "../trade/settlement.js";
import { isTradeDcaSettings, isTradeGridSettings, isTradeLpSettings, isTradePortfolioSettings, isTradfiAiSettings, parseTradeSettings } from "../trade/settings.js";
import type { TradePositionStore } from "../store/tradePositions.js";
import { agenticAddress, agenticDecimal, agenticQuoteRaw, agenticSellAmount, agenticSlippage, agenticUiString,
  type AgenticFence, type AgenticOrder } from "./domain.js";
import { bawConnectionSignal, bawOrderId, bawSwapResponse, type BawRunner } from "./baw.js";
import { BANKR_REFUSALS, BankrRunner, acquireBankrWriteSlot, bankrCredentialRef, bankrIdempotencyKey, bankrRequestDigest, bankrSwapFields, bankrSwapRequest,
  type BankrResult, type PreparedBankr } from "./bankr.js";
import { BANKR_FACTS_QUOTE, BANKR_HOLD_RETRY_MS, BANKR_REQUOTE_MARGIN_BPS, BASE_CHAIN_ID, BASE_USDC, bankrRequoteCandidate, bankrSlippageBps, baseLaneFactor, baseToLane, baseToRaw,
  type BaseAgenticConfig } from "./base.js";
import { decryptAgenticSession, type AgenticStore } from "./store.js";
import type { AgenticInstanceManager } from "./instances.js";
import { acquireAgenticFence } from "./obligations.js";
import { agenticList, committedSwapBlock, portfolioDependencies, resolveAgenticOrder, storedBankrFill, terminalizeAgenticOrder, type AgenticChain } from "./resolve.js";

/** The seven non-transport names of the CLI error set (baw.ts ERROR_NAMES): a quote refused under one of them is Binance refusing the order, not the network failing. */
const QUOTE_REFUSAL_NAMES: ReadonlySet<string> = new Set(["SERVICE_ERROR", "ORDER_API_ERROR", "APP_CONFIRMATION_REQUIRED", "INSUFFICIENT_BALANCE", "INSUFFICIENT_GAS", "INVALID_TOKEN", "INVALID_PARAMETER"]);

export type AgenticExecutionDeps = {
  store: AgenticStore; runner: BawRunner; chain: AgenticChain; instance: AgenticInstanceManager;
  masterKey: Buffer; positions: TradePositionStore; gateRunId?: string; simulateNoResponse?: boolean;
  /** CORE-SPEC 9.3: the validated Base configuration; absent on every other configuration. */
  base?: BaseAgenticConfig;
};

/** GRID-OPEN-LATEST-SPEC: passed only on the hosted opening lane's half swap. */
export type AgenticExecutionOptions = { gridArmLatest?: true };

/** CORE-SPEC 4.6: the hold codes cleared by the lane's next real order (write-tested); the read-tested ones are retested by a read. */
const BANKR_WRITE_TESTED: ReadonlySet<string> = new Set(["read-only-key", "region-unverified", "region-blocked", "wallet-paused", "daily-limit", "bankr-refused",
  // GRID-SPEC 7.4: the three holds a grid refusal adds; each is retested by the next real order.
  "contract-calls-off", "restricted-key", "gas-low"]);

export async function readAgenticSettings(deps: Pick<AgenticExecutionDeps, "store" | "runner" | "masterKey" | "base">,
  agentId: string, fence: AgenticFence): Promise<Record<string, unknown> | null> {
  const row = await deps.store.byAgent(agentId);
  if (row === null || row.hireFacts === null || !["bound", "hiring"].includes(row.state)
    || await deps.store.renewFence(fence) === null) return null;
  if (deps.base !== undefined) {
    // CORE-SPEC 4.6: no Bankr call on Base for an unheld wallet; a held one is retested only once 300 s old, by its own rule,
    // and changed only by the holdId CAS. `{}` means "no hold"; null means "still held" (or a hold this code does not know).
    const hold = row.settingsHold;
    if (hold === null) return {};
    const now = await deps.store.now();
    if (hold.holdId === undefined || now - hold.atMs < BANKR_HOLD_RETRY_MS) return null;
    if (BANKR_WRITE_TESTED.has(hold.code)) return await deps.store.retestBankrHold(row.pairingId, hold.holdId, true) === null ? null : {};
    const me = hold.code === "ip-not-allowed" || hold.code === "account-suspended";
    if (!me && hold.code !== "wallet-api" || !(deps.runner instanceof BankrRunner)) return null;
    const result = await deps.runner.run(me ? ["wallet", "status"] : BANKR_FACTS_QUOTE, bankrCredentialRef(row, deps.masterKey));
    await recordAgenticConnection(deps.store, agentId, result, deps.base);
    const cls = result.meta?.cls;
    const pass = result.kind === "ok" && cls === "ok" && (!me || (result.data as { address?: unknown }).address === row.walletAddress);
    const fail = me ? cls === "suspended" || cls === "ip-refused" : cls === "AGENTIC_QUOTE_REFUSED" || cls === "AGENTIC_QUOTE_INVALID";
    if (!pass && !fail) return null;
    return await deps.store.retestBankrHold(row.pairingId, hold.holdId, pass) !== null && pass ? {} : null;
  }
  const result = await deps.runner.run(["wallet", "settings"], decryptAgenticSession(row, deps.masterKey));
  await recordAgenticConnection(deps.store, agentId, result);
  if (result.kind !== "ok" || typeof result.data !== "object" || result.data === null) return null;
  const s = result.data as Record<string, unknown>;
  const daily = agenticDecimal(s["dailyLimit"]), x402 = agenticDecimal(s["x402DailyLimit"]);
  const max = typeof s["signInMaxTime"] === "string" ? Date.parse(s["signInMaxTime"]) : NaN;
  const code = s["tradeAllTokens"] !== true ? "trade-all-tokens" : s["abnormalTxnHandling"] !== "AutoReject" ? "abnormal-handling"
    : !Number.isSafeInteger(max) || max < row.hireFacts.hireEndMs + 3_600_000 ? "sign-in-time"
    : daily === null || daily < BigInt(row.hireFacts.quoteDayCapWei) * 2n ? "daily-limit"
    : row.hireFacts.hireSizing.cmcNewsEnabled === true && (x402 === null || x402 < 500_000_000_000_000_000n) ? "x402-limit" : null;
  if (code !== null) { await deps.store.patchWallet(row, { settingsHold: { code, atMs: await deps.store.now() } }); return null; }
  return s;
}

export async function recordAgenticConnection(store: AgenticStore, agentId: string, result: BankrResult, base?: BaseAgenticConfig): Promise<void> {
  const row = await store.byAgent(agentId);
  if (row?.state !== "bound") return;
  if (base !== undefined) {
    // CORE-SPEC 3.4, 4.7: on Base only the credential refusal (401 `Invalid API key`) is U, and only S2, S3 and S8 are
    // unreachable; an order refusal, a hold kind or an invalid quote changes neither field. Callers are the read paths the
    // 3.4 table allows; the diagnostic reads never call this.
    const m = result.meta;
    if (m === undefined) return;
    const u = m.cls === "U" || result.kind === "cli-error" && result.name === "SESSION_EXPIRED";
    const unreachable = result.kind === "no-response" && ["unreachable", "AGENTIC_UNREACHABLE", "S2", "S3", "S8"].includes(m.cls) && m.reason !== "S5" && m.reason !== "S7";
    if (!u && !unreachable) return;
    const at = await store.now();
    await store.patchWallet(row, { probe: { lastAtMs: row.probe?.lastAtMs ?? 0, firstUAtMs: u ? row.probe?.firstUAtMs ?? at : row.probe?.firstUAtMs ?? null,
      unreachableAtMs: unreachable ? at : row.probe?.unreachableAtMs ?? null, ...(row.probe?.keepAliveAtMs === undefined ? {} : { keepAliveAtMs: row.probe.keepAliveAtMs }) } });
    return;
  }
  const signal = bawConnectionSignal(result);
  if (result.kind === "ok" && !(typeof result.data === "object" && result.data !== null && "status" in result.data)) return;
  if (signal === "connected") return;
  const now = await store.now();
  await store.patchWallet(row, { probe: { lastAtMs: row.probe?.lastAtMs ?? 0,
    firstUAtMs: signal === "U" ? row.probe?.firstUAtMs ?? now : row.probe?.firstUAtMs ?? null,
    unreachableAtMs: signal === "unreachable" ? now : row.probe?.unreachableAtMs ?? null,
    ...(row.probe?.keepAliveAtMs === undefined ? {} : { keepAliveAtMs: row.probe.keepAliveAtMs }) } });
}

export async function executeAgenticTrade(input: ExecuteTradeInput, deps: AgenticExecutionDeps, options: AgenticExecutionOptions = {}): Promise<ExecuteTradeResult> {
  const { agent, request, idempotencyKey } = input;
  const meta = { idempotencyKey, decisionId: request.decisionId };
  const denied = (code: string): ExecuteTradeResult => ({ kind: "denied", status: 409, code });
  let wallet = await deps.store.byAgent(agent.id);
  if (wallet === null || wallet.walletAddress === null || wallet.hireFacts === null || agent.custodyModel !== "binance-agentic") return denied("not_executable");
  if (wallet.hireFacts.lending?.v === 1 || wallet.hireParams?.settings.tradeMode === "lending") return denied("TRADE_LENDING_NOT_SHARED");
  // AGENTIC-MEME-STOCKS-SPEC PA1: a paper meme hire never trades, whatever reaches this executor.
  if (wallet.hireFacts.meme?.mode === "paper") return denied("AGENTIC_MEME_PAPER");
  // 0 = not a portfolio hire: every portfolio branch below keys on this and leaves AI and Schedule hires as they were.
  const portfolioTokens = wallet.hireParams !== null && isTradePortfolioSettings(wallet.hireParams.settings) ? wallet.hireParams.settings.portfolioTokens!.length : 0;
  // R3.5: a gate run opened with side "dca" admits both sides of a DCA hire (its base, level and take-profit swaps); every other run side keeps its exact-match rule.
  const dcaSettings = wallet.hireParams !== null && isTradeDcaSettings(wallet.hireParams.settings) ? wallet.hireParams.settings : null;
  const dcaHire = dcaSettings !== null;
  const sideAllowed = (runSide: string): boolean => runSide === request.side || runSide === "dca" && dcaHire;
  // R3.6: a DCA hire admits a partial sell (its take profit sells Q <= the balance), as a portfolio does; every other sell is the whole balance.
  // AI-TRADE-SPEC 5.4: so does a Base AI hire, which sells exactly what its own buy bought.
  const partialSell = portfolioTokens > 0 || dcaHire || deps.base !== undefined && wallet.hireParams !== null && isTradfiAiSettings(wallet.hireParams.settings);
  if (wallet.settingsHold !== null) return denied("AGENTIC_SETTINGS_HOLD");
  if (request.side === "buy" && (wallet.entriesStopped !== null || wallet.drainRequestedAt !== null)) return denied("AGENTIC_ENTRIES_STOPPED");
  if (deps.gateRunId !== undefined) {
    const run = await deps.store.getRun(deps.gateRunId);
    if (run === null || run.agentId !== agent.id || run.wallet !== wallet.walletAddress || !sideAllowed(run.side)
      || run.closedAt !== null || run.dispatches >= run.maxDispatches || await deps.store.now() >= run.deadlineMs) return denied("AGENTIC_GATE_LIMIT");
  }
  const prior = await input.deps.journal.getByDecision(agent.id, request.decisionId);
  if (prior !== null) {
    if (prior.kind !== "trade" || prior.externalRef.paramsHash !== input.paramsHash) return denied("conflict");
    if (prior.state === "ROLLED_BACK") return { kind: "rolled-back", code: "NOT_ALLOWED", failureCode: "NOT_ALLOWED", meta };
    if (prior.state === "COMMITTED") return { kind: "committed", receipt: { status: "CONFIRMED",
      ...(prior.externalRef.txHash === undefined ? {} : { transactionHash: prior.externalRef.txHash }) },
      fill: deps.base === undefined || prior.externalRef.txHash === undefined ? null
        : await deps.store.getOrder(prior.idempotencyKey).then(row => row === null ? null : storedBankrFill(row, prior.externalRef.txHash!)), meta };
    return { kind: "unknown", meta };
  }
  if (wallet.state !== "bound" || agent.status !== "armed" || !deps.instance.canClaim) return denied("not_executable");
  let fence = await acquireAgenticFence(deps.store, wallet.walletAddress, deps.instance.row.instanceId);
  if (fence === null) return denied("agentic_wallet_busy");
  let order: AgenticOrder | null = null;
  // CORE-SPEC 3.2, build note package 4 (b) 2: the Base path runs only on the Bankr adapter; any other runner fails closed.
  const bankr = deps.base !== undefined && deps.runner instanceof BankrRunner ? deps.runner : null;
  // CORE-SPEC 4.6: the last classified executor-quote refusal, so the catch path re-seals with the same fields. It is set
  // inside the quote closure below, so the initializer is widened (`as`) and the catch path does not narrow it to null.
  let lastSeal = null as { code: string; note: string; cooldown: { hold: string | null } } | null;
  const seal = async (code: string, note: string = code, cooldown?: { hold: string | null }): Promise<ExecuteTradeResult> => {
    if (order !== null) {
      const sealed = await deps.store.patchOrder(order, { dispatch: "sealed", cliResult: note }, cooldown);
      if (sealed === null) return { kind: "unknown", meta };
      const terminal = await terminalizeAgenticOrder(deps.store, input.deps.journal, sealed);
      if (terminal?.outcome !== "rolled-back") return { kind: "unknown", meta };
    }
    // A sealed portfolio leg proves no dispatch: it is released for re-planning, as Altana releases a pre-submit refusal (deniedBy). Only a sell the quote refuses as a LEG error stays terminal.
    const legRefusal = request.side === "sell" && code === "AGENTIC_QUOTE_REFUSED" && /:(INVALID_TOKEN|INVALID_PARAMETER)$/u.test(note);
    return { kind: "rolled-back", code, failureCode: "NOT_ALLOWED", meta: portfolioTokens > 0 && !legRefusal ? { ...meta, deniedBy: "session" } : meta };
  };
  try {
    if (deps.base !== undefined && bankr === null) return denied("not_executable");
    const hiredSettings = wallet.hireParams?.settings;
    if (hiredSettings !== undefined && isTradeLpSettings(hiredSettings)) return denied("not_executable");
    const receiptHead = deps.base === undefined || hiredSettings !== undefined && isTradeGridSettings(hiredSettings) ? null : portfolioTokens > 0 ? "latest" : "safe";
    const chain = deps.base === undefined ? deps.chain : deps.chain.at!(receiptHead ?? "finalized");
    if (await deps.store.walletObligations(wallet.walletAddress, { decisionId: request.decisionId })) return denied("AGENTIC_WALLET_OBLIGATION");
    if (agent.sessionFacts === null) return denied("not_executable");
    // R3.5: the Altana DCA parser sets minEntryWei = entryWei = base, so a level buy (amount = the order size) is checked as if its amount were the base. Nothing else about the request changes.
    const boundsRequest = dcaSettings !== null && request.side === "buy" && request.amountWei === BigInt(dcaSettings.dcaOrderWei!) ? { ...request, amountWei: BigInt(dcaSettings.entryWei) } : request;
    const bounds = await tradfiV2SwapRefusal({ ...input.deps, trade: { ...input.deps.trade, feeBps: 0 } }, agent, agent.sessionFacts, boundsRequest);
    if (!bounds.ok) return denied(bounds.code);
    // CORE-SPEC 7.1: on Base the scan cache key names chain 8453 (cache key only).
    const scan = await input.scanGate.evaluate({ chainId: deps.base === undefined ? 56 : BASE_CHAIN_ID, token: request.token, side: request.side,
      ...(input.signal === undefined ? {} : { signal: input.signal }) });
    if (scan.verdict === "deny") return denied("SCAN_DENIED");
    if (request.settlementAsset !== "USDT" || request.amountWei <= 0n || request.minOutWei <= 0n || request.quotedOutWei < request.minOutWei) return denied("AGENTIC_AMOUNT_UNREPRESENTABLE");
    // CORE-SPEC 5.3: the real settlement token on Base is USDC; the "USDT" request label above is never sent (BSC I2).
    const W = wallet.walletAddress, token = agenticAddress(request.token), usdt = agenticAddress(deps.base === undefined ? USDT_56 : BASE_USDC);
    const from: Address = request.side === "buy" ? usdt : token, to = request.side === "buy" ? token : usdt;
    // A Schedule agent never sells, so its buy floor counts one token however many fills it holds.
    // A portfolio never opens a position: its buy floor counts the granted stocks, (N + 2) x 0.0004 BNB.
    // CORE-SPEC 7.1, 5.3: no native floor on Base (Bankr pays the swap gas, FINDINGS 1.17).
    if (deps.base === undefined) {
      const open = bounds.scheduleAgent ? 1 : portfolioTokens > 0 ? portfolioTokens : (await deps.positions.listOpen(agent.ownerAddress, agent.id)).length;
      // AGENTIC-EARN-SPEC 3.10: an earn hire's buy never spends the last 0.0004 BNB redeem reserve; sells keep their floor.
      if (await deps.chain.balance(W, null) < (request.side === "buy" ? BigInt(open + 2 + (wallet.hireFacts.earn !== undefined ? 1 : 0)) * 400_000_000_000_000n : 100_000_000_000_000n)) return denied("AGENTIC_LOW_BNB");
    }
    const metadata = await chain.metadata(token), multiplier = await chain.multiplier(token);
    if (metadata.decimals !== 18 || multiplier < 10n ** 18n) return denied("AGENTIC_AMOUNT_UNREPRESENTABLE");
    // CORE-SPEC 5.4: an amount off its token's grid is refused before any row exists, never rounded.
    const onGrid = (t: Address): boolean => { try { baseToRaw(t, request.amountWei); return true; } catch { return false; } };
    // Hotfix 2026-12-02 (operator: "sửa luôn phần swap mở lưới đọc USDC ở latest, hot fix thôi"): the opted-in Grid half swap reads its
    // USDC by hash at the two RPCs' common `latest` block, as the funding step does (HIRE-FLOW-SPEC 2.1), instead of `finalized`, so a hire
    // made right after its deposit opens without waiting about 20 minutes for finality. A failed read refuses; Bankr's swap still spends
    // only what the wallet holds. Every other order, and a Grid hire without the opening-latest option, keeps the finalized read.
    const gridArmLatestCash = deps.base !== undefined && options.gridArmLatest === true && request.side === "buy"
      && hiredSettings !== undefined && isTradeGridSettings(hiredSettings) && deps.chain.fundingBalances !== undefined;
    async function spendBalance(t: Address): Promise<bigint | null> {
      if (receiptHead === null && gridArmLatestCash && t === usdt) {
        try { return (await deps.chain.fundingBalances!(W)).usdcLane; } catch { return null; }
      }
      if (receiptHead === null) return chain.balance(W, t);
      try {
        const orders = await deps.store.orders(W), after = committedSwapBlock(orders);
        return after === null ? null : await chain.balanceFrom!(W, t, after, receiptHead === "latest" ? portfolioDependencies(orders) : undefined);
      } catch { return null; }
    }
    let fromQty = agenticUiString(request.amountWei), multiplierPre = agenticUiString(multiplier);
    let wholeSafeBalance = false;
    if (request.side === "buy") {
      if (deps.base !== undefined && !onGrid(usdt)) return denied("AGENTIC_AMOUNT_UNREPRESENTABLE");
      const cash = await spendBalance(usdt);
      if (cash === null) return denied("AGENTIC_BALANCE_UNAVAILABLE");
      if (cash < request.amountWei) return denied("AGENTIC_LOW_USDT");
    } else if (deps.base !== undefined) {
      // CORE-SPEC 5.3, 5.4: the sell quantity is the chain balance in lane units (no Bankr balance read), on the 10^10 grid.
      const held = await spendBalance(token);
      if (held === null) return denied("AGENTIC_BALANCE_UNAVAILABLE");
      if ((partialSell ? held < request.amountWei : held !== request.amountWei) || !onGrid(token)) return denied("AGENTIC_AMOUNT_UNREPRESENTABLE");
      wholeSafeBalance = receiptHead === "safe" && held === request.amountWei;
    } else {
      // A portfolio sell is partial (R < B): the wallet may hold more than the planned amount. Every other sell is the whole balance.
      const held = await deps.chain.balance(W, token);
      if (partialSell ? held < request.amountWei : held !== request.amountWei) return denied("AGENTIC_AMOUNT_UNREPRESENTABLE");
      if (await deps.store.renewFence(fence) === null) return denied("agentic_wallet_busy");
      const balance = await deps.runner.run(["wallet", "balance", "--tokenAddress", token], decryptAgenticSession(wallet, deps.masterKey));
      await recordAgenticConnection(deps.store, agent.id, balance);
      if (balance.kind !== "ok" || !Array.isArray(balance.data)) return denied("AGENTIC_UNREACHABLE");
      const cache = typeof balance.rwaTokens === "object" && balance.rwaTokens !== null && "tokens" in balance.rwaTokens && Array.isArray(balance.rwaTokens.tokens) ? balance.rwaTokens.tokens : null;
      const cached = cache?.find((v: unknown) => v !== null && typeof v === "object"
        && (v as Record<string, unknown>)["contractAddress"]?.toString().toLowerCase() === token
        && (v as Record<string, unknown>)["chainId"]?.toString() === "56" && (v as Record<string, unknown>)["kind"] === "bstock") as Record<string, unknown> | undefined;
      const reported = balance.data.find((v: unknown) => v !== null && typeof v === "object" && (v as Record<string, unknown>)["binanceChainId"] === "56"
        && (v as Record<string, unknown>)["address"]?.toString().toLowerCase() === token) as Record<string, unknown> | undefined;
      if (typeof cached?.["multiplier"] !== "string" || typeof reported?.["balance"] !== "string") return denied("AGENTIC_AMOUNT_UNREPRESENTABLE");
      multiplierPre = cached["multiplier"];
      const quantity = agenticSellAmount(request.amountWei, multiplierPre, reported["balance"], partialSell ? held : request.amountWei);
      if (quantity === null) return denied("AGENTIC_AMOUNT_UNREPRESENTABLE");
      fromQty = quantity;
    }
    const settings = await readAgenticSettings(deps, agent.id, fence);
    if (settings === null) return denied("AGENTIC_SETTINGS_UNREADABLE");
    // CORE-SPEC 4.6: no Bankr call returns a daily quota, so the quota check is not made on Base (it would deny every order).
    if (deps.base === undefined && request.side === "buy" && agenticDecimal(settings["dailyLimit"])! - agenticDecimal(settings["quotaUsed"])! < request.amountWei) return denied("AGENTIC_DAILY_QUOTA");
    const now = await deps.store.now();
    // CORE-SPEC 7.1: no list snapshot on Base (attribution is by the answer hash and the UserOperation, 6.3).
    const snapshot = deps.base !== undefined ? null : await agenticList(deps.runner, deps.store, deps.masterKey, agent.id, fence,
      ["--fromToken", from, "--toToken", to, "--startTime", String(now - 86_400_000)]);
    if (deps.base === undefined && snapshot === null) return denied("AGENTIC_LIST_SNAPSHOT_INCOMPLETE");
    // TRADING-INSTANT-AMENDMENT-1: only the whole safe balance read under this T1 fence is exempt.
    if (deps.base !== undefined && receiptHead !== "latest" && request.side === "sell" && !wholeSafeBalance && await deps.store.unfinalBuys(W, token)) return denied("AGENTIC_SELL_AWAITS_FINALITY");
    order = { idempotencyKey, kind: "swap", walletAddress: W, agentId: agent.id, decisionId: request.decisionId,
      side: request.side, fromToken: from, toToken: to, amountAtomic: request.amountWei.toString(),
      intendedRaw: request.side === "sell" ? request.amountWei.toString() : null, fromQty, minOutAtomic: request.minOutWei.toString(),
      binanceQuoteOutAtomic: null, slippagePct: null, multiplierPre, multiplierUsed: null,
      listSnapshot: snapshot === null ? null : { takenAtMs: now, startTimeMs: now - 86_400_000, ids: snapshot.rows.map(r => bawOrderId(r["orderId"])!) },
      operationId: null, walletNoncePre: null, quoteAt: null, dispatch: "unclaimed", claimedAt: null, claimant: null,
      fenceToken: null, claimDeadline: null, response: null, cliResult: null, returnedOrderId: null, listedOrderId: null,
      txHash: null, approveTxHash: null, outcome: "open", holdReason: null,
      evidence: deps.base !== undefined && portfolioTokens > 0 && request.side === "buy" && wallet.hireParams?.acceptedDedicatedWallet === true && deps.gateRunId === undefined
        ? { dedicatedPortfolioBuy: true } : null, fillCheck: "none", createdAt: now, updatedAt: now, receiptHead };
    const quoteSpendWei = request.side === "buy" ? request.amountWei : 0n;
    const begun = await deps.store.beginSwap(order, { idempotencyKey, agentId: agent.id, ownerAddress: W, kind: "trade", decisionId: request.decisionId,
      externalRef: { paramsHash: input.paramsHash, sessionGeneration: 1, ...(request.side === "buy" ? { quoteSpendWei: quoteSpendWei.toString() } : {}) },
      nativeSpendWei: 0n, ...(request.side === "buy" ? { quoteSpendWei } : {}) }, now - 86_400_000, deps.base === undefined ? undefined : fence);
    if (begun === null) return denied("agentic_wallet_busy");
    if (!begun.created) return { kind: "unknown", meta };
    if ((begun.otherQuoteSpendWei ?? 0n) + quoteSpendWei > BigInt(wallet.hireFacts!.quoteDayCapWei)) return await seal("QUOTE_DAILY_CAP");
    if (await deps.store.renewFence(fence) === null) return await seal("agentic_wallet_busy");
    let raw: bigint, slippage = "";
    if (bankr !== null) {
      // CORE-SPEC 5.4: on Base the quote itself takes S, so the settings are read before the quote (BSC reads them after it),
      // and the same S is the swap's. S below Bankr's minimum refuses; headroom is never raised to fit Bankr.
      const storedSettings = await input.deps.settingsStore?.get(agent.ownerAddress, agent.id);
      const parsedSettings = storedSettings == null ? null : parseTradeSettings(storedSettings.params);
      if (parsedSettings?.ok !== true) return await seal("AGENTIC_SETTINGS_UNREADABLE");
      let S: number;
      try { S = bankrSlippageBps(parsedSettings.value.effective.slippageBps, input.deps.trade.maxSlippageBps); } catch { return await seal("AGENTIC_QUOTE_NO_HEADROOM"); }
      const credential = bankrCredentialRef(wallet, deps.masterKey);
      // CORE-SPEC 5.4 E1 and E5: one executor quote at `bps`, classified by 3.4. An S6 answer's seal details are retained at
      // classification, before the connection bookkeeping is awaited (4.6, review Y02), so a throw there still seals with them.
      const quoteAt = async (bps: number): Promise<{ toCoinAmount: string; minBuyAmount: string; minBuyRaw: string; quoteId?: string } | string> => {
        const quote = await bankr.run(["market-order", "quote", "--fromToken", from, "--toToken", to, "--fromTokenQty", fromQty, "--slippageBps", String(bps),
          "--chain", String(BASE_CHAIN_ID)], credential);
        const cls = quote.meta?.cls;
        // CORE-SPEC 3.4 read paths, 4.6 (T2): an S6 executor quote seals WITH next_write_at (and a hold kind's hold) in one write.
        if (quote.kind === "cli-error" && cls === "AGENTIC_QUOTE_REFUSED") {
          lastSeal = { code: "AGENTIC_QUOTE_REFUSED", note: `quote-refused:${quote.code}:${quote.name}`, cooldown: { hold: BANKR_REFUSALS.find(row => row.name === quote.name)?.hold ?? null } };
        }
        await recordAgenticConnection(deps.store, agent.id, quote, deps.base);
        if (lastSeal !== null) return lastSeal.code;
        if (quote.kind !== "ok" || cls !== "ok") return cls === "AGENTIC_QUOTE_INVALID" ? "AGENTIC_QUOTE_INVALID" : "AGENTIC_UNREACHABLE";
        return quote.data as { toCoinAmount: string; minBuyAmount: string; minBuyRaw: string; quoteId?: string };
      };
      const sealQuote = async (code: string): Promise<ExecuteTradeResult> => lastSeal === null ? await seal(code) : await seal(lastSeal.code, lastSeal.note, lastSeal.cooldown);
      let q = await quoteAt(S), sent = S;
      if (typeof q === "string") return await sealQuote(q);
      // CORE-SPEC 5.4 E2 to E4 on Q1, in raw units of T against the decision floor M = request.minOutWei.
      const next = bankrRequoteCandidate({ outRaw: BigInt(q.toCoinAmount), minRaw: BigInt(q.minBuyRaw), minOutWei: request.minOutWei, factor: baseLaneFactor(to),
        slippageBps: S, marginBps: BANKR_REQUOTE_MARGIN_BPS });
      if (next.kind === "seal") return await seal(next.code);
      if (next.kind === "requote") {
        q = await quoteAt(next.slippageBps);
        if (typeof q === "string") return await sealQuote(q);
        // CORE-SPEC 5.4 E6: the one comparison, on the minimum Bankr RETURNED with Q2; there is never a third quote.
        if (baseToLane(to, BigInt(q.minBuyRaw)) < request.minOutWei) return await seal("AGENTIC_QUOTE_BELOW_MIN");
        sent = next.slippageBps;
      }
      // CORE-SPEC 7.1, B11: everything recorded comes from the sent quote alone (Q1 at E3 or Q2 at E6): its output in lane units
      // of T, its slippage, and the canonical request R with the derived key K, its `minBuyAmount` string unchanged and its
      // `quoteId` only if it returned one; R is frozen once into the row with its digest.
      raw = baseToLane(to, BigInt(q.toCoinAmount));
      const R = bankrSwapRequest({ amount: fromQty, fromChain: "base", fromToken: from, idempotencyKey: bankrIdempotencyKey(idempotencyKey), minBuyAmount: q.minBuyAmount,
        ...(q.quoteId === undefined ? {} : { quoteId: q.quoteId }), slippageBps: sent, toChain: "base", toToken: to });
      order = await deps.store.patchOrder(order, { quoteAt: await deps.store.now(), binanceQuoteOutAtomic: raw.toString(), slippagePct: String(sent),
        bankrRequest: R, bankrRequestDigest: bankrRequestDigest(R) });
    } else {
      const quote = await deps.runner.run(["market-order", "quote", "--fromToken", from, "--toToken", to,
        "--fromTokenQty", fromQty, "--binanceChainId", "56"], decryptAgenticSession(wallet, deps.masterKey));
      await recordAgenticConnection(deps.store, agent.id, quote);
      if (quote.kind !== "ok" || typeof quote.data !== "object" || quote.data === null) {
        // A portfolio hire shows Binance's own refusal at quote time as itself; transport and session failures stay unreachable.
        if (portfolioTokens > 0 && quote.kind === "cli-error" && QUOTE_REFUSAL_NAMES.has(quote.name)) return await seal("AGENTIC_QUOTE_REFUSED", `quote-refused:${quote.code}:${quote.name}`);
        return await seal("AGENTIC_UNREACHABLE");
      }
      const q = (quote.data as Record<string, unknown>)["toCoinAmount"];
      const quoted = typeof q !== "string" ? null : request.side === "sell" ? agenticDecimal(q) : agenticQuoteRaw(q, multiplierPre);
      if (quoted === null || quoted < request.minOutWei) return await seal("AGENTIC_QUOTE_BELOW_MIN");
      raw = quoted;
      const storedSettings = await input.deps.settingsStore?.get(agent.ownerAddress, agent.id);
      const parsedSettings = storedSettings == null ? null : parseTradeSettings(storedSettings.params);
      if (parsedSettings?.ok !== true) return await seal("AGENTIC_SETTINGS_UNREADABLE");
      const percent = agenticSlippage(raw, request.minOutWei, Math.min(input.deps.trade.maxSlippageBps, parsedSettings.value.effective.slippageBps));
      if (percent === null) return await seal("AGENTIC_QUOTE_NO_HEADROOM");
      slippage = percent;
      order = await deps.store.patchOrder(order, { quoteAt: await deps.store.now(), binanceQuoteOutAtomic: raw.toString(), slippagePct: slippage });
    }
    if (order === null) return { kind: "unknown", meta };
    const renewed = await deps.store.renewFence(fence);
    if (renewed === null) return await seal("agentic_wallet_busy");
    fence = renewed;
    // CORE-SPEC 7.1: on Base the prepared swap is exactly the stored R, and the runner holds the credential reference only (B1).
    const sent = order.bankrRequest ?? null;
    const command: PreparedBankr = bankr !== null ? await bankr.prepare(["market-order", "swap", "--request", sent ?? "", "--chain", String(BASE_CHAIN_ID)], bankrCredentialRef(wallet, deps.masterKey))
      : await deps.runner.prepare(["market-order", "swap", "--fromToken", from, "--toToken", to,
        "--fromTokenQty", fromQty, "--slippage", slippage, "--binanceChainId", "56"], decryptAgenticSession(wallet, deps.masterKey));
    let grant: { grantAt: number; anchorBlock: number } | undefined;
    try {
      if (bankr !== null) {
        // CORE-SPEC 7.1: the anchor before the write slot (failure seals AGENTIC_UNREACHABLE), then the slot (8.1, B3): at
        // most 15 s, the grant time g from the database clock; refused seals BANKR_WRITE_BUSY (T2); then the fence again.
        let anchor: bigint | null;
        try { anchor = chain.anchor === undefined ? null : await chain.anchor(); } catch { anchor = null; }
        if (anchor === null || anchor < 0n) return await seal("AGENTIC_UNREACHABLE");
        // Recheck the latest spend and its dependencies before taking the five-second send grant.
        if (receiptHead === "latest") {
          const balance = await spendBalance(from);
          if (balance === null || balance < request.amountWei) return await seal("AGENTIC_BALANCE_UNAVAILABLE");
        }
        const g = await acquireBankrWriteSlot(deps.store);
        if (g === null) return await seal("BANKR_WRITE_BUSY");
        const slotFence = await deps.store.renewFence(fence);
        if (slotFence === null) return await seal("agentic_wallet_busy");
        fence = slotFence;
        grant = { grantAt: g, anchorBlock: Number(anchor) };
      }
      if (deps.gateRunId !== undefined) {
        const run = await deps.store.getRun(deps.gateRunId);
        const notional = request.side === "buy" ? request.amountWei : raw;
        if (run === null || run.agentId !== agent.id || run.wallet !== W || !sideAllowed(run.side)
          || notional > agenticDecimal(run.maxNotionalUsdt)! || !await deps.store.consumeRun(run.runId, "dispatch")) return await seal("AGENTIC_GATE_LIMIT");
      }
      if (await deps.store.walletObligations(W, { orderKey: idempotencyKey, decisionId: request.decisionId })) return await seal("AGENTIC_WALLET_OBLIGATION");
      deps.instance.beginDispatch();
      const tq = process.hrtime.bigint(), wall = Date.now();
      command.environment["FOURLPHA_START_DEADLINE_MS"] = String(wall + 7_000);
      try {
        const claimed = await deps.store.claimOrder(order, fence, grant);
        if (claimed === null) return await seal("AGENTIC_CLAIM_REFUSED");
        order = claimed;
        if (Number(process.hrtime.bigint() - tq) >= 5_000_000_000) return await seal("spawn-late");
        // CORE-SPEC 7.1, B2: start() sends exactly the stored R. The claimed row's R, its digest and its key must all agree with
        // what was prepared; otherwise nothing is sent and the order is a proven non-send (T5).
        const intact = bankr === null || sent !== null && claimed.bankrRequest === sent && claimed.bankrRequestDigest === bankrRequestDigest(sent)
          && bankrSwapFields(sent)?.idempotencyKey === bankrIdempotencyKey(idempotencyKey);
        let result: BankrResult = intact ? await command.start() : { kind: "not-started", sessionPresent: false };
        // 14.2 `--simulate-no-response` (seam of execute.ts:207): the real answer is awaited, then discarded. On Base its projected
        // canonical result (S4 or S4r only, never a body) is kept as witness source (b) of 7.4; any other Base answer is recorded as without the flag.
        let simulated: Record<string, unknown> | null = null;
        if (deps.simulateNoResponse) {
          const d = result.kind === "ok" ? result.data as Record<string, unknown> : {};
          if (bankr !== null && result.kind === "ok" && (result.meta?.cls === "S4" || result.meta?.cls === "S4r") && typeof d["hash"] === "string") {
            simulated = { source: "simulated-no-response", reference: bankrIdempotencyKey(idempotencyKey), cls: result.meta.cls, hash: d["hash"], requestDigest: claimed.bankrRequestDigest,
              ...(typeof d["amountSoldRaw"] === "string" ? { rawSold: d["amountSoldRaw"] } : {}), ...(typeof d["amountReceivedRaw"] === "string" ? { rawReceived: d["amountReceivedRaw"] } : {}) };
          }
          if (bankr === null || simulated !== null) result = { kind: "no-response", code: "no-response", sessionPresent: true };
        }
        if (result.kind === "not-started") {
          const stopped = await deps.store.patchOrder(order, { dispatch: "not-started", cliResult: "not-started" });
          if (stopped === null) { console.error("agentic_late_response", idempotencyKey, "not-started"); return { kind: "unknown", meta }; }
          const terminal = await terminalizeAgenticOrder(deps.store, input.deps.journal, stopped);
          if (terminal?.outcome !== "rolled-back") return { kind: "unknown", meta };
          return { kind: "rolled-back", code: "not-started", failureCode: "NOT_ALLOWED", meta: portfolioTokens > 0 ? { ...meta, deniedBy: "session" } : meta };
        }
        let response: { response: "accepted" | "rejected" | "no-response"; note: string }, patch: Partial<AgenticOrder>, cooldown: { hold: string | null } | undefined;
        if (bankr !== null) {
          // CORE-SPEC 3.4, 7.2 T6 to T9: the answer recorded by the transition of its class, in one write; S6 with its 4.6 writes.
          const cls = result.meta?.cls, d = result.kind === "ok" ? result.data as Record<string, unknown> : {};
          if (result.kind === "ok" && (cls === "S4" || cls === "S4r") && typeof d["hash"] === "string") {
            response = { response: cls === "S4" ? "accepted" : "rejected", note: cls === "S4" ? "accepted" : "reverted" };
            patch = { response: response.response, returnedOrderId: d["hash"], cliResult: response.note, holdReason: null,
              ...(typeof d["approvalTxHash"] === "string" ? { approvalHash: d["approvalTxHash"] as Hex } : {}),
              ...(typeof d["amountSoldRaw"] === "string" ? { rawSold: d["amountSoldRaw"] } : {}), ...(typeof d["amountReceivedRaw"] === "string" ? { rawReceived: d["amountReceivedRaw"] } : {}) };
          } else if (result.kind === "cli-error" && cls === "S6") {
            response = { response: "rejected", note: `bankr:${result.code}:${result.name}` };
            patch = { response: "rejected", returnedOrderId: null, cliResult: response.note, holdReason: null };
            cooldown = { hold: BANKR_REFUSALS.find(row => row.name === result.name)?.hold ?? null };
          } else {
            // T9: held. A hash hint is diagnostic only (7.3), never a witness.
            response = { response: "no-response", note: result.meta?.cls ?? "no-response" };
            const hint = result.meta?.hashHint ?? null;
            const recoverPortfolio = receiptHead === "latest" && wallet.hireParams?.acceptedDedicatedWallet === true
              && hint === null && simulated === null && deps.gateRunId === undefined
              && ["S2", "S3", "S8"].includes(result.meta?.cls ?? "");
            // Hotfix 2026-12-03: an unrecognized answer keeps its HTTP status and closed shape (diagnostic only, never a witness).
            const answer = result.meta?.answer === undefined ? null : { cls: result.meta.cls, status: result.meta.httpStatus, ...result.meta.answer };
            patch = { response: "no-response", holdReason: "no-response",
              ...(recoverPortfolio ? { evidence: { portfolioAnswerAtMs: await deps.store.now(), ...(answer === null ? {} : { answer }) } }
                : hint === null && simulated === null && answer === null ? {} : { evidence: { ...(hint === null ? {} : { hint }),
                  ...(simulated === null ? {} : { simulatedAnswer: simulated }), ...(answer === null ? {} : { answer }) } }) };
          }
        } else {
          const baw = bawSwapResponse(result);
          const cache = result.kind === "ok" && typeof result.rwaTokens === "object" && result.rwaTokens !== null && "tokens" in result.rwaTokens && Array.isArray(result.rwaTokens.tokens) ? result.rwaTokens.tokens : [];
          const used = cache.find((v: unknown) => v !== null && typeof v === "object" && (v as Record<string, unknown>)["contractAddress"]?.toString().toLowerCase() === token) as Record<string, unknown> | undefined;
          response = baw;
          patch = { response: baw.response, cliResult: baw.note, returnedOrderId: baw.orderId,
            multiplierUsed: request.side === "sell" && typeof used?.["multiplier"] === "string" && /^\d+(\.\d+)?$/.test(used["multiplier"]) ? used["multiplier"] : null,
            holdReason: baw.response === "no-response" ? "no-response" : null };
        }
        const recorded = await deps.store.patchOrder(order, patch, cooldown);
        if (recorded === null) { console.error("agentic_late_response", idempotencyKey, response.response); return { kind: "unknown", meta }; }
        order = recorded;
        await recordAgenticConnection(deps.store, agent.id, result, deps.base);
        const journal = await input.deps.journal.get(idempotencyKey);
        if (journal?.state === "PENDING") {
          if (response.response === "accepted") await input.deps.journal.markInProgress(idempotencyKey, {});
          else await input.deps.journal.markUnknown(idempotencyKey, response.note);
        }
        if (response.response !== "no-response") {
          const until = process.hrtime.bigint() + 20_000_000_000n;
          const latest = options.gridArmLatest === true && deps.gateRunId === undefined && response.response === "accepted";
          let latestBlocked = false;
          do {
            const fill = await resolveAgenticOrder({ ...deps, journal: input.deps.journal, order, fence,
              ...(latest ? { gridArmLatest: true, onGridArmLatestBlocked: () => { latestBlocked = true; } } : {}) });
            const current = await deps.store.getOrder(idempotencyKey);
            if (current?.outcome === "committed" && current.txHash !== null) return { kind: "committed", receipt: { status: "CONFIRMED", transactionHash: current.txHash }, fill, meta };
            if (current?.outcome === "rolled-back") return { kind: "rolled-back", code: "binance-rejected", failureCode: "NOT_ALLOWED", meta };
            if (current?.holdReason !== null || latestBlocked) break;
            await new Promise<void>(resolve => setTimeout(resolve, 2_000));
          } while (process.hrtime.bigint() < until);
        }
        return { kind: "unknown", meta };
      } finally { deps.instance.endDispatch(); }
    } finally { await command.close(); }
  } catch {
    // CORE-SPEC 4.6: a failed seal of an S6 executor quote is re-sealed with the same fields; if that fails too, the row stays unclaimed (T3).
    if (order?.dispatch === "unclaimed") return lastSeal === null ? await seal("AGENTIC_UNREACHABLE") : await seal(lastSeal.code, lastSeal.note, lastSeal.cooldown);
    return order === null ? denied("AGENTIC_UNREACHABLE") : { kind: "unknown", meta };
  } finally { await deps.store.releaseFence(fence); }
}
