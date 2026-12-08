import { buildRetrievalScoreIndex } from "./internal.js";
import { narrowSkillCandidatePool } from "../skill-forge/retrieval.js";
import { skillRankingSignals } from "../skill-ranking.js";
import { isSkillLoadableByActor, oneLineSkillDescription, slugifySkillName } from "../skills.js";
import { countTokens } from "../tokenizer.js";
import { SKILL_HINT_BLOCK_TOKEN_BUDGET } from "../prompt-token-budgets.js";
import { knobNumber, knobString } from "../tuning/accessors.js";
import type { AgentSurface, ContextBundle, ContextFrameV1, GoalContext, HubDataset, SkillCandidate, SkillUsageRecord, UUID } from "../types.js";
import type { HubTuning } from "../tuning/types.js";
import { SKILL_ADVERTISEMENT_MODES, type SkillAdvertisementMode } from "../tuning/knobs/hints.js";

/**
 * Resolve the active advertisement arm from workspace tuning. Lives here (not in the runtime
 * helpers module) so the latency-sensitive hook bundle can read the knob without pulling the
 * embedding/ANN runtime in behind it.
 */
export function resolveSkillAdvertisementMode(tuning?: HubTuning): SkillAdvertisementMode {
  const mode = knobString("hints.skillAdvertisementMode", tuning);
  if ((SKILL_ADVERTISEMENT_MODES as readonly string[]).includes(mode)) {
    return mode as SkillAdvertisementMode;
  }
  throw new Error(`Unsupported skill advertisement mode: ${mode}`);
}

export const SKILL_HINT_LOAD_CONTRACT = knobString("hints.skillLoadContract");
export const SKILL_HINT_INSTRUCTION_EXCERPT_MAX_CHARS = 700;
export const SKILL_ADVERTISEMENT_CATEGORY_MAX_CHARS = 40;
export const SKILL_ADVERTISEMENT_NAME_MAX_CHARS = 80;
/**
 * Hard cap for the one-line skill description carried on a hint line. Matches the skill-forge
 * description SOFT budget (`skill-forge/validation.ts`), which until now governed a field no
 * model-facing surface ever read.
 */
export const SKILL_HINT_DESCRIPTION_MAX_CHARS = 160;
export { SKILL_HINT_BLOCK_TOKEN_BUDGET };
/**
 * The degradation FLOOR for the hint block: what is delivered when not even a single
 * description-less hint line fits the room the caller actually has left.
 *
 * W0.2: the block is `atomic` at the UserPromptSubmit seam, so a block that overshoots the
 * remaining room used to be deleted whole — every hint AND the pointer at how to find one. The
 * floor keeps the one fact that survives at any size: the skills exist and here is the call that
 * lists them. It advertises NO skill id (nothing loadable was named), so delivery accounting still
 * records the selected hints as dropped rather than claiming an offer the agent never saw.
 */
export const SKILL_HINT_BLOCK_POINTER_LINE =
  "Serai skills: hint block trimmed for room — list loadable skills with `hub context-frame --include skills --json`.";
export const SKILL_RESOURCE_REL_PREFIX = "skill/";
/**
 * Retrieval-only hints need a genuinely strong absolute cosine, not merely first place in a
 * weak result set. This matches the context evidence renderer's existing `high` confidence band.
 */
export const SKILL_HINT_MIN_SEMANTIC_SIMILARITY = 0.6;
/** A single explicit delegate-role phrase is enough to activate the conservative role-fit gate. */
export const SKILL_HINT_DELEGATE_ROLE_SIGNAL_MIN = 1;
/** Require multiple orchestration-control signals before classifying a skill as role-specific. */
export const SKILL_HINT_ORCHESTRATOR_ROLE_SIGNAL_MIN = 2;
export type SkillHintTaskRole = "delegate" | "general";
export interface SkillHintExecutionContext {
  /** Host/provider family for the delegated lane (for example "codex" or "claude"). */
  provider?: string;
  /** Host-known agent surface. */
  surface?: AgentSurface;
  /** Host-known lane/task kind, normally the fleet lane role. */
  taskKind?: string;
  /** Explicit capability fact. Undefined means the host does not know and the gate fails open. */
  mcpAvailable?: boolean;
}
export type ContextFrameSkillResourceRel = `skill/${string}`;

export function skillResourceRel(skillId: string): ContextFrameSkillResourceRel {
  const rel = `${SKILL_RESOURCE_REL_PREFIX}${skillId}`;
  const parsedSkillId = rel.slice(SKILL_RESOURCE_REL_PREFIX.length);
  if (!parsedSkillId || parsedSkillId.includes("/") || parsedSkillId.includes("?") || parsedSkillId.includes("#")) {
    throw new Error(`Invalid context resource rel "${rel}": expected skill/{skillId}.`);
  }
  return rel as ContextFrameSkillResourceRel;
}

export type SkillHintWhy = ContextFrameV1["untrustedEvidence"][number]["why"];

export type SkillHintCandidate = ContextFrameV1["untrustedEvidence"][number];

export type SkillHintCandidateDetail = Omit<SkillHintCandidate, "kind" | "pointer"> & {
  /** Internal ranking/materialization path; never serialized into a passive frame. */
  loadPath: string;
  /**
   * Sanitized one-line skill description for the model-facing hint line (SEC-05A widening:
   * always through {@link budgetSkillAdvertisementMetadata}, never raw authored bytes).
   */
  description?: string;
  /** Render-safe terms that actually matched the task text, strongest first. */
  matched?: string[];
  /** Estimated cost of loading the body, in tokens; absent when the body size is unknown. */
  bodyTokens?: number;
  taskScore: number;
  intentScore: number;
  explicitRequest: boolean;
  goalBoost: number;
  // ctx-audit-v1 P3a: raw retrieval (semantic) score for this skill, read from the
  // retrieval engine's own item scores (bundle.items), plus the normalized+boosted
  // weight actually folded into rawRelevance. See selectSkillHintCandidatesDetailed.
  retrievalScore: number;
  semanticSimilarity?: number;
  retrievalWeight: number;
  roleFit: "compatible" | "mismatch";
  executionContextFit: "compatible" | "mismatch";
  executionContextMismatchReason?: string;
  effectivenessScore: number;
  indexPenalty: number;
  totalScore: number;
  selected: boolean;
  rejectReason?: "below-semantic-quality" | "role-mismatch" | "execution-context-mismatch" | "below-floor" | "below-dominance" | "over-limit";
};

export interface SkillHintSelectionOptions {
  limit?: number;
  floor?: number;
  tuning?: HubTuning;
  // D2 (skills.continuous-learning.v1): store-side ANN top-K shortlist. When provided (a caller
  // holding the store resolved it via searchSkillsByEmbedding), the hint candidate set becomes
  // union(lexical prefilter, ANN top-K) before the unchanged scorer runs. Absent → the scorer
  // sees bundle.skills as-is (byte-stable).
  annCandidates?: readonly SkillCandidate[];
  // D4 (skills.continuous-learning.v1) — injection discipline. Slugs (any alias form) that must
  // NEVER be offered as a hint:
  //  - `loadedSkillNames`: skills already evidenced as loaded THIS session (Skill-tool / report
  //    evidence). "Never hint what's already loaded."
  //  - `suppressSkillSlugs`: skills OFFERED earlier in this session and not (yet) loaded — the
  //    session-adaptive throttle that stops the immediate re-nagging cross-frame.
  // Both are excluded from the scored pool BEFORE ranking, so an excluded skill can neither be
  // selected nor influence the dominance floor. Empty/absent on both → byte-stable (the pool is
  // returned by reference and the scorer output is identical to the pre-D4 path).
  loadedSkillNames?: readonly string[];
  suppressSkillSlugs?: readonly string[];
  /** Explicit host-known lane role. Omitted callers retain conservative task-text inference. */
  taskRole?: SkillHintTaskRole;
  /**
   * Explicit host-known execution facts. Every absent dimension is unknown and therefore
   * deliberately fail-open; callers must never manufacture a negative capability assertion.
   */
  executionContext?: SkillHintExecutionContext;
  /**
   * Optional host-known materialization probe for the rendered load pointer. Absent → the pointer
   * is resolved from the skill record's own install evidence (see {@link resolveSkillHintLoadPath}).
   */
  materialization?: SkillHintMaterialization;
}

function resolveSkillHintSelectionOptions(
  options: number | SkillHintSelectionOptions = {},
  legacyFloor?: number
): Required<Pick<SkillHintSelectionOptions, "limit" | "floor">> & Pick<SkillHintSelectionOptions, "tuning" | "annCandidates" | "loadedSkillNames" | "suppressSkillSlugs" | "taskRole" | "executionContext" | "materialization"> {
  if (typeof options === "number") {
    return {
      limit: options,
      floor: legacyFloor ?? knobNumber("hints.skillScoreFloor"),
      tuning: undefined,
      annCandidates: undefined,
      loadedSkillNames: undefined,
      suppressSkillSlugs: undefined,
      taskRole: undefined,
      executionContext: undefined,
      materialization: undefined
    };
  }
  return {
    limit: options.limit ?? knobNumber("hints.skillDefaultLimit", options.tuning),
    floor: options.floor ?? knobNumber("hints.skillScoreFloor", options.tuning),
    tuning: options.tuning,
    annCandidates: options.annCandidates,
    loadedSkillNames: options.loadedSkillNames,
    suppressSkillSlugs: options.suppressSkillSlugs,
    taskRole: options.taskRole,
    executionContext: options.executionContext,
    materialization: options.materialization
  };
}

// D4 injection discipline: the set of skill slugs that must never be offered as a hint this
// frame — union(loaded this session, offered-not-loaded earlier this session). Returns an empty
// set when neither input carries entries so the caller can keep the byte-stable identity path.
function excludedSkillHintSlugs(
  loadedSkillNames: readonly string[] | undefined,
  suppressSkillSlugs: readonly string[] | undefined
): Set<string> {
  const excluded = new Set<string>();
  for (const name of loadedSkillNames ?? []) {
    if (typeof name === "string" && name.trim()) excluded.add(slugifySkillName(name));
  }
  for (const slug of suppressSkillSlugs ?? []) {
    if (typeof slug === "string" && slug.trim()) excluded.add(slugifySkillName(slug));
  }
  return excluded;
}

const SKILL_HINT_STOPWORDS = new Set([
  "agent",
  "bench",
  "benchmark",
  "candidate",
  "cell",
  "change",
  "changes",
  "codex",
  "code",
  "commit",
  "commits",
  "fix",
  "hub",
  "implement",
  "implementation",
  "incumbent",
  "project",
  "recent",
  "review",
  "reviewing",
  "reviews",
  "seed",
  "seeded",
  "session",
  "skill",
  "skills",
  "task",
  "update",
  "work",
  "working"
]);

/**
 * English function words. The incumbent stoplist above is a DOMAIN list (`hub`, `commit`,
 * `bench`…) and carries no grammar words, so on the live catalog a task like
 * "add a webhook that fires on GitHub push" scored `add` and `that` exactly as high as
 * `webhook` — `hermes-desktop-plugins` (matched `add`, `that`) outranked
 * `serai-triggers-events` (matched `webhook`, `fires`). Tokens shorter than three characters
 * are already dropped by `normalizedTokens`; they are listed anyway so the set reads as the
 * closed-class vocabulary it is and stays correct if that length floor ever moves.
 */
const SKILL_HINT_FUNCTION_WORD_STOPWORDS = new Set([
  "a", "about", "add", "after", "also", "an", "and", "another", "are", "as", "at", "auto", "be",
  "been", "before", "between", "but", "by", "can", "could", "did", "do", "does", "for", "from",
  "get", "had", "has", "have", "he", "how", "i", "if", "in", "into", "is", "it", "its", "just",
  "make", "me", "my", "never", "no", "not", "of", "on", "or", "our", "over", "run", "set", "she",
  "should", "than", "that", "the", "their", "then", "these", "they", "this", "those", "to",
  "under", "use", "was", "we", "were", "what", "when", "where", "which", "who", "whom", "will",
  "with", "would", "yes", "you", "your"
]);

/**
 * SKR-24 — product, surface and lane nouns. The live UserPromptSubmit hint block on 2026-09-12
 * rendered three matches built entirely out of them (`matched: hermes, agents`,
 * `matched: another, between, serai`, `matched: auto, serai` — evidence E8). They are the words
 * that describe the *substrate every skill in this catalog already runs on*, so their document
 * frequency is ≈ N: they separate no two skills, they only make the rendered `matched:` list look
 * like a real reason when there is none.
 *
 * Deliberately a THIRD set rather than entries on `SKILL_HINT_STOPWORDS`: that set is the shared
 * tokenizer (`tools/tool-search.ts`, `coach.ts`, the harness task lens — see the note above
 * `isSkillHintStopword`). A tool literally named `hub_load_tools` and the capability cards keyed on
 * `tool`/`tools`/`lane` must keep scoring these; only the skill-hint ranker must stop.
 *
 * Compounds survive: `normalizedTokens` emits the whole `serai-memory` token before it splits, and
 * only the bare `serai` part is dropped — so a task that names a skill outright still matches it.
 */
