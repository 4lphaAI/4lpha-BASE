"use client";

/**
 * The Base Health Guard's public detail body, laid out as the BSC lending
 * guard page (`components/agent/LendingAgentDetail.tsx` in the BSC product):
 * a health-factor panel with its zoned scale beside the rescue reserve, the
 * guarded account's position, the guard rules, the reserve accounting and the
 * activity timeline. Only the venue (Aave on Base), the wallets (A and B) and
 * the token (USDC) change. Every value comes from `LendingPublicView`; a value
 * the plane does not report renders "Unavailable", nothing is invented.
 */
import * as React from "react";
import { createPublicClient, formatUnits, http, parseAbi } from "viem";
import { base } from "viem/chains";
import { ActivityRow, Button, Icon, MetricTile, SegmentedToggle, StatusBadge } from "@/design-system";
import { LENDING_SPOKE, lendingReason, type LendingPublicView } from "@/lib/agenticLending";
import { BASE_STOCK_ICONS } from "@/lib/baseStockIcons";
import { TokenIcon } from "@/components/TokenIcon";

const WAD = 10n ** 18n;
const stable = (value: string | null | undefined) => value == null ? "Unavailable" : `${formatUnits(BigInt(value), 6)} USDC`;
const health = (value: string | null | undefined) => value == null ? "Unavailable" : Number(formatUnits(BigInt(value), 18)).toFixed(2);
const threshold = (value: string) => {
  const [whole, fraction = ""] = formatUnits(BigInt(value), 18).split(".");
  return `${whole}.${fraction.padEnd(2, "0")}`;
};
const hfNumber = (value: string | null | undefined) => value == null ? null : Number((BigInt(value) * 10_000n) / WAD) / 10_000;
const signed = (value: string | null) => value !== null && BigInt(value) > 0n ? `+${stable(value)}` : stable(value);
const tone = (value: string | null) => value === null || value === "0" ? "flat" : BigInt(value) < 0n ? "loss" : "profit";
const short = (value: string) => `${value.slice(0, 6)}…${value.slice(-4)}`;
const words = (value: string) => { const text = value.replace(/-/gu, " "); return text.charAt(0).toUpperCase() + text.slice(1); };

const phases: Record<LendingPublicView["phase"], string> = {
  "awaiting-placement": "Awaiting reserve placement", arming: "Placing the reserve", armed: "Guard active", rescuing: "Rescue in progress",
  held: "Guard held", retiring: "Returning the reserve", "partially-retired": "Partially retired", closed: "Guard closed",
};
const phaseStatus: Record<LendingPublicView["phase"], string> = {
  "awaiting-placement": "paused", arming: "pending", armed: "live", rescuing: "warning",
  held: "warning", retiring: "pending", "partially-retired": "warning", closed: "paused",
};

/* -------------------------------------------------------------------------- */
/* Indicative rates, read from Aave on Base (display only)                    */
/* -------------------------------------------------------------------------- */

// Aave V4 Hub of the Equities market and its USDC asset (the vault's `assetId()`, reserve 7 on the Spoke).
const AAVE_HUB = "0xa4d5947Eb727A052bae69C593FfC84247EC9864E";
const AAVE_USDC_ASSET = 7n;
const RAY = 10n ** 27n;
const RATE_ABI = parseAbi([
  "function getAssetDrawnRate(uint256) view returns (uint256)",
  "function getAssetTotalOwed(uint256) view returns (uint256)",
  "function getAddedAssets(uint256) view returns (uint256)",
  "function getAssetConfig(uint256) view returns (address,uint16,address,address)",
  "function getUserAccountData(address) view returns (uint256,uint256,uint256,uint256,uint256,uint256,uint256)",
]);
const makeRateClient = () => createPublicClient({ chain: base, transport: http("https://mainnet.base.org") });
let rateClient: ReturnType<typeof makeRateClient> | null = null;

/** Yearly rates as fractions, and wallet A's collateral value in USD. */
type AaveRates = { readonly supply: number; readonly borrow: number; readonly collateralUsd: number };

