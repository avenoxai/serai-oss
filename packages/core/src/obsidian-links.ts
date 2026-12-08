export type ObsidianLinkKind = "wiki" | "markdown";
export type ObsidianAnchorKind = "heading" | "block";

// Stamped into write-time link caches (revision metadata). Bump on ANY semantic change to
// parseObsidianLinks so persisted caches from older parsers are ignored and readers fall back
// to a live parse — same discipline as CHUNKER_VERSION.
export const OBSIDIAN_LINK_PARSER_VERSION = "obsidian-links-v2";

export interface ObsidianLinkIndexEntry {
  documentId?: string;
  path: string;
  title?: string;
  aliases?: string[];
}

export interface ObsidianLinkIndex {
  entries: ObsidianLinkIndexEntry[];
  byPath: Map<string, ObsidianLinkIndexEntry[]>;
  byName: Map<string, ObsidianLinkIndexEntry[]>;
  byAlias: Map<string, ObsidianLinkIndexEntry[]>;
}

export interface ParsedObsidianLink {
  kind: ObsidianLinkKind;
  raw: string;
  target: string;
  documentTarget: string;
  label?: string;
  anchor?: string;
  anchorKind?: ObsidianAnchorKind;
  embedded: boolean;
  position: number;
}

export type ObsidianLinkResolution =
  | {
      status: "resolved";
      path: string;
      documentId?: string;
      matchedBy: "path" | "alias" | "name" | "local";
      anchor?: string;
      anchorKind?: ObsidianAnchorKind;
      candidates?: string[];
    }
  | {
      status: "ambiguous";
      reason: string;
      candidates: string[];
      anchor?: string;
      anchorKind?: ObsidianAnchorKind;
    }
  | {
      status: "unresolved" | "skipped";
      reason: string;
      path?: string;
      anchor?: string;
      anchorKind?: ObsidianAnchorKind;
    };

function normalizeLookup(value: string): string {
  return value.trim().toLowerCase();
}

function stripMarkdownExtension(value: string): string {
  return value.replace(/\.md$/i, "");
}

function basename(value: string): string {
  return value.split("/").filter(Boolean).pop() ?? value;
}

function dirname(value: string): string {
  const parts = value.split("/").filter(Boolean);
  parts.pop();
  return parts.join("/");
}

export function normalizeVaultPath(path: string): string | undefined {
  const parts = path.replace(/\\/g, "/").replace(/^\/+/, "").split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) return undefined;
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out.join("/");
}

function addIndexEntry(index: Map<string, ObsidianLinkIndexEntry[]>, key: string, entry: ObsidianLinkIndexEntry): void {
  const normalized = normalizeLookup(key);
  if (!normalized) return;
  const existing = index.get(normalized);
  if (existing) {
    if (!existing.some((item) => item.path === entry.path)) existing.push(entry);
  } else {
    index.set(normalized, [entry]);
  }
}

export function buildObsidianLinkIndex(entries: ObsidianLinkIndexEntry[]): ObsidianLinkIndex {
  const byPath = new Map<string, ObsidianLinkIndexEntry[]>();
  const byName = new Map<string, ObsidianLinkIndexEntry[]>();
  const byAlias = new Map<string, ObsidianLinkIndexEntry[]>();
  const normalizedEntries = entries
    .map((entry) => ({ ...entry, path: normalizeVaultPath(entry.path) ?? entry.path }))
    .sort((left, right) => left.path.localeCompare(right.path));

  for (const entry of normalizedEntries) {
    addIndexEntry(byPath, entry.path, entry);
    addIndexEntry(byPath, stripMarkdownExtension(entry.path), entry);
    const stem = stripMarkdownExtension(basename(entry.path));
    addIndexEntry(byName, stem, entry);
    if (entry.title) addIndexEntry(byName, entry.title, entry);
    for (const alias of entry.aliases ?? []) {
      addIndexEntry(byAlias, alias, entry);
    }
  }
  return { entries: normalizedEntries, byPath, byName, byAlias };
}

