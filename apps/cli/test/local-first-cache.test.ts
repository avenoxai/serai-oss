import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  createEmptyDataset,
  createReceipt,
  DEFAULT_TUNING,
  InMemoryHubStore,
  loadMirrorSnapshot,
  mirrorSnapshotContractHash,
  MIRROR_PROJECTION_VERSION,
  MirrorSnapshotStore,
  persistMirrorSnapshot,
  resolveWorkspaceTuning
} from "@serai/core";
import {
  createHookExecutionContext,
  planHookEvaluation,
  type HookExecutionContext
} from "@serai/core/hook";
import {
  agentConfigDir,
  daemonPidfilePath,
  resolveSeraiCacheDir,
  ensureSeraiCacheGitignore,
  seraiCacheGitignored,
  cacheGitignoreEntry,
  syncScopeRegistryPath
} from "../src/agent-config.js";
import { finalizeHookMirror, type HookStore } from "../src/harness-hook-core.js";
import { UNSUPERVISED_OUTBOX_NOTE_STAMP_FILE } from "../src/sync-daemon-ensure.js";
import {
  invalidateSessionStartMirrorForHarnessProfileChange,
  invalidateSessionStartMirrorForTuningChange,
  isMirrorHookCommand
} from "../src/runtime-store.js";
import { shouldUseFullRuntimeFallbackForHook } from "../src/runtime-store-hook.js";
import { isLocalReadOnlyDiagnosticCommand, isLocalSurfaceTokenCommand } from "../src/harness-hook.js";
import { cliDispatchHydrationOptionsForLabel } from "../src/dispatch/helpers.js";

// The hot-path contract: constant-fire hooks read the local mirror (zero network).
// hook-start still seeds from the network store; plain session-start may choose a warm mirror
// in runtime-store.ts, but isMirrorHookCommand remains the hook-only switch.
describe("isMirrorHookCommand", () => {
  it.each([
    "hook-prompt",
    "hook-pretool",
    "hook-permission-request",
    "hook-posttool",
    "hook-stop",
    "hook-precompact",
    "hook-subagent-start",
    "hook-subagent-stop",
    "hook-postcompact"
  ])("opts %s into the local-first mirror store", (command) => {
    // argv mirrors a real process: ["node", "hub", <command>, ...flags].
    expect(isMirrorHookCommand(["/usr/bin/node", "hub", command, "--json"])).toBe(true);
  });

  it("never mirrors legacy hook-start — that verb seeds the mirror from the real store", () => {
    expect(isMirrorHookCommand(["node", "hub", "hook-start", "--surface", "codex"])).toBe(false);
  });

  it.each(["hook-stop", "hook-precompact"])(
    "keeps explicit session-scoped closeout skill outcomes on the bounded local mirror for %s",
    (command) => {
      expect(isMirrorHookCommand(["node", "hub", command, "--session", "sess_closeout", "--skillOutcomes", "[{\"slug\":\"serai-skill-forge\",\"outcome\":\"neutral\"}]"])).toBe(true);
      expect(isMirrorHookCommand(["node", "hub", command, "--session=sess_closeout", "--skillOutcomes=[{\"slug\":\"serai-skill-forge\",\"outcome\":\"neutral\"}]"])).toBe(true);
    }
  );

  it.each(["connect", "doctor", "sync-tick", "status", "context", "update"])(
    "leaves non-hook command %s on the network store",
    (command) => {
      expect(isMirrorHookCommand(["node", "hub", command])).toBe(false);
    }
  );

  it("returns false for argv with no recognizable subcommand", () => {
    expect(isMirrorHookCommand(["node", "hub", "--help"])).toBe(false);
  });
});

describe("closeout hydration bound", () => {
  // hook-session-end is the CD-7 genuine-closeout verb. It was added as a fourth closeout command
  // but missed the (then inline) guard, which made it the ONLY closeout that failed closed: without
  // the bound it inherits CLI_DISPATCH_REQUIRED_REFRESH_SECTIONS, so a transient read error on any
  // of host/execution/executionControl/executionEvents aborts the whole refresh and throws out of
  // the closeout, where the identical hook-stop degrades and completes.
  it.each([
    ["hook-stop", "Stop"],
    ["hook-session-end", "Stop"],
    ["hook-precompact", "PreCompact"]
  ])("bounds %s when the local mirror is unavailable", (command, eventName) => {
    const options = cliDispatchHydrationOptionsForLabel(command, { eventName });
    expect(options).toMatchObject({
      requiredSections: ["kernel"],
      hydrationBudgetMs: 8_000,
      quietDegrade: true
    });
    // "Bounded" has to mean a real facet list. An undefined `sections` means hydrate the WHOLE
    // workspace — the opposite of the bound — and the closeout branch is exactly where that can slip
    // through, because a closeout verb with no core diet-map entry depends on the fallback net.
    expect(Array.isArray(options.sections)).toBe(true);
    expect((options.sections ?? []).length).toBeGreaterThan(0);
    // And without an eventName — the shape dispatch actually uses when it has no hook payload to
    // derive one from. This is the case that regressed: the diet map has no hook-session-end entry,
    // so only the fallback net supplies a facet list here.
    const bare = cliDispatchHydrationOptionsForLabel(command, {});
    expect(Array.isArray(bare.sections)).toBe(true);
    expect((bare.sections ?? []).length).toBeGreaterThan(0);
  });

  it("does not bound a non-closeout hook verb", () => {
    const options = cliDispatchHydrationOptionsForLabel("hook-prompt", { eventName: "UserPromptSubmit" });
    expect(options.hydrationBudgetMs).toBeUndefined();
    expect(options.quietDegrade).toBeUndefined();
    expect(options.requiredSections).not.toEqual(["kernel"]);
  });
});

