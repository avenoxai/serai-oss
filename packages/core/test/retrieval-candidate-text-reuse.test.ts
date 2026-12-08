import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_EMBEDDING_DIMENSIONS, DeterministicEmbeddingProvider } from "../src/embedding.js";
import { redactSecretsForEmbedding } from "../src/encryption.js";
import { createDemoDataset } from "../src/fixtures.js";
import {
  buildRetrievalDocumentEmbeddingParts,
  buildRetrievalDocumentEmbeddingRequest,
  RetrievalEmbeddingTextMemo
} from "../src/retrieval/embedding-keys.js";
import { buildSearchableRecords, type SearchableRecord } from "../src/retrieval/records.js";
import { detectSecretSpans, secretRedactionPatterns } from "../src/secret-patterns.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import { buildRetrievalEmbeddingBackfillCandidates } from "../src/supabase/embedding-backfill.js";
import { retrievalEmbeddingTable } from "../src/supabase/retrieval-embeddings.js";
import { buildRetrievalEmbeddingCandidates } from "../src/supabase/retrieval-runtime.js";
import { TOKENIZER_ENCODING_MODULE } from "../src/tokenizer.js";
import {
  legacyBuildRetrievalDocumentEmbeddingRequest,
  legacyBuildRetrievalEmbeddingBackfillCandidates,
  legacyBuildRetrievalEmbeddingCandidates
} from "./helpers/legacy-retrieval-candidates.js";
import { legacyDetectSecretSpans, legacyRedactSecretsForEmbedding } from "./helpers/legacy-secret-spans.js";

// syncbloat-0923: building retrieval embedding candidates (secret redaction + tokenization) was
// 9.3 GB (23.7%) of the live sync daemon's first-cycle allocation. The span scanner now compiles
// its RegExps once; the candidate builders redact and cap each record's content once and reuse
// identical text steps through a pass memo (shared by the daemon across host identities). Redaction
// is a security boundary and the redacted text is persisted and hashed, so every output here is
// held to a verbatim copy of the old code (test/helpers/legacy-*.ts).

// Obviously fake secret-shaped fragments, one per detector family, plus benign look-alikes.
const FRAGMENTS = [
  "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
  "sk_test_FAKEFAKEFAKEFAKE1234",
  "rk_live_FAKEFAKEFAKEFAKE1234",
  "whsec_FAKEFAKEFAKEFAKEFAKEFAKE12",
  "sb_secret_FAKE_TEST_TOKEN_xxxxx",
  "hf_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE12",
  "npm_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE12",
  "oauth_token=FAKE_TEST_TOKEN_value_1234",
  "api_key: 'FAKE_TEST_TOKEN_value_12345'",
  "Bearer FAKE_TEST_TOKEN_abcdefghijklmnop",
  "-----BEGIN PRIVATE KEY-----\nFAKEFAKEFAKE\n-----END PRIVATE KEY-----",
  "-----BEGIN RSA PRIVATE KEY-----\nFAKE unterminated body",
  "ghp_FAKEFAKEFAKEFAKEFAKE1234",
  "github_pat_FAKE_TEST_TOKEN_xxxxxxxx",
  "AKIAFAKEFAKEFAKEFAKE",
  "xoxb-FAKE-TEST-TOKEN-123",
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.FAKEsig",
  "eyJhbGciOiJSU0EifQ.a.b.c.d",
  "postgres://user:FAKEPASS@db.test:5432/app",
  `0x${"ab".repeat(32)}`,
  `private_key = ${"cd".repeat(32)}`,
  "sbp_FAKEFAKEFAKEFAKE1234",
  "AIzaFAKE_TEST_TOKEN_xxxxxxxx",
  `sat_${"A".repeat(50)}`,
  `serai_pat_${"B".repeat(50)}`,
  `serai_sk_${"C".repeat(50)}`,
  "SERAI-ABCD-EFGH-JKLM",
  "vault://team/secret/path",
  "https://user:pw@example.test/path",
  "https://example.test/cb?token=FAKEVALUE&x=1",
  "password=hunter2-FAKE",
  "token: smoke-test-fleet-01",
  "seed phrase: abandon ability able about above absent absorb abstract absurd abuse access accident",
  `mnemonic="${Array.from({ length: 24 }, (_, index) => ["alpha", "brave", "cedar", "delta"][index % 4]).join(" ")}"`,
  "The quick brown fox jumps over the lazy dog.",
  "café 😀 日本語",
  "key=value api_key=short secret:",
  "sk-short",
  "https://example.test/plain?q=1"
];
const SEPARATORS = [" ", "\n", ", ", "=", ":", "\"", "'", "", "; ", " api_key=", "?token="];

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomSecretText(random: () => number): string {
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  return Array.from({ length: 1 + Math.floor(random() * 6) }, () => `${pick(SEPARATORS)}${pick(FRAGMENTS)}`).join("");
}

