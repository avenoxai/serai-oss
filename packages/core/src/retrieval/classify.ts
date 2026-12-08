import { compact, unique } from "./internal.js";
import { knobNumber } from "../tuning/accessors.js";
import type {
  ContextBundleInput,
  ResolvedRetrievalBudget,
  RetrievalBudgetInput,
  RetrievalBudgetTier,
  RetrievalSourceKind
} from "../types.js";
import type { HubTuning } from "../tuning/types.js";

export interface QueryClassifierRule {
  name: string;
  pattern: RegExp;
  weights: Partial<Record<RetrievalSourceKind, number>>;
}

const sourceWeightKnobs: Record<RetrievalSourceKind, string> = {
  docs: "retrieval.defaultSourceWeight.docs",
  chats: "retrieval.defaultSourceWeight.chats",
  receipts: "retrieval.defaultSourceWeight.receipts",
  repo_code: "retrieval.defaultSourceWeight.repoCode",
  memories: "retrieval.defaultSourceWeight.memories",
  skills: "retrieval.defaultSourceWeight.skills",
  tools: "retrieval.defaultSourceWeight.tools"
};

const classifierWeightKnobs: Record<string, Partial<Record<RetrievalSourceKind, string>>> = {
  uuid: {
    receipts: "retrieval.classifierWeight.uuid.receipts",
    docs: "retrieval.classifierWeight.uuid.docs"
  },
  adr: {
    docs: "retrieval.classifierWeight.adr.docs",
    repo_code: "retrieval.classifierWeight.adr.repoCode"
  },
  path: {
    repo_code: "retrieval.classifierWeight.path.repoCode",
    docs: "retrieval.classifierWeight.path.docs"
  },
  tool: {
    tools: "retrieval.classifierWeight.tool.tools",
    skills: "retrieval.classifierWeight.tool.skills"
  },
  approval: {
    receipts: "retrieval.classifierWeight.approval.receipts",
    docs: "retrieval.classifierWeight.approval.docs"
  },
  receipt: {
    receipts: "retrieval.classifierWeight.receipt.receipts",
    docs: "retrieval.classifierWeight.receipt.docs"
  },
  memory: {
    memories: "retrieval.classifierWeight.memory.memories",
    docs: "retrieval.classifierWeight.memory.docs"
  },
  skill: {
    skills: "retrieval.classifierWeight.skill.skills",
    tools: "retrieval.classifierWeight.skill.tools"
  },
  "repo-code": {
    repo_code: "retrieval.classifierWeight.repoCode.repoCode",
    docs: "retrieval.classifierWeight.repoCode.docs"
  },
  docs: {
    docs: "retrieval.classifierWeight.docs.docs",
    repo_code: "retrieval.classifierWeight.docs.repoCode"
  }
};

export function defaultSourceWeightsForTuning(tuning?: HubTuning): Record<RetrievalSourceKind, number> {
  return {
    docs: knobNumber(sourceWeightKnobs.docs, tuning),
    chats: knobNumber(sourceWeightKnobs.chats, tuning),
    receipts: knobNumber(sourceWeightKnobs.receipts, tuning),
    repo_code: knobNumber(sourceWeightKnobs.repo_code, tuning),
    memories: knobNumber(sourceWeightKnobs.memories, tuning),
    skills: knobNumber(sourceWeightKnobs.skills, tuning),
    tools: knobNumber(sourceWeightKnobs.tools, tuning)
  };
}

function classifierWeightsForRuleName(name: string, tuning?: HubTuning): Partial<Record<RetrievalSourceKind, number>> {
  const keys = classifierWeightKnobs[name] ?? {};
  return Object.fromEntries(
    Object.entries(keys).map(([sourceKind, knobKey]) => [sourceKind, knobNumber(knobKey, tuning)])
  ) as Partial<Record<RetrievalSourceKind, number>>;
}