/**
 * The borrow rate is the Hub's drawn rate for USDC raised by wallet A's risk premium; the supply rate
 * is that drawn rate times utilization (owed over added) less the Hub's liquidity fee. Both are
 * indicative (LENDING-SPEC: "APY, if sourced, is indicative only") and never enter any money rule.
 */
function useAaveRates(borrower: `0x${string}`): AaveRates | null {
  const [rates, setRates] = React.useState<AaveRates | null>(null);
  React.useEffect(() => {
    let alive = true;
    rateClient ??= makeRateClient();
    const client = rateClient;
    const load = async () => {
      try {
        const [rate, owed, added, config, account] = await client.multicall({ allowFailure: false, contracts: [
          { address: AAVE_HUB, abi: RATE_ABI, functionName: "getAssetDrawnRate", args: [AAVE_USDC_ASSET] },
          { address: AAVE_HUB, abi: RATE_ABI, functionName: "getAssetTotalOwed", args: [AAVE_USDC_ASSET] },
          { address: AAVE_HUB, abi: RATE_ABI, functionName: "getAddedAssets", args: [AAVE_USDC_ASSET] },
          { address: AAVE_HUB, abi: RATE_ABI, functionName: "getAssetConfig", args: [AAVE_USDC_ASSET] },
          { address: LENDING_SPOKE, abi: RATE_ABI, functionName: "getUserAccountData", args: [borrower] },
        ] });
        const fraction = (ray: bigint) => Number((ray * 1_000_000n) / RAY) / 1_000_000;
        const borrowRay = (rate * (10_000n + account[0])) / 10_000n;
        const supplyRay = added === 0n ? 0n : (rate * owed / added) * (10_000n - BigInt(config[1])) / 10_000n;
        if (alive) setRates({ supply: fraction(supplyRay), borrow: fraction(borrowRay), collateralUsd: Number(account[3] / 10n ** 20n) / 1_000_000 });
      } catch {
        if (alive) setRates(null);
      }
    };
    void load();
    const timer = setInterval(() => void load(), 60_000);
    return () => { alive = false; clearInterval(timer); };
  }, [borrower]);
  return rates;
}

const percent = (value: number | null) => value === null ? "Unavailable" : `${value >= 0 ? "" : "-"}${Math.abs(value * 100).toFixed(2)}%`;

/* -------------------------------------------------------------------------- */
/* The BSC page's shell                                                       */
/* -------------------------------------------------------------------------- */

const mono: React.CSSProperties = { font: "var(--weight-regular) var(--text-xs)/1.3 var(--font-mono)", color: "var(--text-subtle)", letterSpacing: "0.04em" };
const label: React.CSSProperties = { font: "var(--weight-regular) var(--text-xs)/1 var(--font-mono)", color: "var(--text-subtle)", letterSpacing: "0.06em", textTransform: "uppercase" };
const val: React.CSSProperties = { font: "var(--weight-medium) var(--text-sm)/1.2 var(--font-mono)", color: "var(--ink-1)", overflowWrap: "anywhere" };
const bodyText: React.CSSProperties = { font: "var(--weight-regular) var(--text-sm)/1.3 var(--font-sans)", color: "var(--text-muted)" };

function Panel({ title, right, children, fill, testId, label: aria }: {
  readonly title?: string; readonly right?: React.ReactNode; readonly children: React.ReactNode; readonly fill?: boolean; readonly testId?: string; readonly label?: string;
}) {
  return <section data-testid={testId} aria-label={aria ?? title}
    style={{ border: "1px solid var(--border-card)", borderRadius: "var(--radius-md)", background: "var(--surface-card)", overflow: "hidden",
      display: fill ? "flex" : "block", flexDirection: "column", height: fill ? "100%" : undefined }}>
    {title === undefined ? null : <header style={{ display: "flex", alignItems: "center", gap: 12, padding: "12px 16px", borderBottom: "1px solid var(--line-1)", flexWrap: "wrap" }}>
      <span style={{ font: "var(--weight-medium) var(--text-sm)/1 var(--font-sans)", color: "var(--ink-1)" }}>{title}</span>
      <span style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap" }}>{right}</span>
    </header>}
    {children}
  </section>;
}

