// The environment vault Git commands run in.
//
// A hook or wrapper exports GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, ... for the repository IT runs
// in. `hub vault sync|export` started from there must still act on the vault checkout named by its
// working directory, and must keep the credential plumbing the operator configured for a private
// vault remote. Both directions are pinned: what is dropped, and what has to survive.
//
// Fixture Git runs with no inherited GIT_* at all and in temp directories outside any checkout, so
// a leaked variable in the developer's own shell can never point a fixture command at a real repo.
// No assertion prints an environment value: comparisons on the live environment are boolean.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ensureVaultCheckout,
  gitCommitNamespace,
  gitCurrentBranch,
  gitHead,
  gitHooksPath,
  vaultGitEnv
} from "../src/vault-git.js";

function fixtureGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key)) delete env[key];
  }
  env.LC_ALL = "C";
  return env;
}

const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, env: fixtureGitEnv(), stdio: "pipe" }).toString().trim();

function initRepo(dir: string, branch: string, file: string, content: string): string {
  mkdirSync(dir, { recursive: true });
  git(["init", "-q", "-b", branch], dir);
  git(["config", "user.email", "test@serai.test"], dir);
  git(["config", "user.name", "serai test"], dir);
  writeFileSync(join(dir, file), content);
  git(["add", "-A"], dir);
  git(["commit", "-q", "-m", `seed ${branch}`], dir);
  return git(["rev-parse", "HEAD"], dir);
}

