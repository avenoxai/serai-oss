import { isEnglishFunctionWord } from "../context/skill-hints.js";

const TOOL_SEARCH_NON_ASCII = /[^\u0000-\u007f]/;

/**
 * Canonical matching form for BOTH the free-form search query and a candidate's name/domain/
 * description. It is a natural-language normalizer, not an identifier sanitizer: its output is
 * only ever compared (`===`, `startsWith`, `includes`) and never persisted, minted into a slug,
 * or used as a tool name.
 *
 * The ASCII-only class it replaced shredded a non-ASCII query into short fragments that then
 * produced FALSE prefix matches — `canonicalToolSearchPhrase("iş")` was `"i"`, which made
 * `name.includes("_i")` fire on every tool with an `i`-initial segment (`github_issue_create`)
 * for +0.9. `\p{L}\p{N}\p{M}` keeps the word whole; NFC (skipped for ASCII) makes a composed and
 * a decomposed spelling of the same word compare equal. On ASCII input this is byte-identical to
 * the incumbent `[^a-z0-9]+`.
 */
export function canonicalToolSearchPhrase(value: string): string {
  const lowered = value.trim().toLowerCase();
  const normalized = TOOL_SEARCH_NON_ASCII.test(lowered) ? lowered.normalize("NFC") : lowered;
  // Segment filter, not a trim: dropping the empty leading/trailing segments reproduces the
  // incumbent `.replace(/^_+|_+$/g, "")` exactly (separator runs collapse to one `_`, so no empty
  // segment can occur in the middle), and it additionally drops a segment of bare combining marks
  // — the one thing `\p{M}` newly admits that is not a word. Every ASCII segment carries a letter
  // or a digit, so the filter is a no-op on ASCII input.
  return normalized
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, "_")
    .split("_")
    .filter((segment) => segment.length > 0 && /[\p{L}\p{N}]/u.test(segment))
    .join("_");
}

/**
 * Strip the host qualifier a client puts in front of a hub tool's name. Claude Code shows the hub's
 * tools as `mcp__<server>__<tool>`, and agents search and probe schemas by exactly that string
 * (observations 5e1b54b4, 5e6a3463). The qualifier names the client's connection, not the
 * capability, so matching runs on the rest. A name that merely starts with `mcp_` is untouched,
 * and a query that is nothing but a qualifier is left as typed.
 */
export function stripHostToolQualifier(query: string): string {
  const trimmed = query.trim();
  const stripped = trimmed.replace(/^mcp__.+?__(?=[^_])/iu, "");
  return stripped.length > 0 ? stripped : trimmed;
}

export type ToolRelevanceCandidate = {
  name: string;
  description?: string;
  domain?: string;
  namespace?: string;
  /** Hub tools: the MCP effect (`read` is opt-in; unknown tools are `mutate`). */
  effect?: "read" | "mutate";
  /** Catalog tools: the governed risk level. */
  riskLevel?: string;
};

/** Whether the candidate is declared read-only (hub `effect: read` or catalog `riskLevel: read`). */
export function isReadOnlyToolCandidate(candidate: ToolRelevanceCandidate): boolean {
  return candidate.effect === "read" || candidate.riskLevel === "read";
}

/**
 * Edit budget for the whole-name typo escape below. Deliberately proportional and small: two
 * edits over a >=12-character identifier is a mistyped name, one edit over a 6–11 character one
 * is a slip, and anything shorter has no budget at all (at five characters a budget of one turns
 * every sibling into a "match").
 */
function nameTypoBudget(phraseLength: number): number {
  if (phraseLength >= 12) return 2;
  if (phraseLength >= 6) return 1;
  return 0;
}

/**
 * Optimal-string-alignment distance: Levenshtein plus an adjacent transposition as ONE edit, so
 * `wroklog` and `lsit` are the single slip they look like. Only ever run on one aligned segment
 * pair, so the quadratic table is a few dozen cells.
 */
function transpositionEditDistance(left: string, right: string): number {
  const table: number[][] = Array.from({ length: left.length + 1 }, (_row, row) =>
    Array.from({ length: right.length + 1 }, (_column, column) => (row === 0 ? column : column === 0 ? row : 0))
  );
  for (let row = 1; row <= left.length; row += 1) {
    for (let column = 1; column <= right.length; column += 1) {
      const cost = left[row - 1] === right[column - 1] ? 0 : 1;
      let value = Math.min(table[row - 1]![column]! + 1, table[row]![column - 1]! + 1, table[row - 1]![column - 1]! + cost);
      if (row > 1 && column > 1 && left[row - 1] === right[column - 2] && left[row - 2] === right[column - 1]) {
        value = Math.min(value, table[row - 2]![column - 2]! + 1);
      }
      table[row]![column] = value;
    }
  }
  return table[left.length]![right.length]!;
}

