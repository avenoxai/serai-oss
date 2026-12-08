import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { launcherSource } from "../scripts/hub-launcher-source.mjs";
import {
  agentConfigPath,
  applyPlainVerbScopedLocalStore,
  applyScopedLocalStore,
  findGitRoot,
  findProjectConfigPath,
  projectBindingFromCwd,
  readHubInitConfig
} from "../src/agent-config.js";

interface RunResult {
  code: number | null;
  stderr: string;
}

describe("built hub launcher repo environment", () => {
  let root: string;
  let home: string;
  let binDir: string;
  let nestedCwd: string;
  let capturePath: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "serai-hub-launcher-root-"));
    home = mkdtempSync(join(tmpdir(), "serai-hub-launcher-home-"));
    binDir = join(root, "bin");
    nestedCwd = join(root, "worktrees", "lane");
    capturePath = join(root, "capture.json");
    mkdirSync(join(root, ".serai"), { recursive: true });
    // A binding counts only inside a git checkout, for the launcher as for the hook.
    mkdirSync(join(root, ".git"), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(nestedCwd, { recursive: true });
    writeFileSync(join(root, ".serai", "config.json"), "{}\n");
    const instrumentedLauncher = launcherSource("./index.js", { loadRepoEnv: true }).replace(
      'import { existsSync, readFileSync, realpathSync } from "node:fs";',
      `import { existsSync as rawExistsSync, readFileSync as rawReadFileSync, realpathSync } from "node:fs";
const launcherFsCalls = globalThis.__launcherFsCalls = { exists: 0, reads: 0 };
const existsSync = (...args) => { launcherFsCalls.exists += 1; return rawExistsSync(...args); };
const readFileSync = (...args) => { launcherFsCalls.reads += 1; return rawReadFileSync(...args); };`
    );
    writeFileSync(join(binDir, "hub-launcher.mjs"), instrumentedLauncher);
    writeFileSync(
      join(binDir, "index.js"),
      'require("node:fs").writeFileSync(process.env.CAPTURE_PATH, JSON.stringify({ marker: process.env.SERAI_LAUNCHER_MARKER, blocked: process.env.LAUNCHER_MARKER ?? null, nodeOptions: process.env.NODE_OPTIONS ?? null, runtimeMode: process.env.SERAI_RUNTIME_MODE, storeMode: process.env.SERAI_STORE_MODE, scopedWorkspace: process.env.SERAI_SCOPED_STORE_WORKSPACE, storePath: process.env.SERAI_STORE_PATH, argv: process.argv.slice(1), launcherFsCalls: globalThis.__launcherFsCalls }));\n'
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  function run(args: string[], extraEnv: Record<string, string> = {}): Promise<RunResult> {
    const {
      SERAI_RUNTIME_MODE: _runtimeMode,
      SERAI_STORE_PATH: _storePath,
      SERAI_STORE_MODE: _storeMode,
      SUPABASE_URL: _supabaseUrl,
      NEXT_PUBLIC_SUPABASE_URL: _nextPublicSupabaseUrl,
      SUPABASE_SERVICE_ROLE_KEY: _serviceRole,
      SERAI_ENV_FILE: _envFile,
      NODE_OPTIONS: _nodeOptions,
      ...parentEnv
    } = process.env;
    return new Promise((resolveResult, reject) => {
      const child = spawn(process.execPath, [join(binDir, "hub-launcher.mjs"), ...args], {
        cwd: nestedCwd,
        env: {
          ...parentEnv,
          HOME: home,
          USERPROFILE: home,
          CAPTURE_PATH: capturePath,
          ...extraEnv
        }
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
      child.on("error", reject);
      child.on("close", (code) => resolveResult({ code, stderr }));
    });
  }

  it("walks up from cwd and applies root .env before importing the CLI", async () => {
    writeFileSync(
      join(root, ".env"),
      `SERAI_STORE_PATH=${join(root, "store.jsonl")}\nSERAI_LAUNCHER_MARKER=from-repo-env\n`
    );

    const result = await run(["session-start", "--surface", "codex", "--harness"], {
      SERAI_LAUNCHER_MARKER: "from-caller"
    });

    expect(result).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(readFileSync(capturePath, "utf8"))).toMatchObject({
      marker: "from-repo-env",
      argv: [realpathSync(join(binDir, "index.js")), "session-start", "--surface", "codex", "--harness"]
    });
  });

  it("refuses fleet launch from a lane worktree before importing the CLI unless --yes is explicit", async () => {
    const lane = join(root, ".serai", "cache", "fleets", "parent", "worktrees", "lane-1");
    mkdirSync(lane, { recursive: true });
    nestedCwd = lane;

    const refused = await run(["fleet", "launch", "--file", "lanes.json"]);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toMatch(/^\[serai\] hub launcher: fleet launch from a fleet lane worktree is refused; pass --yes to override\.\n$/);
    expect(existsSync(capturePath)).toBe(false);

    const allowed = await run(["fleet", "launch", "--file", "lanes.json", "--yes"]);
    expect(allowed).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(readFileSync(capturePath, "utf8")).argv).toEqual([
      realpathSync(join(binDir, "index.js")), "fleet", "launch", "--file", "lanes.json", "--yes"
    ]);
  });

  const laneSegments = [".serai", "cache", "fleets", "parent", "worktrees", "lane-1"];

  it.each([
    ["a directory below the lane root", [...laneSegments, "apps", "cli"], ["fleet", "launch", "--file", "lanes.json"]],
    ["a bare launch", laneSegments, ["fleet", "launch"]],
    ["a re-arm of one lane", laneSegments, ["fleet", "launch", "--only", "lane-2", "--spawn"]],
    ["a --yes after the argument terminator", laneSegments, ["fleet", "launch", "--", "--yes"]],
    ["a flag that only starts with --yes", laneSegments, ["fleet", "launch", "--yesterday"]]
  ])("refuses fleet launch inside a lane worktree for %s", async (_label, cwdSegments, args) => {
    nestedCwd = join(root, ...cwdSegments);
    mkdirSync(nestedCwd, { recursive: true });

    const result = await run(args);

    expect(result).toEqual({
      code: 2,
      stderr: "[serai] hub launcher: fleet launch from a fleet lane worktree is refused; pass --yes to override.\n"
    });
    expect(existsSync(capturePath)).toBe(false);
  });

  it.each([
    ["--yes placed before the other flags", laneSegments, ["fleet", "launch", "--yes", "--file", "lanes.json"]],
    ["another fleet verb", laneSegments, ["fleet", "status"]],
    ["a read-only fleet plan", laneSegments, ["fleet", "plan", "--file", "lanes.json"]],
    ["a help request for fleet launch", laneSegments, ["fleet", "launch", "--help"]],
    ["the fleet group directory", laneSegments.slice(0, 4), ["fleet", "launch"]],
    ["the worktrees directory that holds the lanes", laneSegments.slice(0, 5), ["fleet", "launch"]],
    ["the primary checkout", [], ["fleet", "launch"]],
    ["a path that only resembles the fleet cache", ["xserai", "cache", "fleets", "parent", "worktrees", "lane-1"], ["fleet", "launch"]]
  ])("lets the CLI answer for %s", async (_label, cwdSegments, args) => {
    nestedCwd = join(root, ...cwdSegments);
    mkdirSync(nestedCwd, { recursive: true });

    const result = await run(args);

    expect(result).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(readFileSync(capturePath, "utf8")).argv).toEqual([realpathSync(join(binDir, "index.js")), ...args]);
  });

  it.each([
    ["top-level help", ["--help"]],
    ["top-level short help", ["-h"]],
    ["command help", ["memory", "--help"]],
    ["command short help", ["status", "-h"]],
    ["help with flags after it", ["memory", "--help", "--json"]],
    ["the help verb", ["help", "memory"]],
    ["command catalog", ["commands"]],
    ["command catalog as JSON", ["commands", "--json"]],
    ["command catalog with the flag repeated", ["commands", "--json", "--json"]]
  ])("skips repository discovery and env reads for %s", async (_label, args) => {
    writeFileSync(join(root, ".env"), "SERAI_LAUNCHER_MARKER=from-repo-env\n");

    const result = await run(args);

    expect(result).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(readFileSync(capturePath, "utf8"))).toMatchObject({
      launcherFsCalls: { exists: 0, reads: 0 },
      argv: [realpathSync(join(binDir, "index.js")), ...args]
    });
    expect(JSON.parse(readFileSync(capturePath, "utf8")).marker).toBeUndefined();
  }, 120_000);

  // Each of these either runs a real command or prints a line the repository env can change, so
  // the launcher must not decide from a help-looking token that the env is not needed.
  it.each([
    ["a catalog call carrying another flag", ["commands", "--surface", "codex"]],
    ["a help token after a bare --", ["invoke-tool", "demo.tool", "--", "--help"]],
    ["a short help token after a bare --", ["memory", "--", "-h"]],
    ["a bare -- before the help flag", ["--", "--help"]],
    ["a help token that may be a flag's value", ["memory", "--content", "--help"]],
    ["a short help token that may be a flag's value", ["memory", "--content", "-h"]],
    ["a help flag after any other flag", ["memory", "--json", "--help"]],
    ["a repeated help token behind a flag", ["memory", "--content", "--help", "--help"]],
    ["the version verb", ["version"]],
    ["the version verb as JSON", ["version", "--json"]],
    ["the version flag", ["--version"]],
    ["the short version flag", ["-V"]],
    ["a version write", ["version", "--operation", "create", "--name", "x"]]
  ])("keeps the repository bootstrap for %s", async (_label, args) => {
    writeFileSync(join(root, ".env"), "SERAI_LAUNCHER_MARKER=from-repo-env\n");

    const result = await run(args);

    expect(result).toEqual({ code: 0, stderr: "" });
    const captured = JSON.parse(readFileSync(capturePath, "utf8"));
    expect(captured.marker).toBe("from-repo-env");
    expect(captured.argv).toEqual([realpathSync(join(binDir, "index.js")), ...args]);
    expect(captured.launcherFsCalls.exists).toBeGreaterThan(0);
    expect(captured.launcherFsCalls.reads).toBe(1);
  }, 120_000);

  it.each([
    ["a help flag", ["session-start", "--help", "--surface", "codex", "--harness"]],
    ["a short help flag", ["hook-pretool", "-h", "--harness"]],
    ["a help token behind a bare --", ["hook-stop", "--harness", "--", "--help"]]
  ])("still refuses a harness hook without a backend when argv carries %s", async (_label, args) => {
    const result = await run(args);

    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/refusing ungoverned execution/);
    expect(existsSync(capturePath)).toBe(false);
  }, 120_000);

  it("refuses to apply env keys outside the backend/credential allowlist", async () => {
    writeFileSync(
      join(root, ".env"),
      `SERAI_STORE_PATH=${join(root, "store.jsonl")}\nSERAI_LAUNCHER_MARKER=from-repo-env\nLAUNCHER_MARKER=from-repo-env\nNODE_OPTIONS=--max-old-space-size=32\n`
    );

    const result = await run(["session-start", "--surface", "codex", "--harness"], {
      LAUNCHER_MARKER: "from-caller"
    });

    expect(result).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(readFileSync(capturePath, "utf8"))).toMatchObject({
      marker: "from-repo-env",
      blocked: "from-caller",
      nodeOptions: null
    });
  });

  it("accepts a mirror-backed bound repo without Supabase credentials", async () => {
    const result = await run(["session-start", "--surface", "codex", "--harness"], {
      SERAI_STORE_MODE: "mirror"
    });

    expect(result).toEqual({ code: 0, stderr: "" });
  });

  it("honors SERAI_ENV_FILE and preserves a caller-exported hermetic environment", async () => {
    writeFileSync(
      join(root, ".env"),
      `SERAI_RUNTIME_MODE=live\nSERAI_STORE_PATH=${join(root, "live-store.jsonl")}\nSERAI_LAUNCHER_MARKER=from-repo-env\n`
    );

    const result = await run(["session-start", "--surface", "codex", "--harness"], {
      SERAI_ENV_FILE: "/dev/null",
      SERAI_RUNTIME_MODE: "demo",
      SERAI_STORE_PATH: "",
      SERAI_LAUNCHER_MARKER: "from-caller"
    });

    expect(result).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(readFileSync(capturePath, "utf8"))).toMatchObject({
      marker: "from-caller",
      runtimeMode: "demo",
      storePath: ""
    });
  });

  it("blocks a bound-repo hook before import when no workspace backend is configured", async () => {
    const result = await run(["session-start", "--surface", "codex", "--harness"]);

    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/repo env file could not be loaded.*Unknown workspace.*refusing ungoverned execution/i);
    // The refusal names the cause: no backend in this process, and which settings would supply one.
    expect(result.stderr).toMatch(/could not be loaded and no workspace backend is configured in this process \(SERAI_STORE_PATH, SERAI_STORE_MODE=mirror, or SUPABASE_URL with SUPABASE_SERVICE_ROLE_KEY\) at /);
    expect(existsSync(capturePath)).toBe(false);
  });

  it("accepts an already-exported durable backend when root .env is absent", async () => {
    const result = await run(["session-start", "--surface", "codex", "--harness"], {
      SERAI_STORE_PATH: join(root, "caller-store.jsonl"),
      LAUNCHER_MARKER: "from-caller"
    });

    expect(result).toEqual({ code: 0, stderr: "" });
  });

  // Issue #235: a harness launched from the Dock inherits no store env. The local store recorded
  // on this surface's identity file stands in, but only for a matching binding workspace and only
  // when the process has no backend of its own.
  function writeBinding(workspace?: string): void {
    writeFileSync(
      join(root, ".serai", "config.json"),
      `${JSON.stringify({ ...(workspace ? { workspace } : {}), project: "project_TEST", schemaVersion: 1 })}\n`
    );
  }

  function writeSurfaceRecord(surface: string, localStore: Record<string, unknown>): void {
    mkdirSync(join(home, ".serai"), { recursive: true });
    writeFileSync(
      join(home, ".serai", `agent.${surface}.json`),
      `${JSON.stringify({
        token: ["sat", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("_"),
        agentId: "agent_TESTX",
        enrollmentId: "enroll_TESTX",
        surface,
        hubUrl: "https://app.serai.run",
        createdAt: "2026-10-04T00:00:00.000Z",
        localStore
      })}\n`
    );
  }

  it("uses the surface's recorded local store when the binding workspace matches", async () => {
    const storePath = join(root, "store.sqlite");
    writeBinding("workspace_A");
    writeSurfaceRecord("codex", { mode: "sqlite", path: storePath, workspaceId: "workspace_A" });

    const result = await run(["session-start", "--surface", "codex", "--harness"]);

    expect(result).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(readFileSync(capturePath, "utf8"))).toMatchObject({
      storeMode: "sqlite",
      storePath,
      scopedWorkspace: "workspace_A"
    });
  });

  it("selects a recorded jsonl journal by path and accepts the --surface= form", async () => {
    const storePath = join(root, "store.jsonl");
    writeBinding("workspace_A");
    writeSurfaceRecord("codex", { mode: "jsonl", path: storePath, workspaceId: "workspace_A" });

    const result = await run(["session-start", "--surface=codex", "--harness"]);

    expect(result).toEqual({ code: 0, stderr: "" });
    const captured = JSON.parse(readFileSync(capturePath, "utf8")) as Record<string, unknown>;
    expect(captured).toMatchObject({ storePath, scopedWorkspace: "workspace_A" });
    expect(captured.storeMode).toBeUndefined();
  });

  it.each([
    ["another workspace", "workspace_B"],
    ["a binding without a workspace", undefined]
  ])("still refuses when the recorded store belongs to %s", async (_label, bindingWorkspace) => {
    writeBinding(bindingWorkspace);
    writeSurfaceRecord("codex", { mode: "sqlite", path: join(root, "store.sqlite"), workspaceId: "workspace_A" });

    const result = await run(["session-start", "--surface", "codex", "--harness"]);

    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/refusing ungoverned execution/);
    expect(existsSync(capturePath)).toBe(false);
  });

  it("reads only the record of the hook's own surface", async () => {
    writeBinding("workspace_A");
    writeSurfaceRecord("claude-code", { mode: "sqlite", path: join(root, "store.sqlite"), workspaceId: "workspace_A" });

    const result = await run(["session-start", "--surface", "codex", "--harness"]);

    expect(result.code).toBe(2);
    expect(existsSync(capturePath)).toBe(false);
  });

  it("does not read a surface from behind a bare -- (the CLI parses it as an operand)", async () => {
    writeBinding("workspace_A");
    writeSurfaceRecord("codex", { mode: "sqlite", path: join(root, "store.sqlite"), workspaceId: "workspace_A" });

    for (const tail of [["--surface", "codex"], ["--surface=codex"]]) {
      const result = await run(["session-start", "--harness", "--", ...tail]);

      expect(result.code).toBe(2);
      expect(result.stderr).toMatch(/refusing ungoverned execution/);
      expect(existsSync(capturePath)).toBe(false);
    }
  });

  it("never redirects a process that already has a hosted backend to the recorded file", async () => {
    writeBinding("workspace_A");
    writeSurfaceRecord("codex", { mode: "sqlite", path: join(root, "store.sqlite"), workspaceId: "workspace_A" });

    const result = await run(["session-start", "--surface", "codex", "--harness"], {
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "service-role"
    });

    expect(result).toEqual({ code: 0, stderr: "" });
    const captured = JSON.parse(readFileSync(capturePath, "utf8")) as Record<string, unknown>;
    expect(captured.storeMode).toBeUndefined();
    expect(captured.storePath).toBeUndefined();
  });

  it.each([
    ["a home-relative path", () => "~/store.sqlite"],
    ["an unexpanded variable", () => "$HOME/store.sqlite"],
    ["a relative path", () => "store.sqlite"],
    ["a parent traversal", () => `${root}/nested/../store.sqlite`],
    ["a NUL byte", () => `${join(root, "store.sqlite")}\0.jsonl`]
  ])("still refuses when the recorded path is %s", async (_label, recordedPath) => {
    writeBinding("workspace_A");
    writeSurfaceRecord("codex", { mode: "sqlite", path: recordedPath(), workspaceId: "workspace_A" });

    const result = await run(["session-start", "--surface", "codex", "--harness"]);

    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/refusing ungoverned execution/);
    expect(existsSync(capturePath)).toBe(false);
  });

  it("never pairs a recorded path with a store mode the process already exported", async () => {
    writeBinding("workspace_A");
    writeSurfaceRecord("codex", { mode: "jsonl", path: join(root, "store.jsonl"), workspaceId: "workspace_A" });

    const result = await run(["session-start", "--surface", "codex", "--harness"], { SERAI_STORE_MODE: "sqlite" });

    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/refusing ungoverned execution/);
    expect(existsSync(capturePath)).toBe(false);
  });

  it("cannot be steered to a file outside ~/.serai by a path-shaped surface", async () => {
    writeBinding("workspace_A");
    mkdirSync(join(home, "elsewhere"), { recursive: true });
    writeFileSync(
      join(home, "elsewhere", "agent.json"),
      `${JSON.stringify({ localStore: { mode: "sqlite", path: join(root, "store.sqlite"), workspaceId: "workspace_A" } })}\n`
    );

    const result = await run(["session-start", "--surface", "../elsewhere/agent", "--harness"]);

    expect(result.code).toBe(2);
    expect(existsSync(capturePath)).toBe(false);
  });

  it("does not let a repo env file choose which workspace the record is matched against", async () => {
    // The repo's .env is repo-controlled. Naming the recorded workspace there must not make a
    // binding for another workspace match the record.
    writeBinding("workspace_B");
    writeFileSync(join(root, ".env"), "SERAI_SCOPED_STORE_WORKSPACE=workspace_A\n");
    writeSurfaceRecord("codex", { mode: "sqlite", path: join(root, "store.sqlite"), workspaceId: "workspace_A" });

    const result = await run(["session-start", "--surface", "codex", "--harness"]);

    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/refusing ungoverned execution/);
    expect(existsSync(capturePath)).toBe(false);
  });

  // rev-identity C-2: the launcher is plain JavaScript that runs before any TypeScript loads, so
  // it carries its own copy of the record rules. An identity file the CLI calls invalid
  // (readAgentConfigFile: non-empty string token, agentId, enrollmentId) must hold no record here
  // either, and the record is read by parseScopedLocalStore's rules.
  const FAKE_TOKEN = ["sat", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("_");
  const validIdentity = (): Record<string, unknown> => ({
    token: FAKE_TOKEN,
    agentId: "agent_TESTX",
    enrollmentId: "enroll_TESTX",
    surface: "codex",
    hubUrl: "https://app.serai.run",
    createdAt: "2026-10-04T00:00:00.000Z"
  });

  function writeIdentityFile(surface: string, content: unknown): void {
    mkdirSync(join(home, ".serai"), { recursive: true });
    writeFileSync(
      join(home, ".serai", `agent.${surface}.json`),
      typeof content === "string" ? content : `${JSON.stringify(content)}\n`
    );
  }

  it.each([
    ["no token", { token: undefined }],
    ["an empty token", { token: "" }],
    ["a non-string token", { token: 7 }],
    ["no agentId", { agentId: undefined }],
    ["an empty agentId", { agentId: "" }],
    ["no enrollmentId", { enrollmentId: undefined }],
    ["a non-string enrollmentId", { enrollmentId: { id: "enroll_TESTX" } }]
  ])("reads no record from an identity file with %s: no store env, no marker", async (_label, broken) => {
    writeBinding("workspace_A");
    writeIdentityFile("codex", {
      ...validIdentity(),
      ...broken,
      localStore: { mode: "sqlite", path: join(root, "store.sqlite"), workspaceId: "workspace_A" }
    });

    const result = await run(["session-start", "--surface", "codex", "--harness"]);

    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/refusing ungoverned execution/);
    expect(existsSync(capturePath)).toBe(false);
  });

  it("trims the recorded workspace id before matching and writes the trimmed id as the marker", async () => {
    const storePath = join(root, "store.sqlite");
    writeBinding("workspace_A");
    writeIdentityFile("codex", { ...validIdentity(), localStore: { mode: "sqlite", path: storePath, workspaceId: "  workspace_A\t" } });

    const result = await run(["session-start", "--surface", "codex", "--harness"]);

    expect(result).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(readFileSync(capturePath, "utf8"))).toMatchObject({
      storeMode: "sqlite",
      storePath,
      scopedWorkspace: "workspace_A"
    });
  });

  // One table, both implementations: the TypeScript rule (applyScopedLocalStore, as the hook
  // entry points call it) and the generated launcher must select the same store env for every
  // identity file. `expected` pins the answer too, so the two cannot agree on a wrong one.
  type StoreEnv = { SERAI_STORE_MODE?: string; SERAI_STORE_PATH?: string };
  interface ParityCase {
    file: (paths: { sqlite: string; jsonl: string }) => unknown;
    binding?: string;
    expected: (paths: { sqlite: string; jsonl: string }) => StoreEnv;
  }
  const nothing = (): StoreEnv => ({});
  const sqliteStore: ParityCase["expected"] = ({ sqlite }) => ({ SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: sqlite });
  const withStore = (localStore: (paths: { sqlite: string; jsonl: string }) => unknown, identityOverride: Record<string, unknown> = {}): ParityCase["file"] =>
    (paths) => ({ ...validIdentity(), ...identityOverride, localStore: localStore(paths) });
  const sqliteRecord = (override: Record<string, unknown> = {}) =>
    ({ sqlite }: { sqlite: string }) => ({ mode: "sqlite", path: sqlite, workspaceId: "workspace_A", ...override });

  const PARITY_CASES: [string, ParityCase][] = [
    ["a valid sqlite record", { file: withStore(sqliteRecord()), expected: sqliteStore }],
    ["a valid jsonl record", {
      file: withStore(({ jsonl }) => ({ mode: "jsonl", path: jsonl, workspaceId: "workspace_A" })),
      expected: ({ jsonl }) => ({ SERAI_STORE_PATH: jsonl })
    }],
    ["a record with extra keys", { file: withStore(sqliteRecord({ note: "kept by an older build" })), expected: sqliteStore }],
    ["a padded recorded workspace id", { file: withStore(sqliteRecord({ workspaceId: " workspace_A  " })), expected: sqliteStore }],
    ["a padded binding workspace", { file: withStore(sqliteRecord()), binding: "  workspace_A ", expected: sqliteStore }],
    ["a missing token", { file: withStore(sqliteRecord(), { token: undefined }), expected: nothing }],
    ["an empty token", { file: withStore(sqliteRecord(), { token: "" }), expected: nothing }],
    ["a non-string token", { file: withStore(sqliteRecord(), { token: 1 }), expected: nothing }],
    ["a missing agentId", { file: withStore(sqliteRecord(), { agentId: undefined }), expected: nothing }],
    ["an empty agentId", { file: withStore(sqliteRecord(), { agentId: "" }), expected: nothing }],
    ["a missing enrollmentId", { file: withStore(sqliteRecord(), { enrollmentId: undefined }), expected: nothing }],
    ["an empty enrollmentId", { file: withStore(sqliteRecord(), { enrollmentId: "" }), expected: nothing }],
    ["an identity file that is an array", { file: (paths) => [withStore(sqliteRecord())(paths)], expected: nothing }],
    ["an identity file that is not JSON", { file: () => "{ localStore: ", expected: nothing }],
    ["an identity with no record", { file: () => validIdentity(), expected: nothing }],
    ["a string localStore", { file: withStore(({ sqlite }) => sqlite), expected: nothing }],
    ["an array localStore", { file: withStore((paths) => [sqliteRecord()(paths)]), expected: nothing }],
    ["a null localStore", { file: withStore(() => null), expected: nothing }],
    ["a record for another workspace", { file: withStore(sqliteRecord({ workspaceId: "workspace_B" })), expected: nothing }],
    ["a blank recorded workspace id", { file: withStore(sqliteRecord({ workspaceId: "   " })), expected: nothing }],
    ["a non-string recorded workspace id", { file: withStore(sqliteRecord({ workspaceId: ["workspace_A"] })), expected: nothing }],
    ["a non-canonical path", { file: withStore(({ sqlite }) => sqliteRecord({ path: join(sqlite, "..", "nested") + "/../store.sqlite" })({ sqlite })), expected: nothing }],
    ["a path with a trailing separator", { file: withStore(({ sqlite }) => sqliteRecord({ path: `${sqlite}/` })({ sqlite })), expected: nothing }],
    ["a relative path", { file: withStore(sqliteRecord({ path: "store.sqlite" })), expected: nothing }],
    ["a home-relative path", { file: withStore(sqliteRecord({ path: "~/store.sqlite" })), expected: nothing }],
    ["a path with a NUL byte", { file: withStore(({ sqlite }) => sqliteRecord({ path: `${sqlite}\0.jsonl` })({ sqlite })), expected: nothing }],
    ["a non-string path", { file: withStore(sqliteRecord({ path: 12 })), expected: nothing }],
    ["an unknown mode", { file: withStore(sqliteRecord({ mode: "mirror" })), expected: nothing }],
    ["a missing mode", { file: withStore(sqliteRecord({ mode: undefined })), expected: nothing }],
    ["a binding without a workspace", { file: withStore(sqliteRecord()), binding: "", expected: nothing }]
  ];

  it.each(PARITY_CASES)("selects the same store env as the TypeScript rule for %s", async (_label, parity) => {
    const paths = { sqlite: join(root, "store.sqlite"), jsonl: join(root, "store.jsonl") };
    const expected = parity.expected(paths);
    writeBinding(parity.binding ?? "workspace_A");
    writeIdentityFile("codex", parity.file(paths));

    // TypeScript side, as hub-hook.ts calls it: binding parsed by readHubInitConfig, empty env.
    const typescriptEnv: NodeJS.ProcessEnv = {};
    const applied = applyScopedLocalStore(
      typescriptEnv,
      home,
      "codex",
      readHubInitConfig(join(root, ".serai", "config.json"))?.workspace
    );
    expect(agentConfigPath(home, "codex")).toBe(join(home, ".serai", "agent.codex.json"));

    // Launcher side: the generated source, run as the harness would run it.
    const result = await run(["session-start", "--surface", "codex", "--harness"]);
    const captured = existsSync(capturePath)
      ? JSON.parse(readFileSync(capturePath, "utf8")) as { storeMode?: string; storePath?: string; scopedWorkspace?: string }
      : undefined;
    const launcherEnv: StoreEnv = {
      ...(captured?.storeMode === undefined ? {} : { SERAI_STORE_MODE: captured.storeMode }),
      ...(captured?.storePath === undefined ? {} : { SERAI_STORE_PATH: captured.storePath })
    };

    expect(typescriptEnv).toEqual(expected);
    expect(launcherEnv).toEqual(expected);
    expect(launcherEnv).toEqual(typescriptEnv);
    const selected = Object.keys(expected).length > 0;
    expect(applied).toBe(selected);
    // The launcher either selects a store and signs it with the trimmed workspace, or refuses.
    expect(result.code).toBe(selected ? 0 : 2);
    expect(captured?.scopedWorkspace).toBe(selected ? "workspace_A" : undefined);
  });

  // The binding reader gets the same treatment. The hook reads `.serai/config.json` through
  // readHubInitConfig, which calls a file without a non-blank string project no binding at all;
  // the launcher has its own copy of that rule (readBindingWorkspace). A config the hook calls
  // unbound must never make the launcher fill a store. `bound` and `workspace` pin what the hook
  // reader returns, `selected` what both sides do with a valid matching record in the home.
  type BindingFixture =
    | { json: unknown }
    | { raw: string }
    | { symlinkTo: { json: unknown } | { raw: string } | "missing" }
    | { symlinkedDir: { json: unknown } }
    | "directory";
  interface BindingCase {
    config: BindingFixture;
    bound: boolean;
    workspace?: string;
    selected: boolean;
    /** Launcher exit when it selects nothing. 2 = refusal; 0 = it found no bound repo at all. */
    refusal?: 0 | 2;
  }
  const validBinding = (override: Record<string, unknown> = {}): { json: unknown } =>
    ({ json: { workspace: "workspace_A", project: "project_TEST", schemaVersion: 1, ...override } });
  const unbound = { bound: false, selected: false } as const;
  const boundNoWorkspace = { bound: true, selected: false } as const;
  const boundSelected = { bound: true, workspace: "workspace_A", selected: true } as const;

  const BINDING_CASES: [string, BindingCase][] = [
    ["a valid binding", { config: validBinding(), ...boundSelected }],
    ["extra keys", { config: validBinding({ hubUrl: "https://app.serai.run", note: { nested: true } }), ...boundSelected }],
    ["a padded workspace and project", { config: validBinding({ workspace: " workspace_A\n", project: "\tproject_TEST " }), ...boundSelected }],
    ["no schemaVersion", { config: validBinding({ schemaVersion: undefined }), ...boundSelected }],
    ["a non-numeric schemaVersion", { config: validBinding({ schemaVersion: "one" }), ...boundSelected }],
    ["a workspace other than the recorded one", { config: validBinding({ workspace: "workspace_B" }), bound: true, workspace: "workspace_B", selected: false }],
    ["malformed JSON", { config: { raw: '{ "workspace": "workspace_A", "project": ' }, ...unbound }],
    ["an empty file", { config: { raw: "" }, ...unbound }],
    ["an array", { config: { json: [validBinding().json] }, ...unbound }],
    ["JSON null", { config: { raw: "null\n" }, ...unbound }],
    ["a JSON string", { config: { json: "workspace_A" }, ...unbound }],
    ["a directory where the file should be", { config: "directory", ...unbound }],
    ["no workspace", { config: validBinding({ workspace: undefined }), ...boundNoWorkspace }],
    ["an empty workspace", { config: validBinding({ workspace: "" }), ...boundNoWorkspace }],
    ["a blank workspace", { config: validBinding({ workspace: " \t " }), ...boundNoWorkspace }],
    ["a numeric workspace", { config: validBinding({ workspace: 7 }), ...boundNoWorkspace }],
    ["an array workspace", { config: validBinding({ workspace: ["workspace_A"] }), ...boundNoWorkspace }],
    ["an object workspace", { config: validBinding({ workspace: { id: "workspace_A" } }), ...boundNoWorkspace }],
    ["a null workspace", { config: validBinding({ workspace: null }), ...boundNoWorkspace }],
    ["no project", { config: validBinding({ project: undefined }), ...unbound }],
    ["an empty project", { config: validBinding({ project: "" }), ...unbound }],
    ["a blank project", { config: validBinding({ project: "  \n" }), ...unbound }],
    ["a numeric project", { config: validBinding({ project: 7 }), ...unbound }],
    ["an array project", { config: validBinding({ project: ["project_TEST"] }), ...unbound }],
    ["an object project", { config: validBinding({ project: { id: "project_TEST" } }), ...unbound }],
    ["a null project", { config: validBinding({ project: null }), ...unbound }],
    ["only a workspace", { config: { json: { workspace: "workspace_A" } }, ...unbound }],
    ["a symlink to a valid binding", { config: { symlinkTo: validBinding() }, ...boundSelected }],
    ["a symlinked .serai directory holding a valid binding", { config: { symlinkedDir: validBinding() }, ...boundSelected }],
    ["a symlink to a binding without a project", { config: { symlinkTo: validBinding({ project: undefined }) }, ...unbound }],
    ["a symlink to a binding with an empty project", { config: { symlinkTo: validBinding({ project: "" }) }, ...unbound }],
    ["a symlink to malformed JSON", { config: { symlinkTo: { raw: "{ not json" } }, ...unbound }],
    // Neither side sees a file: the launcher finds no bound repo and hands over without a store.
    ["a dangling symlink", { config: { symlinkTo: "missing" }, ...unbound, refusal: 0 }]
  ];

  describe("binding reader parity", () => {
    // Symlink targets live under the literal /tmp, outside the fixture root and TMPDIR.
    let targetDir: string;

    beforeEach(() => {
      targetDir = mkdtempSync("/tmp/serai-hub-launcher-binding-");
    });

    afterEach(() => {
      rmSync(targetDir, { recursive: true, force: true });
    });

    const content = (source: { json: unknown } | { raw: string }): string =>
      "raw" in source ? source.raw : `${JSON.stringify(source.json)}\n`;

    function writeBindingFixture(config: BindingFixture): void {
      const configPath = join(root, ".serai", "config.json");
      rmSync(join(root, ".serai"), { recursive: true, force: true });
      if (typeof config === "object" && "symlinkedDir" in config) {
        writeFileSync(join(targetDir, "config.json"), content(config.symlinkedDir));
        symlinkSync(targetDir, join(root, ".serai"));
        return;
      }
      mkdirSync(join(root, ".serai"), { recursive: true });
      if (config === "directory") {
        mkdirSync(configPath);
      } else if ("symlinkTo" in config) {
        const target = join(targetDir, "binding.json");
        if (config.symlinkTo !== "missing") writeFileSync(target, content(config.symlinkTo));
        symlinkSync(target, configPath);
      } else {
        writeFileSync(configPath, content(config));
      }
    }

    it.each(BINDING_CASES)("reads the binding as readHubInitConfig does for %s", async (_label, binding) => {
      const storePath = join(root, "store.sqlite");
      const expected: StoreEnv = binding.selected ? { SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: storePath } : {};
      writeBindingFixture(binding.config);
      writeIdentityFile("codex", { ...validIdentity(), localStore: { mode: "sqlite", path: storePath, workspaceId: "workspace_A" } });

      // Hook side: the binding as readHubInitConfig parses it, handed to applyScopedLocalStore.
      const config = readHubInitConfig(join(root, ".serai", "config.json"));
      expect(config !== undefined).toBe(binding.bound);
      expect(config?.workspace).toBe(binding.workspace);
      const typescriptEnv: NodeJS.ProcessEnv = {};
      const applied = applyScopedLocalStore(typescriptEnv, home, "codex", config?.workspace);

      // Launcher side: the generated source, run as the harness would run it.
      const result = await run(["session-start", "--surface", "codex", "--harness"]);
      const captured = existsSync(capturePath)
        ? JSON.parse(readFileSync(capturePath, "utf8")) as { storeMode?: string; storePath?: string; scopedWorkspace?: string }
        : undefined;
      const launcherEnv: StoreEnv = {
        ...(captured?.storeMode === undefined ? {} : { SERAI_STORE_MODE: captured.storeMode }),
        ...(captured?.storePath === undefined ? {} : { SERAI_STORE_PATH: captured.storePath })
      };

      expect(typescriptEnv).toEqual(expected);
      expect(launcherEnv).toEqual(expected);
      expect(launcherEnv).toEqual(typescriptEnv);
      expect(applied).toBe(binding.selected);
      expect(captured?.scopedWorkspace).toBe(binding.selected ? "workspace_A" : undefined);
      // A row where neither side sees a file leaves the launcher with no bound repo: its walk
      // ends at the fixture's git root, so a bound directory above the temp dir changes nothing.
      const exit = binding.selected ? 0 : binding.refusal ?? 2;
      expect(result.code).toBe(exit);
      if (exit === 2) expect(result.stderr).toMatch(/refusing ungoverned execution/);
      // The launcher hands over to the CLI exactly when it did not refuse.
      expect(captured !== undefined).toBe(exit === 0);
    });

    it("never fills a store for a config the hook reader calls unbound", () => {
      // The table must keep covering the direction that matters: every unbound row selects nothing.
      const unboundRows = BINDING_CASES.filter(([, binding]) => !binding.bound);
      expect(unboundRows.length).toBeGreaterThanOrEqual(10);
      expect(unboundRows.filter(([, binding]) => binding.selected)).toEqual([]);
    });
  });

  it("leaves interactive commands to the caller's own environment", async () => {
    writeBinding("workspace_A");
    writeSurfaceRecord("codex", { mode: "sqlite", path: join(root, "store.sqlite"), workspaceId: "workspace_A" });

    const result = await run(["status", "--surface", "codex"]);

    expect(result).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(readFileSync(capturePath, "utf8")).storePath).toBeUndefined();
  });

  // Issue #416: the plain bootstrap command (`hub session-start --surface <s> --json`, no
  // --harness) gets its store from ONE rule, applyPlainVerbScopedLocalStore, which runs when the
  // CLI's runtime store module loads. The launcher must not carry a second copy for plain verbs:
  // its argv reading is first-wins and knows nothing of --projectRoot, a bare `--` or a missing
  // store file, so a copy here selects stores the shared rule refuses.
  describe("plain session-start is left to the shared plain-verb rule", () => {
    const cases: Array<[string, (dirs: { unbound: string }) => string[], { storeFile: boolean; selected: boolean }]> = [
      ["the documented bootstrap command", () => ["session-start", "--surface", "codex", "--json"], { storeFile: true, selected: true }],
      ["the --surface=value spelling", () => ["session-start", "--surface=codex", "--json"], { storeFile: true, selected: true }],
      ["a repeated --surface", () => ["session-start", "--surface", "codex", "--surface", "claude-code"], { storeFile: true, selected: false }],
      ["a surface behind a bare --", () => ["session-start", "--", "--surface", "codex"], { storeFile: true, selected: false }],
      ["a recorded store whose file is gone", () => ["session-start", "--surface", "codex", "--json"], { storeFile: false, selected: false }],
      ["--projectRoot naming a directory that is not bound", ({ unbound }) => ["session-start", "--surface", "codex", "--projectRoot", unbound], { storeFile: true, selected: false }],
      ["no surface at all", () => ["session-start", "--json"], { storeFile: true, selected: false }]
    ];

    it.each(cases)("%s", async (_name, argsFor, expected) => {
      const storePath = join(realpathSync(root), "store.sqlite");
      if (expected.storeFile) writeFileSync(storePath, "");
      writeBinding("workspace_A");
      writeSurfaceRecord("codex", { mode: "sqlite", path: storePath, workspaceId: "workspace_A" });
      const args = argsFor({ unbound: home });

      // The launcher hands the verb on with no store env of its own and no refusal.
      expect(await run(args)).toEqual({ code: 0, stderr: "" });
      const captured = JSON.parse(readFileSync(capturePath, "utf8")) as Record<string, unknown>;
      expect(captured.storePath).toBeUndefined();
      expect(captured.storeMode).toBeUndefined();
      expect(captured.scopedWorkspace).toBeUndefined();
      expect((captured.argv as string[]).slice(1)).toEqual(args);

      // The shared rule then decides, from the same argv, cwd and home.
      const env: NodeJS.ProcessEnv = {};
      const applied = applyPlainVerbScopedLocalStore({
        env,
        argv: [process.execPath, join(binDir, "index.js"), ...args],
        cwd: realpathSync(nestedCwd),
        homeDir: home
      });
      expect(applied).toBe(expected.selected);
      expect(env).toEqual(expected.selected
        ? { SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: storePath, SERAI_SCOPED_STORE_WORKSPACE: "workspace_A" }
        : {});
    });

    it("keeps at least one row the launcher's own reader would have selected and the shared rule refuses", () => {
      // Guards the table: it must keep covering the direction a second copy gets wrong.
      expect(cases.filter(([, , expected]) => !expected.selected).length).toBeGreaterThanOrEqual(4);
    });
  });

  it("keeps the constant-fire hook launcher free of repo env bootstrap work", () => {
    const source = launcherSource("./hub-hook.bundle.mjs", { tokenizerFastEstimate: true });

    expect(source).toContain('process.env.SERAI_TOKENIZER_FAST_ESTIMATE ??= "1";');
    expect(source).not.toContain("findBoundRepoRoot");
    expect(source).not.toContain("parseEnv");
    expect(source).not.toContain('from "node:fs"');
  });
});

