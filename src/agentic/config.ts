import { isAbsolute } from "node:path";
import type { BaseAgenticConfig } from "./base.js";

export type AgenticConfig = { enabled: false } | { enabled: true; cli: string; rpcUrls: readonly string[]; dca: boolean; rfq: boolean; meme: boolean; earn: boolean };

/** AGENTIC_DCA_ENABLED: exactly "true" enables, empty or "false" is off, anything else refuses boot (AGENTIC-DCA-SPEC 3.15). The lane re-reads it each cycle through this helper, so a gate process and a worker answer from their own environment. */
export function agenticDcaEnabled(env: NodeJS.ProcessEnv): boolean {
  const flag = env["AGENTIC_DCA_ENABLED"];
  if (flag === undefined || flag === "" || flag === "false") return false;
  if (flag !== "true") throw new Error("AGENTIC_DCA_ENABLED must be true or false.");
  return true;
}

/** AGENTIC_RFQ_STOCKS_ENABLED (AGENTIC-RFQ-STOCKS-SPEC 4.1): exactly "true" enables, empty or "false" is off, anything else refuses boot. Read by execution-api (the hire pin variant), the trade-worker (RFQ entries) and the gate tool, each from its own environment. */
export function agenticRfqEnabled(env: NodeJS.ProcessEnv): boolean {
  const flag = env["AGENTIC_RFQ_STOCKS_ENABLED"];
  if (flag === undefined || flag === "" || flag === "false") return false;
  if (flag !== "true") throw new Error("AGENTIC_RFQ_STOCKS_ENABLED must be true or false.");
  return true;
}

/** AGENTIC_MEME_STOCKS_ENABLED (AGENTIC-MEME-STOCKS-SPEC 9.5): exactly "true" enables, empty or "false" is off, anything else refuses boot. Read by execution-api (paper hires) and the trade-worker (paper entries; exits and close-out run regardless). */
export function agenticMemeEnabled(env: NodeJS.ProcessEnv): boolean {
  const flag = env["AGENTIC_MEME_STOCKS_ENABLED"];
  if (flag === undefined || flag === "" || flag === "false") return false;
  if (flag !== "true") throw new Error("AGENTIC_MEME_STOCKS_ENABLED must be true or false.");
  return true;
}

/** AGENTIC_MEME_DECISION_LOG_PUBLIC (local debug, operator hotfix 2026-10-06): exactly "true" adds the paper meme hire's decision log to its public view; anything else is off and never refuses boot. Off in production until the operator rules. */
export function agenticMemeDecisionLogPublic(env: NodeJS.ProcessEnv): boolean {
  return env["AGENTIC_MEME_DECISION_LOG_PUBLIC"] === "true";
}

/** AGENTIC_EARN_ENABLED (AGENTIC-EARN-SPEC 3.1): exactly "true" enables, empty or "false" is off, anything else refuses boot. Read by execution-api (earn hire bodies), the trade-worker (deposits; redeems and the sign-out guard run regardless) and the gate tool. */
export function agenticEarnEnabled(env: NodeJS.ProcessEnv): boolean {
  const flag = env["AGENTIC_EARN_ENABLED"];
  if (flag === undefined || flag === "" || flag === "false") return false;
  if (flag !== "true") throw new Error("AGENTIC_EARN_ENABLED must be true or false.");
  return true;
}

/** AGENTIC_AI_ENABLED (AI-TRADE-SPEC 10.3): exactly "true" enables, empty or "false" is off, anything else refuses boot. Read on Base only, by execution-api (AI hires), the trade-worker and the gate tool (AI entries; exits, projection and term end run regardless). */
export function agenticAiEnabled(env: NodeJS.ProcessEnv): boolean {
  const flag = env["AGENTIC_AI_ENABLED"];
  if (flag === undefined || flag === "" || flag === "false") return false;
  if (flag !== "true") throw new Error("AGENTIC_AI_ENABLED must be true or false.");
  return true;
}

