import { describe, expect, it } from "vitest";
import {
  applyTuningOverrides,
  assertValidTuningOverrideValues,
  assembleTuningKnobs,
  checkKnobValueAgainstBounds,
  DEFAULT_TUNING,
  DEFAULT_TUNING_VERSION,
  getTuningKnob,
  knobBoolean,
  knobNumber,
  knobString,
  knobStringList,
  PROMOTED_TUNING_OVERRIDE_KEYS,
  resolveSkillAdvertisementMode,
  SKILL_ADVERTISEMENT_MODES,
  validateTuningOverrideValues,
  validateTuningRegistry
} from "../src/index.js";
import { defaultMaxFrameTokensForPurpose } from "../src/context/purpose.js";
import { buildDelegationBrief } from "../src/delegation-messages.js";
import { DEFAULT_EMBEDDING_BATCH_CONCURRENCY, DEFAULT_EMBEDDING_RATE_LIMIT_BACKOFF_MS } from "../src/embedding.js";
import { maxMemoryContentCharacters, createMemoryRecord } from "../src/memory.js";
import { DEFAULT_MODE_TTL_MS } from "../src/modes.js";
import { DEFAULT_DOCUMENT_GRAPH_MAX_NODES, createDocumentLineDiff } from "../src/documents/internal.js";
import { RECENCY_CONFIGS } from "../src/recency.js";
import { shareGrantTtlMs, maxShareGrantTtlMs } from "../src/sharing/audience.js";
import { sourceTokenMultipliers } from "../src/tokenizer.js";
import { policyTtlKnobs } from "../src/tuning/knobs/policy-ttl.js";
import type { HubTuning, HubTuningKnob, HubTuningKnobBounds, WorkflowTask } from "../src/index.js";

function makeKnob(overrides: Partial<HubTuningKnob<unknown>> = {}): HubTuningKnob<unknown> {
  return {
    value: 0.5,
    class: "T",
    mutable: true,
    bounds: { min: 0, max: 1 },
    subsystem: "retrieval",
    rationale: "test knob",
    ...overrides
  };
}

function makeTuning(knobs: Record<string, HubTuningKnob<unknown>>, tuningVersion = "1.2.3"): HubTuning {
  return { tuningVersion, knobs };
}

