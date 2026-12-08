import { parseDocument } from "yaml";

/**
 * SKR-12 — the `x-serai:` provenance stamp carried by every SKILL.md the hub writes to a
 * filesystem surface.
 *
 * Why it exists: the bytes a model actually reads used to carry only `name` + `description`
 * (`reports/skill-system-review-0905/lanes/L5-portability-and-sync.md` F-01), so neither the
 * model nor the hub could tell a stale gotcha from a live contract, and a cross-surface fork
 * (F-02) stayed invisible. Every write site already computes the identity — it was thrown away
 * at the line that wrote the file.
 *
 * Two invariants make the stamp safe to add to a system that hashes these files:
 *
 *  1. **Byte-exact reversal.** `stripSkillProvenanceStamp(stampSkillProvenance(body, …)) === body`
 *     for any body, stamped or not. The stamp is line surgery on the frontmatter region, never a
 *     YAML re-serialization (which would reorder keys and reflow scalars), so nothing else in the
 *     document moves.
 *  2. **Digest neutrality.** The canonical content digest is taken over the STRIPPED body
 *     (`skill-sync/content-digest.ts`), so stamping a file cannot make it look locally modified
 *     to the sync ledger, and re-stamping is idempotent.
 *
 * The stamp is evidence, never authority: `trust`/`status`/`contentSha` are what the WRITER
 * asserted at write time. Every consumer re-derives the digest from the body and compares — a
 * hand-edited stamp therefore cannot buy trust it did not earn.
 */

/**
 * Where the body came from: every `SkillOrigin` (types/enums.ts) plus `shipped-bundle` for a body
 * that came straight out of the repo `.agents/skills` package with no hub row behind it.
 *
 * Spelled out rather than imported so this module stays independent of hub runtime types (skill-markdown.ts and the
 * digest helper both import it). `skill-provenance-frontmatter.test.ts` pins it as a superset of
 * `SkillOrigin` so a new origin cannot silently fall out of the stamp.
 */
export type SkillProvenanceOrigin =
  | "human"
  | "agent"
  | "background-review"
  | "imported"
  | "gardener"
  | "hub-provided"
  | "shipped-bundle";

/** Trust tiers, mirroring `SkillTrustSourceTier` (skill-trust.ts). */
export type SkillProvenanceTrust = "first-party" | "allowlisted" | "untrusted";

const PROVENANCE_ORIGINS: ReadonlySet<string> = new Set<SkillProvenanceOrigin>([
  "human",
  "agent",
  "background-review",
  "imported",
  "gardener",
  "hub-provided",
  "shipped-bundle"
]);

/**
 * Conservative origin → trust mapping for the stamp.
 *
 * Serai's own bundle and hub-provided rows are `first-party`; anything authored or reviewed
 * INSIDE the hub is `allowlisted`; anything scanned off a user surface stays `untrusted` until a
 * real trust decision says otherwise. Deliberately pessimistic: the stamp is read by models, and
 * over-claiming trust in a file anyone can edit is the failure mode worth avoiding.
 */
export function skillProvenanceTrustForOrigin(origin: SkillProvenanceOrigin): SkillProvenanceTrust {
  if (origin === "hub-provided" || origin === "shipped-bundle") return "first-party";
  return origin === "imported" ? "untrusted" : "allowlisted";
}

export interface SkillProvenanceStamp {
  /** Hub skill id, or null for a repo-shipped bundle body that has no hub row. */
  skillId: string | null;
  /** Bundle/canonical version marker (harness manifest canonical hash, or a hub revision). */
  bundleVersion: string | null;
  /** Digest of the body WITHOUT this stamp, as computed by `skillContentDigest`. */
  contentSha: string;
  origin: SkillProvenanceOrigin;
  /** Hub lifecycle status at write time (`active`, `approved`, `deprecated`, …). */
  status: string;
  /** Trust tier at write time (`first-party`, `allowlisted`, `untrusted`, …). */
  trust: string;
  /** ISO timestamp of the write that produced these bytes. */
  verifiedAt: string;
}

/** The single frontmatter key the stamp occupies. Namespaced so hosts ignore it. */
export const SKILL_PROVENANCE_FRONTMATTER_KEY = "x-serai";

