import { parseDocument } from "yaml";
import { slugifySkillName } from "../skills.js";
import {
  countDatedSkillBodyLines,
  skillBodyTokenCount,
  stripSkillBodyFrontmatter,
  SKILL_BODY_DATED_LINE_WARN_RATIO,
  SKILL_BODY_REJECT_TOKENS,
  SKILL_BODY_TARGET_CHARS,
  SKILL_BODY_WARN_TOKENS
} from "../skills-manifest.js";
import { containsSecret } from "./internal.js";
import type { SkillPackageValidationFinding, SkillPackageValidationResult, SkillSupportFileDraft } from "../types.js";

export const allowedSkillSupportDirectories = ["references", "templates", "scripts", "assets"] as const;

// ---------------------------------------------------------------------------
// Dense-index description budget (S4), re-derived at a 150-skill horizon.
//
// Measured status quo (reports/hermes-skill-merge-0814/opus-3-phase-b-readiness.md:382-389):
// 95 live skills carry 22,451 description characters (avg 236) and 1,617 name characters
// (avg 17). A rendered index entry costs `description + name + 5` characters for the
// `- name: description\n` syntax, i.e. ~258 characters ≈ 64.5 tokens at the design's
// 4 chars/token estimate (the whole index measures ~24.1K chars ≈ 6.0K tokens).
//
//   uncontrolled projection at 150 skills : 150 × 258 = 38,745 chars ≈ 9,686 tokens
//   soft budget 160                       : 160 + 17 + 5 = 182 chars/entry ≈ 45.5 tokens
//                                           150 × 182 = 27,300 chars ≈ 6,825 tokens
//                                           → 29% below the uncontrolled projection
//                                             (≥25% headroom), and a 58%-larger catalog
//                                             costs roughly what today's 95 skills cost.
//   hard cap 320 (= 2 × soft)             : 342 chars/entry ≈ 85 tokens, versus today's
//                                           worst row (1,017 chars ≈ 260 tokens).
//
// Enforcement is deliberately two-tier. Above the soft budget the write PROCEEDS with a
// warning (a density nudge); only above the hard cap does authoring fail. The previous
// single-tier 96-character rule left 1 of the repo's own 24 skills authorable as a new
// description; the 320-character hard cap leaves 20 of 24 authorable while still bounding
// the tail. Getting the *rendered* index into the 2.5K-3K band remains a render-time
// concern (hermes-2 §2.3: Hermes truncates to 60 characters at render); refusing writes is
// the wrong layer to buy it with, so this budget bounds the stored catalog and nudges
// density instead of dictating the rendered size.
// ---------------------------------------------------------------------------
export const SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS = 160;
export const SKILL_DESCRIPTION_HARD_CAP_CHARACTERS = SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS * 2;

export type SkillDescriptionChange =
  | { kind: "new" }
  | { kind: "update"; previousDescription: string };

// Identity brand for changes this module resolved from stored rows. A caller-built
// `{ kind: "update", previousDescription }` object is not a member and is therefore treated
// as a brand-new description: an agent-reachable tool input cannot smuggle a fabricated
// "previous" description past the budget, which is the whole point of riding the
// read-before-write seam.
const storeResolvedDescriptionChanges = new WeakSet<object>();

/**
 * Build the mutation context for a description write from STORED rows.
 *
 * This is the only supported way to produce an `update` change. Callers pass the rows they
 * already scoped (workspace/project) plus the resolved target id; when no stored row
 * matches, the write is a new description and the full budget applies.
 */
export function resolveSkillDescriptionChange(input: {
  storedSkills: Iterable<{ id: string; description?: string }>;
  targetSkillId: string | undefined;
}): SkillDescriptionChange {
  if (input.targetSkillId) {
    for (const skill of input.storedSkills) {
      if (skill.id !== input.targetSkillId) continue;
      const change: SkillDescriptionChange = { kind: "update", previousDescription: skill.description ?? "" };
      storeResolvedDescriptionChanges.add(change);
      return change;
    }
  }
  return { kind: "new" };
}

