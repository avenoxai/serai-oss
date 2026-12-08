"use client";

import { useState } from "react";
import {
  Activity,
  ArrowRight,
  CheckCircle2,
  Cpu,
  Gauge,
  KeyRound,
  PlugZap,
  ShieldCheck,
  Timer,
  UserCog,
  Wrench
} from "lucide-react";
import type {
  ConnectorReadiness,
  ExecutorBackendStatus,
  ModeName,
  RiskLevel,
  ToolActivationStatus,
  ToolExecutorBackend
} from "@serai/core";
import { useQueryClient } from "@tanstack/react-query";
import { Badge } from "@/components/ui/badge";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { hubKeys } from "@/lib/query/keys";
import { ExtensionInstallDialog } from "./extension-install-dialog";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle
} from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from "@/components/ui/table";
import { PageHeader } from "@/components/ui-bits/page-header";
import { StatTile } from "@/components/ui-bits/stat-tile";
import { StatusPill, type StatusPillTone } from "@/components/ui-bits/status-pill";
import { DataStatePanel } from "@/components/ui-bits/data-state-panel";
import { dataStateFromErrorMessage } from "@/lib/data-state";
import type { ExtensionCatalogRow, ExtensionsDashboard } from "@/lib/dao/extensions";
import type { TrustPresetRow } from "@/lib/dao/trust-presets";
import type { OperatingModeBlock, OperatingModeScopeState } from "@/lib/dao/operating-mode";
import { operatingModeSubmitOutcome } from "@/lib/operating-mode-outcome";
import { useDashboardQuery } from "@/lib/query/hooks";
import ToolsLoading from "./loading";

type ToolsDashboardData = {
  extensions: ExtensionsDashboard;
  trustPresets: TrustPresetRow[];
  operatingMode?: OperatingModeBlock;
};

const CONNECTOR_PIPELINE: Array<{ title: string; body: string }> = [
  {
    title: "Catalog",
    body: "Native, Composio, MCP, manual, and ACP entries appear in one workspace-wide catalog."
  },
  {
    title: "Install",
    body: "Workspace install carries credentials, owner, status, and the receipt that authorised it."
  },
  {
    title: "Bind",
    body: "Each project binds the tools it actually wants, with explicit risk + approval defaults."
  },
  {
    title: "Activate",
    body: "Session-scoped activations gate which tools the agent sees; readiness stays visible."
  },
  {
    title: "Audit",
    body: "Hub-routed calls write receipts; rollbacks and disabled installs stay inspectable."
  }
];

function riskTone(risk: RiskLevel | "any"): StatusPillTone {
  if (risk === "write") return "write";
  if (risk === "external") return "external";
  if (risk === "destructive") return "destructive";
  return "read";
}

function readinessTone(status: ConnectorReadiness["status"] | ToolActivationStatus | "not_installed"): StatusPillTone {
  if (status === "ready" || status === "active") return "healthy";
  if (status === "needs_credentials" || status === "degraded" || status === "not_installed") return "pending";
  return "destructive";
}

function backendTone(status: ExecutorBackendStatus): StatusPillTone {
  if (status === "live") return "healthy";
  if (status === "flagged_off") return "pending";
  return "destructive";
}

function resolveClientExecutorBackend(
  tool: { provider: string; executorBackend?: ToolExecutorBackend } | undefined
): ToolExecutorBackend {
  if (tool?.executorBackend) return tool.executorBackend;
  if (tool?.provider === "composio") return "composio";
  if (tool?.provider === "mcp") return "local-mcp";
  return "direct";
}

function primaryReadiness(row: ExtensionCatalogRow): ConnectorReadiness | undefined {
  return row.readiness.find((item) => item.status !== "ready") ?? row.readiness[0];
}

function rowStatus(row: ExtensionCatalogRow): { label: string; tone: StatusPillTone; reason: string } {
  if (!row.install) {
    return {
      label: "not_installed",
      tone: "pending",
      reason: "Install this catalog entry before binding project tools."
    };
  }
  const readiness = primaryReadiness(row);
  if (readiness) {
    return {
      label: readiness.status,
      tone: readinessTone(readiness.status),
      reason: readiness.reason
    };
  }
  return {
    label: row.install.status,
    tone: readinessTone(row.install.status === "disabled" ? "disabled" : "ready"),
    reason: row.install.status === "disabled" ? "Extension install is disabled." : "Installed; bind a project tool to expose it."
  };
}

