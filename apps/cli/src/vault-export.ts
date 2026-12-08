import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import * as hostPath from "node:path";
import { dirname, join, relative } from "node:path";
import {
  assertSafeExportNamespace,
  createReceipt,
  DEFAULT_VAULT_EXPORT_NAMESPACE,
  planVaultExport,
  sha256,
  type ContextSource,
  type HubStore,
  type ToolCallReceipt,
  type VaultExportDocument,
  type VaultExportManifest,
  type VaultExportPlan,
  type VaultExportProfile
} from "@serai/core";
import { defaultVaultCacheDir, ensureVaultCheckout, gitCommitNamespace, gitCurrentBranch, gitHead, gitPushHead } from "./vault-git.js";
import { findVaultSource, vaultLocationRequiredMessage, vaultSyncMetadataFor } from "./vault-sync.js";

export interface VaultExportInput {
  store: HubStore;
  workspaceId: string;
  projectId?: string;
  actorId: string;
  contextSourceId?: string;
  repoUrl?: string;
  vaultRoot?: string;
  branch?: string;
  namespace?: string;
  exportProfile?: VaultExportProfile;
  apply?: boolean;
  full?: boolean;
  noPush?: boolean;
  homeDir?: string;
}

export interface VaultExportMetadata {
  schemaVersion: 1;
  namespace: string;
  profile?: VaultExportProfile;
  manifest?: VaultExportManifest;
  manifestHash?: string;
  lastExportedAt?: string;
  lastExportCommitSha?: string;
}

export interface VaultExportResult {
  source: ContextSource;
  plan: VaultExportPlan;
  applied: boolean;
  root: string;
  committed?: boolean;
  pushed?: boolean;
  receipt?: ToolCallReceipt;
}

export function vaultExportMetadataFor(source: ContextSource): VaultExportMetadata | undefined {
  const raw = source.metadata?.vaultExport;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const partial = raw as Partial<VaultExportMetadata>;
  if (typeof partial.namespace !== "string" || !partial.namespace.trim()) return undefined;
  const profile = partial.profile === "okf" || partial.profile === "obsidian" ? partial.profile : undefined;
  return { schemaVersion: 1, ...partial, namespace: partial.namespace.trim(), profile };
}

function checkoutRootForExport(
  input: VaultExportInput,
  source: ContextSource
): { root: string; head?: string } {
  const metadata = vaultSyncMetadataFor(source);
  if ((metadata.syncMode ?? "git") === "folder") {
    if (input.vaultRoot) return { root: input.vaultRoot };
    if (input.repoUrl) return { root: input.repoUrl };
    throw new Error(vaultLocationRequiredMessage({ verb: "vault export", sourceId: source.id, syncMode: "folder" }));
  }
  if (input.vaultRoot) return { root: input.vaultRoot, head: gitHead(input.vaultRoot) };
  const cacheDir = metadata.cacheDir ?? defaultVaultCacheDir(input.homeDir ?? homedir(), source.id);
  if (input.repoUrl) return ensureVaultCheckout({ repoUrl: input.repoUrl, cacheDir, branch: input.branch ?? metadata.branch });
  if (existsSync(cacheDir)) return { root: cacheDir, head: gitHead(cacheDir) };
  throw new Error(vaultLocationRequiredMessage({ verb: "vault export", sourceId: source.id, syncMode: "git" }));
}

// On-disk content hashes of everything currently inside the hub-owned namespace, so the planner
// can flag hand-edits before overwriting them. Hashes the utf8 string (same input shape as the
// planner's sha256 over rendered content) — byte-identical files compare equal.
function walkNamespaceFiles(root: string, namespace: string): Record<string, { contentHash: string }> {
  const out: Record<string, { contentHash: string }> = {};
  const base = join(root, namespace);
  if (!existsSync(base)) return out;
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      out[relative(root, abs).replace(/\\/g, "/")] = { contentHash: sha256(readFileSync(abs, "utf8")) };
    }
  };
  visit(base);
  return out;
}

// Hub-authored documents only: anything managed by ANY obsidian-vault context source is a mirror of
// vault content and must never be re-exported (round-trip). Other source-managed kinds (mcp-resource,
// manual-upload) export fine — they are hub knowledge the operator wants visible in the vault.
function exportableDocuments(input: VaultExportInput): VaultExportDocument[] {
  const inventory = input.store.listDocuments({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: "cli",
    status: "active"
  });
  const snapshot = input.store.snapshot();
  const vaultSourceIds = new Set(snapshot.contextSources.filter((item) => item.type === "obsidian-vault").map((item) => item.id));
  const revisionsById = new Map(snapshot.documentRevisions.map((revision) => [revision.id, revision]));
  const documents: VaultExportDocument[] = [];
  for (const document of inventory.documents) {
    if (document.contextSourceId && vaultSourceIds.has(document.contextSourceId)) continue;
    if (document.kind !== "markdown") continue;
    const revision = revisionsById.get(document.currentRevisionId);
    if (!revision) continue;
    documents.push({ documentId: document.id, path: document.path, title: document.title, content: revision.content, type: "Document" });
  }
  return documents;
}

/**
 * Resolve a plan path under the checkout and refuse anything outside the export namespace folder.
 * The boundary is the namespace root followed by the PLATFORM separator: `resolve()` returns
 * backslash paths on Windows, where a hard-coded `/` matched nothing and every nested write was
 * refused as an escape (issue #330). Requiring the separator keeps a sibling such as `serai-old`
 * outside. The path module is a parameter so the win32 rule is testable as data.
 */