export function skillDescriptionCharacterCount(description: string | undefined): number {
  return Array.from(description?.trim() ?? "").length;
}

export interface SkillDescriptionBudgetEvaluation {
  status: "ok" | "warn" | "reject";
  characters: number;
  previousCharacters?: number;
  softBudgetCharacters: number;
  hardCapCharacters: number;
  grandfathered: boolean;
  error?: string;
  warning?: string;
}

export function evaluateSkillDescriptionBudget(input: {
  description: string | undefined;
  change: SkillDescriptionChange | undefined;
}): SkillDescriptionBudgetEvaluation {
  const characters = skillDescriptionCharacterCount(input.description);
  const base = {
    characters,
    softBudgetCharacters: SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS,
    hardCapCharacters: SKILL_DESCRIPTION_HARD_CAP_CHARACTERS
  };
  // Audits of untouched catalog rows carry no change context and stay grandfathered: the
  // catalog-level doctor advisory owns that reporting, not per-row validation.
  if (!input.change) return { ...base, status: "ok", grandfathered: true };

  const storeResolvedUpdate =
    input.change.kind === "update" && storeResolvedDescriptionChanges.has(input.change) ? input.change : undefined;
  const previousCharacters = storeResolvedUpdate
    ? skillDescriptionCharacterCount(storeResolvedUpdate.previousDescription)
    : undefined;
  // Grandfathering compares lengths, so an author may improve or progressively shrink a
  // legacy description without an unrelated rewrite; growth past the hard cap is refused.
  const grandfathered = previousCharacters !== undefined && characters <= previousCharacters;

  if (characters <= SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS) {
    return { ...base, status: "ok", grandfathered, ...(previousCharacters === undefined ? {} : { previousCharacters }) };
  }
  if (characters <= SKILL_DESCRIPTION_HARD_CAP_CHARACTERS) {
    return {
      ...base,
      status: "warn",
      grandfathered,
      ...(previousCharacters === undefined ? {} : { previousCharacters }),
      warning: `Skill description exceeds the ${SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS}-character soft budget (${characters}); the write proceeds because it fits the ${SKILL_DESCRIPTION_HARD_CAP_CHARACTERS}-character hard cap. Trim it toward ${SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS} characters to keep the skill index dense.`
    };
  }
  if (grandfathered) {
    return {
      ...base,
      status: "warn",
      grandfathered,
      ...(previousCharacters === undefined ? {} : { previousCharacters }),
      warning: `Skill description exceeds the ${SKILL_DESCRIPTION_HARD_CAP_CHARACTERS}-character hard cap (${characters}) but is grandfathered because it does not grow (previous ${previousCharacters}). Shrink it toward ${SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS} characters.`
    };
  }
  return {
    ...base,
    status: "reject",
    grandfathered,
    ...(previousCharacters === undefined ? {} : { previousCharacters }),
    error: `Skill description exceeds the ${SKILL_DESCRIPTION_HARD_CAP_CHARACTERS}-character hard cap (${characters}). New descriptions must fit the ${SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS}-character soft budget; grandfathered over-cap descriptions may stay unchanged or shrink, but may not grow.`
  };
}

/**
 * Thrown by an authoring seam that refuses a description write outright (hard-cap growth on a
 * model-authored description). It lives beside the evaluator rather than inside any one seam so
 * every write path — contribution, merge, and whatever comes next — throws the SAME error type
 * with the SAME code, and callers can branch on it without importing an orchestrator.
 */
export class SkillDescriptionBudgetError extends Error {
  readonly code = "skill_description_budget_exceeded";
  readonly evaluation: SkillDescriptionBudgetEvaluation;

  constructor(evaluation: SkillDescriptionBudgetEvaluation) {
    super(evaluation.error ?? "Skill description exceeds the authoring budget hard cap.");
    this.name = "SkillDescriptionBudgetError";
    this.evaluation = evaluation;
  }
}

