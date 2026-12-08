import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyConnectRepoBinding,
  bindInitProject,
  disconnectedBindingsPath,
  discoverGitRemoteOrigin,
  forgetDisconnectedBinding,
  gitRemoteToSlug,
  normalizeGitRemoteUrl,
  projectIdForSlug,
  readDisconnectedBinding,
  recordedBindingCandidates,
  retireRepoBinding,
  writeHubInitConfig
} from "../src/repo-binding-init.js";
import { registerConnectContextSource, runtimeStore } from "../src/runtime-store.js";
import { readHubInitConfig } from "../src/agent-config.js";

const roots: string[] = [];

function freshRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "serai-repo-binding-init-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("git remote normalization", () => {
  it.each([
    ["git@github.com:Owner/Repo.git", "github.com/owner/repo", "github-com-owner-repo"],
    ["https://user@github.com/owner/repo.git", "github.com/owner/repo", "github-com-owner-repo"],
    ["ssh://git@host:22/a/b", "host/22/a/b", "host-22-a-b"],
    ["HTTPS://GITHUB.COM/OWNER/REPO.GIT", "github.com/owner/repo", "github-com-owner-repo"]
  ])("normalizes and slugifies %s", (remote, normalized, slug) => {
    expect(normalizeGitRemoteUrl(remote)).toBe(normalized);
    expect(gitRemoteToSlug(remote)).toBe(slug);
  });
});

describe("discoverGitRemoteOrigin", () => {
  it("reads the origin from a real repository", () => {
    const root = freshRoot();
    expect(spawnSync("git", ["init", "-q"], { cwd: root }).status).toBe(0);
    expect(spawnSync("git", ["remote", "add", "origin", "git@github.com:Owner/Repo.git"], { cwd: root }).status).toBe(0);
    expect(discoverGitRemoteOrigin(root)).toBe("git@github.com:Owner/Repo.git");
  });

  it("returns undefined when a repository has no origin", () => {
    const root = freshRoot();
    expect(spawnSync("git", ["init", "-q"], { cwd: root }).status).toBe(0);
    expect(discoverGitRemoteOrigin(root)).toBeUndefined();
  });

  it("returns undefined for a missing working directory", () => {
    expect(discoverGitRemoteOrigin(join(freshRoot(), "missing"))).toBeUndefined();
  });
});

describe("projectIdForSlug", () => {
  it.each([
    ["", "proj_default"],
    ["github-com--owner...repo", "proj_github_com_owner_repo"],
    ["---owner/repo---", "proj_owner_repo"]
  ])("maps %j to %s", (slug, projectId) => {
    expect(projectIdForSlug(slug)).toBe(projectId);
  });
});

describe("applyConnectRepoBinding", () => {
  it("records SQLite authority on a matching legacy binding without changing its scope", () => {
    const root = freshRoot();
    const options = { projectRoot: root, global: false, workspaceId: "ws_x", projectId: "proj_x" };
    const legacy = applyConnectRepoBinding(options);
    const selected = applyConnectRepoBinding({ ...options, localStore: { mode: "sqlite" } });
    expect(selected).toMatchObject({ action: "write", config: { workspace: "ws_x", project: "proj_x", localStore: { mode: "sqlite" } } });
    expect(readHubInitConfig(legacy.path)).toEqual(selected.config);
    expect(applyConnectRepoBinding({ ...options, localStore: { mode: "sqlite" } }).action).toBe("skip-unchanged");
  });
  it("retains SQLite authority when init rewrites the project binding", () => {
    const root = freshRoot(); const path = join(root, ".serai", "config.json");
    writeHubInitConfig(path, { workspace: "ws_x", project: "proj_old", schemaVersion: 1, localStore: { mode: "sqlite" } });
    writeHubInitConfig(path, { workspace: "ws_x", project: "proj_new", schemaVersion: 1 });
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ project: "proj_new", localStore: { mode: "sqlite" } });
  });
  it("skips global and missing-project writes", () => {
    const root = freshRoot();
    expect(applyConnectRepoBinding({ projectRoot: root, global: true, workspaceId: "ws_x", projectId: "proj_x" }).action)
      .toBe("skip-global");
    expect(applyConnectRepoBinding({ projectRoot: root, global: false, workspaceId: "ws_x" }).action)
      .toBe("skip-no-project");
    expect(existsSync(join(root, ".serai"))).toBe(false);
  });

  it("writes a newline-terminated mode-0644 binding", () => {
    const root = freshRoot();
    const result = applyConnectRepoBinding({ projectRoot: root, global: false, workspaceId: "ws_x", projectId: "proj_x" });

    expect(result.action).toBe("write");
    expect(readFileSync(result.path, "utf8")).toBe('{\n  "workspace": "ws_x",\n  "project": "proj_x",\n  "schemaVersion": 1\n}\n');
    if (process.platform !== "win32") {
      expect(statSync(result.path).mode & 0o777).toBe(0o644);
    }
  });

  it("skips an unchanged binding", () => {
    const root = freshRoot();
    applyConnectRepoBinding({ projectRoot: root, global: false, workspaceId: "ws_x", projectId: "proj_x" });
    expect(applyConnectRepoBinding({ projectRoot: root, global: false, workspaceId: "ws_x", projectId: "proj_x" }))
      .toMatchObject({ action: "skip-unchanged", config: { workspace: "ws_x", project: "proj_x" } });
  });

  it("trims an existing binding before comparing it", () => {
    const root = freshRoot();
    const configDir = join(root, ".serai");
    mkdirSync(configDir, { recursive: true });
    const original = JSON.stringify({ workspace: " ws_x ", project: " proj_x ", schemaVersion: 1 });
    writeFileSync(join(configDir, "config.json"), original);

    expect(applyConnectRepoBinding({ projectRoot: root, global: false, workspaceId: "ws_x", projectId: "proj_x" }))
      .toMatchObject({ action: "skip-unchanged", config: { workspace: "ws_x", project: "proj_x" } });
    expect(readFileSync(join(configDir, "config.json"), "utf8")).toBe(original);
  });

  it.each([undefined, "  "])("accepts an existing binding with workspace %j", (workspace) => {
    const root = freshRoot();
    const configDir = join(root, ".serai");
    mkdirSync(configDir, { recursive: true });
    const original = JSON.stringify({ workspace, project: "proj_x", schemaVersion: 1 });
    writeFileSync(join(configDir, "config.json"), original);

    expect(applyConnectRepoBinding({ projectRoot: root, global: false, workspaceId: "ws_x", projectId: "proj_x" }))
      .toMatchObject({ action: "skip-unchanged", config: { workspace: undefined, project: "proj_x" } });
    expect(readFileSync(join(configDir, "config.json"), "utf8")).toBe(original);
  });

  it.each([
    ["ws_old", "proj_x"],
    ["ws_x", "proj_old"]
  ])("preserves a conflicting %s/%s binding", (workspace, project) => {
    const root = freshRoot();
    const binding = applyConnectRepoBinding({ projectRoot: root, global: false, workspaceId: workspace, projectId: project });
    const original = readFileSync(binding.path, "utf8");

    expect(() => applyConnectRepoBinding({ projectRoot: root, global: false, workspaceId: "ws_x", projectId: "proj_x" }))
      .toThrow(/Refusing to overwrite repo binding .*; select the repository project with `hub init --force` first\./);
    expect(readFileSync(binding.path, "utf8")).toBe(original);
  });

  it("refuses to overwrite a different binding", () => {
    const root = freshRoot();
    applyConnectRepoBinding({ projectRoot: root, global: false, workspaceId: "ws_old", projectId: "proj_old" });

    expect(() => applyConnectRepoBinding({ projectRoot: root, global: false, workspaceId: "ws_new", projectId: "proj_new" }))
      .toThrow(/Refusing to overwrite repo binding ws_old\/proj_old with ws_new\/proj_new; select the repository project with `hub init --force` first\./);
  });
});

