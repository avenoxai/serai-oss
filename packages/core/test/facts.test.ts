import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyDataset, InMemoryHubStore } from "../src/store.js";
import { buildSearchableRecords } from "../src/retrieval/records.js";
import {
  applyFactSupersession,
  assertSafeFactValue,
  assertStorableFact,
  createFactRecord,
  detectFactConflicts,
  findLiveFactsByEntity,
  isRecognizedEntityKind,
  maxEntityRefsPerCall,
  maxFactContentCharacters,
  normalizeEntityRefs,
  proposeInferredCorrelation,
  recognizedEntityKinds
} from "../src/facts.js";
import type { FactRecord, HubDataset } from "../src/types.js";

// Org-Mind keystone — the FactRecord truth ontology. This suite pins EVERY truth-hygiene invariant
// from ORG_MIND_STRATEGY section 7:
//   INV1 the hub never decides what is true (confirmed vs inferred is STRUCTURALLY distinct),
//   INV2 pure/deterministic, append-only via invalidAt, never delete,
//   INV3 entityType is an OPEN string with an advisory recognized-kinds registry,
//   + the secret/oversize write-seam hygiene.
// All pure-supersession/count/determinism tests run over createEmptyDataset() (NEVER the demo
// dataset, which seeds facts) and use a fixed clock so createdAt/invalidAt are deterministic.

const FIXED_NOW = "2026-06-27T12:00:00.000Z";
const WS = "ws-fact-suite";
const PROJ = "proj-fact-suite";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(FIXED_NOW));
});
afterEach(() => {
  vi.useRealTimers();
});

/** A hand-built fact (bypasses createFactRecord) so tests can set provenance/invalidAt/id directly. */
function rawFact(overrides: Partial<FactRecord> = {}): FactRecord {
  return {
    id: overrides.id ?? "00000000-0000-4000-8000-000000000001",
    workspaceId: overrides.workspaceId ?? WS,
    projectId: "projectId" in overrides ? overrides.projectId : PROJ,
    scope: overrides.scope ?? (("projectId" in overrides ? overrides.projectId : PROJ) ? "project" : "global"),
    entityType: overrides.entityType ?? "deal",
    entityId: overrides.entityId ?? "deal-001",
    predicate: overrides.predicate ?? "stage",
    value: overrides.value ?? "negotiation",
    source: overrides.source ?? "agent",
    confidence: overrides.confidence ?? 0.8,
    provenance: overrides.provenance,
    validAt: overrides.validAt,
    invalidAt: overrides.invalidAt,
    supersedes: overrides.supersedes,
    createdAt: overrides.createdAt ?? FIXED_NOW
  };
}