// F6: the surface agent token authenticates these LOCAL-only verbs without a hub JWT on the mirror
// backend. The bypass (index.ts authenticateRequest + harness-hook-core) is gated on this predicate.
describe("isLocalSurfaceTokenCommand", () => {
  it.each([
    "session-start",
    "start",
    "skill-forge",
    "scratchpad",
    // every hook event, including hook-start — for hook-start the caller's backendKind !== "mirror"
    // guard keeps it on the network store, so listing it here is harmless.
    "hook-start",
    "hook-prompt",
    "hook-pretool",
    "hook-permission-request",
    "hook-posttool",
    "hook-stop",
    "hook-precompact",
    "hook-postcompact",
    "hook-subagent-start",
    "hook-subagent-stop"
  ])("treats %s as a local surface-token verb (no hub JWT demanded)", (command) => {
    expect(isLocalSurfaceTokenCommand(command)).toBe(true);
  });

  it.each([
    "invoke-tool",
    "tools",
    "approval",
    "memory",
    "version",
    "checkpoint",
    "register-mcp",
    "doctor",
    "status",
    "connect"
  ])("does NOT bypass for non-local verb %s (still requires a hub token when required)", (command) => {
    expect(isLocalSurfaceTokenCommand(command)).toBe(false);
  });
});

describe("isLocalReadOnlyDiagnosticCommand", () => {
  it.each([
    ["doctor", {}],
    ["doctor", { deep: false, probe: false }],
    ["fleet:doctor", {}]
  ])("allows local-only diagnostic %s %o", (command, flags) => {
    expect(isLocalReadOnlyDiagnosticCommand(command, flags)).toBe(true);
  });

  it("treats an omitted flag bag as a shallow invocation", () => {
    expect(isLocalReadOnlyDiagnosticCommand("doctor")).toBe(true);
    expect(isLocalReadOnlyDiagnosticCommand("fleet:doctor")).toBe(true);
  });

  it.each([
    ["doctor", { deep: true }],
    ["doctor", { probe: true }],
    ["doctor", { deep: true, probe: true }],
    ["fleet:hosts", { check: true }],
    ["fleet:hosts", {}],
    ["fleet:launch", {}],
    ["fleet:status", {}],
    ["status", {}],
    ["invoke-tool", {}],
    ["Doctor", {}],
    [" doctor", {}],
    ["fleet:doctor ", {}],
    ["", {}]
  ])("rejects network, mutation, or malformed diagnostic %j %o", (command, flags) => {
    expect(isLocalReadOnlyDiagnosticCommand(command, flags)).toBe(false);
  });
});

describe("resolveSeraiCacheDir", () => {
  let root: string;
  // Captured once before any test mutates the environment.
  const saved = {
    cacheDir: process.env.SERAI_CACHE_DIR,
    cachePath: process.env.SERAI_CONTEXT_CACHE_PATH
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "serai-cache-dir-"));
    delete process.env.SERAI_CACHE_DIR;
    delete process.env.SERAI_CONTEXT_CACHE_PATH;
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    if (saved.cacheDir === undefined) delete process.env.SERAI_CACHE_DIR;
    else process.env.SERAI_CACHE_DIR = saved.cacheDir;
    if (saved.cachePath === undefined) delete process.env.SERAI_CONTEXT_CACHE_PATH;
    else process.env.SERAI_CONTEXT_CACHE_PATH = saved.cachePath;
  });

  it("resolves the cache beside a bound project's .serai/config.json", () => {
    mkdirSync(join(root, "repo", ".serai"), { recursive: true });
    mkdirSync(join(root, "repo", ".git"), { recursive: true });
    writeFileSync(join(root, "repo", ".serai", "config.json"), "{}");
    mkdirSync(join(root, "repo", "apps", "cli"), { recursive: true });
    // Walks up from a nested package dir to the binding, then sits beside it.
    expect(resolveSeraiCacheDir(join(root, "repo", "apps", "cli"))).toBe(
      join(root, "repo", ".serai", "cache")
    );
  });

  it("shares one cache across linked worktrees with the exact same binding", () => {
    const primaryRoot = join(root, "repo");
    const worktreeRoot = join(root, "worktree");
    const worktreeGitDir = join(primaryRoot, ".git", "worktrees", "lane");
    const binding = `${JSON.stringify({ workspace: "ws_same", project: "proj_same", schemaVersion: 1 })}\n`;
    mkdirSync(worktreeGitDir, { recursive: true });
    mkdirSync(join(primaryRoot, ".serai"), { recursive: true });
    mkdirSync(join(worktreeRoot, ".serai"), { recursive: true });
    writeFileSync(join(worktreeGitDir, "commondir"), "../..\n");
    writeFileSync(join(worktreeRoot, ".git"), `gitdir: ${worktreeGitDir}\n`);
    writeFileSync(join(primaryRoot, ".serai", "config.json"), binding);
    writeFileSync(join(worktreeRoot, ".serai", "config.json"), binding);

    expect(resolveSeraiCacheDir(worktreeRoot)).toBe(join(primaryRoot, ".serai", "cache"));
    expect(resolveSeraiCacheDir(primaryRoot)).toBe(join(primaryRoot, ".serai", "cache"));
  });

  it("keeps a linked worktree cache isolated when its binding diverges", () => {
    const primaryRoot = join(root, "repo");
    const worktreeRoot = join(root, "worktree");
    const worktreeGitDir = join(primaryRoot, ".git", "worktrees", "lane");
    mkdirSync(worktreeGitDir, { recursive: true });
    mkdirSync(join(primaryRoot, ".serai"), { recursive: true });
    mkdirSync(join(worktreeRoot, ".serai"), { recursive: true });
    writeFileSync(join(worktreeGitDir, "commondir"), "../..\n");
    writeFileSync(join(worktreeRoot, ".git"), `gitdir: ${worktreeGitDir}\n`);
    writeFileSync(
      join(primaryRoot, ".serai", "config.json"),
      `${JSON.stringify({ workspace: "ws_primary", project: "proj_primary", schemaVersion: 1 })}\n`
    );
    writeFileSync(
      join(worktreeRoot, ".serai", "config.json"),
      `${JSON.stringify({ workspace: "ws_other", project: "proj_other", schemaVersion: 1 })}\n`
    );

    expect(resolveSeraiCacheDir(worktreeRoot)).toBe(join(worktreeRoot, ".serai", "cache"));
  });

  it("returns undefined for an unbound dir so the runtime keeps the network store", () => {
    mkdirSync(join(root, "loose"), { recursive: true });
    expect(resolveSeraiCacheDir(join(root, "loose"))).toBeUndefined();
  });

  it("honors SERAI_CACHE_DIR as an absolute override even with a binding present", () => {
    process.env.SERAI_CACHE_DIR = join(root, "custom-cache");
    mkdirSync(join(root, "repo", ".serai"), { recursive: true });
    mkdirSync(join(root, "repo", ".git"), { recursive: true });
    writeFileSync(join(root, "repo", ".serai", "config.json"), "{}");
    expect(resolveSeraiCacheDir(join(root, "repo"))).toBe(resolve(join(root, "custom-cache")));
  });

  it.each(["off", "0", "false", "disabled", "OFF"])(
    "disables the cache (undefined) when SERAI_CONTEXT_CACHE_PATH=%s, even over a binding and override",
    (value) => {
      process.env.SERAI_CONTEXT_CACHE_PATH = value;
      process.env.SERAI_CACHE_DIR = join(root, "custom");
      mkdirSync(join(root, "repo", ".serai"), { recursive: true });
      writeFileSync(join(root, "repo", ".serai", "config.json"), "{}");
      expect(resolveSeraiCacheDir(join(root, "repo"))).toBeUndefined();
    }
  );
});