/** A strip of label/value cells, the BSC "Guard rules" layout. */
function Cells({ rows, min = 160 }: { readonly rows: readonly (readonly [string, React.ReactNode])[]; readonly min?: number }) {
  return <div style={{ display: "grid", gridTemplateColumns: `repeat(auto-fit,minmax(${min}px,1fr))` }}>
    {rows.map(([name, value]) => <span key={name} style={{ display: "grid", gap: 7, alignContent: "start", padding: "14px 16px", borderRight: "1px solid var(--line-1)", borderBottom: "1px solid var(--line-1)", marginRight: -1, marginBottom: -1 }}>
      <span style={label}>{name}</span>
      <span style={{ ...val, color: value === "Unavailable" ? "var(--text-subtle)" : "var(--ink-1)" }}>{value}</span>
    </span>)}
  </div>;
}

function Tx({ hash }: { readonly hash: string }) {
  return <a href={`https://basescan.org/tx/${hash}`} target="_blank" rel="noopener noreferrer" style={{ display: "inline-flex", gap: 5, alignItems: "center" }}>View transaction <Icon name="external" size={11} /></a>;
}

/* -------------------------------------------------------------------------- */
/* Conditions                                                                 */
/* -------------------------------------------------------------------------- */

type Condition = { readonly key: string; readonly tone: "alarm" | "warn" | "info"; readonly title: string; readonly body?: string };

function Conditions({ items }: { readonly items: readonly Condition[] }) {
  if (items.length === 0) return null;
  return <div data-testid="lending-conditions" role="status" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(320px,1fr))", gap: 12 }}>
    {items.map(item => {
      const accent = item.tone === "alarm" ? "var(--loss)" : item.tone === "warn" ? "var(--warn)" : "var(--line-1)";
      return <div key={item.key} role={item.tone === "alarm" ? "alert" : "note"}
        style={{ display: "flex", gap: 10, padding: "12px 14px", borderRadius: "var(--radius-md)", border: `1px solid ${accent}`, background: "var(--surface-sunken)" }}>
        <span style={{ color: item.tone === "info" ? "var(--text-subtle)" : accent, flex: "0 0 auto", marginTop: 1 }}><Icon name={item.tone === "info" ? "info" : "warning"} size={16} /></span>
        <span style={{ display: "grid", gap: 4 }}>
          <span style={{ font: "var(--weight-medium) var(--text-sm)/1.2 var(--font-sans)", color: "var(--ink-1)" }}>{item.title}</span>
          {item.body === undefined ? null : <span style={bodyText}>{item.body}</span>}
        </span>
      </div>;
    })}
  </div>;
}

/* -------------------------------------------------------------------------- */
/* Health                                                                     */
/* -------------------------------------------------------------------------- */

