"use client";

import { useState } from "react";
import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowRight, CheckCircle2, Circle, MinusCircle } from "lucide-react";
import type { SetupStepKey } from "@serai/core";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { PanelAutoClaim } from "@/components/panels/panel-auto-claim";
import { PageHeader } from "@/components/ui-bits/page-header";
import { Button } from "@/components/ui/button";
import { APP_BASE } from "@/lib/nav";
import { hubKeys } from "@/lib/query/keys";
import type {
  WorkspaceSetupProgressDashboard,
  WorkspaceSetupStepView
} from "@/lib/dao/workspace-setup-progress";

// PRD operator-activation-loop E3 — the first-run setup wizard. It SEQUENCES the existing
// activation primitives (it adds no new enroll/claim/install/invoke/approve backend): each step
// links to the real surface that performs it (or embeds the existing claim panel), and progress is
// recorded through the SAME governed graph-mutation envelope the CLI/MCP use (advance_setup_step →
// receipt + resource_version). Required progress is derived from observable workspace evidence;
// optional skips and receipt review survive a reload. Once every REQUIRED step is complete the
// command-center gate stops routing here.

const STEP_COPY: Record<SetupStepKey, { title: string; description: string; href: string; cta: string }> = {
  create_project: {
    title: "Create your first project",
    description:
      "Every workspace boots with a default project so scoped work has a home. Add more any time.",
    href: `${APP_BASE}/projects`,
    cta: "Open projects"
  },
  connect_agent: {
    title: "Connect your first agent",
    description:
      "Install the hub CLI, run hub connect, and claim the code it prints — right here. Cursor, ChatGPT/Claude Desktop and OpenClaw are coming; use Claude Code, Codex, Hermes or an MCP client today.",
    href: `${APP_BASE}/agents`,
    cta: "Agent control plane"
  },
  claim_seat: {
    title: "Claim the agent to a seat",
    description:
      "Claiming re-homes the agent out of its holding pen into this workspace and binds it to a seat — done with the claim code above.",
    href: `${APP_BASE}/crew`,
    cta: "Review seats"
  },
  install_tool: {
    title: "Install a safe starter tool",
    description:
      "Install a native/MCP/manual extension from your seeded catalog — a receipt + readiness persist exactly as on the CLI path. (OAuth connectors come later.)",
    href: `${APP_BASE}/tools`,
    cta: "Install from catalog"
  },
  first_invoke: {
    title: "Run a low-risk tool call",
    description: "Make one read-only call so the first governed receipt lands in your ledger.",
    href: `${APP_BASE}/tools`,
    cta: "Go to tools"
  },
  first_approval: {
    title: "Request & approve a gated action",
    description:
      "Drive one write-risk action through request → approve so you see the approval gate work end to end.",
    href: `${APP_BASE}/approvals`,
    cta: "Open approvals"
  },
  view_receipt: {
    title: "See the resulting receipt",
    description: "Open the receipt the approved action produced — the audit trail, from the very first call.",
    href: `${APP_BASE}/receipts`,
    cta: "Open receipts"
  }
};

function StatusIcon({ status }: { status: WorkspaceSetupStepView["status"] }) {
  if (status === "complete") return <CheckCircle2 className="size-5 text-emerald-500" aria-label="complete" />;
  if (status === "skipped") return <MinusCircle className="size-5 text-muted-foreground" aria-label="skipped" />;
  return <Circle className="size-5 text-muted-foreground/60" aria-label="pending" />;
}

