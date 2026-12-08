import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, win32 } from "node:path";
import {
  createReceipt,
  assessDocumentLifecycle,
  DOCUMENT_CHUNK_STABLE_EMBEDDING_KEY_METADATA,
  contextSourceMatchesReference,
  planVaultSync,
  resolveActorAccess,
  sha256,
  type AgentSurface,
  type ContextSource,
  type CurrentVaultManifestEntry,
  type EnsureDocumentEmbeddingsResult,
  type HubStore,
  type ToolCallReceipt,
  type VaultSyncManifest,
  type VaultSyncManifestEntry,
  type VaultSyncPlan
} from "@serai/core";
import { defaultVaultCacheDir, ensureVaultCheckout, gitCurrentBranch, gitHasCommit, gitHead, gitIsAncestor, assertSafeRepoUrl, isLocalVaultPath } from "./vault-git.js";
import { installVaultHooks, uninstallVaultHooks, type VaultHookInstallResult } from "./vault-hooks.js";
import { walkVault, type VaultWalkFile, type VaultWalkResult } from "./vault-walk.js";

export interface VaultConnectInput {
  store: HubStore;
  workspaceId: string;
  projectId?: string;
  actorId: string;
  repoUrl: string;
  branch?: string;
  name?: string;
  alias?: string;
  homeDir?: string;
}

export interface VaultSyncInput {
  store: HubStore;
  workspaceId: string;
  projectId?: string;
  actorId: string;
  contextSourceId?: string;
  repoUrl?: string;
  vaultRoot?: string;
  branch?: string;
  apply?: boolean;
  full?: boolean;
  head?: string;
  installHook?: boolean;
  uninstallHook?: boolean;
  homeDir?: string;
  maxBytes?: number;
  // Token ceiling for the eager embedding pass after an --apply (PRD Phase 2). Omitted uses
  // DEFAULT_EAGER_EMBED_BUDGET_TOKENS; 0 skips eager embedding entirely (lazy read-path repair
  // still picks the chunks up later). Ignored on stores without a vector backend.
  embedBudgetTokens?: number;
  // Imports at or above this changed-document count mark semantic embeddings pending and return
  // immediately; keyword chunks are still written synchronously. Omitted reads
  // SERAI_VAULT_DEFER_EMBED_THRESHOLD, default 20.
  deferEmbeddingThreshold?: number;
}

export const DEFAULT_EAGER_EMBED_BUDGET_TOKENS = 500_000;
export const DEFAULT_DEFER_EMBED_THRESHOLD = 20;

export interface VaultConnectResult {
  source: ContextSource;
  receipt?: ToolCallReceipt;
  skipped: boolean;
  cacheDir?: string;
}

export interface VaultSyncResult {
  source: ContextSource;
  plan: VaultSyncPlan;
  walked?: Omit<VaultWalkResult, "files">;
  applied: boolean;
  mutations?: {
    created: number;
    updated: number;
    moved: number;
    archived: number;
    skipped: number;
    chunksReembedded: number;
    tokensEmbedded: number;
    deferred: number;
    embeddingPending: number;
    warnings: number;
  };
  receipt?: ToolCallReceipt;
  hooks?: VaultHookInstallResult[];
}

export interface VaultStatusResult {
  source: ContextSource;
  manifestCount: number;
  skippedCount: number;
  lastSyncedAt?: string;
  lastSyncedCommitSha?: string;
  manifestHash?: string;
  syncMode: "git" | "folder";
  health?: {
    basis: "last-synced";
    evaluatedAt: string;
    summary: { total: number; unresolvedLinks: number; stale: number; needsReindex: number };
    skippedByReason: Record<string, number>;
  };
  export?: {
    namespace: string;
    profile?: "obsidian" | "okf";
    exportedCount: number;
    lastExportedAt?: string;
    lastExportCommitSha?: string;
  };
}

interface VaultSyncMetadata {
  schemaVersion: 1;
  repoUrlHash?: string;
  originalSourceId?: string;
  branch?: string;
  cacheDir?: string;
  syncMode?: "git" | "folder";
  lastSyncedCommitSha?: string;
  lastSyncedAt?: string;
  manifestHash?: string;
  manifest?: VaultSyncManifest;
  skipped?: Record<string, { reason: string; detail?: string }>;
}

function normalizeVaultBranch(branch?: string): string | undefined {
  const value = branch?.trim();
  return value || undefined;
}

export function vaultDeferEmbeddingThreshold(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SERAI_VAULT_DEFER_EMBED_THRESHOLD?.trim();
  if (!raw) return DEFAULT_DEFER_EMBED_THRESHOLD;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_DEFER_EMBED_THRESHOLD;
  return Math.floor(parsed);
}

