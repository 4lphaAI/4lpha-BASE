"use client";
/* The Base LP agent page body, laid out as the BSC LP agent page (`components/agent/LpAgentDetail.tsx` on BSC): one row of tiles,
   the Overview and Run log tabs, a position table whose Range button opens the pool's liquidity chart under the row, and a
   bounded run log. Copied, not imported, and fed by the public `lp` block (`lib/agenticLp.ts`) instead of the BSC owner view.
   What Base forces (operator 2026-12-04, "port from BSC, as long as the data reads right"):
   - every amount is a raw chain unit of the block (USDC 6, stock 8), shown as its two legs, a hyphen or "Unavailable" when absent;
   - BSC's Value, Fee APR, Farm APR, PnL and Dust have no source in the block, so they are not shown; the block's own facts
     (residual assets, assets in the wallet between steps, fees collected, compounded) are shown instead;
   - in range or out of range and the pool price come from the public pool read the Deploy form uses (`useBaseLpMarket`),
     the chart from the `base-lp` liquidity read; both show nothing rather than a stale value;
   - no owner action on this read-only page (BSC Withdraw is a passkey action); NFT and transaction links go to basescan. */
import * as React from "react";
import { formatUnits } from "viem";
import { ActivityRow, Button, Icon, MetricTile, SegmentedToggle, StatusBadge } from "@/design-system";
import { PairIcons } from "@/components/TokenIcon";
import { LiquidityChart } from "@/components/lp/LiquidityChart";
import { useBaseLpMarket } from "@/components/deploy/useBaseLpMarket";
import { BASE_GRID_NFPM, BASE_GRID_STOCKS, gridLaneUsdcText, gridStockText } from "@/lib/agenticGrid";
import { BASE_USDC_ICON, baseStockIcon } from "@/lib/baseStockIcons";
import { LP_ORIENTATION, LP_SPACING, lpPriceText, lpSpotPrice, lpStatusNote, type LpAmounts, type LpPublicView } from "@/lib/agenticLp";
import { formatPrice } from "@/lib/lp/range";

const mono: React.CSSProperties = { font: "var(--weight-regular) var(--text-xs)/1.3 var(--font-mono)", color: "var(--text-subtle)" };
const strong: React.CSSProperties = { font: "var(--weight-medium) var(--text-sm)/1.3 var(--font-mono)", color: "var(--ink-1)" };
const panelTitle: React.CSSProperties = { font: "var(--weight-medium) var(--text-sm)/1 var(--font-sans)", color: "var(--ink-1)" };
const COLUMNS = "minmax(240px,1.6fr) minmax(170px,1.2fr) minmax(130px,1fr) minmax(170px,1.2fr) 110px 90px";
type Tab = "Overview" | "Run log";

const usdc = (raw: string) => `${formatUnits(BigInt(raw), 6)} USDC`;
const words = (code: string) => code.replaceAll("-", " ");
const short = (value: string) => value.length <= 14 ? value : `${value.slice(0, 6)}...${value.slice(-4)}`;

function legs(value: LpAmounts | null, symbol: string): string {
  return value === null ? "Unavailable" : `${usdc(value.amount0)} · ${gridStockText(value.amount1, symbol)}`;
}

function Panel({ children, testId }: { readonly children: React.ReactNode; readonly testId?: string }) {
  return <section data-testid={testId} style={{ border: "1px solid var(--border-card)", borderRadius: "var(--radius-md)", background: "var(--surface-card)", overflow: "hidden" }}>
    {children}
  </section>;
}

/** A tile holding the block's two legs: USDC as the value, the stock as the note. */
function LegsTile({ label, value, symbol, emptyNote }: { readonly label: string; readonly value: LpAmounts | null; readonly symbol: string; readonly emptyNote?: string }) {
  return <MetricTile label={label} value={value === null ? "Unavailable" : usdc(value.amount0)}
    note={value === null ? emptyNote : `+ ${gridStockText(value.amount1, symbol)}`} style={{ height: "100%" }} />;
}