describe("ensureSeraiCacheGitignore", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "serai-gitignore-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("creates .gitignore with the cache entry when none exists", () => {
    const result = ensureSeraiCacheGitignore(root);
    expect(result.action).toBe("created");
    expect(result.path).toBe(join(root, ".gitignore"));
    expect(readFileSync(join(root, ".gitignore"), "utf8")).toBe(".serai/cache/\n");
  });

  it("appends the entry to an existing .gitignore without rewriting prior lines", () => {
    writeFileSync(join(root, ".gitignore"), "node_modules/\ndist/\n");
    const result = ensureSeraiCacheGitignore(root);
    expect(result.action).toBe("appended");
    expect(readFileSync(join(root, ".gitignore"), "utf8")).toBe(
      "node_modules/\ndist/\n.serai/cache/\n"
    );
  });

  it("inserts a separating newline when the file lacks a trailing one", () => {
    writeFileSync(join(root, ".gitignore"), "node_modules/");
    ensureSeraiCacheGitignore(root);
    expect(readFileSync(join(root, ".gitignore"), "utf8")).toBe("node_modules/\n.serai/cache/\n");
  });

  it("is idempotent — a second call reports present and leaves the file byte-identical", () => {
    ensureSeraiCacheGitignore(root);
    const afterFirst = readFileSync(join(root, ".gitignore"), "utf8");
    const result = ensureSeraiCacheGitignore(root);
    expect(result.action).toBe("present");
    expect(readFileSync(join(root, ".gitignore"), "utf8")).toBe(afterFirst);
  });

  it("treats a slashless `.serai/cache` entry as already present", () => {
    writeFileSync(join(root, ".gitignore"), ".serai/cache\n");
    const result = ensureSeraiCacheGitignore(root);
    expect(result.action).toBe("present");
    expect(readFileSync(join(root, ".gitignore"), "utf8")).toBe(".serai/cache\n");
  });
});

describe("seraiCacheGitignored", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "serai-gitignore-check-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("is false when no .gitignore exists", () => {
    expect(seraiCacheGitignored(root)).toBe(false);
  });

  it("is false when .gitignore omits the cache entry", () => {
    writeFileSync(join(root, ".gitignore"), "node_modules/\n");
    expect(seraiCacheGitignored(root)).toBe(false);
  });

  it("is true once ensureSeraiCacheGitignore has planted the entry", () => {
    ensureSeraiCacheGitignore(root);
    expect(seraiCacheGitignored(root)).toBe(true);
  });

  it("accepts both the trailing-slash and slashless forms", () => {
    writeFileSync(join(root, ".gitignore"), ".serai/cache\n");
    expect(seraiCacheGitignored(root)).toBe(true);
  });
});

