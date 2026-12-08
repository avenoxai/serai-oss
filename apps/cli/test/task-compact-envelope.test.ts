import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createDemoDataset,
  InMemoryHubStore,
  type PointOpResult,
  type TaskStatusPointValue,
  type TaskWritePointValue
} from "@serai/core";
import { handleDelegationCommand, taskCompactRequest } from "../src/handlers/delegation.js";
import { cliNodeArgs } from "./cli-launch.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

function runHub(args: string[], storePath: string, fixtureHome: string) {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return spawnSync(process.execPath, cliNodeArgs(args, [tsxCli, cliEntry]), {
    cwd: cliRoot,
    encoding: "utf8",
    env: {
      ...parentEnv,
      HOME: fixtureHome,
      NO_COLOR: "1",
      SERAI_RUNTIME_MODE: "demo",
      SERAI_STORE_PATH: storePath,
      SERAI_AGENT_TOKEN: "",
      SERAI_HUB_TOKEN: "",
      SERAI_HUB_TOKEN_SECRET: "",
      SUPABASE_URL: "",
      NEXT_PUBLIC_SUPABASE_URL: "",
      SUPABASE_SERVICE_ROLE_KEY: "",
      SERAI_CONTEXT_CACHE_PATH: "off"
    }
  });
}

afterEach(() => {
  process.exitCode = undefined;
  vi.useRealTimers();
});

function handlerInput(
  store: InMemoryHubStore,
  command: string,
  flags: Record<string, unknown>,
  argv: string[] = ["node", "hub", command]
) {
  return {
    command,
    flags,
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    argv,
    flushRuntimeStore: async () => {},
    refreshRuntimeStoreForPoll: async () => {}
  };
}

function delegated(store: InMemoryHubStore, instructions: string) {
  return store.delegateTask({
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    surface: "codex",
    instructions,
    assignedActorId: ACTOR,
    assignedSurface: "codex",
    laneClaims: ["apps/cli/src/handlers/delegation.ts"]
  });
}

describe("taskCompactRequest (G051)", () => {
  it("stays disabled when neither --compact nor --fields is supplied", () => {
    expect(taskCompactRequest({ json: true })).toEqual({ enabled: false });
  });

  it("enables the whole compact envelope for a bare --compact", () => {
    expect(taskCompactRequest({ compact: true })).toEqual({ enabled: true });
  });

  it("resolves field aliases and always keeps taskId first", () => {
    expect(taskCompactRequest({ fields: "lease,status" })).toEqual({
      enabled: true,
      fields: ["taskId", "claimLeaseExpiresAt", "status"]
    });
  });

  it("de-duplicates aliases that resolve to the same field", () => {
    expect(taskCompactRequest({ fields: "token,claimToken" })).toEqual({
      enabled: true,
      fields: ["taskId", "claimToken"]
    });
  });

  it("rejects an unknown field name instead of silently returning everything", () => {
    expect(() => taskCompactRequest({ fields: "claimToken,notAField" }))
      .toThrow(/Unknown --fields value\(s\): notAField/);
  });

  it("treats an empty --fields as no request at all", () => {
    expect(taskCompactRequest({ fields: "" })).toEqual({ enabled: false });
  });
});

describe("task-claim compact envelope (G051)", () => {
  it("lifts claimToken to the top level of .value and drops the full task payload", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Claim compactly.").task;

    const result = await handleDelegationCommand(handlerInput(store, "task-claim", {
      taskId: task.id,
      compact: true,
      json: true,
      surface: "codex"
    })) as PointOpResult<Record<string, unknown>>;

    expect(result.state).toBe("found");
    expect(result.value?.taskId).toBe(task.id);
    expect(result.value?.status).toBe("running");
    expect(typeof result.value?.claimToken).toBe("string");
    expect((result.value?.claimToken as string).length).toBeGreaterThan(0);
    expect(result.value?.claimLeaseExpiresAt).toBeTruthy();
    expect(result.value?.claimedByActorId).toBe(ACTOR);
    expect(result.value?.leaseState).toBe("active");
    expect(result.value?.claimAtomicity).toBe("process-local");
    expect(result.value?.laneClaims).toEqual(["apps/cli/src/handlers/delegation.ts"]);
    // The full task/receipt payload is what made the envelope multi-kilobyte.
    expect(result.value?.task).toBeUndefined();
    expect(result.value?.receipt).toBeUndefined();
    expect(JSON.stringify(result).length).toBeLessThan(600);
  });

  it("keeps the FULL envelope as the default so existing .value.task readers survive", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Default stays full.").task;

    const result = await handleDelegationCommand(handlerInput(store, "task-claim", {
      taskId: task.id,
      json: true,
      surface: "codex"
    })) as PointOpResult<TaskWritePointValue>;

    expect(result.value?.task.id).toBe(task.id);
    expect(result.value?.task.claimToken).toBeTruthy();
    expect(result.value?.receipt).toBeDefined();
  });

  it("narrows to exactly the requested fields plus taskId", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Narrow the claim envelope.").task;

    const result = await handleDelegationCommand(handlerInput(store, "task-claim", {
      taskId: task.id,
      fields: "claimToken,lease,status",
      json: true,
      surface: "codex"
    })) as PointOpResult<Record<string, unknown>>;

    expect(Object.keys(result.value ?? {}).sort())
      .toEqual(["claimLeaseExpiresAt", "claimToken", "status", "taskId"]);
  });

  it("leaves an unavailable claim envelope untouched — there is no task to compact", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Unavailable claim stays as-is.").task;
    store.claimWorkflowTaskPoint = async () => ({
      state: "unavailable",
      committed: false,
      retryable: true,
      failure: "Task data timed out. No result was returned; retry once, then run 'hub doctor' if it persists."
    });

    const result = await handleDelegationCommand(handlerInput(store, "task-claim", {
      taskId: task.id,
      compact: true,
      json: true,
      surface: "codex"
    })) as PointOpResult<TaskWritePointValue>;

    expect(result.state).toBe("unavailable");
    expect(result.value).toBeUndefined();
  });
});

