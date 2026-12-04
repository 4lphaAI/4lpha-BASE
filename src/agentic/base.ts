import { getAddress, type Address, type Hex } from "viem";
import type { TradeReadiness } from "../trade/readiness.js";
import type { TradeDataPlaneReads } from "../trade/dataPlaneReads.js";
import { DEFAULT_MAX_SLIPPAGE_BPS, type TradeRuntimeConfig } from "../ops/config.js";

/**
 * The Base edition's configuration and boot rules (CORE-SPEC 9). Everything here keys on one validated object,
 * `BaseAgenticConfig`, never on whether a dependency happens to be present, so a configuration without
 * `AGENTIC_BASE_RPC_URLS` boots exactly as the BSC original did (9.3).
 */

/** CORE-SPEC 6.2, 9.1. */
export const BASE_CHAIN_ID = 8453;

/** CORE-SPEC 5.2, FINDINGS 2.2: the 11 pinned stocks (8 decimals each). Checksummed at load, compared lowercase. No agent trades any other token. */
export const BASE_PINNED_STOCKS: readonly { readonly symbol: string; readonly address: Address }[] = ([
  ["NVDAc", "0xb20000000000000000000078ee7ce2fE4908108C"],
  ["METAc", "0xb2000000000000000000008bC8786B856E61707C"],
  ["GOOGLc", "0xb2000000000000000000002D0BA3164cc74f58B7"],
  ["AAPLc", "0xb200000000000000000000C2e324d24d7eEcd1fb"],
  ["SPCXc", "0xb2000000000000000000007b9fcbd005511aCBd5"],
  ["MSFTc", "0xB200000000000000000000Ab99cFa739E253872B"],
  ["AMZNc", "0xb200000000000000000000d9192b6B456483C2E8"],
  ["SNDKc", "0xb200000000000000000000397293Cb8cda9a10c5"],
  ["MSTRc", "0xb2000000000000000000004884b426556b92883d"],
  ["TSLAc", "0xb2000000000000000000001e800a7f5189430cD0"],
  ["MUc", "0xb200000000000000000000Fd2f87532B90095211"],
] as const).map(([symbol, address]) => ({ symbol, address: getAddress(address) }));

/**
 * AI-TRADE-SPEC 3.2: for each pinned stock an AI agent trades, its ticker and the BSC token the data plane serves for the same
 * company. The address is the key, the ticker is the check (FINDINGS 2.2: never a ticker alone). AMZNc has no twin, so no AI
 * hire pins it (P4-D2). The order is the hire's pin order (10.2 item 2).
 */
export const BASE_STOCK_TWINS: readonly { readonly symbol: string; readonly address: Address; readonly ticker: string; readonly twin: Address }[] = ([
  ["NVDAc", "NVDA", "0x02fca66c1d1afb4e2a7884261eb00f63598a7436"],
  ["METAc", "META", "0x7425889fe94f9d693e8daefe88bcced6acfef4c0"],
  ["GOOGLc", "GOOGL", "0x3f53de71c126bdabae20f9cd64848d317f6c3238"],
  ["AAPLc", "AAPL", "0x431a3bee82e2ca41e49895cbece5bb0f76a89b7a"],
  ["SPCXc", "SPCX", "0xbe9d156892e55e7154bcd3cb0fea677f9d3103e1"],
  ["MSFTc", "MSFT", "0x80106cb3ead06659a5ad19df39d9b4733863b9b0"],
  ["SNDKc", "SNDK", "0x3ee4df61bd4f867e349beae8bfe07bc31b4850fb"],
  ["MSTRc", "MSTR", "0xe87afb3076aeb0f9b14e368de8145ae6a2826a14"],
  ["TSLAc", "TSLA", "0x5b1910eaad6450e50f816082aa078c41f10c292f"],
  ["MUc", "MU", "0xcdf2f3e0fa43c47a6662a91c9e4a7c5f69762699"],
] as const).map(([symbol, ticker, twin]) => ({ symbol, address: BASE_PINNED_STOCKS.find(stock => stock.symbol === symbol)!.address, ticker, twin: getAddress(twin) }));

