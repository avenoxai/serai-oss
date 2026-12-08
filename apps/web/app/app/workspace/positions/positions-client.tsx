"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Archive, IdCard, Layers, Pencil, Plus, ShieldCheck, Users } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { DataStatePanel } from "@/components/ui-bits/data-state-panel";
import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";
import { StatTile } from "@/components/ui-bits/stat-tile";
import { StatusPill } from "@/components/ui-bits/status-pill";
import { dataStateFromErrorMessage } from "@/lib/data-state";
import { networkErrorNotice } from "@/lib/mutation-notice";
import { scopeKeyOf } from "@/lib/scope-key";
import { canArchivePosition, canEditPosition } from "@/lib/member-actions";
import type { PositionsDashboard } from "@/lib/dao/dashboard";
import { useDashboardQuery } from "@/lib/query/hooks";
import { hubKeys } from "@/lib/query/keys";

const BASE_ROLES = ["admin", "editor", "operator", "viewer"] as const;
const RISK_LEVELS = ["read", "write", "external", "destructive"] as const;
const AUDIENCES = ["seat-private", "seat-crew", "project-shared", "workspace-shared"] as const;

type RiskLevel = (typeof RISK_LEVELS)[number];
type BaseRole = (typeof BASE_ROLES)[number];
type Position = PositionsDashboard["positions"][number];
type Capabilities = Position["capabilities"];

const CAPABILITY_LABELS: Array<{ key: keyof Capabilities; label: string }> = [
  { key: "canRegisterMcp", label: "MCP" },
  { key: "canEnableConnectors", label: "Connectors" },
  { key: "canAddSkills", label: "Skills" },
  { key: "canApproveRequests", label: "Approve" },
  { key: "canManageMembers", label: "Members" },
  { key: "canShareWorkspaceWide", label: "Share-WS" }
];

// What each base role MAY grant (mirrors core roleCapabilityDefaults). The server
// clamps to this anyway; the form uses it to disable capabilities beyond the role so
// the owner can only ever tighten, never (silently) over-request.
function roleCeilingCaps(role: BaseRole): Capabilities {
  const admin = role === "admin";
  const writePlus = admin || role === "editor";
  return {
    canRegisterMcp: admin,
    canEnableConnectors: admin,
    canAddSkills: writePlus,
    canApproveRequests: admin,
    canManageMembers: admin,
    canShareWorkspaceWide: admin
  };
}

function riskTone(risk: string): "read" | "write" | "external" | "destructive" | "neutral" {
  return (RISK_LEVELS as readonly string[]).includes(risk) ? (risk as RiskLevel) : "neutral";
}

type FormState = {
  label: string;
  description: string;
  baseRole: BaseRole;
  riskCeiling: RiskLevel;
  defaultAudience: (typeof AUDIENCES)[number];
  capabilities: Capabilities;
  isDefault: boolean;
};

const EMPTY_FORM: FormState = {
  label: "",
  description: "",
  baseRole: "operator",
  riskCeiling: "write",
  defaultAudience: "seat-private",
  capabilities: roleCeilingCaps("operator"),
  isDefault: false
};

function ChipRow<T extends string>({
  options,
  value,
  onChange
}: {
  options: readonly T[];
  value: T;
  onChange: (next: T) => void;
}) {
  return (
    <div className="flex flex-wrap gap-2">
      {options.map((option) => (
        <Button
          key={option}
          type="button"
          variant={value === option ? "default" : "outline"}
          size="sm"
          onClick={() => onChange(option)}
        >
          {option}
        </Button>
      ))}
    </div>
  );
}