describe("DEFAULT_TUNING", () => {
  it("validates clean — the standing gate every extraction lane lands behind", () => {
    expect(validateTuningRegistry(DEFAULT_TUNING)).toEqual([]);
  });

  it("is frozen at both levels; the optimizer mutates via overrides, never the literal", () => {
    expect(Object.isFrozen(DEFAULT_TUNING)).toBe(true);
    expect(Object.isFrozen(DEFAULT_TUNING.knobs)).toBe(true);
    expect(DEFAULT_TUNING.tuningVersion).toBe(DEFAULT_TUNING_VERSION);
  });

  it("carries the §3.4 unified pure-semantic boundary exemplar", () => {
    const knob = getTuningKnob("retrieval.pureSemanticBoundary");
    expect(knob.class).toBe("T");
    expect(knob.mutable).toBe(true);
    expect(knob.subsystem).toBe("retrieval");
    expect(knobNumber("retrieval.pureSemanticBoundary")).toBe(0.05);
  });

  it("carries the prompt document injection floor as an optimizer-visible retrieval knob", () => {
    const knob = getTuningKnob("retrieval.promptDocumentInjectionMinScore");
    expect(knob.class).toBe("T");
    expect(knob.mutable).toBe(true);
    expect(knob.subsystem).toBe("retrieval");
    expect(knobNumber("retrieval.promptDocumentInjectionMinScore")).toBe(0.03);
  });

  it("describes only the live authority-demotion ranking legs", () => {
    const rationale = getTuningKnob("retrieval.authorityDemotionEnabled").rationale;

    expect(rationale).toContain("0.15x");
    expect(rationale).toContain("0.5x");
    expect(rationale).toContain("re-sort");
    expect(rationale).toMatch(/only confirmed-provenance facts reach ranking/i);
    expect(rationale).not.toMatch(/inferred|0\.7/i);
  });

  it("wires delegation consumers through DEFAULT_TUNING accessors", () => {
    const task = {
      id: "task_tuning_delegate",
      workspaceId: "ws_test",
      scope: "global",
      kind: "delegation",
      status: "waiting_agent",
      title: "Delegated tuning test",
      actorId: "agent_parent",
      safeInput: {},
      sourceReceiptIds: [],
      createdAt: "2026-06-12T12:00:00.000Z",
      updatedAt: "2026-06-12T12:00:00.000Z"
    } satisfies WorkflowTask;
    expect(defaultMaxFrameTokensForPurpose("delegate", false)).toBe(knobNumber("delegate.contextTokenCap"));
    expect(buildDelegationBrief({ task })).toContain("--ttlMinutes 30");
  });

  it("wires memory consumers through DEFAULT_TUNING accessors", () => {
    const memory = createMemoryRecord({
      workspaceId: "ws_test",
      namespace: "project.fact",
      subject: "default confidence",
      content: "The test memory is deliberately small."
    });
    expect(maxMemoryContentCharacters).toBe(knobNumber("memory.maxContentCharacters"));
    expect(memory.confidence).toBe(knobNumber("memory.defaultConfidence"));
  });

  it("wires policy TTL consumers through DEFAULT_TUNING accessors", () => {
    expect(DEFAULT_MODE_TTL_MS).toBe(knobNumber("modes.defaultModeTtlMs"));
    expect(shareGrantTtlMs.read).toBe(knobNumber("sharing.readGrantTtlMs"));
    expect(maxShareGrantTtlMs).toBe(knobNumber("sharing.maxGrantTtlMs"));
  });

  it.each<[string, number, boolean]>([
    ["below min", 4, false],
    ["at min", 5, true],
    ["at max", 43_200, true],
    ["above max", 43_201, false]
  ])("bounds the gate approval WAIT lifetime — %s (%i minutes)", (_label, minutes, accepted) => {
    const issues = validateTuningOverrideValues({ "approvals.gateRequestTtlMinutes": minutes }, DEFAULT_TUNING);
    if (accepted) {
      expect(issues).toEqual([]);
    } else {
      expect(issues).toEqual([expect.objectContaining({ code: "out-of-bounds" })]);
    }
  });

  it.each<[string, number, boolean]>([
    ["below min", 4, false],
    ["at min", 5, true],
    ["at max", 10_080, true],
    ["above max", 10_081, false]
  ])("bounds the gate approval GRANT lifetime — %s (%i minutes)", (_label, minutes, accepted) => {
    const issues = validateTuningOverrideValues({ "approvals.gateGrantTtlMinutes": minutes }, DEFAULT_TUNING);
    if (accepted) {
      expect(issues).toEqual([]);
    } else {
      expect(issues).toEqual([expect.objectContaining({ code: "out-of-bounds" })]);
    }
  });

  it("ships the gate approval WAIT at 7 days and the GRANT at 24 hours, both governance knobs", () => {
    // Pinned as literals on purpose: every behavioural test reads the knobs dynamically, so without
    // this a silent change of a default (say to 5 minutes) would leave the whole suite green.
    // Deliberate re-pin (jevfix2-0920 lane A): the WAIT knob shipped at 1440 while it bounded BOTH
    // the wait for a human and the usable life of the grant. Now it bounds only the wait, so it
    // moves to 7 days, and the grant gets its own 1440-minute knob measured from the decision.
    const wait = DEFAULT_TUNING.knobs["approvals.gateRequestTtlMinutes"];
    expect(wait?.value).toBe(10_080);
    expect(wait?.governance).toBe(true);
    expect(wait?.subsystem).toBe("policyTtl");
    expect(wait?.bounds).toMatchObject({ min: 5, max: 43_200 });

    const grant = DEFAULT_TUNING.knobs["approvals.gateGrantTtlMinutes"];
    expect(grant?.value).toBe(1440);
    expect(grant?.governance).toBe(true);
    expect(grant?.subsystem).toBe("policyTtl");
    expect(grant?.bounds).toMatchObject({ min: 5, max: 10_080 });

    // The grant window must fit inside the wait window, or a grant decided early could outlive
    // the deadline the requester was shown.
    expect(Number(grant?.value)).toBeLessThanOrEqual(Number(wait?.value));
  });

  it("promotes both gate approval lifetimes for workspace override, keeping the list sorted", () => {
    expect(PROMOTED_TUNING_OVERRIDE_KEYS).toContain("approvals.gateRequestTtlMinutes");
    expect(PROMOTED_TUNING_OVERRIDE_KEYS).toContain("approvals.gateGrantTtlMinutes");
    expect([...PROMOTED_TUNING_OVERRIDE_KEYS]).toEqual([...PROMOTED_TUNING_OVERRIDE_KEYS].sort());
  });

  it("keeps every policy TTL knob governance-bound with an in-range default", () => {
    for (const [key, knob] of Object.entries(policyTtlKnobs)) {
      expect(knob.subsystem, key).toBe("policyTtl");
      expect(knob.governance, key).toBe(true);
      if (typeof knob.value === "number" && knob.bounds && typeof knob.bounds.min === "number" && typeof knob.bounds.max === "number") {
        expect(knob.value, key).toBeGreaterThanOrEqual(knob.bounds.min);
        expect(knob.value, key).toBeLessThanOrEqual(knob.bounds.max);
      }
    }
  });

  it("wires embedding consumers through DEFAULT_TUNING accessors", () => {
    expect(DEFAULT_EMBEDDING_BATCH_CONCURRENCY).toBe(knobNumber("embedding.defaultBatchConcurrency"));
    expect(DEFAULT_EMBEDDING_RATE_LIMIT_BACKOFF_MS).toBe(knobNumber("embedding.defaultRateLimitBackoffMs"));
  });

  it("wires tokenizer consumers through DEFAULT_TUNING accessors", () => {
    expect(sourceTokenMultipliers.prose).toBe(knobNumber("tokenizer.proseSourceMultiplier"));
    expect(sourceTokenMultipliers.mixed).toBe(knobNumber("tokenizer.mixedSourceMultiplier"));
  });

  it("wires document consumers through DEFAULT_TUNING accessors", () => {
    const oldText = Array.from({ length: 120 }, (_, index) => `old ${index}`).join("\n");
    const newText = Array.from({ length: 120 }, (_, index) => `new ${index}`).join("\n");
    const diff = createDocumentLineDiff(oldText, newText);
    expect(DEFAULT_DOCUMENT_GRAPH_MAX_NODES).toBe(knobNumber("documents.graphMaxNodes"));
    expect(diff.oldLines).toHaveLength(knobNumber("documents.historyMaxDiffLines") / 2);
    expect(diff.newLines).toHaveLength(knobNumber("documents.historyMaxDiffLines") / 2);
  });

  it("wires recency half-life defaults through DEFAULT_TUNING accessors", () => {
    for (const kind of ["receipts", "chats", "docs", "memories", "skills", "tools"] as const) {
      expect(RECENCY_CONFIGS[kind].halfLifeDays).toBe(knobNumber(`retrieval.recencyHalfLifeDays.${kind}`));
    }
    expect(RECENCY_CONFIGS.repo_code.maxBoost).toBe(knobNumber("retrieval.recencyRepoCodeMaxBoost"));
  });

  it("wires per-purpose frame budgets through DEFAULT_TUNING accessors", () => {
    expect(defaultMaxFrameTokensForPurpose("boot", true)).toBe(knobNumber("frame.bootWarmMaxTokens"));
    expect(defaultMaxFrameTokensForPurpose("boot", false)).toBe(knobNumber("frame.bootColdMaxTokens"));
    expect(defaultMaxFrameTokensForPurpose("reanchor", false)).toBe(knobNumber("frame.reanchorMaxTokens"));
    // F5: gate/liveness STRUCTURED frames use the structured ceiling (above the JSON floor),
    // not the 300-token frame.gateMaxTokens compact-card budget. The compact card still reads
    // frame.gateMaxTokens directly via renderCompactContextFrame.
    expect(defaultMaxFrameTokensForPurpose("gate", false)).toBe(knobNumber("frame.gateStructuredMaxTokens"));
    expect(defaultMaxFrameTokensForPurpose("liveness", false)).toBe(knobNumber("frame.gateStructuredMaxTokens"));
  });

  it("keeps skill advertisement on incumbent hints by default and validates every experiment arm", () => {
    const knob = getTuningKnob("hints.skillAdvertisementMode");
    expect(knobString("hints.skillAdvertisementMode")).toBe("hints");
    // Pin the literal mode list, not the constant the bounds were defined from: comparing the knob
    // to its own source cannot detect a wrong or widened arm set.
    expect(knob.bounds?.enum).toEqual(["off", "hints", "full-index", "compact-categories"]);
    expect(SKILL_ADVERTISEMENT_MODES).toEqual(["off", "hints", "full-index", "compact-categories"]);
    expect(resolveSkillAdvertisementMode()).toBe("hints");
    for (const [revision, mode] of SKILL_ADVERTISEMENT_MODES.entries()) {
      expect(validateTuningOverrideValues({ "hints.skillAdvertisementMode": mode }, DEFAULT_TUNING)).toEqual([]);
      expect(resolveSkillAdvertisementMode(applyTuningOverrides(DEFAULT_TUNING, {
        "hints.skillAdvertisementMode": mode
      }, revision))).toBe(mode);
    }
    expect(validateTuningOverrideValues({ "hints.skillAdvertisementMode": "dense" }, DEFAULT_TUNING))
      .toEqual([expect.objectContaining({ code: "out-of-bounds" })]);
  });

  it("honors resolved tuning overrides for per-purpose frame budgets", () => {
    const bootColdKnob = DEFAULT_TUNING.knobs["frame.bootColdMaxTokens"];
    if (!bootColdKnob) throw new Error("missing frame.bootColdMaxTokens knob");
    const tuning: HubTuning = {
      tuningVersion: `${DEFAULT_TUNING.tuningVersion}+test.boot-cap`,
      knobs: {
        ...DEFAULT_TUNING.knobs,
        "frame.bootColdMaxTokens": { ...bootColdKnob, value: 2_750 }
      }
    };

    expect(defaultMaxFrameTokensForPurpose("boot", false, tuning)).toBe(2_750);
  });
});

