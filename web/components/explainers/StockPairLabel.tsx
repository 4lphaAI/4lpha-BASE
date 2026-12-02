import { TokenIcon } from "@/components/TokenIcon";
import { BASE_PINNED_STOCKS } from "@/lib/baseStocks";
import { baseStockIcon } from "@/lib/baseStockIcons";

export function ChartStockIcon({ symbol, x, y }: { symbol: string; x: number; y: number }) {
  const stock = BASE_PINNED_STOCKS.find(item => item.symbol === symbol);
  const href = baseStockIcon(stock?.address);
  return href ? <image href={href} x={x} y={y} width={15} height={15} aria-hidden="true" /> : null;
}

export function StockPairLabel({ pair }: { pair: string }) {
  const symbol = pair.split("/")[0]?.trim() ?? "";
  const stock = BASE_PINNED_STOCKS.find(item => item.symbol === symbol);
  return <span style={{ display: "inline-flex", alignItems: "center", gap: 5, verticalAlign: "middle" }}>
    <TokenIcon src={baseStockIcon(stock?.address)} symbol={symbol} size={16} />{pair}
  </span>;
}
