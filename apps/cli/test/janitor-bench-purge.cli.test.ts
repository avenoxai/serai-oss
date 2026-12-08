import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  InMemoryHubStore,
  SYSTEM_MAINTENANCE_ACTOR_ENV,
  type JanitorDatabaseStep
} from "@serai/core";
import { handleJanitorCommand } from "../src/handlers/janitor.js";
import { cliNodeArgs } from "./cli-launch.js";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

afterEach(() => {
  vi.unstubAllEnvs();
});

/**
 * Supabase-shaped without external I/O. If the CLI ever recreates system authority, these
 * methods record the exact global SQL steps it would have reached.
 */
function sqlStore(): { store: InMemoryHubStore; steps: JanitorDatabaseStep[] } {
  const store = new InMemoryHubStore(createDemoDataset()) as InMemoryHubStore & {
    runJanitorRpc(input: { step: JanitorDatabaseStep; dryRun: boolean }): Promise<Record<string, number | string>>;
  };
  Object.defineProperty(store, "capabilities", {
    value: {
      backendKind: "supabase",
      approvalReservationAtomicity: "durable-global-linearizable",
      workflowClaimAtomicity: "durable-global-linearizable",
      triggerDispatchAtomicity: "durable-global-linearizable"
    }
  });
  const steps: JanitorDatabaseStep[] = [];
  store.runJanitorRpc = async (input): Promise<Record<string, number | string>> => {
    steps.push(input.step);
    return { eligible_rows: 1, coverage_hash: "a".repeat(64) };
  };
  return { store, steps };
}

function runHub(args: string[], env: Record<string, string> = {}) {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return spawnSync(process.execPath, cliNodeArgs(args, [tsxCli, cliEntry]), {
    cwd: workspaceRoot,
    encoding: "utf8",
    env: {
      ...parentEnv,
      NO_COLOR: "1",
      SERAI_AUTH_MODE: "local",
      SERAI_RUNTIME_MODE: "demo",
      SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO: "1",
      SUPABASE_URL: "",
      NEXT_PUBLIC_SUPABASE_URL: "",
      SUPABASE_SERVICE_ROLE_KEY: "",
      SERAI_CONTEXT_CACHE_PATH: "off",
      SERAI_ENFORCEMENT: "",
      CLAUDECODE: "",
      CLAUDE_CODE_ENTRYPOINT: "",
      ...env
    }
  });
}

describe("hub janitor keeps raw-bench SQL behind server-hosted authority", () => {
  it("does not let a matching caller-controlled env reach a global SQL step", async () => {
    vi.stubEnv(SYSTEM_MAINTENANCE_ACTOR_ENV, SCOPE.actorId);
    const { store, steps } = sqlStore();

    const result = await handleJanitorCommand({
      command: "janitor",
      flags: { benchPurge: "coverage-gated" },
      runtimeStore: store,
      ...SCOPE,
      argv: ["janitor", "plan"]
    });

    expect(result).toMatchObject({
      command: "janitor:plan",
      plan: {
        authority: { kind: "tenant-lifecycle" },
        scope: { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, level: "project" }
      }
    });
    expect(steps).toEqual([]);
    const items = (result.plan as {
      items: Array<{ metadata?: { databaseStep?: string; result?: { blocked?: string } } }>;
    }).items;
    expect(
      items
        .filter((item) => item.metadata?.databaseStep)
        .map((item) => item.metadata?.result)
    ).toEqual(Array.from({ length: 4 }, () => ({
      blocked: "system-maintenance-authority-required"
    })));
  });

  it("rejects --global before the caller-controlled env or SQL executor can be trusted", async () => {
    vi.stubEnv(SYSTEM_MAINTENANCE_ACTOR_ENV, SCOPE.actorId);
    const { store, steps } = sqlStore();

    await expect(handleJanitorCommand({
      command: "janitor",
      flags: { global: true, benchPurge: "coverage-gated" },
      runtimeStore: store,
      ...SCOPE,
      argv: ["janitor", "plan"]
    })).rejects.toThrow(/caller-controlled.*server-hosted MCP/s);
    expect(steps).toEqual([]);
  });
});

describe("real CLI system-maintenance boundary", () => {
  it("renders the server-hosted boundary from the real flag catalog", () => {
    const result = runHub(["janitor", "--help"]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("System-global maintenance is intentionally server-hosted");
    expect(result.stdout).toContain("CLI tenant authority cannot execute global SQL");
    expect(result.stdout).toContain("hub_lifecycle_plan/hub_lifecycle_apply");
    expect(result.stdout).not.toContain("SERAI_SYSTEM_MAINTENANCE_ACTOR_ID");
  });

  it("rejects the seeded viewer exploit even when its inline env actor matches", () => {
    const result = runHub([
      "janitor", "plan",
      "--workspace", "ws_demo",
      "--project", "proj_serai",
      "--actor", "agent_readonly",
      "--surface", "cli",
      "--global",
      "--json"
    ], {
      [SYSTEM_MAINTENANCE_ACTOR_ENV]: "agent_readonly"
    });

    expect(result.status).toBe(1);
    const parsed = JSON.parse(result.stdout) as {
      error?: { message?: string; detail?: string; retryable?: boolean };
    };
    expect(parsed.error).toMatchObject({
      message: expect.stringContaining("System-global lifecycle maintenance is not supported"),
      retryable: false
    });
    expect(parsed.error?.message).toContain("caller-controlled");
    expect(result.stdout).not.toContain('"kind":"system-maintenance"');
  });

  it("keeps ordinary project-scoped plans available with tenant authority", () => {
    const result = runHub([
      "janitor", "plan",
      "--workspace", "ws_demo",
      "--project", "proj_serai",
      "--actor", "agent_codex",
      "--surface", "cli",
      "--benchPurge", "coverage-gated",
      "--json"
    ], {
      [SYSTEM_MAINTENANCE_ACTOR_ENV]: "agent_codex"
    });

    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      command?: string;
      plan?: { authority?: { kind?: string }; scope?: { level?: string } };
    };
    expect(parsed).toMatchObject({
      command: "janitor:plan",
      plan: {
        authority: { kind: "tenant-lifecycle" },
        scope: { level: "project" }
      }
    });
  });

  it("still rejects an unknown bench posture through core validation", () => {
    const result = runHub([
      "janitor", "plan",
      "--workspace", "ws_demo",
      "--project", "proj_serai",
      "--actor", "agent_codex",
      "--benchPurge", "yolo",
      "--json"
    ]);

    const parsed = JSON.parse(result.stdout) as { error?: { message?: string } };
    expect(result.status).toBe(1);
    expect(parsed.error?.message).toBe('benchPurge must be "coverage-gated" or "blocked"; got yolo.');
  });
});