/** PORTFOLIO-SPEC 10.1: the company name of each pinned stock (FINDINGS 2.2), keyed by its symbol; display only. */
export const BASE_STOCK_NAMES: Readonly<Record<string, string>> = {
  NVDAc: "NVIDIA Corporation", METAc: "Meta Platforms Inc.", GOOGLc: "Alphabet Inc.", AAPLc: "Apple Inc.", SPCXc: "Space Exploration Technologies Corp.",
  MSFTc: "Microsoft Corporation", AMZNc: "Amazon.com Inc.", SNDKc: "Sandisk Corporation", MSTRc: "Strategy Inc.", TSLAc: "Tesla Inc.", MUc: "Micron Technology Inc.",
};

/** PORTFOLIO-SPEC 9.1, P5-D2 as amended by the hotfixes of 2026-12-03 and 2026-12-04: the smallest leg of a new Base portfolio hire is
 * 0.1 USDC in lane units, BSC's number (FINDINGS 1.20 measured a 1 USDC fill; below it is unmeasured). Earlier hires keep their stored
 * 1 or 0.5 USDC, which the settings parser still accepts. */
export const BASE_PORTFOLIO_MIN_LEG_WEI = 10n ** 17n;

/** AI-TRADE-SPEC 3.1: the one model endpoint of Base (Bankr LLM Gateway, operator 2026-12-02, replacing 0G Compute); always passed, never defaulted. */
export const BASE_LLM_BASE_URL = "https://llm.bankr.bot/v1";

/** CORE-SPEC 5.2, 9.1: USDC on Base, 6 decimals. */
export const BASE_USDC: Address = getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");

/**
 * CORE-SPEC 6.2, FINDINGS 1.17: a Bankr swap is a UserOperation that Bankr's bundler sends to EntryPoint 0.7 through
 * `handleOps`; `handleAggregatedOps` is named only to be refused (6.3 rule 1).
 */
export const BASE_ENTRYPOINT_07: Address = getAddress("0x0000000071727De22E5E9d8BAf0edAc6f37da032");
export const HANDLE_OPS_07: Hex = "0x765e827f";
export const HANDLE_AGGREGATED_OPS_07: Hex = "0xdbed18e0";
/** CORE-SPEC 6.2: EntryPoint 0.7 event topic0 values, as computed from viem's `entryPoint07Abi` (checked by `test/bankr.userop.test.ts`). */
export const EP07_BEFORE_EXECUTION: Hex = "0xbb47ee3e183a558b1a2ff0874b079f3fc5478b7454eacf2bfc5af2ff5878f972";
export const EP07_USER_OPERATION_EVENT: Hex = "0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f";
export const EP07_USER_OPERATION_REVERT_REASON: Hex = "0x1c4fada7374c0a9ee8841fc38afe82932dc0f8e69012e927f061a8bae611a201";
export const EP07_POST_OP_REVERT_REASON: Hex = "0xf62676f440ff169a3a9afdbf812e89e7f95975ee8e5c31214ffdef631c5f4792";
export const EP07_USER_OPERATION_PREFUND_TOO_LOW: Hex = "0x67b4fa9642f42120bf031f3051d1824b0fe25627945b27b8a6a65d5761d5482e";
export const EP07_ACCOUNT_DEPLOYED: Hex = "0xd51a9c61267aa6196961883ecf5ff2da6619c37dac0fa92122513fb32c032d2d";
export const EP07_DEPOSITED: Hex = "0x2da466a7b24304f47e87fa2e1e5a81b9831ce54fec19055ce277ca2f39ba42c4";
/** CORE-SPEC 6.2, FINDINGS 2.3: the CoinMarketCap x402 payee; used only by the L8 probe and the later port. */
export const CMC_X402_PAYEE_BASE: Address = getAddress("0x3C5f3a6cE224BB89D72f5EB4232ecC27F67B3eeA");
/** CORE-SPEC 6.5, 9.1: an unreadable receipt is labelled `receipt-missing` this long after `created_at` (BSC 1,800,000). */
export const BASE_RECEIPT_WAIT_MS = 3_600_000;

/**
 * CORE-SPEC 4.4, 4.6: the facts quote, 10 USDC to NVDAc (a quote needs no balance, FINDINGS 2). It is the `wallet-api` gate
 * row at finalize and the retest of a `wallet-api` hold. The spec names no slippage for it; 100 bps is the worker's floor
 * rule (5.5) and only shapes `minBuyAmount`, which this quote never uses.
 */