describe("cacheGitignoreEntry", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "serai-cache-entry-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("returns the default-shaped entry for the default in-repo cache location", () => {
    expect(cacheGitignoreEntry(root, join(root, ".serai", "cache"))).toBe(".serai/cache/");
  });

  it("returns a repo-relative POSIX entry for an in-repo override", () => {
    expect(cacheGitignoreEntry(root, join(root, "local-cache"))).toBe("local-cache/");
    expect(cacheGitignoreEntry(root, join(root, "tmp", "cache"))).toBe("tmp/cache/");
  });

  it("returns undefined for an out-of-tree cache dir (nothing to ignore)", () => {
    const outside = mkdtempSync(join(tmpdir(), "serai-outside-"));
    try {
      expect(cacheGitignoreEntry(root, outside)).toBeUndefined();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("returns undefined for the repo root itself or an undefined cache dir", () => {
    expect(cacheGitignoreEntry(root, root)).toBeUndefined();
    expect(cacheGitignoreEntry(root, undefined)).toBeUndefined();
  });
});

describe("cache hygiene honors a SERAI_CACHE_DIR override", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "serai-cache-override-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("plants the override path's entry, not just the default .serai/cache/", () => {
    const cacheDir = join(root, "local-cache");
    const entry = cacheGitignoreEntry(root, cacheDir);
    expect(entry).toBe("local-cache/");

    const result = ensureSeraiCacheGitignore(root, entry);
    expect(result.action).toBe("created");
    // Before the override was honored, this planted ".serai/cache/" and left the real
    // in-repo cache commit-eligible.
    expect(readFileSync(join(root, ".gitignore"), "utf8")).toBe("local-cache/\n");
  });

  it("doctor flags the override dir even when only the default entry is present", () => {
    const cacheDir = join(root, "local-cache");
    const entry = cacheGitignoreEntry(root, cacheDir);
    // A .gitignore that ignores only the default does NOT cover the override dir.
    writeFileSync(join(root, ".gitignore"), ".serai/cache/\n");
    expect(seraiCacheGitignored(root, entry)).toBe(false);
    // Default check still reports true, which is exactly why checking only the default
    // hid the problem.
    expect(seraiCacheGitignored(root)).toBe(true);

    // Once the override entry is planted, doctor reports it ignored.
    ensureSeraiCacheGitignore(root, entry);
    expect(seraiCacheGitignored(root, entry)).toBe(true);
  });

  it("falls back to the default entry when the override points outside the repo", () => {
    const outside = mkdtempSync(join(tmpdir(), "serai-cache-out-"));
    try {
      // Out-of-tree override → cacheGitignoreEntry undefined → default entry used.
      const entry = cacheGitignoreEntry(root, join(outside, "cache"));
      expect(entry).toBeUndefined();
      const result = ensureSeraiCacheGitignore(root, entry);
      expect(readFileSync(join(root, ".gitignore"), "utf8")).toBe(".serai/cache/\n");
      expect(result.action).toBe("created");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

// Regression for the divergent-tuningVersion bug: hook-start (finalizeHookMirror)
// and the sync daemon write into the SAME cache dir. The daemon already stamps
// resolveWorkspaceTuning(...).tuningVersion; hook-start used to hardcode
// DEFAULT_TUNING.tuningVersion, so an override-bearing workspace got two different
// tuningVersion + contractHash values by last-writer. Both writers must resolve the
// active workspace tuning identically.
describe("finalizeHookMirror tuningVersion", () => {
  const WORKSPACE_ID = "ws_demo";
  const PROJECT_ID = "proj_serai";
  const ACTOR_ID = "agent_codex";
  const DECIDER_ID = "user_avenox";
  let root: string;
  const savedEnv = {
    cacheDir: process.env.SERAI_CACHE_DIR,
    cachePath: process.env.SERAI_CONTEXT_CACHE_PATH,
    storeMode: process.env.SERAI_STORE_MODE,
    home: process.env.HOME
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "serai-finalize-mirror-"));
    process.env.SERAI_CACHE_DIR = join(root, "cache");
    delete process.env.SERAI_CONTEXT_CACHE_PATH;
    delete process.env.SERAI_STORE_MODE;
    // Point the daemon plumbing at a throwaway HOME and pre-plant a "live" pidfile
    // (this test process's own pid, empty heartbeat) so ensureSyncDaemon sees a live
    // daemon and never spawns a real detached `hub sync-daemon` subprocess.
    const home = join(root, "home");
    mkdirSync(agentConfigDir(home), { recursive: true });
    writeFileSync(
      daemonPidfilePath(home),
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), heartbeatAt: "" })
    );
    process.env.HOME = home;
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    for (const [key, value] of [
      ["SERAI_CACHE_DIR", savedEnv.cacheDir],
      ["SERAI_CONTEXT_CACHE_PATH", savedEnv.cachePath],
      ["SERAI_STORE_MODE", savedEnv.storeMode],
      ["HOME", savedEnv.home]
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function sessionExecutionContext(store: HookStore, tuning = DEFAULT_TUNING): HookExecutionContext {
    const plan = planHookEvaluation(store.snapshot(), {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex",
      eventName: "SessionStart"
    });
    return createHookExecutionContext(plan, tuning);
  }

  async function storeWithActiveOverride(): Promise<{
    store: HookStore;
    expectedTuningVersion: string;
    executionContext: HookExecutionContext;
  }> {
    const store = new InMemoryHubStore(createDemoDataset());
    const proposed = await store.proposeWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex",
      values: { "embedding.defaultBatchConcurrency": 3 },
      reason: "bench candidate"
    });
    store.decideApproval({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      approvalId: proposed.approval.id,
      decision: "approved",
      decidedBy: DECIDER_ID,
      ownerOverride: true
    });
    await store.activateWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      revisionId: proposed.override.id,
      approvalId: proposed.approval.id!
    });
    // The resolved version carries the active revision suffix, matching the daemon.
    const resolved = await resolveWorkspaceTuning(store, WORKSPACE_ID);
    const expectedTuningVersion = `${DEFAULT_TUNING.tuningVersion}+ws.${proposed.override.revision}`;
    expect(resolved.tuningVersion).toBe(expectedTuningVersion);
    expect(expectedTuningVersion).not.toBe(DEFAULT_TUNING.tuningVersion);
    const hookStore = store as unknown as HookStore;
    return {
      store: hookStore,
      expectedTuningVersion,
      executionContext: sessionExecutionContext(hookStore, resolved)
    };
  }

  it("stamps the resolved workspace tuningVersion (not DEFAULT_TUNING) into the hook-start snapshot header", async () => {
    const { store, expectedTuningVersion, executionContext } = await storeWithActiveOverride();

    await finalizeHookMirror(
      store,
      "hook-start",
      "codex",
      { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID },
      process.cwd(),
      executionContext
    );

    const snapshot = JSON.parse(readFileSync(join(root, "cache", "snapshot.json"), "utf8")) as {
      tuningVersion: string;
      contractHash: string;
    };
    // The header must carry the override-resolved version, identical to what the
    // sync daemon (sync-daemon.ts) writes — not the unscoped DEFAULT_TUNING value.
    expect(snapshot.tuningVersion).toBe(expectedTuningVersion);
    expect(snapshot.tuningVersion).not.toBe(DEFAULT_TUNING.tuningVersion);
    // contractHash is derived from projectionVersion+tuningVersion, so it must match
    // the daemon's derivation over the SAME resolved tuningVersion.
    expect(snapshot.contractHash).toBe(
      mirrorSnapshotContractHash({ projectionVersion: MIRROR_PROJECTION_VERSION, tuningVersion: expectedTuningVersion })
    );
  });

  it("keeps the invocation snapshot when tuning advances before mirror finalization", async () => {
    const { store, expectedTuningVersion, executionContext } = await storeWithActiveOverride();
    const mutableStore = store as unknown as InMemoryHubStore;
    const second = await mutableStore.proposeWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex",
      values: { "embedding.defaultBatchConcurrency": 4 },
      reason: "adversarial post-assembly activation"
    });
    mutableStore.decideApproval({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      approvalId: second.approval.id,
      decision: "approved",
      decidedBy: DECIDER_ID,
      ownerOverride: true
    });
    await mutableStore.activateWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      revisionId: second.override.id,
      approvalId: second.approval.id
    });
    expect((await resolveWorkspaceTuning(mutableStore, WORKSPACE_ID)).tuningVersion)
      .not.toBe(expectedTuningVersion);

    await finalizeHookMirror(
      store,
      "hook-start",
      "codex",
      { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID },
      process.cwd(),
      executionContext
    );

    expect(loadMirrorSnapshot(join(root, "cache"))?.tuningVersion).toBe(expectedTuningVersion);
  });

  it("does not re-stamp a warm mirror snapshot but advances a network-sourced snapshot", async () => {
    const t0 = new Date("2026-07-11T10:00:00.000Z");
    const t1 = new Date("2026-07-11T10:05:00.000Z");
    const t2 = new Date("2026-07-11T10:06:00.000Z");
    vi.useFakeTimers();
    try {
      vi.setSystemTime(t0);
      persistMirrorSnapshot(
        join(root, "cache"),
        createDemoDataset(),
        { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID }
      );
      const warmStore = new MirrorSnapshotStore(createEmptyDataset(), join(root, "cache"), {
        expectedScope: { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID },
        clone: false
      });

      vi.setSystemTime(t1);
      await finalizeHookMirror(warmStore, "hook-start", "codex", {
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID
      });
      expect(loadMirrorSnapshot(join(root, "cache"))?.syncedAt).toBe(t0.toISOString());

      vi.setSystemTime(t2);
      const networkStore = new InMemoryHubStore(createDemoDataset()) as unknown as HookStore;
      await finalizeHookMirror(networkStore, "hook-start", "codex", {
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID
      }, process.cwd(), sessionExecutionContext(networkStore));
      expect(loadMirrorSnapshot(join(root, "cache"))?.syncedAt).toBe(t2.toISOString());
    } finally {
      vi.useRealTimers();
    }
  });
});

