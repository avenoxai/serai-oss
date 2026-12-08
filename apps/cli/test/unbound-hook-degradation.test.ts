import { grantCodebaseBypass } from "../src/bypass-marker.js";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createDemoDataset, createReceipt, createRuntimeStore, persistMirrorSnapshot, readOutboxRecords, type HubDataset } from "@serai/core";
import { describe, expect, it } from "vitest";
import { parseHarnessHookPayload } from "../src/harness-hook.js";
import { resolveHarnessHookOutput, WORKLOG_CLOSEOUT_NUDGE } from "../src/harness-hook-core.js";
import { agentConfigDir, daemonPidfilePath } from "../src/agent-config.js";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const launcherPath = resolve(cliRoot, "bin/dev-hook.mjs");
const hubHookSrc = resolve(cliRoot, "src/hub-hook.ts");
const indexSrc = resolve(cliRoot, "src/index.ts");

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_codex";
const SESSION_ID = "sess_unbound_hook_degradation";
const NOW = "2026-07-07T12:00:00.000Z";

function makeGitRepo(prefix: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  mkdirSync(join(root, ".git"));
  return root;
}

function makeBoundGitRepo(prefix: string): string {
  const root = makeGitRepo(prefix);
  mkdirSync(join(root, ".serai"), { recursive: true });
  writeFileSync(
    join(root, ".serai", "config.json"),
    JSON.stringify({ workspace: WORKSPACE_ID, project: PROJECT_ID, schemaVersion: 1 }),
    "utf8"
  );
  return root;
}

function makeRepoAt(root: string, bound: boolean): string {
  mkdirSync(join(root, ".git"), { recursive: true });
  if (bound) {
    mkdirSync(join(root, ".serai"), { recursive: true });
    writeFileSync(
      join(root, ".serai", "config.json"),
      JSON.stringify({ workspace: WORKSPACE_ID, project: PROJECT_ID, schemaVersion: 1 }),
      "utf8"
    );
  }
  return root;
}

function childEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    NO_COLOR: "1",
    NODE_NO_WARNINGS: "1",
    SERAI_CONTEXT_CACHE_PATH: "off",
    SERAI_RUNTIME_MODE: "",
    SUPABASE_URL: "",
    NEXT_PUBLIC_SUPABASE_URL: "",
    SUPABASE_SERVICE_ROLE_KEY: "",
    ...extra
  };
  delete env.FORCE_COLOR;
  delete env.SERAI_BYPASS;
  return env;
}

function runDevHookForPayload(
  processRoot: string,
  payloadRoot: string,
  command: string,
  extraEnv: Record<string, string> = {},
  home = processRoot
) {
  return spawnSync(process.execPath, [launcherPath, command, "--surface", "codex", "--harness"], {
    cwd: processRoot,
    env: childEnv(home, extraEnv),
    input: JSON.stringify({ session_id: SESSION_ID, cwd: payloadRoot, tool_name: "file.write", tool_input: { path: "x" } }),
    encoding: "utf8",
    timeout: 60_000
  });
}

function runDevHook(root: string, command: string, extraEnv: Record<string, string> = {}) {
  return runDevHookForPayload(root, root, command, extraEnv);
}

function locateTsxCli(): string {
  let dir = cliRoot;
  for (let i = 0; i < 12; i += 1) {
    const candidate = join(dir, "node_modules", "tsx", "dist", "cli.mjs");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("tsx CLI is required for hub-hook source degradation tests");
}

function preventSyncDaemonSpawn(home: string): void {
  mkdirSync(agentConfigDir(home), { recursive: true });
  writeFileSync(
    daemonPidfilePath(home),
    JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), heartbeatAt: "" })
  );
}

