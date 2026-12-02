"use client";

import { formatUnits } from "viem";
import { Button, Icon, MetricTile } from "@/design-system";
import { lendingReason, type LendingPublicView } from "@/lib/agenticLending";
import { BASE_STOCK_ICONS } from "@/lib/baseStockIcons";
import { TokenIcon } from "@/components/TokenIcon";

const stable = (value: string | null | undefined) => value == null ? "Unavailable" : `${formatUnits(BigInt(value), 6)} USDC`;
const health = (value: string | null | undefined) => value == null ? "Unavailable" : Number(formatUnits(BigInt(value), 18)).toFixed(2);
const threshold = (value: string) => {
  const [whole, fraction = ""] = formatUnits(BigInt(value), 18).split(".");
  return `${whole}.${fraction.padEnd(2, "0")}`;
};
const signed = (value: string | null) => value !== null && BigInt(value) > 0n ? `+${stable(value)}` : stable(value);
const tone = (value: string | null) => value === null || value === "0" ? "flat" : BigInt(value) < 0n ? "loss" : "profit";
const phases: Record<LendingPublicView["phase"], string> = {
  "awaiting-placement": "Awaiting reserve placement", arming: "Placing the reserve", armed: "Guard active", rescuing: "Rescue in progress",
  held: "Guard held", retiring: "Returning the reserve", "partially-retired": "Partially retired", closed: "Guard closed",
};

function HealthMeter({ lending }: { lending: LendingPublicView }) {
  const { healthFactor, settings } = lending;
  const current = healthFactor == null ? null : Number(formatUnits(BigInt(healthFactor), 18));
  const trigger = Number(formatUnits(BigInt(settings.triggerHf), 18)), target = Number(formatUnits(BigInt(settings.targetHf), 18));
  const end = Math.max(2, Math.min(target * 1.15, 5));
  const at = (value: number) => Math.min(100, Math.max(0, value / end * 100));
  return <div style={{ display: "grid", gap: 8, padding: 16 }}>
    <div role="img" aria-label={`Health factor ${health(healthFactor)}. Liquidation below 1.00. Trigger ${threshold(settings.triggerHf)}. Target ${threshold(settings.targetHf)}.`}
      style={{ background: "var(--surface-sunken)", borderRadius: 6, height: 12, position: "relative" }}>
      <span aria-hidden="true" style={{ position: "absolute", inset: `0 ${100 - at(1)}% 0 0`, background: "var(--loss)", opacity: 0.35, borderRadius: "6px 0 0 6px" }} />
      {[{ label: "trigger", value: trigger, color: "var(--warn)" }, { label: "target", value: target, color: "var(--profit)" },
        ...(current === null ? [] : [{ label: "current", value: current, color: "var(--ink-1)" }])].map(marker => <span key={marker.label} aria-hidden="true"
        style={{ position: "absolute", left: `${at(marker.value)}%`, width: 3, height: 18, top: -3, background: marker.color }} />)}
    </div>
    <div style={{ display: "flex", flexWrap: "wrap", gap: 16 }}><span>Liquidation below 1.00</span><span style={{ color: "var(--warn)" }}>Trigger {threshold(settings.triggerHf)}</span>
      <span style={{ color: "var(--profit)" }}>Target {threshold(settings.targetHf)}</span></div>
  </div>;
}