function sourceInScope(source: ContextSource, workspaceId: string, projectId?: string): boolean {
  if (source.workspaceId !== workspaceId) return false;
  if (source.scope === "global") return true;
  return Boolean(projectId && source.projectId === projectId);
}

function metadataFor(source: ContextSource): VaultSyncMetadata {
  const raw = source.metadata?.vaultSync;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { schemaVersion: 1, manifest: {} };
  return { schemaVersion: 1, ...(raw as Partial<VaultSyncMetadata>) };
}

export function vaultSyncMetadataFor(source: ContextSource): VaultSyncMetadata {
  return metadataFor(source);
}

// The hub-owned export namespace (set by `hub vault export`). Sync must never walk it: an exported
// hub note ingested back as a source-managed vault doc would be a permanent round-trip twin.
export function exportNamespaceOf(source: ContextSource): string | undefined {
  const raw = source.metadata?.vaultExport;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const namespace = (raw as { namespace?: unknown }).namespace;
  return typeof namespace === "string" && namespace.trim() ? namespace.trim() : undefined;
}

function repoUrlHash(repoUrl: string): string {
  return sha256(assertSafeRepoUrl(repoUrl));
}

function vaultSourceId(input: { workspaceId: string; projectId?: string; repoUrlHash: string; branch?: string; syncMode?: "git" | "folder" }): string {
  return `ctx_vault_${sha256(input).slice(0, 16)}`;
}

/**
 * The default alias for a vault location: its last folder, without a trailing `.git`. Off Windows
 * this is the host `basename` after one trailing `/`, exactly as before. On Windows both separators
 * end a path, so a trailing `\` is dropped too (`C:\repos\vault.git\` is `vault`, not `vault.git`)
 * and the split is `win32.basename`. The platform is a parameter so the win32 rule is testable as data.
 */
export function aliasFromRepo(repoUrl: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return basename(repoUrl.replace(/\/$/, "").replace(/\.git$/i, "")) || "obsidian-vault";
  return win32.basename(repoUrl.replace(/[\\/]$/, "").replace(/\.git$/i, "")) || "obsidian-vault";
}

// One rule for "is this a local path" across validation, mode detection and folder sync
// (issue #330: this used to be a second, POSIX-only copy, so a Windows folder could pass neither).
function isLocalPath(value: string, platform: NodeJS.Platform = process.platform): boolean {
  return isLocalVaultPath(value, platform);
}

export function detectVaultSyncMode(rootOrRepo: string, platform: NodeJS.Platform = process.platform): "git" | "folder" {
  if (!isLocalPath(rootOrRepo, platform)) return "git";
  try {
    if (!statSync(rootOrRepo).isDirectory()) return "git";
  } catch {
    return "git";
  }
  if (existsSync(join(rootOrRepo, ".git"))) return "git";
  // A bare repository is a git sync target too: it has no `.git` entry, but carries
  // HEAD + objects/ + refs/ at its top level. A plain folder (including a subfolder
  // of someone else's repository) has none of these and stays folder-mode.
  if (
    existsSync(join(rootOrRepo, "HEAD")) &&
    existsSync(join(rootOrRepo, "objects")) &&
    existsSync(join(rootOrRepo, "refs"))
  ) {
    return "git";
  }
  return "folder";
}

export function findVaultSource(input: {
  store: HubStore;
  workspaceId: string;
  projectId?: string;
  contextSourceId?: string;
  repoUrl?: string;
  branch?: string;
}): ContextSource {
  const sources = input.store.snapshot().contextSources.filter((source) =>
    source.type === "obsidian-vault" && source.enabled && sourceInScope(source, input.workspaceId, input.projectId)
  );
  if (input.contextSourceId) {
    const source = sources.find((item) => contextSourceMatchesReference(item, input.contextSourceId));
    if (!source) throw new Error(`Obsidian vault context source ${input.contextSourceId} was not found in scope.`);
    return source;
  }
  if (input.repoUrl) {
    const hash = repoUrlHash(input.repoUrl);
    const syncMode = detectVaultSyncMode(input.repoUrl);
    const repoMatches = sources.filter((item) => metadataFor(item).repoUrlHash === hash && (metadataFor(item).syncMode ?? "git") === syncMode);
    const branch = syncMode === "git" ? normalizeVaultBranch(input.branch) : undefined;
    if (branch) {
      const branchMatches = repoMatches.filter((item) => normalizeVaultBranch(metadataFor(item).branch) === branch);
      if (branchMatches.length === 1) return branchMatches[0]!;
      if (branchMatches.length > 1) throw new Error("Multiple Obsidian vault sources match this repo URL and branch; pass --contextSource.");
      throw new Error("No Obsidian vault context source found for this repo URL and branch. Run `hub vault connect <repo-url> --branch <branch>` first.");
    }
    if (repoMatches.length === 1) return repoMatches[0]!;
    if (repoMatches.length > 1) throw new Error("Multiple Obsidian vault sources match this repo URL; pass --branch or --contextSource.");
    throw new Error("No Obsidian vault context source found for this repo URL. Run `hub vault connect <repo-url>` first.");
  }
  if (sources.length === 1) return sources[0]!;
  if (sources.length === 0) throw new Error("No Obsidian vault context source found. Run `hub vault connect <repo-url>` first.");
  throw new Error("Multiple Obsidian vault sources are in scope; pass --contextSource.");
}

