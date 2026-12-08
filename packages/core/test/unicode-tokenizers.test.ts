import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { buildContextBundle } from "../src/context.js";
import {
  evaluateSkillHintRoleFit,
  normalizeSkillHintScorerTokens,
  normalizeSkillHintTokens,
  selectSkillHintCandidatesDetailed
} from "../src/context/skill-hints.js";
import { rankChunks } from "../src/documents/internal.js";
import { createDemoDataset } from "../src/fixtures.js";
import { compact, tokens as retrievalTokens } from "../src/retrieval/internal.js";
import { buildStoredSessionIntent, normalizeSessionIntent } from "../src/session-intent.js";
import { rankToolCandidates, type ToolSearchCandidate } from "../src/tools/tool-search.js";
import type { DocumentChunk, HubDataset, SkillCandidate } from "../src/types.js";

/**
 * jevfix-0919 L5. Five ranking tokenizers on the context-selection paths split natural-language
 * text on an ASCII-only character class, so a Turkish query fell apart before ranking: "kararı"
 * and "dokümanda" lost their final letter, and "çalışma" shattered into "al"/"ma" -- both below
 * every minimum token length in the stack, so the word vanished entirely.
 *
 * The fix swaps `[^a-z0-9...]` for `[^\p{L}\p{N}\p{M}...]` with the `u` flag at the natural-language
 * sites (and only those: slug/id/namespace/path builders elsewhere in `packages/core/src` stay
 * ASCII-only, where ASCII-only is the security-relevant behaviour), plus an NFC pass so a composed
 * and a decomposed spelling of the same word compare equal.
 *
 * TEST DESIGN. Every assertion here goes through a PUBLIC caller of the changed site -- never
 * through a regex the test declares itself, and never against a value the test recomputes with the
 * same normalizer the source uses. ASCII identity is pinned two ways: a verbatim copy of the
 * incumbent implementation where the function is small enough to reimplement faithfully
 * (`rankChunks`, `compact`), and frozen digests captured from a run against the ORIGINAL
 * `origin/main` tokenizers everywhere else. Each of the three load-bearing pieces -- `\p{M}`,
 * `\p{L}` beyond `a-z`, and NFC -- has at least one assertion per site that turns red when that
 * piece alone is removed from the source (see the `\p{M}` / `\p{L}` / NFC named tests).
 */

/** English prose, paths, identifiers, versions, punctuation runs, boundaries, a very long token. */
const ASCII_CORPUS: readonly string[] = [
  "",
  " ",
  "   \t\n  ",
  "a",
  "ab",
  "deploy the hub to production",
  "Who approved the last deploy?",
  "which document holds the deploy decision",
  "packages/core/src/foo.ts",
  "packages/core/test/skill-hints.test.ts",
  "apps/web/app/api/agents/enroll/route.ts",
  "docs/ARCHITECTURE.md#request-path",
  "supabase/migrations/20260702000200_documents.sql",
  "hub_append_worklog",
  "hub.invoke_tool",
  "github.push_branch",
  "serai-skill-forge",
  "bench-l2",
  "hub_candidate",
  "v1.2.3",
  "v10.0.0-rc.1",
  "2026-09-19T00:00:00.000Z",
  "ws_demo",
  "proj_serai",
  "agent_codex",
  "MixedCase Words With CAPS",
  "ALLCAPS",
  "camelCaseIdentifier",
  "snake_case_identifier",
  "kebab-case-identifier",
  "dotted.name.parts",
  "a.b-c_d/e",
  "!!!",
  "???,,,;;;",
  "--- *** ===",
  "(parenthesised) [bracketed] {braced}",
  "trailing punctuation...",
  "  leading and trailing spaces  ",
  "tabs\tand\nnewlines\r\nmixed",
  "1234567890",
  "3.14159",
  "100% of 50/50",
  "someone@example.test",
  "https://app.serai.run/agents?tab=live#top",
  "a".repeat(512),
  `${"z".repeat(200)}.${"y".repeat(200)}`,
  "run the bench-run corpus and report the composite",
  "fix(core): never replay failed path-lock callbacks",
  "SELECT * FROM receipts WHERE risk_level = 'write'"
];

/**
 * Typographic punctuation is non-ASCII but is neither `\p{L}`, `\p{N}` nor `\p{M}`, so every one
 * of these characters must keep splitting exactly as it did -- and NFC must leave them alone
 * (NFKC would not: it folds NBSP to a space and TM to "TM", which is why the code uses NFC).
 */
const TYPOGRAPHIC_CORPUS: readonly string[] = [
  "em\u2014dash between words",
  "en\u2013dash between words",
  "\u201ccurly quoted phrase\u201d",
  "\u2018single curly quotes\u2019",
  "ellipsis\u2026 then more",
  "non\u00a0breaking\u00a0space",
  "bullet \u2022 separated \u2022 items",
  "trademark\u2122 and copyright\u00a9 marks",
  "math \u2212 minus and \u00d7 times",
  "arrow \u2192 pointing right"
];

const IDENTITY_CORPUS: readonly string[] = [...ASCII_CORPUS, ...TYPOGRAPHIC_CORPUS];

