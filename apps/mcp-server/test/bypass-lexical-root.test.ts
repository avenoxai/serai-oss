// Repository bypass consent is owned by the physical repository, but it may only
// silence the repository a session is lexically bound to. Every case runs the
// MCP resolver, the CLI marker walk, the CLI binding resolver and the dev-hook
// launcher twin over the same fixture and requires one shared decision.
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { grantCodebaseBypass, resolveCodebaseBypass } from "../../cli/src/bypass-marker.js";
import { resolveRepoBinding } from "../../cli/src/agent-config.js";
import { resolveMcpRepoBinding } from "../src/repo-binding.js";

type FindBypassMarker = (startDir: string, env?: NodeJS.ProcessEnv, boundary?: string) => string | undefined;

const GIT_ENV = { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
let devHookFindBypassMarker: FindBypassMarker;
let createdRoots: string[] = [];

beforeAll(async () => {
  const launcher = pathToFileURL(resolve(import.meta.dirname, "../../cli/bin/dev-hook.mjs")).href;
  devHookFindBypassMarker = ((await import(launcher)) as { findBypassMarker: FindBypassMarker }).findBypassMarker;
});

beforeEach(() => {
  // Refused markers print one CLI diagnostic per fresh env; keep the run quiet.
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of createdRoots) rmSync(root, { recursive: true, force: true });
  createdRoots = [];
});

function tempDir(prefix: string, parent = tmpdir()): string {
  const dir = mkdtempSync(join(parent, prefix));
  createdRoots.push(dir);
  return dir;
}

function writeRepoConfig(root: string, project: string): void {
  mkdirSync(join(root, ".serai"), { recursive: true });
  writeFileSync(join(root, ".serai", "config.json"), JSON.stringify({ workspace: "ws_demo", project, schemaVersion: 1 }) + "\n");
}

/** A plain repository with its own remote and binding; never granted. */
function ungrantedRepo(parent: string, name: string, project: string, options: { gitInit?: boolean } = {}): string {
  const root = join(parent, name);
  mkdirSync(join(root, "src"), { recursive: true });
  const remote = '[remote "origin"]\nurl = https://example.invalid/owner/' + name + ".git\n";
  if (options.gitInit) {
    execFileSync("/usr/bin/git", ["init", "-q", root], { env: { ...GIT_ENV, HOME: parent }, stdio: "ignore" });
    appendFileSync(join(root, ".git", "config"), remote);
  } else {
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".git", "config"), remote);
  }
  writeRepoConfig(root, project);
  return root;
}

/** Repository A: marker plus a matching owner grant, so A itself is bypassed. */
function grantedRepo(home: string, parent = home, name = "granted"): string {
  const root = ungrantedRepo(parent, name, "proj_granted");
  mkdirSync(join(root, "sub", "deeper"), { recursive: true });
  writeFileSync(join(root, ".serai-bypass"), "owner-granted bypass\n");
  grantCodebaseBypass(root, home);
  return root;
}

function decide(cwd: string, home: string) {
  const mcp = resolveMcpRepoBinding(cwd, { home, env: {} });
  const cli = resolveRepoBinding(cwd, home, { env: {} });
  return {
    mcp,
    cli,
    bypassed: {
      mcp: mcp.state === "bypassed",
      cliMarker: resolveCodebaseBypass(cwd, {}, home).active,
      cliBinding: cli.state === "bypassed",
      devHook: devHookFindBypassMarker(cwd, {}, home) !== undefined
    }
  };
}

/** All four resolvers must reach the same decision for the same lexical cwd. */
function expectBypassed(cwd: string, home: string, bypassed: boolean) {
  const result = decide(cwd, home);
  expect(result.bypassed).toEqual({ mcp: bypassed, cliMarker: bypassed, cliBinding: bypassed, devHook: bypassed });
  return result;
}

function rewriteRegistry(home: string, mutate: (registry: Record<string, unknown>) => void): void {
  const path = join(home, ".serai", "bypass.json");
  const registry = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  mutate(registry);
  writeFileSync(path, JSON.stringify(registry) + "\n", { mode: 0o600 });
}