export function connectVaultSource(input: VaultConnectInput): VaultConnectResult {
  const repoUrl = assertSafeRepoUrl(input.repoUrl);
  const hash = repoUrlHash(repoUrl);
  const syncMode = detectVaultSyncMode(repoUrl);
  const branch = syncMode === "git" ? normalizeVaultBranch(input.branch) : undefined;
  const existing = input.store.snapshot().contextSources.find((source) =>
    source.type === "obsidian-vault" &&
    sourceInScope(source, input.workspaceId, input.projectId) &&
    metadataFor(source).repoUrlHash === hash &&
    normalizeVaultBranch(metadataFor(source).branch) === branch &&
    (metadataFor(source).syncMode ?? "git") === syncMode
  );
  if (existing) {
    const existingMetadata = metadataFor(existing);
    return {
      source: existing,
      skipped: true,
      cacheDir: (existingMetadata.syncMode ?? "git") === "git" ? existingMetadata.cacheDir ?? defaultVaultCacheDir(input.homeDir ?? homedir(), existing.id) : undefined
    };
  }

  const id = vaultSourceId({ workspaceId: input.workspaceId, projectId: input.projectId, repoUrlHash: hash, branch, syncMode });
  const cacheDir = syncMode === "git" ? defaultVaultCacheDir(input.homeDir ?? homedir(), id) : undefined;
  const source: ContextSource = {
    id,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: input.projectId ? "project" : "global",
    type: "obsidian-vault",
    name: input.name?.trim() || `Obsidian Vault: ${aliasFromRepo(repoUrl)}`,
    rootUri: `obsidian://${id}`,
    alias: input.alias?.trim() || aliasFromRepo(repoUrl),
    includeGlobs: ["**/*.md"],
    excludeGlobs: ["**/.git/**", "**/.obsidian*/**", "**/node_modules/**", "**/private/**"],
    indexStrategy: "manual",
    enabled: true,
    metadata: {
      vaultSync: {
        schemaVersion: 1,
        repoUrlHash: hash,
        originalSourceId: id,
        branch: syncMode === "git" ? branch : undefined,
        cacheDir,
        syncMode,
        manifestHash: sha256({}),
        manifest: {}
      } satisfies VaultSyncMetadata
    }
  };
  input.store.appendContextSource(source);
  const receipt = input.store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_vault_connect",
    riskLevel: "write",
    status: "executed",
    outputHash: sha256(source),
    input: { sourceId: source.id, repoUrlHash: hash, branch }
  }));
  return { source, receipt, skipped: false, cacheDir };
}

function sourceUri(source: ContextSource, path: string): string {
  return `${source.rootUri.replace(/\/$/, "")}/${path}`;
}

function fileMetadata(source: ContextSource, file: VaultWalkFile): Record<string, unknown> {
  return {
    ...file.metadata,
    sourceManaged: {
      type: "obsidian-vault",
      contextSourceId: source.id,
      path: file.path
    }
  };
}

function entryFromMutation(
  file: VaultWalkFile,
  result: ReturnType<HubStore["upsertDocument"]>
): VaultSyncManifestEntry {
  return {
    documentId: result.document.id,
    sourceUri: result.document.sourceUri,
    contentHash: result.document.contentHash,
    bodyHash: file.entry.bodyHash,
    frontmatterHash: file.entry.frontmatterHash,
    byteLength: file.entry.byteLength,
    title: result.document.title,
    aliases: file.entry.aliases,
    tags: file.entry.tags,
    stableChunkKeys: result.chunks
      .map((chunk) => chunk.metadata?.[DOCUMENT_CHUNK_STABLE_EMBEDDING_KEY_METADATA])
      .filter((value): value is string => typeof value === "string"),
    currentRevisionId: result.revision.id
  };
}

type SnapshotDocument = ReturnType<HubStore["snapshot"]>["documents"][number];

function sameProject(left?: string, right?: string): boolean {
  return (left ?? undefined) === (right ?? undefined);
}

function vaultHashesFromDocument(document: SnapshotDocument): { bodyHash?: string; frontmatterHash?: string } {
  const raw = document.metadata?.vault;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const vault = raw as { bodyHash?: unknown; frontmatterHash?: unknown };
  return {
    bodyHash: typeof vault.bodyHash === "string" ? vault.bodyHash : undefined,
    frontmatterHash: typeof vault.frontmatterHash === "string" ? vault.frontmatterHash : undefined
  };
}

