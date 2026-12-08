import { splitObsidianFrontmatter, updateObsidianFrontmatter } from "./frontmatter.js";
import { buildObsidianLinkIndex, normalizeVaultPath, parseObsidianLinks, resolveObsidianLink, type ObsidianLinkIndex } from "./obsidian-links.js";
import { sha256 } from "./receipt.js";
import { encodeMarkdownLinkComponent, encodeMarkdownLinkPath } from "./markdown-link-encoding.js";

// hub → vault write-back, the inverse of vault-reconcile's one-way vault→hub mirror. The hub owns
// EXACTLY ONE namespace folder inside the vault (default "serai"); everything outside it remains
// vault-owned and is never written or deleted by an export. The vault→hub sync excludes the same
// namespace, so an exported note can never round-trip back into the hub as a source-managed twin.

export const DEFAULT_VAULT_EXPORT_NAMESPACE = "serai";
export const VAULT_EXPORT_FRONTMATTER_KEY = "serai_document_id";

export type VaultExportProfile = "obsidian" | "okf";
export type VaultExportArtifactKind = "document" | "index" | "log";

export interface VaultExportDocument {
  documentId: string;
  path: string;
  title: string;
  content: string;
  type?: string;
}

export interface VaultExportManifestEntry {
  documentId?: string;
  artifactKind?: VaultExportArtifactKind;
  // Hash of the RENDERED file content (frontmatter included) — comparing it against the on-disk
  // file detects external hand-edits inside the hub-owned namespace.
  contentHash: string;
}

export type VaultExportManifest = Record<string, VaultExportManifestEntry>;

export interface VaultExportWrite {
  path: string;
  documentId?: string;
  artifactKind?: VaultExportArtifactKind;
  content: string;
  contentHash: string;
  reason: "create" | "update";
}

export interface VaultExportDelete {
  path: string;
  documentId?: string;
}

export interface VaultExportPlanSkip {
  path: string;
  documentId?: string;
  reason: string;
  detail?: string;
}

export interface VaultExportPlanWarning {
  code: string;
  message: string;
  path?: string;
}

export interface VaultExportPlan {
  namespace: string;
  writes: VaultExportWrite[];
  deletes: VaultExportDelete[];
  skips: VaultExportPlanSkip[];
  warnings: VaultExportPlanWarning[];
  aborted: boolean;
  nextManifest: VaultExportManifest;
  summary: {
    writes: number;
    deletes: number;
    unchanged: number;
    skips: number;
    warnings: number;
  };
}

export interface PlanVaultExportInput {
  namespace?: string;
  profile?: VaultExportProfile;
  documents: VaultExportDocument[];
  storedManifest?: VaultExportManifest;
  // On-disk content hashes of files currently under the namespace (vault-relative paths). Used to
  // turn external hand-edits into explicit warnings before the export overwrites them.
  currentFiles?: Record<string, { contentHash: string }>;
  // Lifts the mass-delete guard, mirroring vault sync's --full.
  full?: boolean;
}

export function assertSafeExportNamespace(namespace: string): string {
  const trimmed = namespace.trim();
  const normalized = normalizeVaultPath(trimmed);
  if (!normalized || normalized !== trimmed || trimmed.includes("/") || trimmed.startsWith(".")) {
    throw new Error(`Unsafe vault export namespace: ${JSON.stringify(namespace)}. Use a single plain folder name like "serai".`);
  }
  return trimmed;
}

// Render a hub document as an Obsidian/OKF note: body preserved except for the optional OKF
// wiki-link → Markdown-link normalization, frontmatter round-tripped with the hub identity key
// injected so a re-import or audit can always map the file back to its document.
// Deterministic (no timestamps) so unchanged documents hash identically across exports.
export function renderVaultExportDocument(
  document: VaultExportDocument,
  options: { profile?: VaultExportProfile; linkIndex?: ObsidianLinkIndex } = {}
): string {
  const profile = options.profile ?? "obsidian";
  const content = profile === "okf" && options.linkIndex
    ? rewriteWikiLinksToMarkdown(document.content, document, options.linkIndex)
    : document.content;
  return updateObsidianFrontmatter(content, {
    set: {
      [VAULT_EXPORT_FRONTMATTER_KEY]: document.documentId,
      ...(profile === "okf" ? { type: document.type?.trim() || "Document", title: document.title } : {})
    }
  });
}

function vaultDirname(path: string): string {
  const parts = path.split("/").filter(Boolean);
  parts.pop();
  return parts.join("/");
}

function relativeVaultPath(fromPath: string, toPath: string): string {
  const from = vaultDirname(fromPath).split("/").filter(Boolean);
  const to = toPath.split("/").filter(Boolean);
  while (from.length > 0 && to.length > 0 && from[0] === to[0]) {
    from.shift();
    to.shift();
  }
  return [...from.map(() => ".."), ...to].join("/") || toPath.split("/").filter(Boolean).pop() || toPath;
}