/**
 * Shortest segment a typo may touch. Three-letter segments are verbs (`get`/`set`, `add`, `run`)
 * whose one-edit neighbours are different capabilities, not misspellings: under a whole-name
 * budget `hub_get_mode` reached `hub_set_mode` in one edit and the typo tier floated the mutation
 * ahead of the read the caller named.
 */
const MIN_TYPO_SEGMENT_LENGTH = 4;

/**
 * Whether `name` is `phrase` with a bounded typo in it. The whole-name budget still caps the total,
 * but the edits must sit INSIDE aligned segments: same segment count, every differing pair at
 * least {@link MIN_TYPO_SEGMENT_LENGTH} long, and each pair within one edit (two from eight
 * characters). So `hub_read_config` cannot reach `hub_load_config` by rewriting half a word. A
 * missing or extra separator is not treated as a typo.
 */
function isBoundedNameTypo(phrase: string, name: string, budget: number): boolean {
  if (budget <= 0) return false;
  if (phrase === name) return true;
  if (Math.abs(phrase.length - name.length) > budget) return false;
  const phraseSegments = phrase.split("_");
  const nameSegments = name.split("_");
  if (phraseSegments.length !== nameSegments.length) return false;
  let spent = 0;
  for (let index = 0; index < phraseSegments.length; index += 1) {
    const left = phraseSegments[index]!;
    const right = nameSegments[index]!;
    if (left === right) continue;
    const shorter = Math.min(left.length, right.length);
    if (shorter < MIN_TYPO_SEGMENT_LENGTH) return false;
    const distance = transpositionEditDistance(left, right);
    if (distance > (shorter >= 8 ? 2 : 1)) return false;
    spent += distance;
    if (spent > budget) return false;
  }
  return true;
}

/**
 * A query word is evidenced by a candidate when some evidence segment STARTS with it, so a
 * truncation or a stem still matches. The plural leg is the mirror image of that — `receipts`
 * against the segment `receipt` — and is bounded to words long enough that dropping the `s`
 * cannot manufacture a short accidental prefix (`as` -> `a`); a four-letter plural (`runs`)
 * matches only a segment that IS its singular.
 */
function hasWordEvidence(word: string, evidence: readonly string[]): boolean {
  if (evidence.some((segment) => segment.startsWith(word))) return true;
  if (word.length > 4 && word.endsWith("ies")) {
    // `memories` against the segment `memory`.
    const singular = `${word.slice(0, -3)}y`;
    if (evidence.some((segment) => segment.startsWith(singular))) return true;
  }
  if (word.length > 4 && word.endsWith("s")) {
    const singular = word.slice(0, -1);
    if (evidence.some((segment) => segment.startsWith(singular))) return true;
  }
  if (word.length === 4 && word.endsWith("s") && !word.endsWith("ss")) {
    // A short plural (`runs`, `logs`, `jobs`) against its singular as a WHOLE segment: equality,
    // not a prefix, so the `as` -> `a` accident the length bound exists for cannot return.
    const singular = word.slice(0, -1);
    if (evidence.some((segment) => segment === singular)) return true;
  }
  if (word.length > 3 && word.endsWith("y")) {
    // `memory` against the segment `memories` — the plural is not a prefix of the singular.
    const plural = `${word.slice(0, -1)}ies`;
    if (evidence.some((segment) => segment.startsWith(plural))) return true;
  }
  return false;
}

/**
 * Capability verbs, grouped by what they do to the resource. A query verb is evidenced by any
 * member of its group, so the user's word choice cannot veto the tool: with `add` as a literal
 * requirement, `add memory` returned an empty page on an inventory whose recording tool is
 * `hub_record_memory`.
 *
 * Expansion must NEVER escalate risk (round-3 re-review R2-1, R2-4):
 *  - every read verb is ONE family. Split across three groups, `read memories` could not reach
 *    `hub_list_memories` and landed on the mutate-effect `hub_get_memory_provider`. No read verb
 *    reaches a mutating verb;
 *  - removal is DIRECTIONAL. `delete`/`remove` may be served by the reversible `archive`/`disable`
 *    (this hub's removal for documents and members, and the safer offer), but `archive`/`disable`
 *    never reach `delete`/`remove`: on a connector catalog `archive repository` offered
 *    `github.delete_repository` as its only hit;
 *  - `start`/`launch` stay apart from `run`/`execute`: starting ONE workflow must not reach
 *    `hub_run_due_workflow_schedules`, which runs every due schedule.
 */