// REFRESH-TIMEOUT-0925 F4. The SessionStart seed publishes whatever its network store holds. A
// degraded hydration holds nothing for the degraded facets in a fresh hook process, and a snapshot
// that carries a facet forward holds that facet's last rows actually read plus the marker saying so.
// Either way the seed must leave the daemon's snapshot byte-for-byte alone.
describe("finalizeHookMirror publishes only what SessionStart read", () => {
  const WORKSPACE_ID = "ws_demo";
  const PROJECT_ID = "proj_serai";
  const SCOPE = { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID };
  const T0 = new Date("2026-09-25T14:00:00.000Z");
  const T1 = new Date("2026-09-25T14:05:00.000Z");
  let root: string;
  const savedEnv = {
    cacheDir: process.env.SERAI_CACHE_DIR,
    cachePath: process.env.SERAI_CONTEXT_CACHE_PATH,
    storeMode: process.env.SERAI_STORE_MODE,
    home: process.env.HOME
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "serai-finalize-honest-"));
    process.env.SERAI_CACHE_DIR = join(root, "cache");
    delete process.env.SERAI_CONTEXT_CACHE_PATH;
    delete process.env.SERAI_STORE_MODE;
    // A live pidfile (this process) so ensureSyncDaemon never spawns a real daemon.
    const home = join(root, "home");
    mkdirSync(agentConfigDir(home), { recursive: true });
    writeFileSync(
      daemonPidfilePath(home),
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), heartbeatAt: "" })
    );
    process.env.HOME = home;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
    for (const [key, value] of [
      ["SERAI_CACHE_DIR", savedEnv.cacheDir],
      ["SERAI_CONTEXT_CACHE_PATH", savedEnv.cachePath],
      ["SERAI_STORE_MODE", savedEnv.storeMode],
      ["HOME", savedEnv.home]
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const snapshotPath = () => join(root, "cache", "snapshot.json");

  /** The daemon's last good publication: the demo rows, optionally marking facets stale. */
  function publishDaemonSnapshot(staleFacets?: Array<{ facet: string; since: string }>): Buffer {
    persistMirrorSnapshot(join(root, "cache"), createDemoDataset(), SCOPE, staleFacets ? { staleFacets } : {});
    return readFileSync(snapshotPath());
  }

  /** A fresh hook process's network store: nothing in memory beyond what it hydrated. */
  function sessionStartStore(lastHydrationDegrade?: { facets: string[]; reason?: string }): {
    store: HookStore;
    executionContext: HookExecutionContext;
  } {
    const store = new InMemoryHubStore(createEmptyDataset()) as unknown as HookStore;
    if (lastHydrationDegrade) store.lastHydrationDegrade = lastHydrationDegrade;
    const plan = planHookEvaluation(createDemoDataset(), {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: "agent_codex",
      surface: "codex",
      eventName: "SessionStart"
    });
    return { store, executionContext: createHookExecutionContext(plan, DEFAULT_TUNING) };
  }

  it("leaves the previous snapshot bytes unchanged when the SessionStart hydration degraded", async () => {
    const before = publishDaemonSnapshot();
    expect(loadMirrorSnapshot(join(root, "cache"))!.dataset.contextSources.length).toBeGreaterThan(0);
    const { store, executionContext } = sessionStartStore({ facets: ["documents"], reason: "refresh_degraded" });
    vi.setSystemTime(T1);

    await finalizeHookMirror(store, "hook-start", "codex", SCOPE, process.cwd(), executionContext);

    expect(readFileSync(snapshotPath()).equals(before)).toBe(true);
  });

  it.each(["skillForgeObservationWindow", "retrieval", "documents"])(
    "leaves a snapshot that carries %s forward unchanged, marker included",
    async (facet) => {
      const before = publishDaemonSnapshot([{ facet, since: T0.toISOString() }]);
      const { store, executionContext } = sessionStartStore();
      vi.setSystemTime(T1);

      await finalizeHookMirror(store, "hook-start", "codex", SCOPE, process.cwd(), executionContext);

      expect(readFileSync(snapshotPath()).equals(before)).toBe(true);
      expect(loadMirrorSnapshot(join(root, "cache"))!.staleFacets).toEqual([{ facet, since: T0.toISOString() }]);
    }
  );

  it("still publishes over a snapshot whose only stale marks are facets nobody carries forward", async () => {
    publishDaemonSnapshot([{ facet: "receipts", since: T0.toISOString() }]);
    const { store, executionContext } = sessionStartStore();
    vi.setSystemTime(T1);

    await finalizeHookMirror(store, "hook-start", "codex", SCOPE, process.cwd(), executionContext);

    const published = loadMirrorSnapshot(join(root, "cache"))!;
    expect(published.syncedAt).toBe(T1.toISOString());
    expect(published.staleFacets).toBeUndefined();
  });

  it("publishes a clean SessionStart hydration exactly as before (control)", async () => {
    publishDaemonSnapshot();
    const { store, executionContext } = sessionStartStore();
    vi.setSystemTime(T1);

    await finalizeHookMirror(store, "hook-start", "codex", SCOPE, process.cwd(), executionContext);

    const published = loadMirrorSnapshot(join(root, "cache"))!;
    expect(published.syncedAt).toBe(T1.toISOString());
    expect(published.dataset.contextSources).toEqual([]);
  });

  it("still registers the scope with the daemon when it keeps the snapshot", async () => {
    const before = publishDaemonSnapshot();
    const { store, executionContext } = sessionStartStore({ facets: ["retrieval"] });

    await finalizeHookMirror(store, "hook-start", "codex", SCOPE, process.cwd(), executionContext);

    expect(readFileSync(snapshotPath()).equals(before)).toBe(true);
    expect(existsSync(syncScopeRegistryPath(process.env.HOME!))).toBe(true);
  });
});