function HealthScale({ nowHf, trigger, target, triggerText, targetText }: {
  readonly nowHf: number | null; readonly trigger: number; readonly target: number; readonly triggerText: string; readonly targetText: string;
}) {
  const lo = 1.0, hi = Math.max(2.0, Math.ceil(target * 1.25 * 10) / 10);
  const at = (value: number) => ((Math.min(hi, Math.max(lo, value)) - lo) / (hi - lo)) * 100;
  const zones = [
    { from: lo, to: trigger, color: "var(--loss)", op: 0.5, k: "risk" },
    { from: trigger, to: target, color: "var(--warn)", op: 0.5, k: "act" },
    { from: target, to: hi, color: "var(--profit)", op: 0.42, k: "safe" },
  ];
  const ticks = [
    { k: "trigger", v: trigger, color: "var(--warn)", cap: `Trigger ${triggerText}` },
    { k: "target", v: target, color: "var(--profit)", cap: `Target ${targetText}` },
    ...(nowHf === null ? [] : [{ k: "you", v: nowHf, color: "var(--ink-1)", cap: `Now ${nowHf.toFixed(2)}` }]),
  ];
  const marks = [{ v: lo, t: "1.00", j: "start" }, { v: trigger, t: triggerText, j: "center" }, { v: target, t: targetText, j: "center" }, { v: hi, t: `>${hi.toFixed(1)}`, j: "end" }];
  return <div style={{ padding: "18px 20px 16px" }}>
    <div style={{ position: "relative", height: 16 }}>
      {marks.map((mark, index) => <span key={index} style={{ position: "absolute", left: `${at(mark.v)}%`, top: 0, transform: mark.j === "start" ? "none" : mark.j === "end" ? "translateX(-100%)" : "translateX(-50%)", ...mono }}>{mark.t}</span>)}
    </div>
    <div role="img" aria-label={`Health factor ${nowHf === null ? "Unavailable" : nowHf.toFixed(2)}. Liquidation below 1.00. Trigger ${triggerText}. Target ${targetText}.`}
      style={{ position: "relative", display: "flex", height: 14, borderRadius: 3, overflow: "hidden" }}>
      {zones.map(zone => <i key={zone.k} style={{ width: `${Math.max(0, at(zone.to) - at(zone.from))}%`, background: zone.color, opacity: zone.op }} />)}
      {ticks.map(tick => <i data-testid={`lending-${tick.k}-marker`} key={tick.k} style={{ position: "absolute", left: `${at(tick.v)}%`, top: 0, bottom: 0, width: 2, marginLeft: -1, background: tick.color }} />)}
    </div>
    <div style={{ display: "flex", flexWrap: "wrap", gap: "8px 22px", marginTop: 10 }}>
      <span style={{ display: "flex", alignItems: "center", gap: 7 }}>
        <i style={{ width: 2, height: 12, background: "var(--loss)" }} />
        <span style={{ font: "var(--weight-medium) var(--text-xs)/1 var(--font-mono)", color: "var(--loss)", letterSpacing: "0.03em" }}>Liquidation below 1.00</span>
      </span>
      {ticks.map(tick => <span key={tick.k} style={{ display: "flex", alignItems: "center", gap: 7 }}>
        <i style={{ width: 2, height: 12, background: tick.color }} />
        <span style={{ font: "var(--weight-medium) var(--text-xs)/1 var(--font-mono)", color: tick.color, letterSpacing: "0.03em" }}>{tick.cap}</span>
      </span>)}
    </div>
    <p style={{ font: "var(--weight-regular) var(--text-md)/1.6 var(--font-sans)", color: "var(--text-muted)", margin: "16px 0 0", textWrap: "pretty" }}>
      Health factor is wallet A&apos;s collateral, discounted by each asset&apos;s liquidation threshold, divided by what it owes.
      At <b style={{ color: "var(--ink-1)" }}>1.00</b> Aave can liquidate wallet A. This guard repays wallet A&apos;s USDC debt from wallet B&apos;s reserve when the factor
      falls below <b style={{ color: "var(--ink-1)" }}>{triggerText}</b>, and stops once it is back at <b style={{ color: "var(--ink-1)" }}>{targetText}</b>.
      An account already liquidatable races bots and usually loses.
    </p>
  </div>;
}