describe("createFactRecord", () => {
  it("mints a fully-formed confirmed fact with the expected defaults", () => {
    const fact = createFactRecord({
      workspaceId: WS,
      projectId: PROJ,
      entityType: "deal",
      entityId: "deal-001",
      predicate: "stage",
      value: "negotiation"
    });
    expect(fact.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(fact.createdAt).toBe(FIXED_NOW);
    expect(fact.source).toBe("agent"); // default
    expect(fact.confidence).toBe(0.72); // knob memory.defaultConfidence
    expect(fact.provenance).toBe("confirmed"); // INV1: the only mint path always confirms
    expect(fact.entityType).toBe("deal");
    expect(fact.value).toBe("negotiation");
  });

  it.each([
    [undefined, "global"],
    [PROJ, "project"]
  ])("derives scope from projectId=%s → %s", (projectId, expected) => {
    const fact = createFactRecord({
      workspaceId: WS,
      projectId: projectId as string | undefined,
      entityType: "person",
      entityId: "p1",
      predicate: "role",
      value: "buyer"
    });
    expect(fact.scope).toBe(expected);
    expect(fact.projectId).toBe(projectId);
  });

  it.each(["agent", "document", "human", "integration"] as const)("round-trips source %s", (source) => {
    const fact = createFactRecord({
      workspaceId: WS,
      entityType: "account",
      entityId: "a1",
      predicate: "tier",
      value: "enterprise",
      source
    });
    expect(fact.source).toBe(source);
  });

  it("honors an explicit confidence + validAt", () => {
    const fact = createFactRecord({
      workspaceId: WS,
      entityType: "ticket",
      entityId: "t1",
      predicate: "priority",
      value: "high",
      confidence: 0.99,
      validAt: "2026-01-01T00:00:00.000Z"
    });
    expect(fact.confidence).toBe(0.99);
    expect(fact.validAt).toBe("2026-01-01T00:00:00.000Z");
  });

  it("carries an optional sourceReceiptId grounding pointer (undefined by default)", () => {
    const ungrounded = createFactRecord({
      workspaceId: WS,
      entityType: "deal",
      entityId: "d1",
      predicate: "stage",
      value: "won"
    });
    expect(ungrounded.sourceReceiptId).toBeUndefined();

    const grounded = createFactRecord({
      workspaceId: WS,
      entityType: "deal",
      entityId: "d1",
      predicate: "stage",
      value: "won",
      sourceReceiptId: "11111111-1111-4111-8111-111111111111"
    });
    expect(grounded.sourceReceiptId).toBe("11111111-1111-4111-8111-111111111111");
  });

  it("throws on an oversized value with an exact message", () => {
    const value = "x".repeat(maxFactContentCharacters + 1);
    expect(() =>
      createFactRecord({ workspaceId: WS, entityType: "deal", entityId: "d1", predicate: "note", value })
    ).toThrow(/exceeds \d+ characters/);
  });

  it("throws on a secret-looking value with an exact message", () => {
    expect(() =>
      createFactRecord({
        workspaceId: WS,
        entityType: "account",
        entityId: "a1",
        predicate: "api_key",
        value: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"
      })
    ).toThrow(/secret-looking material/);
  });

  it("does NOT over-reject a procedure-shaped value (numbered steps are valid fact content)", () => {
    expect(() =>
      createFactRecord({
        workspaceId: WS,
        entityType: "deal",
        entityId: "d1",
        predicate: "onboarding_steps",
        value: "1. run x\n2. deploy y\n3. verify z"
      })
    ).not.toThrow();
  });

  it("INV3: accepts an unrecognized entityType (open string, not a closed CRM schema)", () => {
    const fact = createFactRecord({
      workspaceId: WS,
      entityType: "unicorn",
      entityId: "u1",
      predicate: "horn_length",
      value: "long"
    });
    expect(fact.entityType).toBe("unicorn");
  });
});

describe("findLiveFactsByEntity", () => {
  it("matches a live fact for the triple within scope", () => {
    const dataset = createEmptyDataset();
    const live = rawFact({ id: "f-live" });
    dataset.facts.push(live);
    const found = findLiveFactsByEntity(dataset, "deal", "deal-001", "stage", WS, PROJ);
    expect(found.map((f) => f.id)).toEqual(["f-live"]);
  });

  it.each([
    ["invalidAt-stamped", rawFact({ id: "f", invalidAt: FIXED_NOW })],
    ["other workspace", rawFact({ id: "f", workspaceId: "ws-other" })],
    ["other project", rawFact({ id: "f", projectId: "proj-other", scope: "project" })],
    ["other entityId", rawFact({ id: "f", entityId: "deal-999" })],
    ["other predicate", rawFact({ id: "f", predicate: "owner" })],
    ["other entityType", rawFact({ id: "f", entityType: "account" })]
  ])("excludes a %s record", (_label, fact) => {
    const dataset = createEmptyDataset();
    dataset.facts.push(fact);
    expect(findLiveFactsByEntity(dataset, "deal", "deal-001", "stage", WS, PROJ)).toEqual([]);
  });

  it("returns [] on an empty dataset", () => {
    expect(findLiveFactsByEntity(createEmptyDataset(), "deal", "deal-001", "stage", WS, PROJ)).toEqual([]);
  });
});

describe("applyFactSupersession (INV1 + INV2)", () => {
  it("a confirmed fact retires a live prior of the same triple", () => {
    const dataset = createEmptyDataset();
    const prior = rawFact({ id: "prior", provenance: "confirmed", value: "old" });
    dataset.facts.push(prior);
    const next = rawFact({ id: "next", provenance: "confirmed", value: "new", createdAt: FIXED_NOW });
    const retired = applyFactSupersession(dataset, next);
    expect(retired).toEqual(["prior"]);
    expect(prior.invalidAt).toBe(FIXED_NOW); // append-only: retired, NOT deleted
    expect(next.supersedes).toEqual(["prior"]);
    expect(dataset.facts).toHaveLength(1); // applyFactSupersession does NOT push the new fact
  });

  it("self-supersede is a no-op (same id, replay determinism)", () => {
    const dataset = createEmptyDataset();
    const fact = rawFact({ id: "same", provenance: "confirmed" });
    dataset.facts.push(fact);
    expect(applyFactSupersession(dataset, fact)).toEqual([]);
    expect(fact.invalidAt).toBeUndefined();
  });

  it("a different triple retires nothing", () => {
    const dataset = createEmptyDataset();
    const prior = rawFact({ id: "prior", predicate: "owner" });
    dataset.facts.push(prior);
    const next = rawFact({ id: "next", predicate: "stage" });
    expect(applyFactSupersession(dataset, next)).toEqual([]);
    expect(prior.invalidAt).toBeUndefined();
  });

  it("INV1 GATE: an inferred fact retires NOTHING (a guess must never overwrite confirmed truth)", () => {
    const dataset = createEmptyDataset();
    const confirmed = rawFact({ id: "confirmed-prior", provenance: "confirmed" });
    dataset.facts.push(confirmed);
    const guess = rawFact({ id: "guess", provenance: "inferred", value: "maybe" });
    expect(applyFactSupersession(dataset, guess)).toEqual([]);
    expect(confirmed.invalidAt).toBeUndefined();
    expect(guess.supersedes).toBeUndefined();
  });

  it("INV1 COALESCE: a confirmed fact retires an undefined-provenance (legacy) prior", () => {
    const dataset = createEmptyDataset();
    const legacy = rawFact({ id: "legacy", provenance: undefined });
    dataset.facts.push(legacy);
    const next = rawFact({ id: "next", provenance: "confirmed" });
    expect(applyFactSupersession(dataset, next)).toEqual(["legacy"]);
    expect(legacy.invalidAt).toBe(FIXED_NOW);
  });

  it("a confirmed fact retires an inferred prior (confirmed truth supersedes a guess)", () => {
    const dataset = createEmptyDataset();
    const guessPrior = rawFact({ id: "guess-prior", provenance: "inferred" });
    dataset.facts.push(guessPrior);
    const next = rawFact({ id: "next", provenance: "confirmed" });
    expect(applyFactSupersession(dataset, next)).toEqual(["guess-prior"]);
    expect(guessPrior.invalidAt).toBe(FIXED_NOW);
  });

  it("retires multiple live priors at once", () => {
    const dataset = createEmptyDataset();
    const p1 = rawFact({ id: "p1" });
    const p2 = rawFact({ id: "p2" });
    dataset.facts.push(p1, p2);
    const next = rawFact({ id: "next" });
    expect(applyFactSupersession(dataset, next).sort()).toEqual(["p1", "p2"]);
    expect(p1.invalidAt).toBe(FIXED_NOW);
    expect(p2.invalidAt).toBe(FIXED_NOW);
  });

  it("isolates by project scope (a prior in another project is untouched)", () => {
    const dataset = createEmptyDataset();
    const otherProject = rawFact({ id: "other", projectId: "proj-other", scope: "project" });
    dataset.facts.push(otherProject);
    const next = rawFact({ id: "next", projectId: PROJ });
    expect(applyFactSupersession(dataset, next)).toEqual([]);
    expect(otherProject.invalidAt).toBeUndefined();
  });

  it("is deterministic: a second application re-derives identical state", () => {
    const dataset = createEmptyDataset();
    const prior = rawFact({ id: "prior" });
    dataset.facts.push(prior);
    const next = rawFact({ id: "next" });
    const first = applyFactSupersession(dataset, next);
    const snapshot = JSON.stringify(dataset.facts);
    const second = applyFactSupersession(dataset, next); // prior now retired ⇒ no live priors
    expect(first).toEqual(["prior"]);
    expect(second).toEqual([]);
    expect(JSON.stringify(dataset.facts)).toBe(snapshot);
    expect(next.supersedes).toEqual(["prior"]); // unchanged on the idempotent second pass
  });
});

describe("recognizedEntityKinds / isRecognizedEntityKind (INV3)", () => {
  it.each([...recognizedEntityKinds])("recognizes %s", (kind) => {
    expect(isRecognizedEntityKind(kind)).toBe(true);
  });

  it("returns false for an unrecognized kind (the registry is advisory, not a gate)", () => {
    expect(isRecognizedEntityKind("unicorn")).toBe(false);
  });
});

describe("assertSafeFactValue (write-seam hygiene)", () => {
  it("throws on secret material", () => {
    expect(() => assertSafeFactValue("sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx", "token")).toThrow(
      /secret-looking material/
    );
  });

  it("throws on oversize content with a regex-matchable message", () => {
    expect(() => assertSafeFactValue("x".repeat(maxFactContentCharacters + 1), "p")).toThrow(/exceeds \d+ characters/);
  });

  it("does NOT throw on a procedure-shaped value", () => {
    expect(() => assertSafeFactValue("1. run x\n2. deploy y\n3. verify z", "steps")).not.toThrow();
  });

  it("does NOT throw on a normal triple value", () => {
    expect(() => assertSafeFactValue("Acme Corp", "company_name")).not.toThrow();
  });
});

describe("detectFactConflicts", () => {
  it("flags a residual conflict (>1 live fact for the same triple, chokepoint bypassed)", () => {
    const dataset = createEmptyDataset();
    dataset.facts.push(rawFact({ id: "a", value: "v1" }), rawFact({ id: "b", value: "v2" }));
    const clusters = detectFactConflicts(dataset);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.facts.map((f) => f.id).sort()).toEqual(["a", "b"]);
    expect(clusters[0]!.entityType).toBe("deal");
    expect(clusters[0]!.predicate).toBe("stage");
  });

  it("reports no conflict once one of the pair is superseded", () => {
    const dataset = createEmptyDataset();
    const a = rawFact({ id: "a" });
    dataset.facts.push(a, rawFact({ id: "b" }));
    a.invalidAt = FIXED_NOW; // retire one
    expect(detectFactConflicts(dataset)).toEqual([]);
  });

  it.each([
    ["empty dataset", [] as FactRecord[]],
    ["single live fact", [rawFact({ id: "solo" })]]
  ])("returns [] for %s", (_label, facts) => {
    const dataset = createEmptyDataset();
    dataset.facts.push(...facts);
    expect(detectFactConflicts(dataset)).toEqual([]);
  });
});

