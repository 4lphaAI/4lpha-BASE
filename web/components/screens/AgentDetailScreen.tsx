// @ts-nocheck -- Ported design JSX, kept byte-identical on purpose. The export is
// untyped and its ~20 inline sub-components would each need a hand-written prop
// interface; annotating them would mean editing the very markup this port exists
// to preserve. Type safety stops at this boundary: KitApp, KitHeader, the design
// system declarations and lib/ are all fully checked.
"use client";
/* Ported from the Claude Design export (ui_kits/marketplace/AgentDetailScreen.jsx).
   The JSX body is unchanged; only the IIFE wrapper, the design-system
   namespace proxies and the window globals became real imports/exports. */
import React from "react";
import { ActivityRow, Button, Category, ChartFrame, Icon, MetricTile, PermissionItem, SegmentedToggle, TierBadge } from "@/design-system";
import { GridLadderExplainer } from "@/components/explainers/GridLadderExplainer";
import { TradeExplainer } from "@/components/explainers/TradeExplainer";
import { RangeExplainer } from "@/components/explainers/RangeExplainer";
import { CompoundExplainer } from "@/components/explainers/CompoundExplainer";
import { LendingExplainer } from "@/components/explainers/LendingExplainer";
import { ScheduleExplainer } from "@/components/explainers/ScheduleExplainer";
import { DcaExplainer } from "@/components/explainers/DcaExplainer";
import { SmartExplainer } from "@/components/explainers/SmartExplainer";
import { baseAgentDeployPath } from "@/lib/baseCatalogue";
import { BASE_LENDING_DEPLOY_ENABLED, BASE_LP_DEPLOY_ENABLED } from "@/lib/baseCatalogueIds";

import { AgentProtocolMarks } from "@/components/AgentProtocolMarks";

const permissions = {
  grid: ["Use your selected B20/USDC pool.", "Open a buy level and a sell level.", "Shift both after a confirmed crossing.", "Respect your daily shift limit."],
  range: ["Manage your selected LP position.", "Track price against your range.", "Rebalance when enabled.", "Wait for the rebalance cooldown."],
  compound: ["Manage your selected LP position.", "Track fees earned by that position.", "Collect fees above your threshold.", "Reinvest fees when enabled."],
  lending: ["A 10 USDC cap needs at least 10 USDC.", "Monitor your Aave USDC loan.", "Supply spare USDC from your reserve.", "Check loan health after each repay."],
  trade: ["Three 5 USDC slots need 15 USDC before fees.", "Screen eligible B20 stocks.", "Size buys within your budget.", "Sell under your exit rules."],
  schedule: ["Buy your chosen B20 stock.", "Spend a fixed amount per buy.", "Follow your purchase schedule.", "Hold the shares you buy."],
  dca: ["Open a round with a base buy.", "Add buys at your dip levels.", "Sell at your take-profit target.", "Stop on loss and keep the stock."],
  smart: ["Hold your selected B20 basket.", "Check weights at your interval.", "Trade when drift exceeds your limit.", "Restore your target allocation."],
};

const minimumCapital = {
  grid: "Minimum: from 10 USDC, based on grid settings.",
  range: "Minimum delegated capital: 10 USDC.",
  compound: "Minimum delegated capital: 10 USDC.",
  lending: "Minimum reserve: your per-rescue USDC cap.",
  trade: "Minimum: max buy × slots, plus any buy fees.",
  schedule: "Minimum: one scheduled buy, from 3 USDC.",
  dca: "Minimum: 35 USDC (25 base + 10 dip buy).",
  smart: "Minimum: 50 USDC for 2 stocks, +25 per extra.",
};

function Panel({ title, action, children, pad = true }) {
  return (
    <section style={{ border: "1px solid var(--border-card)", borderRadius: "var(--radius-md)", background: "var(--surface-card)" }}>
      {title && (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "16px 20px", borderBottom: "1px solid var(--line-1)" }}>
          <span style={{ font: "var(--type-card-title)" }}>{title}</span>{action}
        </div>
      )}
      <div style={pad ? { padding: 20 } : undefined}>{children}</div>
    </section>
  );
}