function runHubHookSource(root: string, command: string, extraEnv: Record<string, string> = {}) {
  return spawnSync(process.execPath, [locateTsxCli(), hubHookSrc, command, "--surface", "codex", "--harness"], {
    cwd: root,
    env: childEnv(root, {
      TSX_TSCONFIG_PATH: resolve(cliRoot, "tsconfig.source.json"),
      ...extraEnv
    }),
    input: JSON.stringify({ session_id: SESSION_ID, cwd: root, tool_name: "file.write", tool_input: { path: "x" } }),
    encoding: "utf8",
    timeout: 60_000
  });
}

function runHookEntrySource(entry: string, processRoot: string, payloadRoot: string, command = "hook-pretool") {
  return spawnSync(process.execPath, [locateTsxCli(), entry, command, "--surface", "codex", "--harness"], {
    cwd: processRoot,
    env: childEnv(processRoot, {
      TSX_TSCONFIG_PATH: resolve(cliRoot, "tsconfig.source.json"),
      SERAI_STORE_PATH: "scope-mismatch-store.jsonl"
    }),
    input: JSON.stringify({
      session_id: SESSION_ID,
      cwd: payloadRoot,
      tool_name: "Bash",
      tool_input: { command: "rm -rf /" }
    }),
    encoding: "utf8",
    timeout: 60_000
  });
}

function appendWriteReceipts(dataset: HubDataset, count: number): void {
  for (let index = 0; index < count; index += 1) {
    dataset.receipts.push(createReceipt({
      id: `receipt_unbound_hook_write_${index}`,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      sessionId: SESSION_ID,
      toolName: `write.tool.${index}`,
      riskLevel: "write",
      status: "executed",
      outputHash: `hash_${index}`,
      completedAt: NOW,
      input: { index }
    }));
  }
}