describe("registerConnectContextSource idempotency", () => {
  it("skips registration when context source with the same name already exists in workspace", () => {
    const wsId = "ws_test_idempotent";
    const projId = "proj_test_idempotent";
    runtimeStore.snapshot().contextSources.push({
      id: "ctx_existing",
      workspaceId: wsId,
      projectId: projId,
      scope: "project",
      type: "markdown-folder",
      name: "serai-repo",
      rootUri: "file:///other/path",
      alias: "different-alias",
      includeGlobs: [],
      excludeGlobs: [],
      indexStrategy: "manual",
      enabled: true
    });

    // The row above lives in the process-wide runtime store; take it back out so it cannot
    // leak into the other cases in this worker.
    let result: ReturnType<typeof registerConnectContextSource>;
    try {
      result = registerConnectContextSource({
        source: {
          status: "detected",
          type: "markdown-folder",
          name: "serai-repo",
          rootUri: "file:///current/path",
          path: "/current/path",
          alias: "serai-repo",
          includeGlobs: [],
          excludeGlobs: [],
          indexStrategy: "manual",
          kind: "managed-memory"
        },
        workspaceId: wsId,
        projectId: projId,
        actorId: "actor_test"
      });
    } finally {
      const sources = runtimeStore.snapshot().contextSources;
      const index = sources.findIndex((source) => source.id === "ctx_existing");
      if (index >= 0) sources.splice(index, 1);
    }

    expect(result.skipped).toBe(true);
    expect(result.reason).toBe("already registered");
    expect(result.source?.id).toBe("ctx_existing");
  });
});

describe("bindInitProject", () => {
  const config = { workspace: "ws_a", project: "proj_github_com_acme_app", schemaVersion: 1 as const };
  const storeRefusal = "Project proj_github_com_acme_app cannot be written: its id is already bound to a different workspace or owner.";

  function bindingPath(): string {
    return join(freshRoot(), ".serai", "config.json");
  }

  it("writes the binding only after the project write is durable", async () => {
    const configPath = bindingPath();
    const order: string[] = [];
    await bindInitProject({
      configPath,
      config,
      create: {
        append: () => { order.push(`append:${existsSync(configPath)}`); },
        flush: async () => { order.push(`flush:${existsSync(configPath)}`); }
      }
    });
    expect(order).toEqual(["append:false", "flush:false"]);
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual(config);
  });

  it("binds an existing project without touching the store", async () => {
    const configPath = bindingPath();
    await bindInitProject({ configPath, config });
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual(config);
  });

  it("leaves no binding when the store refuses the project id, and says what to do", async () => {
    const configPath = bindingPath();
    const refused = bindInitProject({
      configPath,
      config,
      create: { append: () => {}, flush: async () => { throw new Error(storeRefusal); } }
    });
    await expect(refused).rejects.toThrow(
      /^Project proj_github_com_acme_app cannot be written: its id is already bound to a different workspace or owner\. The repo binding was left unchanged\. .*create the project in the web hub.*`--project <that id>`/
    );
    expect(existsSync(configPath)).toBe(false);
  });

  it("leaves no binding when the same process already holds the id for another workspace", async () => {
    const configPath = bindingPath();
    let flushed = false;
    await expect(bindInitProject({
      configPath,
      config,
      create: { append: () => { throw new Error(storeRefusal); }, flush: async () => { flushed = true; } }
    })).rejects.toThrow(/The repo binding was left unchanged/);
    expect(flushed).toBe(false);
    expect(existsSync(configPath)).toBe(false);
  });

  it("keeps the previous binding byte-for-byte when a forced rebind is refused", async () => {
    const configPath = bindingPath();
    mkdirSync(join(configPath, ".."), { recursive: true });
    const previous = `${JSON.stringify({ workspace: "ws_a", project: "proj_old", schemaVersion: 1 }, null, 2)}\n`;
    writeFileSync(configPath, previous);
    await expect(bindInitProject({
      configPath,
      config,
      create: { append: () => {}, flush: async () => { throw new Error(storeRefusal); } }
    })).rejects.toThrow(/The repo binding was left unchanged/);
    expect(readFileSync(configPath, "utf8")).toBe(previous);
  });

  it("rethrows an unrelated store failure unchanged and still writes no binding", async () => {
    const configPath = bindingPath();
    const failure = new Error("projects upsert failed: connection reset");
    await expect(bindInitProject({
      configPath,
      config,
      create: { append: () => {}, flush: async () => { throw failure; } }
    })).rejects.toBe(failure);
    expect(existsSync(configPath)).toBe(false);
  });
});

