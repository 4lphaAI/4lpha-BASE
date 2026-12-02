import { randomBytes, randomUUID, createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Hono, type Context } from "hono";
import type { Address } from "viem";
import type { AgentStore } from "../store/agents.js";
import { AgentExistsError } from "../store/agents.js";
import type { TradeSettingsStore } from "../store/tradeSettings.js";
import type { CmcBudgetStore } from "../store/tradeCmc.js";
import { isTradeDcaSettings, isTradeGridSettings, isTradeLendingSettings, isTradeLpSettings, isTradePortfolioSettings, isTradeScheduleSettings, isTradfiAiSettings, parseTradeSettings, tradeSettingsDigest } from "../trade/settings.js";
import { dcaPoolForToken, dcaPoolLegs } from "../trade/dca.js";
import { MAX_GRANTED_TOKENS_TRADFI, checkTradfiPortfolioSizing, checkTradfiScheduleSizing, checkTradfiV2Sizing, tradfiV2NativeReserveWei } from "../trade/sizing.js";
import { MAX_UINT256, USDT_56 } from "../trade/settlement.js";
import { AGENTIC_HIRE_REASONS, agenticAddress, agenticDecimal, agenticGate, agenticGateInput, agenticHasCmc, agenticHireBudgetWei, agenticHireIdentity, agenticQuoteDayCapWei, agenticUiString, parseAgenticHireParams, projectAgenticSessionFacts,
  type AgenticHireFacts, type AgenticHireParams, type AgenticWallet, type AgenticFactsRead, type AgenticFence, type AgenticSession, type BankrFactsRead } from "./domain.js";
import { type BawRunner } from "./baw.js";
import { AgenticStore, encryptAgenticSession, decryptAgenticSession, encryptBankrCredential, type AgenticOwnerAuth } from "./store.js";
import { BANKR_REFUSALS, BankrRunner, bankrCredentialRef, type BankrResult } from "./bankr.js";
import { BANKR_FACTS_QUOTE, BASE_PINNED_STOCKS, BASE_STOCK_TWINS, BASE_CHAIN_ID, BASE_USDC, OWNER_FRESH_MS, OWNER_SESSION_MS, baseLaneFactor } from "./base.js";
import type { AgenticChain } from "./resolve.js";
import type { AgenticInstanceManager } from "./instances.js";
import { acquireAgenticFence } from "./obligations.js";
import { categoryForAgenticHire } from "../identity/types.js";
import { AGENTIC_RFQ_PIN_MAX, agenticRfqFacts, mapWithConcurrency, type AgenticRfqPin } from "./rfq.js";
import { EARN_PRODUCTS, earnConfigured, type EarnProduct } from "./earnAdapter.js";
import { EARN_DUST_WEI } from "./earn.js";
import type { BaseAgenticConfig } from "./base.js";
import { GRID_RAILS, gridAdmission, gridEconomics, gridShapeOf } from "./grid.js";
import { BASE_GRID_POOLS, GRID_USDC, readGridBalance, readGridPool, readGridPoolPins, type GridChain } from "./slipstream.js";
import { lpRangeValid, lpSwapPlan } from "./lpMath.js";
import { createLpLiquidityView, lpLiquidityWindow } from "./lpLiquidityView.js";
import { createGridOhlcv, GRID_OHLCV_INTERVALS, type GridOhlcvInterval } from "./gridOhlcv.js";
import { createGridPoolFacts } from "./gridPools.js";
import { lendingFreshHead, readLendingBorrower, readLendingSnapshot, previewLendingDeposit } from "./lendingChain.js";
import { lendingGasProjection, lendingGasRequired, splitLendingReserve } from "./lendingMath.js";
import { lendingHead, lendingPreview, markLendingReserve, newLendingRun } from "./lendingRun.js";

const digest = (text: string): string => createHash("sha256").update(text).digest("hex");
const LENDING_ADMISSION_ERRORS = ["lending-disabled", "lending-wallet-pair", "lending-head-unavailable", "lending-position-unsupported",
  "lending-giver-disabled", "lending-usdc-low", "lending-gas-low", "lending-existing-exposure", "lending-vault-unavailable", "lending-bankr-refused"];
export type AgenticRoutesDeps = {
  store: AgenticStore; agents: AgentStore; settings: TradeSettingsStore; cmc: CmcBudgetStore;
  runner: BawRunner; chain: AgenticChain; masterKey: Buffer; instance: AgenticInstanceManager;
  ready(): boolean; origins: readonly string[]; publicView(wallet: Address): Promise<unknown>;
  resumeEnding(row: AgenticWallet): Promise<void>;
  /** AGENTIC_DCA_ENABLED of this process: absent or false refuses every DCA hire (dca-disabled). */
  dcaEnabled?: boolean;
  /** AGENTIC_AI_ENABLED of this process (AI-TRADE-SPEC 10.3, Base only): absent or false refuses every AI hire of Base (ai-disabled). */
  aiEnabled?: boolean;
  /** AGENTIC_PORTFOLIO_ENABLED of this process (PORTFOLIO-SPEC 9.4, Base only): absent or false refuses every portfolio hire of Base (portfolio-disabled). */
  portfolioEnabled?: boolean;
  /** AGENTIC_RFQ_STOCKS_ENABLED of this process (AGENTIC-RFQ-STOCKS E1): absent or false leaves every hire on today's pin and sizing. */
  rfqEnabled?: boolean;
  /** AGENTIC_MEME_STOCKS_ENABLED of this process (AGENTIC-MEME-STOCKS-SPEC 9.1): absent or false refuses every 8-key paper meme body. */
  memeEnabled?: boolean;
  /** AGENTIC_EARN_ENABLED of this process (AGENTIC-EARN-SPEC 3.1): absent or false refuses every 8-key earn body. */
  earnEnabled?: boolean;
  /** Test seam: the Earn product table. Production never passes it, so the null-pinned constants of earnAdapter.ts apply. */
  earnProducts?: readonly EarnProduct[];
  /** CORE-SPEC 9.3: the validated Base configuration; absent on every other configuration. */
  base?: BaseAgenticConfig;
  /** AGENTIC_GRID_ENABLED of this process (GRID-SPEC 4.5, Base only): absent or false refuses every grid hire (grid-disabled). */
  gridEnabled?: boolean;
  lpEnabled?: boolean;
  lendingEnabled?: boolean;
  /** GRID-SPEC 4.4: the hash-pinned reader of the grid hire path's `latest` reads; absent, a grid hire's rows fail (unread facts). */
  gridChain?: GridChain;
  /** GRID-DETAIL-HOTFIX H4: the fetch the pool chart's OHLCV read uses; absent, the global one (tests stub it, never the network). */
  gridOhlcvFetch?: typeof fetch;
};