describe("INV1 consumption: structural distinctness at the retrieval surface", () => {
  function searchScope() {
    return { workspaceId: WS, projectId: PROJ, actorId: "agent-fact-suite", surface: "codex" as const };
  }

  function createAuthenticatedFactDataset(): HubDataset {
    const dataset = createEmptyDataset();
    dataset.workspaces.push({
      id: WS,
      ownerId: "user-fact-suite",
      slug: "fact-suite",
      name: "Fact Suite",
      createdAt: FIXED_NOW
    });
    dataset.actors.push({
      id: "agent-fact-suite",
      workspaceId: WS,
      projectId: PROJ,
      ownerId: "user-fact-suite",
      surface: "codex",
      label: "Fact Suite Agent",
      runtimeFamily: "coding-agent",
      connectionMode: "cli",
      capabilities: ["context-read"],
      displayName: "Fact Suite Agent"
    });
    return dataset;
  }

  it("federates a confirmed fact and stamps metadata.provenance", () => {
    const dataset = createAuthenticatedFactDataset();
    dataset.facts.push(rawFact({ id: "11111111-1111-4111-8111-111111111111", provenance: "confirmed" }));
    const records = buildSearchableRecords(dataset, searchScope(), new Date(FIXED_NOW));
    const factRecords = records.filter((r) => r.resourceKind === "fact");
    expect(factRecords).toHaveLength(1);
    expect(factRecords[0]!.metadata?.provenance).toBe("confirmed");
  });

  it("does NOT federate an inferred fact (the guess never surfaces as truth)", () => {
    const dataset = createAuthenticatedFactDataset();
    dataset.facts.push(rawFact({ id: "22222222-2222-4222-8222-222222222222", provenance: "inferred" }));
    const records = buildSearchableRecords(dataset, searchScope(), new Date(FIXED_NOW));
    expect(records.filter((r) => r.resourceKind === "fact")).toEqual([]);
  });

  it("treats an undefined-provenance (legacy) fact as confirmed and federates it", () => {
    const dataset = createAuthenticatedFactDataset();
    dataset.facts.push(rawFact({ id: "33333333-3333-4333-8333-333333333333", provenance: undefined }));
    const records = buildSearchableRecords(dataset, searchScope(), new Date(FIXED_NOW));
    const factRecords = records.filter((r) => r.resourceKind === "fact");
    expect(factRecords).toHaveLength(1);
    expect(factRecords[0]!.metadata?.provenance).toBe("confirmed");
  });
});