export const BANKR_FACTS_QUOTE: readonly string[] = ["market-order", "quote", "--fromToken", BASE_USDC,
  "--toToken", BASE_PINNED_STOCKS.find(stock => stock.symbol === "NVDAc")!.address, "--fromTokenQty", "10", "--slippageBps", "100", "--chain", String(BASE_CHAIN_ID)];

/** CORE-SPEC 3.2, 9.1: the Bankr API origin, a constant and never an environment value. */
export const BANKR_API = "https://api.bankr.bot";
/** CORE-SPEC 3.3, 9.1: the timeout of each adapter command. */
export const BANKR_TIMEOUTS_MS: Readonly<Record<string, number>> = {
  "wallet status": 10_000, "market-order quote": 15_000, "market-order swap": 90_000, "agent job-probe": 10_000,
  // GRID-SPEC 7.3, 12: the raw contract call of the grid lane.
  "wallet submit": 60_000,
};
/**
 * GRID-SPEC 4.4, 12; HIRE-FLOW-SPEC 2.4 (HF-D2): the ETH a grid or LP hire's wallet must hold at hire, 0.0005 ETH (the first production
 * grid's opening spent about 0.00022 ETH, more than the old 0.0001 floor). Here, not in `grid.ts`, so `domain.ts` reads it without an import cycle.
 */
export const GRID_HIRE_MIN_ETH_WEI = 500_000_000_000_000n;
/** CORE-SPEC 8.1, 9.1: the global write queue: one grant per 7.5 s, a caller waits at most 15 s, a grant expires 5 s after it is given. */
export const BANKR_WRITE_SPACING_MS = 7_500;
export const BANKR_WRITE_WAIT_MS = 15_000;
export const BANKR_WRITE_GRANT_EXPIRY_MS = 5_000;
/** CORE-SPEC 8.2, 9.1: the per-process read pacer: one Bankr read start per second, a FIFO wait of at most 10 s. */
export const BANKR_READ_SPACING_MS = 1_000;
export const BANKR_READ_WAIT_MS = 10_000;
/** CORE-SPEC 4.6, 9.1 [D9]: the wait after any actionable refusal, and the age a hold must reach before its retest. */
export const BANKR_HOLD_RETRY_MS = 300_000;
/** OWNER-SPEC 3.3: an owner session lives 24 h from `key_received_at`; Resume and Remove need a key entered in the last 30 min. Both on the database clock (OD14). */
export const OWNER_SESSION_MS = 86_400_000;
export const OWNER_FRESH_MS = 1_800_000;

/**
 * CORE-SPEC 5.2, the boundary table: the only place 6 and 8 appear. Above the boundary every amount is lane units (10^18
 * per token unit, 5.1), `lane = raw x factor`; native ETH (null) has factor 1. Any other token is not ours to convert (B4).
 */
export function baseTokenDecimals(token: string | null): 6 | 8 | 18 {
  if (token === null) return 18;
  const value = token.toLowerCase();
  if (value === BASE_USDC.toLowerCase()) return 6;
  if (BASE_PINNED_STOCKS.some(stock => stock.address.toLowerCase() === value)) return 8;
  throw new Error("AGENTIC_TOKEN_UNPINNED");
}
export function baseLaneFactor(token: string | null): bigint {
  return 10n ** BigInt(18 - baseTokenDecimals(token));
}
export function baseToLane(token: string | null, raw: bigint): bigint {
  return raw * baseLaneFactor(token);
}
/** CORE-SPEC 5.2, 5.4: `raw = lane / factor` only on the grid; an off-grid or negative amount is refused, never rounded, at the boundary. */
export function baseToRaw(token: string | null, lane: bigint): bigint {
  const factor = baseLaneFactor(token);
  if (lane < 0n || lane % factor !== 0n) throw new Error("AGENTIC_AMOUNT_UNREPRESENTABLE");
  return lane / factor;
}
/**
 * CORE-SPEC 5.4: `S = min(settings slippage, MAX_SLIPPAGE_BPS)`, the same S for the quote and the swap. Bankr refuses
 * below 10 bps (`api.yaml:5126`); headroom is never raised to fit Bankr, so such an S refuses.
 */
export function bankrSlippageBps(settingsBps: number, maxSlippageBps: number): number {
  const s = Math.min(settingsBps, maxSlippageBps);
  if (!Number.isSafeInteger(s) || s < 10) throw new Error("AGENTIC_QUOTE_NO_HEADROOM");
  return s;
}
/**
 * CORE-SPEC 9.1, 5.4 E4 [D22]: the margin subtracted from the first quote's headroom when the second quote's slippage is
 * chosen. D22 sets it to 5 bps; the one definition the executor, the gate preview and the tests read. Typed `number` so
 * a test can select its pinned expectations by value.
 */