function HealthPanel({ lending, rates }: { readonly lending: LendingPublicView; readonly rates: AaveRates | null }) {
  const nowHf = hfNumber(lending.healthFactor);
  const trigger = hfNumber(lending.settings.triggerHf) ?? 0, target = hfNumber(lending.settings.targetHf) ?? 0;
  // Supply interest of wallet B's vault shares minus wallet A's borrow cost, over everything supplied (A's collateral plus B's vault value), as the BSC strip.
  const vault = Number(formatUnits(BigInt(lending.markedAssetsUsdcRaw ?? lending.suppliedPrincipalUsdcRaw), 6));
  const debt = lending.debtUsdcRaw === undefined ? null : Number(formatUnits(BigInt(lending.debtUsdcRaw), 6));
  const yearly = rates === null || debt === null ? null : vault * rates.supply - debt * rates.borrow;
  const supplied = rates === null ? 0 : rates.collateralUsd + vault;
  const net = yearly === null || supplied <= 0 ? null : yearly / supplied;
  const daily = yearly === null ? null : yearly / 365;
  const facts: readonly (readonly [string, string, string, string?])[] = [
    ["Net APR", percent(net), "Supply interest of the reserve minus wallet A's borrow cost, over everything supplied (wallet A's collateral plus the reserve in the Aave vault). Indicative, at today's rates.",
      net === null ? undefined : net < 0 ? "var(--loss)" : "var(--profit)"],
    ["Daily earning", daily === null ? "Unavailable" : Math.abs(daily) < 0.0001 ? "<0.0001 USDC" : `${daily > 0 ? "+" : ""}${daily.toFixed(4)} USDC`,
      "Net interest per day at today's rates: the reserve's vault yield minus wallet A's USDC borrow cost."],
    ["Supply APR", percent(rates?.supply ?? null), "Aave Equities USDC: the Hub's drawn rate times utilization, less the Hub's liquidity fee. Earned by the reserve in the vault."],
    ["Borrow APR", percent(rates?.borrow ?? null), "Aave Equities USDC drawn rate, plus wallet A's risk premium. Paid on wallet A's USDC debt."],
  ];
  return <Panel fill title="Health factor" testId="lending-health-panel" right={<>
    <span style={{ font: "var(--weight-medium) var(--text-3xl)/1 var(--font-mono)", color: nowHf === null ? "var(--text-subtle)" : nowHf < trigger ? "var(--warn)" : "var(--profit)" }}>{health(lending.healthFactor)}</span>
    {nowHf === null ? null : <StatusBadge pill status={nowHf < trigger ? "warning" : "live"} label={nowHf < trigger ? "Below your trigger" : "Above your trigger"} />}
  </>}>
    <HealthScale nowHf={nowHf} trigger={trigger} target={target} triggerText={threshold(lending.settings.triggerHf)} targetText={threshold(lending.settings.targetHf)} />
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(150px,1fr))", borderTop: "1px solid var(--line-1)", background: "var(--surface-sunken)", marginTop: "auto" }}>
      {facts.map(([name, value, help, color], index) => <span key={name} style={{ display: "grid", gap: 9, alignContent: "start", justifyItems: "center", textAlign: "center", padding: 16, borderRight: index < facts.length - 1 ? "1px solid var(--line-1)" : "none" }}>
        <span style={{ ...label, display: "flex", alignItems: "center", gap: 6 }}>{name}
          <span title={help} style={{ display: "inline-flex", color: "var(--text-subtle)", cursor: "help" }}><Icon name="info" size={13} /></span>
        </span>
        <span style={{ font: "var(--weight-medium) var(--text-xl)/1.1 var(--font-mono)", color: value === "Unavailable" ? "var(--text-subtle)" : color ?? "var(--ink-1)" }}>{value}</span>
      </span>)}
    </div>
  </Panel>;
}

/* -------------------------------------------------------------------------- */
/* Reserve                                                                    */
/* -------------------------------------------------------------------------- */

