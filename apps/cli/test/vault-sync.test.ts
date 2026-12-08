import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  documentIndexJobsWithEmbeddingStatus,
  InMemoryHubStore,
  pendingDocumentEmbeddingIds,
  type EnsureDocumentEmbeddingsInput,
  type EnsureDocumentEmbeddingsResult
} from "@serai/core";
import { connectVaultSource, DEFAULT_EAGER_EMBED_BUDGET_TOKENS, detectVaultSyncMode, findVaultSource, syncVaultSource, vaultStatus } from "../src/vault-sync.js";
import { assertSafeVaultBranch, ensureVaultCheckout, gitHasCommit, gitHead } from "../src/vault-git.js";
import { handleVaultCommand } from "../src/handlers/vault.js";

describe("vault status health", () => {
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
  const now = "2026-10-03T12:00:00.000Z";
  const sourceId = "ctx_health_vault";
  let store: InMemoryHubStore;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now));
    store = new InMemoryHubStore(createDemoDataset());
    store.appendContextSource({
      id: sourceId, ...scope, scope: "project", type: "obsidian-vault",
      name: "Fixture Vault", rootUri: "obsidian://fixture-health", alias: "fixture-health",
      includeGlobs: ["**/*.md"], excludeGlobs: ["**/private/**"],
      indexStrategy: "manual", enabled: true,
      metadata: { vaultSync: { schemaVersion: 1, syncMode: "folder", manifest: {}, lastSyncedAt: now } }
    });
  });
  afterEach(() => vi.useRealTimers());

  function status(options: Partial<Parameters<typeof vaultStatus>[0]> = {}) {
    return vaultStatus({ ...scope, store, contextSourceId: sourceId, health: true, ...options });
  }

  it("keeps health opt-in and never mutates the store, including retrieval receipts", () => {
    store.upsertDocument({ ...scope, contextSourceId: sourceId, path: "notes/start.md", content: "# Start\n[[Missing]]" });
    const before = structuredClone(store.snapshot());
    expect(status({ health: false })).not.toHaveProperty("health");
    expect(status().health?.summary).toMatchObject({ total: 1, unresolvedLinks: 1 });
    expect(status().health).toEqual(status().health);
    expect(store.snapshot()).toEqual(before);
  });

  it("counts valid, missing and ambiguous targets using the shared resolver", () => {
    for (const path of ["notes/start.md", "notes/target.md", "a/same.md", "b/same.md"]) {
      store.upsertDocument({
        ...scope, contextSourceId: sourceId, path,
        content: path === "notes/start.md" ? "# Start\n[[target]]\n[[Missing]]\n[[same]]" : `# ${path}`
      });
    }
    expect(status().health?.summary).toEqual({ total: 4, unresolvedLinks: 2, stale: 0, needsReindex: 0 });
  });

  it("reports age-based staleness and reindexing without claiming the local files are fresh", () => {
    const old = store.upsertDocument({
      ...scope, contextSourceId: sourceId, path: "notes/old.md", content: "# Old",
      now: "2026-08-01T12:00:00.000Z"
    });
    store.snapshot().documents.find((document) => document.id === old.document.id)!.lastIndexedAt = "2026-07-31T12:00:00.000Z";
    expect(status({ staleAfterDays: 30 }).health).toMatchObject({
      basis: "last-synced", evaluatedAt: now,
      summary: { total: 1, stale: 1, needsReindex: 1 }
    });
    expect(status({ staleAfterDays: 90 }).health?.summary.stale).toBe(0);
  });

  it("excludes other sources, projects and archived documents", () => {
    store.upsertDocument({ ...scope, contextSourceId: sourceId, path: "notes/visible.md", content: "# Visible" });
    store.upsertDocument({ ...scope, contextSourceId: "ctx_prd", path: "notes/other.md", content: "# Other\n[[Missing]]" });
    const archived = store.upsertDocument({ ...scope, contextSourceId: sourceId, path: "notes/archive.md", content: "# Archive\n[[Missing]]" });
    store.snapshot().documents.find((document) => document.id === archived.document.id)!.status = "archived";
    // A stored row with this source id still must not bypass project scoping.
    const wrongProject = store.upsertDocument({ ...scope, contextSourceId: sourceId, path: "notes/wrong-project.md", content: "# Wrong\n[[Missing]]" });
    store.snapshot().documents.find((document) => document.id === wrongProject.document.id)!.projectId = "proj_other_fixture";
    expect(status().health?.summary).toEqual({ total: 1, unresolvedLinks: 0, stale: 0, needsReindex: 0 });
  });

  it("does not count a different seat's private document or expose its path/body", () => {
    store.snapshot().actors.push({
      id: "agent_health_reader", workspaceId: scope.workspaceId, projectId: scope.projectId,
      ownerId: "user_reader", surface: "cli", label: "Fixture Reader", displayName: "Fixture Reader",
      runtimeFamily: "coding-agent", connectionMode: "cli", capabilities: ["context-read"]
    });
    store.upsertDocument({ ...scope, contextSourceId: sourceId, path: "private-fixture.md", content: "# Private Fixture\n[[Hidden Target]]" });
    const health = status({ actorId: "agent_health_reader" }).health;
    expect(health?.summary).toEqual({ total: 0, unresolvedLinks: 0, stale: 0, needsReindex: 0 });
    expect(JSON.stringify(health)).not.toMatch(/private-fixture|Private Fixture|Hidden Target/);
  });

  it("groups fixed skip reason codes without exposing paths, details or arbitrary reasons", () => {
    const source = store.snapshot().contextSources.find((item) => item.id === sourceId)!;
    const sync = source.metadata!.vaultSync as Record<string, unknown>;
    sync.skipped = {
      "image-one.png": { reason: "attachment", detail: "private detail fixture" },
      "image-two.png": { reason: "attachment" },
      "too-big.md": { reason: "too-large" },
      "sensitive.md": { reason: "secret" },
      "unknown.md": { reason: "private arbitrary reason fixture" }
    };
    const result = status();
    expect(result.skippedCount).toBe(5);
    expect(result.health?.skippedByReason).toEqual({ attachment: 2, other: 1, secret: 1, "too-large": 1 });
    expect(JSON.stringify(result.health)).not.toMatch(/image-one|too-big|sensitive|private detail|private arbitrary/);
  });

  it("returns zero counts for a source that has never been synced", () => {
    delete (store.snapshot().contextSources.find((item) => item.id === sourceId)!.metadata!.vaultSync as Record<string, unknown>).lastSyncedAt;
    const result = status();
    expect(result.lastSyncedAt).toBeUndefined();
    expect(result.health?.summary).toEqual({ total: 0, unresolvedLinks: 0, stale: 0, needsReindex: 0 });
    expect(result.health?.skippedByReason).toEqual({});
  });

  it.each([0, -1, 1.5, NaN, Infinity])("rejects an invalid stale threshold %s", (staleAfterDays) => {
    expect(() => status({ staleAfterDays })).toThrow(/--staleAfterDays to be a positive integer/);
  });

  it("requires actor-scoped health without changing the legacy status API", () => {
    expect(() => status({ actorId: undefined })).toThrow(/--health requires an actorId/);
    expect(() => status({ health: false, actorId: undefined })).not.toThrow();
  });

  it.each(["vault-status", "vault:status"])("wires health, source aliases and staleness through %s", (command) => {
    const before = structuredClone(store.snapshot());
    const result = handleVaultCommand({
      ...scope, runtimeStore: store, command, argv: [],
      flags: { contextSource: "fixture-health", health: true, surface: "codex", staleAfterDays: 30 }
    });
    expect(result).toMatchObject({ source: { id: sourceId }, health: { basis: "last-synced", evaluatedAt: now, summary: { total: 0 } } });
    expect(store.snapshot()).toEqual(before);
  });
});