function documentMatchesVaultFile(document: SnapshotDocument, file: VaultWalkFile): boolean {
  const vaultHashes = vaultHashesFromDocument(document);
  const bodyHash = file.entry.bodyHash ?? file.entry.contentHash;
  if ((vaultHashes.bodyHash ?? document.contentHash) !== bodyHash) return false;
  return (vaultHashes.frontmatterHash ?? undefined) === (file.entry.frontmatterHash ?? undefined);
}

function entryFromAlreadyAppliedDocument(input: {
  store: HubStore;
  source: ContextSource;
  workspaceId: string;
  projectId?: string;
  path: string;
  file: VaultWalkFile;
  documentId?: string;
}): VaultSyncManifestEntry | undefined {
  const expectedUri = sourceUri(input.source, input.path);
  const snapshot = input.store.snapshot();
  const document = snapshot.documents.find((item) =>
    item.workspaceId === input.workspaceId &&
    sameProject(item.projectId, input.projectId) &&
    item.contextSourceId === input.source.id &&
    item.status === "active" &&
    item.path === input.path &&
    item.sourceUri === expectedUri &&
    (!input.documentId || item.id === input.documentId) &&
    documentMatchesVaultFile(item, input.file)
  );
  if (!document) return undefined;
  return {
    documentId: document.id,
    sourceUri: document.sourceUri,
    contentHash: document.contentHash,
    bodyHash: input.file.entry.bodyHash,
    frontmatterHash: input.file.entry.frontmatterHash,
    byteLength: input.file.entry.byteLength,
    title: document.title,
    aliases: input.file.entry.aliases,
    tags: input.file.entry.tags,
    stableChunkKeys: snapshot.documentChunks
      .filter((chunk) => chunk.documentId === document.id && chunk.revisionId === document.currentRevisionId)
      .map((chunk) => chunk.metadata?.[DOCUMENT_CHUNK_STABLE_EMBEDDING_KEY_METADATA])
      .filter((value): value is string => typeof value === "string"),
    currentRevisionId: document.currentRevisionId
  };
}

function archiveAlreadyApplied(input: {
  store: HubStore;
  source: ContextSource;
  workspaceId: string;
  projectId?: string;
  documentId: string;
}): boolean {
  return input.store.snapshot().documents.some((item) =>
    item.id === input.documentId &&
    item.workspaceId === input.workspaceId &&
    sameProject(item.projectId, input.projectId) &&
    item.contextSourceId === input.source.id &&
    item.status === "archived"
  );
}

/**
 * The refusal when sync or export has no location for a vault (#330). `hub vault connect` does not
 * store the repo URL or folder path itself (only a hash, plus the last segment as a name), so a git
 * vault needs the URL again until its local checkout exists, and a folder vault needs its path on
 * every run. Say which flag to add to the same command rather than print a replacement command
 * that would drop the caller's other flags, and do not promise that a later run updates the
 * checkout: without --repoUrl it is read as it is. The checkout path is deliberately not printed:
 * it is an absolute home path, and the stored one may have been recorded by a different machine.
 */
export function vaultLocationRequiredMessage(input: {
  verb: "vault sync" | "vault export";
  sourceId: string;
  syncMode: "git" | "folder";
}): string {
  if (input.syncMode === "folder") {
    return `Vault ${input.sourceId} is a local folder, and \`hub vault connect\` does not store the folder path itself, ` +
      `so every ${input.verb} needs it: run ${input.verb} again with --vaultRoot <the folder you connected> added ` +
      `(--repoUrl with the same path works too).`;
  }
  return `Vault ${input.sourceId} has no local checkout on this machine. ` +
    `\`hub vault connect\` does not store the repo URL itself, so the first ${input.verb} on this machine, or the first ` +
    `after that checkout is removed, needs it: run ${input.verb} again with --repoUrl <the URL or path you connected> added, ` +
    `or pass --vaultRoot <an existing checkout>. Later runs without --repoUrl use that checkout as it is, without fetching.`;
}

function checkoutRoot(input: VaultSyncInput, source: ContextSource): { root: string; head?: string } {
  const metadata = metadataFor(source);
  if ((metadata.syncMode ?? "git") === "folder") {
    if (input.vaultRoot) return { root: input.vaultRoot };
    if (input.repoUrl && isLocalPath(input.repoUrl)) return { root: input.repoUrl };
    throw new Error(vaultLocationRequiredMessage({ verb: "vault sync", sourceId: source.id, syncMode: "folder" }));
  }
  if (input.vaultRoot) return { root: input.vaultRoot, head: gitHead(input.vaultRoot) };
  const cacheDir = metadata.cacheDir ?? defaultVaultCacheDir(input.homeDir ?? homedir(), source.id);
  if (input.repoUrl) return ensureVaultCheckout({ repoUrl: input.repoUrl, cacheDir, branch: input.branch ?? metadata.branch });
  if (existsSync(cacheDir)) return { root: cacheDir, head: gitHead(cacheDir) };
  throw new Error(vaultLocationRequiredMessage({ verb: "vault sync", sourceId: source.id, syncMode: "git" }));
}

