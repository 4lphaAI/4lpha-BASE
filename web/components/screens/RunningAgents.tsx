"use client";
/* Operator hotfix 2026-12-02: the marketplace's Running tab. Every running 4lpha agent on Base, from the public
   `GET /api/agentic/running` (wallet, name, strategy kind, paused, start), drawn in the markup and classes of the catalogue's
   AgentCard so the two grids look alike. A card opens the agent's public page `/agentic/<W>`; nothing here hires, signs or
   reads a key. */
import * as React from "react";
import { Button, Category, PROTOCOL_LOGOS, StatusBadge, Icon } from "@/design-system";
import { AgentProtocolMarks } from "@/components/AgentProtocolMarks";
import { AGENTS } from "@/lib/baseCatalogue";
import { RESOURCES } from "@/lib/design-resources";
import { agenticEnabled, agenticRequest } from "@/lib/agentic";

export type RunningAgent = { walletAddress: string; name: string | null; kind: string; paused: boolean; startedAtMs: number | null };
export type RunningState = { agents: readonly RunningAgent[]; loaded: boolean; failed: boolean };

/** The catalogue card each strategy kind belongs to: its category, its default name and its tagline. */
const KIND_CARD: Readonly<Record<string, string>> = {
  schedule: "vector-trader", dca: "atlas-trader", portfolio: "smart-portfolio", ai: "yield-router", trading: "yield-router",
  grid: "grid-keeper", lp: "range-pilot", lending: "health-guard",
};
/** The Trading modes' own logos, the ones the Deploy form's mode tiles show (masks, tinted with the category colour). */
const MODE_LOGO: Readonly<Record<string, string>> = { portfolio: RESOURCES.modeSmart, dca: RESOURCES.modeDca, schedule: RESOURCES.modeSched, ai: RESOURCES.modeAi };
const REFRESH_MS = 30_000, PREFETCH_MS = 1_000;

export function runningCatalogue(kind: string) {
  return AGENTS.find((agent) => agent.id === KIND_CARD[kind]) ?? AGENTS.find((agent) => agent.id === "yield-router") ?? AGENTS[0]!;
}

const shortWallet = (address: string) => address.slice(0, 6) + "..." + address.slice(-4);
const since = (ms: number | null) => ms === null ? null : "since " + new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric" });

/** Reads the list once the marketplace has stayed up for a second (so a deep link that passes through "/" sends nothing), then
    at once and every 30 s while `live` is true (the Running tab is open). */
export function useRunningAgents(live: boolean): RunningState {
  const [state, setState] = React.useState<RunningState>({ agents: [], loaded: false, failed: false });
  const read = React.useCallback(async (signal?: AbortSignal) => {
    try {
      const value = await agenticRequest<{ agents: RunningAgent[] }>("running", undefined, "POST", signal);
      setState({ agents: Array.isArray(value.agents) ? value.agents : [], loaded: true, failed: false });
    } catch {
      if (signal?.aborted !== true) setState((previous) => ({ ...previous, loaded: true, failed: true }));
    }
  }, []);
  React.useEffect(() => {
    if (!agenticEnabled) return;
    const controller = new AbortController();
    const timer = setTimeout(() => { void read(controller.signal); }, PREFETCH_MS);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [read]);
  React.useEffect(() => {
    if (!agenticEnabled || !live) return;
    const controller = new AbortController();
    void read(controller.signal);
    const timer = setInterval(() => { void read(controller.signal); }, REFRESH_MS);
    return () => { clearInterval(timer); controller.abort(); };
  }, [live, read]);
  return state;
}

export function RunningAgentCard({ agent, go }: { agent: RunningAgent; go(route: string): void }) {
  const card = runningCatalogue(agent.kind), cat = Category(card.categoryId), open = () => go("/agentic/" + agent.walletAddress);
  const started = since(agent.startedAtMs), mode = MODE_LOGO[agent.kind];
  return <article className="fl-card" data-running={agent.walletAddress} role="link" tabIndex={0} title={`Open ${agent.walletAddress}`} style={{ cursor: "pointer" }}
    onClick={(event) => { if (!(event.target as HTMLElement).closest("button")) open(); }}
    onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); open(); } }}>
    <div className="fl-card__head">
      <div style={{ display: "flex", gap: "var(--space-5)", minWidth: 0 }}>
        <span className="fl-card__glyph" style={{ color: cat.color, borderColor: cat.color, background: cat.tint, width: 37, height: 37 }}>
          {mode === undefined ? <Icon name={cat.icon} size={22} /> : <span aria-hidden="true" data-mode-logo={agent.kind} style={{ width: 24, height: 24, display: "block", background: cat.color,
            WebkitMaskImage: `url("${mode}")`, maskImage: `url("${mode}")`, WebkitMaskSize: "contain", maskSize: "contain", WebkitMaskRepeat: "no-repeat", maskRepeat: "no-repeat", WebkitMaskPosition: "center", maskPosition: "center" }} />}
        </span>
        <div style={{ minWidth: 0 }}>
          <div className="fl-card__name">{agent.name ?? card.name}</div>
          <div className="fl-cat" style={{ marginTop: 3 }}>{cat.label}</div>
        </div>
      </div>
      <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "var(--space-3)" }}>
        <StatusBadge status={agent.paused ? "paused" : "live"} pill label={agent.paused ? "Paused" : "Running"} />
      </div>
    </div>
    <p className="fl-card__tagline">{card.tagline}</p>
    <div className="fl-card__spec">
      <span className="fl-card__spec-group"><AgentProtocolMarks categoryId={card.categoryId} /></span>
      <span className="fl-card__spec-divider" aria-hidden="true" />
      <span className="fl-card__spec-group">
        <span className="fl-card__spec-item"><img src={PROTOCOL_LOGOS["bankr-wallet"]} alt="" className="fl-card__spec-logo fl-card__spec-logo--square" />Bankr Wallet</span>
      </span>
    </div>
    <div className="fl-card__foot">
      <div className="fl-card__price" style={{ display: "grid", gap: 4 }}>
        <span style={{ font: "var(--weight-medium) var(--text-xs)/1 var(--font-mono)", color: "var(--ink-1)" }}>{shortWallet(agent.walletAddress)}</span>
        {started === null ? null : <span className="fl-card__price-unit">{started}</span>}
      </div>
      <Button variant="secondary" size="sm" onClick={open}>View agent</Button>
    </div>
  </article>;
}

/** The chip's label: a live dot and "Running". */
export function RunningChipLabel() {
  return <><span className="fl-chip__dot fl-running-dot" aria-hidden="true" />Running</>;
}

export const RUNNING_CSS = `
.fl-marketplace-page .fl-running-dot{background:var(--live);box-shadow:0 0 0 0 color-mix(in srgb,var(--live) 60%,transparent);animation:fl-running-pulse 1.8s ease-out infinite}
@keyframes fl-running-pulse{0%{box-shadow:0 0 0 0 color-mix(in srgb,var(--live) 55%,transparent)}70%{box-shadow:0 0 0 6px transparent}100%{box-shadow:0 0 0 0 transparent}}
@media (prefers-reduced-motion:reduce){.fl-marketplace-page .fl-running-dot{animation:none}}
`;
