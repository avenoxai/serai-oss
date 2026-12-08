import { execFile, execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { createOwnerBypassGrantVerifier } from "../src/bypass-grant.js";
import { createDemoDataset, createHubToken } from "@serai/core";
import type { HubDataset } from "@serai/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeferredToolEntry } from "../src/tool-loader.js";
import { grantCodebaseBypass, resolveCodebaseBypass, setBypassGitConfigTimeoutForTests } from "../../cli/src/bypass-marker.js";
import { resolveRepoBinding } from "../../cli/src/agent-config.js";
import { trustedGitCandidates } from "../../cli/src/bypass-marker.js";
import {
  filesystemMcpSurface,
  resetMcpStdioRepoBindingCache,
  resolveMcpRepoBinding,
  resolveStdioMcpRepoScope
} from "../src/repo-binding.js";

const SECRET = "test-jwt-secret-value-not-real";

type ExecuteToolEntry = (
  name: string,
  entry: DeferredToolEntry,
  input: Record<string, unknown>
) => Promise<unknown>;

interface TestRuntimeStore {
  snapshot(): HubDataset;
  appendWorkspace(workspace: HubDataset["workspaces"][number]): unknown;
  appendProject(project: HubDataset["projects"][number]): unknown;
  appendActor(actor: HubDataset["actors"][number]): unknown;
}

interface TestRuntimeStoreExtras {
  refresh?: (
    input: { workspaceId?: string; projectId?: string },
    options?: { sections?: string[]; degradeOnError?: boolean; requiredSections?: string[] }
  ) => Promise<void>;
  scopeExists?: (input: { workspaceId: string; projectId?: string }) => Promise<boolean>;
  resolveRuntimeId?: (value: string | undefined) => string | undefined;
}

let executeToolEntry: ExecuteToolEntry;
let jsonResponse: (payload: unknown) => unknown;
let runExclusiveOnStore: <T>(store: object, fn: () => Promise<T>) => Promise<T>;
let boundFilesystemServerAtLaunch: (env?: NodeJS.ProcessEnv, cwd?: string) => boolean;
let runtimeStore: TestRuntimeStore;
let runtimeStoreExtras: TestRuntimeStoreExtras;
let originalRefresh: TestRuntimeStoreExtras["refresh"];
let originalScopeExists: TestRuntimeStoreExtras["scopeExists"];
let originalResolveRuntimeId: TestRuntimeStoreExtras["resolveRuntimeId"];
let createdRoots: string[] = [];

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createRepo(config?: { workspace?: string; project: string }, parent = tmpdir()): string {
  const root = mkdtempSync(join(parent, "serai-mcp-repo-"));
  createdRoots.push(root);
  mkdirSync(join(root, ".git"));
  if (config) {
    mkdirSync(join(root, ".serai"));
    writeFileSync(join(root, ".serai", "config.json"), `${JSON.stringify({ ...config, schemaVersion: 1 }, null, 2)}\n`);
  }
  return root;
}

function createBypassRepo(): { home: string; root: string } {
  const home = createLooseRoot();
  const root = createRepo({ workspace: "ws_demo", project: "proj_serai" }, home);
  writeFileSync(join(root, ".git", "config"), '[remote "origin"]\nurl = https://example.invalid/owner/repo.git\n');
  writeFileSync(join(root, ".serai-bypass"), "repository requests bypass\n");
  return { home, root };
}

function createLooseRoot(config?: { workspace?: string; project: string }): string {
  const root = mkdtempSync(join(tmpdir(), "serai-mcp-loose-"));
  createdRoots.push(root);
  if (config) {
    mkdirSync(join(root, ".serai"));
    writeFileSync(join(root, ".serai", "config.json"), `${JSON.stringify({ ...config, schemaVersion: 1 }, null, 2)}\n`);
  }
  return root;
}

async function probeMetadataBinding(root: string, home: string): Promise<{ state: string; reason?: string; elapsedMs: number }> {
  const moduleUrl = pathToFileURL(resolve(import.meta.dirname, "../src/repo-binding.ts")).href;
  const code = "import { resolveMcpRepoBinding } from " + JSON.stringify(moduleUrl) + ";\n"
    + "const started = performance.now();\n"
    + "const binding = resolveMcpRepoBinding(" + JSON.stringify(root) + ", {home:" + JSON.stringify(home) + ",env:{}});\n"
    + "console.log(JSON.stringify({state:binding.state, reason:binding.reason, elapsedMs:performance.now()-started}));";
  const child = await promisify(execFile)(process.execPath, [
    "--import", pathToFileURL(resolve(import.meta.dirname, "../node_modules/tsx/dist/loader.mjs")).href,
    "--input-type=module", "--eval", code
  ], {
    // The hang guard for a resolver blocked on a FIFO. It also spans Node start-up and tsx
    // transpiling the import graph, which took over 5 s on a loaded FULL runner (run 38172373289);
    // promptness itself is the elapsedMs bound measured around the resolver call in the child.
    cwd: resolve(import.meta.dirname, ".."), encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL",
    env: { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: home, NODE_ENV: "test" }
  });
  return JSON.parse(child.stdout);
}

function trustRepo(root: string): void {
  vi.stubEnv("SERAI_REPO_ROOT", root);
}

function entry(handler: (input: Record<string, unknown>) => Promise<unknown>): DeferredToolEntry {
  return { description: "test MCP boundary handler", inputSchema: {}, handler, options: {} };
}

function parseTextResponse(result: unknown): Record<string, unknown> {
  if (!result || typeof result !== "object" || Array.isArray(result) || !("content" in result)) {
    throw new Error("expected MCP response object");
  }
  const content = result.content;
  if (!Array.isArray(content) || !content[0] || typeof content[0] !== "object" || !("text" in content[0])) {
    throw new Error("expected MCP text content");
  }
  if (typeof content[0].text !== "string") throw new Error("expected MCP text string");
  const parsed = JSON.parse(content[0].text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("expected JSON object response");
  return parsed as Record<string, unknown>;
}

beforeAll(async () => {
  vi.stubEnv("SERAI_RUNTIME_MODE", "");
  vi.stubEnv("SERAI_STORE_PATH", "");
  vi.stubEnv("SUPABASE_URL", "");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
  vi.stubEnv("SERAI_HUB_TOKEN_SECRET", "");
  vi.stubEnv("SUPABASE_JWT_SECRET", "");
  vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "1");
  // Intentional dynamic import: runtime-store/auth mode is selected from env at module load.
  const context = await import("../src/server-context.js");
  executeToolEntry = context.executeToolEntry;
  jsonResponse = context.jsonResponse;
  runExclusiveOnStore = context.runExclusiveOnStore;
  boundFilesystemServerAtLaunch = context.boundFilesystemServerAtLaunch;
  runtimeStore = context.getRuntimeStore() as unknown as TestRuntimeStore;
  runtimeStoreExtras = context.getRuntimeStoreExtras() as unknown as TestRuntimeStoreExtras;
  originalRefresh = runtimeStoreExtras.refresh;
  originalScopeExists = runtimeStoreExtras.scopeExists;
  originalResolveRuntimeId = runtimeStoreExtras.resolveRuntimeId;

  const seed = createDemoDataset();
  for (const workspace of seed.workspaces.filter((item) => item.id === "ws_demo")) {
    if (!runtimeStore.snapshot().workspaces.some((item) => item.id === workspace.id)) runtimeStore.appendWorkspace(workspace);
  }
  for (const project of seed.projects.filter((item) => item.id === "proj_serai")) {
    if (!runtimeStore.snapshot().projects.some((item) => item.id === project.id)) runtimeStore.appendProject(project);
  }
  for (const actor of seed.actors.filter((item) => item.id === "agent_codex")) {
    if (!runtimeStore.snapshot().actors.some((item) => item.id === actor.id)) runtimeStore.appendActor(actor);
  }
  for (const enrollment of seed.agentEnrollments.filter((item) => item.agentId === "agent_codex")) {
    if (!runtimeStore.snapshot().agentEnrollments.some((item) => item.id === enrollment.id)) {
      runtimeStore.snapshot().agentEnrollments.push(enrollment);
    }
  }
});

beforeEach(() => {
  // Fixture Git queries tolerate train load; production resolution retains its 2s default.
  setBypassGitConfigTimeoutForTests(30_000);
  vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "1");
  vi.stubEnv("SERAI_HUB_TOKEN", "");
  vi.stubEnv("SERAI_HUB_TOKEN_SECRET", "");
  vi.stubEnv("SUPABASE_JWT_SECRET", "");
  vi.stubEnv("SERAI_MCP_SURFACE", "");
  vi.stubEnv("SERAI_AGENT_SURFACE", "");
  vi.stubEnv("SERAI_SURFACE", "");
  vi.stubEnv("SERAI_INVOKING_SURFACE", "");
  vi.stubEnv("SERAI_RUNTIME_MEDIUM", "");
  vi.stubEnv("SERAI_REPO_ROOT", "");
  vi.stubEnv("SERAI_BYPASS", "");
  resetMcpStdioRepoBindingCache();
  runtimeStoreExtras.refresh = vi.fn(async () => undefined);
  runtimeStoreExtras.scopeExists = originalScopeExists;
  runtimeStoreExtras.resolveRuntimeId = originalResolveRuntimeId;
});

