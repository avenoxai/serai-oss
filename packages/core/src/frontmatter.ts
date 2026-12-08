import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

// The content group + its trailing newline are optional AS A UNIT so a truly empty property block
// (`---\n---`, which Obsidian writes when all properties are cleared) is recognized and stripped
// instead of leaking into the body. A non-empty block still requires the newline before the closing
// fence, so a stray `foo---` in content is not mis-read as a fence (same safe behavior as before).
// Anchored at ^, so the lazy inner scan stays linear (no ReDoS).
const FRONTMATTER_RE = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

export interface ObsidianFrontmatterNormalized {
  aliases: string[];
  tags: string[];
  cssclasses: string[];
  properties: Record<string, unknown>;
}

export interface ObsidianFrontmatterResult {
  body: string;
  raw: string | null;
  data: Record<string, unknown> | null;
  normalized: ObsidianFrontmatterNormalized;
  parseError?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function compactUnique(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function stringValues(value: unknown, opts?: { splitWords?: boolean; stripHash?: boolean }): string[] {
  const raw = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean") continue;
    const text = String(item).trim();
    if (!text) continue;
    const parts = opts?.splitWords ? text.split(/[\s,]+/g) : text.split(/\s*,\s*/g);
    for (const part of parts) {
      const normalized = opts?.stripHash ? part.trim().replace(/^#+/, "") : part.trim();
      if (normalized) out.push(normalized);
    }
  }
  return compactUnique(out);
}

function normalizeObsidianFrontmatter(data: Record<string, unknown> | null): ObsidianFrontmatterNormalized {
  const properties = data ? { ...data } : {};
  return {
    aliases: stringValues(data?.aliases ?? data?.alias),
    tags: stringValues(data?.tags ?? data?.tag, { splitWords: true, stripHash: true }),
    cssclasses: stringValues(data?.cssclasses ?? data?.cssclass, { splitWords: true }),
    properties
  };
}

export function splitObsidianFrontmatter(markdown: string): ObsidianFrontmatterResult {
  // Strip a leading BOM too: when there is no frontmatter, this string becomes the body, and a
  // surviving U+FEFF would corrupt hashing / first-heading detection / token counts. (When
  // frontmatter IS present the BOM is consumed by FRONTMATTER_RE's `﻿?` and never reaches the
  // sliced body.)
  const normalizedMarkdown = markdown.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const match = FRONTMATTER_RE.exec(markdown);
  if (!match) {
    return {
      body: normalizedMarkdown,
      raw: null,
      data: null,
      normalized: normalizeObsidianFrontmatter(null)
    };
  }

  const raw = (match[1] ?? "").replace(/\r\n?/g, "\n");
  const body = markdown.slice(match[0].length).replace(/\r\n?/g, "\n");
  try {
    // Obsidian tolerates duplicate YAML keys (last value wins); the default parser throws on them,
    // which here would discard a note's ENTIRE metadata (aliases/tags/...) over one repeated key.
    // uniqueKeys:false matches Obsidian's last-wins behavior; genuinely malformed YAML still throws
    // into the catch below.
    const parsed = parseYaml(raw, { uniqueKeys: false }) as unknown;
    const data = isRecord(parsed) ? parsed : null;
    return {
      body,
      raw,
      data,
      normalized: normalizeObsidianFrontmatter(data)
    };
  } catch (error) {
    return {
      body,
      raw,
      data: null,
      normalized: normalizeObsidianFrontmatter(null),
      parseError: error instanceof Error ? error.message : "Malformed frontmatter."
    };
  }
}

export interface ObsidianFrontmatterEdit {
  // Upsert these keys (a value of undefined is ignored — use `remove` to delete).
  set?: Record<string, unknown>;
  // Delete these keys.
  remove?: string[];
}

// Apply a structured edit to a note's YAML frontmatter and return the new full markdown, preserving
// the body and every other frontmatter key (a parse → mutate → re-emit round-trip via the YAML
// library — never line surgery). Keys whose final value is undefined/null/an empty array are dropped
// so cleared properties vanish; if no keys remain the frontmatter block is removed entirely. Throws
// on malformed existing frontmatter so the caller can fall back to raw editing rather than silently
// discarding unparseable metadata.
export function updateObsidianFrontmatter(markdown: string, edit: ObsidianFrontmatterEdit): string {
  const parsed = splitObsidianFrontmatter(markdown);
  if (parsed.raw !== null && parsed.parseError) {
    throw new Error(`Refusing to structurally edit malformed frontmatter: ${parsed.parseError}`);
  }
  if (parsed.raw !== null && parsed.data === null && parsed.raw.trim() !== "") {
    throw new Error("Refusing to structurally edit non-object frontmatter.");
  }
  const data = Object.create(null) as Record<string, unknown>;
  if (parsed.data) {
    for (const [key, value] of Object.entries(parsed.data)) data[key] = value;
  }
  for (const [key, value] of Object.entries(edit.set ?? {})) {
    if (value === undefined) continue;
    data[key] = value;
  }
  for (const key of edit.remove ?? []) delete data[key];
  for (const key of Object.keys(data)) {
    const value = data[key];
    if (
      value === undefined ||
      value === null ||
      (typeof value === "string" && value.trim().length === 0) ||
      (Array.isArray(value) && value.length === 0)
    ) {
      delete data[key];
    }
  }
  if (Object.keys(data).length === 0) return parsed.body;
  const yaml = stringifyYaml(data).replace(/\n+$/, "");
  return `---\n${yaml}\n---\n${parsed.body}`;
}

export function obsidianFrontmatterMetadata(parsed: ObsidianFrontmatterResult): Record<string, unknown> {
  return {
    obsidian: {
      frontmatter: {
        raw: parsed.raw,
        data: parsed.data,
        normalized: parsed.normalized,
        parseError: parsed.parseError
      },
      aliases: parsed.normalized.aliases,
      tags: parsed.normalized.tags,
      cssclasses: parsed.normalized.cssclasses
    }
  };
}

function metadataRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function metadataStringArray(value: unknown): string[] {
  return Array.isArray(value) ? compactUnique(value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)) : [];
}

export function obsidianFrontmatterNormalizedFromMetadata(metadata: Record<string, unknown> | undefined): ObsidianFrontmatterNormalized | undefined {
  const obsidian = metadataRecord(metadata?.obsidian);
  if (!obsidian) return undefined;
  const frontmatter = metadataRecord(obsidian.frontmatter);
  const normalized = metadataRecord(frontmatter?.normalized);
  const properties = metadataRecord(normalized?.properties) ?? metadataRecord(frontmatter?.data) ?? {};
  return {
    aliases: metadataStringArray(normalized?.aliases ?? obsidian.aliases),
    tags: metadataStringArray(normalized?.tags ?? obsidian.tags),
    cssclasses: metadataStringArray(normalized?.cssclasses ?? obsidian.cssclasses),
    properties: { ...properties }
  };
}

export function mergeObsidianFrontmatterNormalized(
  parsed: ObsidianFrontmatterResult,
  metadata: Record<string, unknown> | undefined
): ObsidianFrontmatterNormalized {
  const stored = obsidianFrontmatterNormalizedFromMetadata(metadata);
  if (!stored) return parsed.normalized;
  return {
    aliases: compactUnique([...stored.aliases, ...parsed.normalized.aliases]),
    tags: compactUnique([...stored.tags, ...parsed.normalized.tags]),
    cssclasses: compactUnique([...stored.cssclasses, ...parsed.normalized.cssclasses]),
    properties: { ...stored.properties, ...parsed.normalized.properties }
  };
}