const READ_VERBS = ["check", "fetch", "find", "get", "inspect", "list", "look", "lookup", "read", "retrieve", "search", "see", "show", "view"];
const REVERSIBLE_REMOVAL_VERBS = ["archive", "disable"];
const CAPABILITY_VERB_GROUPS: readonly (readonly string[])[] = [
  READ_VERBS,
  ["add", "append", "create", "insert", "make", "record", "save", "store", "write"],
  ["change", "modify", "set", "switch", "update"],
  ["clear", "reset"],
  ["call", "execute", "invoke", "run"],
  ["launch", "start"],
  REVERSIBLE_REMOVAL_VERBS,
  ["delete", "remove"]
];
/** One-way reach: a destructive removal verb may be served by a reversible one, never the reverse. */
const DIRECTIONAL_REACH: ReadonlyMap<string, readonly string[]> = new Map([
  ["delete", REVERSIBLE_REMOVAL_VERBS],
  ["remove", REVERSIBLE_REMOVAL_VERBS]
]);
const READ_VERB_SET = new Set(READ_VERBS);
/**
 * Closeness INSIDE the read family, used only for ordering: `find memory` should prefer a search
 * tool over a list tool, `get memory` a retrieval over a search. Every read verb still admits
 * every read-family tool.
 */
const READ_SUBFAMILIES: readonly (readonly string[])[] = [
  ["find", "look", "lookup", "search"],
  ["check", "fetch", "get", "inspect", "read", "retrieve", "see", "show", "view"],
  ["list", "show"]
];

const VERB_SYNONYMS: ReadonlyMap<string, readonly string[]> = (() => {
  const synonyms = new Map<string, Set<string>>();
  for (const group of CAPABILITY_VERB_GROUPS) {
    for (const verb of group) {
      const members = synonyms.get(verb) ?? new Set<string>();
      for (const member of group) members.add(member);
      for (const reached of DIRECTIONAL_REACH.get(verb) ?? []) members.add(reached);
      synonyms.set(verb, members);
    }
  }
  return new Map([...synonyms].map(([verb, members]) => [verb, [...members]]));
})();

/** Whether a query word is a read verb. */
export function isReadVerb(word: string): boolean {
  return READ_VERB_SET.has(word);
}

/**
 * A verb segment in its own inflections only — `save`, `saves`, `saved`, `saving`, `runs`,
 * `running` — never as a PREFIX of an unrelated word, which the noun rule above allows: `add`
 * must not be evidenced by `address`, nor `set` by `settings`.
 */
function isVerbInflection(verb: string, segment: string): boolean {
  if (segment === verb) return true;
  if (!segment.startsWith(verb)) return verb.endsWith("e") && segment === `${verb.slice(0, -1)}ing`;
  const suffix = segment.slice(verb.length);
  if (["s", "es", "d", "ed", "ing"].includes(suffix)) return true;
  const last = verb.at(-1);
  return suffix === `${last}ing` || suffix === `${last}ed`;
}

function hasCapabilityEvidence(word: string, evidence: readonly string[]): boolean {
  const synonyms = VERB_SYNONYMS.get(word);
  if (!synonyms) return hasWordEvidence(word, evidence);
  return synonyms.some((verb) => evidence.some((segment) => isVerbInflection(verb, segment)));
}

/**
 * NAME evidence for one query word. A read verb is also satisfied by a tool that is declared
 * read-only: the verb states read intent, and a read-only tool meets it whatever its name says
 * (`health check` -> hub_health). The reverse never holds. A tool DECLARED mutating (hub
 * `effect: mutate`, catalog `riskLevel` write/external/destructive) meets a read verb only with
 * that literal verb in its name — `get skill` still reaches hub_skill_get — never through the
 * read family: `read memories` expanding to `get` landed on the mutate-effect
 * hub_get_memory_provider. An undeclared tool keeps the family, as before.
 */
function hasNameEvidence(word: string, nameSegments: readonly string[], candidate: ToolRelevanceCandidate): boolean {
  if (!READ_VERB_SET.has(word)) return hasCapabilityEvidence(word, nameSegments);
  if (isReadOnlyToolCandidate(candidate)) return true;
  if (!isDeclaredMutatingToolCandidate(candidate)) return hasCapabilityEvidence(word, nameSegments);
  return nameSegments.some((segment) => isVerbInflection(word, segment));
}

/** Declares a mutation: hub `effect: mutate`, or a catalog `riskLevel` other than read. */
function isDeclaredMutatingToolCandidate(candidate: ToolRelevanceCandidate): boolean {
  return candidate.effect === "mutate" || (candidate.riskLevel !== undefined && candidate.riskLevel !== "read");
}

