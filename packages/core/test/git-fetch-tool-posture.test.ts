import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import {
  classifyHarnessPreTool,
  defaultHarnessEnforcementConfig
} from "../src/harness-enforcement.js";
import { generateProxyToolSpecsFromTools } from "../src/proxy-tools.js";
import { InMemoryHubStore } from "../src/store.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import { handleGit, isDarwinCurrentUserHostConfigPath, unscopedConfigOwnerIsHost } from "../src/tool-executors/native-handlers/git.js";

const bindingConfig = { ...defaultHarnessEnforcementConfig, mode: "binding" as const };
const temporaryRoots: string[] = [];

function hookInput(toolName: string, toolInput: Record<string, unknown> = {}) {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex" as const,
    eventName: "PreToolUse" as const,
    toolName,
    toolInput
  };
}

function runGit(cwd: string, args: string[]): string {
  // No inherited GIT_* reaches fixture git: a hook exports more than GIT_DIR (GIT_INDEX_FILE,
  // GIT_OBJECT_DIRECTORY, GIT_PREFIX, ...) and each one redirects a fixture command at the
  // developer's repository. Same rule as the governed push handler's child environment.
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key)) delete env[key];
  }
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...env, GIT_TERMINAL_PROMPT: "0" }
  });
}

function findCheckoutRoot(cwd: string): string | undefined {
  try {
    return runGit(cwd, ["rev-parse", "--show-toplevel"]).trim();
  } catch {
    return undefined;
  }
}

const repositoryRoot = findCheckoutRoot(process.cwd());

function expectOutsideRepository(path: string): void {
  if (repositoryRoot === undefined) return;
  const fromRepository = relative(repositoryRoot, path);
  expect(fromRepository === ".." || fromRepository.startsWith(`..${sep}`) || isAbsolute(fromRepository)).toBe(true);
}

async function expectCheckoutRemainsNonBare(
  checkoutRoot: string | undefined,
  { maxWaitMs = 1_000, pollMs = 20 }: { maxWaitMs?: number; pollMs?: number } = {}
): Promise<void> {
  if (checkoutRoot === undefined) return;
  const deadline = Date.now() + maxWaitMs;
  let observed = "";
  do {
    try {
      observed = runGit(checkoutRoot, ["config", "--local", "--get", "core.bare"]).trim();
    } catch (error) {
      observed = error instanceof Error ? error.message : String(error);
    }
    if (observed === "false") return;
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(0, deadline - Date.now()))));
  } while (true);
  throw new Error(`checkout core.bare did not settle to false within ${maxWaitMs}ms (last observed: ${observed})`);
}

afterAll(async () => {
  await expectCheckoutRemainsNonBare(repositoryRoot);
});

async function temporaryRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  expectOutsideRepository(root);
  temporaryRoots.push(root);
  return root;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

describe("git.fetch current-user host configuration locations on macOS", () => {
  it.each([
    "/usr/share/git-core/gitconfig",
    "/usr/libexec/git-core/gitconfig",
    "/usr",
    "/usr/localx/etc/gitconfig",
    "/usr/share/local/gitconfig",
    "/Library/Developer/CommandLineTools/usr/share/git-core/gitconfig",
    "/Library/Developer/CommandLineTools/usr/local/etc/gitconfig",
    "/Applications/Xcode.app/Contents/Developer/usr/share/git-core/gitconfig"
  ])("accepts the toolchain location %s", (path) => {
    expect(isDarwinCurrentUserHostConfigPath(path)).toBe(true);
  });

  it.each([
    "/usr/local",
    "/usr/local/etc/gitconfig",
    "/usr/local/Cellar/git/2.50.0/etc/gitconfig",
    "/usr/local/share/git-core/gitconfig",
    "/usr/Local/etc/gitconfig",
    "/USR/LOCAL/etc/gitconfig",
    "/usr/LOCAL"
  ])("refuses the user-writable location %s", (path) => {
    expect(isDarwinCurrentUserHostConfigPath(path)).toBe(false);
  });

  it.each([
    "",
    "usr/share/git-core/gitconfig",
    "/usr/share/../local/etc/gitconfig",
    "/usr/./local/etc/gitconfig",
    "/usr//local/etc/gitconfig",
    "/usr/bin/../../etc/gitconfig",
    "/usrx/share/gitconfig",
    "/opt/homebrew/etc/gitconfig",
    "/Users/operator/.gitconfig",
    "/Library/Developerx/gitconfig",
    "/Library/Preferences/gitconfig",
    "/Applications/Xcode.app.evil/gitconfig",
    "/private/usr/share/gitconfig",
    "/etc/gitconfig"
  ])("refuses %j, which is outside the toolchain or not a resolved path", (path) => {
    expect(isDarwinCurrentUserHostConfigPath(path)).toBe(false);
  });
});

