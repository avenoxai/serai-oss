import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEmptyDataset, SupabaseHubStore, resetSupabaseTransportAdmissionForTests } from "@serai/core";
import { resolveAgentEnrollmentWithCache } from "../src/enrollment-cache.js";
import {
  HOOK_KERNEL_REUSE_MAX_AGE_MS, hookKernelReuseOption, resolveAuthenticatedScope, type HookStore
} from "../src/harness-hook-core.js";
import { harnessRefreshSections } from "../src/harness-sections.js";
import { HOOK_EVENT_BUDGETS, type HookBudgetEvent } from "../src/hook-budgets.js";
import {
  assertDbReadShapes, createBudgetStore, createDbRequestRecorder, DB_FIXTURE_KEY, DB_FIXTURE_URL, DB_NOW, DB_SCOPE,
  emptyScopedWindowRpcResponder, pinDbBudgetEnv, type DbRequest
} from "../../../packages/core/test/helpers/db-request-recorder.js";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals(); vi.unstubAllEnvs(); resetSupabaseTransportAdmissionForTests();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
describe("CLI enrollment physical retry budget", () => {
  it.each([503, 403])("does not multiply repository attempts for HTTP %s", async (status) => {
    const homeDir = mkdtempSync(join(tmpdir(), "dbperf-enrollment-")); dirs.push(homeDir);
    vi.stubEnv("SERAI_HYDRATE_SLOT_DIR", join(homeDir, "slots"));
    const recorder = createDbRequestRecorder(() => ({ status, body: { code: String(status), message: status === 503 ? "service unavailable" : "permission denied" } }));
    vi.stubGlobal("fetch", recorder.fetch);
    const store = new SupabaseHubStore(createEmptyDataset(), { url: DB_FIXTURE_URL, serviceRoleKey: DB_FIXTURE_KEY });
    await expect(resolveAgentEnrollmentWithCache({
      tokenHash: "a".repeat(64), homeDir, env: { SERAI_ENROLLMENT_CACHE: "off" },
      resolveLive: (token) => store.resolveAgentEnrollment(token)
    })).rejects.toThrow(status === 503 ? /unavailable/ : /permission denied/);
    expect(recorder.requests).toHaveLength(status === 503 ? 2 : 1);
    expect(recorder.requests.every((request) => request.table === "rpc/resolve_agent_enrollment")).toBe(true);
  });
});

describe("enrollment authorization read ownership", () => {
  it("does not nest facet retries inside an enrollment attempt, and returns fresh capabilities", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "dbperf-authority-")); dirs.push(homeDir);
    vi.stubEnv("SERAI_HYDRATE_SLOT_DIR", join(homeDir, "slots"));
    const ownerId = "10000000-0000-4000-8000-000000000003";
    const recorder = createDbRequestRecorder((request) => {
      if (request.rpc) return { body: [{ enrollment_id: "fake-enrollment", agent_id: "fake-actor",
        workspace_id: "10000000-0000-4000-8000-000000000001", owner_id: ownerId,
        surface: "codex", status: "claimed", claimed: true }] };
      if (request.table === "agent_identities") return request.attempt === 1
        ? { status: 503, body: { message: "service unavailable" } }
        : { body: [{ metadata: {}, capabilities: [] }] };
      return undefined;
    });
    vi.stubGlobal("fetch", recorder.fetch);
    const store = new SupabaseHubStore(createEmptyDataset(), { url: DB_FIXTURE_URL, serviceRoleKey: DB_FIXTURE_KEY });
    const result = await resolveAgentEnrollmentWithCache({ tokenHash: "b".repeat(64), homeDir,
      env: { SERAI_ENROLLMENT_CACHE: "off" }, resolveLive: (token) => store.resolveAgentEnrollment(token) });
    expect(result).toMatchObject({ claimed: true, capabilities: [], role: "owner" });
    // Each attempt reads the actor and the workspace authority together (one round trip on the
    // happy path), so a retried attempt reads the workspace again: two attempts, three reads each,
    // and no retry nested inside either.
    // The two paired reads start together, so their order inside an attempt is not fixed.
    const tables = recorder.requests.map((request) => request.table);
    const attempt = ["rpc/resolve_agent_enrollment", "agent_identities", "workspaces"];
    expect(tables).toHaveLength(6);
    expect([tables[0], ...tables.slice(1, 3).sort()]).toEqual(attempt);
    expect([tables[3], ...tables.slice(4, 6).sort()]).toEqual(attempt);
  });
});