function splitTargetAndAnchor(target: string, encoded = false): { documentTarget: string; anchor?: string; anchorKind?: ObsidianAnchorKind } {
  const decode = encoded ? decodeTarget : (value: string): string => value;
  // Split the URI before decoding: an encoded # belongs to its path/anchor component and must
  // never become a new fragment separator. Wikilink targets remain literal (not URI-decoded).
  const hash = target.indexOf("#");
  if (hash < 0) return { documentTarget: decode(target).trim() };
  const documentTarget = decode(target.slice(0, hash)).trim();
  const rawAnchor = decode(target.slice(hash + 1)).trim();
  if (!rawAnchor) return { documentTarget };
  if (rawAnchor.startsWith("^")) {
    return { documentTarget, anchor: rawAnchor.slice(1), anchorKind: "block" };
  }
  return { documentTarget, anchor: rawAnchor, anchorKind: "heading" };
}

function parseWikiInner(inner: string): Omit<ParsedObsidianLink, "kind" | "raw" | "embedded" | "position"> {
  const pipe = inner.indexOf("|");
  const target = (pipe >= 0 ? inner.slice(0, pipe) : inner).trim();
  const label = pipe >= 0 ? inner.slice(pipe + 1).trim() || undefined : undefined;
  return { target, label, ...splitTargetAndAnchor(target) };
}

function markdownTarget(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("<")) {
    const end = trimmed.indexOf(">");
    if (end > 0) return trimmed.slice(1, end).trim();
  }
  return trimmed.replace(/\s+["'][^"']*["']\s*$/, "").trim();
}