describe("assembleTuningKnobs", () => {
  it("merges disjoint subsystem maps", () => {
    const merged = assembleTuningKnobs({ "a.one": makeKnob() }, { "b.two": makeKnob() });
    expect(Object.keys(merged).sort()).toEqual(["a.one", "b.two"]);
  });

  it("throws loudly on duplicate keys instead of last-write-wins", () => {
    expect(() => assembleTuningKnobs({ "a.one": makeKnob() }, { "a.one": makeKnob() })).toThrowError(
      /Duplicate tuning knob key: a\.one/
    );
  });
});

describe("validateTuningRegistry", () => {
  it.each([
    ["T knob marked immutable", makeKnob({ mutable: false }), "class-mutability-mismatch"],
    ["SEC knob marked mutable", makeKnob({ class: "SEC", mutable: true }), "class-mutability-mismatch"],
    ["C knob marked mutable", makeKnob({ class: "C", mutable: true, value: "copy" }), "class-mutability-mismatch"],
    ["mutable knob without bounds", makeKnob({ bounds: undefined }), "missing-bounds"],
    ["default outside own bounds", makeKnob({ value: 2 }), "out-of-bounds"],
    ["empty rationale", makeKnob({ rationale: "  " }), "missing-rationale"]
  ])("flags %s", (_label, knob, expectedCode) => {
    const issues = validateTuningRegistry(makeTuning({ "test.knob": knob }));
    expect(issues.map((issue) => issue.code)).toContain(expectedCode);
  });

  it.each([["UpperFirst.segment"], ["nodots"], ["trailing.dot."], ["has space.x"]])(
    "flags malformed key %s",
    (badKey) => {
      const issues = validateTuningRegistry(makeTuning({ [badKey]: makeKnob() }));
      expect(issues.map((issue) => issue.code)).toContain("invalid-key");
    }
  );

  it("accepts an immutable SEC knob with bounds (bench reads + regression-tests it)", () => {
    const sec = makeKnob({ class: "SEC", mutable: false, value: 3.8, bounds: { min: 3.8, max: 3.8 } });
    expect(validateTuningRegistry(makeTuning({ "secret.highEntropyThreshold": sec }))).toEqual([]);
  });

  it("collects every issue in one pass instead of stopping at the first", () => {
    const issues = validateTuningRegistry(
      makeTuning({
        "bad.bounds": makeKnob({ bounds: undefined }),
        "bad.rationale": makeKnob({ rationale: "" })
      })
    );
    expect(issues.length).toBeGreaterThanOrEqual(2);
  });
});