describe("CLI whole-refresh retry ownership", () => {
  it("does not restart a Supabase refresh after its sole scope-read owner exhausts five attempts", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "dbperf-refresh-")); dirs.push(homeDir);
    vi.stubEnv("HOME", homeDir);
    vi.stubEnv("SERAI_HYDRATE_SLOT_DIR", join(homeDir, "slots"));
    vi.stubEnv("SUPABASE_URL", DB_FIXTURE_URL);
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", DB_FIXTURE_KEY);
    vi.stubEnv("SERAI_RUNTIME_MODE", ""); vi.stubEnv("SERAI_STORE_MODE", "");
    vi.stubEnv("SERAI_STORE_PATH", ""); vi.stubEnv("SERAI_FORCE_DEMO", "0");
    const recorder = createDbRequestRecorder(() => ({ status: 503, body: { message: "service unavailable" } }));
    vi.stubGlobal("fetch", recorder.fetch);
    const runtime = await import("../src/runtime-store.js");
    await expect(runtime.hydrateRuntimeStore({ workspaceId: "fake-workspace" }, {
      sections: ["kernel"], transientRetry: { retries: 1, baseMs: 0, jitterMs: 0 }
    })).rejects.toThrow(/unavailable/);
    expect(recorder.requests).toHaveLength(5);
  });
});