export const BANKR_REQUOTE_MARGIN_BPS: number = 5;
/**
 * CORE-SPEC 5.4 E2 to E4 (audit P01): what the first executor quote decides, all integer arithmetic on raw amounts of the
 * order's output token T. `outRaw` and `minRaw` are the quote's validated `to.amount` and returned minimum, `minOutWei` the
 * decision floor M (lane), `factor` T's lane factor, `slippageBps` S. E2: the quoted output itself below M seals. E3: the
 * returned minimum covers M, send at S. E4: `h = floor((outRaw - Mraw) x 10,000 / outRaw)` with `Mraw = ceil(M / factor)`;
 * `h < 10` seals; otherwise the candidate `s2 = min(S, max(10, h - margin))`, and `s2 = S` seals (it would repeat the
 * quote). The candidate only chooses the second quote's slippage: E6 alone accepts that quote, on its returned minimum.
 */
export function bankrRequoteCandidate(input: { outRaw: bigint; minRaw: bigint; minOutWei: bigint; factor: bigint; slippageBps: number; marginBps: number }):
  { kind: "send" } | { kind: "requote"; slippageBps: number } | { kind: "seal"; code: "AGENTIC_QUOTE_BELOW_MIN" | "AGENTIC_QUOTE_NO_HEADROOM" } {
  const { outRaw, minRaw, minOutWei, factor, slippageBps, marginBps } = input;
  if (!Number.isSafeInteger(marginBps) || marginBps < 0) throw new Error("BANKR_REQUOTE_MARGIN_INVALID");
  if (outRaw * factor < minOutWei) return { kind: "seal", code: "AGENTIC_QUOTE_BELOW_MIN" };
  if (minRaw * factor >= minOutWei) return { kind: "send" };
  const h = Number((outRaw - (minOutWei + factor - 1n) / factor) * 10_000n / outRaw);
  if (h < 10) return { kind: "seal", code: "AGENTIC_QUOTE_NO_HEADROOM" };
  const s2 = Math.min(slippageBps, Math.max(10, h - marginBps));
  return s2 === slippageBps ? { kind: "seal", code: "AGENTIC_QUOTE_BELOW_MIN" } : { kind: "requote", slippageBps: s2 };
}

/**
 * CORE-SPEC 9.4: in Base mode each of these must be ABSENT. Absence is the one encoding every parser reads as off
 * (billing rejects `false`, `FEE_BPS` alone fails the treasury pair check), so a present value refuses boot whatever it says.
 */
export const BASE_ABSENT_VARIABLES = ["HIRE_ENABLED", "PASSKEY_ENABLED", "LP_ENABLED", "GRID_ENABLED", "DCA_ENABLED", "PORTFOLIO_ENABLED",
  "VENUS_ENABLED", "LENDING_ENABLED", "QUANT_ENABLED", "QUANT_REBALANCING_ENABLED", "BILLING_ENABLED", "DEMO_ENABLED", "EXECUTE_RAW_ENABLED",
  "AGENTIC_RFQ_STOCKS_ENABLED", "AGENTIC_MEME_STOCKS_ENABLED", "AGENTIC_EARN_ENABLED", "AGENTIC_MEME_DECISION_LOG_PUBLIC",
  "FEE_BPS", "FEE_TREASURY_ADDRESS", "RUNTIME_ASSERTION_ISSUER", "RUNTIME_ASSERTION_PUBLIC_KEYS_JSON", "RUNTIME_ASSERTION_PRIVATE_KEY",
  "AGENTIC_BAW_CLI"] as const;

export function assertBaseAgenticOnly(env: NodeJS.ProcessEnv): void {
  for (const name of BASE_ABSENT_VARIABLES) if (env[name] !== undefined) throw new Error(`BASE_AGENTIC_ONLY-${name}`);
}

