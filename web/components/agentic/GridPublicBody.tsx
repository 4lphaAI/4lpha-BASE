"use client";
/* GRID-SPEC 10, 11 (agent page) and GRID-INTERFACE 4: the BSC grid agent page's parts, ported from `HiredAgentScreen.tsx`'s grid
   branch (its five tiles, the Overview and Run log tabs, `GridDetail`'s Show charts row with the pool chart and the fill feed, and
   its position table), fed by the public `grid` block instead of the BSC owner view. Copied, not imported: `HiredAgentScreen` is
   never reachable on Base (UI-PORT-SPEC F6). What Base forces, each named in the build note:
   - every amount is a raw chain unit of the block (USDC 6, stock 8, ETH 18), printed by `lib/agenticGrid.ts`, a hyphen when absent;
   - GRID-DETAIL-HOTFIX H4 reverses CORE-SPEC 12.1 for this page only: the pool chart reads the plane's pinned-pool OHLCV route
     (`/api/agentic/grid/ohlcv`, GeckoTerminal) while the charts are shown, from the hire's start, with BSC's BID and ASK lines and
     B and S fill markers. The badges are the pinned stock's fixed logo and the local USDC mark (operator hotfix 2026-11-29; the
     letter if a logo fails), and the Liquidity panel (a BSC liquidity read) is not rendered;
   - Delegated has no BNB/USD toggle (one unit, USDC), the chart no USD/quote toggle (USDC is the quote); positions have no owner
     action on this read-only page (BSC "Close on chain" is a passkey action), and their NFT links go to basescan;
   - `residual` rows, the `floor-wait` state and the inventory read of each row (GRID-SPEC 5.2, 6.5, 7.9) are shown in the table;
   - H5: the Run log lists the grid's orders (the arm swap included) as BSC lists LP sequences; the trading run log is not shown. */
import * as React from "react";
import { ActivityRow, Button, Icon, MetricTile, Num, SegmentedToggle } from "@/design-system";
import { MarketChart } from "@/components/MarketChart";
import { PairIcons, TokenIcon } from "@/components/TokenIcon";
import { atomicText } from "@/lib/agenticGrid";
import { BASE_USDC_ICON, baseStockIcon } from "@/lib/baseStockIcons";
import { relativeTime } from "@/lib/exec/agent-detail";
import { gridModelLabel } from "@/lib/grid/economics";
import type { Candle } from "@/lib/market-data";
import { GRID_CHART_INTERVALS, GRID_CLOSE_REASON_TEXT, gridBand, gridBpsText, gridChartLines, gridChartMarkers, gridFillPrice,
  gridHeldLegText, gridLaneUsdcText, gridOrderDetail, gridOrderOutcome, gridPercentText, gridResidualEmptied, gridUsdcText,
  type GridChartInterval, type GridPublicView, type GridRung } from "@/lib/agenticGrid";

const TICK_ASK = "var(--warn)", TICK_BID = "var(--cat-grid)";
const EM_DASH = String.fromCharCode(0x2014);
const mono: React.CSSProperties = { font: "var(--weight-regular) var(--text-xs)/1 var(--font-mono)", color: "var(--text-subtle)" };
const COLUMNS = "1.3fr 1fr 1.2fr 1fr 0.9fr 0.9fr auto";
const RUN_FILTERS = ["All", "Succeeded", "Failed"];
type Tab = "Overview" | "Run log";

/** `relativeTime` with no U+2014 for a malformed time (the Base writing rule). */
function ago(atMs: number, nowMs: number): string {
  return relativeTime(atMs, nowMs).text.replaceAll(EM_DASH, "-");
}

function tone(text: string): "profit" | "loss" | "flat" {
  if (text.startsWith("-") && text !== "-") return "loss";
  if (text.startsWith("+")) return "profit";
  return "flat";
}

function short(value: string): string {
  return value.length <= 12 ? value : `${value.slice(0, 6)}...${value.slice(-4)}`;
}

/** BSC `chartAxis`: four times under the chart, a hyphen each with no candle. */
function chartAxis(candles: readonly Candle[]): readonly string[] {
  if (candles.length === 0) return ["-", "-", "-", "-"];
  const indexes = [0, Math.floor((candles.length - 1) / 3), Math.floor(((candles.length - 1) * 2) / 3), candles.length - 1];
  return indexes.map((index) => new Date(candles[index]?.timestamp ?? 0).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false }));
}