/**
 * How many of the query's content words must be evidenced. Not `every`: a natural-language query
 * carries words that describe the ASK rather than the capability ("risky", "today", "available"),
 * and requiring all of them returned an EMPTY page for the tool the query literally named.
 *
 * One and two word queries still require all of them, which is what keeps `delete project` from
 * degrading into `hub_delete_memory` and `git.worktree` from resolving to `git.fetch` — the
 * halving only starts where there is a genuine majority to measure. The gate is a filter, not a
 * ranking: the scorer below still orders what survives, so the exact-capability tool leads.
 *
 * An IDENTIFIER-shaped query (no whitespace: `hub_delete_project`, `git.worktree_add`) never gets
 * the majority. Every segment of a name is load-bearing — nobody types a tool name with filler in
 * it — so dropping one turns a named capability into "anything sharing the rest of the name".
 * Typos in an identifier are the typo leg's job, not the evidence count's.
 */
function requiredEvidenceCount(wordCount: number, identifierShaped: boolean): number {
  if (identifierShaped || wordCount <= 2) return wordCount;
  return Math.max(2, Math.ceil(wordCount / 2));
}

/**
 * Words that carry no discriminating evidence in THIS catalog. `hub` is the namespace segment of
 * every registered hub tool, so counting it let one real word plus `hub` clear the majority bar:
 * `hub delete project` offered `hub_apply_checkpoint_rollback`. `serai` and `mcp` name the product
 * and the transport, never a capability, and as required words of an identifier they made
 * `serai.hub_find_tools` match nothing. A query that is only one of them still reaches its tools
 * through the name-prefix leg, which never consults this list.
 */
const NON_DISCRIMINATING_WORDS = new Set(["hub", "mcp", "serai"]);

/**
 * The skill-hint function-word list was tuned for prose and carries open-class verbs (`add`,
 * `get`, `run`, `set`, `make`). Every word with a capability-verb group stays a content word here;
 * the skill-hint list itself is untouched.
 */
function isEvidenceWord(word: string): boolean {
  if (NON_DISCRIMINATING_WORDS.has(word) || ASK_WORDS.has(word)) return false;
  return VERB_SYNONYMS.has(word) || !isEnglishFunctionWord(word);
}

/**
 * Words that phrase the ASK, not the capability, and that the function-word list does not carry:
 * at two content words every word is required, so `what tools are available` and `what mode am i
 * in` returned empty pages on an inventory with hub_list_tools and hub_get_active_mode.
 */
const ASK_WORDS = new Set(["am", "available", "currently", "exist", "exists", "please", "there"]);

/**
 * A one-keystroke slip between two words: an adjacent transposition (`lsit`/`list`,
 * `wroklog`/`worklog`) from four letters, or one inserted/dropped letter (`serch`/`search`,
 * `aproval`/`approval`) from five. Never a substitution: substituting one letter turns one real
 * word into another (`clean`/`clear`, `get`/`set`), which is a different capability, not a slip.
 */
function isKeystrokeSlip(left: string, right: string): boolean {
  if (left === right) return false;
  const shorter = Math.min(left.length, right.length);
  if (left.length === right.length) {
    if (shorter < MIN_TYPO_SEGMENT_LENGTH || transpositionEditDistance(left, right) !== 1) return false;
    return [...left].sort().join("") === [...right].sort().join("");
  }
  return Math.abs(left.length - right.length) === 1 && shorter >= 5 && transpositionEditDistance(left, right) === 1;
}

/**
 * A query word that is a keystroke slip of exactly ONE capability verb is read as that verb
 * (`serach memory` -> search, `lsit members` -> list). Never a three-letter verb (`gte` is not
 * safely `get` rather than `set`), never a word that is already a verb's own inflection
 * (`records` stays the noun), and never an ambiguous slip.
 */
function correctVerbSlip(word: string): string {
  if (VERB_SYNONYMS.has(word) || word.length < MIN_TYPO_SEGMENT_LENGTH) return word;
  const verbs = [...VERB_SYNONYMS.keys()];
  if (verbs.some((verb) => isVerbInflection(verb, word))) return word;
  const slips = verbs.filter((verb) => verb.length >= MIN_TYPO_SEGMENT_LENGTH && isKeystrokeSlip(word, verb));
  return slips.length === 1 ? slips[0]! : word;
}

/**
 * The words a query is judged on: content words (a query of nothing but function words keeps
 * them, so it still has something to require), each verb slip read as its verb.
 */