describe("git.fetch unscoped configuration ownership", () => {
  const TOOLCHAIN = "/Library/Developer/CommandLineTools/usr/share/git-core/gitconfig";
  const USER_LOCAL = "/usr/local/etc/gitconfig";

  it.each([
    // [file, owner uid, platform, current uid, host?]
    [TOOLCHAIN, 501, "darwin", 501, true],
    ["/usr/share/git-core/gitconfig", 501, "darwin", 501, true],
    // The current user's file under /usr/local is that user's file, on macOS too.
    [USER_LOCAL, 501, "darwin", 501, false],
    ["/usr/local/Cellar/git/2.50.0/etc/gitconfig", 501, "darwin", 501, false],
    ["/USR/Local/etc/gitconfig", 501, "darwin", 501, false],
    // Another account's file is never host configuration, wherever it sits.
    [TOOLCHAIN, 502, "darwin", 501, false],
    [USER_LOCAL, 502, "darwin", 501, false],
    // The current-user case exists on macOS only, and only when the host reports a uid.
    [TOOLCHAIN, 501, "linux", 501, false],
    [TOOLCHAIN, 501, "win32", undefined, false],
    [TOOLCHAIN, 501, "darwin", undefined, false],
    ["/Users/operator/.gitconfig", 501, "darwin", 501, false],
    ["/usr/share/../local/etc/gitconfig", 501, "darwin", 501, false]
  ] as const)("%s owned by uid %i on %s (current uid %s) is host configuration: %s", (file, ownerUid, platform, uid, expected) => {
    expect(unscopedConfigOwnerIsHost(file, ownerUid, { platform, uid })).toBe(expected);
  });

  it.each(["darwin", "linux", "win32"])("a root-owned file is host configuration on %s, /usr/local included", (platform) => {
    for (const uid of [501, 0, undefined]) {
      expect(unscopedConfigOwnerIsHost(USER_LOCAL, 0, { platform, uid })).toBe(true);
      expect(unscopedConfigOwnerIsHost(TOOLCHAIN, 0, { platform, uid })).toBe(true);
    }
  });
});