export const queryClassifierRules: QueryClassifierRule[] = [
  { name: "uuid", pattern: /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i, weights: classifierWeightsForRuleName("uuid") },
  { name: "adr", pattern: /\bADR[-\s]?\d{1,4}\b/i, weights: classifierWeightsForRuleName("adr") },
  { name: "path", pattern: /(?:^|\s)(?:\.{0,2}\/)?[\w.-]+\/[\w./-]+\.[a-z0-9]+/i, weights: classifierWeightsForRuleName("path") },
  {
    name: "security-acl",
    pattern: /\b(?:access|acl|audience|grant|isolation|leak|permission|private|rls|row[-\s]?level|tenant|visibility|viewer|workspace)\b/i,
    weights: { docs: 1.25, receipts: 1.2, repo_code: 1.15, memories: 1.05 }
  },
  {
    name: "context-retrieval",
    pattern: /\b(?:citation|context[-\s]?frame|embedding|grounding|hybrid[-\s]?retrieval|pgvector|recall|retrieval|semantic|source[-\s]?pack|vector)\b/i,
    weights: { docs: 1.25, memories: 1.2, repo_code: 1.15, receipts: 1.1 }
  },
  {
    name: "credential-connector",
    pattern: /\b(?:api[-\s]?key|credential|oauth|secret|token|vault)\b/i,
    weights: { tools: 1.25, receipts: 1.2, docs: 1.15, repo_code: 1.1 }
  },
  {
    name: "deploy-runtime",
    pattern: /\b(?:contabo|deploy|docker|health|production|ready|release|server|ship|tunnel)\b/i,
    weights: { receipts: 1.25, docs: 1.15, repo_code: 1.1 }
  },
  { name: "tool", pattern: /\b(?:tool|invoke|mcp|connector|composio|github|slack|linear)\b/i, weights: classifierWeightsForRuleName("tool") },
  { name: "approval", pattern: /\b(?:approval|approve|gate|policy)\b/i, weights: classifierWeightsForRuleName("approval") },
  { name: "receipt", pattern: /\b(?:receipt|ledger|hash|idempotency)\b/i, weights: classifierWeightsForRuleName("receipt") },
  { name: "memory", pattern: /\b(?:memory|mem0|remember|recall)\b/i, weights: classifierWeightsForRuleName("memory") },
  { name: "skill", pattern: /\b(?:skill|workflow|procedure|playbook)\b/i, weights: classifierWeightsForRuleName("skill") },
  { name: "repo-code", pattern: /\b(?:function|class|interface|package|src|test|migration)\b/i, weights: classifierWeightsForRuleName("repo-code") },
  { name: "docs", pattern: /\b(?:doc|prd|architecture|plan|runbook|guide)\b/i, weights: classifierWeightsForRuleName("docs") }
];

export function sourceWeight(
  weights: Record<RetrievalSourceKind, number>,
  sourceKind: RetrievalSourceKind,
  tuning?: HubTuning
): number {
  return weights[sourceKind] ?? defaultSourceWeightsForTuning(tuning)[sourceKind];
}

export function classifyRetrievalQuery(query: string): QueryClassifierRule {
  return queryClassifierRules.find((rule) => rule.pattern.test(query)) ?? {
    name: "default",
    pattern: /.*/,
    weights: {}
  };
}

export function sourceWeightsForRule(rule: QueryClassifierRule | undefined, tuning?: HubTuning): Record<RetrievalSourceKind, number> {
  const tunedOverrides = rule?.name && classifierWeightKnobs[rule.name]
    ? classifierWeightsForRuleName(rule.name, tuning)
    : rule?.weights ?? {};
  return {
    ...defaultSourceWeightsForTuning(tuning),
    ...tunedOverrides
  };
}

export function extractExactAnchors(query: string, _tuning?: HubTuning): string[] {
  const anchors = [
    ...Array.from(query.matchAll(/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi)).map((match) => match[0]),
    ...Array.from(query.matchAll(/\bADR[-\s]?\d{1,4}\b/gi)).map((match) => match[0]),
    ...Array.from(query.matchAll(/\b(?:[a-z]{2,}[a-z0-9]{0,12}|e)-\d{2,10}\b/gi)).map((match) => match[0]),
    ...Array.from(query.matchAll(/(?:^|\s)((?:\.{0,2}\/)?[\w.-]+\/[\w./-]+\.[a-z0-9]+)/gi)).map((match) => match[1]).filter((value): value is string => Boolean(value))
  ];
  return unique(anchors.map((anchor) => anchor.trim()).filter(Boolean));
}

const ENTITY_ANCHOR_STOPWORDS = new Set([
  "a", "an", "and", "for", "from", "in", "of", "on", "or", "the", "to", "with"
]);
const SENTENCE_INITIAL_COMMON_WORDS = new Set([
  "add", "build", "check", "create", "debug", "delete", "deploy", "explain", "find", "fix",
  "how", "implement", "investigate", "list", "make", "please", "read", "remove", "review",
  "run", "show", "test", "that", "the", "this", "update", "use", "verify", "what", "when",
  "where", "which", "why", "write"
]);

/**
 * Soft entity hypotheses kept deliberately separate from exact anchors. These candidates earn
 * only a bounded match-ratio boost in the engine; they never enter the UUID/ADR/path exact-first
 * branch. Preserve original spelling for provenance/debugging while deduplicating case-insensitively.
 */