/**
 * The corpus entries that are non-empty after `trim()` but whose canonical query form is the empty
 * string. `rankToolCandidates` treats these as "no usable query" since 2026-09-20; before that
 * `name.startsWith("")` was vacuously true and handed every candidate the +0.9 name-prefix weight.
 * Excluded from the frozen tool-search digest and pinned explicitly instead.
 */
const EMPTY_CANONICAL_QUERIES: readonly string[] = ["!!!", "???,,,;;;", "--- *** ==="];
const TOOL_SEARCH_IDENTITY_CORPUS: readonly string[] =
  IDENTITY_CORPUS.filter((query) => !EMPTY_CANONICAL_QUERIES.includes(query));

/** Composed / decomposed spellings used by the NFC assertions. */
const COMPOSED_CALISMA = "\u00e7al\u0131\u015fma";
const DECOMPOSED_CALISMA = "c\u0327al\u0131s\u0327ma";
/** `"İ".toLowerCase()` is `i` + U+0307 -- the combining mark `\p{M}` exists to keep attached. */
const LOWERED_ISTANBUL = "\u0069\u0307stanbul";

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// --- fixtures --------------------------------------------------------------------------------

const CHUNK_BASE: Omit<DocumentChunk, "id" | "chunkIndex" | "content" | "scopePath" | "semanticPath"> = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  scope: "project",
  documentId: "doc_l5",
  revisionId: "rev_l5",
  contentHash: "hash_l5",
  tokenCount: 0,
  tokenizerName: "test",
  tokenizerLibrary: "test",
  tokenizerLibraryVersion: "0",
  chunkerVersion: "0",
  embeddingModel: "none",
  embeddingDimensions: 0,
  createdAt: "2026-09-19T00:00:00.000Z"
};

function chunk(id: string, chunkIndex: number, content: string, scopePath = "docs", semanticPath = "docs/test"): DocumentChunk {
  return { ...CHUNK_BASE, id, chunkIndex, content, scopePath, semanticPath };
}

const ASCII_CHUNKS: DocumentChunk[] = [
  chunk("chunk_deploy", 0, "The deploy decision lives in docs/DEPLOY.md and names scripts/deploy.sh v1.2.3.", "docs/deploy", "docs/deploy/runbook"),
  chunk("chunk_policy", 1, "Approval policy: risky tool calls need receipts first.", "docs/policy", "docs/policy/approvals"),
  chunk("chunk_paths", 2, "See packages/core/src/foo.ts and apps/web/app/api/agents/enroll/route.ts.", "code", "code/paths"),
  chunk("chunk_empty", 3, "   ", "docs/blank", "docs/blank/none")
];

const TOOL_CANDIDATES: ToolSearchCandidate[] = [
  {
    name: "hub_append_worklog",
    kind: "hub",
    domain: "worklog",
    description: "Çalışma günlüğü kaydı ekler."
  },
  {
    name: "github_create_issue",
    kind: "catalog",
    namespace: "github",
    description: "Create a GitHub issue."
  },
  {
    name: "hub_search_documents",
    kind: "hub",
    domain: "documents",
    description: "Search hub documents."
  }
];

/**
 * Role-fit fixture pinned field by field: `evaluateSkillHintRoleFit` reads `name`, `description`,
 * `triggerReason`, `draftManifest` and `metadata`, so none of them may drift in from the demo
 * dataset or the frozen digest below would rot for an unrelated reason.
 */
function roleSkill(name: string, overrides: Partial<SkillCandidate> = {}): SkillCandidate {
  return {
    ...createDemoDataset().skills[0]!,
    name,
    description: "fixture skill description",
    triggerReason: "fixture trigger reason",
    draftManifest: undefined,
    metadata: {},
    ...overrides
  };
}

function roleProbe(name: string, task: string): unknown[] {
  const evaluation = evaluateSkillHintRoleFit(roleSkill(name), task);
  return [evaluation.explicitRequest, evaluation.fit, evaluation.skillRole, evaluation.taskRole];
}

function toolProbe(query: string): unknown[] {
  return rankToolCandidates(TOOL_CANDIDATES, query).map((hit) => [hit.name, hit.score, hit.basis]);
}

function intentProbe(value: string): unknown {
  const intent = normalizeSessionIntent({ value, source: "argument" });
  return [intent.active, intent.tokens, intent.hash ?? null, intent.tokensPreview];
}

// --- ASCII identity --------------------------------------------------------------------------

/** The incumbent `rankChunks`, verbatim (`git show origin/main:packages/core/src/documents/internal.ts`). */
function legacyRankChunks(chunks: DocumentChunk[], query: string): Array<{ chunk: DocumentChunk; score: number }> {
  const queryTokens = query.toLowerCase().split(/[^a-z0-9._-]+/).filter((token) => token.length >= 2);
  if (!queryTokens.length) {
    return chunks.map((item, index) => ({ chunk: item, score: 1 / (index + 1) }));
  }
  return chunks
    .map((item) => {
      const text = `${item.content} ${item.scopePath} ${item.semanticPath}`.toLowerCase();
      const matches = queryTokens.filter((token) => text.includes(token)).length;
      const score = matches === 0 ? 0 : matches / queryTokens.length + 1 / (item.chunkIndex + 10);
      return { chunk: item, score };
    })
    .filter((item) => item.score > 0)
    .sort((left, right) => right.score - left.score);
}