function assertHistorySafe(input: VaultSyncInput, metadata: VaultSyncMetadata, checkout: { root: string; head?: string }): void {
  if ((metadata.syncMode ?? "git") === "folder") return;
  const branch = gitCurrentBranch(checkout.root);
  const expectedBranch = input.branch ?? metadata.branch;
  if (!input.full && expectedBranch && branch && branch !== "HEAD" && branch !== expectedBranch) {
    throw new Error(`Vault checkout is on branch ${branch}, but the context source expects ${expectedBranch}. Re-run with --full after verifying the branch switch.`);
  }
  if (
    !input.full &&
    metadata.lastSyncedCommitSha &&
    checkout.head &&
    // Only assert descendancy when the prior commit is actually present in this checkout. A shallow
    // re-clone after cache eviction won't contain it, and `merge-base --is-ancestor` then exits 128
    // ("not a valid commit name") — a false "diverged" reading. Absent => history is indeterminate,
    // not provably divergent, so don't hard-fail; a force-push against a persistent cache still trips
    // the check because the old commit remains present along the deepened lineage.
    gitHasCommit(checkout.root, metadata.lastSyncedCommitSha) &&
    !gitIsAncestor(checkout.root, metadata.lastSyncedCommitSha, checkout.head)
  ) {
    throw new Error("Vault history is not a descendant of the last synced commit; re-run with --full after verifying force-push/rebase impact.");
  }
}

export function assertArchivePlanSafe(plan: VaultSyncPlan, storedCount: number, full?: boolean): void {
  if (full || storedCount === 0 || plan.archives.length === 0) return;
  const ratio = plan.archives.length / storedCount;
  // `>=` not `>`: archiving exactly half the vault in one non-`--full` sync is already a mass-archive
  // blast worth refusing (the strict `>` let an exact 50% wipe through).
  if (plan.archives.length >= 20 || ratio >= 0.5) {
    throw new Error(`Vault sync planned ${plan.archives.length}/${storedCount} archives; refusing mass archive without --full.`);
  }
}

function skippedMap(walk: VaultWalkResult): Record<string, { reason: string; detail?: string }> | undefined {
  // A path that was successfully imported (it is in the manifest) must never also be reported as
  // skipped — otherwise vaultStatus double-counts synced notes. Defensive guard on top of keying
  // embedded-attachment skips by the attachment target (not the embedding note's path).
  const synced = new Set(Object.keys(walk.manifest));
  const entries = walk.skipped.filter((item) => !synced.has(item.path));
  if (entries.length === 0) return undefined;
  return Object.fromEntries(entries.map((item) => [item.path, { reason: item.reason, detail: item.detail }]));
}