export class AgenticPairings {
  readonly deps: AgenticRoutesDeps;
  pin: ((W: Address, min: bigint, slippage: number, mode?: "ai" | "schedule") => Promise<readonly Address[]>) | null = null;
  schedulable: ((amountWei: bigint, slippageBps: number) => Promise<readonly Address[]>) | null = null;
  scheduleCapability: ((token: Address, minEntryAtomic: bigint) => string | null) | null = null;
  /** Present only when PORTFOLIO_ENABLED: one direct buy quote at a stock's initial leg; a throw means no quote. Absent refuses every portfolio hire. */
  portfolioBuyQuote: ((token: Address, amountInAtomic: bigint, slippageBps: number) => Promise<void>) | null = null;
  /** Present only when AGENTIC_RFQ_STOCKS_ENABLED: the Agentic AI pin variant (pooled stocks, then the RFQ-only ones). Absent leaves an AI hire on `pin`. */
  rfqPin: (() => Promise<AgenticRfqPin>) | null = null;
  readonly #waiting = new Map<string, { cancel(): void; task: Promise<void> }>();
  readonly #tasks = new Set<Promise<unknown>>();
  #timer: ReturnType<typeof setInterval> | null = null;
  #sweeping: Promise<void> | null = null;
  #stopping = false;
  constructor(deps: AgenticRoutesDeps) { this.deps = deps; }
  async start(): Promise<void> {
    for (const row of await this.deps.store.wallets()) if (row.state === "waiting") await this.deps.store.patchWallet(row, { state: "expired", failure: "verifier-restarted" });
    await this.sweep();
    this.#timer = setInterval(() => { if (this.#sweeping === null) {
      this.#sweeping = this.sweep().catch(() => { console.error("agentic_pairing_sweep_failed"); }).finally(() => { this.#sweeping = null; });
    } }, 60_000);
  }
  async close(): Promise<void> {
    this.#stopping = true;
    if (this.#timer !== null) clearInterval(this.#timer);
    for (const waiting of this.#waiting.values()) waiting.cancel();
    this.deps.runner.killChildren();
    await Promise.allSettled([...this.#tasks, ...[...this.#waiting.values()].map(w => w.task), ...(this.#sweeping === null ? [] : [this.#sweeping])]);
  }
  track<T>(work: Promise<T>): Promise<T> { this.#tasks.add(work); void work.finally(() => this.#tasks.delete(work)).catch(() => undefined); return work; }
  async create(): Promise<{ pairingId: string; urlForWeb: string; expireAtMs: number; pairingSecret: string }> {
    if (this.#stopping || !this.deps.ready()) throw new Error("agentic_not_ready");
    const now = await this.deps.store.now(), pairingId = randomUUID(), secret = randomBytes(32).toString("hex");
    let row: AgenticWallet = { pairingId, state: "waiting", walletAddress: null, ownerAddress: null, pairingSecretHash: digest(secret), qr: null,
      codeHash: "", codeAttempts: 0, codeMatchedAt: null, verifiedAt: null, continuationDeadline: null, sessionCiphertext: null, factsRead: null,
      hireOpId: null, agentId: null, hireParams: null, hireStage: null, acceptedAt: null, hireFacts: null, hireEndMs: null, entryCutoffMs: null,
      termEndAction: null, drainRequestedAt: null, settingsHold: null, entriesStopped: null, probe: null, endReason: null, endBlockers: null,
      endStage: null, logout: null, cleanupReason: null, failure: null, version: 1, createdAt: now, updatedAt: now };
    if (!await this.deps.store.createWallet(row)) throw new Error("pairing_slots_full");
    const command = await this.deps.runner.prepare(["auth", "signin"], null);
    const instanceId = command.environment["BINANCE_INSTANCE_ID"]!;
    let handedOff = false;
    try {
      const result = await command.start();
      if (result.kind !== "ok" || typeof result.data !== "object" || result.data === null) throw new Error("pairing_signin_failed");
      const d = result.data as Record<string, unknown>;
      const expiry = typeof d["expireAt"] === "string" ? (/^\d+$/.test(d["expireAt"]) ? Number(d["expireAt"]) : Date.parse(d["expireAt"])) : NaN;
      if (!Number.isSafeInteger(expiry) || expiry <= now || expiry > now + 330_000 || typeof d["urlForWeb"] !== "string" || typeof d["qrCodeId"] !== "string" || typeof d["pairingCode"] !== "string") throw new Error("pairing_signin_failed");
      const updated = await this.deps.store.patchWallet(row, { qr: { qrCodeId: d["qrCodeId"], urlForWeb: d["urlForWeb"], expireAtMs: expiry }, codeHash: digest(d["pairingCode"].toLowerCase()) });
      if (updated === null) throw new Error("pairing_conflict");
      row = updated;
      let cancelled = false;
      let cancelChild: (() => void) | null = null;
      const task = this.#verify(row, command.directory, instanceId, () => cancelled, cancel => { cancelChild = cancel; if (cancelled) cancel(); }).finally(() => this.#waiting.delete(pairingId));
      this.#waiting.set(pairingId, { cancel: () => { cancelled = true; cancelChild?.(); }, task });
      handedOff = true;
      return { pairingId, urlForWeb: d["urlForWeb"], expireAtMs: expiry, pairingSecret: secret };
    } catch {
      await this.deps.store.patchWallet(row, { state: "failed", failure: "pairing_signin_failed" });
      throw new Error("pairing_signin_failed");
    } finally { if (!handedOff) await command.close(); }
  }
  /**
   * CORE-SPEC 4.2, 4.3 (Base): the connect step that replaces QR pairing. The key the owner pasted is used once, as the
   * one-call reference `{ connectKey }`, for `GET /wallet/me`; its address is W; admission (the gate list first, D15) runs
   * before the key is encrypted; then one CAS `waiting -> verified`. The key is the proof of control, so `codeMatchedAt` is
   * set here. Any refusal leaves a `failed` row with its closed code and only non-secret metadata (no key, ciphertext or W).
   */
  async connect(apiKey: string): Promise<{ pairingId: string; pairingSecret: string; walletAddress: Address; state: AgenticWallet["state"]; continuationDeadlineMs: number }> {
    const { store, runner, masterKey } = this.deps;
    if (this.#stopping || !this.deps.ready() || !(runner instanceof BankrRunner)) throw new Error("agentic_not_ready");
    const now = await store.now(), pairingId = randomUUID(), secret = randomBytes(32).toString("hex");
    const row: AgenticWallet = { pairingId, state: "waiting", walletAddress: null, ownerAddress: null, pairingSecretHash: digest(secret), qr: null,
      codeHash: "", codeAttempts: 0, codeMatchedAt: null, verifiedAt: null, continuationDeadline: null, sessionCiphertext: null, factsRead: null,
      hireOpId: null, agentId: null, hireParams: null, hireStage: null, acceptedAt: null, hireFacts: null, hireEndMs: null, entryCutoffMs: null,
      termEndAction: null, drainRequestedAt: null, settingsHold: null, entriesStopped: null, probe: null, endReason: null, endBlockers: null,
      endStage: null, logout: null, cleanupReason: null, failure: null, version: 1, createdAt: now, updatedAt: now };
    if (!await store.createWallet(row)) throw new Error("pairing_slots_full");
    let failure = "pairing_verify_failed";
    try {
      const me = await runner.run(["wallet", "status"], { connectKey: apiKey });
      const cls = me.meta?.cls, address = me.kind === "ok" && cls === "ok" ? (me.data as { address?: unknown }).address : null;
      failure = cls === "U" ? "bankr_key_invalid" : cls === "suspended" ? "bankr_suspended" : cls === "ip-refused" ? "bankr_ip_not_allowed"
        : typeof address !== "string" ? "pairing_verify_failed" : await this.admission(agenticAddress(address));
      if (failure === "" && typeof address === "string") {
        const W = agenticAddress(address), at = await store.now();
        const verified = await store.patchWallet(row, { state: "verified", walletAddress: W, ownerAddress: W,
          sessionCiphertext: encryptBankrCredential({ v: 1, apiKey }, masterKey, pairingId, W), verifiedAt: at, codeMatchedAt: at, continuationDeadline: at + 1_800_000 });
        if (verified !== null) return { pairingId, pairingSecret: secret, walletAddress: W, state: verified.state, continuationDeadlineMs: verified.continuationDeadline! };
        failure = "pairing_verify_failed";
      }
    } catch { failure = "pairing_verify_failed"; }
    const current = await store.getWallet(pairingId);
    if (current?.state === "waiting") await store.patchWallet(current, { state: "failed", failure });
    throw new Error(failure);
  }
  /**
   * OWNER-SPEC 3.4: the owner session create. The pasted key is used once, as `{ connectKey }`, for one `wallet status` read
   * classified as `connect` classifies it, then dropped: never encrypted, stored or logged, and no hire row is read or written
   * (a diagnostic read, the core 3.4 row of section 0). `m0` is the monotonic instant the valid body was in hand; the anchor
   * is the database clock sampled after it minus the whole elapsed time to the sample's return, so it is never later than
   * the receipt on the database clock (V02) as long as that clock advances steadily between the receipt and the sample; a
   * forward adjustment in that interval makes the anchor later by that much (the trust of OD14, section 15). The session is
   * inserted only after a successful read.
   */
  async ownerSession(apiKey: string, onlyWallets: readonly Address[] | undefined, m0: bigint): Promise<{ sessionId: string; sessionSecret: string; walletAddress: Address; expiresAtMs: number; freshUntilMs: number }> {
    const { store, runner } = this.deps;
    if (this.#stopping || !this.deps.ready() || !(runner instanceof BankrRunner)) throw new Error("agentic_not_ready");
    const dbnow = await store.now(), m1 = process.hrtime.bigint();
    const keyReceivedAt = dbnow - Number((m1 - m0 + 999_999n) / 1_000_000n);
    let failure = "pairing_verify_failed", W: Address | null = null;
    try {
      const me = await runner.run(["wallet", "status"], { connectKey: apiKey });
      const cls = me.meta?.cls, address = me.kind === "ok" && cls === "ok" ? (me.data as { address?: unknown }).address : null;
      failure = cls === "U" ? "bankr_key_invalid" : cls === "suspended" ? "bankr_suspended" : cls === "ip-refused" ? "bankr_ip_not_allowed" : "pairing_verify_failed";
      if (typeof address === "string") W = agenticAddress(address);
    } catch { W = null; failure = "pairing_verify_failed"; }
    if (W === null) throw new Error(failure);
    const sessionId = randomUUID(), secret = randomBytes(32).toString("hex"), expiresAtMs = keyReceivedAt + OWNER_SESSION_MS;
    if (await store.createOwnerSession({ sessionId, secretHash: digest(secret), walletAddress: W, keyReceivedAt, expiresAt: expiresAtMs }, onlyWallets) === "full") throw new Error("owner_wallets_full");
    return { sessionId, sessionSecret: secret, walletAddress: W, expiresAtMs, freshUntilMs: keyReceivedAt + OWNER_FRESH_MS };
  }
  /** CORE-SPEC 4.4 (Base): one Bankr quote of `token` at `amountWei` with the hire's own key; diagnostic, so nothing is recorded (3.4 read paths). */
  async #bankrQuote(row: AgenticWallet, token: string, amountWei: bigint, slippageBps: number): Promise<BankrResult | null> {
    if (!(this.deps.runner instanceof BankrRunner)) return null;
    try {
      return await this.deps.runner.run(["market-order", "quote", "--fromToken", BASE_USDC, "--toToken", agenticAddress(token), "--fromTokenQty", agenticUiString(amountWei),
        "--slippageBps", String(slippageBps), "--chain", String(BASE_CHAIN_ID)], bankrCredentialRef(row, this.deps.masterKey));
    } catch { return null; }
  }
  async #verify(row: AgenticWallet, directory: string, instanceId: string, cancelled: () => boolean, onCancel: (cancel: () => void) => void): Promise<void> {
    const { runner, store, chain, masterKey } = this.deps;
    const verify = await runner.prepareInDirectory(directory, ["auth", "verify", "--qrCodeId", row.qr!.qrCodeId], instanceId, row.qr!.expireAtMs + 15_000);
    onCancel(verify.cancel);
    try {
      const result = await verify.start();
      let failure = "pairing_verify_failed";
      if (result.kind === "ok" && !cancelled()) {
        const address = await runner.prepareInDirectory(directory, ["wallet", "address"], instanceId);
        const response = await address.start();
        if (response.kind === "ok" && typeof response.data === "object" && response.data !== null) {
          const addresses = (response.data as { addresses: { binanceChainId: string; address: string }[] }).addresses;
          const W = agenticAddress(addresses.find(a => a.binanceChainId === "56")?.address ?? "");
          failure = await this.admission(W);
          if (failure === "") {
            for (const [command, status] of [["market-order", "PENDING"], ["limit-order", "PENDING"], ["limit-order", "WORKING"], ["limit-order", "TRIGGERED"]]) {
              const list = await runner.prepareInDirectory(directory, [command!, "list", "--binanceChainId", "56", "--status", status!, "--page", "1", "--pageSize", "100"], instanceId);
              const r = await list.start();
              if (r.kind !== "ok" || typeof r.data !== "object" || r.data === null || (r.data as { total: number }).total !== 0) { failure = command === "market-order" ? "wallet_has_pending_orders" : "wallet_has_limit_orders"; break; }
            }
          }
          if (failure === "" && !cancelled() && await chain.code(W) === "0x") {
            const session: AgenticSession = { v: 1, instanceId, sessionJson: await readFile(join(directory, "baw", "session.json"), "utf8") };
            const current = await store.getWallet(row.pairingId), now = await store.now();
            if (current?.state === "waiting" && await store.patchWallet(current, { state: "verified", walletAddress: W, ownerAddress: W,
              sessionCiphertext: encryptAgenticSession(session, masterKey, row.pairingId, W), verifiedAt: now, continuationDeadline: now + 1_800_000 }) !== null) return;
            failure = "pairing_conflict";
          }
        }
      }
      try { const logout = await runner.prepareInDirectory(directory, ["auth", "signout"], instanceId); await logout.start(); } catch { /* Credential may never have been produced. */ }
      const current = await store.getWallet(row.pairingId);
      if (current?.state === "waiting") await store.patchWallet(current, { state: cancelled() && current.codeAttempts < 5 ? "expired" : "failed",
        failure: cancelled() ? current.codeAttempts >= 5 ? "pairing_code_attempts" : "pairing_expired" : failure || "pairing_verify_failed" });
    } catch {
      try { const logout = await runner.prepareInDirectory(directory, ["auth", "signout"], instanceId); await logout.start(); } catch { /* Cleanup never retains credentials. */ }
      const current = await store.getWallet(row.pairingId);
      if (current?.state === "waiting") await store.patchWallet(current, { state: cancelled() && current.codeAttempts < 5 ? "expired" : "failed",
        failure: cancelled() ? current.codeAttempts >= 5 ? "pairing_code_attempts" : "pairing_expired" : "pairing_verify_failed" });
    } finally { await verify.close(); }
  }
  async admission(W: Address): Promise<string> {
    // Phase 2 spec 3.7 [D15]: the Phase 1 admission list is removed; AGENTIC_GATE_WALLETS stays the gate tool's confinement only.
    const refusal = await this.deps.store.walletAdmission(W, this.deps.base !== undefined);
    if (refusal === "wallet_unsettled") {
      console.error("agentic_admission_unsettled", W);
      return "wallet_obligations";
    }
    if (refusal !== "") return refusal;
    // 4.3: every Bankr wallet carries a 7702 delegation (FINDINGS 1.16), so the no-code rule is BSC only.
    if (this.deps.base === undefined && await this.deps.chain.code(W) !== "0x") return "wallet_has_code";
    return "";
  }
  async code(row: AgenticWallet, code: string): Promise<void> {
    if (row.codeMatchedAt !== null) return;
    const now = await this.deps.store.now();
    if (!["waiting", "verified"].includes(row.state)) throw new Error("pairing_not_ready");
    if (row.codeAttempts >= 5) throw new Error("pairing_code_attempts");
    if (row.verifiedAt !== null && now >= row.verifiedAt + 120_000) throw new Error("pairing_code_expired");
    code = code.trim().replace(/ /g, "").toLowerCase();
    if (!/^[0-9a-f]{6}$/.test(code)) throw new Error("pairing_code_invalid");
    const matches = timingSafeEqual(Buffer.from(digest(code), "hex"), Buffer.from(row.codeHash, "hex"));
    const updated = await this.deps.store.patchWallet(row, { codeAttempts: row.codeAttempts + 1, ...(matches ? { codeMatchedAt: now } : {}) });
    if (updated === null) throw new Error("pairing_conflict");
    if (!matches && updated.codeAttempts >= 5) {
      if (updated.state === "waiting") {
        const waiting = this.#waiting.get(row.pairingId); waiting?.cancel(); await waiting?.task;
        const current = await this.deps.store.getWallet(row.pairingId);
        if (current !== null) await this.deps.store.patchWallet(current, { state: "failed", failure: "pairing_code_attempts" });
      }
      else await this.cleanup(updated, "pairing_code_attempts");
      throw new Error("pairing_code_attempts");
    }
    if (!matches) throw new Error("pairing_code_mismatch");
  }
  /**
   * HIRE-FLOW-SPEC 2.1 (HF-D1, HF-D3): the Base funding step and gate facts read USDC (lane units) and ETH (wei) at one agreed
   * `latest` block when the chain offers it, else through `balance` as before (BSC-shaped test chains).
   */
  private async fundingFacts(W: Address): Promise<{ usdtWei: string; ethWei: string }> {
    const chain = this.deps.chain;
    if (chain.fundingBalances !== undefined) {
      const read = await chain.fundingBalances(W);
      return { usdtWei: read.usdcLane.toString(), ethWei: read.ethWei.toString() };
    }
    return { usdtWei: (await chain.balance(W, BASE_USDC)).toString(), ethWei: (await chain.balance(W, null)).toString() };
  }
  async facts(row: AgenticWallet, fence?: AgenticFence): Promise<AgenticFactsRead | BankrFactsRead> {
    if (row.walletAddress === null) throw new Error("pairing_not_verified");
    if (fence !== undefined && await this.deps.store.renewFence(fence) === null) throw new Error("agentic_wallet_busy");
    if (this.deps.base !== undefined) {
      // CORE-SPEC 4.4: three diagnostic reads (no U, hold or cooldown is recorded, 3.4) and the USDC lane balance.
      const runner = this.deps.runner, credential = bankrCredentialRef(row, this.deps.masterKey);
      if (!(runner instanceof BankrRunner)) throw new Error("AGENTIC_SETTINGS_UNREADABLE");
      const read = async (args: readonly string[]): Promise<BankrResult> => {
        const result = await runner.run(args, credential);
        if (fence !== undefined && await this.deps.store.renewFence(fence) === null) throw new Error("agentic_wallet_busy");
        return result;
      };
      const me = await read(["wallet", "status"]), quote = await read(BANKR_FACTS_QUOTE), probe = await read(["agent", "job-probe"]);
      const agentApi = probe.kind === "ok" ? (probe.data as { agentApi?: unknown }).agentApi : null;
      const settings = row.hireParams?.settings;
      const lp = settings !== undefined && isTradeLpSettings(settings);
      const grid = settings !== undefined && (lp || isTradeGridSettings(settings)) ? await this.gridFacts(row) : undefined;
      const funding = await this.fundingFacts(row.walletAddress);
      return { readAtMs: await this.deps.store.now(),
        status: me.kind !== "ok" || me.meta?.cls !== "ok" ? me.meta?.cls ?? "unreachable" : (me.data as { address?: unknown }).address === row.walletAddress ? "CONNECTED" : "wallet-mismatch",
        walletApi: quote.meta?.cls === "ok" ? "ok" : quote.kind === "cli-error" && quote.name === "BANKR_WALLET_API_OFF" ? "off" : "unavailable",
        agentApi: agentApi === "off" || agentApi === "on" ? agentApi : "unknown",
        usdtWei: lp ? (BigInt(grid?.usdcRaw ?? "0") * baseLaneFactor(BASE_USDC)).toString() : funding.usdtWei,
        // HIRE-FLOW-SPEC 2.2: the funding step's ETH, on every Base pairing; the hire gate's `eth` row still reads `grid` only.
        ethWei: funding.ethWei, ...(grid === undefined ? {} : { grid }) };
    }
    const status = await this.deps.runner.run(["wallet", "status"], decryptAgenticSession(row, this.deps.masterKey));
    if (fence !== undefined && await this.deps.store.renewFence(fence) === null) throw new Error("agentic_wallet_busy");
    const settings = await this.deps.runner.run(["wallet", "settings"], decryptAgenticSession(row, this.deps.masterKey));
    if (status.kind !== "ok" || settings.kind !== "ok" || typeof settings.data !== "object" || settings.data === null) throw new Error("AGENTIC_SETTINGS_UNREADABLE");
    const s = settings.data as Record<string, unknown>;
    return { readAtMs: await this.deps.store.now(), status: (status.data as { status: string }).status,
      tradeAllTokens: s["tradeAllTokens"] as boolean, abnormalTxnHandling: s["abnormalTxnHandling"] as string,
      dailyLimit: s["dailyLimit"] as number, quotaUsed: s["quotaUsed"] as number, x402DailyLimit: s["x402DailyLimit"] as number, x402QuotaUsed: s["x402QuotaUsed"] as number,
      signInMaxTimeMs: typeof s["signInMaxTime"] === "string" && Number.isSafeInteger(Date.parse(s["signInMaxTime"])) ? Date.parse(s["signInMaxTime"]) : null,
      usdtWei: (await this.deps.chain.balance(row.walletAddress, USDT_56)).toString(), bnbWei: (await this.deps.chain.balance(row.walletAddress, null)).toString() };
  }
  /**
   * GRID-SPEC 4.4: a grid hire's facts at one `latest` block read by hash: the wallet's ETH, the six pool pin checks of U15 and the pool
   * tick for the admission (4.3). Any failure is an unread fact, which fails its row; nothing is written and no Bankr call is made.
   */
  private async gridFacts(row: AgenticWallet): Promise<NonNullable<BankrFactsRead["grid"]>> {
    const unread = { ethWei: "", pool: { ok: false, reason: "pool-unreadable" }, tick: null };
    const chain = this.deps.gridChain, settings = row.hireParams?.settings;
    const stock = settings?.lpToken as Address | undefined, pool = stock === undefined ? undefined : BASE_GRID_POOLS[stock];
    const shape = settings === undefined ? null : isTradeLpSettings(settings)
      ? stock === undefined || pool === undefined ? null : { pool, stock }
      : gridShapeOf(settings);
    if (chain === undefined || shape === null || row.walletAddress === null) return unread;
    try {
      const latest = await chain.header("latest");
      const ethWei = (await chain.balanceAt(row.walletAddress, latest.hash)).toString();
      const pool = await readGridPoolPins(chain, shape.pool, shape.stock, latest.hash, GRID_RAILS.minPoolLiquidity);
      const tick = pool.ok ? (await readGridPool(chain, shape.pool, latest.hash, GRID_RAILS.twapWindowSeconds)).tick : null;
      // GRID-DETAIL-HOTFIX H2: the wallet's USDC and stock at the same block, for the page's attributed PnL only. Their own try: a failed
      // read leaves them absent and never fails a gate row.
      let balances: { usdcRaw: string; stockRaw: string } | null = null;
      try {
        const [usdc, stock] = await Promise.all([readGridBalance(chain, GRID_USDC, row.walletAddress, latest.hash), readGridBalance(chain, shape.stock, row.walletAddress, latest.hash)]);
        balances = { usdcRaw: usdc.toString(), stockRaw: stock.toString() };
      } catch { balances = null; }
      return { ethWei, pool: { ok: pool.ok, reason: pool.reason }, tick, ...(balances === null ? {} : balances) };
    } catch { return unread; }
  }
  async finalize(row: AgenticWallet): Promise<AgenticWallet> {
    // A balance refresh writes the row, so start from the latest stored version.
    row = await this.deps.store.getWallet(row.pairingId) ?? row;
    if (!["verified", "paired"].includes(row.state) || row.codeMatchedAt === null || row.continuationDeadline === null || await this.deps.store.now() >= row.continuationDeadline) throw new Error("pairing_not_ready");
    const now = await this.deps.store.now();
    if (row.state === "paired" && row.factsRead !== null && now - row.factsRead.readAtMs < 60_000) {
      // Binance reads stay cached for a minute; the two chain balances refresh every 10 s so a deposit shows up while the owner waits.
      const balanceCacheMs = "walletApi" in row.factsRead ? 2_000 : 10_000;
      if (now - (row.factsRead.balancesAtMs ?? row.factsRead.readAtMs) < balanceCacheMs || row.walletAddress === null) return row;
      // CORE-SPEC 4.4, HIRE-FLOW-SPEC 2.2: on Base the USDC and ETH balances are refreshed (no BNB row).
      if ("walletApi" in row.factsRead) return await this.refreshFundingBalances(row);
      const usdtWei = (await this.deps.chain.balance(row.walletAddress, USDT_56)).toString(), bnbWei = (await this.deps.chain.balance(row.walletAddress, null)).toString();
      return await this.deps.store.patchWallet(row, { factsRead: { ...row.factsRead, usdtWei, bnbWei, balancesAtMs: await this.deps.store.now() } }) ?? row;
    }
    let facts: AgenticFactsRead | BankrFactsRead;
    try { facts = await this.facts(row); }
    catch (error) {
      // HIRE-FLOW-SPEC 2.3: on a paired Base pairing a failed full refresh (three Bankr reads) still refreshes the balances and keeps
      // the older diagnostics with their own read time; the first finalize and the hire's gated read fail closed as before.
      if (row.state !== "paired" || row.factsRead === null || !("walletApi" in row.factsRead) || row.walletAddress === null) throw error;
      return await this.refreshFundingBalances(row);
    }
    const updated = await this.deps.store.patchWallet(row, { state: "paired", factsRead: facts });
    if (updated === null) throw new Error("pairing_conflict");
    return updated;
  }
  /** HIRE-FLOW-SPEC 2.2, 2.3: a Base pairing's balances only (USDC and ETH at one `latest` block), written with their own time. */
  private async refreshFundingBalances(row: AgenticWallet): Promise<AgenticWallet> {
    if (row.factsRead === null || !("walletApi" in row.factsRead) || row.walletAddress === null) throw new Error("pairing_not_ready");
    const funding = await this.fundingFacts(row.walletAddress);
    return await this.deps.store.patchWallet(row, { factsRead: { ...row.factsRead, ...funding, balancesAtMs: await this.deps.store.now() } }) ?? row;
  }
  async cleanup(row: AgenticWallet, reason: string): Promise<void> {
    if (row.state !== "cleaning") {
      const next = await this.deps.store.patchWallet(row, { state: "cleaning", cleanupReason: reason });
      if (next === null) return;
      row = next;
    }
    let fence: AgenticFence | null = null;
    if (row.hireOpId !== null) { fence = await acquireAgenticFence(this.deps.store, row.walletAddress!, this.deps.instance.row.instanceId); if (fence === null) return; }
    try {
      // CORE-SPEC 4.7: on Base cleanup deletes the ciphertext only; there is no sign-out call.
      if (row.sessionCiphertext !== null && this.deps.base === undefined) {
        try { if (fence === null || await this.deps.store.renewFence(fence) !== null) await this.deps.runner.run(["auth", "signout"], decryptAgenticSession(row, this.deps.masterKey)); }
        catch { /* The credential is deleted after the first attempt. */ }
      }
      await this.deps.store.patchWallet(row, { sessionCiphertext: null, state: reason.includes("expired") ? "expired" : "failed", failure: row.failure !== null && AGENTIC_HIRE_REASONS.includes(row.failure) ? row.failure : row.cleanupReason ?? reason });
    } finally { if (fence !== null) await this.deps.store.releaseFence(fence); }
  }
  /** AI-TRADE-SPEC 10.1: one rule for the hire, its replay check and the gate rows of a refusal. */
  hireParams(body: unknown): AgenticHireParams | null {
    return parseAgenticHireParams(body, { meme: this.deps.memeEnabled === true, earn: this.deps.earnEnabled === true, base: this.deps.base !== undefined });
  }
  async hire(row: AgenticWallet, body: unknown): Promise<AgenticWallet> {
    const params = this.hireParams(body);
    if (params === null || params.pairingId !== row.pairingId) throw new Error("agentic_hire_invalid");
    // CORE-SPEC 5.4: on Base every settings amount sits on the USDC grid (10^12 lane units); the boundary refuses, never rounds.
    const s = params.settings;
    if (this.deps.base !== undefined && [s.entryWei, s.minEntryWei, s.capitalQuoteWei, s.dcaOrderWei].some(v => v !== undefined && BigInt(v) % baseLaneFactor(BASE_USDC) !== 0n)) throw new Error("agentic_hire_invalid");
    const identity = agenticHireIdentity(params);
    if (row.state === "hiring" || row.state === "bound") {
      if (row.hireOpId !== identity.hireOpId) throw new Error("agentic_hire_conflict");
    } else {
      if (this.deps.base !== undefined) {
        // CORE-SPEC 4.4 refusal precedence on Base: parse, the feature flags, paid data (the admission list is removed, Phase 2
        // spec 3.7 [D15]); Schedule and enabled Base DCA bodies can reach the gate rows. Each refusal is before any write, so the pairing stays `paired`.
        if (isTradeDcaSettings(s) && this.deps.dcaEnabled !== true) throw new Error("dca-disabled");
        // PORTFOLIO-SPEC 9.2: on Base `portfolio-disabled` is the flag, not the absence of the BSC quote callback.
        if (isTradePortfolioSettings(s) && this.deps.portfolioEnabled !== true) throw new Error("portfolio-disabled");
        // AI-TRADE-SPEC 10.2: the AI flag, then a paid body, which is always refused in the trading half (19).
        if (isTradfiAiSettings(s) && this.deps.aiEnabled !== true) throw new Error("ai-disabled");
        // GRID-SPEC 4.5: the grid flag, before any write.
        if (isTradeGridSettings(s) && this.deps.gridEnabled !== true) throw new Error("grid-disabled");
        if (isTradeLpSettings(s) && this.deps.lpEnabled !== true) throw new Error("lp-disabled");
        if (isTradeLendingSettings(s) && this.deps.lendingEnabled !== true) throw new Error("lending-disabled");
        if (agenticHasCmc(s)) throw new Error("cmc-unavailable");
      }
      if (!this.deps.ready() || row.walletAddress === null || await this.admission(row.walletAddress) !== "") throw new Error("agentic_admission_refused");
      if (isTradeScheduleSettings(params.settings) && row.state === "paired" && row.factsRead !== null) await this.schedulePrecheck(row, params);
      if (isTradePortfolioSettings(params.settings) && row.state === "paired" && row.factsRead !== null) await this.portfolioPrecheck(params);
      if (isTradeDcaSettings(params.settings) && row.state === "paired" && row.factsRead !== null) await this.dcaChecks(params.settings.dcaToken!);
      if (isTradeLendingSettings(s) && row.state === "paired") await this.lendingAdmission(row, s, false);
      if (params.earn === true && row.state === "paired" && row.factsRead !== null) await this.earnChecks(row.walletAddress!);
      const accepted = await this.deps.store.acceptHire(row, { hireOpId: identity.hireOpId, agentId: identity.agentId, hireParams: params, termEndAction: params.termEndAction }, this.deps.base !== undefined);
      if (accepted === "wallet-unsettled") throw new Error("agentic_wallet_unsettled");
      if (accepted === null) throw new Error("agentic_hire_conflict");
      row = accepted;
    }
    try { return await this.resumeHire(row); }
    catch (error) {
      const current = await this.deps.store.getWallet(row.pairingId);
      if (current?.state === "cleaning") await this.cleanup(current, current.cleanupReason ?? "gate-failed");
      throw error;
    }
  }
  async lendingAdmission(row: AgenticWallet, s: AgenticHireParams["settings"], place: boolean) {
    const chain = this.deps.gridChain;
    if (this.deps.base === undefined || this.deps.lendingEnabled !== true || chain === undefined) throw new Error("lending-disabled");
    const borrower = agenticAddress(s.lendingBorrower!), wallet = row.walletAddress;
    if (wallet === null || wallet === borrower) throw new Error("lending-wallet-pair");
    const budget = BigInt(s.capitalQuoteWei!) / baseLaneFactor(BASE_USDC);
    try {
      const state = await readLendingSnapshot(chain, { borrower, wallet, trackedShares: 0n });
      const { reserve, head } = state;
      if (!lendingFreshHead(head, await this.deps.store.now())) throw new Error("lending-head-unavailable");
      if (!state.borrower.guardable) throw new Error("lending-position-unsupported");
      if (place && !state.borrower.giverEnabled) throw new Error("lending-giver-disabled");
      if (reserve.cashUsdcRaw < budget) throw new Error("lending-usdc-low");
      if (reserve.gasWei < lendingGasRequired(s.lendingRescueCount!, head)) throw new Error("lending-gas-low");
      if (reserve.shares !== 0n || reserve.earnAllowance !== 0n || reserve.repayAllowance !== 0n) throw new Error("lending-existing-exposure");
      const { supplied } = splitLendingReserve(budget, s.lendingLiquidBps!);
      if (supplied <= 0n || supplied > reserve.maxDeposit || await previewLendingDeposit(chain, head, supplied) <= 0n) throw new Error("lending-vault-unavailable");
      if ((await chain.headerByNumber(head.number))?.hash !== head.hash || !lendingFreshHead(head, await this.deps.store.now())) throw new Error("lending-head-unavailable");
      return state;
    } catch (error) {
      if (error instanceof Error && LENDING_ADMISSION_ERRORS.includes(error.message)) throw error;
      throw new Error("lending-head-unavailable");
    }
  }

  async lendingPlacement(row: AgenticWallet, method: "GET" | "PATCH" | "POST", body: unknown, sessionId?: string) {
    const { store, instance } = this.deps;
    if (row.hireFacts?.lending === undefined || row.agentId === null || row.walletAddress === null || !["bound", "ending", "ended"].includes(row.state)) throw new Error("lending-hire-unavailable");
    const view = (run: ReturnType<typeof newLendingRun>) => ({ wallet: run.wallet, borrower: run.borrower, hire: run.agentId, budgetUsdcRaw: run.budgetUsdcRaw,
      settings: run.settings, phase: run.phase, placed: run.placed, snapshot: run.snapshot, continuationDeadlineMs: row.continuationDeadline,
      hireEndMs: row.hireEndMs });
    if (method === "GET") return view(await store.lendingRun(row.agentId) ?? newLendingRun(row));
    if (this.deps.lendingEnabled !== true) throw new Error("lending-disabled");
    if (sessionId === undefined && (row.continuationDeadline === null || row.continuationDeadline <= await store.now())) throw new Error("lending-placement-expired");
    const edit = method === "PATCH", field = edit ? "lendingMaxRepayUsdcRaw" : "lendingRepayAcknowledged";
    if (body === null || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 2) throw new Error("invalid_body");
    const fields = body as Record<string, unknown>, version = fields["settingsVersion"], value = fields[field];
    if (!Number.isSafeInteger(version) || (edit ? typeof value !== "string" || !/^[1-9][0-9]{0,77}$/.test(value) : value !== true)) throw new Error("invalid_body");
    const fence = await acquireAgenticFence(store, row.walletAddress, instance.row.instanceId);
    if (fence === null) throw new Error("agentic_wallet_busy");
    try {
      const current = await store.lendingPlacementWallet(row.pairingId);
      if (current === null || current.agentId !== row.agentId || current.state !== "bound" || current.hireEndMs === null
        || current.hireEndMs <= await store.now() || await store.agentBlocked(row.agentId, row.walletAddress)) throw new Error("lending-hire-unavailable");
      const previous = await store.lendingRun(row.agentId), run = previous === null ? newLendingRun(current) : structuredClone(previous);
      if (run.settings.version !== version) throw new Error("lending-placement-changed");
      if (!edit && run.placed) return view(run);
      if (run.placed || run.pending !== null || run.phase !== "awaiting-placement") throw new Error("lending-placement-changed");
      if (edit) {
        if (BigInt(value as string) > BigInt(run.budgetUsdcRaw)) throw new Error("invalid_body");
        run.settings = { ...run.settings, version: run.settings.version + 1, maxRepayUsdcRaw: value as string };
      } else {
        if (await store.walletObligations(row.walletAddress, { lendingAgentId: row.agentId })) throw new Error("agentic_wallet_unsettled");
        const state = await this.lendingAdmission(current, current.hireParams!.settings, true);
        run.placed = true; run.phase = "arming"; run.snapshot = lendingPreview(state.borrower);
        run.lastObservation = lendingHead(state.head);
        run.cashUsdcRaw = run.budgetUsdcRaw;
        markLendingReserve(run, state.reserve);
      }
      run.version = (previous?.version ?? -1) + 1;
      if (await store.renewFence(fence) === null || !await store.putLendingRun(current, fence, previous, run,
        sessionId === undefined ? {} : { placementSessionId: sessionId })) {
        if (sessionId === undefined && current.continuationDeadline! <= await store.now()) throw new Error("lending-placement-expired");
        throw new Error("lending-placement-changed");
      }
      return view(run);
    } finally { await store.releaseFence(fence); }
  }
  /** Read-only, unfenced and before any write: a refused Schedule hire leaves the pairing `paired` so the owner can retry without re-pairing. */
  async schedulePrecheck(row: AgenticWallet, p: AgenticHireParams): Promise<void> {
    const s = p.settings, W = row.walletAddress!, token = s.scheduleToken!.toLowerCase(), minEntry = BigInt(s.minEntryWei!);
    const gate = agenticGate(agenticGateInput(p, row.factsRead!, W, await this.deps.store.now()));
    if (gate.rows.some(r => r.code === "schedule-first-buy" && r.state === "FAIL")) throw new Error("schedule-first-buy-past");
    if (gate.rows.some(r => r.code === "schedule-end-date" && r.state === "FAIL")) throw new Error("schedule-end-past");
    if (this.pin === null || this.schedulable === null) return;
    const has = (list: readonly Address[]): boolean => list.some(address => address.toLowerCase() === token);
    let pinned: readonly Address[];
    try { pinned = await this.pin(W, minEntry, s.slippageBps, "schedule"); } catch { throw new Error("pin-error"); }
    if (!has(pinned)) throw new Error(this.scheduleCapability?.(token as Address, minEntry) === "unknown" ? "schedule-capability-incomplete" : "schedule-token-not-granted");
    let eligible: boolean;
    try { eligible = (await this.deps.chain.metadata(token as Address)).decimals === 18 && await this.deps.chain.multiplier(token as Address) >= 10n ** 18n; }
    catch { throw new Error("schedule-capability-incomplete"); }
    if (!eligible) throw new Error("schedule-token-not-granted");
    // CORE-SPEC 4.4: on Base the quotability read is one Bankr quote of the chosen stock at entryWei with the hire's own key
    // (read-only: a refusal leaves the pairing `paired`, and nothing is recorded).
    if (this.deps.base !== undefined) {
      if ((await this.#bankrQuote(row, token, BigInt(s.entryWei), s.slippageBps))?.meta?.cls !== "ok") throw new Error("schedule-token-unquotable");
      return;
    }
    let quotable: readonly Address[];
    try { quotable = await this.schedulable(BigInt(s.entryWei), s.slippageBps); } catch { throw new Error("pin-error"); }
    if (!has(quotable)) throw new Error("schedule-token-unquotable");
  }
  /** Read-only, unfenced and before any write, like the Schedule one: a refused portfolio hire leaves the pairing `paired`. The per-stock buy quote at the initial leg is the quote check of the hire. */
  async portfolioPrecheck(p: AgenticHireParams): Promise<void> {
    const s = p.settings, tokens = s.portfolioTokens!;
    // PORTFOLIO-SPEC 9.2, P5-D11: on Base the flag only; no quote and no chain read at hire (contracts and decimals are pinned in code).
    if (this.deps.base !== undefined) { if (this.deps.portfolioEnabled !== true) throw new Error("portfolio-disabled"); return; }
    if (this.portfolioBuyQuote === null) throw new Error("portfolio-disabled");
    for (const token of tokens) {
      let eligible: boolean;
      try { eligible = (await this.deps.chain.metadata(token as Address)).decimals === 18 && await this.deps.chain.multiplier(token as Address) >= 10n ** 18n; }
      catch { throw new Error("portfolio-capability-incomplete"); }
      if (!eligible) throw new Error("portfolio-token-unsupported");
    }
    for (const [index, token] of tokens.entries()) {
      try { await this.portfolioBuyQuote(token as Address, BigInt(s.capitalQuoteWei!) * BigInt(s.portfolioWeightsBps![index]!) / 10_000n, s.slippageBps); }
      catch { throw new Error("portfolio-token-unquotable"); }
    }
  }
  /** AGENTIC-DCA-SPEC 3.12: the stock decimals and multiplier and the pinned pool identity, read on the chain pair. Read-only: nothing is written, so a refused hire leaves the pairing paired.
   *  renew is the fence renewal the gated stage runs before each read (Schedule LOW-2 shape); the pre-check has no fence. */
  async dcaChecks(dcaToken: string, renew: () => Promise<void> = async () => undefined): Promise<void> {
    if (this.deps.dcaEnabled !== true) throw new Error("dca-disabled");
    const token = agenticAddress(dcaToken), pool = dcaPoolForToken(token);
    if (this.deps.base) {
      if (!BASE_PINNED_STOCKS.some(s => s.address.toLowerCase() === token)) throw new Error("dca-token-unsupported");
    } else if (pool === null) throw new Error("dca-token-unsupported");
    let eligible: boolean;
    try { await renew(); const decimals = (await this.deps.chain.metadata(token)).decimals; await renew(); eligible = decimals === 18 && await this.deps.chain.multiplier(token) >= 10n ** 18n; }
    catch (error) { if (error instanceof Error && error.message === "agentic_wallet_busy") throw error; throw new Error("dca-capability-incomplete"); }
    if (!eligible) throw new Error(this.deps.base ? "dca-capability-incomplete" : "dca-token-unsupported");
    if (this.deps.base || pool === null) return;
    let state: Awaited<ReturnType<NonNullable<AgenticChain["poolState"]>>>;
    try {
      await renew();
      if (this.deps.chain.poolState === undefined) throw new Error("no-pool-reader");
      state = await this.deps.chain.poolState(pool.pool);
    } catch (error) { if (error instanceof Error && error.message === "agentic_wallet_busy") throw error; throw new Error("dca-capability-incomplete"); }
    const legs = dcaPoolLegs(pool);
    if (state.token0.toLowerCase() !== legs.token0.toLowerCase() || state.token1.toLowerCase() !== legs.token1.toLowerCase()
      || state.fee !== pool.fee || state.tickSpacing !== pool.tickSpacing) throw new Error("dca-pool-mismatch");
  }
  /** AGENTIC-EARN-SPEC 3.14: read-only, on the chain pair. An earn hire needs one configured and pin-checked product, and a wallet that supplies no USDT to either product yet (the term-end redeem-all must never take a position the owner had before).
   *  renew is the fence renewal the gated stage runs before each read; the pre-check has no fence. */
  async earnChecks(W: Address, renew: () => Promise<void> = async () => undefined): Promise<void> {
    const configured = (this.deps.earnProducts ?? EARN_PRODUCTS).filter(earnConfigured), chain = this.deps.chain;
    if (configured.length === 0 || chain.earnPins === undefined || chain.earnBalances === undefined) throw new Error("earn-unavailable");
    let pins: Awaited<ReturnType<NonNullable<AgenticChain["earnPins"]>>>, balances: Awaited<ReturnType<NonNullable<AgenticChain["earnBalances"]>>>;
    try { await renew(); pins = await chain.earnPins(); await renew(); balances = await chain.earnBalances(W); }
    catch (error) { if (error instanceof Error && error.message === "agentic_wallet_busy") throw error; throw new Error("earn-unavailable"); }
    if (!configured.some(p => pins[p.protocol])) throw new Error("earn-unavailable");
    if (balances.venusWei >= EARN_DUST_WEI || balances.aaveWei >= EARN_DUST_WEI) throw new Error("earn-wallet-has-supply");
  }
  async resumeHire(row: AgenticWallet): Promise<AgenticWallet> {
    if (row.state === "bound") return row;
    if (row.state !== "hiring" || row.hireParams === null || row.walletAddress === null || row.agentId === null || row.acceptedAt === null) throw new Error("agentic_hire_invalid");
    const { store, runner, masterKey, chain, agents, settings, cmc } = this.deps;
    const p = row.hireParams, s = p.settings, W = row.walletAddress, schedule = isTradeScheduleSettings(s), portfolio = isTradePortfolioSettings(s), dca = isTradeDcaSettings(s);
    // AGENTIC-MEME-STOCKS-SPEC 9.1: a paper meme hire reads no pin (pinned = []), sizes one granted token, has no CMC budget and writes hire_facts.meme.
    const meme = p.strategy === "meme-stocks-paper";
    // AI-TRADE-SPEC 10.2: an AI hire of Base pins the ten stocks of the twin table with no chain read and no pin reader.
    const ai = this.deps.base !== undefined && isTradfiAiSettings(s);
    // PORTFOLIO-SPEC 9.3: a portfolio hire of Base pins its signed basket in its signed order with no chain read.
    const basePortfolio = this.deps.base !== undefined && portfolio;
    // GRID-SPEC 4.2: a grid hire of Base pins its signed stock with no pin reader, has no generic sizing and is admitted by 4.3 here.
    const grid = this.deps.base !== undefined && isTradeGridSettings(s);
    const lp = this.deps.base !== undefined && isTradeLpSettings(s);
    const lending = this.deps.base !== undefined && isTradeLendingSettings(s);
    let lpFacts: NonNullable<AgenticHireFacts["lp"]> | null = null;
    let lendingFacts: NonNullable<AgenticHireFacts["lending"]> | null = null;
    let gridFacts: NonNullable<AgenticHireFacts["grid"]> | null = null;
    const fence = await acquireAgenticFence(store, W, this.deps.instance.row.instanceId);
    if (fence === null) throw new Error("agentic_wallet_busy");
    try {
      const current = await store.getWallet(row.pairingId);
      if (current === null || current.hireOpId !== row.hireOpId || current.acceptedAt === null || !["hiring", "bound"].includes(current.state)) throw new Error("agentic_hire_conflict");
      if (current.state === "bound") return current;
      row = current;
      const acceptedAt = current.acceptedAt;
      if (row.hireFacts === null) {
        let facts: AgenticFactsRead | BankrFactsRead | null = null;
        let reason = "settings-unreadable";
        try {
          if (lending) {
            const state = await this.lendingAdmission(row, s, false);
            if (!(runner instanceof BankrRunner)) throw new Error("lending-disabled");
            const me = await runner.run(["wallet", "status"], bankrCredentialRef(row, masterKey));
            if (me.kind !== "ok" || me.meta?.cls !== "ok" || (me.data as { address?: unknown }).address !== W) throw new Error("lending-bankr-refused");
            lendingFacts = { v: 1, borrower: state.borrower.borrower, preview: lendingPreview(state.borrower) };
            facts = { readAtMs: await store.now(), status: "CONNECTED", walletApi: "ok", agentApi: "unknown",
              usdtWei: (state.reserve.cashUsdcRaw * baseLaneFactor(BASE_USDC)).toString() };
          } else facts = await this.facts(row, fence);
          // CORE-SPEC 3.1 R5, 4.4: no API-key endpoint lists Bankr automations, so Base has no order-list check (checklist C6).
          for (const [command, status] of this.deps.base !== undefined ? [] : [["market-order", "PENDING"], ["limit-order", "PENDING"], ["limit-order", "WORKING"], ["limit-order", "TRIGGERED"]]) {
            if (await store.renewFence(fence) === null) throw new Error("agentic_wallet_busy");
            const result = await runner.run([command!, "list", "--binanceChainId", "56", "--status", status!, "--page", "1", "--pageSize", "100"], decryptAgenticSession(row, masterKey));
            if (result.kind !== "ok" || (result.data as { total: number }).total !== 0) throw new Error(command === "market-order" ? "wallet_has_pending_orders" : "wallet_has_limit_orders");
          }
          const gate = lending ? { rows: [], hireEndMs: acceptedAt + p.term * 86_400_000, entryCutoffMs: acceptedAt + p.term * 86_400_000 }
            : agenticGate(agenticGateInput(p, facts, W, acceptedAt));
          reason = gate.rows.some(r => r.code === "sizing" && r.state === "FAIL") ? "sizing" : "gate-rows";
          if (gate.rows.some(r => r.state === "FAIL")) throw new Error("gate-failed");
          // AGENTIC-EARN-SPEC 3.14: authoritative at this stage, a fence renewal before each read; the refusal keeps its own closed reason (R11.3).
          if (p.earn === true) {
            reason = "earn-unavailable";
            await this.earnChecks(W, async () => { if (await store.renewFence(fence) === null) throw new Error("agentic_wallet_busy"); });
          }
          // A portfolio grants exactly its signed stocks: no pin is read and the pin-unavailable guard does not apply to it.
          // PORTFOLIO-SPEC 9.3: on Base the flag is read again (off: the row goes `cleaning`, as DCA); no quote here, as BSC.
          if (basePortfolio) { reason = "portfolio-disabled"; if (this.deps.portfolioEnabled !== true) throw new Error("gate-failed"); }
          else if (portfolio) { reason = "portfolio-disabled"; if (this.portfolioBuyQuote === null) throw new Error("gate-failed"); }
          else if (dca) {
            // A DCA hire grants exactly its signed stock: no pin is read. The pool, the stock and one buy quote are checked again here, each read after a fence renewal.
            const renew = async (): Promise<void> => { if (await store.renewFence(fence) === null) throw new Error("agentic_wallet_busy"); };
            reason = "dca-disabled"; if (this.deps.dcaEnabled !== true) throw new Error("gate-failed");
            try { await this.dcaChecks(s.dcaToken!, renew); }
            catch (error) { const name = error instanceof Error ? error.message : ""; if (name === "agentic_wallet_busy") throw error; reason = name; throw new Error("gate-failed"); }
            reason = "dca-token-unquotable"; await renew();
            if (this.deps.base) {
              const quote = await this.#bankrQuote(row, s.dcaToken!, BigInt(s.entryWei), s.slippageBps);
              await renew();
              if (quote?.meta?.cls !== "ok") {
                const name = quote?.kind === "cli-error" ? quote.name : null;
                if (facts && "walletApi" in facts && BANKR_REFUSALS.some(r => r.name === name && r.kind === "hold")) {
                  facts = { ...facts, walletApi: name === "BANKR_WALLET_API_OFF" ? "off" : "unavailable" }; reason = "gate-rows";
                }
                throw new Error("gate-failed");
              }
            } else {
              const quote = await runner.run(["market-order", "quote", "--fromToken", agenticAddress(USDT_56), "--toToken", agenticAddress(s.dcaToken!),
                "--fromTokenQty", agenticUiString(BigInt(s.entryWei)), "--binanceChainId", "56"], decryptAgenticSession(row, masterKey));
              const out = quote.kind === "ok" && typeof quote.data === "object" && quote.data !== null ? agenticDecimal((quote.data as Record<string, unknown>)["toCoinAmount"]) : null;
              if (out === null || out <= 0n) throw new Error("gate-failed");
            }
          }
          else if (ai) {
            // 10.2: the flags are read again at this stage, as DCA's is; from `hire_facts` on the hire completes whatever they say.
            reason = "ai-disabled"; if (this.deps.aiEnabled !== true) throw new Error("gate-failed");
            reason = "cmc-unavailable"; if (agenticHasCmc(s)) throw new Error("gate-failed");
          }
          else if (grid) {
            // GRID-SPEC 4.5, 4.3: the flag again at this stage, then the economic admission at the tick the gate facts read, refusals in order.
            reason = "grid-disabled"; if (this.deps.gridEnabled !== true) throw new Error("gate-failed");
            const shape = gridShapeOf(s), tick = "walletApi" in facts ? facts.grid?.tick ?? null : null;
            reason = "gate-rows"; if (shape === null || tick === null) throw new Error("gate-failed");
            const admission = gridAdmission(shape, tick);
            if (admission !== null) { reason = admission; throw new Error("gate-failed"); }
            const econ = gridEconomics(shape, tick);
            const read = "walletApi" in facts ? facts.grid : undefined;
            gridFacts = { v: 1, pool: shape.pool, stock: shape.stock, tick, minBudgetRaw: econ.minBudgetWei!.toString(), minFundableRaw: econ.resilience.minFundableBudgetWei?.toString() ?? null,
              // GRID-DETAIL-HOTFIX H2: display only, copied when the facts read them.
              ...(read?.usdcRaw === undefined || read.stockRaw === undefined ? {} : { walletUsdcRaw: read.usdcRaw, walletStockRaw: read.stockRaw }) };
          }
          else if (lp) {
            reason = "lp-disabled"; if (this.deps.lpEnabled !== true) throw new Error("gate-failed");
            const stock = agenticAddress(s.lpToken!), pool = BASE_GRID_POOLS[stock];
            const tick = "walletApi" in facts ? facts.grid?.tick : null;
            const range = { tickLower: s.lpLowerTick!, tickUpper: s.lpUpperTick! };
            reason = "lp-range";
            if (pool === undefined || tick == null || !lpRangeValid(range) || tick <= range.tickLower || tick >= range.tickUpper) throw new Error("gate-failed");
            lpFacts = { v: 1, pool, stock };
          }
          else if (!meme && !lending) { reason = "pin-unavailable"; if (this.pin === null || schedule && this.schedulable === null) throw new Error("gate-failed"); }
          const pinned: Address[] = [];
          reason = "pin-error";
          const chosen = schedule ? s.scheduleToken!.toLowerCase() : "";
          // AGENTIC-RFQ-STOCKS E4: an AI hire with the flag on takes the RFQ pin variant; every other hire runs today's line.
          const rfq: AgenticRfqPin | null = !schedule && !portfolio && !dca && !meme && !ai && !grid && !lp && !lending && this.rfqPin !== null ? await this.rfqPin() : null;
          if (ai) pinned.push(...BASE_STOCK_TWINS.map(stock => agenticAddress(stock.address)));
          if (basePortfolio) pinned.push(...s.portfolioTokens!.map(token => agenticAddress(token)));
          if (lpFacts !== null) pinned.push(lpFacts.stock);
          let candidates: readonly Address[] = meme || ai || basePortfolio || lp || lending ? [] : grid ? [agenticAddress(s.gridToken!)] : portfolio ? s.portfolioTokens!.map(token => agenticAddress(token)) : dca ? [agenticAddress(s.dcaToken!)] : rfq !== null ? [...rfq.pooled, ...rfq.rfqOnly] : await this.pin!(W, BigInt(s.minEntryWei!), s.slippageBps, schedule ? "schedule" : "ai");
          if (schedule) {
            // The grant is the chosen stock first, then the pin order, cut at the grant ceiling; the lease is renewed after each slow read.
            if (await store.renewFence(fence) === null) throw new Error("agentic_wallet_busy");
            if (!candidates.some(address => address.toLowerCase() === chosen)) {
              reason = this.scheduleCapability?.(chosen as Address, BigInt(s.minEntryWei!)) === "unknown" ? "schedule-capability-incomplete" : "schedule-token-not-granted";
              throw new Error("gate-failed");
            }
            candidates = [...candidates.filter(address => address.toLowerCase() === chosen), ...candidates.filter(address => address.toLowerCase() !== chosen)].slice(0, MAX_GRANTED_TOKENS_TRADFI);
          }
          if (rfq !== null) {
            // 4.4: the same filter, four reads at a time in candidate order, the lease renewed before and after (today's AI loop never renews; 50 tokens read one by one would roughly double its time), then the ceiling.
            if (await store.renewFence(fence) === null) throw new Error("agentic_wallet_busy");
            const eligible = await mapWithConcurrency(candidates, 4, async token => { try { return (await chain.metadata(token)).decimals === 18 && await chain.multiplier(token) >= 10n ** 18n; } catch { return false; } });
            if (await store.renewFence(fence) === null) throw new Error("agentic_wallet_busy");
            for (const [index, token] of candidates.entries()) if (eligible[index] === true && pinned.length < AGENTIC_RFQ_PIN_MAX) pinned.push(agenticAddress(token));
          } else for (const token of candidates) {
            if ((schedule || portfolio || dca || grid) && await store.renewFence(fence) === null) throw new Error("agentic_wallet_busy");
            try { if ((await chain.metadata(token)).decimals === 18 && await chain.multiplier(token) >= 10n ** 18n) pinned.push(agenticAddress(token)); } catch { /* Unsupported or unreadable tokens are excluded. */ }
          }
          if (schedule) {
            // In the cut list but unreadable or filtered: retryable, never the terminal "not granted".
            if (!pinned.includes(agenticAddress(chosen))) { reason = "schedule-capability-incomplete"; throw new Error("gate-failed"); }
            if (this.deps.base !== undefined) {
              // CORE-SPEC 4.4: at `gated` the same Bankr quote again, authoritative; a hold-kind refusal is a failed `wallet-api` row.
              if (await store.renewFence(fence) === null) throw new Error("agentic_wallet_busy");
              const quote = await this.#bankrQuote(row, chosen, BigInt(s.entryWei), s.slippageBps);
              if (await store.renewFence(fence) === null) throw new Error("agentic_wallet_busy");
              if (quote?.meta?.cls !== "ok") {
                const name = quote?.kind === "cli-error" ? quote.name : null;
                if (name !== null && facts !== null && "walletApi" in facts && BANKR_REFUSALS.some(r => r.name === name && r.kind === "hold")) {
                  facts = { ...facts, walletApi: name === "BANKR_WALLET_API_OFF" ? "off" : "unavailable" }; reason = "gate-rows";
                } else reason = "schedule-token-unquotable";
                throw new Error("gate-failed");
              }
            } else {
            const quotable = await this.schedulable!(BigInt(s.entryWei), s.slippageBps);
            if (await store.renewFence(fence) === null) throw new Error("agentic_wallet_busy");
            if (!quotable.some(address => address.toLowerCase() === chosen)) { reason = "schedule-token-unquotable"; throw new Error("gate-failed"); }
            }
          }
          if (portfolio && pinned.length !== s.portfolioTokens!.length) { reason = "portfolio-capability-incomplete"; throw new Error("gate-failed"); }
          if (dca && pinned.length !== 1) { reason = "dca-capability-incomplete"; throw new Error("gate-failed"); }
          if (grid && pinned.length !== 1) { reason = "gate-rows"; throw new Error("gate-failed"); }
          reason = "pinned-empty";
          if (pinned.length === 0 && !meme && !lending) throw new Error("gate-failed");
          // A DCA hire has no sizing call: its capital is base + N x order by the parser rule (AGENTIC-DCA-SPEC 3.12). A grid hire is sized by 4.3 above.
          const sizing: { ok: boolean } = dca || grid || lp || lending ? { ok: true } : portfolio
            ? checkTradfiPortfolioSizing({ capDayWei: MAX_UINT256, capitalQuoteWei: BigInt(s.capitalQuoteWei!), tokenCount: pinned.length, intervalSec: s.portfolioIntervalSec as 14400 | 28800 | 43200 | 86400 })
            : schedule
            ? checkTradfiScheduleSizing({ capDayWei: MAX_UINT256, entryWei: BigInt(s.entryWei), capitalQuoteWei: BigInt(s.capitalQuoteWei!), platformFeeBps: 0, grantedTokenCount: pinned.length,
              intervalSec: s.scheduleIntervalSec!, ttlSec: Math.floor((gate.hireEndMs - acceptedAt) / 1_000), endKind: s.scheduleEndKind!, endRuns: s.scheduleEndRuns!, endAtSec: s.scheduleEndAtSec!,
              anchorAtSec: s.scheduleFirstAtSec ?? Math.floor(acceptedAt / 1_000) })
            : checkTradfiV2Sizing({ minEntryWei: BigInt(s.minEntryWei!), maxEntryWei: BigInt(s.entryWei), capitalQuoteWei: BigInt(s.capitalQuoteWei!),
              maxOpenPositions: s.maxOpenPositions, platformFeeBps: 0, grantedTokenCount: rfq !== null || meme ? 1 : pinned.length, capDayWei: tradfiV2NativeReserveWei(s.maxOpenPositions, rfq !== null || meme ? 1 : pinned.length) });
          reason = "sizing";
          if (!sizing.ok) throw new Error("gate-failed");
          const next = await store.patchWallet(row, { hireStage: "gated", factsRead: facts, hireEndMs: gate.hireEndMs, entryCutoffMs: gate.entryCutoffMs,
            hireFacts: { acceptedAtMs: acceptedAt, acceptedDedicatedWalletAtMs: acceptedAt, termSec: p.term * 86_400, termEndAction: p.termEndAction,
              // CORE-SPEC 4.4, 4.7: on Base this is the key-retention deadline, an hour past the term.
              hireEndMs: gate.hireEndMs, entryCutoffMs: gate.entryCutoffMs, signInMaxTimeMs: "walletApi" in facts ? gate.hireEndMs + 3_600_000 : facts.signInMaxTimeMs!, pinned,
              quoteDayCapWei: lending ? "0" : agenticQuoteDayCapWei(s).toString(), budgetWei: meme || lending ? "0" : agenticHireBudgetWei(s, p.term).toString(),
              hireSizing: { name: "trade-v1", version: 1, openNativeBudgetWei: "0", settlementAsset: "USDT", capitalQuoteWei: s.capitalQuoteWei!,
                entryWei: s.entryWei, minEntryWei: s.minEntryWei!, quotePerTradeWei: s.entryWei, cmcNewsEnabled: !meme && agenticHasCmc(s),
                ...(!meme && agenticHasCmc(s) ? { cmcTotalBudgetWei: agenticHireBudgetWei(s, p.term).toString() } : {}) },
              // AI-TRADE-SPEC 10.2 item 4: every Base AI hire carries the marker the lane and the public view read, over all its pinned stocks.
              ...(ai ? { rfq: agenticRfqFacts({ pooled: [], rfqOnly: pinned, costs: [] }, pinned) } : rfq === null ? {} : { rfq: agenticRfqFacts(rfq, pinned) }), ...(meme ? { meme: { v: 1 as const, mode: "paper" as const } } : {}),
              ...(p.earn === true ? { earn: { v: 1 as const } } : {}), ...(gridFacts === null ? {} : { grid: gridFacts }),
              ...(lpFacts === null ? {} : { lp: lpFacts }), ...(lendingFacts === null ? {} : { lending: lendingFacts }) } });
          if (next === null) throw new Error("agentic_hire_conflict");
          row = next;
        } catch (error) {
          const code = error instanceof Error && ["wallet_has_pending_orders", "wallet_has_limit_orders", "AGENTIC_SETTINGS_UNREADABLE", "agentic_wallet_busy", "earn-unavailable", "earn-wallet-has-supply", ...LENDING_ADMISSION_ERRORS].includes(error.message) ? error.message : "gate-failed";
          if (LENDING_ADMISSION_ERRORS.includes(code)) reason = code;
          reason = ({ wallet_has_pending_orders: "pending-orders", wallet_has_limit_orders: "limit-orders", AGENTIC_SETTINGS_UNREADABLE: "settings-unreadable", agentic_wallet_busy: "wallet-busy",
            "earn-unavailable": "earn-unavailable", "earn-wallet-has-supply": "earn-wallet-has-supply" } as Readonly<Record<string, string>>)[code] ?? reason;
          const cleaning = await store.patchWallet(row, { state: "cleaning", cleanupReason: "gate-failed", failure: reason, ...(facts === null ? {} : { factsRead: facts }) });
          if (cleaning !== null) row = cleaning;
          throw new Error(code);
        }
      }
      try { await agents.createAgent({ id: row.agentId!, ownerAddress: W, walletAddress: W, custodyModel: "binance-agentic", status: "armed", httpRuntimeProfile: "unbound-v1" }); }
      catch (error) {
        const existing = await agents.getAgentById(row.agentId!);
        if (!(error instanceof AgentExistsError) || existing?.ownerAddress.toLowerCase() !== W || existing.walletAddress.toLowerCase() !== W || existing.custodyModel !== "binance-agentic") throw new Error("agentic_hire_conflict");
      }
      const staged = await store.patchWallet(row, { hireStage: "agent-created" }); if (staged === null) throw new Error("agentic_hire_conflict"); row = staged;
      if ((await settings.putInitialIfAbsentOrSameDigest({ ownerAddress: W, agentId: row.agentId!, params: s, digest: tradeSettingsDigest(s) })).kind === "conflict") throw new Error("agentic_hire_conflict");
      const stored = await store.patchWallet(row, { hireStage: "settings-stored" }); if (stored === null) throw new Error("agentic_hire_conflict"); row = stored;
      if (!meme && agenticHasCmc(s)) {
        const budget = await cmc.putInitial({ agentId: row.agentId!, ownerAddress: W, wallet: W, totalWei: agenticHireBudgetWei(s, p.term) });
        if (await cmc.setSetup({ agentId: row.agentId!, ownerAddress: W, wallet: W, generation: budget.generation,
          sessionPublicKey: projectAgenticSessionFacts(row).publicKey, sessionExpiry: Math.floor(row.hireEndMs! / 1_000), allowanceWei: agenticHireBudgetWei(s, p.term) }) === null) throw new Error("agentic_cmc_setup_failed");
        if (await cmc.setCapability({ agentId: row.agentId!, ownerAddress: W, generation: budget.generation, available: true }) === null) throw new Error("agentic_cmc_setup_failed");
      }
      const initialized = await store.patchWallet(row, { hireStage: "cmc-initialized" }); if (initialized === null) throw new Error("agentic_hire_conflict"); row = initialized;
      if (this.deps.base !== undefined && await store.renewFence(fence) === null) throw new Error("agentic_wallet_busy");
      const active = this.deps.base === undefined ? await store.patchWallet(row, { state: "bound", hireStage: "active" }) : await store.activateBaseHire(row, fence);
      if (active === "wallet-unsettled") throw new Error("agentic_wallet_unsettled");
      if (active === null) throw new Error("agentic_hire_conflict");
      return active;
    } finally { await store.releaseFence(fence); }
  }
  async sweep(): Promise<void> {
    const now = await this.deps.store.now();
    for (const row of await this.deps.store.wallets()) {
      try {
        if (row.state === "waiting" && (row.qr === null && now - row.createdAt > 60_000 || row.qr !== null && now >= row.qr.expireAtMs + 15_000)) {
          const waiting = this.#waiting.get(row.pairingId); waiting?.cancel(); await waiting?.task;
          const current = await this.deps.store.getWallet(row.pairingId);
          if (current?.state === "waiting") await this.deps.store.patchWallet(current, { state: "expired", failure: "pairing_expired" });
        } else if (row.state === "verified" && row.codeMatchedAt === null && now >= row.verifiedAt! + 120_000
          || ["verified", "paired"].includes(row.state) && now >= row.continuationDeadline!) await this.cleanup(row, "pairing_expired");
        else if (row.state === "cleaning") await this.cleanup(row, row.cleanupReason ?? "pairing_failed");
        else if (row.state === "hiring" && now - row.updatedAt > 60_000) {
          if (row.hireStage === "failed") await this.cleanup(row, "hire-failed");
          else await this.resumeHire(row);
        }
        else if (row.state === "ending") await this.deps.resumeEnding(row);
        else if (row.state === "ended" && row.agentId !== null) {
          const agent = await this.deps.agents.getAgentById(row.agentId);
          if (agent?.status === "armed") await this.deps.agents.transitionAgentStatus({ ownerAddress: agent.ownerAddress, agentId: agent.id, expectedStatus: "armed", expectedRowVersion: agent.rowVersion, status: "revoked" });
        }
        // D15: no ERC-8004 enrollment for a meme hire. CORE-SPEC 10: none on Base either (the identity plane is not ported).
        else if (this.deps.base === undefined && row.state === "bound" && row.hireStage === "active" && row.agentId !== null && row.walletAddress !== null && row.hireParams !== null && row.hireFacts?.meme === undefined) {
          const category = categoryForAgenticHire(row.hireParams.settings);
          if (category !== null) await this.deps.agents.enrollAgenticIdentity({ ownerAddress: row.walletAddress, agentId: row.agentId, category });
        }
      } catch {
        const current = await this.deps.store.getWallet(row.pairingId);
        if (current?.state === "cleaning") await this.cleanup(current, current.cleanupReason ?? "gate-failed");
        console.error("agentic_pairing_resume_failed", row.state);
      }
    }
  }
}

export function registerAgenticRoutes(app: Hono, pairing: AgenticPairings,
  pin: (W: Address, min: bigint, slippage: number, mode?: "ai" | "schedule") => Promise<readonly Address[]>,
  schedulable?: (amountWei: bigint, slippageBps: number) => Promise<readonly Address[]>,
  scheduleCapability?: (token: Address, minEntryAtomic: bigint) => string | null,
  portfolioBuyQuote?: (token: Address, amountInAtomic: bigint, slippageBps: number) => Promise<void>,
  rfqPin?: () => Promise<AgenticRfqPin>): void {
  pairing.pin = pin;
  pairing.rfqPin = rfqPin ?? null;
  pairing.schedulable = schedulable ?? null;
  pairing.scheduleCapability = scheduleCapability ?? null;
  pairing.portfolioBuyQuote = portfolioBuyQuote ?? null;
  app.use("/agentic/*", async (c, next) => {
    if ((c.req.method === "POST" || c.req.method === "PATCH" && (c.req.path.startsWith("/agentic/lending/placement/") || c.req.path.endsWith("/lending/placement")))
      && (c.req.header("content-type")?.split(";")[0]?.trim() !== "application/json" || !pairing.deps.origins.includes(c.req.header("origin") ?? ""))) return c.json({ data: null, error: { code: "forbidden" } }, 403);
    return next();
  });
  const view = (row: AgenticWallet) => ({ state: row.state, walletAddress: row.walletAddress, codeAttemptsLeft: Math.max(0, 5 - row.codeAttempts),
    facts: row.factsRead, continuationDeadlineMs: row.continuationDeadline, failure: row.failure });
  const store = pairing.deps.store;
  const fail = (c: Context, status: 400 | 401 | 403 | 404 | 409, code: string) => c.json({ data: null, error: { code } }, status);
  const exactly = (body: unknown, key: string): unknown => typeof body === "object" && body !== null && !Array.isArray(body) && Object.keys(body).length === 1 ? (body as Record<string, unknown>)[key] : undefined;
  /** OWNER-SPEC 4.1: the Entry of every read and post-action answer, from `ownerEntryHire` and nothing else: the row the public view would choose, for untied rows only (3.2; a tie on `accepted_at` goes to the lower pairing id here, and to an unspecified row there). */
  const entry = async (W: Address, s: { expiresAt: number; keyReceivedAt: number }) => {
    const hire = await store.ownerEntryHire(W);
    let name: string | null = null, ai = false, grid = false, lp = false, lending = false;
    if (hire !== null) {
      try {
        const stored = await pairing.deps.settings.get(W, hire.agentId), parsed = stored === null ? null : parseTradeSettings(stored.params);
        name = parsed?.ok === true ? parsed.value.effective.name : null;
        // AI-TRADE-SPEC 11.2: whether the agent is a TradFi AI one, from the settings already read for the name.
        ai = parsed?.ok === true && isTradfiAiSettings(parsed.value.effective);
        // GRID-SPEC 4.2 (GRID-INTERFACE addendum A4): whether it is a grid hire, from the same parsed settings.
        grid = parsed?.ok === true && isTradeGridSettings(parsed.value.effective);
        lp = parsed?.ok === true && isTradeLpSettings(parsed.value.effective);
        lending = parsed?.ok === true && isTradeLendingSettings(parsed.value.effective);
      } catch { name = null; ai = false; grid = false; lp = false; lending = false; }
    }
    return { walletAddress: W, expiresAtMs: s.expiresAt, freshUntilMs: s.keyReceivedAt + OWNER_FRESH_MS, agent: hire === null ? null
      : { hire: hire.agentId, name, state: hire.state as "bound" | "ending" | "ended", paused: hire.state === "bound" && await store.agentPaused(hire.agentId, W), ai, grid, ...(lp ? { lp } : {}), ...(lending ? { lending } : {}) } };
  };
  /**
   * Operator hotfix 2026-12-02: every running hire for the marketplace's Running tab. A bound hire per wallet (the newest
   * accepted), its strategy kind and name from its stored settings, and whether it is paused; nothing about keys, orders,
   * balances or the owner. Each agent page is already public by wallet address. Cached 15 s, at most 60 rows.
   */
  type RunningKind = "schedule" | "dca" | "portfolio" | "ai" | "grid" | "lp" | "lending" | "trading";
  type RunningAgent = { walletAddress: Address; name: string | null; kind: RunningKind; paused: boolean; startedAtMs: number | null };
  let runningCache: { atMs: number; value: Promise<RunningAgent[]> } | null = null;
  const readRunning = async (): Promise<RunningAgent[]> => {
    const latest = new Map<Address, AgenticWallet>();
    for (const row of await store.wallets()) {
      if (row.state !== "bound" || row.walletAddress === null || row.agentId === null || row.hireFacts === null) continue;
      const previous = latest.get(row.walletAddress);
      if (previous === undefined || (row.acceptedAt ?? 0) > (previous.acceptedAt ?? 0)) latest.set(row.walletAddress, row);
    }
    const rows = [...latest.values()].sort((a, b) => (b.acceptedAt ?? 0) - (a.acceptedAt ?? 0)).slice(0, 60);
    return Promise.all(rows.map(async (row): Promise<RunningAgent> => {
      const W = row.walletAddress!, agentId = row.agentId!;
      let name: string | null = null, kind: RunningKind = "trading", paused = false;
      try {
        const stored = await pairing.deps.settings.get(W, agentId), parsed = stored === null ? null : parseTradeSettings(stored.params);
        if (parsed?.ok === true) {
          const s = parsed.value.effective;
          name = s.name;
          kind = isTradeGridSettings(s) ? "grid" : isTradeLpSettings(s) ? "lp" : isTradeLendingSettings(s) ? "lending" : isTradeScheduleSettings(s) ? "schedule"
            : isTradeDcaSettings(s) ? "dca" : isTradePortfolioSettings(s) ? "portfolio" : isTradfiAiSettings(s) ? "ai" : "trading";
        }
      } catch { name = null; kind = "trading"; }
      try { paused = await store.agentPaused(agentId, W); } catch { paused = false; }
      return { walletAddress: W, name, kind, paused, startedAtMs: row.acceptedAt };
    }));
  };
  const runningAgents = (): Promise<RunningAgent[]> => {
    const now = Date.now();
    if (runningCache === null || now - runningCache.atMs >= 15_000) {
      const value = readRunning();
      runningCache = { atMs: now, value };
      value.catch(() => { if (runningCache?.value === value) runningCache = null; });
    }
    return runningCache.value;
  };
  /** 3.5, 3.3: one 401 body for every authentication failure, decided before freshness; both deadlines are the authorizing statement's own predicates, never compared here (V01). */
  const refusal = (auth: AgenticOwnerAuth, W: Address, secret: string, fresh: boolean): 401 | 403 | null => {
    const s = auth.session;
    if (s === null || s.walletAddress !== W || s.revokedAt !== null || !auth.live
      || !timingSafeEqual(Buffer.from(digest(secret), "hex"), Buffer.from(s.secretHash, "hex"))) return 401;
    return fresh && !auth.fresh ? 403 : null;
  };
  /**
   * OWNER-SPEC 4.1: the owner namespace, right after the public read and before the body parse; it never reaches the pairing
   * block. Order of answers: path 404, body 400 (malformed JSON included), authentication 401, freshness 403, then the
   * target's state; anything unlisted 409 `agentic_unavailable`. No owner handler calls `wallets()`, `getWallet` or `byAgent`,
   * and none holds a hire ciphertext (3.2, OI5). Pause, Resume, Remove and Disconnect make no Bankr call (OI2).
   */
  async function owner(c: Context, path: string): Promise<Response> {
    const method = c.req.method, route = /^\/agentic\/owner\/wallets\/(0x[0-9a-fA-F]{40})\/(session|pause|resume|remove|disconnect|lending\/(?:continue|placement))$/u.exec(path);
    const create = path === "/agentic/owner/sessions" && method === "POST";
    const ownerPlacement = route?.[2] === "lending/placement";
    if (pairing.deps.base === undefined || !create && (route === null || (ownerPlacement ? !["GET", "PATCH", "POST"].includes(method)
      : method !== (route[2] === "session" ? "GET" : "POST")))) return fail(c, 404, "not_found");
    let body: unknown = null;
    /** 5.5: an identifiable action refused for its body writes the same closed line; nothing of the request is in it (the create has no line). */
    const invalid = (): Response => {
      if (route !== null) console.log(`agentic_owner_action ${route[2]!} none none none invalid_body`);
      return fail(c, 400, "invalid_body");
    };
    if (method === "POST" || method === "PATCH") { try { body = JSON.parse(await c.req.text()); } catch { return invalid(); } }
    if (create) {
      // 3.4: exactly `{ apiKey }` of the core 4.1 format; `x-agentic-owner-only`, when present, 1 to 5 lower-case addresses.
      const apiKey = exactly(body, "apiKey"), only = c.req.header("x-agentic-owner-only")?.split(",");
      if (typeof apiKey !== "string" || !/^bk_[\x21-\x7E]{8,512}$/u.test(apiKey) || only !== undefined && (only.length > 5 || only.some(a => !/^0x[0-9a-f]{40}$/u.test(a)))) return fail(c, 400, "invalid_body");
      const m0 = process.hrtime.bigint();
      try { return c.json({ data: await pairing.track(pairing.ownerSession(apiKey, only as Address[] | undefined, m0)) }, 201); }
      catch (error) {
        const code = error instanceof Error && ["bankr_key_invalid", "bankr_ip_not_allowed", "bankr_suspended", "pairing_verify_failed", "agentic_not_ready", "owner_wallets_full"].includes(error.message) ? error.message : "agentic_unavailable";
        return fail(c, 409, code);
      }
    }
    const W = agenticAddress(route![1]!), action = route![2]!;
    // The body by verb: Pause, Resume and Remove need exactly `{ hire }` with a matching id, Disconnect exactly `{}`; the read takes none.
    const named = action === "pause" || action === "resume" || action === "remove" || action === "lending/continue" || ownerPlacement;
    const placementBody = ownerPlacement && body !== null && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
    const hire = ownerPlacement ? method === "GET" ? c.req.query("hire") : placementBody?.["hire"] : named ? exactly(body, "hire") : null;
    if (named && (typeof hire !== "string" || !/^agentic-[0-9a-f]{20}$/u.test(hire))
      || ownerPlacement && method === "GET" && c.req.queries("hire")?.length !== 1
      || action === "disconnect" && (typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body).length !== 0)) return invalid();
    const token = /^([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.([0-9a-f]{64})$/u.exec(c.req.header("x-agentic-owner") ?? "");
    let result = "ok", dbnow = "none";
    const answer = (status: 401 | 403 | 409, code: string): Response => { result = code; return fail(c, status, code); };
    try {
      if (token === null) return answer(401, "owner_unauthorized");
      const sessionId = token[1]!, secret = token[2]!;
      const auth = await store.authenticateOwner(sessionId, W, typeof hire === "string" ? { hire } : undefined);
      dbnow = String(auth.dbnow);
      const refused = refusal(auth, W, secret, action === "resume" || action === "remove" || action === "lending/continue" || ownerPlacement);
      if (refused !== null) return answer(refused, refused === 401 ? "owner_unauthorized" : "owner_proof_stale");
      const s = auth.session!;
      if (action === "session") return c.json({ data: await entry(W, s) });
      if (action === "disconnect") { await store.revokeOwnerSession(sessionId); return c.json({ data: { walletAddress: W, disconnected: true } }); }
      // 4.1: one target rule for the three actions; the target is W's row with that agent id.
      const t = auth.target;
      if (t === null) return answer(409, "owner_hire_changed");
      if (ownerPlacement && (method === "GET" || method === "PATCH" || method === "POST")) {
        const row = await store.lendingPlacementWallet(t.pairingId);
        if (row === null || row.walletAddress !== W || row.agentId !== hire || row.version !== t.version) return answer(409, "owner_hire_changed");
        const fields = placementBody === null ? null : Object.fromEntries(Object.entries(placementBody).filter(([key]) => key !== "hire"));
        try { return c.json({ data: await pairing.track(pairing.lendingPlacement(row, method, fields, sessionId)) }); }
        catch (error) {
          const code = error instanceof Error && [...LENDING_ADMISSION_ERRORS, "invalid_body", "lending-placement-changed", "lending-hire-unavailable", "agentic_wallet_busy", "agentic_wallet_unsettled"].includes(error.message)
            ? error.message : "agentic_unavailable";
          if (code === "invalid_body") { result = code; return fail(c, 400, code); }
          return answer(409, code);
        }
      }
      if (action === "lending/continue") {
        if (t.state !== "ending" || !await store.continueLendingRetirement(t, W, sessionId, pairing.deps.instance.row.instanceId)) return answer(409, "owner_hire_changed");
        return c.json({ data: await entry(W, s) });
      }
      if (action === "remove" && t.state === "ended") return c.json({ data: await entry(W, s) });
      if (t.state !== "bound") return answer(409, "owner_agent_not_running");
      // 5.1 (OD9): the kill switch only. Resume is authorized at the statement above; its delete is the next database operation
      // and cannot be conditioned on the session (the kill switch writes through its own client): the one stated exception.
      if (action === "pause") await store.pauseAgent(t.agentId!, W);
      else if (action === "resume") await store.unpauseAgent(t.agentId!, W);
      else for (let target = t, attempt = 1; ; attempt++) {
        // 5.2: Remove's own statement checks the session live and fresh on the CAS's own instant.
        // GRID-SPEC 9.2 (U04): one store operation chooses the branch from the stored mode inside the authenticated statement; a grid
        // hire is moved to `ending` with its close requested (the positions close first, GD6), every other hire ends as before.
        const ended = await store.removeByOwner({ pairingId: target.pairingId, version: target.version, sessionId });
        if (ended !== null && ended.grid) break;
        if (ended !== null) {
          try {
            const agent = await pairing.deps.agents.getAgentById(ended.agentId!);
            if (agent?.status === "armed") await pairing.deps.agents.transitionAgentStatus({ ownerAddress: agent.ownerAddress, agentId: agent.id, expectedStatus: "armed", expectedRowVersion: agent.rowVersion, status: "revoked" });
          } catch { /* A later successful sweep pass revokes it (the `ended` row of `sweep`). */ }
          break;
        }
        // Every miss, the last included, is classified again on the original pairing.
        const again = await store.authenticateOwner(sessionId, W, { pairingId: t.pairingId });
        dbnow = String(again.dbnow);
        const missed = refusal(again, W, secret, true);
        if (missed !== null) return answer(missed, missed === 401 ? "owner_unauthorized" : "owner_proof_stale");
        if (again.target?.state === "ended") break;
        if (again.target === null) return answer(409, "owner_hire_changed");
        if (again.target.state !== "bound") return answer(409, "owner_agent_not_running");
        if (attempt === 2) return answer(409, "owner_busy");
        target = again.target;
      }
      return c.json({ data: await entry(W, s) });
    } catch { return answer(409, "agentic_unavailable"); }
    finally {
      // 5.5 (OD10): one line per action, closed names only (a refused body has its line in `invalid`).
      if (action !== "session") console.log(`agentic_owner_action ${action} ${typeof hire === "string" ? hire : "none"} ${token?.[1] ?? "none"} ${dbnow} ${result}`);
    }
  }
  // Operator hotfix 2026-11-29: the Grid Deploy form's pool facts (fee on chain, TVL and 24 h volume from DexScreener), display only.
  const gridPoolFacts = createGridPoolFacts(pairing.deps.gridChain);
  // GRID-DETAIL-HOTFIX H4: the Grid agent page's pool chart (GeckoTerminal pool OHLCV, the 11 pinned pools only), display only.
  const gridOhlcv = createGridOhlcv((input, init) => (pairing.deps.gridOhlcvFetch ?? globalThis.fetch)(input, init));
  const lpLiquidity = createLpLiquidityView();
  app.all("/agentic/*", async (c) => {
    try {
      const path = c.req.path;
      if (c.req.method === "GET" && path === "/agentic/lending/preview") {
        const { base, gridChain: chain } = pairing.deps;
        if (base === undefined || chain === undefined) return fail(c, 404, "not_found");
        const borrower = c.req.query("borrower");
        if (borrower === undefined || c.req.queries("borrower")?.length !== 1 || !/^0x[0-9a-fA-F]{40}$/.test(borrower) || /^0x0{40}$/.test(borrower)) return fail(c, 400, "invalid_query");
        try {
          const read = await readLendingBorrower(chain, agenticAddress(borrower));
          if (!lendingFreshHead(read.head, await store.now()) || (await chain.headerByNumber(read.head.number))?.hash !== read.head.hash) throw new Error("lending-head-unavailable");
          return c.json({ data: { ...lendingPreview(read), ...lendingGasProjection(read.head) } });
        } catch { return c.json({ data: null, error: { code: "lending-head-unavailable" } }, 503); }
      }
      if (c.req.method === "GET" && path === "/agentic/lp/liquidity") {
        const { base, gridChain: chain, lpEnabled } = pairing.deps;
        if (base === undefined || !lpEnabled || chain === undefined) return c.json({ data: null, error: { code: "lp-disabled" } }, 404);
        const pool = Object.values(BASE_GRID_POOLS).find(address => address === c.req.query("address")?.toLowerCase());
        const window = lpLiquidityWindow(c.req.query("window"));
        if (pool === undefined || window === null) return c.json({ data: null, error: { code: "invalid_query" } }, 400);
        try { return c.json({ data: await lpLiquidity(chain, pool, window) }); }
        catch { return c.json({ data: null, error: { code: "lp-liquidity-unavailable" } }, 503); }
      }
      if (c.req.method === "GET" && path === "/agentic/lp/market") {
        const { base, gridChain: chain, lpEnabled } = pairing.deps;
        if (base === undefined || !lpEnabled || chain === undefined) return c.json({ data: null, error: { code: "lp-disabled" } }, 404);
        const stock = c.req.query("stock")?.toLowerCase() ?? "", pool = BASE_GRID_POOLS[stock];
        if (pool === undefined) return c.json({ data: null, error: { code: "invalid_query" } }, 400);
        const lower = c.req.query("lowerTick"), upper = c.req.query("upperTick"), capital = c.req.query("capitalRaw");
        const range = { tickLower: Number(lower), tickUpper: Number(upper) };
        const size = lower !== undefined || upper !== undefined || capital !== undefined;
        if (size && (!lpRangeValid(range) || capital === undefined || !/^[1-9][0-9]{0,66}$/.test(capital))) return c.json({ data: null, error: { code: "invalid_query" } }, 400);
        try {
          const block = await chain.header("latest");
          if (!(await readGridPoolPins(chain, pool, stock as Address, block.hash, GRID_RAILS.minPoolLiquidity)).ok) throw new Error("pool-unreadable");
          const { tick, sqrtPriceX96 } = await readGridPool(chain, pool, block.hash, GRID_RAILS.twapWindowSeconds);
          const swap = size && tick > range.tickLower && tick < range.tickUpper ? lpSwapPlan({ amount0: BigInt(capital!), amount1: 0n }, range, sqrtPriceX96) : null;
          return c.json({ data: { stock, pool, tick, sqrtPriceX96: sqrtPriceX96.toString(), blockTimestampMs: Number(block.timestamp) * 1000,
            ...(swap?.tokenIn !== 0 ? {} : { stockPurchaseUsdcRaw: swap.amountIn.toString(), quotedStockOutRaw: swap.spotOutput.toString() }) } });
        } catch { return c.json({ data: null, error: { code: "lp-market-unavailable" } }, 503); }
      }
      if (c.req.method === "GET" && path === "/agentic/grid/pools" && pairing.deps.base !== undefined) return c.json({ data: await gridPoolFacts() });
      if (c.req.method === "GET" && path === "/agentic/grid/ohlcv" && pairing.deps.base !== undefined) {
        const pool = c.req.query("pool") ?? "", interval = c.req.query("interval") ?? "";
        const candles = (GRID_OHLCV_INTERVALS as readonly string[]).includes(interval) ? await gridOhlcv(pool, interval as GridOhlcvInterval) : null;
        return candles === null ? c.json({ data: null, error: { code: "invalid_query" } }, 400) : c.json({ data: candles });
      }
      // Operator hotfix 2026-12-02: the marketplace's Running tab, public and display only.
      if (c.req.method === "GET" && path === "/agentic/running" && pairing.deps.base !== undefined) return c.json({ data: { agents: await runningAgents() } });
      if (c.req.method === "GET" && /^\/agentic\/wallets\/[^/]+$/.test(path)) return c.json({ data: await pairing.deps.publicView(agenticAddress(path.split("/").at(-1)!)) });
      if (path === "/agentic/owner" || path.startsWith("/agentic/owner/")) return await owner(c, path);
      const placement = /^\/agentic\/lending\/placement\/([0-9a-f-]{36})$/u.exec(path);
      let body: unknown = null;
      if (c.req.method === "POST" || c.req.method === "PATCH" && placement !== null) body = placement === null ? await c.req.json<unknown>() : await c.req.json<unknown>().catch(() => null);
      if (path === "/agentic/pairings" && c.req.method === "POST" && pairing.deps.base !== undefined) {
        // CORE-SPEC 4.2: exactly `{ apiKey }`, a key of the 4.1 format; the plaintext stays inside this handler and `connect`.
        const apiKey = typeof body === "object" && body !== null && !Array.isArray(body) && Object.keys(body).length === 1 ? (body as Record<string, unknown>)["apiKey"] : undefined;
        if (typeof apiKey !== "string" || !/^bk_[\x21-\x7E]{8,512}$/u.test(apiKey)) return c.json({ data: null, error: { code: "invalid_body" } }, 400);
        return c.json({ data: await pairing.track(pairing.connect(apiKey)) }, 201);
      }
      if (path === "/agentic/pairings" && c.req.method === "POST") {
        if (body === null || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 0) return c.json({ data: null, error: { code: "invalid_body" } }, 400);
        return c.json({ data: await pairing.track(pairing.create()) }, 201);
      }
      const id = placement?.[1] ?? (path === "/agentic/hire" && typeof body === "object" && body !== null ? (body as Record<string, unknown>)["pairingId"] : path.split("/")[3]);
      if (typeof id !== "string") return c.json({ data: null, error: { code: "not_found" } }, 404);
      const header = c.req.header("x-agentic-pairing");
      if (header === undefined) return c.json({ data: null, error: { code: "unauthorized" } }, 401);
      const [headerId, secret, extra] = header.split(".");
      const row = await pairing.deps.store.getWallet(id);
      if (row === null || headerId !== id || secret === undefined || extra !== undefined || !timingSafeEqual(Buffer.from(digest(secret), "hex"), Buffer.from(row.pairingSecretHash, "hex"))) return c.json({ data: null, error: { code: "not_found" } }, 404);
      if (placement !== null && (c.req.method === "GET" || c.req.method === "PATCH" || c.req.method === "POST")) {
        try { return c.json({ data: await pairing.track(pairing.lendingPlacement(row, c.req.method, body)) }); }
        catch (error) {
          const code = error instanceof Error && [...LENDING_ADMISSION_ERRORS, "invalid_body", "agentic_wallet_busy", "agentic_wallet_unsettled", "lending-placement-changed", "lending-hire-unavailable", "lending-placement-expired"].includes(error.message)
            ? error.message : "agentic_unavailable";
          return fail(c, code === "invalid_body" ? 400 : 409, code);
        }
      }
      if (path === "/agentic/hire" && c.req.method === "POST") {
        const hired = await pairing.track(pairing.hire(row, body));
        return c.json({ data: { walletAddress: hired.walletAddress, hireEndMs: hired.hireEndMs, entryCutoffMs: hired.entryCutoffMs, state: hired.state } });
      }
      if (path === `/agentic/pairings/${id}` && c.req.method === "GET") return c.json({ data: view(row) });
      // CORE-SPEC 4.2: there is no pairing code on Base (404).
      if (pairing.deps.base === undefined && path === `/agentic/pairings/${id}/code` && c.req.method === "POST" && typeof body === "object" && body !== null && Object.keys(body).length === 1 && typeof (body as Record<string, unknown>)["code"] === "string") {
        await pairing.track(pairing.code(row, (body as { code: string }).code)); return c.json({ data: view((await pairing.deps.store.getWallet(id))!) });
      }
      if (path === `/agentic/pairings/${id}/finalize` && c.req.method === "POST" && typeof body === "object" && body !== null && !Array.isArray(body) && Object.keys(body).length === 0) return c.json({ data: view(await pairing.track(pairing.finalize(row))) });
      return c.json({ data: null, error: { code: "not_found" } }, 404);
    } catch (error) {
      const allowed = new Set(["agentic_not_ready", "pairing_slots_full", "pairing_signin_failed", "pairing_conflict", "pairing_code_attempts", "pairing_code_expired", "pairing_code_invalid", "pairing_code_mismatch", "pairing_not_ready", "agentic_hire_invalid", "agentic_hire_conflict", "agentic_admission_refused", "gate-failed", "agentic_wallet_busy", "AGENTIC_SETTINGS_UNREADABLE", "agentic_cmc_setup_failed", "wallet_has_pending_orders", "wallet_has_limit_orders",
        "schedule-token-not-granted", "schedule-token-unquotable", "schedule-capability-incomplete", "schedule-first-buy-past", "schedule-end-past", "pin-error",
        "portfolio-disabled", "portfolio-token-unsupported", "portfolio-token-unquotable", "portfolio-capability-incomplete",
        "dca-disabled", "dca-token-unsupported", "dca-capability-incomplete", "dca-pool-mismatch", "dca-token-unquotable", "earn-unavailable", "earn-wallet-has-supply",
        // CORE-SPEC 4.2, 4.3, 4.4: the Base connect failures and the two Base hire refusals.
        "bankr_key_invalid", "bankr_ip_not_allowed", "bankr_suspended", "agentic_not_open", "pairing_verify_failed", "wallet_in_use", "wallet_obligations", "cmc-unavailable", "agentic_wallet_unsettled",
        // AI-TRADE-SPEC 10.2: the Base AI flag.
        "ai-disabled",
        // GRID-SPEC 4.3, 4.5: the Base grid flag (the admission refusals reach the answer through the row's stored failure, the DCA precedent).
        "grid-disabled", "lp-disabled", ...LENDING_ADMISSION_ERRORS]);
      const code = error instanceof Error && allowed.has(error.message) ? error.message : "agentic_unavailable";
      if (c.req.path === "/agentic/hire") {
        const body = await c.req.json<unknown>();
        const id = typeof body === "object" && body !== null ? (body as Record<string, unknown>)["pairingId"] : null;
        // Read-only: the hire stage persists its own closed failure. Writing here could race an
        // in-flight hire of the same pairing (a second click answers wallet-busy) and break its CAS.
        const row = typeof id === "string" ? await pairing.deps.store.getWallet(id) : null;
        // A lost lease whose winner already bound this exact hire is a success, not a refusal.
        const requested = pairing.hireParams(body);
        if (row?.state === "bound" && requested !== null && row.hireOpId === agenticHireIdentity(requested).hireOpId) {
          return c.json({ data: { walletAddress: row.walletAddress, hireEndMs: row.hireEndMs, entryCutoffMs: row.entryCutoffMs, state: row.state } });
        }
        const reason = LENDING_ADMISSION_ERRORS.includes(code) ? code : row?.failure != null && AGENTIC_HIRE_REASONS.includes(row.failure) ? row.failure
          : ({ wallet_has_pending_orders: "pending-orders", wallet_has_limit_orders: "limit-orders", AGENTIC_SETTINGS_UNREADABLE: "settings-unreadable", agentic_wallet_busy: "wallet-busy", agentic_admission_refused: "wallet-busy", agentic_wallet_unsettled: "wallet-busy",
            "schedule-token-not-granted": "schedule-token-not-granted", "schedule-token-unquotable": "schedule-token-unquotable", "schedule-capability-incomplete": "schedule-capability-incomplete",
            "schedule-first-buy-past": "schedule-first-buy-past", "schedule-end-past": "schedule-end-past", "pin-error": "pin-error",
            "portfolio-disabled": "portfolio-disabled", "portfolio-token-unsupported": "portfolio-token-unsupported", "portfolio-token-unquotable": "portfolio-token-unquotable",
            "portfolio-capability-incomplete": "portfolio-capability-incomplete",
            "dca-disabled": "dca-disabled", "dca-token-unsupported": "dca-token-unsupported", "dca-capability-incomplete": "dca-capability-incomplete",
            "dca-pool-mismatch": "dca-pool-mismatch", "dca-token-unquotable": "dca-token-unquotable",
            "earn-unavailable": "earn-unavailable", "earn-wallet-has-supply": "earn-wallet-has-supply", "cmc-unavailable": "cmc-unavailable", "ai-disabled": "ai-disabled",
            "grid-disabled": "grid-disabled", "lp-disabled": "lp-disabled", "lp-range": "lp-range" } as Readonly<Record<string, string>>)[code] ?? null;
        console.error("agentic_hire_refused", reason ?? code);
        const params = row?.hireParams ?? pairing.hireParams(body);
        if (row?.factsRead != null && params !== null && !isTradeLendingSettings(params.settings)) {
          const gate = agenticGate(agenticGateInput(params, row.factsRead, row.walletAddress!, row.acceptedAt ?? await pairing.deps.store.now()));
          return c.json({ data: null, error: { code }, meta: { reason, gate: gate.rows } }, 409);
        }
        return c.json({ data: null, error: { code }, meta: { reason, gate: [] } }, 409);
      }
      return c.json({ data: null, error: { code } }, 409);
    }
  });
}
