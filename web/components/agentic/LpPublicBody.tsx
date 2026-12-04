"use client";
/* The Base LP agent page body: the BSC LP agent page (`components/agent/LpAgentDetail.tsx` on BSC) ported 1:1, its tiles, its
   Overview and Run log tabs, its Positions panel with the row's In range badge, the Range button and the liquidity chart under the
   row, and its run log. Copied, not imported, and fed by the public `lp` block and the hire's own settings instead of the BSC
   owner view. What Base forces (operator 2026-12-04, "port 1:1 from BSC, as long as the data reads right"):
   - amounts are raw chain units of the block (USDC 6, stock 8); a position's value and legs are computed from its liquidity at
     the pool price (`lpPositionAmounts`), display only; a figure with no source is a hyphen, never invented;
   - before the NFT exists the row shows the hire's opening range as BSC's "Opening reference" (from `hireTemplate`);
   - Fee APR, Farm APR and PnL have no source on Base (positions are never staked), so they read "-"; BSC's Dust tile shows the
     block's residual assets; the block's other facts sit under the row;
   - in range and the pool price come from the public pool read the Deploy form uses, the chart from the `base-lp` liquidity read;
   - no owner action on this read-only page (BSC Withdraw is a passkey action); NFT and transaction links go to basescan. */
import * as React from "react";
import { formatUnits } from "viem";
import { Button, Icon, MetricTile, SegmentedToggle, StatusBadge } from "@/design-system";
import { PairIcons } from "@/components/TokenIcon";
import { LiquidityChart } from "@/components/lp/LiquidityChart";
import { useBaseLpMarket } from "@/components/deploy/useBaseLpMarket";
import { BASE_GRID_NFPM, BASE_GRID_STOCKS, gridLaneUsdcText, gridStockText } from "@/lib/agenticGrid";
import { BASE_USDC_ICON, baseStockIcon } from "@/lib/baseStockIcons";
import { LP_ORIENTATION, LP_SPACING, lpPositionAmounts, lpPriceText, lpSpotPrice, lpStatusNote,
  type LpAmounts, type LpHireSettings, type LpPublicView } from "@/lib/agenticLp";
import { formatPrice } from "@/lib/lp/range";

const DUST_EXPLAINER = "Assets the last mint could not add to the position. They stay in the Bankr Wallet and are added back on the next rebalance or compound.";
const words = (code: string) => code.replaceAll("-", " ");
const usdc = (raw: string) => `${formatUnits(BigInt(raw), 6)} USDC`;
const num = (value: number, digits: number) => value.toLocaleString("en-US", { maximumFractionDigits: digits });

function legs(value: LpAmounts | null, symbol: string): string {
  return value === null ? "Unavailable" : `${usdc(value.amount0)} · ${gridStockText(value.amount1, symbol)}`;
}

/** BSC `InfoHint`: an info button with a hover or tap tooltip. */
function InfoHint({ text }: { text: string }) {
  const [open, setOpen] = React.useState(false);
  return <span style={{ position: "relative", display: "inline-flex" }} onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}>
    <button type="button" aria-label={text} title={text} onFocus={() => setOpen(true)} onBlur={() => setOpen(false)} onClick={() => setOpen((value) => !value)}
      style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 18, height: 18, padding: 0, borderRadius: 999,
        border: "1px solid var(--line-1)", background: "transparent", color: "var(--text-subtle)", cursor: "help" }}><Icon name="info" size={11} /></button>
    {open ? <span role="tooltip" style={{ position: "absolute", top: "calc(100% + 8px)", left: 0, zIndex: 30, width: 260, padding: "10px 12px",
      borderRadius: "var(--radius-sm)", border: "1px solid var(--border-card)", background: "var(--surface-card)", boxShadow: "0 8px 24px rgb(0 0 0 / 0.45)",
      font: "var(--weight-regular) var(--text-xs)/1.5 var(--font-sans)", color: "var(--ink-1)", textTransform: "none", letterSpacing: "normal",
      whiteSpace: "normal", textAlign: "left" }}>{text}</span> : null}
  </span>;
}

function Panel({ children }: { children: React.ReactNode }) {
  return <section style={{ border: "1px solid var(--border-card)", borderRadius: "var(--radius-md)", background: "var(--surface-card)", overflow: "auto" }}>
    {children}
  </section>;
}