export type BaseAgenticConfig = {
  readonly mode: "base-agentic";
  /** Exactly three distinct https URLs: two receipt RPCs, then the logs RPC (9.2, 6.1). */
  readonly rpcUrls: readonly string[];
  /** One to four exact https origins of the web app; the `/agentic/*` POST origin check (9.2). */
  readonly origins: readonly string[];
  /** The gate tool's confinement and the Phase 1 admission list (9.2, 4.3), lowercased as the gate tool compares them. */
  readonly gateWallets: ReadonlySet<Address>;
};

/** A closed code naming the variable (never its value), in the form the gate tool prints (`scripts/agentic-gate.ts` main). */
function invalid(name: string): Error {
  return new Error(`BASE_AGENTIC_CONFIG-${name}`);
}

function list(value: string | undefined): string[] {
  return value === undefined ? [] : value.split(",").map(item => item.trim());
}

function httpsUrl(value: string): URL | null {
  try { const url = new URL(value); return url.protocol === "https:" ? url : null; } catch { return null; }
}

/**
 * CORE-SPEC 9.3. Base mode is selected by `AGENTIC_BASE_RPC_URLS`, a variable the BSC plane never reads: absent, this
 * returns null and the executable keeps its original composition and throws; present (even empty), the guard of 9.4 and
 * every check of 9.2 run and any failure refuses boot. Each executable calls this first.
 */
export function baseAgenticRpcUrls(value: string | undefined): readonly string[] {
  const urls = list(value);
  if (urls.length !== 3 || new Set(urls).size !== 3 || urls.some(url => httpsUrl(url) === null)) throw invalid("AGENTIC_BASE_RPC_URLS");
  return urls;
}

export function resolveBaseAgenticConfig(env: NodeJS.ProcessEnv): BaseAgenticConfig | null {
  if (env["AGENTIC_BASE_RPC_URLS"] === undefined) return null;
  assertBaseAgenticOnly(env);
  if (env["AGENTIC_WALLET_ENABLED"] !== "true") throw invalid("AGENTIC_WALLET_ENABLED");
  if (env["TRADE_AGENT_ENABLED"]?.trim() !== "true") throw invalid("TRADE_AGENT_ENABLED");
  if (env["EXECUTION_NETWORK"]?.trim() !== "mainnet") throw invalid("EXECUTION_NETWORK");
  const rpcUrls = baseAgenticRpcUrls(env["AGENTIC_BASE_RPC_URLS"]);
  const origins = list(env["AGENTIC_ORIGINS"]);
  if (origins.length < 1 || origins.length > 4 || origins.some(origin => httpsUrl(origin)?.origin !== origin)) throw invalid("AGENTIC_ORIGINS");
  const wallets = list(env["AGENTIC_GATE_WALLETS"]);
  const checksummed = (value: string): boolean => { try { return getAddress(value) === value; } catch { return false; } };
  if (wallets.length === 0 || !wallets.every(checksummed)) throw invalid("AGENTIC_GATE_WALLETS");
  return { mode: "base-agentic", rpcUrls, origins, gateWallets: new Set(wallets.map(wallet => wallet.toLowerCase() as Address)) };
}

/** CORE-SPEC 9.3: what a Base executable hands on in place of the trade readiness. Constant, never ready, and it makes no request. */
export const BASE_TRADE_READINESS: TradeReadiness = { ready: false, allowlistAvailable: false, bstocksAddresses: new Set<string>(), stop() { /* nothing runs */ } };
/**
 * Phase 2 spec (SCHEDULE-SPEC) 3.1 item 1: the readiness the Base trade worker and the gate tool's cycle hand the shared worker
 * (through `createAgenticWorkerDeps`), so `runTradeWorkerOnce` reaches the Schedule lane. Constant, makes no request; every
 * other caller of core 9.3 (the API) keeps `BASE_TRADE_READINESS`. `allowlistAvailable` gates only the mid-cap model.
 */
export const BASE_WORKER_READINESS: TradeReadiness = { ready: true, allowlistAvailable: false, bstocksAddresses: new Set<string>(), stop() { /* nothing runs */ } };
/**
 * Phase 2 spec 3.1 item 2: the data plane of the Base worker deps. Base has none; the four required reads reject and no
 * optional read exists, so every `?.` caller sees its own "unavailable" case. No Base path calls it (the `compose` test spies).
 */