export function WorkspaceSetupWizard({ dashboard }: { dashboard: WorkspaceSetupProgressDashboard }) {
  const scope = useHubScope();
  const queryClient = useQueryClient();
  const [working, setWorking] = useState<SetupStepKey | null>(null);
  const [error, setError] = useState<string | null>(null);

  const scopeKey = {
    workspaceId: scope.workspaceId ?? dashboard.workspaceId,
    projectId: scope.projectId ?? (dashboard.projectId || null)
  };

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: hubKeys.dashboard(scopeKey, "command-center") });
  };

  const advance = async (stepKey: SetupStepKey, status: "complete" | "skipped", receiptId?: string) => {
    setWorking(stepKey);
    setError(null);
    try {
      const res = await fetch("/api/graph/mutations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workspaceId: dashboard.workspaceId,
          // Setup progress is workspace-global; let the route default the project.
          projectId: dashboard.projectId || undefined,
          actorId: dashboard.actorId,
          mutationType: "advance_setup_step",
          // E3.A4 — persist which receipt was viewed so view_receipt records the resulting receipt.
          params: receiptId ? { stepKey, status, receiptId } : { stepKey, status }
        })
      });
      const body = (await res.json().catch(() => ({}))) as {
        error?: string;
        result?: { applied?: boolean; decisionReason?: string };
      };
      if (!res.ok || body.result?.applied === false) {
        setError(body.error ?? body.result?.decisionReason ?? "Could not update setup progress.");
        return;
      }
      refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setWorking(null);
    }
  };

  const completed = dashboard.requiredComplete;
  const total = dashboard.requiredTotal;

  return (
    <div className="mx-auto w-full max-w-3xl space-y-6">
      <PageHeader
        title="Finish setting up your workspace"
        subtitle={`Connect an agent, install a starter tool, and run your first governed action. ${completed}/${total} required steps done — progress is saved as you go.`}
      />

      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted" aria-hidden>
        <div
          className="h-full rounded-full bg-emerald-500 transition-all"
          style={{ width: `${total > 0 ? Math.round((completed / total) * 100) : 0}%` }}
        />
      </div>

      <ol className="space-y-3">
        {dashboard.steps.map((step) => {
          const copy = STEP_COPY[step.stepKey];
          const isDone = step.status === "complete" || step.status === "skipped";
          const busy = working === step.stepKey;
          return (
            <li
              key={step.stepKey}
              data-step={step.stepKey}
              data-status={step.status}
              className="rounded-lg border border-border bg-card p-4"
            >
              <div className="flex items-start gap-3">
                <div className="mt-0.5">
                  <StatusIcon status={step.status} />
                </div>
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-medium tabular-nums text-muted-foreground">
                      {step.position}.
                    </span>
                    <h3 className="text-sm font-semibold text-foreground">{copy.title}</h3>
                    {step.required ? (
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                        Required
                      </span>
                    ) : (
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                        Optional
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground">{copy.description}</p>

                  {step.stepKey === "view_receipt" && step.receiptId ? (
                    <p className="text-xs text-muted-foreground">
                      Resulting receipt:{" "}
                      <Link
                        href={`${APP_BASE}/receipts`}
                        className="font-mono font-medium text-foreground underline underline-offset-4"
                      >
                        {step.receiptId}
                      </Link>
                    </p>
                  ) : null}

                  {step.stepKey === "connect_agent" && !isDone ? (
                    <div className="pt-1">
                      <PanelAutoClaim />
                    </div>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <Link
                      href={copy.href}
                      className="inline-flex items-center gap-1 text-xs font-medium text-foreground underline underline-offset-4"
                    >
                      {copy.cta}
                      <ArrowRight className="size-3" />
                    </Link>
                    {!isDone ? (
                      <>
                        {step.required ? (
                          <span className="text-xs text-muted-foreground">
                            Completes automatically when workspace evidence is available.
                          </span>
                        ) : null}
                        {step.stepKey === "view_receipt" && step.receiptId ? (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            onClick={() => advance(step.stepKey, "complete", step.receiptId)}
                          >
                            {busy ? "Saving…" : "Confirm receipt reviewed"}
                          </Button>
                        ) : null}
                        {!step.required ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy}
                            onClick={() => advance(step.stepKey, "skipped")}
                          >
                            Skip
                          </Button>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                </div>
              </div>
            </li>
          );
        })}
      </ol>

      <div className="rounded-lg border border-dashed border-border p-3">
        <p className="text-xs text-muted-foreground">
          <span className="font-medium text-foreground">Coming soon:</span>{" "}
          {dashboard.plannedSurfaces.join(", ")} — these surfaces aren&apos;t installable yet and don&apos;t
          block setup.
        </p>
      </div>

      {error ? <p className="text-xs text-destructive">{error}</p> : null}

      <p className="px-1 text-xs text-muted-foreground">
        Once the required steps are done this wizard steps aside and your full{" "}
        <Link href={`${APP_BASE}/`} className="font-medium text-foreground underline underline-offset-4">
          command center
        </Link>{" "}
        takes over.
      </p>
    </div>
  );
}