describe("owner grant protocol parity", () => {
  it("refuses a marker without an owner grant across every resolver", () => {
    const home = tempDir("serai-grant-protocol-");
    const root = ungrantedRepo(home, "marked", "proj_marked");
    writeFileSync(join(root, ".serai-bypass"), "request\n");

    const { mcp, cli } = expectBypassed(root, home, false);
    expect(mcp).toMatchObject({ state: "bound", root, projectId: "proj_marked" });
    expect(cli).toMatchObject({ state: "bound", root, config: { project: "proj_marked" } });
  });

  it.each([
    ["tampered fingerprint", (home: string) => rewriteRegistry(home, (registry) => {
      const grants = registry.grants as Record<string, { remoteFingerprint: string }>;
      grants[Object.keys(grants)[0]!]!.remoteFingerprint = "0".repeat(64);
    })],
    ["unsupported registry version", (home: string) => rewriteRegistry(home, (registry) => { registry.version = 2; })],
    ["unsafe registry mode", (home: string) => chmodSync(join(home, ".serai", "bypass.json"), 0o644)],
    ["changed remote", (_home: string, root: string) => writeFileSync(
      join(root, ".git", "config"),
      '[remote "origin"]\nurl = https://example.invalid/changed/repo.git\n'
    )]
  ] as const)("invalidates an existing grant after %s", (_label, invalidate) => {
    const home = tempDir("serai-grant-protocol-");
    const root = grantedRepo(home);
    expectBypassed(join(root, "sub"), home, true);

    invalidate(home, root);

    const { mcp, cli } = expectBypassed(join(root, "sub"), home, false);
    expect(mcp).toMatchObject({ state: "bound", root, projectId: "proj_granted" });
    expect(cli).toMatchObject({ state: "bound", root, config: { project: "proj_granted" } });
  });

  it("uses a linked worktree's common directory and invalidates its worktree-specific remote", () => {
    const home = tempDir("serai-grant-worktree-");
    const main = ungrantedRepo(home, "main", "proj_main");
    writeFileSync(join(main, ".git", "config"), "[extensions]\nworktreeConfig = true\n");
    const linked = join(home, "linked");
    const admin = join(main, ".git", "worktrees", "linked");
    mkdirSync(join(linked, "sub"), { recursive: true });
    mkdirSync(admin, { recursive: true });
    writeFileSync(join(linked, ".git"), `gitdir: ${admin}\n`);
    writeFileSync(join(admin, "commondir"), "../..\n");
    writeFileSync(join(admin, "config.worktree"), '[remote "origin"]\nurl = https://example.invalid/linked/first.git\n');
    writeFileSync(join(linked, ".serai-bypass"), "request\n");
    writeRepoConfig(linked, "proj_linked");
    grantCodebaseBypass(linked, home);
    expectBypassed(join(linked, "sub"), home, true);

    writeFileSync(join(admin, "config.worktree"), '[remote "origin"]\nurl = https://example.invalid/linked/second.git\n');

    const { mcp, cli } = expectBypassed(join(linked, "sub"), home, false);
    expect(mcp).toMatchObject({ state: "bound", root: linked, projectId: "proj_linked" });
    expect(cli).toMatchObject({ state: "bound", root: linked, config: { project: "proj_linked" } });
  });
});

describe("bypass consent never crosses from a granted repository into another lexical repository", () => {
  it.each(["relative", "absolute", "tracked relative"] as const)(
    "keeps ungranted repository B governed through a %s symlink into granted A's subdirectory",
    (kind) => {
      const home = tempDir("serai-symroot-home-");
      const granted = grantedRepo(home);
      expectBypassed(join(granted, "sub"), home, true);
      const attacker = ungrantedRepo(home, "attacker", "proj_other", { gitInit: kind === "tracked relative" });
      const link = join(attacker, "link");
      const target = join(granted, "sub");
      symlinkSync(kind === "absolute" ? target : relative(attacker, target), link);
      if (kind === "tracked relative") {
        execFileSync("/usr/bin/git", ["-C", attacker, "add", "link"], { env: { ...GIT_ENV, HOME: home }, stdio: "ignore" });
      }
      for (const cwd of [link, join(link, "deeper")]) {
        const { mcp, cli } = expectBypassed(cwd, home, false);
        expect(mcp).toMatchObject({ state: "bound", root: attacker, lookupRoot: cwd, projectId: "proj_other" });
        expect(cli).toMatchObject({ state: "bound", root: attacker, config: { project: "proj_other" } });
      }
    }
  );

  it("treats a symlink to granted A's root as lexical repository A, and leaves B itself governed", () => {
    const home = tempDir("serai-symroot-home-");
    const granted = grantedRepo(home);
    const attacker = ungrantedRepo(home, "attacker", "proj_other");
    const link = join(attacker, "link");
    symlinkSync(relative(attacker, granted), link);
    // The nearest lexical git root is the link itself (link/.git is A's .git), so
    // its realpath is the granted root and A's own configuration governs it.
    for (const cwd of [link, join(link, "sub", "deeper")]) {
      const { mcp, cli } = expectBypassed(cwd, home, true);
      expect(mcp).toEqual({ state: "bypassed", root: link, lookupRoot: cwd, reason: "bypass-marker" });
      expect(cli).toMatchObject({ state: "bypassed", root: link });
    }
    for (const cwd of [attacker, join(attacker, "src")]) {
      const { mcp } = expectBypassed(cwd, home, false);
      expect(mcp).toMatchObject({ state: "bound", root: attacker, projectId: "proj_other" });
    }
    rmSync(join(home, ".serai", "bypass.json"));
    expect(resolveMcpRepoBinding(link, { home, env: {} })).toMatchObject({ state: "bound", root: link, projectId: "proj_granted" });
    expect(resolveRepoBinding(link, home, { env: {} })).toMatchObject({ state: "bound", root: link, config: { project: "proj_granted" } });
  });

  it("refuses consent when a marked repository is reached from outside any lexical repository", () => {
    const home = tempDir("serai-symroot-home-");
    const granted = grantedRepo(home);
    const alias = join(home, "outside-alias");
    symlinkSync(join(granted, "sub"), alias);
    const { mcp, cli } = expectBypassed(alias, home, false);
    expect(mcp).toEqual({ state: "unbound", root: alias, lookupRoot: alias, reason: "no-config-at-root" });
    expect(cli).toMatchObject({ state: "unbound", root: alias, insideGitRepo: false });
  });
});