export function LendingPublicBody({ lending, refresh }: { lending: LendingPublicView; refresh(): void }) {
  const note = lendingReason(lending.reason);
  return <div data-testid="lending-public-body" style={{ display: "grid", gap: 16 }}>
    <div className="fl-trade-metrics">
      <MetricTile label="Health factor" value={health(lending.healthFactor)} />
      <MetricTile label="Outstanding debt" value={stable(lending.debtUsdcRaw)} />
      <MetricTile label="Available USDC" value={stable(lending.availableCashUsdcRaw)} />
      <MetricTile label="Net yield" value={signed(lending.netYieldUsdcRaw)} tone={tone(lending.netYieldUsdcRaw)} />
    </div>
    <section className="fl-trade-table" aria-label="Guarded account">
      <header className="fl-trade-table__bar"><span>Guarded account</span><Button variant="ghost" size="sm" icon={<Icon name="refresh" size={13} />} onClick={refresh}>Refresh</Button></header>
      <div className="fl-trade-message" role="status">
        <p>{phases[lending.phase]}</p>
        {note === null ? null : <p>{note}</p>}
        {lending.giverEnabled === false ? <p>Aave Giver is disabled. Re-enable it from wallet A to allow rescues.</p> : null}
        {lending.phase === "partially-retired" ? <p>Vault shares remain in wallet B. Check withdrawal capacity before continuing retirement.</p> : null}
      </div>
      <dl className="fl-trade-budget__facts" style={{ overflowWrap: "anywhere" }}>
        <div><dt>Protected address (wallet A)</dt><dd>{lending.borrower}</dd></div>
        <div><dt>Funding address (wallet B)</dt><dd>{lending.wallet}</dd></div>
        <div><dt>Aave Giver</dt><dd>{lending.giverEnabled === undefined ? "Unavailable" : lending.giverEnabled ? "Enabled" : "Disabled"}</dd></div>
        <div><dt>Last observation</dt><dd>{lending.observationAt === undefined ? "Unavailable" : <>Block {lending.observationBlock} · <time dateTime={new Date(lending.observationAt).toISOString()}>{new Date(lending.observationAt).toISOString()}</time></>}</dd></div>
        <div><dt>Max repay per event</dt><dd>{stable(lending.settings.maxRepayUsdcRaw)}</dd></div>
        <div><dt>Cooldown</dt><dd>{lending.settings.cooldownSeconds} seconds</dd></div>
      </dl>
      <HealthMeter lending={lending} />
      <div style={{ padding: 16 }}>
        <p>Collateral held by wallet A</p>
        {lending.collaterals?.length ? <ul style={{ display: "grid", gap: 6, paddingTop: 8 }}>
          {lending.collaterals.map(asset => <li key={asset.address} style={{ display: "flex", alignItems: "center", gap: 7 }}>
            <TokenIcon symbol={asset.symbol} src={BASE_STOCK_ICONS[asset.address.toLowerCase()] ?? null} /> {formatUnits(BigInt(asset.amountRaw), asset.decimals)} {asset.symbol}
          </li>)}
        </ul> : <p>No supported collateral was reported.</p>}
      </div>
    </section>
    <section className="fl-trade-table" aria-label="Repay reserve">
      <header className="fl-trade-table__bar">Repay reserve · Aave V4 Equities</header>
      <dl className="fl-trade-budget__facts">
        <div><dt>Total reserve budget</dt><dd>{stable(lending.budgetUsdcRaw)}</dd></div>
        <div><dt>Initial liquid split</dt><dd>{lending.settings.liquidBps / 100}%</dd></div>
        <div><dt>Tracked liquid USDC</dt><dd>{stable(lending.cashUsdcRaw)}</dd></div>
        <div><dt>Available liquid USDC</dt><dd>{stable(lending.availableCashUsdcRaw)}</dd></div>
        <div><dt>Supplied principal</dt><dd>{stable(lending.suppliedPrincipalUsdcRaw)}</dd></div>
        <div><dt>Remaining vault shares</dt><dd>{lending.sharesRaw} raw units</dd></div>
        <div><dt>Remaining cost basis</dt><dd>{stable(lending.costBasisUsdcRaw)}</dd></div>
        <div><dt>Value of remaining shares</dt><dd>{stable(lending.markedAssetsUsdcRaw)}</dd></div>
        <div><dt>Withdrawable now</dt><dd>{stable(lending.withdrawableAssetsUsdcRaw)}</dd></div>
        <div><dt>Realized yield</dt><dd>{signed(lending.realizedYieldUsdcRaw)}</dd></div>
        <div><dt>Actual debt repaid</dt><dd>{stable(lending.repaidUsdcRaw)}</dd></div>
        <div><dt>Actual reserve spent repaying</dt><dd>{stable(lending.repaySpendUsdcRaw)}</dd></div>
        <div><dt>Capital returned to wallet B</dt><dd>{stable(lending.returnedUsdcRaw)}</dd></div>
        <div><dt>Verified gas spent</dt><dd>{formatUnits(BigInt(lending.gasSpentWei), 18)} ETH{lending.unknownGasReceipts === 0 ? "" : " · Some gas receipts are unavailable"}</dd></div>
        <div><dt>Outstanding spending approvals</dt><dd>Vault {stable(lending.earnAllowanceRaw)} · Giver {stable(lending.repayAllowanceRaw)}</dd></div>
      </dl>
    </section>
    <section className="fl-trade-table" aria-label="Repayment history">
      <header className="fl-trade-table__bar">Repayment history and reserve activity</header>
      <div style={{ display: "grid", gap: 8, padding: 16 }}>
        {lending.pending === null ? null : <p data-testid="lending-pending">Current step {lending.pending.kind.replace(/-/gu, " ")} · {lending.pending.stage}
          {lending.pending.hash === null ? null : <> · <Tx hash={lending.pending.hash} /></>}</p>}
        {lending.pendingWitnesses === 0 ? null : <p data-testid="lending-provisional">{lending.pendingWitnesses} verified on Base · Awaiting finality</p>}
        {lending.history.length === 0 ? <p>No verified reserve activity yet.</p> : <ul style={{ display: "grid", gap: 6 }}>
          {[...lending.history].reverse().map(event => <li key={event.id}>{event.kind.replace(/-/gu, " ")} · Block {event.block.number}
            {event.repaidUsdcRaw === "0" ? null : <> · Repaid {stable(event.repaidUsdcRaw)}</>} · {event.finalized ? "Finalized" : "Verified on Base"} · <Tx hash={event.hash} /></li>)}
        </ul>}
      </div>
    </section>
  </div>;
}

function Tx({ hash }: { hash: string }) {
  return <a href={`https://basescan.org/tx/${hash}`} target="_blank" rel="noopener noreferrer">View transaction</a>;
}
