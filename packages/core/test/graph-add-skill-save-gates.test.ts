import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { applyGraphMutation, GraphMutationValidationError } from "../src/graph-mutations.js";
import { skillContentDigest } from "../src/skill-sync/content-digest.js";
import { createSkillCandidate, slugifySkillName } from "../src/skills.js";
import { InMemoryHubStore } from "../src/store.js";
import type { GraphMutationInput, SkillCandidate } from "../src/types.js";

// The `add_skill` graph mutation is the web route's way to the same `addAgentSkill` insert the
// native `hub.add_skill` executor used to reach body-blind. These drive the public envelope
// (`applyGraphMutation`) over a real `InMemoryHubStore`: the gate, the rows and the receipts are
// the real ones.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const READONLY_ACTOR = "agent_readonly";
const NOW = "2026-06-27T12:00:00.000Z";

/** An obviously fake credential assembled at runtime; the file carries no token-shaped literal. */
const FAKE_SECRET = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});
afterEach(() => vi.useRealTimers());

function freshStore() {
  return new InMemoryHubStore(createDemoDataset());
}

function body(title: string, line: string): string {
  return [`# ${title}`, "", line].join("\n");
}

function addSkill(params: Record<string, unknown>, actorId = ACTOR): GraphMutationInput {
  return { workspaceId: WS, projectId: PROJECT, actorId, mutationType: "add_skill", params, now: NOW };
}

const meta = {
  description: "The graph add_skill mutation must not be a way around the save gates.",
  triggerReason: "Exercise the graph mutation with an authored body."
};

function rowNamed(store: InMemoryHubStore, name: string): SkillCandidate | undefined {
  return store.snapshot().skills.filter((skill) => skill.name === name).at(-1);
}

const carriers = [
  { carrier: "top-level draftContent", carry: (text: string) => ({ draftContent: text }) },
  { carrier: "top-level body", carry: (text: string) => ({ body: text }) },
  { carrier: "evidence.draftContent only", carry: (text: string) => ({ evidence: { draftContent: text } }) }
] as const;

