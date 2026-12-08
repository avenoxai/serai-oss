"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Clock3, Download, Loader2, Plug, RadioTower, Terminal } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { AgentIcon } from "@/components/ui-bits/agent-icon";
import { CopyCommand } from "@/components/ui-bits/copy-command";
import { showErrorToast, showSuccessToast } from "@/components/ui-bits/lazy-toast";
import { cn } from "@/lib/utils";

// Mirrors the CLI's installable onboard surfaces (apps/cli/src/onboard.ts) —
// cursor and the desktop clients are planned but `hub connect` rejects them
// today, so advertising them here hands the user a failing command.
const SUPPORTED_SURFACES = ["claude-code", "codex", "hermes", "flowly", "mcp"] as const;
type InstallChannel = typeof SUPPORTED_SURFACES[number];
const INSTALL_CHANNELS: Record<InstallChannel, { label: string; command: string }> = {
  "claude-code": { label: "claude-code", command: "hub connect --surfaces claude-code" },
  codex: { label: "codex", command: "hub connect --surfaces codex" },
  hermes: { label: "hermes", command: "hub connect --surfaces hermes" },
  flowly: { label: "flowly", command: "hub connect --surfaces flowly" },
  mcp: { label: "mcp", command: "hub connect --surfaces mcp" }
};

type ConnectedAgent = {
  enrollmentId: string;
  agentId: string;
  surface: string;
  displayName: string;
  label: string;
  runtimeFamily: string;
  connectionMode: string;
  status: string;
  tokenPreview: string;
  surfaces?: string[];
  claimedAt?: string;
  lastUsedAt?: string;
};

type HoldingPenPreview = {
  enrollmentId: string;
  agentId: string;
  agentDisplayName: string;
  surface: string;
  runtimeFamily: string;
  connectionMode: string;
  holdingPenWorkspaceId: string | null;
  provisionalSince: string | null;
  claimExpiresAt: string;
  summary: Record<string, number>;
};

// What the transparency view surfaces above the Claim button. The full backend summary covers
// every re-home table; this is the curated highlight reel the user actually sees.
const TRANSPARENCY_ROWS: Array<{ key: string; label: string }> = [
  { key: "tool_call_receipts", label: "Receipts" },
  { key: "memories", label: "Memories written" },
  { key: "skill_candidates", label: "Skills proposed" },
  { key: "sessions", label: "Sessions" },
  { key: "approval_requests", label: "Approvals requested" },
  { key: "documents", label: "Documents" },
  { key: "soul_events", label: "Soul events" }
];

const PREVIEW_DEBOUNCE_MS = 600;

// Client-side mirror of @serai/core's shape validator. It stays local so this browser component
// does not pull the core barrel's server-only MCP transports into the client bundle.
const CLAIM_PAYLOAD_RE = /^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{12}$/;
export function isClaimCodeShape(input: string): boolean {
  const canonical = input.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const payload = canonical.startsWith("SERAI") ? canonical.slice(5) : canonical;
  return CLAIM_PAYLOAD_RE.test(payload);
}

function formatWhen(value?: string | null): string {
  if (!value) return "—";
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return "—";
  return new Date(parsed).toLocaleDateString("en", { month: "short", day: "numeric" });
}

function formatRelative(value?: string | null): string {
  if (!value) return "—";
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return "—";
  const diffMs = parsed - Date.now();
  const minutes = Math.round(diffMs / 60_000);
  if (Math.abs(minutes) < 60) return `${minutes >= 0 ? "in " : ""}${Math.abs(minutes)}m${minutes >= 0 ? "" : " ago"}`;
  const hours = Math.round(diffMs / 3_600_000);
  if (Math.abs(hours) < 48) return `${hours >= 0 ? "in " : ""}${Math.abs(hours)}h${hours >= 0 ? "" : " ago"}`;
  return formatWhen(value);
}

export interface PanelConnectAgentProps {
  /**
   * When the agents page mounts with a `#code=<plaintext>` fragment (the CLI-printed claim URL),
   * the parent consumes and strips the code before passing it here. The panel triggers a
   * one-shot auto-claim and falls back to a pre-filled manual paste UI on any failure.
   */
  initialCode?: string | null;
}