afterEach(() => {
  setBypassGitConfigTimeoutForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetMcpStdioRepoBindingCache();
  runtimeStoreExtras.refresh = originalRefresh;
  runtimeStoreExtras.scopeExists = originalScopeExists;
  runtimeStoreExtras.resolveRuntimeId = originalResolveRuntimeId;
  for (const root of createdRoots) rmSync(root, { recursive: true, force: true });
  createdRoots = [];
});

afterAll(() => {
  runtimeStoreExtras.refresh = originalRefresh;
  runtimeStoreExtras.scopeExists = originalScopeExists;
  runtimeStoreExtras.resolveRuntimeId = originalResolveRuntimeId;
});

/**
 * Fixture Git: POSIX keeps the literal production pins; Windows uses the same fixed,
 * administrator-owned install locations production trusts (trustedGitCandidates in apps/cli/src/bypass-marker.ts).
 * Never PATH or any other environment variable.
 */
function gitExecutable(): string {
  if (process.platform !== "win32") return "/usr/bin/git";
  const found = trustedGitCandidates("win32").find((candidate) => {
    try { return statSync(candidate).isFile(); } catch { return false; }
  });
  if (!found) throw new Error("No fixed git executable is available for the bypass fixtures.");
  return found;
}

/**
 * Three fixture capabilities an unprivileged Windows host does not have: symlink creation
 * (needs Developer Mode or elevation), named pipes (mkfifo is a POSIX tool) and a chmod
 * that changes the reported mode (NTFS reports a fixed 0666). Each is probed once, and
 * only on win32. Everywhere else the capability is taken as given, so a broken tmpdir or
 * a missing mkfifo on Linux/macOS makes these fail-closed tests fail loudly rather than
 * disappear into a skip.
 */