function queryEvidenceWords(phrase: string): string[] {
  const segments = [...new Set(phrase.split("_"))];
  const contentWords = segments.filter(isEvidenceWord);
  return [...new Set((contentWords.length > 0 ? contentWords : segments).map(correctVerbSlip))];
}

/**
 * Whether the NAME carries a query word: {@link hasNameEvidence}, or, for a noun, a name segment
 * that is a keystroke slip of it (`wroklog` -> hub_append_worklog).
 */
function nameCarries(word: string, nameSegments: readonly string[], candidate: ToolRelevanceCandidate): boolean {
  if (hasNameEvidence(word, nameSegments, candidate)) return true;
  return !VERB_SYNONYMS.has(word) && nameSegments.some((segment) => isKeystrokeSlip(word, segment));
}

/**
 * What the query asks to do: `read` when it carries a read verb, `act` when it carries another
 * capability verb or an action verb (a fixed connector list plus the verbs the inventory's own
 * mutating names use; round-3 audit R3-4: `invite a new member` was ordered read-first and led
 * with hub_list_members), `none` for a bare noun or name. Discovery orders read-only tools first for
 * `read` and `none` — a bare `checkpoints` must not lead with applying a rollback.
 */
export function toolQueryIntent(
  query: string,
  inventoryVerbs: ReadonlySet<string> = new Set(),
  nounUses: ReadonlySet<string> = new Set()
): "read" | "act" | "none" {
  const phrase = canonicalToolSearchPhrase(query);
  const words = phrase ? queryEvidenceWords(phrase) : [];
  if (words.some((word) => READ_VERB_SET.has(word))) return "read";
  const acts = (word: string) => VERB_SYNONYMS.has(word) || ACTION_VERBS.has(word) || inventoryVerbs.has(word);
  if (words.some((word) => acts(word) && !nounUses.has(word))) return "act";
  return "none";
}

/**
 * Capability verbs an inventory also uses as NOUNS: after a leading verb in some name, as `run` in
 * hub_list_run_events. The empty-page disclosure reads such a word as the noun (`run history` is
 * about runs), so its retry hints put reads first; ranked hits never do, because `run schedule now`
 * is still an action.
 */
export function inventoryNounUses(candidates: readonly ToolRelevanceCandidate[]): Set<string> {
  const uses = new Set<string>();
  for (const candidate of candidates) {
    const [leading, ...rest] = canonicalToolSearchPhrase(candidate.name).split("_").filter((segment) => isEvidenceWord(segment));
    if (leading && VERB_SYNONYMS.has(leading)) for (const segment of rest) if (VERB_SYNONYMS.has(segment)) uses.add(segment);
  }
  return uses;
}

/**
 * Action verbs that no capability group carries, so they never widen RELEVANCE, but an ask that
 * uses one is an action ask for ORDERING. The connector phrasing an inventory cannot supply
 * belongs here: `open pull request` is served by github.create_pull_request, `trash email
 * message` by gmail.move_to_trash, `post message to slack` by slack.send_message. Verbs the
 * inventory's own mutating names use are derived instead ({@link inventoryActionVerbs}).
 */
const ACTION_VERBS = new Set([
  "acknowledge", "activate", "apply", "approve", "assign", "bind", "cancel", "claim", "close", "complete",
  "compile", "confirm", "deactivate", "decrypt", "deny", "dismiss", "emit", "enable", "encrypt", "forward",
  "grant", "import", "ingest", "install", "invite", "link", "merge", "move", "open", "pause", "post",
  "promote", "publish", "refund", "register", "reject", "rename", "reply", "resolve", "restore", "resume",
  "revoke", "send", "share", "submit", "sync", "trash", "unbind", "uninstall", "unlink", "upload"
]);

/**
 * The verbs an inventory's MUTATING tool names actually use, so the action-verb list cannot go
 * stale as tools are added: the leading segment of each declared-mutating name (after its
 * namespace), unless that word also leads a read-only name (`scratchpad`, `skill`, `coach` are
 * nouns there) or appears anywhere after a leading segment (`agent`, `session` are nouns in other
 * names). Read verbs never count.
 */