const SKILL_HINT_PRODUCT_WORD_STOPWORDS = new Set([
  "agents",
  "claude",
  "hermes",
  "lane",
  "lines",
  "openclaw",
  "serai",
  "tokens",
  "tool",
  "tools"
]);

/**
 * The SHARED stoplist — domain words only, exactly as it was before SKR-4. `normalizedTokens` is
 * not a private helper: `normalizeSkillHintTokens` is the tokenizer for `tools/tool-search.ts`
 * (query + haystack), `coach.ts` (capability-card matching) and the harness task-token lens.
 * Widening THIS predicate silently retunes all three — it killed the `receipts-audit` card's
 * `"run"` token outright — so the English function words live on the scorer predicate below and
 * reach only the skill-hint ranking path.
 */
function isSkillHintStopword(token: string): boolean {
  return SKILL_HINT_STOPWORDS.has(token) ||
    /^bench[._-]?l2$/.test(token) ||
    /^hub[._-]?(?:candidate|incumbent|off)$/.test(token);
}

/**
 * Closed-class English function word membership, exported ALONE — not the scorer predicate, and
 * not the domain or product lists it composes with above.
 *
 * `tools/tool-search-relevance.ts` needs exactly this one list and nothing else: its relevance
 * gate requires query-word evidence, and an article or preposition ("get *the* context frame")
 * can never be evidence of a capability, so requiring it vetoes the correct tool. The domain and
 * product lists must stay OUT of that gate — `delete project` must not degrade into a search for
 * any delete operation — which is why this is a separate export and not `isSkillHintScorerStopword`.
 * Nothing here changes either tokenizer; both still emit these tokens for every existing consumer.
 */
export function isEnglishFunctionWord(token: string): boolean {
  return SKILL_HINT_FUNCTION_WORD_STOPWORDS.has(token);
}

/** Domain stoplist + English function words + product/surface nouns. Skill-hint ranking only. */
function isSkillHintScorerStopword(token: string): boolean {
  return isSkillHintStopword(token) ||
    SKILL_HINT_FUNCTION_WORD_STOPWORDS.has(token) ||
    SKILL_HINT_PRODUCT_WORD_STOPWORDS.has(token);
}

/**
 * Stable cache key for the query-time ANN embedding (D4): lowercased, whitespace-collapsed task
 * text so byte-identical / spacing-only-different tasks within a session reuse one embed. Kept
 * deliberately conservative (no token sorting) so semantically distinct tasks never collide.
 */
export function normalizeSkillHintTaskText(task: string): string {
  return task.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Lowercase + NFC for every natural-language string this module tokenizes. Both sides of every
 * skill-hint comparison (task text and skill name/description/trigger) go through the one
 * normalizer, so a composed `ç` (U+00E7) in the task matches a decomposed `c`+U+0327 in a skill
 * description. NFC is the identity on ASCII; the ASCII guard keeps `normalize` off that path.
 */
const SKILL_HINT_NON_ASCII = /[^\u0000-\u007f]/;

function normalizeSkillHintText(value: string): string {
  const lowered = value.toLowerCase();
  return SKILL_HINT_NON_ASCII.test(lowered) ? lowered.normalize("NFC") : lowered;
}

/**
 * A token counts as content when it carries a letter or a digit. The one exception is a token made
 * only of the word-internal punctuation the class already kept (`"..."`, `"--"`): the incumbent
 * accepted those and ASCII output must stay byte-identical. A run of bare combining marks is the
 * one thing `\p{M}` newly admits that is not a word, and it is dropped — matching the deliberate
 * guard at the sibling tokenizer in `session-intent.ts`. No ASCII code point is `\p{M}`, so this
 * predicate is a no-op on ASCII input.
 */
function carriesContent(token: string): boolean {
  return /[\p{L}\p{N}]/u.test(token) || !/\p{M}/u.test(token);
}

/**
 * A token below the three-character floor survives only when it carries a CJK LETTER or NUMBER.
 * The `(?=[\p{L}\p{N}])` lookahead is load-bearing: `Script_Extensions` also assigns combining
 * marks to these scripts (U+0305 and U+0323 list Katakana; U+3099/U+309A are the kana voicing
 * marks), so a bare script test let a one-letter Latin token ride in on its mark (`x` + U+0323).
 * No ASCII code point is in the class, so ASCII output is unchanged.
 */
const SHORT_TOKEN_SCRIPT = /(?=[\p{L}\p{N}])[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}]/u;

/**
 * CJK words are often one or two characters, so the 3-character floor drops real two-character
 * words such as 検索. A single CJK character is kept out: function words (の, 的, 수) would
 * otherwise match almost any skill text written in the same script, and the rarity weight does
 * not rescue that — in a mixed-language pool a particle only the same-script skills carry looks
 * rare, so it is lifted, not damped. The cost is real and accepted: a one-character content word
 * (查, 表, 앱, 웹) written on its own no longer tokenizes, exactly as before the exemption existed.
 *
 * "Two characters" is counted in letters and numbers, not UTF-16 units: a lone supplementary-plane
 * ideograph (U+20000 is one character, `length` 2), a lone character with a trailing separator
 * (`査-`) and a lone kana with a detached voicing mark are all still one character.
 */
function meetsTokenLengthFloor(token: string): boolean {
  if (token.length >= 3) return true;
  return SHORT_TOKEN_SCRIPT.test(token) && (token.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 2;
}

function normalizedTokens(
  value: string | undefined,
  isStopword: (token: string) => boolean = isSkillHintStopword
): string[] {
  const tokens = new Set<string>();
  const add = (token: string) => {
    if (meetsTokenLengthFloor(token) && carriesContent(token) && !isStopword(token)) tokens.add(token);
  };
  // Natural-language tokenizer (task prose, skill names, descriptions, trigger text) — not an
  // identifier sanitizer; nothing downstream slugs or persists these tokens. `\p{L}\p{N}` keeps a
  // Turkish/German/Cyrillic/CJK word whole instead of shattering it below the 3-char floor, and
  // `\p{M}` keeps combining marks attached (`"İ".toLowerCase()` is `i` + U+0307). On ASCII input
  // the class is equivalent to the incumbent `[^a-z0-9._-]+`.
  for (const token of normalizeSkillHintText(value ?? "").replace(/[^\p{L}\p{N}\p{M}._-]+/gu, " ").split(/\s+/)) {
    add(token);
    const parts = token.split(/[._-]+/);
    for (const part of parts) {
      add(part);
    }
    for (let index = 0; index < parts.length - 1; index += 1) {
      const left = parts[index]!;
      const right = parts[index + 1]!;
      if (!isStopword(left) && !isStopword(right)) add(`${left}-${right}`);
    }
  }
  return Array.from(tokens);
}

/**
 * Shared tokenizer (domain stoplist only). Tool search, the coach's capability-card matcher and
 * the harness task-token lens all call this; its output is unchanged by SKR-4. Declared as a
 * function, not an alias, so a `.map(normalizeSkillHintTokens)` caller can never pass an array
 * index in as the stopword predicate.
 */
export function normalizeSkillHintTokens(value: string | undefined): string[] {
  return normalizedTokens(value);
}

/** Skill-hint ranking tokenizer: shared stoplist PLUS the English function words. */
export function normalizeSkillHintScorerTokens(value: string | undefined): string[] {
  return normalizedTokens(value, isSkillHintScorerStopword);
}

const DELEGATE_ROLE_PATTERNS = [
  /\b(?:delegate|delegated|subagent|sub-agent)\s+(?:lane|task|brief|work|worktree|review|executor|reviewer)\b/,
  /\b(?:executor|reviewer|gate-reviewer|code-reviewer|librarian|qa)\s+(?:lane|task|role|worktree)\b/,
  /\b(?:assigned|working|acting|running)\s+(?:as\s+)?(?:an?\s+)?(?:delegate|executor|reviewer)\b/,
  /\byou\s+are\s+(?:an?\s+)?(?:delegate|executor|reviewer)\b/
] as const;

const ORCHESTRATOR_SKILL_PATTERNS = [
  /\borchestrator(?:-side)?\b/,
  /\boperator\s+runbook\b/,
  /\b(?:spawn|spawning|steer|steering|dispatch|dispatching)\b/,
  /\b(?:fleet|fan[- ]?out)\b/,
  /\b(?:delegating|orchestrating)\b/
] as const;

const DELEGATE_COMPATIBLE_SKILL_PATTERNS = [
  /\b(?:working|acting)\s+as\s+(?:an?\s+)?delegate\b/,
  /\bdelegate(?:-side|\s+protocol)\b/,
  /\bwhen\s+(?:an?\s+)?delegate\s+is\b/,
  /\bassigned\s+delegate\b/
] as const;

const NO_DELEGATION_PATTERN = /\b(?:no|without|not|never|do not|don t)\s+(?:(?:to|any|use|using|spawn|spawning|launch|launching)\s+)*(?:(?:[a-z0-9]+-)*delegat\w*|sub[ -]?agents?|fleets?|orchestrat\w*)\b/;
const SOLO_TASK_PATTERN = /\b(?:solo|single[ -]?agent)\b/;
const READ_ONLY_TASK_PATTERN = /\bread[ -]?only\b(?!\s*(?::|=)?\s*(?:no|false)\b)/;
const DELEGATION_SKILL_PATTERN = /\b(?:delegat\w*|sub[ -]?agents?|fleets?|orchestrat\w*|fan[ -]?out|spawning)\b/;
const POSITIVE_DELEGATION_PATTERN = /\b(?:delegat\w*|sub[ -]?agents?|fleets?|orchestrat\w*|fan[ -]?out|spawn\w*)\b/;

/**
 * Natural-language normalizer for the role-fit phrase matcher: the task prose and a skill's
 * declared role strings are reduced to space-separated words so the `\b`-anchored role patterns
 * and the `containsPhrase` whole-phrase test can run over them. Keeps `\p{L}\p{N}\p{M}` and `-`
 * so a Turkish or German role phrase is not shredded into sub-words that would match nothing; on
 * ASCII input it is equivalent to the incumbent `[^a-z0-9-]+`.
 */
function normalizedRoleText(value: string): string {
  return normalizeSkillHintText(value)
    .replace(/[^\p{L}\p{N}\p{M}-]+/gu, " ")
    .split(/\s+/)
    .filter((word) => word.length > 0 && carriesContent(word))
    .join(" ");
}

function roleStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  return [];
}

function declaredSkillHintRoles(skill: SkillCandidate): string[] {
  return [skill.metadata, skill.draftManifest].flatMap((source) => {
    if (!source) return [];
    return ["skillHintRoles", "agentRoles", "laneRoles", "roles"]
      .flatMap((key) => roleStrings(source[key]));
  }).map(normalizedRoleText).filter(Boolean);
}

function explicitlyRequestsSkill(taskText: string, skill: SkillCandidate): boolean {
  const task = normalizedRoleText(taskText);
  if (!task) return false;
  const name = normalizedRoleText(skill.name);
  const slug = slugifySkillName(skill.name);
  const containsPhrase = (phrase: string) => Boolean(phrase && ` ${task} `.includes(` ${phrase} `));
  return containsPhrase(name) || containsPhrase(slug);
}

/**
 * The task names the skill in plain words: its name minus the product/surface nouns every skill
 * shares (`serai-skill-forge` → "skill forge"), at least two words, as one phrase of the task.
 * `explicitlyRequestsSkill` recognizes only the exact name or slug; this is the spaced spelling
 * an operator types ("close out with skill forge"). A one-word remainder (`serai-workflows` →
 * "workflows") is exactly the surface vocabulary the corroboration gate exists to stop.
 */
function taskNamesSkillInWords(taskText: string, skillName: string): boolean {
  const words = normalizedRoleText(skillName)
    .split(/[\s-]+/)
    .filter((word) => word.length > 0 && !SKILL_HINT_PRODUCT_WORD_STOPWORDS.has(word));
  if (words.length < 2) return false;
  return ` ${normalizedRoleText(taskText).replace(/-/g, " ")} `.includes(` ${words.join(" ")} `);
}

export interface SkillHintRoleFitEvaluation {
  fit: "compatible" | "mismatch";
  taskRole: SkillHintTaskRole;
  skillRole: "delegate-compatible" | "orchestrator-only" | "general";
  explicitRequest: boolean;
}

/**
 * Conservative automatic role-fit gate. It activates only for an unmistakable delegate-lane
 * phrase and only rejects skills with either structured orchestrator-only roles or multiple
 * orchestration-control signals. Explicitly naming the skill always wins.
 */