describe("vault source lookup", () => {
  it("keeps same-repo vault branches source-distinct and requires a branch when ambiguous", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const base = {
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      repoUrl: "/tmp/shared-obsidian-vault"
    };

    const main = connectVaultSource({ ...base, branch: "main" });
    const privateBranch = connectVaultSource({ ...base, branch: "private" });
    const mainAgain = connectVaultSource({ ...base, branch: " main " });

    expect(main.skipped).toBe(false);
    expect(privateBranch.skipped).toBe(false);
    expect(main.source.id).not.toBe(privateBranch.source.id);
    expect(mainAgain).toMatchObject({ skipped: true, source: { id: main.source.id } });
    expect(main.source.metadata?.vaultSync).toMatchObject({ branch: "main" });
    expect(privateBranch.source.metadata?.vaultSync).toMatchObject({ branch: "private" });

    expect(() => vaultStatus({ store, workspaceId: base.workspaceId, projectId: base.projectId, repoUrl: base.repoUrl })).toThrow(
      /pass --branch or --contextSource/
    );
    expect(() => vaultStatus({ store, workspaceId: base.workspaceId, projectId: base.projectId, repoUrl: "/tmp/other-vault" })).toThrow(
      /found for this repo URL/
    );
    expect(vaultStatus({ store, workspaceId: base.workspaceId, projectId: base.projectId, repoUrl: base.repoUrl, branch: "private" }).source.id).toBe(
      privateBranch.source.id
    );
  });

  it("resolves a returned ctx_vault id after the durable store hydrates it as a UUID", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const returnedId = "ctx_vault_5e1a0000000000a1";
    const durableId = "550e8400-e29b-41d4-a716-446655440000";
    store.appendContextSource({
      id: durableId,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      type: "obsidian-vault",
      name: "Vault Docs",
      rootUri: `obsidian://${returnedId}`,
      alias: "vault-docs",
      includeGlobs: ["**/*.md"],
      excludeGlobs: ["**/.git/**"],
      indexStrategy: "manual",
      enabled: true,
      metadata: {
        vaultSync: {
          schemaVersion: 1,
          originalSourceId: returnedId,
          syncMode: "folder",
          manifest: {}
        }
      }
    });

    expect(findVaultSource({ store, workspaceId: "ws_demo", projectId: "proj_serai", contextSourceId: returnedId }).id).toBe(durableId);
    expect(findVaultSource({ store, workspaceId: "ws_demo", projectId: "proj_serai", contextSourceId: "vault-docs" }).id).toBe(durableId);
  });
});

