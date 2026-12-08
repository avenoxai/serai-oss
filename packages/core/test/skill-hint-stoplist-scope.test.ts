import { describe, expect, it } from "vitest";

import {
  normalizeSkillHintScorerTokens,
  normalizeSkillHintTokens,
  skillHintFieldTokens,
  skillHintLexicalMatch,
  skillHintTokenRarityWeight,
  SKILL_HINT_FIELD_WEIGHTS
} from "../src/context/skill-hints.js";
import { createDemoDataset } from "../src/fixtures.js";
import { CAPABILITY_CARDS } from "../src/capability-cards/registry.js";
import { rankToolCandidates } from "../src/tools/tool-search.js";
import type { ToolSearchCandidate } from "../src/tools/tool-search.js";

/**
 * SKR-4 widened the hint scorer's stoplist with English function words; SKR-24 widened it again
 * with product/surface nouns (`serai`, `hermes`, `claude`, `tool`, `tools`, `lane`, …).
 * `normalizeSkillHintTokens` is NOT private to the hint scorer — `tools/tool-search.ts`,
 * `coach.ts` and the harness task-token lens all call it — so BOTH widenings are scoped to
 * `normalizeSkillHintScorerTokens` and the shared tokenizer keeps its pre-SKR-4 behaviour.
 *
 * These tests pin the boundary from BOTH sides: the shared tokenizer still emits the function
 * words and product nouns its other consumers score on, and the scorer tokenizer still drops them.
 */
describe("the widened stoplist is scoped to the skill-hint scorer", () => {
  const FUNCTION_WORDS = [
    "run", "get", "set", "add", "use", "make", "what", "how", "that", "the",
    // SKR-4 second pass (E8's `another, between` / `auto` matches).
    "another", "between", "never", "auto"
  ];
  // SKR-24: product/surface nouns. Every one of these is a live token for tool search or a
  // capability card, so the shared tokenizer must keep emitting them.
  const PRODUCT_WORDS = [
    "serai", "claude", "hermes", "openclaw", "agents", "tool", "tools", "tokens", "lane", "lines"
  ];

  it.each(FUNCTION_WORDS)("keeps %s in the SHARED tokenizer", (word) => {
    expect(normalizeSkillHintTokens(`${word} the receipts audit`)).toContain(word);
  });

  it.each(FUNCTION_WORDS)("drops %s from the SCORER tokenizer", (word) => {
    expect(normalizeSkillHintScorerTokens(`${word} the receipts audit`)).not.toContain(word);
  });

  it.each(PRODUCT_WORDS)("keeps the product noun %s in the SHARED tokenizer", (word) => {
    expect(normalizeSkillHintTokens(`${word} the receipts audit`)).toContain(word);
  });

  it.each(PRODUCT_WORDS)("drops the product noun %s from the SCORER tokenizer", (word) => {
    expect(normalizeSkillHintScorerTokens(`${word} the receipts audit`)).not.toContain(word);
  });

  it("keeps a hyphenated skill name whole in the scorer even when a part is a product noun", () => {
    // `normalizedTokens` emits the full token before it splits, so naming a skill outright still
    // scores — only the bare `serai` part is dropped. Without this the SKR-24 list would make an
    // explicit "load serai-memory" request unmatchable.
    const tokens = normalizeSkillHintScorerTokens("load serai-memory for this workspace");
    expect(tokens).toContain("serai-memory");
    expect(tokens).toContain("memory");
    expect(tokens).not.toContain("serai");
  });

  it("keeps both tokenizers agreeing on the domain stoplist and on content words", () => {
    // The domain list is shared, so neither tokenizer emits it.
    for (const normalize of [normalizeSkillHintTokens, normalizeSkillHintScorerTokens]) {
      expect(normalize("hub commit review task work")).toEqual([]);
    }
    // A distinctive content word survives both.
    for (const normalize of [normalizeSkillHintTokens, normalizeSkillHintScorerTokens]) {
      expect(normalize("webhook telemetry")).toEqual(expect.arrayContaining(["webhook", "telemetry"]));
    }
  });

  it("keeps the scorer tokens a strict subset of the shared tokens", () => {
    const text = "run the webhook that fires and set up telemetry for GitHub push";
    const shared = new Set(normalizeSkillHintTokens(text));
    const scorer = normalizeSkillHintScorerTokens(text);
    expect(scorer.length).toBeGreaterThan(0);
    for (const token of scorer) expect(shared.has(token), token).toBe(true);
    expect(scorer.length).toBeLessThan(shared.size);
  });
});