function decodeTarget(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function parseObsidianLinks(markdown: string): ParsedObsidianLink[] {
  const links: ParsedObsidianLink[] = [];
  // Inner classes exclude `[`/`]` (and the markdown target excludes `(`/`)`) so a long run of
  // unclosed brackets cannot trigger O(n^2) backtracking — `revision.content` is fully
  // attacker-controlled and this runs over every document on every inventory/graph/backlink read.
  // An Obsidian target/label never legitimately contains a bracket, so this is not a parsing
  // regression. Two deliberate casualties of the no-backtracking posture (both rare in real vaults):
  // a markdown title containing quotes (e.g. `[x](note.md "a \"q\" title")`) is not stripped, and a
  // path containing parentheses (e.g. `[x](Note (draft).md)`) is not parsed as a markdown link.
  // Angle-bracketing does NOT recover paren-containing paths here. See obsidian-vault.test.ts.
  for (const match of markdown.matchAll(/(!?)\[\[([^[\]]+)\]\]/g)) {
    const embedded = match[1] === "!";
    const parsed = parseWikiInner(match[2] ?? "");
    links.push({
      kind: "wiki",
      raw: match[0],
      embedded,
      position: match.index ?? 0,
      ...parsed
    });
  }

  for (const match of markdown.matchAll(/(!?)\[([^[\]]*)\]\(([^()]+)\)/g)) {
    const embedded = match[1] === "!";
    const encodedTarget = markdownTarget(match[3] ?? "");
    const target = decodeTarget(encodedTarget);
    links.push({
      kind: "markdown",
      raw: match[0],
      target,
      label: match[2]?.trim() || undefined,
      embedded,
      position: match.index ?? 0,
      ...splitTargetAndAnchor(encodedTarget, true)
    });
  }

  return links.sort((left, right) => left.position - right.position);
}

function hasScheme(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(value);
}

function hasMarkdownExtension(value: string): boolean {
  return /\.md$/i.test(value);
}

function hasAnyExtension(value: string): boolean {
  return /\.[A-Za-z0-9]{1,12}$/.test(value);
}

function documentPathCandidates(path: string): string[] {
  if (hasAnyExtension(path)) return [path];
  return [path, `${path}.md`, `${path}/index.md`];
}

function chooseSingle(
  entries: ObsidianLinkIndexEntry[] | undefined,
  matchedBy: "path" | "alias" | "name",
  anchor?: string,
  anchorKind?: ObsidianAnchorKind
): ObsidianLinkResolution | undefined {
  if (!entries || entries.length === 0) return undefined;
  const candidates = entries.map((entry) => entry.path);
  if (entries.length === 1) {
    const entry = entries[0]!;
    return { status: "resolved", path: entry.path, documentId: entry.documentId, matchedBy, anchor, anchorKind, candidates };
  }
  return { status: "ambiguous", reason: "Multiple Obsidian notes match this target.", candidates, anchor, anchorKind };
}

function resolvePathQualifiedTarget(
  index: ObsidianLinkIndex,
  fromPath: string,
  target: string,
  anchor?: string,
  anchorKind?: ObsidianAnchorKind
): ObsidianLinkResolution {
  const base = normalizeVaultPath(target.startsWith("/") ? target.slice(1) : `${dirname(fromPath)}/${target}`);
  if (!base) return { status: "unresolved", reason: "Target path escapes the vault.", anchor, anchorKind };
  if (hasAnyExtension(base) && !hasMarkdownExtension(base)) {
    return { status: "skipped", reason: "Target is not a Markdown note.", path: base, anchor, anchorKind };
  }
  for (const candidate of documentPathCandidates(base)) {
    const resolved = chooseSingle(index.byPath.get(normalizeLookup(candidate)), "path", anchor, anchorKind);
    if (resolved) return resolved;
  }
  return { status: "unresolved", reason: "No Obsidian note matches this path.", path: base, anchor, anchorKind };
}

export function resolveObsidianLink(
  index: ObsidianLinkIndex,
  fromPath: string,
  link: ParsedObsidianLink
): ObsidianLinkResolution {
  const target = link.documentTarget.trim();
  if (hasScheme(target)) return { status: "skipped", reason: "External links are not vault documents.", anchor: link.anchor, anchorKind: link.anchorKind };
  if (!target && link.anchor) {
    const path = normalizeVaultPath(fromPath) ?? fromPath;
    const entry = index.byPath.get(normalizeLookup(path))?.[0];
    return { status: "resolved", path, documentId: entry?.documentId, matchedBy: "local", anchor: link.anchor, anchorKind: link.anchorKind };
  }
  if (!target) return { status: "unresolved", reason: "Empty Obsidian link target.", anchor: link.anchor, anchorKind: link.anchorKind };
  if (target.includes("/") || target.startsWith(".") || target.startsWith("/")) {
    return resolvePathQualifiedTarget(index, fromPath, target, link.anchor, link.anchorKind);
  }
  if (hasAnyExtension(target) && !hasMarkdownExtension(target)) {
    return { status: "skipped", reason: "Target is not a Markdown note.", path: target, anchor: link.anchor, anchorKind: link.anchorKind };
  }

  const alias = chooseSingle(index.byAlias.get(normalizeLookup(target)), "alias", link.anchor, link.anchorKind);
  if (alias) return alias;

  const byName = chooseSingle(index.byName.get(normalizeLookup(stripMarkdownExtension(target))), "name", link.anchor, link.anchorKind);
  if (byName) return byName;

  return { status: "unresolved", reason: "No Obsidian note matches this name or alias.", anchor: link.anchor, anchorKind: link.anchorKind };
}

function aliasesFromUnknown(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

export function obsidianAliasesFromMetadata(metadata: Record<string, unknown> | undefined): string[] {
  const obsidian = metadata?.obsidian;
  if (!obsidian || typeof obsidian !== "object" || Array.isArray(obsidian)) return aliasesFromUnknown(metadata?.aliases);
  const record = obsidian as Record<string, unknown>;
  const direct = aliasesFromUnknown(record.aliases);
  if (direct.length > 0) return direct;
  const frontmatter = record.frontmatter;
  if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter)) return [];
  const normalized = (frontmatter as Record<string, unknown>).normalized;
  if (!normalized || typeof normalized !== "object" || Array.isArray(normalized)) return [];
  return aliasesFromUnknown((normalized as Record<string, unknown>).aliases);
}