describe("unbound hook degradation", () => {
  it.each(["hook-pretool", "hook-posttool"])(
    "dev launcher %s lets the child reject an unbound event before store construction",
    (command) => {
      const root = makeGitRepo("serai-unbound-dev-hook-");
      try {
        const storePath = join(root, "store.jsonl");
        const envFile = join(root, ".env.serai-test");
        writeFileSync(envFile, `SERAI_STORE_PATH=${storePath}\n`, "utf8");

        const result = runDevHook(root, command, { SERAI_ENV_FILE: envFile });

        expect(result.status).toBe(0);
        expect(result.stdout).toBe("");
        expect(result.stderr).toBe("");
        expect(existsSync(storePath)).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it("dev launcher treats a bypass marker identically to unbound", () => {
    const root = makeGitRepo("serai-bypassed-dev-hook-");
    try {
      writeFileSync(join(root, ".serai-bypass"), "");
      grantCodebaseBypass(root, root);
      const storePath = join(root, "store.jsonl");
      const result = runDevHook(root, "hook-pretool", { SERAI_STORE_PATH: storePath });

      expect(result.status).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("");
      expect(existsSync(storePath)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["unbound", "bypassed"] as const)(
    "bound process root plus %s payload root exits before env/store/cache work",
    (state) => {
      const outer = realpathSync(mkdtempSync(join(tmpdir(), `serai-dev-cross-${state}-`)));
      const home = join(outer, "home");
      const processRoot = makeRepoAt(join(home, "process"), true);
      const payloadRoot = makeRepoAt(join(home, "payload"), false);
      if (state === "bypassed") writeFileSync(join(payloadRoot, ".serai-bypass"), "", "utf8");
    grantCodebaseBypass(payloadRoot, home);
      try {
        const storePath = join(processRoot, "env-loaded-store.jsonl");
        const envFile = join(home, "hook.env");
        writeFileSync(envFile, `SERAI_STORE_PATH=${storePath}\n`, "utf8");
        const result = runDevHookForPayload(
          processRoot,
          payloadRoot,
          "hook-pretool",
          { SERAI_ENV_FILE: envFile },
          home
        );

        expect(result.status).toBe(0);
        expect(result.stdout).toBe("");
        expect(result.stderr).toBe("");
        expect(existsSync(storePath)).toBe(false);
        expect(existsSync(join(processRoot, ".serai", "cache"))).toBe(false);
        expect(existsSync(join(payloadRoot, ".serai", "cache"))).toBe(false);
        expect(existsSync(join(home, ".serai", "offered.json"))).toBe(false);
      } finally {
        rmSync(outer, { recursive: true, force: true });
      }
    }
  );

  it("a bypassed payload SessionStart is silent and never consumes the unbound offer", () => {
    const outer = realpathSync(mkdtempSync(join(tmpdir(), "serai-dev-cross-bypass-start-")));
    const home = join(outer, "home");
    const processRoot = makeRepoAt(join(home, "process"), true);
    const payloadRoot = makeRepoAt(join(home, "payload"), false);
    writeFileSync(join(payloadRoot, ".serai-bypass"), "", "utf8");
    grantCodebaseBypass(payloadRoot, home);
    try {
      const storePath = join(processRoot, "bypass-session-store.jsonl");
      const result = runDevHookForPayload(
        processRoot,
        payloadRoot,
        "session-start",
        { SERAI_STORE_PATH: storePath },
        home
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("");
      expect(existsSync(storePath)).toBe(false);
      expect(existsSync(join(home, ".serai", "offered.json"))).toBe(false);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  it.each(["hook-pretool", "hook-posttool"])(
    "slim hub-hook %s exits before runtime store construction in an unbound git repo",
    (command) => {
      const root = makeGitRepo("serai-unbound-hub-hook-");
      try {
        const storePath = join(root, "store.jsonl");
        const result = runHubHookSource(root, command, { SERAI_STORE_PATH: storePath });

        expect(result.status).toBe(0);
        expect(result.stdout).toBe("");
        expect(result.stderr).toBe("");
        expect(existsSync(storePath)).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it("bound process root plus unbound payload root emits one offer without env/store/cache work", () => {
    const outer = realpathSync(mkdtempSync(join(tmpdir(), "serai-unbound-session-start-")));
    const home = join(outer, "home");
    const processRoot = makeRepoAt(join(home, "process"), true);
    const payloadRoot = makeRepoAt(join(home, "payload"), false);
    try {
      const storePath = join(processRoot, "env-loaded-store.jsonl");
      const envFile = join(home, "session.env");
      writeFileSync(envFile, `SERAI_STORE_PATH=${storePath}\n`, "utf8");
      const first = runDevHookForPayload(processRoot, payloadRoot, "session-start", { SERAI_ENV_FILE: envFile }, home);
      const second = runDevHookForPayload(processRoot, payloadRoot, "session-start", { SERAI_ENV_FILE: envFile }, home);

      expect(first.status).toBe(0);
      expect(first.stdout).toContain("isn't connected to Serai");
      expect(first.stderr).toBe("");
      expect(first.stdout).not.toContain(WORKSPACE_ID);
      expect(first.stdout).not.toContain(PROJECT_ID);
      expect(second.status).toBe(0);
      expect(second.stdout).toBe("");
      expect(second.stderr).toBe("");
      expect(JSON.parse(readFileSync(join(home, ".serai", "offered.json"), "utf8"))).toContain(payloadRoot);
      expect(existsSync(storePath)).toBe(false);
      expect(existsSync(join(processRoot, ".serai", "cache"))).toBe(false);
      expect(existsSync(join(payloadRoot, ".serai", "cache"))).toBe(false);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  it.each([
    ["full", indexSrc],
    ["slim", hubHookSrc]
  ])("%s hook trusts an unbound payload cwd over a bound process cwd", (_label, entry) => {
    const processRoot = makeBoundGitRepo("serai-hook-process-bound-");
    const payloadRoot = makeGitRepo("serai-hook-payload-unbound-");
    try {
      const result = runHookEntrySource(entry, processRoot, payloadRoot);

      expect(result.status).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("");
      expect(existsSync(join(processRoot, "scope-mismatch-store.jsonl"))).toBe(false);
      expect(existsSync(join(payloadRoot, "scope-mismatch-store.jsonl"))).toBe(false);
    } finally {
      rmSync(processRoot, { recursive: true, force: true });
      rmSync(payloadRoot, { recursive: true, force: true });
    }
  }, 90_000);

  it.each([
    ["full", indexSrc],
    ["slim", hubHookSrc]
  ])("%s hook trusts a bound payload cwd over an unbound process cwd", (_label, entry) => {
    const processRoot = makeGitRepo("serai-hook-process-unbound-");
    const payloadRoot = makeBoundGitRepo("serai-hook-payload-bound-");
    try {
      const result = runHookEntrySource(entry, processRoot, payloadRoot);

      const silentUnbound = result.status === 0 && result.stdout === "" && result.stderr === "";
      expect(silentUnbound).toBe(false);
      expect(`${result.stdout}${result.stderr}`).toMatch(/block|deny|permission|internal-error/i);
      expect(existsSync(join(processRoot, "scope-mismatch-store.jsonl"))).toBe(false);
    } finally {
      rmSync(processRoot, { recursive: true, force: true });
      rmSync(payloadRoot, { recursive: true, force: true });
    }

  }, 90_000);

  it("keeps non-destructive local calls allowed under the unresolved-identity safety floor", async () => {
    const store = createRuntimeStore(createDemoDataset());
    const out = await resolveHarnessHookOutput(store, {
      command: "hook-pretool",
      surface: "codex",
      scope: {
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        hydrated: true,
        identityUnbound: {
          code: "identity_unbound",
          surface: "codex",
          reason: "no-actor",
          candidates: [],
          hint: "test-only unresolved identity"
        }
      },
      flags: { enforcement: "advisory" },
      payload: parseHarnessHookPayload(JSON.stringify({
        session_id: SESSION_ID,
        cwd: "/tmp/unbound-repo",
        tool_name: "Bash",
        tool_input: { command: "pwd" }
      }))
    });

    expect(out).toEqual({ stdout: "", exitCode: 0 });
  });

  it("blocks destructive calls under the unresolved-identity safety floor even when advisory was requested", async () => {
    const store = createRuntimeStore(createDemoDataset());
    const out = await resolveHarnessHookOutput(store, {
      command: "hook-pretool",
      surface: "codex",
      scope: {
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        hydrated: true,
        identityUnbound: {
          code: "identity_unbound",
          surface: "codex",
          reason: "no-actor",
          candidates: [],
          hint: "test-only unresolved identity"
        }
      },
      flags: { enforcement: "advisory" },
      payload: parseHarnessHookPayload(JSON.stringify({
        session_id: SESSION_ID,
        cwd: "/tmp/unbound-repo",
        tool_name: "Bash",
        tool_input: { command: "rm -rf /" }
      }))
    });

    expect(out.exitCode).toBe(2);
    expect(`${out.stdout}${out.stderr ?? ""}`).toMatch(/block|deny|permission/i);
  });

  it("keeps a verified bound-and-matching advisory control non-blocking", async () => {
    const store = createRuntimeStore(createDemoDataset());
    const out = await resolveHarnessHookOutput(store, {
      command: "hook-pretool",
      surface: "codex",
      scope: {
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        actorId: ACTOR_ID,
        hydrated: true
      },
      flags: { enforcement: "advisory" },
      payload: parseHarnessHookPayload(JSON.stringify({
        session_id: SESSION_ID,
        cwd: "/tmp/bound-repo",
        tool_name: "Bash",
        tool_input: { command: "rm -rf /" }
      }))
    });

    expect(out).toEqual({ stdout: "", exitCode: 0 });
  });

  it("full harness writes mirror receipts/outbox only under bound payload root B", () => {
    const processRoot = makeBoundGitRepo("serai-full-harness-process-a-");
    const payloadRoot = makeBoundGitRepo("serai-full-harness-payload-b-");
    const home = realpathSync(mkdtempSync(join(tmpdir(), "serai-full-harness-home-")));
    const payloadCache = join(payloadRoot, ".serai", "cache");
    try {
      persistMirrorSnapshot(payloadCache, createDemoDataset(), { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID });
      preventSyncDaemonSpawn(home);
      const env = childEnv(home, {
        TSX_TSCONFIG_PATH: resolve(cliRoot, "tsconfig.source.json"),
        SERAI_AUTH_MODE: "local"
      });
      delete env.SERAI_CONTEXT_CACHE_PATH;
      delete env.SERAI_STORE_MODE;
      delete env.SERAI_STORE_PATH;
      delete env.SERAI_CACHE_DIR;
      const result = spawnSync(
        process.execPath,
        [locateTsxCli(), indexSrc, "hook-posttool", "--surface", "codex", "--harness"],
        {
          cwd: processRoot,
          env,
          input: JSON.stringify({
            session_id: SESSION_ID,
            cwd: payloadRoot,
            tool_name: "hub.get_context",
            tool_response: { ok: true }
          }),
          encoding: "utf8",
          timeout: 90_000
        }
      );

      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      const outbox = readOutboxRecords(payloadCache);
      expect(outbox.length).toBeGreaterThan(0);
      expect(outbox.some((record) => record.method === "appendReceipt")).toBe(true);
      expect(JSON.stringify(outbox)).toContain("hub.get_context");
      expect(existsSync(join(processRoot, ".serai", "cache"))).toBe(false);
      expect(existsSync(join(processRoot, "scope-mismatch-store.jsonl"))).toBe(false);
    } finally {
      rmSync(processRoot, { recursive: true, force: true });
      rmSync(payloadRoot, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);

  it("full SessionStart resolves a relative JSONL store under payload root B, never process root A", () => {
    const processRoot = makeBoundGitRepo("serai-full-session-process-a-");
    const payloadRoot = makeBoundGitRepo("serai-full-session-payload-b-");
    const home = realpathSync(mkdtempSync(join(tmpdir(), "serai-full-session-home-")));
    const relativeStore = join(".serai", "runtime-store.jsonl");
    const processStore = join(processRoot, relativeStore);
    const payloadStore = join(payloadRoot, relativeStore);
    try {
      const result = spawnSync(
        process.execPath,
        [locateTsxCli(), indexSrc, "session-start", "--surface", "codex", "--harness"],
        {
          cwd: processRoot,
          env: childEnv(home, {
            TSX_TSCONFIG_PATH: resolve(cliRoot, "tsconfig.source.json"),
            SERAI_AUTH_MODE: "local",
            SERAI_RUNTIME_MODE: "demo",
            SERAI_STORE_PATH: relativeStore
          }),
          input: JSON.stringify({ session_id: SESSION_ID, cwd: payloadRoot, source: "startup", task: "root isolation" }),
          encoding: "utf8",
          timeout: 90_000
        }
      );

      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      expect(existsSync(processStore)).toBe(false);
      expect(existsSync(payloadStore)).toBe(true);
      const receipts = readFileSync(payloadStore, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type?: string; record?: { toolName?: string } })
        .filter((line) => line.type === "receipt");
      expect(receipts.some((line) => line.record?.toolName === "hub_hook_SessionStart")).toBe(true);
      expect(existsSync(join(processRoot, ".serai", "cache"))).toBe(false);
    } finally {
      rmSync(processRoot, { recursive: true, force: true });
      rmSync(payloadRoot, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);

  it("wires payload parsing/binding/chdir/store initialization before SessionStart dispatch", () => {
    const source = readFileSync(indexSrc, "utf8");
    const adapter = source.slice(
      source.indexOf("private async runSessionStartHarness"),
      source.indexOf("private computeHarnessDoctor")
    );
    const stdinIndex = adapter.indexOf("parseHarnessHookPayload(await readHarnessStdin())");
    const bindingIndex = adapter.indexOf("resolveRepoBinding(projectRoot, home)");
    const offerIndex = adapter.indexOf("sessionStartOfferForUnboundRepo(");
    const chdirIndex = adapter.indexOf("process.chdir(projectRoot)");
    const storeIndex = adapter.indexOf("initializeRuntimeStoreForRoot(projectRoot)");
    // Located by call shape, not by the old single-argument literal: the dispatch now spreads
    // `bootstrapFlags` to thread the harness auto-update verdict to the handler (W0.2 revise round
    // 1). Binding/chdir/store must still all precede it, which is what this pins.
    const dispatchIndex = adapter.indexOf("this.dispatch(command, normalizeRuntimeFlags({");
    expect(stdinIndex).toBeGreaterThan(-1);
    expect(bindingIndex).toBeGreaterThan(stdinIndex);
    expect(offerIndex).toBeGreaterThan(bindingIndex);
    expect(chdirIndex).toBeGreaterThan(bindingIndex);
    expect(storeIndex).toBeGreaterThan(chdirIndex);
    expect(dispatchIndex).toBeGreaterThan(storeIndex);
  });

  it("Stop on unbound emits no worklog closeout nudge and persists nothing", async () => {
    const dataset = createDemoDataset();
    appendWriteReceipts(dataset, 5);
    const store = createRuntimeStore(dataset);
    const beforeEvents = store.snapshot().hookEvents.length;

    const out = await resolveHarnessHookOutput(store, {
      command: "hook-stop",
      surface: "codex",
      scope: {
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        actorId: ACTOR_ID,
        hydrated: false,
        repoUnbound: {
          code: "repo_unbound",
          reason: "no-config-in-repo",
          root: "/tmp/unbound-repo",
          tokenPresent: true,
          insideGitRepo: true,
          hint: "This directory isn't a Serai project. Run `hub connect` to govern it, or `hub connect --never` to silence Serai here."
        }
      },
      payload: parseHarnessHookPayload(JSON.stringify({ session_id: SESSION_ID })),
      flags: { surface: "codex" }
    });

    expect(out).toEqual({ stdout: "", exitCode: 0 });
    expect(store.snapshot().hookEvents).toHaveLength(beforeEvents);
    expect(store.snapshot().hookEvents.some((event) => event.metadata?.worklogCloseoutReminder === WORKLOG_CLOSEOUT_NUDGE)).toBe(false);
  });

  it("bound Stop with five write receipts still emits the worklog closeout nudge", async () => {
    const dataset = createDemoDataset();
    appendWriteReceipts(dataset, 5);
    const store = createRuntimeStore(dataset);
    const boundRoot = makeBoundGitRepo("serai-bound-stop-");
    try {
      const out = await resolveHarnessHookOutput(store, {
        command: "hook-stop",
        surface: "codex",
        scope: { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, actorId: ACTOR_ID, hydrated: true },
        payload: parseHarnessHookPayload(JSON.stringify({ session_id: SESSION_ID, cwd: boundRoot })),
        flags: { surface: "codex", projectRoot: boundRoot }
      });

      expect(out.exitCode).toBe(0);
      expect(store.snapshot().hookEvents.some((event) => event.metadata?.worklogCloseoutReminder === WORKLOG_CLOSEOUT_NUDGE)).toBe(true);
    } finally {
      rmSync(boundRoot, { recursive: true, force: true });
    }
  });
});

// A store the hook cannot open (here a sqlite path that no longer exists) fails before the decision.
// The slim bin must still answer by the internal-error contract the full CLI renders
// (renderHarnessInternalError): PreToolUse asks, Codex PermissionRequest denies, and every other
// event exits 1 with one reason line. An unhandled rejection exits 1 with a stack trace instead,
// which a host reads as a non-blocking hook error and then runs the tool with no Serai decision.
// Each case runs against the source and against the built launcher installed hooks call
// (bundle plus compile cache), so a bundling difference cannot hide a crash.
const hubHookLauncher = resolve(cliRoot, "dist/hub-hook-launcher.mjs");
const HOOK_ENTRIES: ReadonlyArray<readonly [string, (args: string[]) => string[]]> = [
  ["src/hub-hook.ts through tsx", (args) => [locateTsxCli(), hubHookSrc, ...args]],
  ["the built dist/hub-hook-launcher.mjs", (args) => {
    expect(existsSync(hubHookLauncher), "Build core, MCP and CLI before this test").toBe(true);
    return [hubHookLauncher, ...args];
  }]
];

describe.each(HOOK_ENTRIES)("hub-hook with a store that cannot open (%s)", (_entry, argvFor) => {
  const STACK_FRAME = /^\s+at .+[:(]\d+/m;

  function runWithMissingStore(command: string, surface: string, payload: Record<string, unknown>) {
    const root = makeBoundGitRepo("serai-hub-hook-missing-store-");
    const missing = join(root, "moved", "store.sqlite");
    try {
      const result = spawnSync(process.execPath, argvFor([command, "--surface", surface, "--harness"]), {
        cwd: root,
        env: childEnv(root, {
          TSX_TSCONFIG_PATH: resolve(cliRoot, "tsconfig.source.json"),
          SERAI_STORE_MODE: "sqlite",
          SERAI_STORE_PATH: missing,
          SERAI_SQLITE_CREATE_IF_MISSING: ""
        }),
        input: JSON.stringify({ session_id: SESSION_ID, cwd: root, ...payload }),
        encoding: "utf8",
        timeout: 60_000
      });
      expect(existsSync(missing), "the hook created the missing store").toBe(false);
      return result;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("PreToolUse asks with the internal-error reason instead of crashing", () => {
    const result = runWithMissingStore("hook-pretool", "claude-code", {
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "ls" }
    });
    expect(result.stderr).not.toMatch(STACK_FRAME);
    expect(result.status, result.stderr.slice(0, 400)).toBe(0);
    const output = JSON.parse(result.stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };
    expect(output.hookSpecificOutput.permissionDecision).toBe("ask");
    expect(output.hookSpecificOutput.permissionDecisionReason).toMatch(/Serai harness internal error.*SQLite store file does not exist/);
  }, 120_000);

  // Codex has no binding ask (renderCodexPreTool), so the same fallback blocks there: fail closed.
  it("Codex PreToolUse blocks with exit 2 instead of crashing", () => {
    const result = runWithMissingStore("hook-pretool", "codex", {
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "ls" }
    });
    expect(result.stderr).not.toMatch(STACK_FRAME);
    expect(result.status, result.stderr.slice(0, 400)).toBe(2);
    const output = JSON.parse(result.stdout) as { decision: string; reason: string };
    expect(output.decision).toBe("block");
    expect(output.reason).toMatch(/Serai harness internal error.*SQLite store file does not exist/);
  }, 120_000);

  it("Codex PermissionRequest denies instead of falling through to the native prompt", () => {
    const result = runWithMissingStore("hook-permission-request", "codex", {
      hook_event_name: "PermissionRequest",
      tool_name: "Bash",
      tool_input: { command: "ls" }
    });
    expect(result.stderr).not.toMatch(STACK_FRAME);
    expect(result.status, result.stderr.slice(0, 400)).toBe(0);
    const output = JSON.parse(result.stdout) as { hookSpecificOutput: { decision: { behavior: string; message: string } } };
    expect(output.hookSpecificOutput.decision.behavior).toBe("deny");
    expect(output.hookSpecificOutput.decision.message).toMatch(/Serai harness internal error.*SQLite store file does not exist/);
  }, 120_000);

  it("UserPromptSubmit exits 1 with one reason line and no stack trace", () => {
    const result = runWithMissingStore("hook-prompt", "claude-code", {
      hook_event_name: "UserPromptSubmit",
      prompt: "summarize the repo"
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/Serai harness internal error.*SQLite store file does not exist/);
    expect(result.stderr).not.toMatch(STACK_FRAME);
  }, 120_000);
});