export function inventoryActionVerbs(candidates: readonly ToolRelevanceCandidate[]): Set<string> {
  const leadingMutating = new Set<string>();
  const nonVerbs = new Set<string>(READ_VERBS);
  for (const candidate of candidates) {
    const namespace = canonicalToolSearchPhrase(candidate.namespace ?? "");
    const segments = canonicalToolSearchPhrase(candidate.name).split("_")
      .filter((segment) => segment.length > 0 && !NON_DISCRIMINATING_WORDS.has(segment) && segment !== namespace);
    const [leading, ...rest] = segments;
    if (!leading) continue;
    for (const segment of rest) nonVerbs.add(segment);
    if (isReadOnlyToolCandidate(candidate)) nonVerbs.add(leading);
    else if (isDeclaredMutatingToolCandidate(candidate)) leadingMutating.add(leading);
  }
  return new Set([...leadingMutating].filter((verb) => !nonVerbs.has(verb)));
}

/**
 * Risk rank of a candidate for ordering: read-only 0, write/mutate or undeclared 1, external 2,
 * destructive 3. Uses only the declared hub `effect` and catalog `riskLevel`.
 */
export function toolRiskRank(candidate: ToolRelevanceCandidate): number {
  if (isReadOnlyToolCandidate(candidate)) return 0;
  if (candidate.riskLevel === "external") return 2;
  if (candidate.riskLevel === "destructive") return 3;
  return 1;
}

/**
 * How much of one NAME segment the query leaves unexplained, for ordering. 0: a query word is the
 * segment, or the query verb in one of its own inflections, or a read verb of the same read
 * sub-family, or, for a bare-noun query, any read verb (a bare noun asks to see the thing, so
 * `memory provider` names hub_get_memory_provider exactly). 0.5: a looser account — a
 * plural/prefix variant of a noun, a same-group verb synonym. 0.75: a read verb from a different
 * read sub-family (`get` against `list`). 1: nothing in the query accounts for it.
 */
function segmentUnexplained(segment: string, words: readonly string[], verbless: boolean): number {
  let best = 1;
  for (const word of words) {
    if (segment === word) return 0;
    const synonyms = VERB_SYNONYMS.get(word);
    if (!synonyms) {
      if (hasWordEvidence(word, [segment]) || isKeystrokeSlip(word, segment)) best = Math.min(best, 0.5);
      continue;
    }
    if (isVerbInflection(word, segment)) return 0;
    const matched = synonyms.filter((verb) => isVerbInflection(verb, segment));
    if (matched.length === 0) continue;
    if (!READ_VERB_SET.has(word)) {
      best = Math.min(best, 0.5);
      continue;
    }
    const sameSubfamily = READ_SUBFAMILIES.some((family) =>
      family.includes(word) && matched.some((verb) => family.includes(verb))
    );
    if (sameSubfamily) return 0;
    best = Math.min(best, 0.75);
  }
  if (verbless && READ_VERBS.some((verb) => isVerbInflection(verb, segment))) return 0;
  return best;
}

/** What the relevance gate learned about one candidate. */
export type ToolRelevanceProfile = {
  /** Clears the gate by name phrase, bounded typo, or word evidence. */
  relevant: boolean;
  /** The canonical name is the query with a bounded, in-segment typo. */
  nameTypo: boolean;
  /** Cleared the gate on content-word evidence (not merely the name-phrase or typo legs). */
  wordEvidence: boolean;
  /** Every content word is evidenced in the candidate's NAME, not just its description. */
  nameComplete: boolean;
  /**
   * Ordering only: how far the NAME is from the query, in both directions — name segments no query
   * word accounts for (see segmentUnexplained), plus query words the name does not carry (a read
   * verb met only by the tool's read-only declaration counts half). Lower is closer.
   */
  coverageGap: number;
  /**
   * Ordering only: query words the candidate carries NOWHERE — not in its name, not as a whole
   * word in its description. A tool that answers every word the caller typed beats a closer name
   * that ignores one: `mem0 search memories` names the provider, and only
   * hub_search_external_memory's description does.
   */
  unmatchedWords: number;
};

const IRRELEVANT: ToolRelevanceProfile = { relevant: false, nameTypo: false, wordEvidence: false, nameComplete: false, coverageGap: 0, unmatchedWords: 0 };

/**
 * Relevance is separate from scoring: a shared provider word or an infix ("gen" in
 * "agent") is not evidence for the requested capability. Exact/segment-prefix names
 * survive, as does a bounded whole-name typo; otherwise enough of the query's content words
 * must occur at a word boundary (a verb through its capability group). A lexical match is still
 * not an exact tool name, nor proof of runtime readiness.
 *
 * Returns a profiler so the query is canonicalized, split and stop-filtered ONCE per search
 * instead of once per candidate — the catalog can exceed a thousand entries.
 */
