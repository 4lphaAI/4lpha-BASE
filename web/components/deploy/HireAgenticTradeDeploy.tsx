"use client";
/* Deploy pop-up for TradFi AI Trade, laid out after the Claude Design export
   (ui_kits/marketplace AgenticDeployModal): 1 term + term end,
   2 connect Bankr, 3 fund USDC, 4 Bankr checks + deploy. Every step drives the
   real Agentic routes; the design only sets the layout. */
import * as React from "react";
import { useConnectModal } from "@rainbow-me/rainbowkit";
import { formatUnits } from "viem";
import { useAccount, useSwitchChain } from "wagmi";
import { Button, Icon } from "@/design-system";
import { isTradeGridSettings, type TradeSettings } from "@/lib/trade";
import { BASE_GRID_STOCKS, GRID_HIRE_MIN_ETH_WEI } from "@/lib/agenticGrid";
import { lpPriceText } from "@/lib/agenticLp";
import { LENDING_ACK, lendingAddress, lendingGasMinimumWei, lendingUint, type LendingPreview } from "@/lib/agenticLending";
import { AGENTIC_DCA_COPY, AGENTIC_EARN_COPY, AGENTIC_EARN_PRODUCTS, AGENTIC_MEME_COPY, agenticEarnEnabled, agenticEarnEstimate, agenticEarnOffered, agenticMemeEnabled, agenticMemeSettings, agenticAiSaleUsd, agenticDcaResting, agenticDcaSaleUsd, agenticGate, agenticHireSettings, agenticRequest, agenticScheduleCounts, agenticUiString, AgenticRequestError, rememberAgenticWallet, type AgenticGateRow, type AgenticPairing } from "@/lib/agentic";
import { BankrKeyConnect, type BankrConnected } from "@/components/agentic/BankrKeyConnect";
import { BaseFundsModal } from "@/components/BaseFundsModal";
import { BASE_CHAIN_ID } from "@/lib/baseStocks";
import { DeployProgressChip, LinearProgress } from "./DeployRunModal";
import { EarnDisclosure } from "./EarnDisclosure";
import { BaseLendingPlacement, readLendingPlacement } from "./BaseLendingPlacement";
import { readLendingPreview } from "./BaseLendingGuardedAccount";

// Binance gold, as the Agentic Wallet badge on the Deploy tiles. The CSS variable this used was never defined, so the selected tile drew no radio dot and no border.
// AI-TRADE-SPEC 11.1: an AI hire's tile takes its own colour instead; every other hire keeps the gold (audit A12).
// CORE-SPEC 12.2 [D5]: the Bankr Wallet steps.
const STEP_TITLES = ["Bankr Wallet term", "Connect Bankr", "Fund the Bankr Wallet", "Bankr checks"] as const;
const STATE_COLOR: Readonly<Record<string, string>> = { PASS: "var(--profit)", FAIL: "var(--loss)", WARN: "var(--warn)" };
// CORE-SPEC 4.4: the Base gate rows.
const GATE_LABELS: Readonly<Record<string, string>> = {
  status: "Connected", "wallet-api": "Wallet API answers a quote", "agent-api": "Agent API off", "daily-limit": "Daily and per-transaction limits",
  usdt: "USDC balance", sizing: "Capital covers position sizes",
  "schedule-first-buy": "First buy falls inside the term", "schedule-end-date": "End date is in the future",
  // GRID-INTERFACE 3: the grid hire's rows; the fix under each is the plane's text.
  "grid-pool": "Pool checks for this stock", eth: "ETH for gas", "contract-calls": "Arbitrary contract calls",
};
/** GRID-SPEC 0, 11 (rulings G1, GD6 and the stop model of 2026-11-28): what a grid hire does at its end, on Remove and on a revoked key. */
export const GRID_TERM_LINES = [
  "At the end of the term the agent closes both grid positions and leaves the USDC and the stock in your Bankr Wallet.",
  "Remove at My agents closes both positions first, then ends the agent.",
  "If you revoke the key at bankr.bot while positions are open, 4lpha can no longer close them: they stay in the pool and you withdraw them yourself.",
] as const;
/** GRID-SPEC 0 (G2), 4.4: the gas the grid's own contract calls pay, asked for at funding; the funding readiness still counts USDC only. */
export const GRID_FUNDING_ETH_LINE = "Also send about 0.0005 ETH on Base to this address: the wallet pays the gas of its grid positions itself.";
const LP_TERM_LINES = [
  "At the end of the term or on Remove, the agent withdraws the LP position and leaves both assets in your Bankr Wallet.",
  "If you revoke the key at bankr.bot before the position is closed, you may need to withdraw it yourself.",
] as const;
/** Audit L8: the owner's confirmation of that send, which the funding step requires while the plane's facts carry no ETH balance (addendum A3). */
export const GRID_FUNDING_ETH_CONFIRM = "I sent at least 0.0001 ETH (about 0.0005 ETH) on Base to this address. 4lpha checks it again before the agent starts.";
const PORTFOLIO_INTERVALS: Readonly<Record<number, string>> = { 14400: "4 h", 28800: "8 h", 43200: "12 h", 86400: "day" };
const mono: React.CSSProperties = { font: "var(--weight-regular) var(--text-xs)/1.4 var(--font-mono)", color: "var(--text-subtle)" };
const body: React.CSSProperties = { font: "var(--weight-regular) var(--text-sm)/1.55 var(--font-sans)", color: "var(--text-muted)", margin: 0, textWrap: "pretty" };
const label: React.CSSProperties = { font: "var(--weight-medium) var(--text-sm)/1 var(--font-sans)", color: "var(--ink-1)" };
const sunken: React.CSSProperties = { border: "1px solid var(--line-1)", borderRadius: "var(--radius-sm)", background: "var(--surface-sunken)" };
const outlineBtn = (color: string): React.CSSProperties => ({ cursor: "pointer", flex: 1, padding: "12px 16px", borderRadius: "var(--radius-sm)", background: "transparent", border: "1px solid " + color, color, font: "var(--weight-medium) var(--text-sm)/1 var(--font-sans)" });
const solidBtn = (color: string, disabled: boolean): React.CSSProperties => ({ ...outlineBtn(color), background: color, color: "var(--surface-card)", opacity: disabled ? 0.4 : 1, cursor: disabled ? "not-allowed" : "pointer" });

function Dot({ color, size = 7 }: { color: string; size?: number }) {
  return <i style={{ width: size, height: size, borderRadius: 999, flex: "0 0 auto", background: color }} />;
}

function Radio({ on, color }: { on: boolean; color?: string | undefined }) {
  return <span style={{ width: 14, height: 14, borderRadius: 999, border: "1px solid " + (on ? color ?? "var(--ink-1)" : "var(--line-3)"), display: "grid", placeItems: "center", flex: "0 0 auto" }}>
    {on ? <Dot color={color ?? "var(--ink-1)"} /> : null}</span>;
}

