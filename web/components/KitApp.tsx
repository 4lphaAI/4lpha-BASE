"use client";
/* Ported from the Claude Design export (ui_kits/marketplace/App.jsx).
   The state routing is the design's, unchanged: `route` drives the screen.
   The only change is the wallet: the design's `connected` boolean and `onConnect`
   handler are gone, because the header now reads real wagmi state. Mounting is
   Next's job, so the export's `mountKit()` polling loop is dropped. */
import React from "react";

import { KitHeader } from "@/components/screens/KitHeader";
import { MarketplaceScreen } from "@/components/screens/MarketplaceScreen";
import { DeployAgentScreen } from "@/components/screens/DeployAgentScreen";
import { AgentDetailScreen } from "@/components/screens/AgentDetailScreen";
import { AgenticPublicScreen } from "@/components/agentic/AgenticPublicScreen";
import { BaseAccountScreen } from "@/components/agentic/BaseAccountScreen";
import { BaseAgentOwnerScreen } from "@/components/agentic/BaseAgentOwnerScreen";
import { BaseNotOpenNotice } from "@/components/BaseNotOpenNotice";
import { agenticDeployedWallets, agenticEnabled, agenticGridEnabled } from "@/lib/agentic";
import { BASE_LENDING_DEPLOY_ENABLED, BASE_LP_DEPLOY_ENABLED } from "@/lib/baseCatalogueIds";
import { AGENTS } from "@/lib/baseCatalogue";
import { SigmaPet } from "@/components/SigmaPet";
import { WallpaperProvider } from "@/components/wallpaper/Wallpaper";

/** UI-PORT-SPEC 7.1: the owner page's address, the same pattern the proxy allows for `/agentic/` and `/account/`. */
const OWNER_PAGE = /^\/account\/0x[0-9a-fA-F]{40}$/u;
/** BSC handed both screens HireFlow's opener; neither calls it (cards and Hire Now go to `/deploy/<kind>`, F2), and HireFlow is not
    mounted on Base (UI-PORT-SPEC 3.1), so the prop is a no-op. */
const NO_HIRE_FLOW = (): void => undefined;

export function KitApp() {
  const [route, setRoute] = React.useState("/");
  const [search, setSearch] = React.useState("");
  // The remembered wallets are read after mount, so the server render and the first client render agree.
  const [agenticWallets, setAgenticWallets] = React.useState<readonly string[]>([]);

  // URL <-> state route sync: the initial route comes from the address bar (so
  // deep links and reloads work through the catch-all page), `go` pushes
  // history, and back/forward restore the state route. Read in an effect, not in
  // the initialiser, so the server render and the first client render agree.
  React.useEffect(() => {
    const normalize = (path: string) => path === "/my" || path.startsWith("/my/") ? `/account${path.slice(3)}` : path;
    const fromUrl = normalize(window.location.pathname);
    if (fromUrl !== "/" && fromUrl !== route) {
      setRoute(fromUrl);
      if (fromUrl !== window.location.pathname) window.history.replaceState(null, "", fromUrl);
    }
    const onPop = () => setRoute(normalize(window.location.pathname || "/"));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  React.useEffect(() => { if (agenticEnabled) setAgenticWallets(agenticDeployedWallets()); }, []);

  const go = (r: string) => {
    setRoute(r);
    if (window.location.pathname !== r) window.history.pushState(null, "", r);
    window.scrollTo(0, 0);
  };

  // CORE-SPEC 12.1 as amended by UI-PORT-SPEC 2 and 7.2: the closed allowlist replaces the BSC branches. Every other path,
  // each other `/deploy/<kind>` included, mounts the static notice (the proxy already answers
  // 404 for it on a fresh load; this covers in-app navigation). HireFlow is not rendered, and
  // neither MyAgentsScreen nor HiredAgentScreen is mounted (F6).
  const detail = route.startsWith("/agent/") ? AGENTS.find((agent) => agent.id === route.slice("/agent/".length)) : undefined;
  let screen;
  // UI-PORT-SPEC 3.1: the marketplace on the Base catalogue, which is also the home page.
  if (route === "/") screen = <MarketplaceScreen go={go} onHire={NO_HIRE_FLOW} search={search} />;
  // UI-PORT-SPEC 4.1: an id of the Base catalogue only; no BSC fallback to the first card.
  else if (detail !== undefined) screen = <AgentDetailScreen agent={detail} go={go} onHire={NO_HIRE_FLOW} />;
  else if (route === "/deploy/trading") screen = <DeployAgentScreen key={route} kind="trading" go={go} />;
  // GRID-SPEC 4.5, 11: the Grid kind tab's route, only while the grid flag is on (the proxy allows it under the same switch).
  else if (agenticGridEnabled && route === "/deploy/grid") screen = <DeployAgentScreen key={route} kind="grid" go={go} />;
  else if (BASE_LP_DEPLOY_ENABLED && route === "/deploy/lp") screen = <DeployAgentScreen key={route} kind="lp" go={go} />;
  else if (BASE_LENDING_DEPLOY_ENABLED && (route === "/deploy/lending" || route === "/deploy/health")) screen = <DeployAgentScreen key="/deploy/lending" kind="health" go={go} />;
  // AI-TRADE-SPEC 11.2: this is the Base build, so an AI hire's page takes the Base display.
  else if (agenticEnabled && route.startsWith("/agentic/")) screen = <AgenticPublicScreen wallet={route.slice("/agentic/".length)} go={go} baseAi />;
  // UI-PORT-SPEC 5: the BSC account layout with Bankr in place of the passkey (OWNER-SPEC 7.1's panel above the observation panel).
  else if (agenticEnabled && route === "/account") screen = <BaseAccountScreen wallets={agenticWallets} go={go} />;
  // UI-PORT-SPEC 6: the owner page of the agent on that wallet.
  else if (agenticEnabled && OWNER_PAGE.test(route)) screen = <BaseAgentOwnerScreen key={route} wallet={route.slice("/account/".length)} go={go} />;
  else screen = <BaseNotOpenNotice go={go} />;

  return (
    <WallpaperProvider>
      <div className="fl-page">
        <KitHeader route={route} go={go} search={search} onSearchChange={setSearch} />
        {screen}
        {/* Decoration only: the pet reads no state and calls nothing. */}
        <SigmaPet route={route} />
      </div>
    </WallpaperProvider>
  );
}
