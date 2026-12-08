import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createClient } from "@supabase/supabase-js";
import { createDemoDataset, createEmptyDataset, createHarnessProfile, InMemoryHubStore, MirrorSnapshotStore, persistMirrorSnapshot, resetRetrievalMaintenanceState, SupabaseHubStore, type JevConsentRule } from "@serai/core";
import { handleAdminCommand } from "../src/handlers/admin.js";
import { printHuman } from "../src/dispatch/print-human.js";
import { handleIdentityCommand } from "../src/handlers/identity.js";
import { resolveStoreForCommand, runtimeStore } from "../src/runtime-store.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

function store(): InMemoryHubStore {
  return new InMemoryHubStore(createDemoDataset());
}

function governedTool(): Promise<unknown> {
  throw new Error("unexpected governed tool invocation");
}

describe("identity and admin dispatch handlers", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("rechecks hydration, mem0 reachability and adoption evidence through status", async () => {
    const runtimeStore = store() as InMemoryHubStore & {
      lastHydrationDegrade?: { facets: string[]; reason?: string; at?: string; windowSaturated?: string[] };
    };
    vi.stubEnv("MEM0_API_KEY", "fixture-key");
    runtimeStore.lastHydrationDegrade = { facets: ["receipts"], reason: "fixture timeout" };
    const common = {
      command: "status", flags: { surface: "codex" }, runtimeStore,
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
      invokeGovernedCliTool: governedTool, resolveInvitedBy: () => "user_avenox"
    };
    const degraded = await handleIdentityCommand({ ...common,
      fetchMem0SearchHits: async (request) => {
        expect(request.timeoutMs).toBeLessThanOrEqual(400);
        throw new Error("provider unavailable");
      }
    }) as { health: { hydration: { status: string; facets: string[] }; mem0: { status: string; reason?: string }; adoption: { measurementGap: boolean; reasons: string[] }; retrievalMaintenance: { maintenanceDue: boolean | null } } };
    expect(degraded.health.hydration).toMatchObject({ status: "degraded", facets: ["receipts"] });
    expect(degraded.health.mem0.status).toBe("degraded");
    expect(typeof degraded.health.adoption.measurementGap).toBe("boolean");
    expect(degraded.health.adoption.reasons).toEqual(expect.any(Array));

    runtimeStore.lastHydrationDegrade = undefined;
    const healed = await handleIdentityCommand({ ...common, fetchMem0SearchHits: async () => [] }) as typeof degraded;
    expect(healed.health.hydration.status).toBe("ok");
    expect(healed.health.mem0.status).toBe("reachable");
    expect(healed.health.retrievalMaintenance.maintenanceDue).toBeNull();
    const lines: string[] = [];
    printHuman("status", healed, (line) => lines.push(line));
    expect(lines).toContain("retrieval maintenance due: unknown (backend_unavailable)");
    expect(JSON.stringify(healed)).not.toContain("fixture-key");

    const snapshot = runtimeStore.snapshot();
    const recent = new Date().toISOString();
    snapshot.hookEvents[0]!.createdAt = recent;
    const receipts = snapshot.receipts;
    snapshot.receipts = [];
    const missing = await handleIdentityCommand({ ...common, fetchMem0SearchHits: async () => [] }) as typeof degraded;
    expect(missing.health.adoption.reasons.some((reason) => reason.includes("receipts.available=0"))).toBe(true);
    snapshot.receipts = receipts;
    snapshot.receipts[0]!.startedAt = recent;
    snapshot.receipts[0]!.toolName = "hub_invoke_tool";
    const restored = await handleIdentityCommand({ ...common, fetchMem0SearchHits: async () => [] }) as typeof degraded;
    expect(restored.health.adoption.reasons.some((reason) => reason.includes("receipts.available=0"))).toBe(false);
  });
  it("reports mirror hydration as snapshot evidence, including carried facets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-status-mirror-"));
    try {
      persistMirrorSnapshot(dir, createDemoDataset(), { workspaceId: WS, projectId: PROJECT }, {
        staleFacets: [{ facet: "receipts", since: "2026-09-25T00:00:00.000Z" }]
      });
      const runtimeStore = new MirrorSnapshotStore(createEmptyDataset(), dir);
      const result = await handleIdentityCommand({
        command: "status", flags: { surface: "codex" }, runtimeStore,
        workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
        invokeGovernedCliTool: governedTool, resolveInvitedBy: () => "user_avenox"
      }) as { health: { hydration: { status: string; facets: string[]; syncedAt: string; staleFacets: unknown[] } } };
      expect(result.health.hydration).toMatchObject({
        status: "snapshot", facets: ["receipts"],
        staleFacets: [{ facet: "receipts", since: "2026-09-25T00:00:00.000Z" }]
      });
      expect(result.health.hydration.syncedAt).toBeTruthy();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("reports live maintenance due for the requested actor and surface even when status is mirror-served", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-status-live-maintenance-"));
    try {
      persistMirrorSnapshot(dir, createDemoDataset(), { workspaceId: WS, projectId: PROJECT });
      const check = vi.fn(async () => ({ due: true, reason: "no_stamp", source: "durable" }));
      const live = Object.assign(store(), { retrievalMaintenanceDue: check });
      expect(resolveStoreForCommand({
        command: "status", workspaceId: WS, projectId: PROJECT, mirrorDir: dir, liveStore: live,
        env: { ...process.env, SERAI_CLI_MIRROR_READS: "1" }
      }).servedFromMirror).toBe(true);
      const result = await handleIdentityCommand({
        command: "status", flags: { surface: "mcp" }, runtimeStore,
        workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
        invokeGovernedCliTool: governedTool, resolveInvitedBy: () => "user_avenox"
      }) as { health: { retrievalMaintenance: { maintenanceDue: boolean | null; reason?: string } } };
      expect(check).toHaveBeenCalledTimes(1);
      expect(check).toHaveBeenCalledWith({
        workspaceId: WS, projectId: PROJECT, actorId: ACTOR, surface: "mcp"
      }, { signal: expect.any(AbortSignal) });
      expect(result.health.retrievalMaintenance).toMatchObject({ maintenanceDue: true, reason: "no_stamp" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("reports a failed live maintenance check as unknown", async () => {
    const live = Object.assign(store(), {
      retrievalMaintenanceDue: vi.fn(async () => { throw new Error("fixture stamp read failed"); })
    });
    const result = await handleIdentityCommand({
      command: "status", flags: { surface: "codex" }, runtimeStore: live,
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
      invokeGovernedCliTool: governedTool, resolveInvitedBy: () => "user_avenox"
    }) as { health: { retrievalMaintenance: { maintenanceDue: boolean | null; reason?: string } } };
    expect(result.health.retrievalMaintenance).toEqual({ maintenanceDue: null, reason: "check_failed" });
  });
  it("bounds a stalled live maintenance check and reports unknown", async () => {
    const live = Object.assign(store(), {
      retrievalMaintenanceDue: vi.fn(() => new Promise<never>(() => {}))
    });
    vi.useFakeTimers();
    try {
      const pending = handleIdentityCommand({
        command: "status", flags: { surface: "codex" }, runtimeStore: live,
        workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
        invokeGovernedCliTool: governedTool, resolveInvitedBy: () => "user_avenox"
      });
      await vi.advanceTimersByTimeAsync(1_500);
      const result = await pending as { health: { retrievalMaintenance: { maintenanceDue: boolean | null; reason?: string } } };
      expect(live.retrievalMaintenanceDue).toHaveBeenCalledOnce();
      expect(result.health.retrievalMaintenance).toEqual({ maintenanceDue: null, reason: "check_timeout" });
    } finally {
      vi.useRealTimers();
    }
  });
  // SPSOL-0926 #124: losing the 1.5 s race must cancel the store's reads, or an orphaned fetch
  // against an unreachable host keeps the process alive long after status has printed.
  it("aborts the losing maintenance check's signal when the status deadline wins", async () => {
    let seen: AbortSignal | undefined;
    const live = Object.assign(store(), {
      retrievalMaintenanceDue: vi.fn((_scope: unknown, options?: { signal?: AbortSignal }) => {
        seen = options?.signal;
        return new Promise<never>(() => {});
      })
    });
    vi.useFakeTimers();
    try {
      const pending = handleIdentityCommand({
        command: "status", flags: { surface: "codex" }, runtimeStore: live,
        workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
        invokeGovernedCliTool: governedTool, resolveInvitedBy: () => "user_avenox"
      });
      await vi.advanceTimersByTimeAsync(1_499);
      expect(seen, "the check must receive a cancellation signal").toBeInstanceOf(AbortSignal);
      expect(seen!.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const result = await pending as { health: { retrievalMaintenance: { maintenanceDue: boolean | null; reason?: string } } };
      expect(seen!.aborted).toBe(true);
      expect(result.health.retrievalMaintenance).toEqual({ maintenanceDue: null, reason: "check_timeout" });
    } finally {
      vi.useRealTimers();
    }
  });
  it("reports an abort-driven rejection as check_timeout, never check_failed", async () => {
    const live = Object.assign(store(), {
      // A store that honours the signal rejects the moment it fires, inside the timer callback.
      retrievalMaintenanceDue: vi.fn((_scope: unknown, options?: { signal?: AbortSignal }) => new Promise<never>((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(options.signal!.reason), { once: true });
      }))
    });
    vi.useFakeTimers();
    try {
      const pending = handleIdentityCommand({
        command: "status", flags: { surface: "codex" }, runtimeStore: live,
        workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
        invokeGovernedCliTool: governedTool, resolveInvitedBy: () => "user_avenox"
      });
      await vi.advanceTimersByTimeAsync(1_500);
      const result = await pending as { health: { retrievalMaintenance: { maintenanceDue: boolean | null; reason?: string } } };
      expect(result.health.retrievalMaintenance).toEqual({ maintenanceDue: null, reason: "check_timeout" });
    } finally {
      vi.useRealTimers();
    }
  });
  it("releases the signal after a check that answered in time", async () => {
    let seen: AbortSignal | undefined;
    const live = Object.assign(store(), {
      retrievalMaintenanceDue: vi.fn(async (_scope: unknown, options?: { signal?: AbortSignal }) => {
        seen = options?.signal;
        return { due: false, source: "durable", completedAtMs: 1 };
      })
    });
    const result = await handleIdentityCommand({
      command: "status", flags: { surface: "codex" }, runtimeStore: live,
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
      invokeGovernedCliTool: governedTool, resolveInvitedBy: () => "user_avenox"
    }) as { health: { retrievalMaintenance: Record<string, unknown> } };
    expect(result.health.retrievalMaintenance).toEqual({ maintenanceDue: false, source: "durable", completedAtMs: 1 });
    // Aborted in `finally`, so nothing the check left behind can outlive the command.
    expect(seen?.aborted).toBe(true);
  });
  it("cancels a real Supabase store's blackholed maintenance fetches when status gives up", async () => {
    resetRetrievalMaintenanceState();
    const hanging = new Set(["workspace_tuning_overrides", "retrieval_maintenance_state"]);
    const requests: Array<{ table: string; aborted: boolean }> = [];
    const fetch: typeof globalThis.fetch = (input, init) => {
      const record = { table: new URL(new Request(input, init).url).pathname.replace("/rest/v1/", ""), aborted: false };
      requests.push(record);
      if (!hanging.has(record.table)) {
        return Promise.resolve(new Response("[]", { status: 200, headers: { "content-type": "application/json", "content-range": "*/0" } }));
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          record.aborted = true;
          reject(init.signal!.reason);
        }, { once: true });
      });
    };
    const url = "https://status-abort.invalid";
    const client = createClient(url, "FAKE_TEST_SERVICE_ROLE_KEY", { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch } });
    const live = new SupabaseHubStore(createDemoDataset(), { url, serviceRoleKey: "FAKE_TEST_SERVICE_ROLE_KEY", client });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const startedAt = Date.now();
      const result = await handleIdentityCommand({
        command: "status", flags: { surface: "codex" }, runtimeStore: live,
        workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
        invokeGovernedCliTool: governedTool, resolveInvitedBy: () => "user_avenox",
        fetchMem0SearchHits: async () => []
      }) as { health: { retrievalMaintenance: { maintenanceDue: boolean | null; reason?: string } } };
      expect(Date.now() - startedAt).toBeLessThan(10_000);
      expect(result.health.retrievalMaintenance).toEqual({ maintenanceDue: null, reason: "check_timeout" });
      await vi.waitFor(() => expect(requests.filter((request) => hanging.has(request.table))).toEqual([
        { table: "workspace_tuning_overrides", aborted: true }
      ]), { timeout: 2_000, interval: 5 });
      expect(warn.mock.calls.filter((args) => String(args[0]).includes("workspace tuning live read failed"))).toEqual([]);
    } finally {
      warn.mockRestore();
      resetRetrievalMaintenanceState();
    }
  }, 15_000);
  it("projects the authenticated identity without exposing credential material", async () => {
    const result = await handleIdentityCommand({
      command: "whoami",
      flags: { surface: "codex" },
      runtimeStore: store(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      invokeGovernedCliTool: governedTool,
      resolveInvitedBy: () => "user_avenox"
    }) as Record<string, unknown>;

    expect(result).toEqual({
      actorId: ACTOR,
      agentId: ACTOR,
      workspaceId: WS,
      projectId: PROJECT,
      seat: "owner",
      surface: "codex"
    });
    expect(JSON.stringify(result)).not.toMatch(/token|secret|credential/i);
  });

  it("prints only the three identity ids in human mode", () => {
    const lines: string[] = [];
    printHuman("whoami", {
      actorId: ACTOR,
      agentId: ACTOR,
      workspaceId: WS,
      projectId: PROJECT,
      seat: "owner",
      surface: "codex"
    }, (line) => lines.push(line));

    expect(lines).toEqual([
      `actorId: ${ACTOR}`,
      `workspaceId: ${WS}`,
      `projectId: ${PROJECT}`
    ]);
  });

  it("lists identity agents from a demo-backed store", async () => {
    const result = await handleIdentityCommand({
      command: "agents",
      flags: { surface: "codex" },
      runtimeStore: store(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      invokeGovernedCliTool: governedTool,
      resolveInvitedBy: () => "user_avenox"
    }) as { agents: unknown[] };

    expect(Array.isArray(result.agents)).toBe(true);
    expect(result.agents.length).toBeGreaterThan(0);
  });

  it("lists admin projects from a demo-backed store", async () => {
    const result = await handleAdminCommand({
      command: "projects",
      flags: {},
      runtimeStore: store(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      argv: [],
      invokeGovernedCliTool: governedTool
    }) as { projects: Array<{ id: string }> };

    expect(result.projects.map((project) => project.id)).toContain(PROJECT);
  });

  it("soul-event without --resourceId records against the active profile of a non-demo workspace", async () => {
    const dataset = createDemoDataset();
    const template = dataset.soulProfiles[0]!;
    // A real workspace: no demo "soul_echo", one active project-scoped soul.
    dataset.soulProfiles = [{ ...template, id: "soul_real_project", scope: "project", projectId: PROJECT, status: "active" }];
    dataset.soulEvents = [];
    const runtimeStore = new InMemoryHubStore(dataset);
    const governedCalls: Array<{ toolName: string; toolInput: Record<string, unknown> }> = [];

    const result = await handleIdentityCommand({
      command: "soul-event",
      flags: { eventType: "human-note", subject: "Prefer concise closeouts." },
      runtimeStore,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      // Stands in for the governed hub.record_soul_event route, which hands the tool input to the
      // store's recordSoulEvolutionEvent (the native handler does the same with store.snapshot()).
      invokeGovernedCliTool: async (toolName: string, toolInput: Record<string, unknown>) => {
        governedCalls.push({ toolName, toolInput });
        return runtimeStore.recordSoulEvolutionEvent({
          workspaceId: WS,
          projectId: PROJECT,
          actorId: ACTOR,
          profileId: String(toolInput.profileId),
          eventType: toolInput.eventType as "human-note",
          summary: String(toolInput.summary),
          sourceReceiptIds: toolInput.sourceReceiptIds as string[]
        });
      },
      resolveInvitedBy: () => "user_avenox"
    }) as { event: { profileId: string; summary: string } };

    expect(governedCalls).toHaveLength(1);
    expect(governedCalls[0]).toMatchObject({ toolName: "hub.record_soul_event", toolInput: { profileId: "soul_echo" } });
    expect(result.event).toMatchObject({ profileId: "soul_real_project", summary: "Prefer concise closeouts." });
    expect(runtimeStore.snapshot().soulEvents.map((event) => event.profileId)).toEqual(["soul_real_project"]);
  });

  it("souls refuses a negative --limit instead of answering an empty event page or dropping only the last events", async () => {
    const dataset = createDemoDataset();
    const template = dataset.soulEvents[0]!;
    const profile = dataset.soulProfiles[0]!;
    dataset.soulEvents = ["a", "b", "c"].map((suffix) => ({ ...template, id: `soul_event_limit_${suffix}`, profileId: profile.id }));
    const runtimeStore = new InMemoryHubStore(dataset);
    const eventCount = async (limit: unknown) => {
      const result = await handleIdentityCommand({
        command: "souls",
        flags: { surface: "claude-code", lifecycle: "session-start", limit },
        runtimeStore,
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        invokeGovernedCliTool: governedTool,
        resolveInvitedBy: () => "user_avenox"
      }) as { events: unknown[]; soul: { profile?: { id: string }; recentEvents: unknown[] } };
      // The injected context carries its own event page; it must follow the same limit as `events`.
      expect(result.soul.profile?.id).toBe(profile.id);
      expect(result.soul.recentEvents).toHaveLength(result.events.length);
      return result.events.length;
    };

    expect(await eventCount(2)).toBe(2);
    expect(await eventCount(0)).toBe(0);
    for (const negative of [-1, -1000, -0.5, "-1", Number.NEGATIVE_INFINITY]) {
      await expect(eventCount(negative)).rejects.toThrow(/^souls --limit must be a non-negative integer\.$/);
    }
  });

  it("keeps exact validation errors in moved seat template commands", async () => {
    await expect(handleIdentityCommand({
      command: "seat-template:create",
      flags: { baseRole: "viewer" },
      runtimeStore: store(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      invokeGovernedCliTool: governedTool,
      resolveInvitedBy: () => "user_avenox"
    })).rejects.toThrow(/seat-template create requires --label\./);
  });

  it("keeps exact validation errors in moved rollback commands", async () => {
    await expect(handleAdminCommand({
      command: "rollback-plan",
      flags: {},
      runtimeStore: store(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      argv: [],
      invokeGovernedCliTool: governedTool
    })).rejects.toThrow(/rollback-plan requires --checkpointId\./);
  });

  it("pre-loads checkpoint versions before planning a rollback", async () => {
    const runtimeStore = store();
    let loadedIds: string[] | undefined;
    runtimeStore.ensureResourceVersionsLoaded = async (versionIds) => {
      loadedIds = versionIds;
      return [];
    };

    await handleAdminCommand({
      command: "rollback-plan",
      flags: { checkpointId: "checkpoint_v0_skeleton" },
      runtimeStore,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      argv: [],
      invokeGovernedCliTool: governedTool
    });

    expect(loadedIds).toEqual(runtimeStore.snapshot().checkpoints.find((item) => item.id === "checkpoint_v0_skeleton")?.versionIds);
  });

  it("loads full single-lineage history on demand while default versions stay snapshot-driven", async () => {
    const full = createDemoDataset();
    const lineage = full.resourceVersions.filter((version) => version.resourceId === "memory_surfaces");
    expect(lineage.length).toBeGreaterThan(1);
    full.resourceVersions = full.resourceVersions.filter((version) =>
      version.resourceId !== "memory_surfaces" || version.version === Math.max(...lineage.map((item) => item.version))
    );
    const runtimeStore = new InMemoryHubStore(full);
    let historyCalls = 0;
    runtimeStore.listResourceVersionHistory = async (input) => {
      historyCalls++;
      return lineage
        .filter((version) => version.resourceKind === input.resourceKind && version.resourceId === input.resourceId)
        .sort((left, right) => right.version - left.version)
        .slice(0, input.limit);
    };

    const history = await handleAdminCommand({
      command: "versions",
      flags: { resourceId: "memory_surfaces", limit: 12 },
      runtimeStore,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      argv: [],
      invokeGovernedCliTool: governedTool
    }) as { versions: Array<{ id: string }> };
    expect(history.versions).toHaveLength(lineage.length);
    expect(historyCalls).toBe(1);

    const heads = await handleAdminCommand({
      command: "versions",
      flags: { limit: 12 },
      runtimeStore,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      argv: [],
      invokeGovernedCliTool: governedTool
    }) as { versions: Array<{ resourceId: string }> };
    expect(heads.versions.filter((version) => version.resourceId === "memory_surfaces")).toHaveLength(1);
    expect(historyCalls).toBe(1);
  });

  it("treats a negative versions --limit as an empty page instead of dropping only the last rows", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    const read = async (limit: number) => await handleAdminCommand({
      command: "versions",
      flags: { limit },
      runtimeStore,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      argv: [],
      invokeGovernedCliTool: governedTool
    }) as { versions: unknown[] };
    expect((await read(1000)).versions.length).toBeGreaterThan(2);
    expect((await read(2)).versions).toHaveLength(2);
    expect((await read(0)).versions).toHaveLength(0);
    expect((await read(-1)).versions).toHaveLength(0);
    expect((await read(-1000)).versions).toHaveLength(0);
    expect((await read(1.9)).versions).toHaveLength(1);
  });

  // issue-42 D3: the contract `hub agent-first` and `hub status` serve is derived from the
  // workspace's Jev consent, read from the same dataset the Jev arm would admit calls against.
  it.each([
    ["absent", undefined, "none"],
    ["off", false, "none"],
    ["on", true, "opt-in-shadow-numeric-scorer"]
  ] as const)("agent-first and status serve the contract for consent %s", async (_label, enabled, mode) => {
    const runtimeStore = store();
    if (enabled !== undefined) {
      const jev: JevConsentRule = { version: "jev-consent.v1", workspaceId: WS, enabled, receiptId: "10000000-0000-4000-8000-000000000042", actorId: ACTOR, changedAt: "2026-09-23T00:00:00.000Z" };
      const control = createHarnessProfile({ workspaceId: WS });
      runtimeStore.appendHarnessProfile({ ...control, rules: { ...control.rules, jev } });
    }
    const common = { flags: { surface: "codex" }, runtimeStore, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, invokeGovernedCliTool: governedTool, resolveInvitedBy: () => "user_avenox" };
    const agentFirst = await handleIdentityCommand({ ...common, command: "agent-first" }) as { agentFirst: { hubLlmExecutionMode: string; policy: { hubExecutesLlmCalls: boolean } } };
    const status = await handleIdentityCommand({ ...common, command: "status" }) as { agentFirst: { hubLlmExecutionMode: string } };
    expect(agentFirst.agentFirst.hubLlmExecutionMode).toBe(mode);
    expect(agentFirst.agentFirst.policy.hubExecutesLlmCalls).toBe(enabled === true);
    expect(status.agentFirst.hubLlmExecutionMode).toBe(mode);
  });
});