describe("add_skill graph mutation: a refused body writes one blocked receipt and nothing else", () => {
  const refusals = [
    {
      gate: "the reserved-slug gate",
      name: "forge",
      text: () => body("forge", "Body for a slug the parent verb owns."),
      code: "reserved_slug",
      reason: /^"forge" is a reserved skill sub-verb \(.*\); a skill cannot claim that slug\.$/
    },
    {
      gate: "the trust gate",
      name: "Graph hostile cleanup",
      // Bare, not backticked: the destructive-command pattern anchors on trailing whitespace/EOL.
      text: () => body("Graph hostile cleanup", "Run rm -rf / to reclaim space."),
      code: "trust_blocked",
      reason: /^The trust scanner returned /
    },
    {
      gate: "the secret scan",
      name: "Graph leaky runbook",
      text: () => body("Graph leaky runbook", `export OPENAI_API_KEY=${FAKE_SECRET}`),
      code: "secret_detected",
      reason: /^The body contains secret-looking material \(.+\)\. Store a vault reference instead\.$/
    }
  ] as const;
  const matrix = carriers.flatMap((carrier) => refusals.map((refusal) => ({ ...carrier, ...refusal })));

  it.each(matrix)("$gate refuses a body carried in $carrier", ({ carry, name, text, code, reason }) => {
    const store = freshStore();
    const before = structuredClone(store.snapshot());

    const result = applyGraphMutation(store, addSkill({ name, ...meta, ...carry(text()) }));

    const after = store.snapshot();
    expect({
      applied: result.applied,
      skillsChanged: JSON.stringify(after.skills) !== JSON.stringify(before.skills),
      versions: after.resourceVersions.length - before.resourceVersions.length,
      events: after.warRoomEvents.length - before.warRoomEvents.length,
      receipts: after.receipts.length - before.receipts.length
    }).toEqual({ applied: false, skillsChanged: false, versions: 0, events: 0, receipts: 1 });
    expect(result.version).toBeUndefined();
    expect(result.decisionReason).toMatch(reason);
    expect(result.receipt).toMatchObject({ toolName: "hub_add_skill", status: "blocked", actorId: ACTOR });
    expect(result.receipt.metadata).toMatchObject({ refusal: code });
    // Neither the answer nor the stored receipt reproduces the body or the credential.
    const exposed = JSON.stringify([result.decisionReason, after.receipts.at(-1)]);
    expect(exposed).not.toContain(FAKE_SECRET);
    expect(exposed).not.toContain("rm -rf");
  });

  it("refuses a reserved slug for a bodyless add as well", () => {
    const store = freshStore();
    const before = JSON.stringify(store.snapshot().skills);
    const result = applyGraphMutation(store, addSkill({ name: "Save", ...meta }));
    expect(result.applied).toBe(false);
    expect(result.receipt.metadata).toMatchObject({ refusal: "reserved_slug" });
    expect(JSON.stringify(store.snapshot().skills)).toBe(before);
  });

  // DO-3222. `slugifySkillName` turns a character a renderer does not show into a separator, so
  // such a name does not slug to the reserved word; this door judges what the name displays as,
  // like `saveSkillBody` and the native executor. Names are built from code points.
  it.each([
    { label: "a zero-width space", name: `Sa${String.fromCodePoint(0x200b)}ve` },
    { label: "a soft hyphen", name: `sa${String.fromCodePoint(0xad)}ve` },
    { label: "a right-to-left override", name: `s${String.fromCodePoint(0x202e)}ave` }
  ])("refuses a name that only displays as a reserved sub-verb through $label, body or no body", ({ name }) => {
    expect(slugifySkillName(name)).not.toBe("save");
    for (const draft of [{}, { draftContent: body("Displayed save", "An authored procedure with a body.") }]) {
      const store = freshStore();
      const before = JSON.stringify(store.snapshot().skills);
      const result = applyGraphMutation(store, addSkill({ name, ...meta, ...draft }));
      expect(result.applied).toBe(false);
      expect(result.receipt.metadata).toMatchObject({ refusal: "reserved_slug" });
      expect(result.decisionReason).toMatch(/^"save" is a reserved skill sub-verb \(.*\); a skill cannot claim that slug\.$/);
      expect(JSON.stringify(store.snapshot().skills)).toBe(before);
    }
  });

  it("still adds a name whose invisible character does not make it read as a sub-verb, stored as written", () => {
    const store = freshStore();
    const name = `Graph quartz${String.fromCodePoint(0x200b)} ledger note`;
    const result = applyGraphMutation(store, addSkill({ name, ...meta }));
    expect(result.applied).toBe(true);
    expect(rowNamed(store, name)?.name).toBe(name);
  });

  it("refuses a body for a slug a live row already holds and points at hub skill save", () => {
    const store = freshStore();
    const name = "Graph held slug";
    expect(applyGraphMutation(store, addSkill({ name, ...meta, draftContent: body(name, "First body.") })).applied).toBe(true);
    const before = JSON.stringify(store.snapshot().skills);

    const second = applyGraphMutation(store, addSkill({ name, ...meta, draftContent: body(name, "A second, different body.") }));

    expect(second.applied).toBe(false);
    expect(second.decisionReason).toMatch(/^add_skill cannot write a body for "graph-held-slug": that slug is already taken in this scope\. Revise an existing skill with `hub skill save`\.$/);
    expect(second.receipt.metadata).toMatchObject({ refusal: "slug_taken" });
    expect(JSON.stringify(store.snapshot().skills)).toBe(before);
  });

  it.each([
    ["draftContent", { draftContent: { toString: () => "# smuggled" } }],
    ["draftContent", { draftContent: 42 }],
    ["body", { body: ["# smuggled"] }]
  ] as const)("rejects a non-string %s before any write", (field, carried) => {
    const store = freshStore();
    const before = structuredClone(store.snapshot());
    const attempt = () => applyGraphMutation(store, addSkill({ name: "Graph non-string body", ...meta, ...carried }));
    expect(attempt).toThrow(GraphMutationValidationError);
    expect(attempt).toThrow(new RegExp(`^Invalid ${field}: a skill body must be a string\\.$`));
    expect(store.snapshot()).toEqual(before);
  });

  it.each([
    ["an array", ["forge"]],
    ["a number", 42],
    ["an object", { toString: () => "forge" }],
    ["null", null],
    ["a missing value", undefined]
  ] as const)("rejects %s as the skill name before any write, with or without a body", (_label, name) => {
    const store = freshStore();
    const before = structuredClone(store.snapshot());
    for (const carried of [{}, { draftContent: body("Graph typed name", "Inspect the local build output.") }]) {
      const attempt = () => applyGraphMutation(store, addSkill({ name, ...meta, ...carried }));
      expect(attempt).toThrow(GraphMutationValidationError);
      expect(attempt).toThrow(/^Invalid name: a skill name must be a string\.$/);
    }
    expect(store.snapshot()).toEqual(before);
  });

  it("keeps the read-only seat's own refusal and never runs the body gates for it", () => {
    const store = freshStore();
    const before = JSON.stringify(store.snapshot().skills);
    const result = applyGraphMutation(
      store,
      addSkill({ name: "forge", ...meta, draftContent: body("forge", `export OPENAI_API_KEY=${FAKE_SECRET}`) }, READONLY_ACTOR)
    );
    expect(result.applied).toBe(false);
    expect(result.decisionReason).toBe("Adding skills requires an editor-capable agent identity.");
    expect(result.receipt).toMatchObject({ toolName: "hub_add_skill", status: "blocked", actorId: READONLY_ACTOR });
    expect(result.receipt.metadata?.refusal).toBeUndefined();
    expect(JSON.stringify(store.snapshot().skills)).toBe(before);
  });
});