describe("Unicode token length", () => {
  it.each([
    ["two Han characters", "検索", ["検索"]],
    ["two Hangul syllables", "배포", ["배포"]],
    ["short Latin text", "go", []]
  ])("keeps script-appropriate tokens for %s", (_label, input, expected) => {
    expect(normalizeSkillHintTokens(input)).toEqual(expected);
    expect(normalizeSkillHintScorerTokens(input)).toEqual(expected);
  });

  it.each([
    ["Japanese particle", "デプロイ の 手順", ["デプロイ", "手順"]],
    ["Chinese particle", "部署 的 步骤", ["部署", "步骤"]],
    ["Korean bound noun", "배포 할 수 있는 방법", ["배포", "있는", "방법"]]
  ])("drops single-character CJK function words (%s)", (_label, input, expected) => {
    expect(normalizeSkillHintTokens(input)).toEqual(expected);
    expect(normalizeSkillHintScorerTokens(input)).toEqual(expected);
  });
});

describe("the short-token exemption is limited to CJK letters", () => {
  const both = (input: string) => [normalizeSkillHintTokens(input), normalizeSkillHintScorerTokens(input)];

  it.each([
    ["Hiragana", "\u3042\u308b", ["\u3042\u308b"]],
    ["Katakana", "\u30ab\u30ca", ["\u30ab\u30ca"]],
    ["Hangul", "\ud55c\uae00", ["\ud55c\uae00"]],
    ["Han + Hiragana", "\u898b\u308b", ["\u898b\u308b"]],
    ["BMP Han + supplementary-plane Han", "\u67fb\u{20000}", ["\u67fb\u{20000}"]]
  ])("keeps a two-character %s token", (_label, input, expected) => {
    for (const tokens of both(input)) expect(tokens).toEqual(expected);
  });

  // One character is one character however it is encoded or decorated. `token.length` counts
  // UTF-16 units, so a floor written against it let a lone supplementary-plane ideograph through
  // while dropping every lone BMP ideograph.
  it.each([
    ["Han", "\u67fb"],
    ["Hiragana", "\u3042"],
    ["Katakana", "\u30ab"],
    ["Hangul syllable", "\ud55c"],
    ["supplementary-plane Han (one code point, two UTF-16 units)", "\u{20000}"],
    ["Han with a trailing separator", "\u67fb-"],
    ["Han with a leading separator", ".\u67fb"],
    ["Hiragana with a detached voicing mark that does not compose", "\u306e\u3099"],
    ["Hiragana with a voicing mark that composes under NFC", "\u304b\u3099"]
  ])("drops a single %s", (_label, input) => {
    for (const tokens of both(input)) expect(tokens).toEqual([]);
  });

  // U+0323 and U+0305 carry Katakana in Script_Extensions, and U+3099 is the kana voicing mark:
  // a script test over the whole token let a one-letter Latin token ride in on its combining mark.
  it.each([
    ["Latin letter + U+0323 (dot below, no precomposed form)", "x\u0323"],
    ["Latin letter + U+0305 (overline)", "q\u0305"],
    ["Latin letter + U+3099 (kana voicing mark)", "a\u3099"],
    ["digit + U+309A (kana semi-voicing mark)", "7\u309a"],
    ["bare kana voicing mark", "\u3099"],
    ["bare ideographic tone marks", "\u302a\u302b"],
    ["fullwidth Latin letter", "\uff41"],
    ["Cyrillic two-letter word", "\u043d\u0430"],
    ["Greek two-letter word", "\u03bc\u03b5"]
  ])("still drops %s", (_label, input) => {
    for (const tokens of both(input)) expect(tokens).toEqual([]);
  });

  it("admits no one- or two-character token built from ASCII letters and digits", () => {
    const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
    const admitted: string[] = [];
    for (const first of alphabet) {
      if (normalizeSkillHintTokens(first).length > 0) admitted.push(first);
      for (const second of alphabet) {
        if (normalizeSkillHintTokens(first + second).length > 0) admitted.push(first + second);
      }
    }
    expect(admitted).toEqual([]);
  });

  it("splits a hyphenated CJK compound, keeps its two-character part and drops its one-character part", () => {
    const input = "\u691c\u7d22-\u67fb go \u691c\u7d22";
    const expected = ["\u691c\u7d22-\u67fb", "\u691c\u7d22"];
    expect(normalizeSkillHintTokens(input)).toEqual(expected);
    // Same input, same order, every time: the token list feeds a ranked, rendered hint line.
    expect(normalizeSkillHintTokens(input)).toEqual(normalizeSkillHintTokens(input));
  });
});