export function extractEntityAnchors(query: string): string[] {
  const matches = Array.from(query.matchAll(/\b[A-Za-z0-9]+(?:[_-][A-Za-z0-9]+)*\b/g));
  const seen = new Set<string>();
  const anchors: string[] = [];
  for (const match of matches) {
    const candidate = match[0];
    const normalized = candidate.toLowerCase();
    if (ENTITY_ANCHOR_STOPWORDS.has(normalized)) continue;
    const start = match.index ?? 0;
    const prefix = query.slice(0, start);
    const sentenceInitial = prefix.trim().length === 0 || /[.!?]\s*$/.test(prefix);
    if (sentenceInitial && SENTENCE_INITIAL_COMMON_WORDS.has(normalized)) continue;

    // Sentence-initial capitalized tokens ARE candidates — "Orion settlement failing" is the
    // most common task phrasing; the SENTENCE_INITIAL_COMMON_WORDS skip above already removed
    // imperatives/articles, so position must not veto the entity class.
    const capitalizedEntity = /^[A-Z][a-z]{2,}$/.test(candidate);
    const acronym = /^[A-Z]{2,6}$/.test(candidate);
    const camelCase = /[a-z][A-Z]/.test(candidate);
    // Letter-leading and ≥3 chars: admits "ledgerd7"/"X7k", rejects pure time/version noise
    // like "5pm", "24h", "v2" that dilutes the match ratio.
    const digitLetterIdentifier =
      candidate.length >= 3 && /^[A-Za-z]/.test(candidate) && /\d/.test(candidate);
    const separatedIdentifier = /^[A-Za-z0-9]+(?:[_-][A-Za-z0-9]+)+$/.test(candidate);
    if (!capitalizedEntity && !acronym && !camelCase && !digitLetterIdentifier && !separatedIdentifier) continue;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    anchors.push(candidate);
  }
  return anchors;
}

export function extractSlugAnchor(query: string, tuning?: HubTuning): string | undefined {
  if (knobNumber("retrieval.slugExactMatchEnabled", tuning) <= 0) return undefined;
  const normalized = query.trim().toLowerCase();
  return /^[a-z0-9]+(?:[._-][a-z0-9]+)+$/.test(normalized) ? normalized : undefined;
}

function isGenericContextTask(value: string): boolean {
  const normalized = compact(value);
  return normalized.length === 0 || [
    "workspace context",
    "context",
    "session start",
    "start",
    "boot",
    "bootstrap"
  ].includes(normalized);
}

function hasDeepRetrievalIntent(value: string): boolean {
  if (/\b(?:audit|debug|deep|investigate|root cause|security|regression|trace|forensic)\b/i.test(value)) return true;
  if (
    /\b(?:fix|harden|implement|migrate|patch|refactor|ship|wire)\b/i.test(value) &&
    /\b(?:agent|api|backend|bug|cli|code|compiler|component|connector|contract|database|endpoint|flow|frontend|hook|integration|mcp|migration|package|pipeline|policy|runtime|schema|src|test|tool|workflow)\b/i.test(value)
  ) return true;
  if (!/\breview\b/i.test(value)) return false;

  // "review" is common casual prose. Only escalate it when paired with signals that
  // imply broad inspection, risk, or source-level analysis.
  return /\b(?:approval|architecture|auth|changes?|code|commit|connector|context|diff|encryption|implementation|patch|permission|permissions|policy|pr|pull request|risk|threat|uncommitted|vulnerabilit(?:y|ies)|working-tree)\b/i.test(value);
}

// Hard ceilings for a caller-supplied custom budget. The hybrid retrieval RPC derives
// candidate_limit = max(80, maxItems*6) and output_limit = max(16..32, maxItems*4) from
// maxItems, and the SQL itself clamps those (20260605000200), but bounding maxItems here
// keeps the budget object — and everything downstream of it (final selection, token sizing)
// — from carrying an absurd value an untrusted caller could set on a `custom` budget. Both
// ceilings sit far above the largest built-in tier (high: 40 items / 10k tokens), so no
// legitimate budget is reshaped. See optimization-readiness finding #8.
export const MAX_BUDGET_ITEMS = knobNumber("retrieval.maxBudgetItems");
export const MAX_BUDGET_TOKENS = knobNumber("retrieval.maxBudgetTokens");