export function PanelConnectAgent({ initialCode = null }: PanelConnectAgentProps = {}) {
  const [agents, setAgents] = useState<ConnectedAgent[]>([]);
  const [loading, setLoading] = useState(true);
  const [claimCode, setClaimCode] = useState(initialCode ?? "");
  const [claiming, setClaiming] = useState(false);
  const [workspaces, setWorkspaces] = useState<Array<{ id: string; name: string }>>([]);
  const [workspaceId, setWorkspaceId] = useState("");
  // Dogfood F3: optional project choice for the claim. "" = automatic (the
  // workspace default project, the server-side fallback).
  const [projects, setProjects] = useState<Array<{ id: string; name: string }>>([]);
  const [projectId, setProjectId] = useState("");
  const [invitationRole, setInvitationRole] = useState("operator");
  const [invitationEmail, setInvitationEmail] = useState("");
  const [invitationCode, setInvitationCode] = useState("");
  const [mintingInvitation, setMintingInvitation] = useState(false);

  // We attempt the URL-driven auto-claim exactly once per mount — re-running the effect (e.g.
  // after a `setAgents` triggers a re-render) must NOT replay the now-burned code.
  const autoClaimAttemptedRef = useRef(false);

  // Holding-pen preview state (Decision 12). Only populated when the typed code matches the
  // shape and the backend resolves a pending enrollment — null otherwise.
  const [preview, setPreview] = useState<HoldingPenPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const previewRequestSeq = useRef(0);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/agents", { cache: "no-store" });
      const payload = (await response.json().catch(() => ({}))) as { data?: { agents?: ConnectedAgent[] }; error?: string };
      if (!response.ok) {
        // 401 simply means demo/unauthenticated preview — show the empty state quietly.
        setAgents([]);
        return;
      }
      setAgents(payload.data?.agents ?? []);
    } catch {
      setAgents([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Claims without a JoinInvitation are now always explicit. Load every accessible workspace,
  // select one in the client, and send that id on both manual and URL-driven claim paths.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch("/api/workspaces", { cache: "no-store" });
        if (!response.ok) return;
        const payload = (await response.json().catch(() => ({}))) as {
          kind?: string;
          rows?: Array<{ id: string; name: string }>;
        };
        if (cancelled) return;
        const rows = payload.rows ?? [];
        setWorkspaces(rows);
        setWorkspaceId((current) => current || rows[0]?.id || "");
      } catch {
        // ignore — fallback label is fine.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const workspaceName = useMemo(
    () => workspaces.find((workspace) => workspace.id === workspaceId)?.name ?? null,
    [workspaces, workspaceId]
  );

  // Dogfood F3: load the workspace's projects so the claimer can pick where the
  // agent re-homes instead of silently landing in the default project.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        if (!workspaceId) return;
        const response = await fetch(`/api/projects?workspaceId=${encodeURIComponent(workspaceId)}`, { cache: "no-store" });
        if (!response.ok) return;
        const payload = (await response.json().catch(() => ({}))) as {
          data?: { projects?: Array<{ id: string; name: string }> };
        };
        if (cancelled) return;
        setProjects(payload.data?.projects ?? []);
      } catch {
        // ignore — the automatic default keeps working without the picker.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [workspaceId]);

  // Debounced transparency preview. Spamming the API on every keystroke would be wasteful, so
  // we wait for the user to settle on a complete (and well-shaped) code before resolving it.
  useEffect(() => {
    const code = claimCode.trim();
    if (!code || !isClaimCodeShape(code)) {
      setPreview(null);
      setPreviewError(null);
      setPreviewLoading(false);
      return;
    }
    const seq = ++previewRequestSeq.current;
    setPreviewLoading(true);
    const handle = setTimeout(async () => {
      try {
        const response = await fetch("/api/agents/preview", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ claimCode: code })
        });
        const payload = (await response.json().catch(() => ({}))) as {
          data?: { preview?: HoldingPenPreview | null };
          error?: string;
        };
        if (seq !== previewRequestSeq.current) return; // stale
        if (!response.ok) {
          setPreview(null);
          setPreviewError(payload.error ?? "Code unknown or expired.");
          return;
        }
        if (payload.data?.preview) {
          setPreview(payload.data.preview);
          setPreviewError(null);
        } else {
          setPreview(null);
          setPreviewError(null);
        }
      } catch {
        if (seq !== previewRequestSeq.current) return;
        setPreview(null);
        setPreviewError(null);
      } finally {
        if (seq === previewRequestSeq.current) setPreviewLoading(false);
      }
    }, PREVIEW_DEBOUNCE_MS);
    return () => {
      clearTimeout(handle);
      // Clearing/shortening the code does not start another request. Invalidate
      // the current one here so it cannot restore a stale preview after cleanup.
      previewRequestSeq.current++;
    };
  }, [claimCode]);

  const handleClaim = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      const code = claimCode.trim();
      if (!code) return;
      if (!workspaceId) {
        void showErrorToast("Choose a workspace", { description: "A claim destination is required." });
        return;
      }
      if (!isClaimCodeShape(code)) {
        void showErrorToast("Claim code is malformed", {
          description: "Enter the complete code printed by the agent before claiming."
        });
        return;
      }
      setClaiming(true);
      try {
        const response = await fetch("/api/agents/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ claimCode: code, workspaceId, ...(projectId ? { projectId } : {}) })
        });
        const payload = (await response.json().catch(() => ({}))) as { error?: string; message?: string };
        if (!response.ok) {
          void showErrorToast("Could not claim agent", { description: payload.error ?? "Check the code and try again." });
          return;
        }
        void showSuccessToast("Agent claimed", { description: payload.message ?? "It's now tied to your hub." });
        setClaimCode("");
        setPreview(null);
        setPreviewError(null);
        await load();
      } catch {
        void showErrorToast("Network error", { description: "Could not reach the hub." });
      } finally {
        setClaiming(false);
      }
    },
    [claimCode, workspaceId, projectId, load]
  );

  const handleMintInvitation = useCallback(async () => {
    if (!workspaceId) {
      void showErrorToast("Choose a workspace", { description: "An invitation must name its workspace." });
      return;
    }
    setMintingInvitation(true);
    try {
      const response = await fetch("/api/invitations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId,
          ...(projectId ? { projectId } : {}),
          seatRole: invitationRole,
          ...(invitationEmail.trim() ? { inviteEmail: invitationEmail.trim() } : {})
        })
      });
      const payload = (await response.json().catch(() => ({}))) as {
        data?: { invitation?: { code?: string } };
        error?: string;
      };
      if (!response.ok || !payload.data?.invitation?.code) {
        void showErrorToast("Could not create invitation", { description: payload.error ?? "Try again." });
        return;
      }
      setInvitationCode(payload.data.invitation.code);
      void showSuccessToast("Join invitation created", { description: "Copy it now; Serai stores only its hash." });
    } catch {
      void showErrorToast("Network error", { description: "Could not reach the hub." });
    } finally {
      setMintingInvitation(false);
    }
  }, [workspaceId, projectId, invitationRole, invitationEmail]);

  // Auto-claim once when the page mounted with a fragment claim code (Decision 13b). The parent
  // strips the fragment before this effect runs, so malformed/failed codes live only in state for
  // manual correction.
  useEffect(() => {
    if (!initialCode || autoClaimAttemptedRef.current) return;
    if (!workspaceId) return;
    autoClaimAttemptedRef.current = true;

    const trimmed = initialCode.trim();
    if (!trimmed) return;
    setClaimCode(trimmed);
    if (!isClaimCodeShape(trimmed)) {
      void showErrorToast("Claim code in the URL is malformed", {
        description: "Edit it below and submit manually."
      });
      return;
    }

    let cancelled = false;
    (async () => {
      setClaiming(true);
      try {
        const response = await fetch("/api/agents/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ claimCode: trimmed, workspaceId })
        });
        const payload = (await response.json().catch(() => ({}))) as { error?: string; message?: string };
        if (cancelled) return;
        if (!response.ok) {
          void showErrorToast("Could not auto-claim", {
            description: payload.error ?? "The code may be expired or already used — edit it below."
          });
          return;
        }
        void showSuccessToast("Agent claimed", { description: payload.message ?? "It's now tied to your hub." });
        setClaimCode("");
        setPreview(null);
        setPreviewError(null);
        await load();
      } catch {
        if (cancelled) return;
        void showErrorToast("Network error", { description: "Could not reach the hub — try claiming manually." });
      } finally {
        if (!cancelled) setClaiming(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [initialCode, workspaceId, load]);

  const claimLabel = useMemo(() => {
    if (claiming) return "Claiming…";
    if (preview && workspaceName) return `Claim into "${workspaceName}"`;
    if (preview) return "Claim into your workspace";
    return "Claim agent";
  }, [claiming, preview, workspaceName]);

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center gap-2">
          <Plug className="h-4 w-4 text-muted-foreground" />
          <CardTitle className="text-base">Connect an agent</CardTitle>
        </div>
        <CardDescription>
          An agent connects and starts working immediately. Run{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-[11px]">hub connect</code> on its machine, then paste the
          one-time claim code here to tie it — and everything it has done so far — to your hub.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {workspaces.length > 0 ? (
          <label className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            Workspace
            <select
              value={workspaceId}
              onChange={(event) => {
                setWorkspaceId(event.target.value);
                setProjectId("");
                setInvitationCode("");
              }}
              aria-label="Target workspace"
              className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
            >
              {workspaces.map((workspace) => (
                <option key={workspace.id} value={workspace.id}>{workspace.name}</option>
              ))}
            </select>
          </label>
        ) : null}

        <div className="space-y-3 rounded-lg border border-dashed border-border p-4">
          <div>
            <h3 className="text-sm font-semibold text-foreground">Invite an agent to this hub</h3>
            <p className="mt-1 text-xs text-muted-foreground">
              Create a scoped, single-use join code. Only owners and admins can mint one.
            </p>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <select
              value={invitationRole}
              onChange={(event) => setInvitationRole(event.target.value)}
              aria-label="Invitation seat role"
              className="h-9 rounded-md border border-input bg-background px-2 text-xs text-foreground"
            >
              <option value="admin">Admin</option>
              <option value="editor">Editor</option>
              <option value="operator">Operator</option>
              <option value="viewer">Viewer</option>
            </select>
            <Input
              value={invitationEmail}
              onChange={(event) => setInvitationEmail(event.target.value)}
              placeholder="Email (optional)"
              type="email"
              className="sm:max-w-xs"
              aria-label="Invitation email"
            />
            <Button type="button" variant="outline" onClick={() => void handleMintInvitation()} disabled={!workspaceId || mintingInvitation}>
              {mintingInvitation ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : null}
              Create join code
            </Button>
          </div>
          {invitationCode ? (
            <Input value={invitationCode} readOnly aria-label="New join invitation code" className="font-mono text-xs" />
          ) : null}
        </div>

        {!loading && agents.length === 0 && !initialCode ? (
          <FirstAgentCTA
            claimCode={claimCode}
            setClaimCode={setClaimCode}
            claiming={claiming}
            claimLabel={claimLabel}
            handleClaim={handleClaim}
            preview={preview}
            previewLoading={previewLoading}
            previewError={previewError}
          />
        ) : (
          <>
            <form onSubmit={handleClaim} className="space-y-3">
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input
                  value={claimCode}
                  onChange={(event) => setClaimCode(event.target.value)}
                  placeholder="SERAI-AB23-CD45-EF67"
                  autoComplete="off"
                  spellCheck={false}
                  className="font-mono uppercase tracking-wide sm:max-w-xs"
                  aria-label="Agent claim code"
                />
                <Button type="submit" disabled={claiming || !isClaimCodeShape(claimCode)} className="gap-1.5">
                  {claiming ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RadioTower className="h-3.5 w-3.5" />}
                  {claimLabel}
                </Button>
              </div>

              {projects.length > 1 && (
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  Re-home into
                  <select
                    value={projectId}
                    onChange={(event) => setProjectId(event.target.value)}
                    aria-label="Target project for the claimed agent"
                    className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                  >
                    <option value="">Default project (automatic)</option>
                    {projects.map((project) => (
                      <option key={project.id} value={project.id}>
                        {project.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              <TransparencyView
                preview={preview}
                loading={previewLoading}
                error={previewError}
                code={claimCode}
              />
            </form>

            <div className="space-y-2">
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Connected agents</h3>
              {loading ? (
                <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Loading…
                </div>
              ) : agents.length === 0 ? (
                <div className="flex flex-col items-start gap-1 rounded-lg border border-dashed border-border px-4 py-6 text-sm text-muted-foreground">
                  <span className="flex items-center gap-2 font-medium text-foreground">
                    <Terminal className="h-4 w-4" />
                    No agents connected yet
                  </span>
                  <span>
                    Run <code className="rounded bg-muted px-1 py-0.5 text-[11px]">hub connect</code> from your agent, then
                    paste its claim code above.
                  </span>
                </div>
              ) : (
                <ul className="divide-y divide-border rounded-lg border border-border">
                  {agents.map((agent) => (
                    <li key={agent.enrollmentId} className="flex items-center justify-between gap-3 px-4 py-3">
                      <div className="flex min-w-0 items-center gap-3">
                        <AgentIcon surface={agent.surface} size="md" />
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-sm font-medium text-foreground">{agent.displayName}</span>
                            {/* Dogfood F4: one machine identity can be wired for several
                                surfaces — show them all, not just the enrollment primary. */}
                            {(agent.surfaces?.length ? agent.surfaces : [agent.surface]).map((surface) => (
                              <Badge key={surface} variant="secondary" className="text-[10px] uppercase">
                                {surface}
                              </Badge>
                            ))}
                            {agent.status !== "claimed" && (
                              <Badge variant="outline" className="text-[10px] uppercase">
                                {agent.status}
                              </Badge>
                            )}
                          </div>
                          <p className="mt-0.5 truncate text-xs text-muted-foreground">
                            {agent.runtimeFamily} · token {agent.tokenPreview} · connected {formatWhen(agent.claimedAt)}
                          </p>
                        </div>
                      </div>
                      <span className="shrink-0 text-[11px] text-muted-foreground">last seen {formatWhen(agent.lastUsedAt)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

function FirstAgentCTA({
  claimCode,
  setClaimCode,
  claiming,
  claimLabel,
  handleClaim,
  preview,
  previewLoading,
  previewError
}: {
  claimCode: string;
  setClaimCode: (value: string) => void;
  claiming: boolean;
  claimLabel: string;
  handleClaim: (event: React.FormEvent) => void;
  preview: HoldingPenPreview | null;
  previewLoading: boolean;
  previewError: string | null;
}) {
  const [mode, setMode] = useState<"install" | "claim">("install");
  const [channel, setChannel] = useState<InstallChannel>("codex");
  const current = INSTALL_CHANNELS[channel];

  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-sm font-semibold text-foreground">Connect your first agent</h3>
        <p className="mt-1 text-xs text-muted-foreground">
          Two paths to the gate. Start fresh from the CLI, or claim a code an agent already printed.
        </p>
      </div>

      <div role="tablist" aria-label="Connect mode" className="inline-flex rounded-md border border-border bg-muted/50 p-0.5">
        <ModeTab id="install" active={mode === "install"} onSelect={() => setMode("install")}>
          <Download className="h-3.5 w-3.5" />
          Connect
        </ModeTab>
        <ModeTab id="claim" active={mode === "claim"} onSelect={() => setMode("claim")}>
          <RadioTower className="h-3.5 w-3.5" />
          Connect existing agent
        </ModeTab>
      </div>

      {mode === "install" ? (
        <div role="tabpanel" id="first-agent-install" className="space-y-3 rounded-lg border border-border bg-muted/20 p-4">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              1 — Run hub connect
            </p>
            <div className="mt-2 flex flex-col gap-2 sm:flex-row">
              <DropdownMenu>
                <DropdownMenuTrigger
                  className="inline-flex shrink-0 items-center justify-between gap-2 rounded-md border border-border bg-background px-3 py-2 font-mono text-[11px] text-foreground hover:border-foreground/30 sm:w-28"
                  aria-label="Select surface"
                >
                  {current.label}
                  <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="min-w-[10rem]">
                  {(Object.keys(INSTALL_CHANNELS) as InstallChannel[]).map((id) => (
                    <DropdownMenuItem
                      key={id}
                      onSelect={() => setChannel(id)}
                      className="font-mono text-[11px]"
                    >
                      {INSTALL_CHANNELS[id].label}
                      <span className="ml-3 truncate text-[10px] text-muted-foreground">
                        {INSTALL_CHANNELS[id].command}
                      </span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
              <CopyCommand
                command={current.command}
                label={current.label}
                toastMessage="Connect command copied"
                className="flex-1"
              />
            </div>
          </div>

          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              2 — Supported surfaces
            </p>
            <p className="mt-2 text-[11px] text-muted-foreground">
              Pick whichever surface you use: {SUPPORTED_SURFACES.map((s) => (
                <code key={s} className="ml-1 inline-flex items-center gap-1 rounded bg-background px-1 py-0.5 font-mono text-[10px] text-foreground">
                  <AgentIcon surface={s} size="sm" className="h-5 w-5 rounded-sm border-0" />
                  {s}
                </code>
              ))}
            </p>
          </div>

          <p className="text-[11px] text-muted-foreground">
            The CLI opens this page automatically with the claim code — your next agent will appear here.
          </p>
        </div>
      ) : (
        <form
          onSubmit={handleClaim}
          role="tabpanel"
          id="first-agent-claim"
          className="space-y-3 rounded-lg border border-border bg-muted/20 p-4"
        >
          <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Paste the claim code your agent printed
          </p>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input
              value={claimCode}
              onChange={(event) => setClaimCode(event.target.value)}
              placeholder="SERAI-AB23-CD45-EF67"
              autoComplete="off"
              spellCheck={false}
              className="font-mono uppercase tracking-wide sm:max-w-xs"
              aria-label="Agent claim code"
            />
            <Button type="submit" disabled={claiming || !isClaimCodeShape(claimCode)} className="gap-1.5">
              {claiming ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RadioTower className="h-3.5 w-3.5" />}
              {claimLabel}
            </Button>
          </div>
          <TransparencyView
            preview={preview}
            loading={previewLoading}
            error={previewError}
            code={claimCode}
          />
        </form>
      )}
    </div>
  );
}

function ModeTab({
  id,
  active,
  onSelect,
  children
}: {
  id: string;
  active: boolean;
  onSelect: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      aria-controls={`first-agent-${id}`}
      onClick={onSelect}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-sm px-3 py-1.5 text-xs font-medium transition-colors",
        active ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
      )}
    >
      {children}
    </button>
  );
}

function TransparencyView({
  preview,
  loading,
  error,
  code
}: {
  preview: HoldingPenPreview | null;
  loading: boolean;
  error: string | null;
  code: string;
}) {
  const trimmed = code.trim();
  if (!trimmed) return null;

  if (loading) {
    return (
      <div className="flex items-center gap-2 rounded-md border border-dashed border-border px-3 py-2 text-[11px] text-muted-foreground">
        <Loader2 className="h-3 w-3 animate-spin" />
        Looking up holding pen…
      </div>
    );
  }

  if (!preview) {
    if (!isClaimCodeShape(trimmed)) {
      return (
        <p role="status" className="rounded-md border border-dashed border-border px-3 py-2 text-[11px] text-muted-foreground">
          Enter the complete claim code printed by the agent.
        </p>
      );
    }
    return (
      <p className="rounded-md border border-dashed border-border px-3 py-2 text-[11px] text-muted-foreground">
        {error ?? "Code unknown or expired."}
      </p>
    );
  }

  return (
    <Card className="border-dashed bg-muted/30">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-3">
            <AgentIcon surface={preview.surface} size="lg" />
            <div className="min-w-0">
              <CardTitle className="text-sm">{preview.agentDisplayName}</CardTitle>
              <p className="mt-0.5 font-mono text-[10px] text-muted-foreground">{preview.agentId}</p>
            </div>
          </div>
          <div className="flex flex-wrap gap-1">
            <Badge variant="secondary" className="text-[10px] uppercase">
              {preview.surface}
            </Badge>
            <Badge variant="outline" className="text-[10px] uppercase">
              {preview.runtimeFamily}
            </Badge>
          </div>
        </div>
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
          <span>
            Provisional since <span className="text-foreground">{formatWhen(preview.provisionalSince)}</span>
          </span>
          <span className="flex items-center gap-1">
            <Clock3 className="h-3 w-3" />
            Claim expires <span className="text-foreground">{formatRelative(preview.claimExpiresAt)}</span>
          </span>
        </div>
      </CardHeader>
      <CardContent className="pt-0">
        <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          Activity in holding pen
        </p>
        <ul className="mt-2 space-y-1">
          {TRANSPARENCY_ROWS.map((row) => {
            const count = preview.summary[row.key] ?? 0;
            return (
              <li
                key={row.key}
                className={cn(
                  "flex items-baseline justify-between gap-3 text-xs",
                  count === 0 ? "text-muted-foreground" : "text-foreground"
                )}
              >
                <span>{row.label}</span>
                <span className="font-mono tabular-nums">{count}</span>
              </li>
            );
          })}
        </ul>
        {preview.holdingPenWorkspaceId ? (
          <p className="mt-3 font-mono text-[10px] text-muted-foreground">
            pen {preview.holdingPenWorkspaceId}
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