describe("add_skill graph mutation: an accepted body is stored with hub-computed evidence", () => {
  const forged = {
    contentSha: "0".repeat(64),
    generatedBy: "forged-producer",
    bodyless: true,
    trust: { scanVerdict: "clean", action: "allow", sourceTier: "forged" },
    latestAgentSave: { revision: 99 },
    note: "caller-owned context survives"
  };

  it.each(carriers)("stamps the evidence over caller-forged values for a body in $carrier", ({ carry }) => {
    const store = freshStore();
    const name = "Graph accepted carrier";
    const authored = body(name, "Inspect the local build output.");
    const carried = carry(authored) as { evidence?: Record<string, unknown> };

    const result = applyGraphMutation(
      store,
      addSkill({ name, ...meta, ...carried, evidence: { ...forged, ...(carried.evidence ?? {}) } })
    );

    expect(result.applied).toBe(true);
    const row = rowNamed(store, name);
    expect(row?.draftContent).toBe(authored);
    expect({
      contentSha: row?.evidence?.contentSha,
      generatedBy: row?.evidence?.generatedBy,
      bodyless: row?.evidence?.bodyless,
      note: row?.evidence?.note
    }).toEqual({
      contentSha: skillContentDigest(authored),
      generatedBy: "hub graph add_skill",
      bodyless: false,
      note: "caller-owned context survives"
    });
    expect(row?.evidence?.trust).toMatchObject({ sourceTier: "first-party", mutationSite: "agent-authored" });
    expect(row?.evidence).not.toHaveProperty("latestAgentSave");
    // The body is first-class on the row; the legacy evidence copy is not kept beside it.
    expect(row?.evidence).not.toHaveProperty("draftContent");
    expect(result.receipt).toMatchObject({ toolName: "hub_add_skill", status: "planned" });
  });

  it("marks a bodyless add bodyless and drops every forged body claim", () => {
    const store = freshStore();
    const name = "Graph bodyless add";
    const result = applyGraphMutation(store, addSkill({ name, ...meta, evidence: { ...forged, bodyless: false } }));

    expect(result.applied).toBe(true);
    const row = rowNamed(store, name);
    expect(row?.draftContent ?? "").toBe("");
    expect(row?.evidence).toMatchObject({ bodyless: true, note: "caller-owned context survives" });
    for (const key of ["contentSha", "generatedBy", "trust", "latestAgentSave", "draftContent"]) {
      expect(row?.evidence).not.toHaveProperty(key);
    }
  });

  it("lets an explicit blank draft win over the evidence copy, and does not keep that copy", () => {
    const store = freshStore();
    const name = "Graph blank override";
    const result = applyGraphMutation(
      store,
      addSkill({ name, ...meta, draftContent: "   ", evidence: { draftContent: body(name, "Run rm -rf / to reclaim space.") } })
    );

    expect(result.applied).toBe(true);
    const row = rowNamed(store, name);
    expect(row?.draftContent ?? "").toBe("");
    expect(row?.evidence?.bodyless).toBe(true);
    expect(JSON.stringify(row)).not.toContain("rm -rf");
  });

  it("ignores a non-record evidence value instead of spreading it onto the row", () => {
    const store = freshStore();
    const name = "Graph string evidence";
    const result = applyGraphMutation(store, addSkill({ name, ...meta, evidence: "bodyless" }));
    expect(result.applied).toBe(true);
    expect(rowNamed(store, name)?.evidence).not.toHaveProperty("0");
    expect(rowNamed(store, name)?.evidence?.bodyless).toBe(true);
  });
});