describe("checkKnobValueAgainstBounds", () => {
  const permutation: HubTuningKnobBounds<unknown> = {
    permutationOf: ["a", "b", "c", "contractBody"],
    frozenTail: ["contractBody"]
  };

  it.each<[string, unknown, HubTuningKnobBounds<unknown> | undefined, boolean]>([
    ["no bounds passes anything", "free", undefined, true],
    ["number in range", 0.5, { min: 0, max: 1 }, true],
    ["number at inclusive min", 0, { min: 0, max: 1 }, true],
    ["number below min", -0.1, { min: 0, max: 1 }, false],
    ["number above max", 1.1, { min: 0, max: 1 }, false],
    ["NaN against numeric bounds", Number.NaN, { min: 0 }, false],
    ["non-number against numeric bounds", "0.5", { min: 0 }, false],
    ["enum hit", "log", { enum: ["linear", "log"] }, true],
    ["enum miss", "cubic", { enum: ["linear", "log"] }, false],
    ["valid permutation with frozen tail", ["b", "a", "c", "contractBody"], permutation, true],
    ["frozen tail displaced", ["contractBody", "a", "b", "c"], permutation, false],
    ["wrong multiset", ["a", "b", "b", "contractBody"], permutation, false],
    ["non-array against permutation", "a,b,c", permutation, false]
  ])("%s", (_label, value, bounds, ok) => {
    const violation = checkKnobValueAgainstBounds(value, bounds);
    if (ok) {
      expect(violation).toBeUndefined();
    } else {
      expect(violation).toBeTruthy();
    }
  });
});