function commandHint(row: ExtensionCatalogRow): string {
  if (!row.install) return `hub extensions install --catalogEntryId ${row.catalog.id}`;
  if (row.bindings.length === 0 && row.catalog.tools[0]) {
    return `hub extensions bind --installId ${row.install.id} --toolSlug ${row.catalog.tools[0].slug}`;
  }
  if (row.bindings[0]) return `hub extensions readiness --installId ${row.install.id}`;
  return "No agent-callable tools declared.";
}

const MODE_LABEL: Record<ModeName | "standard", string> = {
  standard: "Standard",
  dogfood: "Dogfood",
  safe: "Safe",
  "read-only": "Read-only",
  yolo: "YOLO"
};

const MODE_TAGLINE: Record<ModeName, string> = {
  standard: "Hub-routed catalog/MCP reads flow; write, external, and destructive risks ask for approval.",
  dogfood: "Hub-routed catalog/MCP write, external, and destructive risks ask; egress-shaped native Bash gets dogfood checkpoints.",
  safe: "Hub-routed catalog/MCP risk levels, including reads, ask for approval.",
  "read-only": "Hub-routed catalog/MCP reads flow; write, external, and destructive risks are blocked.",
  yolo: "Hub-routed catalog/MCP risks auto-allow until expiry; inspectors keep recording receipts under advisory posture."
};

// yolo / advisory is the "hub-routed gates are off" state and must read loud; safe / read-only are calm.
function modeTone(state: Extract<OperatingModeScopeState, { implicit: false }>): StatusPillTone {
  if (state.expiredOut) return "pending";
  if (state.mode === "yolo" || state.enforcement === "advisory") return "destructive";
  if (state.mode === "safe" || state.mode === "read-only") return "read";
  return "neutral";
}

function enforcementTone(enforcement: "advisory" | "binding"): StatusPillTone {
  return enforcement === "advisory" ? "destructive" : "healthy";
}

