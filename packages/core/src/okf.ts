import type { MemoryRecord } from "./types/entities/memory-goals-facts.js";
import { splitObsidianFrontmatter, updateObsidianFrontmatter } from "./frontmatter.js";
import { normalizeVaultPath, parseObsidianLinks } from "./obsidian-links.js";
import type { ParsedObsidianLink } from "./obsidian-links.js";
import { encodeMarkdownLinkComponent, encodeMarkdownLinkPath } from "./markdown-link-encoding.js";

// OKF (Open Knowledge Format) v0.1 — Google's vendor-neutral spec for representing knowledge as a
// directory of markdown files with YAML frontmatter (GoogleCloudPlatform/knowledge-catalog). This
// module is the format CORE: a *bidirectional* renderer/parser that every higher layer (the optional
// "wiki" memory backend, the document vault export, the two-way sync) routes through, so there is
// exactly one place that knows the OKF rules and exactly one place that knows how Serai's memory
// semantics (confidence / validity window / supersession / scope) survive as frontmatter.
//
// Spec essentials encoded here:
//   - The ONLY required frontmatter field on a concept document is `type` (a free, uncontrolled
//     string). Everything else is optional, and consumers MUST tolerate missing/unknown keys.
//   - Two reserved filenames at any directory level — `index.md` (navigation) and `log.md` (history)
//     — are NOT concept documents and carry no `type`.
//   - A concept's identity is its bundle-relative path minus the `.md` suffix (no slug/UUID field).
//   - Cross-links are standard markdown path links, recommended bundle-absolute (`/a/b.md`) because
//     they survive moves. These also resolve as real links in Obsidian's graph, so an OKF bundle is
//     a valid Obsidian vault.

export const OKF_SPEC_VERSION = "0.1";
export const OKF_REQUIRED_FRONTMATTER_KEY = "type" as const;
export const OKF_INDEX_FILENAME = "index.md";
export const OKF_LOG_FILENAME = "log.md";
export const OKF_RESERVED_FILENAMES = new Set([OKF_INDEX_FILENAME, OKF_LOG_FILENAME]);

// Recognized OKF optional fields. Anything else parsed from frontmatter is preserved as `custom` so
// round-tripping never drops producer-defined keys (the spec requires consumers preserve them).
const OKF_KNOWN_FIELDS = new Set([OKF_REQUIRED_FRONTMATTER_KEY, "title", "description", "resource", "tags", "timestamp"]);

// Serai memory semantics are carried as namespaced custom frontmatter keys. They are "unknown extra
// keys" to any other OKF consumer (which ignores them) but let the hub reconstruct a MemoryRecord
// from a vault note on import. The `serai_` prefix keeps them visually distinct in Obsidian's
// property panel and collision-free with OKF/Obsidian-native keys.
export const SERAI_MEMORY_FRONTMATTER = {
  id: "serai_memory_id",
  namespace: "serai_namespace",
  subject: "serai_subject",
  source: "serai_source",
  confidence: "serai_confidence",
  scope: "serai_scope",
  workspaceId: "serai_workspace_id",
  projectId: "serai_project_id",
  validAt: "serai_valid_at",
  validUntil: "serai_valid_until",
  invalidAt: "serai_invalid_at",
  supersedes: "serai_supersedes",
  createdAt: "serai_created_at"
} as const;

// Default `type` for a memory rendered as an OKF concept. Callers may override (e.g. "Decision",
// "Fact") so the vault can present richer typing; consumers tolerate any value.
export const OKF_MEMORY_DEFAULT_TYPE = "Memory";

export interface OkfDocumentInput {
  type: string;
  title?: string;
  description?: string;
  resource?: string;
  tags?: string[];
  // ISO 8601 datetime of last meaningful change.
  timestamp?: string;
  // Producer-defined extra frontmatter keys (e.g. the serai_* memory keys). Preserved verbatim.
  custom?: Record<string, unknown>;
  // Markdown body (no frontmatter fence — this module owns the fence).
  body: string;
}

export interface OkfConceptDocument {
  // Bundle-relative identity (path minus `.md`); undefined when parsed without a known path.
  conceptId?: string;
  type: string;
  title?: string;
  description?: string;
  resource?: string;
  tags: string[];
  timestamp?: string;
  custom: Record<string, unknown>;
  body: string;
  issues: OkfValidationIssue[];
}