/** The incumbent `compact`, verbatim (`git show origin/main:packages/core/src/retrieval/internal.ts`). */
function legacyCompact(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9/_#.-]+/g, " ").trim();
}

/**
 * Digests of the public callers' output over the whole corpus, captured by running THIS test file
 * against the `origin/main` sources (`git show origin/main:<path>` written over each of the five
 * changed files, digests read off the failure, sources restored and verified with `shasum -c`).
 * They are frozen literals, not recomputations: nothing in this file can produce them from the
 * current tokenizers. If a digest moves, ASCII/typographic output moved with it.
 */
const ORIGIN_MAIN_DIGESTS = {
  skillHintTokens: "4c8d0f7f7181f5e236d9b0b846eaeb6818cec7f4333d695f81290136df523c2c",
  skillHintScorerTokens: "d355608614674c80dc72c57936357f1ea15ad5b7ce5e14010ddc10f8e7492a76",
  // Re-captured 2026-09-20 over TOOL_SEARCH_IDENTITY_CORPUS the same way: `git show
  // origin/main:packages/core/src/tools/tool-search.ts` (and `:context/skill-hints.ts`, which
  // supplies the query tokens) written over the working copies, digest read off the failure,
  // sources restored and verified with `shasum -a 256 -c`.
  toolSearchUsableQueries: "eb26e51109315df909a9a6d6d3fb13e03f7c7d13f9e040479f832c997832da56",
  roleFitSelf: "99896c723cc9a6b801eff774065ac0348eae91791fed320f666ec3dee5eccbe4",
  roleFitMismatched: "2262e04032ec1f624cfe1bf1f66fa3ee179ed72c8abaac55d15420b19d4e2d55",
  sessionIntent: "34e5f0b728655b2a48b5df9ff1a0dfa699826ae360af40856457d179c49d6419"
} as const;

describe("ASCII identity through the public callers", () => {
  it("rankChunks matches the incumbent ranker over the whole corpus", () => {
    for (const query of IDENTITY_CORPUS) {
      const expected = legacyRankChunks(ASCII_CHUNKS, query).map((item) => [item.chunk.id, item.score]);
      const actual = rankChunks(ASCII_CHUNKS, query).map((item) => [item.chunk.id, item.score]);
      expect(actual, JSON.stringify(query)).toEqual(expected);
    }
  });

  it("compact matches the incumbent byte-for-byte over the whole corpus", () => {
    for (const value of IDENTITY_CORPUS) {
      expect(compact(value), JSON.stringify(value)).toBe(legacyCompact(value));
    }
  });

  it("normalizeSkillHintTokens still produces the origin/main output over the whole corpus", () => {
    expect(digest(IDENTITY_CORPUS.map((value) => normalizeSkillHintTokens(value))))
      .toBe(ORIGIN_MAIN_DIGESTS.skillHintTokens);
  });

  it("normalizeSkillHintScorerTokens still produces the origin/main output over the whole corpus", () => {
    expect(digest(IDENTITY_CORPUS.map((value) => normalizeSkillHintScorerTokens(value))))
      .toBe(ORIGIN_MAIN_DIGESTS.skillHintScorerTokens);
  });

  it("rankToolCandidates still produces the origin/main scores and bases for every usable query", () => {
    // Every corpus entry EXCEPT the three that canonicalize to the empty string. Those three used
    // to collect the vacuous `name.startsWith("")` bonus on every candidate; that is the defect
    // fixed in "rankToolCandidates -- an empty canonical query earns no phrase bonus" below, and
    // it is pinned explicitly there rather than hidden inside a re-baselined digest. The digest
    // literal is read off origin/main over THIS corpus, so it still proves ASCII identity for
    // every query that carries a phrase to match on.
    expect(TOOL_SEARCH_IDENTITY_CORPUS).toHaveLength(IDENTITY_CORPUS.length - EMPTY_CANONICAL_QUERIES.length);
    expect(digest(TOOL_SEARCH_IDENTITY_CORPUS.map((query) => toolProbe(query))))
      .toBe(ORIGIN_MAIN_DIGESTS.toolSearchUsableQueries);
  });

  it("evaluateSkillHintRoleFit still produces the origin/main verdicts when the task IS the name", () => {
    expect(digest(IDENTITY_CORPUS.map((value) => roleProbe(value, value))))
      .toBe(ORIGIN_MAIN_DIGESTS.roleFitSelf);
  });

  it("evaluateSkillHintRoleFit still produces the origin/main verdicts on mismatched name/task pairs", () => {
    // Each name paired with the NEXT corpus entry as its task: a mix of negatives and accidental
    // positives, so the digest pins the "does not fire" direction too.
    const pairs = IDENTITY_CORPUS.map((value, index) =>
      roleProbe(value, `please run ${IDENTITY_CORPUS[(index + 1) % IDENTITY_CORPUS.length]} now`));
    expect(digest(pairs)).toBe(ORIGIN_MAIN_DIGESTS.roleFitMismatched);
  });

  it("normalizeSessionIntent still produces the origin/main tokens and hashes over the whole corpus", () => {
    expect(digest(IDENTITY_CORPUS.map((value) => intentProbe(value))))
      .toBe(ORIGIN_MAIN_DIGESTS.sessionIntent);
  });

  // Spelled out as well as digested: intent tokens AND their hash are persisted
  // (`buildStoredSessionIntent` -> `AgentSessionIntentState`) and the stored hash is compared
  // against a freshly computed one by `promptIntentDrifted`, so an ASCII intent bound before this
  // change must keep hashing to the same value afterwards or every existing session would report
  // a spurious drift. These three literals were read off origin/main.
  it.each([
    ["security review", ["security", "review"], "intent_e4b1ed85fdc75c116966545a685cc77be6394d4c008d6ab9332130e183e53682"],
    ["docs only", ["docs", "only"], "intent_cf75a12f7eebfaa3887d833f837f626034e62ca6fe7c414e40d02b59c5e038a4"],
    [
      "security review docs/ADR-7.md #ship",
      ["security", "review", "docs/adr-7.md", "#ship"],
      "intent_40c2c7e93ac9fecc39c2c3df4bc9d8ebbb590498ceee3048e7ae06732a9a776d"
    ]
  ] as const)("keeps the stored hash of the ASCII intent %j identical to origin/main", (value, tokens, hash) => {
    const intent = normalizeSessionIntent({ value, source: "argument" });
    const stored = buildStoredSessionIntent(intent, "2026-09-19T00:00:00.000Z");

    expect(intent.tokens).toEqual([...tokens]);
    expect(intent.hash).toBe(hash);
    expect(stored?.hash).toBe(hash);
    expect(stored?.tokens).toEqual([...tokens]);
  });
});

