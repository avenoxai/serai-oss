import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, InMemoryHubStore, VAULT_EXPORT_FRONTMATTER_KEY, splitObsidianFrontmatter } from "@serai/core";
import { exportVaultDocuments, vaultExportMetadataFor } from "../src/vault-export.js";
import { connectVaultSource, syncVaultSource, vaultStatus } from "../src/vault-sync.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
// Fixture git must see no inherited GIT_* at all. A hook exports more than GIT_DIR (GIT_INDEX_FILE,
// GIT_OBJECT_DIRECTORY, GIT_PREFIX, ...), and each one redirects a fixture command at the developer's
// repository. Same rule as the governed push handler's child environment.
function gitEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key)) delete env[key];
  }
  env.LC_ALL = "C";
  return env;
}

const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, env: gitEnvironment(), stdio: "pipe" }).toString();

function findCheckoutRoot(cwd: string, runGit = git): string | undefined {
  try {
    return runGit(["rev-parse", "--show-toplevel"], cwd).trim();
  } catch (error) {
    const diagnostic = error && typeof error === "object" && "stderr" in error
      ? String((error as { stderr?: unknown }).stderr)
      : "";
    const exitCode = error && typeof error === "object" && "status" in error
      ? (error as { status?: unknown }).status
      : undefined;
    if (exitCode === 128 && /not a git repository/i.test(diagnostic)) return undefined;
    throw error;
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
      observed = git(["config", "--local", "--get", "core.bare"], checkoutRoot).trim();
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

describe("vaultExportMetadataFor", () => {
  const dummySource = (metadata?: Record<string, unknown>): Parameters<typeof vaultExportMetadataFor>[0] => ({
    id: "src_123",
    type: "obsidian-vault",
    workspaceId: "ws_demo",
    scope: "project",
    projectId: "proj_serai",
    name: "Metadata fixture vault",
    rootUri: "file:///fixture/vault",
    includeGlobs: ["**/*.md"],
    excludeGlobs: [],
    indexStrategy: "manual",
    enabled: true,
    metadata
  });

  it("returns undefined for missing, non-object, array, or invalid metadata", () => {
    expect(vaultExportMetadataFor(dummySource(undefined))).toBeUndefined();
    expect(vaultExportMetadataFor(dummySource({}))).toBeUndefined();
    expect(vaultExportMetadataFor(dummySource({ vaultExport: null }))).toBeUndefined();
    expect(vaultExportMetadataFor(dummySource({ vaultExport: "invalid" }))).toBeUndefined();
    expect(vaultExportMetadataFor(dummySource({ vaultExport: 123 }))).toBeUndefined();
    expect(vaultExportMetadataFor(dummySource({ vaultExport: true }))).toBeUndefined();
    expect(vaultExportMetadataFor(dummySource({ vaultExport: ["serai"] }))).toBeUndefined();
  });

  it("returns undefined when namespace is missing, non-string, or empty/whitespace", () => {
    expect(vaultExportMetadataFor(dummySource({ vaultExport: {} }))).toBeUndefined();
    expect(vaultExportMetadataFor(dummySource({ vaultExport: { namespace: 123 } }))).toBeUndefined();
    expect(vaultExportMetadataFor(dummySource({ vaultExport: { namespace: "" } }))).toBeUndefined();
    expect(vaultExportMetadataFor(dummySource({ vaultExport: { namespace: "   " } }))).toBeUndefined();
  });

  it("parses valid vault export metadata and normalizes namespace and profile", () => {
    expect(vaultExportMetadataFor(dummySource({ vaultExport: { namespace: " serai " } }))).toEqual({
      schemaVersion: 1,
      namespace: "serai",
      profile: undefined
    });

    expect(vaultExportMetadataFor(dummySource({ vaultExport: { namespace: "serai", profile: "okf" } }))).toEqual({
      schemaVersion: 1,
      namespace: "serai",
      profile: "okf"
    });

    expect(vaultExportMetadataFor(dummySource({ vaultExport: { namespace: "serai", profile: "obsidian" } }))).toEqual({
      schemaVersion: 1,
      namespace: "serai",
      profile: "obsidian"
    });

    expect(vaultExportMetadataFor(dummySource({ vaultExport: { namespace: "serai", profile: "unknown-profile" } }))).toEqual({
      schemaVersion: 1,
      namespace: "serai",
      profile: undefined
    });
  });

  it("preserves optional fields like manifest, manifestHash, and export timestamps", () => {
    const manifest = { files: { "a.md": { contentHash: "hash123" } } };
    const result = vaultExportMetadataFor(dummySource({
      vaultExport: {
        schemaVersion: 1,
        namespace: " my-vault ",
        profile: "obsidian",
        manifest,
        manifestHash: "abc",
        lastExportedAt: "2026-03-30T10:00:00Z",
        lastExportCommitSha: "def123"
      }
    }));

    expect(result).toEqual({
      schemaVersion: 1,
      namespace: "my-vault",
      profile: "obsidian",
      manifest,
      manifestHash: "abc",
      lastExportedAt: "2026-03-30T10:00:00Z",
      lastExportCommitSha: "def123"
    });
  });
});

describe("ambient checkout guard", () => {
  // A temp root that itself sits inside some checkout (a lane may point TMPDIR at one) cannot stand
  // in for "outside a checkout".
  it.skipIf(findCheckoutRoot(tmpdir()) !== undefined)("finds no checkout root in a directory outside any checkout", () => {
    const outside = mkdtempSync(join(tmpdir(), "serai-vault-export-no-checkout-"));
    try {
      expect(findCheckoutRoot(outside)).toBeUndefined();
      expect(findCheckoutRoot(join(outside, "absent"), () => {
        throw Object.assign(new Error("not here"), { status: 128, stderr: Buffer.from("fatal: not a git repository (or any of the parent directories): .git\n") });
      })).toBeUndefined();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("does not disguise an unexpected checkout lookup failure as no checkout", () => {
    const failures = [
      Object.assign(new Error("git could not start"), { stderr: Buffer.from("fatal: transport failure\n") }),
      Object.assign(new Error("wrong exit"), { status: 1, stderr: Buffer.from("fatal: not a git repository\n") })
    ];
    expect(() => findCheckoutRoot(process.cwd(), () => { throw failures[0]; })).toThrow(/^git could not start$/);
    expect(() => findCheckoutRoot(process.cwd(), () => { throw failures[1]; })).toThrow(/^wrong exit$/);
    // Exit 128 is git's status for every fatal error, so the status alone does not mean "no checkout".
    const refused = Object.assign(new Error("refused"), { status: 128, stderr: Buffer.from("fatal: detected dubious ownership in repository\n") });
    expect(() => findCheckoutRoot(process.cwd(), () => { throw refused; })).toThrow(/^refused$/);
  });

  it("waits for a concurrently disturbed checkout to become non-bare", async () => {
    const checkout = mkdtempSync(join(tmpdir(), "serai-vault-export-guard-race-"));
    try {
      git(["init", "-q"], checkout);
      git(["config", "core.bare", "true"], checkout);
      const restore = setTimeout(() => git(["config", "core.bare", "false"], checkout), 10);
      try {
        await expect(expectCheckoutRemainsNonBare(checkout, { maxWaitMs: 5_000, pollMs: 5 })).resolves.toBeUndefined();
      } finally {
        clearTimeout(restore);
        git(["config", "core.bare", "false"], checkout);
      }
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  });

  it("fails with bounded static text when core.bare remains true", async () => {
    const checkout = mkdtempSync(join(tmpdir(), "serai-vault-export-guard-bare-"));
    try {
      git(["init", "-q"], checkout);
      git(["config", "core.bare", "true"], checkout);
      await expect(expectCheckoutRemainsNonBare(checkout, { maxWaitMs: 20, pollMs: 5 }))
        .rejects.toThrow(/^checkout core\.bare did not settle to false within 20ms/);
    } finally {
      git(["config", "core.bare", "false"], checkout);
      rmSync(checkout, { recursive: true, force: true });
    }
  });
});

// Issue #330: export needs the vault's location the same way sync does, for the same reason.
describe("vault export without a known location", () => {
  it("explains a missing git checkout and the flag that creates it", () => {
    const homeDir = mkdtempSync(join(tmpdir(), "serai-vault-export-location-home-"));
    try {
      const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
      const store = new InMemoryHubStore(createDemoDataset());
      const connected = connectVaultSource({ ...scope, store, repoUrl: "https://example.com/team/vault.git", homeDir });

      expect(connected.cacheDir).toEqual(expect.any(String));
      const refusal = () => exportVaultDocuments({ ...scope, store, contextSourceId: connected.source.id, homeDir });
      expect(refusal).toThrow(`Vault ${connected.source.id} has no local checkout on this machine.`);
      expect(refusal).not.toThrow(homeDir);
      expect(refusal).not.toThrow(connected.cacheDir!);
      expect(refusal).toThrow(/does not store the repo URL itself/);
      expect(refusal).toThrow("run vault export again with --repoUrl <the URL or path you connected> added");
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("explains that a folder vault needs its path on every export", () => {
    const homeDir = mkdtempSync(join(tmpdir(), "serai-vault-export-location-home-"));
    const vaultRoot = mkdtempSync(join(tmpdir(), "serai-vault-export-location-folder-"));
    try {
      writeFileSync(join(vaultRoot, "Alpha.md"), "# Alpha\n");
      const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
      const store = new InMemoryHubStore(createDemoDataset());
      const connected = connectVaultSource({ ...scope, store, repoUrl: vaultRoot, homeDir });

      const refusal = () => exportVaultDocuments({ ...scope, store, contextSourceId: connected.source.id, homeDir });
      expect(refusal).toThrow(/does not store the folder path itself/);
      expect(refusal).toThrow("run vault export again with --vaultRoot <the folder you connected> added");
      expect(refusal).not.toThrow(vaultRoot);
      expect(refusal).not.toThrow(homeDir);
    } finally {
      rmSync(vaultRoot, { recursive: true, force: true });
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});

describe("hub vault export (end to end against a bare origin)", () => {
  let bare: string;
  let seed: string;
  let homeDir: string;

  beforeEach(() => {
    bare = mkdtempSync(join(tmpdir(), "serai-vault-export-bare-"));
    seed = mkdtempSync(join(tmpdir(), "serai-vault-export-seed-"));
    homeDir = mkdtempSync(join(tmpdir(), "serai-vault-export-home-"));
    expectOutsideRepository(bare);
    expectOutsideRepository(seed);
    expectOutsideRepository(homeDir);
    git(["init", "-q", "--bare", "-b", "main"], bare);
    git(["clone", "-q", bare, "vault"], seed);
    const vault = join(seed, "vault");
    git(["config", "user.email", "t@t.test"], vault);
    git(["config", "user.name", "serai test"], vault);
    writeFileSync(join(vault, "alpha.md"), "# Alpha\n\nVault-authored note.\n");
    git(["add", "-A"], vault);
    git(["commit", "-q", "-m", "seed vault"], vault);
    git(["push", "-q", "origin", "main"], vault);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of [bare, seed, homeDir]) rmSync(dir, { recursive: true, force: true });
  });

  it("isolates fixture git commands from inherited repository environment", () => {
    const sentinel = mkdtempSync(join(tmpdir(), "serai-vault-export-sentinel-"));
    const fixture = mkdtempSync(join(tmpdir(), "serai-vault-export-isolated-"));
    try {
      git(["init", "-q"], sentinel);
      vi.stubEnv("GIT_DIR", join(sentinel, ".git"));
      vi.stubEnv("GIT_WORK_TREE", sentinel);

      git(["init", "-q", "--bare", "-b", "main"], fixture);

      expect(git(["config", "--local", "--get", "core.bare"], sentinel).trim()).toBe("false");
      expect(git(["config", "--local", "--get", "core.bare"], fixture).trim()).toBe("true");
    } finally {
      rmSync(sentinel, { recursive: true, force: true });
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("keeps a leaked GIT_DIR alone from re-initialising that repository as bare", () => {
    // The 2026-09-18 shape: a pre-push hook run from a linked worktree exports GIT_DIR and nothing else.
    const sentinel = mkdtempSync(join(tmpdir(), "serai-vault-export-sentinel-"));
    const fixture = mkdtempSync(join(tmpdir(), "serai-vault-export-isolated-"));
    try {
      git(["init", "-q"], sentinel);
      vi.stubEnv("GIT_DIR", join(sentinel, ".git"));

      git(["init", "-q", "--bare", "-b", "main"], fixture);

      vi.unstubAllEnvs();
      expect(git(["config", "--local", "--get", "core.bare"], sentinel).trim()).toBe("false");
      expect(git(["rev-parse", "--is-bare-repository"], fixture).trim()).toBe("true");
    } finally {
      rmSync(sentinel, { recursive: true, force: true });
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("keeps a leaked index, object directory and identity out of fixture commits", () => {
    // A pre-commit hook exports GIT_INDEX_FILE: inherited, a fixture `git add` stages into the developer's index.
    const leaked = mkdtempSync(join(tmpdir(), "serai-vault-export-leaked-"));
    try {
      const vault = join(seed, "vault");
      writeFileSync(join(vault, "beta.md"), "# Beta\n");
      vi.stubEnv("GIT_INDEX_FILE", join(leaked, "index"));
      vi.stubEnv("GIT_OBJECT_DIRECTORY", join(leaked, "objects"));
      vi.stubEnv("GIT_AUTHOR_NAME", "Leaked Developer");

      git(["add", "-A"], vault);
      git(["commit", "-q", "-m", "second"], vault);

      expect(readdirSync(leaked)).toEqual([]);
      expect(git(["log", "-1", "--format=%an"], vault).trim()).toBe("serai test");
      expect(git(["ls-files"], vault).trim().split("\n")).toEqual(["alpha.md", "beta.md"]);
    } finally {
      rmSync(leaked, { recursive: true, force: true });
    }
  });

  function freshClone(): string {
    const dir = mkdtempSync(join(tmpdir(), "serai-vault-export-verify-"));
    git(["clone", "-q", bare, "checkout"], dir);
    return join(dir, "checkout");
  }

  it("plan-only by default, then --apply writes/commits/pushes the namespace and records the receipt", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    connectVaultSource({ ...scope, store, repoUrl: bare, branch: "main", homeDir });
    const hubDoc = store.upsertDocument({
      ...scope,
      path: "playbooks/launch.md",
      title: "Launch Playbook",
      content: "# Launch Playbook\n\nHub-authored knowledge.\n"
    });

    const planOnly = exportVaultDocuments({ ...scope, store, repoUrl: bare, branch: "main", homeDir });
    expect(planOnly.applied).toBe(false);
    expect(planOnly.plan.writes.map((write) => write.path)).toContain("serai/playbooks/launch.md");
    expect(existsSync(join(planOnly.root, "serai", "playbooks", "launch.md"))).toBe(false);

    const applied = exportVaultDocuments({ ...scope, store, repoUrl: bare, branch: "main", homeDir, apply: true });
    expect(applied).toMatchObject({ applied: true, committed: true, pushed: true });
    expect(applied.receipt).toMatchObject({ toolName: "hub_vault_export", status: "executed" });

    // Durability proof: a brand-new clone of the origin contains the exported note with the hub
    // identity key injected, alongside the untouched vault-authored note.
    const verify = freshClone();
    const exported = readFileSync(join(verify, "serai", "playbooks", "launch.md"), "utf8");
    expect(exported).toContain(`${VAULT_EXPORT_FRONTMATTER_KEY}: ${hubDoc.document.id}`);
    expect(exported).toContain("Hub-authored knowledge.");
    expect(readFileSync(join(verify, "alpha.md"), "utf8")).toContain("Vault-authored note.");

    const status = vaultStatus({ store, workspaceId: scope.workspaceId, projectId: scope.projectId, repoUrl: bare, branch: "main" });
    expect(status.export).toMatchObject({ namespace: "serai" });
    expect(status.export!.exportedCount).toBeGreaterThan(0);
    rmSync(join(verify, ".."), { recursive: true, force: true });
  });

  it("a re-export is a no-op (no new commit) and a later sync never round-trips the namespace", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    connectVaultSource({ ...scope, store, repoUrl: bare, branch: "main", homeDir });
    store.upsertDocument({ ...scope, path: "playbooks/launch.md", title: "Launch", content: "# Launch\n\nHub note.\n" });

    const first = exportVaultDocuments({ ...scope, store, repoUrl: bare, branch: "main", homeDir, apply: true });
    expect(first.committed).toBe(true);
    const second = exportVaultDocuments({ ...scope, store, repoUrl: bare, branch: "main", homeDir, apply: true });
    expect(second.committed).toBe(false);
    expect(second.plan.writes).toEqual([]);

    // The round-trip guard: sync AFTER export must not ingest serai/** as vault documents.
    const sync = await syncVaultSource({ ...scope, store, repoUrl: bare, apply: true, homeDir, embedBudgetTokens: 0 });
    const vaultDocs = store.snapshot().documents.filter((doc) => doc.contextSourceId === sync.source.id);
    expect(vaultDocs.map((doc) => doc.path)).toEqual(["alpha.md"]);
    expect(vaultDocs.some((doc) => doc.path.startsWith("serai/"))).toBe(false);
  });

  it("vault-managed documents are never re-exported, and hand-edits inside the namespace are overwritten with a warning", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    connectVaultSource({ ...scope, store, repoUrl: bare, branch: "main", homeDir });
    // Ingest the vault first so alpha.md exists as a source-managed hub document.
    await syncVaultSource({ ...scope, store, repoUrl: bare, apply: true, homeDir, embedBudgetTokens: 0 });
    store.upsertDocument({ ...scope, path: "ops/runbook.md", title: "Runbook", content: "# Runbook\n\nSteps.\n" });

    const applied = exportVaultDocuments({ ...scope, store, repoUrl: bare, branch: "main", homeDir, apply: true });
    expect(applied.plan.writes.map((write) => write.path)).toContain("serai/ops/runbook.md");
    expect(applied.plan.writes.some((write) => write.path === "serai/alpha.md")).toBe(false);

    // Hand-edit the exported file from the operator's own vault clone and PUSH it (an uncommitted
    // local tamper would just be wiped by the cache checkout's hard reset). The next export must
    // flag the edit and restore hub truth.
    const operatorClone = mkdtempSync(join(tmpdir(), "serai-vault-export-operator-"));
    git(["clone", "-q", bare, "vault"], operatorClone);
    const operatorVault = join(operatorClone, "vault");
    git(["config", "user.email", "op@t.test"], operatorVault);
    git(["config", "user.name", "operator"], operatorVault);
    writeFileSync(join(operatorVault, "serai", "ops", "runbook.md"), "tampered by hand\n");
    git(["add", "-A"], operatorVault);
    git(["commit", "-q", "-m", "hand edit inside hub namespace"], operatorVault);
    git(["push", "-q", "origin", "main"], operatorVault);

    const healed = exportVaultDocuments({ ...scope, store, repoUrl: bare, branch: "main", homeDir, apply: true });
    expect(healed.plan.warnings.map((warning) => warning.code)).toContain("external-edit-overwritten");
    expect(readFileSync(join(healed.root, "serai", "ops", "runbook.md"), "utf8")).toContain("Steps.");
    rmSync(operatorClone, { recursive: true, force: true });
  });

  it("the export namespace is sticky: a different --exportNamespace is refused once set", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    connectVaultSource({ ...scope, store, repoUrl: bare, branch: "main", homeDir });
    store.upsertDocument({ ...scope, path: "a.md", title: "A", content: "# A\n" });
    exportVaultDocuments({ ...scope, store, repoUrl: bare, branch: "main", homeDir, apply: true });
    expect(() =>
      exportVaultDocuments({ ...scope, store, repoUrl: bare, branch: "main", homeDir, apply: true, namespace: "hub-notes" })
    ).toThrow(/sticky once set/);
  });

  it("refuses to apply from a --vaultRoot checkout sitting on a different branch than the push target", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connected = connectVaultSource({ ...scope, store, repoUrl: bare, branch: "main", homeDir });
    store.upsertDocument({ ...scope, path: "playbooks/launch.md", title: "Launch", content: "# Launch\n\nHub note.\n" });

    // Operator checkout with unrelated WIP history on another branch — pushing HEAD from here
    // to main would publish the WIP commit.
    const dir = mkdtempSync(join(tmpdir(), "serai-vault-export-wip-"));
    git(["clone", "-q", bare, "checkout"], dir);
    const root = join(dir, "checkout");
    git(["config", "user.email", "t@t.test"], root);
    git(["config", "user.name", "serai test"], root);
    git(["checkout", "-q", "-b", "wip"], root);
    writeFileSync(join(root, "wip.md"), "local WIP that must never reach main\n");
    git(["add", "-A"], root);
    git(["commit", "-q", "-m", "wip commit"], root);

    expect(() =>
      exportVaultDocuments({ ...scope, store, contextSourceId: connected.source.id, vaultRoot: root, branch: "main", homeDir, apply: true })
    ).toThrow(/refusing to apply: --vaultRoot checkout is on branch "wip" but the push target is "main"/);

    // Origin main is untouched: no WIP history, no namespace commit, and no manifest persisted.
    expect(git(["log", "--oneline", "main"], bare)).not.toContain("wip commit");
    expect(git(["log", "--oneline", "main"], bare)).not.toContain("serai: export");
    rmSync(dir, { recursive: true, force: true });
  });

  it("applies from a --vaultRoot checkout that is on the push target branch", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connected = connectVaultSource({ ...scope, store, repoUrl: bare, branch: "main", homeDir });
    store.upsertDocument({ ...scope, path: "playbooks/launch.md", title: "Launch", content: "# Launch\n\nHub note.\n" });

    const dir = mkdtempSync(join(tmpdir(), "serai-vault-export-onmain-"));
    git(["clone", "-q", bare, "checkout"], dir);
    const root = join(dir, "checkout");
    git(["config", "user.email", "t@t.test"], root);
    git(["config", "user.name", "serai test"], root);

    const applied = exportVaultDocuments({ ...scope, store, contextSourceId: connected.source.id, vaultRoot: root, branch: "main", homeDir, apply: true });
    expect(applied).toMatchObject({ applied: true, committed: true, pushed: true });
    expect(git(["log", "--oneline", "main"], bare)).toContain("serai: export");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("hub vault export in folder mode", () => {
  it("writes back to the plain folder without git commit or push", () => {
    const folder = mkdtempSync(join(tmpdir(), "serai-vault-export-folder-"));
    const homeDir = mkdtempSync(join(tmpdir(), "serai-vault-export-folder-home-"));
    try {
      writeFileSync(join(folder, "vault-authored.md"), "# Vault Authored\n");
      const store = new InMemoryHubStore(createDemoDataset());
      const connected = connectVaultSource({ ...scope, store, repoUrl: folder, homeDir });
      store.upsertDocument({
        ...scope,
        path: "playbooks/folder-export.md",
        title: "Folder Export",
        content: "# Folder Export\n\nHub-authored folder export.\n"
      });

      const applied = exportVaultDocuments({ ...scope, store, contextSourceId: connected.source.id, vaultRoot: folder, apply: true });

      expect(applied).toMatchObject({ applied: true, committed: false, pushed: false });
      expect(applied.source.metadata?.vaultExport).toMatchObject({ namespace: "serai", lastExportCommitSha: undefined });
      const exported = readFileSync(join(folder, "serai", "playbooks", "folder-export.md"), "utf8");
      expect(exported).toContain("Hub-authored folder export.");
      expect(readFileSync(join(folder, "vault-authored.md"), "utf8")).toContain("Vault Authored");
    } finally {
      rmSync(folder, { recursive: true, force: true });
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("can emit an OKF-compatible folder export with reserved files and Markdown links", () => {
    const folder = mkdtempSync(join(tmpdir(), "serai-vault-export-okf-"));
    const homeDir = mkdtempSync(join(tmpdir(), "serai-vault-export-okf-home-"));
    try {
      const store = new InMemoryHubStore(createDemoDataset());
      const connected = connectVaultSource({ ...scope, store, repoUrl: folder, homeDir });
      store.upsertDocument({ ...scope, path: "memory/alpha.md", title: "Alpha", content: "# Alpha\n\nSee [[beta|Beta]].\n" });
      store.upsertDocument({ ...scope, path: "memory/beta.md", title: "Beta", content: "# Beta\n" });

      const applied = exportVaultDocuments({ ...scope, store, contextSourceId: connected.source.id, vaultRoot: folder, exportProfile: "okf", apply: true });

      expect(applied.source.metadata?.vaultExport).toMatchObject({ namespace: "serai", profile: "okf" });
      expect(readFileSync(join(folder, "serai", "index.md"), "utf8")).toContain("[Alpha](memory/alpha.md)");
      expect(readFileSync(join(folder, "serai", "log.md"), "utf8")).toContain("memory/alpha.md");
      const alpha = readFileSync(join(folder, "serai", "memory", "alpha.md"), "utf8");
      const parsed = splitObsidianFrontmatter(alpha);
      expect(parsed.data?.type).toBe("Document");
      expect(parsed.data?.title).toBe("Alpha");
      expect(parsed.body).toContain("[Beta](beta.md)");
    } finally {
      rmSync(folder, { recursive: true, force: true });
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