export interface OkfValidationIssue {
  code: "missing-type" | "non-string-type" | "frontmatter-parse-error" | "reserved-filename-has-frontmatter";
  message: string;
  severity: "error" | "warning";
}

export type OkfReservedKind = "index" | "log";

function basename(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}

// The concept ID is the normalized bundle-relative path with the `.md` suffix removed. `tables/users.md`
// → `tables/users`. Returns undefined for paths that normalize away (empty / dot-prefixed / unsafe).
export function conceptIdFromPath(path: string): string | undefined {
  const normalized = normalizeVaultPath(path);
  if (!normalized || normalized.startsWith(".")) return undefined;
  return normalized.replace(/\.md$/i, "");
}

// Detect the two reserved filenames at any directory level. Reserved files are navigation/history,
// not concept documents, so producers must not give them a `type` and consumers must not treat them
// as concepts.
export function reservedOkfFile(path: string): OkfReservedKind | undefined {
  const name = basename(normalizeVaultPath(path) ?? path).toLowerCase();
  if (name === OKF_INDEX_FILENAME) return "index";
  if (name === OKF_LOG_FILENAME) return "log";
  return undefined;
}

// Render a concept document to OKF markdown. `type` is required and must be a non-empty string; the
// optional fields and custom keys are emitted in a stable order (so unchanged input hashes identically
// across renders — important for the export manifest's hand-edit detection). Empty values are dropped
// by the frontmatter writer, EXCEPT `type`, which we guard before delegating.
export function renderOkfDocument(input: OkfDocumentInput): string {
  const type = typeof input.type === "string" ? input.type.trim() : "";
  if (!type) {
    throw new Error("renderOkfDocument: `type` is required and must be a non-empty string (OKF v0.1 §required field).");
  }
  // Deterministic key order: required first, then the recognized OKF optionals, then custom keys in
  // their own insertion order.
  const set: Record<string, unknown> = { [OKF_REQUIRED_FRONTMATTER_KEY]: type };
  if (input.title !== undefined) set.title = input.title;
  if (input.description !== undefined) set.description = input.description;
  if (input.resource !== undefined) set.resource = input.resource;
  if (input.tags !== undefined) set.tags = input.tags;
  if (input.timestamp !== undefined) set.timestamp = input.timestamp;
  for (const [key, value] of Object.entries(input.custom ?? {})) {
    if (key === OKF_REQUIRED_FRONTMATTER_KEY) continue; // never let a custom key shadow the required field
    set[key] = value;
  }
  // Reuse the Obsidian frontmatter writer (parse → mutate → re-emit), starting from a frontmatter-less
  // body so it simply prepends our block. It drops undefined/null/empty values for us.
  return updateObsidianFrontmatter(input.body ?? "", { set });
}

// Parse OKF markdown into a structured concept. Tolerant by design (OKF consumers MUST NOT reject a
// document for missing/unknown fields): problems are reported as `issues`, never thrown. Pass `path`
// to populate the concept ID. Reserved files (index.md/log.md) should be detected via reservedOkfFile
// before calling this — they have no `type` and would otherwise report a (benign) missing-type issue.
export function parseOkfDocument(markdown: string, opts?: { path?: string }): OkfConceptDocument {
  const parsed = splitObsidianFrontmatter(markdown);
  const issues: OkfValidationIssue[] = [];
  const data = parsed.data ?? {};
  if (parsed.parseError) {
    issues.push({ code: "frontmatter-parse-error", severity: "warning", message: parsed.parseError });
  }

  const rawType = data[OKF_REQUIRED_FRONTMATTER_KEY];
  let type = "";
  if (rawType === undefined || rawType === null || rawType === "") {
    issues.push({ code: "missing-type", severity: "error", message: "OKF concept document is missing the required `type` field." });
  } else if (typeof rawType !== "string") {
    issues.push({ code: "non-string-type", severity: "error", message: "OKF `type` must be a string." });
    type = String(rawType);
  } else {
    type = rawType;
  }

  const custom: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (!OKF_KNOWN_FIELDS.has(key)) custom[key] = value;
  }

  const tags = Array.isArray(data.tags)
    ? data.tags.filter((t): t is string => typeof t === "string")
    : typeof data.tags === "string"
      ? [data.tags]
      : [];

  return {
    conceptId: opts?.path ? conceptIdFromPath(opts.path) : undefined,
    type,
    title: typeof data.title === "string" ? data.title : undefined,
    description: typeof data.description === "string" ? data.description : undefined,
    resource: typeof data.resource === "string" ? data.resource : undefined,
    tags,
    timestamp: typeof data.timestamp === "string" ? data.timestamp : undefined,
    custom,
    body: parsed.body,
    issues
  };
}