// --- rankChunks ------------------------------------------------------------------------------

describe("rankChunks", () => {
  it("ranks the chunk carrying the Turkish query words above a decoy built from their ASCII debris", () => {
    // "kararı hangi dokümanda" shredded into ["karar", "hangi", "dok", "manda"], which the decoy
    // carries verbatim (4/4) while the chunk that actually answers the question carried 3/4 -- so
    // the incumbent ranker put the decoy first.
    const turkishChunks = [
      chunk("chunk_decoy", 0, "karar hangi dok manda", "docs/decoy", "docs/decoy/notes"),
      chunk("chunk_karar", 1, "Son deploy kararı bu dokümanda kayıtlı.", "docs/karar", "docs/karar/deploy")
    ];

    expect(legacyRankChunks(turkishChunks, "kararı hangi dokümanda")[0]?.chunk.id).toBe("chunk_decoy");

    const ranked = rankChunks(turkishChunks, "kararı hangi dokümanda");
    expect(ranked[0]?.chunk.id).toBe("chunk_karar");
    expect(ranked[0]!.score).toBeGreaterThan(ranked[1]?.score ?? 0);
  });

  it("\\p{L}: keeps a Turkish word the ASCII class shattered below the 2-character floor", () => {
    // Narrowing `\p{L}` back to `a-z` makes "çalışma" tokenize as "al" + "ma" again, which the
    // noise chunk carries and the real one does not dominate.
    const noise = chunk("chunk_noise", 0, "normal malzeme alani", "docs/noise", "docs/noise/a");
    const real = chunk("chunk_real", 1, "Çalışma günlüğü kayıtları burada.", "docs/log", "docs/log/b");

    expect(legacyRankChunks([noise, real], "çalışma")[0]?.chunk.id).toBe("chunk_noise");
    expect(rankChunks([noise, real], "çalışma")).toHaveLength(1);
    expect(rankChunks([noise, real], "çalışma")[0]?.chunk.id).toBe("chunk_real");
  });

  it("\\p{M}: keeps the combining dot attached so İstanbul does not match a bare stanbul decoy", () => {
    // Drop `\p{M}` and "İstanbul".toLowerCase() splits at U+0307: the "i" falls under the
    // 2-character floor and the query degenerates to "stanbul", which the decoy also carries.
    const decoy = chunk("chunk_decoy", 0, "stanbul", "docs/decoy", "docs/decoy/a");
    const real = chunk("chunk_real", 1, "İstanbul raporu", "docs/real", "docs/real/b");
    const ranked = rankChunks([decoy, real], "İstanbul");

    expect(ranked).toHaveLength(1);
    expect(ranked[0]?.chunk.id).toBe("chunk_real");
  });

  it("NFC: matches a composed query against a decomposed document body and vice versa", () => {
    expect(COMPOSED_CALISMA).not.toBe(DECOMPOSED_CALISMA);
    expect(rankChunks([chunk("chunk_nfc", 0, `Belge: ${DECOMPOSED_CALISMA} raporu.`)], COMPOSED_CALISMA)).toHaveLength(1);
    expect(rankChunks([chunk("chunk_nfc", 0, `Belge: ${COMPOSED_CALISMA} raporu.`)], DECOMPOSED_CALISMA)).toHaveLength(1);
  });

  it("drops a query token made only of combining marks", () => {
    // `\p{M}` is a keeper inside a word; a run of bare marks is not a word. Without the content
    // guard this token matches any chunk whose body happens to contain the same marks.
    const marks = chunk("chunk_marks", 0, `noise \u0301\u0302\u0303 noise`);
    const ranked = rankChunks([marks], "\u0301\u0302\u0303");

    expect(ranked.map((item) => item.score)).toEqual([1]); // the no-tokens fallback, not a match
  });

  it.each([
    ["German", "Übersicht der Änderungen", "Übersicht"],
    ["Cyrillic", "Конфигурация деплоя", "конфигурация"],
    ["CJK", "部署配置文档", "部署配置"]
  ])("ranks a %s chunk for a query in the same script", (_label, content, query) => {
    expect(() => rankChunks([chunk("chunk_script", 0, content)], query)).not.toThrow();
    expect(rankChunks([chunk("chunk_script", 0, content)], query)).toHaveLength(1);
  });

  it.each(["", "   ", "!!! ???", "( ) [ ] { }", "\u2014 \u2026 \u00a0"])(
    "takes the no-tokens path for query %j",
    (query) => {
      const ranked = rankChunks(ASCII_CHUNKS, query);
      expect(ranked.map((item) => item.chunk.id)).toEqual(ASCII_CHUNKS.map((item) => item.id));
      expect(ranked.map((item) => item.score)).toEqual([1, 1 / 2, 1 / 3, 1 / 4]);
    }
  );

  it("keeps the incumbent's word-internal punctuation behaviour for a dotted query", () => {
    // `.` `_` `-` are word-internal under BOTH classes, so "..." is still a 3-character token and
    // still matches any chunk containing it. The content guard must NOT change this.
    const dotted = chunk("chunk_dots", 0, "an ellipsis ... inside prose");
    expect(rankChunks([dotted], "...")).toHaveLength(1);
    expect(legacyRankChunks([dotted], "...")).toHaveLength(1);
  });
});