const panelTitle: React.CSSProperties = { font: "var(--weight-medium) var(--text-sm)/1 var(--font-sans)", color: "var(--ink-1)", textTransform: "none", letterSpacing: "normal" };

function Panel({ title, right, children, className = "", fill = false }: { readonly title?: React.ReactNode; readonly right?: React.ReactNode; readonly children: React.ReactNode; readonly className?: string; readonly fill?: boolean }) {
  return (
    <section className={className} style={{ border: "1px solid var(--border-card)", borderRadius: "var(--radius-md)", background: "var(--surface-card)", overflow: "hidden", ...(fill ? { display: "flex", flexDirection: "column" } : {}) }}>
      {title ? (
        <header style={{ display: "flex", alignItems: "center", gap: 12, padding: "12px 16px", borderBottom: "1px solid var(--line-1)" }}>
          <span style={panelTitle}>{title}</span>
          <span style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 14 }}>{right}</span>
        </header>
      ) : null}
      <div style={{ ...(fill ? { flex: 1, minHeight: 0, position: "relative" } : {}) }}>{children}</div>
    </section>
  );
}

/** A rung's state as the row's second line: BSC's "Open order" for a live rung; Base adds `residual` and `floor-wait` (GRID-SPEC 6.5, 7.9). */
export function gridRungStateText(rung: GridRung): string {
  if (rung.state === "pending") return "Open order";
  // Audit L8: a close lists every `open` and `residual` row, so an open rung can wait as `floor-wait` too (GRID-SPEC 6.5, W12).
  if (rung.floorWait && rung.state !== "closed") return "Closing: waits for the price to move before it can close";
  if (rung.state === "open") return "Open order";
  if (rung.state === "residual") return "Residual: closing";
  return rung.closeReason === null ? "Closed" : `Closed: ${GRID_CLOSE_REASON_TEXT[rung.closeReason]}`;
}

/** The row's inventory line (GRID-SPEC 5.2, Y06): the last successful finalized read, or a receipt-only id as unverified. */
export function gridInventoryText(rung: GridRung): string {
  if (rung.invLastBlock === null || rung.invLastFunded === null) return "Mint recorded, inventory unverified";
  return `${rung.invLastFunded ? "Funded" : "Empty"} at block ${rung.invLastBlock}`;
}

const STATE_ORDER: Readonly<Record<GridRung["state"], number>> = { open: 0, pending: 0, residual: 1, closed: 2 };
const POSITION_LABEL: Readonly<Record<GridRung["state"], string>> = {
  open: "GRID ORDER", pending: "NEW RUNG · NOT RECORDED YET", residual: "RESIDUAL", closed: "GRID ORDER",
};

import { useGridCandles } from "./useGridCandles";