// A tuning activation on the durable store invalidates the repo-local warm
// mirror for that workspace: without this, the next session-start boots from a
// snapshot that predates the activation and ranks with pre-activation tuning
// until the next sync tick (frame-relevance-w0 recon r2, the last
// stale-serving cache on the frame path).
describe("invalidateSessionStartMirrorForTuningChange", () => {
  const ACTIVATED_WORKSPACE = "44444444-4444-4444-8444-444444444444";
  const OTHER_WORKSPACE = "55555555-5555-4555-8555-555555555555";
  let repoRoot: string;
  let cacheDirEnv: string | undefined;
  let cachePathEnv: string | undefined;

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), "serai-tuning-mirror-"));
    // Binding authority requires a git root — loose dirs resolve no cache.
    mkdirSync(join(repoRoot, ".git"), { recursive: true });
    mkdirSync(join(repoRoot, ".serai"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".serai", "config.json"),
      JSON.stringify({ workspace: ACTIVATED_WORKSPACE, project: null })
    );
    cacheDirEnv = process.env.SERAI_CACHE_DIR;
    cachePathEnv = process.env.SERAI_CONTEXT_CACHE_PATH;
    delete process.env.SERAI_CACHE_DIR;
    delete process.env.SERAI_CONTEXT_CACHE_PATH;
  });

  afterEach(() => {
    if (cacheDirEnv === undefined) delete process.env.SERAI_CACHE_DIR;
    else process.env.SERAI_CACHE_DIR = cacheDirEnv;
    if (cachePathEnv === undefined) delete process.env.SERAI_CONTEXT_CACHE_PATH;
    else process.env.SERAI_CONTEXT_CACHE_PATH = cachePathEnv;
    rmSync(repoRoot, { recursive: true, force: true });
  });

  function persistSnapshotForWorkspace(workspaceId: string): string {
    const mirrorDir = resolveSeraiCacheDir(repoRoot);
    if (!mirrorDir) throw new Error("test setup: cache dir did not resolve");
    persistMirrorSnapshot(mirrorDir, createEmptyDataset(), { workspaceId }, { tuningVersion: "knobs.pre+ws.1" });
    return mirrorDir;
  }

  it("drops the local snapshot when the activated workspace owns it — the next boot reseeds fresh", () => {
    const mirrorDir = persistSnapshotForWorkspace(ACTIVATED_WORKSPACE);
    expect(loadMirrorSnapshot(mirrorDir)).toBeDefined();

    expect(invalidateSessionStartMirrorForTuningChange(ACTIVATED_WORKSPACE, repoRoot)).toBe(true);

    expect(loadMirrorSnapshot(mirrorDir)).toBeUndefined();
  });

  it("drops the same warm snapshot after a harness-profile posture change", () => {
    const mirrorDir = persistSnapshotForWorkspace(ACTIVATED_WORKSPACE);
    expect(loadMirrorSnapshot(mirrorDir)).toBeDefined();

    expect(invalidateSessionStartMirrorForHarnessProfileChange(ACTIVATED_WORKSPACE, repoRoot)).toBe(true);

    expect(loadMirrorSnapshot(mirrorDir)).toBeUndefined();
  });

  it("targets the explicit project root when two repositories have warm mirrors", () => {
    const cwdRepoMirror = persistSnapshotForWorkspace(ACTIVATED_WORKSPACE);
    const selectedRepoRoot = mkdtempSync(join(tmpdir(), "serai-profile-selected-root-"));
    try {
      mkdirSync(join(selectedRepoRoot, ".git"), { recursive: true });
      mkdirSync(join(selectedRepoRoot, ".serai"), { recursive: true });
      writeFileSync(
        join(selectedRepoRoot, ".serai", "config.json"),
        JSON.stringify({ workspace: ACTIVATED_WORKSPACE, project: null })
      );
      const selectedRepoMirror = resolveSeraiCacheDir(selectedRepoRoot);
      if (!selectedRepoMirror) throw new Error("test setup: selected repo cache dir did not resolve");
      persistMirrorSnapshot(
        selectedRepoMirror,
        createEmptyDataset(),
        { workspaceId: ACTIVATED_WORKSPACE },
        { tuningVersion: "knobs.pre+ws.1" }
      );

      expect(invalidateSessionStartMirrorForHarnessProfileChange(
        ACTIVATED_WORKSPACE,
        selectedRepoRoot
      )).toBe(true);
      expect(loadMirrorSnapshot(selectedRepoMirror)).toBeUndefined();
      expect(loadMirrorSnapshot(cwdRepoMirror)).toBeDefined();
    } finally {
      rmSync(selectedRepoRoot, { recursive: true, force: true });
    }
  });

  it("preserves the warm mirror when the activation targets a different workspace", () => {
    const mirrorDir = persistSnapshotForWorkspace(ACTIVATED_WORKSPACE);

    expect(invalidateSessionStartMirrorForTuningChange(OTHER_WORKSPACE, repoRoot)).toBe(false);

    // Unchanged-tuning boots keep the local-first perf win: the snapshot survives.
    expect(loadMirrorSnapshot(mirrorDir)?.scope.workspaceId).toBe(ACTIVATED_WORKSPACE);
  });

  it("is a safe no-op outside any bound repo", () => {
    const unboundRoot = mkdtempSync(join(tmpdir(), "serai-unbound-"));
    try {
      expect(invalidateSessionStartMirrorForTuningChange(ACTIVATED_WORKSPACE, unboundRoot)).toBe(false);
    } finally {
      rmSync(unboundRoot, { recursive: true, force: true });
    }
  });
});

