import { describe, expect, it } from "vitest";
import { DEFAULT_EMBEDDING_DIMENSIONS, DeterministicEmbeddingProvider } from "../src/embedding.js";
import { buildContextBundle } from "../src/context/bundle.js";
import { createDemoDataset } from "../src/fixtures.js";
import { retrieveForContextWithMem0LiveSearch } from "../src/mem0-live-search.js";
import {
  buildSearchableRecords,
  SearchableRecordsActorRequiredError,
  searchableRecordsActorRequiredMessage
} from "../src/retrieval/records.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { buildRetrievalEmbeddingBackfillCandidates } from "../src/supabase/embedding-backfill.js";
import type { ContextBundleInput } from "../src/types.js";

/**
 * FW-F4, second half. `buildSearchableRecords` returns ZERO records, silently, when called without
 * an actorId: every record is audience-gated on the viewer resolved from `input.actorId`, so an
 * actor-less call resolves an owner-less, role-less viewer and every record fails the gate.
 *
 * Whether that silence is a bug depends on WHO asked, so the precondition lives at the call sites
 * rather than inside the shared builder. This suite pins all three answers:
 *
 *   - the destructive caller REFUSES (embedding-backfill candidate enumeration);
 *   - the read path is already loud one level up (`buildContextBundle` resolves an actor or throws);
 *   - the arm that serves an actor-less frame on purpose keeps serving one (mem0 live search).
 *
 * A blanket throw inside the builder was measured against all three and broke the third: the
 * memory-provider neutrality matrix states "provider absence is a STATE not an error — a
 * RetrievalResult is always served", and two of its rows failed.
 */
const NOW = new Date("2026-07-11T10:00:00.000Z");

const WS = "ws_demo";
const PROJ = "proj_serai";
const ACTOR = "agent_codex";

/** The exact message every actor-precondition guard raises, anchored end to end. */
const BACKFILL_ACTOR_REQUIRED = new RegExp(
  `^${searchableRecordsActorRequiredMessage("buildRetrievalEmbeddingBackfillCandidates")
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`
);

function scope(actorId?: string): ContextBundleInput {
  return {
    workspaceId: WS,
    projectId: PROJ,
    surface: "codex",
    task: "workspace scope and surfaces",
    ...(actorId ? { actorId } : {})
  };
}

function backfillInput(actorId?: string) {
  return {
    store: new InMemoryHubStore(createDemoDataset()),
    workspaceId: WS,
    projectId: PROJ,
    provider: new DeterministicEmbeddingProvider(DEFAULT_EMBEDDING_DIMENSIONS),
    now: NOW,
    ...(actorId ? { actorId } : {})
  };
}

describe("actor-less record assembly", () => {
  it("enumerates zero records without an actor, which is the fact every guard below exists for", () => {
    const dataset = createDemoDataset();
    // Not an assertion that empty is CORRECT — it is the mechanism. The audience gate resolves an
    // owner-less viewer, so nothing is readable. Callers that cannot tell this apart from an
    // empty scope must refuse it themselves.
    expect(buildSearchableRecords(dataset, scope(), NOW)).toEqual([]);
    expect(buildSearchableRecords(dataset, { ...scope(), actorId: "" }, NOW)).toEqual([]);
  });

  it("builds records for a real actor over the same dataset and scope", () => {
    // Falsification for the leg above: the emptiness is the missing actor and nothing else.
    const records = buildSearchableRecords(createDemoDataset(), scope(ACTOR), NOW);
    expect(records.length).toBeGreaterThan(0);
    expect(new Set(records.map((record) => record.sourceKind)).size).toBeGreaterThan(1);
  });
});

describe("embedding-backfill candidate enumeration refuses an actor-less call", () => {
  it("throws a typed error rather than enumerating an empty candidate set", () => {
    // This enumeration IS the truth an authoritativeSource repair reconciles against: every live
    // embedding row absent from it is deleted as an orphan, so a silent zero here GCs the index
    // the pass was asked to repair.
    expect(() => buildRetrievalEmbeddingBackfillCandidates(backfillInput()))
      .toThrow(SearchableRecordsActorRequiredError);
    expect(() => buildRetrievalEmbeddingBackfillCandidates(backfillInput()))
      .toThrow(BACKFILL_ACTOR_REQUIRED);
  });

  it.each([
    ["undefined", undefined],
    ["empty string", ""]
  ])("treats an actorId of %s as absent", (_label, actorId) => {
    // An empty string resolves the same owner-less viewer as an omitted id, so it must be refused
    // the same way rather than pass a truthiness check and enumerate nothing.
    expect(() =>
      buildRetrievalEmbeddingBackfillCandidates({ ...backfillInput(), actorId })
    ).toThrow(BACKFILL_ACTOR_REQUIRED);
  });

  it("carries a stable machine-readable code and name on the thrown error", () => {
    let caught: unknown;
    try {
      buildRetrievalEmbeddingBackfillCandidates(backfillInput());
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SearchableRecordsActorRequiredError);
    expect((caught as SearchableRecordsActorRequiredError).code).toBe("searchable_records_actor_required");
    expect((caught as Error).name).toBe("SearchableRecordsActorRequiredError");
  });

  it("still enumerates candidates for a real actor, so the guard is a precondition not a refusal", () => {
    const candidates = buildRetrievalEmbeddingBackfillCandidates(backfillInput(ACTOR));
    expect(candidates.size).toBeGreaterThan(0);
    expect([...candidates.values()].some((rows) => rows.length > 0)).toBe(true);
  });
});

describe("the read path refuses an unresolvable actor one level above retrieval", () => {
  it("throws from buildContextBundle instead of compiling a zero-evidence frame", () => {
    // Why the builder needs no guard for reads: buildContextBundle resolves an actor from
    // input.actorId or the surface BEFORE retrieval and refuses when neither yields one, then
    // passes the resolved id down. An unknown actor id resolves nothing.
    expect(() => buildContextBundle(createDemoDataset(), { ...scope("agent_does_not_exist") }))
      .toThrow(/actor/i);
  });

  it("compiles a frame with real evidence for a resolvable actor", () => {
    const bundle = buildContextBundle(createDemoDataset(), scope(ACTOR));
    // `bundle.items` is the answer-bearing evidence (`bundle.retrieval` is the summary). A
    // non-empty list is the frame carrying real evidence rather than the audience-gated empty set
    // an actor-less build would have produced.
    expect(bundle.items.length).toBeGreaterThan(0);
  });
});

describe("the mem0 live-search arm keeps serving an actor-less frame", () => {
  it("returns a RetrievalResult with the missing-actor diagnostic instead of throwing", async () => {
    // ADR adr-memory-provider-neutrality-v1 §5: provider absence is a STATE, not an error. This arm
    // deliberately serves a frame for an actor-less input and reports the skip, so a precondition
    // inside buildSearchableRecords would have broken a documented degradation contract to guard a
    // path that buildContextBundle already guards.
    const fetchHits = async () => {
      throw new Error("the external leg must not be reached without an actor");
    };
    const result = await retrieveForContextWithMem0LiveSearch({
      dataset: createDemoDataset(),
      contextInput: { ...scope(), framePurpose: "boot" },
      connection: undefined,
      credentialAvailable: true,
      memoryMode: "mem0",
      fetchHits,
      now: NOW
    });

    expect(Array.isArray(result.items)).toBe(true);
    expect(result.receipt).toBeDefined();
    const diagnostic = result.summary.externalMemory as { status: string; reason?: string };
    expect(diagnostic.status).toBe("skipped");
    expect(diagnostic.reason).toBe("missing-actor");
  });
});