describe("tuning accessors", () => {
  const tuning = makeTuning({
    "test.num": makeKnob({ value: 7, bounds: { min: 0, max: 10 } }),
    "test.str": makeKnob({ class: "C", mutable: false, bounds: undefined, value: "copy text" }),
    "test.flag": makeKnob({ value: true, bounds: { enum: [true, false] } }),
    "test.list": makeKnob({ value: ["x", "y"], bounds: { permutationOf: ["x", "y"] } })
  });

  it("reads typed values from an explicit tuning", () => {
    expect(knobNumber("test.num", tuning)).toBe(7);
    expect(knobString("test.str", tuning)).toBe("copy text");
    expect(knobBoolean("test.flag", tuning)).toBe(true);
    expect(knobStringList("test.list", tuning)).toEqual(["x", "y"]);
  });

  it("falls back to DEFAULT_TUNING when no tuning is passed", () => {
    expect(knobNumber("retrieval.pureSemanticBoundary")).toBe(0.05);
  });

  it("throws on an unknown key with the key named", () => {
    expect(() => getTuningKnob("no.suchKnob", tuning)).toThrowError(/Unknown tuning knob: no\.suchKnob/);
  });

  it.each([
    ["knobNumber on a string", () => knobNumber("test.str", tuning), /not a finite number/],
    ["knobString on a number", () => knobString("test.num", tuning), /not a string/],
    ["knobBoolean on a number", () => knobBoolean("test.num", tuning), /not a boolean/],
    ["knobStringList on a number", () => knobStringList("test.num", tuning), /not a string list/]
  ])("throws on type mismatch: %s", (_label, read, pattern) => {
    expect(read).toThrowError(pattern);
  });
});