describe("cold lifecycle fallback daemon warm-up", () => {
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
  /** The durable fallback as finalizeHookMirror sees it: a store whose backend is the hosted one. */
  const hostedFallbackStore = (): HookStore => {
    const store = new InMemoryHubStore(createDemoDataset());
    return { capabilities: { ...store.capabilities, backendKind: "supabase" } } as unknown as HookStore;
  };
  let root: string;
  const savedEnv = {
    cacheDir: process.env.SERAI_CACHE_DIR,
    cachePath: process.env.SERAI_CONTEXT_CACHE_PATH,
    storeMode: process.env.SERAI_STORE_MODE,
    storePath: process.env.SERAI_STORE_PATH,
    syncDaemon: process.env.SERAI_SYNC_DAEMON,
    home: process.env.HOME
  };

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "serai-cold-hook-daemon-")));
    process.env.SERAI_CACHE_DIR = join(root, "cache");
    delete process.env.SERAI_CONTEXT_CACHE_PATH;
    process.env.HOME = join(root, "ordinary-home");
    delete process.env.SERAI_STORE_MODE;
    delete process.env.SERAI_STORE_PATH;
    process.env.SERAI_SYNC_DAEMON = "1";
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    for (const [key, value] of [
      ["SERAI_CACHE_DIR", savedEnv.cacheDir],
      ["SERAI_CONTEXT_CACHE_PATH", savedEnv.cachePath],
      ["SERAI_STORE_MODE", savedEnv.storeMode],
      ["SERAI_STORE_PATH", savedEnv.storePath],
      ["SERAI_SYNC_DAEMON", savedEnv.syncDaemon],
      ["HOME", savedEnv.home]
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it.each(["hook-prompt", "hook-posttool", "hook-stop"])(
    "starts daemon warm-up after the real cold fallback selection for %s",
    async (command) => {
      const argv = ["node", "hub-hook", command, "--workspace", scope.workspaceId, "--project", scope.projectId];
      expect(shouldUseFullRuntimeFallbackForHook(argv, root, {})).toBe(true);
      const injectedEnsure = vi.fn(async () => ({ registered: true, daemonLive: false, spawned: true }));
      const networkStore = hostedFallbackStore();

      await finalizeHookMirror(networkStore, command, "codex", scope, process.cwd(), undefined, {
        ensureSyncDaemon: injectedEnsure
      });

      expect(injectedEnsure).toHaveBeenCalledOnce();
      expect(injectedEnsure).toHaveBeenCalledWith(expect.objectContaining({
        surface: "codex",
        homeDir: process.env.HOME,
        scope: expect.objectContaining(scope)
      }));
    }
  );

  it("does not warm an already-hot mirror", async () => {
    persistMirrorSnapshot(process.env.SERAI_CACHE_DIR!, createDemoDataset(), scope);
    const warmStore = new MirrorSnapshotStore(createEmptyDataset(), process.env.SERAI_CACHE_DIR!, {
      expectedScope: scope
    });
    const injectedEnsure = vi.fn(async () => ({ registered: true, daemonLive: true, spawned: false }));

    await finalizeHookMirror(warmStore, "hook-stop", "codex", scope, process.cwd(), undefined, {
      ensureSyncDaemon: injectedEnsure
    });

    expect(injectedEnsure).not.toHaveBeenCalled();
  });

  it("honors daemon opt-out on a cold fallback", async () => {
    process.env.SERAI_SYNC_DAEMON = "0";
    const injectedEnsure = vi.fn(async () => ({ registered: true, daemonLive: false, spawned: true }));
    const networkStore = hostedFallbackStore();

    await finalizeHookMirror(networkStore, "hook-stop", "codex", scope, process.cwd(), undefined, {
      ensureSyncDaemon: injectedEnsure
    });

    expect(injectedEnsure).not.toHaveBeenCalled();
  });

  // Maintainer follow-up: "not the mirror" is not "the network". A local store has nothing for a
  // daemon to pull, and the two binding hooks never take the durable fallback.
  it.each(["hook-prompt", "hook-posttool", "hook-stop"])(
    "does not warm a daemon for %s on a store that is neither the mirror nor the hosted store",
    async (command) => {
      const injectedEnsure = vi.fn(async () => ({ registered: true, daemonLive: false, spawned: true }));
      const localStore = new InMemoryHubStore(createDemoDataset()) as unknown as HookStore;
      expect(localStore.capabilities.backendKind).toBe("in-memory");

      await finalizeHookMirror(localStore, command, "codex", scope, process.cwd(), undefined, {
        ensureSyncDaemon: injectedEnsure
      });

      expect(injectedEnsure).not.toHaveBeenCalled();
    }
  );

  it.each(["hook-pretool", "hook-permission-request", "hook-precompact", "hook-subagent-stop"])(
    "does not warm a daemon for %s even on the hosted store",
    async (command) => {
      const injectedEnsure = vi.fn(async () => ({ registered: true, daemonLive: false, spawned: true }));

      await finalizeHookMirror(hostedFallbackStore(), command, "codex", scope, process.cwd(), undefined, {
        ensureSyncDaemon: injectedEnsure
      });

      expect(injectedEnsure).not.toHaveBeenCalled();
    }
  );

  it("does not reach the daemon from a directory with no Serai binding", async () => {
    delete process.env.SERAI_CACHE_DIR;
    const unbound = join(root, "unbound-repo");
    mkdirSync(unbound, { recursive: true });
    const injectedEnsure = vi.fn(async () => ({ registered: true, daemonLive: false, spawned: true }));

    await finalizeHookMirror(hostedFallbackStore(), "hook-stop", "codex", scope, unbound, undefined, {
      ensureSyncDaemon: injectedEnsure
    });

    expect(injectedEnsure).not.toHaveBeenCalled();
  });
});