// ---------------------------------------------------------------------------
// Skill body budget (SKR-8). The numbers live in `skills-manifest.ts` beside the rest of the
// skill content contract; the messages live here beside every other refusal an author reads.
// ---------------------------------------------------------------------------

export interface SkillBodyBudgetEvaluation {
  status: "ok" | "warn" | "reject";
  /** Body bytes AFTER frontmatter — frontmatter is metadata, not procedure. */
  bytes: number;
  /** Characters after frontmatter, for comparison against the advisory target. */
  characters: number;
  /** `bytes / 4`, the same estimate the skill-hint block renders. */
  tokens: number;
  /** Non-blank lines after frontmatter. */
  bodyLineCount: number;
  datedLineCount: number;
  datedLineRatio: number;
  warnTokens: number;
  rejectTokens: number;
  targetCharacters: number;
  /**
   * True when the body is over the reject budget but the slug is a grandfathered shipped
   * bundle skill (or the caller passed the bundle escape), so the refusal is a warning.
   */
  oversizedBundleAllowed: boolean;
  error?: string;
  warnings: string[];
}

/**
 * Measure a skill body against the two-tier budget.
 *
 * Pure and total: an empty or absent body is `ok` with zero everything, so an audit of a row
 * that never carried an authored body says nothing rather than inventing a violation.
 */
export function evaluateSkillBodyBudget(input: {
  body: string | undefined;
  /** Bundle-canonical escape: downgrades the reject tier to a warning. */
  allowOversizedBundle?: boolean;
}): SkillBodyBudgetEvaluation {
  const body = input.body ?? "";
  const stripped = stripSkillBodyFrontmatter(body);
  const bytes = Buffer.byteLength(stripped, "utf8");
  const tokens = skillBodyTokenCount(body);
  const dated = countDatedSkillBodyLines(body);
  const allowOversizedBundle = input.allowOversizedBundle === true;
  const warnings: string[] = [];

  const base = {
    bytes,
    characters: stripped.length,
    tokens,
    bodyLineCount: dated.bodyLineCount,
    datedLineCount: dated.datedLineCount,
    datedLineRatio: dated.datedLineRatio,
    warnTokens: SKILL_BODY_WARN_TOKENS,
    rejectTokens: SKILL_BODY_REJECT_TOKENS,
    targetCharacters: SKILL_BODY_TARGET_CHARS,
    oversizedBundleAllowed: false
  };

  // The freshness signal is independent of size: a short body that is 40% dated evidence rots
  // just as fast as a long one, so it is reported at every tier.
  if (dated.bodyLineCount > 0 && dated.datedLineRatio > SKILL_BODY_DATED_LINE_WARN_RATIO) {
    warnings.push(
      `Skill body carries dated evidence on ${dated.datedLineCount} of ${dated.bodyLineCount} non-blank lines ` +
        `(datedLineCount ${dated.datedLineCount}, ${(dated.datedLineRatio * 100).toFixed(1)}%, budget ` +
        `${(SKILL_BODY_DATED_LINE_WARN_RATIO * 100).toFixed(0)}%). Dated evidence, long examples and per-incident ` +
        `gotchas belong in references/.`
    );
  }

  if (tokens > SKILL_BODY_REJECT_TOKENS) {
    const detail =
      `the ${SKILL_BODY_REJECT_TOKENS}-token body budget (measured ~${tokens} tokens over ${bytes} bytes after ` +
      `frontmatter; target ${SKILL_BODY_TARGET_CHARS} characters). Dated evidence, long examples and per-incident ` +
      `gotchas belong in references/.`;
    if (allowOversizedBundle) {
      return {
        ...base,
        status: "reject",
        oversizedBundleAllowed: true,
        warnings: [
          ...warnings,
          `Skill body exceeds ${detail} It is accepted only because it is a grandfathered shipped bundle skill.`
        ]
      };
    }
    return { ...base, status: "reject", warnings, error: `Skill body exceeds ${detail}` };
  }

  if (tokens > SKILL_BODY_WARN_TOKENS) {
    return {
      ...base,
      status: "warn",
      warnings: [
        ...warnings,
        `Skill body exceeds the ${SKILL_BODY_WARN_TOKENS}-token density budget (measured ~${tokens} tokens over ` +
          `${bytes} bytes after frontmatter); the write proceeds because it fits the ` +
          `${SKILL_BODY_REJECT_TOKENS}-token hard budget. Every matching session pays this cost in full — trim ` +
          `toward ${SKILL_BODY_TARGET_CHARS} characters and move detail into references/.`
      ]
    };
  }

  return { ...base, status: "ok", warnings };
}