function OptionCard({ on, onClick, title }: { on: boolean; onClick(): void; title: string }) {
  return <button type="button" onClick={onClick} aria-pressed={on}
    style={{ textAlign: "left", cursor: "pointer", display: "flex", gap: 10, alignItems: "center", padding: "12px 14px", borderRadius: "var(--radius-sm)",
      background: on ? "var(--raised-3)" : "var(--surface-sunken)", border: "1px solid " + (on ? "var(--line-3)" : "var(--line-1)") }}>
    <Radio on={on} /><span style={label}>{title}</span>
  </button>;
}

function ChoiceTile({ on, onClick, color, note, children }: { on: boolean; onClick(): void; color?: string; note: string; children: React.ReactNode }) {
  return <button type="button" onClick={onClick} aria-pressed={on}
    style={{ textAlign: "left", cursor: "pointer", display: "grid", alignContent: "start", gap: 12, padding: 14, minHeight: 112, borderRadius: "var(--radius-sm)",
      background: on ? "var(--raised-3)" : "var(--surface-sunken)", border: "1px solid " + (on ? color ?? "var(--line-3)" : "var(--line-1)") }}>
    <Radio on={on} color={color} />
    <span style={{ display: "flex", alignItems: "center", gap: 8, minHeight: 26 }}>{children}</span>
    <span style={{ font: "var(--weight-medium) var(--text-xs)/1.45 var(--font-sans)", color: "var(--text-subtle)" }}>{note}</span>
  </button>;
}

function Spinner() {
  return <span className="fl-aw-spin" aria-hidden="true" style={{ width: 13, height: 13, borderRadius: 999, border: "1.5px solid var(--line-2)", borderTopColor: "var(--warn)", display: "inline-block", flex: "0 0 auto", animation: "flAwSpin 0.9s linear infinite" }} />;
}

function FundRow({ asset, have, need, first, exact = false, confirmed = false }: { asset: "USDC" | "ETH"; have: bigint | null; need: bigint; first: boolean; exact?: boolean; confirmed?: boolean }) {
  const ok = have !== null && have >= need;
  const ready = ok || confirmed;
  const display = (amount: bigint) => exact ? formatUnits(amount, 18) : agenticUiString(amount);
  return <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) auto", gap: 12, alignItems: "center", padding: "12px 14px", borderTop: first ? "none" : "1px solid var(--line-1)" }}>
    <span style={{ display: "grid", gap: 5 }}>
      <span style={{ display: "flex", alignItems: "center", gap: 8 }}><Dot color={ready ? "var(--profit)" : "var(--loss)"} /><span style={label}>{asset}</span></span>
      <span style={mono}>Balance: <b style={{ color: "var(--ink-1)" }}>{have === null ? "unavailable" : `${display(have)} ${asset}`}</b> · need <b style={{ color: "var(--ink-1)" }}>{display(need)} {asset}</b></span>
    </span>
    {ready ? <span style={{ display: "flex", alignItems: "center", gap: 6, ...mono, color: "var(--profit)" }}><Icon name="success" size={13} />{ok ? "FUNDED" : "CONFIRMED"}</span>
      : <span style={{ display: "flex", alignItems: "center", gap: 7, ...mono, color: "var(--warn)" }}><Spinner />WAITING</span>}
  </div>;
}

function GateList({ rows, ariaLabel }: { rows: readonly { code: string; state: string; fix: string }[]; ariaLabel: string }) {
  const tone = (state: string) => STATE_COLOR[state] ?? "var(--text-subtle)";
  return <ul aria-label={ariaLabel} style={{ ...sunken, listStyle: "none", margin: 0, padding: 0 }}>
    {rows.map((row, i) => <li key={row.code} style={{ display: "grid", gridTemplateColumns: "56px minmax(0,1fr)", gap: 12, padding: "10px 14px", borderTop: i ? "1px solid var(--line-1)" : "none", alignItems: "start" }}>
      <span style={{ display: "flex", alignItems: "center", gap: 6, font: "var(--weight-medium) var(--text-xs)/18px var(--font-mono)", color: tone(row.state) }}><Dot color={tone(row.state)} />{row.state}</span>
      <span style={{ display: "grid", gap: 4, minWidth: 0 }}>
        <span style={{ display: "flex", gap: 10, alignItems: "baseline", flexWrap: "wrap" }}><span style={label}>{GATE_LABELS[row.code] ?? row.code}</span><span style={mono}>{row.code}</span></span>
        {row.state === "PASS" ? null : <span style={{ ...body, fontSize: "var(--text-xs)", overflowWrap: "anywhere" }}>{row.fix}</span>}
      </span>
    </li>)}
  </ul>;
}

/** CORE-SPEC 12.2 [D8]: the extension-wallet USDC send on Base; `amount` is the lane deficit, which BaseFundsModal converts to raw USDC. */
function ConnectFundingWallet() {
  const { openConnectModal } = useConnectModal();
  return <Button variant="secondary" size="sm" disabled={!openConnectModal} onClick={openConnectModal}>Connect wallet</Button>;
}