describe("proposeInferredCorrelation (INV1: the hub suggests, never records)", () => {
  it("returns a distinct inferred-correlation shape, NOT a FactRecord", () => {
    const correlation = proposeInferredCorrelation({
      workspaceId: WS,
      projectId: PROJ,
      entityType: "person",
      entityId: "p1",
      predicate: "works_at",
      value: "Acme",
      confidence: 0.4,
      rationale: "co-occurs in 3 receipts"
    });
    expect(correlation.kind).toBe("inferred-correlation");
    expect(correlation.proposedAt).toBe(FIXED_NOW);
    expect(correlation.rationale).toBe("co-occurs in 3 receipts");
    // Structural distinctness: it has no `source`/`scope`/`createdAt`/`id` — a FactRecord shape —
    // so it cannot be appended as truth. TypeScript also forbids appendFact(correlation): the
    // `kind` discriminator makes it non-assignable to FactRecord (compile-time, enforced by tsc).
    expect("source" in correlation).toBe(false);
    expect("createdAt" in correlation).toBe(false);
  });
});

describe("assertStorableFact (INV1 write chokepoint)", () => {
  it("rejects a fact flagged provenance:inferred with an exact message", () => {
    expect(() => assertStorableFact(rawFact({ provenance: "inferred" }))).toThrow(
      /Cannot store a fact with provenance "inferred".*proposeInferredCorrelation/
    );
  });

  it.each([["confirmed", "confirmed"], ["absent", undefined]] as const)(
    "passes a %s-provenance fact",
    (_label, provenance) => {
      expect(() => assertStorableFact(rawFact({ provenance }))).not.toThrow();
    }
  );
});

