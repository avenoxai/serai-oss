import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

describe("story UI contracts", () => {
  it("pins the topbar environment picker to state, cookie, and selected checkmark behavior", () => {
    const source = read("../components/app-shell/topbar-env-picker.tsx");

    expect(source).toContain("const [selected, setSelected]");
    expect(source).toContain("writeScopeCookie(SCOPE_ENV_COOKIE, env)");
    expect(source).toContain("ENVIRONMENT_SCOPES.map");
    expect(source).toContain("onSelect={() => onSelect(env)}");
    expect(source).toContain("env === selected && <Check");
  });

  it("pins signed-in account menu identity, avatar shuffle rollback, and sign-out POST", () => {
    const source = read("../components/app-shell/account-menu.tsx");

    expect(source).toContain("initialIdentity");
    expect(source).not.toContain("supabase.auth.getUser().then");
    expect(source).toContain("supabase.auth.onAuthStateChange");
    expect(source).toContain("supabase.auth.updateUser({ data: { avatar_seed: nextSeed } })");
    expect(source).toContain("// Roll back to whatever the server last confirmed.");
    expect(source).toContain('<form action="/auth/signout" method="post">');
  });

  it("pins governed extension install dialog filtering, mutation payload, and error handling", () => {
    const source = read("../app/app/tools/extension-install-dialog.tsx");

    expect(source).toContain('const MCP_SOURCE_TYPES: ExtensionSourceType[] = ["mcp-stdio", "mcp-streamable-http"]');
    expect(source).toContain("!row.install && (variant === \"all\" || MCP_SOURCE_TYPES.includes(row.catalog.sourceType))");
    expect(source).toContain('setError("Select a catalog entry to install.")');
    expect(source).toContain('fetch("/api/graph/mutations"');
    expect(source).toContain('mutationType: "install_extension"');
    expect(source).toContain("params: { catalogEntryId: selected.catalog.id, credentialRefs: refs }");
    expect(source).toContain("!res.ok || body?.result?.applied !== true");
    expect(source).toContain("disabled={empty}");
  });

  it("pins document local palette ownership of pins, recents, and Cmd-K on the documents page", () => {
    const source = read("../app/app/documents/documents-browser.tsx");

    expect(source).toContain("pinsStorageKey(dashboard.workspaceId, dashboard.projectId)");
    expect(source).toContain("window.localStorage.setItem(pinsKey, serializePins(next))");
    expect(source).toContain("recentsStorageKey(dashboard.workspaceId, dashboard.projectId)");
    expect(source).toContain("window.localStorage.setItem(recentsKey, serializeRecents(next))");
    expect(source).toContain("event.stopImmediatePropagation()");
    expect(source).toContain('commands.push({ id: "new", label: "New document"');
    expect(source).toContain('commands.push({ id: "edit", label: "Edit this document"');
    expect(source).toContain('label: "Open graph view"');
    expect(source).toContain("<CommandPalette");
    expect(source).toContain("leadIds={leadIds}");
  });

  it("pins scratchpad kind, face, and label facet filtering plus canonical grouping", () => {
    const source = read("../app/app/scratchpad/page-client.tsx");

    expect(source).toContain('export const KIND_FACETS: readonly KindFacet[] = ["all", "friction", "bug", "improvement", "idea", "praise"]');
    expect(source).toContain('export const FACE_FACETS: readonly FaceFacet[] = ["all", "scratchpad", "tool-issue", "harness-report"]');
    expect(source).toContain("const [kindFacet, setKindFacet]");
    expect(source).toContain("const [faceFacet, setFaceFacet]");
    expect(source).toContain("const [labelFacet, setLabelFacet]");
    expect(source).toContain("dashboard.groups.filter");
    expect(source).toContain("canonical.labels.includes(labelFacet)");
    expect(source).toContain("onClick={() => onKindFacetChange(id)}");
    expect(source).toContain("onClick={() => onFaceFacetChange(id)}");
    expect(source).toContain("onClick={() => onLabelFacetChange(id)}");
    expect(source).toContain("folded duplicate");
    expect(source).toContain("No canonical scratchpad groups match the selected kind, face, and label facets.");
  });

  it("pins fleet reap as a dry-run-first two-step flow with dashboard invalidation", () => {
    const source = read("../app/app/fleet/fleet-reap-button.tsx");

    // Preview is a dry-run (first arg true); apply is dryRun:false. Both forward the abandon-lane
    // toggle so the escalation is honored end-to-end.
    expect(source).toContain("const result = await postReap(true, effectiveHours, abandonStalled, scope)");
    expect(source).toContain("setPhase({ step: \"confirm\", reapable: result.reapable })");
    expect(source).toContain("const result = await postReap(false, effectiveHours, abandonStalled, scope)");
    expect(source).toContain("hubKeys.dashboard(queryScope, \"fleet\")");
    expect(source).toContain("Nothing to reap.");
    expect(source).toContain("Reap {phase.reapable} run");
    expect(source).toContain("Dry-run the reaper");
    // Abandon-stalled escalation: opt-in toggle that widens the window and flags the abandon lane.
    expect(source).toContain("Abandon stalled");
    expect(source).toContain("if (abandonStalled) body.abandonStalled = true;");
  });

  it("pins approval decision controls to retryable POST, disabled resolved states, toasts, and dashboard invalidation", () => {
    const source = read("../app/app/approvals/approval-decision-controls.tsx");

    expect(source).toContain("const resolved = status !== \"pending\"");
    expect(source).toContain("disabled={resolved || Boolean(submitting)}");
    expect(source).toContain("fetch(`/api/approvals/${encodeURIComponent(approvalId)}/decision`");
    expect(source).toContain("reason: approvalDecisionReason(decision, toolName, reason)");
    expect(source).toContain("reason?.trim() || defaultDecisionReason(decision, toolName)");
    expect(source).toContain("`Approved ${toolName} from web queue.`");
    expect(source).toContain('showErrorToast("Approval decision failed"');
    expect(source).toContain("setSubmitting(undefined)");
    expect(source).toContain("showSuccessToast(nextStatus === \"approved\" ? \"Approved\" : \"Denied\"");
    expect(source).toContain("invalidateApprovalDecisionDashboards(queryClient, dashboardScope)");
  });

  it("pins ops pages to explicit missing-scope and dashboard error states", () => {
    const agents = read("../app/app/agents/page-client.tsx");
    const commandCenter = read("../app/app/command-center/page-client.tsx");
    const approvals = read("../app/app/approvals/page-client.tsx");
    const receipts = read("../app/app/receipts/page-client.tsx");

    expect(agents).toContain('subtitle="Workspace scope is required."');
    expect(commandCenter).toContain('subtitle="Workspace scope is required."');
    expect(approvals).toContain('subtitle="Workspace scope is required."');
    expect(receipts).toContain('subtitle="Workspace scope is required."');
    expect(approvals).toContain('<DataStatePanel state={state} title="Approvals unavailable" />');
    expect(receipts).toContain('<DataStatePanel state={state} title="Receipts unavailable" />');
  });

  it("pins graph edits to the unified mutation envelope, conflict reload, and gated Cedar validation", () => {
    const graph = read("../app/app/graph/graph-client.tsx");
    const gate = read("../app/app/graph/gate-editor.tsx");

    expect(graph).toContain('fetch("/api/graph/mutations"');
    expect(graph).toContain("setConflict(body.error ?? \"An agent changed this node");
    expect(graph).toContain("await refetch()");
    expect(graph).toContain("setError(body.error ?? \"Mutation failed.\")");
    expect(graph).toContain('await mutate("save_layout", { positions })');
    expect(graph).toContain('mutate("register_context_source"');
    expect(graph).toContain("<GateEditor");
    expect(graph).toContain("Every change is governed");

    expect(gate).toContain('fetch("/api/graph/policy/validate"');
    expect(gate).toContain("setValidation(body.validation)");
    // Unavailable validation keeps its transport error; only a completed invalid draft
    // gets Cedar guidance. Both paths must return before dispatching a mutation.
    expect(gate).toMatch(/const result = await validate\(\);\s+if \(!isCurrent\(\) \|\| !result\) return;\s+if \(!result\.valid\) \{\s+onError\("Fix the Cedar errors before saving the gate\."\);\s+return;\s+\}\s+const res = await fetch\("\/api\/graph\/mutations"/u);
    expect(gate).toContain('onError("Fix the Cedar errors before saving the gate.")');
    expect(gate).toContain('mutationType: "upsert_policy_rule"');
    expect(gate).toContain('params: { name: name.trim() || "gate rule", policyText }');
  });

  it("pins workspace/project rename safeguards and optimistic rollback", () => {
    const workspace = read("../components/workspace/workspace-lifecycle.tsx");
    const projects = read("../app/app/projects/page.tsx");

    expect(workspace).toContain("renameEnabled = true");
    expect(workspace).toContain("if (event.key === \"Escape\")");
    expect(workspace).toContain("method: \"PATCH\"");
    expect(workspace).toContain("Stable id ${workspaceId.slice(0, 8)}");
    expect(workspace).toContain("disabled={!renameEnabled || !workspaceId}");

    expect(projects).toContain("// Optimistic");
    expect(projects).toContain("setLocalProjects((rows) => rows.map((row) => (row.id === id ? previous : row)))");
    expect(projects).toContain("showErrorToast(\"Could not rename project\"");
    expect(projects).toContain("Stable id ${id.slice(0, 8)}");
    expect(projects).toContain("if (event.key === \"Escape\")");
  });

  it("pins member invite position role restore and guarded member mutations", () => {
    const source = read("../app/app/workspace/members/members-client.tsx");
    // The role menu body lives in the lazily loaded member-overlays chunk (C-WEB-first-load-js).
    const overlays = read("../app/app/workspace/members/member-overlays.tsx");

    expect(source).toContain("roleBeforePosition");
    expect(source).toContain("setRole(roleBeforePosition.current)");
    expect(source).toContain("if (!positionKey) roleBeforePosition.current = role");
    expect(source).toContain("setRole(position.baseRole as (typeof roles)[number])");
    expect(source).toContain("onRoleSelect={(item) => mutateMember(\"PATCH\", { memberId: member.id, role: item })}");
    expect(overlays).toContain("onSelect={() => onRoleSelect(item)}");
    expect(source).toContain("disabled={!canDisableMember(member) || busy === member.id}");
  });

  it("pins position role ceilings and system edit/archive guards", () => {
    const source = read("../app/app/workspace/positions/positions-client.tsx");

    expect(source).toContain("function roleCeilingCaps(role: BaseRole)");
    expect(source).toContain("setForm((prev) => ({ ...prev, baseRole, capabilities: roleCeilingCaps(baseRole) }))");
    expect(source).toContain("disabled={!allowed}");
    expect(source).toContain("checked={allowed && form.capabilities[capability.key]}");
    expect(source).toContain("disabled={!canEditPosition(position)}");
    expect(source).toContain("disabled={!canArchivePosition(position) || busy === position.key}");
  });

  it("keeps settings to live-backed panels and preserves owner API key one-time raw-key handling", () => {
    const settings = read("../app/app/settings/page.tsx");
    const apiKeys = read("../app/app/settings/api-keys-panel.tsx");
    const gardener = read("../app/app/settings/gardener-settings-card.tsx");

    expect(settings).toContain("<ApiKeysPanel />");
    expect(settings).toContain("<GardenerSettingsCard />");
    expect(settings).not.toContain("All defaults sane");
    expect(settings).not.toContain("Defaults applied · 0 overrides");
    expect(settings).not.toContain("Slack channel not yet linked");
    expect(settings).not.toContain("System theme · compact density");
    expect(gardener).toContain("Default off - enabling activates weekly gardener passes for this workspace.");
    expect(gardener).toContain("/api/workspaces/");
    expect(gardener).toContain("maxRecommendations");

    expect(apiKeys).toContain("const [rawKey, setRawKey]");
    expect(apiKeys).toContain("setRawKey(payload.data.rawKey)");
    expect(apiKeys).toContain("await navigator.clipboard?.writeText(rawKey)");
    expect(apiKeys).toContain("setRawKey(null)");
    expect(apiKeys).toContain("disabled={Boolean(key.revokedAt)}");
  });

  it("adds governed CLI continuation paths to read-only operation surfaces", () => {
    const list = read("../app/app/operations/page.tsx");
    const detail = read("../app/app/operations/[slug]/page.tsx");

    expect(list).toContain('command="hub operation create --help"');
    expect(list).toContain("This web surface is read-only");
    expect(detail).toContain("hub operation cycle-open ${operation.slug} --json");
    expect(detail).toContain("Operation data is read-only on the web surface.");
  });
});
