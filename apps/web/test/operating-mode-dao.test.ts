import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  authoredBundleRecord,
  authoredRuleRecord,
  createDemoDataset,
  createRuntimeStore,
  resolveActiveMode,
  resolveActorAccess
} from "@serai/core";
import { WebAuthError } from "../lib/actor-auth";
import { browserSafeBlockedReason, deriveOperatingMode, getOperatingMode, mutateOperatingMode } from "../lib/dao/operating-mode";
import { operatingModeHttpResponse, operatingModeSubmitOutcome } from "../lib/operating-mode-outcome";
import { resetDbClientForTesting } from "../lib/db";

const ENV_KEYS = ["NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "SERAI_FORCE_DEMO"];

const NOW = "2026-07-03T12:00:00.000Z";
const SOON = "2026-07-04T12:00:00.000Z"; // NOW + 24h
const LATER = "2026-07-04T18:00:00.000Z"; // NOW + 30h
const PAST = "2026-07-02T12:00:00.000Z"; // NOW - 24h

// Structural builders for already-projected DB rows. The exported deriveOperatingMode is pure, so
// these exercise the real derivation with real objects — no DB mock, no @serai/core internals mocked.
type PresetRow = Parameters<typeof deriveOperatingMode>[0][number];
type HarnessRow = Parameters<typeof deriveOperatingMode>[1][number];

let presetSeq = 0;
function preset(overrides: Partial<PresetRow> = {}): PresetRow {
  presetSeq += 1;
  return {
    id: `preset_${presetSeq}`,
    project_id: null,
    trust_scope: "workspace",
    scope: "global",
    surface: null,
    actor_id: null,
    tool_pattern: "*",
    risk: "write",
    decision: "always_allow",
    expires_at: null,
    updated_at: "2026-07-01T00:00:00.000Z",
    metadata: { seraiMode: true, modeName: "yolo" },
    agent_identities: null,
    ...overrides
  };
}

let harnessSeq = 0;
function harness(overrides: Partial<HarnessRow> = {}): HarnessRow {
  harnessSeq += 1;
  return {
    id: `harness_${harnessSeq}`,
    project_id: null,
    scope: "global",
    surface: "codex",
    enabled: true,
    rules: { mode: "yolo", enforcement: "advisory" },
    updated_at: "2026-07-01T00:00:00.000Z",
    ...overrides
  };
}

function snapshotEnv(): Record<string, string | undefined> {
  return Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
}

function restoreEnv(snapshot: Record<string, string | undefined>) {
  for (const key of ENV_KEYS) {
    if (snapshot[key] === undefined) delete process.env[key];
    else process.env[key] = snapshot[key];
  }
}

describe("apps/web operating-mode DAO — demo + scoping guards", () => {
  let original: Record<string, string | undefined> = {};

  beforeEach(() => {
    original = snapshotEnv();
    for (const key of ENV_KEYS) delete process.env[key];
    resetDbClientForTesting();
  });

  afterEach(() => {
    restoreEnv(original);
    resetDbClientForTesting();
  });

  it("returns an implicit-standard block on the demo path when Supabase env is missing", async () => {
    const result = await getOperatingMode();
    expect(result.kind).toBe("demo");
    if (result.kind !== "demo") throw new Error("expected demo");
    expect(result.data).toEqual({
      workspace: { scope: "workspace", mode: "standard", implicit: true },
      project: null
    });
  });

  it("guards the Supabase reads against sibling-project rows and non-mode presets", () => {
    const source = readFileSync(resolve(process.cwd(), "lib/dao/operating-mode.ts"), "utf8");
    const kitSource = readFileSync(resolve(process.cwd(), "lib/dao/scope-kit.ts"), "utf8");
    // Mirrors trust-presets scoping: workspace filter + global-or-this-project OR filter.
    expect(source).toContain('.eq("workspace_id", scope.workspaceId)');
    expect(source).toContain('applyGlobalOrProjectScope(query, projectId, { unscoped: "global-only" })');
    expect(kitSource).toContain("`scope.eq.global,project_id.eq.${projectId}`");
    expect(kitSource).toContain('.eq("scope", "global")');
    // Only mode-marker wildcard rows are projected.
    expect(source).toContain('.eq("tool_pattern", "*")');
    expect(source).toContain("metadata?.seraiMode");
    // Both durable carriers are read.
    expect(source).toContain('.from("tool_trust_presets")');
    expect(source).toContain('.from("agent_harness_profiles")');
  });

  it("disambiguates the agent_identities embed: tool_trust_presets has two FKs onto it", () => {
    // actor_id and created_by both reference agent_identities(id); a bare embed makes PostgREST
    // fail with "more than one relationship" and the operating-mode panel goes dark.
    const source = readFileSync(resolve(process.cwd(), "lib/dao/operating-mode.ts"), "utf8");
    expect(source).toContain("agent_identities!actor_id(display_name)");
    expect(source).not.toMatch(/agent_identities\(/);
  });
});

describe("deriveOperatingMode — per-scope active mode", () => {
  it("returns implicit standard for both scopes when there are no mode rows", () => {
    const block = deriveOperatingMode([], [], { projectId: "proj_x", now: NOW });
    expect(block.workspace).toEqual({ scope: "workspace", mode: "standard", implicit: true });
    expect(block.project).toEqual({ scope: "project", mode: "standard", implicit: true });
  });

  it("omits the project block entirely when no project is in scope", () => {
    const block = deriveOperatingMode([], [], { now: NOW });
    expect(block.project).toBeNull();
    expect(block.workspace.implicit).toBe(true);
  });

  it("derives an active yolo workspace mode with enforcement, expiry, surfaces, and sorted presets", () => {
    const block = deriveOperatingMode(
      [
        preset({ risk: "write", surface: "codex", expires_at: SOON }),
        preset({ risk: "read", surface: "codex", expires_at: LATER })
      ],
      [harness({ surface: "codex", rules: { mode: "yolo", enforcement: "advisory" } })],
      { projectId: undefined, now: NOW }
    );
    const ws = block.workspace;
    expect(ws.implicit).toBe(false);
    if (ws.implicit) throw new Error("expected explicit mode");
    expect(ws.mode).toBe("yolo");
    expect(ws.enforcement).toBe("advisory");
    expect(ws.expiredOut).toBe(false);
    // Soonest across the two live expiries is the write row (SOON), not read (LATER).
    expect(ws.soonestExpiresAt).toBe(SOON);
    expect(ws.surfaceCoverage).toEqual({ allSurfaces: false, surfaces: ["codex"] });
    expect(ws.seatTargeted).toEqual([]);
    // Sorted by risk slot order: read before write.
    expect(ws.presets.map((p) => p.riskLevel)).toEqual(["read", "write"]);
  });

  it("marks a fully-lapsed time-boxed mode as expiredOut with no soonest expiry", () => {
    const block = deriveOperatingMode(
      [
        preset({ risk: "read", surface: "codex", expires_at: PAST }),
        preset({ risk: "write", surface: "codex", expires_at: PAST })
      ],
      [harness({ surface: "codex", rules: { mode: "yolo", enforcement: "advisory" } })],
      { now: NOW }
    );
    const ws = block.workspace;
    if (ws.implicit) throw new Error("expected explicit mode");
    // Marker still reports yolo even though every gate row lapsed — the panel shows "reverted".
    expect(ws.mode).toBe("yolo");
    expect(ws.expiredOut).toBe(true);
    expect(ws.soonestExpiresAt).toBeNull();
    expect(ws.presets.every((p) => p.expired)).toBe(true);
  });

  it("lists seat-targeted rows separately from the broad gate and labels them by display name", () => {
    const block = deriveOperatingMode(
      [
        preset({ risk: "write", surface: "codex", expires_at: SOON }),
        preset({
          risk: "destructive",
          surface: "codex",
          decision: "never_allow",
          actor_id: "agent_codex",
          agent_identities: { display_name: "Codex" },
          metadata: { seraiMode: true, modeName: "yolo" }
        })
      ],
      [harness({ surface: "codex", rules: { mode: "yolo", enforcement: "advisory" } })],
      { now: NOW }
    );
    const ws = block.workspace;
    if (ws.implicit) throw new Error("expected explicit mode");
    // The broad gate excludes the seat row.
    expect(ws.presets.map((p) => p.riskLevel)).toEqual(["write"]);
    // The seat override is listed apart, labeled by the joined identity.
    expect(ws.seatTargeted).toHaveLength(1);
    expect(ws.seatTargeted[0]).toMatchObject({
      actorId: "agent_codex",
      actorLabel: "Codex",
      riskLevel: "destructive",
      decision: "never_allow"
    });
  });

  it("treats a null surface as covering all surfaces", () => {
    const block = deriveOperatingMode(
      [preset({ risk: "write", surface: null, expires_at: SOON })],
      [harness({ surface: "all", rules: { mode: "yolo", enforcement: "advisory" } })],
      { now: NOW }
    );
    const ws = block.workspace;
    if (ws.implicit) throw new Error("expected explicit mode");
    expect(ws.surfaceCoverage).toEqual({ allSurfaces: true, surfaces: [] });
  });

  it("falls back to the mode's built-in enforcement when the harness rule omits it", () => {
    const block = deriveOperatingMode(
      [preset({ risk: "read", surface: "cli", decision: "ask_before", metadata: { seraiMode: true, modeName: "safe" } })],
      [harness({ surface: "cli", rules: { mode: "safe" } })],
      { now: NOW }
    );
    const ws = block.workspace;
    if (ws.implicit) throw new Error("expected explicit mode");
    expect(ws.mode).toBe("safe");
    // SERAI_MODES.safe.enforcement is "binding".
    expect(ws.enforcement).toBe("binding");
  });

  it("scopes workspace vs project rows independently by trust_scope and project_id", () => {
    const block = deriveOperatingMode(
      [
        // Workspace-scoped standard-marker rows.
        preset({ trust_scope: "workspace", scope: "global", project_id: null, risk: "write", decision: "ask_before", metadata: { seraiMode: true, modeName: "standard" } }),
        // Project-scoped yolo rows for proj_x.
        preset({ trust_scope: "project", scope: "project", project_id: "proj_x", risk: "write", surface: "codex", expires_at: SOON, metadata: { seraiMode: true, modeName: "yolo" } }),
        // A sibling project's row must never leak into proj_x's derivation.
        preset({ trust_scope: "project", scope: "project", project_id: "proj_other", risk: "write", metadata: { seraiMode: true, modeName: "read-only" } })
      ],
      [
        harness({ project_id: null, scope: "global", surface: "codex", rules: { mode: "standard", enforcement: "binding" } }),
        harness({ project_id: "proj_x", scope: "project", surface: "codex", rules: { mode: "yolo", enforcement: "advisory" } })
      ],
      { projectId: "proj_x", now: NOW }
    );
    const ws = block.workspace;
    const proj = block.project;
    if (ws.implicit) throw new Error("expected explicit workspace mode");
    if (!proj || proj.implicit) throw new Error("expected explicit project mode");
    expect(ws.mode).toBe("standard");
    expect(ws.enforcement).toBe("binding");
    expect(proj.mode).toBe("yolo");
    expect(proj.enforcement).toBe("advisory");
    // The sibling project's read-only marker did not bleed into either scope.
    expect(proj.presets.every((p) => p.decision === "always_allow")).toBe(true);
  });

  it("ignores wildcard presets that are not mode markers (no seraiMode flag)", () => {
    const block = deriveOperatingMode(
      [preset({ metadata: { modeName: "yolo" } as Record<string, unknown> })],
      [],
      { now: NOW }
    );
    // Without a harness marker and with the sole preset failing the seraiMode gate, hub defaults apply.
    expect(block.workspace).toEqual({ scope: "workspace", mode: "standard", implicit: true });
  });
});

describe("mutateOperatingMode — web write path", () => {
  function depsForStore(store: ReturnType<typeof createRuntimeStore>) {
    return {
      getDb: async () => ({ kind: "demo" as const, reason: "explicit-demo" as const }),
      requireScope: async () => ({
        source: "demo" as const,
        workspaceId: "ws_demo",
        projectId: "proj_serai"
      }),
      loadStore: async () => store
    };
  }

  let original: Record<string, string | undefined> = {};

  beforeEach(() => {
    original = snapshotEnv();
    for (const key of ENV_KEYS) delete process.env[key];
    process.env.SERAI_FORCE_DEMO = "1";
    resetDbClientForTesting();
  });

  afterEach(() => {
    restoreEnv(original);
    resetDbClientForTesting();
  });

  // B-C3-WEB-MODE-GOVERNED. This test used to pin the defect: one POST changed the enforcement
  // posture with no approval, while `hub mode set` (the governed hub.set_mode tool) needs one. The
  // web now makes the same governed call, so the same flow takes a decided approval.
  type Store = ReturnType<typeof createRuntimeStore>;
  type Mutation = Parameters<typeof mutateOperatingMode>[0];

  const OWNER = "agent_codex";
  const base = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: OWNER } as const;

  function posture(store: Store) {
    const snapshot = store.snapshot();
    return JSON.stringify({ harnessProfiles: snapshot.harnessProfiles, toolTrustPresets: snapshot.toolTrustPresets });
  }

  function activeMode(store: Store, scope: "project" | "workspace" = "project") {
    return resolveActiveMode(store.snapshot(), {
      workspaceId: "ws_demo",
      projectId: scope === "project" ? "proj_serai" : undefined,
      surface: "web",
      scope
    }).mode;
  }

  async function submit(store: Store, input: Omit<Mutation, "workspaceId" | "projectId" | "actorId"> & Partial<Mutation>) {
    const result = await mutateOperatingMode({ ...base, ...input }, depsForStore(store));
    if (result.kind !== "ok") throw new Error(`expected ok result, got ${JSON.stringify(result)}`);
    return result.data;
  }

  async function requestApproval(store: Store, input: Parameters<typeof submit>[1]) {
    const pending = await submit(store, input);
    if (pending.status !== "needs_approval") throw new Error(`expected needs_approval, got ${JSON.stringify(pending)}`);
    return pending;
  }

  /** The owner's own decision on the pending approval (the single-owner consent path). */
  function approve(store: Store, approvalId: string) {
    const approval = store.snapshot().approvals.find((item) => item.id === approvalId);
    if (!approval) throw new Error(`approval ${approvalId} not found`);
    const access = resolveActorAccess(store.snapshot(), "ws_demo", OWNER);
    return store.decideApproval({
      workspaceId: "ws_demo",
      projectId: approval.projectId,
      actorId: OWNER,
      approvalId,
      decision: "approved",
      decidedBy: access.userId,
      reason: "Reviewed the requested mode change.",
      ownerOverride: true
    });
  }

  it.each([
    ["set", { action: "set", targetScope: "project", mode: "yolo" }, "hub.set_mode"],
    ["set (workspace)", { action: "set", targetScope: "workspace", mode: "yolo" }, "hub.set_mode"],
    ["clear", { action: "clear", targetScope: "project" }, "hub.clear_mode"]
  ] as const)("an owner's %s without an approval changes nothing and returns a real pending gate", async (_label, input, toolName) => {
    const store = createRuntimeStore(createDemoDataset());
    const before = posture(store);
    const modeBefore = activeMode(store, input.targetScope);

    const pending = await submit(store, input);

    expect(pending.status).toBe("needs_approval");
    if (pending.status !== "needs_approval") throw new Error("expected needs_approval");
    expect(posture(store)).toBe(before);
    expect(activeMode(store, input.targetScope)).toBe(modeBefore);
    // A real approval row for the governed tool, pending, requested by the web principal.
    const approval = store.snapshot().approvals.find((item) => item.id === pending.approvalId);
    expect(approval).toMatchObject({ status: "pending", toolName, actorId: OWNER, workspaceId: "ws_demo" });
    expect(pending.receiptId).toMatch(/[0-9a-f-]{36}/);
    expect(store.snapshot().receipts.some((receipt) => receipt.toolName === "hub.set_mode" && receipt.status === "executed")).toBe(false);
  });

  it("sets and clears a project mode once each change's approval is granted", async () => {
    const store = createRuntimeStore(createDemoDataset());

    const setRequest = { action: "set", targetScope: "project", mode: "safe" } as const;
    const setPending = await requestApproval(store, setRequest);
    expect(activeMode(store)).toBeUndefined();
    approve(store, setPending.approvalId);
    const set = await submit(store, { ...setRequest, approvalId: setPending.approvalId });
    expect(set).toMatchObject({ status: "executed", action: "set", scope: "project", mode: "safe", presetCount: 4 });
    if (set.status !== "executed") throw new Error("expected executed");
    expect(set.receiptId).toMatch(/[0-9a-f-]{36}/);
    expect(activeMode(store)).toBe("safe");

    const clearRequest = { action: "clear", targetScope: "project" } as const;
    const clearPending = await requestApproval(store, clearRequest);
    expect(activeMode(store)).toBe("safe");
    approve(store, clearPending.approvalId);
    const clear = await submit(store, { ...clearRequest, approvalId: clearPending.approvalId });
    expect(clear).toMatchObject({ status: "executed", action: "clear", scope: "project", expiredCount: 4 });
    expect(activeMode(store)).toBeUndefined();
  });

  it("executes an approved change exactly once", async () => {
    const store = createRuntimeStore(createDemoDataset());
    const request = { action: "set", targetScope: "project", mode: "safe" } as const;
    const pending = await requestApproval(store, request);
    approve(store, pending.approvalId);

    expect((await submit(store, { ...request, approvalId: pending.approvalId })).status).toBe("executed");
    const after = posture(store);
    const replay = await submit(store, { ...request, approvalId: pending.approvalId });

    expect(replay.status).not.toBe("executed");
    expect(posture(store)).toBe(after);
  });

  // c3-gov review N4. A tool that breaks while running is a `failed` router decision, not a
  // refusal. The DAO used to answer `blocked` for it, and the panel then said "Nothing has changed."
  it("reports a mode tool that breaks mid-run as failed, not blocked", async () => {
    const store = createRuntimeStore(createDemoDataset());
    const request = { action: "set", targetScope: "project", mode: "safe" } as const;
    const pending = await requestApproval(store, request);
    approve(store, pending.approvalId);
    store.applyMode = () => {
      throw new Error("mode store write interrupted");
    };

    const result = await submit(store, { ...request, approvalId: pending.approvalId });

    expect(result).toMatchObject({ status: "failed", action: "set", scope: "project", mode: "safe" });
    if (result.status !== "failed") throw new Error("expected failed");
    expect(result.reason).toEqual(expect.any(String));
    expect(result.reason.length).toBeGreaterThan(0);
    expect(store.snapshot().receipts.some((receipt) => receipt.toolName === "hub.set_mode" && receipt.status === "executed")).toBe(false);
    expect(activeMode(store)).toBeUndefined();
  });

  // w7-echo-followups. A failed decision's reason is whatever the handler threw, so it can carry
  // backend text. The browser gets fixed copy plus the receipt id; a blocked reason (policy text)
  // is still passed through.
  it("does not hand the browser the text a failing mode tool threw", async () => {
    const BACKEND_TEXT = 'relation "tool_trust_presets" does not exist at db-internal-7.example.invalid:6543';
    const store = createRuntimeStore(createDemoDataset());
    const request = { action: "set", targetScope: "project", mode: "safe" } as const;
    const pending = await requestApproval(store, request);
    approve(store, pending.approvalId);
    store.applyMode = () => {
      throw new Error(BACKEND_TEXT);
    };

    const result = await mutateOperatingMode({ ...base, ...request, approvalId: pending.approvalId }, depsForStore(store));
    const http = operatingModeHttpResponse(result);
    const wire = JSON.stringify(http.body);
    const panel = operatingModeSubmitOutcome({ ok: false }, JSON.parse(wire), { action: "set", scope: "project", modeLabel: "Safe" });

    expect(http.status).toBe(500);
    expect(http.body).toMatchObject({
      kind: "failed",
      message: "the governed mode tool did not complete.",
      data: { status: "failed", action: "set", scope: "project", mode: "safe", reason: "the governed mode tool did not complete." }
    });
    for (const text of [wire, panel.text]) {
      expect(text).not.toContain("relation");
      expect(text).not.toContain("tool_trust_presets");
      expect(text).not.toContain("db-internal-7");
    }
    expect(panel).toEqual({
      kind: "failed",
      tone: "error",
      text: "Safe mode for project failed: the governed mode tool did not complete. Re-reading the current mode; review it before retrying.",
      refresh: true
    });
    // The operator can still look the failure up: the receipt id, when the router wrote one, is kept.
    const receiptIds = new Set(store.snapshot().receipts.map((receipt) => receipt.id));
    const receiptId = (http.body as { data: { receiptId?: string } }).data.receiptId;
    if (receiptId !== undefined) expect(receiptIds.has(receiptId)).toBe(true);
    expect(activeMode(store)).toBeUndefined();
  });

  // w7-echo-followups. Anything thrown inside the write that is not one of this surface's own
  // refusals is a backend failure: 503 with fixed copy, never the thrown text and never a 400.
  describe("a backend failure inside the write is not shown to the browser", () => {
    const BACKEND_TEXT = 'relation "harness_profiles" does not exist (host db-internal-7.example.invalid)';
    const request = { action: "set", targetScope: "project", mode: "safe" } as const;
    const UNAVAILABLE = {
      kind: "error",
      message: "The mode service is temporarily unavailable. Please try again.",
      status: 503,
      errorOrigin: "backend"
    };

    function expectUnavailable(result: Awaited<ReturnType<typeof mutateOperatingMode>>) {
      expect(result).toEqual(UNAVAILABLE);
      const http = operatingModeHttpResponse(result);
      expect(http).toEqual({
        status: 503,
        body: {
          kind: "error",
          message: "The mode service is temporarily unavailable. Please try again.",
          errorOrigin: "backend"
        }
      });
      const wire = JSON.stringify(http.body);
      expect(wire).not.toContain("relation");
      expect(wire).not.toContain("harness_profiles");
      expect(wire).not.toContain("db-internal-7");
      expect(operatingModeSubmitOutcome({ ok: false }, JSON.parse(wire), { action: "set", scope: "project", modeLabel: "Safe" }))
        .toEqual({
          kind: "error",
          tone: "error",
          text: "The mode service is temporarily unavailable. Please try again.",
          refresh: false
        });
    }

    it("when the store cannot be loaded", async () => {
      const store = createRuntimeStore(createDemoDataset());
      const before = posture(store);
      const result = await mutateOperatingMode({ ...base, ...request }, {
        ...depsForStore(store),
        loadStore: async () => {
          throw new Error(BACKEND_TEXT);
        }
      });
      expectUnavailable(result);
      expect(posture(store)).toBe(before);
    });

    it("when the store breaks while the governed call is being recorded", async () => {
      const store = createRuntimeStore(createDemoDataset());
      // The approval request is the first durable write of an unapproved change; breaking it makes
      // the governed call itself throw rather than answer a decision.
      store.requestApproval = () => {
        throw new Error(BACKEND_TEXT);
      };
      const before = posture(store);
      const result = await mutateOperatingMode({ ...base, ...request }, depsForStore(store));
      expectUnavailable(result);
      expect(posture(store)).toBe(before);
      expect(activeMode(store)).toBeUndefined();
    });

    it("when a non-Error value is thrown", async () => {
      const store = createRuntimeStore(createDemoDataset());
      const result = await mutateOperatingMode({ ...base, ...request }, {
        ...depsForStore(store),
        loadStore: async () => {
          throw BACKEND_TEXT;
        }
      });
      expectUnavailable(result);
    });
  });

  // The web wall's own refusals are fixed copy with their own status; they are refusals, not
  // backend failures, so they are neither a 400 nor a 503.
  it.each([
    [401, "Authentication required."],
    [403, "This action requires a write-capable role."]
  ] as const)("answers a web-wall refusal with its own %i", async (status, message) => {
    const store = createRuntimeStore(createDemoDataset());
    const before = posture(store);
    const result = await mutateOperatingMode({ ...base, action: "set", targetScope: "project", mode: "yolo" }, {
      ...depsForStore(store),
      requireScope: async () => {
        throw new WebAuthError(status, message);
      }
    });
    expect(result).toEqual({ kind: "error", message, status, errorOrigin: "intentional" });
    expect(operatingModeHttpResponse(result)).toEqual({ status, body: { kind: "error", message, errorOrigin: "intentional" } });
    expect(posture(store)).toBe(before);
    expect(store.snapshot().approvals).toEqual(createDemoDataset().approvals);
  });

  describe("an approval cannot be stretched to a change it was not granted for", () => {
    it("an undecided approval does not execute", async () => {
      const store = createRuntimeStore(createDemoDataset());
      const request = { action: "set", targetScope: "project", mode: "yolo" } as const;
      const pending = await requestApproval(store, request);
      const before = posture(store);

      const result = await submit(store, { ...request, approvalId: pending.approvalId });

      expect(result.status).not.toBe("executed");
      expect(posture(store)).toBe(before);
    });

    it.each([
      ["a different mode", { action: "set", targetScope: "project", mode: "yolo" }],
      ["a different TTL", { action: "set", targetScope: "project", mode: "safe", ttlHours: 720 }],
      ["a different scope", { action: "set", targetScope: "workspace", mode: "safe" }],
      ["a clear instead of a set", { action: "clear", targetScope: "project" }]
    ] as const)("an approval for `safe` on the project does not cover %s", async (_label, other) => {
      const store = createRuntimeStore(createDemoDataset());
      const granted = { action: "set", targetScope: "project", mode: "safe" } as const;
      const pending = await requestApproval(store, granted);
      approve(store, pending.approvalId);
      const before = posture(store);

      const result = await submit(store, { ...other, approvalId: pending.approvalId });

      expect(result.status).not.toBe("executed");
      expect(posture(store)).toBe(before);
      expect(activeMode(store)).toBeUndefined();
      expect(activeMode(store, "workspace")).toBeUndefined();
    });

    it("an approval granted in this project does not cover another project", async () => {
      const store = createRuntimeStore(createDemoDataset());
      const request = { action: "set", targetScope: "project", mode: "safe" } as const;
      const pending = await requestApproval(store, request);
      approve(store, pending.approvalId);
      const before = posture(store);
      const otherProjectDeps = {
        ...depsForStore(store),
        requireScope: async () => ({ source: "demo" as const, workspaceId: "ws_demo", projectId: "proj_avenoxos" })
      };

      const result = await mutateOperatingMode(
        { ...base, projectId: "proj_avenoxos", ...request, approvalId: pending.approvalId },
        otherProjectDeps
      );

      expect(result.kind === "ok" && result.data.status === "executed").toBe(false);
      expect(posture(store)).toBe(before);
      expect(store.snapshot().approvals.find((item) => item.id === pending.approvalId)?.consumedAt).toBeUndefined();
    });

    it("an approval that has expired does not execute", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date("2026-07-03T12:00:00.000Z"));
        const store = createRuntimeStore(createDemoDataset());
        const request = { action: "set", targetScope: "project", mode: "yolo" } as const;
        const pending = await requestApproval(store, request);
        approve(store, pending.approvalId);
        const before = posture(store);

        vi.setSystemTime(new Date("2027-01-01T00:00:00.000Z"));
        const result = await submit(store, { ...request, approvalId: pending.approvalId });

        expect(result.status).not.toBe("executed");
        expect(posture(store)).toBe(before);
        expect(activeMode(store)).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it("a rejected approval does not execute", async () => {
      const store = createRuntimeStore(createDemoDataset());
      const request = { action: "set", targetScope: "project", mode: "yolo" } as const;
      const pending = await requestApproval(store, request);
      const approval = store.snapshot().approvals.find((item) => item.id === pending.approvalId)!;
      store.decideApproval({
        workspaceId: "ws_demo",
        projectId: approval.projectId,
        actorId: OWNER,
        approvalId: pending.approvalId,
        decision: "rejected",
        decidedBy: resolveActorAccess(store.snapshot(), "ws_demo", OWNER).userId,
        reason: "Not now.",
        ownerOverride: true
      });
      const before = posture(store);

      const result = await submit(store, { ...request, approvalId: pending.approvalId });

      expect(result.status).not.toBe("executed");
      expect(posture(store)).toBe(before);
    });

    it("an approval id that does not exist does not execute", async () => {
      const store = createRuntimeStore(createDemoDataset());
      const before = posture(store);

      const result = await mutateOperatingMode(
        { ...base, action: "set", targetScope: "project", mode: "yolo", approvalId: "approval_that_was_never_requested" },
        depsForStore(store)
      );

      expect(result.kind === "ok" && result.data.status === "executed").toBe(false);
      expect(posture(store)).toBe(before);
    });
  });

  describe("callers main refuses stay refused, with nothing requested or written", () => {
    const EDITOR = "agent_mode_editor";
    const SEATLESS = "agent_mode_seatless";

    function storeWithSeats() {
      const dataset = createDemoDataset();
      const template = dataset.actors.find((actor) => actor.id === OWNER)!;
      const editorMember = dataset.members.find((item) => item.workspaceId === "ws_demo" && item.role === "editor" && item.status === "active");
      if (!editorMember?.userId) throw new Error("fixture needs an active editor member");
      dataset.actors.push(
        { ...structuredClone(template), id: EDITOR, ownerId: editorMember.userId, label: EDITOR, displayName: EDITOR },
        { ...structuredClone(template), id: SEATLESS, ownerId: "user_without_a_seat", label: SEATLESS, displayName: SEATLESS }
      );
      return createRuntimeStore(dataset);
    }

    function ledgers(store: Store) {
      const snapshot = store.snapshot();
      return { posture: posture(store), approvals: snapshot.approvals.length, receipts: snapshot.receipts.length };
    }

    it.each([
      ["a viewer", "agent_readonly", "viewer"],
      ["an editor", EDITOR, "editor"],
      ["a seatless actor", SEATLESS, "no active role"]
    // c3-gov review N3 / w7-echo-followups. The floor is a refusal, so it is a typed 403 (it used
    // to be a generic 400), and its copy names the required seat without repeating the caller's role.
    ] as const)("%s cannot set or clear a mode", async (_label, actorId, role) => {
      const store = storeWithSeats();
      const before = ledgers(store);

      for (const change of [
        { action: "set", targetScope: "project", mode: "yolo" },
        { action: "set", targetScope: "workspace", mode: "read-only" },
        { action: "clear", targetScope: "project" }
      ] as const) {
        const result = await mutateOperatingMode({ ...base, actorId, ...change }, depsForStore(store));
        expect(result).toEqual({
          kind: "error",
          message: "Operating-mode changes require an owner or admin seat.",
          status: 403,
          errorOrigin: "intentional",
          code: "mode_change_requires_owner_or_admin"
        });
        expect(JSON.stringify(result)).not.toContain(`got ${role}`);
        expect(operatingModeHttpResponse(result)).toEqual({
          status: 403,
          body: {
            kind: "error",
            message: "Operating-mode changes require an owner or admin seat.",
            errorOrigin: "intentional",
            code: "mode_change_requires_owner_or_admin"
          }
        });
      }

      // No pending approval to social-engineer, no receipt, no posture change.
      expect(ledgers(store)).toEqual(before);
    });

    it.each([
      ["a viewer", "agent_readonly"],
      ["an editor", EDITOR],
      ["a seatless actor", SEATLESS]
    ] as const)("%s cannot ride an owner's granted approval", async (_label, actorId) => {
      const store = storeWithSeats();
      const request = { action: "set", targetScope: "project", mode: "yolo" } as const;
      const pending = await requestApproval(store, request);
      approve(store, pending.approvalId);
      const before = ledgers(store);

      const result = await mutateOperatingMode(
        { ...base, actorId, ...request, approvalId: pending.approvalId },
        depsForStore(store)
      );

      expect(result.kind).toBe("error");
      expect(operatingModeHttpResponse(result).status).toBe(403);
      expect(ledgers(store)).toEqual(before);
      expect(activeMode(store)).toBeUndefined();
      // The approval is still the owner's to use.
      expect((await submit(store, { ...request, approvalId: pending.approvalId })).status).toBe("executed");
    });
  });

  it("rejects project mode mutations without a project scope before writing", async () => {
    const result = await mutateOperatingMode({
      workspaceId: "ws_demo",
      action: "set",
      targetScope: "project",
      mode: "safe"
    }, depsForStore(createRuntimeStore(createDemoDataset())));
    expect(result).toEqual({ kind: "error", message: "Project operating mode changes require a project scope." });
    // Validation refusals keep their own text and their 400.
    expect(operatingModeHttpResponse(result)).toEqual({
      status: 400,
      body: { kind: "error", message: "Project operating mode changes require a project scope." }
    });
  });

  it.each([
    [{ action: "set", targetScope: "project", mode: "turbo" }, "Unknown mode \"turbo\"."],
    [{ action: "set", targetScope: "project", mode: "safe", ttlHours: 0 }, "ttlHours must be a positive number."]
  ] as const)("keeps validation refusal %# a 400 with its own text", async (change, message) => {
    const result = await mutateOperatingMode({ ...base, ...change }, depsForStore(createRuntimeStore(createDemoDataset())));
    expect(result).toEqual({ kind: "error", message });
    expect(operatingModeHttpResponse(result)).toEqual({ status: 400, body: { kind: "error", message } });
  });

  // w8-web-mode-log. The browser is told nothing about a backend failure (w7), so the server log
  // is the only place an operator can look one up. Exactly the two silent failures log, in the
  // skills DAO's shape, through core's diagnostics redaction; refusals and decisions do not.
  describe("server-side log for what the browser is not told", () => {
    const BACKEND_TEXT = 'relation "harness_profiles" does not exist (host db-internal-7.example.invalid)';
    const UNAVAILABLE_WIRE =
      '{"kind":"error","message":"The mode service is temporarily unavailable. Please try again.","errorOrigin":"backend"}';
    const setSafe = { action: "set", targetScope: "project", mode: "safe" } as const;
    let errorSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    });

    afterEach(() => {
      errorSpy.mockRestore();
    });

    function wire(result: Awaited<ReturnType<typeof mutateOperatingMode>>) {
      const http = operatingModeHttpResponse(result);
      return { status: http.status, body: JSON.stringify(http.body) };
    }

    /** The demo workspace with one active authored policy bundle holding a single rule. */
    let authoredBundleSeq = 0;
    function storeWithAuthoredRule(cedarPolicy: string) {
      // A bundle key of its own per store: core memoizes authored verdicts by bundle identity.
      authoredBundleSeq += 1;
      const dataset = createDemoDataset();
      dataset.policyBundles.push(authoredBundleRecord({
        id: "policy_bundle_w8",
        workspaceId: "ws_demo",
        bundleKey: `w8-mode-log-${authoredBundleSeq}`
      }));
      dataset.policyRules.push(authoredRuleRecord({
        id: "policy_rule_w8",
        workspaceId: "ws_demo",
        bundleId: "policy_bundle_w8",
        ruleKey: "w8-mode-log-rule",
        effect: "forbid",
        cedarPolicy
      }));
      return createRuntimeStore(dataset);
    }

    class RelationMissingError extends Error {
      constructor(message: string) {
        super(message);
        this.name = "PostgrestError";
      }
    }

    it.each([
      ["set", setSafe, "[operating-mode.set] backend failure"],
      ["clear", { action: "clear", targetScope: "project" }, "[operating-mode.clear] backend failure"]
    ] as const)("logs a store that throws inside a %s once, with the tag and the error name", async (_label, change, tag) => {
      const store = createRuntimeStore(createDemoDataset());
      const result = await mutateOperatingMode({ ...base, ...change }, {
        ...depsForStore(store),
        loadStore: async () => {
          throw new RelationMissingError(BACKEND_TEXT);
        }
      });

      expect(wire(result)).toEqual({ status: 503, body: UNAVAILABLE_WIRE });
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(tag, { name: "PostgrestError", message: BACKEND_TEXT });
    });

    it("logs a failure thrown while the governed call is being recorded", async () => {
      const store = createRuntimeStore(createDemoDataset());
      store.requestApproval = () => {
        throw new Error(BACKEND_TEXT);
      };
      const result = await mutateOperatingMode({ ...base, ...setSafe }, depsForStore(store));

      expect(wire(result)).toEqual({ status: 503, body: UNAVAILABLE_WIRE });
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith("[operating-mode.set] backend failure", { name: "Error", message: BACKEND_TEXT });
    });

    it("logs the type of a thrown non-Error value", async () => {
      const store = createRuntimeStore(createDemoDataset());
      const result = await mutateOperatingMode({ ...base, ...setSafe }, {
        ...depsForStore(store),
        loadStore: async () => {
          throw BACKEND_TEXT;
        }
      });

      expect(wire(result)).toEqual({ status: 503, body: UNAVAILABLE_WIRE });
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith("[operating-mode.set] backend failure", { name: "string", message: BACKEND_TEXT });
    });

    it("logs a failed decision once with its receipt id and the router's reason", async () => {
      const store = createRuntimeStore(createDemoDataset());
      const pending = await requestApproval(store, setSafe);
      approve(store, pending.approvalId);
      store.applyMode = () => {
        throw new Error(BACKEND_TEXT);
      };
      errorSpy.mockClear();

      const result = await mutateOperatingMode({ ...base, ...setSafe, approvalId: pending.approvalId }, depsForStore(store));

      if (result.kind !== "ok" || result.data.status !== "failed") throw new Error(`expected failed, got ${JSON.stringify(result)}`);
      const receiptId = result.data.receiptId;
      expect(receiptId).toMatch(/[0-9a-f-]{36}/);
      expect(store.snapshot().receipts.some((receipt) => receipt.id === receiptId)).toBe(true);
      // A failed execution is a server error with fixed copy plus the receipt id, none of the thrown text.
      expect(wire(result)).toEqual({
        status: 500,
        body: JSON.stringify({
          kind: "failed",
          message: "the governed mode tool did not complete.",
          data: {
            action: "set",
            scope: "project",
            mode: "safe",
            status: "failed",
            reason: "the governed mode tool did not complete.",
            receiptId
          }
        })
      });
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith("[operating-mode.set] failed decision", { receiptId, reason: BACKEND_TEXT });
    });

    describe("what the log line may carry", () => {
      const FAKE_TOKEN = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");

      function logged(): string {
        return JSON.stringify(errorSpy.mock.calls);
      }

      it("redacts a secret-shaped token in a thrown message", async () => {
        const store = createRuntimeStore(createDemoDataset());
        const result = await mutateOperatingMode({ ...base, ...setSafe, approvalId: "approval_typed_by_the_caller" }, {
          ...depsForStore(store),
          loadStore: async () => {
            throw new RelationMissingError(`connection refused for key ${FAKE_TOKEN} at db-internal-7.example.invalid`);
          }
        });

        expect(wire(result)).toEqual({ status: 503, body: UNAVAILABLE_WIRE });
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(logged()).not.toContain(FAKE_TOKEN);
        expect(logged()).not.toContain("FAKE_TEST_TOKEN");
        // Still a usable line: the tag and the error class survive redaction.
        expect(errorSpy.mock.calls[0]?.[0]).toBe("[operating-mode.set] backend failure");
        expect(errorSpy.mock.calls[0]?.[1]).toMatchObject({ name: "PostgrestError", message: expect.any(String) });
        // Only the tag, the name and the message: no request body, actor or approval id.
        expect(Object.keys(errorSpy.mock.calls[0]?.[1] as object).sort()).toEqual(["message", "name"]);
        expect(logged()).not.toContain("approval_typed_by_the_caller");
        expect(logged()).not.toContain(OWNER);
      });

      it("redacts a secret-shaped token in a failed decision's reason", async () => {
        const store = createRuntimeStore(createDemoDataset());
        const pending = await requestApproval(store, setSafe);
        approve(store, pending.approvalId);
        store.applyMode = () => {
          throw new Error(`upstream rejected bearer ${FAKE_TOKEN}`);
        };
        errorSpy.mockClear();

        const result = await mutateOperatingMode({ ...base, ...setSafe, approvalId: pending.approvalId }, depsForStore(store));

        expect(result.kind === "ok" && result.data.status).toBe("failed");
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(logged()).not.toContain(FAKE_TOKEN);
        expect(logged()).not.toContain("FAKE_TEST_TOKEN");
        expect(logged()).not.toContain(pending.approvalId);
        expect(Object.keys(errorSpy.mock.calls[0]?.[1] as object).sort()).toEqual(["reason", "receiptId"]);
      });

      it("bounds the logged message", async () => {
        const store = createRuntimeStore(createDemoDataset());
        await mutateOperatingMode({ ...base, ...setSafe }, {
          ...depsForStore(store),
          loadStore: async () => {
            throw new Error("row dump ".repeat(2_000));
          }
        });

        expect(errorSpy).toHaveBeenCalledTimes(1);
        const message = (errorSpy.mock.calls[0]?.[1] as { message: string }).message;
        expect(message.length).toBeGreaterThan(0);
        expect(message.length).toBeLessThan(1_000);
      });
    });

    describe("refusals and decisions are not failures and log nothing", () => {
      it("a validation refusal", async () => {
        const store = createRuntimeStore(createDemoDataset());
        const result = await mutateOperatingMode({ ...base, action: "set", targetScope: "project", mode: "turbo" }, depsForStore(store));
        expect(wire(result)).toEqual({ status: 400, body: '{"kind":"error","message":"Unknown mode \\"turbo\\"."}' });
        expect(errorSpy).not.toHaveBeenCalled();
      });

      it("the owner/admin floor", async () => {
        const store = createRuntimeStore(createDemoDataset());
        const result = await mutateOperatingMode({ ...base, actorId: "agent_readonly", ...setSafe }, depsForStore(store));
        expect(wire(result)).toEqual({
          status: 403,
          body: '{"kind":"error","message":"Operating-mode changes require an owner or admin seat.","errorOrigin":"intentional","code":"mode_change_requires_owner_or_admin"}'
        });
        expect(errorSpy).not.toHaveBeenCalled();
      });

      // Route follow-up: every WebAuthError the write can raise is mapped here, wherever in the
      // wall it was thrown, so the DAO never rejects with one and the route needs no branch for it.
      it.each([
        ["the db client", "getDb"],
        ["the scope resolver", "requireScope"],
        ["the store loader", "loadStore"]
      ] as const)("a web-wall refusal raised by %s", async (_label, seam) => {
        class SubclassedWallError extends WebAuthError {}
        const store = createRuntimeStore(createDemoDataset());
        for (const error of [new WebAuthError(401, "Authentication required."), new SubclassedWallError(403, "This action requires a write-capable role.")]) {
          const result = await mutateOperatingMode({ ...base, ...setSafe }, {
            ...depsForStore(store),
            [seam]: async () => {
              throw error;
            }
          });
          expect(wire(result)).toEqual({
            status: error.status,
            body: JSON.stringify({ kind: "error", message: error.message, errorOrigin: "intentional" })
          });
        }
        expect(errorSpy).not.toHaveBeenCalled();
      });

      it("a web-wall refusal raised inside the governed call", async () => {
        const store = createRuntimeStore(createDemoDataset());
        store.requestApproval = () => {
          throw new WebAuthError(403, "This action requires a write-capable role.");
        };
        const result = await mutateOperatingMode({ ...base, ...setSafe }, depsForStore(store));
        expect(wire(result)).toEqual({
          status: 403,
          body: '{"kind":"error","message":"This action requires a write-capable role.","errorOrigin":"intentional"}'
        });
        expect(errorSpy).not.toHaveBeenCalled();
      });

      it("needs_approval, executed and a policy block", async () => {
        const store = createRuntimeStore(createDemoDataset());
        const pending = await mutateOperatingMode({ ...base, ...setSafe }, depsForStore(store));
        if (pending.kind !== "ok" || pending.data.status !== "needs_approval") throw new Error("expected needs_approval");
        expect(wire(pending).status).toBe(202);
        approve(store, pending.data.approvalId);

        const executed = await mutateOperatingMode({ ...base, ...setSafe, approvalId: pending.data.approvalId }, depsForStore(store));
        expect(executed.kind === "ok" && executed.data.status).toBe("executed");
        expect(wire(executed).status).toBe(200);

        const blocked = await mutateOperatingMode({ ...base, ...setSafe }, depsForStore(storeWithAuthoredRule("forbid(principal, action, resource);")));
        expect(blocked.kind === "ok" && blocked.data.status).toBe("blocked");
        expect(wire(blocked).status).toBe(403);
        expect(errorSpy).not.toHaveBeenCalled();
      });
    });

    // w8-web-mode-log item 2. `needs_approval` and `blocked` reasons are the router's text. Every
    // branch that can answer for the mode tools is fixed, hub-authored copy except one: a policy
    // engine that throws fails closed to `blocked` and appends what it threw.
    describe("blocked and needs_approval reasons", () => {
      it("does not withhold an ordinary policy reason merely because its text resembles an engine failure", () => {
        const reason = "Policy engine evaluation failed; failing closed to block: authored policy copy";
        expect(browserSafeBlockedReason("set", reason, "receipt_prefix_only")).toBe(reason);
        expect(errorSpy).not.toHaveBeenCalled();
      });

      it("passes the gate's and the policy's own reasons through unchanged", async () => {
        const store = createRuntimeStore(createDemoDataset());
        const pending = await submit(store, setSafe);
        expect(pending).toMatchObject({ status: "needs_approval", reason: "Approval id is required for this gated tool." });

        // An approval that cannot be used is answered with why, and a fresh pending request.
        const unusable = await submit(store, { ...setSafe, approvalId: "approval_that_was_never_requested" });
        expect(unusable).toMatchObject({ status: "needs_approval", reason: "Unknown approval id: approval_that_was_never_requested" });

        const blocked = await submit(storeWithAuthoredRule("forbid(principal, action, resource);"), setSafe);
        expect(blocked).toMatchObject({
          status: "blocked",
          reason: "action.execute is allowed, but action.execute_without_approval is denied. An authored policy rule additionally denies this action."
        });
        expect(errorSpy).not.toHaveBeenCalled();
      });

      it.each([
        ["set", setSafe],
        ["clear", { action: "clear", targetScope: "project" }]
      ] as const)("replaces what a throwing policy engine said with fixed copy on a %s, and logs it", async (action, change) => {
        // A stored authored rule that no longer parses makes the engine throw during evaluation.
        const store = storeWithAuthoredRule("permit(principal, action, resource) when { context.broken == ");
        const before = posture(store);

        const result = await mutateOperatingMode({ ...base, ...change }, depsForStore(store));

        if (result.kind !== "ok" || result.data.status !== "blocked") throw new Error(`expected blocked, got ${JSON.stringify(result)}`);
        const receiptId = result.data.receiptId;
        expect(result.data.reason).toBe("Policy engine evaluation failed; failing closed to block.");
        const http = wire(result);
        expect(http.status).toBe(403);
        expect(http.body).not.toContain("Cedar");
        expect(http.body).not.toContain("parse");
        expect(http.body).not.toContain("unexpected end of input");
        expect(JSON.parse(http.body)).toMatchObject({
          kind: "blocked",
          message: "Policy engine evaluation failed; failing closed to block.",
          data: { status: "blocked", reason: "Policy engine evaluation failed; failing closed to block.", receiptId }
        });
        expect(posture(store)).toBe(before);

        expect(errorSpy).toHaveBeenCalledTimes(1);
        const [tag, detail] = errorSpy.mock.calls[0] as [string, { decision: string; receiptId?: string; reason: string }];
        expect(tag).toBe(`[operating-mode.${action}] decision reason withheld`);
        expect(Object.keys(detail).sort()).toEqual(["decision", "reason", "receiptId"]);
        expect(detail).toMatchObject({ decision: "blocked", receiptId });
        expect(detail.reason).toMatch(/^Policy engine evaluation failed; failing closed to block: .*Cedar/);
      });
    });
  });
});