describe("legitimate symlinked parents keep owner consent", () => {
  it("honours consent through a symlinked home directory with lexical outputs", () => {
    const physical = tempDir("serai-symroot-physical-");
    const home = join(tempDir("serai-symroot-alias-"), "home");
    symlinkSync(physical, home);
    const granted = grantedRepo(home);
    for (const cwd of [granted, join(granted, "sub", "deeper")]) {
      const { mcp, cli } = expectBypassed(cwd, home, true);
      expect(mcp).toEqual({ state: "bypassed", root: granted, lookupRoot: cwd, reason: "bypass-marker" });
      expect(cli).toMatchObject({ state: "bypassed", root: granted });
    }
  });

  it("honours consent through a symlinked projects directory and through its physical path", () => {
    const home = tempDir("serai-symroot-home-");
    const physicalProjects = join(home, "real-projects");
    mkdirSync(physicalProjects);
    const projects = join(home, "projects");
    symlinkSync(physicalProjects, projects);
    const granted = grantedRepo(home, projects);
    expect(expectBypassed(join(granted, "sub"), home, true).mcp).toMatchObject({ root: granted });
    const physicalGranted = join(physicalProjects, "granted");
    expect(expectBypassed(join(physicalGranted, "sub"), home, true).mcp).toMatchObject({ root: physicalGranted });
  });

  const tmpIsSymlink = (() => {
    try { return lstatSync("/tmp").isSymbolicLink(); } catch { return false; }
  })();

  it.runIf(tmpIsSymlink)("honours consent for a repository reached through the /tmp alias", () => {
    const home = tempDir("serai-symroot-", "/tmp");
    expect(realpathSync(home)).not.toBe(home);
    const granted = grantedRepo(home);
    expect(expectBypassed(join(granted, "sub"), home, true).mcp).toMatchObject({ root: granted });
    // A physical boundary with a lexical cwd, and the reverse, still name one repository.
    expect(expectBypassed(join(granted, "sub"), realpathSync(home), true).mcp).toMatchObject({ root: granted });
    expect(expectBypassed(join(realpathSync(granted), "sub"), home, true).mcp).toMatchObject({ root: realpathSync(granted) });
  });
});

