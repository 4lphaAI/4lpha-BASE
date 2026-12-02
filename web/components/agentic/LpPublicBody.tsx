"use client";

import { formatUnits } from "viem";
import { Button, Icon, MetricTile } from "@/design-system";
import { BASE_GRID_NFPM, BASE_GRID_STOCKS, gridLaneUsdcText, gridStockText } from "@/lib/agenticGrid";
import { lpPriceText, lpStatusNote, type LpAmounts, type LpPublicView } from "@/lib/agenticLp";

function legs(value: LpAmounts | null, symbol: string): string {
  return value === null ? "Unavailable" : `${formatUnits(BigInt(value.amount0), 6)} USDC · ${gridStockText(value.amount1, symbol)}`;
}

export function LpPublicBody({ lp, capital, refresh }: { lp: LpPublicView; capital: string | null; refresh(): void }) {
  const { position, phase, lastAction, transactions, pending, pendingWitnesses } = lp;
  const symbol = BASE_GRID_STOCKS.find((stock) => stock.address === lp.stock.toLowerCase())?.symbol ?? "Stock";
  const statusNote = lpStatusNote(lp);
  return <div data-testid="lp-public-body" style={{ display: "grid", gap: 16 }}>
    <div className="fl-trade-metrics">
      <MetricTile label="Total Delegated" value={gridLaneUsdcText(capital)} />
      <MetricTile label="Unclaimed fees (estimate)" value={legs(lp.fees, symbol)} />
      <MetricTile label="Fees collected" value={legs(lp.claimedFees, symbol)} />
      <MetricTile label="Compounded" value={legs(lp.compounded, symbol)} />
    </div>
    <section className="fl-trade-table">
      <div className="fl-trade-table__bar">
        <span>Position · {symbol} / USDC</span>
        <Button onClick={refresh} variant="ghost" size="sm" icon={<Icon name="refresh" size={13} />}>Refresh</Button>
      </div>
      {statusNote === null ? null : <p className="fl-trade-message" role="status" data-testid="lp-status-note">{statusNote}</p>}
      <dl className="fl-trade-budget__facts">
        <div><dt>Status</dt><dd>{phase.replaceAll("-", " ")}</dd></div>
        <div><dt>Active NFT</dt><dd>{position === null ? "-" : <a href={`https://basescan.org/nft/${BASE_GRID_NFPM}/${position.tokenId}`} target="_blank" rel="noopener noreferrer">#{position.tokenId}</a>}</dd></div>
        <div><dt>Price range</dt><dd>{position === null ? "-" : `${lpPriceText(position.tickUpper)} - ${lpPriceText(position.tickLower)} USDC`}</dd></div>
        <div><dt>Liquidity</dt><dd>{position?.liquidity ?? "-"}</dd></div>
        <div><dt>Residual assets</dt><dd>{legs(lp.residual, symbol)}</dd></div>
        {lp.feeResidual === undefined ? null : <div><dt>Fees included in residual assets</dt><dd>{legs(lp.feeResidual, symbol)}</dd></div>}
        <div><dt>Sequence assets in wallet</dt><dd>{legs(lp.inWallet, symbol)}</dd></div>
      </dl>
      {lp.feeAttributionIncomplete === true ? <p className="fl-trade-budget__note">Some withdrawn assets could not be verified as fees. The fee totals include verified amounts only.</p> : null}
    </section>
    <section className="fl-trade-table">
      <div className="fl-trade-table__bar"><span>Run log</span></div>
      <div style={{ padding: 12, display: "grid", gap: 8 }}>
        <p>Last action {lastAction === null ? "-" : lastAction.replaceAll("-", " ")}</p>
        {pending == null ? null : <p data-testid="lp-pending">Current step {pending.kind.replaceAll("-", " ")} · {pending.status}
          {pending.hash === null ? null : <> · <a href={`https://basescan.org/tx/${pending.hash}`} target="_blank" rel="noopener noreferrer">View transaction</a></>}</p>}
        {pendingWitnesses === undefined || pendingWitnesses === 0 ? null : <p data-testid="lp-provisional">{pendingWitnesses} verified on Base · Awaiting finality</p>}
        {transactions.length === 0 ? null : <ul style={{ display: "grid", gap: 6 }}>
          {[...transactions].reverse().map(({ kind, hash }, index) => <li key={`${hash}-${index}`}>
            <a href={`https://basescan.org/tx/${hash}`} target="_blank" rel="noopener noreferrer">{kind.replaceAll("-", " ")} · {hash.slice(0, 10)}...</a>
          </li>)}
        </ul>}
      </div>
    </section>
  </div>;
}