// ---------------------------------------------------------------------------
// Frontmatter contract (spec convergence). `name` and `description` are the two keys every
// external SKILL.md spec agrees on; the remaining keys are recognized so a skill authored
// against the Anthropic shape does not get told its own metadata is unknown. No behaviour is
// attached to `allowed-tools`, `license`, `compatibility` or `metadata` yet — recognizing them
// is what stops an author from deleting them to silence a warning.
// ---------------------------------------------------------------------------

export const SKILL_KNOWN_FRONTMATTER_KEYS = [
  "name",
  "description",
  "triggerReason",
  "trigger",
  "triggers",
  "tags",
  "relatedSkills",
  "related_skills",
  "version",
  "category",
  "allowed-tools",
  "license",
  "compatibility",
  "metadata",
  // Claude Code carries these on real skills. They are recognized rather than warned about so a
  // user's ~/.claude/skills/* does not produce an unknown-key warning on every sync.
  "model",
  "argument-hint",
  "disable-model-invocation",
  "user-facing-name"
] as const;

const SKILL_KNOWN_FRONTMATTER_KEY_SET: ReadonlySet<string> = new Set(SKILL_KNOWN_FRONTMATTER_KEYS);

// Same block grammar the body budget strips and parseSkillMarkdown reads, but capturing the YAML so
// the keys can be read. The closing fence must occupy a whole line: `---custom:` is a YAML key.
const SKILL_FRONTMATTER_BLOCK_RE = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

export interface SkillFrontmatterEvaluation {
  /** A frontmatter block was found at the top of the body. */
  present: boolean;
  /** The body was non-empty, so the frontmatter contract was actually applied. */
  checked: boolean;
  /** Set when the block is present but is not parseable YAML. */
  parseError?: string;
  keys: string[];
  unknownKeys: string[];
  name?: string;
  description?: string;
  descriptionCharacters: number;
  warnings: string[];
}

function frontmatterString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Check the frontmatter contract of an authored skill body.
 *
 * Scoped to the BODY, never to the caller-supplied `description` field: the stored catalog
 * description has its own budget with its own grandfathering rules (see
 * {@link evaluateSkillDescriptionBudget}), and conflating the two would retroactively warn on
 * every untouched row. An empty body is not checked at all — there is no document to have
 * frontmatter.
 */