export async function syncVaultSource(input: VaultSyncInput): Promise<VaultSyncResult> {
  const source = findVaultSource(input);
  const metadata = metadataFor(source);
  const syncMode = metadata.syncMode ?? "git";
  const initialManifestHash = metadata.manifestHash;
  const checkout = checkoutRoot(input, source);
  assertHistorySafe(input, metadata, checkout);
  const exportNamespace = exportNamespaceOf(source);
  const walk = walkVault(checkout.root, {
    maxBytes: input.maxBytes,
    excludeTopDirs: exportNamespace ? [exportNamespace] : [],
    includeGlobs: source.includeGlobs,
    excludeGlobs: source.excludeGlobs
  });
  const plan = planVaultSync({
    storedManifest: input.full ? {} : metadata.manifest ?? {},
    currentManifest: walk.manifest
  });
  const hookResults = syncMode === "folder"
    ? undefined
    : input.installHook
    ? installVaultHooks({ repoRoot: checkout.root, contextSourceId: source.id, vaultRoot: input.vaultRoot ?? checkout.root })
    : input.uninstallHook
      ? uninstallVaultHooks({ repoRoot: checkout.root })
      : undefined;

  if (!input.apply) {
    return {
      source,
      plan,
      walked: { root: walk.root, manifest: walk.manifest, skipped: walk.skipped, warnings: walk.warnings },
      applied: false,
      hooks: hookResults
    };
  }
  if (plan.aborted) throw new Error("Vault sync plan aborted; refusing to apply.");
  assertArchivePlanSafe(plan, Object.keys(metadata.manifest ?? {}).length, input.full);

  const freshSource = input.store.snapshot().contextSources.find((item) => item.id === source.id);
  const freshMetadata = freshSource ? metadataFor(freshSource) : metadata;
  if ((freshMetadata.manifestHash ?? "") !== (initialManifestHash ?? "")) {
    throw new Error("Vault manifest changed while planning; re-run sync to avoid clobbering concurrent work.");
  }

  // Apply phase. The manifest + lastSyncedCommitSha are written only AFTER all four loops succeed,
  // so a throw mid-loop leaves the store ahead of the persisted manifest. This is recoverable, not
  // corrupting: every upsert/archive carries a content-addressed idempotencyKey, so re-running the
  // sync re-plans against the stale manifest, no-ops the already-applied mutations, and converges
  // (a completed archive is re-detected but its archiveDocument is idempotent). Callers must re-run
  // a thrown apply; only the partial run's lastSyncedCommitSha/skipped metadata is lost (then refreshed).
  const filesByPath = new Map(walk.files.map((file) => [file.path, file]));
  const nextManifest: VaultSyncManifest = {};
  const mutationByPath = new Map<string, VaultSyncManifestEntry>();
  const created: string[] = [];
  const updated: string[] = [];
  const moved: string[] = [];
  const archived: string[] = [];
  const changedDocumentCount = plan.creates.length + plan.updates.length + plan.moves.length;
  const deferEmbeddingThreshold = input.deferEmbeddingThreshold ?? vaultDeferEmbeddingThreshold();
  const deferEmbeddings = changedDocumentCount >= deferEmbeddingThreshold && changedDocumentCount > 0;
  const writeEmbeddingMode = deferEmbeddings ? "deferred" : undefined;

  for (const item of plan.creates) {
    const file = filesByPath.get(item.path);
    if (!file) continue;
    const alreadyApplied = entryFromAlreadyAppliedDocument({
      store: input.store,
      source,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      path: item.path,
      file
    });
    if (alreadyApplied) {
      mutationByPath.set(item.path, alreadyApplied);
      continue;
    }
    const result = input.store.upsertDocument({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      contextSourceId: source.id,
      sourceUri: sourceUri(source, item.path),
      path: item.path,
      title: file.title,
      mimeType: "text/markdown",
      content: file.body,
      metadata: fileMetadata(source, file),
      embeddingMode: writeEmbeddingMode,
      idempotencyKey: `vault:${source.id}:${item.path}:${file.entry.bodyHash}`
    });
    mutationByPath.set(item.path, entryFromMutation(file, result));
    created.push(item.path);
  }

  for (const item of plan.updates) {
    const file = filesByPath.get(item.path);
    if (!file) continue;
    const alreadyApplied = entryFromAlreadyAppliedDocument({
      store: input.store,
      source,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      path: item.path,
      file,
      documentId: item.documentId
    });
    if (alreadyApplied) {
      mutationByPath.set(item.path, alreadyApplied);
      continue;
    }
    const result = input.store.upsertDocument({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      contextSourceId: source.id,
      documentId: item.documentId,
      parentRevisionId: item.prior.currentRevisionId,
      sourceUri: sourceUri(source, item.path),
      path: item.path,
      title: file.title,
      mimeType: "text/markdown",
      content: file.body,
      metadata: fileMetadata(source, file),
      embeddingMode: writeEmbeddingMode,
      idempotencyKey: `vault:${source.id}:${item.path}:${file.entry.bodyHash}:${file.entry.frontmatterHash ?? "none"}`
    });
    mutationByPath.set(item.path, entryFromMutation(file, result));
    updated.push(item.path);
  }

  for (const item of plan.moves) {
    const file = filesByPath.get(item.toPath);
    if (!file) continue;
    const alreadyApplied = entryFromAlreadyAppliedDocument({
      store: input.store,
      source,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      path: item.toPath,
      file,
      documentId: item.documentId
    });
    if (alreadyApplied) {
      mutationByPath.set(item.toPath, alreadyApplied);
      continue;
    }
    const result = input.store.upsertDocument({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      contextSourceId: source.id,
      documentId: item.documentId,
      parentRevisionId: item.prior.currentRevisionId,
      sourceUri: sourceUri(source, item.toPath),
      path: item.toPath,
      title: file.title,
      mimeType: "text/markdown",
      content: file.body,
      metadata: fileMetadata(source, file),
      embeddingMode: writeEmbeddingMode,
      idempotencyKey: `vault:${source.id}:move:${item.fromPath}:${item.toPath}:${file.entry.bodyHash}`
    });
    mutationByPath.set(item.toPath, entryFromMutation(file, result));
    moved.push(`${item.fromPath}->${item.toPath}`);
  }

  for (const item of plan.archives) {
    if (archiveAlreadyApplied({
      store: input.store,
      source,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      documentId: item.documentId
    })) {
      continue;
    }
    input.store.archiveDocument({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      documentId: item.documentId,
      parentRevisionId: item.prior.currentRevisionId,
      idempotencyKey: `vault:${source.id}:archive:${item.path}:${item.prior.currentRevisionId ?? "none"}`
    });
    archived.push(item.path);
  }

  for (const file of walk.files) {
    const mutation = mutationByPath.get(file.path);
    if (mutation) {
      nextManifest[file.path] = mutation;
      continue;
    }
    const prior = (metadata.manifest ?? {})[file.path];
    if (prior) nextManifest[file.path] = prior;
  }

  // Eager embedding pass (PRD Phase 2): warm the semantic index for every document this sync
  // touched, up to the token budget, BEFORE the manifest/receipt write so the receipt reports real
  // counts. Runs only on stores with a vector backend; a 0 budget opts out. If this throws (queued
  // persistence failure surfaced by flush), the manifest is not yet written and a re-run converges.
  const touchedDocumentIds = Array.from(new Set(Array.from(mutationByPath.values()).map((entry) => entry.documentId)));
  const pendingEmbeddingChunks = deferEmbeddings
    ? Array.from(mutationByPath.values()).reduce((sum, entry) => sum + (entry.stableChunkKeys?.length ?? 0), 0)
    : 0;
  const embedBudget = input.embedBudgetTokens ?? DEFAULT_EAGER_EMBED_BUDGET_TOKENS;
  let eagerEmbed: EnsureDocumentEmbeddingsResult | undefined;
  if (!deferEmbeddings && embedBudget > 0 && touchedDocumentIds.length > 0 && input.store.ensureDocumentEmbeddings) {
    eagerEmbed = await input.store.ensureDocumentEmbeddings({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      documentIds: touchedDocumentIds,
      maxTokens: embedBudget
    });
  }

  const manifestHash = sha256(nextManifest);
  const updatedSource: ContextSource = {
    ...source,
    lastIndexedAt: new Date().toISOString(),
    metadata: {
      ...(source.metadata ?? {}),
      vaultSync: {
        ...metadata,
        schemaVersion: 1,
        branch: syncMode === "git" ? input.branch ?? metadata.branch : undefined,
        cacheDir: syncMode === "git" ? metadata.cacheDir ?? defaultVaultCacheDir(input.homeDir ?? homedir(), source.id) : undefined,
        syncMode,
        lastSyncedCommitSha: syncMode === "git" ? input.head ?? checkout.head : undefined,
        lastSyncedAt: new Date().toISOString(),
        manifestHash,
        manifest: nextManifest,
        skipped: skippedMap(walk)
      } satisfies VaultSyncMetadata
    }
  };
  input.store.appendContextSource(updatedSource);
  const receipt = input.store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_vault_sync",
    riskLevel: "write",
    status: "executed",
    outputHash: manifestHash,
    input: {
      contextSourceId: source.id,
      apply: true,
      created: created.length,
      updated: updated.length,
      moved: moved.length,
      archived: archived.length,
      skipped: walk.skipped.length,
      chunksReembedded: eagerEmbed?.embedded ?? 0,
      tokensEmbedded: eagerEmbed?.tokensEmbedded ?? 0,
      deferred: (eagerEmbed?.deferred ?? 0) + pendingEmbeddingChunks,
      embeddingPending: pendingEmbeddingChunks,
      warnings: [
        ...walk.warnings,
        ...plan.warnings.map((warning) => warning.code),
        ...(deferEmbeddings ? [`semantic embeddings deferred for ${pendingEmbeddingChunks} chunk(s); run hub docs embed-repair`] : []),
        ...(eagerEmbed?.warnings ?? [])
      ]
    }
  }));

  return {
    source: updatedSource,
    plan,
    walked: { root: walk.root, manifest: walk.manifest, skipped: walk.skipped, warnings: walk.warnings },
    applied: true,
    mutations: {
      created: created.length,
      updated: updated.length,
      moved: moved.length,
      archived: archived.length,
      skipped: walk.skipped.length,
      chunksReembedded: eagerEmbed?.embedded ?? 0,
      tokensEmbedded: eagerEmbed?.tokensEmbedded ?? 0,
      deferred: (eagerEmbed?.deferred ?? 0) + pendingEmbeddingChunks,
      embeddingPending: pendingEmbeddingChunks,
      warnings: walk.warnings.length + plan.warnings.length + (deferEmbeddings ? 1 : 0) + (eagerEmbed?.warnings.length ?? 0)
    },
    receipt,
    hooks: hookResults
  };
}