describe("detectVaultSyncMode", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("treats standalone folders as folder-mode vaults", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-vault-mode-folder-"));
    roots.push(root);

    expect(detectVaultSyncMode(root)).toBe("folder");
  });

  it("treats a vault root with its own .git entry as git-mode", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-vault-mode-git-"));
    roots.push(root);
    mkdirSync(join(root, ".git"));

    expect(detectVaultSyncMode(root)).toBe("git");
  });

  it("treats a subfolder inside a parent git repo as folder-mode", () => {
    const repo = mkdtempSync(join(tmpdir(), "serai-vault-mode-parent-"));
    roots.push(repo);
    mkdirSync(join(repo, ".git"));
    const vaultRoot = join(repo, "docs");
    mkdirSync(vaultRoot);

    expect(detectVaultSyncMode(vaultRoot)).toBe("folder");
  });
});

// Issue #330: `hub vault connect` keeps only a hash of the vault's location, so a sync that has no
// local checkout yet needs the location again. The refusal says so and names the exact command,
// instead of only listing the flags it did not get.
describe("vault sync without a known location", () => {
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
  let homeDir: string;

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "serai-vault-location-home-"));
  });

  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true });
  });

  it("explains a missing git checkout and the flag that creates it", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connected = connectVaultSource({ ...scope, store, repoUrl: "https://example.com/team/vault.git", homeDir });
    expect(connected.cacheDir).toEqual(expect.any(String));
    expect(existsSync(connected.cacheDir!)).toBe(false);

    const refusal = syncVaultSource({ ...scope, store, contextSourceId: connected.source.id, homeDir });
    await expect(refusal).rejects.toThrow(`Vault ${connected.source.id} has no local checkout on this machine.`);
    // The stored checkout path is an absolute home path, possibly another machine's: never echoed.
    await expect(refusal).rejects.not.toThrow(homeDir);
    await expect(refusal).rejects.not.toThrow(connected.cacheDir!);
    await expect(refusal).rejects.toThrow(/does not store the repo URL itself/);
    await expect(refusal).rejects.toThrow("run vault sync again with --repoUrl <the URL or path you connected> added");
    // A later run without --repoUrl reads the checkout as it is; the message must not promise updates.
    await expect(refusal).rejects.toThrow(/without --repoUrl use that checkout as it is, without fetching/);
  });

  it("explains that a folder vault needs its path on every sync", async () => {
    const vaultRoot = mkdtempSync(join(tmpdir(), "serai-vault-location-folder-"));
    try {
      writeFileSync(join(vaultRoot, "Alpha.md"), "# Alpha\n");
      const store = new InMemoryHubStore(createDemoDataset());
      const connected = connectVaultSource({ ...scope, store, repoUrl: vaultRoot, homeDir });

      const refusal = syncVaultSource({ ...scope, store, contextSourceId: connected.source.id, homeDir });
      await expect(refusal).rejects.toThrow(`Vault ${connected.source.id} is a local folder`);
      await expect(refusal).rejects.toThrow(/does not store the folder path itself/);
      await expect(refusal).rejects.toThrow("run vault sync again with --vaultRoot <the folder you connected> added");
      await expect(refusal).rejects.not.toThrow(vaultRoot);
      await expect(refusal).rejects.not.toThrow(homeDir);
    } finally {
      rmSync(vaultRoot, { recursive: true, force: true });
    }
  });
});