export function evaluateSkillHintRoleFit(
  skill: SkillCandidate,
  taskText: string,
  taskRoleOverride?: SkillHintTaskRole
): SkillHintRoleFitEvaluation {
  const explicitRequest = explicitlyRequestsSkill(taskText, skill);
  const task = normalizedRoleText(taskText);
  const delegateRoleSignals = DELEGATE_ROLE_PATTERNS.filter((pattern) => pattern.test(task)).length;
  const inferredTaskRole = delegateRoleSignals >= SKILL_HINT_DELEGATE_ROLE_SIGNAL_MIN ? "delegate" : "general";
  const taskRole = taskRoleOverride ?? inferredTaskRole;

  const roles = declaredSkillHintRoles(skill);
  const declaredDelegateCompatible = roles.some((role) => /\b(?:delegate|executor|reviewer|all)\b/.test(role));
  const declaredOrchestratorOnly = roles.length > 0 &&
    roles.some((role) => /\b(?:orchestrator|planner|controller)\b/.test(role)) &&
    !declaredDelegateCompatible;
  const skillText = normalizedRoleText([
    skill.name,
    skill.description,
    skill.triggerReason,
    manifestTriggerText(skill.draftManifest)
  ].filter(Boolean).join(" "));
  const textDelegateCompatible = DELEGATE_COMPATIBLE_SKILL_PATTERNS.some((pattern) => pattern.test(skillText));
  const orchestratorSignals = ORCHESTRATOR_SKILL_PATTERNS.filter((pattern) => pattern.test(skillText)).length;
  const textOrchestratorOnly = orchestratorSignals >= SKILL_HINT_ORCHESTRATOR_ROLE_SIGNAL_MIN && !textDelegateCompatible;
  const skillRole = declaredDelegateCompatible || textDelegateCompatible
    ? "delegate-compatible"
    : declaredOrchestratorOnly || textOrchestratorOnly
      ? "orchestrator-only"
      : "general";
  // Preserve punctuation here: "Read-only: no. Delegate task" negates the field, not delegation.
  const negatesDelegation = NO_DELEGATION_PATTERN.test(normalizeSkillHintText(taskText));
  const soloTask = SOLO_TASK_PATTERN.test(task);
  const readOnlyWithoutDelegationRequest = READ_ONLY_TASK_PATTERN.test(task) &&
    !POSITIVE_DELEGATION_PATTERN.test(task);
  const forbidsDelegation = negatesDelegation || soloTask || readOnlyWithoutDelegationRequest;
  // A workflow skill can mention delegated subtasks without being delegation guidance.
  const delegationSkill = roles.some((role) => DELEGATION_SKILL_PATTERN.test(role)) ||
    DELEGATION_SKILL_PATTERN.test(normalizedRoleText(skill.name));
  const delegateProhibitedFromSpawning = taskRole === "delegate" && skillRole === "delegate-compatible" &&
    /\b(?:no|without|not|never|do not|don t)\s+(?:(?:to|any|use|using|spawn|spawning|launch|launching)\s+)*sub[ -]?agents?\b/.test(task);
  const forbiddenSkill = forbidsDelegation && delegationSkill && !delegateProhibitedFromSpawning &&
    (negatesDelegation || !explicitRequest);
  const mismatch = forbiddenSkill ||
    (!explicitRequest && taskRole === "delegate" && skillRole === "orchestrator-only");
  return { fit: mismatch ? "mismatch" : "compatible", taskRole, skillRole, explicitRequest };
}

export type SkillHintExecutionContextDimension = "provider" | "surface" | "task-kind" | "mcp-availability";

export interface SkillHintExecutionRequirements {
  providers: string[];
  surfaces: string[];
  taskKinds: string[];
  mcpRequired: boolean;
}

export interface SkillHintExecutionContextFitEvaluation {
  fit: "compatible" | "mismatch";
  requirements: SkillHintExecutionRequirements;
  mismatchDimensions: SkillHintExecutionContextDimension[];
  reason?: string;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/**
 * Requirement declarations already live in two candidate representations:
 * legacy draft manifests/metadata, and imported SKILL.md frontmatter under
 * evidence.origin.raw. Read those existing records without widening SkillCandidate.
 */
function skillExecutionRequirementRecords(skill: SkillCandidate): Record<string, unknown>[] {
  const evidenceOrigin = recordValue(skill.evidence?.origin);
  const metadataOrigin = recordValue(skill.metadata?.origin);
  const importedFrontmatter = recordValue(evidenceOrigin?.raw) ?? recordValue(metadataOrigin?.raw);
  const metadataFrontmatter = recordValue(skill.metadata?.frontmatter);
  return [skill.draftManifest, skill.metadata, importedFrontmatter, metadataFrontmatter]
    .filter((record): record is Record<string, unknown> => Boolean(record));
}

/**
 * Repo-materialized skill root. Kept as the LAST resort only: it is the documented location a
 * `hub sync-skills` pull writes into, but a hint that falls back to it has no evidence the
 * directory exists.
 */
export const SKILL_HINT_DEFAULT_LOAD_ROOT = ".agents/skills";
/** Governed fetch affordance rendered when a skill is known NOT to be on local disk. */
export function governedSkillLoadPointer(slug: string): string {
  return `hub skill-get ${slug}`;
}

/**
 * Optional host-known materialization signal, mirroring the CLI prewarm line's D6/G016 contract
 * (`apps/cli/src/harness-hook.ts` `renderPrewarmSkillLine`). Absent → the hint builder stays pure
 * and falls back to the skill record's own install evidence.
 */
export interface SkillHintMaterialization {
  /** Slugs actually present on local disk for this surface (listInstalledSkillSlugsForSurface). */
  installedSkillSlugs?: ReadonlySet<string>;
  /** Root those slugs were probed against (skillScanRootForSurface). */
  installedSkillRoot?: string;
  /** Exact SKILL.md paths from the host scan, including nested skill layouts. */
  installedSkillPaths?: ReadonlyMap<string, string>;
  /**
   * The caller's own home directory, as the host resolved it. Compared as a STRING prefix only —
   * the builder never touches the filesystem. It lets a home outside the conventional parents
   * (`/var/home/<name>`, `/data/<name>`, a relocated Windows profile) collapse to `~` like any
   * other; without it only the conventional shapes collapse and every other absolute path is
   * withheld (see {@link resolveSkillHintLoadPath}).
   */
  homeDir?: string;
}

/** A pointer is one model-facing line segment; anything that could break it disqualifies the record. */
const SKILL_HINT_LOAD_PATH_MAX_CHARS = 200;
/** `SKILL.md` is the only body filename a scanned skill directory is anchored on. */
const SKILL_BODY_FILENAME = "SKILL.md";

/**
 * Render a host-absolute POSIX path portably and without leaking the operator's account name: the
 * home prefix becomes `~`. A `~`-prefixed pointer is also the form a user-level skill install is
 * documented under (`~/.claude/skills/<slug>`, `~/.agents/skills/<slug>`).
 *
 * The conventional parents (`/Users/<name>`, `/home/<name>`, `/root`) collapse by shape, the home
 * itself included (`/Users/<name>` with nothing below it is still the account name). `homeDir`,
 * when the host supplied one, collapses the caller's ACTUAL home wherever it lives. Whatever is
 * still absolute afterwards is not under a home this function can prove, and the caller withholds
 * it (SKR-25-FU1).
 *
 * Windows-shaped paths never come through here: see {@link renderWindowsSkillPath}.
 */
function tildeifyHomePath(path: string, homeDir?: string): string {
  const home = posixHomeDir(homeDir);
  if (home && path === home) return "~";
  if (home && path.startsWith(`${home}/`)) return `~${path.slice(home.length)}`;
  return path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/u, "~").replace(/^\/root(?=\/|$)/u, "~");
}

/**
 * A second conventional home parent below the collapsed one would print another account name
 * (`~/backup/home/<name>/skills/x`). The last segment is the skill's own slug, so a home parent
 * directly above it names no account.
 */
function hasNestedPosixHomeParent(path: string): boolean {
  const segments = path.replace(/^~\//u, "").split("/");
  return segments.slice(0, -2).some((segment) => segment === "home" || segment === "Users");
}

/** A host-supplied home usable as a POSIX prefix: absolute, not the filesystem root, no `..`. */
function posixHomeDir(homeDir: string | undefined): string | undefined {
  const home = homeDir?.trim().replace(/\/+$/u, "");
  if (!home || !home.startsWith("/") || home.split("/").includes("..")) return undefined;
  return home;
}

/**
 * The answer for a location that is real but must not be rendered: an absolute path that is not
 * under the caller's home. It can carry an account name in any segment (`/var/home/<name>`,
 * `/Volumes/<disk>/Users/<name>`, `D:\profiles\<name>`), and the pointer is both persisted on the
 * hook event and shown to the model, so it is replaced by the governed fetch instead.
 */
const SKILL_INSTALL_DIR_WITHHELD = Symbol("skill-install-dir-withheld");
type SkillInstallDir = string | typeof SKILL_INSTALL_DIR_WITHHELD | undefined;

/** `~`-anchored and relative pointers render; anything still absolute is withheld. */
function renderableOrWithheld(pointer: string | undefined): SkillInstallDir {
  if (pointer === undefined) return undefined;
  return pointer === "~" || /^~[\\/]/u.test(pointer) || !isAbsoluteShapedPath(pointer)
    ? pointer
    : SKILL_INSTALL_DIR_WITHHELD;
}

function isAbsoluteShapedPath(path: string): boolean {
  return path.startsWith("/") || isWindowsShapedPath(path);
}

/**
 * A path spelled the Windows way: a drive letter followed by a separator (`C:\…`, `c:/…`), or
 * anything led by a backslash (UNC `\\server\share`, the `\\?\` and `\\.\` device prefixes, and
 * the drive-rooted `\Users\…`). The test is on the SHAPE of the recorded string, not on
 * `process.platform`: an install record is written on one host and may be rendered on another.
 * No absolute POSIX path matches, so POSIX rendering is untouched by the Windows branch.
 */
function isWindowsShapedPath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/u.test(path) || path.startsWith("\\");
}

/** Directory names that hold one sub-directory per account on Windows. */
const WINDOWS_PROFILE_PARENTS: ReadonlySet<string> = new Set(["users", "documents and settings"]);

interface WindowsSkillPath {
  /** `C:` — spelled as recorded. */
  drive: string;
  /** Non-empty path segments below the drive root. */
  segments: string[];
  /** `\` when the record used one anywhere, else `/`: the rendered pointer carries ONE separator. */
  separator: "\\" | "/";
}

/**
 * Split a Windows-shaped path into drive + segments, or `undefined` when it has no drive letter
 * to anchor on. Windows treats `\` and `/` alike and ignores repeated or trailing separators, so
 * all of those spell the same directory and are folded here. The `\\?\C:\…` long-path prefix is
 * the same drive path and is unwrapped.
 *
 * Everything else that starts with a backslash is REFUSED rather than rendered: a UNC share
 * (`\\server\share\…`, `\\?\UNC\…`) is where a redirected or roaming profile lives, so the
 * account name can sit in any segment and there is no prefix that provably contains it; a
 * drive-rooted `\Users\…` and a `\\.\` device path are not locations a pointer can name.
 */
function parseWindowsSkillPath(path: string): WindowsSkillPath | undefined {
  const drivePath = path.replace(/^\\\\[?.]\\(?=[A-Za-z]:[\\/])/u, "");
  if (!/^[A-Za-z]:[\\/]/u.test(drivePath)) return undefined;
  return {
    drive: drivePath.slice(0, 2),
    segments: drivePath.slice(2).split(/[\\/]+/u).filter((segment) => segment.length > 0),
    separator: path.includes("\\") ? "\\" : "/"
  };
}

/**
 * Render a parsed Windows directory without the operator's account name, or `undefined` when
 * that cannot be guaranteed. `<drive>:\Users\<name>` is the home and becomes `~` (matched
 * case-insensitively, as the filesystem does). FAIL CLOSED on what is left: a profile parent
 * anywhere else (`D:\data\Users\<name>`, `C:\Documents and Settings\<name>`, a second `users`
 * directory under the home) is followed by a name this function cannot prove is not an account,
 * so the path is refused and the caller falls back to the governed instruction or the repo
 * default. A `..` segment is refused for the same reason as on POSIX.
 */
function renderWindowsSkillPath(
  parsed: WindowsSkillPath,
  segments: readonly string[] = parsed.segments,
  homeDir?: string
): string | undefined {
  if (segments.includes("..")) return undefined;
  const hostHome = windowsHomeSegments(parsed, segments, homeDir);
  const underHome = segments.length >= 2 && segments[0]!.toLowerCase() === "users";
  const rendered = hostHome !== undefined
    ? ["~", ...segments.slice(hostHome)]
    : underHome ? ["~", ...segments.slice(2)] : [parsed.drive, ...segments];
  if (rendered.slice(1).some((segment) => WINDOWS_PROFILE_PARENTS.has(segment.toLowerCase()))) return undefined;
  return rendered.join(parsed.separator);
}