/**
 * Whether a status caller may see the per-note maps stored on the source: the sync manifest, the
 * skip list and the export manifest, all keyed by vault path. Those name every note in the vault,
 * including notes another seat marked private, so only the seats that administer the workspace
 * get them. No actor, an unknown actor and every other role get counts only.
 */
function mayReadVaultPathMaps(input: { store: HubStore; workspaceId: string; actorId?: string }): boolean {
  if (!input.actorId) return false;
  const role = resolveActorAccess(input.store.snapshot(), input.workspaceId, input.actorId).role;
  return role === "owner" || role === "admin";
}

function withoutKeys(value: unknown, keys: string[]): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const copy: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  for (const key of keys) delete copy[key];
  return copy;
}

/** A copy of the source with the path-keyed maps removed; every scalar field stays as it was. */
function withoutVaultPathMaps(source: ContextSource): ContextSource {
  if (!source.metadata) return source;
  const metadata: Record<string, unknown> = { ...source.metadata };
  if ("vaultSync" in metadata) metadata.vaultSync = withoutKeys(metadata.vaultSync, ["manifest", "skipped"]);
  if ("vaultExport" in metadata) metadata.vaultExport = withoutKeys(metadata.vaultExport, ["manifest"]);
  return { ...source, metadata: metadata as ContextSource["metadata"] };
}