describe("short CJK tokens compose with the rarity- and field-weighted lexical ranking", () => {
  const skill = (name: string, description: string) => skillHintFieldTokens({
    ...createDemoDataset().skills[0]!,
    name,
    description,
    triggerReason: "",
    draftManifest: undefined
  });

  it("scores a two-character name token at name weight and renders it", () => {
    const named = skill("\u691c\u7d22", "lookup helper");
    const described = skill("lookup helper", "\u691c\u7d22 \u3092 \u5b9f\u884c");
    expect(named.weightByToken.get("\u691c\u7d22")).toBe(SKILL_HINT_FIELD_WEIGHTS.name);
    expect(described.weightByToken.get("\u691c\u7d22")).toBe(SKILL_HINT_FIELD_WEIGHTS.description);

    const task = normalizeSkillHintScorerTokens("\u691c\u7d22");
    const rarity = () => skillHintTokenRarityWeight(2, 2);
    const nameMatch = skillHintLexicalMatch(task, named, rarity);
    const descriptionMatch = skillHintLexicalMatch(task, described, rarity);
    expect(nameMatch.matched).toEqual(["\u691c\u7d22"]);
    expect(nameMatch.score).toBeGreaterThan(descriptionMatch.score);
    expect(descriptionMatch.score).toBeGreaterThan(0);
  });

  it("gives a single-character token no score, so nothing scores that the hint line cannot show", () => {
    // The render floor (SKILL_HINT_MATCHED_TOKEN_PATTERN) is two characters. While one character
    // tokenized, it added score that no matched term ever explained.
    const fields = skill("\u67fb", "\u306e \u7684 \uc218");
    expect(fields.tokens).toEqual([]);
    expect(skillHintLexicalMatch(normalizeSkillHintScorerTokens("\u67fb \u306e \u7684 \uc218"), fields, () => 1))
      .toEqual({ score: 0, matched: [] });
  });

  it("does not let a shared particle outrank the skill that carries the task's real word", () => {
    // Mixed-language pool of three: only the two Japanese skills carry the particle, so its rarity
    // weight is above 1. Before the floor it scored on both; now only the real word scores.
    const relevant = skill("lookup helper", "\u691c\u7d22 \u306e \u624b\u9806");
    const unrelated = skill("billing helper", "\u8acb\u6c42 \u306e \u624b\u9806\u66f8");
    const task = normalizeSkillHintScorerTokens("\u691c\u7d22 \u306e \u65b9\u6cd5");
    expect(task).toEqual(["\u691c\u7d22", "\u65b9\u6cd5"]);
    const rarity = (token: string) => skillHintTokenRarityWeight(3, token === "\u306e" ? 2 : 1);
    expect(skillHintLexicalMatch(task, relevant, rarity).matched).toEqual(["\u691c\u7d22"]);
    expect(skillHintLexicalMatch(task, unrelated, rarity)).toEqual({ score: 0, matched: [] });
  });

  it("gives a short Latin task word no score against a skill that spells it out", () => {
    const fields = skill("go", "go");
    expect(fields.tokens).toEqual([]);
    expect(skillHintLexicalMatch(normalizeSkillHintScorerTokens("go"), fields, () => 1)).toEqual({ score: 0, matched: [] });
  });
});