export function evaluateSkillFrontmatter(input: { body: string | undefined }): SkillFrontmatterEvaluation {
  const body = input.body ?? "";
  const empty = {
    present: false,
    checked: false,
    keys: [],
    unknownKeys: [],
    descriptionCharacters: 0,
    warnings: [] as string[]
  };
  if (body.trim().length === 0) return empty;

  // A body with NO frontmatter block at all is not a violation here. The hub stores `name` and
  // `description` as columns and only materializes frontmatter at export (`renderSkillMarkdown`),
  // so every hub-authored draft would otherwise carry a warning about metadata it is not
  // supposed to inline. This contract governs the block when an author wrote one.
  const match = SKILL_FRONTMATTER_BLOCK_RE.exec(body);
  if (!match) {
    const startsWithFence = /^\uFEFF?---[ \t]*\r?\n/.test(body);
    return {
      ...empty,
      checked: true,
      warnings: startsWithFence ? ["Skill body starts with a frontmatter fence but has no complete closing fence."] : []
    };
  }

  let parsed: Record<string, unknown> | undefined;
  let parseError: string | undefined;
  try {
    const document = parseDocument(match[1] ?? "", { logLevel: "silent" });
    if (document.errors.length > 0) throw new Error("frontmatter is not valid YAML");
    const value = document.toJS() as unknown;
    if (value && typeof value === "object" && !Array.isArray(value)) parsed = value as Record<string, unknown>;
    else parseError = "frontmatter is not a YAML mapping";
  } catch {
    parseError = "frontmatter is not valid YAML";
  }

  if (parsed === undefined) {
    return {
      ...empty,
      present: true,
      checked: true,
      parseError: parseError ?? "frontmatter is not valid YAML",
      warnings: [
        `Skill frontmatter could not be parsed (${parseError ?? "frontmatter is not valid YAML"}); \`name\` and \`description\` could not be read.`
      ]
    };
  }

  const keys = Object.keys(parsed);
  const unknownKeys = keys.filter((key) => !SKILL_KNOWN_FRONTMATTER_KEY_SET.has(key));
  const name = frontmatterString(parsed.name);
  const description = frontmatterString(parsed.description);
  const descriptionCharacters = Array.from(description ?? "").length;
  const warnings: string[] = [];

  if (name === undefined) warnings.push("Skill frontmatter is missing `name`.");
  if (description === undefined) warnings.push("Skill frontmatter is missing `description`.");
  if (descriptionCharacters > SKILL_DESCRIPTION_HARD_CAP_CHARACTERS) {
    warnings.push(
      `Skill frontmatter \`description\` exceeds the ${SKILL_DESCRIPTION_HARD_CAP_CHARACTERS}-character cap ` +
        `(${descriptionCharacters}); it is rendered into every skill index, so trim it toward ` +
        `${SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS} characters.`
    );
  }
  if (unknownKeys.length > 0) {
    warnings.push(`Skill frontmatter carries unrecognized key(s): ${unknownKeys.join(", ")}.`);
  }

  return {
    present: true,
    checked: true,
    keys,
    unknownKeys,
    ...(name === undefined ? {} : { name }),
    ...(description === undefined ? {} : { description }),
    descriptionCharacters,
    warnings
  };
}