// --- skill-hint tokenizers -------------------------------------------------------------------

describe("normalizeSkillHintTokens", () => {
  it.each([
    ["\\p{L}", "çalışma", ["çalışma"]],
    ["\\p{L}", "dokümanda", ["dokümanda"]],
    ["\\p{L}", "kararı", ["kararı"]],
    ["\\p{L}", "Übersicht", ["übersicht"]],
    ["\\p{L}", "конфигурация", ["конфигурация"]],
    ["\\p{L}", "部署配置", ["部署配置"]],
    ["\\p{M}", "İstanbul", [LOWERED_ISTANBUL]],
    ["\\p{M}", "IŞIK", ["işik"]]
  ])("%s: keeps %j as exactly one whole token", (_piece, input, expected) => {
    // Literal expectations, not a recomputation: narrowing `\p{L}` to `a-z` empties the Turkish
    // rows, and dropping `\p{M}` turns the İstanbul row into ["stanbul"].
    expect(normalizeSkillHintTokens(input)).toEqual(expected);
  });

  it("NFC: gives a composed and a decomposed spelling of the same word the same token", () => {
    expect(COMPOSED_CALISMA).not.toBe(DECOMPOSED_CALISMA);
    expect(normalizeSkillHintTokens(COMPOSED_CALISMA)).toEqual([COMPOSED_CALISMA]);
    expect(normalizeSkillHintTokens(DECOMPOSED_CALISMA)).toEqual([COMPOSED_CALISMA]);
  });

  it("carries a whole Turkish sentence through instead of shredding it", () => {
    const result = normalizeSkillHintScorerTokens("son deploy kararı hangi dokümanda");

    expect(result).toEqual(expect.arrayContaining(["kararı", "dokümanda", "hangi"]));
    expect(result).not.toContain("karar");
    expect(result).not.toContain("dok");
  });

  it("drops a token of bare combining marks, like the sibling session-intent tokenizer does", () => {
    expect(normalizeSkillHintTokens("\u0301\u0302\u0303")).toEqual([]);
    expect(normalizeSkillHintScorerTokens("\u0301\u0302\u0303")).toEqual([]);
    // ...while a token of the word-internal punctuation the incumbent already kept still survives.
    expect(normalizeSkillHintTokens("...")).toEqual(["..."]);
    expect(normalizeSkillHintTokens("--- ...")).toEqual(["---", "..."]);
  });

  it.each(["", "   ", "!!! ???", "\u2014\u2026"])("returns no tokens for %j", (value) => {
    expect(normalizeSkillHintTokens(value)).toEqual([]);
    expect(normalizeSkillHintScorerTokens(value)).toEqual([]);
  });

  it("returns no tokens for undefined input", () => {
    expect(normalizeSkillHintTokens(undefined)).toEqual([]);
  });
});

// --- skill hint ranking ----------------------------------------------------------------------

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_codex";

const TURKISH_CATALOG: ReadonlyArray<{ id: string; name: string; description: string }> = [
  {
    id: "skill_calisma_gunlugu",
    name: "serai-worklog",
    description: "Çalışma günlüğü kayıtlarını ekler, listeler ve arar."
  },
  {
    id: "skill_triggers",
    name: "serai-triggers-events",
    description: "Register Serai triggers (webhooks, scheduled fires) and inspect inbound events."
  },
  {
    id: "skill_forge",
    name: "serai-skill-forge",
    description: "Create or update receipt-backed Serai skills from durable agent workflows."
  }
];