describe("folder-mode vault sync", () => {
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
  let vaultRoot: string;
  let homeDir: string;

  beforeEach(() => {
    vaultRoot = mkdtempSync(join(tmpdir(), "serai-folder-vault-"));
    homeDir = mkdtempSync(join(tmpdir(), "serai-folder-vault-home-"));
    mkdirSync(join(vaultRoot, "Notes"));
    writeFileSync(join(vaultRoot, "Notes", "Alpha.md"), "# Alpha\n\nalpha folder marker\n");
    writeFileSync(join(vaultRoot, "Beta.md"), "# Beta\n\nbeta folder marker\n");
  });

  afterEach(() => {
    rmSync(vaultRoot, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  });

  it("connects, syncs, and reports status for a plain folder without git machinery", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connected = connectVaultSource({ ...scope, store, repoUrl: vaultRoot, homeDir });

    expect(connected.skipped).toBe(false);
    expect(connected.cacheDir).toBeUndefined();
    expect(connected.source.metadata?.vaultSync).toMatchObject({ syncMode: "folder" });
    expect(JSON.stringify(connected.source.metadata)).not.toContain(vaultRoot);

    const dry = await syncVaultSource({ ...scope, store, contextSourceId: connected.source.id, vaultRoot, installHook: true });
    expect(dry.applied).toBe(false);
    expect(dry.hooks).toBeUndefined();
    expect(dry.plan.summary).toMatchObject({ creates: 2, updates: 0, moves: 0, archives: 0 });

    const applied = await syncVaultSource({ ...scope, store, contextSourceId: connected.source.id, vaultRoot, apply: true, embedBudgetTokens: 0 });
    expect(applied.applied).toBe(true);
    expect(applied.mutations).toMatchObject({ created: 2, updated: 0, moved: 0, archived: 0 });
    expect(applied.source.metadata?.vaultSync).toMatchObject({ syncMode: "folder", lastSyncedCommitSha: undefined });
    expect(store.snapshot().documents.filter((doc) => doc.contextSourceId === connected.source.id).map((doc) => doc.path).sort()).toEqual([
      "Beta.md",
      "Notes/Alpha.md"
    ]);

    const status = vaultStatus({ store, workspaceId: scope.workspaceId, projectId: scope.projectId, contextSourceId: connected.source.id });
    expect(status).toMatchObject({ syncMode: "folder", manifestCount: 2, skippedCount: 0 });
  });

  it("retries a partial apply without duplicating already-written document revisions", async () => {
    const calls: EnsureDocumentEmbeddingsInput[] = [];
    let failWarmup = true;
    const store = Object.assign(new InMemoryHubStore(createDemoDataset()), {
      ensureDocumentEmbeddings: async (input: EnsureDocumentEmbeddingsInput): Promise<EnsureDocumentEmbeddingsResult> => {
        calls.push(input);
        if (failWarmup) {
          failWarmup = false;
          throw new Error("embedding warmup unavailable");
        }
        return {
          requestedDocuments: input.documentIds.length,
          candidateChunks: input.documentIds.length,
          embedded: input.documentIds.length,
          tokensEmbedded: input.documentIds.length,
          deferred: 0,
          warnings: []
        };
      }
    });
    const connected = connectVaultSource({ ...scope, store, repoUrl: vaultRoot, homeDir });

    await expect(syncVaultSource({ ...scope, store, contextSourceId: connected.source.id, vaultRoot, apply: true })).rejects.toThrow(
      /embedding warmup unavailable/
    );
    expect(vaultStatus({ store, workspaceId: scope.workspaceId, projectId: scope.projectId, contextSourceId: connected.source.id }).manifestCount).toBe(0);
    expect(store.snapshot().documents.filter((document) => document.contextSourceId === connected.source.id)).toHaveLength(2);
    expect(store.snapshot().documentRevisions).toHaveLength(2);

    const retried = await syncVaultSource({ ...scope, store, contextSourceId: connected.source.id, vaultRoot, apply: true });

    expect(calls).toHaveLength(2);
    expect(retried.mutations).toMatchObject({ created: 0, updated: 0, moved: 0, archived: 0 });
    expect(store.snapshot().documents.filter((document) => document.contextSourceId === connected.source.id)).toHaveLength(2);
    expect(store.snapshot().documentRevisions).toHaveLength(2);
    expect(vaultStatus({ store, workspaceId: scope.workspaceId, projectId: scope.projectId, contextSourceId: connected.source.id }).manifestCount).toBe(2);
  });

  it("keeps the mass-archive guard active in folder mode", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connected = connectVaultSource({ ...scope, store, repoUrl: vaultRoot, homeDir });
    await syncVaultSource({ ...scope, store, contextSourceId: connected.source.id, vaultRoot, apply: true, embedBudgetTokens: 0 });

    rmSync(join(vaultRoot, "Beta.md"));

    await expect(syncVaultSource({ ...scope, store, contextSourceId: connected.source.id, vaultRoot, apply: true, embedBudgetTokens: 0 })).rejects.toThrow(
      /refusing mass archive without --full/
    );
  });
});

