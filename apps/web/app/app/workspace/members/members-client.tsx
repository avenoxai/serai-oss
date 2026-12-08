"use client";

import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Ban, ChevronDown, ShieldCheck, UserPlus } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { DataStatePanel } from "@/components/ui-bits/data-state-panel";
import { PageHeader } from "@/components/ui-bits/page-header";
import { SurfacePageSkeleton, TableSkeleton } from "@/components/ui-bits/surface-skeletons";
import { StatusPill } from "@/components/ui-bits/status-pill";
import { NoWorkspaceState } from "@/components/workspace/no-workspace-state";
import { dataStateFromErrorMessage } from "@/lib/data-state";
import { networkErrorNotice } from "@/lib/mutation-notice";
import { scopeKeyOf } from "@/lib/scope-key";
import type { MembersDashboard } from "@/lib/dao/dashboard";
import { canChangeMemberRole, canDisableMember } from "@/lib/member-actions";
import { useDashboardQuery } from "@/lib/query/hooks";
import { hubKeys } from "@/lib/query/keys";

const roles = ["admin", "editor", "operator", "viewer"] as const;

type Position = { key: string; label: string; baseRole: string; status: string };

function isPosition(value: unknown): value is Position {
  if (!value || typeof value !== "object") return false;
  const position = value as Record<string, unknown>;
  return typeof position.key === "string" && typeof position.label === "string" &&
    typeof position.baseRole === "string" && typeof position.status === "string";
}

// The invite dialog and the per-row role menu are click-only, so their Radix dialog/menu/popper/
// focus-guard code lives in ./member-overlays and stays out of this route's first-load JS
// (C-WEB-first-load-js). Pointer or keyboard intent on a trigger preloads the chunk; the real
// triggers replace the identical placeholders only on the click that opens one, so the swap never
// strands keyboard focus or flashes an empty slot (the opened dialog/menu takes focus and returns it
// to its real trigger on close).
type MemberOverlaysModule = typeof import("./member-overlays");
let memberOverlaysChunk: Promise<MemberOverlaysModule> | undefined;
function loadMemberOverlays(): Promise<MemberOverlaysModule> {
  memberOverlaysChunk ??= import("./member-overlays").catch((error: unknown) => {
    memberOverlaysChunk = undefined; // a failed chunk load retries on the next intent
    throw error;
  });
  return memberOverlaysChunk;
}

function MembersSkeleton() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Members" subtitle="Workspace access and seat lifecycle." />
      <TableSkeleton rows={8} cols={5} />
    </SurfacePageSkeleton>
  );
}

type ScopedMembersData = { scopeKey: string; data: MembersDashboard };

