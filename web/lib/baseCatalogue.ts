/* UI-PORT-SPEC 3.2 and 3.3 as amended by Revision 2: the Base marketplace catalogue. Every entry of `lib/design-data.ts`, in
   BSC order (operator, 2026-11-28: the marketplace is 1:1 with BSC), with only the fields Base makes false replaced: the chain,
   wallet, token and venue names (PancakeSwap v3 to Aerodrome, Venus to Aave, BNB to ETH, USDT to USDC, U-D11), the custody
   mark, and the design figures (U-D1). The export names are the ones the ported screens import from `design-data`, so
   `MarketplaceScreen` changes its import lines and keeps its JSX body. */
import { AGENTS as BSC_AGENTS, agentDeployKind, type Agent, type AgentMetric } from "./design-data";
import { BASE_AGENT_IDS, BASE_LENDING_DEPLOY_ENABLED, BASE_LP_DEPLOY_ENABLED } from "./baseCatalogueIds";

/* U-D1 (a), confirmed 2026-11-28 ("Giữ '-' NOT TRACKED"): no number on a card or tile is shown as a measurement unless it is
   one. BSC's design figures (PnL, trades a week, win rate, hires) become a hyphen with a NOT TRACKED label, as BSC did for
   Health Guard (whose BSC value is an em dash, which the Base writing rule forbids). No endpoint lists hires (UI-PORT-SPEC F8),
   so no hire count is shown. */
const NOT_TRACKED = (label: string): AgentMetric => ({ label: `${label} (NOT TRACKED)`, value: "-", tone: "flat" });
/* F5: the platform fee is 0 on Base (`platformFeeBps: 0`, `scripts/trade-worker.ts`). */
const FEE: AgentMetric = { label: "Fee", value: "0 Fees", note: "this month" };
/* 4.2: the detail page's fallback tiles (BSC's: the category metric, users hiring, fee, protocol), written out so their
   "on-chain" and "right now" notes never sit under a hyphen. */
const fallbackMetrics = (categoryMetric: string, protocol: string): AgentMetric[] =>
  [NOT_TRACKED(categoryMetric), NOT_TRACKED("Users hiring"), FEE, { label: "Protocol", value: protocol, note: "Base" }];

/** Per category: the venue Base names in BSC's place, the related marks, and the card's metric label. */
const CATEGORY_FIELDS: Readonly<Record<string, Partial<Agent>>> = {
  // U-D8 (a): the text "B20", since no official logo exists; a value with no logo renders as itself.
  trading: { protocol: "Bankr", relatedProtocols: ["B20"], metricLabel: "30D PNL (NOT TRACKED)" },
  grid: { protocol: "Aerodrome", metricLabel: "30D PNL (NOT TRACKED)" },
  lp: { protocol: "Aerodrome", metricLabel: "FEES EARNED VS IL (NOT TRACKED)" },
  health: { protocol: "Aave", metricLabel: "RESCUES (NOT TRACKED)" },
};

/** Per entry: the names BSC writes into the entry itself, and its detail tiles. */
const ENTRY_FIELDS: Readonly<Record<string, Partial<Agent>>> = {
  "grid-keeper": {
    pair: "NVDAc / USDC",
    dailyCap: "500 USDC",
    metrics: [NOT_TRACKED("30d PnL"), NOT_TRACKED("Trades / week"), NOT_TRACKED("Max drawdown"), NOT_TRACKED("Running since")],
  },
  "ladder-bnb": {
    name: "Ladder NVDAc",
    tagline: "Places a ladder of buy and sell orders for NVDAc.",
    metrics: fallbackMetrics("30d PnL", "Aerodrome"),
  },
  "range-pilot": { metrics: fallbackMetrics("Fees earned vs IL", "Aerodrome") },
  "aegis-lp": { metrics: fallbackMetrics("Fees earned vs IL", "Aerodrome") },
  "yield-router": {
    pair: "NVDAc / USDC",
    dailyCap: "500 USDC",
    price: "0 Fees",
    priceUnit: "this month",
    metrics: [NOT_TRACKED("30d PnL"), NOT_TRACKED("Trades / week"), NOT_TRACKED("Win rate"), FEE],
  },
  "vector-trader": { metrics: fallbackMetrics("30d PnL", "Bankr") },
  "atlas-trader": { metrics: fallbackMetrics("30d PnL", "Bankr") },
  "smart-portfolio": { metrics: fallbackMetrics("30d PnL", "Bankr") },
  "health-guard": { metrics: fallbackMetrics("Positions saved", BASE_LENDING_DEPLOY_ENABLED ? "Aave V4" : "Aave") },
};

/** The Base catalogue, in BSC order. */
export function baseCatalogue(): Agent[] {
  return BASE_AGENT_IDS.flatMap((id) => {
    const bsc = BSC_AGENTS.find((agent) => agent.id === id);
    if (bsc === undefined) return [];
    // U-D1: status lines ("2 of 3 positions open...", "12 buy levels armed · BNB/USDT") and activity rows are design figures
    // with BSC names; Base drops them.
    const { statusLine: _designStatus, activity: _designActivity, ...rest } = bsc;
    const category = CATEGORY_FIELDS[bsc.categoryId] ?? {};
    return [{ ...rest, ...category, custody: ["bankr-wallet"], metricValue: "-", metricTone: "flat", hiredCount: 0, ...ENTRY_FIELDS[id],
      ...(BASE_LP_DEPLOY_ENABLED && bsc.categoryId === "lp" ? { pair: "NVDAc / USDC", price: "0%", priceUnit: "performance fee" } : {}),
      ...(BASE_LENDING_DEPLOY_ENABLED && bsc.categoryId === "health" ? { relatedProtocols: ["Bankr"], tagline: "Guards your Aave V4 USDC loan with a separate Bankr reserve." } : {}) }];
  });
}

/** This build's catalogue: the cards of `/` and the agents `/agent/<id>` opens. */
export const AGENTS: Agent[] = baseCatalogue();

export function baseAgentDeployPath(agent: Pick<Agent, "categoryId">): string {
  return `/deploy/${BASE_LENDING_DEPLOY_ENABLED && agent.categoryId === "health" ? "health" : agentDeployKind(agent)}`;
}

/** 3.4: the categories with at least one Base card, in the design system's order (all four since Revision 2). The marketplace
    reads only `id` from each (the chip draws its own label and dot), so no design-system object is needed here. */
const CATEGORY_ORDER = ["grid", "trading", "lp", "health"] as const;
export function baseCategories(agents: readonly Pick<Agent, "categoryId">[]): { id: string }[] {
  return CATEGORY_ORDER.filter((id) => agents.some((agent) => agent.categoryId === id)).map((id) => ({ id }));
}
export const CATEGORY_LIST: { id: string }[] = baseCategories(AGENTS);