function AgentDetailScreen({ agent, go, onHire }) {
  const cat = Category(agent.categoryId);
  const strategy = agent.explainer ?? (agent.categoryId === "lp" ? "range" : agent.categoryId);
  const isAegisLP = agent.id === "aegis-lp";
  const baseLp = BASE_LP_DEPLOY_ENABLED && agent.categoryId === "lp";
  const baseLending = BASE_LENDING_DEPLOY_ENABLED && agent.categoryId === "health";
  const [range, setRange] = React.useState("30d");
  const metrics = agent.metrics || [
    { label: cat.metricLabel, value: agent.metricValue, tone: agent.metricTone === "flat" ? "flat" : "profit", note: "on-chain" },
    { label: "Users hiring", value: String(agent.hiredCount), note: "right now" },
    { label: "Fee", value: agent.price, note: agent.priceUnit },
    { label: "Protocol", value: agent.protocol, note: "Base" },
  ];
  return (
    <div className="fl-shell fl-agent-detail-page">
      <Button variant="ghost" size="sm" icon={<Icon name="chevron-right" size={14} style={{ transform: "rotate(180deg)" }} />} onClick={() => go("/")}>Marketplace</Button>

      <div className="fl-detail-hero" style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 32, flexWrap: "wrap", margin: "16px 0 28px" }}>
        <div style={{ display: "flex", gap: 16, minWidth: 0 }}>
          <span className="fl-card__glyph" style={{ width: 44, height: 44, color: cat.color, borderColor: cat.color, background: cat.tint }}>
            <Icon name={cat.icon} size={22} />
          </span>
          <div style={{ display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <h1 style={{ font: "var(--type-page-title)" }}>{agent.name}</h1>
              <TierBadge tier={isAegisLP ? "verified" : agent.tier} />
            </div>
            <p style={{ font: "var(--type-body-md)", color: "var(--text-muted)", maxWidth: "62ch" }}>{agent.tagline}</p>
            <div className="fl-card__meta" style={{ padding: 0 }}>
              <AgentProtocolMarks categoryId={agent.categoryId} includeWallet />
              <span>{cat.label}</span>
            </div>
          </div>
        </div>
        <div className="fl-detail-cta" style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 10 }}>
          <Button variant="primary" size="lg" onClick={() => go(baseAgentDeployPath(agent))} disabled={agent.disabled}>{agent.disabled ? "At capacity" : "Hire Now"}</Button>
          <span style={{ font: "var(--weight-regular) var(--text-sm)/1 var(--font-sans)", color: "var(--text-subtle)" }}>Takes 3 steps. You can revoke anytime.</span>
        </div>
      </div>

      <div className="fl-metrics-grid" style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: 16 }}>
        {metrics.map((m) => <MetricTile key={m.label} {...m} />)}
      </div>

      <div className="fl-detail-grid" style={{ display: "grid", gridTemplateColumns: "minmax(0,1.55fr) minmax(0,1fr)", gap: 16, marginTop: 16, alignItems: "start" }}>
        <div className="fl-detail-main" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          {agent.categoryId === "grid"
            ? <GridLadderExplainer pair={agent.pair || "NVDAc / USDC"} protocol={agent.protocol} budget={agent.dailyCap || "500 USDC"} />
            : agent.explainer === "compound" ? <CompoundExplainer pair={agent.pair || "NVDAc / USDC"} protocol={agent.protocol} />
            : agent.explainer === "smart" ? <SmartExplainer protocol={agent.protocol} />
            : agent.explainer === "dca" ? <DcaExplainer protocol={agent.protocol} />
            : agent.explainer === "schedule" ? <ScheduleExplainer protocol={agent.protocol} />
            : agent.explainer === "trade" ? <TradeExplainer pair={agent.pair || "NVDAc / USDC"} protocol={agent.protocol} />
            : agent.explainer === "lending" ? <LendingExplainer protocol={agent.protocol} baseLending={baseLending} />
            : agent.categoryId === "lp" ? <RangeExplainer pair={agent.pair || "NVDAc / USDC"} protocol={agent.protocol} />
            : <>
          <ChartFrame title="Cumulative PnL" value={agent.metricValue} valueTone="profit" height={180}
            right={<SegmentedToggle value={range} onChange={setRange} options={["7d", "30d", "90d"]} />}
            series={agent.series || [0, 12, 9, 30, 26, 48, 62, 58, 84, 96, 92, 118]}
            axis={["12 Jun", "27 Jun", "Today"]} />

          <Panel title="On-chain activity" pad={false}
            action={<a href="https://bscscan.com" target="_blank" rel="noreferrer" style={{ font: "var(--type-mono-xs)", display: "flex", gap: 5, alignItems: "center" }}>BscScan<Icon name="external" size={12} /></a>}>
            <div>
              {(agent.activity || []).map((r, i) => <ActivityRow key={i} {...r} href="https://bscscan.com" />)}
              {!agent.activity && <div style={{ padding: 20, font: "var(--type-body-md)", color: "var(--text-subtle)" }}>No public activity in the last 24 hours.</div>}
            </div>
          </Panel>
            </>}
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <Panel title="What this agent is allowed to do">
            <PermissionItem kind="info">{minimumCapital[strategy]}</PermissionItem>
            {permissions[strategy].map(line => (
              <PermissionItem key={line}>{line}</PermissionItem>
            ))}
            <PermissionItem kind="deny">Withdraw funds to any wallet but yours.</PermissionItem>
            <PermissionItem kind="deny">Touch assets outside your delegated capital.</PermissionItem>
            <PermissionItem kind="info">Revoke your Bankr key at any time.</PermissionItem>
          </Panel>

          <Panel title="Pricing">
            <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
              <span style={{ font: "var(--weight-semibold) var(--text-3xl)/1 var(--font-mono)" }}>0%</span>
              <span style={{ font: "var(--type-body)", color: "var(--text-muted)" }}>performance fee</span>
            </div>
            <div style={{ marginTop: 14 }}>
              {baseLp ? <PermissionItem kind="info">Bankr charges a swap fee. Your Bankr Wallet pays ETH gas for position operations on Base.</PermissionItem> : <>
                <PermissionItem kind="info">Zero fees this month, include LLM model usage.</PermissionItem>
                <PermissionItem kind="info">Bankr pays the network fee of each swap and charges 0.5 % per swap. No paid data on Base yet.</PermissionItem>
              </>}
            </div>
          </Panel>
        </div>
      </div>
    </div>
  );
}

export { AgentDetailScreen, Panel };