export function GridPublicBody({ grid, wallet, capitalLane, hireStartedAtMs, refresh, loadedAt }: {
  readonly grid: GridPublicView; readonly wallet?: string; readonly capitalLane: string | null; readonly hireStartedAtMs: number | null;
  readonly refresh: () => void; readonly loadedAt: number;
}) {
  const [tab, setTab] = React.useState<Tab>("Overview");
  const [showCharts, setShowCharts] = React.useState(false);
  const [chartInterval, setChartInterval] = React.useState<GridChartInterval>("1m");
  const [runFilter, setRunFilter] = React.useState("All");
  const now = Date.now();
  const stock = grid.symbol ?? "stock";
  const gasCost = BigInt(grid.estimatedShiftGasWei ?? "0");
  const shifts = grid.buffer.ethWei === null || gasCost <= 0n ? null : BigInt(grid.buffer.ethWei) / gasCost;
  const gasStatus = shifts === null ? "Unavailable" : shifts > 10n ? "Healthy" : shifts > 1n ? "Warn" : "Need more gas";
  const pair = `${stock} / USDC`;
  const gross = gridUsdcText(grid.pnl.grossUsdcRaw, true);
  // H2: the plane's attributed share of the capital; an older block without it is computed here as before.
  const percent = grid.pnl.grossBps !== undefined ? gridBpsText(grid.pnl.grossBps) : gridPercentText(grid.pnl.grossUsdcRaw, capitalLane);
  // H3: HODL as BSC shows it, the percent alone.
  const hodl = grid.hodl === null ? "-" : grid.hodl.gainBps !== undefined ? gridBpsText(grid.hodl.gainBps) : gridUsdcText(grid.hodl.gainUsdcRaw, true);
  const opened = grid.phase === "armed" || grid.phase === "closing" || grid.phase === "closed" || grid.phase === "stranded" && grid.rungs.length > 0;
  const model = gridModelLabel({ gapTicks: grid.gapTicks, tickSpacing: 10 }) ?? "-";
  // Operator 2026-11-29: only active positions are listed (closed rows hidden). Hotfix 2026-12-02: while the grid runs, a residual
  // rung the chain reads as empty is hidden too (it waits only for the finalized inventory pass to be marked closed).
  const rows = grid.rungs.filter((rung) => rung.state !== "closed" && !gridResidualEmptied(rung, grid.phase)).sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || (a.role === b.role ? 0 : a.role === "sell" ? -1 : 1));
  /** The transaction that minted a rung: the latest committed arm or shift sent at or before its mint block's time. */
  const mintTx = (rung: GridRung): string | null => {
    if (rung.openedAtMs === undefined) return null;
    const minted = (grid.orders ?? []).filter((o) => (o.kind === "grid-arm" || o.kind === "grid-shift") && o.outcome === "committed" && o.txHash !== null && o.createdAtMs <= rung.openedAtMs!)
      .sort((a, b) => b.createdAtMs - a.createdAtMs)[0];
    return minted?.txHash ?? null;
  };
  const feed = [...grid.fills].sort((a, b) => b.atMs - a.atMs);
  const lane = `REQUOTES ${grid.lanes.shiftsLast24h}/${grid.lanes.shiftsPerDay} IN 24H${grid.lanes.nextAllowedAtMs !== null && grid.lanes.nextAllowedAtMs > now ? ` · NEXT AFTER ${new Date(grid.lanes.nextAllowedAtMs).toISOString().slice(11, 16)} UTC` : ""}`;
  // HIRE-FLOW-SPEC 3 (HF-D5): the whole loaded window, so the pool's history before the hire shows, with a marker on the hire's candle.
  const candles = useGridCandles(grid.pool, chartInterval, showCharts && tab === "Overview");
  const markers = React.useMemo(() => gridChartMarkers(candles, grid.fills, hireStartedAtMs), [candles, grid.fills, hireStartedAtMs]);
  const priceLines = React.useMemo(() => gridChartLines(grid), [grid]);
  const orders = grid.orders ?? [];
  const shownOrders = orders.filter((order) => runFilter === "All" || (runFilter === "Succeeded" ? gridOrderOutcome(order) === "succeeded" : gridOrderOutcome(order) === "failed"));
  return <>
    {/* The BSC grid tiles: one row, five equal columns. */}
    <div className="fl-metrics-grid" data-testid="grid-tiles" style={{ display: "grid", gridTemplateColumns: "repeat(5,minmax(0,1fr))", gap: 16, marginBottom: 20, alignItems: "stretch" }}>
      <MetricTile label="Delegated" value={gridLaneUsdcText(capitalLane)} style={{ height: "100%" }} />
      <MetricTile size="sm" label="Execution model · flip" value={model} note={`Capital utilization ${grid.deployPctBps / 100}%`} style={{ height: "100%", whiteSpace: "nowrap" }} />
      <MetricTile label="PnL since hire" value={gross} tone={tone(gross)} note={grid.pnl.grossUsdcRaw === null ? "Not available yet" : grid.pnl.feesUsdcRaw === null || !grid.pnl.feeSplitComplete ? undefined : `Fees ${gridUsdcText(grid.pnl.feesUsdcRaw)}`} style={{ height: "100%" }} />
      <MetricTile label="PNL by percent" value={percent} tone={tone(percent)} style={{ height: "100%" }} />
      <MetricTile label="HODL benchmark" value={hodl} tone={tone(hodl)} {...(grid.hodl === null ? { note: opened ? "Not available yet" : "Available once the grid opens" } : {})} style={{ height: "100%" }} />
    </div>

    <div style={{ display: "flex", gap: 12, alignItems: "center", marginBottom: 16 }}>
      <SegmentedToggle value={tab} onChange={(value: string) => setTab(value === "Run log" ? "Run log" : "Overview")} options={["Overview", "Run log"]} />
    </div>

    {tab === "Overview" ? <div style={{ display: "grid", gap: 16 }}>
      <div style={{ display: "flex" }}>
        <Button variant={showCharts ? "secondary" : "ghost"} size="sm" onClick={() => setShowCharts(!showCharts)} icon={<Icon name="grid-trading" size={14} />}>{showCharts ? "Hide charts" : "Show charts"}</Button>
      </div>
      {showCharts ? (
        <div className="fl-grid-detail-charts" style={{ display: "grid", gridTemplateColumns: "minmax(0,2fr) minmax(280px,1fr)", gap: 16, alignItems: "stretch" }}>
          <Panel title={`${pair} pool price`} right={<>
            <span style={{ display: "flex", alignItems: "center", gap: 6, ...mono, letterSpacing: "0.04em" }}><i style={{ width: 8, height: 8, borderRadius: 999, background: TICK_BID }} />B</span>
            <span style={{ display: "flex", alignItems: "center", gap: 6, ...mono, letterSpacing: "0.04em" }}><i style={{ width: 8, height: 8, borderRadius: 999, background: TICK_ASK }} />S</span>
            <SegmentedToggle options={GRID_CHART_INTERVALS.map((value) => ({ value, label: value }))} value={chartInterval}
              onChange={(next: string) => setChartInterval((GRID_CHART_INTERVALS as readonly string[]).includes(next) ? next as GridChartInterval : "1m")} />
          </>}>
            <div style={{ padding: "14px 16px 10px", display: "block" }}>
              {/* Supplied candles always (never undefined), so the chart itself requests nothing. */}
              <MarketChart kind="pool" address={grid.pool} title={pair} candles={candles} markers={markers} priceLines={priceLines} embedded height={200} fitPriceLines />
              <div style={{ display: "flex", justifyContent: "space-between", marginTop: 8, ...mono }}>
                {chartAxis(candles).map((time, index) => <span key={index}>{time}</span>)}
              </div>
            </div>
          </Panel>
          <Panel fill title="Fill feed" right={<span style={mono}>{feed.length} FILLS</span>}>
            <div data-testid="grid-fill-feed" style={{ display: "grid", alignContent: "start", position: "absolute", inset: 0, overflowY: "auto" }}>
              {feed.length === 0 ? (
                <div style={{ display: "grid", gridTemplateColumns: "1fr auto", gap: 4, padding: "11px 16px" }}>-</div>
              ) : feed.map((fill, i) => (
                <div key={fill.txHash + fill.role} style={{ display: "grid", gridTemplateColumns: "1fr auto", gap: 4, padding: "11px 16px", borderBottom: i < feed.length - 1 ? "1px solid var(--line-1)" : "none" }}>
                  <span style={{ display: "flex", alignItems: "center", gap: 8, font: "var(--weight-medium) var(--text-sm)/1 var(--font-mono)", color: fill.role === "buy" ? TICK_BID : TICK_ASK, letterSpacing: "0.04em" }}>
                    <i style={{ width: 7, height: 7, borderRadius: 999, background: fill.role === "buy" ? TICK_BID : TICK_ASK }} />
                    {fill.role === "buy" ? "BID BUY" : "ASK SELL"} @ {fill.price} USDC
                  </span>
                  <span style={{ ...mono, textAlign: "right" }} title={new Date(fill.atMs).toISOString()}>{ago(fill.atMs, now)}</span>
                  <span style={{ font: "var(--weight-regular) var(--text-xs)/1 var(--font-sans)", color: "var(--text-subtle)" }}>{fill.role === "buy" ? `Bought ${stock} with USDC` : `Sold ${stock} for USDC`}</span>
                  <a href={`https://basescan.org/tx/${fill.txHash}`} target="_blank" rel="noreferrer" style={{ display: "flex", gap: 4, alignItems: "center", ...mono }}>{short(fill.txHash)}<Icon name="external" size={11} /></a>
                </div>
              ))}
            </div>
          </Panel>
        </div>
      ) : null}

      <Panel className="fl-position-table">
        <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "12px 16px", borderBottom: "1px solid var(--line-1)", minHeight: 28, flexWrap: "wrap" }}>
          <span style={mono}>{loadedAt > 0 ? `Updated ${ago(loadedAt, now)}` : "-"}</span>
          <span data-testid="grid-lanes" style={mono}>{lane}</span>
          <Button variant="ghost" size="sm" style={{ marginLeft: "auto" }} icon={<Icon name="refresh" size={14} />} onClick={refresh}>Refresh</Button>
        </div>
        <div className="fl-row__head" style={{ gridTemplateColumns: COLUMNS }}>
          <span>Position</span><span>Age</span><span>Size</span><span>Side</span><span>Fees</span><span>Unrealised</span><span>Actions</span>
        </div>
        {rows.map((rung) => (
          <div key={rung.tokenId} data-testid="grid-rung-row" data-state={rung.state} className="fl-row" style={{ gridTemplateColumns: COLUMNS, cursor: "default", alignItems: "center", ...(rung.state === "closed" ? { opacity: 0.55 } : {}) }}>
            <span style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <PairIcons size={22} token0={{ src: baseStockIcon(grid.token), symbol: stock }} token1={{ src: BASE_USDC_ICON, symbol: "USDC" }} />
              <span style={{ display: "grid", gap: 4 }}>
                <span style={{ font: "var(--weight-medium) var(--text-sm)/1 var(--font-sans)", color: "var(--ink-1)" }}>{pair}</span>
                {/* Operator 2026-11-29: the position id links to a public view of it. Aerodrome's app needs the owner's wallet connected,
                    so the link opens the wallet's DeBank portfolio at its Aero section, which lists each position by id without a wallet. */}
                <span style={mono}>{wallet === undefined ? short(rung.tokenId)
                  : <a href={`https://debank.com/profile/${wallet.toLowerCase()}#base_aero`} target="_blank" rel="noreferrer"
                    style={{ color: "inherit", textDecoration: "underline" }} title={`Position ${rung.tokenId} on DeBank`}>{short(rung.tokenId)}</a>} · {POSITION_LABEL[rung.state]}</span>
              </span>
            </span>
            {/* H6: the age from the row's mint, as BSC's. */}
            <span data-testid="grid-rung-age" style={{ ...mono, color: "var(--text-muted)" }} title={rung.openedAtMs === undefined ? undefined : new Date(rung.openedAtMs).toISOString()}>
              {rung.openedAtMs === undefined ? "-" : ago(rung.openedAtMs, now)}
            </span>
            <span style={{ display: "grid", gap: 6 }}>
              {/* H6: the leg the rung holds, in its own asset (BSC `heldLegText`). */}
              <span data-testid="grid-rung-size" style={{ font: "var(--weight-medium) var(--text-sm)/1 var(--font-mono)", color: "var(--ink-1)" }} title={rung.state === "pending" ? `liquidity ${rung.liquidity}` : `${gridInventoryText(rung)} · liquidity ${rung.liquidity}`}>{gridHeldLegText(rung, grid.symbol)}</span>
              <span style={mono} title={`rung ${gridBand(rung)} USDC`}>Price @ {gridFillPrice(rung)} USDC</span>
            </span>
            <span style={{ display: "grid", gap: 4 }}>
              <span style={{ font: "var(--weight-medium) var(--text-xs)/1 var(--font-mono)", color: "var(--ink-1)", letterSpacing: "0.04em" }}>{rung.role === "buy" ? `BUY ${stock}` : `SELL ${stock}`}</span>
              <span data-testid="grid-rung-state" style={{ font: "var(--weight-regular) var(--text-xs)/1.3 var(--font-sans)", color: rung.floorWait ? "var(--warn)" : "var(--text-subtle)" }}>{gridRungStateText(rung)}</span>
            </span>
            {/* H6: BSC shows a hyphen for a rung minted by the arm, whose basis is not recorded. */}
            <span title="basis not recorded"><Num value="-" tone="flat" size="sm" /></span>
            <span title="basis not recorded"><Num value="-" tone="flat" size="sm" /></span>
            <span style={{ display: "flex", gap: 8 }}>
              {/* Operator 2026-11-29: "Tx", the transaction that minted the position. */}
              {(() => { const tx = mintTx(rung); return tx === null ? <span style={mono}>-</span>
                : <a href={`https://basescan.org/tx/${tx}`} target="_blank" rel="noreferrer"><Button variant="ghost" size="sm" iconRight={<Icon name="external" size={13} />}>Tx</Button></a>; })()}
            </span>
          </div>
        ))}
        {rows.length === 0 ? <div className="fl-row" style={{ gridTemplateColumns: COLUMNS, cursor: "default", alignItems: "center" }}>-</div> : null}
      </Panel>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 240px), 1fr))", gap: 12 }}>
      <section data-testid="grid-wallet" style={{ background: "var(--surface-card)", border: "1px solid var(--border-card)", borderRadius: "var(--radius-md)", padding: 16, display: "grid", gap: 10 }}>
        <div style={panelTitle}>Agent Wallet</div>
        {wallet && <a style={mono} href={`https://basescan.org/address/${wallet}`} title={wallet} target="_blank" rel="noreferrer">{short(wallet)}</a>}
        {([
          ["ETH", null, grid.buffer.ethWei, 18],
          [stock, baseStockIcon(grid.token), grid.buffer.stockRaw, 8],
          ["USDC", BASE_USDC_ICON, grid.buffer.usdcRaw, 6],
        ] as const).map(([symbol, icon, raw, decimals]) => (
          <div key={symbol} style={{ display: "flex", alignItems: "center", gap: 8 }}>
            {symbol === "ETH" ? <svg width="20" height="20" viewBox="0 0 32 32" aria-hidden="true" data-testid="eth-logo">
              <circle cx="16" cy="16" r="16" fill="#627eea" />
              <path fill="#fff" d="M16 3 8 16l8 4.6zM8 17.6l8 11.3v-6.7z" />
              <path fill="#c0cbf6" d="m16 3 8 13-8 4.6zM24 17.6l-8 11.3v-6.7z" />
            </svg> : <TokenIcon src={icon} symbol={symbol} size={20} />}<span>{symbol}</span>
            <span style={{ marginLeft: "auto", fontFamily: "var(--font-mono)" }}>{raw === null ? "-" : atomicText(raw, decimals, Math.min(decimals, 8))}</span>
          </div>
        ))}
      </section>
      <MetricTile label={<span style={panelTitle}>Gas</span>} value={gasStatus} tone={shifts === null ? "flat" : shifts > 10n ? "profit" : shifts <= 1n ? "loss" : "flat"} note={shifts === null ? undefined : `Estimated gas for ${shifts} grid shifts`} />
      <MetricTile label={<span style={panelTitle}>Pool Price</span>} value={grid.poolPriceUsdc ? `${grid.poolPriceUsdc} USDC` : "-"} note={`Per 1 ${stock}`} />
      </div>
    </div> : (
      // H5: BSC's grid run log, over the grid's orders instead of LP sequences.
      <div className="fl-detail-grid" style={{ display: "grid", gap: 16, alignItems: "start" }}>
        <section style={{ border: "1px solid var(--border-card)", borderRadius: "var(--radius-md)", background: "var(--surface-card)", padding: "8px 20px 16px" }}>
          <div style={{ padding: "8px 0 12px" }}>
            <SegmentedToggle options={RUN_FILTERS} value={runFilter} onChange={setRunFilter} />
          </div>
          <div data-testid="grid-run-log" style={{ maxHeight: 520, overflowY: "auto" }}>
            {shownOrders.map((order, index) => (
              <ActivityRow key={`${order.kind}:${order.createdAtMs}:${index}`} timeline title={order.kind} detail={gridOrderDetail(order)} time={ago(order.updatedAtMs, now)}
                {...(order.txHash === null ? {} : { txHash: short(order.txHash), href: `https://basescan.org/tx/${order.txHash}` })} />
            ))}
            {shownOrders.length === 0
              ? <p style={{ font: "var(--type-mono-xs)", color: "var(--text-subtle)" }}>{orders.length === 0 ? "No runs recorded yet." : `No ${runFilter.toLowerCase()} runs in this history.`}</p>
              : null}
          </div>
        </section>
      </div>
    )}
  </>;
}