const tokenizer = createRequire(import.meta.url)(TOKENIZER_ENCODING_MODULE) as { countTokens: (...args: unknown[]) => number };

const candidateContext = {
  retrievalEmbeddingProvider: { name: "deterministic-test", defaultModel: "deterministic-test-model" },
  resolveAlias: (value: string) => value,
  resolveScope: async (_workspaceId: string, projectId?: string) => ({
    workspaceId: "ws_demo",
    ...(projectId ? { projectId: "proj_serai" } : {}),
    ownerId: "owner_demo"
  })
} as unknown as SupabaseStoreContext;
const candidateInput = { workspaceId: "ws_demo", projectId: "proj_serai" };

function record(id: string, overrides: Partial<SearchableRecord> = {}): SearchableRecord {
  return {
    id,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    resourceKind: "receipt",
    resourceId: `00000000-0000-4000-8000-${id.padStart(12, "0").slice(-12)}`,
    sourceKind: "receipts",
    sourceId: `source-${id}`,
    title: "Bash executed",
    content: `Bash\nexecuted\n${id}`,
    createdAt: "2026-09-23T00:00:00.000Z",
    scopePath: "receipts/Bash",
    semanticPath: "Bash#1",
    metadata: { sequence: 1 },
    ...overrides
  };
}