export function vaultStatus(input: {
  store: HubStore;
  workspaceId: string;
  projectId?: string;
  contextSourceId?: string;
  repoUrl?: string;
  branch?: string;
  health?: boolean;
  actorId?: string;
  surface?: AgentSurface;
  staleAfterDays?: number;
  now?: string;
}): VaultStatusResult {
  const source = findVaultSource(input);
  const metadata = metadataFor(source);
  const exportNamespace = exportNamespaceOf(source);
  const exportRaw = source.metadata?.vaultExport as { manifest?: Record<string, unknown>; profile?: "obsidian" | "okf"; lastExportedAt?: string; lastExportCommitSha?: string } | undefined;
  let health: VaultStatusResult["health"];
  if (input.health) {
    if (!input.actorId) throw new Error("vault status --health requires an actorId.");
    // The dispatcher already refuses a scoped verb for an actor without an active seat; repeat it
    // here so a direct caller cannot get source-level skip counts for an actor that reads nothing.
    if (!resolveActorAccess(input.store.snapshot(), input.workspaceId, input.actorId).role) {
      throw new Error("vault status --health requires an actor with an active workspace seat.");
    }
    if (input.staleAfterDays !== undefined && (!Number.isInteger(input.staleAfterDays) || input.staleAfterDays <= 0)) {
      throw new Error("vault status --health requires --staleAfterDays to be a positive integer.");
    }
    const evaluatedAt = input.now ?? new Date().toISOString();
    // Use the pure assessment: the store wrapper persists a retrieval receipt even for a read.
    // Counts do not need the gardener's pairwise related-note suggestions.
    // Select by source AND actor so a health summary cannot count another seat's private notes.
    const assessments = assessDocumentLifecycle({
      dataset: input.store.snapshot(),
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface ?? "cli",
      contextSourceId: source.id,
      staleAfterDays: input.staleAfterDays,
      now: evaluatedAt
    });
    const skippedByReason: Record<string, number> = {};
    const knownReasons = new Set(["attachment", "canvas", "excalidraw", "embedded-attachment", "symlink", "too-large", "excluded-by-glob", "secret"]);
    for (const skipped of Object.values(metadata.skipped ?? {})) {
      // Only expose fixed reason codes and counts, never paths, details or arbitrary metadata.
      const reason = knownReasons.has(skipped.reason) ? skipped.reason : "other";
      skippedByReason[reason] = (skippedByReason[reason] ?? 0) + 1;
    }
    health = {
      basis: "last-synced",
      evaluatedAt,
      summary: {
        total: assessments.length,
        unresolvedLinks: assessments.reduce((count, item) => count + item.unresolvedLinkCount, 0),
        stale: assessments.filter((item) => item.isStale).length,
        needsReindex: assessments.filter((item) => item.needsReindex).length
      },
      skippedByReason: Object.fromEntries(Object.entries(skippedByReason).sort(([left], [right]) => left.localeCompare(right)))
    };
  }
  return {
    source: mayReadVaultPathMaps(input) ? source : withoutVaultPathMaps(source),
    manifestCount: Object.keys(metadata.manifest ?? {}).length,
    skippedCount: Object.keys(metadata.skipped ?? {}).length,
    lastSyncedAt: metadata.lastSyncedAt,
    lastSyncedCommitSha: metadata.lastSyncedCommitSha,
    manifestHash: metadata.manifestHash,
    syncMode: metadata.syncMode ?? "git",
    ...(health ? { health } : {}),
    export: exportNamespace
      ? {
          namespace: exportNamespace,
          profile: exportRaw?.profile,
          exportedCount: Object.keys(exportRaw?.manifest ?? {}).length,
          lastExportedAt: exportRaw?.lastExportedAt,
          lastExportCommitSha: exportRaw?.lastExportCommitSha
        }
      : undefined
  };
}