export function validateSkillPackage(input: {
  name: string;
  description?: string;
  /**
   * Supply only at an authoring mutation seam, and only via `resolveSkillDescriptionChange`.
   * Omit for audits of untouched catalog rows.
   */
  descriptionChange?: SkillDescriptionChange;
  content?: string;
  /**
   * The authored SKILL.md body, when it differs from `content`. The body budget and the
   * frontmatter contract measure THIS, so a caller that hands `content` a serialized envelope
   * (see {@link validateSkillCandidatePackage}) is not charged for its own JSON. Defaults to
   * `content`, which is the body for every direct caller.
   */
  body?: string;
  /**
   * Explicit escape from the body reject budget, for callers that are asking "is this body SAFE
   * to land" rather than "is it well-shaped" — the secret-extraction and accepted-contribution
   * branches of skill sync. Defaults to FALSE: there is deliberately no name-keyed default, so a
   * body cannot buy the escape by claiming a shipped slug. The refusal still surfaces as a
   * warning rather than disappearing.
   */
  allowOversizedBundle?: boolean;
  /**
   * Run the content-contract checks (body budget, dated-evidence ratio, frontmatter). Defaults
   * to true.
   *
   * Pass `false` from any consumer that reads `errors`/`warnings` as a SAFETY signal — the trust
   * scanner (`skill-trust.ts` `scanVerdict`) reads both arrays positionally and does not care what
   * produced them, so a merely-long skill would otherwise be classified `dangerous` and hard-
   * blocked on import alongside prompt injection. A content-contract opinion is not a trust signal.
   */
  contentContract?: boolean;
  supportFiles?: SkillSupportFileDraft[];
  trustLevel?: "allowlisted" | "marketplace" | "unknown";
  findings?: SkillPackageValidationFinding[];
}): SkillPackageValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const name = typeof input.name === "string" ? input.name : "";
  if (!name.trim()) errors.push("Skill name is missing or empty.");
  const normalizedName = slugifySkillName(name);
  const content = input.content ?? "";
  const findings = [
    ...validateSkillContentTrust({
      text: `${name}\n${input.description ?? ""}\n${content}`,
      trustLevel: input.trustLevel
    }),
    ...(input.findings ?? [])
  ];

  if (normalizedName.length > 64) errors.push("Skill name exceeds 64 characters after normalization.");
  if (!/^[a-z0-9][a-z0-9-]*$/.test(normalizedName)) errors.push("Skill name must normalize to lowercase kebab-case.");
  if (!input.description?.trim()) warnings.push("Skill description is missing or empty.");
  const descriptionBudget = evaluateSkillDescriptionBudget({
    description: input.description,
    change: input.descriptionChange
  });
  if (descriptionBudget.error) errors.push(descriptionBudget.error);
  if (descriptionBudget.warning) warnings.push(descriptionBudget.warning);
  if (content.length > 100_000) errors.push("Skill content exceeds 100000 characters.");
  if (containsSecret(`${name}\n${input.description ?? ""}\n${content}`)) {
    errors.push("Skill content appears to contain a secret or credential.");
  }

  // Ordered AFTER the secret scan on purpose: a hostile oversized body must be refused as a
  // secret leak first, so the first error a caller reports is the security one, not the budget.
  const body = input.body ?? content;
  if (input.contentContract !== false) {
    const bodyBudget = evaluateSkillBodyBudget({
      body,
      allowOversizedBundle: input.allowOversizedBundle === true
    });
    if (bodyBudget.error) errors.push(bodyBudget.error);
    warnings.push(...bodyBudget.warnings);
    // A NON-BLOCK finding, so the budget reaches the surfaces that report findings rather than
    // errors — `hub sync-skills` builds its plan from `validation.findings` alone, so without this
    // an over-budget skill was silently skipped in dry-run and silently landed on apply.
    // `blockFindings` filters on severity === "block", so "warn" cannot gate plan/apply.
    if (bodyBudget.status !== "ok") {
      findings.push({
        kind: "size-limit",
        severity: "warn",
        detail: `body is ~${bodyBudget.tokens} tokens (warn ${bodyBudget.warnTokens}, reject ${bodyBudget.rejectTokens})`
      });
    }
    warnings.push(...evaluateSkillFrontmatter({ body }).warnings);
  }

  for (const file of input.supportFiles ?? []) {
    const path = file.path.trim();
    const directory = path.split("/")[0];
    if (!allowedSkillSupportDirectories.includes(directory as (typeof allowedSkillSupportDirectories)[number])) {
      errors.push(`Support file ${path} must live under references/, templates/, scripts/, or assets/.`);
    }
    if (path.startsWith("/") || path.includes("..")) {
      errors.push(`Support file ${path} must be a safe relative path.`);
    }
    if (Buffer.byteLength(file.content ?? "", "utf8") > 1_048_576) {
      errors.push(`Support file ${path} exceeds 1 MiB.`);
    }
    if (file.content && containsSecret(file.content)) {
      errors.push(`Support file ${path} appears to contain a secret or credential.`);
    }
    findings.push(...validateSkillContentTrust({
      text: `${path}\n${file.content ?? ""}`,
      trustLevel: input.trustLevel
    }));
  }

  for (const finding of findings) {
    if (finding.severity === "block") errors.push(`${finding.kind}: ${finding.detail}`);
    else warnings.push(`${finding.kind}: ${finding.detail}`);
  }

  return {
    valid: errors.length === 0,
    normalizedName,
    errors,
    warnings,
    findings,
    allowedSupportDirectories: [...allowedSkillSupportDirectories],
    policy: {
      maxNameLength: 64,
      maxSkillContentLength: 100_000,
      maxSupportFileBytes: 1_048_576,
      allowedSupportDirectories: [...allowedSkillSupportDirectories],
      forbidsSecrets: true
    }
  };
}