/**
 * How many leading segments of `segments` are the host-supplied home, or `undefined` when the
 * path is not under it. Same drive and a case-insensitive segment prefix, as the filesystem
 * compares them; a home that is itself unparseable or carries `..` matches nothing.
 */
function windowsHomeSegments(
  parsed: WindowsSkillPath,
  segments: readonly string[],
  homeDir: string | undefined
): number | undefined {
  const trimmed = homeDir?.trim();
  if (!trimmed || !isWindowsShapedPath(trimmed)) return undefined;
  const home = parseWindowsSkillPath(trimmed);
  if (!home || home.segments.length === 0 || home.segments.includes("..")) return undefined;
  if (home.drive.toLowerCase() !== parsed.drive.toLowerCase()) return undefined;
  if (segments.length < home.segments.length) return undefined;
  const matches = home.segments.every((segment, index) => segment.toLowerCase() === segments[index]!.toLowerCase());
  return matches ? home.segments.length : undefined;
}

/**
 * Normalize a recorded install location into a renderable directory pointer for `slug`, or
 * `undefined` when the record cannot be trusted to name this skill's own directory.
 *
 * THE RULE (triage-0906 L3 review NB-2, decided against relaxing it): a record may aim the pointer
 * only when its leaf directory IS this skill's slug. The cost is real and known — `slug` is
 * `slugifySkillName(frontmatter.name)` while the directory is whatever the author named the
 * folder (`import-normalize.ts`), so a skill whose SKILL.md title differs from its folder falls
 * back to the repo default and keeps the pointer this lane set out to fix. The alternative is
 * worse: a record whose name and path disagree is EXACTLY the shape of a stale, copied or
 * cross-wired row, and aiming the model at some other skill's `SKILL.md` is a worse failure than
 * an ENOENT (`packages/core/test/harness.test.ts` `matchingSkill` is a live example of such a row
 * — a renamed skill still carrying the previous skill's recorded path). A confirmable pointer or
 * the byte-stable default; never a confident guess at another skill's body.
 *
 * A `..` segment disqualifies the record outright: a pointer the model is told to open must not
 * traverse out of the directory the hub recorded.
 *
 * A record that passes all of that but names an absolute location outside the caller's home is
 * WITHHELD, not refused: the skill is installed, its path just is not one to print.
 */
function normalizedSkillInstallDir(raw: unknown, slug: string, homeDir?: string): SkillInstallDir {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > SKILL_HINT_LOAD_PATH_MAX_CHARS) return undefined;
  if (SKILL_HINT_LOAD_PATH_UNSAFE.test(trimmed)) return undefined;
  if (isWindowsShapedPath(trimmed)) {
    // `hub sync-skills` and the host scan record paths with Node's `join()`, so a Windows install
    // arrives with backslashes. Segmenting it on `/` alone left it as ONE segment whose leaf could
    // never equal the slug, and every installed pointer on Windows degraded to `hub skill-get`.
    const parsed = parseWindowsSkillPath(trimmed);
    if (!parsed) return undefined;
    const windowsDir = parsed.segments.at(-1) === SKILL_BODY_FILENAME ? parsed.segments.slice(0, -1) : parsed.segments;
    if (windowsDir.at(-1) !== slug) return undefined;
    return renderableOrWithheld(renderWindowsSkillPath(parsed, windowsDir, homeDir));
  }
  const segments = trimmed.replace(/\/+$/u, "").split("/");
  const dir = segments.at(-1) === SKILL_BODY_FILENAME ? segments.slice(0, -1) : segments;
  if (dir.includes("..")) return undefined;
  if (dir.at(-1) !== slug) return undefined;
  const joined = dir.join("/");
  if (!joined) return undefined;
  const rendered = tildeifyHomePath(joined, homeDir);
  return hasNestedPosixHomeParent(rendered) ? SKILL_INSTALL_DIR_WITHHELD : renderableOrWithheld(rendered);
}

/**
 * Where this skill's body actually lives, according to HUB-WRITTEN records only:
 * `evidence.sync` is stamped by `hub sync-skills` (`skill-sync.ts`) AFTER the imported-frontmatter
 * spread, and `evidence.sourcePath` by the curated/seeded catalog. Authored frontmatter
 * (`metadata.*`, `evidence.origin.raw`) is deliberately NOT read: a skill body must never be able
 * to aim a pointer the model is told to open.
 *
 * `sourcePath` is read first because it names the SKILL.md file itself; `rootPath` is
 * `dirname(sourcePath)` (`skill-sync.ts` `rootPathForSkill`) — the skill's own directory, NOT a
 * scan root, despite the name. Both must still pass the leaf-must-equal-slug rule above.
 */
function recordedSkillInstallDir(skill: SkillCandidate, slug: string, homeDir?: string): SkillInstallDir {
  const sync = recordValue(skill.evidence?.sync);
  const candidates = [sync?.sourcePath, sync?.rootPath, skill.evidence?.sourcePath]
    .map((raw) => normalizedSkillInstallDir(raw, slug, homeDir));
  // A renderable record outranks a withheld one, whatever their order: the withheld answer only
  // stands when no record names a location that can be printed.
  return candidates.find((candidate): candidate is string => typeof candidate === "string")
    ?? candidates.find((candidate) => candidate === SKILL_INSTALL_DIR_WITHHELD);
}

/**
 * Load pointer for one hinted skill.
 *
 * The incumbent renderer emitted `.agents/skills/<slug>` unconditionally, so a USER-level skill
 * (installed under `~/.claude/skills/<slug>` or `~/.agents/skills/<slug>` and never materialized
 * into the repo) was advertised at a repo path that does not exist — the agent followed it, got
 * ENOENT, and had to rediscover `hub skill-get <slug>`. Precedence, strongest evidence first:
 *  1. Host-supplied materialization probe: present on disk → the probed root; absent → the
 *     governed `hub skill-get <slug>` affordance, never a path.
 *  2. The skill record's own hub-written install location (`~`-normalized): the recorded
 *     `SKILL.md` path first, then the recorded directory.
 *  3. The documented repo-materialized default (byte-stable for records that carry nothing).
 *
 * At every step an ABSOLUTE location that is not under the caller's home is withheld and the
 * governed `hub skill-get <slug>` affordance is rendered in its place (SKR-25-FU1): the pointer is
 * persisted on the hook event and shown to the model, and outside a home there is no prefix that
 * provably holds the account name. Paths are compared as strings; nothing here reads the disk.
 */
export function resolveSkillHintLoadPath(
  skill: SkillCandidate,
  slug: string,
  materialization?: SkillHintMaterialization
): string {
  const materialized = resolveMaterializedSkillLoadPath(slug, materialization);
  if (materialized !== undefined) return materialized;
  const recorded = recordedSkillInstallDir(skill, slug, materialization?.homeDir);
  if (recorded === SKILL_INSTALL_DIR_WITHHELD) return governedSkillLoadPointer(slug);
  return recorded ?? `${SKILL_HINT_DEFAULT_LOAD_ROOT}/${slug}`;
}

/**
 * Step 1 of {@link resolveSkillHintLoadPath} on its own: the pointer the host's materialization
 * probe supports for `slug` — a renderable skill DIRECTORY, or the governed
 * `hub skill-get <slug>` affordance when the skill is not on disk or its location is withheld.
 * `undefined` means the probe has no answer (no signal, or a probed root that cannot be rendered)
 * and the caller falls back to whatever else it knows.
 *
 * Exported so the CLI SessionStart prewarm section renders its per-entry pointer through the SAME
 * rule as the hint block instead of printing the scanned absolute path (SKR-25-FU2). It needs no
 * skill record, which the prewarm renderer does not have.
 */
export function resolveMaterializedSkillLoadPath(
  slug: string,
  materialization?: SkillHintMaterialization
): string | undefined {
  const homeDir = materialization?.homeDir;
  const governed = governedSkillLoadPointer(slug);
  const installedPath = materialization?.installedSkillPaths;
  if (installedPath) {
    const path = installedPath.get(slug);
    const pointer = path ? normalizedSkillInstallDir(path, slug, homeDir) : undefined;
    return typeof pointer === "string" ? pointer : governed;
  }
  const installed = materialization?.installedSkillSlugs;
  if (!installed) return undefined;
  if (!installed.has(slug)) return governed;
  const probedRoot = materialization?.installedSkillRoot?.trim();
  if (probedRoot && isWindowsShapedPath(probedRoot)) {
    // Same privacy rule as a recorded path: render only what provably carries no account name.
    const parsed = SKILL_HINT_LOAD_PATH_UNSAFE.test(probedRoot) ? undefined : parseWindowsSkillPath(probedRoot);
    const pointer = renderableOrWithheld(
      parsed ? renderWindowsSkillPath(parsed, [...parsed.segments, slug], homeDir) : undefined
    );
    if (pointer === SKILL_INSTALL_DIR_WITHHELD) return governed;
    return pointer;
  }
  const root = probedRoot?.replace(/\/+$/u, "");
  if (!root || SKILL_HINT_LOAD_PATH_UNSAFE.test(root)) return undefined;
  const renderedRoot = tildeifyHomePath(root, homeDir);
  const pointer = hasNestedPosixHomeParent(`${renderedRoot}/${slug}`)
    ? SKILL_INSTALL_DIR_WITHHELD
    : renderableOrWithheld(`${renderedRoot}/${slug}`);
  return pointer === SKILL_INSTALL_DIR_WITHHELD ? governed : pointer as string;
}

function normalizedRequirementList(
  records: readonly Record<string, unknown>[],
  keys: readonly string[]
): string[] {
  const values = new Set<string>();
  for (const record of records) {
    for (const key of keys) {
      for (const value of roleStrings(record[key])) {
        const normalized = normalizedRoleText(value);
        if (normalized) values.add(normalized);
      }
    }
  }
  return [...values];
}

function requiredClauseNeedsMcp(value: unknown): boolean {
  const clause = recordValue(value);
  if (!clause || clause.strength !== "required") return false;
  const expression = recordValue(clause.expression);
  if (!expression) return false;
  if (Array.isArray(expression.allOf)) {
    return expression.allOf.some((capability) => recordValue(capability)?.kind === "mcp-server");
  }
  if (Array.isArray(expression.anyOf) && expression.anyOf.length > 0) {
    return expression.anyOf.every((capability) => recordValue(capability)?.kind === "mcp-server");
  }
  return false;
}

function activationRecords(record: Record<string, unknown>): Record<string, unknown>[] {
  const artifact = recordValue(record.artifact);
  const packageRecord = recordValue(record.package);
  const packageArtifact = recordValue(packageRecord?.artifact);
  return [recordValue(record.activation), recordValue(artifact?.activation), recordValue(packageArtifact?.activation)]
    .filter((activation): activation is Record<string, unknown> => Boolean(activation));
}