describe("vaultGitEnv", () => {
  const REDIRECTING = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
    "GIT_PREFIX",
    "GIT_IMPLICIT_WORK_TREE",
    "GIT_GRAFT_FILE",
    "GIT_SHALLOW_FILE",
    "GIT_REPLACE_REF_BASE",
    "GIT_NO_REPLACE_OBJECTS",
    "GIT_INTERNAL_SUPER_PREFIX",
    "GIT_CONFIG",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_KEY_0",
    "GIT_CONFIG_VALUE_0",
    "GIT_CONFIG_KEY_17",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_CONFIG_NOSYSTEM",
    "GIT_CONFIG_PARAMETERS"
  ];
  const KEPT = [
    "GIT_SSH",
    "GIT_SSH_COMMAND",
    "GIT_SSH_VARIANT",
    "GIT_ASKPASS",
    "SSH_ASKPASS",
    "SSH_AUTH_SOCK",
    "GIT_TERMINAL_PROMPT",
    "GIT_AUTHOR_NAME",
    "GIT_TRACE",
    "HTTPS_PROXY",
    "PATH",
    "HOME",
    // Near misses of the dropped names: only the exact names and the GIT_CONFIG_ family go.
    "GIT_DIRECTORY",
    "GIT_CONFIGURED",
    "MY_GIT_DIR",
    "XGIT_CONFIG_COUNT"
  ];

  it.each(REDIRECTING)("drops %s", (name) => {
    const env = vaultGitEnv({ [name]: "leaked", PATH: "/usr/bin" });
    expect(Object.keys(env)).toEqual(["PATH"]);
  });

  it.each(REDIRECTING)("drops %s whatever its letter case, as Windows reads names", (name) => {
    const mixed = name.toLowerCase().replace(/^git/, "Git");
    expect(Object.keys(vaultGitEnv({ [name.toLowerCase()]: "leaked", [mixed]: "leaked", Path: "C:\\Git" }))).toEqual(["Path"]);
  });

  it.each(KEPT)("keeps %s with its value and its spelling", (name) => {
    expect(vaultGitEnv({ [name]: "configured", GIT_DIR: "leaked" })).toEqual({ [name]: "configured" });
  });

  it("returns a copy: the caller's environment is neither mutated nor aliased", () => {
    const base: NodeJS.ProcessEnv = { GIT_DIR: "leaked", GIT_SSH_COMMAND: "ssh -i key", PATH: "/usr/bin" };
    const before = { ...base };
    const env = vaultGitEnv(base);
    env.ADDED = "x";
    expect(base).toEqual(before);
    expect(env).toEqual({ GIT_SSH_COMMAND: "ssh -i key", PATH: "/usr/bin", ADDED: "x" });
  });

  it("handles an empty environment and one with nothing to drop", () => {
    expect(vaultGitEnv({})).toEqual({});
    expect(vaultGitEnv({ PATH: "/usr/bin", SSH_AUTH_SOCK: "/tmp/agent.sock" })).toEqual({ PATH: "/usr/bin", SSH_AUTH_SOCK: "/tmp/agent.sock" });
  });

  it("defaults to the live process environment", () => {
    vi.stubEnv("GIT_DIR", "/leaked/.git");
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_SSH_COMMAND", "ssh -o BatchMode=yes");
    vi.stubEnv("SSH_AUTH_SOCK", "/tmp/fixture-agent.sock");
    try {
      const env = vaultGitEnv();
      expect("GIT_DIR" in env).toBe(false);
      expect("GIT_CONFIG_COUNT" in env).toBe(false);
      expect(env.GIT_SSH_COMMAND === process.env.GIT_SSH_COMMAND).toBe(true);
      expect(env.SSH_AUTH_SOCK === process.env.SSH_AUTH_SOCK).toBe(true);
      expect(env.PATH === process.env.PATH).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("vault Git commands under an inherited repository environment", () => {
  let root: string;
  let sentinel: string;
  let vault: string;
  let sentinelHead: string;
  let vaultHead: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "serai-vault-git-env-")));
    sentinel = join(root, "developer-repo");
    vault = join(root, "vault");
    sentinelHead = initRepo(sentinel, "developer", "developer.txt", "the developer's work\n");
    vaultHead = initRepo(vault, "vault-main", "note.md", "# Note\n");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  function leakSentinelRepository(): void {
    vi.stubEnv("GIT_DIR", join(sentinel, ".git"));
    vi.stubEnv("GIT_WORK_TREE", sentinel);
  }

  it("the fixture really is two repositories with different heads and branches", () => {
    expect(sentinelHead).not.toBe(vaultHead);
    expect(git(["rev-parse", "--abbrev-ref", "HEAD"], sentinel)).toBe("developer");
  });

  it("reads the head and branch of the vault checkout, not of the repository GIT_DIR names", () => {
    leakSentinelRepository();
    expect(gitHead(vault)).toBe(vaultHead);
    expect(gitCurrentBranch(vault)).toBe("vault-main");
  });

  it("a leaked GIT_DIR alone (the pre-push hook shape) still reads the vault checkout", () => {
    vi.stubEnv("GIT_DIR", join(sentinel, ".git"));
    expect(gitHead(vault)).toBe(vaultHead);
    expect(gitCurrentBranch(vault)).toBe("vault-main");
  });

  it("commits the export namespace into the vault, leaving a leaked index, object store and repository alone", () => {
    const leaked = join(root, "leaked");
    mkdirSync(leaked);
    mkdirSync(join(vault, "serai"));
    writeFileSync(join(vault, "serai", "exported.md"), "# Exported\n");
    leakSentinelRepository();
    vi.stubEnv("GIT_INDEX_FILE", join(leaked, "index"));
    vi.stubEnv("GIT_OBJECT_DIRECTORY", join(leaked, "objects"));

    expect(gitCommitNamespace(vault, "serai", "export")).toBe(true);

    vi.unstubAllEnvs();
    expect(readdirSync(leaked)).toEqual([]);
    expect(git(["rev-parse", "HEAD"], sentinel)).toBe(sentinelHead);
    expect(git(["status", "--porcelain"], sentinel)).toBe("");
    expect(git(["ls-files"], vault).split("\n").sort()).toEqual(["note.md", "serai/exported.md"]);
    expect(git(["log", "-1", "--format=%s"], vault)).toBe("export");
    expect(git(["rev-parse", "HEAD~1"], vault)).toBe(vaultHead);
    // A converged re-run is still a no-op under the same leaked environment.
    leakSentinelRepository();
    expect(gitCommitNamespace(vault, "serai", "export again")).toBe(false);
  });

  it("ignores configuration injected through GIT_CONFIG_COUNT and GIT_CONFIG_PARAMETERS", () => {
    const injected = join(root, "injected-hooks");
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "core.hooksPath");
    vi.stubEnv("GIT_CONFIG_VALUE_0", injected);
    expect(gitHooksPath(vault)).toBe(join(vault, ".git", "hooks"));

    vi.unstubAllEnvs();
    vi.stubEnv("GIT_CONFIG_PARAMETERS", `'core.hooksPath=${injected}'`);
    expect(gitHooksPath(vault)).toBe(join(vault, ".git", "hooks"));
  });

  it("ignores a configuration file named by GIT_CONFIG_GLOBAL", () => {
    const config = join(root, "ambient-gitconfig");
    writeFileSync(config, `[core]\n\thooksPath = ${join(root, "ambient-hooks")}\n`);
    vi.stubEnv("GIT_CONFIG_GLOBAL", config);
    // The fixture proves the file would have been read: fixture git given the same variable sees it.
    expect(execFileSync("git", ["config", "--get", "core.hooksPath"], {
      cwd: vault, env: { ...fixtureGitEnv(), GIT_CONFIG_GLOBAL: config }, stdio: "pipe"
    }).toString().trim()).toBe(join(root, "ambient-hooks"));
    expect(gitHooksPath(vault)).not.toBe(join(root, "ambient-hooks"));
  });

  it("clones and refreshes the vault cache without touching the repository GIT_DIR and GIT_WORK_TREE name", () => {
    const bare = join(root, "vault-remote.git");
    git(["clone", "-q", "--bare", vault, bare], root);
    const cacheDir = join(root, "cache", "ctx_fixture");
    leakSentinelRepository();

    const first = ensureVaultCheckout({ repoUrl: bare, cacheDir });
    expect(first).toEqual({ root: cacheDir, head: vaultHead });
    expect(readFileSync(join(cacheDir, "note.md"), "utf8")).toBe("# Note\n");
    expect(existsSync(join(cacheDir, ".git"))).toBe(true);

    // Second run takes the fetch + `reset --hard` path: the reset must land in the cache.
    writeFileSync(join(sentinel, "developer.txt"), "uncommitted developer edit\n");
    const second = ensureVaultCheckout({ repoUrl: bare, cacheDir, branch: "vault-main" });
    expect(second.head).toBe(vaultHead);

    vi.unstubAllEnvs();
    expect(readFileSync(join(sentinel, "developer.txt"), "utf8")).toBe("uncommitted developer edit\n");
    expect(git(["rev-parse", "HEAD"], sentinel)).toBe(sentinelHead);
    expect(git(["rev-parse", "--abbrev-ref", "HEAD"], sentinel)).toBe("developer");
    expect(git(["remote"], sentinel)).toBe("");
    expect(git(["config", "--local", "--get", "core.bare"], sentinel)).toBe("false");
    expect(existsSync(join(sentinel, "note.md"))).toBe(false);
  });
});