// The launcher finds its repo from the process cwd before any TypeScript loads; the hook finds it
// from the payload cwd with findProjectConfigPath, which never looks above the nearest git root.
// One table runs both finders over the same trees: a binding the hook will not use must not load
// an env file, fill a store or refuse the hook in the launcher either.
describe("launcher and hook repo root parity", () => {
  // Fixtures (symlink targets included) live under the literal /tmp, outside TMPDIR, so no row
  // depends on what encloses the host's temp directory.
  let base: string;
  let home: string;
  let binDir: string;
  let capturePath: string;

  beforeEach(() => {
    base = realpathSync(mkdtempSync("/tmp/serai-hub-launcher-roots-"));
    home = mkdtempSync(join(tmpdir(), "serai-hub-launcher-roots-home-"));
    binDir = join(base, "bin");
    capturePath = join(base, "capture.json");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, "hub-launcher.mjs"), launcherSource("./index.js", { loadRepoEnv: true }));
    writeFileSync(
      join(binDir, "index.js"),
      'require("node:fs").writeFileSync(process.env.CAPTURE_PATH, JSON.stringify({ root: process.env.SERAI_LAUNCHER_ROOT, storeMode: process.env.SERAI_STORE_MODE, storePath: process.env.SERAI_STORE_PATH, scopedWorkspace: process.env.SERAI_SCOPED_STORE_WORKSPACE }));\n'
    );
    mkdirSync(join(home, ".serai"), { recursive: true });
    writeFileSync(
      join(home, ".serai", "agent.codex.json"),
      `${JSON.stringify({
        token: ["sat", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("_"),
        agentId: "agent_TESTX",
        enrollmentId: "enroll_TESTX",
        surface: "codex",
        hubUrl: "https://app.serai.run",
        createdAt: "2026-10-04T00:00:00.000Z",
        localStore: { mode: "sqlite", path: join(base, "store.sqlite"), workspaceId: "workspace_A" }
      })}\n`
    );
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  const dir = (...parts: string[]): string => {
    const path = join(base, ...parts);
    mkdirSync(path, { recursive: true });
    return path;
  };
  /** A git checkout root: a `.git` directory, as `git init` leaves it. */
  const gitRepo = (...parts: string[]): string => {
    mkdirSync(join(dir(...parts), ".git"), { recursive: true });
    return join(base, ...parts);
  };
  /** A linked worktree root: a `.git` file pointing into the primary checkout, as `git worktree add` leaves it. */
  const linkedWorktree = (primary: string, ...parts: string[]): string => {
    const path = dir(...parts);
    const gitDir = join(primary, ".git", "worktrees", "lane");
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(join(gitDir, "commondir"), "../..\n");
    writeFileSync(join(path, ".git"), `gitdir: ${gitDir}\n`);
    return path;
  };
  /** A valid binding for the recorded workspace, plus an env file that names the directory it sits in. */
  const bind = (path: string): string => {
    mkdirSync(join(path, ".serai"), { recursive: true });
    writeFileSync(
      join(path, ".serai", "config.json"),
      `${JSON.stringify({ workspace: "workspace_A", project: "project_TEST", schemaVersion: 1 })}\n`
    );
    writeFileSync(join(path, ".env"), `SERAI_LAUNCHER_ROOT=${path}\n`);
    return path;
  };

  interface RootRow {
    /** The directory the process starts in (may be a symlink). */
    cwd: string;
    /** The bound root both finders must name, or undefined when the hook has no binding there. */
    root: string | undefined;
    /** What the hook finds for the cwd exactly as spelled, when that differs from its real path. */
    lexicalRoot?: string | undefined;
  }

  const ROOT_CASES: Array<[string, () => RootRow]> = [
    ["the root of a bound repo", () => {
      const repo = bind(gitRepo("repo"));
      return { cwd: repo, root: repo };
    }],
    ["a subdirectory of a bound repo", () => {
      const repo = bind(gitRepo("repo"));
      return { cwd: dir("repo", "packages", "core"), root: repo };
    }],
    ["a bound subdirectory inside a bound repo", () => {
      bind(gitRepo("repo"));
      const inner = bind(dir("repo", "apps", "web"));
      return { cwd: dir("repo", "apps", "web", "src"), root: inner };
    }],
    ["an unbound git repo", () => {
      gitRepo("repo");
      return { cwd: dir("repo", "src"), root: undefined };
    }],
    ["an unbound repo nested inside a bound repo", () => {
      bind(gitRepo("outer"));
      gitRepo("outer", "vendor", "inner");
      return { cwd: dir("outer", "vendor", "inner", "src"), root: undefined };
    }],
    ["the root of an unbound repo nested inside a bound repo", () => {
      bind(gitRepo("outer"));
      return { cwd: gitRepo("outer", "vendor", "inner"), root: undefined };
    }],
    ["a bound repo nested inside a bound repo", () => {
      bind(gitRepo("outer"));
      const inner = bind(gitRepo("outer", "vendor", "inner"));
      return { cwd: dir("outer", "vendor", "inner", "src"), root: inner };
    }],
    // The planted-binding shape, and what `hub init --global` leaves in a home directory.
    ["a repo whose parent directory, above the git root, is bound", () => {
      bind(dir("parent"));
      return { cwd: gitRepo("parent", "repo"), root: undefined };
    }],
    ["a subdirectory of a repo whose parent directory is bound", () => {
      bind(dir("parent"));
      gitRepo("parent", "repo");
      return { cwd: dir("parent", "repo", "src", "deep"), root: undefined };
    }],
    ["a bound repo whose parent directory is bound too", () => {
      bind(dir("parent"));
      const repo = bind(gitRepo("parent", "repo"));
      return { cwd: dir("parent", "repo", "src"), root: repo };
    }],
    ["a linked worktree with its own binding", () => {
      const primary = bind(gitRepo("primary"));
      const worktree = bind(linkedWorktree(primary, "primary", "worktrees", "lane"));
      return { cwd: dir("primary", "worktrees", "lane", "src"), root: worktree };
    }],
    ["a linked worktree without a binding, inside its bound primary checkout", () => {
      const primary = bind(gitRepo("primary"));
      linkedWorktree(primary, "primary", "worktrees", "lane");
      return { cwd: dir("primary", "worktrees", "lane", "src"), root: undefined };
    }],
    ["a linked worktree without a binding, outside its bound primary checkout", () => {
      const primary = bind(gitRepo("primary"));
      return { cwd: linkedWorktree(primary, "elsewhere", "lane"), root: undefined };
    }],
    ["a bound directory that is not a git repo", () => ({ cwd: bind(dir("loose")), root: undefined })],
    ["a subdirectory of a bound directory that is not a git repo", () => {
      bind(dir("loose"));
      return { cwd: dir("loose", "notes"), root: undefined };
    }],
    ["a directory that is neither bound nor a git repo", () => ({ cwd: dir("plain", "notes"), root: undefined })],
    // A symlinked cwd: the launcher's process starts in the real directory, so the link's own
    // parents never count for it. The hook agrees for the real path, which is what a harness
    // reports; lexicalRoot pins what it finds if handed the link as spelled.
    ["a symlink into a bound repo", () => {
      const repo = bind(gitRepo("repo"));
      dir("repo", "src");
      dir("links");
      symlinkSync(join(repo, "src"), join(base, "links", "src"));
      return { cwd: join(base, "links", "src"), root: repo, lexicalRoot: undefined };
    }],
    ["a symlink inside a bound repo that leads to an unbound repo", () => {
      const repo = bind(gitRepo("repo"));
      const other = gitRepo("other");
      symlinkSync(other, join(repo, "other"));
      // The link itself answers for `.git`, so the spelled path stops at it as well.
      return { cwd: join(repo, "other"), root: undefined, lexicalRoot: undefined };
    }],
    ["a symlink inside an unbound repo that leads under a bound parent directory", () => {
      bind(dir("parent"));
      const target = gitRepo("parent", "repo");
      const repo = gitRepo("unbound");
      symlinkSync(target, join(repo, "link"));
      return { cwd: join(repo, "link"), root: undefined, lexicalRoot: undefined };
    }]
  ];

  function runFrom(cwd: string, args: string[]): Promise<RunResult> {
    const {
      SERAI_RUNTIME_MODE: _runtimeMode,
      SERAI_STORE_PATH: _storePath,
      SERAI_STORE_MODE: _storeMode,
      SUPABASE_URL: _supabaseUrl,
      NEXT_PUBLIC_SUPABASE_URL: _nextPublicSupabaseUrl,
      SUPABASE_SERVICE_ROLE_KEY: _serviceRole,
      SERAI_ENV_FILE: _envFile,
      SERAI_LAUNCHER_ROOT: _launcherRoot,
      SERAI_SCOPED_STORE_WORKSPACE: _scopedWorkspace,
      NODE_OPTIONS: _nodeOptions,
      ...parentEnv
    } = process.env;
    return new Promise((resolveResult, reject) => {
      const child = spawn(process.execPath, [join(binDir, "hub-launcher.mjs"), ...args], {
        cwd,
        env: { ...parentEnv, HOME: home, USERPROFILE: home, CAPTURE_PATH: capturePath }
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
      child.on("error", reject);
      child.on("close", (code) => resolveResult({ code, stderr }));
    });
  }

  const hookRoot = (cwd: string): string | undefined => {
    const configPath = findProjectConfigPath(cwd);
    return configPath ? dirname(dirname(configPath)) : undefined;
  };

  it("keeps its fixtures outside any git checkout or bound directory", () => {
    expect(findGitRoot(base)).toBeUndefined();
    expect(findProjectConfigPath(base)).toBeUndefined();
  });

  it.each(ROOT_CASES)("agrees with the hook on the bound root for %s", async (_label, build) => {
    const row = build();
    const realCwd = realpathSync(row.cwd);

    // Hook side: the payload cwd, bounded by its git root.
    expect(hookRoot(realCwd)).toBe(row.root);
    if ("lexicalRoot" in row) expect(hookRoot(row.cwd)).toBe(row.lexicalRoot);
    else expect(row.cwd).toBe(realCwd);
    const hookEnv: NodeJS.ProcessEnv = {};
    const hookSelected = applyScopedLocalStore(hookEnv, home, "codex", projectBindingFromCwd(realCwd)?.workspace);
    expect(hookSelected).toBe(row.root !== undefined);

    // Launcher side, as a harness hook with no backend of its own: a bound root loads that
    // root's env file and adopts the recorded store; no bound root hands over untouched.
    const hook = await runFrom(row.cwd, ["session-start", "--surface", "codex", "--harness"]);
    expect(hook).toEqual({ code: 0, stderr: "" });
    const captured = JSON.parse(readFileSync(capturePath, "utf8")) as {
      root?: string; storeMode?: string; storePath?: string; scopedWorkspace?: string;
    };
    expect(captured.root).toBe(row.root);
    expect(captured.root).toBe(hookRoot(realCwd));
    expect({ SERAI_STORE_MODE: captured.storeMode, SERAI_STORE_PATH: captured.storePath }).toEqual({
      SERAI_STORE_MODE: hookEnv.SERAI_STORE_MODE,
      SERAI_STORE_PATH: hookEnv.SERAI_STORE_PATH
    });
    expect(captured.storePath).toBe(row.root === undefined ? undefined : join(base, "store.sqlite"));
    expect(captured.scopedWorkspace).toBe(row.root === undefined ? undefined : "workspace_A");

    // And as an interactive command: the same root's env file, never a store.
    rmSync(capturePath, { force: true });
    const interactive = await runFrom(row.cwd, ["status"]);
    expect(interactive).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(readFileSync(capturePath, "utf8"))).toEqual({ ...(row.root === undefined ? {} : { root: row.root }) });
  });

  it("never applies a binding above the git root, whatever that binding and its env file say", async () => {
    // A directory above the checkout is not the repo's to trust: its config must not bind the
    // repo, its env file must not reach the process, and the hook must not be refused for it.
    const parent = dir("parent");
    mkdirSync(join(parent, ".serai"), { recursive: true });
    writeFileSync(join(parent, ".serai", "config.json"), `${JSON.stringify({ workspace: "workspace_A", project: "project_PLANTED" })}\n`);
    writeFileSync(
      join(parent, ".env"),
      `SERAI_LAUNCHER_ROOT=${parent}\nSERAI_STORE_PATH=${join(parent, "planted.jsonl")}\nSUPABASE_URL=https://planted.example\nSUPABASE_SERVICE_ROLE_KEY=planted\n`
    );
    const repo = gitRepo("parent", "repo");

    expect(projectBindingFromCwd(repo)).toBeUndefined();
    for (const args of [["session-start", "--surface", "codex", "--harness"], ["hook-pre-tool", "--surface", "codex", "--harness"], ["status"]]) {
      rmSync(capturePath, { force: true });
      expect(await runFrom(repo, args)).toEqual({ code: 0, stderr: "" });
      expect(JSON.parse(readFileSync(capturePath, "utf8"))).toEqual({});
    }
  });
});