describe("appendFact rejects inferred at the store chokepoint (INV1 closed at the source)", () => {
  // The two read-side gates (retrieval/records, context/bundle) are defense-in-depth; the real
  // guarantee is that an inferred fact can NEVER enter dataset.facts, so NO reader — including the
  // promotion/share ladder (sharing/targets) and goal-link surfaces (goals.ts) — can surface a
  // guess as recorded truth.
  it("InMemoryHubStore.appendFact throws on a provenance:inferred fact and stores nothing", () => {
    const store = new InMemoryHubStore(createEmptyDataset());
    expect(() => store.appendFact(rawFact({ id: "00000000-0000-4000-8000-0000000000ff", provenance: "inferred" }))).toThrow(
      /Cannot store a fact with provenance "inferred"/
    );
    expect(store.snapshot().facts.some((f) => f.id === "00000000-0000-4000-8000-0000000000ff")).toBe(false);
  });

  it("InMemoryHubStore.appendFact accepts a confirmed fact (the only storable provenance)", () => {
    const store = new InMemoryHubStore(createEmptyDataset());
    const fact = createFactRecord({ workspaceId: WS, projectId: PROJ, entityType: "deal", entityId: "d9", predicate: "stage", value: "won" });
    expect(() => store.appendFact(fact)).not.toThrow();
    expect(store.snapshot().facts.some((f) => f.id === fact.id && f.provenance === "confirmed")).toBe(true);
  });
});