/** Field order is fixed so a re-stamp of unchanged provenance is byte-identical. */
const STAMP_FIELDS: ReadonlyArray<keyof SkillProvenanceStamp> = [
  "skillId",
  "bundleVersion",
  "contentSha",
  "origin",
  "status",
  "trust",
  "verifiedAt"
];

interface FrontmatterSplit {
  /** Everything up to and including the opening fence's line terminator (may carry a BOM). */
  prefix: string;
  /** The frontmatter body, without the newline that precedes the closing fence. */
  inner: string;
  /** The closing fence and its line terminator. */
  suffix: string;
  /** The document after the frontmatter block. */
  rest: string;
  eol: "\n" | "\r\n";
  bom: string;
}

// Same shape `parseSkillMarkdown` accepts (skill-markdown.ts): tolerates a BOM and CRLF, and
// only ever matches a block at the very start of the document. Both fences occupy whole lines;
// stamp-shaped text outside a closed frontmatter block must remain part of the content digest.
const FRONTMATTER_RE = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

function splitFrontmatter(markdown: string): FrontmatterSplit | undefined {
  const match = FRONTMATTER_RE.exec(markdown);
  if (!match) return undefined;
  const whole = match[0];
  const inner = match[1] ?? "";
  // The opening fence always ends at the first newline of the matched block.
  const innerStart = whole.indexOf("\n") + 1;
  const suffixStart = innerStart + inner.length;
  return {
    prefix: whole.slice(0, innerStart),
    inner,
    suffix: whole.slice(suffixStart),
    rest: markdown.slice(whole.length),
    eol: whole.includes("\r\n") ? "\r\n" : "\n",
    bom: whole.startsWith("\uFEFF") ? "\uFEFF" : ""
  };
}

/** Trust tiers accepted inside a stamp we are willing to exclude from the digest. */
const STAMP_TRUSTS: ReadonlySet<string> = new Set<SkillProvenanceTrust>(["first-party", "allowlisted", "untrusted"]);
const STAMP_SHA_RE = /^[a-f0-9]{64}$/;
const STAMP_STATUS_RE = /^[a-z][a-z-]{0,31}$/;
/** Generous cap for the three free-form identity fields (ids, version markers, timestamps). */
const STAMP_TOKEN_MAX = 128;
/** `  <field>: <rendered value>` — exactly the shape `renderStampLines` emits, two-space indent. */
const STAMP_FIELD_LINE_RE = /^ {2}([A-Za-z]+): (.+)$/;

/**
 * Is `rendered` (the verbatim text after `<field>: `) a value this module could have written?
 *
 * The four closed-vocabulary fields are checked against their vocabularies; the three open ones
 * (`skillId`, `bundleVersion`, `verifiedAt`) must be bounded, whitespace-free single tokens. That
 * matters because everything inside the stamp is excluded from the content digest — see
 * {@link stripSkillProvenanceStamp} — so an unbounded value would be a place to hide body text the
 * host loads into the model's context while the file still digests as canonical.
 */
function isRenderedStampValue(field: string, rendered: string): boolean {
  if (rendered === "null") return field === "skillId" || field === "bundleVersion";
  let value: unknown;
  try {
    value = JSON.parse(rendered);
  } catch {
    return false;
  }
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > STAMP_TOKEN_MAX || /\s/.test(value)) return false;
  if (field === "contentSha") return STAMP_SHA_RE.test(value);
  if (field === "origin") return PROVENANCE_ORIGINS.has(value);
  if (field === "trust") return STAMP_TRUSTS.has(value);
  if (field === "status") return STAMP_STATUS_RE.test(value);
  return true;
}

/**
 * Remove the `x-serai:` block from a frontmatter body, or return `undefined` to leave the bytes
 * alone.
 *
 * The block is excluded from the digest, so what this function is willing to remove defines a
 * region an editor could hide content in. It therefore removes EXACTLY the shape
 * {@link renderStampLines} produces — the key line, then the seven fields in order, two-space
 * indented, each carrying a shape-checked scalar — and nothing else. An extra key, a comment, a
 * blank line, a reordered or malformed field, or an out-of-vocabulary value all mean these bytes
 * were not written by {@link stampSkillProvenance}, so the whole block stays in the digested body
 * and the file reports `diverged` instead of laundering hidden content past the comparison.
 *
 * (Regression: the first cut consumed every non-top-level line after `x-serai:`, so a forged stamp
 * carrying extra indented prose digested identically to the clean bundle — drift said `identical`
 * and `adopt-local-canonical` claimed a shipped-bundle match for an injected body.)
 *
 * Every other byte is kept as written, line terminators included: rejoining the surviving lines
 * with one EOL rewrote a mixed-EOL frontmatter and changed its digest.
 */