function ReservePanel({ lending }: { readonly lending: LendingPublicView }) {
  const debt = lending.debtUsdcRaw === undefined ? null : BigInt(lending.debtUsdcRaw);
  const ready = BigInt(lending.availableCashUsdcRaw) + BigInt(lending.withdrawableAssetsUsdcRaw ?? "0");
  const coverage = debt === null || debt === 0n ? null : Number((ready * 10_000n) / debt) / 100;
  const rows: readonly (readonly [React.ReactNode, string, string])[] = [
    ["Liquid in wallet B", stable(lending.cashUsdcRaw), "USDC kept ready for the next repay"],
    [<>Supplied to Aave <img src="/design/protocols/aave.png" alt="Aave" width={14} height={14} style={{ marginLeft: 6, verticalAlign: "middle", objectFit: "contain" }} /></>,
      stable(lending.suppliedPrincipalUsdcRaw), "Equities USDC vault · earns while it waits"],
  ];
  return <Panel fill title="Rescue reserve" testId="lending-reserve-panel" right={<span style={mono}>{short(lending.wallet.toLowerCase())} · WALLET B</span>}>
    <div style={{ padding: 16, display: "grid", gap: 14, alignContent: "start", height: "100%" }}>
      <div style={{ display: "grid", gap: 6 }}>
        <span style={label}><strong>Reserve budget</strong></span>
        <span style={{ font: "var(--weight-medium) var(--text-3xl)/1 var(--font-mono)", color: "var(--ink-1)" }}>{stable(lending.budgetUsdcRaw)}</span>
        <span style={mono}>{lending.settings.liquidBps / 100}% kept liquid · the rest supplied to Aave</span>
      </div>
      <div style={{ display: "grid", gap: 8 }}>
        <span style={label}>Coverage of wallet A&apos;s debt</span>
        {coverage === null ? <span style={{ ...val, color: "var(--text-subtle)" }}>{debt === null ? "Unavailable" : "No USDC debt"}</span> : <>
          <span style={val}>{coverage.toFixed(1)}%</span>
          <div style={{ height: 6, borderRadius: 3, background: "var(--raised-3)", overflow: "hidden" }}>
            <i style={{ display: "block", height: "100%", width: `${Math.min(100, Math.max(0, coverage))}%`, background: "var(--cat-health)" }} />
          </div>
          <span style={mono}>{lending.withdrawableAssetsUsdcRaw === null ? "liquid USDC only · vault withdrawal capacity unavailable" : "liquid USDC plus what the vault can pay now"}</span>
        </>}
      </div>
      <div style={{ display: "grid", gap: 11, paddingTop: 12, borderTop: "1px solid var(--line-1)" }}>
        {rows.map(([name, value, note], index) => <span key={index} style={{ display: "grid", gridTemplateColumns: "1fr auto", gap: 3 }}>
          <span style={bodyText}>{name}</span><span style={val}>{value}</span>
          <span style={{ ...mono, gridColumn: "1 / -1" }}>{note}</span>
        </span>)}
        <span style={{ display: "grid", gridTemplateColumns: "1fr auto", gap: 3, paddingTop: 11, borderTop: "1px solid var(--line-1)" }}>
          <span style={bodyText}>Spending approvals</span>
          <span style={val}>Vault {stable(lending.earnAllowanceRaw)} · Giver {stable(lending.repayAllowanceRaw)}</span>
        </span>
      </div>
    </div>
  </Panel>;
}

/* -------------------------------------------------------------------------- */
/* The guarded account's position                                             */
/* -------------------------------------------------------------------------- */

const POSITION_COLS = "minmax(160px,1.2fr) minmax(0,1fr) minmax(0,0.8fr) 140px";

function PositionPanel({ lending }: { readonly lending: LendingPublicView }) {
  const collaterals = lending.collaterals ?? [];
  const giver = lending.giverEnabled === undefined ? "Unavailable" : lending.giverEnabled ? "Enabled" : "Disabled";
  return <Panel title="Guarded account position" label="Guarded account" testId="lending-position" right={<>
    <span style={mono}>{short(lending.borrower)}</span>
    <a href={`https://basescan.org/address/${lending.borrower}`} target="_blank" rel="noopener noreferrer"
      className="fl-btn fl-btn--ghost fl-btn--sm" style={{ gap: "var(--space-3)", textDecoration: "none" }}>BaseScan<Icon name="external" size={13} /></a>
  </>}>
    <div className="fl-row__head" style={{ gridTemplateColumns: POSITION_COLS }}>
      <span>Asset</span><span>Amount</span><span>Role</span><span style={{ justifySelf: "end" }}>Guard</span>
    </div>
    {collaterals.length === 0
      ? <div style={{ padding: 16, color: "var(--text-subtle)" }}>No supported collateral was reported.</div>
      : collaterals.map(asset => <div key={asset.address} className="fl-row" style={{ gridTemplateColumns: POSITION_COLS, cursor: "default", alignItems: "center" }}>
        <span style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
          <TokenIcon symbol={asset.symbol} src={BASE_STOCK_ICONS[asset.address.toLowerCase()] ?? null} size={24} />
          <span style={{ display: "grid", gap: 4 }}>
            <span style={{ font: "var(--weight-medium) var(--text-sm)/1 var(--font-sans)", color: "var(--ink-1)" }}>{asset.symbol}</span>
            <span style={mono}>Aave Equities</span>
          </span>
        </span>
        <span style={val}>{formatUnits(BigInt(asset.amountRaw), asset.decimals)} {asset.symbol}</span>
        <span style={mono}>COLLATERAL</span>
        <span style={{ justifySelf: "end" }}><StatusBadge pill status="paused" label="Kept by wallet A" /></span>
      </div>)}
    <div className="fl-row" style={{ gridTemplateColumns: POSITION_COLS, cursor: "default", alignItems: "center" }}>
      <span style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
        <TokenIcon symbol="USDC" src="/design/protocols/usdc.png" size={24} />
        <span style={{ display: "grid", gap: 4 }}>
          <span style={{ font: "var(--weight-medium) var(--text-sm)/1 var(--font-sans)", color: "var(--ink-1)" }}>USDC</span>
          <span style={mono}>Aave Equities</span>
        </span>
      </span>
      <span style={val}>{stable(lending.debtUsdcRaw)}</span>
      <span style={mono}>DEBT</span>
      <span style={{ justifySelf: "end" }}><StatusBadge pill status={lending.giverEnabled === false ? "warning" : "live"} label={lending.giverEnabled === false ? "Not repayable" : "Guarded"} /></span>
    </div>
    <div style={{ display: "flex", gap: 20, flexWrap: "wrap", padding: "12px 16px", borderTop: "1px solid var(--line-1)", background: "var(--surface-sunken)", ...mono }}>
      <span>WALLET A {lending.borrower}</span>
      <span>AAVE GIVER {giver.toUpperCase()}</span>
      <span>{lending.observationAt === undefined ? "Last observation unavailable" : <>Block {lending.observationBlock} · <time dateTime={new Date(lending.observationAt).toISOString()}>{new Date(lending.observationAt).toISOString()}</time></>}</span>
    </div>
  </Panel>;
}