// Producer-side conformance check: does this markdown satisfy the one hard OKF requirement? Returns
// the (possibly empty) issue list. `error`-severity issues mean a non-conformant document.
export function validateOkfDocument(markdown: string, opts?: { path?: string }): OkfValidationIssue[] {
  if (opts?.path) {
    const reserved = reservedOkfFile(opts.path);
    if (reserved) {
      // Reserved files must NOT carry frontmatter. Flag it but don't hard-fail consumers.
      const parsed = splitObsidianFrontmatter(markdown);
      return parsed.raw !== null
        ? [{ code: "reserved-filename-has-frontmatter", severity: "warning", message: `${reserved}.md is a reserved navigation/history file and should not carry frontmatter.` }]
        : [];
    }
  }
  return parseOkfDocument(markdown, opts).issues;
}

// --- Cross-link conversion ---------------------------------------------------------------------

export interface OkfLinkResolver {
  // Map a parsed Obsidian link to the bundle-relative path of its target (with or without the leading
  // slash / `.md`; this function normalizes). Return undefined to leave the link unresolved.
  (link: ParsedObsidianLink): string | undefined;
}

export interface WikilinkConversion {
  body: string;
  // Links that could not be resolved to a bundle path (left as plain text label).
  unresolved: string[];
  // Block references (`^block`) dropped during conversion — the single OKF-lossy wikilink feature.
  droppedBlockRefs: string[];
}

function toBundleAbsolute(path: string): string {
  const normalized = normalizeVaultPath(path) ?? path.replace(/^\/+/, "");
  const withExt = /\.md$/i.test(normalized) ? normalized : `${normalized}.md`;
  return `/${withExt}`;
}

// Rewrite Obsidian `[[wikilinks]]` into OKF/markdown path links, resolving targets via `resolve`.
// Standard markdown links are left untouched (already OKF-shaped). Heading anchors are preserved as
// `#heading`; block references (`^block`) have no markdown equivalent and are dropped (reported in
// `droppedBlockRefs`). Replacements are applied right-to-left by source position so offsets stay valid.
export function wikilinksToOkfLinks(body: string, resolve: OkfLinkResolver): WikilinkConversion {
  const links = parseObsidianLinks(body)
    .filter((l) => l.kind === "wiki")
    .sort((a, b) => b.position - a.position);
  const unresolved: string[] = [];
  const droppedBlockRefs: string[] = [];
  let out = body;

  for (const link of links) {
    const targetPath = resolve(link);
    const label = link.label ?? (link.documentTarget || link.target);
    let replacement: string;
    if (!targetPath) {
      unresolved.push(link.raw);
      replacement = label; // degrade to plain text rather than emit a broken link
    } else {
      let anchor = "";
      if (link.anchor && link.anchorKind === "heading") {
        anchor = `#${encodeMarkdownLinkComponent(link.anchor)}`;
      } else if (link.anchor && link.anchorKind === "block") {
        droppedBlockRefs.push(link.raw);
      }
      const href = `${encodeMarkdownLinkPath(toBundleAbsolute(targetPath))}${anchor}`;
      const prefix = link.embedded ? "!" : "";
      replacement = `${prefix}[${label}](${href})`;
    }
    out = out.slice(0, link.position) + replacement + out.slice(link.position + link.raw.length);
  }

  return { body: out, unresolved, droppedBlockRefs };
}

// --- Memory <-> OKF mapping --------------------------------------------------------------------

// Folder-safe slug for a memory subject used in its vault filename. Lowercase, non-alphanumerics to
// hyphens, collapsed. Falls back to the memory id when a subject slugs to empty.
export function slugifyForOkfPath(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{Letter}\p{Number}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
}