function removeStampFromInner(inner: string): string | undefined {
  // Even indexes are lines, odd indexes the terminator that followed each one.
  const parts = inner.split(/(\r?\n)/);
  const lines = parts.filter((_, index) => index % 2 === 0);
  const start = lines.findIndex((line) => line === `${SKILL_PROVENANCE_FRONTMATTER_KEY}:`);
  if (start === -1) return undefined;
  for (const [offset, field] of STAMP_FIELDS.entries()) {
    const line = lines[start + 1 + offset];
    if (line === undefined) return undefined;
    const match = STAMP_FIELD_LINE_RE.exec(line);
    if (!match || match[1] !== field || !isRenderedStampValue(field, match[2] ?? "")) return undefined;
  }
  // All-or-nothing: the block must END after the seventh field. The next line has to be either the
  // end of the frontmatter or a fresh column-0 key — an indented or blank line means something else
  // is nested under `x-serai:`, and removing only the part we recognise would leave that content
  // orphaned inside a region callers may later parse.
  const after = lines[start + 1 + STAMP_FIELDS.length];
  if (after !== undefined && !/^[^\s]/.test(after)) return undefined;
  // `stampSkillProvenance` writes the terminator BEFORE the key line, so the block owns that one;
  // a block that opens the frontmatter has none before it and owns the one after its last field.
  const keyPart = start * 2;
  const lastFieldPart = (start + STAMP_FIELDS.length) * 2;
  const kept = start > 0
    ? [...parts.slice(0, keyPart - 1), ...parts.slice(lastFieldPart + 1)]
    : parts.slice(lastFieldPart + 2);
  return kept.join("");
}

/**
 * Return `markdown` with any `x-serai:` provenance stamp removed, byte-for-byte as it was before
 * the stamp was added. A document with no stamp is returned unchanged (same reference).
 *
 * When the stamp was the ONLY frontmatter key — i.e. the hub added the frontmatter block itself —
 * the whole block is removed, so an originally frontmatter-less body round-trips exactly.
 */
export function stripSkillProvenanceStamp(markdown: string): string {
  const split = splitFrontmatter(markdown);
  if (!split) return markdown;
  const stripped = removeStampFromInner(split.inner);
  if (stripped === undefined) return markdown;
  if (stripped.trim() === "") return `${split.bom}${split.rest}`;
  return `${split.prefix}${stripped}${split.suffix}${split.rest}`;
}

/** Quote every scalar so ids, shas, ISO timestamps, and `null` are unambiguous YAML. */
function renderStampValue(value: string | null): string {
  return value === null ? "null" : JSON.stringify(value);
}

function renderStampLines(stamp: SkillProvenanceStamp): string[] {
  return [
    `${SKILL_PROVENANCE_FRONTMATTER_KEY}:`,
    ...STAMP_FIELDS.map((field) => `  ${field}: ${renderStampValue(stamp[field] ?? null)}`)
  ];
}

/**
 * Write `stamp` into `markdown` as the last frontmatter key, replacing any stamp already present.
 * Idempotent: stamping twice with the same values yields identical bytes.
 *
 * The stamp is appended LAST so `name` and `description` — the only keys hosts render — stay at
 * the top of the block where an operator reading the file still sees them first.
 */