describe("vault stress fixture", () => {
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
  let vaultRoot: string;
  let homeDir: string;
  const generator = fileURLToPath(new URL("../../../scripts/vault-stress/generate.mjs", import.meta.url));

  beforeEach(() => {
    vaultRoot = mkdtempSync(join(tmpdir(), "serai-vault-stress-"));
    homeDir = mkdtempSync(join(tmpdir(), "serai-vault-stress-home-"));
    execFileSync("node", [generator, vaultRoot, "--count", "300", "--clean"], { stdio: "pipe" });
  });

  afterEach(() => {
    rmSync(vaultRoot, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  });

  it("imports 300 generated notes linearly with keyword search, links, and a drainable embedding queue", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const connected = connectVaultSource({ ...scope, store, repoUrl: vaultRoot, homeDir });
    const applied = await syncVaultSource({
      ...scope,
      store,
      contextSourceId: connected.source.id,
      vaultRoot,
      apply: true,
      deferEmbeddingThreshold: 1
    });

    const vaultDocs = store.snapshot().documents.filter((document) => document.contextSourceId === connected.source.id);
    expect(applied.mutations).toMatchObject({ created: 300, updated: 0, moved: 0, archived: 0 });
    expect(vaultDocs).toHaveLength(300);
    expect(store.searchDocuments({
      ...scope,
      surface: "codex",
      query: "stress-token-299",
      contextSourceId: connected.source.id,
      maxItems: 5
    }).items[0]?.document.path).toContain("Stress-Note-0299.md");

    const inventory = store.listDocuments({
      ...scope,
      surface: "codex",
      contextSourceId: connected.source.id
    });
    expect(inventory.documents).toHaveLength(300);
    expect(inventory.interlinks.length).toBeGreaterThan(250);
    expect(inventory.interlinks.some((link) => link.resolved)).toBe(true);
    const backlinkTarget = vaultDocs.find((document) => document.path.endsWith("Stress-Note-0001.md"));
    expect(backlinkTarget).toBeDefined();
    expect(store.getDocumentBacklinks({
      ...scope,
      surface: "codex",
      documentId: backlinkTarget!.id
    }).backlinks.length).toBeGreaterThan(0);

    const pending = pendingDocumentEmbeddingIds({ dataset: store.snapshot(), ...scope, contextSourceId: connected.source.id, limit: 500 });
    expect(pending).toHaveLength(300);
    for (const job of documentIndexJobsWithEmbeddingStatus({
      dataset: store.snapshot(),
      documentIds: pending,
      status: "succeeded",
      now: "2026-06-11T22:03:00.000Z",
      metadata: { embedded: pending.length, tokensEmbedded: pending.length, deferred: 0 }
    })) {
      store.appendDocumentIndexJob(job);
    }
    expect(pendingDocumentEmbeddingIds({ dataset: store.snapshot(), ...scope, contextSourceId: connected.source.id, limit: 500 })).toHaveLength(0);
  });

  describe.runIf(process.env.SERAI_RUN_WALL_CLOCK_BENCHMARKS === "1")(
    "vault sync wall-clock benchmark",
    () => {
      it("imports 300 generated notes in under 15 seconds", async () => {
        const store = new InMemoryHubStore(createDemoDataset());
        const started = performance.now();
        const connected = connectVaultSource({ ...scope, store, repoUrl: vaultRoot, homeDir });
        const applied = await syncVaultSource({
          ...scope,
          store,
          contextSourceId: connected.source.id,
          vaultRoot,
          apply: true,
          deferEmbeddingThreshold: 1
        });
        const durationMs = performance.now() - started;

        expect(applied.mutations).toMatchObject({ created: 300, updated: 0, moved: 0, archived: 0 });
        expect(durationMs).toBeLessThan(15_000);
      });
    }
  );
});