describe("retireRepoBinding", () => {
  const NOW_ISO = "2026-10-04T00:00:00.000Z";
  const NOW = Date.parse(NOW_ISO);
  const now = () => NOW;

  function boundRepo(binding: Record<string, unknown> | string = { workspace: "ws_local", project: "proj_repo", schemaVersion: 1 }) {
    const root = freshRoot();
    const home = join(root, "home");
    const repo = join(root, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, ".serai"), { recursive: true });
    const bindingPath = join(repo, ".serai", "config.json");
    writeFileSync(bindingPath, typeof binding === "string" ? binding : JSON.stringify(binding));
    return { root, home, repo, bindingPath };
  }

  it("removes the binding and remembers workspace and project for that repository", () => {
    const { home, repo, bindingPath } = boundRepo();

    expect(retireRepoBinding({ home, bindingPath, global: false, purge: false, now })).toBe(true);

    expect(existsSync(bindingPath)).toBe(false);
    const gitEntry = lstatSync(join(repo, ".git"), { bigint: true });
    expect(readDisconnectedBinding(home, repo, now)).toEqual({
      workspace: "ws_local",
      project: "proj_repo",
      disconnectedAt: NOW_ISO,
      origin: "none",
      git: { dev: String(gitEntry.dev), ino: String(gitEntry.ino), birthtimeNs: String(gitEntry.birthtimeNs) }
    });
    expect(statSync(disconnectedBindingsPath(home)).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, ".serai")).mode & 0o777).toBe(0o700);
    // Atomic replace: nothing of the write is left next to the record.
    expect(readdirSync(join(home, ".serai"))).toEqual(["disconnected.json"]);
    // Nothing is left behind in the repository itself.
    expect(existsSync(join(repo, ".serai", "disconnected.json"))).toBe(false);
  });

  it("keys the record by the real repository root, so a symlinked path finds it", () => {
    const { root, home, repo, bindingPath } = boundRepo();
    retireRepoBinding({ home, bindingPath, global: false, purge: false, now });
    const alias = join(root, "alias");
    symlinkSync(repo, alias);

    expect(readDisconnectedBinding(home, alias, now)?.project).toBe("proj_repo");
    expect(Object.keys(JSON.parse(readFileSync(disconnectedBindingsPath(home), "utf8")) as object)).toEqual([realpathSync(repo)]);
  });

  it("keeps the earlier record when a repeated disconnect finds no binding file", () => {
    const { home, repo, bindingPath } = boundRepo();
    retireRepoBinding({ home, bindingPath, global: false, purge: false, now });

    expect(retireRepoBinding({ home, bindingPath, global: false, purge: false, now: () => NOW + 60_000 })).toBe(false);

    expect(readDisconnectedBinding(home, repo, now)).toMatchObject({ workspace: "ws_local", project: "proj_repo", disconnectedAt: NOW_ISO });
  });

  it("keeps one record per repository and replaces a repository's own record", () => {
    const first = boundRepo();
    const second = join(first.root, "second");
    mkdirSync(join(second, ".git"), { recursive: true });
    mkdirSync(join(second, ".serai"), { recursive: true });
    writeFileSync(join(second, ".serai", "config.json"), JSON.stringify({ workspace: "ws_local", project: "proj_second", schemaVersion: 1 }));
    retireRepoBinding({ home: first.home, bindingPath: first.bindingPath, global: false, purge: false });
    retireRepoBinding({ home: first.home, bindingPath: join(second, ".serai", "config.json"), global: false, purge: false });

    writeFileSync(first.bindingPath, JSON.stringify({ workspace: "ws_local", project: "proj_rebound", schemaVersion: 1 }));
    retireRepoBinding({ home: first.home, bindingPath: first.bindingPath, global: false, purge: false });

    expect(readDisconnectedBinding(first.home, first.repo)?.project).toBe("proj_rebound");
    expect(readDisconnectedBinding(first.home, second)?.project).toBe("proj_second");
  });

  it.each([
    ["--purge", { global: false, purge: true }],
    ["--global", { global: true, purge: false }]
  ])("%s removes the binding without remembering it", (_label, flags) => {
    const { home, repo, bindingPath } = boundRepo();

    expect(retireRepoBinding({ home, bindingPath, ...flags })).toBe(true);

    expect(existsSync(bindingPath)).toBe(false);
    expect(readDisconnectedBinding(home, repo)).toBeUndefined();
    expect(existsSync(disconnectedBindingsPath(home))).toBe(false);
  });

  it("--purge forgets what an earlier plain disconnect remembered", () => {
    const { home, repo, bindingPath } = boundRepo();
    retireRepoBinding({ home, bindingPath, global: false, purge: false });
    expect(readDisconnectedBinding(home, repo)).toBeDefined();

    expect(retireRepoBinding({ home, bindingPath, global: false, purge: true })).toBe(false);

    expect(readDisconnectedBinding(home, repo)).toBeUndefined();
    expect(existsSync(disconnectedBindingsPath(home))).toBe(false);
  });

  it.each([
    ["a binding without a workspace", { project: "proj_repo", schemaVersion: 1 }],
    ["a binding without a project", { workspace: "ws_local", schemaVersion: 1 }],
    ["an unparseable binding", "{not json"]
  ])("removes %s and remembers nothing", (_label, binding) => {
    const { home, repo, bindingPath } = boundRepo(binding);

    expect(retireRepoBinding({ home, bindingPath, global: false, purge: false })).toBe(true);

    expect(existsSync(bindingPath)).toBe(false);
    expect(readDisconnectedBinding(home, repo)).toBeUndefined();
  });

  it("still removes the binding when the record cannot be written", () => {
    const { home, bindingPath } = boundRepo();
    // `~/.serai` is a file, so the private write refuses.
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, ".serai"), "not a directory");

    expect(retireRepoBinding({ home, bindingPath, global: false, purge: false })).toBe(true);
    expect(existsSync(bindingPath)).toBe(false);
  });
});