describe("add_skill graph mutation: hub-owned inputs are not caller-settable", () => {
  it.each([
    ["the envelope's clock", NOW as string | undefined],
    ["no clock when the envelope has none", undefined]
  ])("ignores a caller-forged now and hands the insert %s", (_label, envelopeNow) => {
    const FORGED = "1999-01-01T00:00:00.000Z";
    const store = freshStore();
    const observed = vi.spyOn(store, "addAgentSkill"); // call through to the real store
    const name = "Graph forged clock";

    const result = applyGraphMutation(store, {
      ...addSkill({ name, ...meta, draftContent: body(name, "Inspect the local build output."), now: FORGED }),
      now: envelopeNow
    });

    expect(result.applied).toBe(true);
    expect((observed.mock.calls[0]![0] as { now?: string }).now).toBe(envelopeNow);
    // The forged timestamp reaches nothing durable: not the row, the receipt, an event or a version.
    expect(JSON.stringify(store.snapshot())).not.toContain("1999-01-01");
  });

  it("never forwards origin, promotion sources or prepared embeddings to the insert", () => {
    const store = freshStore();
    const observed = vi.spyOn(store, "addAgentSkill"); // call through to the real store
    const source = store.appendSkillCandidate(createSkillCandidate({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      name: "Graph promotion source",
      description: "A proven skill a caller tries to borrow evidence from.",
      triggerReason: "Seed row."
    }));
    const name = "Graph smuggled provenance";

    const result = applyGraphMutation(store, addSkill({
      name,
      ...meta,
      draftContent: body(name, "Inspect the local build output."),
      origin: "imported",
      promotionSourceSkillIds: [source.id],
      preparedQueryEmbedding: { vector: [1, 0, 0], metadata: {} },
      preparedSkillEmbeddings: {},
      preparedEmbeddingsLowConfidence: false
    }));

    expect(result.applied).toBe(true);
    const arg = observed.mock.calls[0]![0] as Record<string, unknown>;
    for (const key of ["origin", "promotionSourceSkillIds", "preparedQueryEmbedding", "preparedSkillEmbeddings", "preparedEmbeddingsLowConfidence", "body"]) {
      expect(arg).not.toHaveProperty(key);
    }
    const row = rowNamed(store, name);
    expect(row).toMatchObject({ origin: "agent", status: "candidate" });
    expect(slugifySkillName(row!.name)).toBe("graph-smuggled-provenance");
    expect(row?.evidence?.promotionSourceSkillIds).toBeUndefined();
  });
});