// #212. A scoped hook refreshes `kernel` first, checks identity on it, then refreshes the rest of
// its diet. The hosted store reads the kernel tables on every refresh, so the second refresh read
// all eight again. Fail-open hooks now ask the store to reuse the read it committed moments ago.
// Measured through the real resolveAuthenticatedScope under pinDbBudgetEnv("schema-v2-off"):
//
//   hook            before  after
//   hook-prompt       87      79
//   hook-posttool     48      40
//   hook-stop         64      56
//   hook-pretool      54      54   (binding gate: keeps every read)
//
// Scope resolution reads one workspaces row and one projects row ahead of a refresh, and the
// kernel facet read the same two rows again. The facet now takes the rows resolution read for
// that refresh, on every hook including the binding gates (the gate still reads every kernel
// table in each of its two refreshes; only the repeat inside the first one is gone):
//
//   hook            before  after
//   hook-prompt       79      77
//   hook-posttool     40      38
//   hook-stop         56      54
//   hook-pretool      54      52
describe("scoped hook kernel read ownership", () => {
  const ACTOR_ID = "10000000-0000-4000-8000-0000000000aa";
  const OWNER_ID = "10000000-0000-4000-8000-000000000003";
  const KERNEL_TABLES = [
    "actor_scope_intents", "agent_identities", "owner_api_keys", "projects",
    "resource_permissions", "sessions", "workspace_members", "workspaces"
  ] as const;
  // Scope resolution's read of workspaces and projects is the kernel facet's read of them.
  const KERNEL_READ_ONCE = {
    actor_scope_intents: 1, agent_identities: 1, owner_api_keys: 1, projects: 1,
    resource_permissions: 1, sessions: 1, workspace_members: 1, workspaces: 1
  };
  // The second refresh finds the scope cached, so its kernel facet reads the two rows itself.
  const KERNEL_READ_TWICE = {
    actor_scope_intents: 2, agent_identities: 2, owner_api_keys: 2, projects: 2,
    resource_permissions: 2, sessions: 2, workspace_members: 2, workspaces: 2
  };
  const kernelReads = (requests: readonly DbRequest[]) =>
    Object.fromEntries(KERNEL_TABLES.map((table) => [table, requests.filter((request) => request.table === table).length]));

  async function scopedHook(
    command: string,
    eventName: Parameters<typeof harnessRefreshSections>[0],
    options: { windowsInstalled?: boolean } = {}
  ) {
    const restoreEnv = pinDbBudgetEnv("schema-v2-off");
    try {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(DB_NOW));
      // A bound repository with no agent token on disk: identity comes from --actor and is
      // verified against the hydrated kernel, as on any scoped hook.
      const root = realpathSync(mkdtempSync(join(tmpdir(), "dbperf-hook-kernel-"))); dirs.push(root);
      mkdirSync(join(root, ".serai")); mkdirSync(join(root, ".git"));
      writeFileSync(join(root, ".serai", "config.json"), JSON.stringify({ workspace: DB_SCOPE.workspaceId, project: DB_SCOPE.projectId, schemaVersion: 1 }));
      vi.stubEnv("SERAI_HYDRATE_SLOT_DIR", join(root, "slots"));
      vi.stubEnv("SERAI_CONTEXT_CACHE_PATH", "off");
      const { store, requests } = createBudgetStore((request, url) => {
        if (request.method !== "GET") return undefined;
        if (options.windowsInstalled !== false) {
          const installedWindow = emptyScopedWindowRpcResponder(request, url);
          if (installedWindow) return installedWindow;
        }
        if (request.table === "agent_identities") return { body: [{
          id: ACTOR_ID, workspace_id: DB_SCOPE.workspaceId, project_id: DB_SCOPE.projectId, owner_id: OWNER_ID,
          scope: "project", surface: "claude-code", label: "fixture", display_name: "fixture", capabilities: [],
          metadata: {}, status: "active", created_at: DB_NOW, updated_at: DB_NOW
        }] };
        if (request.table === "workspace_members") return { body: [{
          id: "10000000-0000-4000-8000-0000000000bb", workspace_id: DB_SCOPE.workspaceId, user_id: OWNER_ID,
          role: "owner", status: "active", created_at: DB_NOW, updated_at: DB_NOW
        }] };
        return undefined;
      });
      const scope = await resolveAuthenticatedScope(store as unknown as HookStore, command, {
        surface: "claude-code", workspace: DB_SCOPE.workspaceId, project: DB_SCOPE.projectId,
        actor: ACTOR_ID, homeDir: root, projectRoot: root
      }, { sections: harnessRefreshSections(eventName), bestEffort: true });
      return { scope, store, requests };
    } finally {
      vi.useRealTimers();
      restoreEnv();
    }
  }

  it.each([
    ["hook-prompt", "UserPromptSubmit", 77],
    ["hook-posttool", "PostToolUse", 38],
    ["hook-stop", "Stop", 54]
  ] as const)("%s reads each kernel table once across its kernel-first and diet refreshes", async (command, eventName, total) => {
    const { scope, store, requests } = await scopedHook(command, eventName);
    expect(scope).toMatchObject({ ...DB_SCOPE, actorId: ACTOR_ID, hydrated: true, hydrateFailedHard: false });
    expect(kernelReads(requests)).toEqual(KERNEL_READ_ONCE);
    expect(requests).toHaveLength(total);
    // The identity rows the first refresh committed are still the ones the hook goes on to read.
    const snapshot = store.snapshot();
    expect(snapshot.workspaces.map((workspace) => workspace.id)).toEqual([DB_SCOPE.workspaceId]);
    expect(snapshot.projects.map((project) => project.id)).toEqual([DB_SCOPE.projectId]);
    expect(snapshot.actors.map((actor) => actor.id)).toEqual([ACTOR_ID]);
    expect(snapshot.members.map((member) => member.role)).toEqual(["owner"]);
    // The diet was still read: every non-kernel table of the event's sections, exactly as before.
    const dietOnly = createBudgetStore(emptyScopedWindowRpcResponder);
    await dietOnly.store.refresh(DB_SCOPE, { sections: harnessRefreshSections(eventName) });
    const nonKernel = (list: readonly DbRequest[]) => list
      .map((request) => request.table)
      .filter((table) => !(KERNEL_TABLES as readonly string[]).includes(table))
      .sort();
    expect(nonKernel(requests)).toEqual(nonKernel(dietOnly.requests));
    assertDbReadShapes(requests, []);
  });

  it.each([
    ["hook-prompt", "UserPromptSubmit", 77, [
      ["rpc/read_retrieval_receipt_window", "retrieval_receipts"],
      ["rpc/read_skill_attribution_event_window", "skill_attribution_events"],
      ["rpc/read_war_room_event_window", "war_room_events"]
    ]],
    ["hook-stop", "Stop", 54, [
      ["rpc/read_skill_attribution_event_window", "skill_attribution_events"],
      ["rpc/read_war_room_event_window", "war_room_events"]
    ]]
  ] as const)("%s counts cold missing-window discovery separately from its installed ceiling", async (command, eventName, installedTotal, missingReaders) => {
    const { scope, requests } = await scopedHook(command, eventName, { windowsInstalled: false });
    expect(scope).toMatchObject({ ...DB_SCOPE, actorId: ACTOR_ID, hydrated: true, hydrateFailedHard: false });
    expect(kernelReads(requests)).toEqual(KERNEL_READ_ONCE);
    expect(requests).toHaveLength(installedTotal + missingReaders.length);
    const discovery = requests.filter(request => request.rpc);
    expect(discovery.map(request => request.table).sort()).toEqual(missingReaders.map(([rpc]) => rpc).sort());
    expect(discovery.every(request => request.status === 404 && request.attempt === 1)).toBe(true);
    for (const [, table] of missingReaders) {
      expect(requests.filter(request => request.table === table)).toHaveLength(1);
    }
    assertDbReadShapes(requests, []);
  });

  it("hook-pretool keeps both kernel reads: a binding gate never reuses", async () => {
    const { scope, requests } = await scopedHook("hook-pretool", "PreToolUse");
    expect(scope).toMatchObject({ ...DB_SCOPE, actorId: ACTOR_ID, hydrated: true });
    expect(kernelReads(requests)).toEqual(KERNEL_READ_TWICE);
    expect(requests).toHaveLength(52);
  });

  describe("hookKernelReuseOption", () => {
    const events = Object.keys(HOOK_EVENT_BUDGETS) as HookBudgetEvent[];
    const failOpen = events.filter((event) => HOOK_EVENT_BUDGETS[event].onTimeout === "fail-open");
    const binding = events.filter((event) => HOOK_EVENT_BUDGETS[event].onTimeout !== "fail-open");

    it("covers the three hooks of #212 and leaves the gates and SessionStart out", () => {
      expect(failOpen).toEqual(expect.arrayContaining(["UserPromptSubmit", "PostToolUse", "Stop"]));
      expect(binding).toEqual(expect.arrayContaining(["PreToolUse", "PermissionRequest", "SessionStart"]));
    });
    it.each(failOpen)("asks for reuse on fail-open %s once kernel is hydrated", (event) => {
      expect(hookKernelReuseOption(event, true)).toEqual({ reuseKernelWithinMs: HOOK_KERNEL_REUSE_MAX_AGE_MS });
    });
    it.each(failOpen)("does not ask on %s when the kernel-first refresh did not complete", (event) => {
      expect(hookKernelReuseOption(event, false)).toEqual({});
    });
    it.each([...binding, undefined, "NotAHookEvent", "toString", "__proto__"])("never asks for %s", (event) => {
      expect(hookKernelReuseOption(event, true)).toEqual({});
      expect(hookKernelReuseOption(event, false)).toEqual({});
    });
    it("keeps the bound short: it only has to cover the identity checks between the two refreshes", () => {
      expect(HOOK_KERNEL_REUSE_MAX_AGE_MS).toBe(2_000);
    });
  });
});