function turkishCatalogDataset(): HubDataset {
  const dataset = createDemoDataset();
  const base = dataset.skills[0]!;
  dataset.skills = TURKISH_CATALOG.map((entry) => ({
    ...base,
    id: entry.id,
    name: entry.name,
    description: entry.description,
    triggerReason: "imported from the local agent skill catalog",
    draftManifest: undefined,
    draftContent: "x".repeat(12_800),
    status: "active",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    scope: "project",
    actorId: ACTOR_ID,
    origin: "agent",
    sourceReceiptIds: [],
    evidence: {},
    metadata: {},
    duplicateOf: undefined
  } satisfies SkillCandidate));
  // No usage history: effectiveness/recency must not be what decides this ordering.
  dataset.skillUsage = [];
  return dataset;
}

function hintDetailFor(task: string) {
  const bundle = buildContextBundle(turkishCatalogDataset(), {
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    surface: "codex",
    task,
    collectionLimits: { skills: 50 }
  });
  // No retrieval items -> no semantic arm. This is about the LEXICAL scorer alone.
  bundle.items = [];
  return selectSkillHintCandidatesDetailed(bundle);
}

describe("skill hint ranking for a Turkish task", () => {
  it("scores the skill whose description carries the Turkish words above the ones that do not", () => {
    // Under the incumbent class BOTH task words vanished: "çalışma" -> "al"/"ma" and "günlüğü" ->
    // "g"/"nl", every fragment below the 3-character floor, so the task produced zero tokens and
    // no skill could earn a lexical point.
    expect(normalizeSkillHintScorerTokens("çalışma günlüğü")).toEqual(["çalışma", "günlüğü"]);

    const detail = hintDetailFor("çalışma günlüğü");
    const worklog = detail.find((candidate) => candidate.skillId === "skill_calisma_gunlugu");

    expect(worklog?.taskScore).toBeGreaterThan(0);
    for (const candidate of detail) {
      if (candidate.skillId === "skill_calisma_gunlugu") continue;
      expect(candidate.taskScore, candidate.name).toBe(0);
    }
    expect(detail[0]?.skillId).toBe("skill_calisma_gunlugu");
  });

  it("leaves an English task ranking on the English skills", () => {
    const detail = hintDetailFor("register a webhook that fires on push");
    const triggers = detail.find((candidate) => candidate.skillId === "skill_triggers");

    expect(triggers?.taskScore).toBeGreaterThan(0);
    expect(detail.find((candidate) => candidate.skillId === "skill_calisma_gunlugu")?.taskScore).toBe(0);
  });
});

describe("evaluateSkillHintRoleFit explicit-request phrase matching", () => {
  it("\\p{L}: treats a Turkish skill name like an English one \u2014 exact phrase yes, suffixed form no", () => {
    // The incumbent role normalizer turned "doküman" into "dok man" on BOTH sides, which erased
    // the Turkish accusative suffix in "dokümanı" and made an unrelated sentence read as an
    // explicit request for the skill. English never enjoyed that latitude ("documents" is not an
    // explicit request for "document" -- there is no stemming here, by design), so this restores
    // parity rather than adding strictness. Narrowing `\p{L}` back to `a-z` fails the second row.
    const skill = roleSkill("Doküman");

    expect(evaluateSkillHintRoleFit(skill, "doküman ara ve özetle").explicitRequest).toBe(true);
    expect(evaluateSkillHintRoleFit(skill, "dokümanı aramada kullan").explicitRequest).toBe(false);
  });

  it("\\p{M}: a task that literally says \"i stanbul\" does not name the skill İstanbul", () => {
    // Drop `\p{M}` and the name normalizes to the two words "i stanbul", which this task contains
    // verbatim -- the skill would read as explicitly requested.
    const skill = roleSkill("İstanbul");

    expect(evaluateSkillHintRoleFit(skill, "İstanbul listesi").explicitRequest).toBe(true);
    expect(evaluateSkillHintRoleFit(skill, "bir i stanbul listesi").explicitRequest).toBe(false);
  });

  it("NFC: a decomposed task names a composed skill", () => {
    const skill = roleSkill(COMPOSED_CALISMA);

    expect(evaluateSkillHintRoleFit(skill, `${DECOMPOSED_CALISMA} raporu`).explicitRequest).toBe(true);
  });

  it("keeps the English explicit-request behaviour unchanged", () => {
    const skill = roleSkill("document search");

    expect(evaluateSkillHintRoleFit(skill, "run document search now").explicitRequest).toBe(true);
    expect(evaluateSkillHintRoleFit(skill, "run document searches now").explicitRequest).toBe(false);
  });

  // The sibling of the `rankToolCandidates` empty-query defect: a name that normalizes away would
  // make `containsPhrase("")` vacuously true and read as an explicit request for EVERY task. The
  // `Boolean(phrase && ...)` guard in `explicitlyRequestsSkill` already prevents it; pinned here
  // so the guard cannot be dropped as redundant.
  it.each(["***", "!!! ???", "   ", "—…", "́̂"])(
    "never reads a task as an explicit request for the unusable skill name %j",
    (name) => {
      const skill = roleSkill(name);
      for (const task of ["deploy the hub to production", "run the review", "!!! ???", ""]) {
        expect(evaluateSkillHintRoleFit(skill, task).explicitRequest, `${name} / ${task}`).toBe(false);
      }
    }
  );

  it("does not let a name of bare combining marks count as an explicit request", () => {
    // Without the content guard the name normalizes to a standalone word of marks, which the
    // second task contains verbatim -- the skill would read as explicitly named.
    const marks = "\u0301\u0302";
    expect(evaluateSkillHintRoleFit(roleSkill(marks), "deploy the hub").explicitRequest).toBe(false);
    expect(evaluateSkillHintRoleFit(roleSkill(marks), `deploy ${marks} now`).explicitRequest).toBe(false);
  });

  it("does not throw on other scripts", () => {
    for (const name of ["Übersicht", "Конфигурация", "部署配置"]) {
      expect(() => evaluateSkillHintRoleFit(roleSkill(name), `${name} lazım`)).not.toThrow();
    }
  });
});