const noDataPlane = async (): Promise<never> => { throw new Error("AGENTIC_BASE_NO_DATA_PLANE"); };
export const BASE_NO_DATA_PLANE: TradeDataPlaneReads = { security: noDataPlane, universe: noDataPlane, tokensBatch: noDataPlane, eligibilityBatch: noDataPlane };
/**
 * CORE-SPEC 5.4, 14.2 (moved from the gate tool by the Phase 2 spec 3.1 item 4): the executor's trade configuration on Base.
 * `MAX_SLIPPAGE_BPS` is the BSC default (9.2 names no variable for it); no fee.
 */
export const BASE_TRADE_CONFIG = { venues: {}, feeBps: 0, maxSlippageBps: DEFAULT_MAX_SLIPPAGE_BPS } as unknown as TradeRuntimeConfig;

/** CORE-SPEC 9.5: the fresh-database marker. One row, `('base', 8453)`. */
export const BASE_PLANE_MARKER_DDL = `create table if not exists base_plane_marker (id text primary key check (id = 'base'),
  chain_id integer not null check (chain_id = 8453), created_at bigint not null);`;

/** CORE-SPEC 9.3: the session-level advisory lock key of the marker and of the first schema install, constant for Base. */
export const BASE_DATABASE_LOCK = 84531;

/** CORE-SPEC 9.3: a database holding any of these without the marker is not fresh, rows or no rows. */
const BASE_PLANE_TABLES = ["agents", "agentic_wallets", "agentic_orders", "agentic_gate_runs", "execution_journal", "trade_intents", "trade_positions"] as const;

type PgClient = {
  connect(): Promise<unknown>;
  query(text: string, params?: readonly unknown[]): Promise<{ readonly rows: readonly Record<string, unknown>[] }>;
  end(): Promise<void>;
};
type PgClientModule = { readonly default: { readonly Client: new (config: { connectionString: string }) => PgClient } };

/**
 * CORE-SPEC 9.3. Called before any store is constructed: takes `pg_advisory_lock(84531)` on one dedicated connection (a
 * session lock on a pool could be released from another connection) and, in one transaction, refuses a database marked for
 * another chain (`BASE_DATABASE_FOREIGN`) or an unmarked one that already holds a plane table (`BASE_DATABASE_NOT_FRESH`),
 * else marks it. The lock stays held until `finish()`, which the executable calls once every store's schema install has
 * succeeded and before it publishes readiness; `finish()` then refuses a database with any agent outside the Agentic
 * custody (`BASE_DATABASE_FOREIGN_AGENT`, defense in depth) and releases the lock. A boot that fails between the two
 * calls `abandon()`, which ends the session (and so the lock) without the check, so a refused process never holds it.
 */
export async function lockBaseDatabase(connectionString: string): Promise<{ finish(): Promise<void>; abandon(): Promise<void> }> {
  const specifier = "pg";
  const mod = (await import(specifier)) as unknown as PgClientModule;
  const client = new mod.default.Client({ connectionString });
  await client.connect();
  try {
    await client.query(`select pg_advisory_lock(${BASE_DATABASE_LOCK})`);
    await client.query("begin");
    try {
      await client.query(BASE_PLANE_MARKER_DDL);
      const marker = await client.query("select chain_id from base_plane_marker where id = 'base'");
      if (marker.rows.length > 0) {
        if (Number(marker.rows[0]!["chain_id"]) !== BASE_CHAIN_ID) throw new Error("BASE_DATABASE_FOREIGN");
      } else {
        const found = await client.query(`select ${BASE_PLANE_TABLES.map((_, i) => `to_regclass($${i + 1}) is not null as t${i}`).join(", ")}`, [...BASE_PLANE_TABLES]);
        if (Object.values(found.rows[0] ?? {}).some(value => value === true)) throw new Error("BASE_DATABASE_NOT_FRESH");
        await client.query("insert into base_plane_marker (id, chain_id, created_at) values ('base', $1, $2)", [BASE_CHAIN_ID, Date.now()]);
      }
      await client.query("commit");
    } catch (error) { await client.query("rollback"); throw error; }
  } catch (error) { await client.end(); throw error; }
  return { async finish() {
    try {
      const foreign = await client.query("select count(*)::int as n from agents where custody_model <> 'binance-agentic'");
      if (Number(foreign.rows[0]?.["n"] ?? 0) !== 0) throw new Error("BASE_DATABASE_FOREIGN_AGENT");
      await client.query(`select pg_advisory_unlock(${BASE_DATABASE_LOCK})`);
    } finally { await client.end(); }
  }, async abandon() { await client.end(); } };
}