function PositionForm({
  title,
  initial,
  submitLabel,
  lockBaseRole,
  onSubmit
}: {
  title: string;
  initial: FormState;
  submitLabel: string;
  lockBaseRole?: boolean;
  onSubmit: (form: FormState) => Promise<void>;
}) {
  const [form, setForm] = useState<FormState>(initial);
  const [submitting, setSubmitting] = useState(false);
  useEffect(() => setForm(initial), [initial]);

  const ceiling = roleCeilingCaps(form.baseRole);

  async function submit() {
    if (submitting || !form.label.trim()) return;
    setSubmitting(true);
    try {
      await onSubmit(form);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
      </DialogHeader>
      <div className="space-y-4">
        <div className="space-y-1">
          <p className="text-xs text-muted-foreground">Label</p>
          <Input
            value={form.label}
            onChange={(event) => setForm((prev) => ({ ...prev, label: event.target.value }))}
            placeholder="e.g. Support Agent"
          />
        </div>
        <div className="space-y-1">
          <p className="text-xs text-muted-foreground">Description</p>
          <Input
            value={form.description}
            onChange={(event) => setForm((prev) => ({ ...prev, description: event.target.value }))}
            placeholder="What this position is for"
          />
        </div>
        <div className="space-y-1">
          <p className="text-xs text-muted-foreground">Base role</p>
          <ChipRow
            options={BASE_ROLES}
            value={form.baseRole}
            onChange={(baseRole) =>
              !lockBaseRole &&
              setForm((prev) => ({ ...prev, baseRole, capabilities: roleCeilingCaps(baseRole) }))
            }
          />
        </div>
        <div className="space-y-1">
          <p className="text-xs text-muted-foreground">Risk ceiling — the highest tool risk this seat may run</p>
          <ChipRow options={RISK_LEVELS} value={form.riskCeiling} onChange={(riskCeiling) => setForm((prev) => ({ ...prev, riskCeiling }))} />
        </div>
        <div className="space-y-1">
          <p className="text-xs text-muted-foreground">Default data-sharing audience for resources this seat creates</p>
          <ChipRow options={AUDIENCES} value={form.defaultAudience} onChange={(defaultAudience) => setForm((prev) => ({ ...prev, defaultAudience }))} />
        </div>
        <div className="space-y-1">
          <p className="text-xs text-muted-foreground">Capabilities — toggle off to tighten; greyed ones exceed the base role</p>
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            {CAPABILITY_LABELS.map((capability) => {
              const allowed = ceiling[capability.key];
              return (
                <label
                  key={capability.key}
                  className={`flex items-center gap-1.5 text-xs ${allowed ? "text-foreground" : "text-muted-foreground/50"}`}
                >
                  <input
                    type="checkbox"
                    disabled={!allowed}
                    checked={allowed && form.capabilities[capability.key]}
                    onChange={(event) =>
                      setForm((prev) => ({
                        ...prev,
                        capabilities: { ...prev.capabilities, [capability.key]: event.target.checked }
                      }))
                    }
                  />
                  {capability.label}
                </label>
              );
            })}
          </div>
        </div>
        <label className="flex items-center gap-2 text-sm text-foreground">
          <input
            type="checkbox"
            checked={form.isDefault}
            onChange={(event) => setForm((prev) => ({ ...prev, isDefault: event.target.checked }))}
          />
          Apply to new seats by default
        </label>
        <Button type="button" disabled={!form.label.trim() || submitting} onClick={submit}>
          {submitting ? "Saving…" : submitLabel}
        </Button>
      </div>
    </DialogContent>
  );
}

function PositionsSkeleton() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Positions" subtitle="Reusable workspace seat templates and policy ceilings." />
      <CardGridSkeleton count={6} />
    </SurfacePageSkeleton>
  );
}

type ScopedPositionsData = { scopeKey: string; data: PositionsDashboard };