const COLUMNS = "minmax(240px,1.5fr) 0.8fr minmax(210px,1.5fr) 0.7fr 0.7fr 0.8fr 100px 130px";
const txLink = (tx: string | null | undefined) => tx ? <a href={`https://basescan.org/tx/${tx}`} target="_blank" rel="noreferrer" title="Latest recorded transaction"
  className="fl-btn fl-btn--ghost fl-btn--sm" style={{ gap: 5, textDecoration: "none" }}>Tx <Icon name="external" size={12} /></a> : null;

export function LpPublicBody({ lp, capital, hire = null, refresh }: { lp: LpPublicView; capital: string | null; hire?: LpHireSettings | null; refresh(): void }) {
  const { position, phase, lastAction, transactions, pending, pendingWitnesses } = lp;
  const [tab, setTab] = React.useState("Overview");
  const [expanded, setExpanded] = React.useState(true);
  const stock = lp.stock.toLowerCase();
  const symbol = BASE_GRID_STOCKS.find((item) => item.address === stock)?.symbol ?? "Stock";
  const statusNote = lpStatusNote(lp);
  const { market } = useBaseLpMarket(stock);
  // BSC: the live range once the NFT exists, the opening reference before it.
  const range = position !== null ? { tickLower: position.tickLower, tickUpper: position.tickUpper, live: true }
    : hire !== null ? { tickLower: hire.tickLower, tickUpper: hire.tickUpper, live: false } : null;
  const inside = range === null || market === null ? null : market.tick >= range.tickLower && market.tick < range.tickUpper;
  const price = market === null ? null : lpSpotPrice(market);
  const amounts = position === null || market === null ? null : lpPositionAmounts(position.liquidity, position.tickLower, position.tickUpper, market.sqrtPriceX96);
  const value = amounts === null || price === null ? null : amounts.usdc + amounts.stock * price;
  const split = amounts === null || price === null || value === null || value <= 0 ? null : Math.round((amounts.usdc / value) * 1000) / 10;
  const feesValue = price === null ? null : Number(formatUnits(BigInt(lp.claimedFees.amount0), 6)) + Number(formatUnits(BigInt(lp.claimedFees.amount1), 8)) * price;
  const geometry = market === null ? null : {
    spacing: LP_SPACING, currentTick: market.tick, currentTickAsOfMs: market.blockTimestampMs,
    orientation: { ...LP_ORIENTATION, symbol0: "USDC", symbol1: symbol }, display: { invert: false },
  };
  const above = range !== null && market !== null && market.tick < range.tickLower; // USDC is token0: a lower tick is a higher price.
  const through = range === null || market === null ? null
    : Math.round(100 * (1 - (market.tick - range.tickLower) / (range.tickUpper - range.tickLower)));
  const latestTx = transactions.at(-1)?.hash ?? null;

  return <div data-testid="lp-public-body">
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(175px,1fr))", gap: 12, marginBottom: 24 }}>
      <MetricTile label="Delegated" value={gridLaneUsdcText(capital)} />
      <MetricTile label="Execution model" value="Custom"
        note={hire === null ? undefined : `${hire.arMode === "swapless" ? "Wait for re-entry" : "Both ways"} · Auto-compound ${hire.acEnabled ? "on" : "off"}`} />
      <MetricTile label="PnL since hire" value="-" title="Not tracked on Base" note="Not tracked" />
      <MetricTile label="Fees earned" value={feesValue === null ? "-" : `${num(feesValue, 4)} USDC`} note={legs(lp.claimedFees, symbol)}
        title="Fees collected, valued at the pool price" />
      <MetricTile label={<span style={{ display: "flex", alignItems: "center", gap: 6 }}>Dust <InfoHint text={DUST_EXPLAINER} /></span>}
        value={<span style={{ font: "var(--weight-medium) var(--text-lg)/1.3 var(--font-mono)", overflowWrap: "anywhere" }}>{legs(lp.residual, symbol)}</span>} />
    </div>

    <div style={{ marginBottom: 16 }}>
      <SegmentedToggle options={["Overview", "Run log"]} value={tab} onChange={setTab} />
    </div>

    {statusNote === null ? null : <p className="fl-trade-message" role="status" data-testid="lp-status-note" style={{ marginBottom: 16 }}>{statusNote}</p>}

    {tab === "Run log" ? <Panel>
      <div data-testid="lp-run-log" style={{ padding: 16, maxHeight: 520, overflowY: "auto" }}>
        {pending == null ? null : <div style={{ padding: "12px 0", borderBottom: "1px solid var(--line-1)" }}>
          <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
            <strong>{words(pending.kind)}</strong><small>· {pending.status}</small>
          </div>
          <div>Current step{pendingWitnesses === undefined || pendingWitnesses === 0 ? "" : ` · ${pendingWitnesses} verified on Base · Awaiting finality`}</div>
          {txLink(pending.hash)}
        </div>}
        {[...transactions].reverse().map(({ kind, hash }, index) => <div key={`${hash}-${index}`} style={{ padding: "12px 0", borderBottom: "1px solid var(--line-1)" }}>
          <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}><strong>{words(kind)}</strong></div>
          <div>Recorded on Base</div>
          <a href={`https://basescan.org/tx/${hash}`} target="_blank" rel="noreferrer" className="fl-btn fl-btn--ghost fl-btn--sm" style={{ gap: 5, textDecoration: "none" }}>Tx <Icon name="external" size={12} /></a>
        </div>)}
        {pending == null && transactions.length === 0 ? <div title="no recorded activity">-</div> : null}
      </div>
    </Panel> : <Panel>
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, padding: 16, borderBottom: "1px solid var(--line-1)", flexWrap: "wrap" }}>
        <span>Positions</span>
        {pending == null ? null : <span data-testid="lp-pending" style={{ font: "var(--type-mono-xs)", color: "var(--text-subtle)" }}>
          CURRENT STEP {words(pending.kind)} · {pending.status}
          {pending.hash === null ? null : <> · <a href={`https://basescan.org/tx/${pending.hash}`} target="_blank" rel="noopener noreferrer">View transaction</a></>}
          {pendingWitnesses === undefined || pendingWitnesses === 0 ? null : <span data-testid="lp-provisional" style={{ color: "var(--warn)" }}> · {pendingWitnesses} verified on Base · Awaiting finality</span>}
        </span>}
        <Button size="sm" variant="ghost" onClick={refresh}>Refresh</Button>
      </header>

      <div role="table" style={{ minWidth: 1020 }}>
        <div role="row" className="fl-row__head" style={{ gridTemplateColumns: COLUMNS }}>
          {["Position", "Value", "Liquidity", "Fee APR", "Farm APR", "Fees earned", "Range", "Actions"].map((h) => <span role="columnheader" key={h}
            style={{ textAlign: h === "Range" ? "center" : h === "Actions" ? "right" : "left" }}>{h}</span>)}
        </div>
        <div role="rowgroup">
          <div role="row" className="fl-row" data-testid="lp-position-row" style={{ gridTemplateColumns: COLUMNS, alignItems: "center" }}>
            <div role="cell">
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <PairIcons token0={{ src: baseStockIcon(stock), symbol }} token1={{ src: BASE_USDC_ICON, symbol: "USDC" }} />
                <strong>{symbol}/USDC</strong>
                <StatusBadge pill status={inside === true ? "live" : inside === false ? "warning" : "paused"}
                  label={inside === true ? "In range" : inside === false ? "Out of range" : range === null ? words(phase) : "Loading…"} />
              </div>
              <small style={{ color: "var(--text-subtle)" }}>
                {position === null ? words(phase) : <a className="fl-lp-nft-link" href={`https://basescan.org/nft/${BASE_GRID_NFPM}/${position.tokenId}`} target="_blank" rel="noreferrer">#{position.tokenId}</a>}
                {" · Aerodrome Slipstream"}
              </small>
            </div>
            <div role="cell" title={value === null ? "Value is read once the position is open" : "Liquidity valued at the pool price"}>
              {value === null ? "-" : `${num(value, 2)} USDC`}
            </div>
            <div role="cell">
              {amounts === null ? <div title={position === null ? "waiting for the agent to record this position's NFT" : "pool price unavailable"}>-</div> : <>
                <div>{num(amounts.usdc, 3)} USDC / {num(amounts.stock, 6)} {symbol}</div>
                <small style={{ color: "var(--text-subtle)", display: "block", maxWidth: 230 }}>{split === null ? "split unavailable" : `${split}% / ${(100 - split).toFixed(1)}%`}</small>
              </>}
            </div>
            <div role="cell" title="Not tracked on Base">-</div>
            <div role="cell" title="Positions are never staked">-</div>
            <div role="cell" title="Unclaimed fees (estimate)">{lp.fees === null ? "-" : legs(lp.fees, symbol)}</div>
            <div role="cell" style={{ display: "flex", justifyContent: "center", alignItems: "center" }}>
              <Button variant="ghost" size="sm" className="fl-lp-range-toggle" disabled={range === null}
                title={expanded ? "Hide liquidity chart" : "View liquidity chart"} aria-expanded={expanded} aria-label="Range" aria-pressed={expanded}
                onClick={() => setExpanded(!expanded)}>
                <Icon name="lp-rebalance" size={24} />
                <span>{expanded ? "Hide chart" : "View chart"}</span>
              </Button>
            </div>
            <div role="cell" style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 4 }}>
              {txLink(latestTx) ?? "-"}
            </div>
          </div>

          {expanded && range !== null ? <div data-testid="lp-chart" style={{ padding: 16, borderTop: "1px solid var(--line-1)" }}>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 12 }}>
              <span>{range.live ? "Current range" : "Opening reference"}</span>
            </div>
            <LiquidityChart source="base-lp" showSnapshot={false} poolAddress={lp.pool.toLowerCase()} geometry={geometry}
              range={{ mode: range.live ? "live" : "reference", tickLower: range.tickLower, tickUpper: range.tickUpper }}
              legend={{ range: range.live ? "position range" : "opening reference" }} />
            <div style={{ display: "flex", justifyContent: "space-between", gap: 12, marginTop: 12, flexWrap: "wrap" }}>
              <span>MIN {lpPriceText(range.tickUpper)} · MAX {lpPriceText(range.tickLower)} USDC/{symbol}</span>
              <span>{hire === null ? "- rotation settings unavailable" : hire.arMode === "swapless" ? "Wait for re-entry" : "Both ways"}</span>
              <span>Compounded {legs(lp.compounded, symbol)}</span>
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 16, marginTop: 12, font: "var(--type-mono-xs)" }}>
              {inside === null ? <span>RANGE NOT READ</span> : inside ? <span>{through}% THROUGH BAND</span> : <>
                <span>OUT OF RANGE · {above ? "ABOVE BAND" : "BELOW BAND"}</span>
                {hire === null ? null : <span>{hire.arMode === "swapless" ? "AUTO-REBALANCE ON · WAIT FOR RE-ENTRY" : "AUTO-REBALANCE ON"}{hire.holdMinutes === null ? "" : ` · cooldown ${hire.holdMinutes}m`}</span>}
                <span>NOT EARNING FEES</span>
              </>}
              {price === null ? null : <span>POOL {formatPrice(price)} USDC</span>}
            </div>
          </div> : null}
        </div>
      </div>

      <dl data-testid="lp-facts" style={{ display: "flex", flexWrap: "wrap", gap: "8px 24px", margin: 0, padding: 16, borderTop: "1px solid var(--line-1)", font: "var(--type-mono-xs)" }}>
        {([
          ["Status", words(phase)],
          ["Last action", lastAction === null ? "-" : words(lastAction)],
          ["Residual assets", legs(lp.residual, symbol)],
          ...(lp.feeResidual === undefined ? [] : [["Fees included in residual assets", legs(lp.feeResidual, symbol)] as const]),
          ["Sequence assets in wallet", legs(lp.inWallet, symbol)],
          ["Unclaimed fees (estimate)", legs(lp.fees, symbol)],
          ["Compounded", legs(lp.compounded, symbol)],
        ] as const).map(([label, text]) => <div key={label} style={{ display: "flex", gap: 6 }}>
          <dt style={{ color: "var(--text-subtle)" }}>{label}</dt>
          <dd style={{ margin: 0, color: "var(--ink-1)" }}>{text}</dd>
        </div>)}
      </dl>
      {lp.feeAttributionIncomplete === true ? <p style={{ color: "var(--text-subtle)", padding: "0 16px 16px", margin: 0 }}>Some withdrawn assets could not be verified as fees. The fee totals include verified amounts only.</p> : null}
    </Panel>}
  </div>;
}