// Regression for the three-day orphan daemons (2026-07-30 -> 2026-08-03). The hot per-hook
// path in finalizeHookMirror called ensureSyncDaemon with NO homeDir, so it inherited
// whatever HOME the caller exported and never consulted shouldEnsureSessionSyncDaemon --
// which existed, and was wired at exactly one cold call site in handlers/session.ts. A bench
// harness that points HOME at a throwaway mkdtemp home then deletes it therefore stranded
// daemons pointing at a home that no longer existed.
//
// Observable under test: ensureSyncDaemon's FIRST durable side effect on the normal path is
// upsertSyncScope into <home>/.serai/serai-sync.scopes.json. If the guard refuses, that file
// never appears. Every case pre-plants a live pidfile (this process's own pid) so a permitted
// case registers WITHOUT spawning a real detached daemon.
describe("finalizeHookMirror daemon supervision guard", () => {
  const WORKSPACE_ID = "ws_demo";
  const PROJECT_ID = "proj_serai";
  let root: string;
  const savedEnv = {
    cacheDir: process.env.SERAI_CACHE_DIR,
    cachePath: process.env.SERAI_CONTEXT_CACHE_PATH,
    storeMode: process.env.SERAI_STORE_MODE,
    syncDaemon: process.env.SERAI_SYNC_DAEMON,
    storePath: process.env.SERAI_STORE_PATH,
    home: process.env.HOME
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "serai-daemon-guard-"));
    process.env.SERAI_CACHE_DIR = join(root, "cache");
    delete process.env.SERAI_CONTEXT_CACHE_PATH;
    delete process.env.SERAI_SYNC_DAEMON;
    delete process.env.SERAI_STORE_PATH;
    // The hot path this guards is the mirror-mode one, not hook-start.
    process.env.SERAI_STORE_MODE = "mirror";
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    for (const [key, value] of [
      ["SERAI_CACHE_DIR", savedEnv.cacheDir],
      ["SERAI_CONTEXT_CACHE_PATH", savedEnv.cachePath],
      ["SERAI_STORE_MODE", savedEnv.storeMode],
      ["SERAI_SYNC_DAEMON", savedEnv.syncDaemon],
      ["SERAI_STORE_PATH", savedEnv.storePath],
      ["HOME", savedEnv.home]
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  /** Point HOME at `name` under the temp root, with a live pidfile so nothing ever spawns. */
  function useHome(name: string): string {
    const home = join(root, name);
    mkdirSync(agentConfigDir(home), { recursive: true });
    writeFileSync(
      daemonPidfilePath(home),
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() })
    );
    process.env.HOME = home;
    return home;
  }

  async function runHook(): Promise<void> {
    const store = new InMemoryHubStore(createDemoDataset()) as unknown as HookStore;
    await finalizeHookMirror(store, "hook-pretool", "codex", { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID });
  }

  it("registers a scope under an ordinary HOME (control — proves the assertion is not vacuous)", async () => {
    const home = useHome("ordinary-home");
    await runHook();
    expect(existsSync(syncScopeRegistryPath(home))).toBe(true);
  });

  it("refuses to supervise a daemon under a bench HOME", async () => {
    const home = useHome("serai-bench-home-abc123");
    await runHook();
    expect(existsSync(syncScopeRegistryPath(home))).toBe(false);
  });

  it("refuses when SERAI_SYNC_DAEMON=0, even under an ordinary HOME", async () => {
    const home = useHome("ordinary-home-optout");
    process.env.SERAI_SYNC_DAEMON = "0";
    await runHook();
    expect(existsSync(syncScopeRegistryPath(home))).toBe(false);
  });

  // SYNCDAEMON-0924-IDLE: the opt-out still never registers or spawns, but it no longer strands
  // queued writes silently. The rate-limit stamp is the observable trace of the stderr note.
  function queueOneWrite(cacheDir: string): void {
    new MirrorSnapshotStore(createEmptyDataset(), cacheDir).appendReceipt(createReceipt({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: "agent_codex",
      sessionId: "queued-writer",
      toolName: "hub.queued",
      riskLevel: "read",
      status: "planned",
      input: {}
    }));
  }

  it("notes queued writes it will not drain under SERAI_SYNC_DAEMON=0, still without registering", async () => {
    const home = useHome("ordinary-home-optout-queued");
    process.env.SERAI_SYNC_DAEMON = "0";
    const cacheDir = process.env.SERAI_CACHE_DIR!;
    queueOneWrite(cacheDir);

    await runHook();

    expect(existsSync(syncScopeRegistryPath(home))).toBe(false);
    const stamp = JSON.parse(readFileSync(join(agentConfigDir(home), UNSUPERVISED_OUTBOX_NOTE_STAMP_FILE), "utf8")) as Record<string, string>;
    expect(Object.keys(stamp)).toEqual([resolve(cacheDir)]);
  });

  it("registers instead of noting when supervision is on, even with queued writes", async () => {
    const home = useHome("ordinary-home-supervised");
    queueOneWrite(process.env.SERAI_CACHE_DIR!);
    await runHook();
    expect(existsSync(syncScopeRegistryPath(home))).toBe(true);
    expect(existsSync(join(agentConfigDir(home), UNSUPERVISED_OUTBOX_NOTE_STAMP_FILE))).toBe(false);
  });

  it("still honors an explicit SERAI_SYNC_DAEMON=1 opt-in under a bench HOME", async () => {
    const home = useHome("serai-bench-home-optin");
    process.env.SERAI_SYNC_DAEMON = "1";
    await runHook();
    expect(existsSync(syncScopeRegistryPath(home))).toBe(true);
  });
});
