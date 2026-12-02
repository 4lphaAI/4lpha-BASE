"use client";
/* CORE-SPEC 12.1: what every path outside the Phase 1 allowlist mounts on Base. Static
   text and two in-app links: no effect, no fetch, so a dormant BSC route reaches nothing.
   The modes listed are the build-time switches of lib/agentic.ts, in the Deploy form's order. */
import React from "react";
import { agenticAiEnabled, agenticDcaEnabled, agenticPortfolioEnabled } from "@/lib/agentic";

export function baseOpenModes(): string[] {
  return [agenticAiEnabled && "AI Trade", "Schedule buy", agenticDcaEnabled && "Auto DCA", agenticPortfolioEnabled && "Smart Portfolio"]
    .filter((mode): mode is string => typeof mode === "string");
}

export function BaseNotOpenNotice({ go }: { go: (route: string) => void }) {
  const link = (href: string, text: string) => <a href={href} onClick={(e) => { e.preventDefault(); go(href); }} style={{ color: "var(--brand)" }}>{text}</a>;
  return <div className="fl-shell" data-testid="base-not-open">
    <h1 style={{ font: "var(--type-page-title)", marginBottom: 12 }}>Trading agents are open on Base</h1>
    <p style={{ font: "var(--type-body-md)", color: "var(--text-muted)" }}>{link("/deploy/trading", "Deploy an agent")} ({baseOpenModes().join(", ")}) or {link("/account", "observe a Bankr Wallet")}.</p>
  </div>;
}