function markdownLinkTarget(fromPath: string, toPath: string, anchor?: string, anchorKind?: "heading" | "block"): string {
  const path = encodeMarkdownLinkPath(relativeVaultPath(fromPath, toPath));
  if (!anchor) return path;
  const prefix = anchorKind === "block" ? "^" : "";
  return `${path}#${prefix}${encodeMarkdownLinkComponent(anchor)}`;
}

function markdownLinkLabel(document: VaultExportDocument, fallback: string): string {
  return (document.title || fallback).replace(/]/g, "\\]");
}

function rewriteWikiLinksToMarkdown(content: string, document: VaultExportDocument, linkIndex: ObsidianLinkIndex): string {
  const parsed = splitObsidianFrontmatter(content);
  const links = parseObsidianLinks(parsed.body).filter((link) => link.kind === "wiki").reverse();
  if (links.length === 0) return content;
  const documentsByPath = new Map(linkIndex.entries.map((entry) => [entry.path, entry]));
  let body = parsed.body;
  for (const link of links) {
    const resolved = resolveObsidianLink(linkIndex, document.path, link);
    if (resolved.status !== "resolved") continue;
    const target = markdownLinkTarget(document.path, resolved.path, resolved.anchor, resolved.anchorKind);
    const label = link.label ?? documentsByPath.get(resolved.path)?.title ?? link.documentTarget ?? resolved.path;
    const replacement = `${link.embedded ? "!" : ""}[${label.replace(/]/g, "\\]")}](${target})`;
    body = `${body.slice(0, link.position)}${replacement}${body.slice(link.position + link.raw.length)}`;
  }
  if (parsed.raw === null) return body;
  return `---\n${parsed.raw}\n---\n${body}`;
}

function renderOkfIndex(documents: VaultExportDocument[]): string {
  const body = [
    "# Serai Knowledge Index",
    "",
    "Hub-authored knowledge exported as an OKF-compatible Markdown bundle.",
    "",
    ...documents
      .slice()
      .sort((left, right) => left.path.localeCompare(right.path))
      .map((document) => `- [${markdownLinkLabel(document, document.path)}](${encodeMarkdownLinkPath(document.path)})`)
  ].join("\n");
  return updateObsidianFrontmatter(`${body}\n`, { set: { title: "Serai Knowledge Index" } });
}

function renderOkfLog(documents: VaultExportDocument[]): string {
  const body = [
    "# Serai Knowledge Log",
    "",
    "This deterministic log lists the current hub-authored OKF concepts in the export bundle. Serai receipts remain the authoritative audit trail.",
    "",
    ...documents
      .slice()
      .sort((left, right) => left.path.localeCompare(right.path))
      .map((document) => `- ${document.documentId}: ${document.path}`)
  ].join("\n");
  return updateObsidianFrontmatter(`${body}\n`, { set: { title: "Serai Knowledge Log" } });
}

function exportPathFor(namespace: string, documentPath: string): string | undefined {
  const normalized = normalizeVaultPath(documentPath);
  if (!normalized || normalized.startsWith(".")) return undefined;
  // Markdown destinations use encodeURIComponent, which rejects lone UTF-16 surrogates.
  // Reject such paths here so one malformed store value cannot abort the entire OKF index.
  try {
    encodeMarkdownLinkPath(normalized);
  } catch {
    return undefined;
  }
  return `${namespace}/${normalized}`;
}