/* -------------------------------------------------------------------------- */
/* Activity                                                                   */
/* -------------------------------------------------------------------------- */

function ActivityPanel({ lending }: { readonly lending: LendingPublicView }) {
  const history = [...lending.history].reverse();
  return <Panel title="Repayment history and reserve activity" label="Repayment history" testId="lending-activity"
    right={<span style={mono}>{`${lending.history.length} EVENT${lending.history.length === 1 ? "" : "S"} · VERIFIED ON BASE`}</span>}>
    <div style={{ padding: "8px 20px 16px", display: "grid", gap: 8 }}>
      {lending.pending === null ? null : <div data-testid="lending-pending" style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", padding: "10px 0", borderBottom: "1px solid var(--line-1)" }}>
        <StatusBadge pill status={lending.pending.stage === "held" ? "warning" : "pending"} label={words(lending.pending.stage)} />
        <span style={{ font: "var(--weight-medium) var(--text-sm)/1.2 var(--font-sans)", color: "var(--ink-1)" }}>Current step {lending.pending.kind.replace(/-/gu, " ")} · {lending.pending.stage}</span>
        {lending.pending.hash === null ? null : <span style={mono}><Tx hash={lending.pending.hash} /></span>}
      </div>}
      {lending.pendingWitnesses === 0 ? null : <p data-testid="lending-provisional" style={mono}>{lending.pendingWitnesses} verified on Base · Awaiting finality</p>}
      {history.length === 0 ? <span style={{ color: "var(--text-subtle)", padding: "8px 0" }}>No verified reserve activity yet.</span>
        : history.map(event => <ActivityRow key={event.id} timeline
          title={words(event.kind)}
          detail={`Block ${event.block.number}${event.repaidUsdcRaw === "0" ? "" : ` · Repaid ${stable(event.repaidUsdcRaw)}`} · ${event.finalized ? "Finalized" : "Verified on Base"}`}
          tone={event.repaidUsdcRaw !== "0" ? "profit" : "default"}
          time={new Date(Number(event.block.timestamp) * 1_000).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}
          txHash={short(event.hash)}
          href={`https://basescan.org/tx/${event.hash}`} />)}
    </div>
  </Panel>;
}

/* -------------------------------------------------------------------------- */
/* The page body                                                              */
/* -------------------------------------------------------------------------- */

type Tab = "Overview" | "Run log" | "Reserve";