export function LpPublicBody({ lp, capital, refresh }: { lp: LpPublicView; capital: string | null; refresh(): void }) {
  const { position, phase, lastAction, transactions, pending, pendingWitnesses } = lp;
  const [tab, setTab] = React.useState<Tab>("Overview");
  const [chartOpen, setChartOpen] = React.useState(false);
  const stock = lp.stock.toLowerCase();
  const symbol = BASE_GRID_STOCKS.find((item) => item.address === stock)?.symbol ?? "Stock";
  const pair = `${symbol} / USDC`;
  const statusNote = lpStatusNote(lp);
  const { market } = useBaseLpMarket(stock);
  const inRange = position === null || market === null ? null : market.tick >= position.tickLower && market.tick < position.tickUpper;
  const badge = position === null
    ? { status: "paused", label: words(phase) }
    : inRange === null ? { status: "paused", label: "Reading range" }
      : inRange ? { status: "live", label: "In range" } : { status: "warning", label: "Out of range" };
  const poolPrice = market === null ? null : formatPrice(lpSpotPrice(market));
  const geometry = market === null ? null : {
    spacing: LP_SPACING, currentTick: market.tick, currentTickAsOfMs: market.blockTimestampMs,
    orientation: { ...LP_ORIENTATION, symbol0: "USDC", symbol1: symbol }, display: { invert: false },
  };
  // Newest first. The block counts the transactions still awaiting finality but does not say which, so no row is labelled.
  const log = [...transactions].reverse();

  return <div data-testid="lp-public-body" style={{ display: "grid", gap: 0 }}>
    {/* The BSC LP tiles: one row of equal columns. */}
    <div className="fl-metrics-grid" data-testid="lp-tiles" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(175px,1fr))", gap: 16, marginBottom: 20, alignItems: "stretch" }}>
      <MetricTile label="Total Delegated" value={gridLaneUsdcText(capital)} style={{ height: "100%" }} />
      <LegsTile label="Unclaimed fees (estimate)" value={lp.fees} symbol={symbol} emptyNote={position === null ? "Read once the position is open" : undefined} />
      <LegsTile label="Fees collected" value={lp.claimedFees} symbol={symbol} />
      <LegsTile label="Compounded" value={lp.compounded} symbol={symbol} />
      <MetricTile label="Pool price" value={poolPrice === null ? "-" : `${poolPrice} USDC`} note={`Per 1 ${symbol}`} style={{ height: "100%" }} />
    </div>

    <div style={{ display: "flex", gap: 12, alignItems: "center", marginBottom: 16 }}>
      <SegmentedToggle value={tab} onChange={(value: string) => setTab(value === "Run log" ? "Run log" : "Overview")} options={["Overview", "Run log"]} />
    </div>

    {statusNote === null ? null : <p className="fl-trade-message" role="status" data-testid="lp-status-note" style={{ marginBottom: 16 }}>{statusNote}</p>}

    {tab === "Overview" ? <div style={{ display: "grid", gap: 16 }}>
      <Panel>
        <header style={{ display: "flex", alignItems: "center", gap: 12, padding: "12px 16px", borderBottom: "1px solid var(--line-1)", flexWrap: "wrap" }}>
          <span style={panelTitle}>Positions</span>
          {pending == null ? null : <span data-testid="lp-pending" style={mono}>
            CURRENT STEP <span style={{ color: "var(--ink-1)" }}>{words(pending.kind)} · {pending.status}</span>
            {pending.hash === null ? null : <> · <a href={`https://basescan.org/tx/${pending.hash}`} target="_blank" rel="noopener noreferrer">View transaction</a></>}
          </span>}
          {pendingWitnesses === undefined || pendingWitnesses === 0 ? null
            : <span data-testid="lp-provisional" style={{ ...mono, color: "var(--warn)" }}>{pendingWitnesses} verified on Base · Awaiting finality</span>}
          <Button variant="ghost" size="sm" style={{ marginLeft: "auto" }} icon={<Icon name="refresh" size={14} />} onClick={refresh}>Refresh</Button>
        </header>
        <div style={{ overflowX: "auto" }}>
          <div role="table" style={{ minWidth: 960 }}>
            <div role="row" className="fl-row__head" style={{ gridTemplateColumns: COLUMNS }}>
              {["Position", "Price range", "Liquidity", "Unclaimed fees", "Range", "Tx"].map((h) => <span role="columnheader" key={h}
                style={{ textAlign: h === "Range" ? "center" : h === "Tx" ? "right" : "left" }}>{h}</span>)}
            </div>
            <div role="row" className="fl-row" data-testid="lp-position-row" style={{ gridTemplateColumns: COLUMNS, alignItems: "center", cursor: "default" }}>
              <span role="cell" style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <PairIcons size={22} token0={{ src: baseStockIcon(stock), symbol }} token1={{ src: BASE_USDC_ICON, symbol: "USDC" }} />
                <span style={{ display: "grid", gap: 5 }}>
                  <span style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <strong style={{ font: "var(--weight-medium) var(--text-sm)/1 var(--font-sans)", color: "var(--ink-1)" }}>{pair}</strong>
                    <StatusBadge pill status={badge.status} label={badge.label} />
                  </span>
                  <span style={mono}>
                    {position === null ? "No open position" : <a href={`https://basescan.org/nft/${BASE_GRID_NFPM}/${position.tokenId}`} target="_blank" rel="noopener noreferrer">#{position.tokenId}</a>}
                    {" · Concentrated"}
                  </span>
                </span>
              </span>
              <span role="cell" style={{ display: "grid", gap: 4 }}>
                <span style={strong}>{position === null ? "-" : `${lpPriceText(position.tickUpper)} - ${lpPriceText(position.tickLower)}`}</span>
                <span style={mono}>{position === null ? "" : `USDC per ${symbol}`}</span>
              </span>
              <span role="cell" style={{ ...strong, overflowWrap: "anywhere" }}>{position?.liquidity ?? "-"}</span>
              <span role="cell" style={{ ...strong, overflowWrap: "anywhere" }}>{lp.fees === null ? "-" : legs(lp.fees, symbol)}</span>
              <span role="cell" style={{ display: "flex", justifyContent: "center" }}>
                <Button variant="ghost" size="sm" className="fl-lp-range-toggle" disabled={position === null}
                  title={chartOpen ? "Hide liquidity chart" : "View liquidity chart"} aria-label="Range" aria-expanded={chartOpen} aria-pressed={chartOpen}
                  onClick={() => setChartOpen(!chartOpen)}>
                  <Icon name="lp-rebalance" size={24} />
                  <span>{chartOpen ? "Hide chart" : "View chart"}</span>
                </Button>
              </span>
              <span role="cell" style={{ display: "flex", justifyContent: "flex-end" }}>
                {(() => {
                  const tx = transactions.at(-1)?.hash;
                  return tx === undefined ? <span style={mono}>-</span>
                    : <a href={`https://basescan.org/tx/${tx}`} target="_blank" rel="noopener noreferrer" title="Latest recorded transaction"><Button variant="ghost" size="sm" iconRight={<Icon name="external" size={13} />}>Tx</Button></a>;
                })()}
              </span>
            </div>
            {chartOpen && position !== null ? <div data-testid="lp-chart" style={{ padding: 16, borderTop: "1px solid var(--line-1)" }}>
              <div style={{ marginBottom: 12, ...panelTitle }}>Current range</div>
              <LiquidityChart source="base-lp" showSnapshot={false} poolAddress={lp.pool.toLowerCase()} geometry={geometry}
                range={{ mode: "live", tickLower: position.tickLower, tickUpper: position.tickUpper }} legend={{ range: "position range" }} />
              <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 12, marginTop: 12, ...mono }}>
                <span>MIN {lpPriceText(position.tickUpper)} · MAX {lpPriceText(position.tickLower)} USDC/{symbol}</span>
                <span>{inRange === null ? "RANGE NOT READ" : inRange ? "IN RANGE · EARNING FEES" : "OUT OF RANGE · NOT EARNING FEES"}</span>
              </div>
            </div> : null}
          </div>
        </div>
      </Panel>

      <Panel testId="lp-assets">
        <header style={{ padding: "12px 16px", borderBottom: "1px solid var(--line-1)" }}><span style={panelTitle}>Assets</span></header>
        <dl style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,220px),1fr))", gap: 0, margin: 0 }}>
          {([
            ["Status", words(phase)],
            ["Last action", lastAction === null ? "-" : words(lastAction)],
            ["Residual assets", legs(lp.residual, symbol)],
            ...(lp.feeResidual === undefined ? [] : [["Fees included in residual assets", legs(lp.feeResidual, symbol)] as const]),
            ["Sequence assets in wallet", legs(lp.inWallet, symbol)],
          ] as const).map(([label, value]) => <div key={label} style={{ display: "grid", gap: 8, padding: "14px 16px", borderRight: "1px solid var(--line-1)", borderBottom: "1px solid var(--line-1)" }}>
            <dt style={{ ...mono, textTransform: "uppercase", letterSpacing: "0.06em" }}>{label}</dt>
            <dd style={{ ...strong, margin: 0, overflowWrap: "anywhere" }}>{value}</dd>
          </div>)}
        </dl>
        {lp.feeAttributionIncomplete === true ? <p style={{ ...mono, padding: "12px 16px", margin: 0 }}>Some withdrawn assets could not be verified as fees. The fee totals include verified amounts only.</p> : null}
      </Panel>
    </div> : (
      // BSC's LP run log, over the block's recorded transactions instead of LP sequences.
      <section style={{ border: "1px solid var(--border-card)", borderRadius: "var(--radius-md)", background: "var(--surface-card)", padding: "8px 20px 16px" }}>
        <div style={{ display: "flex", gap: 16, flexWrap: "wrap", padding: "8px 0 12px", ...mono }}>
          <span>LAST ACTION <span style={{ color: "var(--ink-1)" }}>{lastAction === null ? "-" : words(lastAction)}</span></span>
          <span>{transactions.length} TRANSACTIONS RECORDED</span>
          {pendingWitnesses === undefined || pendingWitnesses === 0 ? null : <span style={{ color: "var(--warn)" }}>{pendingWitnesses} AWAITING FINALITY</span>}
        </div>
        <div data-testid="lp-run-log" style={{ maxHeight: 520, overflowY: "auto" }}>
          {log.map((row, index) => <ActivityRow key={`${row.hash}-${index}`} timeline title={words(row.kind)}
            detail="Recorded on Base" txHash={short(row.hash)} href={`https://basescan.org/tx/${row.hash}`} />)}
          {log.length === 0 ? <p style={{ ...mono, margin: 0 }}>No transactions recorded yet.</p> : null}
        </div>
      </section>
    )}
  </div>;
}