describe("vaultGitEnv and Git's own list of repository-local variables", () => {
  it("drops every variable this Git clears before it runs a command in another repository", () => {
    // `git rev-parse --local-env-vars` is Git's own answer to "which variables describe the
    // repository I was started in". A name a newer Git adds to it fails here, not silently.
    const local = execFileSync("git", ["rev-parse", "--local-env-vars"], { cwd: tmpdir(), env: fixtureGitEnv(), stdio: "pipe" })
      .toString().split(/\s+/).filter(Boolean);
    expect(local).toContain("GIT_DIR");
    const base = Object.fromEntries(local.map((name) => [name, "leaked"]));
    expect(Object.keys(vaultGitEnv({ ...base, PATH: "/usr/bin" }))).toEqual(["PATH"]);
  });
});

describe("vault Git commands keep the operator's credential plumbing", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "serai-vault-git-ssh-")));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it.skipIf(process.platform === "win32")("runs the transport GIT_SSH_COMMAND names for an ssh vault remote", () => {
    const marker = join(root, "ssh-command-ran");
    // Git hands this string to the shell and appends the host and the remote command; the marker
    // proves the variable reached Git, and `false` ends the attempt without any network use.
    vi.stubEnv("GIT_SSH_COMMAND", `touch '${marker}'; false`);
    // Also leak a repository, so the kept and the dropped variables are exercised together.
    vi.stubEnv("GIT_DIR", join(root, "nowhere", ".git"));

    expect(() => ensureVaultCheckout({ repoUrl: "ssh://git@vault.invalid/team/vault.git", cacheDir: join(root, "cache") }))
      .toThrow(/^git clone vault failed: /);
    expect(existsSync(marker)).toBe(true);
    expect(existsSync(join(root, "nowhere"))).toBe(false);
  });
});
