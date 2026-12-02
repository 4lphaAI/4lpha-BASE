/* UI-PORT-SPEC 3.2 and 7.1 as amended by Revision 2: the ids of the Base catalogue. This is the one list the catalogue
   (`lib/baseCatalogue.ts`), the client router and the proxy read, so `/agent/<id>` is allowed on a fresh load exactly when
   the marketplace shows that card. It imports nothing, so the proxy's bundle carries no React, design system or trade code.

   Revision 2 (operator, 2026-11-28, "Hiện đủ, bấm ra trang thông báo"): the marketplace shows every BSC card, 1:1, in BSC
   order, whatever the mode switches say (BSC shows them all too). The Grid, LP and Lending cards open their detail page;
   their Hire buttons lead to `/deploy/<kind>`, which mounts the notice on Base until those phases are built. */

/** Every entry of `lib/design-data.ts`, in BSC order. */
export const BASE_AGENT_IDS: readonly string[] = [
  "grid-keeper",
  "ladder-bnb",
  "range-pilot",
  "aegis-lp",
  "yield-router",
  "vector-trader",
  "atlas-trader",
  "smart-portfolio",
  "health-guard",
];

/**
 * GRID-SPEC 4.2, 4.5, 11: the switch of the Grid deploy route, `/deploy/grid`, read by the proxy and the router (and, as
 * `agenticGridEnabled`, by the screens), written out literally so Next inlines it in the proxy's bundle. On, `/deploy/grid`
 * is allowed on a fresh load and mounts the Grid deploy form; off, it answers 404 on a fresh load and mounts the notice in
 * app, as Revision 2 has it for a phase not built.
 */
export const BASE_GRID_DEPLOY_ENABLED: boolean = process.env.NEXT_PUBLIC_AGENTIC_GRID_ENABLED === "true";
export const BASE_LP_DEPLOY_ENABLED: boolean = process.env.NEXT_PUBLIC_AGENTIC_LP_ENABLED === "true";
export const BASE_LENDING_DEPLOY_ENABLED: boolean = process.env.NEXT_PUBLIC_AGENTIC_LENDING_ENABLED === "true";
