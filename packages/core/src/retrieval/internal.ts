// Pure tokenize / age primitives shared across the retrieval modules. NOT re-exported
// through the barrel — kept off the @serai/core surface.

const NON_ASCII_RETRIEVAL = /[^\u0000-\u007f]/;

/**
 * Natural-language normalizer for the lexical retrieval arm: the query on one side and record
 * titles/paths/bodies on the other, both reduced to the same space-separated form before token
 * overlap and `includes` matching. Not an identifier sanitizer — no slug, id, or path is minted
 * from this output.
 *
 * `\p{L}\p{N}` keeps a Turkish/German/Cyrillic/CJK word whole instead of shattering it below the
 * 2-character floor `baseTokens` applies, and `\p{M}` keeps combining marks attached
 * (`"İ".toLowerCase()` is `i` + U+0307). NFC (skipped for ASCII) makes composed and decomposed
 * spellings compare equal on both sides. On ASCII input this is byte-identical to the incumbent
 * `[^a-z0-9/_#.-]+`.
 */
export function compact(value: string): string {
  const lowered = value.toLowerCase();
  const normalized = NON_ASCII_RETRIEVAL.test(lowered) ? lowered.normalize("NFC") : lowered;
  return normalized.replace(/[^\p{L}\p{N}\p{M}/_#.-]+/gu, " ").trim();
}

const synonymGroups = [
  ["access", "audience", "grant", "permission", "read", "view", "viewer", "visibility"],
  ["approval", "gate", "policy", "review"],
  ["audit", "ledger", "provenance", "receipt"],
  ["context", "grounding", "recall", "retrieval", "search"],
  ["credential", "secret", "token", "vault"],
  ["deploy", "production", "release", "server", "ship"],
  ["document", "docs", "guide", "runbook"],
  ["implementation", "package", "repo", "src", "test"],
  ["memory", "memories", "recall", "remember"],
  ["private", "confidential", "restricted"],
  ["skill", "playbook", "procedure", "workflow"],
  ["tool", "connector", "integration", "mcp"]
] as const;

const acronymExpansions: Record<string, string[]> = {
  acl: ["access", "control", "list", "permission", "audience", "grant"],
  adr: ["architecture", "decision", "record", "doc"],
  api: ["application", "interface", "endpoint"],
  cli: ["command", "line", "interface"],
  db: ["database", "postgres"],
  llm: ["language", "model", "agent"],
  mcp: ["model", "context", "protocol", "tool", "connector"],
  pr: ["pull", "request", "review"],
  prd: ["product", "requirements", "document"],
  rpc: ["remote", "procedure", "call", "endpoint"],
  rls: ["row", "level", "security", "permission"],
  rrf: ["reciprocal", "rank", "fusion", "retrieval"],
  ui: ["interface", "frontend"],
  ux: ["experience", "frontend"]
};

const phraseExpansions: Record<string, string[]> = {
  "access control": ["acl", "permission", "audience", "grant"],
  "approval gate": ["approval", "policy", "gate"],
  "control plane": ["hub", "policy", "receipt", "context"],
  "hash linked": ["receipt", "ledger", "provenance"],
  "model context": ["mcp", "tool", "connector"],
  "row level": ["rls", "security", "permission"],
  "semantic retrieval": ["retrieval", "search", "recall", "grounding"],
  "service role": ["supabase", "database", "permission"],
  "shared context": ["context", "memory", "retrieval"],
  "tool routing": ["tool", "connector", "policy", "approval"]
};

const TOKEN_CACHE_MAX_ENTRIES = 5_000;
const tokenCache = new Map<string, string[]>();

function ownExpansions(table: Record<string, string[]>, key: string): string[] {
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key] ?? [] : [];
}

function lightStem(token: string): string {
  if (token.length > 5 && token.endsWith("ies")) return `${token.slice(0, -3)}y`;
  if (token.length > 5 && token.endsWith("ied")) return `${token.slice(0, -3)}y`;
  if (token.length > 6 && token.endsWith("ing")) {
    const trimmed = token.slice(0, -3);
    return trimmed.replace(/([bcdfghjklmnpqrstvwxyz])\1$/i, "$1");
  }
  if (token.length > 5 && token.endsWith("ed")) return token.slice(0, -2);
  if (token.length > 5 && token.endsWith("es")) return token.slice(0, -2);
  if (token.length > 4 && token.endsWith("s")) return token.slice(0, -1);
  return token;
}

/**
 * Synonym keys and values live in the same once-stemmed vocabulary as `baseTokens`. Multiple
 * surface forms can normalize to one key (for example, "memory" and "memories"), and a word can
 * occur in more than one group ("recall"). Preserve group/member order while unioning both kinds
 * of collision so lookup results stay deterministic.
 */
const synonymExpansions = synonymGroups.reduce<Record<string, string[]>>((acc, group) => {
  const normalizedGroup = Array.from(new Set(group.map((token) => lightStem(token))));
  for (const key of normalizedGroup) {
    const expansions = acc[key] ?? (acc[key] = []);
    for (const expansion of normalizedGroup) {
      if (expansion !== key && !expansions.includes(expansion)) expansions.push(expansion);
    }
  }
  return acc;
}, {});

/**
 * `phraseExpansions` keyed the way phrases are actually looked up. Pairs are formed from
 * `baseTokens`, which light-stems every word first, so a key whose surface words stem ("access" ->
 * "acces", "linked" -> "link", "routing" -> "rout", "shared" -> "shar") could never match and its
 * boost silently did nothing. Each key word is stemmed exactly once, like a base token; the other
 * keys are stem-invariant, so their lookups are unchanged. Built once at module load.
 */
const stemmedPhraseExpansions: Record<string, string[]> = Object.fromEntries(
  Object.entries(phraseExpansions).map(([phrase, expansions]) => [
    phrase.split(" ").map((word) => lightStem(word)).join(" "),
    expansions
  ])
);

/**
 * A token counts as content when it carries a letter or a digit. Pure word-internal punctuation
 * never reaches here (the `[/_#.-]+` pass below turns it into whitespace), so the only thing this
 * excludes is a run of bare combining marks — what `\p{M}` newly admits in `compact` and the one
 * character class that is not a word. No ASCII code point is `\p{M}`, so this is a no-op on ASCII.
 */
function carriesContent(token: string): boolean {
  return /[\p{L}\p{N}]/u.test(token);
}

function baseTokens(value: string): string[] {
  return compact(value)
    .replace(/[/_#.-]+/g, " ")
    .split(/\s+/)
    .map((token) => lightStem(token))
    .filter((token) => token.length >= 2 && carriesContent(token));
}

function addNormalizedToken(result: Set<string>, token: string): void {
  if (token.length >= 2) result.add(token);
}

function addRawToken(result: Set<string>, token: string): void {
  const stemmed = lightStem(token);
  addNormalizedToken(result, stemmed);
}

function expandedBaseTokens(base: string[], expansionTokens: Iterable<string> = base): Set<string> {
  const result = new Set<string>();
  const phrases: string[] = [];
  const phraseSet = new Set<string>();
  for (const token of expansionTokens) {
    addNormalizedToken(result, token);
    for (const expansion of ownExpansions(synonymExpansions, token)) addNormalizedToken(result, expansion);
    for (const expansion of ownExpansions(acronymExpansions, token)) addRawToken(result, expansion);
  }
  for (let index = 0; index < base.length - 1; index += 1) {
    const phrase = `${base[index]} ${base[index + 1]}`;
    for (const expansion of ownExpansions(stemmedPhraseExpansions, phrase)) {
      if (phraseSet.has(expansion)) continue;
      phraseSet.add(expansion);
      phrases.push(expansion);
    }
  }
  for (const phrase of phrases) addRawToken(result, phrase);

  return result;
}

/** A tokenized string fragment: its expanded token set plus the edge base tokens a join needs. */
export interface RetrievalTokenPart {
  readonly first: string | undefined;
  readonly last: string | undefined;
  readonly expanded: ReadonlySet<string>;
}

// Its own FIFO, so ranking a large corpus never evicts the short query entries in tokenCache.
// A ranked record holds three parts (body, lexical head, title): 7,500 entries keep the
// 2,500-record warm window tokenCache gave at two full strings per record, and retain less heap
// because each body is stored once.
const TOKEN_PART_CACHE_MAX_ENTRIES = 7_500;
const tokenPartCache = new Map<string, RetrievalTokenPart>();

/** Tokenizes one fragment (a record body or a ranking head) once; shared, never mutate it. */
export function tokenizePart(value: string): RetrievalTokenPart {
  const cached = tokenPartCache.get(value);
  if (cached) return cached;
  const base = baseTokens(value);
  // Repeated body words add the same expansions. Keep the full sequence for phrase pairs.
  const part: RetrievalTokenPart = { first: base[0], last: base.at(-1), expanded: expandedBaseTokens(base, new Set(base)) };
  tokenPartCache.set(value, part);
  if (tokenPartCache.size > TOKEN_PART_CACHE_MAX_ENTRIES) {
    const oldest = tokenPartCache.keys().next().value as string | undefined;
    if (oldest !== undefined) tokenPartCache.delete(oldest);
  }
  return part;
}

/** Equivalent token membership to tokens(`${head} ${content}`), as a fresh Set the caller owns.
 * A supplied contentPart must have been prepared from this content string.
 */
export function tokenSetsForParts(
  head: string,
  content: string,
  contentPart: RetrievalTokenPart = tokenizePart(content)
): Set<string> {
  // The inserted space fences Unicode lowercasing/NFC and word splitting. All intra-part
  // phrases are already expanded; only the last/first surviving base tokens can form a new pair.
  const headPart = tokenizePart(head);
  const result = new Set(contentPart.expanded);
  for (const token of headPart.expanded) result.add(token);
  if (headPart.last !== undefined && contentPart.first !== undefined) {
    for (const expansion of ownExpansions(stemmedPhraseExpansions, `${headPart.last} ${contentPart.first}`)) addRawToken(result, expansion);
  }
  return result;
}

export function tokens(value: string): string[] {
  const cached = tokenCache.get(value);
  if (cached) return cached;

  const result = expandedBaseTokens(baseTokens(value));
  const expanded = Array.from(result);
  tokenCache.set(value, expanded);
  if (tokenCache.size > TOKEN_CACHE_MAX_ENTRIES) {
    const first = tokenCache.keys().next().value as string | undefined;
    if (first) tokenCache.delete(first);
  }
  return expanded;
}

export function unique<T>(values: T[]): T[] {
  return Array.from(new Set(values));
}

export function ageDays(createdAt: string | undefined, now: Date): number {
  if (!createdAt) return 365;
  const parsed = Date.parse(createdAt);
  if (Number.isNaN(parsed)) return 365;
  return Math.max(0, (now.getTime() - parsed) / 86_400_000);
}

export function parseTimestamp(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}
