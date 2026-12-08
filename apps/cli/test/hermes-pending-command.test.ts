import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  approveSkillCandidate,
  createDemoDataset,
  createRuntimeStore,
  hydrationSectionsForCliCommand,
  JsonlHubStore
} from "@serai/core";
import { afterEach, describe, expect, it } from "vitest";

import { commandHelpDetails, commands } from "../src/cli-help.js";
import { isMutationCommand, mutationBackendProblem, mutationCommandFor } from "../src/cli-problem.js";
import { handleHermesPendingCommand } from "../src/handlers/hermes-pending.js";
import {
  hermesSkillPendingRoot,
  ingestHermesSkillPendingOnStore,
  planHermesSkillPendingOutboxOnStore,
  recoverHermesSkillPendingOutboxOnStore
} from "../src/hermes-skill-loop.js";
import { cliNodeArgs } from "./cli-launch.js";

const roots: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "serai-hermes-pending-command-"));
  roots.push(root);
  return root;
}

function createRecord(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    subsystem: "skills",
    action: "create",
    origin: "background_review",
    payload: {
      action: "create",
      name: `hermes-command-${id}`,
      content: `---\nname: hermes-command-${id}\ndescription: Hermes command fixture\n---\n\n# Ready ${id}\n`
    },
    ...overrides
  };
}

function writePending(home: string, id: string, record: Record<string, unknown> | string): string {
  const root = hermesSkillPendingRoot(home);
  mkdirSync(root, { recursive: true });
  const path = join(root, `${id}.json`);
  writeFileSync(path, typeof record === "string" ? record : JSON.stringify(record), "utf8");
  return path;
}

function fileSnapshot(root: string): Record<string, string> {
  return Object.fromEntries(readdirSync(root).map((name) => [name, readFileSync(join(root, name), "utf8")]));
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Hermes pending recovery plan", () => {
  it("reports complete bounded diagnostics without mutating the store or pending files", () => {
    const home = makeRoot();
    const readyPath = writePending(home, "a1b2c3d4", createRecord("a1b2c3d4"));
    writePending(home, "b1b2c3d4", createRecord("b1b2c3d4", {
      action: "write_file",
      payload: {
        action: "write_file",
        name: "hermes-command-support",
        file_path: "references/example.md",
        file_content: "support body"
      }
    }));
    writePending(home, "c1b2c3d4", createRecord("c1b2c3d4", {
      action: "patch",
      payload: {
        action: "patch",
        name: "no-canonical-match",
        old_string: "before",
        new_string: "after"
      }
    }));
    writePending(home, "d1b2c3d4", "{malformed");
    writePending(home, "e1b2c3d4", createRecord("e1b2c3d4", {
      action: "patch",
      payload: {
        action: "patch",
        name: "no-canonical-support-match",
        file_path: "references/support.md",
        old_string: "before",
        new_string: "after"
      }
    }));
    writeFileSync(join(hermesSkillPendingRoot(home), "README.txt"), "operator note", "utf8");
    const oldest = new Date("2026-07-20T00:00:00.000Z");
    utimesSync(readyPath, oldest, oldest);
    const store = createRuntimeStore(createDemoDataset());
    const storeBefore = structuredClone(store.snapshot());
    const filesBefore = fileSnapshot(hermesSkillPendingRoot(home));

    const plan = planHermesSkillPendingOutboxOnStore(store, {
      homeDir: home,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now: "2026-08-31T00:00:00.000Z"
    });

    expect(plan).toMatchObject({
      readOnly: true,
      drainable: 5,
      nondrainable: 1,
      scanned: 5,
      remaining: 0,
      truncated: false,
      valid: 4,
      malformed: 1,
      missingCreatedAt: 4,
      verdicts: {
        ready: 1,
        deferred: 2,
        conflict: 1,
        malformed: 1,
        "already-governed": 0,
        "cross-scope": 0
      },
      oldest: { timestamp: oldest.toISOString(), ageDays: 42, source: "mtime" }
    });
    expect(plan.actions).toMatchObject({ create: 1, patch: 2, write_file: 1 });
    expect(JSON.stringify(plan)).not.toContain("support body");
    expect(store.snapshot()).toEqual(storeBefore);
    expect(fileSnapshot(hermesSkillPendingRoot(home))).toEqual(filesBefore);
  });

  it("reports total and remaining depth when the drainer bound is exceeded", () => {
    const home = makeRoot();
    for (let index = 0; index < 101; index += 1) {
      const id = index.toString(16).padStart(8, "0");
      writePending(home, id, createRecord(id, {
        action: "write_file",
        payload: { action: "write_file", name: `support-${id}`, file_path: "references/a.md", file_content: "x" }
      }));
    }
    const plan = planHermesSkillPendingOutboxOnStore(createRuntimeStore(createDemoDataset()), {
      homeDir: home,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    });

    expect(plan).toMatchObject({ drainable: 101, scanned: 100, remaining: 1, truncated: true });
    expect(plan.verdicts.deferred).toBe(100);
  });

  it("fails a changed-since-plan record closed and retains it for retry", () => {
    const home = makeRoot();
    const id = "a1b2c3d4";
    const path = writePending(home, id, createRecord(id));
    const store = createRuntimeStore(createDemoDataset());
    const plan = planHermesSkillPendingOutboxOnStore(store, {
      homeDir: home,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    });
    const ready = plan.items.find((item) => item.verdict === "ready");
    if (!ready?.pendingFingerprint) throw new Error("expected a ready recovery plan entry");
    writeFileSync(path, JSON.stringify(createRecord(id, {
      payload: {
        action: "create",
        name: `hermes-command-${id}`,
        content: `---\nname: hermes-command-${id}\ndescription: Changed fixture\n---\n\n# Changed\n`
      }
    })), "utf8");

    const result = recoverHermesSkillPendingOutboxOnStore(store, {
      homeDir: home,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      plannedEntries: [{ pendingId: id, pendingFingerprint: ready.pendingFingerprint }],
      quarantineMalformed: false,
      recoverySource: "operator-command"
    });

    expect(result).toMatchObject({ recovered: 0, failed: 1, quarantined: 0, retainedForRetry: 1 });
    expect(existsSync(path)).toBe(true);
    expect(store.snapshot().skills.some((skill) => skill.name === `hermes-command-${id}`)).toBe(false);
    expect(store.snapshot().receipts).toContainEqual(expect.objectContaining({
      toolName: "hub_hermes_skill_pending_ingest",
      status: "failed",
      metadata: expect.objectContaining({ recovery: "operator-command", ingestError: expect.stringMatching(/changed since/i) })
    }));
  });
});