describe("assertSafeVaultBranch", () => {
  it("accepts ordinary ref names (and trims)", () => {
    expect(assertSafeVaultBranch("main")).toBe("main");
    expect(assertSafeVaultBranch(" feature/x ")).toBe("feature/x");
    expect(assertSafeVaultBranch("release-1.2_rc")).toBe("release-1.2_rc");
  });

  it("rejects leading-dash (git option-injection), empties, and path-walk/control chars", () => {
    for (const bad of ["-x", "--upload-pack=evil", "", "   ", "a b", "a..b", "a\nb", "/abs", ".hidden"]) {
      expect(() => assertSafeVaultBranch(bad), bad).toThrow(/Unsafe vault branch/);
    }
  });
});

describe("ensureVaultCheckout against a real git origin", () => {
  let origin: string;
  let cacheParent: string;
  const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, stdio: "pipe" });

  beforeEach(() => {
    origin = mkdtempSync(join(tmpdir(), "serai-vault-origin-"));
    cacheParent = mkdtempSync(join(tmpdir(), "serai-vault-cache-"));
    git(["init", "-q", "-b", "main"], origin);
    git(["config", "user.email", "t@t.test"], origin);
    git(["config", "user.name", "serai test"], origin);
    writeFileSync(join(origin, "main.md"), "# main\n");
    git(["add", "-A"], origin);
    git(["commit", "-q", "-m", "main commit"], origin);
    git(["checkout", "-q", "-b", "feature"], origin);
    writeFileSync(join(origin, "feature.md"), "# feature\n");
    git(["add", "-A"], origin);
    git(["commit", "-q", "-m", "feature commit"], origin);
    git(["checkout", "-q", "main"], origin);
  });
  afterEach(() => {
    rmSync(origin, { recursive: true, force: true });
    rmSync(cacheParent, { recursive: true, force: true });
  });

  it("switches branches on an existing shallow cache (single-branch refspec regression)", () => {
    const cacheDir = join(cacheParent, "repo");
    // Depth-1 clone of main, then sync the SAME cache to feature. Before the fix the plain fetch
    // never retrieved feature, so `git checkout feature` failed with `pathspec did not match`.
    const first = ensureVaultCheckout({ repoUrl: origin, cacheDir, branch: "main" });
    expect(existsSync(join(first.root, "main.md"))).toBe(true);
    expect(existsSync(join(first.root, "feature.md"))).toBe(false);

    const second = ensureVaultCheckout({ repoUrl: origin, cacheDir, branch: "feature" });
    expect(existsSync(join(second.root, "feature.md"))).toBe(true);
  });

  it("gitHasCommit distinguishes present from absent commit objects", () => {
    const cacheDir = join(cacheParent, "repo");
    const checkout = ensureVaultCheckout({ repoUrl: origin, cacheDir, branch: "main" });
    const head = gitHead(checkout.root)!;
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    expect(gitHasCommit(checkout.root, head)).toBe(true);
    // An unknown sha (the shape of a last-synced commit absent after a shallow re-clone) is reported
    // absent rather than throwing — this is what lets assertHistorySafe skip the descendancy check.
    expect(gitHasCommit(checkout.root, "0".repeat(40))).toBe(false);
  });
});