describe("coach capability-card matching is unaffected", () => {
  // `coach.ts` normalizes every `whenRelevant.tokens` entry through the SHARED tokenizer and
  // intersects the result with the prompt/intent tokens. A card token that normalizes to []
  // can never contribute again — which is exactly what the widened list did to `receipts-audit`'s
  // "run". Assert the invariant catalog-wide, not for one card.
  const deadUnder = (normalize: (value: string) => string[]) =>
    CAPABILITY_CARDS.flatMap((card) =>
      card.whenRelevant.tokens
        .filter((token) => normalize(token).length === 0)
        .map((token) => `${card.slug}:${token}`)
    ).sort();

  it("kills exactly one card token catalog-wide — the pre-existing domain stopword", () => {
    expect(CAPABILITY_CARDS.length).toBeGreaterThan(0);
    // `skill` is in the DOMAIN stoplist and was dead before SKR-4 too; it is the only one.
    expect(deadUnder(normalizeSkillHintTokens)).toEqual(["skills-loop:skill"]);
  });

  it("would kill four card tokens if the scorer list ever reached the coach", () => {
    // The exact regression this scoping undoes: under the scorer list `run` (SKR-4) and
    // `lane`/`tool` (SKR-24) normalize to [] and could never contribute to a card's relevance
    // overlap again. Exhaustive on purpose — a new scorer stopword that lands on a card token
    // must show up here, not silently in production.
    expect(deadUnder(normalizeSkillHintScorerTokens)).toEqual([
      "delegation-fleet:lane",
      "governed-routing:tool",
      "receipts-audit:run",
      "skills-loop:skill"
    ]);
  });

  it("still matches the receipts-audit card on a bare 'run' prompt token", () => {
    const card = CAPABILITY_CARDS.find((entry) => entry.slug === "receipts-audit")!;
    expect(card.whenRelevant.tokens).toContain("run");

    // Reproduce coach.ts's two normalization passes (prompt tokens, then card tokens).
    const contextTokens = new Set(["which run was allowed"].flatMap(normalizeSkillHintTokens));
    const cardTokens = new Set(card.whenRelevant.tokens.flatMap(normalizeSkillHintTokens));
    const overlap = [...cardTokens].filter((token) => contextTokens.has(token));

    expect(overlap).toContain("run");
    // The scorer tokenizer would have erased it — that is the regression this pins.
    expect(new Set(["which run was allowed"].flatMap(normalizeSkillHintScorerTokens)).has("run")).toBe(false);
  });
});

describe("tool search ranking is unaffected", () => {
  const candidate = (overrides: Partial<ToolSearchCandidate> & Pick<ToolSearchCandidate, "name">): ToolSearchCandidate => ({
    domain: "runs",
    riskLevel: "read",
    requiresApproval: false,
    ...overrides
  } as ToolSearchCandidate);

  it("still lets a function word in the query carry the all-tokens-in-name branch", () => {
    // Every query token must appear in the canonical name for the +0.8 branch to fire. `run` is
    // a query token only under the SHARED tokenizer; drop it and both candidates tie.
    const hits = rankToolCandidates(
      [
        candidate({ name: "hub_get_run_timeline" }),
        candidate({ name: "hub_get_policy_window" })
      ],
      "get run"
    );

    const timeline = hits.find((hit) => hit.name === "hub_get_run_timeline")!;
    const window = hits.find((hit) => hit.name === "hub_get_policy_window")!;
    expect(timeline.basis).toContain("all_query_tokens_in_name");
    expect(window.basis).not.toContain("all_query_tokens_in_name");
    expect(timeline.score).toBeGreaterThan(window.score);
    expect(hits[0]!.name).toBe("hub_get_run_timeline");
  });

  it("still scores a description containment ratio from function-word query tokens", () => {
    const [hit] = rankToolCandidates(
      [candidate({ name: "hub_apply_checkpoint_rollback", description: "Run the rollback plan." })],
      "run rollback"
    );
    expect(hit!.basis).toContain("description_token_ratio");
    expect(hit!.score).toBeGreaterThan(0);
  });

  it("still ranks on a product noun the SKR-24 scorer list drops", () => {
    // `tools` is the whole discriminating signal in this query and a real tool name carries it.
    const hits = rankToolCandidates(
      [
        candidate({ name: "hub_load_tools" }),
        candidate({ name: "hub_get_policy_window" })
      ],
      "load tools"
    );
    expect(hits[0]!.name).toBe("hub_load_tools");
    expect(hits[0]!.basis).toContain("all_query_tokens_in_name");
    // Under the scorer tokenizer the discriminating half of that query is gone.
    expect(normalizeSkillHintScorerTokens("load tools")).toEqual(["load"]);
  });

  it("returns no hits for a query the SCORER would empty but the shared tokenizer would not", () => {
    // Guard the premise of the two tests above: "run" really is a live query token here.
    expect(normalizeSkillHintTokens("run")).toEqual(["run"]);
    expect(normalizeSkillHintScorerTokens("run")).toEqual([]);
  });
});