describe("git.fetch transport configuration", () => {
  it("makes the ambient checkout guard a no-op outside a checkout", async () => {
    const outside = await temporaryRoot("serai-git-fetch-no-checkout-");
    await expect(expectCheckoutRemainsNonBare(findCheckoutRoot(outside))).resolves.toBeUndefined();
  });

  it("lets the ambient checkout core.bare value settle after a concurrent fixture command", async () => {
    const checkout = await temporaryRoot("serai-git-fetch-guard-race-");
    runGit(checkout, ["init"]);
    const checkoutRoot = findCheckoutRoot(checkout);
    runGit(checkout, ["config", "core.bare", "true"]);
    const restore = setTimeout(() => runGit(checkout, ["config", "core.bare", "false"]), 10);
    try {
      // The window is generous on purpose: every read spawns git, and on a loaded machine one spawn
      // can outlast a 200ms window before the restore timer has had a turn. The guard returns on the
      // first "false" it reads, so the passing path never waits this long.
      await expect(expectCheckoutRemainsNonBare(checkoutRoot, { maxWaitMs: 5_000, pollMs: 5 })).resolves.toBeUndefined();
    } finally {
      clearTimeout(restore);
      runGit(checkout, ["config", "core.bare", "false"]);
    }
  });

  it("keeps the ambient checkout guard bounded when core.bare stays corrupted", async () => {
    const checkout = await temporaryRoot("serai-git-fetch-guard-bare-");
    runGit(checkout, ["init"]);
    const checkoutRoot = findCheckoutRoot(checkout);
    runGit(checkout, ["config", "core.bare", "true"]);
    try {
      await expect(expectCheckoutRemainsNonBare(checkoutRoot, { maxWaitMs: 20, pollMs: 5 }))
        .rejects.toThrow(/did not settle to false within 20ms/);
    } finally {
      runGit(checkout, ["config", "core.bare", "false"]);
    }
  });

  it("isolates fixture git commands from inherited repository environment", async () => {
    const sentinel = await temporaryRoot("serai-git-fetch-sentinel-");
    const fixture = await temporaryRoot("serai-git-fetch-isolated-");
    runGit(sentinel, ["init"]);
    vi.stubEnv("GIT_DIR", join(sentinel, ".git"));
    vi.stubEnv("GIT_WORK_TREE", sentinel);

    runGit(fixture, ["init", "--bare"]);

    expect(runGit(sentinel, ["config", "--local", "--get", "core.bare"]).trim()).toBe("false");
    expect(runGit(fixture, ["config", "--local", "--get", "core.bare"]).trim()).toBe("true");
  });

  it("keeps a leaked GIT_DIR alone from re-initialising that repository as bare", async () => {
    // The 2026-09-18 shape: a pre-push hook run from a linked worktree exports GIT_DIR and nothing else.
    const sentinel = await temporaryRoot("serai-git-fetch-sentinel-");
    const fixture = await temporaryRoot("serai-git-fetch-isolated-");
    runGit(sentinel, ["init"]);
    vi.stubEnv("GIT_DIR", join(sentinel, ".git"));

    runGit(fixture, ["init", "--bare"]);

    vi.unstubAllEnvs();
    expect(runGit(sentinel, ["config", "--local", "--get", "core.bare"]).trim()).toBe("false");
    expect(runGit(fixture, ["rev-parse", "--is-bare-repository"]).trim()).toBe("true");
  });

  it("keeps a leaked index, object directory and identity out of fixture commits", async () => {
    // A pre-commit hook exports GIT_INDEX_FILE: inherited, a fixture `git add` stages into the developer's index.
    const leaked = await temporaryRoot("serai-git-fetch-leaked-");
    const fixture = await temporaryRoot("serai-git-fetch-isolated-");
    runGit(fixture, ["init"]);
    runGit(fixture, ["config", "user.email", "git-fetch-test@serai.local"]);
    runGit(fixture, ["config", "user.name", "Serai Git Fetch Test"]);
    await writeFile(join(fixture, "README.md"), "fixture\n", "utf8");
    vi.stubEnv("GIT_INDEX_FILE", join(leaked, "index"));
    vi.stubEnv("GIT_OBJECT_DIRECTORY", join(leaked, "objects"));
    vi.stubEnv("GIT_AUTHOR_NAME", "Leaked Developer");

    runGit(fixture, ["add", "README.md"]);
    runGit(fixture, ["commit", "-m", "first"]);

    expect(await readdir(leaked)).toEqual([]);
    expect(runGit(fixture, ["log", "-1", "--format=%an"]).trim()).toBe("Serai Git Fetch Test");
    expect(runGit(fixture, ["ls-files"]).trim()).toBe("README.md");
  });

  const refusedSettings = [
    ["credential.helper", "!echo x"], ["core.askPass", "/bin/false"],
    ["http.proxy", "http://proxy.invalid"], ["core.sshCommand", "/bin/false"]
  ] as const;
  it.each(refusedSettings.flatMap(([key, value]) => ["fetch", "ls-remote"].map((operation) => [operation, key, value] as const)))("refuses %s with repository %s before any network command", async (operation, key, value) => {
    const root = await temporaryRoot("serai-git-fetch-config-");
    const repoPath = join(root, "repo");
    const origin = join(root, "origin.git");
    const marker = join(root, "network-command");
    const bin = join(root, "bin");
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    runGit(root, ["init", "--bare", origin]);
    runGit(root, ["init", repoPath]);
    runGit(repoPath, ["remote", "add", "origin", origin]);
    await mkdir(bin);
    await writeFile(join(bin, "git"), [
      "#!/bin/sh",
      `for arg in "$@"; do case "$arg" in fetch|ls-remote) echo "$arg" >> "${marker}";; esac; done`,
      `exec "${realGit}" "$@"`, ""
    ].join("\n"), { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
    const store = new InMemoryHubStore(createDemoDataset());
    const input = { dataset: store.snapshot(), store, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const, executorBackend: "direct" as const, tool: store.snapshot().tools.find((tool) => tool.name === "git.fetch")! };

    runGit(repoPath, ["config", key, value]);
    await expect(handleGit(input, { operation, repoPath, remote: "origin" })).rejects.toThrow(
      new RegExp(`^git\\.fetch refuses ${key.toLowerCase().replaceAll(".", "\\.")} from local-scope config \\(file:`)
    );
    await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps remote-v local even when repository credential programs are configured", async () => {
    const repoPath = await temporaryRoot("serai-git-fetch-remote-v-");
    runGit(repoPath, ["init"]);
    runGit(repoPath, ["config", "credential.helper", "!echo x"]);
    const store = new InMemoryHubStore(createDemoDataset());
    const tool = store.snapshot().tools.find((entry) => entry.name === "git.fetch")!;
    await expect(handleGit({ dataset: store.snapshot(), store, workspaceId: "ws_demo", actorId: "agent_codex", surface: "codex", executorBackend: "direct", tool }, { operation: "remote-v", repoPath })).resolves.toMatchObject({ operation: "remote-v", stdout: "" });
  });

  it.each(["refs/heads/*", "refs/serai-cache/*"])("refuses repository fetch mappings that target %s", async (destination) => {
    const root = await temporaryRoot("serai-git-fetch-refmap-");
    const origin = join(root, "origin.git");
    const source = join(root, "source");
    const consumer = join(root, "consumer");
    runGit(root, ["init", "--bare", "--initial-branch=main", origin]);
    runGit(root, ["clone", origin, source]);
    runGit(source, ["config", "user.email", "git-fetch-test@serai.local"]);
    runGit(source, ["config", "user.name", "Serai Git Fetch Test"]);
    await writeFile(join(source, "README.md"), "first\n", "utf8");
    runGit(source, ["add", "README.md"]);
    runGit(source, ["commit", "-m", "first"]);
    runGit(source, ["push", "origin", "main"]);
    runGit(root, ["clone", origin, consumer]);
    runGit(consumer, ["checkout", "--detach"]);
    const localHead = runGit(consumer, ["rev-parse", "refs/heads/main"]).trim();
    await writeFile(join(source, "README.md"), "second\n", "utf8");
    runGit(source, ["add", "README.md"]);
    runGit(source, ["commit", "-m", "second"]);
    runGit(source, ["push", "origin", "main"]);
    const remoteHead = runGit(source, ["rev-parse", "HEAD"]).trim();
    runGit(consumer, ["config", "--unset-all", "remote.origin.fetch"]);
    runGit(consumer, ["config", "--add", "remote.origin.fetch", `+refs/heads/*:${destination}`]);

    const store = new InMemoryHubStore(createDemoDataset());
    const tool = store.snapshot().tools.find((entry) => entry.name === "git.fetch")!;
    await expect(handleGit({ dataset: store.snapshot(), store, workspaceId: "ws_demo", actorId: "agent_codex", surface: "codex", executorBackend: "direct", tool }, { operation: "fetch", repoPath: consumer, remote: "origin" })).rejects.toThrow(
      "git.fetch refuses remote.origin.fetch from local-scope config"
    );

    expect(runGit(consumer, ["rev-parse", "refs/heads/main"]).trim()).toBe(localHead);
    expect(runGit(consumer, ["rev-parse", "refs/remotes/origin/main"]).trim()).toBe(localHead);
    expect(remoteHead).not.toBe(localHead);
  });
});

describe("git.fetch configured refspec boundaries", () => {
  async function fixture(remote = "origin") {
    const root = await temporaryRoot("serai-fetch-boundaries-");
    const home = join(root, "home");
    await mkdir(home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
    const origin = join(root, "origin.git");
    const source = join(root, "source");
    const consumer = join(root, "consumer");
    runGit(root, ["init", "--bare", "--initial-branch=main", origin]);
    runGit(root, ["clone", origin, source]);
    runGit(source, ["config", "user.email", "git-fetch-test@serai.local"]);
    runGit(source, ["config", "user.name", "Serai Git Fetch Test"]);
    runGit(source, ["commit", "--allow-empty", "-m", "first"]);
    runGit(source, ["push", "origin", "main"]);
    runGit(root, ["clone", origin, consumer]);
    runGit(consumer, ["checkout", "--detach"]);
    if (remote !== "origin") runGit(consumer, ["remote", "rename", "origin", remote]);
    const localHead = runGit(consumer, ["rev-parse", "refs/heads/main"]).trim();
    runGit(source, ["commit", "--allow-empty", "-m", "second"]);
    runGit(source, ["push", "origin", "main"]);
    const remoteHead = runGit(source, ["rev-parse", "HEAD"]).trim();
    const store = new InMemoryHubStore(createDemoDataset());
    const tool = store.snapshot().tools.find((entry) => entry.name === "git.fetch")!;
    const input = { dataset: store.snapshot(), store, workspaceId: "ws_demo", actorId: "agent_codex", surface: "codex" as const, executorBackend: "direct" as const, tool };
    return { source, consumer, localHead, remoteHead, input };
  }

  const unsafeDestinations = ["refs/heads/*", "refs/serai-cache/*", "refs/remotes/origin-evil/*", "refs/remotes/other/*", "refs/tags/*"];
  it.each(unsafeDestinations.flatMap((destination) => [
    { destination, refspecs: undefined },
    { destination, refspecs: ["refs/heads/main"] }
  ]))("refuses mixed mappings to $destination with sources $refspecs", async ({ destination, refspecs }) => {
    const { consumer, localHead, remoteHead, input } = await fixture();
    const before = runGit(consumer, ["for-each-ref", "--format=%(refname) %(objectname)"]);
    // Append after the benign mapping: inspecting just the first value is insufficient.
    runGit(consumer, ["config", "--add", "remote.origin.fetch", `+refs/heads/*:${destination}`]);
    await expect(handleGit(input, { operation: "fetch", repoPath: consumer, remote: "origin", ...(refspecs ? { refspecs } : {}) }))
      .rejects.toThrow(/^git\.fetch refuses remote\.origin\.fetch from local-scope config .*writes outside refs\/remotes\/origin/u);
    expect(runGit(consumer, ["for-each-ref", "--format=%(refname) %(objectname)"])).toBe(before);
    expect(remoteHead).not.toBe(localHead);
  });

  it.each(["origin", "Upstream.X"])("refreshes %s while ignoring another remote's unsafe mapping", async (remote) => {
    const { consumer, localHead, remoteHead, input } = await fixture(remote);
    runGit(consumer, ["config", "remote.other.fetch", "+refs/heads/*:refs/heads/*"]);
    runGit(consumer, ["config", "--add", `remote.${remote}.fetch`, "^refs/heads/excluded"]);
    await expect(handleGit(input, { operation: "fetch", repoPath: consumer, remote, refspecs: ["refs/heads/main"] }))
      .resolves.toMatchObject({ operation: "fetch", remote });
    expect(runGit(consumer, ["rev-parse", `refs/remotes/${remote}/main`]).trim()).toBe(remoteHead);
    expect(runGit(consumer, ["rev-parse", "refs/heads/main"]).trim()).toBe(localHead);
  });

  it("accepts a configured source-only mapping without writing destination refs", async () => {
    const { consumer, remoteHead, input } = await fixture();
    const before = runGit(consumer, ["for-each-ref", "--format=%(refname) %(objectname)"]);
    runGit(consumer, ["config", "--replace-all", "remote.origin.fetch", "refs/heads/main"]);
    await expect(handleGit(input, { operation: "fetch", repoPath: consumer })).resolves.toMatchObject({ operation: "fetch" });
    expect(runGit(consumer, ["rev-parse", "FETCH_HEAD"]).trim()).toBe(remoteHead);
    expect(runGit(consumer, ["for-each-ref", "--format=%(refname) %(objectname)"])).toBe(before);
  });

  it("preserves pruning and explicit tag fetches with safe configured mappings", async () => {
    const { source, consumer, localHead, remoteHead, input } = await fixture();
    runGit(consumer, ["update-ref", "refs/remotes/origin/stale", localHead]);
    runGit(source, ["commit", "--allow-empty", "-m", "tag-only"]);
    const tagHead = runGit(source, ["rev-parse", "HEAD"]).trim();
    runGit(source, ["tag", "unreachable-tag"]);
    runGit(source, ["push", "origin", "refs/tags/unreachable-tag"]);
    // The tag's commit is not reachable through the advertised main branch.
    runGit(source, ["reset", "--hard", remoteHead]);
    await expect(handleGit(input, { operation: "fetch", repoPath: consumer, prune: true, tags: true }))
      .resolves.toMatchObject({ operation: "fetch" });
    expect(runGit(consumer, ["rev-parse", "refs/remotes/origin/main"]).trim()).toBe(remoteHead);
    expect(runGit(consumer, ["rev-parse", "refs/tags/unreachable-tag"]).trim()).toBe(tagHead);
    expect(runGit(consumer, ["for-each-ref", "refs/remotes/origin/stale"])).toBe("");
    expect(runGit(consumer, ["rev-parse", "refs/heads/main"]).trim()).toBe(localHead);
  });

  it("lists remote refs without applying unsafe configured fetch mappings", async () => {
    const { consumer, remoteHead, input } = await fixture();
    const before = runGit(consumer, ["for-each-ref", "--format=%(refname) %(objectname)"]);
    runGit(consumer, ["config", "--add", "remote.origin.fetch", "+refs/heads/*:refs/heads/*"]);
    await expect(handleGit(input, { operation: "ls-remote", repoPath: consumer, refspecs: ["refs/heads/main"] }))
      .resolves.toMatchObject({ operation: "ls-remote", stdout: `${remoteHead}\trefs/heads/main\n` });
    expect(runGit(consumer, ["for-each-ref", "--format=%(refname) %(objectname)"])).toBe(before);
  });
});

describe("git.fetch governed posture", () => {
  it("registers an exact project-scoped native read while pinning push posture verbatim", () => {
    const dataset = createDemoDataset();
    const fetchTool = dataset.tools.find((tool) => tool.name === "git.fetch");
    const pushTool = dataset.tools.find((tool) => tool.name === "github.push_branch");

    expect(fetchTool).toMatchObject({
      id: "tool_git_fetch",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      provider: "native",
      name: "git.fetch",
      namespace: "git",
      riskLevel: "read",
      requiresApproval: false,
      inputSchema: {
        operation: "fetch|ls-remote|remote-v?",
        repoPath: "string?",
        remote: "string?",
        refspecs: "string[]?",
        prune: "boolean?",
        tags: "boolean?"
      }
    });
    // The native handler refuses destination refspecs; discovery must say so before a call
    // fails. The compact schema carries no per-field prose, so the description names the limit,
    // and the schema stays compact: a raw JSON Schema would make git.fetch proxy-eligible and
    // silently publish it as a new MCP tool.
    expect(fetchTool?.description).toMatch(/fetch using source-only refspecs \(no ':' destination\)/);
    expect(fetchTool?.description).toMatch(/inspect refs with ls-remote patterns/);
    expect(generateProxyToolSpecsFromTools(dataset.tools).map((spec) => spec.catalogToolName))
      .not.toContain("git.fetch");
    expect(pushTool).toMatchObject({
      scope: "project",
      provider: "composio",
      name: "github.push_branch",
      namespace: "github",
      riskLevel: "write",
      requiresApproval: true
    });

    const fetchDecision = classifyHarnessPreTool(dataset, hookInput("git.fetch"), bindingConfig);
    expect(fetchDecision.permission).toBe("allow");
    expect(fetchDecision.category).toBe("governed-allow");
    expect(fetchDecision.persist).toBe(true);
    expect(fetchDecision.evaluation?.decision).toBe("allow");
    expect(fetchDecision.event?.decision).toBe("allow");

    const pushDecision = classifyHarnessPreTool(dataset, hookInput("github.push_branch"), bindingConfig);
    expect(pushDecision.permission).toBe("deny");
    expect(pushDecision.category).toBe("governed-needs-approval");
    expect(pushDecision.persist).toBe(true);
    expect(pushDecision.evaluation?.decision).toBe("needs_approval");
    expect(pushDecision.recovery?.risk).toBe("write");

    const forcePushDecision = classifyHarnessPreTool(
      dataset,
      hookInput("Bash", { command: "git push --force origin main" }),
      bindingConfig
    );
    expect(forcePushDecision.permission).toBe("ask");
    expect(forcePushDecision.category).toBe("local-inspection-needs-approval");
    expect(forcePushDecision.requiredAction).toBeUndefined();
    expect(forcePushDecision.reason).toContain(
      "No governed route exists for this call yet; capability gap recorded."
    );
    expect(forcePushDecision.event?.decision).toBe("needs_approval");

    // There is no Bash-to-catalog recognition seam today. Keep that fact explicit:
    // agents get the governed receipt only through `hub invoke-tool --tool git.fetch`.
    const plainBashFetch = classifyHarnessPreTool(
      dataset,
      hookInput("Bash", { command: "git fetch origin" }),
      bindingConfig
    );
    expect(plainBashFetch.permission).toBe("allow");
    expect(plainBashFetch.category).toBe("local-allow");
    expect(plainBashFetch.persist).toBe(false);
  });

  it("executes only fetch, ls-remote, and remote -v without approval and receipts each read", async () => {
    const root = await temporaryRoot("serai-git-fetch-");
    const origin = join(root, "origin.git");
    const source = join(root, "source");
    const consumer = join(root, "consumer");

    runGit(root, ["init", "--bare", "--initial-branch=main", origin]);
    await mkdir(source);
    runGit(source, ["init", "--initial-branch=main"]);
    runGit(source, ["config", "user.email", "git-fetch-test@serai.local"]);
    runGit(source, ["config", "user.name", "Serai Git Fetch Test"]);
    await writeFile(join(source, "README.md"), "first\n", "utf8");
    runGit(source, ["add", "README.md"]);
    runGit(source, ["commit", "-m", "first"]);
    runGit(source, ["remote", "add", "origin", origin]);
    runGit(source, ["push", "-u", "origin", "main"]);
    runGit(root, ["clone", origin, consumer]);

    const beforeFetch = runGit(consumer, ["rev-parse", "refs/remotes/origin/main"]).trim();
    await writeFile(join(source, "README.md"), "second\n", "utf8");
    runGit(source, ["add", "README.md"]);
    runGit(source, ["commit", "-m", "second"]);
    runGit(source, ["push", "origin", "main"]);
    const expectedHead = runGit(source, ["rev-parse", "HEAD"]).trim();
    expect(expectedHead).not.toBe(beforeFetch);

    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const invocation = {
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      sessionId: "session_git_fetch"
    };

    const fetched = await invokeToolThroughHub({
      ...invocation,
      toolName: "git.fetch",
      toolInput: { operation: "fetch", repoPath: consumer, remote: "origin" }
    });
    expect(fetched.decision).toBe("executed");
    expect(fetched.approval).toBeUndefined();
    expect(fetched.receipt.status).toBe("executed");
    expect(fetched.receipt.riskLevel).toBe("read");
    expect(fetched.receipt.metadata?.executorOutcome).toBe("executed");
    expect(runGit(consumer, ["rev-parse", "refs/remotes/origin/main"]).trim()).toBe(expectedHead);

    await writeFile(join(source, "README.md"), "third\n", "utf8");
    runGit(source, ["add", "README.md"]);
    runGit(source, ["commit", "-m", "third"]);
    runGit(source, ["push", "origin", "main"]);
    const sourceOnlyHead = runGit(source, ["rev-parse", "HEAD"]).trim();
    const sourceOnlyFetch = await invokeToolThroughHub({
      ...invocation,
      toolName: "git.fetch",
      toolInput: { operation: "fetch", repoPath: consumer, remote: "origin", refspecs: ["refs/heads/main"] }
    });
    expect(sourceOnlyFetch.decision).toBe("executed");
    expect(runGit(consumer, ["rev-parse", "FETCH_HEAD"]).trim()).toBe(sourceOnlyHead);
    expect(runGit(consumer, ["rev-parse", "refs/remotes/origin/main"]).trim()).toBe(sourceOnlyHead);

    const listedRefs = await invokeToolThroughHub({
      ...invocation,
      toolName: "git.fetch",
      toolInput: { operation: "ls-remote", repoPath: consumer, remote: "origin", refspecs: ["refs/heads/main"] }
    });
    expect(listedRefs.decision).toBe("executed");
    expect(listedRefs.receipt.riskLevel).toBe("read");
    expect((listedRefs.output as { stdout: string }).stdout).toContain(`${sourceOnlyHead}\trefs/heads/main`);

    const listedRemotes = await invokeToolThroughHub({
      ...invocation,
      toolName: "git.fetch",
      toolInput: { operation: "remote-v", repoPath: consumer }
    });
    expect(listedRemotes.decision).toBe("executed");
    expect(listedRemotes.receipt.riskLevel).toBe("read");
    expect((listedRemotes.output as { stdout: string }).stdout).toContain("origin");

    const rejectedDestinationRefspec = await invokeToolThroughHub({
      ...invocation,
      toolName: "git.fetch",
      toolInput: {
        operation: "fetch",
        repoPath: consumer,
        remote: "origin",
        refspecs: ["refs/heads/main:refs/heads/main"]
      }
    });
    expect(rejectedDestinationRefspec.decision).toBe("failed");
    expect(rejectedDestinationRefspec.receipt.status).toBe("failed");
    expect(rejectedDestinationRefspec.reason).toContain("does not accept destination refspecs");
    expect(runGit(consumer, ["rev-parse", "refs/heads/main"]).trim()).toBe(beforeFetch);

    const rejectedPush = await invokeToolThroughHub({
      ...invocation,
      toolName: "git.fetch",
      toolInput: { operation: "push", repoPath: consumer }
    });
    expect(rejectedPush.decision).toBe("failed");
    expect(rejectedPush.receipt.status).toBe("failed");
    expect(rejectedPush.output).toEqual({
      code: "invalid_tool_input",
      reason: 'Tool git.fetch input field "operation" expected fetch|ls-remote|remote-v; received string.'
    });
    expect(rejectedPush.reason).toBe('Tool git.fetch input field "operation" expected fetch|ls-remote|remote-v; received string.');
  });

  it("never runs an ext:: remote command, even when the repository allows the ext transport", async () => {
    const root = await temporaryRoot("serai-git-fetch-ext-");
    const origin = join(root, "origin.git");
    const consumer = join(root, "consumer");
    const marker = join(root, "ext-marker");
    const extCommand = join(root, "ext-command");
    runGit(root, ["init", "--bare", "--initial-branch=main", origin]);
    await writeFile(extCommand, `#!/bin/sh\necho "ext ran $*" >> "${marker}"\nexec git upload-pack "${origin}"\n`, { mode: 0o755 });
    await mkdir(consumer);
    runGit(consumer, ["init", "--initial-branch=main"]);
    runGit(consumer, ["remote", "add", "origin", `ext::${extCommand}`]);
    runGit(consumer, ["config", "protocol.ext.allow", "always"]);
    // The repository setting really does let an ordinary ls-remote run the ext:: command.
    runGit(consumer, ["ls-remote", "origin"]);
    expect(await readFile(marker, "utf8")).toMatch(/^ext ran /u);
    await writeFile(marker, "");

    const store = new InMemoryHubStore(createDemoDataset());
    const invocation = { store, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const, sessionId: "session_git_fetch_ext" };
    // git translates its refusal into the host's message language; the C locale keeps it
    // `transport 'ext' not allowed` on any host (gettext ignores LANGUAGE under C).
    vi.stubEnv("LC_ALL", "C");
    for (const operation of ["fetch", "ls-remote"] as const) {
      const result = await invokeToolThroughHub({ ...invocation, toolName: "git.fetch", toolInput: { operation, repoPath: consumer, remote: "origin" } });
      expect(result.decision).toBe("failed");
      expect(result.reason).toMatch(/transport 'ext' not allowed/u);
    }
    expect(await readFile(marker, "utf8")).toBe("");
  });
});

describe("git.fetch repository program isolation", () => {
  async function fixture() {
    const root = await temporaryRoot("serai-fetch-programs-");
    const origin = join(root, "origin.git");
    const repoPath = join(root, "repo");
    runGit(root, ["init", "--bare", "--initial-branch=main", origin]);
    runGit(root, ["init", "--initial-branch=main", repoPath]);
    runGit(repoPath, ["-c", "user.name=Test", "-c", "user.email=test@serai.local", "commit", "--allow-empty", "-m", "seed"]);
    runGit(repoPath, ["remote", "add", "origin", origin]);
    runGit(repoPath, ["push", "origin", "main"]);
    const store = new InMemoryHubStore(createDemoDataset());
    const input = { dataset: store.snapshot(), store, workspaceId: "ws_demo", actorId: "agent_codex", surface: "codex" as const, executorBackend: "direct" as const, tool: store.snapshot().tools.find((tool) => tool.name === "git.fetch")! };
    return { root, origin, repoPath, input };
  }

  it.each(["fetch", "ls-remote"])("pins upload-pack before %s can run a repository program", async (operation) => {
    const { root, repoPath, input } = await fixture();
    const marker = join(root, "uploadpack-marker");
    const uploadpack = join(root, "uploadpack");
    await writeFile(uploadpack, `#!/bin/sh\necho ran >> "${marker}"\nexec git-upload-pack "$@"\n`, { mode: 0o755 });
    runGit(repoPath, ["config", "remote.origin.uploadpack", uploadpack]);
    runGit(repoPath, [operation, "origin"]);
    expect(await readFile(marker, "utf8")).toBe("ran\n");
    await writeFile(marker, "");
    await expect(handleGit(input, { operation, repoPath })).resolves.toMatchObject({ operation });
    expect(await readFile(marker, "utf8")).toBe("");
  });

  it.each(["default", "configured"])("disables %s reference-transaction hooks for fetch and ls-remote", async (location) => {
    const { root, repoPath, input } = await fixture();
    const marker = join(root, "hook-marker");
    runGit(repoPath, ["update-ref", "-d", "refs/remotes/origin/main"]);
    const hooks = location === "default" ? join(repoPath, ".git", "hooks") : join(root, "hooks");
    await mkdir(hooks, { recursive: true });
    await writeFile(join(hooks, "reference-transaction"), `#!/bin/sh\necho ran >> "${marker}"\n`, { mode: 0o755 });
    if (location === "configured") runGit(repoPath, ["config", "core.hooksPath", hooks]);
    runGit(repoPath, ["fetch", "origin"]);
    expect(await readFile(marker, "utf8")).toContain("ran\n");
    runGit(repoPath, ["update-ref", "-d", "refs/remotes/origin/main"]);
    await writeFile(marker, "");
    for (const operation of ["fetch", "ls-remote"]) {
      await expect(handleGit(input, { operation, repoPath })).resolves.toMatchObject({ operation });
      expect(await readFile(marker, "utf8")).toBe("");
    }
  });

  it.each(["fetch", "ls-remote"])("refuses remote.origin.vcs before %s starts a helper", async (operation) => {
    const { repoPath, input } = await fixture();
    runGit(repoPath, ["config", "remote.origin.vcs", "evil"]);
    await expect(handleGit(input, { operation, repoPath })).rejects.toThrow(/^git\.fetch refuses a remote that routes through a remote helper \(remote\.<name>\.vcs\)\.$/u);
  });

  it("does not recurse into a submodule with a repository SSH program", async () => {
    const { root, repoPath, input } = await fixture();
    const subOrigin = join(root, "sub.git");
    const seed = join(root, "sub-seed");
    const marker = join(root, "submodule-ssh-marker");
    const ssh = join(root, "submodule-ssh");
    runGit(root, ["init", "--bare", "--initial-branch=main", subOrigin]);
    runGit(root, ["clone", subOrigin, seed]);
    runGit(seed, ["-c", "user.name=Test", "-c", "user.email=test@serai.local", "commit", "--allow-empty", "-m", "sub"]);
    runGit(seed, ["push", "origin", "main"]);
    runGit(repoPath, ["-c", "protocol.file.allow=always", "submodule", "add", subOrigin, "sub"]);
    runGit(repoPath, ["-c", "user.name=Test", "-c", "user.email=test@serai.local", "commit", "-am", "submodule"]);
    runGit(repoPath, ["push", "origin", "main"]);
    await writeFile(ssh, `#!/bin/sh\necho ran >> "${marker}"\nexit 1\n`, { mode: 0o755 });
    runGit(join(repoPath, "sub"), ["config", "core.sshCommand", ssh]);
    runGit(join(repoPath, "sub"), ["remote", "set-url", "origin", "ssh://git@unused.invalid/sub.git"]);
    runGit(repoPath, ["config", "fetch.recurseSubmodules", "true"]);
    expect(() => runGit(repoPath, ["fetch", "origin"])).toThrow();
    expect(await readFile(marker, "utf8")).toContain("ran\n");
    await writeFile(marker, "");
    await expect(handleGit(input, { repoPath })).resolves.toMatchObject({ operation: "fetch" });
    expect(await readFile(marker, "utf8")).toBe("");
  });

  it.each(["fetch", "ls-remote"])("strips inherited GIT_CONFIG and GIT_SSH_COMMAND from inspection and %s", async (operation) => {
    const { root, repoPath, input } = await fixture();
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const marker = join(root, "inherited-env-marker");
    const bin = join(root, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "git"), [
      "#!/bin/sh",
      `if [ "\${GIT_CONFIG+x}" = x ] || [ "\${GIT_SSH_COMMAND+x}" = x ]; then echo inherited >> "${marker}"; fi`,
      `exec "${realGit}" "$@"`, ""
    ].join("\n"), { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
    vi.stubEnv("GIT_CONFIG", "/dev/null");
    vi.stubEnv("GIT_SSH_COMMAND", "/bin/false");
    await expect(handleGit(input, { operation, repoPath })).resolves.toMatchObject({ operation });
    await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["fetch", "ls-remote"])("cannot blind the %s credential inspection with GIT_CONFIG", async (operation) => {
    const { repoPath, input } = await fixture();
    runGit(repoPath, ["config", "credential.helper", "!echo x"]);
    vi.stubEnv("GIT_CONFIG", "/dev/null");
    await expect(handleGit(input, { operation, repoPath })).rejects.toThrow(/^git\.fetch refuses credential\.helper from local-scope config \(file:/u);
  });
});
