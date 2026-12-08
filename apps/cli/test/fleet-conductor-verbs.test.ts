import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, InMemoryHubStore, parseConductorPolicy, type ConductorJournalEntry } from "@serai/core";
import {
  appendConductorJournalEntry,
  buildConductorDaemonArgv,
  conductorLogPath,
  conductorPathsForManifest,
  readConductorControl,
  readConductorProgramRun
} from "../src/fleet-conductor-contract.js";
import { asCliProblem } from "../src/cli-problem.js";
import { handleFleetConductorCommand } from "../src/handlers/fleet-conductor.js";
import { readFleetManifest } from "../src/fleet-supervisor.js";

let root: string;

const workspaceId = "5e1a0000-0000-4000-8000-00000000a001";
const projectId = "5e1a0000-0000-4000-8000-00000000b002";
const actorId = "5e1a0000-0000-4000-8000-00000000c003";
const durableStoreEnv: NodeJS.ProcessEnv = {
  SUPABASE_URL: "https://fake.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "sk-FAKE_TEST_KEY_x"
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-conductor-verbs-"));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

function writeManifest(input: { fanOutGroupId?: string } = {}): string {
  const manifestPath = join(root, "fleet", "manifest.json");
  mkdirSync(join(root, "fleet"), { recursive: true });
  writeFileSync(
    manifestPath,
    `${JSON.stringify({
      schemaVersion: 1,
      kind: "serai-fleet-manifest",
      createdAt: "2026-07-04T10:00:00.000Z",
      updatedAt: "2026-07-04T10:00:00.000Z",
      workspaceId,
      projectId,
      actorId,
      surface: "codex",
      profile: "laptop_safe",
      operatorAttestation: {
        by: "fleet-test@example.invalid",
        reason: "reviewed test spawn template"
      },
      fanOutGroupId: input.fanOutGroupId,
      resourceBudget: {},
      plan: { kind: "fleet-supervisor-plan.v1", generatedAt: "2026-07-04T10:00:00.000Z", laneCount: 1, waves: [], warnings: [] },
      lanes: [
        {
          index: 0,
          laneId: "lane-a",
          taskId: "10000000-0000-4000-8000-000000000001",
          runId: "20000000-0000-4000-8000-000000000001",
          baseCommit: "abc123",
          worktreePath: root,
          setupCommands: [],
          spawnCommand: "codex exec prompt.md",
          prompt: "build it",
          model: "gpt-5.5",
          tier: "high",
          staggerOffsetMs: 0,
          title: "Lane A",
          laneClaims: [],
          env: {},
          status: "delegated",
          respawnCount: 0
        }
      ]
    })}\n`,
    "utf8"
  );
  return manifestPath;
}

function git(args: string[]): string {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(" ")} failed`);
  return result.stdout.trim();
}

function initializeProgramRepository(): { programPath: string; baseCommit: string } {
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Serai Test"]);
  git(["config", "user.email", "serai-test@example.invalid"]);
  const programPath = join(root, "program.mjs");
  writeFileSync(programPath, "export default async function(ctx) { ctx.log('ok'); }\n", "utf8");
  writeFileSync(join(root, "base.txt"), "base\n", "utf8");
  git(["add", "program.mjs", "base.txt"]);
  git(["commit", "-m", "base"]);
  return { programPath, baseCommit: git(["rev-parse", "HEAD"]) };
}

function meta(manifestPath: string): Extract<ConductorJournalEntry, { kind: "meta" }> {
  return {
    v: 1,
    kind: "meta",
    at: "2026-07-04T10:00:00.000Z",
    group: {
      fanOutGroupId: "fog-1",
      workspaceId,
      projectId,
      actorId,
      surface: "codex"
    },
    policy: parseConductorPolicy({}),
    manifestPath
  };
}

function appendMetaAndLanes(manifestPath: string): string {
  const paths = conductorPathsForManifest(manifestPath);
  appendConductorJournalEntry(paths.journalPath, meta(manifestPath));
  appendConductorJournalEntry(paths.journalPath, {
    v: 1,
    kind: "event",
    at: "2026-07-04T10:00:01.000Z",
    event: {
      kind: "lanes-registered",
      at: "2026-07-04T10:00:01.000Z",
      lanes: [{ laneId: "lane-a", taskId: "10000000-0000-4000-8000-000000000001" }]
    }
  });
  return paths.journalPath;
}

function appendQuestion(journalPath: string, messageId: string, body: string): void {
  appendConductorJournalEntry(journalPath, {
    v: 1,
    kind: "event",
    at: "2026-07-04T10:01:00.000Z",
    event: {
      kind: "question",
      at: "2026-07-04T10:01:00.000Z",
      taskId: "10000000-0000-4000-8000-000000000001",
      messageId,
      body
    }
  });
}


function livePidfileSpawner(pidPath: string, spawned?: Array<{ argv: string[]; logPath: string }>): (argv: string[], logPath: string) => { pid?: number } {
  return (argv, logPath) => {
    spawned?.push({ argv, logPath });
    writeFileSync(pidPath, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() }), "utf8");
    return { pid: 12345 };
  };
}

function livePidfileFromLogSpawner(spawned?: Array<{ argv: string[]; logPath: string }>): (argv: string[], logPath: string) => { pid?: number } {
  return (argv, logPath) => {
    spawned?.push({ argv, logPath });
    const pidPath = join(logPath, "..", "conductor.pid");
    writeFileSync(pidPath, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() }), "utf8");
    return { pid: 12345 };
  };
}

describe("conductorLogPath", () => {
  it.each([
    ["a drive-absolute fleet directory", "C:\\Users\\dev\\repo\\.serai\\cache\\fleets\\fog-1", "C:\\Users\\dev\\repo\\.serai\\cache\\fleets\\fog-1\\conductor.log"],
    ["a directory with a trailing separator", "C:\\fleet\\", "C:\\fleet\\conductor.log"],
    ["a UNC fleet directory", "\\\\server\\share\\fleet", "\\\\server\\share\\fleet\\conductor.log"]
  ])("uses native separators only on Windows: %s", (_label, dir, expected) => {
    const logPath = conductorLogPath(dir, win32);
    expect(logPath).toBe(expected);
    expect(logPath).not.toContain("/");
    // The pidfile spawner in this suite, like any consumer, finds the group directory from it.
    expect(win32.dirname(logPath)).toBe(win32.resolve(dir));
  });

  it("keeps the POSIX spelling byte for byte", () => {
    expect(conductorLogPath("/repo/.serai/cache/fleets/fog-1", posix)).toBe("/repo/.serai/cache/fleets/fog-1/conductor.log");
    const dir = join(root, "fleet");
    expect(conductorLogPath(dir)).toBe(join(dir, "conductor.log"));
  });

  it("sits beside the other conductor artifacts", () => {
    const paths = conductorPathsForManifest(join(root, "fleet", "manifest.json"));
    expect(dirname(conductorLogPath(paths.dir))).toBe(dirname(paths.pidPath));
  });
});

describe("fleet conductor run/resume verbs", () => {
  it("preserves the daemon argv prefix and appends authenticated identity plus --program when requested", () => {
    expect(buildConductorDaemonArgv({
      manifestPath: "/tmp/manifest.json",
      workspaceId,
      projectId,
      actorId,
      surface: "codex"
    })).toEqual([
      "fleet",
      "conductor-daemon",
      "--manifest",
      "/tmp/manifest.json",
      "--workspace",
      workspaceId,
      "--project",
      projectId,
      "--actor",
      actorId,
      "--surface",
      "codex"
    ]);
    expect(
      buildConductorDaemonArgv({
        manifestPath: "/tmp/manifest.json",
        workspaceId,
        projectId,
        actorId,
        surface: "codex",
        programPath: "/tmp/program.mjs"
      })
    ).toEqual([
      "fleet",
      "conductor-daemon",
      "--manifest",
      "/tmp/manifest.json",
      "--workspace",
      workspaceId,
      "--project",
      projectId,
      "--actor",
      actorId,
      "--surface",
      "codex",
      "--program",
      "/tmp/program.mjs"
    ]);
  });

  it("forwards terminal cleanup only when explicitly requested", () => {
    expect(buildConductorDaemonArgv({
      manifestPath: "/tmp/manifest.json",
      workspaceId,
      actorId,
      surface: "codex",
      resume: true,
      cleanup: true
    })).toContain("--cleanup");
    expect(buildConductorDaemonArgv({
      manifestPath: "/tmp/manifest.json",
      workspaceId,
      actorId,
      surface: "codex",
      resume: true
    })).not.toContain("--cleanup");
  });

  it.each(["fleet:run", "fleet:resume"] as const)("rejects %s before other work when no durable store is configured", async (command) => {
    await expect(handleFleetConductorCommand({ command, flags: {}, workspaceId, env: {} })).rejects.toThrow(/allowLocalStore/);
  });

  for (const storeOverride of [
    { label: "Supabase service-role env", env: durableStoreEnv, flags: {} },
    { label: "SERAI_STORE_PATH", env: { SERAI_STORE_PATH: "/tmp/serai-store-test.json" }, flags: {} },
    { label: "demo runtime", env: { SERAI_RUNTIME_MODE: "demo" }, flags: {} },
    { label: "allowLocalStore flag", env: {}, flags: { allowLocalStore: true } }
  ] satisfies Array<{ label: string; env: NodeJS.ProcessEnv; flags: Record<string, unknown> }>) {
    it(`passes the store preflight with ${storeOverride.label}`, async () => {
      const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
      const paths = conductorPathsForManifest(manifestPath);
      const spawned: Array<{ argv: string[]; logPath: string }> = [];
      await expect(handleFleetConductorCommand({
        command: "fleet:run",
        flags: { manifest: manifestPath, surface: "codex", ...storeOverride.flags },
        workspaceId,
        projectId,
        actorId,
        env: storeOverride.env,
        spawnDaemon: livePidfileSpawner(paths.pidPath, spawned),
        confirm: { timeoutMs: 500, intervalMs: 10 }
      })).resolves.toMatchObject({ started: true });
      expect(spawned).toHaveLength(1);
    });
  }

  it("propagates the authenticated actor and invoking surface through the injected spawn seam", async () => {
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    const spawned: Array<{ argv: string[]; logPath: string }> = [];
    const paths = conductorPathsForManifest(manifestPath);
    const result = await handleFleetConductorCommand({
      command: "fleet:run",
      flags: { manifest: manifestPath, surface: "hermes" },
      workspaceId,
      projectId,
      actorId,
      env: durableStoreEnv,
      spawnDaemon: livePidfileSpawner(paths.pidPath, spawned),
      confirm: { timeoutMs: 500, intervalMs: 10 }
    });
    expect(spawned).toEqual([
      {
        argv: buildConductorDaemonArgv({ manifestPath, workspaceId, projectId, actorId, surface: "hermes" }),
        logPath: join(paths.dir, "conductor.log")
      }
    ]);
    expect(result).toEqual({
      started: true,
      fanOutGroupId: "fog-1",
      pid: 12345,
      spawnAttempts: 1,
      journalPath: paths.journalPath,
      logPath: join(paths.dir, "conductor.log"),
      attend: `hub fleet attend --manifest ${manifestPath}`
    });
  });

  it("refuses to spawn without an authenticated actor or with an unknown invoking surface", async () => {
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    const spawned: Array<{ argv: string[]; logPath: string }> = [];
    const spawnDaemon = livePidfileFromLogSpawner(spawned);

    await expect(handleFleetConductorCommand({
      command: "fleet:run",
      flags: { manifest: manifestPath, surface: "codex" },
      workspaceId,
      projectId,
      env: durableStoreEnv,
      spawnDaemon
    })).rejects.toThrow(/requires an authenticated actor/);
    await expect(handleFleetConductorCommand({
      command: "fleet:run",
      flags: { manifest: manifestPath, surface: "unknown-surface" },
      workspaceId,
      projectId,
      actorId,
      env: durableStoreEnv,
      spawnDaemon
    })).rejects.toThrow(/Unknown surface/);
    expect(spawned).toEqual([]);
  });

  it("fleet run --program writes a zero-lane manifest, program artifact, and spawns daemon with --program", async () => {
    const { programPath, baseCommit } = initializeProgramRepository();
    const spawned: Array<{ argv: string[]; logPath: string }> = [];
    const result = await handleFleetConductorCommand({
      command: "fleet:run",
      flags: {
        program: programPath,
        projectRoot: root,
        args: "{\"x\":1}",
        baseCommit: "main",
        model: "gpt-5.5",
        reasoning: "high",
        input: "{\"cpuCount\":8,\"freeMemoryBytes\":34359738368,\"existingCodexProcesses\":0}",
        maxConcurrent: 2,
        surface: "codex"
      },
      workspaceId,
      projectId,
      actorId,
      env: durableStoreEnv,
      spawnDaemon: livePidfileFromLogSpawner(spawned),
      confirm: { timeoutMs: 500, intervalMs: 10 }
    }) as { started: boolean; fanOutGroupId: string; manifestPath: string; programPath: string };

    expect(result.started).toBe(true);
    expect(result.programPath).toBe(programPath);
    // Program mode builds the same log path as the manifest-driven run and resume paths.
    expect(spawned[0]!.logPath).toBe(join(dirname(result.manifestPath), "conductor.log"));
    expect(spawned[0]!.argv).toContain("--program");
    expect(spawned[0]!.argv).toEqual(expect.arrayContaining(["--actor", actorId, "--surface", "codex"]));
    const manifest = readFleetManifest(result.manifestPath);
    expect(manifest.fanOutGroupId).toBe(result.fanOutGroupId);
    expect(manifest.lanes).toEqual([]);
    const run = readConductorProgramRun(conductorPathsForManifest(result.manifestPath).programRunPath);
    expect(run).toMatchObject({
      programPath,
      argsJson: "{\"x\":1}",
      baseCommit,
      defaultModel: "gpt-5.5",
      defaultTier: "high",
      repoRoot: root
    });
  });

  it("freezes a mutable base ref to one full commit before persisting the program run", async () => {
    const { programPath, baseCommit } = initializeProgramRepository();
    git(["branch", "moving-base", baseCommit]);
    const result = await handleFleetConductorCommand({
      command: "fleet:run",
      flags: {
        program: programPath,
        projectRoot: root,
        baseCommit: "moving-base",
        input: "{\"cpuCount\":8,\"freeMemoryBytes\":34359738368,\"existingCodexProcesses\":0}"
      },
      workspaceId,
      projectId,
      actorId,
      env: durableStoreEnv,
      spawnDaemon: livePidfileFromLogSpawner(),
      confirm: { timeoutMs: 500, intervalMs: 10 }
    }) as { manifestPath: string };
    const programRunPath = conductorPathsForManifest(result.manifestPath).programRunPath;
    expect(readConductorProgramRun(programRunPath)?.baseCommit).toBe(baseCommit);

    writeFileSync(join(root, "later.txt"), "later\n", "utf8");
    git(["add", "later.txt"]);
    git(["commit", "-m", "later"]);
    git(["branch", "-f", "moving-base", "HEAD"]);

    expect(git(["rev-parse", "moving-base"])).not.toBe(baseCommit);
    expect(readConductorProgramRun(programRunPath)?.baseCommit).toBe(baseCommit);
  });

  it("rejects an invalid or non-commit base ref before spawning", async () => {
    const { programPath } = initializeProgramRepository();
    const spawned: Array<{ argv: string[]; logPath: string }> = [];
    for (const baseCommit of ["missing-ref", git(["hash-object", "base.txt"])]) {
      await expect(handleFleetConductorCommand({
        command: "fleet:run",
        flags: {
          program: programPath,
          projectRoot: root,
          baseCommit,
          input: "{\"cpuCount\":8,\"freeMemoryBytes\":34359738368,\"existingCodexProcesses\":0}"
        },
        workspaceId,
        projectId,
        actorId,
        env: durableStoreEnv,
        spawnDaemon: livePidfileFromLogSpawner(spawned)
      })).rejects.toThrow(/base commit ref.*valid commit/i);
    }
    expect(spawned).toEqual([]);
  });

  it("fleet run --program rejects missing programs and blocked budgets before spawning", async () => {
    const spawned: Array<{ argv: string[]; logPath: string }> = [];
    await expect(handleFleetConductorCommand({
      command: "fleet:run",
      flags: { program: join(root, "missing.mjs"), projectRoot: root },
      workspaceId,
      projectId,
      actorId,
      env: durableStoreEnv,
      spawnDaemon: livePidfileFromLogSpawner(spawned)
    })).rejects.toThrow(/fleet program not found/);

    const programPath = join(root, "program.mjs");
    writeFileSync(programPath, "export default async function() {}\n", "utf8");
    await expect(handleFleetConductorCommand({
      command: "fleet:run",
      flags: {
        program: programPath,
        projectRoot: root,
        input: "{\"cpuCount\":8,\"thermalPressure\":\"critical\",\"existingCodexProcesses\":0}"
      },
      workspaceId,
      projectId,
      actorId,
      env: durableStoreEnv,
      spawnDaemon: livePidfileFromLogSpawner(spawned)
    })).rejects.toThrow(/blocked by resource governor/);
    expect(spawned).toEqual([]);
  });

  it("surfaces manifest, fan-out, and policy validation failures", async () => {
    await expect(handleFleetConductorCommand({ command: "fleet:run", flags: { manifest: join(root, "missing.json") }, workspaceId, env: durableStoreEnv })).rejects.toThrow();
    const withoutGroup = writeManifest();
    await expect(handleFleetConductorCommand({ command: "fleet:run", flags: { manifest: withoutGroup }, workspaceId, env: durableStoreEnv })).rejects.toThrow(
      /mint the batch first via fleet launch/
    );
    const policyPath = join(root, "policy.json");
    writeFileSync(policyPath, '{"respawn":{"maxRespawns":9}}', "utf8");
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    await expect(handleFleetConductorCommand({ command: "fleet:run", flags: { manifest: manifestPath, policy: policyPath }, workspaceId, env: durableStoreEnv })).rejects.toThrow(
      /maxRespawns must be between 0 and 5/
    );
  });

  it("rejects a runtime spawn template when the manifest already owns rendered commands", async () => {
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    await expect(handleFleetConductorCommand({
      command: "fleet:run",
      flags: { manifest: manifestPath, spawnTemplate: "/other/codex exec {prompt}" },
      workspaceId,
      env: durableStoreEnv
    })).rejects.toThrow(/manifest.*spawn commands are authoritative/);
  });

  it("rejects starting when a live daemon pidfile exists", async () => {
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    const paths = conductorPathsForManifest(manifestPath);
    writeFileSync(paths.pidPath, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() }), "utf8");
    await expect(handleFleetConductorCommand({ command: "fleet:run", flags: { manifest: manifestPath }, workspaceId, env: durableStoreEnv })).rejects.toThrow(/already running/);
  });

  it("requires a journal for resume and passes --resume when it exists", async () => {
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    await expect(handleFleetConductorCommand({ command: "fleet:resume", flags: { manifest: manifestPath }, workspaceId, env: durableStoreEnv })).rejects.toThrow(/nothing to resume/);
    appendMetaAndLanes(manifestPath);
    const spawned: Array<{ argv: string[]; logPath: string }> = [];
    const resumePaths = conductorPathsForManifest(manifestPath);
    await handleFleetConductorCommand({
      command: "fleet:resume",
      flags: { manifest: manifestPath, surface: "codex" },
      workspaceId,
      projectId,
      actorId,
      env: durableStoreEnv,
      spawnDaemon: livePidfileSpawner(resumePaths.pidPath, spawned),
      confirm: { timeoutMs: 500, intervalMs: 10 }
    });
    expect(spawned[0]!.argv).toEqual(buildConductorDaemonArgv({
      manifestPath,
      workspaceId,
      projectId,
      actorId,
      surface: "codex",
      resume: true
    }));
    expect(spawned[0]!.argv).toContain("--resume");
  });

  it("returns an actionable refusal for a terminal resume without spawning a daemon", async () => {
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    const journalPath = appendMetaAndLanes(manifestPath);
    appendConductorJournalEntry(journalPath, {
      v: 1,
      kind: "event",
      at: "2026-07-04T10:02:00.000Z",
      event: {
        kind: "completion",
        at: "2026-07-04T10:02:00.000Z",
        taskId: "10000000-0000-4000-8000-000000000001",
        runStatus: "succeeded"
      }
    });
    const spawned: Array<{ argv: string[]; logPath: string }> = [];

    const result = await handleFleetConductorCommand({
      command: "fleet:resume",
      flags: { manifest: manifestPath },
      workspaceId,
      env: durableStoreEnv,
      spawnDaemon: (argv, logPath) => {
        spawned.push({ argv, logPath });
        return { pid: 12345 };
      }
    });

    expect(result).toMatchObject({
      resumed: false,
      reason: expect.stringMatching(/journal is terminal/),
      next: expect.stringMatching(/--cleanup/)
    });
    expect(spawned).toEqual([]);
    expect(existsSync(conductorPathsForManifest(manifestPath).pidPath)).toBe(false);
  });

  it("reports started:false (still starting) when a live child never turns the pidfile live in the window", async () => {
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    let spawnCalls = 0;
    const result = (await handleFleetConductorCommand({
      command: "fleet:run",
      flags: { manifest: manifestPath },
      workspaceId,
      projectId,
      actorId,
      env: durableStoreEnv,
      spawnDaemon: () => {
        spawnCalls += 1;
        return { pid: process.pid }; // definitely-alive child that never writes a pidfile
      },
      confirm: { timeoutMs: 80, intervalMs: 10 }
    })) as { started: boolean; pid?: number; reason?: string };
    expect(result.started).toBe(false);
    expect(result.pid).toBe(process.pid);
    expect(result.reason).toMatch(/still starting after the confirmation window.*conductor\.log/);
    expect(spawnCalls).toBe(1); // never double-spawn beside a possibly-booting daemon
  });

  it("respawns a daemon that dies before the pidfile and succeeds on a later attempt", async () => {
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    const paths = conductorPathsForManifest(manifestPath);
    const deadPid = spawnSync("true").pid; // reaped immediately — a genuinely dead pid
    let spawnCalls = 0;
    const result = (await handleFleetConductorCommand({
      command: "fleet:run",
      flags: { manifest: manifestPath },
      workspaceId,
      projectId,
      actorId,
      env: durableStoreEnv,
      spawnDaemon: (argv, logPath) => {
        spawnCalls += 1;
        if (spawnCalls < 3) return { pid: deadPid };
        return livePidfileSpawner(paths.pidPath)(argv, logPath);
      },
      confirm: { timeoutMs: 500, intervalMs: 10 }
    })) as { started: boolean; spawnAttempts?: number };
    expect(result.started).toBe(true);
    expect(result.spawnAttempts).toBe(3);
    expect(spawnCalls).toBe(3);
  });

  it("reports started:false (died at startup) after the respawn budget is exhausted", async () => {
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    const deadPid = spawnSync("true").pid;
    let spawnCalls = 0;
    const result = (await handleFleetConductorCommand({
      command: "fleet:run",
      flags: { manifest: manifestPath },
      workspaceId,
      projectId,
      actorId,
      env: durableStoreEnv,
      spawnDaemon: () => {
        spawnCalls += 1;
        return { pid: deadPid };
      },
      confirm: { timeoutMs: 500, intervalMs: 10 },
      spawnAttempts: 2
    })) as { started: boolean; reason?: string };
    expect(result.started).toBe(false);
    expect(spawnCalls).toBe(2);
    expect(result.reason).toMatch(/died at startup 2 time\(s\).*conductor\.log/);
  });
});

describe("fleet conductor attend verb", () => {
  it("returns open attention immediately with a bare env", async () => {
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    const journalPath = appendMetaAndLanes(manifestPath);
    appendQuestion(journalPath, "30000000-0000-4000-8000-000000000001", "which base?");
    const result = await handleFleetConductorCommand({ command: "fleet:attend", flags: { manifest: manifestPath }, workspaceId, env: {} });
    expect(result).toMatchObject({
      reason: "attention",
      resolvedCount: 0,
      phase: "running",
      laneSummary: { delegated: 1 },
      openAttention: [expect.objectContaining({ id: "question:30000000-0000-4000-8000-000000000001" })]
    });
  });

  it("surfaces a failed gate output tail without opening the worktree", async () => {
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    const journalPath = conductorPathsForManifest(manifestPath).journalPath;
    appendConductorJournalEntry(journalPath, {
      ...meta(manifestPath),
      policy: parseConductorPolicy({ gates: { "lane-a": { command: "pnpm test" } } })
    });
    appendConductorJournalEntry(journalPath, {
      v: 1,
      kind: "event",
      at: "2026-07-04T10:00:01.000Z",
      event: {
        kind: "lanes-registered",
        at: "2026-07-04T10:00:01.000Z",
        lanes: [{ laneId: "lane-a", taskId: "10000000-0000-4000-8000-000000000001" }]
      }
    });
    appendConductorJournalEntry(journalPath, {
      v: 1,
      kind: "event",
      at: "2026-07-04T10:01:00.000Z",
      event: {
        kind: "completion",
        at: "2026-07-04T10:01:00.000Z",
        taskId: "10000000-0000-4000-8000-000000000001",
        runStatus: "succeeded"
      }
    });
    appendConductorJournalEntry(journalPath, {
      v: 1,
      kind: "event",
      at: "2026-07-04T10:02:00.000Z",
      event: {
        kind: "gate-finished",
        at: "2026-07-04T10:02:00.000Z",
        laneId: "lane-a",
        exitCode: 7,
        outputTail: { text: "FAIL policy-cedar.test.ts", truncated: true }
      }
    });

    await expect(handleFleetConductorCommand({
      command: "fleet:attend",
      flags: { manifest: manifestPath },
      workspaceId,
      env: {}
    })).resolves.toMatchObject({
      reason: "finished",
      openAttention: expect.arrayContaining([expect.objectContaining({
        kind: "gate-failed",
        laneId: "lane-a",
        outputTail: { text: "FAIL policy-cedar.test.ts", truncated: true }
      })])
    });
  });

  // G152: `--seen` used to gate only the WAKE decision — the payload still echoed every
  // seen item, and an answered-but-not-yet-journaled question kept reappearing.
  describe("--seen suppression and answered-question point-read (G152)", () => {
    const QUESTION_A = "30000000-0000-4000-8000-00000000000a";
    const QUESTION_B = "30000000-0000-4000-8000-00000000000b";

    it("omits seen items from the payload while still returning the unseen one", async () => {
      const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
      const journalPath = appendMetaAndLanes(manifestPath);
      appendQuestion(journalPath, QUESTION_A, "which base?");
      appendQuestion(journalPath, QUESTION_B, "which lockfile?");

      const result = await handleFleetConductorCommand({
        command: "fleet:attend",
        flags: { manifest: manifestPath, seen: `question:${QUESTION_A}` },
        workspaceId,
        env: {}
      }) as { reason: string; openAttention: Array<{ id: string }>; openAttentionSuppressed: number };

      expect(result.reason).toBe("attention");
      expect(result.openAttention.map((item) => item.id)).toEqual([`question:${QUESTION_B}`]);
      expect(result.openAttentionSuppressed).toBe(1);
      expect((result as unknown as { suppressedAttention: Array<{ id: string }> }).suppressedAttention.map((item) => item.id))
        .toEqual([`question:${QUESTION_A}`]);
    });

    it("suppresses seen items on the finished payload too", async () => {
      const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
      const journalPath = appendMetaAndLanes(manifestPath);
      appendQuestion(journalPath, QUESTION_A, "which base?");
      // The lane's completion drives the fleet to `finished`.
      appendConductorJournalEntry(journalPath, {
        v: 1,
        kind: "event",
        at: "2026-07-04T10:02:00.000Z",
        event: {
          kind: "completion",
          at: "2026-07-04T10:02:00.000Z",
          taskId: "10000000-0000-4000-8000-000000000001",
          runStatus: "succeeded"
        }
      });

      const result = await handleFleetConductorCommand({
        command: "fleet:attend",
        flags: { manifest: manifestPath, seen: `question:${QUESTION_A}` },
        workspaceId,
        env: {}
      }) as { reason: string; openAttention: Array<{ id: string }>; openAttentionSuppressed: number };

      expect(result.reason).toBe("finished");
      expect(result.openAttention.map((item) => item.id)).not.toContain(`question:${QUESTION_A}`);
      expect(result.openAttentionSuppressed).toBe(1);
    });

    it("suppresses a stale non-empty pending snapshot after the authoritative point read answers it", async () => {
      vi.useFakeTimers();
      const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
      const journalPath = appendMetaAndLanes(manifestPath);

      // Freeze a non-empty pending snapshot, then answer the durable row. Supabase has exactly
      // this split: snapshot presence is not freshness evidence, so the point read must win.
      const store = new InMemoryHubStore(createDemoDataset());
      const delegated = store.delegateTask({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        instructions: "Lane under attend.",
        assignedActorId: "agent_codex",
        assignedSurface: "codex"
      });
      const asked = store.askDelegationQuestion({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        taskId: delegated.task.id,
        body: "which base?",
        proposedDefault: "main"
      });
      const staleSnapshot = structuredClone(store.snapshot());
      store.answerDelegationQuestion({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        messageId: asked.message.id,
        answer: "main",
        ownerOverride: true
      });
      appendQuestion(journalPath, asked.message.id, "which base?");
      let pointReads = 0;
      const staleSnapshotStore = {
        capabilities: { backendKind: "supabase" },
        snapshot: () => staleSnapshot,
        readWorkflowTaskPoint: (arg: never) => store.readWorkflowTaskPoint(arg),
        readDelegationMessagePoint: (arg: never) => {
          pointReads += 1;
          return store.readDelegationMessagePoint(arg);
        }
      } as unknown as Parameters<typeof handleFleetConductorCommand>[0]["store"];

      expect(staleSnapshot.delegationMessages.find((message) => message.id === asked.message.id)?.status)
        .toBe("pending");

      const pending = handleFleetConductorCommand({
        command: "fleet:attend",
        flags: { manifest: manifestPath, ttlMinutes: String(1 / 60) },
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        store: staleSnapshotStore
      });
      await vi.advanceTimersByTimeAsync(1_000);

      // The journal still lists it open, but the point read proves it terminal: no wake.
      const result = await pending as { reason: string; openAttention: unknown[]; openAttentionSuppressed: number };
      expect(result.reason).toBe("timeout");
      expect(result.openAttention).toEqual([]);
      expect(result.openAttentionSuppressed).toBe(1);
      expect(pointReads).toBe(1);
    });

    it("still wakes on a question the store shows STILL pending", async () => {
      const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
      const journalPath = appendMetaAndLanes(manifestPath);

      const store = new InMemoryHubStore(createDemoDataset());
      const delegated = store.delegateTask({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        instructions: "Lane under attend.",
        assignedActorId: "agent_codex",
        assignedSurface: "codex"
      });
      const asked = store.askDelegationQuestion({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        taskId: delegated.task.id,
        body: "which base?",
        proposedDefault: "main"
      });
      appendQuestion(journalPath, asked.message.id, "which base?");

      const result = await handleFleetConductorCommand({
        command: "fleet:attend",
        flags: { manifest: manifestPath },
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        store
      }) as { reason: string; openAttention: Array<{ id: string }>; openAttentionSuppressed: number };

      expect(result.reason).toBe("attention");
      expect(result.openAttention.map((item) => item.id)).toEqual([`question:${asked.message.id}`]);
      expect(result.openAttentionSuppressed).toBe(0);
    });

    it("throttles the question sweep and never re-reads a proven-terminal message", async () => {
      vi.useFakeTimers();
      const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
      const journalPath = appendMetaAndLanes(manifestPath);

      const store = new InMemoryHubStore(createDemoDataset());
      const delegated = store.delegateTask({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        instructions: "Lane under attend.",
        assignedActorId: "agent_codex",
        assignedSurface: "codex"
      });
      const pending = store.askDelegationQuestion({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        taskId: delegated.task.id,
        body: "still open?",
        proposedDefault: "main"
      });
      appendQuestion(journalPath, pending.message.id, "still open?");

      // Count store reads without mocking core internals: a thin pass-through wrapper.
      // Only the question sweep touches the store here — the journal read is pure filesystem.
      let sweeps = 0;
      const countingStore = {
        snapshot: () => {
          sweeps += 1;
          return store.snapshot();
        },
        capabilities: store.capabilities,
        readWorkflowTaskPoint: (arg: never) => store.readWorkflowTaskPoint(arg),
        readDelegationMessagePoint: (arg: never) => store.readDelegationMessagePoint(arg)
      } as unknown as Parameters<typeof handleFleetConductorCommand>[0]["store"];

      // --seen suppresses the wake so the loop keeps polling and the sweep cadence is visible.
      const attending = handleFleetConductorCommand({
        command: "fleet:attend",
        flags: { manifest: manifestPath, seen: `question:${pending.message.id}`, ttlMinutes: String(4 / 60) },
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        store: countingStore,
        pollIntervalMs: 100,
        questionRecheckMs: 1_000
      });
      await vi.advanceTimersByTimeAsync(4_000);
      const result = await attending as { reason: string; openAttentionSuppressed: number };

      expect(result.reason).toBe("timeout");
      // Suppressed by --seen, not by resolution: the question really is still pending.
      expect(result.openAttentionSuppressed).toBe(1);
      // ~40 journal polls at 100ms, but the sweep floor is 1s — so at most a handful of reads.
      expect(sweeps).toBeGreaterThan(0);
      expect(sweeps).toBeLessThanOrEqual(6);
    });

    it("degrades to journal-only suppression when no store is wired", async () => {
      const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
      const journalPath = appendMetaAndLanes(manifestPath);
      appendQuestion(journalPath, QUESTION_A, "which base?");

      const result = await handleFleetConductorCommand({
        command: "fleet:attend",
        flags: { manifest: manifestPath },
        workspaceId,
        env: {}
      }) as { reason: string; openAttention: Array<{ id: string }>; openAttentionSuppressed: number };

      expect(result.reason).toBe("attention");
      expect(result.openAttention.map((item) => item.id)).toEqual([`question:${QUESTION_A}`]);
      expect(result.openAttentionSuppressed).toBe(0);
    });
  });

  it("keeps blocking for seen attention until timeout", async () => {
    vi.useFakeTimers();
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    const journalPath = appendMetaAndLanes(manifestPath);
    appendQuestion(journalPath, "30000000-0000-4000-8000-000000000001", "which base?");
    const pending = handleFleetConductorCommand({
      command: "fleet:attend",
      flags: { manifest: manifestPath, seen: "question:30000000-0000-4000-8000-000000000001", ttlMinutes: String(1 / 60) },
      workspaceId
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toMatchObject({ reason: "timeout" });
  });

  it("returns finished without blocking even when completion attention is open", async () => {
    vi.useFakeTimers();
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    const journalPath = appendMetaAndLanes(manifestPath);
    appendConductorJournalEntry(journalPath, {
      v: 1,
      kind: "event",
      at: "2026-07-04T10:02:00.000Z",
      event: {
        kind: "completion",
        at: "2026-07-04T10:02:00.000Z",
        taskId: "10000000-0000-4000-8000-000000000001",
        runStatus: "succeeded"
      }
    });
    await expect(handleFleetConductorCommand({ command: "fleet:attend", flags: { manifest: manifestPath }, workspaceId })).resolves.toMatchObject({
      reason: "finished",
      phase: "finished"
    });
  });

  it("waits on an absent journal until timeout", async () => {
    vi.useFakeTimers();
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    const pending = handleFleetConductorCommand({
      command: "fleet:attend",
      flags: { manifest: manifestPath, ttlMinutes: String(1 / 60) },
      workspaceId
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toMatchObject({ reason: "timeout", openAttention: [] });
  });

  it("returns conductor-dead when the live pid has missed heartbeats for more than two minutes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-04T10:03:00.001Z"));
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    appendMetaAndLanes(manifestPath);
    const paths = conductorPathsForManifest(manifestPath);
    writeFileSync(paths.pidPath, JSON.stringify({
      pid: process.pid,
      startedAt: "2026-07-04T09:00:00.000Z",
      heartbeatAt: "2026-07-04T10:01:00.000Z"
    }), "utf8");

    await expect(handleFleetConductorCommand({
      command: "fleet:attend",
      flags: { manifest: manifestPath, ttlMinutes: "60" },
      workspaceId
    })).resolves.toMatchObject({
      reason: "conductor-dead",
      phase: "running",
      conductor: {
        pid: process.pid,
        pidAlive: true,
        heartbeatAgeMs: 120_001,
        stale: true,
        dead: true,
        reason: "heartbeat-stale"
      }
    });
  });

  it("returns interrupt when SIGINT arrives during a blocking poll", async () => {
    vi.useFakeTimers();
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    const pending = handleFleetConductorCommand({
      command: "fleet:attend",
      flags: { manifest: manifestPath, ttlMinutes: "60" },
      workspaceId
    });
    process.emit("SIGINT", "SIGINT");
    await expect(pending).resolves.toEqual({ reason: "interrupt" });
  });

  it("continues after a seen item resolves and wakes on a new attention item", async () => {
    vi.useFakeTimers();
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    const journalPath = appendMetaAndLanes(manifestPath);
    appendQuestion(journalPath, "30000000-0000-4000-8000-000000000001", "which base?");
    const pending = handleFleetConductorCommand({
      command: "fleet:attend",
      flags: { manifest: manifestPath, seen: "question:30000000-0000-4000-8000-000000000001", ttlMinutes: "1" },
      workspaceId,
      pollIntervalMs: 1_000
    });
    setTimeout(() => {
      appendConductorJournalEntry(journalPath, {
        v: 1,
        kind: "event",
        at: "2026-07-04T10:02:00.000Z",
        event: { kind: "question-resolved", at: "2026-07-04T10:02:00.000Z", messageId: "30000000-0000-4000-8000-000000000001" }
      });
    }, 500);
    setTimeout(() => {
      appendQuestion(journalPath, "30000000-0000-4000-8000-000000000002", "ship now?");
    }, 1_500);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(pending).resolves.toMatchObject({
      reason: "attention",
      resolvedCount: 1,
      openAttention: [expect.objectContaining({ id: "question:30000000-0000-4000-8000-000000000002" })]
    });
  });
});

// A `finished` wake has to say how the fleet ended: `phase` alone reads the same for a completed
// fleet and a halted one.
describe("fleet conductor attend outcome", () => {
  const LANE_TASK = "10000000-0000-4000-8000-000000000001";

  function appendEvent(journalPath: string, at: string, event: Extract<ConductorJournalEntry, { kind: "event" }>["event"]): void {
    appendConductorJournalEntry(journalPath, { v: 1, kind: "event", at, event });
  }

  async function attendNow(manifestPath: string, flags: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return await handleFleetConductorCommand({
      command: "fleet:attend", flags: { manifest: manifestPath, ...flags }, workspaceId, env: {}
    }) as Record<string, unknown>;
  }

  it("carries outcome halted and the halt reason when an operator halt finished the fleet", async () => {
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    const journalPath = appendMetaAndLanes(manifestPath);
    appendEvent(journalPath, "2026-07-04T10:01:00.000Z", { kind: "halt-requested", at: "2026-07-04T10:01:00.000Z", reason: "operator stop: wrong base" });
    appendEvent(journalPath, "2026-07-04T10:02:00.000Z", { kind: "completion", at: "2026-07-04T10:02:00.000Z", taskId: LANE_TASK, runStatus: "cancelled" });

    const result = await attendNow(manifestPath);

    expect(result).toMatchObject({ reason: "finished", phase: "finished", outcome: "halted", haltReason: "operator stop: wrong base" });
  });

  it("carries outcome halted and the derived reason when a lane gate failed", async () => {
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    const journalPath = conductorPathsForManifest(manifestPath).journalPath;
    appendConductorJournalEntry(journalPath, { ...meta(manifestPath), policy: parseConductorPolicy({ gates: { "lane-a": { command: "pnpm test" } } }) });
    appendEvent(journalPath, "2026-07-04T10:00:01.000Z", { kind: "lanes-registered", at: "2026-07-04T10:00:01.000Z", lanes: [{ laneId: "lane-a", taskId: LANE_TASK }] });
    appendEvent(journalPath, "2026-07-04T10:01:00.000Z", { kind: "completion", at: "2026-07-04T10:01:00.000Z", taskId: LANE_TASK, runStatus: "succeeded" });
    appendEvent(journalPath, "2026-07-04T10:02:00.000Z", { kind: "gate-finished", at: "2026-07-04T10:02:00.000Z", laneId: "lane-a", exitCode: 7 });

    const result = await attendNow(manifestPath);

    expect(result).toMatchObject({ reason: "finished", outcome: "halted", haltReason: "1 lane gate failed" });
  });

  it("carries outcome completed and no halt reason for a fleet that ran to the end", async () => {
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    const journalPath = appendMetaAndLanes(manifestPath);
    appendEvent(journalPath, "2026-07-04T10:02:00.000Z", { kind: "completion", at: "2026-07-04T10:02:00.000Z", taskId: LANE_TASK, runStatus: "succeeded" });

    const result = await attendNow(manifestPath);

    expect(result).toMatchObject({ reason: "finished", phase: "finished", outcome: "completed" });
    expect(Object.hasOwn(result, "haltReason")).toBe(false);
  });

  it("carries the pending halt reason but no outcome while the fleet is still halting", async () => {
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    const journalPath = appendMetaAndLanes(manifestPath);
    appendQuestion(journalPath, "30000000-0000-4000-8000-000000000001", "which base?");
    appendEvent(journalPath, "2026-07-04T10:01:30.000Z", { kind: "halt-requested", at: "2026-07-04T10:01:30.000Z", reason: "operator stop" });

    const result = await attendNow(manifestPath);

    expect(result).toMatchObject({ reason: "attention", phase: "halting", haltReason: "operator stop" });
    expect(Object.hasOwn(result, "outcome")).toBe(false);
  });

  it("carries neither on an attention wake of a running fleet", async () => {
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    const journalPath = appendMetaAndLanes(manifestPath);
    appendQuestion(journalPath, "30000000-0000-4000-8000-000000000001", "which base?");

    const result = await attendNow(manifestPath);

    expect(result).toMatchObject({ reason: "attention", phase: "running" });
    expect(Object.hasOwn(result, "outcome")).toBe(false);
    expect(Object.hasOwn(result, "haltReason")).toBe(false);
  });

  it.each([
    ["a running fleet", true],
    ["an absent journal", false]
  ])("carries neither on a timeout of %s", async (_label, withJournal) => {
    vi.useFakeTimers();
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    if (withJournal) appendMetaAndLanes(manifestPath);
    const pending = attendNow(manifestPath, { ttlMinutes: String(1 / 60) });
    await vi.advanceTimersByTimeAsync(1_000);

    const result = await pending;

    expect(result).toMatchObject({ reason: "timeout" });
    expect(Object.hasOwn(result, "outcome")).toBe(false);
    expect(Object.hasOwn(result, "haltReason")).toBe(false);
  });
});

describe("fleet conductor halt verb", () => {
  it("writes a halt control file with a bare env", async () => {
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    const paths = conductorPathsForManifest(manifestPath);
    const result = await handleFleetConductorCommand({ command: "fleet:halt", flags: { manifest: manifestPath, reason: "operator stop" }, workspaceId, env: {} });
    expect(result).toMatchObject({
      requested: true,
      reason: "operator stop",
      controlPath: paths.controlPath,
      // The note states the durable ordering the daemon actually implements:
      // journal first, stamp second, so a crash in the gap cannot lose the halt.
      note: expect.stringMatching(/journals this halt before stamping.*cannot lose it/)
    });
    expect(existsSync(paths.controlPath)).toBe(true);
    expect(readConductorControl(paths.controlPath)).toEqual({
      v: 2,
      halt: { reason: "operator stop", requestedAt: expect.any(String) }
    });
  });

  it("clears the halt tombstone idempotently without requiring a reason", async () => {
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    const paths = conductorPathsForManifest(manifestPath);
    await handleFleetConductorCommand({ command: "fleet:halt", flags: { manifest: manifestPath, reason: "operator stop" }, workspaceId });

    await expect(handleFleetConductorCommand({ command: "fleet:halt", flags: { manifest: manifestPath, clear: true }, workspaceId })).resolves.toEqual({
      cleared: true,
      controlPath: paths.controlPath
    });
    await expect(handleFleetConductorCommand({ command: "fleet:halt", flags: { manifest: manifestPath, clear: true }, workspaceId })).resolves.toEqual({
      cleared: true,
      controlPath: paths.controlPath
    });
    expect(readConductorControl(paths.controlPath)).toEqual({ v: 2 });
  });

  it("reissues an unconsumed halt with a fresh requestedAt", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-04T10:00:00.000Z"));
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    await handleFleetConductorCommand({ command: "fleet:halt", flags: { manifest: manifestPath, reason: "first" }, workspaceId });
    const first = readConductorControl(conductorPathsForManifest(manifestPath).controlPath);

    vi.setSystemTime(new Date("2026-07-04T10:00:01.000Z"));
    await handleFleetConductorCommand({ command: "fleet:halt", flags: { manifest: manifestPath, reason: "second" }, workspaceId });
    const second = readConductorControl(conductorPathsForManifest(manifestPath).controlPath);

    expect(second.halt).toMatchObject({ reason: "second", requestedAt: "2026-07-04T10:00:01.000Z" });
    expect(second.halt?.requestedAt).not.toBe(first.halt?.requestedAt);
    expect(second.halt?.consumedAt).toBeUndefined();
  });

  it("rejects an empty halt reason", async () => {
    const manifestPath = writeManifest({ fanOutGroupId: "fog-1" });
    await expect(handleFleetConductorCommand({ command: "fleet:halt", flags: { manifest: manifestPath, reason: "  " }, workspaceId })).rejects.toThrow(
      /requires a non-empty --reason/
    );
  });
});

it("fleet attend retains packs for suppressed questions and keeps every original answer ID", async () => {
  const manifestPath = writeManifest({ fanOutGroupId: "fixture_packs" });
  const journalPath = appendMetaAndLanes(manifestPath);
  const store = new InMemoryHubStore(createDemoDataset());
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
  const { task } = store.delegateTask({ ...scope, actorId: "agent_codex", surface: "codex", instructions: "Attend pack fixture", assignedActorId: "agent_codex" });
  store.snapshot().workflowTasks.find((row) => row.id === task.id)!.version = 1;
  const decisionRoot = { ...scope, kind: "workflow-task", id: task.id, version: 1 };
  const messages = ["a", "b"].map((key) => store.askDelegationQuestion({ ...scope, actorId: "agent_codex", surface: "codex", taskId: task.id,
    body: "Choose channel", options: ["stable", "beta"], proposedDefault: "stable", metadata: { decisionRoot }, idempotencyKey: key }).message);
  for (const message of messages) appendQuestion(journalPath, message.id, message.body);
  const result = await handleFleetConductorCommand({ command: "fleet:attend", ...scope, actorId: "agent_codex", store,
    flags: { manifest: manifestPath, seen: `question:${messages[0]!.id}` }, env: {} }) as any;
  expect(result.openAttention.map((item: any) => item.messageId)).toEqual([messages[1]!.id]);
  expect(result.suppressedAttention.map((item: any) => item.messageId)).toEqual([messages[0]!.id]);
  expect(result.questionPacks[0]?.messageIds).toEqual(messages.map((message) => message.id).sort());
  expect(store.snapshot().delegationMessages.every((message) => message.status === "pending")).toBe(true);
});

describe("fleet run refusals never let a caller-supplied value pick the verdict", () => {
  async function refusal(flags: Record<string, unknown>): Promise<unknown> {
    return handleFleetConductorCommand({
      command: "fleet:run",
      flags: { projectRoot: root, ...flags },
      workspaceId,
      projectId,
      actorId,
      env: durableStoreEnv,
      spawnDaemon: livePidfileFromLogSpawner([])
    }).then(() => undefined, (error: unknown) => error);
  }

  it.each(["ref-503", "timeout"])("answers an unresolvable base commit %s as a non-retryable refusal", async (ref) => {
    const { programPath } = initializeProgramRepository();
    const problem = asCliProblem(await refusal({ program: programPath, baseCommit: ref }));
    expect(problem).toMatchObject({ retryable: false });
    expect(problem.code).not.toBe("backend_unavailable");
  });

  it.each(["input-503", "timeout"])("answers --input %s that is not JSON as a non-retryable refusal", async (value) => {
    const programPath = join(root, "program.mjs");
    writeFileSync(programPath, "export default async function() {}\n", "utf8");
    const problem = asCliProblem(await refusal({ program: programPath, input: value }));
    expect(problem).toMatchObject({ retryable: false });
    expect(problem.code).not.toBe("backend_unavailable");
  });
});