// --- tool search -----------------------------------------------------------------------------

describe("rankToolCandidates", () => {
  it("ranks the tool whose description carries the Turkish words first", () => {
    const hits = rankToolCandidates(TOOL_CANDIDATES, "çalışma günlüğü");

    expect(hits[0]?.name).toBe("hub_append_worklog");
    expect(hits[0]?.score).toBeGreaterThan(0);
    expect(hits[0]?.basis).toContain("description_token_ratio");
    for (const hit of hits.slice(1)) expect(hit.score, hit.name).toBe(0);
  });

  it("\\p{L}: stops a shredded non-ASCII query from producing a false name-prefix match", () => {
    // `canonicalPhrase("iş")` used to be "i" -- one ASCII letter -- and `name.includes("_i")` then
    // fired on `github_create_issue` for +0.9, the single largest non-exact weight in the ranker.
    // Narrowing `\p{L}` back to `a-z` restores exactly that.
    const legacyCanonicalPhrase = (value: string) =>
      value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    expect(legacyCanonicalPhrase("iş")).toBe("i");

    const hits = rankToolCandidates(TOOL_CANDIDATES, "iş");
    const issue = hits.find((hit) => hit.name === "github_create_issue");

    expect(issue?.score).toBe(0);
    expect(issue?.basis).toEqual([]);
  });

  it("\\p{M}: a Turkish domain token matches only when the combining mark survives", () => {
    // `domain_token` fires when `canonicalPhrase(domain)` is one of the query tokens. The query
    // tokens come from the skill-hint tokenizer (which keeps `\p{M}`), so dropping `\p{M}` from
    // `canonicalPhrase` alone desynchronizes the two sides and the +0.15 disappears.
    const candidates: ToolSearchCandidate[] = [
      { name: "rapor_listele", kind: "hub", domain: "İstanbul", description: "Rapor listeler." }
    ];
    const hit = rankToolCandidates(candidates, "İstanbul")[0];

    expect(normalizeSkillHintTokens("İstanbul")).toEqual([LOWERED_ISTANBUL]);
    expect(hit?.basis).toContain("domain_token");
  });

  it("NFC: a composed query matches a decomposed domain", () => {
    const candidates: ToolSearchCandidate[] = [
      { name: "rapor_listele", kind: "hub", domain: DECOMPOSED_CALISMA, description: "Rapor listeler." }
    ];
    const hit = rankToolCandidates(candidates, COMPOSED_CALISMA)[0];

    expect(hit?.basis).toContain("domain_token");
  });

  it("leaves the ASCII query paths alone", () => {
    const worklog = rankToolCandidates(TOOL_CANDIDATES, "hub_append_worklog")[0];
    expect(worklog?.name).toBe("hub_append_worklog");
    expect(worklog?.basis).toContain("exact_name");

    const search = rankToolCandidates(TOOL_CANDIDATES, "search documents")[0];
    expect(search?.name).toBe("hub_search_documents");
    expect(search?.score).toBeGreaterThan(0);
  });

  it.each(["", "   "])("returns nothing for the empty query %j", (query) => {
    expect(rankToolCandidates(TOOL_CANDIDATES, query)).toEqual([]);
  });

  // RE-PINNED 2026-09-20. This assertion used to read "earns no token-derived score from a
  // punctuation-only query" and deliberately pinned the vacuous behaviour as correct-because-
  // consistent: it asserted only that the three TOKEN-derived bases were absent, with a NOTE
  // saying every candidate still collected `name_prefix_or_segment` and that the lane did not
  // change it. The old expectation was therefore "basis === ['name_prefix_or_segment'], score
  // 0.9, for EVERY candidate"; the new expectation is "basis === [], score 0, for every
  // candidate". An empty canonical query carries no phrase, so it can award no phrase bonus.
  it.each(["!!! ???", "!!!", "???,,,;;;", "--- *** ===", "\u0301\u0302\u0303", "\u2014\u2026\u00a0\u2022"])(
    "gives no candidate any bonus for the query %j, which canonicalizes to the empty string",
    (query) => {
      const hits = rankToolCandidates(TOOL_CANDIDATES, query);

      expect(hits).toHaveLength(TOOL_CANDIDATES.length);
      for (const hit of hits) {
        expect(hit.basis, hit.name).toEqual([]);
        expect(hit.score, hit.name).toBe(0);
      }
    }
  );

  it("treats a query of bare combining marks exactly like a punctuation-only one", () => {
    expect(toolProbe("\u0301\u0302\u0303")).toEqual(toolProbe("!!! ???"));
  });

  it("still awards the phrase bonuses to a real query, so the guard is not a blanket mute", () => {
    const exact = rankToolCandidates(TOOL_CANDIDATES, "hub_append_worklog")[0];
    expect(exact?.basis).toEqual(expect.arrayContaining(["exact_name", "name_prefix_or_segment"]));
    expect(exact?.score).toBeGreaterThan(1);

    const prefix = rankToolCandidates(TOOL_CANDIDATES, "hub")
      .filter((hit) => hit.basis.includes("name_prefix_or_segment"));
    expect(prefix.map((hit) => hit.name).sort())
      .toEqual(["hub_append_worklog", "hub_search_documents"]);
  });

  it.each(["Übersicht", "конфигурация", "部署配置"])("does not throw on the %s query", (query) => {
    expect(() => rankToolCandidates(TOOL_CANDIDATES, query)).not.toThrow();
  });
});