describe("validateTuningOverrideValues", () => {
  const base = makeTuning({
    "open.dial": makeKnob({ value: 0.5, bounds: { min: 0, max: 1 } }),
    "locked.cap": makeKnob({ class: "S", mutable: false, bounds: { min: 0, max: 100 }, value: 50 })
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["unknown knob", { "ghost.knob": 1 }, "unknown-knob"],
    ["immutable knob", { "locked.cap": 60 }, "immutable-knob"],
    ["type mismatch", { "open.dial": "0.7" }, "type-mismatch"],
    ["out of bounds", { "open.dial": 1.5 }, "out-of-bounds"]
  ])("rejects %s", (_label, values, expectedCode) => {
    const issues = validateTuningOverrideValues(values, base);
    expect(issues.map((issue) => issue.code)).toEqual([expectedCode]);
  });

  it("accepts an in-bounds mutable override", () => {
    expect(validateTuningOverrideValues({ "open.dial": 0.9 }, base)).toEqual([]);
  });

  it("keeps custom-base validation generic while the durable write assertion requires promotion", () => {
    expect(validateTuningOverrideValues({ "open.dial": 0.9 }, base)).toEqual([]);
    expect(() => assertValidTuningOverrideValues({ "open.dial": 0.9 }, base)).toThrowError(
      /open\.dial \(unknown-knob:.*promoted override allowlist/i
    );
  });

  it("reports every offending entry in one pass", () => {
    const issues = validateTuningOverrideValues({ "ghost.knob": 1, "locked.cap": 60 }, base);
    expect(issues.map((issue) => issue.code).sort()).toEqual(["immutable-knob", "unknown-knob"]);
  });

  it("rejects non-object, array or null override values with explicit TypeError", () => {
    expect(() => validateTuningOverrideValues(null as any, base)).toThrowError(
      /override values must be a non-null object/
    );
    expect(() => validateTuningOverrideValues(42 as any, base)).toThrowError(
      /override values must be a non-null object/
    );
    expect(() => validateTuningOverrideValues("string" as any, base)).toThrowError(
      /override values must be a non-null object/
    );
    expect(() => validateTuningOverrideValues([] as any, base)).toThrowError(
      /override values must be a non-null object/
    );
  });

  it("rejects non-finite bounds with invalid numeric bounds error", () => {
    const violation = checkKnobValueAgainstBounds(999999, { min: NaN, max: NaN });
    expect(violation).toBe("invalid numeric bounds");
  });

  it("detects NaN bounds in knob registry validation", () => {
    const customTuning = makeTuning({
      "test.nanKnob": makeKnob({ value: 10, bounds: { min: NaN, max: 100 } })
    });
    const issues = validateTuningRegistry(customTuning);
    expect(issues.some((issue) => issue.code === "out-of-bounds" && issue.message.includes("invalid numeric bounds"))).toBe(true);
  });
});

describe("applyTuningOverrides", () => {
  const base = makeTuning(
    {
      "open.dial": makeKnob({ value: 0.5, bounds: { min: 0, max: 1 } }),
      "other.dial": makeKnob({ value: 0.25, bounds: { min: 0, max: 1 } })
    },
    "1.2.3"
  );

  it("returns the effective tuning with build-metadata versioning", () => {
    const effective = applyTuningOverrides(base, { "open.dial": 0.9 }, 4);
    expect(effective.tuningVersion).toBe("1.2.3+ws.4");
    expect(knobNumber("open.dial", effective)).toBe(0.9);
    expect(knobNumber("other.dial", effective)).toBe(0.25);
  });

  it("preserves knob metadata on overridden knobs", () => {
    const effective = applyTuningOverrides(base, { "open.dial": 0.9 }, 1);
    const knob = getTuningKnob("open.dial", effective);
    expect(knob.bounds).toEqual({ min: 0, max: 1 });
    expect(knob.rationale).toBe("test knob");
  });

  it("never mutates the base tuning", () => {
    applyTuningOverrides(base, { "open.dial": 0.9 }, 2);
    expect(knobNumber("open.dial", base)).toBe(0.5);
    expect(base.tuningVersion).toBe("1.2.3");
  });

  it("replaces existing build metadata instead of stacking it", () => {
    const onceApplied = applyTuningOverrides(base, { "open.dial": 0.9 }, 1);
    const reapplied = applyTuningOverrides(onceApplied, { "open.dial": 0.8 }, 2);
    expect(reapplied.tuningVersion).toBe("1.2.3+ws.2");
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ["unknown knob", { "ghost.knob": 1 }, /Invalid tuning override: ghost\.knob \(unknown-knob/],
    ["out-of-bounds value", { "open.dial": 2 }, /open\.dial \(out-of-bounds/]
  ])("throws on %s", (_label, values, pattern) => {
    expect(() => applyTuningOverrides(base, values, 1)).toThrowError(pattern);
  });

  it.each([[-1], [1.5], [Number.NaN]])("rejects revision %s", (revision) => {
    expect(() => applyTuningOverrides(base, {}, revision)).toThrowError(
      /revision must be a non-negative integer/
    );
  });

  it("with an empty override map only restamps the version", () => {
    const effective = applyTuningOverrides(base, {}, 7);
    expect(effective.tuningVersion).toBe("1.2.3+ws.7");
    expect(knobNumber("open.dial", effective)).toBe(0.5);
  });
});

describe("workspace tuning override query limit and revision guards", () => {
  it("falls back to the default 50 limit when query.limit is NaN or non-finite, and ignores non-finite revisions", async () => {
    const {
      createWorkspaceTuningOverrideRecord,
      listWorkspaceTuningOverridesFromRecords,
      nextWorkspaceTuningRevision
    } = await import("../src/tuning/overrides.js");
    const rec1 = createWorkspaceTuningOverrideRecord({
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      values: { "hints.skillAdvertisementMode": "off" },
      approvalId: "app_1",
      proposalReceiptId: "rcpt_1",
      revision: 1,
      now: "2026-04-20T00:00:00.000Z"
    });
    const rec2 = createWorkspaceTuningOverrideRecord({
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      values: { "hints.skillAdvertisementMode": "hints" },
      approvalId: "app_2",
      proposalReceiptId: "rcpt_2",
      revision: 2,
      now: "2026-04-20T00:01:00.000Z"
    });
    const records = [rec1, rec2];

    expect(
      listWorkspaceTuningOverridesFromRecords(records, {
        workspaceId: "ws_demo",
        limit: Number.NaN
      })
    ).toHaveLength(2);
    expect(
      listWorkspaceTuningOverridesFromRecords(records, {
        workspaceId: "ws_demo",
        limit: Number.POSITIVE_INFINITY
      })
    ).toHaveLength(2);
    expect(
      listWorkspaceTuningOverridesFromRecords(records, {
        workspaceId: "ws_demo",
        limit: 0
      })
    ).toHaveLength(0);

    const corrupted = [{ ...rec1, revision: Number.NaN }, rec2];
    expect(nextWorkspaceTuningRevision(corrupted, "ws_demo")).toBe(3);
  });
});
