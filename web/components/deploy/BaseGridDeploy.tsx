"use client";
/* GRID-SPEC 11, GRID-INTERFACE 1: the Base grid's Deploy row. The grid hire is the Bankr pop-up of the Base trade modes (the Auto DCA
   branch of `DeployAgentScreen` is the model): the Deploy button, then `AgenticDeployModal` with the body the form built and the
   form's blocked reason, which the pop-up shows itself. The BSC `HireGridDeploy` (Altana session, hire preview, resume) is not
   mounted on Base. Kept out of the untyped screen so this wiring is type-checked. */
import * as React from "react";
import { Button } from "@/design-system";
import { agenticEnabled } from "@/lib/agentic";
import type { TradeSettings } from "@/lib/trade";
import { AgenticDeployModal } from "./HireAgenticTradeDeploy";

export function BaseGridDeploy({ settings, blockedReason, label, color, go, initialTerm }: {
  readonly settings: TradeSettings; readonly blockedReason: string | null; readonly label: string; readonly color: string; go(route: string): void;
  /** HIRE-FLOW-SPEC 5.3: the term of a Hire Now copy. */ readonly initialTerm?: 7 | 30 | undefined;
}) {
  const [open, setOpen] = React.useState(false);
  if (!agenticEnabled) return null;
  return <>
    <div style={{ display: "grid", gap: 14, marginTop: 26, paddingTop: 20, borderTop: "1px solid var(--line-1)" }}>
      <Button variant="primary" size="lg" onClick={() => setOpen(true)}>Deploy {label}</Button>
    </div>
    {open ? <AgenticDeployModal settings={settings} go={go} blockedReason={blockedReason} label={label} color={color} initialTerm={initialTerm}
      onClose={() => setOpen(false)} /> : null}
  </>;
}