// --- session intent --------------------------------------------------------------------------

describe("normalizeSessionIntent tokenizer", () => {
  it("\\p{L}: keeps Turkish intent words whole", () => {
    const intent = normalizeSessionIntent({ value: "güvenlik incelemesi", source: "argument" });

    expect(intent.active).toBe(true);
    expect(intent.tokens).toEqual(["güvenlik", "incelemesi"]);
  });

  it("\\p{M}: keeps the combining dot attached", () => {
    expect(normalizeSessionIntent({ value: "İstanbul", source: "argument" }).tokens)
      .toEqual([LOWERED_ISTANBUL]);
  });

  it("NFC: a decomposed intent produces the composed token", () => {
    expect(normalizeSessionIntent({ value: DECOMPOSED_CALISMA, source: "argument" }).tokens)
      .toEqual([COMPOSED_CALISMA]);
  });

  it("still tokenizes an ASCII intent exactly as before, anchors included", () => {
    const intent = normalizeSessionIntent({ value: "security review docs/ADR-7.md #ship", source: "argument" });

    expect(intent.tokens).toEqual(["security", "review", "docs/adr-7.md", "#ship"]);
  });

  it.each([
    ["German", "Übersicht", ["übersicht"]],
    ["Cyrillic", "деплой конфигурация", ["деплой", "конфигурация"]],
    ["CJK", "部署配置", ["部署配置"]]
  ])("produces non-empty %s tokens", (_label, value, expected) => {
    expect(normalizeSessionIntent({ value, source: "argument" }).tokens).toEqual(expected);
  });

  it("still drops a token made only of punctuation or combining marks", () => {
    const intent = normalizeSessionIntent({ value: "... --- \u0301\u0301\u0301 ###", source: "argument" });

    expect(intent.active).toBe(true);
    expect(intent.tokens).toEqual([]);
  });

  it.each(["", "   "])("stays inactive for %j", (value) => {
    expect(normalizeSessionIntent({ value, source: "argument" }).active).toBe(false);
  });
});

// --- retrieval compact -----------------------------------------------------------------------

describe("retrieval compact", () => {
  it("\\p{L}: keeps Turkish words whole instead of dropping them below the 2-character token floor", () => {
    expect(compact("Son deploy kararı çalışma")).toBe("son deploy kararı çalışma");
    expect(legacyCompact("Son deploy kararı çalışma")).toBe("son deploy karar al ma");

    const result = retrievalTokens("son deploy kararı çalışma");
    expect(result).toEqual(expect.arrayContaining(["kararı", "çalışma"]));
    // The English synonym expansion on "deploy" is untouched by the tokenizer change.
    expect(result).toEqual(expect.arrayContaining(["release", "production"]));
  });

  it("\\p{M}: keeps the combining dot attached", () => {
    expect(compact("İstanbul")).toBe(LOWERED_ISTANBUL);
    expect(retrievalTokens("İstanbul")).toContain(LOWERED_ISTANBUL);
  });

  it("NFC: matches a composed spelling against a decomposed one", () => {
    expect(compact(COMPOSED_CALISMA)).toBe(compact(DECOMPOSED_CALISMA.normalize("NFD")));
    expect(compact(DECOMPOSED_CALISMA)).toBe(COMPOSED_CALISMA);
  });

  it("drops a retrieval token made only of combining marks", () => {
    expect(retrievalTokens("\u0301\u0302\u0303")).toEqual([]);
  });

  it.each([
    ["German", "Übersicht der Änderungen"],
    ["Cyrillic", "Конфигурация деплоя"],
    ["CJK", "部署配置文档"]
  ])("produces non-empty %s tokens without throwing", (_label, value) => {
    expect(() => retrievalTokens(value)).not.toThrow();
    expect(retrievalTokens(value).length).toBeGreaterThan(0);
  });

  it.each(["", "   ", "!!! ???", "\u2014\u2026"])("compacts %j to the empty string", (value) => {
    expect(compact(value)).toBe("");
  });
});