// The bundle-relative path a memory exports to: `<namespace-as-folders>/<subject-slug>.md`. Namespace
// dots become folders so a hub namespace like `project.fact` lands at `project/fact/<slug>.md`.
export function okfPathForMemory(memory: Pick<MemoryRecord, "id" | "namespace" | "subject">): string {
  const folder = memory.namespace
    .split(/[./]/)
    .map((seg) => slugifyForOkfPath(seg))
    .filter(Boolean)
    .join("/");
  const slug = slugifyForOkfPath(memory.subject) || memory.id;
  return folder ? `${folder}/${slug}.md` : `${slug}.md`;
}

// Project a MemoryRecord into an OKF concept document input. Memory semantics that have no OKF field
// (confidence, validity window, supersession chain, scope) ride along as serai_* custom keys; OKF
// `timestamp` mirrors the last meaningful change. This is the single source of truth for how a hub
// memory looks as a vault note.
export function memoryToOkfDocument(memory: MemoryRecord, opts?: { type?: string }): OkfDocumentInput {
  const custom: Record<string, unknown> = {
    [SERAI_MEMORY_FRONTMATTER.id]: memory.id,
    [SERAI_MEMORY_FRONTMATTER.namespace]: memory.namespace,
    [SERAI_MEMORY_FRONTMATTER.subject]: memory.subject,
    [SERAI_MEMORY_FRONTMATTER.source]: memory.source,
    [SERAI_MEMORY_FRONTMATTER.confidence]: memory.confidence,
    [SERAI_MEMORY_FRONTMATTER.scope]: memory.scope,
    [SERAI_MEMORY_FRONTMATTER.workspaceId]: memory.workspaceId,
    [SERAI_MEMORY_FRONTMATTER.createdAt]: memory.createdAt
  };
  if (memory.projectId) custom[SERAI_MEMORY_FRONTMATTER.projectId] = memory.projectId;
  if (memory.validAt) custom[SERAI_MEMORY_FRONTMATTER.validAt] = memory.validAt;
  if (memory.validUntil) custom[SERAI_MEMORY_FRONTMATTER.validUntil] = memory.validUntil;
  if (memory.invalidAt) custom[SERAI_MEMORY_FRONTMATTER.invalidAt] = memory.invalidAt;
  if (memory.supersedes && memory.supersedes.length > 0) {
    custom[SERAI_MEMORY_FRONTMATTER.supersedes] = [...memory.supersedes];
  }
  return {
    type: opts?.type ?? OKF_MEMORY_DEFAULT_TYPE,
    title: memory.subject,
    description: memory.subject,
    timestamp: memory.validAt ?? memory.createdAt,
    custom,
    body: memory.content
  };
}