export function resolveInsideExportNamespace(
  checkoutRoot: string,
  namespace: string,
  rel: string,
  pathApi: Pick<typeof hostPath, "join" | "resolve" | "sep"> = hostPath
): string {
  const namespaceRoot = pathApi.resolve(pathApi.join(checkoutRoot, namespace));
  const abs = pathApi.resolve(pathApi.join(checkoutRoot, rel));
  if (abs !== namespaceRoot && !abs.startsWith(`${namespaceRoot}${pathApi.sep}`)) {
    throw new Error(`Vault export path escapes the ${namespace}/ namespace: ${rel}`);
  }
  return abs;
}

export function exportVaultDocuments(input: VaultExportInput): VaultExportResult {
  const source = findVaultSource(input);
  const syncMode = vaultSyncMetadataFor(source).syncMode ?? "git";
  const existingExport = vaultExportMetadataFor(source);
  if (input.namespace && existingExport && assertSafeExportNamespace(input.namespace) !== existingExport.namespace) {
    throw new Error(
      `Vault export namespace is sticky once set (currently "${existingExport.namespace}"); changing it would orphan the previously exported files. Delete the old namespace manually first.`
    );
  }
  const namespace = assertSafeExportNamespace(input.namespace ?? existingExport?.namespace ?? DEFAULT_VAULT_EXPORT_NAMESPACE);
  const profile = input.exportProfile ?? existingExport?.profile ?? "obsidian";
  const checkout = checkoutRootForExport(input, source);
  const documents = exportableDocuments(input);
  const currentFiles = walkNamespaceFiles(checkout.root, namespace);
  const plan = planVaultExport({
    namespace,
    profile,
    documents,
    storedManifest: existingExport?.manifest ?? {},
    currentFiles,
    full: input.full
  });

  if (!input.apply) {
    return { source, plan, applied: false, root: checkout.root };
  }
  if (plan.aborted) {
    const reasons = plan.warnings
      .map((warning) => `${warning.code}${warning.path ? ` (${warning.path})` : ""}`)
      .join(", ");
    throw new Error(`Vault export plan aborted; refusing to apply.${reasons ? ` Reasons: ${reasons}.` : ""}`);
  }

  // --vaultRoot points at the operator's OWN checkout (the cache path hard-resets to
  // origin/<branch> before any write, so its HEAD always IS the target). gitPushHead pushes
  // HEAD:refs/heads/<target>, so an operator checkout sitting on another branch would publish
  // that branch's entire local history onto the target ref. Refuse before touching the tree.
  if (syncMode === "git" && input.vaultRoot && !input.noPush) {
    const target = input.branch ?? vaultSyncMetadataFor(source).branch;
    if (target) {
      const current = gitCurrentBranch(checkout.root);
      if (current !== target) {
        throw new Error(
          `Vault export refusing to apply: --vaultRoot checkout is on ${current && current !== "HEAD" ? `branch "${current}"` : "a detached HEAD"} but the push target is "${target}". Check out ${target} first, or pass --noPush to commit locally without pushing.`
        );
      }
    }
  }

  const freshSource = input.store.snapshot().contextSources.find((item) => item.id === source.id);
  const freshExport = freshSource ? vaultExportMetadataFor(freshSource) : existingExport;
  if ((freshExport?.manifestHash ?? "") !== (existingExport?.manifestHash ?? "")) {
    throw new Error("Vault export manifest changed while planning; re-run export to avoid clobbering concurrent work.");
  }

  // Every filesystem touch is confined to the namespace folder, even against a corrupted plan or
  // manifest — the resolve() containment check is the hard guarantee behind "hub owns ONE folder".
  const insideNamespace = (rel: string): string => resolveInsideExportNamespace(checkout.root, namespace, rel);
  for (const write of plan.writes) {
    const abs = insideNamespace(write.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, write.content, "utf8");
  }
  for (const del of plan.deletes) {
    rmSync(insideNamespace(del.path), { force: true });
  }

  const committed = syncMode === "git" && (plan.writes.length > 0 || plan.deletes.length > 0)
    ? gitCommitNamespace(checkout.root, namespace, `serai: export ${plan.writes.length} note(s), delete ${plan.deletes.length} from ${namespace}/`)
    : false;
  // Push runs on every apply (not just commits): a prior run that committed but failed to push
  // re-converges here, and pushing an up-to-date branch is a no-op. The push must succeed BEFORE
  // the manifest persists — a cache checkout's next sync hard-resets to origin, so an unpushed
  // export commit would be silently destroyed while the manifest claims it exists.
  const pushed = syncMode === "git" && !input.noPush;
  if (pushed) gitPushHead(checkout.root, input.branch ?? vaultSyncMetadataFor(source).branch);

  const now = new Date().toISOString();
  const updatedSource: ContextSource = {
    ...source,
    metadata: {
      ...(source.metadata ?? {}),
      vaultExport: {
        schemaVersion: 1,
        namespace,
        profile,
        manifest: plan.nextManifest,
        manifestHash: sha256(plan.nextManifest),
        lastExportedAt: now,
        lastExportCommitSha: syncMode === "git" ? gitHead(checkout.root) : undefined
      } satisfies VaultExportMetadata
    }
  };
  input.store.appendContextSource(updatedSource);
  const receipt = input.store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_vault_export",
    riskLevel: "write",
    status: "executed",
    outputHash: sha256(plan.nextManifest),
    input: {
      contextSourceId: source.id,
      namespace,
      profile,
      apply: true,
      writes: plan.writes.length,
      deletes: plan.deletes.length,
      unchanged: plan.summary.unchanged,
      skipped: plan.skips.length,
      committed,
      pushed,
      warnings: plan.warnings.map((warning) => warning.code)
    }
  }));

  return { source: updatedSource, plan, applied: true, root: checkout.root, committed, pushed, receipt };
}