describe("syncVaultSource eager embedding", () => {
  let origin: string;
  let homeDir: string;
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
  const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, stdio: "pipe" });

  beforeEach(() => {
    origin = mkdtempSync(join(tmpdir(), "serai-vault-embed-origin-"));
    homeDir = mkdtempSync(join(tmpdir(), "serai-vault-embed-home-"));
    git(["init", "-q", "-b", "main"], origin);
    git(["config", "user.email", "t@t.test"], origin);
    git(["config", "user.name", "serai test"], origin);
    writeFileSync(join(origin, "alpha.md"), "# Alpha\n\nLinks to [[Beta]].\n");
    writeFileSync(join(origin, "beta.md"), "# Beta\n\nBody.\n");
    git(["add", "-A"], origin);
    git(["commit", "-q", "-m", "seed vault"], origin);
  });
  afterEach(() => {
    rmSync(origin, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  });

  function embeddingCapableStore(overrides?: Partial<EnsureDocumentEmbeddingsResult>) {
    const calls: EnsureDocumentEmbeddingsInput[] = [];
    const store = Object.assign(new InMemoryHubStore(createDemoDataset()), {
      ensureDocumentEmbeddings: async (input: EnsureDocumentEmbeddingsInput): Promise<EnsureDocumentEmbeddingsResult> => {
        calls.push(input);
        return {
          requestedDocuments: input.documentIds.length,
          candidateChunks: input.documentIds.length,
          embedded: input.documentIds.length,
          tokensEmbedded: input.documentIds.length * 100,
          deferred: 1,
          warnings: ["embedding_docs: degraded"],
          ...overrides
        };
      }
    });
    return { store, calls };
  }

  it("runs the eager pass for exactly the touched documents and reports its counts in receipt + result", async () => {
    const { store, calls } = embeddingCapableStore();
    connectVaultSource({ ...scope, store, repoUrl: origin, branch: "main", homeDir });
    const result = await syncVaultSource({ ...scope, store, repoUrl: origin, apply: true, homeDir, embedBudgetTokens: 12_345 });

    expect(result.applied).toBe(true);
    const vaultDocs = store.snapshot().documents.filter((doc) => doc.contextSourceId === result.source.id);
    expect(vaultDocs).toHaveLength(2);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ workspaceId: scope.workspaceId, projectId: scope.projectId, actorId: scope.actorId, maxTokens: 12_345 });
    expect([...calls[0]!.documentIds].sort()).toEqual(vaultDocs.map((doc) => doc.id).sort());

    expect(result.mutations).toMatchObject({ created: 2, chunksReembedded: 2, tokensEmbedded: 200, deferred: 1, warnings: 1 });
    // Receipts carry an inputHash, not the raw input — the observable contract here is the
    // executed hub_vault_sync receipt plus the mutation counts above (which feed that hash).
    expect(result.receipt).toMatchObject({ toolName: "hub_vault_sync", status: "executed" });
  });

  it("defaults the token budget when the flag is omitted", async () => {
    const { store, calls } = embeddingCapableStore();
    connectVaultSource({ ...scope, store, repoUrl: origin, branch: "main", homeDir });
    await syncVaultSource({ ...scope, store, repoUrl: origin, apply: true, homeDir });
    expect(calls[0]?.maxTokens).toBe(DEFAULT_EAGER_EMBED_BUDGET_TOKENS);
  });

  it("skips the eager pass entirely on --embedBudgetTokens 0", async () => {
    const { store, calls } = embeddingCapableStore();
    connectVaultSource({ ...scope, store, repoUrl: origin, branch: "main", homeDir });
    const result = await syncVaultSource({ ...scope, store, repoUrl: origin, apply: true, homeDir, embedBudgetTokens: 0 });
    expect(calls).toHaveLength(0);
    expect(result.mutations).toMatchObject({ created: 2, chunksReembedded: 0, tokensEmbedded: 0, deferred: 0 });
  });

  it("defers semantic embeddings above the bulk threshold while keeping keyword search live", async () => {
    const { store, calls } = embeddingCapableStore();
    connectVaultSource({ ...scope, store, repoUrl: origin, branch: "main", homeDir });
    const result = await syncVaultSource({ ...scope, store, repoUrl: origin, apply: true, homeDir, deferEmbeddingThreshold: 2 });

    expect(calls).toHaveLength(0);
    expect(result.mutations).toMatchObject({ created: 2, chunksReembedded: 0, tokensEmbedded: 0, embeddingPending: expect.any(Number) });
    expect(result.mutations?.embeddingPending).toBeGreaterThan(0);
    expect(result.receipt).toMatchObject({ toolName: "hub_vault_sync", status: "executed" });
    const pendingJobs = store.snapshot().documentIndexJobs.filter((job) => job.metadata?.embeddingStatus === "pending");
    expect(pendingJobs).toHaveLength(2);
    expect(store.searchDocuments({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      surface: "codex",
      query: "Links to Beta",
      maxItems: 5
    }).items[0]?.document.path).toBe("alpha.md");
  });

  it("does not call the pass again when a re-sync plans no mutations", async () => {
    const { store, calls } = embeddingCapableStore();
    connectVaultSource({ ...scope, store, repoUrl: origin, branch: "main", homeDir });
    await syncVaultSource({ ...scope, store, repoUrl: origin, apply: true, homeDir });
    const second = await syncVaultSource({ ...scope, store, repoUrl: origin, apply: true, homeDir });
    expect(calls).toHaveLength(1);
    expect(second.mutations).toMatchObject({ created: 0, updated: 0, chunksReembedded: 0 });
  });

  it("applies cleanly on a store without a vector backend (counts stay zero)", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    connectVaultSource({ ...scope, store, repoUrl: origin, branch: "main", homeDir });
    const result = await syncVaultSource({ ...scope, store, repoUrl: origin, apply: true, homeDir });
    expect(result.applied).toBe(true);
    expect(result.mutations).toMatchObject({ created: 2, chunksReembedded: 0, tokensEmbedded: 0, deferred: 0 });
  });
});