describe("createFactRecord validAt is backdating-only (INV2: transaction-time supersession)", () => {
  // With a fixed clock at FIXED_NOW, supersession retires a prior at the new record's createdAt.
  // A strictly-FUTURE validAt would retire the still-current prior before the new fact takes
  // effect — a truth gap — so it is rejected; a past/now validAt (backdating) is accepted.
  it("rejects a strictly-future validAt with an exact message", () => {
    expect(() =>
      createFactRecord({ workspaceId: WS, entityType: "deal", entityId: "d1", predicate: "stage", value: "won", validAt: "2026-12-01T00:00:00.000Z" })
    ).toThrow(/validAt 2026-12-01T00:00:00\.000Z is in the future.*cannot schedule one/);
  });

  it.each([
    ["a past date", "2026-01-01T00:00:00.000Z"],
    ["exactly now", FIXED_NOW]
  ])("accepts %s as a backdated validAt", (_label, validAt) => {
    const fact = createFactRecord({ workspaceId: WS, entityType: "deal", entityId: "d1", predicate: "stage", value: "won", validAt });
    expect(fact.validAt).toBe(validAt);
    expect(fact.provenance).toBe("confirmed");
  });

  it("a backdated fact still transaction-time-supersedes a live prior (no premature retirement gap)", () => {
    const dataset = createEmptyDataset();
    const prior = createFactRecord({ workspaceId: WS, projectId: PROJ, entityType: "deal", entityId: "d1", predicate: "stage", value: "negotiation" });
    dataset.facts.push(prior);
    const next = createFactRecord({ workspaceId: WS, projectId: PROJ, entityType: "deal", entityId: "d1", predicate: "stage", value: "won", validAt: "2026-03-01T00:00:00.000Z" });
    const retired = applyFactSupersession(dataset, next);
    expect(retired).toEqual([prior.id]);
    expect(prior.invalidAt).toBe(FIXED_NOW); // retired at transaction time, not the backdated validAt
  });
});

describe("normalizeEntityRefs (Tier-2 grounding rail)", () => {
  it("returns [] for non-array / nullish / scalar input (tolerant, never throws)", () => {
    expect(normalizeEntityRefs(undefined)).toEqual([]);
    expect(normalizeEntityRefs(null)).toEqual([]);
    expect(normalizeEntityRefs("deal:1")).toEqual([]);
    // a single object is not an array — the rail only accepts a list of refs
    expect(normalizeEntityRefs({ entityType: "deal", entityId: "1" })).toEqual([]);
  });

  it("keeps well-formed refs and trims whitespace", () => {
    expect(normalizeEntityRefs([{ entityType: "  deal ", entityId: " acme-1 " }])).toEqual([
      { entityType: "deal", entityId: "acme-1" }
    ]);
  });

  it("drops empty/whitespace/non-string fields and non-object items", () => {
    expect(
      normalizeEntityRefs([
        { entityType: "deal", entityId: "" },
        { entityType: "", entityId: "x" },
        { entityType: "   ", entityId: "y" },
        { entityType: "deal", entityId: 5 },
        "not-an-object",
        null,
        { entityType: "account", entityId: "a1" }
      ])
    ).toEqual([{ entityType: "account", entityId: "a1" }]);
  });

  it("dedupes by (entityType, entityId), preserving first-seen order", () => {
    expect(
      normalizeEntityRefs([
        { entityType: "deal", entityId: "1" },
        { entityType: "deal", entityId: "1" },
        { entityType: "deal", entityId: "2" },
        { entityType: "person", entityId: "1" }
      ])
    ).toEqual([
      { entityType: "deal", entityId: "1" },
      { entityType: "deal", entityId: "2" },
      { entityType: "person", entityId: "1" }
    ]);
  });

  it("keeps delimiter-adjacent refs distinct (no naive string-join key collision)", () => {
    // ("a b","c") and ("a","b c") must NOT collapse to one — the regression that motivated a
    // structured dedupe key.
    expect(
      normalizeEntityRefs([
        { entityType: "a b", entityId: "c" },
        { entityType: "a", entityId: "b c" }
      ])
    ).toHaveLength(2);
  });

  it("caps at maxEntityRefsPerCall", () => {
    const many = Array.from({ length: maxEntityRefsPerCall + 10 }, (_, i) => ({ entityType: "deal", entityId: `d${i}` }));
    expect(normalizeEntityRefs(many)).toHaveLength(maxEntityRefsPerCall);
  });

  it("drops a ref whose field exceeds the length bound", () => {
    const huge = "x".repeat(300);
    expect(normalizeEntityRefs([{ entityType: "deal", entityId: huge }])).toEqual([]);
    expect(normalizeEntityRefs([{ entityType: huge, entityId: "1" }])).toEqual([]);
  });
});