describe("recordedBindingCandidates", () => {
  const projects = [
    { id: "proj_repo", workspaceId: "ws_local", slug: "repo" },
    { id: "proj_other", workspaceId: "ws_local", slug: "other" }
  ];

  function disconnected(binding = { workspace: "ws_local", project: "proj_repo", schemaVersion: 1 }) {
    const root = freshRoot();
    const home = join(root, "home");
    const repo = join(root, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, ".serai"), { recursive: true });
    const bindingPath = join(repo, ".serai", "config.json");
    writeFileSync(bindingPath, JSON.stringify(binding));
    retireRepoBinding({ home, bindingPath, global: false, purge: false });
    return { root, home, repo };
  }

  it("returns the recorded project when the workspace matches and still holds it", () => {
    const { home, repo } = disconnected();
    expect(recordedBindingCandidates({ home, repoRoot: repo, workspaceId: "ws_local", workspaceProjects: projects })).toEqual([projects[0]]);
  });

  it("finds the record from a directory inside the repository", () => {
    const { home, repo } = disconnected();
    const nested = join(repo, "apps", "cli");
    mkdirSync(nested, { recursive: true });
    expect(recordedBindingCandidates({ home, repoRoot: nested, workspaceId: "ws_local", workspaceProjects: projects })).toEqual([projects[0]]);
  });

  it("returns nothing when the caller is in another workspace, even if that workspace has the same project id", () => {
    const { home, repo } = disconnected();
    const foreign = [{ id: "proj_repo", workspaceId: "ws_other", slug: "repo" }];
    expect(recordedBindingCandidates({ home, repoRoot: repo, workspaceId: "ws_other", workspaceProjects: foreign })).toEqual([]);
  });

  it("returns nothing when the recorded project sits in a different workspace than the caller's", () => {
    const { home, repo } = disconnected();
    const leaked = [{ id: "proj_repo", workspaceId: "ws_other", slug: "repo" }];
    expect(recordedBindingCandidates({ home, repoRoot: repo, workspaceId: "ws_local", workspaceProjects: leaked })).toEqual([]);
  });

  it("returns nothing when the recorded project is gone", () => {
    const { home, repo } = disconnected();
    expect(recordedBindingCandidates({ home, repoRoot: repo, workspaceId: "ws_local", workspaceProjects: [projects[1]!] })).toEqual([]);
  });

  it("returns nothing for a repository that was never disconnected, whatever its directory is called", () => {
    const { root, home } = disconnected();
    const twin = join(root, "elsewhere", "repo");
    mkdirSync(join(twin, ".git"), { recursive: true });
    expect(recordedBindingCandidates({ home, repoRoot: twin, workspaceId: "ws_local", workspaceProjects: projects })).toEqual([]);
  });

  it.each([
    ["an empty file", ""],
    ["a JSON array", "[]"],
    ["an entry that is not an object", (key: string) => JSON.stringify({ [key]: "proj_repo" })],
    ["an entry with a blank workspace", (key: string) => JSON.stringify({ [key]: { workspace: " ", project: "proj_repo" } })],
    ["an entry with a non-string project", (key: string) => JSON.stringify({ [key]: { workspace: "ws_local", project: 7 } })]
  ])("reads %s as no record", (_label, content) => {
    const { home, repo } = disconnected();
    writeFileSync(disconnectedBindingsPath(home), typeof content === "string" ? content : content(realpathSync(repo)));
    expect(recordedBindingCandidates({ home, repoRoot: repo, workspaceId: "ws_local", workspaceProjects: projects })).toEqual([]);
  });

  it("forgetDisconnectedBinding drops only that repository's record and reports whether one existed", () => {
    const { root, home, repo } = disconnected();
    const second = join(root, "second");
    mkdirSync(join(second, ".git"), { recursive: true });
    mkdirSync(join(second, ".serai"), { recursive: true });
    writeFileSync(join(second, ".serai", "config.json"), JSON.stringify({ workspace: "ws_local", project: "proj_other", schemaVersion: 1 }));
    retireRepoBinding({ home, bindingPath: join(second, ".serai", "config.json"), global: false, purge: false });

    expect(forgetDisconnectedBinding(home, repo)).toBe(true);
    expect(forgetDisconnectedBinding(home, repo)).toBe(false);

    expect(readDisconnectedBinding(home, repo)).toBeUndefined();
    expect(readDisconnectedBinding(home, second)?.project).toBe("proj_other");
    expect(forgetDisconnectedBinding(home, second)).toBe(true);
    expect(existsSync(disconnectedBindingsPath(home))).toBe(false);
  });
});