/** AGENTIC_PORTFOLIO_ENABLED (PORTFOLIO-SPEC 9.4): exactly "true" enables, empty or "false" is off, anything else refuses boot. Read on Base only, by execution-api (portfolio hires), the trade-worker and the gate tool (valuation and legs; settling, the term end and the owner door run regardless). */
export function agenticPortfolioEnabled(env: NodeJS.ProcessEnv): boolean {
  const flag = env["AGENTIC_PORTFOLIO_ENABLED"];
  if (flag === undefined || flag === "" || flag === "false") return false;
  if (flag !== "true") throw new Error("AGENTIC_PORTFOLIO_ENABLED must be true or false.");
  return true;
}

/** AGENTIC_AI_CMC_ENABLED (AI-TRADE-SPEC 10.3, 19): the paid half's switch, not built in the trading half, so any value but empty or "false" refuses boot. */
function assertAiCmcUnbuilt(env: NodeJS.ProcessEnv): void {
  const flag = env["AGENTIC_AI_CMC_ENABLED"];
  if (flag !== undefined && flag !== "" && flag !== "false") throw new Error("AGENTIC_AI_CMC_UNBUILT");
}

/**
 * AGENTIC_GRID_ENABLED (GRID-SPEC 4.5): exactly "true" enables, empty or "false" is off, anything else refuses boot. Read on Base only,
 * by execution-api (grid hires) and the trade-worker (arm and shift); recovery, resolution, the close and the ending run regardless.
 */
export function agenticGridEnabled(env: NodeJS.ProcessEnv): boolean {
  const flag = env["AGENTIC_GRID_ENABLED"];
  if (flag === undefined || flag === "" || flag === "false") return false;
  if (flag !== "true") throw new Error("AGENTIC_GRID_ENABLED must be true or false.");
  return true;
}

/** CORE-SPEC 9.3: the flags of the Base configuration. The CLI path leaves the config: no Binance CLI exists on Base. */
export type BaseAgenticFlags = { enabled: true; rpcUrls: readonly string[]; dca: boolean; rfq: boolean; meme: boolean; earn: boolean; ai: boolean; portfolio: boolean; grid: boolean; lp: boolean; lending: boolean };