describe("hermes-pending command", () => {
  it("routes the public CLI command to a read-only fixture-home inspection", () => {
    const home = makeRoot();
    const id = "a1b2c3d4";
    const pendingPath = writePending(home, id, createRecord(id));
    const storePath = join(home, "store.jsonl");
    const cliRoot = process.cwd();
    const result = spawnSync(process.execPath, cliNodeArgs([
      "hermes-pending",
      "--json",
      "--workspace", "ws_demo",
      "--project", "proj_serai",
      "--actor", "agent_codex",
      "--homeDir", home
    ], [
      "--import", pathToFileURL(join(cliRoot, "node_modules", "tsx", "dist", "loader.mjs")).href,
      join(cliRoot, "src", "index.ts")
    ]), {
      cwd: cliRoot,
      encoding: "utf8",
      timeout: 25_000,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        ...process.env,
        HOME: home,
        NO_COLOR: "1",
        FORCE_COLOR: "",
        SERAI_RUNTIME_MODE: "demo",
        SERAI_STORE_PATH: storePath,
        SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO: "1",
        SERAI_CONTEXT_CACHE_PATH: "off",
        SERAI_REQUIRE_HUB_TOKEN: "",
        SERAI_AUTH_MODE: "",
        SERAI_INVOKING_SURFACE: "",
        SERAI_RUNTIME_MEDIUM: "",
        SERAI_SURFACE_SOURCE: "",
        SERAI_WORKSPACE_ID: "",
        SERAI_PROJECT_ID: "",
        SERAI_ACTOR_ID: "",
        SERAI_SESSION_ID: ""
      }
    });

    expect(result.status, result.stderr || result.stdout).toBe(0);
    const payload = JSON.parse(result.stdout) as {
      command?: string;
      mode?: string;
      readOnly?: boolean;
      outbox?: { drainable?: number; verdicts?: { ready?: number } };
    };
    expect(payload).toMatchObject({
      command: "hermes-pending",
      mode: "inspect",
      readOnly: true,
      outbox: { drainable: 1, verdicts: { ready: 1 } }
    });
    expect(existsSync(pendingPath)).toBe(true);
    expect(new JsonlHubStore(createDemoDataset(), storePath).snapshot().receipts.some((receipt) =>
      receipt.toolName === "hub_hermes_skill_pending_ingest"
    )).toBe(false);
  });

  it("defaults to read-only inspection and requires explicit confirmation for apply", async () => {
    const home = makeRoot();
    const projectRoot = makeRoot();
    const id = "a1b2c3d4";
    const path = writePending(home, id, createRecord(id));
    const store = createRuntimeStore(createDemoDataset());
    const before = structuredClone(store.snapshot());

    const inspected = await handleHermesPendingCommand({
      flags: { homeDir: home, limit: 16 },
      runtimeStore: store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      projectRoot
    });

    expect(inspected).toMatchObject({
      command: "hermes-pending",
      mode: "inspect",
      readOnly: true,
      recovery: {
        ready: 1,
        limit: 16,
        planHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        requires: ["--apply", "--yes", "--planHash"]
      }
    });
    expect(inspected.humanLines).toEqual(expect.arrayContaining([
      expect.stringMatching(/INSPECT \(read-only\)/),
      expect.stringMatching(/no files, receipts, candidates, events, or pending records were changed/i)
    ]));
    expect(store.snapshot()).toEqual(before);
    expect(existsSync(path)).toBe(true);

    await expect(handleHermesPendingCommand({
      flags: { homeDir: home, apply: true },
      runtimeStore: store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      projectRoot,
      flushRuntimeStore: async () => undefined
    })).rejects.toThrow(/requires --yes/i);
    expect(store.snapshot()).toEqual(before);
    expect(existsSync(path)).toBe(true);

    await expect(handleHermesPendingCommand({
      flags: { homeDir: home, apply: true, yes: true },
      runtimeStore: store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      projectRoot,
      flushRuntimeStore: async () => undefined
    })).rejects.toThrow(/requires the --planHash/i);
    expect(store.snapshot()).toEqual(before);
    expect(existsSync(path)).toBe(true);
  });

  it("flushes durable ingest and transition intent before a fixture-home native effect", async () => {
    const home = makeRoot();
    const projectRoot = makeRoot();
    const id = "a1b2c3d4";
    const pendingPath = writePending(home, id, createRecord(id));
    const deferredId = "b1b2c3d4";
    const deferredPath = writePending(home, deferredId, createRecord(deferredId, {
      action: "write_file",
      payload: { action: "write_file", name: "support", file_path: "references/a.md", file_content: "x" }
    }));
    const store = createRuntimeStore(createDemoDataset());
    const ingested = ingestHermesSkillPendingOnStore(store, {
      homeDir: home,
      pendingId: id,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    });
    if (ingested.kind !== "candidate") throw new Error("expected candidate ingest");
    const candidate = store.snapshot().skills.find((skill) => skill.id === ingested.skillId);
    if (!candidate) throw new Error("expected candidate");
    store.appendSkillCandidate(approveSkillCandidate(candidate, { now: "2026-08-31T00:00:00.000Z" }).updated);
    let flushes = 0;

    const inspected = await handleHermesPendingCommand({
      flags: { homeDir: home, limit: 16 },
      runtimeStore: store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      projectRoot
    });
    const planHash = (inspected.recovery as { planHash?: unknown }).planHash;
    if (typeof planHash !== "string") throw new Error("expected frozen Hermes apply plan hash");

    const applied = await handleHermesPendingCommand({
      flags: { homeDir: home, apply: true, yes: true, limit: 16, planHash },
      runtimeStore: store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      projectRoot,
      flushRuntimeStore: async () => { flushes += 1; },
      executeTransition: async (transition) => {
        expect(flushes).toBeGreaterThanOrEqual(2);
        expect(store.snapshot().receipts).toContainEqual(expect.objectContaining({
          toolName: "hub_hermes_skill_pending_transition",
          status: "planned",
          metadata: expect.objectContaining({ pendingFingerprint: transition.pendingFingerprint })
        }));
        rmSync(pendingPath, { force: true });
        return {
          success: true,
          pendingFound: true,
          pendingRemoved: true,
          observedContentHash: transition.expectedContentHash
        };
      }
    });

    expect(applied).toMatchObject({
      mode: "apply",
      reconciliation: { applied: 1, rejected: 0, failed: 0 },
      after: { drainable: 1, verdicts: { deferred: 1 } }
    });
    expect(flushes).toBeGreaterThanOrEqual(3);
    expect(existsSync(pendingPath)).toBe(false);
    expect(existsSync(deferredPath)).toBe(true);
    expect(store.snapshot().receipts).toContainEqual(expect.objectContaining({
      toolName: "hub_hermes_skill_pending_transition_final",
      status: "executed"
    }));
  });

  it("refuses a stale inspected plan before any recovery mutation", async () => {
    const home = makeRoot();
    const projectRoot = makeRoot();
    const originalId = "b1b2c3d4";
    const originalPath = writePending(home, originalId, createRecord(originalId));
    const store = createRuntimeStore(createDemoDataset());

    const inspected = await handleHermesPendingCommand({
      flags: { homeDir: home, limit: 1 },
      runtimeStore: store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      projectRoot
    });
    const planHash = (inspected.recovery as { planHash?: unknown }).planHash;
    if (typeof planHash !== "string") throw new Error("expected frozen Hermes apply plan hash");

    const insertedId = "a1b2c3d4";
    const insertedPath = writePending(home, insertedId, createRecord(insertedId));
    const storeBeforeApply = structuredClone(store.snapshot());
    const filesBeforeApply = fileSnapshot(hermesSkillPendingRoot(home));
    let flushes = 0;

    await expect(handleHermesPendingCommand({
      flags: { homeDir: home, apply: true, yes: true, limit: 1, planHash },
      runtimeStore: store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      projectRoot,
      flushRuntimeStore: async () => { flushes += 1; }
    })).rejects.toThrow(/plan hash mismatch/i);

    expect(flushes).toBe(0);
    expect(store.snapshot()).toEqual(storeBeforeApply);
    expect(fileSnapshot(hermesSkillPendingRoot(home))).toEqual(filesBeforeApply);
    expect(existsSync(originalPath)).toBe(true);
    expect(existsSync(insertedPath)).toBe(true);
  });

  it("registers help, bounded hydration, and mutation tracking for the two durable passes only", () => {
    expect(commands).toContain("hermes-pending");
    expect(commandHelpDetails["hermes-pending"]?.examples).toContain(
      "hub hermes-pending --apply --yes --limit 16 --planHash <sha256> --json"
    );
    expect(hydrationSectionsForCliCommand("hermes-pending")).toEqual(["kernel", "skills", "skillUsage", "receipts"]);
    expect(hydrationSectionsForCliCommand("hermes-pending:apply")).toEqual(["kernel", "skills", "skillUsage", "receipts"]);
    expect(mutationCommandFor("hermes-pending", ["hermes-pending"])).toBe("hermes-pending");
    const mutation = mutationCommandFor("hermes-pending", ["hermes-pending", "--apply", "--yes"]);
    expect(mutation).toBe("hermes-pending:apply");
    expect(isMutationCommand(mutation)).toBe(true);
    expect(mutationBackendProblem(mutation, "in-memory", {})).toMatchObject({ code: "no_durable_backend" });
    // The outbox drain is the second durable pass: same declared diet, same mutation tracking.
    expect(commandHelpDetails["hermes-pending"]?.examples).toContain("hub hermes-pending --drain --yes --limit 16 --json");
    expect(hydrationSectionsForCliCommand("hermes-pending:drain")).toEqual(["kernel", "skills", "skillUsage", "receipts"]);
    const drain = mutationCommandFor("hermes-pending", ["hermes-pending", "--drain", "--yes"]);
    expect(drain).toBe("hermes-pending:drain");
    expect(isMutationCommand(drain)).toBe(true);
    expect(mutationBackendProblem(drain, "in-memory", {})).toMatchObject({ code: "no_durable_backend" });
  });
});