describe("task-status compact envelope (G051)", () => {
  it("exposes expired ownership and linked statuses on request without returning a claim token", async () => {
    vi.useFakeTimers();
    const now = "2026-10-09T12:00:00.000Z";
    vi.setSystemTime(now);
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Recover a lost CLI worker.").task;
    const claim = store.claimWorkflowTask({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, taskId: task.id, leaseSeconds: 60, now });
    vi.setSystemTime("2026-10-09T12:01:00.000Z");
    const result = await handleDelegationCommand(handlerInput(store, "task-status", {
      taskId: task.id, fields: "recovery", json: true, surface: "codex"
    })) as PointOpResult<Record<string, unknown>>;
    expect(result.value).toEqual({ taskId: task.id, recovery: {
      taskStatus: "running",
      lease: { state: "expired", owned: false, recoveryAction: "reclaim", observedAt: "2026-10-09T12:01:00.000Z", expiresAt: "2026-10-09T12:01:00.000Z", holderActorId: ACTOR, claimAtomicity: "process-local" },
      run: { id: task.runId, status: "running" }, delegation: { id: task.delegationId, status: "running" }
    } });
    expect(JSON.stringify(result)).not.toContain(claim.task.claimToken!);
  });

  it("returns the claim identity plus a pending-message count instead of the full task", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Status compactly.").task;
    store.askDelegationQuestion({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      taskId: task.id,
      body: "Which branch?"
    });

    const result = await handleDelegationCommand(handlerInput(store, "task-status", {
      taskId: task.id,
      compact: true,
      json: true,
      surface: "codex"
    })) as PointOpResult<Record<string, unknown>>;

    expect(result.value?.taskId).toBe(task.id);
    expect(result.value?.status).toBe("waiting_agent");
    expect(result.value?.pendingMessages).toBe(1);
    expect(result.value?.task).toBeUndefined();
    expect(result.value?.messages).toBeUndefined();
  });

  it("keeps the full status envelope by default", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Full status default.").task;

    const result = await handleDelegationCommand(handlerInput(store, "task-status", {
      taskId: task.id,
      json: true,
      surface: "codex"
    })) as PointOpResult<TaskStatusPointValue>;

    expect(result.value?.task.id).toBe(task.id);
    expect(Array.isArray(result.value?.messages)).toBe(true);
  });
});

describe("task claims-widen compact envelope (G051)", () => {
  it("returns the widened claims in a small envelope under --compact", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Widen compactly.").task;

    const result = await handleDelegationCommand(handlerInput(
      store,
      "task:claims-widen",
      { taskId: task.id, add: "docs/**", compact: true, json: true, surface: "codex" },
      ["node", "hub", "task", "claims-widen"]
    )) as PointOpResult<Record<string, unknown>>;

    expect(result.state).toBe("found");
    expect(result.committed).toBe(true);
    expect(result.value?.taskId).toBe(task.id);
    expect(result.value?.laneClaims).toEqual(["apps/cli/src/handlers/delegation.ts", "docs/**"]);
    expect(result.value?.receiptId).toBeTruthy();
    expect(result.value?.task).toBeUndefined();
    expect((result as unknown as { taskId?: string }).taskId).toBeUndefined();
  });

  it("keeps the .value path through the real task claims-widen CLI wire", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-claims-widen-wire-"));
    const storePath = join(tempDir, "store.jsonl");
    const scope = [
      "--workspace", WS,
      "--project", PROJECT,
      "--actor", ACTOR,
      "--surface", "codex"
    ];
    try {
      const delegated = runHub([
        "delegate",
        "--json",
        ...scope,
        "--content", "Exercise compact claims widening through the CLI.",
        "--assignedActor", ACTOR,
        "--assignedSurface", "codex",
        "--laneRole", "executor",
        "--laneClaims", "apps/cli/src/handlers/delegation.ts"
      ], storePath, tempDir);
      expect(delegated.status, delegated.stderr).toBe(0);
      const taskId = (JSON.parse(delegated.stdout) as { task: { id: string } }).task.id;

      const widened = runHub([
        "task", "claims-widen",
        "--json",
        ...scope,
        "--taskId", taskId,
        "--add", "apps/cli/test/task-compact-envelope.test.ts",
        "--compact"
      ], storePath, tempDir);
      expect(widened.status, widened.stderr).toBe(0);
      const payload = JSON.parse(widened.stdout) as {
        state?: string;
        committed?: boolean;
        value?: { taskId?: string; laneClaims?: string[] };
        taskId?: string;
      };
      expect(payload).toMatchObject({
        state: "found",
        committed: true,
        value: {
          taskId,
          laneClaims: [
            "apps/cli/src/handlers/delegation.ts",
            "apps/cli/test/task-compact-envelope.test.ts"
          ]
        }
      });
      expect(payload.taskId).toBeUndefined();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps the full widen result by default", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = delegated(store, "Full widen default.").task;

    const result = await handleDelegationCommand(handlerInput(
      store,
      "task:claims-widen",
      { taskId: task.id, add: "docs/**", json: true, surface: "codex" },
      ["node", "hub", "task", "claims-widen"]
    )) as { task: { id: string; laneClaims?: string[] } };

    expect(result.task.id).toBe(task.id);
    expect(result.task.laneClaims).toContain("docs/**");
  });
});