function formatCountdown(expiresAt: string): string {
  const remaining = Date.parse(expiresAt) - Date.now();
  if (!Number.isFinite(remaining) || remaining <= 0) return "expiring now";
  const totalMinutes = Math.floor(remaining / 60000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `expires in ${days}d ${hours}h`;
  if (hours > 0) return `expires in ${hours}h ${minutes}m`;
  return `expires in ${minutes}m`;
}

type ModeMutationAction = "set" | "clear";
type ModeMutationScope = "workspace" | "project";
type ModeMutationRequest = {
  action: ModeMutationAction;
  scope: ModeMutationScope;
  mode?: ModeName;
  ttlHours?: number;
};

function OperatingModeControls({
  workspaceId,
  projectId,
  onChanged
}: {
  workspaceId: string;
  projectId?: string | null;
  onChanged: () => void;
}) {
  const [targetScope, setTargetScope] = useState<ModeMutationScope>(projectId ? "project" : "workspace");
  const [mode, setMode] = useState<ModeName>("safe");
  const [ttlHours, setTtlHours] = useState("");
  const [pending, setPending] = useState<ModeMutationAction | null>(null);
  const [message, setMessage] = useState<{ tone: "ok" | "pending" | "error"; text: string } | null>(null);
  // A change the governed mode tool parked behind an approval: the exact request that was
  // submitted, so "Apply approved change" re-sends the same bound input with the approval id.
  const [awaitingApproval, setAwaitingApproval] = useState<{
    approvalId: string;
    approvalsHref: string;
    request: ModeMutationRequest;
  } | null>(null);
  const projectUnavailable = targetScope === "project" && !projectId;

  async function send(request: ModeMutationRequest, approvalId?: string) {
    setPending(request.action);
    setMessage(null);
    try {
      const response = await fetch("/api/tools/operating-mode", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId, projectId, ...request, ...(approvalId ? { approvalId } : {}) })
      });
      const payload: unknown = await response.json().catch(() => ({}));
      const outcome = operatingModeSubmitOutcome(response, payload, {
        action: request.action,
        scope: request.scope,
        modeLabel: request.mode ? MODE_LABEL[request.mode] : undefined
      });
      setMessage({ tone: outcome.tone, text: outcome.text });
      setAwaitingApproval(
        outcome.kind === "needs_approval"
          ? { approvalId: outcome.approvalId, approvalsHref: outcome.approvalsHref, request }
          : outcome.kind === "executed" ? null : awaitingApproval
      );
      // Only an executed change moved the posture; a pending or blocked one must not refresh it.
      if (outcome.refresh) onChanged();
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : "Mode update failed." });
    } finally {
      setPending(null);
    }
  }

  function submit(action: ModeMutationAction) {
    const ttlValue = ttlHours.trim() ? Number(ttlHours) : undefined;
    return send({
      action,
      scope: targetScope,
      mode: action === "set" ? mode : undefined,
      ttlHours: action === "set" ? ttlValue : undefined
    });
  }

  return (
    <div className="rounded-lg border border-border bg-muted/20 p-4">
      <div className="grid gap-3 md:grid-cols-[1fr_1fr_0.75fr_auto_auto] md:items-end">
        <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
          Scope
          <select
            className="rounded-md border border-border bg-background px-3 py-2 text-sm"
            value={targetScope}
            onChange={(event) => setTargetScope(event.target.value as ModeMutationScope)}
          >
            <option value="workspace">Workspace</option>
            <option value="project" disabled={!projectId}>Project</option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
          Mode
          <select
            className="rounded-md border border-border bg-background px-3 py-2 text-sm"
            value={mode}
            onChange={(event) => setMode(event.target.value as ModeName)}
          >
            {(["standard", "dogfood", "safe", "read-only", "yolo"] as ModeName[]).map((name) => (
              <option key={name} value={name}>{MODE_LABEL[name]}</option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
          TTL hours
          <input
            className="rounded-md border border-border bg-background px-3 py-2 text-sm"
            inputMode="decimal"
            placeholder="optional"
            value={ttlHours}
            onChange={(event) => setTtlHours(event.target.value)}
          />
        </label>
        <button
          type="button"
          className="rounded-md bg-foreground px-3 py-2 text-sm font-medium text-background disabled:cursor-not-allowed disabled:opacity-50"
          disabled={Boolean(pending) || projectUnavailable}
          onClick={() => void submit("set")}
        >
          {pending === "set" ? "Setting..." : "Set mode"}
        </button>
        <button
          type="button"
          className="rounded-md border border-border px-3 py-2 text-sm font-medium text-foreground disabled:cursor-not-allowed disabled:opacity-50"
          disabled={Boolean(pending) || projectUnavailable}
          onClick={() => void submit("clear")}
        >
          {pending === "clear" ? "Clearing..." : "Clear"}
        </button>
      </div>
      {message && (
        <p
          className={
            message.tone === "ok"
              ? "mt-3 text-xs text-emerald-600"
              : message.tone === "pending"
                ? "mt-3 text-xs text-amber-600"
                : "mt-3 text-xs text-destructive"
          }
        >
          {message.text}
        </p>
      )}
      {awaitingApproval && (
        <div className="mt-3 flex flex-wrap items-center gap-3 text-xs">
          <a className="font-medium text-foreground underline" href={awaitingApproval.approvalsHref}>
            Review approval {awaitingApproval.approvalId}
          </a>
          <button
            type="button"
            className="rounded-md border border-border px-3 py-1.5 font-medium text-foreground disabled:cursor-not-allowed disabled:opacity-50"
            disabled={Boolean(pending)}
            onClick={() => void send(awaitingApproval.request, awaitingApproval.approvalId)}
          >
            {pending ? "Applying..." : "Apply approved change"}
          </button>
          <button
            type="button"
            className="text-muted-foreground underline disabled:opacity-50"
            disabled={Boolean(pending)}
            onClick={() => setAwaitingApproval(null)}
          >
            Dismiss
          </button>
        </div>
      )}
      {projectUnavailable && (
        <p className="mt-3 text-xs text-muted-foreground">Select a project before applying project-scoped modes.</p>
      )}
    </div>
  );
}

function OperatingModeScopeCard({ state }: { state: OperatingModeScopeState }) {
  const scopeLabel = state.scope === "workspace" ? "Workspace" : "Project";
  if (state.implicit) {
    return (
      <article className="rounded-lg border border-border bg-background p-4">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline">{scopeLabel}</Badge>
          <StatusPill tone="neutral" withDot>{MODE_LABEL.standard}</StatusPill>
          <span className="text-xs text-muted-foreground">implicit — hub defaults</span>
        </div>
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
          No operating mode is set for this scope. Hub defaults apply to hub-routed calls: reads flow; write,
          external, and destructive risks stay approval-gated. Agent-native and otherwise unrouted calls sit
          outside those hub presets.
        </p>
      </article>
    );
  }

  const tone = modeTone(state);
  const expiryLabel = state.expiredOut
    ? "expired — reverted to defaults"
    : state.soonestExpiresAt
      ? formatCountdown(state.soonestExpiresAt)
      : "no expiry — persistent";

  const governedReach = state.reach?.governedTools?.trim() || "Applies to hub-routed calls.";
  const outsideReach =
    state.reach?.localAllowTools?.trim() ||
    "Agent-native and otherwise unrouted calls are outside these mode presets.";
  const guardReach =
    state.reach?.guardExceptions?.trim() ||
    "Independent local guards may still apply before agent-native calls run.";

  return (
    <article className="rounded-lg border border-border bg-background p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="outline">{scopeLabel}</Badge>
        <StatusPill tone={tone} withDot>{MODE_LABEL[state.mode]}</StatusPill>
        <StatusPill tone={enforcementTone(state.enforcement)}>{state.enforcement}</StatusPill>
        <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
          <Timer className="h-3.5 w-3.5" />
          {expiryLabel}
        </span>
      </div>
      <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{MODE_TAGLINE[state.mode]}</p>
      <div className="mt-3 grid gap-2 text-xs leading-relaxed text-muted-foreground">
        <p>
          <span className="font-medium text-foreground">Governed reach:</span> {governedReach}
        </p>
        <p>
          <span className="font-medium text-foreground">Outside mode presets:</span> {outsideReach}
        </p>
        <p>
          <span className="font-medium text-foreground">Independent guards:</span> {guardReach}
        </p>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span className="font-medium text-foreground">Surfaces:</span>
        {state.surfaceCoverage.allSurfaces ? (
          <StatusPill tone="neutral">all surfaces</StatusPill>
        ) : state.surfaceCoverage.surfaces.length > 0 ? (
          state.surfaceCoverage.surfaces.map((surface) => (
            <StatusPill key={surface} tone="neutral">{surface}</StatusPill>
          ))
        ) : (
          <span>none</span>
        )}
      </div>
      {state.seatTargeted.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1 font-medium text-foreground">
            <UserCog className="h-3.5 w-3.5" />
            Seat overrides:
          </span>
          {state.seatTargeted.map((seat) => (
            <StatusPill key={`${seat.actorId}:${seat.riskLevel}:${seat.surface}`} tone={seat.expired ? "idle" : "pending"}>
              {seat.actorLabel} · {seat.riskLevel} · {seat.decision}
            </StatusPill>
          ))}
        </div>
      )}
    </article>
  );
}

function OperatingModePanel({
  block,
  workspaceId,
  projectId,
  onChanged
}: {
  block: OperatingModeBlock;
  workspaceId: string;
  projectId?: string | null;
  onChanged: () => void;
}) {
  return (
    <Card className="rounded-lg shadow-sm">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Gauge />
          Operating Mode
        </CardTitle>
        <CardDescription>
          The named permission style in force right now. Set or clear it here, or use{" "}
          <code className="font-mono">hub mode set</code> from CLI/MCP. Yolo and advisory posture read loud
          because hub-routed gates are off.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <OperatingModeControls workspaceId={workspaceId} projectId={projectId} onChanged={onChanged} />
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <OperatingModeScopeCard state={block.workspace} />
          {block.project && <OperatingModeScopeCard state={block.project} />}
        </div>
      </CardContent>
    </Card>
  );
}

export function ToolsPageClient() {
  const scope = useHubScope();
  const queryClient = useQueryClient();
  const queryScope = {
    workspaceId: scope.workspaceId ?? "",
    projectId: scope.projectId
  };
  const query = useDashboardQuery<ToolsDashboardData>("tools", queryScope);

  const refreshAfterInstall = () => {
    void queryClient.invalidateQueries({ queryKey: hubKeys.dashboard(queryScope, "tools") });
  };
  const refreshAfterModeChange = () => {
    void queryClient.invalidateQueries({ queryKey: hubKeys.dashboard(queryScope, "tools") });
  };

  if (!scope.workspaceId) return <PageHeader title="Tools" subtitle="Workspace scope is required." />;
  if (query.isPending) return <ToolsLoading />;
  if (query.isError) {
    return (
      <div className="space-y-6">
        <PageHeader
          title="Connector Control Plane"
          subtitle="Install extensions at workspace scope, bind tools to projects, then activate them per session."
        />
        <DataStatePanel state={dataStateFromErrorMessage(query.error.message)} />
      </div>
    );
  }

  const dashboard = query.data.data.extensions;
  const trustMatrix = query.data.data.trustPresets;
  const operatingMode = query.data.data.operatingMode;
  const executorBackends = Object.entries(dashboard.executorBackends) as Array<[
    ToolExecutorBackend,
    { status: ExecutorBackendStatus; featureFlag?: string }
  ]>;

  const stats = [
    { label: "Catalog entries", value: String(dashboard.stats.catalogEntries), detail: "Native, Composio, MCP, manual, ACP" },
    { label: "Installed", value: String(dashboard.stats.installed), detail: "Workspace-level installs only" },
    { label: "Bound tools", value: String(dashboard.stats.boundTools), detail: "Project activation boundary" },
    { label: "Needs attention", value: String(dashboard.stats.needsCredentials + dashboard.stats.disabled), detail: "Credential or disabled states" }
  ];

  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-6">
      <PageHeader
        title="Connector Control Plane"
        subtitle="Install extensions at workspace scope, bind tools to projects, then activate them per session with readiness visible."
        actions={
          <>
            <ExtensionInstallDialog
              variant="mcp"
              rows={dashboard.rows}
              actorId={dashboard.actorId}
              workspaceId={dashboard.workspaceId}
              projectId={dashboard.projectId}
              onInstalled={refreshAfterInstall}
            />
            <ExtensionInstallDialog
              variant="all"
              rows={dashboard.rows}
              actorId={dashboard.actorId}
              workspaceId={dashboard.workspaceId}
              projectId={dashboard.projectId}
              onInstalled={refreshAfterInstall}
            />
          </>
        }
      />

      <section className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
        {stats.map((stat) => (
          <StatTile
            key={stat.label}
            icon={stat.label === "Needs attention" ? KeyRound : stat.label === "Bound tools" ? ShieldCheck : PlugZap}
            label={stat.label}
            value={stat.value}
            caption={stat.detail}
          />
        ))}
      </section>

      {operatingMode && (
        <section>
          <OperatingModePanel
            block={operatingMode}
            workspaceId={scope.workspaceId}
            projectId={scope.projectId}
            onChanged={refreshAfterModeChange}
          />
        </section>
      )}

      <section className="grid grid-cols-1 gap-5 xl:grid-cols-[1.35fr_0.65fr]">
        <Card className="rounded-lg shadow-sm">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <PlugZap />
              Extension Lifecycle
            </CardTitle>
            <CardDescription>
              Workspace install is separate from project binding and session activation; missing credentials and disabled installs stay visible.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            {dashboard.rows.map((row) => {
              const status = rowStatus(row);
              return (
                <article key={row.catalog.id} className="rounded-lg border border-border bg-background p-4">
                  <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-semibold text-foreground">{row.catalog.displayName}</h3>
                        <StatusPill tone={status.tone} withDot>{status.label}</StatusPill>
                        <Badge variant="outline">{row.catalog.sourceType}</Badge>
                        <Badge variant="secondary">{row.catalog.provider}</Badge>
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">{row.catalog.description}</p>
                      <div className="mt-3 flex flex-col gap-1 text-xs text-muted-foreground">
                        <span>Install: <code className="font-mono text-foreground">{row.install?.id ?? "none"}</code></span>
                        <span>Binding count: <code className="font-mono text-foreground">{row.bindings.length}</code></span>
                        <span>Activation count: <code className="font-mono text-foreground">{row.activations.length}</code></span>
                      </div>
                    </div>
                    <div className="max-w-md rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                      <div className="font-medium text-foreground">{status.reason}</div>
                      <code className="mt-1 block break-all font-mono">{commandHint(row)}</code>
                    </div>
                  </div>
                  <Separator className="my-4" />
                  <div className="flex flex-wrap items-center gap-2">
                    {row.catalog.tools.length > 0 ? (
                      row.catalog.tools.map((tool) => (
                        <StatusPill key={tool.slug} tone={riskTone(tool.riskLevel)}>
                          {tool.name}
                        </StatusPill>
                      ))
                    ) : (
                      <span className="text-xs text-muted-foreground">
                        Manual or future adapter. No project-callable tools are declared yet.
                      </span>
                    )}
                  </div>
                </article>
              );
            })}
          </CardContent>
        </Card>

        <Card className="rounded-lg shadow-sm">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <ShieldCheck />
              Route Contract
            </CardTitle>
            <CardDescription>
              Hub-routed extensions share a policy-aware route before an agent can use them.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ol className="flex flex-col gap-4">
              {CONNECTOR_PIPELINE.map((step, index) => (
                <li key={step.title} className="flex gap-3">
                  <div className="flex flex-col items-center">
                    <span className="flex h-7 w-7 items-center justify-center rounded-md border border-border bg-secondary text-xs font-semibold text-secondary-foreground">
                      {index + 1}
                    </span>
                    {index < CONNECTOR_PIPELINE.length - 1 && (
                      <span className="mt-2 h-full w-px bg-border" />
                    )}
                  </div>
                  <div className="pb-2">
                    <h3 className="text-sm font-semibold text-foreground">{step.title}</h3>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{step.body}</p>
                  </div>
                </li>
              ))}
            </ol>
          </CardContent>
        </Card>
      </section>

      <section>
        <Card className="rounded-lg shadow-sm">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Cpu />
              Executor Backends
            </CardTitle>
            <CardDescription>
              Declared executor backends are separated from runtime implementation status. This status is computed
              in the web process; host-command and Composio execute on the agent host (CLI or stdio MCP), whose
              live manifest is returned by the hub_list_tools MCP tool.
            </CardDescription>
          </CardHeader>
          <CardContent className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Backend</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Feature flag</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {executorBackends.map(([backend, state]) => (
                  <TableRow key={backend}>
                    <TableCell className="font-mono text-xs">{backend}</TableCell>
                    <TableCell>
                      <StatusPill tone={backendTone(state.status)}>{state.status}</StatusPill>
                    </TableCell>
                    <TableCell className="font-mono text-xs text-muted-foreground">
                      {state.featureFlag ?? "-"}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </section>

      <section>
        <Card className="rounded-lg shadow-sm">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Activity />
              Readiness
            </CardTitle>
            <CardDescription>
              Credential refs, disabled installs, and bound-tool state are computed from durable extension lifecycle records.
            </CardDescription>
          </CardHeader>
          <CardContent className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Status</TableHead>
                  <TableHead>Install</TableHead>
                  <TableHead>Binding</TableHead>
                  <TableHead>Tool</TableHead>
                  <TableHead>Reason</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {dashboard.readiness.map((item) => (
                  <TableRow key={`${item.installId ?? "install"}:${item.bindingId ?? "workspace"}`}>
                    <TableCell><StatusPill tone={readinessTone(item.status)}>{item.status}</StatusPill></TableCell>
                    <TableCell className="font-mono text-xs">{item.installId}</TableCell>
                    <TableCell className="font-mono text-xs">{item.bindingId ?? "workspace"}</TableCell>
                    <TableCell className="font-mono text-xs">{item.toolId ?? "not_bound"}</TableCell>
                    <TableCell className="max-w-[420px] text-xs text-muted-foreground">{item.reason}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </section>

      <section>
        <Card className="rounded-lg shadow-sm">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <ShieldCheck />
              Trust Matrix
            </CardTitle>
            <CardDescription>
              Simple operator labels compile into versioned Cedar policy bundles.
            </CardDescription>
          </CardHeader>
          <CardContent className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Preset</TableHead>
                  <TableHead>Role</TableHead>
                  <TableHead>Actor</TableHead>
                  <TableHead>Surface</TableHead>
                  <TableHead>Tool pattern</TableHead>
                  <TableHead>Risk</TableHead>
                  <TableHead>Decision</TableHead>
                  <TableHead>Expiry</TableHead>
                  <TableHead>Reason</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {trustMatrix.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell className="font-mono text-xs">{row.id}</TableCell>
                    <TableCell>{row.roleScope}</TableCell>
                    <TableCell className="font-mono text-xs">{row.actorScope}</TableCell>
                    <TableCell>{row.surface}</TableCell>
                    <TableCell className="font-mono text-xs">{row.toolPattern}</TableCell>
                    <TableCell><StatusPill tone={riskTone(row.riskLevel)}>{row.riskLevel}</StatusPill></TableCell>
                    <TableCell>
                      <StatusPill tone={row.decision === "always_allow" ? "healthy" : row.decision === "ask_before" ? "pending" : "destructive"}>
                        {row.decision}
                      </StatusPill>
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">{row.expiresAt}</TableCell>
                    <TableCell className="max-w-[280px] text-xs text-muted-foreground">{row.reason}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </section>

      <section>
        <Card className="rounded-lg shadow-sm">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Wrench />
              Unified Tool Catalog
            </CardTitle>
            <CardDescription>
              Only project-bound, ready tools are exposed to agents; disabled and credential-blocked bindings stay inspectable here.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Tool</TableHead>
                  <TableHead>Provider</TableHead>
                  <TableHead>Route</TableHead>
                  <TableHead>Runtime</TableHead>
                  <TableHead>Scope</TableHead>
                  <TableHead>Risk</TableHead>
                  <TableHead>Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {dashboard.tools.map((tool) => {
                  const executorBackend = resolveClientExecutorBackend(tool);
                  const backendStatus = dashboard.executorBackends[executorBackend]?.status ?? "not_implemented";
                  return (
                    <TableRow key={tool.id}>
                      <TableCell>
                        <div className="flex flex-col gap-1">
                          <span className="font-medium text-foreground">{tool.name}</span>
                          <span className="text-xs text-muted-foreground">{tool.namespace}</span>
                        </div>
                      </TableCell>
                      <TableCell className="text-muted-foreground">{tool.provider}</TableCell>
                      <TableCell>
                        <div className="flex items-center gap-2 text-xs text-muted-foreground">
                          <code className="font-mono">{executorBackend}</code>
                          <ArrowRight />
                        </div>
                      </TableCell>
                      <TableCell>
                        <StatusPill tone={backendTone(backendStatus)}>{backendStatus}</StatusPill>
                      </TableCell>
                      <TableCell><Badge variant="outline">{tool.scope}</Badge></TableCell>
                      <TableCell><StatusPill tone={riskTone(tool.riskLevel)}>{tool.riskLevel}</StatusPill></TableCell>
                      <TableCell><StatusPill tone={readinessTone(tool.status ?? "active")}>{tool.status ?? "active"}</StatusPill></TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </section>

      <section className="grid grid-cols-1 gap-2 md:grid-cols-4">
        {["Catalog", "Install", "Bind", "Activate"].map((item) => (
          <div key={item} className="flex items-center gap-2 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
            <CheckCircle2 className="text-foreground" />
            <span>{item}</span>
          </div>
        ))}
      </section>
    </div>
  );
}