export interface ExtractedMemoryFields {
  // True when the document carries the serai_memory_id key — i.e. it originated from the hub and can
  // round-trip. False for vault-native notes a user authored directly (still usable as `wiki`-backend
  // memory, but minted fresh on import rather than matched to an existing record).
  hubOriginated: boolean;
  id?: string;
  namespace?: string;
  subject?: string;
  source?: string;
  confidence?: number;
  scope?: string;
  workspaceId?: string;
  projectId?: string;
  validAt?: string;
  validUntil?: string;
  invalidAt?: string;
  supersedes: string[];
  createdAt?: string;
  // The note body, which becomes memory content.
  content: string;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

// Inverse of memoryToOkfDocument: read a parsed concept's serai_* keys back into hub memory fields.
// This is where the import/round-trip lives — the sync layer pairs the returned fields (+ body) with
// hand-edit detection to decide create vs. update vs. supersede. Missing serai_* keys are tolerated
// (the note is simply treated as vault-native, not hub-originated).
export function okfDocumentToMemoryFields(doc: OkfConceptDocument): ExtractedMemoryFields {
  const c = doc.custom;
  const id = asString(c[SERAI_MEMORY_FRONTMATTER.id]);
  const rawConfidence = c[SERAI_MEMORY_FRONTMATTER.confidence];
  const confidence = typeof rawConfidence === "number"
    ? rawConfidence
    : typeof rawConfidence === "string" && rawConfidence.trim() !== "" && !Number.isNaN(Number(rawConfidence))
      ? Number(rawConfidence)
      : undefined;
  const rawSupersedes = c[SERAI_MEMORY_FRONTMATTER.supersedes];
  const supersedes = Array.isArray(rawSupersedes)
    ? rawSupersedes.filter((s): s is string => typeof s === "string")
    : [];
  return {
    hubOriginated: Boolean(id),
    id,
    namespace: asString(c[SERAI_MEMORY_FRONTMATTER.namespace]),
    subject: asString(c[SERAI_MEMORY_FRONTMATTER.subject]) ?? doc.title,
    source: asString(c[SERAI_MEMORY_FRONTMATTER.source]),
    confidence,
    scope: asString(c[SERAI_MEMORY_FRONTMATTER.scope]),
    workspaceId: asString(c[SERAI_MEMORY_FRONTMATTER.workspaceId]),
    projectId: asString(c[SERAI_MEMORY_FRONTMATTER.projectId]),
    validAt: asString(c[SERAI_MEMORY_FRONTMATTER.validAt]),
    validUntil: asString(c[SERAI_MEMORY_FRONTMATTER.validUntil]),
    invalidAt: asString(c[SERAI_MEMORY_FRONTMATTER.invalidAt]),
    supersedes,
    createdAt: asString(c[SERAI_MEMORY_FRONTMATTER.createdAt]),
    content: doc.body
  };
}

// --- Reserved files: index.md and log.md -------------------------------------------------------

export interface OkfIndexEntry {
  title: string;
  // Bundle-relative or relative markdown path to the concept (this module emits it verbatim).
  link: string;
  description?: string;
}

export interface OkfIndexSection {
  heading: string;
  entries: OkfIndexEntry[];
}

// Render an OKF `index.md`: optional bundle title, then one section per group, each a bulleted list of
// `[title](link) — description`. No frontmatter (reserved files carry none).
export function renderOkfIndex(sections: OkfIndexSection[], opts?: { title?: string }): string {
  const lines: string[] = [];
  if (opts?.title) lines.push(`# ${opts.title}`, "");
  for (const section of sections) {
    lines.push(`## ${section.heading}`, "");
    for (const entry of section.entries) {
      const suffix = entry.description ? ` — ${entry.description}` : "";
      lines.push(`- [${entry.title}](${entry.link})${suffix}`);
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export interface OkfLogEntry {
  // ISO 8601 calendar date, YYYY-MM-DD.
  date: string;
  text: string;
  // Optional leading bold marker (Creation / Update / Deprecation) — a spec convention, not required.
  marker?: string;
}

// Prepend an entry to an OKF `log.md`, newest-first, grouped under `## YYYY-MM-DD` headings. If the
// newest existing heading already matches the entry's date, the line is inserted directly beneath it;
// otherwise a fresh date heading is created at the top (after an optional H1 title). Deterministic and
// idempotent-friendly: callers pass the prior file content and get the merged content back.
export function appendOkfLog(existing: string, entry: OkfLogEntry): string {
  const marker = entry.marker ? `**${entry.marker}** ` : "";
  const line = `- ${marker}${entry.text}`;
  const heading = `## ${entry.date}`;
  const src = existing.replace(/\r\n?/g, "\n");

  // Split off an optional leading H1 so new date headings sort below the title but above older dates.
  const titleMatch = /^(#\s+[^\n]*\n+)/.exec(src);
  const titleBlock = titleMatch?.[1] ?? "";
  const rest = src.slice(titleBlock.length);

  const headingRe = new RegExp(`^## ${entry.date.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "m");
  if (headingRe.test(rest)) {
    // Insert the line immediately after the matching date heading.
    const idx = rest.search(headingRe);
    const after = rest.indexOf("\n", idx);
    const cut = after === -1 ? rest.length : after + 1;
    const merged = `${rest.slice(0, cut)}${line}\n${rest.slice(cut)}`;
    return `${titleBlock}${merged}`.replace(/\n{3,}/g, "\n\n");
  }

  const block = `${heading}\n${line}\n`;
  const body = rest.trim() === "" ? block : `${block}\n${rest.replace(/^\n+/, "")}`;
  return `${titleBlock}${body}`.replace(/\n{3,}/g, "\n\n");
}