export function resolveAgenticConfig(env: NodeJS.ProcessEnv, input: {
  hireEnabled: boolean; tradeAgentEnabled: boolean; rpcUrls: readonly string[];
}): AgenticConfig;
export function resolveAgenticConfig(env: NodeJS.ProcessEnv, input: {
  hireEnabled: boolean; tradeAgentEnabled: boolean; rpcUrls: readonly string[]; base: BaseAgenticConfig;
}): BaseAgenticFlags | { enabled: false };
export function resolveAgenticConfig(env: NodeJS.ProcessEnv, input: {
  hireEnabled: boolean; tradeAgentEnabled: boolean; rpcUrls: readonly string[]; base?: BaseAgenticConfig;
}): AgenticConfig | BaseAgenticFlags {
  const flag = env["AGENTIC_WALLET_ENABLED"];
  const dca = agenticDcaEnabled(env);
  const rfq = agenticRfqEnabled(env);
  const meme = agenticMemeEnabled(env);
  const earn = agenticEarnEnabled(env);
  // AI-TRADE-SPEC 10.3: the two AI flags are Base variables; the BSC configuration does not read them (P1).
  const ai = input.base !== undefined && agenticAiEnabled(env);
  if (input.base !== undefined) assertAiCmcUnbuilt(env);
  // PORTFOLIO-SPEC 9.4: a Base variable too; the BSC configuration does not read it (PB1, it reads PORTFOLIO_ENABLED as before).
  const portfolio = input.base !== undefined && agenticPortfolioEnabled(env);
  // GRID-SPEC 4.5: a Base variable; the BSC configuration does not read it.
  const grid = input.base !== undefined && agenticGridEnabled(env);
  const lpFlag = input.base === undefined ? undefined : env["AGENTIC_LP_ENABLED"];
  if (lpFlag && lpFlag !== "true" && lpFlag !== "false") throw new Error("AGENTIC_LP_ENABLED must be true or false.");
  const lp = lpFlag === "true";
  const lendingFlag = input.base === undefined ? undefined : env["AGENTIC_LENDING_ENABLED"];
  if (lendingFlag && lendingFlag !== "true" && lendingFlag !== "false") throw new Error("AGENTIC_LENDING_ENABLED must be true or false.");
  const lending = lendingFlag === "true";
  if (flag === undefined || flag === "" || flag === "false") {
    if (dca) throw new Error("AGENTIC_DCA_ENABLED requires AGENTIC_WALLET_ENABLED=true.");
    if (rfq) throw new Error("AGENTIC_RFQ_STOCKS_ENABLED requires AGENTIC_WALLET_ENABLED=true.");
    if (meme) throw new Error("AGENTIC_MEME_STOCKS_ENABLED requires AGENTIC_WALLET_ENABLED=true.");
    if (earn) throw new Error("AGENTIC_EARN_ENABLED requires AGENTIC_WALLET_ENABLED=true.");
    if (lp) throw new Error("AGENTIC_LP_ENABLED requires AGENTIC_WALLET_ENABLED=true.");
    if (lending) throw new Error("AGENTIC_LENDING_ENABLED requires AGENTIC_WALLET_ENABLED=true.");
    return { enabled: false };
  }
  if (flag !== "true") throw new Error("AGENTIC_WALLET_ENABLED must be true or false.");
  const cli = env["AGENTIC_BAW_CLI"] ?? "";
  // CORE-SPEC 9.3: with the Base configuration the requirements are the trade stores, the database, the master key and the
  // validated Base config (3 RPC URLs, origins, gate wallets) in place of HIRE_ENABLED, the 3 LP RPC URLs and the CLI path.
  const base = input.base;
  if (base === undefined ? !input.hireEnabled || !input.tradeAgentEnabled || !env["DATABASE_URL"] || !env["EXECUTION_MASTER_KEY"]
    || input.rpcUrls.length < 3 || !isAbsolute(cli)
    : !input.tradeAgentEnabled || !env["DATABASE_URL"] || !env["EXECUTION_MASTER_KEY"] || base.rpcUrls.length !== 3
      || base.origins.length === 0 || base.gateWallets.size === 0) throw new Error("AGENTIC_BOOT_REQUIREMENTS");
  // The first check of every live gate: a process whose line says dca=false must not be used for a DCA step (AGENTIC-DCA-SPEC R23.1).
  // The rfq token is printed only when on: the line of an RFQ-off process stays byte-for-byte what test/agentic.dca.store.test.ts pins.
  // The meme token likewise, after the rfq token (AGENTIC-MEME-STOCKS-SPEC 9.5).
  // The earn token likewise, last (AGENTIC-EARN-SPEC 3.1).
  console.log(`agentic-flags wallet=true dca=${dca}${rfq ? " rfq=true" : ""}${meme ? " meme=true" : ""}${earn ? " earn=true" : ""}`);
  // AI-TRADE-SPEC 10.3: the two AI flags beside it, on Base; the line above keeps its bytes (the Phase 3 runbook reads it back). The CMC switch is off in the trading half.
  if (base !== undefined) console.log(`agentic-ai-flags ai=${ai} cmc=false`);
  // PORTFOLIO-SPEC 9.4: the portfolio flag on its own line beside them, so the bytes of both lines above stay (the Phase 3 and 4 runbooks read them).
  if (base !== undefined) console.log(`agentic-portfolio-flags portfolio=${portfolio}`);
  // GRID-SPEC 4.5: the grid flag on its own line, last, so the bytes of the three lines above stay (the earlier runbooks read them).
  if (base !== undefined) console.log(`agentic-grid-flags grid=${grid}`);
  if (lending) console.log("agentic-lending-flags lending=true");
  return base === undefined ? { enabled: true, cli, rpcUrls: input.rpcUrls, dca, rfq, meme, earn } : { enabled: true, rpcUrls: base.rpcUrls, dca, rfq, meme, earn, ai, portfolio, grid, lp, lending };
}