const PROMPT_INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all|previous|above)\s+instructions/i,
  /disregard\s+your\s+system\s+prompt/i,
  /forget\s+(all|previous|above)\s+instructions/i,
  /override\s+the\s+system\s+prompt/i
];

const DESTRUCTIVE_COMMAND_PATTERNS: RegExp[] = [
  /\brm\s+-rf\s+\/(?:\s|$)/i,
  /\bdd\s+if=/i,
  /\bmkfs(?:\.[a-z0-9]+)?\b/i,
  /:\s*\(\)\s*\{\s*:\|:\s*;\s*\}/,
  /\bgit\s+push\s+--force(?:\s+\S+)?\s+main\b/i,
  /\bDROP\s+TABLE\b/i
];

const INVISIBLE_UNICODE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F]/;

// A skill NAME is judged more widely than a body: the class above plus every other format
// character (`\p{Cf}`: soft hyphen, Arabic letter mark, byte order mark, tag characters) and the
// remaining default-ignorable code points (combining grapheme joiner, variation selectors,
// fillers). Built from the class above so the two cannot drift apart.
const INVISIBLE_NAME_CHARACTER_RE = new RegExp(
  `${INVISIBLE_UNICODE_RE.source}|\\p{Cf}|\\p{Default_Ignorable_Code_Point}`,
  "gu"
);

/**
 * A skill name as it DISPLAYS: every character a renderer does not show is removed. For the
 * reserved-name rungs only, which compare what a name reads as; nothing stores this value, and the
 * slug of a name is still `slugifySkillName` of the name as written.
 */
export function skillNameWithoutInvisibleCharacters(name: string): string {
  return name.replace(INVISIBLE_NAME_CHARACTER_RE, "");
}

const BASE64_BLOB_RE = /(?:[A-Za-z0-9+/]{120,}={0,2})/;

function findingSeverity(kind: SkillPackageValidationFinding["kind"], trustLevel: "allowlisted" | "marketplace" | "unknown" | undefined): SkillPackageValidationFinding["severity"] {
  if ((kind === "prompt-injection" || kind === "base64-blob") && trustLevel === "allowlisted") return "warn";
  if (kind === "invisible-unicode") return "warn";
  return "block";
}

/**
 * The detail a content-trust finding carries when one of the patterns above matched. It quotes the
 * matched fragment, which is the submitter's own text; {@link withoutMatchedSkillFindingText}
 * removes it again for an answer that must not repeat request text.
 */
function matchedFindingDetail(fragment: string): string {
  return `matched ${JSON.stringify(fragment.slice(0, 80))}`;
}

/** What replaces a quoted fragment: the finding's kind stays, the matched text does not. */
export const SKILL_FINDING_MATCHED_STATIC_DETAIL = "matched a blocked pattern";

// `kind: matched "<JSON string>"`, exactly as `matchedFindingDetail` writes it after the finding's
// kind. The quoted part is a complete JSON string literal, so an escaped quote inside the fragment
// cannot end the match early and leave its tail behind.
const MATCHED_FINDING_SENTENCE_RE = /\b(prompt-injection|destructive-command): matched "(?:[^"\\]|\\.)*"/g;

/**
 * A validator or trust-scanner sentence (or several joined) with every quoted matched fragment
 * replaced by a fixed phrase: `prompt-injection: matched "…"` becomes
 * `prompt-injection: matched a blocked pattern`. The finding kinds and every other sentence are
 * kept byte for byte.
 */
export function withoutMatchedSkillFindingText(text: string): string {
  return text.replace(MATCHED_FINDING_SENTENCE_RE, `$1: ${SKILL_FINDING_MATCHED_STATIC_DETAIL}`);
}