export function resolveRetrievalBudget(input: ContextBundleInput): ResolvedRetrievalBudget {
  const tuning = input.tuning;
  const requested = input.budget;
  const objectBudget = typeof requested === "object" ? requested as RetrievalBudgetInput : undefined;
  const query = input.taskHint ?? input.task ?? "";
  // D5: session intent can raise the tier (e.g. "security review" → high), but exact-anchor
  // extraction stays on task/taskHint only — free-form intent must not smuggle anchor-tier
  // budget by containing a path-shaped string. A non-generic intent also lifts a generic task
  // out of "low" (both task AND intent must be generic for low).
  const intentText = input.sessionIntent ?? "";
  const anchors = extractExactAnchors(query);
  const inferredTier: RetrievalBudgetTier = anchors.length || hasDeepRetrievalIntent(query) || hasDeepRetrievalIntent(intentText)
    ? "high"
    : isGenericContextTask(query) && isGenericContextTask(intentText)
      ? "low"
      : "medium";
  const eventBiasedTier: RetrievalBudgetTier =
    inferredTier === "low" && input.eventName && input.eventName !== "SessionStart" && input.eventName !== "PreToolUse"
      ? "medium"
      : inferredTier;
  const tier = typeof requested === "string" ? requested : objectBudget?.tier ?? eventBiasedTier;
  const defaults: Record<RetrievalBudgetTier, ResolvedRetrievalBudget> = {
    low: {
      tier: "low",
      maxTokens: knobNumber("retrieval.lowBudgetMaxTokens", tuning),
      maxItems: knobNumber("retrieval.lowBudgetMaxItems", tuning),
      perSourceSoftCap: knobNumber("retrieval.defaultPerSourceSoftCap", tuning),
      budgetMode: "wire"
    },
    medium: {
      tier: "medium",
      maxTokens: knobNumber("retrieval.mediumBudgetMaxTokens", tuning),
      maxItems: knobNumber("retrieval.mediumBudgetMaxItems", tuning),
      perSourceSoftCap: knobNumber("retrieval.defaultPerSourceSoftCap", tuning),
      budgetMode: "wire"
    },
    high: {
      tier: "high",
      maxTokens: knobNumber("retrieval.highBudgetMaxTokens", tuning),
      maxItems: knobNumber("retrieval.highBudgetMaxItems", tuning),
      perSourceSoftCap: knobNumber("retrieval.defaultPerSourceSoftCap", tuning),
      budgetMode: "wire"
    },
    custom: {
      tier: "custom",
      maxTokens: knobNumber("retrieval.lowBudgetMaxTokens", tuning),
      maxItems: knobNumber("retrieval.lowBudgetMaxItems", tuning),
      perSourceSoftCap: knobNumber("retrieval.defaultPerSourceSoftCap", tuning),
      budgetMode: "wire"
    }
  };
  const base = defaults[tier];
  // SystemEval token lever: a `boot` frame is session ORIENTATION, not deep task work, yet
  // the agent re-injects its full task-tier auto-retrieval on every (re)boot — the dominant
  // repeat-injection cost in live L2. Clamp the boot auto-retrieval CONTENT budget to the low
  // "boot/context" tier (the budget this knob is explicitly sized for) while KEEPING the
  // resolved tier's item + per-source caps untouched. Content accounting prevents a tiny
  // serialized-envelope overhead from evicting the highest-ranked useful records from a boot
  // orientation frame; the compiled frame budget remains the final wire-size backstop. The
  // agent re-retrieves at the full task budget on its first explicit (non-boot) context call.
  // An explicit caller `budget` overrides the cap and budgetMode.
  const bootTokenCap =
    input.framePurpose === "boot" && requested === undefined
      ? knobNumber("retrieval.bootMaxTokens", tuning)
      : undefined;
  const effectiveBaseTokens =
    bootTokenCap !== undefined ? Math.min(base.maxTokens, bootTokenCap) : base.maxTokens;
  const maxBudgetItems = knobNumber("retrieval.maxBudgetItems", tuning);
  const maxBudgetTokens = knobNumber("retrieval.maxBudgetTokens", tuning);
  return {
    tier,
    maxTokens: Math.max(1, Math.min(maxBudgetTokens, objectBudget?.maxTokens ?? effectiveBaseTokens)),
    maxItems: Math.max(1, Math.min(maxBudgetItems, objectBudget?.maxItems ?? base.maxItems)),
    perSourceSoftCap: Math.max(0.1, Math.min(1, objectBudget?.perSourceSoftCap ?? base.perSourceSoftCap)),
    budgetMode: objectBudget?.budgetMode ?? (bootTokenCap !== undefined ? "content" : base.budgetMode)
  };
}