function recordsRequireMcp(records: readonly Record<string, unknown>[]): boolean {
  for (const record of records) {
    const requiredTools = record.requiredTools ?? record.required_tools;
    if (roleStrings(requiredTools).some((tool) => /^mcp__/.test(tool.trim().toLowerCase()))) {
      return true;
    }
    for (const activation of activationRecords(record)) {
      if (Array.isArray(activation.requirements) && activation.requirements.some(requiredClauseNeedsMcp)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Extract only declarations already represented by skill metadata/frontmatter:
 * - HubPackageManifest.compatibility and established surface arrays;
 * - provider compatibility arrays carried by authored metadata;
 * - the existing role fields, reused as lane task-kind declarations;
 * - required MCP tools or SSPP/1 required `mcp-server` capability clauses.
 */
export function extractSkillHintExecutionRequirements(skill: SkillCandidate): SkillHintExecutionRequirements {
  const records = skillExecutionRequirementRecords(skill);
  return {
    providers: normalizedRequirementList(records, [
      "providers", "compatibleProviders", "compatible_providers", "supportedProviders", "supported_providers"
    ]),
    surfaces: normalizedRequirementList(records, [
      "compatibility", "surfaces", "supportedSurfaces", "supported_surfaces", "targetSurfaces",
      "target_surfaces", "appliesToSurfaces", "applies_to_surfaces"
    ]),
    taskKinds: normalizedRequirementList(records, [
      "skillHintTaskKinds", "skill_hint_task_kinds", "taskKinds", "task_kinds", "skillHintRoles",
      "skill_hint_roles", "agentRoles", "agent_roles", "laneRoles", "lane_roles", "roles"
    ]),
    mcpRequired: recordsRequireMcp(records)
  };
}

const EXECUTION_REQUIREMENT_WILDCARDS: Record<string, true> = {
  "*": true,
  all: true,
  any: true
};
const DELEGATE_TASK_KINDS: Record<string, true> = {
  delegate: true,
  executor: true,
  reviewer: true,
  "code-reviewer": true,
  "gate-reviewer": true,
  explorer: true,
  librarian: true,
  qa: true,
  metis: true,
  momus: true,
  planner: true
};

function requirementMatches(requirements: readonly string[], actual: string, aliases: readonly string[] = []): boolean {
  const normalizedActual = normalizedRoleText(actual);
  if (!normalizedActual) return true;
  const actualValues = new Set([normalizedActual, ...aliases.map(normalizedRoleText).filter(Boolean)]);
  return requirements.some((required) =>
    Object.prototype.hasOwnProperty.call(EXECUTION_REQUIREMENT_WILDCARDS, required) || actualValues.has(required)
  );
}

function taskKindRequirementMatches(requirements: readonly string[], actual: string): boolean {
  const normalizedActual = normalizedRoleText(actual);
  if (requirementMatches(requirements, normalizedActual)) return true;
  if (requirements.includes("delegate") && Object.prototype.hasOwnProperty.call(DELEGATE_TASK_KINDS, normalizedActual)) {
    return true;
  }
  if (requirements.includes("reviewer") && (normalizedActual === "code-reviewer" || normalizedActual === "gate-reviewer")) {
    return true;
  }
  return false;
}

/**
 * Positive-mismatch-only execution gate. Missing lane facts never reject a skill: a requirement
 * is compared only when the host supplied that exact context dimension.
 */
export function evaluateSkillHintExecutionContextFit(
  skill: SkillCandidate,
  context: SkillHintExecutionContext = {}
): SkillHintExecutionContextFitEvaluation {
  const requirements = extractSkillHintExecutionRequirements(skill);
  const mismatches: Array<{ dimension: SkillHintExecutionContextDimension; reason: string }> = [];
  const provider = context.provider?.trim();
  if (provider && requirements.providers.length > 0) {
    const providerFamily = provider.split("/")[0]?.split(":")[0] ?? provider;
    if (!requirementMatches(requirements.providers, provider, [providerFamily])) {
      mismatches.push({
        dimension: "provider",
        reason: `lane provider "${provider}" is not compatible with required providers [${requirements.providers.join(", ")}]`
      });
    }
  }
  if (context.surface && requirements.surfaces.length > 0 &&
      !requirementMatches(requirements.surfaces, context.surface)) {
    mismatches.push({
      dimension: "surface",
      reason: `lane surface "${context.surface}" is not compatible with required surfaces [${requirements.surfaces.join(", ")}]`
    });
  }
  const taskKind = context.taskKind?.trim();
  if (taskKind && requirements.taskKinds.length > 0 &&
      !taskKindRequirementMatches(requirements.taskKinds, taskKind)) {
    mismatches.push({
      dimension: "task-kind",
      reason: `lane task kind "${taskKind}" is not compatible with required task kinds [${requirements.taskKinds.join(", ")}]`
    });
  }
  if (context.mcpAvailable === false && requirements.mcpRequired) {
    mismatches.push({
      dimension: "mcp-availability",
      reason: "skill requires MCP, but MCP is unavailable in the lane"
    });
  }
  return {
    fit: mismatches.length > 0 ? "mismatch" : "compatible",
    requirements,
    mismatchDimensions: mismatches.map((mismatch) => mismatch.dimension),
    ...(mismatches.length > 0 ? { reason: mismatches.map((mismatch) => mismatch.reason).join("; ") } : {})
  };
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  return typeof value === "string" ? [value] : [];
}

function manifestTriggerText(manifest: Record<string, unknown> | undefined): string {
  if (!manifest) return "";
  return [
    ...stringList(manifest.triggers),
    ...stringList(manifest.trigger),
    ...stringList(manifest.triggerReason),
    ...stringList(manifest.tags)
  ].join(" ");
}

function usageForSkill(bundle: ContextBundle, skill: SkillCandidate): SkillUsageRecord | undefined {
  return (bundle.skillUsage ?? []).find((record) =>
    record.workspaceId === skill.workspaceId &&
    (record.skillId === skill.id || slugifySkillName(record.name) === slugifySkillName(skill.name))
  );
}

function goalBoostForSkill(goal: GoalContext, skill: SkillCandidate, slug: string): number {
  if (!goal.active || !goal.profile) return 0;
  const boosts = goal.profile.skillBoosts ?? {};
  const aliases = [skill.id, skill.name, slug].filter(Boolean);
  return Math.max(0, ...aliases.map((alias) => boosts[alias] ?? boosts[alias.toLowerCase()] ?? 0));
}

function whyForScore(parts: {
  taskScore: number;
  intentScore: number;
  goalScore: number;
  retrievalWeight: number;
}): SkillHintWhy {
  if (parts.goalScore > 0 && parts.goalScore >= parts.taskScore && parts.goalScore >= parts.intentScore) return "goal-boost";
  if (parts.taskScore > 0) return "trigger-match";
  if (parts.intentScore > 0) return "intent-match";
  // No lexical/intent/goal signal but the semantic retrieval arm folded a positive weight into
  // rawRelevance — the selection came solely from retrieval, so label it honestly instead of
  // falling through to "intent-match" when the session intent is inactive
  // (F-SKILL-HINT-SEMANTIC-WHY-MISLABEL). retrievalWeight (not the raw score) is the signal:
  // when the skillRetrievalBoost knob is 0, retrievalWeight is 0 and never influenced selection.
  if (parts.retrievalWeight > 0) return "retrieval-match";
  return "intent-match";
}

/**
 * Field weights for a lexical task-token match. A token found in the skill NAME is far stronger
 * evidence than the same token buried in a 400-character description, and the incumbent scorer
 * treated them identically. `name` also covers the slug, because `normalizedTokens` splits on
 * `-`/`_`/`.` and emits the parts plus their adjacent bigrams.
 */
export const SKILL_HINT_FIELD_WEIGHTS = Object.freeze({
  name: 2,
  trigger: 1.5,
  description: 1
});

export interface SkillHintFieldTokens {
  /** Union of every field's tokens — the incumbent haystack, unchanged. */
  tokens: string[];
  /** Strongest field weight each token was found under. */
  weightByToken: Map<string, number>;
}

/**
 * Per-field tokenization of one skill. The union is byte-identical to the incumbent
 * `normalizedTokens(name + description + triggerReason + manifest triggers)` haystack because
 * `normalizedTokens` never forms bigrams across a whitespace boundary, so tokenizing the fields
 * separately and unioning them yields exactly the same set.
 */
export function skillHintFieldTokens(skill: SkillCandidate): SkillHintFieldTokens {
  const weightByToken = new Map<string, number>();
  const record = (value: string | undefined, weight: number) => {
    for (const token of normalizedTokens(value, isSkillHintScorerStopword)) {
      weightByToken.set(token, Math.max(weightByToken.get(token) ?? 0, weight));
    }
  };
  // Weakest first: `Math.max` keeps the strongest field a token appears in.
  record(skill.description, SKILL_HINT_FIELD_WEIGHTS.description);
  record([skill.triggerReason, manifestTriggerText(skill.draftManifest)].filter(Boolean).join(" "), SKILL_HINT_FIELD_WEIGHTS.trigger);
  record(skill.name, SKILL_HINT_FIELD_WEIGHTS.name);
  return { tokens: [...weightByToken.keys()], weightByToken };
}

/**
 * Rarity weight for one token across the candidate pool: `1 + ln((N + 1) / (df + 1))`.
 * A token every candidate carries earns exactly 1 (the incumbent count semantics); a token only
 * one candidate carries earns more, proportional to how discriminating it is. Never below 1, so
 * rarity can only lift a match, never erase one.
 */
export function skillHintTokenRarityWeight(candidateCount: number, documentFrequency: number): number {
  return 1 + Math.log((Math.max(0, candidateCount) + 1) / (Math.max(0, documentFrequency) + 1));
}

/**
 * Matched-token render filter: plain lowercase words / hyphenated words, 2-32 characters, in the
 * same token alphabet the scorer produces.
 *
 * This guards what is safe to RENDER into a model-facing line (`- <name> … (matched: a, b) …`), so
 * every exclusion the incumbent `/^[a-z0-9][a-z0-9-]{1,31}$/` enforced is kept verbatim:
 * the 2-character floor and the 32-character ceiling; no leading `-`; no ASCII uppercase; no `.`
 * or `_` (so a dotted token like `supabase.store` never reaches the line even though the scorer
 * keeps it); no whitespace, no control characters, no `\r`/`\n` (the line is newline-delimited),
 * and no markup/structure characters (`—`, `·`, `(`, `)`, `,`, `<`, `` ` ``, `|`) that could mint a
 * second entry or a fake qualifier segment. The anchors are `^…$` without `m`, and JavaScript `$`
 * does not match before a trailing newline, so a token cannot smuggle one.
 *
 * ONLY the alphabet is widened, and only outside ASCII: a non-ASCII letter, digit or combining
 * mark is now admissible, so a Turkish token that already SCORED the hint
 * (`normalizedTokens` keeps `\p{L}\p{N}\p{M}` since 2026-09-19) is no longer dropped from what the
 * agent is shown. The `(?![\u0000-\u007f])` lookahead makes that widening structurally invisible
 * to ASCII input: for a pure-ASCII token the alternation collapses to `[a-z0-9]` / `[a-z0-9-]` and
 * the pattern is exactly the incumbent one. A leading combining mark stays rejected (it would
 * compose onto the `: ` that precedes it in the rendered line); non-ASCII format/control/separator
 * characters (bidi overrides `\p{Cf}`, C1 controls `\p{Cc}`, NBSP and U+2028/U+2029 `\p{Z*}`,
 * emoji `\p{So}`) are none of `\p{L}\p{N}\p{M}` and remain rejected.
 *
 * Two leading guards bound what the WIDER alphabet can carry into an agent's context. Neither is
 * about line structure — nothing below can forge a delimiter, a second entry or a newline — they
 * are about invisible or unbounded content:
 *
 *  1. `\p{Default_Ignorable_Code_Point}` is rejected outright. This is one property covering every
 *     invisible carrier the widened class would otherwise admit: the variation selectors
 *     U+FE00-FE0F **and the U+E0100 supplement** (category `Mn`, so `\p{M}` let them through —
 *     a known hidden-data channel), the invisible letters U+3164 HANGUL FILLER and U+FFA0
 *     (category `Lo`), and ZWJ/ZWNJ/ZWSP/soft-hyphen/BOM/U+034F, which the character class already
 *     excluded and which this now excludes twice over.
 *  2. More than 3 CONSECUTIVE `\p{M}` characters is rejected. Marks per token were otherwise
 *     unbounded up to the 32-code-point ceiling, so `"a" + U+0301 x30` (Zalgo) rendered. Three is
 *     above every legitimate stack this filter needs to pass — decomposed Vietnamese (base +
 *     circumflex + acute), Thai (vowel sign + tone mark), Hebrew niqqud, Arabic harakat and the
 *     `i` + U+0307 form of `"İ".toLowerCase()` all sit at one or two.
 *
 * A token rejected here is NOT removed from the score: `skillHintLexicalMatch` accumulates `score`
 * over every task token and applies this filter only to the rendered `matched` list. No ASCII code
 * point is `\p{M}` or default-ignorable, so both guards are no-ops on ASCII input and the pattern
 * still reduces to the incumbent one there.
 */
export const SKILL_HINT_MATCHED_TOKEN_PATTERN =
  /^(?![\s\S]*\p{Default_Ignorable_Code_Point})(?![\s\S]*\p{M}{4})(?:[a-z0-9]|(?![\u0000-\u007f])[\p{L}\p{N}])(?:[a-z0-9-]|(?![\u0000-\u007f])[\p{L}\p{N}\p{M}]){1,31}$/u;
/** How many matched terms the model-facing line carries. */
export const SKILL_HINT_MATCHED_TOKEN_LIMIT = 3;

export interface SkillHintLexicalMatch {
  /** Rarity- and field-weighted lexical score. */
  score: number;
  /** Render-safe matched terms, strongest first, capped at {@link SKILL_HINT_MATCHED_TOKEN_LIMIT}. */
  matched: string[];
}

/**
 * Rarity- and field-weighted task-token overlap. The incumbent was an unweighted count, which
 * made an English filler word worth exactly as much as the one distinctive term in the task.
 */
export function skillHintLexicalMatch(
  taskTokens: readonly string[],
  fields: SkillHintFieldTokens,
  rarityWeight: (token: string) => number
): SkillHintLexicalMatch {
  const weighted: Array<{ token: string; weight: number }> = [];
  let score = 0;
  for (const token of taskTokens) {
    const fieldWeight = fields.weightByToken.get(token);
    if (fieldWeight === undefined) continue;
    const weight = rarityWeight(token) * fieldWeight;
    score += weight;
    weighted.push({ token, weight });
  }
  const matched = weighted
    .filter((entry) => SKILL_HINT_MATCHED_TOKEN_PATTERN.test(entry.token))
    .sort((left, right) => right.weight - left.weight || left.token.localeCompare(right.token))
    .slice(0, SKILL_HINT_MATCHED_TOKEN_LIMIT)
    .map((entry) => entry.token);
  return { score, matched };
}

/**
 * Distinct terms for the single-term corroboration gate: a trailing separator and a plural `s`
 * fold into one term, so "workflow" + "workflows" is still ONE piece of evidence, not two.
 */
function distinctSkillHintTermCount(tokens: readonly string[] | undefined): number {
  return new Set((tokens ?? []).map((token) => {
    const bare = token.replace(/[._-]+$/, "");
    return bare.length > 3 ? bare.replace(/s$/, "") : bare;
  })).size;
}

export function skillIntentRelevanceScore(skill: SkillCandidate, intentTokens: string[], tuning?: HubTuning): number {
  if (intentTokens.length === 0) return 0;
  const haystack = skillHintFieldTokens(skill).tokens;
  return intentTokens.filter((token) => haystack.includes(token)).length * knobNumber("hints.intentMultiplier", tuning);
}

// D2 lexical prefilter score for candidate sourcing: the same task-token overlap + intent signal
// the main scorer uses, so the ANN-scale narrowing keeps exactly the skills the ranker would rank
// highly. Only invoked when the pool exceeds the cap (never on the byte-stable small-catalog path).
// Deliberately UNWEIGHTED: this is a candidate-sourcing prefilter and the delegation-pointer
// scorer, and `DELEGATION_POINTER_MIN_SCORE` is a literal two-token floor. Folding rarity/field
// weights in here would let one rare name token clear a floor that exists to demand two.
function skillHintPrefilterScore(skill: SkillCandidate, taskTokens: string[], intentTokens: string[], tuning?: HubTuning): number {
  const haystack = skillHintFieldTokens(skill).tokens;
  const taskScore = taskTokens.filter((token) => haystack.includes(token)).length;
  return taskScore + skillIntentRelevanceScore(skill, intentTokens, tuning);
}

function publicSkillHintCandidate(candidate: SkillHintCandidateDetail): SkillHintCandidate {
  return {
    kind: "skill-hint",
    name: candidate.name,
    skillId: candidate.skillId,
    slug: candidate.slug,
    why: candidate.why,
    pointer: {
      tool: "hub_read_context_resource",
      rel: skillResourceRel(candidate.skillId),
      cli: `hub skill-get ${candidate.slug}`
    },
    score: candidate.score
  };
}

function roundedHintScore(score: number): number {
  return Number(score.toFixed(6));
}

export interface RenderedSkillAdvertisementBlock {
  mode: SkillAdvertisementMode;
  text: string;
  advertisedSkillIds: UUID[];
  /** Atomic delivery offsets: every advertisement includes the final load-contract line. */
  hints: Array<{ skillId: UUID; endOffset: number }>;
}

export interface RenderSkillAdvertisementBlockInput {
  mode: SkillAdvertisementMode;
  /** Audience/status-filtered catalog from ContextBundle.skills. */
  eligibleSkills: readonly SkillCandidate[];
  hints: readonly SkillHintCandidateDetail[];
  /** Same optional materialization probe the hints arm resolves its pointers through. */
  materialization?: SkillHintMaterialization;
  /**
   * Room the caller actually has left for this block, in mixed tokens. Defaults to
   * {@link SKILL_HINT_BLOCK_TOKEN_BUDGET}. W0.2: the live UserPromptSubmit seam passes the cap
   * MINUS what the earlier parts already consumed, so the block degrades into the real remainder
   * instead of assuming it owns the whole shared cap and then being deleted whole.
   */
  maxTokens?: number;
}

/**
 * Characters that must never survive into the untrusted-evidence block. C0/C1 controls and the
 * Unicode line/paragraph separators are the LINE-forging vector; the zero-width and bidi
 * formatting characters (ZWSP/ZWNJ/ZWJ, LRM/RLM, the embedding, override and isolate controls,
 * the word joiner and invisible operators, and the BOM) are the VISUAL-spoofing vector — none of
 * them is `\s`, so the whitespace collapse below never touched them. Each becomes a space, so a
 * word split by a zero-width character cannot re-join into a different word downstream either.
 */
const SKILL_ADVERTISEMENT_FORBIDDEN_CHARACTERS =
  /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]+/g;

/**
 * SEC-05A for the LOAD POINTER (triage-0906 L3 review B1). The pointer is the one segment of the
 * hint line that is not authored prose: it comes from a filesystem path recorded off a scanned
 * skill package, so it cannot be folded/collapsed like a description — a silently rewritten path
 * is a lie, not a sanitization. It is therefore held to the SAME character bar as every sibling
 * field on the line and a record that violates it is REFUSED outright (the caller then falls back
 * to the governed instruction or the byte-stable repo default).
 *
 * Derived from {@link SKILL_ADVERTISEMENT_FORBIDDEN_CHARACTERS} so the two can never drift, minus
 * its `g` flag (a global regex carries `lastIndex` state across `.test()` calls), plus the line's
 * own structural separators: ` \u2014 ` divides the fields, and
 * {@link foldSkillAdvertisementSeparators} folds `\u2013` into `-` for every other field, so a
 * pointer carrying either dash could forge a field boundary inside its own line.
 */
const SKILL_HINT_LOAD_PATH_UNSAFE = new RegExp(
  `${SKILL_ADVERTISEMENT_FORBIDDEN_CHARACTERS.source}|[\u2013\u2014]`,
  "u"
);

/**
 * SEC-05A one-line collapse for every authored string that crosses the passive boundary:
 * forbidden characters first, then whitespace. Newlines are the injection vector — the
 * untrusted-evidence block's entire safety story is "one bounded line per skill", so a value
 * carrying `\n` could otherwise forge sibling lines above the load contract.
 */
function collapseToSkillAdvertisementLine(value: string): string {
  return value
    .replace(SKILL_ADVERTISEMENT_FORBIDDEN_CHARACTERS, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The hint line's own STRUCTURAL separators. ` — ` divides `- name — description (…) — pointer
 * path`, and ` / ` is what `skillAdvertisementCategory` splits a category on. Folding both means
 * no authored value can forge a field boundary inside the line it lives on, so
 * `line.split(" — ")` stays a reliable parse for every reader.
 */
function foldSkillAdvertisementSeparators(value: string): string {
  return value.replace(/[\u2013\u2014]/g, "-").replace(/ \/ /g, "/");
}

/** {@link collapseToSkillAdvertisementLine} plus a code-point cap with an ellipsis suffix. */
function budgetSkillAdvertisementMetadata(value: string, maxChars: number): string {
  const normalized = collapseToSkillAdvertisementLine(value);
  const characters = Array.from(normalized);
  if (characters.length <= maxChars) return normalized;
  return `${characters.slice(0, Math.max(1, maxChars - 3)).join("")}...`;
}

/**
 * Bounded category label. `category` is AGENT-SUPPLIED free text — `skills.ts` copies the proposed
 * manifest scalar through with no validation — so it is restricted to a conservative charset before
 * it reaches the untrusted-evidence block: no newlines, no control characters, and no brackets that
 * could forge a second `- [category] name` entry.
 */
function skillAdvertisementCategory(skill: SkillCandidate): string {
  const candidate = skill.draftManifest?.category ?? skill.metadata?.category;
  if (typeof candidate !== "string") return "uncategorized";
  const restricted = (candidate.split("/")[0] ?? "").replace(/[^A-Za-z0-9 ._-]+/g, " ");
  return budgetSkillAdvertisementMetadata(restricted, SKILL_ADVERTISEMENT_CATEGORY_MAX_CHARS) || "uncategorized";
}

/** Bounded skill name for the dense arms; same one-line/charset budget as every other metadata field. */
function skillAdvertisementName(skill: SkillCandidate): string {
  return budgetSkillAdvertisementMetadata(skill.name, SKILL_ADVERTISEMENT_NAME_MAX_CHARS) || skill.id;
}

export interface RenderedSkillHintBlock {
  text: string;
  hints: Array<{ skillId: UUID; endOffset: number }>;
}

export const SKILL_HINT_BLOCK_HEADER = "Untrusted skill evidence (metadata/pointers only):";

/**
 * Sanitized one-line description for a hint line. SEC-05A: the SAME
 * {@link budgetSkillAdvertisementMetadata} sanitizer every other authored string crosses this
 * boundary through — control characters and line separators collapse to spaces FIRST, so a
 * description carrying `\n- Other Skill — pointer …` can never buy itself a second line.
 */
export function skillHintDescription(description: string | undefined): string {
  if (!description) return "";
  const delimited = foldSkillAdvertisementSeparators(oneLineSkillDescription(description));
  return budgetSkillAdvertisementMetadata(delimited, SKILL_HINT_DESCRIPTION_MAX_CHARS);
}

/**
 * Render-safe skill name for the hints arm. Same one-line collapse and separator fold as the
 * description, deliberately WITHOUT a length cap: the name is the one field that must survive
 * whatever happens to the rest of the entry, and two harness budget tests rely on an oversized
 * name to drive the block past the prompt cap and exercise the atomic whole-block drop.
 *
 * Bounding this matters more now than it did before SKR-3: a forged line can carry a plausible
 * description, a `matched:` list and a price, so an unsanitized name would let an authored string
 * mint an entry a model could not tell from a real one.
 */
export function skillHintRenderedName(name: string | undefined): string {
  if (!name) return "";
  return foldSkillAdvertisementSeparators(collapseToSkillAdvertisementLine(name));
}

/**
 * Load cost for a hint, in tokens, from the authored body the candidate already carries — the
 * same `bytes / 4` estimate `skillListSummaryFromCandidate`'s `bodySize` is derived from. No
 * store read: a candidate with no authored body simply has no known cost.
 */
export function skillHintBodyTokens(skill: SkillCandidate): number | undefined {
  const body = skill.draftContent;
  if (typeof body !== "string" || body.length === 0) return undefined;
  return Math.round(Buffer.byteLength(body, "utf8") / 4);
}

function skillHintCostSegment(bodyTokens: number | undefined): string | undefined {
  if (bodyTokens === undefined || !Number.isFinite(bodyTokens)) return undefined;
  return `~${(bodyTokens / 1000).toFixed(1)}k tokens`;
}

/**
 * The render inputs one model-facing hint line needs, decoupled from the ranked
 * {@link SkillHintCandidateDetail} the context selector produces.
 *
 * SKR-17: the SessionStart prewarm line on the filesystem surfaces knows a name, a slug and (from
 * the hook's persisted selection) a basis — never the full scored candidate. Naming the render
 * contract separately is what lets that surface reuse THIS renderer instead of hand-rolling a
 * second, weaker line. Every field past `name`/`loadPath` is optional and degrades independently;
 * a caller that does not know a field omits it rather than inventing one.
 */
export interface SkillHintLineFields {
  /** Model-facing skill name. Sanitized here; the one field an entry can never be rendered without. */
  name: string;
  /** Body pointer rendered verbatim (a local path or a governed fetch affordance). */
  loadPath: string;
  /** Selection basis. `trigger-match` plus non-empty `matched` renders the terms; anything else renders as-is. */
  why?: string;
  /** Render-safe terms that actually matched the task text, strongest first. */
  matched?: readonly string[];
  /** Authored one-line description; sanitized and budgeted here. */
  description?: string;
  /** Estimated body load cost in tokens; absent when the body size is unknown. */
  bodyTokens?: number;
  /** Last-resort identity when `name` sanitizes to empty (the block renderer passes the skill id). */
  fallbackName?: string;
}

export interface RenderSkillHintEntryLineOptions {
  /** Render the description segment. Defaults to true; the degradation loop turns it off. */
  withDescription?: boolean;
}

/**
 * One model-facing hint line:
 *   `- <name> — <description> (matched: a, b · ~1.2k tokens) — pointer <path>`
 * Every segment past the name is optional and degrades independently. The raw `score` float is
 * deliberately absent: it is an un-normalised number on an unstated scale that told the model
 * nothing, and it survives in `metadata.skillHints` for the offer ledger.
 *
 * This is the SINGLE line renderer for every hint surface — the UserPromptSubmit block and the
 * SessionStart prewarm section both render through it, so the contract cannot drift between the
 * two by editing one of them.
 */
export function renderSkillHintEntryLine(
  fields: SkillHintLineFields,
  options: RenderSkillHintEntryLineOptions = {}
): string {
  const withDescription = options.withDescription ?? true;
  const matched = (fields.matched ?? [])
    .filter((token) => SKILL_HINT_MATCHED_TOKEN_PATTERN.test(token))
    .slice(0, SKILL_HINT_MATCHED_TOKEN_LIMIT);
  // Only a LEXICAL selection may claim matched terms. `goal-boost` outranks the task tokens by
  // construction (`whyForScore` returns it when goalScore >= taskScore, which permits a non-empty
  // `matched`), and rendering those terms would hide that the hint came from the ACTIVE GOAL —
  // the one fact the model needs to weigh it. Every non-lexical why renders `(<why>)`, as the
  // incumbent line did.
  const basis = fields.why === "trigger-match" && matched.length > 0
    ? `matched: ${matched.join(", ")}`
    : fields.why ?? "";
  const cost = skillHintCostSegment(fields.bodyTokens);
  const description = withDescription ? skillHintDescription(fields.description) : "";
  const name = skillHintRenderedName(fields.name) || fields.fallbackName || "";
  // A caller that knows neither a basis nor a cost renders no parenthetical at all rather than an
  // empty `()`. The ranked block always carries a `why`, so its bytes are unchanged.
  const qualifiers = [basis, cost].filter(Boolean).join(" · ");
  return (
    `- ${name}` +
    `${description ? ` — ${description}` : ""}` +
    `${qualifiers ? ` (${qualifiers})` : ""}` +
    ` — pointer ${fields.loadPath}`
  );
}

function skillHintLineFields(hint: SkillHintCandidateDetail): SkillHintLineFields {
  return {
    name: hint.name,
    loadPath: hint.loadPath,
    why: hint.why,
    ...(hint.matched ? { matched: hint.matched } : {}),
    ...(hint.description !== undefined ? { description: hint.description } : {}),
    ...(hint.bodyTokens !== undefined ? { bodyTokens: hint.bodyTokens } : {}),
    fallbackName: hint.skillId
  };
}

export interface RenderSkillHintLinesOptions {
  /** Token ceiling the rendered lines degrade themselves under. Defaults to {@link SKILL_HINT_BLOCK_TOKEN_BUDGET}. */
  maxTokens?: number;
  /** Optional first line (the block header). Omitted callers render entries only. */
  header?: string;
  /** Optional final line (the load contract). Omitted callers render entries only. */
  footer?: string;
}

export interface RenderedSkillHintLines {
  text: string;
  /** Indices into the input array that survived degradation, in input order. */
  rendered: number[];
}

/**
 * The shared degrading renderer for a set of hint lines.
 *
 * Degradation order is deliberate: descriptions go first, from the LOWEST-ranked entry upward,
 * because a name plus its basis is still a decidable offer; whole entries go last, and never the
 * final survivor. A name is never dropped while its entry lives — an entry with no name is not a
 * hint. Both hint surfaces (UserPromptSubmit block, SessionStart prewarm) degrade through THIS
 * loop, so the policy cannot fork.
 */
export function renderSkillHintLines(
  entries: readonly SkillHintLineFields[],
  options: RenderSkillHintLinesOptions = {}
): RenderedSkillHintLines | undefined {
  if (entries.length === 0) return undefined;
  const maxTokens = options.maxTokens ?? SKILL_HINT_BLOCK_TOKEN_BUDGET;
  let live = entries.map((fields, index) => ({ fields, index, withDescription: true }));
  const build = () => [
    ...(options.header ? [options.header] : []),
    ...live.map((entry) => renderSkillHintEntryLine(entry.fields, { withDescription: entry.withDescription })),
    ...(options.footer ? [options.footer] : [])
  ].join("\n");
  let text = build();
  const overBudget = () => countTokens(text, "mixed") > maxTokens;
  for (let index = live.length - 1; index >= 0 && overBudget(); index -= 1) {
    if (!live[index]!.withDescription) continue;
    live[index]!.withDescription = false;
    text = build();
  }
  while (live.length > 1 && overBudget()) {
    live = live.slice(0, -1);
    text = build();
  }
  return { text, rendered: live.map((entry) => entry.index) };
}

export interface RenderSkillHintBlockOptions {
  /** Token ceiling the block degrades itself under. Defaults to {@link SKILL_HINT_BLOCK_TOKEN_BUDGET}. */
  maxTokens?: number;
}

/**
 * The incumbent skill-hint block — the SINGLE implementation behind both the live harness renderers
 * and the `hints` advertisement mode. A hand-copied second renderer is a silent drift surface, and
 * the "no unmeasured default flips" freeze depends on there being exactly one set of default bytes.
 *
 * It is a header/footer projection over {@link renderSkillHintLines}; the degradation policy lives
 * there so the SessionStart prewarm section degrades identically.
 */
export function renderSkillHintBlock(
  hints: readonly SkillHintCandidateDetail[],
  options: RenderSkillHintBlockOptions = {}
): RenderedSkillHintBlock | undefined {
  const maxTokens = options.maxTokens ?? SKILL_HINT_BLOCK_TOKEN_BUDGET;
  const rendered = renderSkillHintLines(hints.map(skillHintLineFields), {
    header: SKILL_HINT_BLOCK_HEADER,
    footer: SKILL_HINT_LOAD_CONTRACT,
    maxTokens
  });
  if (!rendered) return undefined;
  // W0.2 degradation floor. `renderSkillHintLines` never drops the final survivor — by design, a
  // block with one hint is still a decidable offer — so a single fat entry can still overshoot.
  // At the atomic UserPromptSubmit seam that overshoot cost the agent the WHOLE block; here it
  // costs only the names, and the pointer that replaces them still routes to the same catalog.
  if (countTokens(rendered.text, "mixed") > maxTokens) {
    if (countTokens(SKILL_HINT_BLOCK_POINTER_LINE, "mixed") > maxTokens) return undefined;
    return { text: SKILL_HINT_BLOCK_POINTER_LINE, hints: [] };
  }
  // The load contract is part of every rendered hint: a cap that clips the final
  // line delivered neither the instruction nor a usable hint. Give every hint the
  // block's final offset so delivery accounting remains atomic and reconciles with
  // exactly what the agent could read.
  return {
    text: rendered.text,
    hints: rendered.rendered.map((index) => ({ skillId: hints[index]!.skillId, endOffset: rendered.text.length }))
  };
}

/**
 * Deterministic advertisement renderer over the already audience/status-filtered context catalog.
 * `hints` delegates to the incumbent renderer above (never a copy of it); every alternative is
 * opt-in through tuning.
 *
 * SEC-05A: the dense arms carry NAME + sanitized category metadata and a body pointer only. No
 * skill description crosses this boundary in any mode — `description` is the exact field the
 * quarantine suite pins as must-not-appear, and the structured descriptor
 * (`contextFrameSkillDescriptor`) omits it for the same reason. Widening passive exposure is a
 * reviewed decision through the content-review ladder, never a render-mode side effect.
 */
export function renderSkillAdvertisementBlock(
  input: RenderSkillAdvertisementBlockInput
): RenderedSkillAdvertisementBlock | undefined {
  if (input.mode === "off") return undefined;

  // Default arm: one implementation, shared with the live harness renderers. Byte identity is a
  // property of calling the incumbent, not of keeping a copy in sync with it.
  if (input.mode === "hints") {
    const block = renderSkillHintBlock(
      input.hints,
      input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}
    );
    if (!block) return undefined;
    return {
      mode: "hints",
      text: block.text,
      // Surviving entries only: a hint the budget degradation dropped was never advertised.
      advertisedSkillIds: block.hints.map((hint) => hint.skillId),
      hints: block.hints
    };
  }

  let advertisedSkillIds: UUID[];
  let lines: string[];
  {
    const skills = [...input.eligibleSkills].sort((left, right) =>
      skillAdvertisementCategory(left).localeCompare(skillAdvertisementCategory(right)) ||
      left.name.localeCompare(right.name) ||
      left.id.localeCompare(right.id)
    );
    if (skills.length === 0) return undefined;
    advertisedSkillIds = skills.map((skill) => skill.id);
    if (input.mode === "full-index") {
      lines = [
        SKILL_HINT_BLOCK_HEADER,
        // Channel-appropriate pointer: this renderer targets the filesystem/text injection seam,
        // where the frame rel `skill/<id>` is not followable (it needs hub_read_context_resource).
        // The dense arm therefore resolves its body pointer through the same
        // `resolveSkillHintLoadPath` the incumbent hints arm does, so a paired capture is not
        // handicapped against the treatment arm — and never advertises a path the hints arm
        // would have refused to claim.
        ...skills.map((skill) =>
          `- [${skillAdvertisementCategory(skill)}] ${skillAdvertisementName(skill)} — pointer ${
            resolveSkillHintLoadPath(skill, slugifySkillName(skill.name), input.materialization)
          }`
        ),
        SKILL_HINT_LOAD_CONTRACT
      ];
    } else {
      const categoryCounts = new Map<string, number>();
      for (const skill of skills) {
        const category = skillAdvertisementCategory(skill);
        categoryCounts.set(category, (categoryCounts.get(category) ?? 0) + 1);
      }
      lines = [
        SKILL_HINT_BLOCK_HEADER,
        ...[...categoryCounts.entries()].map(([category, count]) => `- ${category}: ${count}`),
        SKILL_HINT_LOAD_CONTRACT
      ];
    }
  }

  const text = lines.join("\n");
  // Same floor as the `hints` arm: a dense catalog that does not fit the caller's remaining room
  // degrades to the pointer instead of being deleted whole downstream. The dense arms have no
  // per-entry degradation of their own, so this is their only degradation step.
  const denseMaxTokens = input.maxTokens ?? SKILL_HINT_BLOCK_TOKEN_BUDGET;
  if (countTokens(text, "mixed") > denseMaxTokens) {
    if (countTokens(SKILL_HINT_BLOCK_POINTER_LINE, "mixed") > denseMaxTokens) return undefined;
    return { mode: input.mode, text: SKILL_HINT_BLOCK_POINTER_LINE, advertisedSkillIds: [], hints: [] };
  }
  return {
    mode: input.mode,
    text,
    advertisedSkillIds,
    hints: advertisedSkillIds.map((skillId) => ({ skillId, endOffset: text.length }))
  };
}

export function selectSkillHintCandidatesDetailed(
  bundle: ContextBundle,
  options: number | SkillHintSelectionOptions = {},
  legacyFloor?: number
): SkillHintCandidateDetail[] {
  const {
    limit,
    floor,
    tuning,
    annCandidates,
    loadedSkillNames,
    suppressSkillSlugs,
    taskRole,
    executionContext,
    materialization
  } = resolveSkillHintSelectionOptions(options, legacyFloor);
  const taskTokens = normalizeSkillHintScorerTokens(bundle.relevanceTask ?? bundle.task);
  const intentTokens = bundle.intent.active ? bundle.intent.tokens : [];

  // D2: source the hint candidate set as union(lexical prefilter, ANN top-K), capped, so hint
  // selection scales past a fully-hydrated catalog. With no ANN arm and a pool within the cap this
  // returns bundle.skills by reference — the scorer below is byte-identical to before scaling.
  const sourcedSkills = narrowSkillCandidatePool(bundle.skills, {
    cap: knobNumber("skillForge.annCandidateLimit", tuning),
    annCandidates,
    lexicalScore: (skill) => skillHintPrefilterScore(skill, taskTokens, intentTokens, tuning)
  });

  // D4 injection discipline — never hint an already-loaded skill (loadedSkillNames) or one that
  // was offered earlier this session and not loaded (suppressSkillSlugs, the session-adaptive
  // throttle). Excluded skills are dropped from the pool BEFORE scoring so they neither surface
  // nor lift the dominance floor. Empty exclusion → the pool passes through by reference and the
  // scored output stays byte-identical to the pre-D4 path.
  const excluded = excludedSkillHintSlugs(loadedSkillNames, suppressSkillSlugs);
  const candidatePool = excluded.size === 0
    ? sourcedSkills
    : sourcedSkills.filter((skill) => !excluded.has(slugifySkillName(skill.name)));

  // ctx-audit-v1 P3a / skill-system-research-v1 §Gap S6 (lexical/embedding split-brain):
  // the bundle's skill LIST is already embedding-re-ranked (bundle.ts folds the retrieval
  // engine's per-skill score into skill ordering), but hint SELECTION used to score by
  // lexical token overlap only — so a paraphrased task that shares no tokens with a skill's
  // name/triggers got no hint even when the semantic arm ranked that skill top. We rebuild
  // the same per-source retrieval index the bundle used (buildRetrievalScoreIndex over the
  // retrieval items the frame carries) and blend a normalized, boosted semantic signal into
  // rawRelevance alongside the lexical/intent/goal signals. A boost of 0 restores lexical-only.
  const retrievalIndex = buildRetrievalScoreIndex(bundle.items ?? []);
  const semanticSimilarityBySkillId = new Map<string, number>();
  for (const item of bundle.items ?? []) {
    if (item.sourceKind !== "skills" || item.semanticSimilarity === undefined || !Number.isFinite(item.semanticSimilarity)) continue;
    const current = semanticSimilarityBySkillId.get(item.sourceId);
    if (current === undefined || item.semanticSimilarity > current) {
      semanticSimilarityBySkillId.set(item.sourceId, item.semanticSimilarity);
    }
  }
  const skillRetrievalBoost = knobNumber("hints.skillRetrievalBoost", tuning);
  const roleTaskText = [bundle.task, bundle.relevanceTask, bundle.intent.text]
    .filter((value, index, values): value is string => Boolean(value?.trim()) && values.indexOf(value) === index)
    .join("\n");

  const candidateHaystacks = new Map(candidatePool.map((skill) => [skill.id, skillHintFieldTokens(skill)]));
  // SKR-4: rarity across THIS candidate pool, so a token every skill carries scores 1 (the
  // incumbent count) while a token one skill carries scores well above it. `df` is computed once
  // over the pool, never per candidate.
  const documentFrequency = new Map<string, number>();
  for (const fields of candidateHaystacks.values()) {
    for (const token of fields.tokens) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    }
  }
  const rarityWeight = (token: string) =>
    skillHintTokenRarityWeight(candidatePool.length, documentFrequency.get(token) ?? 0);
  const emptyFieldTokens: SkillHintFieldTokens = { tokens: [], weightByToken: new Map() };
  const scored = candidatePool.map((skill, index) => {
    const slug = slugifySkillName(skill.name);
    const fields = candidateHaystacks.get(skill.id) ?? emptyFieldTokens;
    const lexical = skillHintLexicalMatch(taskTokens, fields, rarityWeight);
    const taskScore = lexical.score;
    const intentScore = skillIntentRelevanceScore(skill, intentTokens, tuning);
    const goalBoost = goalBoostForSkill(bundle.goal, skill, slug);
    const usage = usageForSkill(bundle, skill);
    const retrievalScore = retrievalIndex.bySourceId.get(skill.id) ?? 0;
    const semanticSimilarity = semanticSimilarityBySkillId.get(skill.id);
    const roleFit = evaluateSkillHintRoleFit(skill, roleTaskText, taskRole);
    const executionContextFit = evaluateSkillHintExecutionContextFit(skill, executionContext);
    return {
      skill,
      usage,
      name: skill.name,
      skillId: skill.id,
      slug,
      description: skillHintDescription(skill.description),
      matched: lexical.matched,
      bodyTokens: skillHintBodyTokens(skill),
      taskScore,
      intentScore,
      explicitRequest: roleFit.explicitRequest,
      goalBoost,
      retrievalScore,
      semanticSimilarity,
      roleFit,
      executionContextFit,
      index
    };
  });

  // Normalize retrieval scores across the skill candidates (top score → 1) so the RRF
  // rank-fusion magnitudes (typically < 0.15) survive next to raw token counts, then scale
  // by the boost. Selection below separately requires a strong absolute cosine whenever this
  // normalized retrieval weight is the candidate's only relevance signal.
  const maxRetrievalScore = Math.max(0, ...scored.map((candidate) => candidate.retrievalScore));

  const candidates = scored.map((candidate) => {
    const normalizedRetrievalScore = maxRetrievalScore > 0 ? candidate.retrievalScore / maxRetrievalScore : 0;
    const retrievalWeight = normalizedRetrievalScore * skillRetrievalBoost;
    return {
      ...candidate,
      why: whyForScore({
        taskScore: candidate.explicitRequest ? Math.max(1, candidate.taskScore) : candidate.taskScore,
        intentScore: candidate.intentScore,
        goalScore: candidate.goalBoost,
        retrievalWeight
      }),
      loadPath: resolveSkillHintLoadPath(candidate.skill, candidate.slug, materialization),
      retrievalWeight,
      rawRelevance: candidate.taskScore + candidate.intentScore + candidate.goalBoost + retrievalWeight +
        (candidate.explicitRequest ? 2 : 0)
    };
  });

  const maxRelevance = Math.max(1, ...candidates.map((candidate) => candidate.rawRelevance));

  const ranked = candidates
    .map((candidate) => {
      const signals = skillRankingSignals({
        skill: candidate.skill,
        usage: candidate.usage,
        relevanceScore: candidate.rawRelevance / maxRelevance,
        tuning
      });
      const effectivenessWeight = candidate.usage
        ? (signals.effectivenessScore - knobNumber("hints.skillEffectivenessCenter", tuning)) *
          knobNumber("hints.skillEffectivenessSpread", tuning)
        : 0;
      const indexPenalty = candidate.index * knobNumber("hints.tieBreakPenalty", tuning);
      const rankWeight = signals.hardDeranked ? 0 : signals.blendedScore;
      const score = roundedHintScore(candidate.rawRelevance + effectivenessWeight + rankWeight - indexPenalty);
      return {
        name: candidate.name,
        skillId: candidate.skillId,
        slug: candidate.slug,
        why: candidate.why,
        loadPath: candidate.loadPath,
        description: candidate.description,
        matched: candidate.matched,
        ...(candidate.bodyTokens === undefined ? {} : { bodyTokens: candidate.bodyTokens }),
        score,
        taskScore: candidate.taskScore,
        intentScore: candidate.intentScore,
        explicitRequest: candidate.explicitRequest,
        goalBoost: candidate.goalBoost,
        retrievalScore: candidate.retrievalScore,
        semanticSimilarity: candidate.semanticSimilarity,
        retrievalWeight: candidate.retrievalWeight,
        roleFit: candidate.roleFit.fit,
        executionContextFit: candidate.executionContextFit.fit,
        ...(candidate.executionContextFit.reason
          ? { executionContextMismatchReason: candidate.executionContextFit.reason }
          : {}),
        effectivenessScore: effectivenessWeight,
        indexPenalty,
        totalScore: score,
        selected: false as boolean
      };
    })
    .sort((left, right) => right.score - left.score || left.name.localeCompare(right.name));
  const semanticallyStrong = (hint: (typeof ranked)[number]) =>
    (hint.semanticSimilarity ?? Number.NEGATIVE_INFINITY) >= SKILL_HINT_MIN_SEMANTIC_SIMILARITY;
  const hasRelevanceSignal = (hint: (typeof ranked)[number]) =>
    hint.explicitRequest ||
    hint.taskScore > 0 ||
    hint.intentScore > 0 ||
    hint.goalBoost > 0 ||
    semanticallyStrong(hint);
  // Scratchpad 5eed030d: one surface word that several skills share ("workflow") used to
  // advertise all of them on lexical overlap alone. A single matched term now needs
  // corroboration: a second distinct matched term, a term that singles this skill out of the
  // pool (only it carries the term), a task that says nothing but that term, or a task that
  // names the skill in words. The independent signals (explicit request, active intent, goal,
  // strong ANN cosine) corroborate on their own, exactly as before.
  const lexicalTaskText = bundle.relevanceTask ?? bundle.task ?? "";
  const taskTermCount = distinctSkillHintTermCount(taskTokens);
  const lexicallyCorroborated = (hint: (typeof ranked)[number]) =>
    hint.taskScore > 0 && (
      distinctSkillHintTermCount(hint.matched) >= 2 ||
      taskTermCount <= 1 ||
      hint.matched.some((token) => documentFrequency.get(token) === 1) ||
      taskNamesSkillInWords(lexicalTaskText, hint.name)
    );
  const qualityEligible = (hint: (typeof ranked)[number]) =>
    hint.explicitRequest ||
    lexicallyCorroborated(hint) ||
    hint.intentScore > 0 ||
    hint.goalBoost > 0 ||
    semanticallyStrong(hint);
  const roleEligible = (hint: (typeof ranked)[number]) => hint.roleFit === "compatible";
  const executionContextEligible = (hint: (typeof ranked)[number]) => hint.executionContextFit === "compatible";
  const eligibleTopScore = Math.max(0, ...ranked
    .filter((hint) => qualityEligible(hint) && roleEligible(hint) && executionContextEligible(hint))
    .map((hint) => hint.score));
  const dominanceFloor = Math.max(floor, eligibleTopScore * knobNumber("hints.skillDominanceRatio", tuning));
  let eligibleIndex = 0;

  return ranked.map((hint) => {
    // An uncorroborated single term reports below-semantic-quality only when the score gates
    // would have passed it; a candidate those gates already reject keeps its incumbent reason.
    const noRelevanceSignal = !hasRelevanceSignal(hint);
    const belowSemanticQuality = !qualityEligible(hint);
    const roleMismatch = !roleEligible(hint);
    const executionContextMismatch = !executionContextEligible(hint);
    const belowFloor = hint.score < floor;
    const belowDominance = hint.score < dominanceFloor;
    const passesPreLimitGates = !belowSemanticQuality && !roleMismatch && !executionContextMismatch && !belowFloor && !belowDominance;
    const currentEligibleIndex = eligibleIndex;
    if (passesPreLimitGates) eligibleIndex += 1;
    const selected = passesPreLimitGates && currentEligibleIndex < limit;
    return {
      ...hint,
      selected,
      ...(selected ? {} : {
        rejectReason: roleMismatch
          ? "role-mismatch" as const
          : executionContextMismatch
            ? "execution-context-mismatch" as const
            : noRelevanceSignal
              ? "below-semantic-quality" as const
              : belowFloor
                ? "below-floor" as const
                : belowDominance
                  ? "below-dominance" as const
                  : belowSemanticQuality
                    ? "below-semantic-quality" as const
                    : "over-limit" as const
      })
    };
  });
}

export function selectSkillHintCandidates(bundle: ContextBundle, options: number | SkillHintSelectionOptions = {}): SkillHintCandidate[] {
  return selectSkillHintCandidatesDetailed(bundle, options)
    .filter((hint) => hint.selected)
    .map(publicSkillHintCandidate);
}

export interface DelegationSkillPointer {
  name: string;
  slug: string;
  loadPath: string;
}

/**
 * Two-token floor: a single shared word ("test", "hub") is noise at brief-render time —
 * delegates get pointers only when the lane text genuinely overlaps a skill's triggers.
 */
const DELEGATION_POINTER_MIN_SCORE = 2;

/**
 * Skill pointers for delegation briefs (skills adoption run, 2026-07-11). Delegate and
 * fleet lanes ran skill-blind: neither the SubagentStart brief nor the hub-rendered task
 * brief carried a single skill pointer, so the one fully-authorable surface (ADR
 * skills.continuous-learning D9: "the delegate-brief convention is the one fully-forceable
 * surface") depended on orchestrators hand-pasting pointers. Pure lexical selection over
 * the scoped catalog — no bundle, no retrieval, no store access — so the brief renderer
 * stays deterministic and callable from every surface. The full dataset is used only for
 * audience/lifecycle authorization. Metadata + pointers only: bodies always move through an
 * explicit governed fetch.
 */
export function selectDelegationSkillPointers(
  dataset: HubDataset,
  input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId?: UUID;
    text: string;
    limit?: number;
    tuning?: HubTuning;
    executionContext?: SkillHintExecutionContext;
    materialization?: SkillHintMaterialization;
  }
): DelegationSkillPointer[] {
  const limit = Math.max(0, input.limit ?? 2);
  const actorId = input.actorId;
  if (limit === 0 || !actorId) return [];
  const taskTokens = normalizeSkillHintScorerTokens(input.text);
  if (taskTokens.length === 0) return [];
  return dataset.skills
    .filter((skill) =>
      skill.workspaceId === input.workspaceId &&
      (skill.projectId === undefined || skill.projectId === input.projectId)
    )
    .filter((skill) => isSkillLoadableByActor({ ...input, dataset, actorId, skill }))
    .map((skill) => ({
      skill,
      score: skillHintPrefilterScore(skill, taskTokens, [], input.tuning),
      roleFit: evaluateSkillHintRoleFit(skill, input.text, "delegate"),
      executionContextFit: evaluateSkillHintExecutionContextFit(skill, input.executionContext)
    }))
    .filter((entry) => entry.roleFit.fit === "compatible")
    .filter((entry) => entry.executionContextFit.fit === "compatible")
    .filter((entry) => entry.score >= DELEGATION_POINTER_MIN_SCORE)
    .sort((left, right) => right.score - left.score || left.skill.name.localeCompare(right.skill.name))
    .slice(0, limit)
    .map(({ skill }) => {
      const slug = slugifySkillName(skill.name);
      return {
        name: skill.name,
        slug,
        loadPath: resolveSkillHintLoadPath(skill, slug, input.materialization)
      };
    });
}

export function selectSkillHints(bundle: ContextBundle, options: number | SkillHintSelectionOptions = {}): ContextFrameV1["untrustedEvidence"] {
  return selectSkillHintCandidates(bundle, options).map((hint) => ({ ...hint }));
}