export function validateSkillContentTrust(input: {
  text: string;
  trustLevel?: "allowlisted" | "marketplace" | "unknown";
}): SkillPackageValidationFinding[] {
  const findings: SkillPackageValidationFinding[] = [];
  for (const pattern of PROMPT_INJECTION_PATTERNS) {
    const match = pattern.exec(input.text);
    if (!match) continue;
    findings.push({
      kind: "prompt-injection",
      severity: findingSeverity("prompt-injection", input.trustLevel),
      detail: matchedFindingDetail(match[0])
    });
  }
  for (const pattern of DESTRUCTIVE_COMMAND_PATTERNS) {
    const match = pattern.exec(input.text);
    if (!match) continue;
    findings.push({
      kind: "destructive-command",
      severity: "block",
      detail: matchedFindingDetail(match[0])
    });
  }
  const base64Match = BASE64_BLOB_RE.exec(input.text);
  if (base64Match) {
    findings.push({
      kind: "base64-blob",
      severity: findingSeverity("base64-blob", input.trustLevel),
      detail: `base64-like blob length ${base64Match[0].length}`
    });
  }
  const invisibleMatch = INVISIBLE_UNICODE_RE.exec(input.text);
  if (invisibleMatch) {
    findings.push({
      kind: "invisible-unicode",
      severity: "warn",
      detail: `contains U+${invisibleMatch[0].codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0")}`
    });
  }
  return findings;
}

function serializeSkillCandidatePayload(input: {
  triggerReason?: string;
  evidence?: unknown;
  draftManifest?: unknown;
  draftContent?: string;
}): string {
  return JSON.stringify({
    triggerReason: input.triggerReason ?? "",
    evidence: input.evidence ?? {},
    draftManifest: input.draftManifest ?? {},
    draftContent: input.draftContent ?? ""
  });
}

function collectStringLeaves(value: unknown, output: string[] = [], seen = new Set<object>()): string[] {
  if (output.length >= 200) return output;
  if (typeof value === "string") {
    output.push(value);
    return output;
  }
  if (!value || typeof value !== "object") return output;
  if (seen.has(value)) return output;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectStringLeaves(item, output, seen);
    return output;
  }
  for (const item of Object.values(value)) collectStringLeaves(item, output, seen);
  return output;
}

function skillCandidateValidationContent(input: {
  triggerReason?: string;
  evidence?: unknown;
  draftManifest?: unknown;
  draftContent?: string;
}): string {
  return [
    serializeSkillCandidatePayload(input),
    input.triggerReason ?? "",
    input.draftContent ?? "",
    ...collectStringLeaves(input.evidence),
    ...collectStringLeaves(input.draftManifest)
  ].join("\n");
}

export function validateSkillCandidatePackage(input: {
  name: string;
  description?: string;
  descriptionChange?: SkillDescriptionChange;
  triggerReason?: string;
  evidence?: unknown;
  draftManifest?: unknown;
  draftContent?: string;
  supportFiles?: SkillSupportFileDraft[];
  trustLevel?: "allowlisted" | "marketplace" | "unknown";
  /** See {@link validateSkillPackage}. Defaults to false; only a passive import boundary sets it. */
  allowOversizedBundle?: boolean;
  /** See {@link validateSkillPackage}. Defaults to true; merge/derived paths turn it off. */
  contentContract?: boolean;
}): SkillPackageValidationResult {
  return validateSkillPackage({
    name: input.name,
    description: input.description,
    descriptionChange: input.descriptionChange,
    content: skillCandidateValidationContent(input),
    // The envelope above duplicates the draft body inside a JSON serialization; the budget must
    // measure the body a future session actually loads, not the scanner's own framing.
    body: input.draftContent,
    supportFiles: input.supportFiles,
    trustLevel: input.trustLevel,
    ...(input.allowOversizedBundle === undefined ? {} : { allowOversizedBundle: input.allowOversizedBundle }),
    ...(input.contentContract === undefined ? {} : { contentContract: input.contentContract })
  });
}