export function MembersClient({ initialData }: { initialData?: MembersDashboard }) {
  const scope = useHubScope();
  const queryClient = useQueryClient();
  const scopeKey = scopeKeyOf(scope.workspaceId, scope.projectId);
  const query = useDashboardQuery<MembersDashboard>(
    "members",
    { workspaceId: scope.workspaceId ?? "", projectId: scope.projectId }
  );
  const [data, setData] = useState<ScopedMembersData | null>(
    initialData ? { scopeKey, data: initialData } : null
  );
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<(typeof roles)[number]>("viewer");
  const [open, setOpen] = useState(false);
  const [inviteScopeKey, setInviteScopeKey] = useState(scopeKey);
  const inviteOpen = open && inviteScopeKey === scopeKey;
  const [overlays, setOverlays] = useState<MemberOverlaysModule>();
  // The row whose placeholder Role trigger was clicked: its menu opens as the real one mounts.
  const [pendingRoleMenuId, setPendingRoleMenuId] = useState<string>();
  const [notice, setNotice] = useState<string | undefined>();
  const [positions, setPositions] = useState<Position[]>([]);
  const [positionsStatus, setPositionsStatus] = useState<"loading" | "ready" | "error">("loading");
  const [positionsAttempt, setPositionsAttempt] = useState(0);
  const [positionKey, setPositionKey] = useState<string | undefined>();
  // The role the user had picked before selecting a position, so deselecting restores it.
  const roleBeforePosition = useRef<(typeof roles)[number]>("viewer");
  // In-flight row id (or "invite") so a control can't fire a duplicate write while one is pending.
  const [busy, setBusy] = useState<string | undefined>();
  // Latest scope, readable inside an in-flight mutation closure (which captured the originating
  // scopeKey) so a response that lands after a workspace switch is dropped, not applied here.
  const scopeKeyRef = useRef(scopeKey);
  // Dialog generations distinguish the current draft from an older invite response in the same
  // scope (dismiss/reopen and A-B-A scope transitions). Mutation generations keep stale finally
  // blocks from clearing a newer row/invite operation's busy state.
  const inviteGenerationRef = useRef(0);
  const mutationGenerationRef = useRef(0);
  useEffect(() => {
    scopeKeyRef.current = scopeKey;
  }, [scopeKey]);

  // Clear the local shadow when the active scope changes so the cross-scope transition shows the
  // skeleton instead of the previous workspace's members/seats until the re-keyed query resolves.
  useEffect(() => {
    setData(null);
  }, [scope.workspaceId, scope.projectId]);

  useEffect(() => {
    if (!query.data?.data) return;
    setData({ scopeKey, data: query.data.data });
    // Do NOT clear the notice here — each mutation's invalidate() triggers a refetch whose
    // resolution lands in this effect, which would wipe the success notice the mutation just set.
  }, [query.data, scopeKey]);

  // Auto-dismiss the status notice after 5s (parity with positions); mutations clear it on start.
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 5000);
    return () => clearTimeout(timer);
  }, [notice]);

  function invalidateMembers() {
    const queryScope = { workspaceId: scope.workspaceId ?? "", projectId: scope.projectId };
    void queryClient.invalidateQueries({ queryKey: hubKeys.dashboard(queryScope, "members") });
    void queryClient.invalidateQueries({ queryKey: hubKeys.dashboard(queryScope, "workspace") });
    // A seat invite/role change alters position occupancy, so the positions view must refetch too
    // (mirrors seat_templates/workspace_members -> "positions" in the hub sync map).
    void queryClient.invalidateQueries({ queryKey: hubKeys.dashboard(queryScope, "positions") });
    void queryClient.invalidateQueries({ queryKey: hubKeys.shell() });
  }

  function resetInviteForm() {
    setEmail("");
    setRole("viewer");
    setPositionKey(undefined);
    roleBeforePosition.current = "viewer";
  }

  // An invite draft and its position selection belong to the scope where it opened.
  // Hide it in the switching render, then clear it before the next opening.
  useEffect(() => {
    inviteGenerationRef.current += 1;
    mutationGenerationRef.current += 1;
    setBusy(undefined);
    setOpen(false);
    resetInviteForm();
    setPositions([]);
    setPositionsStatus("loading");
  }, [scopeKey]);

  function onInviteOpenChange(next: boolean) {
    inviteGenerationRef.current += 1;
    setOpen(next);
    if (!next) {
      resetInviteForm();
    } else {
      setInviteScopeKey(scopeKey);
      // A previous opening's choices must not be offered while the new read is pending.
      setPositions([]);
      setPositionsStatus("loading");
    }
  }

  function preloadOverlays() {
    void loadMemberOverlays().catch(() => undefined);
  }

  function activateOverlays() {
    void loadMemberOverlays().then(setOverlays, () => undefined);
  }

  // Load the workspace's positions when the invite dialog opens so the owner can
  // onboard a seat directly into one (which sets its starting role + defaults).
  useEffect(() => {
    if (!inviteOpen || !scope.workspaceId) return;
    let cancelled = false;
    setPositions([]);
    setPositionsStatus("loading");
    const params = new URLSearchParams({ workspaceId: scope.workspaceId, projectId: scope.projectId ?? "" });
    fetch(`/api/positions?${params}`)
      .then(async (response) => {
        if (!response.ok) throw new Error("Position lookup failed.");
        const payload = await response.json() as { data?: { positions?: unknown } } | null;
        const rows = payload?.data?.positions;
        if (!Array.isArray(rows) || !rows.every(isPosition)) throw new Error("Malformed positions response.");
        return rows;
      })
      .then((rows) => {
        if (cancelled) return;
        setPositions(rows.filter((position) => position.status === "active"));
        setPositionsStatus("ready");
      })
      .catch(() => {
        if (!cancelled) setPositionsStatus("error");
      });
    return () => {
      cancelled = true;
    };
  }, [inviteOpen, positionsAttempt, scope.workspaceId, scope.projectId]);

  function selectPosition(position: Position) {
    if (positionKey === position.key) {
      setPositionKey(undefined);
      setRole(roleBeforePosition.current);
      return;
    }
    // Capture the manually-chosen role only when moving from "no position" so switching
    // directly between positions still restores the original role on a later deselect.
    if (!positionKey) roleBeforePosition.current = role;
    setPositionKey(position.key);
    if (roles.includes(position.baseRole as (typeof roles)[number])) {
      setRole(position.baseRole as (typeof roles)[number]);
    }
  }

  async function inviteMember() {
    if (busy === "invite") return;
    const inviteGeneration = inviteGenerationRef.current;
    const mutationGeneration = ++mutationGenerationRef.current;
    setNotice(undefined);
    setBusy("invite");
    try {
      // Bind the write to the same displayed scope that supplied the position choices. Cookies
      // are only ambient navigation state and another tab may have changed them in the meantime.
      const params = new URLSearchParams({
        workspaceId: scope.workspaceId ?? "",
        projectId: scope.projectId ?? ""
      });
      const response = await fetch(`/api/members?${params}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          inviteEmail: email,
          role,
          ...(positionKey ? { seatTemplateKey: positionKey } : {})
        })
      });
      const payload = await response.json() as { data?: MembersDashboard; error?: string };
      // Scope switched mid-flight — drop the result rather than mutate the new scope.
      if (scopeKeyRef.current !== scopeKey) return;
      if (!response.ok || !payload.data) {
        if (inviteGenerationRef.current !== inviteGeneration) return;
        setNotice(payload.error ?? "Invite failed.");
        return;
      }
      setData({ scopeKey, data: payload.data });
      invalidateMembers();
      // The write still belongs to this scope, so refresh its data, but never close or clear a
      // draft opened after this request began.
      if (inviteGenerationRef.current !== inviteGeneration) return;
      resetInviteForm();
      setOpen(false);
      setNotice("Invite recorded.");
    } catch (error) {
      if (scopeKeyRef.current !== scopeKey || inviteGenerationRef.current !== inviteGeneration) return;
      // fetch rejects on offline/DNS/abort — surface it instead of an unhandled rejection.
      setNotice(networkErrorNotice(error, "Network error — please retry."));
    } finally {
      if (mutationGenerationRef.current === mutationGeneration) setBusy(undefined);
    }
  }

  async function mutateMember(method: "PATCH" | "DELETE", payload: { memberId: string; role?: string; reason?: string }) {
    if (busy === payload.memberId) return;
    const mutationGeneration = ++mutationGenerationRef.current;
    setNotice(undefined);
    setBusy(payload.memberId);
    try {
      const params = new URLSearchParams({
        workspaceId: scope.workspaceId ?? "",
        projectId: scope.projectId ?? ""
      });
      const response = await fetch(`/api/members?${params}`, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...payload
        })
      });
      const result = await response.json() as { data?: MembersDashboard; error?: string };
      // Scope switched mid-flight — drop the result rather than mutate the new scope.
      if (scopeKeyRef.current !== scopeKey) return;
      if (!response.ok || !result.data) {
        setNotice(result.error ?? "Member update failed.");
        return;
      }
      setData({ scopeKey, data: result.data });
      invalidateMembers();
      setNotice(method === "PATCH" ? "Role updated." : "Member disabled.");
    } catch (error) {
      if (scopeKeyRef.current !== scopeKey) return;
      // fetch rejects on offline/DNS/abort — surface it instead of an unhandled rejection.
      setNotice(networkErrorNotice(error, "Network error — please retry."));
    } finally {
      if (mutationGenerationRef.current === mutationGeneration) setBusy(undefined);
    }
  }

  const currentData = data?.scopeKey === scopeKey ? data.data : (query.data?.data ?? null);

  if (!scope.workspaceId) {
    return <NoWorkspaceState title="Members" />;
  }
  if (!currentData && query.isPending) return <MembersSkeleton />;
  if (!currentData && query.isError) {
    return (
      <div className="mx-auto w-full max-w-7xl space-y-6">
        <PageHeader title="Members" subtitle="Live data unavailable" />
        <DataStatePanel
          state={dataStateFromErrorMessage(query.error.message)}
          title="Members data could not be loaded"
        />
      </div>
    );
  }
  if (!currentData) return <MembersSkeleton />;

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader
        title="Members"
        subtitle="Workspace seats, pending invites, role changes, and disabled rows."
        actions={
          overlays ? (
            <overlays.InviteMemberDialog
              open={inviteOpen}
              onOpenChange={onInviteOpenChange}
              roles={roles}
              role={role}
              onRoleChange={setRole}
              email={email}
              onEmailChange={setEmail}
              positions={positions}
              positionsStatus={positionsStatus}
              onRetryPositions={() => setPositionsAttempt((attempt) => attempt + 1)}
              positionKey={positionKey}
              onPositionSelect={selectPosition}
              onInvite={() => void inviteMember()}
              inviting={busy === "invite"}
            />
          ) : (
            <Button
              size="sm"
              type="button"
              aria-haspopup="dialog"
              aria-expanded={false}
              data-state="closed"
              onPointerEnter={preloadOverlays}
              onFocus={preloadOverlays}
              onClick={() => {
                onInviteOpenChange(true);
                activateOverlays();
              }}
            >
              <UserPlus className="h-4 w-4" />
              Invite
            </Button>
          )
        }
      />

      {notice && <p className="text-sm text-muted-foreground">{notice}</p>}

      <section className="rounded-xl border border-border bg-card shadow">
        <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
          <h2 className="text-sm font-semibold text-foreground">Workspace seats</h2>
          <Badge variant="outline" className="text-[10px]">{currentData.members.length} rows</Badge>
        </div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Member</TableHead>
              <TableHead>Role</TableHead>
              <TableHead>Position</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Actions</TableHead>
              <TableHead className="text-right">Created</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {currentData.members.map((member) => (
              <TableRow key={member.id}>
                <TableCell>
                  <p className="font-mono text-xs text-foreground">{member.userId ?? member.inviteEmail}</p>
                  <p className="font-mono text-[10px] text-muted-foreground">{member.id}</p>
                </TableCell>
                <TableCell>
                  <StatusPill tone={member.role === "owner" || member.role === "admin" ? "live" : "neutral"}>
                    {member.role}
                  </StatusPill>
                </TableCell>
                <TableCell>
                  {member.seatTemplateKey ? (
                    <StatusPill tone="committed">{member.seatTemplateLabel ?? member.seatTemplateKey}</StatusPill>
                  ) : (
                    <span className="text-xs text-muted-foreground">—</span>
                  )}
                </TableCell>
                <TableCell>
                  <StatusPill tone={member.status === "active" ? "healthy" : member.status === "invited" ? "pending" : "neutral"}>
                    {member.status}
                  </StatusPill>
                </TableCell>
                <TableCell>
                  <div className="flex items-center gap-2">
                    {overlays ? (
                      <overlays.MemberRoleMenu
                        roles={roles}
                        currentRole={member.role}
                        disabled={!canChangeMemberRole(member) || busy === member.id}
                        defaultOpen={pendingRoleMenuId === member.id}
                        onOpenChange={(next) => {
                          if (!next) setPendingRoleMenuId(undefined);
                        }}
                        onRoleSelect={(item) => mutateMember("PATCH", { memberId: member.id, role: item })}
                      />
                    ) : (
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-8"
                        type="button"
                        disabled={!canChangeMemberRole(member) || busy === member.id}
                        aria-haspopup="menu"
                        aria-expanded={false}
                        data-state="closed"
                        onPointerEnter={preloadOverlays}
                        onFocus={preloadOverlays}
                        onClick={() => {
                          setPendingRoleMenuId(member.id);
                          activateOverlays();
                        }}
                      >
                        <ShieldCheck className="h-3.5 w-3.5" />
                        Role
                        <ChevronDown className="h-3.5 w-3.5" />
                      </Button>
                    )}
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8"
                      disabled={!canDisableMember(member) || busy === member.id}
                      onClick={() => mutateMember("DELETE", { memberId: member.id, reason: "disabled from workspace members page" })}
                    >
                      <Ban className="h-3.5 w-3.5" />
                      Disable
                    </Button>
                  </div>
                </TableCell>
                <TableCell className="text-right text-xs text-muted-foreground">
                  {new Date(member.createdAt).toLocaleDateString("en")}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </section>
    </div>
  );
}