// Records that exercise every branch the builders take: secrets in each redacted field, an
// oversized record (cap binary search), the code token kind, a surrogate pair at the cap boundary,
// empty optional fields, duplicated strings, and the demo dataset's real enumeration.
function candidateRecords(): SearchableRecord[] {
  const oversized = `${"lorem ipsum dolor sit amet ".repeat(700)} api_key=FAKE_TEST_TOKEN_value_12345 tail`;
  const records: SearchableRecord[] = [
    record("secret-content", { content: `deploy failed ${FRAGMENTS[0]} then ${FRAGMENTS[9]}` }),
    record("secret-title", { title: `leaked ${FRAGMENTS[14]}`, content: "ok" }),
    record("secret-paths", { scopePath: FRAGMENTS[29]!, semanticPath: `${FRAGMENTS[30]} path` }),
    record("oversized", { content: oversized }),
    record("oversized-code", { sourceKind: "repo_code", resourceKind: undefined, content: `const x = 1;\n${"x".repeat(3)}${"function f() { return 42; }\n".repeat(900)}` }),
    record("surrogate-boundary", { content: "😀".repeat(9000) }),
    record("empty-optional", { title: "", scopePath: "", semanticPath: "", content: "only content" }),
    record("memory", { sourceKind: "memories", resourceKind: "memory", title: "ops: deploy", content: "Deploy through the tunnel lane.", scopePath: "ops", semanticPath: "deploy" }),
    record("chat", { sourceKind: "chats", resourceKind: undefined, ownerActorId: "agent_codex", content: FRAGMENTS[32]! }),
    ...Array.from({ length: 12 }, (_, index) => record(`duplicate-${index}`)),
    ...buildSearchableRecords(createDemoDataset(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "syncbloat-0923 candidate equivalence"
    }, new Date("2026-09-23T00:00:00.000Z"))
  ];
  return records;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("secret span scanner: precompiled patterns", () => {
  it.each([11, 23, 20260923])("finds exactly the legacy spans on 3,000 random secret-bearing texts (seed %i)", (seed) => {
    const random = seededRandom(seed);
    let spanCount = 0;
    for (let sample = 0; sample < 3000; sample += 1) {
      const text = randomSecretText(random);
      const expected = legacyDetectSecretSpans(text);
      spanCount += expected.length;
      expect(detectSecretSpans(text), `seed ${seed} sample ${sample}`).toEqual(expected);
      expect(redactSecretsForEmbedding(text), `seed ${seed} sample ${sample}`).toEqual(legacyRedactSecretsForEmbedding(text));
    }
    expect(spanCount).toBeGreaterThan(3000);
  });

  it.each(FRAGMENTS)("finds exactly the legacy spans for %j alone and repeated", (fragment) => {
    for (const text of [fragment, `${fragment} ${fragment}\n${fragment}`]) {
      expect(detectSecretSpans(text)).toEqual(legacyDetectSecretSpans(text));
    }
  });

  it("constructs no RegExp per scan once warm", () => {
    const text = `prefix ${FRAGMENTS.join(" | ")} suffix`;
    detectSecretSpans(text);
    const NativeRegExp = globalThis.RegExp;
    let constructed = 0;
    globalThis.RegExp = new Proxy(NativeRegExp, {
      construct(target, args) {
        constructed += 1;
        return Reflect.construct(target, args);
      },
      apply(target, thisArg, args) {
        constructed += 1;
        return Reflect.apply(target, thisArg, args);
      }
    });
    let spans: ReturnType<typeof detectSecretSpans> = [];
    try {
      for (let scan = 0; scan < 50; scan += 1) spans = detectSecretSpans(text);
    } finally {
      globalThis.RegExp = NativeRegExp;
    }
    // The pre-fix scanner built every detection RegExp on every scan (>= 1,500 here).
    expect(constructed).toBe(0);
    expect(spans).toEqual(legacyDetectSecretSpans(text));
  });

  it("honours a pattern added to the named registry at runtime", () => {
    const text = "internal credential zzfake_0123456789abcdef in a note";
    expect(detectSecretSpans(text)).toEqual([]);
    const entry = { type: "test-only-shape", pattern: /\bzzfake_[0-9a-f]{16}\b/g };
    secretRedactionPatterns.push(entry);
    try {
      expect(detectSecretSpans(text)).toEqual(legacyDetectSecretSpans(text));
      expect(detectSecretSpans(text).map((span) => span.type)).toEqual(["test-only-shape"]);
    } finally {
      secretRedactionPatterns.splice(secretRedactionPatterns.indexOf(entry), 1);
    }
    expect(detectSecretSpans(text)).toEqual([]);
  });
});

describe("retrieval candidates: one redaction and cap per content, memoized text steps", () => {
  it("builds the legacy embedding request for every record", () => {
    for (const item of candidateRecords()) {
      const legacy = legacyBuildRetrievalDocumentEmbeddingRequest(item);
      expect(buildRetrievalDocumentEmbeddingRequest(item)).toEqual(legacy);
      expect(buildRetrievalDocumentEmbeddingParts(item, new RetrievalEmbeddingTextMemo()).request).toEqual(legacy);
    }
  });

  it("emits the legacy candidates, including through one memo shared by three passes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-23T12:00:00.000Z"));
    const records = candidateRecords();
    const expected = await legacyBuildRetrievalEmbeddingCandidates(candidateContext, records, candidateInput);
    expect([...expected.values()].flat().some((candidate) => candidate.rowBase.redacted_for_embedding === true)).toBe(true);

    expect(await buildRetrievalEmbeddingCandidates(candidateContext, records, candidateInput)).toEqual(expected);
    const memo = new RetrievalEmbeddingTextMemo();
    for (let pass = 0; pass < 3; pass += 1) {
      expect(await buildRetrievalEmbeddingCandidates(candidateContext, candidateRecords(), candidateInput, memo)).toEqual(expected);
    }
  });

  it("emits the legacy backfill candidates (the non-Supabase store path)", () => {
    const dataset = createDemoDataset();
    const memory = dataset.memories[0]!;
    dataset.memories.push(
      { ...memory, id: "mem_secret_1", content: `rotate ${FRAGMENTS[0]} and ${FRAGMENTS[21]}` },
      { ...memory, id: "mem_long_1", content: `${"long memory body ".repeat(1200)}${FRAGMENTS[9]}` }
    );
    const input = {
      store: new InMemoryHubStore(dataset),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      provider: new DeterministicEmbeddingProvider(DEFAULT_EMBEDDING_DIMENSIONS),
      now: new Date("2026-09-23T12:00:00.000Z")
    };
    const expected = legacyBuildRetrievalEmbeddingBackfillCandidates(input);
    expect([...expected.values()].flat().some((candidate) => candidate.rowBase.redacted_for_embedding === true)).toBe(true);
    expect(buildRetrievalEmbeddingBackfillCandidates(input)).toEqual(expected);
  });

  it("tokenizes a small record twice, not three times", async () => {
    const countTokens = vi.spyOn(tokenizer, "countTokens");
    await buildRetrievalEmbeddingCandidates(candidateContext, [record("single")], candidateInput);
    // One content-cap check plus one count of the embedded text. The pre-fix builder capped the
    // content twice (once for the request, again for the stored row).
    expect(countTokens).toHaveBeenCalledTimes(2);
  });

  it("runs an oversized record's cap search once", async () => {
    const oversized = record("oversized-once", { content: `${"lorem ipsum dolor sit amet ".repeat(700)}tail` });
    const countTokens = vi.spyOn(tokenizer, "countTokens");
    await legacyBuildRetrievalEmbeddingCandidates(candidateContext, [oversized], candidateInput);
    const legacyCalls = countTokens.mock.calls.length;
    countTokens.mockClear();
    await buildRetrievalEmbeddingCandidates(candidateContext, [oversized], candidateInput);
    // Legacy: two full cap searches (1 + probes each) plus the final count.
    expect(legacyCalls).toBeGreaterThan(10);
    expect(countTokens.mock.calls.length).toBe((legacyCalls - 1) / 2 + 1);
  });

  it("repeats no redaction or tokenization for strings a shared memo has seen", async () => {
    const records = candidateRecords();
    const uniqueFieldStrings = new Set(records
      .filter((item) => retrievalEmbeddingTable(item.sourceKind))
      .flatMap((item) => [item.title, item.content, item.scopePath, item.semanticPath]));
    const memo = new RetrievalEmbeddingTextMemo();
    await buildRetrievalEmbeddingCandidates(candidateContext, records, candidateInput, memo);
    expect(memo.computed.redactions).toBe(uniqueFieldStrings.size);
    const afterFirstPass = { ...memo.computed };

    const countTokens = vi.spyOn(tokenizer, "countTokens");
    // Identities two and three enumerate the same records (fresh objects, equal strings).
    await buildRetrievalEmbeddingCandidates(candidateContext, candidateRecords(), candidateInput, memo);
    await buildRetrievalEmbeddingCandidates(candidateContext, candidateRecords(), candidateInput, memo);
    expect(countTokens).not.toHaveBeenCalled();
    expect(memo.computed).toEqual(afterFirstPass);
  });

  it("hands back frozen memo results so one caller cannot poison another", () => {
    const memo = new RetrievalEmbeddingTextMemo();
    const redaction = memo.redact(`x ${FRAGMENTS[0]}`);
    expect(Object.isFrozen(redaction)).toBe(true);
    expect(Object.isFrozen(redaction.types)).toBe(true);
    expect(memo.redact(`x ${FRAGMENTS[0]}`)).toBe(redaction);
    expect(Object.isFrozen(memo.countTokens("abc", "receipts"))).toBe(true);
    // The token kind is part of the key: code and mixed counts are memoized separately.
    memo.countTokens("abc", "repo_code");
    expect(memo.computed.tokenCounts).toBe(2);
  });
});