export function planVaultExport(input: PlanVaultExportInput): VaultExportPlan {
  const namespace = assertSafeExportNamespace(input.namespace ?? DEFAULT_VAULT_EXPORT_NAMESPACE);
  const profile = input.profile ?? "obsidian";
  const stored = input.storedManifest ?? {};
  const currentFiles = input.currentFiles ?? {};
  const writes: VaultExportWrite[] = [];
  const deletes: VaultExportDelete[] = [];
  const skips: VaultExportPlanSkip[] = [];
  const warnings: VaultExportPlanWarning[] = [];
  const nextManifest: VaultExportManifest = {};
  let unchanged = 0;

  // Generated navigation/history files own these two root paths. Refuse the whole plan before
  // choosing writes or deletions: otherwise their later writes silently replace an authored note
  // (including a note already exported under the Obsidian profile). --full cannot make this safe.
  // Compared case-insensitively: on a case-insensitive vault checkout (the macOS and Windows
  // default) `Index.md` and the generated `index.md` are the same file, and OKF readers fold case
  // when they recognise reserved files (see reservedOkfFile).
  if (profile === "okf") {
    const reservedPaths = new Set([`${namespace}/index.md`, `${namespace}/log.md`].map((path) => path.toLowerCase()));
    for (const document of input.documents) {
      const path = exportPathFor(namespace, document.path);
      if (!path || !reservedPaths.has(path.toLowerCase())) continue;
      skips.push({ path, documentId: document.documentId, reason: "reserved-path" });
      warnings.push({
        code: "reserved-path-collision",
        message: `Document ${document.documentId} maps to ${path}, which the OKF export reserves for a generated file. Change the document path or use the Obsidian profile.`,
        path
      });
    }
    if (warnings.length > 0) {
      return {
        namespace, writes, deletes, skips, warnings, aborted: true,
        nextManifest: { ...stored },
        summary: { writes: 0, deletes: 0, unchanged: 0, skips: skips.length, warnings: warnings.length }
      };
    }
  }

  const seenPaths = new Set<string>();
  const exportableDocuments: VaultExportDocument[] = [];
  const linkIndex = profile === "okf"
    ? buildObsidianLinkIndex(input.documents.map((document) => ({ documentId: document.documentId, path: document.path, title: document.title })))
    : undefined;

  const planRenderedFile = (
    path: string,
    content: string,
    entry: Omit<VaultExportManifestEntry, "contentHash">,
    write: Omit<VaultExportWrite, "content" | "contentHash" | "reason">
  ): void => {
    const contentHash = sha256(content);
    const prior = stored[path];
    nextManifest[path] = { ...entry, contentHash };
    const onDisk = currentFiles[path];
    if (prior && onDisk && onDisk.contentHash !== prior.contentHash) {
      warnings.push({
        code: "external-edit-overwritten",
        message: `File ${path} was hand-edited inside the hub-owned namespace; the export overwrites it (the hub document is the source of truth there).`,
        path
      });
    }
    if (prior && prior.contentHash === contentHash && onDisk && onDisk.contentHash === contentHash) {
      unchanged += 1;
      return;
    }
    writes.push({ ...write, content, contentHash, reason: prior ? "update" : "create" });
  };

  for (const document of input.documents) {
    const path = exportPathFor(namespace, document.path);
    if (!path) {
      skips.push({ path: document.path, documentId: document.documentId, reason: "unsafe-path" });
      continue;
    }
    if (seenPaths.has(path)) {
      skips.push({ path, documentId: document.documentId, reason: "duplicate-path", detail: "Another exported document already renders to this file." });
      continue;
    }
    let content: string;
    try {
      content = renderVaultExportDocument(document, { profile, linkIndex });
    } catch (err) {
      skips.push({ path, documentId: document.documentId, reason: "render-failed", detail: err instanceof Error ? err.message : String(err) });
      continue;
    }
    seenPaths.add(path);
    exportableDocuments.push(document);
    planRenderedFile(
      path,
      content,
      { documentId: document.documentId, artifactKind: "document" },
      { path, documentId: document.documentId, artifactKind: "document" }
    );
  }

  if (profile === "okf") {
    planRenderedFile(
      `${namespace}/index.md`,
      renderOkfIndex(exportableDocuments),
      { artifactKind: "index" },
      { path: `${namespace}/index.md`, artifactKind: "index" }
    );
    planRenderedFile(
      `${namespace}/log.md`,
      renderOkfLog(exportableDocuments),
      { artifactKind: "log" },
      { path: `${namespace}/log.md`, artifactKind: "log" }
    );
  }

  for (const [path, entry] of Object.entries(stored)) {
    if (nextManifest[path]) continue;
    // Only ever delete inside the namespace, even if a corrupted manifest names a foreign path.
    if (!path.startsWith(`${namespace}/`)) {
      warnings.push({ code: "manifest-foreign-path", message: `Manifest entry ${path} lies outside ${namespace}/; left untouched.`, path });
      continue;
    }
    deletes.push({ path, documentId: entry.documentId });
  }

  const storedCount = Object.keys(stored).length;
  let aborted = false;
  // Mass-delete guard, mirroring vault sync's mass-archive guard: deleting >=10 files or >=50% of
  // the previously exported set in one non---full export smells like a scoping mistake, not intent.
  if (!input.full && storedCount > 0 && deletes.length > 0 && (deletes.length >= 10 || deletes.length / storedCount >= 0.5)) {
    aborted = true;
    warnings.push({
      code: "mass-delete-guard",
      message: `Export planned ${deletes.length}/${storedCount} deletions; refusing without --full.`
    });
  }

  return {
    namespace,
    writes,
    deletes,
    skips,
    warnings,
    aborted,
    nextManifest,
    summary: {
      writes: writes.length,
      deletes: deletes.length,
      unchanged,
      skips: skips.length,
      warnings: warnings.length
    }
  };
}
