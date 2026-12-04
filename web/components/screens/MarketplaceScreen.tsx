// @ts-nocheck -- Ported design JSX, kept byte-identical on purpose. The export is
// untyped and its ~20 inline sub-components would each need a hand-written prop
// interface; annotating them would mean editing the very markup this port exists
// to preserve. Type safety stops at this boundary: KitApp, KitHeader, the design
// system declarations and lib/ are all fully checked.
"use client";
/* Ported from the Claude Design export (ui_kits/marketplace/MarketplaceScreen.jsx).
   The JSX body is unchanged; only the IIFE wrapper, the design-system
   namespace proxies and the window globals became real imports/exports. */
import React from "react";
import { AgentCard, Button, Category, EmptyState, FilterChip } from "@/design-system";
import { AGENTS, baseAgentDeployPath, CATEGORY_LIST } from "@/lib/baseCatalogue";
import { DeployAgentSection } from "@/components/screens/DeployAgentScreen";
// Operator hotfix 2026-12-02: the Running tab, right of All.
import { RUNNING_CSS, RunningAgentCard, RunningChipLabel, runningCatalogue, takeRunningTab, useRunningAgents } from "@/components/screens/RunningAgents";
import { agenticEnabled } from "@/lib/agentic";

const MARKETPLACE_CARD_CSS = `
.fl-marketplace-page .fl-card__price-value--zero{display:inline-block;padding:0;border:0;background:transparent;letter-spacing:normal;position:static}
.fl-marketplace-page .fl-card__price-value--zero::before{content:none;animation:none}
.fl-marketplace-page .fl-card__price-unit{padding-left:0}
.fl-marketplace-page .fl-zerofee{position:relative;display:inline-flex;align-items:center;border-radius:999px;padding:3px 10px;isolation:isolate}
.fl-marketplace-page .fl-zerofee__ring{position:absolute;inset:0;border-radius:inherit;overflow:hidden}
.fl-marketplace-page .fl-zerofee__ring::before{content:"";position:absolute;inset:-60%;background:conic-gradient(from 0deg,transparent 0deg 250deg,var(--brand-hover) 285deg,var(--brand) 305deg,transparent 330deg 360deg);animation:fl-zerofee-spin 2.6s linear infinite}
.fl-marketplace-page .fl-zerofee__ring::after{content:"";position:absolute;inset:1.5px;border-radius:inherit;background:var(--surface-card)}
.fl-marketplace-page .fl-card:hover .fl-zerofee__ring::after{background:var(--surface-card-hover)}
.fl-marketplace-page .fl-card--registry .fl-zerofee__ring::after{background:var(--surface-sunken)}
.fl-marketplace-page .fl-zerofee__text{position:relative;z-index:1;font:var(--weight-semibold) var(--text-xs)/1 var(--font-mono);color:var(--brand);letter-spacing:.02em}
@keyframes fl-zerofee-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.fl-marketplace-page .fl-zerofee__ring::before{animation:none}}
`;

function MarketplaceScreen({ go, onHire, search = "" }) {
  const [filter, setFilter] = React.useState(() => agenticEnabled && takeRunningTab() ? "running" : "all");
  const filtersRef = React.useRef(null);
  React.useEffect(() => { if (filter === "running") filtersRef.current?.scrollIntoView({ block: "start" }); }, []);
  const query = search.trim().toLocaleLowerCase();
  const list = AGENTS.filter((agent) => {
    const matchesFilter = filter === "all" || agent.categoryId === filter;
    if (!query) return matchesFilter;
    const searchable = [agent.name, agent.tagline, agent.protocol, agent.pair, agent.categoryId].filter(Boolean).join(" ").toLocaleLowerCase();
    return matchesFilter && searchable.includes(query);
  });
  const count = (id) => AGENTS.filter((a) => a.categoryId === id).length;
  const running = useRunningAgents(filter === "running");
  const runningList = running.agents.filter((agent) => {
    if (!query) return true;
    const card = runningCatalogue(agent.kind);
    return [agent.name, agent.walletAddress, card.name, card.tagline, card.categoryId].filter(Boolean).join(" ").toLocaleLowerCase().includes(query);
  });

  return (
    <div className="fl-shell fl-marketplace-page">
      <style>{MARKETPLACE_CARD_CSS + RUNNING_CSS}</style>
      <DeployAgentSection go={go} />
      <div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between", gap: 24, flexWrap: "wrap" }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <h1 style={{ font: "var(--type-page-title)" }}>Hire an agent</h1>
          <p style={{ font: "var(--type-body-md)", color: "var(--text-muted)", maxWidth: "56ch" }}>
            Autonomous agents that manage your tokenized stock positions on Base.
          </p>
        </div>
      </div>

      <div ref={filtersRef} className="fl-marketplace-filters" style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", margin: "24px 0 20px" }}>
        <FilterChip active={filter === "all"} count={AGENTS.length} onClick={() => setFilter("all")} />
        {agenticEnabled ? <FilterChip label={<RunningChipLabel />} count={running.loaded && !running.failed ? running.agents.length : undefined} active={filter === "running"} onClick={() => setFilter("running")} /> : null}
        {CATEGORY_LIST.map((c) => (
          <FilterChip key={c.id} label={Category(c.id).label} count={count(c.id)} active={filter === c.id} onClick={() => setFilter(c.id)} />
        ))}
      </div>

      {filter === "running" ? (
        runningList.length ? (
          <div className="fl-grid">
            {runningList.map((agent) => <RunningAgentCard key={agent.walletAddress} agent={agent} go={go} />)}
          </div>
        ) : (
          <EmptyState icon={running.failed ? "warning" : "live"}
            title={!running.loaded ? "Loading running agents..." : running.failed ? "Running agents could not be loaded" : query ? "No running agents match this search" : "No agents running right now"}
            action={running.loaded ? <Button variant="primary" onClick={() => setFilter("all")}>Browse all agents</Button> : null}>
            {running.failed ? "Try again in a moment." : "Agents hired on Base appear here while they run."}
          </EmptyState>
        )
      ) : list.length ? (
        <div className="fl-grid">
          {list.map((a) => (
            <AgentCard key={a.id} {...a} onOpen={() => go(`/agent/${a.id}`)} onHire={() => go(baseAgentDeployPath(a))} style={{ cursor: "pointer" }}
              onClick={(e) => { if (!e.target.closest("button")) go(`/agent/${a.id}`); }} />
          ))}
        </div>
      ) : (
        <EmptyState icon="search" title="No agents match these filters" action={<Button variant="primary" onClick={() => setFilter("all")}>Show all agents</Button>}>
          Try a different search or filter, or browse all {AGENTS.length} agents.
        </EmptyState>
      )}
    </div>
  );
}

export { MarketplaceScreen };