function AgenticFunding({ wallet, amount, close, onSent }: { wallet: string; amount: bigint; close(): void; onSent(): void }) {
  const { address, chainId } = useAccount();
  const { switchChain } = useSwitchChain();
  if (address === undefined || chainId !== BASE_CHAIN_ID) return <div role="alert" style={{ ...sunken, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", padding: "10px 12px" }}>
    <span style={{ ...body, color: "var(--ink-1)" }}>Connect an extension wallet on Base to send.</span>
    {address === undefined ? <ConnectFundingWallet /> : <Button variant="secondary" size="sm" onClick={() => switchChain({ chainId: BASE_CHAIN_ID })}>Switch to Base</Button>}
    <Button variant="ghost" size="sm" onClick={close}>Close funding</Button></div>;
  return <BaseFundsModal open onClose={close} initialTab="deposit" connectedAddress={address}
    wallet={{ address: wallet, custodyModel: "self-eoa", depositable: true, source: "declared", availableUsdMicros: null, deployedUsdMicros: null, deployedReason: "declared" }}
    fixedDepositAsset="USDC" fixedDepositLane={amount}
    onDepositSubmitted={() => { onSent(); close(); }} />;
}

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

export function AgenticDeployModal({ settings, lendingPreview, go, blockedReason, onClose, label: agentLabel = "Trading Agent", color = "var(--cat-yield)", portfolioSymbols }: {
  settings: TradeSettings; go(route: string): void; blockedReason?: string | null; onClose(): void;
  lendingPreview?: LendingPreview | null;
  /** Smart Portfolio: the basket's tickers in the signed row order, for the review line. */ portfolioSymbols?: readonly string[] | undefined;
  label?: string; color?: string;
}) {
  const [step, setStep] = React.useState(1);
  const [hidden, setHidden] = React.useState(false);
  const [term, setTerm] = React.useState<7 | 30>(7);
  // A Schedule buy never sells: it keeps its holdings at term end, so there is no choice to make.
  const schedule = settings.tradeMode === "schedule";
  // A portfolio holds a basket and keeps it at term end too. PORTFOLIO-SPEC 9.1, 11.1 (P5-D4): on Base it pays no keep-alive budget.
  const portfolio = settings.tradeMode === "portfolio";
  // Agentic Auto DCA never sells either: its orders are cancelled at term end and the holdings stay.
  const dca = settings.tradeMode === "dca";
  // GRID-SPEC 4.1, 4.2: a grid hire is fixed to keep (G1: its term end closes the positions and sells nothing); it is never AI Trade.
  const grid = isTradeGridSettings(settings);
  const lp = settings.tradeMode === "lp";
  const lending = settings.tradeMode === "lending";
  const borrower = settings.lendingBorrower;
  const rawCalls = grid || lp || lending;
  const [repayAcknowledged, setRepayAcknowledged] = React.useState(false);
  const [action, setAction] = React.useState<"keep" | "sell-all" | null>(schedule || portfolio || dca || rawCalls ? "keep" : null);
  // AGENTIC-MEME-STOCKS-SPEC 9.4: AI Trade with Agentic custody offers a paper meme strategy (flag on); it sells all at term end and has its own sizing inputs.
  const [strategy, setStrategy] = React.useState<"stocks" | "meme">("stocks");
  const meme = agenticMemeEnabled && !schedule && !portfolio && !dca && !rawCalls && strategy === "meme";
  // AI-TRADE-SPEC 11.1: the AI Trade hire, whose body, budget and copy differ from the fixed-rule modes'.
  const ai = !schedule && !portfolio && !dca && !meme && !rawCalls;
  const [memeSizing, setMemeSizing] = React.useState({ entryUsdt: 10, maxOpenPositions: 2, capitalUsdt: 20 });
  const memeSizingOk = Number.isInteger(memeSizing.entryUsdt) && memeSizing.entryUsdt >= 10 && memeSizing.entryUsdt <= 50 && Number.isInteger(memeSizing.maxOpenPositions)
    && memeSizing.maxOpenPositions >= 1 && memeSizing.maxOpenPositions <= 3 && Number.isInteger(memeSizing.capitalUsdt) && memeSizing.capitalUsdt >= memeSizing.maxOpenPositions * memeSizing.entryUsdt;
  // AGENTIC-EARN-SPEC 3.15: one unchecked opt-in, offered only with the flag on, a configured product and a lane that may use it.
  const [earn, setEarn] = React.useState(false);
  const earnOffered = agenticEarnOffered({ tradeMode: settings.tradeMode, dcaMaxOrders: settings.dcaMaxOrders ?? null, meme }, agenticEarnEnabled, AGENTIC_EARN_PRODUCTS);
  const earnOn = earnOffered && earn;
  const chooseStrategy = (value: "stocks" | "meme") => { setStrategy(value); setAction(value === "meme" ? "sell-all" : null); };
  // CORE-SPEC 12.2: the pairing is the connect answer (no QR, no expiry); it is set only by BankrKeyConnect.
  const [pairing, setPairing] = React.useState<BankrConnected | null>(null);
  const [state, setState] = React.useState<AgenticPairing | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [gateFailures, setGateFailures] = React.useState<readonly AgenticGateRow[]>([]);
  const [hireReason, setHireReason] = React.useState<string | null>(null);
  const [funding, setFunding] = React.useState<{ amount: bigint } | null>(null);
  const [copied, setCopied] = React.useState(false);
  const [depositSent, setDepositSent] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [started, setStarted] = React.useState<{ walletAddress: string; hireEndMs: number } | null>(null);
  const [lendingPlacement, setLendingPlacement] = React.useState<{ pairingId: string; wallet: string; borrower: string } | null>(null);
  const [hireRunId, setHireRunId] = React.useState(() => crypto.randomUUID());
  const [now, setNow] = React.useState(Date.now);
  const lendingDialog = React.useRef<HTMLDivElement>(null);
  const running = React.useRef(false);
  const modal = React.useRef<AbortController | null>(null);
  React.useEffect(() => {
    const controller = new AbortController();
    modal.current = controller;
    return () => controller.abort();
  }, []);
  const run = async (work: () => Promise<void>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true); setError(null); setGateFailures([]);
    try { await work(); } catch (e) { setError(e instanceof Error ? e.message : "agentic_unavailable"); if (e instanceof AgenticRequestError) { setGateFailures(e.gate); setHireReason(e.reason); } }
    finally { running.current = false; setBusy(false); }
  };
  const terminal = state?.state === "failed" || state?.state === "expired";
  React.useEffect(() => {
    if (pairing === null || started !== null || lendingPlacement !== null || terminal) return;
    let active = true;
    const timer = setInterval(() => { void agenticRequest<AgenticPairing>(`pairings/${pairing.pairingId}`).then(value => { if (active) { setState(value); setNow(Date.now()); } }).catch(() => { if (active) setError("agentic_unavailable"); }); }, 2_000);
    return () => { active = false; clearInterval(timer); };
  }, [pairing, started, lendingPlacement, terminal]);
  React.useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (!hidden && event.key === "Escape" && funding === null && lendingPlacement === null) setHidden(true); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [funding, hidden, lendingPlacement]);
  React.useEffect(() => {
    if (!lending) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    lendingDialog.current?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, [lending]);
  React.useEffect(() => {
    if (lending && funding === null && !lendingDialog.current?.contains(document.activeElement)) lendingDialog.current?.focus();
  }, [lending, funding, step, lendingPlacement]);
  const trapLendingFocus = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!lending || funding !== null || event.key !== "Tab") return;
    const tabs = [...event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), a[href]')];
    const first = tabs.at(0), last = tabs.at(-1), current = document.activeElement;
    const target = event.shiftKey && (current === first || current === event.currentTarget) ? last : !event.shiftKey && current === last ? first : undefined;
    if (target !== undefined) { event.preventDefault(); target.focus(); }
  };

  // AI-TRADE-SPEC 11.1: an AI hire's data budget is the one its body carries (0 with CMC off), so funding, the gate mirror and the body agree.
  // PORTFOLIO-SPEC 11.1: a Base portfolio's budget is 0, so its funding, the gate mirror and the body agree.
  const budgetWei = ai ? BigInt(agenticHireSettings(settings).cmcTotalBudgetWei ?? "0") : 0n;
  const capitalWei = meme ? BigInt(memeSizing.capitalUsdt) * 10n ** 18n : BigInt(settings.capitalQuoteWei ?? "0");
  const entryWei = meme ? BigInt(memeSizing.entryUsdt) * 10n ** 18n : BigInt(settings.entryWei);
  const maxOpenPositions = meme ? memeSizing.maxOpenPositions : settings.maxOpenPositions;
  const scheduleInput = !schedule ? undefined : { intervalSec: settings.scheduleIntervalSec!, endKind: settings.scheduleEndKind!, endRuns: settings.scheduleEndRuns ?? null,
    endAtSec: settings.scheduleEndAtSec ?? null, firstAtSec: settings.scheduleFirstAtSec ?? null };
  // The whole-term count (not the gate's clipped one), so the funding step never under-asks BNB.
  const buys = scheduleInput === undefined ? null : agenticScheduleCounts({ ...scheduleInput, capitalQuoteWei: capitalWei, entryWei: BigInt(settings.entryWei), ttlSec: term * 86_400, nowMs: now });
  const stockCount = settings.portfolioTokens?.length ?? 0;
  const dcaMaxOrders = settings.dcaMaxOrders ?? 8;
  const gate = state?.facts == null ? null : agenticGate({ facts: state.facts, ...(state.walletAddress === null ? {} : { wallet: state.walletAddress }), capitalQuoteWei: capitalWei,
    entryWei, maxOpenPositions, termSec: term * 86_400, nowMs: now, budgetWei, ...(meme ? { meme: "paper" as const } : {}), ...(earnOn ? { earn: true as const } : {}),
    ...(scheduleInput === undefined ? {} : { quoteDayCapWei: capitalWei, schedule: scheduleInput }), ...(portfolio ? { portfolio: { tokenCount: stockCount } } : {}), ...(dca ? { dca: { maxOrders: dcaMaxOrders, takeProfitBps: settings.dcaTakeProfitBps! } } : {}), ...(ai ? { ai: { takeProfitBps: settings.takeProfitBps } } : {}), ...(lp ? { lp: true as const } : grid ? { grid: true as const } : lending ? { lending: true as const } : {}) });
  // CORE-SPEC 12.2: funding readiness counts USDC only, in lane units (Bankr pays swap gas, so there is no native term).
  const need = capitalWei + budgetWei;
  const have = (): bigint | null => {
    const raw = state?.facts?.usdtWei;
    return raw !== undefined && /^\d+$/.test(raw) ? BigInt(raw) : null;
  };
  const deficit = (): bigint => { const value = have(); return value === null ? 0n : need - value; };
  // A paper meme hire needs no funding (9.1).
  const funded = meme || (() => { const value = have(); return value !== null && value >= need; })();
  // Audit L8, GRID-SPEC 4.4 (G2): a grid hire also needs ETH for its contract calls' gas, at least the plane's `eth` row floor (0.0001 ETH).
  // The pairing facts carry no ETH (addendum A3), so the funding step asks the owner to confirm the send; if a plane ever adds the grid
  // facts there, their ETH balance decides instead. The plane's `eth` row still checks it at the hire.
  const [ethSent, setEthSent] = React.useState(false);
  const [freshLendingPreview, setFreshLendingPreview] = React.useState<LendingPreview | null>(null);
  const [lendingGasConfirmedWei, setLendingGasConfirmedWei] = React.useState<bigint | null>(null);
  const facts = state?.facts ?? null;
  const observedEth = facts?.grid?.ethWei;
  const ethRaw = rawCalls && observedEth !== undefined && (lending ? lendingUint(observedEth) : /^\d+$/u.test(observedEth)) ? BigInt(observedEth) : null;
  const updateGasPreview = React.useCallback((observed: LendingPreview) => {
    setFreshLendingPreview(current => current === null || current.borrower !== observed.borrower || BigInt(current.observationBlock) <= BigInt(observed.observationBlock) ? observed : current);
  }, []);
  const gasPreview = freshLendingPreview ?? lendingPreview;
  const requiredLendingGasWei = lendingGasMinimumWei(gasPreview, settings.lendingRescueCount);
  const lendingConfirmed = requiredLendingGasWei !== null && lendingGasConfirmedWei !== null && lendingGasConfirmedWei >= requiredLendingGasWei;
  const ethOk = !rawCalls || (lending ? requiredLendingGasWei !== null && (ethRaw === null ? lendingConfirmed : ethRaw >= requiredLendingGasWei)
    : ethRaw !== null ? ethRaw >= GRID_HIRE_MIN_ETH_WEI : ethSent);
  const wallet = state?.walletAddress ?? null;
  React.useEffect(() => {
    if (!lending || step !== 3 || !lendingAddress(borrower)) return;
    const controller = new AbortController();
    void readLendingPreview(borrower, controller.signal).then(value => {
      if (!controller.signal.aborted) updateGasPreview(value);
    }, () => undefined);
    return () => controller.abort();
  }, [lending, step, borrower, updateGasPreview]);
  // Manual and automatic checks can coincide while the RPCs are reading the same safe block.
  const pendingCheck = React.useRef<{ id: string; result: Promise<AgenticPairing> } | null>(null);
  const checkPairing = React.useCallback((id: string) => {
    if (pendingCheck.current?.id === id) return pendingCheck.current.result;
    const result = agenticRequest<AgenticPairing>(`pairings/${id}/finalize`, {}).finally(() => {
      if (pendingCheck.current?.result === result) pendingCheck.current = null;
    });
    pendingCheck.current = { id, result };
    return result;
  }, []);
  const stillNeedsFunds = !funded || lending && ethRaw !== null && !ethOk;
  React.useEffect(() => {
    if (step !== 3 || pairing === null || started !== null || terminal || !stillNeedsFunds) return;
    let active = true;
    const timer = setInterval(() => { if (pendingCheck.current !== null) return; void checkPairing(pairing.pairingId).then(value => { if (active) { setState(value); setNow(Date.now()); } }).catch(() => undefined); }, 3_000);
    return () => { active = false; clearInterval(timer); };
  }, [step, pairing, started, terminal, stillNeedsFunds, checkPairing]);
  const refreshFacts = () => void run(async () => {
    const readPairing = checkPairing(pairing!.pairingId);
    if (lending && lendingAddress(borrower)) {
      const [nextPairing, observed] = await Promise.all([readPairing, readLendingPreview(borrower, modal.current?.signal)]);
      setState(nextPairing);
      updateGasPreview(observed);
    } else setState(await readPairing);
    setNow(Date.now());
  });
  // The connect answer starts the existing poll; its state stands in until the first poll answers.
  const connected = (answer: BankrConnected) => {
    if (lending && answer.walletAddress.toLowerCase() === borrower?.toLowerCase()) {
      setError("Choose a dedicated Bankr wallet B with an address distinct from wallet A.");
      return;
    }
    setError(null);
    setRepayAcknowledged(false);
    setLendingGasConfirmedWei(null);
    setPairing(answer); setState({ state: answer.state, walletAddress: answer.walletAddress, codeAttemptsLeft: 0, facts: null,
      continuationDeadlineMs: answer.continuationDeadlineMs, failure: null }); setNow(Date.now());
  };
  const resetPairing = () => { setPairing(null); setState(null); setError(null); setGateFailures([]); setHireReason(null); setFunding(null); setCopied(false); setEthSent(false); setLendingGasConfirmedWei(null); setRepayAcknowledged(false); setHireRunId(crypto.randomUUID()); setStep(2); };
  const deployBlocked = busy || action === null || !!blockedReason || gate === null || gate.rows.some(r => r.state === "FAIL") || !ethOk
    || lending && (!repayAcknowledged || wallet === null || pairing === null || wallet.toLowerCase() !== pairing.walletAddress.toLowerCase() || wallet.toLowerCase() === borrower?.toLowerCase());

  const lendingStorageKey = borrower === undefined ? null : `4lpha:health-guard:placement:${borrower}`;
  const [resumeLending, setResumeLending] = React.useState<{ pairingId: string; wallet: string; borrower: string } | null>(null);
  React.useEffect(() => {
    if (!lending || lendingStorageKey === null || !lendingAddress(borrower)) return;
    try {
      const value = JSON.parse(sessionStorage.getItem(lendingStorageKey) ?? "null") as { pairingId?: unknown; wallet?: unknown } | null;
      if (typeof value?.pairingId === "string" && /^[0-9a-f-]{36}$/u.test(value.pairingId) && lendingAddress(value.wallet) && value.wallet !== borrower) {
        setResumeLending({ pairingId: value.pairingId, wallet: value.wallet, borrower });
      }
    } catch { /* A fresh pairing remains available. */ }
  }, [lending, borrower, lendingStorageKey]);

  const reopenLending = () => {
    if (resumeLending === null) return;
    void run(async () => {
      const signal = modal.current?.signal;
      await readLendingPlacement(resumeLending, signal);
      if (signal?.aborted) return;
      rememberAgenticWallet(resumeLending.wallet);
      setLendingPlacement(resumeLending);
    });
  };

  const next: { text: string; disabled: boolean; run(): void } = started !== null
    ? { text: "Observe your Bankr Wallet", disabled: false, run: () => go("/agentic/" + started.walletAddress) }
    : terminal && step >= 2 ? { text: "Start a new pairing", disabled: busy, run: resetPairing }
    // CORE-SPEC 12.2: step 2 is entered without any request; the connect step makes the only one.
    : step === 1 ? { text: "Next", disabled: busy || action === null || !!blockedReason || meme && !memeSizingOk, run: () => setStep(2) }
    : step === 2 ? pairing === null ? { text: "Connect Bankr", disabled: true, run: () => undefined }
      : { text: "Finalize pairing", disabled: busy || (state?.state !== "verified" && state?.state !== "paired"),
        run: () => void run(async () => { setState(await agenticRequest(`pairings/${pairing.pairingId}/finalize`, {})); setNow(Date.now()); setStep(3); }) }
    : step === 3 ? { text: "Next", disabled: !funded || !ethOk, run: () => setStep(4) }
    : { text: meme ? "Deploy Bankr Meme stocks (paper)" : schedule ? "Deploy Bankr Schedule buy" : portfolio ? "Deploy Bankr Smart Portfolio" : dca ? "Deploy Bankr Auto DCA" : grid ? "Deploy Bankr Grid" : lp ? "Deploy Bankr LP" : lending ? "Save Health Guard hire" : "Deploy Bankr AI Trade", disabled: deployBlocked, run: () => void run(async () => {
        const signal = modal.current?.signal;
        let binding: { pairingId: string; wallet: string; borrower: string } | null = null;
        if (lending) {
          if (signal === undefined || signal.aborted || !lendingAddress(borrower) || wallet === null || pairing === null || !repayAcknowledged
            || wallet.toLowerCase() !== pairing.walletAddress.toLowerCase() || wallet.toLowerCase() === borrower.toLowerCase()) return;
          const fresh = await readLendingPreview(borrower, signal);
          if (signal.aborted) return;
          if (!fresh.supported || !fresh.giverEnabled) throw new Error("Wallet A's loan or Aave Giver could not be verified. Check wallet A again.");
          const freshGas = lendingGasMinimumWei(fresh, settings.lendingRescueCount);
          updateGasPreview(fresh);
          if (freshGas === null || (ethRaw ?? lendingGasConfirmedWei ?? 0n) < freshGas) {
            setStep(3);
            setRepayAcknowledged(false);
            throw new Error(freshGas === null ? "The current ETH estimate is unavailable. Check Funds again." : "The ETH minimum increased. Review wallet B's gas funding before continuing.");
          }
          binding = { pairingId: pairing.pairingId, borrower, wallet };
          try { if (lendingStorageKey !== null) sessionStorage.setItem(lendingStorageKey, JSON.stringify({ pairingId: binding.pairingId, wallet })); } catch { /* The authenticated pairing still works in this view. */ }
          setResumeLending(binding);
        }
        // GRID-INTERFACE 1: a grid body goes as the form built it (never through the AI shaping), with `termEndAction: "keep"` at this level.
        const deployed = await agenticRequest<{ walletAddress: string; hireEndMs: number }>("hire", { pairingId: pairing!.pairingId, term, termEndAction: action, executionModel: "tradfi", hireRunId,
          settings: lending ? { ...settings, lendingRepayAcknowledged: true } : meme ? agenticMemeSettings(settings, { entryWei, maxOpenPositions, capitalQuoteWei: capitalWei }) : schedule || portfolio || dca || rawCalls ? settings : agenticHireSettings(settings), acceptedDedicatedWallet: true,
          ...(meme ? { strategy: "meme-stocks-paper" } : {}), ...(earnOn ? { earn: true } : {}) }, "POST", lending ? signal : undefined);
        if (binding !== null) {
          if (signal?.aborted) return;
          if (!lendingAddress(deployed.walletAddress) || deployed.walletAddress.toLowerCase() !== binding.wallet.toLowerCase()) throw new Error("The hire answer named a different funding wallet.");
          rememberAgenticWallet(binding.wallet);
          setLendingPlacement(binding);
          return;
        }
        // The agent is live: go straight to its read-only detail page (the Started panel stays as the fallback if navigation is slow).
        rememberAgenticWallet(deployed.walletAddress); setStarted(deployed); go("/agentic/" + deployed.walletAddress);
      }) };
  const back = started !== null || step === 1 ? { text: started !== null ? "Close" : "Cancel", run: onClose } : { text: "Back", run: () => setStep(step - 1) };

  return <>{hidden && <DeployProgressChip title={started !== null ? "Agent deployed" : "Deploying " + agentLabel}
    finished={started !== null ? 4 : step - 1} total={4} running={started === null && !terminal} color={color} onShow={() => setHidden(false)} />}
  <div onClick={e => { if (e.target === e.currentTarget && funding === null && !busy && lendingPlacement === null) setHidden(true); }}
    style={{ position: "fixed", inset: 0, zIndex: 50, display: hidden ? "none" : "grid", placeItems: "center", padding: 16, background: "rgba(6,8,10,0.62)", backdropFilter: "blur(3px)", fontWeight: 500 }}>
    <style>{"@keyframes flAwSpin{to{transform:rotate(360deg)}}@media (prefers-reduced-motion:reduce){.fl-aw-spin{animation:none!important}}"}</style>
    <div role="dialog" aria-modal="true" aria-label={"Deploy " + agentLabel} ref={lending ? lendingDialog : undefined} tabIndex={lending ? -1 : undefined}
      onKeyDown={lending ? trapLendingFocus : undefined}
      style={{ width: "100%", maxWidth: 520, display: "grid", gap: 16, padding: 20, borderRadius: "var(--radius-md)", background: "var(--surface-card)", border: "1px solid var(--border-card)", boxShadow: "0 24px 60px rgba(0,0,0,0.45)",
        ...(lending ? { maxHeight: "calc(100dvh - 32px)", overflowY: "auto" } : {}) }}>
      {lendingPlacement !== null ? <div style={{ display: "grid", gap: 12, maxHeight: "82vh", overflowY: "auto" }}>
        <BaseLendingPlacement {...lendingPlacement} go={go} />
        <Button variant="ghost" onClick={onClose}>Close</Button>
      </div> : <>
      <div style={{ display: "grid", gap: 10 }}>
        <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 12 }}>
          <span style={{ font: "var(--weight-semibold) var(--text-md)/1.2 var(--font-sans)", color: "var(--ink-1)" }}>{started !== null ? "Agent deployed" : "Deploy " + agentLabel}</span>
          <span style={{ font: "var(--weight-medium) var(--text-xs)/1 var(--font-mono)", color: "var(--text-subtle)" }}>{started !== null ? 4 : step}/4</span>
        </div>
        <LinearProgress base={started !== null ? 1 : (step - 0.5) / 4} span={0} color={color} running={false} failed={false} />
        <span style={{ font: "var(--weight-regular) var(--text-xs)/1 var(--font-mono)", color: "var(--text-subtle)" }}>{started !== null ? "Started" : STEP_TITLES[step - 1]}</span>
      </div>

      <div style={{ display: "grid", gap: 14, alignContent: "start", gridAutoRows: "max-content", maxHeight: "min(600px, 68vh)", overflowY: "auto", paddingRight: 2, paddingBottom: 1 }}>
        {/* AI-TRADE-SPEC 11.1, 5.4 (P4-D11). */}
        {started === null && step === 1 && ai ? <p style={body}>This agent sells only what it bought itself. Other stock in this wallet stays untouched.</p> : null}
        {lending && resumeLending !== null && (step === 1 || step === 4) ? <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          <Button variant="ghost" disabled={busy} onClick={reopenLending}>Resume saved Health Guard</Button>
          <Button variant="ghost" onClick={() => go(`/account/${resumeLending.wallet}`)}>Manage wallet B</Button>
        </div> : null}

        {started === null && step === 1 ? <>
          <div style={{ display: "grid", gap: 10 }}>
            <span className="fl-field__label">Term</span>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0,1fr))", gap: 10 }}>
              <OptionCard on={term === 7} onClick={() => setTerm(7)} title="7 days" />
              <OptionCard on={term === 30} onClick={() => setTerm(30)} title="30 days" />
            </div>
            {/* AI-TRADE-SPEC 11.1, 7.1 (P4-D11). */}
            {ai ? <p style={body}>A sale can wait about 25 minutes behind another order of this wallet, or 5 minutes after Bankr refuses one.</p> : null}
            {/* PORTFOLIO-SPEC 11.1 (P5-D9): the three lines of a portfolio hire, under the term cards. */}
            {portfolio ? <>
              <p style={body}>This agent never sells more of a stock than it bought itself, or more than the wallet holds. Do not move these stocks in or out of this wallet while it runs: it cannot tell your units from its own.</p>
              <p style={body}>Trades smaller than 1 USDC are skipped. After two Base nodes verify a fill, the next trade can start. No new trade starts in the last 2 hours.</p>
              <p style={body}>At the end of the term the agent stops and the stocks stay in your wallet.</p>
            </> : null}
          </div>
          {agenticMemeEnabled && !schedule && !portfolio && !dca && !rawCalls ? <div style={{ display: "grid", gap: 10 }}>
            <span className="fl-field__label">Strategy</span>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0,1fr))", gap: 10 }}>
              <OptionCard on={strategy === "stocks"} onClick={() => chooseStrategy("stocks")} title="Stocks" />
              <OptionCard on={strategy === "meme"} onClick={() => chooseStrategy("meme")} title="Meme stocks (paper)" />
            </div>
          </div> : null}
          {meme ? <>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0,1fr))", gap: 10 }}>
              {([["entryUsdt", "Per trade (USDC)", 10, 50], ["maxOpenPositions", "Max open", 1, 3], ["capitalUsdt", "Capital (USDC)", 10, 150]] as const).map(([key, title, min, max]) =>
                <label key={key} style={{ display: "grid", gap: 6 }}><span className="fl-field__label">{title}</span>
                  <input type="number" aria-label={title} min={min} max={max} step={1} value={memeSizing[key]}
                    onChange={e => setMemeSizing({ ...memeSizing, [key]: Number(e.target.value) })} style={{ ...sunken, padding: "8px 10px", color: "var(--ink-1)", font: "var(--weight-medium) var(--text-sm)/1 var(--font-mono)" }} /></label>)}
            </div>
            <span style={mono}>Models: {settings.primaryModel} · fallback {settings.fallbackModel}</span>
            {memeSizingOk ? null : <p role="alert" style={{ ...body, color: "var(--loss)" }}>Per trade 10 to 50 USDC, max open 1 to 3, capital at least max open x per trade.</p>}
            <p style={body}>{AGENTIC_MEME_COPY.paper}</p>
            <p style={{ ...body, color: "var(--ink-1)" }}>{AGENTIC_MEME_COPY.law1}</p>
          </> : buys !== null ? <p style={{ ...body, color: "var(--ink-1)" }}>Your {term}-day term covers up to {buys.buysThisSession} buys; {buys.plannedBuys} are planned.</p> : <>
            {/* CORE-SPEC 12.2: the CMC lines are not rendered on Base. */}
            {dca ? <>
              <p style={body}>{AGENTIC_DCA_COPY.orders(agenticDcaResting(dcaMaxOrders))}</p>
              <p style={body}>{AGENTIC_DCA_COPY.stops}</p>
              <p style={body}>{AGENTIC_DCA_COPY.signOut}</p>
              <p style={body}>{AGENTIC_DCA_COPY.fills}</p>
            </> : portfolio ? <>
              <p style={body}>This agent holds {(settings.portfolioTokens ?? []).map((token, index) => `${portfolioSymbols?.[index] ?? token} ${(settings.portfolioWeightsBps?.[index] ?? 0) / 100} %`).join(", ")} and rebalances when a weight drifts {(settings.portfolioDriftBps ?? 0) / 100} % from target, checked every {PORTFOLIO_INTERVALS[settings.portfolioIntervalSec ?? 86400]}.</p>
            </> : lending ? <div style={{ display: "grid", gap: 10 }}>
              <p style={body}>Protected address (wallet A) <code style={{ overflowWrap: "anywhere" }}>{borrower}</code></p>
              <p style={body}>Funding wallet (wallet B) · Dedicated Bankr Wallet</p>
              <p style={body}>At term end or when retired, the guard returns what it can redeem to wallet B. Any remaining vault shares stay visible for later redemption.</p>
            </div> : rawCalls ? <div data-testid={lp ? "lp-term-lines" : "grid-term-lines"} style={{ display: "grid", gap: 10 }}>
              {lp && !blockedReason && settings.lpLowerTick !== undefined && settings.lpUpperTick !== undefined ? <p style={body}>
                {BASE_GRID_STOCKS.find((stock) => stock.address === settings.lpToken)?.symbol ?? "Stock"} / USDC · {agenticUiString(capitalWei)} USDC · {lpPriceText(settings.lpUpperTick)} to {lpPriceText(settings.lpLowerTick)} USDC per stock.
              </p> : null}
              {/* GRID-SPEC 4.1: no term-end choice; the hire keeps (G1). */}
              {(lp ? LP_TERM_LINES : GRID_TERM_LINES).map((line) => <p key={line} style={body}>{line}</p>)}
            </div> : <div style={{ display: "grid", gap: 10 }}>
              <span className="fl-field__label">At term end</span>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0,1fr))", gap: 10 }}>
                <OptionCard on={action === "sell-all"} onClick={() => setAction("sell-all")} title="Sell all to USDC at term end" />
                <OptionCard on={action === "keep"} onClick={() => setAction("keep")} title="Keep holdings at term end" />
                {/* AI-TRADE-SPEC 11.1, 7.2 (P4-D11, P4-D18): under the sell-all option, shown before the owner chooses. */}
                <p style={{ ...body, fontSize: "var(--text-xs)" }}>Selling starts 2 hours before the end, one position at a time, 15 to 25 minutes each. Positions not sold by the end stay in your wallet.</p>
              </div>
            </div>}
          </>}
          {earnOffered ? <div style={{ display: "grid", gap: 10 }}>
            <label style={{ ...sunken, display: "flex", gap: 10, alignItems: "center", padding: "10px 12px", cursor: "pointer" }}>
              <input type="checkbox" checked={earn} onChange={e => setEarn(e.target.checked)} aria-label={AGENTIC_EARN_COPY.label} />
              <span style={label}>{AGENTIC_EARN_COPY.label}</span>
            </label>
            {earn ? <EarnDisclosure mode={dca ? "dca" : schedule ? "schedule" : "ai"} estimate={dca
              ? agenticEarnEstimate({ mode: "dca", capitalWei, baseWei: entryWei, orderWei: BigInt(settings.dcaOrderWei ?? "0"), maxOrders: dcaMaxOrders })
              : schedule && buys !== null ? agenticEarnEstimate({ mode: "schedule", capitalWei, entryWei, intervalSec: settings.scheduleIntervalSec!, plannedBuys: buys.plannedBuys, buysThisSession: buys.buysThisSession })
              : agenticEarnEstimate({ mode: "ai", capitalWei, entryWei, maxOpenPositions })} /> : null}
          </div> : null}
        </> : null}

        {/* CORE-SPEC 4.2, 12.2: the connect step, entered without any request; Connect makes the one request that creates the pairing. */}
        {started === null && step === 2 && pairing === null ? <BankrKeyConnect disabled={action === null || !!blockedReason} onConnected={connected} grid={rawCalls && !lending} lending={lending}
          dailyUsd={agenticUiString((scheduleInput === undefined ? capitalWei * 5n : capitalWei) * 2n)} entryUsd={ai ? agenticAiSaleUsd(entryWei, settings.takeProfitBps) : dca ? agenticDcaSaleUsd(capitalWei, settings.dcaTakeProfitBps!) : agenticUiString(entryWei)} /> : null}
        {started === null && step === 2 && pairing !== null && !terminal ? <span role="status" style={{ display: "flex", alignItems: "center", gap: 7, ...body, color: "var(--profit)" }}>
          <Icon name="success" size={14} />Bankr Wallet {pairing.walletAddress} connected. Finalize pairing to continue.</span> : null}

        {started === null && step === 3 && !terminal && wallet !== null ? <>
          <section aria-label="Verified Bankr Wallet" style={{ display: "grid", gap: 8 }}>
            <span style={label}>{lending ? "Funding address (wallet B)" : "Bankr Wallet Address"}</span>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <code style={{ ...mono, color: "var(--ink-1)", padding: "5px 8px", border: "1px solid var(--line-1)", borderRadius: 4, overflowWrap: "anywhere" }}>{wallet}</code>
              <Button variant="ghost" size="sm" icon={<Icon name="copy" size={13} />}
                onClick={() => void navigator.clipboard.writeText(wallet).then(() => setCopied(true)).catch(() => setCopied(false))}>{copied ? "Address copied" : "Copy"}</Button>
            </div>
          </section>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {/* D19: the send stays offered while a deficit shows, as on BSC. */}
            {!meme && deficit() > 0n ? <Button variant="secondary" size="sm" icon={<Icon name="wallet" size={13} />} onClick={() => setFunding({ amount: deficit() })}>Send USDC from extension wallet</Button> : null}
            <Button variant="secondary" size="sm" icon={<Icon name="refresh" size={13} />} disabled={busy} onClick={refreshFacts}>Check Funds</Button>
          </div>
          {meme ? <p role="status" style={{ ...body, color: "var(--ink-1)" }}>{AGENTIC_MEME_COPY.noFunding}</p> : <div style={sunken}>
            <FundRow asset="USDC" have={have()} need={need} first exact={lending} />
            {lending && requiredLendingGasWei !== null ? <FundRow asset="ETH" have={ethRaw} need={requiredLendingGasWei} first={false} exact confirmed={ethRaw === null && lendingConfirmed} />
              : !lending && rawCalls && ethRaw !== null ? <FundRow asset="ETH" have={ethRaw} need={GRID_HIRE_MIN_ETH_WEI} first={false} /> : null}
          </div>}
          {lending ? <div style={{ display: "grid", gap: 6 }}>
            <p style={body}>Wallet B needs {formatUnits(need, 18)} USDC on Base for its rescue reserve.</p>
            {requiredLendingGasWei === null ? <p role="status" style={body}>The ETH estimate is unavailable. Check Funds again before continuing.</p> : <>
              <p data-testid="lending-funding-eth" style={body}>Estimated minimum {formatUnits(requiredLendingGasWei, 18)} ETH on Base for placement, {settings.lendingRescueCount} planned rescues and retirement.</p>
              <p style={mono}>Estimated at Base block {gasPreview?.observationBlock}. The guard checks gas again before accepting the hire.</p>
            </>}
          </div>
            : rawCalls ? <p data-testid={lp ? "lp-funding-eth" : "grid-funding-eth"} style={{ ...body, color: "var(--ink-1)" }}>{lp ? "Also send about 0.0005 ETH on Base to this address: the wallet pays gas for its LP position." : GRID_FUNDING_ETH_LINE}</p> : null}
          {lending && ethRaw === null && requiredLendingGasWei !== null ? <label data-testid="lending-funding-eth-confirm" style={{ ...sunken, display: "flex", gap: 10, alignItems: "flex-start", padding: "10px 12px", cursor: "pointer" }}>
            <input type="checkbox" checked={lendingConfirmed} onChange={e => setLendingGasConfirmedWei(e.target.checked ? requiredLendingGasWei : null)} />
            <span style={{ ...body, fontSize: "var(--text-xs)", color: "var(--ink-1)" }}>I funded wallet B with at least {formatUnits(requiredLendingGasWei, 18)} ETH on Base.</span>
          </label> : !lending && rawCalls && ethRaw === null ? <label data-testid={lp ? "lp-funding-eth-confirm" : "grid-funding-eth-confirm"} style={{ ...sunken, display: "flex", gap: 10, alignItems: "flex-start", padding: "10px 12px", cursor: "pointer" }}>
            <input type="checkbox" checked={ethSent} onChange={e => setEthSent(e.target.checked)} aria-label={GRID_FUNDING_ETH_CONFIRM} />
            <span style={{ ...body, fontSize: "var(--text-xs)", color: "var(--ink-1)" }}>{GRID_FUNDING_ETH_CONFIRM}</span>
          </label> : null}
          {funding !== null ? <AgenticFunding wallet={wallet} amount={funding.amount} close={() => setFunding(null)} onSent={() => { setDepositSent(true); refreshFacts(); }} /> : null}
          {depositSent && !funded ? <span role="status" style={{ display: "flex", alignItems: "center", gap: 7, ...body }}><Spinner />Deposit sent. Waiting for it to land in the Bankr Wallet.</span> : null}
          <span style={mono}>Send funds from any wallet, exchange or extension wallet. Checks read {state?.facts ? clock(state.facts.balancesAtMs ?? state.facts.readAtMs) : "time unavailable"}. Checking every 3 seconds while waiting for Base confirmation.</span>
        </> : null}

        {started === null && step === 4 && !terminal && gate !== null ? <>
          {lending ? <div style={{ ...body, display: "grid", gap: 8, overflowWrap: "anywhere" }}>
            <p>Protected address (wallet A) {borrower}</p><p>Funding address (wallet B) {wallet}</p>
            <label><input type="checkbox" checked={repayAcknowledged} onChange={event => setRepayAcknowledged(event.target.checked)} /> {LENDING_ACK}</label>
          </div> : null}
          <GateList rows={gate.rows} ariaLabel="Bankr checks" />
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <span style={mono}>Checks read {state?.facts ? new Date(state.facts.readAtMs).toISOString() : "time unavailable"}; checks can refresh once a minute.</span>
            <Button variant="ghost" size="sm" icon={<Icon name="refresh" size={13} />} disabled={busy} onClick={refreshFacts}>Refresh checks</Button>
          </div>
          <p style={{ ...body, fontSize: "var(--text-xs)", color: "var(--text-subtle)" }}>Preview end if you deploy now: <span style={{ fontFamily: "var(--font-mono)", color: "var(--ink-1)" }}>{new Date(gate.hireEndMs).toISOString()}</span>. The stored end uses the acceptance time and may differ by a few seconds.</p>
        </> : null}

        {started === null && terminal ? <p role="status" style={{ ...body, color: "var(--ink-1)", display: "flex", gap: 8, alignItems: "center" }}><Icon name="warning" size={14} />This pairing has ended. Start a new pairing to continue.</p> : null}
        {started === null && gateFailures.length > 0 ? <GateList rows={gateFailures} ariaLabel="Deployment gate fixes" /> : null}
        {started === null && terminal && gateFailures.length === 0 && gate !== null ? <GateList rows={gate.rows} ariaLabel="Deployment gate fixes" /> : null}

        {started !== null ? <div style={{ display: "grid", gap: 10 }}>
          <span style={{ display: "flex", alignItems: "center", gap: 8, ...label, color: "var(--profit)" }}><Icon name="success" size={16} />Started</span>
          <p style={body}>Hire ends <span style={{ fontFamily: "var(--font-mono)", color: "var(--ink-1)" }}>{new Date(started.hireEndMs).toISOString()}</span>.</p>
        </div> : null}

        {started === null ? <>
          {hireReason ? <p role="alert" style={{ ...body, color: "var(--loss)" }}>{new AgenticRequestError(hireReason).message}</p> : null}
          {blockedReason ? <p role="alert" style={{ ...body, color: "var(--loss)" }}>{blockedReason}</p> : null}
          {error ? <p role="alert" style={{ ...body, color: "var(--loss)" }}>{error}</p> : null}
          {state?.failure ? <p role="alert" style={{ ...body, color: "var(--loss)" }}>{new AgenticRequestError(state.failure).message}</p> : null}
        </> : null}
      </div>

      <div style={{ display: "flex", gap: 10 }}>
        <button type="button" style={outlineBtn("var(--line-1)")} onClick={() => setHidden(true)}><span style={{ color: "var(--ink-1)" }}>Hide</span></button>
        <button type="button" style={outlineBtn("var(--line-1)")} onClick={back.run}><span style={{ color: "var(--ink-1)" }}>{back.text}</span></button>
        <button type="button" disabled={next.disabled} style={solidBtn(color, next.disabled)} onClick={next.disabled ? undefined : next.run}>{next.text}</button>
      </div>
      </>}
    </div>
  </div></>;
}