export function PositionsClient({ initialData }: { initialData?: PositionsDashboard }) {
  const scope = useHubScope();
  const queryClient = useQueryClient();
  const scopeKey = scopeKeyOf(scope.workspaceId, scope.projectId);
  const query = useDashboardQuery<PositionsDashboard>(
    "positions",
    { workspaceId: scope.workspaceId ?? "", projectId: scope.projectId }
  );
  const [data, setData] = useState<ScopedPositionsData | null>(
    initialData ? { scopeKey, data: initialData } : null
  );
  const [createOpen, setCreateOpen] = useState(false);
  const [editing, setEditing] = useState<Position | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  // In-flight key ("new"/edit/archive position key) so a control can't fire a duplicate write.
  const [busy, setBusy] = useState<string | undefined>();
  // Latest scope, readable inside an in-flight mutation closure so a response that lands after a
  // workspace switch is dropped rather than applied to the scope now on screen.
  const scopeKeyRef = useRef(scopeKey);
  useEffect(() => {
    scopeKeyRef.current = scopeKey;
  }, [scopeKey]);

  // Auto-dismiss the status notice so a stale "created"/"archived" line never lingers.
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 5000);
    return () => clearTimeout(timer);
  }, [notice]);

  // Clear the local shadow on scope change so the cross-scope transition shows the skeleton
  // instead of the previous workspace's positions/seats until the re-keyed query resolves.
  useEffect(() => {
    setData(null);
  }, [scope.workspaceId, scope.projectId]);

  useEffect(() => {
    if (!query.data?.data) return;
    setData({ scopeKey, data: query.data.data });
    // Do NOT clear the notice here — a mutation's invalidate() refetch resolves into this effect
    // and would wipe the success notice the mutation just set (the 5s timer above dismisses it).
  }, [query.data, scopeKey]);

  const currentData = data?.scopeKey === scopeKey ? data.data : (query.data?.data ?? null);

  function invalidatePositions() {
    const queryScope = { workspaceId: scope.workspaceId ?? "", projectId: scope.projectId };
    void queryClient.invalidateQueries({ queryKey: hubKeys.dashboard(queryScope, "positions") });
    void queryClient.invalidateQueries({ queryKey: hubKeys.dashboard(queryScope, "members") });
  }

  const positionLabelByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const position of currentData?.positions ?? []) map.set(position.key, position.label);
    return map;
  }, [currentData?.positions]);

  async function mutate(method: "POST" | "PATCH" | "DELETE", payload: Record<string, unknown>, successMessage: string) {
    const busyKey = typeof payload.key === "string" ? payload.key : "new";
    if (busy === busyKey) return false;
    setNotice(undefined);
    setBusy(busyKey);
    try {
      const response = await fetch("/api/positions", {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload)
      });
      const result = (await response.json()) as { data?: PositionsDashboard; error?: string };
      // Scope switched mid-flight — drop the result rather than mutate the new scope.
      if (scopeKeyRef.current !== scopeKey) return false;
      if (!response.ok || !result.data) {
        setNotice(result.error ?? "Position update failed.");
        return false;
      }
      setData({ scopeKey, data: result.data });
      invalidatePositions();
      setNotice(successMessage);
      return true;
    } catch (error) {
      if (scopeKeyRef.current !== scopeKey) return false;
      // fetch rejects on offline/DNS/abort — surface it and report failure so the
      // caller (PositionForm.submit) still sees the mutation did not succeed.
      setNotice(networkErrorNotice(error, "Network error — please retry."));
      return false;
    } finally {
      setBusy(undefined);
    }
  }

  if (!scope.workspaceId) {
    return <PageHeader title="Positions" subtitle="Workspace scope is required." />;
  }
  if (!currentData && query.isPending) return <PositionsSkeleton />;
  if (!currentData && query.isError) {
    return (
      <div className="mx-auto w-full max-w-7xl space-y-6">
        <PageHeader title="Positions" subtitle="Live data unavailable" />
        <DataStatePanel
          state={dataStateFromErrorMessage(query.error.message)}
          title="Positions data could not be loaded"
        />
      </div>
    );
  }
  if (!currentData) return <PositionsSkeleton />;

  const activeCount = currentData.positions.filter((position) => position.status === "active").length;
  const seatsWithPosition = currentData.memberPolicies.filter((policy) => policy.resolvedFromTemplate).length;

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader
        title="Positions"
        subtitle="Seat templates the owner controls — base role, risk ceiling, capabilities, data-sharing, and tool defaults a new seat inherits at onboarding."
        actions={
          <Dialog open={createOpen} onOpenChange={setCreateOpen}>
            <DialogTrigger asChild>
              <Button size="sm">
                <Plus className="h-4 w-4" />
                New Position
              </Button>
            </DialogTrigger>
            <PositionForm
              title="New Position"
              initial={EMPTY_FORM}
              submitLabel="Create position"
              onSubmit={async (form) => {
                const ok = await mutate(
                  "POST",
                  {
                    label: form.label,
                    description: form.description || undefined,
                    baseRole: form.baseRole,
                    riskCeiling: form.riskCeiling,
                    defaultAudience: form.defaultAudience,
                    capabilities: form.capabilities,
                    isDefault: form.isDefault
                  },
                  "Position created."
                );
                if (ok) setCreateOpen(false);
              }}
            />
          </Dialog>
        }
      />

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <StatTile icon={IdCard} label="Active positions" value={String(activeCount)} caption="built-in + custom" />
        <StatTile
          icon={Layers}
          label="Default position"
          value={currentData.defaultTemplateKey ? (positionLabelByKey.get(currentData.defaultTemplateKey) ?? currentData.defaultTemplateKey) : "—"}
          caption="applied when none chosen"
        />
        <StatTile icon={Users} label="Seats on a position" value={String(seatsWithPosition)} caption={`of ${currentData.memberPolicies.length} seats`} />
      </div>

      {notice && <p className="text-sm text-muted-foreground">{notice}</p>}

      <section className="rounded-xl border border-border bg-card shadow">
        <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
          <h2 className="text-sm font-semibold text-foreground">Positions</h2>
          <Badge variant="outline" className="text-[10px]">{currentData.positions.length} rows</Badge>
        </div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Position</TableHead>
              <TableHead>Base role</TableHead>
              <TableHead>Risk ceiling</TableHead>
              <TableHead>Default sharing</TableHead>
              <TableHead>Capabilities</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {currentData.positions.map((position) => (
              <TableRow key={position.id}>
                <TableCell>
                  <div className="flex items-center gap-2">
                    <p className="font-medium text-sm text-foreground">{position.label}</p>
                    <Badge variant={position.source === "system" ? "secondary" : "outline"} className="text-[10px]">
                      {position.source}
                    </Badge>
                    {position.isDefault && (
                      <Badge variant="outline" className="text-[10px]">default</Badge>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground">{position.description ?? `Position key: ${position.key}`}</p>
                </TableCell>
                <TableCell>
                  <StatusPill tone="neutral">{position.baseRole}</StatusPill>
                </TableCell>
                <TableCell>
                  <StatusPill tone={riskTone(position.riskCeiling)}>{position.riskCeiling}</StatusPill>
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">{position.defaultAudience}</TableCell>
                <TableCell>
                  <div className="flex flex-wrap gap-1">
                    {CAPABILITY_LABELS.filter((capability) => position.capabilities[capability.key]).map((capability) => (
                      <Badge key={capability.key} variant="outline" className="text-[10px]">
                        {capability.label}
                      </Badge>
                    ))}
                    {CAPABILITY_LABELS.every((capability) => !position.capabilities[capability.key]) && (
                      <span className="text-[10px] text-muted-foreground">restricted</span>
                    )}
                  </div>
                </TableCell>
                <TableCell>
                  <StatusPill tone={position.status === "active" ? "healthy" : "neutral"}>{position.status}</StatusPill>
                </TableCell>
                <TableCell>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="outline" size="sm" className="h-8" disabled={!canEditPosition(position)}>
                        <Pencil className="h-3.5 w-3.5" />
                        Edit
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onSelect={() => setEditing(position)}>
                        <Pencil className="h-3.5 w-3.5" />
                        {position.source === "system" ? "Customise (fork)" : "Edit position"}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        disabled={!canArchivePosition(position) || busy === position.key}
                        onSelect={() => mutate("DELETE", { key: position.key }, "Position archived.")}
                      >
                        <Archive className="h-3.5 w-3.5" />
                        Archive
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </section>

      <section className="rounded-xl border border-border bg-card shadow">
        <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
          <h2 className="text-sm font-semibold text-foreground">Seats &amp; resolved access</h2>
          <Badge variant="outline" className="text-[10px]">{currentData.memberPolicies.length} seats</Badge>
        </div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Seat</TableHead>
              <TableHead>Position</TableHead>
              <TableHead>Role</TableHead>
              <TableHead>Risk ceiling</TableHead>
              <TableHead>Default sharing</TableHead>
              <TableHead>Permissions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {currentData.memberPolicies.map((policy) => (
              <TableRow key={policy.memberId ?? `${policy.role}-${policy.seatTemplateKey ?? "none"}`}>
                <TableCell className="font-mono text-[11px] text-muted-foreground">{policy.memberId}</TableCell>
                <TableCell>
                  {policy.seatTemplateLabel ? (
                    <StatusPill tone="committed">{policy.seatTemplateLabel}</StatusPill>
                  ) : (
                    <span className="text-xs text-muted-foreground">role default</span>
                  )}
                </TableCell>
                <TableCell>
                  <StatusPill tone={policy.role === "owner" || policy.role === "admin" ? "live" : "neutral"}>{policy.role}</StatusPill>
                </TableCell>
                <TableCell>
                  <StatusPill tone={riskTone(policy.riskCeiling)}>{policy.riskCeiling}</StatusPill>
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">{policy.defaultAudience}</TableCell>
                <TableCell className="text-xs text-muted-foreground">
                  <span className="inline-flex items-center gap-1">
                    <ShieldCheck className="h-3 w-3" />
                    {policy.permissions.join(", ")}
                  </span>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </section>

      <Dialog open={Boolean(editing)} onOpenChange={(open) => !open && setEditing(undefined)}>
        {editing && (
          <PositionForm
            title={editing.source === "system" ? `Customise “${editing.label}”` : `Edit “${editing.label}”`}
            submitLabel={editing.source === "system" ? "Create override" : "Save changes"}
            initial={{
              label: editing.label,
              description: editing.description ?? "",
              baseRole: editing.baseRole as FormState["baseRole"],
              riskCeiling: editing.riskCeiling as RiskLevel,
              defaultAudience: editing.defaultAudience as FormState["defaultAudience"],
              capabilities: editing.capabilities,
              isDefault: Boolean(editing.isDefault)
            }}
            onSubmit={async (form) => {
              const ok = await mutate(
                "PATCH",
                {
                  key: editing.key,
                  label: form.label,
                  description: form.description || undefined,
                  baseRole: form.baseRole,
                  riskCeiling: form.riskCeiling,
                  defaultAudience: form.defaultAudience,
                  capabilities: form.capabilities,
                  isDefault: form.isDefault
                },
                editing.source === "system" ? "Position override created." : "Position updated."
              );
              if (ok) setEditing(undefined);
            }}
          />
        )}
      </Dialog>
    </div>
  );
}