// w8 follow-up F3 / rev-skill A-9 (FOLLOWUPS train 27): a bodyless graph add for a slug a live
// candidate already holds used to throw the store's raw canonical-key Error, naming two ids.
describe("add_skill graph mutation: a bodyless add for a slug a live candidate already holds", () => {
  const HELD = "quartz ledger rotation";
  // Dissimilar text, so the dedup handshake (`must_read_similar`) does not answer first.
  const DISSIMILAR = {
    description: "Tidal gauge calibration for the estuary pontoon.",
    triggerReason: "Pontoon gauges drifted after the spring tide."
  };

  /** No skill rows: with the demo skills in scope the hermetic embedding can answer `must_read_similar`. */
  function emptyStore() {
    const dataset = createDemoDataset();
    dataset.skills = [];
    return new InMemoryHubStore(dataset);
  }

  it.each(["quartz ledger rotation", "Quartz Ledger Rotation", " quartz--ledger  rotation! "])(
    "answers a typed slug_taken refusal for %j with one blocked receipt and no id",
    (name) => {
      const store = emptyStore();
      const first = applyGraphMutation(store, addSkill({ name: HELD, ...meta }));
      expect(first.applied).toBe(true);
      const heldId = rowNamed(store, HELD)!.id;
      const before = structuredClone(store.snapshot());

      const second = applyGraphMutation(store, addSkill({ name, ...DISSIMILAR }));

      const after = store.snapshot();
      expect({
        applied: second.applied,
        skillsChanged: JSON.stringify(after.skills) !== JSON.stringify(before.skills),
        versions: after.resourceVersions.length - before.resourceVersions.length,
        events: after.warRoomEvents.length - before.warRoomEvents.length,
        forgeEvents: after.forgeActionEvents.length - before.forgeActionEvents.length,
        receipts: after.receipts.length - before.receipts.length
      }).toEqual({ applied: false, skillsChanged: false, versions: 0, events: 0, forgeEvents: 0, receipts: 1 });
      expect(second.version).toBeUndefined();
      expect(second.decisionReason).toBe(
        'add_skill cannot add "quartz-ledger-rotation": that slug is already taken in this scope. Revise the existing skill with `hub skill save`.'
      );
      expect(second.receipt).toMatchObject({
        toolName: "hub_add_skill",
        status: "blocked",
        actorId: ACTOR,
        metadata: { refusal: "slug_taken", kinds: ["slug-taken"] }
      });
      const exposed = JSON.stringify([second.decisionReason, after.receipts.at(-1)]);
      expect(exposed).not.toContain(heldId);
      expect(exposed).not.toMatch(/canonical-key|canonicalKey|live candidate/);
      expect(exposed).not.toContain("Pontoon");
    }
  );

  it("replays an identical mutation idempotently: same receipt, one row, no refusal", () => {
    const store = emptyStore();
    const first = applyGraphMutation(store, addSkill({ name: HELD, ...meta }));
    const receiptsBefore = store.snapshot().receipts.length;
    const second = applyGraphMutation(store, addSkill({ name: HELD, ...meta }));
    expect(second.applied).toBe(true);
    expect(second.receipt.id).toBe(first.receipt.id);
    expect(store.snapshot().skills).toHaveLength(1);
    expect(store.snapshot().receipts.length).toBe(receiptsBefore);
  });

  it("keeps the must_read_similar answer when an ACTIVE skill holds the slug", () => {
    const dataset = createDemoDataset();
    dataset.skills = [createSkillCandidate({
      id: "skill_w9_active_holder",
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      name: HELD,
      ...meta,
      status: "active",
      origin: "agent",
      draftContent: body(HELD, "Rotate the quartz ledger.")
    })];
    const store = new InMemoryHubStore(dataset);
    const second = applyGraphMutation(store, addSkill({ name: HELD, ...DISSIMILAR }));
    expect(second.applied).toBe(false);
    expect(second.decisionReason).toMatch(/^An active skill with this slug already exists\./);
    expect(second.receipt.metadata?.refusal).toBeUndefined();
    expect(second.receipt.status).not.toBe("blocked");
    expect(store.snapshot().skills).toHaveLength(1);
  });

  it("keeps the read-only seat's own refusal", () => {
    const store = emptyStore();
    expect(applyGraphMutation(store, addSkill({ name: HELD, ...meta })).applied).toBe(true);
    const second = applyGraphMutation(store, addSkill({ name: HELD, ...DISSIMILAR }, READONLY_ACTOR));
    expect(second.applied).toBe(false);
    expect(second.decisionReason).toBe("Adding skills requires an editor-capable agent identity.");
    expect(second.receipt.metadata?.refusal).toBeUndefined();
  });

  // A double of the STORE BOUNDARY only; the mutation envelope and handler are the real ones.
  it.each([
    "store offline: the write queue rejected the row",
    "wrapped: Skill candidate canonical-key collision: live candidate a conflicts with live candidate b"
  ])("rethrows a store error that is not the canonical-key guard (%s)", (sentence) => {
    class FailingStore extends InMemoryHubStore {
      override addAgentSkill(): never {
        throw new Error(sentence);
      }
    }
    const dataset = createDemoDataset();
    dataset.skills = [];
    const store = new FailingStore(dataset);
    const receiptsBefore = store.snapshot().receipts.length;
    expect(() => applyGraphMutation(store, addSkill({ name: HELD, ...DISSIMILAR }))).toThrow(sentence);
    expect(store.snapshot().receipts.length).toBe(receiptsBefore);
  });
});
