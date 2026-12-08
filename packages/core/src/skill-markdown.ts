import { parse as parseYaml } from "yaml";
import { readSkillProvenanceStamp, type SkillProvenanceStamp } from "./skill-sync/provenance.js";

/**
 * Best-effort parse of an on-disk `SKILL.md` (Claude Code / Codex shape) — the
 * inverse of {@link renderSkillMarkdown}. Pure: string in, object out; no FS, no
 * model, no crypto.
 *
 * Two real-world shapes are handled, plus an arbitrary fallback:
 *  1. YAML frontmatter (`--- name: ... \n description: ... ---`) — the common
 *     on-disk shape for both surfaces. We port the `stripFrontmatter` regex from
 *     `apps/web/lib/markdown-utils.ts` (copied, not imported: apps/web is Bundler
 *     resolution, core is NodeNext) and parse the block with the `yaml` dep.
 *  2. Heading body (`# name`, `## Trigger`, `## Purpose`) — the inverse of the
 *     `renderSkillMarkdown` fallback template, used when a candidate had no
 *     authored `draftContent`.
 *  3. Anything else — name/description/triggerReason are best-effort, but
 *     {@link ParsedSkillMarkdown.rawBody} ALWAYS holds the full original markdown
 *     verbatim so re-export reproduces it byte-for-byte (lossless invariant).
 */
export interface ParsedSkillMarkdown {
  name?: string;
  description?: string;
  triggerReason?: string;
  triggers?: string[];
  tags?: string[];
  relatedSkills?: string[];
  version?: string | number;
  category?: string;
  /** The FULL original markdown, preserved verbatim. Becomes the candidate `draftContent`. */
  rawBody: string;
  /** Parsed YAML frontmatter object, or null when absent or malformed. */
  frontmatter: Record<string, unknown> | null;
  /**
   * SKR-12: the hub's own `x-serai:` provenance stamp, when this file was written by a hub
   * surface install and the block is structurally complete. It is round-tripped verbatim through
   * {@link ParsedSkillMarkdown.rawBody} and {@link ParsedSkillMarkdown.frontmatter} either way;
   * this field only saves callers from reaching into the raw frontmatter by key.
   *
   * Evidence, never authority: the stamp records what the WRITER asserted, so a consumer that
   * cares about trust must re-derive the digest from the body (`skillContentDigest`) rather than
   * believe `stamp.contentSha`.
   */
  provenance?: SkillProvenanceStamp;
}

// Based on apps/web/lib/markdown-utils.ts stripFrontmatter.
// Tolerates a leading BOM (U+FEFF) and CRLF; only strips a block at the very start.
// The closing fence must occupy its own line, not a prefix of YAML keys or body text.
const FRONTMATTER_RE = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

function firstString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function firstStringOrNumber(value: unknown): string | number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return firstString(value);
}

function stringList(value: unknown): string[] | undefined {
  const values = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  const strings = values
    .map((item) => typeof item === "string" || typeof item === "number" ? String(item).trim() : "")
    .filter((item) => item.length > 0);
  return strings.length > 0 ? strings : undefined;
}

/** First `# H1` line in the document, trimmed. */
function extractH1(markdown: string): string | undefined {
  for (const line of markdown.split(/\r?\n/)) {
    const value = /^#\s+(.+?)\s*$/.exec(line)?.[1]?.trim();
    if (value) return value;
  }
  return undefined;
}

/** Body text under the first matching `## <heading>`, up to the next `#`/`##` heading. */
function extractSection(markdown: string, headings: string[]): string | undefined {
  const wanted = headings.map((heading) => heading.toLowerCase());
  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const headingText = /^##\s+(.+?)\s*$/.exec(lines[i] ?? "")?.[1]?.trim().toLowerCase();
    if (!headingText || !wanted.includes(headingText)) continue;
    const body: string[] = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j] ?? "";
      if (/^#{1,2}\s+/.test(next)) break;
      body.push(next);
    }
    const text = body.join("\n").trim();
    if (text) return text;
  }
  return undefined;
}

export function parseSkillMarkdown(markdown: string): ParsedSkillMarkdown {
  const rawBody = markdown;
  let frontmatter: Record<string, unknown> | null = null;
  let name: string | undefined;
  let description: string | undefined;
  let triggerReason: string | undefined;
  let triggers: string[] | undefined;
  let tags: string[] | undefined;
  let relatedSkills: string[] | undefined;
  let version: string | number | undefined;
  let category: string | undefined;
  let afterFrontmatter = markdown;

  const fmMatch = FRONTMATTER_RE.exec(markdown);
  if (fmMatch) {
    afterFrontmatter = markdown.slice(fmMatch[0].length);
    try {
      const parsed = parseYaml(fmMatch[1] ?? "") as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        frontmatter = parsed as Record<string, unknown>;
        name = firstString(frontmatter.name);
        description = firstString(frontmatter.description);
        triggerReason = firstString(frontmatter.triggerReason) ?? firstString(frontmatter.trigger);
        triggers = stringList(frontmatter.triggers);
        tags = stringList(frontmatter.tags);
        relatedSkills = stringList(frontmatter.relatedSkills) ?? stringList(frontmatter.related_skills);
        version = firstStringOrNumber(frontmatter.version);
        category = firstString(frontmatter.category);
      }
    } catch {
      // Malformed frontmatter degrades to frontmatter:null; never throws.
      frontmatter = null;
    }
  }

  if (!name) name = extractH1(afterFrontmatter) ?? extractH1(markdown);
  if (!description) description = extractSection(afterFrontmatter, ["Purpose", "Description"]);
  if (!triggerReason) triggerReason = extractSection(afterFrontmatter, ["Trigger", "Triggers"]);

  const provenance = readSkillProvenanceStamp(frontmatter);
  return {
    name,
    description,
    triggerReason,
    triggers,
    tags,
    relatedSkills,
    version,
    category,
    rawBody,
    frontmatter,
    ...(provenance ? { provenance } : {})
  };
}