export function toolRelevanceProfiler(
  query: string,
  inventoryVerbs: ReadonlySet<string> = new Set()
): (candidate: ToolRelevanceCandidate) => ToolRelevanceProfile {
  const phrase = canonicalToolSearchPhrase(query);
  if (!phrase) return () => IRRELEVANT;
  const segmentPhrase = `_${phrase}`;
  const typoBudget = nameTypoBudget(phrase.length);
  // Unlike the score tokenizer, do not drop DOMAIN words such as skill/project: "delete project"
  // must not degrade into a search for any delete operation. Closed-class English function words
  // are another matter — an article is never evidence of a capability, and requiring one filtered
  // out every correct hit for an ordinary phrasing. A query that is nothing but function words
  // keeps them, so it still has something to require rather than matching everything.
  const words = queryEvidenceWords(phrase);
  const required = requiredEvidenceCount(words.length, !/\s/u.test(query.trim()));
  // The head noun(s): content words that are not capability verbs. Description prose may
  // corroborate a match but can never carry the noun on its own — `find memory` returned
  // hub_find_receipt, a receipt lookup whose description says "working memory", with an
  // invocation route. At least one noun must be in the NAME. A query with no noun (`search`)
  // anchors on its verb, which already counts only from the name.
  const nouns = new Set(words.filter((word) => !VERB_SYNONYMS.has(word)));
  // A bare-noun ask: no capability verb and no action verb. `open pull request` is not bare, so
  // a `list` in a name is not "the read it implies".
  const verbless = nouns.size === words.length && !words.some((word) => ACTION_VERBS.has(word) || inventoryVerbs.has(word));

  return (candidate) => {
    const name = canonicalToolSearchPhrase(candidate.name);
    const nameSegments = name.split("_").filter(Boolean);
    const evidence = [candidate.name, candidate.domain, candidate.namespace, candidate.description]
      .flatMap((value) => canonicalToolSearchPhrase(value ?? "").split("_").filter(Boolean));
    let matched = 0;
    let inName = 0;
    let anchored = nouns.size === 0;
    // A name with no noun at all — its namespace and one verb, like hub_call — keeps its object in
    // the description, so a WHOLE-word description noun anchors it. Otherwise `call tool` could
    // never reach hub_call (round-3 audit R3-2). A name that has a noun of its own still needs a
    // query noun in the name: `find memory` must not reach hub_find_receipt.
    let objectNouns = 0;
    const nounless = nameSegments.every((segment) =>
      !isEvidenceWord(segment) || VERB_SYNONYMS.has(segment) || ACTION_VERBS.has(segment) || inventoryVerbs.has(segment));
    for (const word of words) {
      if (nameCarries(word, nameSegments, candidate)) {
        inName += 1;
        matched += 1;
        if (nouns.has(word)) anchored = true;
      } else if (!VERB_SYNONYMS.has(word) && hasCapabilityEvidence(word, evidence)) {
        // A capability VERB counts only from the name. Descriptions are prose full of other
        // actions: "Create a project ... archived projects" must not make hub_create_project
        // evidence for `delete a project`, nor "Read the active mode" make hub_set_mode a `get`.
        matched += 1;
        if (nounless && nouns.has(word) && hasWholeWordEvidence(word, evidence)) {
          anchored = true;
          objectNouns += 1;
        }
      }
    }
    const wordEvidence = matched >= required && anchored && inName > 0;
    const nameTypo = isBoundedNameTypo(phrase, name, typoBudget);
    const namePhrase = name === phrase || name.startsWith(phrase) || name.includes(segmentPhrase);
    // The namespace (`github` in github.create_pull_request) and function words (`to` in
    // gmail.move_to_trash) name no capability, so they are never "unexplained".
    const namespace = canonicalToolSearchPhrase(candidate.namespace ?? "");
    const nameGap = nameSegments
      .filter((segment, index) => isEvidenceWord(segment) && !(index === 0 && segment === namespace))
      .reduce((sum, segment) => sum + segmentUnexplained(segment, words, verbless), 0);
    // A query word the name does not carry costs 1, or 0.5 when the name meets it more loosely (a
    // read verb met by a read-only declaration, a keystroke slip) or, for a noun, when the
    // description corroborates it: `trash email message` is closer to gmail.move_to_trash ("Move an
    // email message to trash.") than to gmail.get_message.
    let unmatchedWords = 0;
    const queryGap = words.reduce((sum, word) => {
      if (hasCapabilityEvidence(word, nameSegments)) return sum;
      if (nameCarries(word, nameSegments, candidate)) return sum + 0.5;
      if (!VERB_SYNONYMS.has(word) && hasWholeWordEvidence(word, evidence)) return sum + 0.5;
      unmatchedWords += 1;
      return sum + 1;
    }, 0);
    return {
      relevant: namePhrase || nameTypo || wordEvidence,
      nameTypo,
      wordEvidence,
      // A noun-less name's description noun is its object, so it completes the name too.
      nameComplete: inName + objectNouns === words.length,
      coverageGap: nameGap + queryGap,
      unmatchedWords
    };
  };
}