export function stampSkillProvenance(markdown: string, stamp: SkillProvenanceStamp): string {
  const base = stripSkillProvenanceStamp(markdown);
  const split = splitFrontmatter(base);
  if (!split) {
    const eol = base.includes("\r\n") ? "\r\n" : "\n";
    const bom = base.startsWith("\uFEFF") ? "\uFEFF" : "";
    const body = bom ? base.slice(bom.length) : base;
    const block = ["---", ...renderStampLines(stamp), "---"].join(eol);
    return `${bom}${block}${eol}${body}`;
  }
  // Detect YAML-encoded and aliased namespace collisions without rewriting user bytes.
  // An unrecognized block or malformed mapping cannot safely accept another x-serai key.
  try {
    // Silent mode recovers from parser errors instead of throwing, so inspect them explicitly:
    // a malformed mapping must stay untouched rather than accept a stamp on the recovered object.
    const document = parseDocument(split.inner, { logLevel: "silent" });
    if (document.errors.length > 0) return markdown;
    const frontmatter: unknown = document.toJS();
    if (frontmatter !== null && (
      typeof frontmatter !== "object" || Array.isArray(frontmatter)
      || Object.prototype.hasOwnProperty.call(frontmatter, SKILL_PROVENANCE_FRONTMATTER_KEY)
    )) return markdown;
  } catch { return markdown; }
  const addition = renderStampLines(stamp).join(split.eol);
  // `inner` never carries the newline before the closing fence, so one EOL joins the two regions.
  const inner = split.inner.length > 0 ? `${split.inner}${split.eol}${addition}` : addition;
  return `${split.prefix}${inner}${split.suffix}${split.rest}`;
}

/**
 * Assemble a stamp from what a write site already knows.
 *
 * `contentSha` is taken as a parameter rather than derived here so this module stays free of the
 * digest helper (which strips stamps, and would otherwise import this file back). Callers pass
 * `skillContentDigest(body)` computed over the body they are about to write.
 */
export function buildSkillProvenanceStamp(input: {
  contentSha: string;
  origin: SkillProvenanceOrigin;
  status: string;
  verifiedAt: string;
  skillId?: string | null;
  bundleVersion?: string | null;
  /** Defaults to the conservative origin mapping; pass an explicit tier when one was evaluated. */
  trust?: SkillProvenanceTrust;
}): SkillProvenanceStamp {
  return {
    skillId: input.skillId ?? null,
    bundleVersion: input.bundleVersion ?? null,
    contentSha: input.contentSha,
    origin: input.origin,
    status: input.status,
    trust: input.trust ?? skillProvenanceTrustForOrigin(input.origin),
    verifiedAt: input.verifiedAt
  };
}

function stampString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * An optional identity is absent, null, or a string — the only shapes {@link renderStampValue}
 * writes. Anything else returns `undefined` so the caller rejects the whole stamp instead of
 * erasing the identity to `null` and trusting the rest.
 */
function stampOptionalIdentity(value: unknown): string | null | undefined {
  if (value == null) return null;
  return typeof value === "string" ? stampString(value) ?? null : undefined;
}

function stampOrigin(value: unknown): SkillProvenanceOrigin | undefined {
  const text = stampString(value);
  return text !== undefined && PROVENANCE_ORIGINS.has(text) ? text as SkillProvenanceOrigin : undefined;
}

/**
 * Read a stamp out of an already-parsed frontmatter object.
 *
 * Returns `undefined` for a missing, malformed OR structurally incomplete stamp: a half-written
 * block is exactly as unusable as no block, and treating it as `unstamped` keeps the drift signal
 * honest instead of comparing against fields that are not there.
 */
export function readSkillProvenanceStamp(frontmatter: Record<string, unknown> | null | undefined): SkillProvenanceStamp | undefined {
  const raw = frontmatter?.[SKILL_PROVENANCE_FRONTMATTER_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (Object.keys(record).some((key) => !STAMP_FIELDS.includes(key as keyof SkillProvenanceStamp))) return undefined;
  const contentSha = stampString(record.contentSha);
  const origin = stampOrigin(record.origin);
  const status = stampString(record.status);
  const trust = stampString(record.trust);
  const verifiedAt = stampString(record.verifiedAt);
  if (!contentSha || !origin || !status || !trust || !verifiedAt) return undefined;
  const skillId = stampOptionalIdentity(record.skillId);
  const bundleVersion = stampOptionalIdentity(record.bundleVersion);
  if (skillId === undefined || bundleVersion === undefined) return undefined;
  return {
    skillId,
    bundleVersion,
    contentSha,
    origin,
    status,
    trust,
    verifiedAt
  };
}