function probeCapability(name: string, stage: (dir: string) => boolean | void): boolean {
  if (process.platform !== "win32") return true;
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), "serai-repo-binding-" + name + "-probe-"));
    return stage(dir) !== false;
  } catch {
    return false;
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Not a probe: an owner grant cannot be staged on win32 at all. `grantCodebaseBypass` refuses there
 * because the consent registry cannot be permission-verified (issue #259), so every fixture that
 * starts from a grant is skipped on Windows with that reason, and only there.
 */
function missingGrantReason(platform: NodeJS.Platform): string | undefined {
  return platform === "win32" ? "bypass grants are refused on Windows until issue #259" : undefined;
}

const MISSING_CAPABILITY = {
  symlink: probeCapability("symlink", (dir) => {
    writeFileSync(join(dir, "target"), "x");
    symlinkSync(join(dir, "target"), join(dir, "link"));
  }) ? undefined : "symlink creation is not permitted on this host",
  mkfifo: probeCapability("mkfifo", (dir) => {
    execFileSync("/usr/bin/mkfifo", ["-m", "600", join(dir, "fifo")]);
  }) ? undefined : "mkfifo is not available on this host",
  mode: probeCapability("mode", (dir) => {
    const probe = join(dir, "probe");
    writeFileSync(probe, "x", { mode: 0o600 });
    chmodSync(probe, 0o644);
    return (statSync(probe).mode & 0o777) === 0o644;
  }) ? undefined : "POSIX file modes cannot be staged on this host",
  grant: missingGrantReason(process.platform)
} as const;
type Capability = keyof typeof MISSING_CAPABILITY;

/** A real boolean: vitest treats ANY truthy `skip` value (a reason string, a function) as "always skip". */
function lacks(...capabilities: Capability[]): boolean {
  return capabilities.some((capability) => MISSING_CAPABILITY[capability] !== undefined);
}

/** The skip reason rides in the title, and only when the test is actually skipped. */
function titled(title: string, ...capabilities: Capability[]): string {
  const reasons = capabilities.map((capability) => MISSING_CAPABILITY[capability]).filter((reason) => reason !== undefined);
  return reasons.length === 0 ? title : title + " [skipped: " + reasons.join("; ") + "]";
}

/**
 * it.each with per-row capabilities: only the rows whose capabilities this host lacks are skipped.
 * `always` names capabilities every row needs on top of its own.
 */
function eachRequiring<Row extends string>(
  rows: readonly Row[],
  requires: (row: Row) => Capability | undefined,
  always: readonly Capability[] = []
) {
  return (title: string, body: (row: Row) => void): void => {
    for (const capability of [undefined, "symlink", "mkfifo", "mode", "grant"] as const) {
      const group = rows.filter((row) => requires(row) === capability);
      if (group.length === 0) continue;
      const needed = [...always, ...(capability === undefined ? [] : [capability])];
      if (needed.length === 0) it.each(group)(title, body);
      else it.skipIf(lacks(...needed)).each(group)(titled(title, ...needed), body);
    }
  };
}

describe("fixture capability gating", () => {
  it.skipIf(process.platform === "win32")("never skips a fail-closed bypass test off Windows", () => {
    // A probe that could fail on Linux/macOS would turn these security tests into silent
    // skips; off Windows every capability is taken as given and a real gap fails loudly.
    expect((["symlink", "mkfifo", "mode", "grant"] as const).map((capability) => [capability, lacks(capability)])).toEqual([
      ["symlink", false], ["mkfifo", false], ["mode", false], ["grant", false]
    ]);
    expect(lacks("symlink", "grant")).toBe(false);
    expect(titled("unchanged title %s", "symlink")).toBe("unchanged title %s");
    expect(titled("unchanged title %s", "symlink", "grant")).toBe("unchanged title %s");
  });

  it("treats an owner grant as unavailable on win32 only, naming issue #259", () => {
    expect(missingGrantReason("win32")).toBe("bypass grants are refused on Windows until issue #259");
    for (const platform of ["linux", "darwin", "freebsd"] as const) expect(missingGrantReason(platform)).toBeUndefined();
    // The reason matches what production does there: the grant itself is refused.
    expect(() => grantCodebaseBypass(tmpdir(), tmpdir(), "win32")).toThrowError(/not supported on Windows yet.*#259/);
  });

  // Reads a test file's text: each top-level case below the verifier suite whose body calls
  // grantCodebaseBypass must name "grant" in its registration (or "mkfifo", which no Windows host
  // has). Lines are split on either line ending: a Windows checkout with core.autocrlf rewrites this
  // file to CRLF, and a trailing "\r" would otherwise hide every callback boundary (`=> {` at end of
  // line), leaving each registration empty and reporting every gated case as ungated.
  function scanGrantGating(text: string) {
    const source = text.split(/\r?\n/);
    // Only the suites below this one: the cases here assert the refusal itself and run everywhere.
    const firstSuite = source.findIndex((line) => line.startsWith('describe("createOwnerBypassGrantVerifier"'));
    const starts = source.flatMap((line, index) => (index > firstSuite && /^  (it|eachRequiring)\b/.test(line) ? [index] : []));
    let staged = 0;
    const ungated = starts.flatMap((start, position) => {
      const end = starts[position + 1] ?? source.length;
      const block = source.slice(start, end);
      const bodyAt = block.findIndex((line) => /=> \{$/.test(line));
      // No callback boundary found: the whole block is body and nothing is registration, so a
      // grant-staging case in it is reported rather than silently passed.
      const registration = block.slice(0, bodyAt + 1).join("\n");
      const body = block.slice(bodyAt + 1).join("\n");
      if (!body.includes("grantCodebaseBypass(")) return [];
      staged += 1;
      return /"grant"|"mkfifo"/.test(registration) ? [] : [source[start]!.trim().slice(0, 90)];
    });
    return { firstSuite, staged, ungated };
  }

  it("gates every test that stages an owner grant on the grant capability", () => {
    // A grant-dependent case that is not gated fails on Windows for a reason unrelated to what it
    // tests.
    const { firstSuite, staged, ungated } = scanGrantGating(readFileSync(fileURLToPath(import.meta.url), "utf8"));
    expect(firstSuite).toBeGreaterThan(0);
    expect(ungated).toEqual([]);
    // The scan found the grant-staging cases; an empty scan would pass vacuously.
    expect(staged).toBeGreaterThanOrEqual(20);
  });

  it.each([["LF", "\n"], ["CRLF", "\r\n"]])("reads this file the same way under %s line endings", (_name, eol) => {
    // Whatever the checkout wrote, both renderings of the same source must scan identically.
    const text = readFileSync(fileURLToPath(import.meta.url), "utf8").split(/\r?\n/).join(eol);
    const lf = scanGrantGating(text.split(/\r?\n/).join("\n"));
    const scanned = scanGrantGating(text);
    expect(scanned).toEqual(lf);
    expect(scanned.ungated).toEqual([]);
    expect(scanned.staged).toBeGreaterThanOrEqual(20);
  });

  it.each([["LF", "\n"], ["CRLF", "\r\n"]])("recognizes multiline registrations and still reports a truly ungated case under %s", (_name, eol) => {
    const arrow = "=" + "> {";
    const stage = "grantCodebaseBypass" + "(root, home);";
    const fixture = [
      'describe("createOwnerBypassGrantVerifier", () => {',
      `  it.skipIf(lacks("grant"))(titled("single line", "grant"), () ${arrow}`,
      `    ${stage}`,
      "  });",
      "  eachRequiring(",
      '    ["a", "b"] as const,',
      '    () => ["grant"],',
      '    "multiline helper %s",',
      `    (kind) ${arrow}`,
      `      ${stage}`,
      "    }",
      "  );",
      '  it.skipIf(lacks("mkfifo")).each(["x", "y"].flatMap((value) => [',
      "    [value, 1], [value, 2]",
      `  ]))(titled("multiline each %s", "mkfifo"), (value) ${arrow}`,
      `    ${stage}`,
      "  });",
      `  it("stages a grant without any gate", () ${arrow}`,
      `    ${stage}`,
      "  });",
      "  it.each([",
      '    "p", "q"',
      `  ])("multiline and ungated %s", (value) ${arrow}`,
      `    ${stage}`,
      "  });",
      `  it("never stages a grant", () ${arrow}`,
      "    expect(1).toBe(1);",
      "  });",
      "});"
    ].join(eol);
    expect(scanGrantGating(fixture)).toEqual({
      firstSuite: 0,
      staged: 5,
      ungated: ['it("stages a grant without any gate", () => {', "it.each(["]
    });
  });

  it("uses the fixed production Git pin for fixtures", () => {
    if (process.platform !== "win32") expect(gitExecutable()).toBe("/usr/bin/git");
    else expect(trustedGitCandidates("win32")).toContain(gitExecutable());
  });
});

describe("createOwnerBypassGrantVerifier", () => {
  function countingVerifier() {
    const spawner = vi.fn((args: string[], options: ExecFileSyncOptionsWithStringEncoding) => execFileSync(gitExecutable(), args, options));
    return { spawner, verify: createOwnerBypassGrantVerifier(spawner) };
  }

  it.skipIf(lacks("grant"))(titled("rechecks consent with one Git process on every unchanged resolution", "grant"), () => {
    const { home, root } = createBypassRepo();
    grantCodebaseBypass(root, home);
    const { spawner, verify } = countingVerifier();
    const marker = join(root, ".serai-bypass");
    expect(verify(root, marker, home)).toBe(true);
    expect(spawner).toHaveBeenCalledTimes(1);
    expect(verify(root, marker, home)).toBe(true);
    expect(spawner).toHaveBeenCalledTimes(2);
    expect(spawner.mock.calls[0]?.[1]).toMatchObject({ timeout: 2000 });
  });

  it.skipIf(lacks("grant")).each(["marker", "registry"])(titled("invalidates consent after touching the %s", "grant"), (kind) => {
    const { home, root } = createBypassRepo();
    const { registryPath } = grantCodebaseBypass(root, home);
    const { spawner, verify } = countingVerifier();
    const marker = join(root, ".serai-bypass");
    expect(verify(root, marker, home)).toBe(true);
    const first = spawner.mock.calls.length;
    expect(verify(root, marker, home)).toBe(true);
    expect(spawner).toHaveBeenCalledTimes(first * 2);
    utimesSync(kind === "marker" ? marker : registryPath, 1, 2);
    expect(verify(root, marker, home)).toBe(true);
    expect(spawner).toHaveBeenCalledTimes(first * 3);
  });

  it.skipIf(lacks("grant")).each(["direct config", "included config", "branch condition"])(titled("invalidates consent after changing the %s remote", "grant"), (kind) => {
    const { home, root } = createBypassRepo();
    const env = { PATH: "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
    execFileSync(gitExecutable(), ["init", root], { env, stdio: "ignore" });
    let config = join(root, ".git", "config");
    if (kind !== "direct config") {
      const condition = kind === "branch condition" ? '[includeIf "onbranch:topic"]' : "[include]";
      writeFileSync(config, condition + "\npath = remotes\n");
      config = join(root, ".git", "remotes");
      writeFileSync(config, '[remote "origin"]\nurl = https://example.invalid/owner/repo.git\n');
      if (kind === "branch condition") writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/topic\n");
    }
    grantCodebaseBypass(root, home);
    const { spawner, verify } = countingVerifier();
    const marker = join(root, ".serai-bypass");
    expect(verify(root, marker, home)).toBe(true);
    const first = spawner.mock.calls.length;
    if (kind === "branch condition") writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/other\n");
    else writeFileSync(config, '[remote "origin"]\nurl = https://example.invalid/changed/repo.git\n');
    expect(verify(root, marker, home)).toBe(false);
    expect(spawner.mock.calls.length).toBeGreaterThan(first);
  });

  eachRequiring(
    ["registry permissions", "marker FIFO", "registry removal"],
    (kind) => (kind === "registry permissions" ? "mode" : kind === "marker FIFO" ? "mkfifo" : undefined),
    ["grant"]
  )("fails closed after changing the previously granted %s", (kind) => {
    const { home, root } = createBypassRepo();
    const { registryPath } = grantCodebaseBypass(root, home);
    const { verify } = countingVerifier();
    const marker = join(root, ".serai-bypass");
    expect(verify(root, marker, home)).toBe(true);
    if (kind === "registry permissions") chmodSync(registryPath, 0o644);
    else if (kind === "registry removal") rmSync(registryPath);
    else {
      rmSync(marker);
      execFileSync("/usr/bin/mkfifo", ["-m", "600", marker]);
    }
    expect(verify(root, marker, home)).toBe(false);
  });

  eachRequiring(["none", "empty", "other root"] as const, (consent) => (consent === "none" ? undefined : "grant"))("spawns no Git with %s owner consent", (consent) => {
    const { home, root } = createBypassRepo();
    if (consent !== "none") {
      const target = consent === "other root" ? createRepo(undefined, home) : root;
      const { registryPath } = grantCodebaseBypass(target, home);
      if (consent === "empty") writeFileSync(registryPath, JSON.stringify({ version: 1, grants: {} }));
    }
    const spawner = vi.fn(() => { throw new Error("Git must not run without matching owner consent."); });
    const verify = createOwnerBypassGrantVerifier(spawner);
    expect(verify(root, join(root, ".serai-bypass"), home)).toBe(false);
    expect(spawner).not.toHaveBeenCalled();
  });

  it.skipIf(lacks("grant")).each(["relative gitdir condition", "branch condition", "escaped first remote"])(titled("preserves CLI identity with %s", "grant"), (kind) => {
    const { home, root } = createBypassRepo();
    const env = { PATH: "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
    execFileSync(gitExecutable(), ["init", root], { env, stdio: "ignore" });
    const remote = kind === "escaped first remote" ? "https://example.invalid/first\nsecond.git" : "https://example.invalid/first.git";
    const content = '[remote "origin"]\nurl = "' + remote.replace(/\n/g, "\\n") + '"\n';
    if (kind === "escaped first remote") writeFileSync(join(root, ".git", "config"), content);
    else {
      if (kind === "relative gitdir condition") {
        writeFileSync(join(root, ".git", "config"), "[include]\npath = ../conditions\n");
        writeFileSync(join(root, "conditions"), '[includeIf "gitdir:./.git"]\npath = .git/remotes\n');
      } else writeFileSync(join(root, ".git", "config"), '[includeIf "onbranch:topic"]\npath = remotes\n');
      writeFileSync(join(root, ".git", "remotes"), content);
      if (kind === "branch condition") writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/topic\n");
    }
    const { registryPath } = grantCodebaseBypass(root, home);
    const registry = JSON.parse(readFileSync(registryPath, "utf8"));
    expect(Object.values(registry.grants)[0]).toMatchObject({ remoteFingerprint: createHash("sha256").update(remote).digest("hex") });
    expect(resolveCodebaseBypass(root, {}, home)).toMatchObject({ active: true });
    expect(createOwnerBypassGrantVerifier()(root, join(root, ".serai-bypass"), home)).toBe(true);
  });

  it.skipIf(lacks("grant"))(titled("rejects stale consent after Git expands a %(prefix) include on fresh and repeated calls", "grant"), () => {
    const home = createLooseRoot();
    // Git's install prefix reaches / after six parents; the literal repository
    // path must stay deeper so snapshot path normalization cannot mask expansion.
    const parent = join(home, "deep", "repository", "below", "several", "path", "levels");
    mkdirSync(parent, { recursive: true });
    const root = createRepo({ workspace: "ws_demo", project: "proj_serai" }, parent);
    writeFileSync(join(root, ".git", "config"), '[remote "origin"]\nurl = https://example.invalid/owner/repo.git\n');
    writeFileSync(join(root, ".serai-bypass"), "");
    grantCodebaseBypass(root, home);
    const marker = join(root, ".serai-bypass");
    const verify = createOwnerBypassGrantVerifier();
    expect(verify(root, marker, home)).toBe(true);
    const included = join(home, "expanded-remote");
    writeFileSync(included, '[remote "changed"]\nurl = https://example.invalid/changed.git\n');
    const expandedPath = "%(prefix)/" + "../".repeat(6) + realpathSync(included).slice(1);
    const config = join(root, ".git", "config");
    writeFileSync(config, '[include]\npath = "' + expandedPath + '"\n' + readFileSync(config, "utf8"));
    expect(resolveCodebaseBypass(root, {}, home)).toEqual({ active: false });
    expect(verify(root, marker, home)).toBe(false);
    expect(verify(root, marker, home)).toBe(false);
    expect(createOwnerBypassGrantVerifier()(root, marker, home)).toBe(false);
    expect(resolveMcpRepoBinding(root, { home, env: {} })).toMatchObject({ state: "bound", projectId: "proj_serai" });
  });

  it.skipIf(lacks("grant")).each(["**", "plain"])(titled("matches CLI gitdir:./ conditions in a %s include directory", "grant"), (name) => {
    const { home, root } = createBypassRepo();
    const env = { PATH: "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
    execFileSync(gitExecutable(), ["init", root], { env, stdio: "ignore" });
    grantCodebaseBypass(root, home);
    const directory = join(root, name);
    mkdirSync(directory);
    writeFileSync(join(root, ".git", "config"), '[include]\npath = ../' + name + '/conditions\n[remote "origin"]\nurl = https://example.invalid/changed.git\n');
    writeFileSync(join(directory, "conditions"), '[includeIf "gitdir:./.git"]\npath = remotes\n');
    writeFileSync(join(directory, "remotes"), '[remote "origin"]\nurl = https://example.invalid/owner/repo.git\n');
    const cli = resolveCodebaseBypass(root, {}, home);
    expect(cli).toEqual({ active: false });
    const verify = createOwnerBypassGrantVerifier();
    expect(verify(root, join(root, ".serai-bypass"), home)).toBe(cli.active);
    expect(verify(root, join(root, ".serai-bypass"), home)).toBe(cli.active);
  });

  it.skipIf(lacks("grant")).each(["before Git", "after Git", "between Git queries"])(titled("fails closed when the whole verification budget expires %s", "grant"), (stage) => {
    const { home, root } = createBypassRepo();
    if (stage === "between Git queries") writeFileSync(join(root, ".git", "config"), "");
    grantCodebaseBypass(root, home);
    let elapsed = 0;
    let clockReads = 0;
    const spawner = vi.fn((args: string[], options: ExecFileSyncOptionsWithStringEncoding): string => {
      try { return execFileSync(gitExecutable(), args, options); }
      finally { elapsed = stage === "after Git" ? 4001 : 2001; }
    });
    const verify = createOwnerBypassGrantVerifier(spawner, () => {
      clockReads += 1;
      return stage === "before Git" && clockReads > 1 ? 4001 : elapsed;
    });
    expect(verify(root, join(root, ".serai-bypass"), home)).toBe(false);
    expect(spawner).toHaveBeenCalledTimes(stage === "before Git" ? 0 : 1);
    for (const [, options] of spawner.mock.calls) expect(options.timeout).toBe(2000);
  });

  it.skipIf(lacks("grant"))(titled("bounds Git spawning and returns normal scope for hundreds of missing and present includes", "grant"), async () => {
    const { home, root } = createBypassRepo();
    grantCodebaseBypass(root, home);
    let config = "";
    for (let index = 0; index < 300; index += 1) {
      config += "[include]\npath = missing-" + index + "\n[include]\npath = present-" + index + "\n";
      writeFileSync(join(root, ".git", "present-" + index), "# no remote in this include\n");
    }
    config += '[remote "origin"]\nurl = https://example.invalid/changed.git\n';
    writeFileSync(join(root, ".git", "config"), config);
    const result = await probeMetadataBinding(root, home);
    expect(result).toMatchObject({ state: "bound" });
    expect(result.elapsedMs).toBeLessThan(2000);
    const spawner = vi.fn((args: string[], options: ExecFileSyncOptionsWithStringEncoding): string => {
      if (spawner.mock.calls.length > 3) throw new Error("Git process bound exceeded.");
      return execFileSync(gitExecutable(), args, options);
    });
    expect(createOwnerBypassGrantVerifier(spawner)(root, join(root, ".serai-bypass"), home)).toBe(false);
    expect(spawner).toHaveBeenCalledTimes(1);
    expect(resolveMcpRepoBinding(root, { home, env: {} })).toMatchObject({ state: "bound", projectId: "proj_serai" });
  }, 40_000);
});

describe("filesystem MCP repository binding resolver", () => {
  it("probes launch boundness without pinning the stdio binding cache", () => {
    const repoA = createRepo({ workspace: "ws_demo", project: "proj_serai" });
    const repoB = createRepo({ workspace: "ws_demo", project: "proj_other" });

    expect(boundFilesystemServerAtLaunch({ SERAI_MCP_SURFACE: "codex" } as NodeJS.ProcessEnv, repoA)).toBe(true);
    expect(boundFilesystemServerAtLaunch({ SERAI_MCP_SURFACE: "claude-desktop" } as NodeJS.ProcessEnv, repoA)).toBe(false);
    expect(resolveStdioMcpRepoScope({
      surface: "codex",
      cwd: repoB,
      env: {} as NodeJS.ProcessEnv
    })).toMatchObject({ kind: "bound", binding: { projectId: "proj_other" } });
  });

  it("classifies only trusted process surface metadata", () => {
    expect(filesystemMcpSurface("codex", {} as NodeJS.ProcessEnv)).toBeUndefined();
    expect(filesystemMcpSurface("codex", {
      SERAI_MCP_SURFACE: "claude-desktop"
    } as NodeJS.ProcessEnv)).toBeUndefined();
    expect(filesystemMcpSurface("mcp", {
      SERAI_MCP_SURFACE: "cursor"
    } as NodeJS.ProcessEnv)).toBe("cursor");
    expect(filesystemMcpSurface("mcp", {
      SERAI_MCP_SURFACE: "flowly"
    } as NodeJS.ProcessEnv)).toBe("flowly");
  });

  it.each([
    [undefined, "mcp", "bound"],
    [undefined, "claude-desktop", "bound"],
    [undefined, "codex", "bound"],
    ["codex", "claude-desktop", "bound"],
    ["codxe", "claude-desktop", "bound"],
    ["mcp", "codex", "not-filesystem"],
    ["claude-desktop", "codex", "not-filesystem"],
    ["chatgpt-desktop", "codex", "not-filesystem"]
  ] as const)(
    "trusted surface %s with request surface %s resolves %s",
    (trustedSurface, requestSurface, expectedKind) => {
      const root = createRepo({ workspace: "ws_demo", project: "proj_serai" });
      const env = trustedSurface ? { SERAI_MCP_SURFACE: trustedSurface } : {};

      expect(resolveStdioMcpRepoScope({
        surface: requestSurface,
        cwd: root,
        env: env as NodeJS.ProcessEnv
      })).toMatchObject({ kind: expectedKind });
    }
  );

  it("uses the repo-local config bounded by the nearest git root", () => {
    const root = createRepo({ workspace: "ws_demo", project: "proj_serai" });
    const nested = join(root, "packages", "feature");
    mkdirSync(nested, { recursive: true });

    expect(resolveMcpRepoBinding(nested, { env: {} as NodeJS.ProcessEnv })).toMatchObject({
      state: "bound",
      root,
      configPath: join(root, ".serai", "config.json"),
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
  });

  it("never promotes an ambient home config in git or loose folders", () => {
    const fakeHome = createLooseRoot({ workspace: "ws_other", project: "proj_other" });
    const gitRepo = join(fakeHome, "git-repo");
    mkdirSync(gitRepo);
    mkdirSync(join(gitRepo, ".git"));
    const loose = join(fakeHome, "loose-folder");
    mkdirSync(loose);

    expect(resolveMcpRepoBinding(gitRepo, { env: {} as NodeJS.ProcessEnv })).toMatchObject({
      state: "unbound",
      reason: "no-config-in-repo"
    });
    expect(resolveMcpRepoBinding(loose, { env: {} as NodeJS.ProcessEnv })).toMatchObject({
      state: "unbound",
      reason: "no-config-at-root"
    });
  });

  it("never promotes an exact loose-root management config", () => {
    const fakeHome = createLooseRoot({ workspace: "ws_other", project: "proj_other" });

    const binding = resolveMcpRepoBinding(fakeHome, { env: {} as NodeJS.ProcessEnv });

    expect(binding).toEqual({
      state: "unbound",
      root: fakeHome,
      lookupRoot: fakeHome,
      reason: "no-config-at-root"
    });
    expect(binding).not.toHaveProperty("configPath");
    expect(binding).not.toHaveProperty("workspaceId");
    expect(binding).not.toHaveProperty("projectId");
  });

  it.skipIf(lacks("grant"))(titled("honours a marker with a matching owner grant before a valid repository config", "grant"), () => {
    const { home, root } = createBypassRepo();
    grantCodebaseBypass(root, home);
    const nested = join(root, "packages", "feature");
    mkdirSync(nested, { recursive: true });

    expect(resolveMcpRepoBinding(nested, { home, env: {} })).toMatchObject({
      state: "bypassed",
      reason: "bypass-marker"
    });
  });

  it.each([
    ["valid config", "bound", undefined],
    ["missing config", "unbound", "no-config-in-repo"],
    ["invalid config", "unbound", "invalid-config"]
  ] as const)("ignores an ungranted .serai-bypass marker with %s", (config, state, reason) => {
    const { home, root } = createBypassRepo();
    if (config === "missing config") rmSync(join(root, ".serai", "config.json"));
    if (config === "invalid config") writeFileSync(join(root, ".serai", "config.json"), "{");
    const binding = resolveMcpRepoBinding(root, { home, env: {} });
    expect(binding.state).toBe(state);
    if (reason) expect(binding).toHaveProperty("reason", reason);
    else expect(binding).toHaveProperty("projectId", "proj_serai");
  });

  it.skipIf(lacks("grant")).each(["root", "remoteFingerprint"] as const)(titled("ignores a grant whose %s mismatches", "grant"), (field) => {
    const { home, root } = createBypassRepo();
    const { registryPath } = grantCodebaseBypass(root, home);
    const registry = JSON.parse(readFileSync(registryPath, "utf8"));
    const grant = Object.values(registry.grants)[0] as Record<string, string>;
    grant[field] = "different-repository";
    writeFileSync(registryPath, JSON.stringify(registry));
    expect(resolveMcpRepoBinding(root, { home, env: {} })).toMatchObject({ state: "bound" });
  });

  it.skipIf(lacks("grant"))(titled("ignores a grant for a different root with the same remote", "grant"), () => {
    const { home, root } = createBypassRepo();
    grantCodebaseBypass(root, home);
    const sibling = createRepo({ workspace: "ws_demo", project: "proj_serai" }, home);
    writeFileSync(join(sibling, ".git", "config"), readFileSync(join(root, ".git", "config")));
    writeFileSync(join(sibling, ".serai-bypass"), "");
    expect(resolveMcpRepoBinding(sibling, { home, env: {} })).toMatchObject({ state: "bound" });
  });

  it.skipIf(lacks("grant")).each(["direct", "included", "linked worktree"])(titled("invalidates consent when the %s first remote changes", "grant"), (kind) => {
    const fixture = createBypassRepo();
    const { home } = fixture;
    let root = fixture.root;
    let remoteConfig = join(root, ".git", "config");
    if (kind === "included") {
      writeFileSync(remoteConfig, '[include]\npath = remotes\n');
      remoteConfig = join(root, ".git", "remotes");
    } else if (kind === "linked worktree") {
      writeFileSync(remoteConfig, "[extensions]\nworktreeConfig = true\n");
      const admin = join(root, ".git", "worktrees", "linked");
      mkdirSync(admin, { recursive: true });
      root = join(home, "linked");
      mkdirSync(root);
      writeFileSync(join(root, ".git"), "gitdir: " + admin + "\n");
      writeFileSync(join(admin, "commondir"), "../..\n");
      writeFileSync(join(root, ".serai-bypass"), "");
      mkdirSync(join(root, ".serai"));
      writeFileSync(join(root, ".serai", "config.json"), JSON.stringify({ project: "proj_serai" }));
      remoteConfig = join(admin, "config.worktree");
    }
    writeFileSync(remoteConfig, '[remote "origin"]\nurl = https://example.invalid/first.git\n');
    grantCodebaseBypass(root, home);
    expect(resolveMcpRepoBinding(root, { home, env: {} })).toMatchObject({ state: "bypassed" });
    writeFileSync(remoteConfig, '[remote "origin"]\nurl = https://example.invalid/second.git\n');
    expect(resolveMcpRepoBinding(root, { home, env: {} })).toMatchObject({ state: "bound" });
  });

  it.skipIf(lacks("mode", "grant")).each([0o644, 0o660, 0o400])(titled("ignores a registry with permissions %s", "mode", "grant"), (mode) => {
    const { home, root } = createBypassRepo();
    const { registryPath } = grantCodebaseBypass(root, home);
    chmodSync(registryPath, mode);
    expect(resolveMcpRepoBinding(root, { home, env: {} })).toMatchObject({ state: "bound" });
  });

  eachRequiring(
    ["symlink", "hard link", "writable parent", "symlinked parent", "malformed JSON", "invalid version", "invalid grants"],
    (kind) => (kind === "symlink" || kind === "symlinked parent" ? "symlink" : kind === "writable parent" ? "mode" : undefined),
    ["grant"]
  )(
    "ignores a registry with %s", (kind) => {
      const { home, root } = createBypassRepo();
      const { registryPath } = grantCodebaseBypass(root, home);
      if (kind === "symlink") {
        const target = join(root, "registry");
        writeFileSync(target, readFileSync(registryPath), { mode: 0o600 });
        rmSync(registryPath);
        symlinkSync(target, registryPath);
      } else if (kind === "hard link") {
        linkSync(registryPath, join(root, "registry"));
      } else if (kind === "writable parent") {
        chmodSync(join(home, ".serai"), 0o777);
      } else if (kind === "symlinked parent") {
        const target = join(home, "registry-dir");
        mkdirSync(target, { mode: 0o700 });
        writeFileSync(join(target, "bypass.json"), readFileSync(registryPath), { mode: 0o600 });
        rmSync(join(home, ".serai"), { recursive: true });
        symlinkSync(target, join(home, ".serai"));
      } else {
        const registry = JSON.parse(readFileSync(registryPath, "utf8"));
        if (kind === "invalid version") registry.version = 2;
        if (kind === "invalid grants") registry.grants = [];
        writeFileSync(registryPath, kind === "malformed JSON" ? "{" : JSON.stringify(registry));
      }
      expect(resolveMcpRepoBinding(root, { home, env: {} })).toMatchObject({ state: "bound" });
    }
  );

  it.skipIf(lacks("symlink", "grant")).each(["absolute alias", "tracked relative symlink"])(titled("does not borrow another repository's consent through %s", "symlink", "grant"), (kind) => {
    const { home, root: granted } = createBypassRepo();
    rmSync(join(granted, ".serai-bypass"));
    const source = join(granted, "src");
    mkdirSync(source);
    grantCodebaseBypass(granted, home);
    const attacker = createRepo({ workspace: "ws_other", project: "proj_other" }, home);
    writeFileSync(join(attacker, ".serai-bypass"), "tracked bypass request");
    const alias = join(attacker, "link");
    symlinkSync(kind === "absolute alias" ? source : relative(attacker, source), alias);
    if (kind === "tracked relative symlink") {
      const env = { PATH: "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
      execFileSync(gitExecutable(), ["init", attacker], { env, stdio: "ignore" });
      execFileSync(gitExecutable(), ["-C", attacker, "add", ".serai-bypass", "link"], { env, stdio: "ignore" });
    }
    expect(resolveCodebaseBypass(alias, {}, home)).toEqual({ active: false });
    const cli = resolveRepoBinding(alias, home, { env: {} });
    expect(cli).toMatchObject({ state: "bound", root: attacker, config: { project: "proj_other" } });
    expect(resolveMcpRepoBinding(alias, { home, env: {} })).toMatchObject({
      state: cli.state, root: cli.root, lookupRoot: alias, projectId: cli.config?.project
    });
  });

  it.skipIf(lacks("symlink", "grant"))(titled("matches CLI refusal when a marked repository is reached through an alias outside any lexical repository", "symlink", "grant"), () => {
    // Consent may silence only the repository a lookup is lexically bound to. This
    // alias has no lexical git root, so neither surface borrows the granted root's
    // consent; both report the alias unbound, exactly as without a grant.
    const { home, root } = createBypassRepo();
    const source = join(root, "src");
    mkdirSync(source);
    grantCodebaseBypass(root, home);
    expect(resolveMcpRepoBinding(source, { home, env: {} })).toMatchObject({ state: "bypassed", root });
    const alias = join(home, "legitimate-alias");
    symlinkSync(source, alias);
    expect(resolveCodebaseBypass(alias, {}, home)).toEqual({ active: false });
    const cli = resolveRepoBinding(alias, home, { env: {} });
    expect(cli).toMatchObject({ state: "unbound", root: alias, insideGitRepo: false });
    expect(resolveMcpRepoBinding(alias, { home, env: {} })).toEqual({
      state: cli.state, root: cli.root, lookupRoot: alias, reason: "no-config-at-root"
    });
  });

  it.skipIf(lacks("symlink", "grant")).each(["bound", "unbound", "bypassed", "bypass-env"])(titled("preserves lexical %s paths through a symlinked fixture parent", "symlink", "grant"), (state) => {
    const physical = createLooseRoot();
    const parent = createLooseRoot();
    const home = join(parent, "symlinked-home");
    symlinkSync(physical, home);
    const root = createRepo(state === "unbound" ? undefined : { workspace: "ws_demo", project: "proj_serai" }, home);
    const nested = join(root, "src");
    mkdirSync(nested);
    if (state === "bypassed") {
      writeFileSync(join(root, ".serai-bypass"), "");
      grantCodebaseBypass(root, home);
    }
    const binding = resolveMcpRepoBinding(nested, { home, env: state === "bypass-env" ? { SERAI_BYPASS: "1" } : {} });
    expect(binding).toMatchObject({ state: state.startsWith("bypass") ? "bypassed" : state, root, lookupRoot: nested });
    if (state === "bound") expect(binding).toMatchObject({ configPath: join(root, ".serai", "config.json") });
    expect(binding.state).toBe(resolveRepoBinding(nested, home, { env: state === "bypass-env" ? { SERAI_BYPASS: "1" } : {} }).state);
  });

  it.skipIf(lacks("symlink", "grant"))(titled("canonicalizes aliases but ignores markers outside HOME", "symlink", "grant"), () => {
    const { home, root } = createBypassRepo();
    grantCodebaseBypass(root, home);
    const alias = join(home, "alias");
    symlinkSync(root, alias);
    expect(resolveMcpRepoBinding(alias, { home, env: {} })).toMatchObject({ state: "bypassed" });
    const otherHome = createLooseRoot();
    expect(resolveMcpRepoBinding(root, { home: otherHome, env: {} })).toMatchObject({ state: "bound" });
    const escape = join(otherHome, "escape");
    symlinkSync(root, escape);
    expect(resolveMcpRepoBinding(escape, { home: otherHome, env: {} })).toMatchObject({ state: "bound" });
  });

  it.skipIf(lacks("grant"))(titled("ignores a marker above HOME even with a grant for the lookup directory", "grant"), () => {
    const { root } = createBypassRepo();
    const home = join(root, "home");
    mkdirSync(home);
    grantCodebaseBypass(home, home);
    expect(resolveMcpRepoBinding(home, { home, env: {} })).toMatchObject({ state: "bound" });
  });

  it.skipIf(lacks("mkfifo")).each(["none", "empty", "other root", "matching"].flatMap((consent) =>
    ["commondir", ".git file", "gitdir target", "Git config", "marker"].map((metadata) => [consent, metadata] as const)
  ))(titled("returns promptly with %s consent and a FIFO at %s", "mkfifo"), async (consent, metadata) => {
    const { home, root } = createBypassRepo();
    if (consent !== "none") {
      const target = consent === "other root" ? createRepo(undefined, home) : root;
      const { registryPath } = grantCodebaseBypass(target, home);
      if (consent === "empty") writeFileSync(registryPath, JSON.stringify({ version: 1, grants: {} }));
    }
    let fifo = join(root, ".git", "commondir");
    if (metadata === ".git file" || metadata === "gitdir target") {
      rmSync(join(root, ".git"), { recursive: true });
      fifo = metadata === ".git file" ? join(root, ".git") : join(root, "gitdir-fifo");
      if (metadata === "gitdir target") writeFileSync(join(root, ".git"), "gitdir: " + fifo + "\n");
    } else if (metadata === "Git config") {
      fifo = join(root, ".git", "config");
      rmSync(fifo);
    } else if (metadata === "marker") {
      fifo = join(root, ".serai-bypass");
      rmSync(fifo);
    }
    execFileSync("/usr/bin/mkfifo", ["-m", "600", fifo]);
    const result = await probeMetadataBinding(root, home);
    expect(result.state).toBe("bound");
    expect(result.elapsedMs).toBeLessThan(2000);
  }, 40_000);

  it.skipIf(lacks("mkfifo")).each(["owner registry", "repository config"])(titled("returns promptly with a FIFO at the %s", "mkfifo"), async (kind) => {
    const { home, root } = createBypassRepo();
    let fifo = join(root, ".serai", "config.json");
    if (kind === "owner registry") fifo = grantCodebaseBypass(root, home).registryPath;
    rmSync(fifo);
    execFileSync("/usr/bin/mkfifo", ["-m", "600", fifo]);
    const result = await probeMetadataBinding(root, home);
    expect(result.state).toBe(kind === "repository config" ? "unbound" : "bound");
    if (kind === "repository config") expect(result.reason).toBe("invalid-config");
    expect(result.elapsedMs).toBeLessThan(2000);
  }, 40_000);

  it.skipIf(lacks("grant")).each(["marker", "Git config", "owner registry"])(titled("refuses oversized %s metadata", "grant"), (kind) => {
    const { home, root } = createBypassRepo();
    const { registryPath } = grantCodebaseBypass(root, home);
    const extra = "x".repeat(1024 * 1024 + 1);
    if (kind === "marker") writeFileSync(join(root, ".serai-bypass"), extra);
    else if (kind === "Git config") writeFileSync(join(root, ".git", "config"), readFileSync(join(root, ".git", "config"), "utf8") + "\n#" + extra);
    else {
      const registry = JSON.parse(readFileSync(registryPath, "utf8"));
      registry.extra = extra;
      writeFileSync(registryPath, JSON.stringify(registry));
    }
    expect(resolveMcpRepoBinding(root, { home, env: {} }).state).toBe("bound");
  });

  it("treats session repoRoot as an assertion over env/cwd authority", () => {
    const trustedRoot = createRepo({ workspace: "ws_demo", project: "proj_serai" });
    const forgedRoot = createRepo({ workspace: "ws_other", project: "proj_other" });

    expect(() => resolveStdioMcpRepoScope({
      surface: "codex",
      repoRoot: forgedRoot,
      cwd: forgedRoot,
      env: { SERAI_REPO_ROOT: trustedRoot } as NodeJS.ProcessEnv
    })).toThrow(/does not match trusted MCP launch root/);

    resetMcpStdioRepoBindingCache();
    expect(resolveStdioMcpRepoScope({
      surface: "codex",
      repoRoot: trustedRoot,
      cwd: forgedRoot,
      env: { SERAI_REPO_ROOT: trustedRoot } as NodeJS.ProcessEnv
    })).toMatchObject({
      kind: "bound",
      binding: { configPath: join(trustedRoot, ".serai", "config.json") }
    });

    resetMcpStdioRepoBindingCache();
    const nestedCwd = join(trustedRoot, "packages", "feature");
    mkdirSync(nestedCwd, { recursive: true });
    expect(resolveStdioMcpRepoScope({
      surface: "codex",
      repoRoot: trustedRoot,
      cwd: nestedCwd,
      env: {} as NodeJS.ProcessEnv
    })).toMatchObject({
      kind: "bound",
      binding: { configPath: join(trustedRoot, ".serai", "config.json") }
    });
  });
});

describe("filesystem MCP stdio dispatch boundary", () => {
  it("returns structured unbound success for unstamped cwd before token auth, hydration, handler, or store reads", async () => {
    const root = createRepo();
    vi.spyOn(process, "cwd").mockReturnValue(root);
    const handler = vi.fn(async () => jsonResponse({ frame: { shouldNotExist: true }, receipt: { shouldNotExist: true } }));
    const refresh = vi.mocked(runtimeStoreExtras.refresh!);
    const snapshot = vi.spyOn(runtimeStore, "snapshot");
    snapshot.mockClear();

    const result = await executeToolEntry("hub_session_start", entry(handler), {
      surface: "claude-desktop",
      repoRoot: root,
      hubToken: "not-even-a-valid-token"
    });
    const parsed = parseTextResponse(result);
    const followUp = parseTextResponse(await executeToolEntry("hub_get_context_frame", entry(handler), {
      surface: "mcp",
      hubToken: "still-not-a-valid-token"
    }));


    expect(parsed).toEqual({
      unbound: true,
      reason: "no-config-in-repo",
      guidance: "Run `hub connect` from this repository to create a local .serai/config.json before using scoped Serai tools."
    });
    expect(followUp).toEqual(parsed);
    expect(parsed).not.toHaveProperty("frame");
    expect(parsed).not.toHaveProperty("receipt");
    expect(handler).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
  });

  it("degrades an exact loose root before auth/store without exposing management config scope", async () => {
    const fakeHome = createLooseRoot({ workspace: "ws_other", project: "proj_other" });
    vi.spyOn(process, "cwd").mockReturnValue(fakeHome);
    const handler = vi.fn(async () => jsonResponse({ shouldNotRun: true }));
    const refresh = vi.mocked(runtimeStoreExtras.refresh!);
    const snapshot = vi.spyOn(runtimeStore, "snapshot");
    snapshot.mockClear();

    const result = await executeToolEntry("hub_session_start", entry(handler), {
      surface: "codex",
      repoRoot: fakeHome,
      workspaceId: "ws_other",
      projectId: "proj_other",
      hubToken: "invalid-token-must-not-be-read"
    });
    const parsed = parseTextResponse(result);

    expect(parsed).toEqual({
      unbound: true,
      reason: "no-config-at-root",
      guidance: "Run `hub connect` from this repository to create a local .serai/config.json before using scoped Serai tools."
    });
    expect(JSON.stringify(parsed)).not.toContain("ws_other");
    expect(JSON.stringify(parsed)).not.toContain("proj_other");
    expect(parsed).not.toHaveProperty("configPath");
    expect(handler).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
  });

  it.skipIf(lacks("grant"))(titled("rejects a forged bound repoRoot when the trusted launch repo is bypassed", "grant"), async () => {
    const { home, root: trustedRoot } = createBypassRepo();
    vi.stubEnv("HOME", home);
    grantCodebaseBypass(trustedRoot, home);
    const forgedBoundRoot = createRepo({ workspace: "ws_demo", project: "proj_serai" });
    trustRepo(trustedRoot);
    const handler = vi.fn(async () => jsonResponse({ frame: {}, receipt: {} }));
    const snapshot = vi.spyOn(runtimeStore, "snapshot");
    snapshot.mockClear();

    await expect(executeToolEntry("hub_session_start", entry(handler), {
      surface: "codex",
      repoRoot: forgedBoundRoot,
      hubToken: "invalid-token-must-not-be-read"
    })).rejects.toThrow(/does not match trusted MCP launch root/);

    const trustedResult = await executeToolEntry("hub_session_start", entry(handler), {
      surface: "codex",
      hubToken: "invalid-token-must-not-be-read"
    });
    expect(parseTextResponse(trustedResult)).toMatchObject({
      unbound: true,
      reason: "bypass-marker"
    });
    expect(handler).not.toHaveBeenCalled();
    expect(runtimeStoreExtras.refresh).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
  });

  it("returns the same bypass contract for other scoped tools without running them", async () => {
    const root = createRepo({ workspace: "ws_demo", project: "proj_serai" });
    trustRepo(root);
    const handler = vi.fn(async () => jsonResponse({ shouldNotRun: true }));
    vi.stubEnv("SERAI_BYPASS", "1");

    const result = await executeToolEntry("hub_get_context_frame", entry(handler), {
      surface: "claude-code",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    });

    expect(parseTextResponse(result)).toEqual({
      unbound: true,
      reason: "bypass-env",
      guidance: "Unset SERAI_BYPASS or remove the repository-local .serai-bypass marker to enable scoped Serai tools."
    });
    expect(handler).not.toHaveBeenCalled();
    expect(runtimeStoreExtras.refresh).not.toHaveBeenCalled();
  });

  it("injects bound workspace/project from only the repository config", async () => {
    const root = createRepo({ workspace: "ws_demo", project: "proj_serai" });
    trustRepo(root);
    let received: Record<string, unknown> | undefined;

    await executeToolEntry("hub_session_start", entry(async (input) => {
      received = input;
      return jsonResponse({ ok: true });
    }), {
      surface: "codex",
      repoRoot: root,
      actorId: "agent_codex"
    });

    expect(received).toMatchObject({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });
    expect(received).not.toHaveProperty("repoRoot");
  });

  it("combines a project-free identity JWT with the repo-selected project", async () => {
    const root = createRepo({ project: "proj_serai" });
    trustRepo(root);
    vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", SECRET);
    const token = createHubToken({
      secret: SECRET,
      userId: "user_avenox",
      workspaceId: "ws_demo",
      actorId: "agent_codex"
    }).token;
    let received: Record<string, unknown> | undefined;

    await executeToolEntry("hub_session_start", entry(async (input) => {
      received = input;
      return jsonResponse({ ok: true });
    }), {
      surface: "codex",
      repoRoot: root,
      hubToken: token
    });

    expect(received).toMatchObject({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    });
  });

  it.each([
    ["missing", undefined],
    ["invalid", "invalid-token"]
  ] as const)(
    "authenticates %s-token project aliases uniformly before any scope probe",
    async (_case, hubToken) => {
      const root = createRepo({ workspace: "ws_demo", project: "proj_serai" });
      trustRepo(root);
      vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "");
      vi.stubEnv("SERAI_HUB_TOKEN_SECRET", SECRET);
      const aliases = new Map<string, string>();
      const scopeExists = vi.fn(async (input: { workspaceId: string; projectId?: string }) => {
        if (input.projectId === "serai") aliases.set("serai", "proj_serai");
        if (input.projectId === "other") aliases.set("other", "proj_other");
        return aliases.has(input.projectId ?? "");
      });
      runtimeStoreExtras.scopeExists = scopeExists;
      runtimeStoreExtras.resolveRuntimeId = (value) => value ? aliases.get(value) ?? value : value;
      const handler = vi.fn(async () => jsonResponse({ shouldNotRun: true }));
      const messages: string[] = [];

      for (const projectId of ["serai", "unknown", "other"]) {
        try {
          await executeToolEntry("hub_session_start", entry(handler), {
            surface: "codex",
            repoRoot: root,
            projectId,
            ...(hubToken ? { hubToken } : {})
          });
          throw new Error("expected authentication failure");
        } catch (error) {
          messages.push(error instanceof Error ? error.message : String(error));
        }
      }

      expect(new Set(messages).size).toBe(1);
      expect(messages[0]).toMatch(/token/i);
      expect(messages[0]).not.toMatch(/Repository binding/);
      expect(scopeExists).not.toHaveBeenCalled();
      expect(handler).not.toHaveBeenCalled();
      expect(runtimeStoreExtras.refresh).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["missing", undefined],
    ["invalid", "invalid-token"]
  ] as const)(
    "authenticates %s-token slug-valued repository bindings before any alias probe",
    async (_case, hubToken) => {
      vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "");
      vi.stubEnv("SERAI_HUB_TOKEN_SECRET", SECRET);
      const scopeExists = vi.fn(async (input: { workspaceId: string; projectId?: string }) => {
        if (input.projectId === "probe-error") throw new Error("transient alias lookup failure");
        return input.workspaceId === "northwind" && input.projectId === "serai";
      });
      const resolveRuntimeId = vi.fn((value: string | undefined) => value);
      runtimeStoreExtras.scopeExists = scopeExists;
      runtimeStoreExtras.resolveRuntimeId = resolveRuntimeId;
      const handler = vi.fn(async () => jsonResponse({ shouldNotRun: true }));
      const messages: string[] = [];

      for (const project of ["serai", "unknown-project", "probe-error"]) {
        const root = createRepo({ workspace: "northwind", project });
        trustRepo(root);
        resetMcpStdioRepoBindingCache();
        try {
          await executeToolEntry("hub_session_start", entry(handler), {
            surface: "codex",
            repoRoot: root,
            ...(hubToken ? { hubToken } : {})
          });
          throw new Error("expected authentication failure");
        } catch (error) {
          messages.push(error instanceof Error ? error.message : String(error));
        }
      }

      expect(new Set(messages).size).toBe(1);
      expect(messages[0]).toMatch(/token/i);
      expect(messages[0]).not.toMatch(/Repository binding/);
      expect(scopeExists).not.toHaveBeenCalled();
      expect(resolveRuntimeId).not.toHaveBeenCalled();
      expect(handler).not.toHaveBeenCalled();
      expect(runtimeStoreExtras.refresh).not.toHaveBeenCalled();
    }
  );

  it("resolves an authenticated project alias once inside the store lifecycle lock", async () => {
    const root = createRepo({ workspace: "ws_demo", project: "proj_serai" });
    trustRepo(root);
    vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", SECRET);
    const token = createHubToken({
      secret: SECRET,
      userId: "user_avenox",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    }).token;
    const aliases = new Map<string, string>();
    const scopeExists = vi.fn(async (input: { workspaceId: string; projectId?: string }) => {
      if (input.projectId === "serai") aliases.set("serai", "proj_serai");
      return input.projectId === "serai" || input.projectId === "proj_serai";
    });
    runtimeStoreExtras.scopeExists = scopeExists;
    runtimeStoreExtras.resolveRuntimeId = (value) => value ? aliases.get(value) ?? value : value;
    const lockEntered = deferred<void>();
    const releaseLock = deferred<void>();
    const blocker = runExclusiveOnStore(runtimeStore as object, async () => {
      lockEntered.resolve();
      await releaseLock.promise;
    });
    await lockEntered.promise;
    const handler = vi.fn(async (input: Record<string, unknown>) => jsonResponse({
      projectId: input.projectId
    }));
    const call = executeToolEntry("hub_session_start", entry(handler), {
      surface: "codex",
      repoRoot: root,
      projectId: "serai",
      hubToken: token
    });

    try {
      await Promise.resolve();
      expect(scopeExists).not.toHaveBeenCalled();
      releaseLock.resolve();
      expect(parseTextResponse(await call)).toEqual({ projectId: "proj_serai" });
      expect(scopeExists.mock.calls.filter(([input]) => input.projectId === "serai")).toHaveLength(1);
      expect(handler).toHaveBeenCalledOnce();
    } finally {
      releaseLock.resolve();
      await blocker;
      await Promise.allSettled([call]);
    }
  });

  it.each(["mcp", "claude-desktop", "codex"] as const)(
    "keeps unstamped stdio in repo B when caller surface %s supplies project A input and token",
    async (surface) => {
      const repoB = createRepo({ workspace: "ws_demo", project: "proj_other" });
      trustRepo(repoB);
      vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "");
      vi.stubEnv("SERAI_HUB_TOKEN_SECRET", SECRET);
      const projectAToken = createHubToken({
        secret: SECRET,
        userId: "user_avenox",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex"
      }).token;
      const handler = vi.fn(async () => jsonResponse({ shouldNotRun: true }));
      const refresh = vi.mocked(runtimeStoreExtras.refresh!);
      const snapshot = vi.spyOn(runtimeStore, "snapshot");
      snapshot.mockClear();

      await expect(executeToolEntry("hub_session_start", entry(handler), {
        surface,
        repoRoot: repoB,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        hubToken: projectAToken
      })).rejects.toThrow(/Repository binding project mismatch/);
      expect(snapshot).not.toHaveBeenCalled();

      await expect(executeToolEntry("hub_session_start", entry(handler), {
        surface,
        repoRoot: repoB,
        hubToken: projectAToken
      })).rejects.toThrow(/Hub token project mismatch: token is bound to proj_serai/);
      expect(handler).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["workspace", { workspaceId: "ws_other" }, /Repository binding workspace mismatch/],
    ["project", { projectId: "proj_other" }, /Repository binding project mismatch/]
  ] as const)("rejects mismatched %s input before store access", async (_field, mismatch, expected) => {
    const root = createRepo({ workspace: "ws_demo", project: "proj_serai" });
    trustRepo(root);
    const handler = vi.fn(async () => jsonResponse({ shouldNotRun: true }));
    const snapshot = vi.spyOn(runtimeStore, "snapshot");
    snapshot.mockClear();

    await expect(executeToolEntry("hub_session_start", entry(handler), {
      surface: "codex",
      repoRoot: root,
      actorId: "agent_codex",
      ...mismatch
    })).rejects.toThrow(expected);
    expect(handler).not.toHaveBeenCalled();
    expect(runtimeStoreExtras.refresh).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
  });

  it.each([
    ["workspace", { workspaceId: "ws_other", actorId: "agent_codex" }, /Hub token workspace mismatch: token is bound to ws_other/],
    ["project", { workspaceId: "ws_demo", projectId: "proj_other", actorId: "agent_codex" }, /Hub token project mismatch: token is bound to proj_other/]
  ] as const)("rejects a JWT whose %s scope disagrees with repo config", async (_field, claims, expected) => {
    const root = createRepo({ workspace: "ws_demo", project: "proj_serai" });
    trustRepo(root);
    vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", SECRET);
    const token = createHubToken({
      secret: SECRET,
      userId: "user_avenox",
      ...claims
    }).token;
    const handler = vi.fn(async () => jsonResponse({ shouldNotRun: true }));

    await expect(executeToolEntry("hub_session_start", entry(handler), {
      surface: "codex",
      repoRoot: root,
      hubToken: token
    })).rejects.toThrow(expected);
    expect(handler).not.toHaveBeenCalled();
    expect(runtimeStoreExtras.refresh).not.toHaveBeenCalled();
  });

  it("pins cached repo scope for follow-up tools even if ambient root changes", async () => {
    const firstRoot = createRepo({ workspace: "ws_demo", project: "proj_serai" });
    const unrelatedRoot = createRepo({ workspace: "ws_other", project: "proj_other" });
    trustRepo(firstRoot);
    const seen: Array<Record<string, unknown>> = [];

    await executeToolEntry("hub_session_start", entry(async (input) => {
      seen.push(input);
      return jsonResponse({ started: true });
    }), {
      surface: "cursor",
      repoRoot: firstRoot,
      actorId: "agent_codex"
    });

    vi.stubEnv("SERAI_REPO_ROOT", unrelatedRoot);
    await executeToolEntry("hub_get_context_frame", entry(async (input) => {
      seen.push(input);
      return jsonResponse({ followedUp: true });
    }), {
      actorId: "agent_codex"
    });

    expect(seen).toHaveLength(2);
    expect(seen[1]).toMatchObject({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    });
  });

  it.each([
    ["disconnect removal", "removed", "no-config-in-repo"],
    ["invalid rewrite", "invalid", "invalid-config"]
  ] as const)(
    "returns structured unbound after cached config %s without old-project work",
    async (_case, mutation, reason) => {
      const root = createRepo({ workspace: "ws_demo", project: "proj_serai" });
      const configPath = join(root, ".serai", "config.json");
      trustRepo(root);
      const handler = vi.fn(async () => jsonResponse({ ok: true }));
      const refresh = vi.mocked(runtimeStoreExtras.refresh!);

      await executeToolEntry("hub_session_start", entry(handler), {
        surface: "codex",
        repoRoot: root,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex"
      });
      const beforeReceipts = runtimeStore.snapshot().receipts.length;
      handler.mockClear();
      refresh.mockClear();
      if (mutation === "removed") rmSync(configPath);
      else writeFileSync(configPath, "{ invalid config\n");
      const snapshot = vi.spyOn(runtimeStore, "snapshot");
      snapshot.mockClear();

      const result = await executeToolEntry("hub_get_context_frame", entry(handler), {
        surface: "claude-desktop",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex"
      });
      const parsed = parseTextResponse(result);

      expect(parsed).toMatchObject({ unbound: true, reason });
      expect(JSON.stringify(parsed)).not.toContain("proj_serai");
      expect(handler).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
      expect(snapshot).not.toHaveBeenCalled();
      snapshot.mockRestore();
      expect(runtimeStore.snapshot().receipts).toHaveLength(beforeReceipts);
    }
  );

  it("adopts an A-to-B config rebind within the pinned root and rejects the cached project-A token", async () => {
    const root = createRepo({ workspace: "ws_demo", project: "proj_serai" });
    const configPath = join(root, ".serai", "config.json");
    trustRepo(root);
    vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", SECRET);
    const projectAToken = createHubToken({
      secret: SECRET,
      userId: "user_avenox",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    }).token;
    const handler = vi.fn(async () => jsonResponse({ ok: true }));
    const refresh = vi.mocked(runtimeStoreExtras.refresh!);

    await executeToolEntry("hub_session_start", entry(handler), {
      surface: "codex",
      repoRoot: root,
      hubToken: projectAToken
    });
    writeFileSync(configPath, `${JSON.stringify({
      workspace: "ws_demo",
      project: "proj_other",
      schemaVersion: 1
    }, null, 2)}\n`);
    const beforeReceipts = runtimeStore.snapshot().receipts.length;
    handler.mockClear();
    refresh.mockClear();

    await expect(executeToolEntry("hub_get_context_frame", entry(handler), {
      surface: "mcp",
      hubToken: projectAToken
    })).rejects.toThrow(/Hub token project mismatch: token is bound to proj_serai/);
    expect(handler).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(runtimeStore.snapshot().receipts).toHaveLength(beforeReceipts);
  });

  it("rejects an unknown project actor before session-start handler or receipt work", async () => {
    const root = createRepo({ workspace: "ws_demo", project: "proj_serai" });
    trustRepo(root);
    vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", SECRET);
    const token = createHubToken({
      secret: SECRET,
      userId: "user_avenox",
      workspaceId: "ws_demo",
      actorId: "agent_unknown"
    }).token;
    const beforeReceipts = runtimeStore.snapshot().receipts.length;
    const handler = vi.fn(async () => jsonResponse({ frame: {}, receipt: {} }));

    await expect(executeToolEntry("hub_session_start", entry(handler), {
      surface: "openclaw",
      repoRoot: root,
      hubToken: token
    })).rejects.toThrow("Hub token durable enrollment was not found.");
    expect(handler).not.toHaveBeenCalled();
    expect(runtimeStore.snapshot().receipts).toHaveLength(beforeReceipts);
  });

  it("keeps unscoped bootstrap manifest and identity calls usable while unbound", async () => {
    const root = createRepo();
    vi.stubEnv("SERAI_REPO_ROOT", root);
    vi.stubEnv("SERAI_MCP_SURFACE", "hermes");
    const manifestHandler = vi.fn(async () => jsonResponse({ domain: "context" }));
    const identityHandler = vi.fn(async (input: Record<string, unknown>) => jsonResponse({ actorId: input.actorId }));

    const manifest = await executeToolEntry("hub_load_tools", entry(manifestHandler), { domain: "context" });
    const identity = await executeToolEntry("hub_identify_agent", entry(identityHandler), {
      workspaceId: "ws_demo",
      actorId: "agent_codex"
    });

    expect(parseTextResponse(manifest)).toEqual({ domain: "context" });
    expect(parseTextResponse(identity)).toEqual({ actorId: "agent_codex" });
    expect(manifestHandler).toHaveBeenCalledOnce();
    expect(identityHandler).toHaveBeenCalledOnce();
  });

  it("retains request labels and explicit-token behavior for a trusted non-filesystem desktop surface", async () => {
    vi.stubEnv("SERAI_MCP_SURFACE", "claude-desktop");
    vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", SECRET);
    const token = createHubToken({
      secret: SECRET,
      userId: "user_avenox",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    }).token;
    const handler = vi.fn(async (input: Record<string, unknown>) => jsonResponse({
      projectId: input.projectId,
      surface: input.surface
    }));

    const result = await executeToolEntry("hub_get_context_frame", entry(handler), {
      surface: "codex",
      hubToken: token
    });

    expect(parseTextResponse(result)).toEqual({ projectId: "proj_serai", surface: "codex" });
    expect(handler).toHaveBeenCalledOnce();
  });
});