/** How much of the query a near miss's NAME carries. */
export type ToolNearMissEvidence = {
  /** Content words evidenced in the candidate's name (a verb through its group). */
  nameWords: number;
  /** Content words evidenced anywhere (name, domain, namespace, description). */
  words: number;
  /**
   * `name` when the name carries a query noun (or the query's name phrase); `description` when
   * only the domain, namespace or description carries a query noun as a whole word. A caller
   * discloses description-anchored names only when no candidate is name-anchored.
   */
  anchor: "name" | "description";
};

/** A whole-word match: the segment IS the word, its singular, or its plural. Never a prefix. */
function hasWholeWordEvidence(word: string, evidence: readonly string[]): boolean {
  const forms = new Set([word]);
  if (word.length > 3 && word.endsWith("ies")) forms.add(`${word.slice(0, -3)}y`);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) forms.add(word.slice(0, -1));
  if (word.length > 2 && word.endsWith("y")) forms.add(`${word.slice(0, -1)}ies`);
  forms.add(`${word}s`);
  return evidence.some((segment) => forms.has(segment));
}

/**
 * The near-miss floor for the empty-page disclosure: the name-phrase leg, or at least ONE content
 * word evidenced in the candidate's NAME — a noun when the query has one. A description mention is
 * a weaker, `description`-anchored near miss: a query noun as a WHOLE word (never a prefix, so
 * `gen` cannot reach "generate"), disclosed only when no candidate is name-anchored — the raw
 * scorer's description containment favoured long prose, so `what tools are available` named
 * hub_install_extension ahead of hub_list_tools. Returns undefined for a candidate that is not a
 * near miss, otherwise the evidence the disclosure ranks by.
 */
export function toolNearMissProfiler(query: string): (candidate: ToolRelevanceCandidate) => ToolNearMissEvidence | undefined {
  const phrase = canonicalToolSearchPhrase(query);
  if (!phrase) return () => undefined;
  const words = queryEvidenceWords(phrase);
  // Anchored like the gate: a near miss shares the query's NOUN in its name, not just a verb
  // through its group — `hub_delete_project` must not hint at hub_disable_extension_install.
  const nouns = new Set(words.filter((word) => !VERB_SYNONYMS.has(word)));
  return (candidate) => {
    const name = canonicalToolSearchPhrase(candidate.name);
    const nameSegments = name.split("_").filter(Boolean);
    const evidence = [candidate.name, candidate.domain, candidate.namespace, candidate.description]
      .flatMap((value) => canonicalToolSearchPhrase(value ?? "").split("_").filter(Boolean));
    let nameWords = 0;
    let anywhere = 0;
    let anchored = nouns.size === 0;
    // A query verb the NAME uses as a noun — after the name's leading VERB, as `run` in
    // hub_list_run_events — anchors a near miss too: `run history` is about runs, and its only near
    // miss was hub_get_document_history. A verb that leads the name, or follows a leading noun
    // (`list` in hub_scratchpad_list), is still only a verb, so `web search` does not hint at
    // hub_search_memories nor `list projects` at hub_scratchpad_list.
    const [leading, ...rest] = nameSegments.filter((segment) => isEvidenceWord(segment));
    const trailing = leading && VERB_SYNONYMS.has(leading) ? rest : [];
    for (const word of words) {
      if (nameCarries(word, nameSegments, candidate)) {
        nameWords += 1;
        anywhere += 1;
        if (nouns.has(word) || trailing.includes(word)) anchored = true;
      } else if (!VERB_SYNONYMS.has(word) && hasCapabilityEvidence(word, evidence)) {
        anywhere += 1;
      }
    }
    const namePhrase = name === phrase || name.startsWith(phrase) || name.includes(`_${phrase}`);
    if (namePhrase) return { nameWords: words.length, words: words.length, anchor: "name" };
    if (nameWords > 0 && anchored) return { nameWords, words: anywhere, anchor: "name" };
    // No query noun in this NAME. A noun that the description (or domain/namespace) carries as a
    // whole word still makes the tool worth naming when nothing is name-anchored: `vault` answered
    // "nothing is close" while hub_register_context_source says "Register a vault…".
    const described = [...nouns].filter((noun) => hasWholeWordEvidence(noun, evidence)).length;
    return described > 0 ? { nameWords: 0, words: described, anchor: "description" } : undefined;
  };
}