// Review fixes A1-A5 (rev-w11-local): the record must identify the repository, not just its path.
describe("disconnect record hardening", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const T0 = Date.parse("2026-10-04T00:00:00.000Z");
  const projects = [{ id: "proj_repo", workspaceId: "ws_local", slug: "repo" }];

  function bind(repo: string, project = "proj_repo"): string {
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, ".serai"), { recursive: true });
    const bindingPath = join(repo, ".serai", "config.json");
    writeFileSync(bindingPath, JSON.stringify({ workspace: "ws_local", project, schemaVersion: 1 }));
    return bindingPath;
  }

  function disconnectedAt(nowMs: number) {
    const root = freshRoot();
    const home = join(root, "home");
    const repo = join(root, "repo");
    retireRepoBinding({ home, bindingPath: bind(repo), global: false, purge: false, now: () => nowMs });
    return { root, home, repo };
  }

  function candidates(home: string, repo: string, extra: { originSlug?: string; now?: () => number } = {}) {
    return recordedBindingCandidates({ home, repoRoot: repo, workspaceId: "ws_local", workspaceProjects: projects, now: () => T0, ...extra });
  }

  function rawRecord(home: string): Record<string, Record<string, unknown>> {
    return JSON.parse(readFileSync(disconnectedBindingsPath(home), "utf8")) as Record<string, Record<string, unknown>>;
  }

  describe("A1 repository fingerprint", () => {
    it("reuses the project for the very same repository", () => {
      const { home, repo } = disconnectedAt(T0);
      expect(candidates(home, repo)).toEqual(projects);
    });

    it("gives no candidate to a different repository created at the same path", () => {
      const { home, repo } = disconnectedAt(T0);
      rmSync(repo, { recursive: true, force: true });
      mkdirSync(join(repo, ".git"), { recursive: true });

      expect(candidates(home, repo)).toEqual([]);
    });

    it("gives no candidate when only `.git` was recreated in place", () => {
      const { home, repo } = disconnectedAt(T0);
      rmSync(join(repo, ".git"), { recursive: true, force: true });
      mkdirSync(join(repo, ".git"));

      expect(candidates(home, repo)).toEqual([]);
    });

    it("gives no candidate to a repository that has an origin, even at the same path with the same `.git`", () => {
      const { home, repo } = disconnectedAt(T0);
      expect(candidates(home, repo, { originSlug: "github-com-owner-repo" })).toEqual([]);
    });

    it("does not remember a repository that has an origin, and drops an earlier record for that path", () => {
      const root = freshRoot();
      const home = join(root, "home");
      const repo = join(root, "repo");
      mkdirSync(repo, { recursive: true });
      expect(spawnSync("git", ["init", "-q"], { cwd: repo }).status).toBe(0);
      retireRepoBinding({ home, bindingPath: bind(repo), global: false, purge: false, now: () => T0 });
      expect(readDisconnectedBinding(home, repo, () => T0)).toBeDefined();

      expect(spawnSync("git", ["remote", "add", "origin", "git@github.com:Owner/Repo.git"], { cwd: repo }).status).toBe(0);
      retireRepoBinding({ home, bindingPath: bind(repo), global: false, purge: false, now: () => T0 });

      expect(readDisconnectedBinding(home, repo, () => T0)).toBeUndefined();
      expect(existsSync(disconnectedBindingsPath(home))).toBe(false);
    });

    it.each([
      ["no fingerprint at all (a record written before the fingerprint existed)", (entry: Record<string, unknown>) => ({ workspace: entry.workspace, project: entry.project, disconnectedAt: entry.disconnectedAt })],
      ["an origin other than none", (entry: Record<string, unknown>) => ({ ...entry, origin: "github-com-owner-repo" })],
      ["a different inode", (entry: Record<string, unknown>) => ({ ...entry, git: { ...(entry.git as object), ino: "1" } })],
      ["a different device", (entry: Record<string, unknown>) => ({ ...entry, git: { ...(entry.git as object), dev: "1" } })],
      ["a different birth time", (entry: Record<string, unknown>) => ({ ...entry, git: { ...(entry.git as object), birthtimeNs: "1" } })],
      ["numeric instead of string fingerprint fields", (entry: Record<string, unknown>) => ({ ...entry, git: { dev: 1, ino: 2, birthtimeNs: 3 } })]
    ])("gives no candidate for a record with %s", (_label, rewrite) => {
      const { home, repo } = disconnectedAt(T0);
      const record = rawRecord(home);
      const key = realpathSync(repo);
      writeFileSync(disconnectedBindingsPath(home), JSON.stringify({ [key]: rewrite(record[key]!) }));

      expect(candidates(home, repo)).toEqual([]);
    });

    it("gives no candidate when the path no longer holds a repository", () => {
      const { home, repo } = disconnectedAt(T0);
      rmSync(join(repo, ".git"), { recursive: true, force: true });
      expect(candidates(home, repo)).toEqual([]);
    });
  });

  describe("A2 bounded record", () => {
    it("expires a record after 90 days and keeps it until then", () => {
      const { home, repo } = disconnectedAt(T0);

      expect(candidates(home, repo, { now: () => T0 + 89 * DAY })).toEqual(projects);
      expect(candidates(home, repo, { now: () => T0 + 90 * DAY + 1 })).toEqual([]);
      expect(readDisconnectedBinding(home, repo, () => T0 + 90 * DAY + 1)).toBeUndefined();
    });

    it("treats a record with an unreadable or future timestamp as expired", () => {
      const { home, repo } = disconnectedAt(T0);
      const record = rawRecord(home);
      const key = realpathSync(repo);

      writeFileSync(disconnectedBindingsPath(home), JSON.stringify({ [key]: { ...record[key], disconnectedAt: "not a date" } }));
      expect(candidates(home, repo)).toEqual([]);
      writeFileSync(disconnectedBindingsPath(home), JSON.stringify({ [key]: { ...record[key], disconnectedAt: new Date(T0 + DAY).toISOString() } }));
      expect(candidates(home, repo)).toEqual([]);
    });

    it("drops expired entries on the next write", () => {
      const { root, home, repo } = disconnectedAt(T0);
      const later = join(root, "later");

      retireRepoBinding({ home, bindingPath: bind(later, "proj_later"), global: false, purge: false, now: () => T0 + 91 * DAY });

      expect(Object.keys(rawRecord(home))).toEqual([realpathSync(later)]);
      expect(readDisconnectedBinding(home, repo, () => T0 + 91 * DAY)).toBeUndefined();
    });

    it("keeps only the 50 newest entries", () => {
      const root = freshRoot();
      const home = join(root, "home");
      const repos = Array.from({ length: 53 }, (_unused, index) => join(root, `repo-${String(index).padStart(2, "0")}`));
      repos.forEach((repo, index) => {
        retireRepoBinding({ home, bindingPath: bind(repo, `proj_${index}`), global: false, purge: false, now: () => T0 + index * 1000 });
      });

      const kept = Object.keys(rawRecord(home)).sort();
      expect(kept).toHaveLength(50);
      expect(kept).toEqual(repos.slice(3).map((repo) => realpathSync(repo)).sort());
    });

    it("drops entries whose repository directory no longer exists on the next write, and keeps the rest", () => {
      const { root, home, repo } = disconnectedAt(T0);
      const deleted = join(root, "deleted");
      const moved = join(root, "moved");
      const kept = join(root, "kept");
      for (const [path, project] of [[deleted, "proj_deleted"], [moved, "proj_moved"], [kept, "proj_kept"]] as const) {
        retireRepoBinding({ home, bindingPath: bind(path, project), global: false, purge: false, now: () => T0 });
      }
      const keys = { repo: realpathSync(repo), deleted: realpathSync(deleted), moved: realpathSync(moved), kept: realpathSync(kept) };
      expect(Object.keys(rawRecord(home)).sort()).toEqual(Object.values(keys).sort());

      rmSync(deleted, { recursive: true, force: true });
      renameSync(moved, join(root, "moved-elsewhere"));
      // Nothing is rewritten by a read: the stale entries are still on disk, and select nothing.
      expect(Object.keys(rawRecord(home)).sort()).toEqual(Object.values(keys).sort());
      expect(candidates(home, deleted)).toEqual([]);

      const later = join(root, "later");
      retireRepoBinding({ home, bindingPath: bind(later, "proj_later"), global: false, purge: false, now: () => T0 + 1000 });

      expect(Object.keys(rawRecord(home)).sort()).toEqual([keys.repo, keys.kept, realpathSync(later)].sort());
      // The surviving records are untouched and still select their projects.
      expect(candidates(home, repo)).toEqual(projects);
      expect(readDisconnectedBinding(home, kept, () => T0 + 1000)?.project).toBe("proj_kept");
    });

    it("keeps a record whose directory still exists even after its `.git` is gone or it became a file", () => {
      // Only a missing path is pruned. Whether a path still holds the recorded repository is the
      // fingerprint's question, asked at reconnect; pruning must not guess at it.
      const { root, home, repo } = disconnectedAt(T0);
      const emptied = join(root, "emptied");
      retireRepoBinding({ home, bindingPath: bind(emptied, "proj_emptied"), global: false, purge: false, now: () => T0 });
      const emptiedKey = realpathSync(emptied);
      rmSync(join(emptied, ".git"), { recursive: true, force: true });

      retireRepoBinding({ home, bindingPath: bind(join(root, "later"), "proj_later"), global: false, purge: false, now: () => T0 });

      expect(Object.keys(rawRecord(home))).toContain(emptiedKey);
      expect(Object.keys(rawRecord(home))).toContain(realpathSync(repo));
    });

    it("removes the record file when the only entries left are for directories that are gone", () => {
      const { root, home, repo } = disconnectedAt(T0);
      const other = join(root, "other");
      retireRepoBinding({ home, bindingPath: bind(other, "proj_other"), global: false, purge: false, now: () => T0 });
      rmSync(other, { recursive: true, force: true });

      // Forgetting this repository is a write; the entry for the deleted directory goes with it.
      expect(forgetDisconnectedBinding(home, repo, () => T0)).toBe(true);
      expect(existsSync(disconnectedBindingsPath(home))).toBe(false);
    });

    it("counts the 50-entry cap after pruning, so a missing directory never crowds out a live record", () => {
      const root = freshRoot();
      const home = join(root, "home");
      const repos = Array.from({ length: 51 }, (_unused, index) => join(root, `repo-${String(index).padStart(2, "0")}`));
      // 50 records, oldest first; then the 10 newest directories disappear.
      repos.slice(0, 50).forEach((repo, index) => {
        retireRepoBinding({ home, bindingPath: bind(repo, `proj_${index}`), global: false, purge: false, now: () => T0 + index * 1000 });
      });
      const liveKeys = repos.slice(0, 40).map((repo) => realpathSync(repo));
      for (const repo of repos.slice(40, 50)) rmSync(repo, { recursive: true, force: true });

      retireRepoBinding({ home, bindingPath: bind(repos[50]!, "proj_50"), global: false, purge: false, now: () => T0 + 50 * 1000 });

      // Without pruning, the cap would have evicted the oldest live record to keep ten dead ones.
      expect(Object.keys(rawRecord(home)).sort()).toEqual([...liveKeys, realpathSync(repos[50]!)].sort());
    });

    it("an unnarrowed --purge forgets this repository's record and leaves every other live repository's record", () => {
      const { root, home, repo } = disconnectedAt(T0);
      const other = join(root, "other");
      const third = join(root, "third");
      const gone = join(root, "gone");
      retireRepoBinding({ home, bindingPath: bind(other, "proj_other"), global: false, purge: false, now: () => T0 });
      retireRepoBinding({ home, bindingPath: bind(third, "proj_third"), global: false, purge: false, now: () => T0 });
      retireRepoBinding({ home, bindingPath: bind(gone, "proj_gone"), global: false, purge: false, now: () => T0 });
      rmSync(gone, { recursive: true, force: true });

      retireRepoBinding({ home, bindingPath: join(repo, ".serai", "config.json"), global: false, purge: true, now: () => T0 });

      expect(Object.keys(rawRecord(home)).sort()).toEqual([realpathSync(other), realpathSync(third)].sort());
      expect(readDisconnectedBinding(home, other, () => T0)?.project).toBe("proj_other");
      expect(readDisconnectedBinding(home, third, () => T0)?.project).toBe("proj_third");
    });

    it("a --purge in a repository that has no record rewrites nothing, stale entries included", () => {
      const { root, home } = disconnectedAt(T0);
      const gone = join(root, "gone");
      retireRepoBinding({ home, bindingPath: bind(gone, "proj_gone"), global: false, purge: false, now: () => T0 });
      rmSync(gone, { recursive: true, force: true });
      const before = readFileSync(disconnectedBindingsPath(home), "utf8");
      const unrecorded = join(root, "unrecorded");

      retireRepoBinding({ home, bindingPath: bind(unrecorded, "proj_unrecorded"), global: false, purge: true, now: () => T0 });

      expect(readFileSync(disconnectedBindingsPath(home), "utf8")).toBe(before);
    });

    it("--purge still forgets only this repository's record", () => {
      const { root, home, repo } = disconnectedAt(T0);
      const other = join(root, "other");
      retireRepoBinding({ home, bindingPath: bind(other, "proj_other"), global: false, purge: false, now: () => T0 });

      retireRepoBinding({ home, bindingPath: join(repo, ".serai", "config.json"), global: false, purge: true, now: () => T0 });

      expect(Object.keys(rawRecord(home))).toEqual([realpathSync(other)]);
    });
  });

  describe("A3 a lost or refused write only costs the convenience", () => {
    it("a record overwritten by a concurrent disconnect in another repository yields no candidate and no error", () => {
      const first = disconnectedAt(T0);
      const second = join(first.root, "second");
      // The loser of an unlocked read-modify-write: the other writer's map, without this repository.
      retireRepoBinding({ home: first.home, bindingPath: bind(second, "proj_second"), global: false, purge: false, now: () => T0 });
      const theirs = rawRecord(first.home);
      delete theirs[realpathSync(first.repo)];
      writeFileSync(disconnectedBindingsPath(first.home), JSON.stringify(theirs));

      expect(candidates(first.home, first.repo)).toEqual([]);
      expect(readDisconnectedBinding(first.home, second, () => T0)?.project).toBe("proj_second");
    });

    it("refuses to write through a symlinked record file, still removes the binding, and leaves the target alone", () => {
      const root = freshRoot();
      const home = join(root, "home");
      const repo = join(root, "repo");
      mkdirSync(join(home, ".serai"), { recursive: true, mode: 0o700 });
      const target = join(root, "elsewhere.json");
      writeFileSync(target, "{}");
      symlinkSync(target, disconnectedBindingsPath(home));
      const bindingPath = bind(repo);

      expect(retireRepoBinding({ home, bindingPath, global: false, purge: false, now: () => T0 })).toBe(true);

      expect(existsSync(bindingPath)).toBe(false);
      expect(readFileSync(target, "utf8")).toBe("{}");
      expect(lstatSync(disconnectedBindingsPath(home)).isSymbolicLink()).toBe(true);
    });
  });

  describe("A4 hostile keys", () => {
    it.each([
      ["__proto__"],
      ["constructor"],
      ["prototype"],
      ["relative/path"],
      [""]
    ])("ignores an entry keyed %j and drops it on the next write", (hostile) => {
      const { root, home, repo } = disconnectedAt(T0);
      const key = realpathSync(repo);
      const entry = rawRecord(home)[key]!;
      // Written as text so `__proto__` is an own key of the parsed object, as a hand edit would be.
      writeFileSync(disconnectedBindingsPath(home), `{${JSON.stringify(hostile)}:${JSON.stringify(entry)},${JSON.stringify(key)}:${JSON.stringify(entry)}}`);

      expect(candidates(home, repo)).toEqual(projects);
      expect(({} as Record<string, unknown>).workspace).toBeUndefined();

      const other = join(root, "other");
      retireRepoBinding({ home, bindingPath: bind(other, "proj_other"), global: false, purge: false, now: () => T0 });
      const text = readFileSync(disconnectedBindingsPath(home), "utf8");
      const rewritten = JSON.parse(text) as Record<string, unknown>;
      expect(Object.keys(rewritten).sort()).toEqual([key, realpathSync(other)].sort());
      if (hostile) expect(text).not.toContain(JSON.stringify(hostile) + ":");
    });
  });

  describe("A5 linked worktree", () => {
    // Fixture Git sees no inherited GIT_* (a pre-push hook run from a linked worktree exports
    // GIT_DIR, and a fixture `git init` under it would re-initialise that repository) and runs in
    // temp directories outside any checkout.
    function fixtureGit(args: string[], cwd: string): string {
      const env = { ...process.env };
      for (const key of Object.keys(env)) {
        if (/^GIT_/i.test(key)) delete env[key];
      }
      const result = spawnSync("git", args, { cwd, env: { ...env, LC_ALL: "C" }, encoding: "utf8" });
      expect(result.status, `git ${args[0]} failed: ${result.stderr}`).toBe(0);
      return result.stdout.trim();
    }

    /** Write a binding into a checkout whose `.git` is a pointer file (the shared `bind` creates a `.git` directory). */
    function bindCheckout(checkout: string, project = "proj_repo"): string {
      mkdirSync(join(checkout, ".serai"), { recursive: true });
      const bindingPath = join(checkout, ".serai", "config.json");
      writeFileSync(bindingPath, JSON.stringify({ workspace: "ws_local", project, schemaVersion: 1 }));
      return bindingPath;
    }

    /** A real repository with one commit and no origin, under `root/<name>`. */
    function realRepo(root: string, name: string): string {
      const repo = join(root, name);
      mkdirSync(repo, { recursive: true });
      fixtureGit(["init", "-q", "-b", "main"], repo);
      fixtureGit(["config", "user.email", "test@serai.test"], repo);
      fixtureGit(["config", "user.name", "serai test"], repo);
      writeFileSync(join(repo, "README.md"), `# ${name}\n`);
      fixtureGit(["add", "-A"], repo);
      fixtureGit(["commit", "-q", "-m", "seed"], repo);
      return repo;
    }

    /** `git worktree add`: a real linked worktree of `repo` at `root/<name>`. */
    function addWorktree(repo: string, root: string, name: string): string {
      const worktree = join(root, name);
      fixtureGit(["worktree", "add", "-q", "-b", `branch-${name}`, worktree], repo);
      expect(lstatSync(join(worktree, ".git")).isFile()).toBe(true);
      return worktree;
    }

    /** A real repository with a linked worktree, whose PRIMARY checkout was disconnected. */
    function disconnectedPrimaryWithWorktree() {
      const root = realpathSync(freshRoot());
      const home = join(root, "home");
      const repo = realRepo(root, "repo");
      const worktree = addWorktree(repo, root, "linked");
      retireRepoBinding({ home, bindingPath: bind(repo), global: false, purge: false, now: () => T0 });
      return { root, home, repo, worktree };
    }

    it("an unverified `.git` pointer file gets no candidate, and the primary checkout still finds its record", () => {
      const { root, home, repo } = disconnectedAt(T0);
      const worktree = join(root, "worktree");
      mkdirSync(worktree, { recursive: true });
      mkdirSync(join(repo, ".git", "worktrees", "worktree"), { recursive: true });
      writeFileSync(join(worktree, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "worktree")}\n`);

      expect(candidates(home, worktree)).toEqual([]);
      // The primary checkout itself still finds its record.
      expect(candidates(home, repo)).toEqual(projects);
    });

    it("a linked worktree reconnects to the project its primary checkout was disconnected from", () => {
      const { home, repo, worktree } = disconnectedPrimaryWithWorktree();

      expect(candidates(home, worktree)).toEqual(projects);
      // From a directory inside the worktree too, and the primary checkout is unaffected.
      mkdirSync(join(worktree, "packages", "inner"), { recursive: true });
      expect(candidates(home, join(worktree, "packages", "inner"))).toEqual(projects);
      expect(candidates(home, repo)).toEqual(projects);
      // One repository, one record: it is the primary checkout's, under the primary checkout's path.
      expect(Object.keys(rawRecord(home))).toEqual([repo]);
      expect(readDisconnectedBinding(home, worktree, () => T0)).toEqual(readDisconnectedBinding(home, repo, () => T0));
    });

    it("a second linked worktree of the same repository matches the same record", () => {
      const { root, home, repo, worktree } = disconnectedPrimaryWithWorktree();
      const second = addWorktree(repo, root, "second");

      expect(candidates(home, second)).toEqual(projects);
      expect(candidates(home, worktree)).toEqual(projects);
    });

    it("a disconnect from a linked worktree is found again from the primary checkout and from the worktree", () => {
      const root = realpathSync(freshRoot());
      const home = join(root, "home");
      const repo = realRepo(root, "repo");
      const worktree = addWorktree(repo, root, "linked");

      expect(retireRepoBinding({ home, bindingPath: bindCheckout(worktree), global: false, purge: false, now: () => T0 })).toBe(true);

      expect(Object.keys(rawRecord(home))).toEqual([repo]);
      expect(candidates(home, repo)).toEqual(projects);
      expect(candidates(home, worktree)).toEqual(projects);
      // The fingerprint is the primary checkout's `.git` directory, not the worktree's pointer file.
      const primaryGit = lstatSync(join(repo, ".git"), { bigint: true });
      expect(rawRecord(home)[repo]!.git).toEqual({
        dev: String(primaryGit.dev), ino: String(primaryGit.ino), birthtimeNs: String(primaryGit.birthtimeNs)
      });
    });

    it("the record follows the same rules from a worktree: workspace, origin, expiry and forgetting", () => {
      const { home, repo, worktree } = disconnectedPrimaryWithWorktree();

      expect(recordedBindingCandidates({ home, repoRoot: worktree, workspaceId: "ws_other", workspaceProjects: [{ id: "proj_repo", workspaceId: "ws_other" }], now: () => T0 })).toEqual([]);
      expect(candidates(home, worktree, { originSlug: "github-com-owner-repo" })).toEqual([]);
      expect(candidates(home, worktree, { now: () => T0 + 90 * DAY + 1 })).toEqual([]);

      // Forgetting from the worktree forgets the repository's one record.
      expect(forgetDisconnectedBinding(home, worktree, () => T0)).toBe(true);
      expect(candidates(home, repo)).toEqual([]);
      expect(candidates(home, worktree)).toEqual([]);
      expect(existsSync(disconnectedBindingsPath(home))).toBe(false);
    });

    it("a worktree of a repository that gained an origin is not remembered, and its earlier record is dropped", () => {
      const { home, repo, worktree } = disconnectedPrimaryWithWorktree();
      fixtureGit(["remote", "add", "origin", "git@github.com:Owner/Repo.git"], repo);

      retireRepoBinding({ home, bindingPath: bindCheckout(worktree), global: false, purge: false, now: () => T0 });

      expect(readDisconnectedBinding(home, repo, () => T0)).toBeUndefined();
      expect(existsSync(disconnectedBindingsPath(home))).toBe(false);
    });

    it("gives no candidate to a linked worktree of a different repository", () => {
      const { root, home, repo } = disconnectedPrimaryWithWorktree();
      const foreign = realRepo(root, "foreign");
      const foreignWorktree = addWorktree(foreign, root, "foreign-linked");

      expect(candidates(home, foreignWorktree)).toEqual([]);
      expect(candidates(home, foreign)).toEqual([]);
      // Nor does the foreign repository's own disconnect touch or borrow the first record.
      retireRepoBinding({ home, bindingPath: bindCheckout(foreignWorktree, "proj_foreign"), global: false, purge: false, now: () => T0 });
      expect(Object.keys(rawRecord(home)).sort()).toEqual([repo, foreign].sort());
      expect(readDisconnectedBinding(home, foreignWorktree, () => T0)?.project).toBe("proj_foreign");
      expect(readDisconnectedBinding(home, repo, () => T0)?.project).toBe("proj_repo");
    });

    it.each<[string, (ctx: { root: string; repo: string; worktree: string; dir: string }) => void]>([
      ["names the real administrative directory of another worktree", ({ repo, dir }) => {
        // The primary repository's back-pointer names the true worktree, not this directory.
        writeFileSync(join(dir, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "linked")}\n`);
      }],
      ["names a copy of the administrative directory kept outside the repository", ({ root, repo, dir }) => {
        const admin = join(root, "forged-admin", "worktrees", "forged");
        mkdirSync(admin, { recursive: true });
        writeFileSync(join(admin, "commondir"), `${join(repo, ".git")}\n`);
        writeFileSync(join(admin, "gitdir"), `${join(dir, ".git")}\n`);
        writeFileSync(join(admin, "HEAD"), "ref: refs/heads/main\n");
        writeFileSync(join(dir, ".git"), `gitdir: ${admin}\n`);
      }],
      ["names the primary `.git` directory itself", ({ repo, dir }) => {
        writeFileSync(join(dir, ".git"), `gitdir: ${join(repo, ".git")}\n`);
      }],
      ["is a symlink to the real worktree's pointer file", ({ worktree, dir }) => {
        symlinkSync(join(worktree, ".git"), join(dir, ".git"));
      }],
      ["is a copy of the real worktree's pointer file", ({ worktree, dir }) => {
        writeFileSync(join(dir, ".git"), readFileSync(join(worktree, ".git")));
      }],
      ["is larger than any pointer Git writes", ({ repo, dir }) => {
        writeFileSync(join(dir, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "linked")}\n${"#".repeat(8192)}\n`);
      }]
    ])("gives no candidate to an unrelated directory whose `.git` file %s", (_label, forge) => {
      const { root, home, repo, worktree } = disconnectedPrimaryWithWorktree();
      const dir = join(root, "unrelated");
      mkdirSync(dir, { recursive: true });

      forge({ root, repo, worktree, dir });

      expect(candidates(home, dir)).toEqual([]);
      expect(readDisconnectedBinding(home, dir, () => T0)).toBeUndefined();
      // The real worktree and the primary checkout are unaffected by the forgery next to them.
      expect(candidates(home, worktree)).toEqual(projects);
      expect(candidates(home, repo)).toEqual(projects);
    });

    it("gives no candidate once the worktree is moved by hand, until Git's own link is repaired", () => {
      const { root, home, repo, worktree } = disconnectedPrimaryWithWorktree();
      const moved = join(root, "moved-by-hand");
      renameSync(worktree, moved);

      // The repository still points at the old path: nothing vouches for the new one.
      expect(candidates(home, moved)).toEqual([]);

      fixtureGit(["worktree", "repair", moved], repo);
      expect(candidates(home, moved)).toEqual(projects);
    });

    it("gives no candidate once the primary repository was deleted and recreated at the same path", () => {
      const { root, home, repo, worktree } = disconnectedPrimaryWithWorktree();
      rmSync(repo, { recursive: true, force: true });
      realRepo(root, "repo");

      // The old worktree's administrative directory went with the old repository.
      expect(candidates(home, worktree)).toEqual([]);
      // And a worktree of the new repository at that path does not inherit the old record either.
      const fresh = addWorktree(repo, root, "fresh");
      expect(candidates(home, fresh)).toEqual([]);
    });

    it("accepts relative pointer paths, as Git writes them with relative worktree links", () => {
      const { home, repo, worktree } = disconnectedPrimaryWithWorktree();
      const admin = join(repo, ".git", "worktrees", "linked");
      writeFileSync(join(worktree, ".git"), `gitdir: ${relative(worktree, admin)}\n`);
      writeFileSync(join(admin, "gitdir"), `${relative(admin, join(worktree, ".git"))}\n`);
      // Git itself still accepts the rewritten link.
      expect(fixtureGit(["rev-parse", "--is-inside-work-tree"], worktree)).toBe("true");

      expect(candidates(home, worktree)).toEqual(projects);
    });

    it("finds the record through a symlinked path to the worktree", () => {
      const { root, home, worktree } = disconnectedPrimaryWithWorktree();
      const link = join(root, "link-to-worktree");
      symlinkSync(worktree, link);

      expect(candidates(home, link)).toEqual(projects);
    });

    it("a submodule-style pointer (no commondir) stays its own repository", () => {
      const { root, home, repo } = disconnectedPrimaryWithWorktree();
      const submodule = join(root, "submodule");
      const modules = join(repo, ".git", "modules", "submodule");
      mkdirSync(submodule, { recursive: true });
      mkdirSync(modules, { recursive: true });
      writeFileSync(join(modules, "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(join(submodule, ".git"), `gitdir: ${modules}\n`);

      expect(candidates(home, submodule)).toEqual([]);
      // Its own disconnect is recorded under its own path, with its own pointer file's identity.
      retireRepoBinding({ home, bindingPath: bindCheckout(submodule, "proj_sub"), global: false, purge: false, now: () => T0 });
      expect(Object.keys(rawRecord(home)).sort()).toEqual([repo, submodule].sort());
      const pointer = lstatSync(join(submodule, ".git"), { bigint: true });
      expect(rawRecord(home)[submodule]!.git).toMatchObject({ ino: String(pointer.ino) });
    });
  });
});