export function LendingPublicBody({ lending, refresh }: { lending: LendingPublicView; refresh(): void }) {
  const [tab, setTab] = React.useState<Tab>("Overview");
  const rates = useAaveRates(lending.borrower);
  const note = lendingReason(lending.reason);
  const conditions: Condition[] = [];
  if (lending.giverEnabled === false) conditions.push({ key: "giver", tone: "alarm", title: "Aave Giver disabled", body: "Aave Giver is disabled. Re-enable it from wallet A to allow rescues." });
  if (note !== null) conditions.push({ key: "reason", tone: lending.phase === "held" ? "alarm" : "warn", title: phases[lending.phase], body: note });
  if (lending.phase === "partially-retired") conditions.push({ key: "partial", tone: "warn", title: "Vault shares remain", body: "Vault shares remain in wallet B. Check withdrawal capacity before continuing retirement." });

  return <div data-testid="lending-public-body" style={{ display: "grid", gap: 16 }}>
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(175px,1fr))", gap: 16 }}>
      <MetricTile label="Health factor" value={health(lending.healthFactor)} />
      <MetricTile label="Outstanding debt" value={stable(lending.debtUsdcRaw)} />
      <MetricTile label="Available USDC" value={stable(lending.availableCashUsdcRaw)} />
      <MetricTile label="Net yield" value={signed(lending.netYieldUsdcRaw)} tone={tone(lending.netYieldUsdcRaw)} />
    </div>

    <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
      <SegmentedToggle options={["Overview", "Run log", "Reserve"]} value={tab} onChange={(next: Tab) => setTab(next)} />
      <StatusBadge pill status={phaseStatus[lending.phase]} label={phases[lending.phase]} />
      {lending.pendingWitnesses === 0 ? null : <span style={mono}>{lending.pendingWitnesses} awaiting finality</span>}
      <span style={{ marginLeft: "auto" }}><Button variant="ghost" size="sm" icon={<Icon name="refresh" size={13} />} onClick={refresh}>Refresh</Button></span>
    </div>

    {tab === "Overview" ? <>
      <Conditions items={conditions} />
      <div className="fl-lending-split" style={{ display: "grid", gridTemplateColumns: "minmax(0,1.9fr) minmax(300px,1fr)", gap: 16, alignItems: "stretch" }}>
        <HealthPanel lending={lending} rates={rates} />
        <ReservePanel lending={lending} />
      </div>
      <PositionPanel lending={lending} />
    </> : null}

    {tab === "Run log" ? <ActivityPanel lending={lending} /> : null}

    {tab === "Reserve" ? <>
      <Panel title="Guard rules" testId="lending-rules">
        <Cells rows={[
          ["Act below HF", threshold(lending.settings.triggerHf)],
          ["Restore to HF", threshold(lending.settings.targetHf)],
          ["Max repay per event", stable(lending.settings.maxRepayUsdcRaw)],
          ["Cooldown", `${lending.settings.cooldownSeconds} seconds`],
          ["Gas reserved for", `${lending.settings.rescueCount} rescue${lending.settings.rescueCount === 1 ? "" : "s"}`],
          ["Funding address (wallet B)", lending.wallet],
        ]} />
      </Panel>
      <Panel title="Repay reserve" label="Repay reserve" testId="lending-reserve-accounting" right={<span style={mono}>AAVE V4 EQUITIES</span>}>
        <Cells min={180} rows={[
          ["Total reserve budget", stable(lending.budgetUsdcRaw)],
          ["Initial liquid split", `${lending.settings.liquidBps / 100}%`],
          ["Tracked liquid USDC", stable(lending.cashUsdcRaw)],
          ["Available liquid USDC", stable(lending.availableCashUsdcRaw)],
          ["Supplied principal", stable(lending.suppliedPrincipalUsdcRaw)],
          ["Remaining vault shares", `${lending.sharesRaw} raw units`],
          ["Remaining cost basis", stable(lending.costBasisUsdcRaw)],
          ["Value of remaining shares", stable(lending.markedAssetsUsdcRaw)],
          ["Withdrawable now", stable(lending.withdrawableAssetsUsdcRaw)],
          ["Realized yield", signed(lending.realizedYieldUsdcRaw)],
          ["Actual debt repaid", stable(lending.repaidUsdcRaw)],
          ["Actual reserve spent repaying", stable(lending.repaySpendUsdcRaw)],
          ["Capital returned to wallet B", stable(lending.returnedUsdcRaw)],
        ]} />
      </Panel>
    </> : null}
  </div>;
}