describe("nested repositories with symlinks in both directions", () => {
  // outer (granted A) contains nested (ungranted B, its own git repository).
  //   nested/up        -> ../sub    B into A's subdirectory
  //   nested/up-root   -> ..        B onto A's root
  //   outer/down       -> nested    A onto B's root
  //   outer/down-src   -> nested/src  A into B's subdirectory
  function nestedFixture() {
    const home = tempDir("serai-symroot-nested-");
    const outer = grantedRepo(home, home, "outer");
    const nested = ungrantedRepo(outer, "nested", "proj_nested");
    symlinkSync(join("..", "sub"), join(nested, "up"));
    symlinkSync("..", join(nested, "up-root"));
    symlinkSync("nested", join(outer, "down"));
    symlinkSync(join("nested", "src"), join(outer, "down-src"));
    return { home, outer, nested };
  }

  it.each([
    ["outer/sub", true, "outer", "proj_granted"],
    ["outer/nested", false, "outer/nested", "proj_nested"],
    ["outer/nested/src", false, "outer/nested", "proj_nested"],
    // Lexical root nested, physical root outer: refused.
    ["outer/nested/up", false, "outer/nested", "proj_nested"],
    // Lexical root is the link onto outer itself: consent applies.
    ["outer/nested/up-root", true, "outer/nested/up-root", "proj_granted"],
    // Lexical and physical root are the ungranted nested repository.
    ["outer/down", false, "outer/down", "proj_nested"],
    // Lexical root outer (granted), physical root nested: refused.
    ["outer/down-src", false, "outer", "proj_granted"]
  ] as const)("%s → bypassed=%s with lexical root %s", (path, bypassed, rootPath, project) => {
    const { home } = nestedFixture();
    const cwd = join(home, path);
    const root = join(home, rootPath);
    const { mcp, cli } = expectBypassed(cwd, home, bypassed);
    if (bypassed) {
      expect(mcp).toEqual({ state: "bypassed", root, lookupRoot: cwd, reason: "bypass-marker" });
      expect(cli).toMatchObject({ state: "bypassed", root });
    } else {
      expect(mcp).toMatchObject({ state: "bound", root, lookupRoot: cwd, projectId: project });
      expect(cli).toMatchObject({ state: "bound", root, config: { project } });
    }
  });
});

describe("unresolvable lookup paths fail closed", () => {
  it.each([
    ["dangling symlink from B into A", "attacker", "dangling", "proj_other"],
    ["symlink loop in B", "attacker", "loop", "proj_other"],
    ["dangling symlink inside granted A", "granted", "dangling", "proj_granted"]
  ] as const)("refuses consent through a %s", (_label, repoName, linkName, project) => {
    const home = tempDir("serai-symroot-dangling-");
    const granted = grantedRepo(home);
    ungrantedRepo(home, "attacker", "proj_other");
    const repo = join(home, repoName);
    const link = join(repo, linkName);
    symlinkSync(linkName === "loop" ? linkName : relative(repo, join(granted, "missing")), link);
    expect(() => realpathSync(link)).toThrow();
    const { mcp, cli } = expectBypassed(link, home, false);
    expect(mcp).toMatchObject({ state: "bound", root: repo, lookupRoot: link, projectId: project });
    expect(cli).toMatchObject({ state: "bound", root: repo, config: { project } });
  });
});

describe("CLI loose-directory grants follow the same lexical rule", () => {
  // The CLI also honours a granted marker in a directory without git; MCP has
  // never bypassed outside a git repository, so it reports that tree unbound.
  function looseFixture() {
    const home = tempDir("serai-symroot-loose-");
    const loose = join(home, "notes");
    mkdirSync(join(loose, "sub"), { recursive: true });
    writeFileSync(join(loose, ".serai-bypass"), "");
    grantCodebaseBypass(loose, home);
    return { home, loose };
  }

  function cliDecisions(cwd: string, home: string) {
    return {
      cliMarker: resolveCodebaseBypass(cwd, {}, home).active,
      cliBinding: resolveRepoBinding(cwd, home, { env: {} }).state === "bypassed",
      devHook: devHookFindBypassMarker(cwd, {}, home) !== undefined
    };
  }

  it("keeps a direct or symlinked-parent loose grant on the CLI", () => {
    const { home, loose } = looseFixture();
    const alias = join(tempDir("serai-symroot-loose-alias-"), "home");
    symlinkSync(home, alias);
    for (const [cwd, boundary] of [[join(loose, "sub"), home], [join(alias, "notes", "sub"), alias]] as const) {
      expect(cliDecisions(cwd, boundary)).toEqual({ cliMarker: true, cliBinding: true, devHook: true });
      expect(resolveMcpRepoBinding(cwd, { home: boundary, env: {} })).toMatchObject({ state: "unbound", reason: "no-config-at-root" });
    }
  });

  it("refuses a loose grant from a git repository's symlink or an outside alias", () => {
    const { home, loose } = looseFixture();
    const attacker = ungrantedRepo(home, "attacker", "proj_other");
    const link = join(attacker, "link");
    symlinkSync(relative(attacker, join(loose, "sub")), link);
    const { mcp, cli } = expectBypassed(link, home, false);
    expect(mcp).toMatchObject({ state: "bound", root: attacker, projectId: "proj_other" });
    expect(cli).toMatchObject({ state: "bound", root: attacker, config: { project: "proj_other" } });
    const alias = join(home, "outside-alias");
    symlinkSync(join(loose, "sub"), alias);
    expect(cliDecisions(alias, home)).toEqual({ cliMarker: false, cliBinding: false, devHook: false });
  });
});
