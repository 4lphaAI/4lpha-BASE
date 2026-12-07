"use client";

import * as React from "react";
import { Button } from "@/design-system";
import { agenticEnabled } from "@/lib/agentic";
import { baseLendingSettings, type LendingPreview } from "@/lib/agenticLending";
import { AgenticDeployModal } from "./HireAgenticTradeDeploy";

export function BaseLendingDeploy({ go, preview, capital, name, trigger, target, liquidPercent, maxRepay, cooldown, rescueCount, initialTerm }: {
  go(route: string): void; preview: LendingPreview | null; capital: string; name: string; trigger: string; target: string; liquidPercent: string;
  maxRepay: string; cooldown: string; rescueCount: string;
  /** HIRE-FLOW-SPEC 5.3: the term of a Hire Now copy. */ initialTerm?: 7 | 30 | undefined;
}) {
  const [open, setOpen] = React.useState(false);
  const { reason, settings } = baseLendingSettings({ name, capital, preview, trigger, target, liquidPercent, maxRepay, cooldown, rescueCount });
  const borrower = settings?.lendingBorrower ?? null;
  React.useEffect(() => { setOpen(false); }, [borrower]);
  if (!agenticEnabled) return null;
  return <div className="fl-deploy-actions" style={{ display: "grid", gap: 12, marginTop: 26, paddingTop: 20, borderTop: "1px solid var(--line-1)" }}>
    {preview?.supported && reason !== null ? <p role="status">{reason}</p> : null}
    <div><Button variant="primary" size="lg" disabled={settings === null} onClick={() => setOpen(true)}>Deploy Health Guard</Button></div>
    {open && settings !== null ? <AgenticDeployModal key={borrower} settings={settings} lendingPreview={preview} go={go} label="Health Guard" color="var(--cat-health)" initialTerm={initialTerm}
      onClose={() => setOpen(false)} /> : null}
  </div>;
}
