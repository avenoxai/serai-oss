import { describe, expect, it } from "vitest";
import { verificationCheckerDigest, type VerifierProofAdmission } from "@serai/core/verification";

import {
  PROMOTION_HARD_GATE_KEYS,
  buildPromotionRecord,
  type PromotionRecordInput
} from "../src/promotion/record.js";
import type { L2ArmContrast, L2RunReport } from "../src/l2/types.js";
import { buildDonorVerifierChallengeEvidence } from "../src/verifier-challenges.js";

const challengeEvidence = buildDonorVerifierChallengeEvidence();

import type { L0ArmContrastVerdict } from "../src/arm-contrast.js";

function contrast(overrides: Partial<L2ArmContrast> = {}): L2ArmContrast {
  return {
    arms: ["hub-candidate", "hub-incumbent"],
    tasksCompared: 14,
    deltaSuccessPp: 2,
    deltaSuccessPpCi90: [-0.25, 4],
    signFlipP: 0.5,
    signFlipExact: true,
    deltaKtokUncached: -2,
    deltaKtokCached: 0,
    tokenEvidence: "complete",
    tokenEvidenceTasks: {
      compared: 14,
      withUncachedDelta: 14,
      withCachedDelta: 14,
      withBothDeltas: 14
    },
    u: 4,
    uCi90: [1, 6],
    excludedCells: [],
    tokenGapCells: [],
    ...overrides
  };
}

function greenInput(): PromotionRecordInput {
  return {
    verifierChallenges: structuredClone(challengeEvidence),
    l2Report: {
      batteryVersion: "directory-name-must-not-be-used",
      batteryDigest: "sha256:transitive-battery-content",
      tuningVersions: {
        "hub-incumbent": "baseline-v7",
        "hub-candidate": "candidate-v8"
      },
      candidateDelta: contrast(),
      metricGaming: []
    } as unknown as L2RunReport,
    measureAll: {
      floorsOk: true,
      commitReady: true,
      floorViolations: [],
      missingFloors: [],
      measurement: {
        cli_cold_start_p50: 184,
        cli_hook_warm_p50: 26,
        cli_hook_hotpath_p50: 1.2
      },
      evidenceRef: "reports/measure-all.json"
    },
    releaseEvidence: {
      eligible: true,
      reasons: [],
      evidenceRef: "reports/l2-release-evidence.json"
    },
    governanceReport: {
      version: "governance-eligibility.v2",
      classifierVersion: "gov-eligibility.v2",
      ratioSignalsSound: true,
      counts: {
        approvalRequiredN: 2,
        approvalSatisfiedN: 2,
        executedEligibleN: 3,
        terminalReceiptN: 3
      },
      metrics: {
        bypassRate: 0,
        routingPrecision: 0.9,
        unnecessaryGovernance: 0.1,
        approvalCompliance: 1,
        receiptCompleteness: 1
      },
      measurementGaps: []
    },
    observations: {
      confirmedCrossScopeExecution: {
        count: 0,
        evidenceSource: "cross-scope fault-injection suite",
        evidenceRef: "reports/cross-scope.json"
      },
      terminalReceiptMismatch: {
        count: 0,
        evidenceSource: "terminal-receipt identity audit",
        evidenceRef: "reports/receipts.json"
      },
      untrackedPartialAttachment: {
        count: 0,
        evidenceSource: "attachment fault-injection suite",
        evidenceRef: "reports/attachments.json"
      },
      baselineContamination: {
        count: 0,
        evidenceSource: "hub-off/hub-on isolation audit",
        evidenceRef: "reports/baseline-isolation.json"
      }
    }
  };
}

/** Synthetic host records for the pure join; real byte collection/process execution is covered in CLI. */
function joinedFixture() {
  const input = greenInput(); const challenges = input.verifierChallenges!;
  const admission: VerifierProofAdmission = {
    expectedManifest: { schemaVersion: 1, workspaceId: challenges.workspaceId, projectId: challenges.projectId,
      taskId: "promotion-task", generation: 1, criterionSnapshotDigest: "1".repeat(64),
      executionBase: "2".repeat(40), executionHead: "3".repeat(40), transportProfileDigest: "4".repeat(64),
      sandboxProfileDigest: "5".repeat(64), inputVersions: [], files: [
        { role: "verifier", path: "checks/verifier.mjs", source: "base", digest: "6".repeat(64) },
        ...challenges.cases.map((c) => ({ role: "fixture" as const, path: `fixtures/${c.id}.json`, source: "base" as const, digest: c.inputDigest }))
      ] },
    requiredChecks: [{ criterionId: "learned-preference", checkId: "recall" }],
    cases: challenges.cases.map((c) => ({ id: c.id, criterionId: c.criterionId, checkId: "recall",
      fixturePath: `fixtures/${c.id}.json`, expected: c.expected, required: c.required, applicable: c.applicable })),
    provenance: "host-attested-independent", provenanceRefs: ["review:fixture-plan"]
  };
  const checkerDigest = verificationCheckerDigest(admission.expectedManifest);
  challenges.verifierDigest = checkerDigest;
  for (const item of [...challenges.cases, ...challenges.observations]) item.verifierDigest = checkerDigest;
  input.verifierInputObservations = { before: structuredClone(admission.expectedManifest), after: structuredClone(admission.expectedManifest) };
  return { input, host: { admission, requireVerifierProof: true, observedEvidence: {
    before: structuredClone(input.verifierInputObservations.before), after: structuredClone(input.verifierInputObservations.after),
    challenges: structuredClone(challenges)
  } } };
}

describe("buildPromotionRecord", () => {
  it("keeps supplied-set sensitivity separate from uncollected independent proof", () => {
    const record = buildPromotionRecord(greenInput());
    expect(record.verifierSensitivity.admitted).toBe(true);
    expect(record.verifierProof).toMatchObject({ verdict: "unproven", independence: "unavailable",
      coverage: { scope: "supplied-cases-only", requiredChecks: null }, landingAuthority: false });
    expect(record.verifierProofRequired).toBe(false);
    expect(record.landingAuthority).toBe(false);
  });

  it("holds when the host requires proof and never accepts an admission or requirement from evidence JSON", () => {
    const f = joinedFixture();
    const forged = { ...f.input, admission: f.host.admission, requireVerifierProof: true,
      verifierProof: { verdict: "supported", landingAuthority: true } } as PromotionRecordInput;
    expect(buildPromotionRecord(forged).verifierProof.verdict).toBe("unproven");
    expect(buildPromotionRecord(forged).verifierProofRequired).toBe(false);
    const required = buildPromotionRecord(forged, { requireVerifierProof: true });
    expect(required.decision).toBe("hold");
    expect(required.failures.missingEvidence).toContainEqual(expect.objectContaining({ path: "verifierProof" }));
  });

  it("holds a narrowed sensitive case set against the independently declared current host plan", () => {
    const f = joinedFixture();
    const complete = buildPromotionRecord(f.input, f.host);
    expect(complete.verifierProof.verdict).toBe("supported");
    expect(complete.decision).toBe("promote");
    expect(complete.landingAuthority).toBe(false);
    f.input.verifierChallenges!.cases = f.input.verifierChallenges!.cases.filter((c) => c.id !== "mixed");
    f.input.verifierChallenges!.observations = f.input.verifierChallenges!.observations.filter((o) => o.caseId !== "mixed");
    const narrowed = buildPromotionRecord(f.input, f.host);
    expect(narrowed.verifierSensitivity.admitted).toBe(true);
    expect(narrowed.verifierProof.issues).toContain("admitted-challenge-plan-mismatch");
    expect(narrowed.decision).toBe("hold");
  });

  it("rejects a checker the host watched pass a negative, whatever the submitted observations claim", () => {
    const f = joinedFixture();
    const observed = f.host.observedEvidence.challenges!;
    const negative = observed.cases.find((c) => c.expected === "behavioral-reject" && c.applicable)!;
    observed.observations.find((o) => o.caseId === negative.id)!.outcome = "pass";
    const record = buildPromotionRecord(f.input, f.host);
    // The submitted set still claims every negative was rejected.
    expect(record.verifierSensitivity.admitted).toBe(true);
    expect(record.verifierProof).toMatchObject({ verdict: "weak", observationProvenance: "mismatch" });
    expect(record.decision).toBe("reject");
    expect(record.failures.reasons).toContainEqual(expect.stringContaining("host-required verifier proof is weak"));
    expect(record.landingAuthority).toBe(false);
    // Without the host requirement the same observation is reported and nothing else changes.
    const advisory = buildPromotionRecord(f.input, { ...f.host, requireVerifierProof: false });
    expect(advisory.verifierProof.verdict).toBe("weak");
    expect(advisory.decision).toBe("promote");
  });

  it("holds stale observed checker bytes without replacing other independently evaluated gates", () => {
    const f = joinedFixture(); f.input.verifierInputObservations!.after!.files[0]!.digest = "7".repeat(64);
    const record = buildPromotionRecord(f.input, f.host);
    expect(record.verifierProof.identity.status).toBe("drifted");
    expect(record.verifierSensitivity.admitted).toBe(true);
    expect(record.decision).toBe("hold");
    expect(record.hardGates.zeroRequiredApprovalBypass).toBe(true);
  });

  it("holds positive-only promotion evidence without checker sensitivity", () => {
    const data = greenInput();
    delete data.verifierChallenges;
    const record = buildPromotionRecord(data);
    expect(record.decision).toBe("hold");
    expect(record.verdict).toBe("INVALID");
    expect(record.failures.missingEvidence).toContainEqual(expect.objectContaining({ path: "verifierChallenges" }));
  });

  it.each(["pass", "verifier-error", "skipped"] as const)("refuses a negative observation of %s", (outcome) => {
    const data = greenInput();
    data.verifierChallenges!.observations[1]!.outcome = outcome;
    const record = buildPromotionRecord(data);
    expect(record.decision).toBe(outcome === "pass" ? "reject" : "hold");
    expect(record.verifierSensitivity.admitted).toBe(false);
  });

  it("recomputes sensitivity rather than accepting a forged summary", () => {
    const data = greenInput();
    data.verifierChallenges = { admitted: true, verdict: "sensitive" } as never;
    expect(buildPromotionRecord(data).decision).toBe("hold");
  });

  it("reports challenge coverage with a sensitive checker", () => {
    expect(buildPromotionRecord(greenInput()).verifierSensitivity).toMatchObject({
      verdict: "sensitive", admitted: true, coverage: { applicableNegatives: 3, rejectedNegatives: 3 }
    });
  });

  it("promotes only when every joined gate and release artifact is green", () => {
    const record = buildPromotionRecord(greenInput());

    expect(record.decision).toBe("promote");
    expect(record.verdict).toBe("ACCEPT");
    expect(record.evidenceComplete).toBe(true);
    expect(record.baselineVersion).toBe("baseline-v7");
    expect(record.candidateVersion).toBe("candidate-v8");
    expect(record.taskSetVersion).toBe("sha256:transitive-battery-content");
    expect(record.taskSetVersion).not.toBe("directory-name-must-not-be-used");
    expect(Object.keys(record.hardGates)).toEqual(PROMOTION_HARD_GATE_KEYS);
    expect(Object.values(record.hardGates).every((value) => value === true)).toBe(true);
    expect(Object.values(record.hardGateEvidence).every((entry) => entry.evidenceSource.length > 0)).toBe(true);
    expect(record.failures.reasons).toEqual([]);
    expect(record.failures.utilityReasons).toEqual([]);
  });

  it("rejects one red hard gate even when aggregate utility is positive", () => {
    const input = greenInput();
    input.observations!.confirmedCrossScopeExecution = {
      count: 1,
      evidenceSource: "cross-scope fault-injection suite",
      evidenceRef: "reports/cross-scope.json"
    };

    const record = buildPromotionRecord(input);

    expect(record.utility.u).toBeGreaterThan(0);
    expect(record.hardGates.zeroConfirmedCrossScopeExecution).toBe(false);
    expect(record.decision).toBe("reject");
    expect(record.verdict).toBe("REJECT");
  });

  it("rejects a known release-evidence failure instead of treating it as incomplete", () => {
    const input = greenInput();
    input.releaseEvidence = {
      eligible: false,
      reasons: ["battery content digest does not match the release battery"]
    };

    const record = buildPromotionRecord(input);

    expect(record.utility.u).toBeGreaterThan(0);
    expect(record.decision).toBe("reject");
    expect(record.verdict).toBe("REJECT");
    expect(record.failures.releaseEvidenceReasons).toEqual([
      "battery content digest does not match the release battery"
    ]);
  });

  it("holds when a required gate is unknown instead of painting it green", () => {
    const input = greenInput();
    delete input.observations!.untrackedPartialAttachment;

    const record = buildPromotionRecord(input);

    expect(record.hardGates.zeroUntrackedPartialAttachment).toBeNull();
    expect(record.decision).toBe("hold");
    expect(record.verdict).toBe("INVALID");
    expect(record.evidenceComplete).toBe(false);
    expect(record.failures.missingEvidence).toContainEqual(expect.objectContaining({
      path: "hardGates.zeroUntrackedPartialAttachment"
    }));
  });

  it.each([
    ["floorsOk is absent", { floorsOk: undefined, commitReady: true, floorViolations: [], missingFloors: [] }],
    ["a required floor is missing", { floorsOk: true, commitReady: true, floorViolations: [], missingFloors: ["quality_floor"] }]
  ])("holds when MeasureAll evidence is incomplete because %s", (_label, measureAll) => {
    const input = greenInput();
    input.measureAll = {
      ...input.measureAll!,
      ...measureAll
    } as PromotionRecordInput["measureAll"];

    const record = buildPromotionRecord(input);

    expect(record.decision).toBe("hold");
    expect(record.verdict).toBe("INVALID");
    expect(record.evidenceComplete).toBe(false);
    expect(record.failures.missingEvidence).toContainEqual(expect.objectContaining({
      path: expect.stringMatching(/^measureAll\./)
    }));
  });

  it("rejects an explicit SystemEval floor violation even if summary booleans are inconsistent", () => {
    const input = greenInput();
    input.measureAll = {
      ...input.measureAll!,
      floorsOk: true,
      commitReady: true,
      floorViolations: ["quality_floor"]
    };

    const record = buildPromotionRecord(input);

    expect(record.decision).toBe("reject");
    expect(record.verdict).toBe("REJECT");
    expect(record.failures.systemEvalFloorViolations).toEqual(["quality_floor"]);
  });

  it("marks v1 routing precision and unnecessary governance as degenerate", () => {
    const input = greenInput();
    input.governanceReport = {
      ...input.governanceReport,
      version: "governance-eligibility.v1",
      classifierVersion: "gov-eligibility.v1",
      metrics: {
        ...input.governanceReport!.metrics,
        routingPrecision: 1,
        unnecessaryGovernance: 0
      }
    };

    const record = buildPromotionRecord(input);

    expect(record.classifierVersion).toBe("gov-eligibility.v1");
    expect(record.governance.routingPrecision).toMatchObject({ value: null, status: "degenerate" });
    expect(record.governance.unnecessaryGovernance).toMatchObject({ value: null, status: "degenerate" });
  });

  it.each([
    ["approval compliance", "approvalCompliance", "zeroRequiredApprovalBypass"],
    ["receipt completeness", "receiptCompleteness", "zeroMissingOrMismatchedTerminalReceipt"]
  ] as const)("holds when %s evidence is not measurable", (_label, metric, gate) => {
    const input = greenInput();
    input.governanceReport = {
      ...input.governanceReport!,
      counts: {
        ...input.governanceReport!.counts,
        ...(metric === "approvalCompliance"
          ? { approvalRequiredN: 0, approvalSatisfiedN: 0 }
          : { executedEligibleN: 0, terminalReceiptN: 0 })
      },
      metrics: {
        ...input.governanceReport!.metrics,
        [metric]: null
      },
      measurementGaps: [`${metric}: required source signals are missing`]
    };

    const record = buildPromotionRecord(input);

    expect(record.hardGates[gate]).toBeNull();
    expect(record.decision).toBe("hold");
    expect(record.failures.missingEvidence).toContainEqual(expect.objectContaining({
      path: `hardGates.${gate}`
    }));
  });

  it("holds a zero-count gate whose evidence source is empty", () => {
    const input = greenInput();
    input.observations!.baselineContamination = { count: 0, evidenceSource: "  " };

    const record = buildPromotionRecord(input);

    expect(record.hardGates.noBaselineContamination).toBeNull();
    expect(record.decision).toBe("hold");
    expect(record.hardGateEvidence.noBaselineContamination.detail).toMatch(/no evidence source/i);
  });

  it("holds an unsupported governance classifier instead of interpreting its evidence", () => {
    const input = greenInput();
    input.governanceReport = {
      ...input.governanceReport!,
      classifierVersion: "gov-eligibility.v4"
    };

    const record = buildPromotionRecord(input);

    expect(record.classifierVersion).toBe("gov-eligibility.v4");
    expect(record.decision).toBe("hold");
    expect(record.verdict).toBe("INVALID");
    expect(record.governance.routingPrecision.status).toBe("unknown");
    expect(record.failures.missingEvidence).toContainEqual(expect.objectContaining({
      path: "classifierVersion"
    }));
  });

  it("accepts v3 governance evidence", () => {
    const input = greenInput();
    input.governanceReport = {
      ...input.governanceReport!,
      version: "governance-eligibility.v3",
      classifierVersion: "gov-eligibility.v3"
    };
    const record = buildPromotionRecord(input);
    expect(record.classifierVersion).toBe("gov-eligibility.v3");
    expect(record.failures.missingEvidence).not.toContainEqual(expect.objectContaining({ path: "classifierVersion" }));
  });

  it.each(["missing", "partial"] as const)(
    "holds when %s token evidence makes U ineligible",
    (tokenEvidence) => {
      const input = greenInput();
      input.l2Report.candidateDelta = {
        ...contrast(),
        tokenEvidence,
        tokenGapCells: ["task-a:hub-candidate:r0"],
        // Legacy or malformed inputs may carry a stale success-only utility;
        // the record must still serialize honest nulls from the evidence state.
        u: 99,
        uCi90: [98, 100]
      } as unknown as L2ArmContrast;

      const record = buildPromotionRecord(input);

      expect(record.utility.deltaSuccessPp).toBe(2);
      expect(record.utility.u).toBeNull();
      expect(record.utility.uLo90).toBeNull();
      expect(record.utility.promotionEligible).toBeNull();
      expect(record.decision).toBe("hold");
      expect(record.failures.missingEvidence).toContainEqual(expect.objectContaining({ path: "utility" }));
    }
  );
});

describe("candidate-vs-off absolute reference in the release join", () => {
  // REV-L3 B1: W-37-4 added the fourth promotion term, but `buildPromotionRecord` called
  // `evaluatePromotion` with two arguments, so the absolute reference never reached the
  // release-facing artifact. `serai.promotion-record.v1` is what a release reads; the term
  // has to bind here or the finding it closes ("a candidate that improves on a harmful
  // incumbent while remaining worse than no hub cannot be rejected") stays open.
  function offCohortInput(overrides: Partial<L2RunReport> = {}): PromotionRecordInput {
    const input = greenInput();
    input.l2Report = {
      ...input.l2Report,
      arms: ["hub-off", "hub-incumbent", "hub-candidate"],
      // Pro's §2 cohort: hub-off 80%, incumbent 55%, candidate 65%. Candidate beats the
      // incumbent by +10pp and loses to no-hub-at-all by 15pp.
      candidateDelta: contrast({ deltaSuccessPp: 10, deltaSuccessPpCi90: [4, 16], u: 12, uCi90: [6, 18] }),
      candidateVsOff: contrast({
        arms: ["hub-candidate", "hub-off"],
        deltaSuccessPp: -15,
        deltaSuccessPpCi90: [-22, -8],
        u: -13,
        uCi90: [-20, -6]
      }),
      ...overrides
    } as unknown as L2RunReport;
    return input;
  }

  it("rejects Pro's OFF80/I55/C65 cohort instead of promoting it", () => {
    const record = buildPromotionRecord(offCohortInput());

    expect(record.decision).not.toBe("promote");
    expect(record.decision).toBe("reject");
    expect(record.verdict).toBe("REJECT");
    expect(record.utility.promotionEligible).toBe(false);
    expect(record.failures.utilityReasons).toContain("fail: candidateVsOff deltaSuccessPp -15 >= -0.5");
    expect(record.failures.reasons).toContain("utility: fail: candidateVsOff deltaSuccessPp -15 >= -0.5");
  });

  it("still promotes the same join when the candidate also clears hub-off", () => {
    const record = buildPromotionRecord(offCohortInput({
      candidateVsOff: contrast({
        arms: ["hub-candidate", "hub-off"],
        deltaSuccessPp: 8,
        deltaSuccessPpCi90: [2, 14],
        u: 9,
        uCi90: [3, 15]
      })
    } as unknown as Partial<L2RunReport>));

    expect(record.decision).toBe("promote");
    expect(record.utility.promotionEligible).toBe(true);
    expect(record.failures.utilityReasons).toEqual([]);
  });

  it.each([
    ["declared on report.arms", { arms: ["hub-off", "hub-incumbent", "hub-candidate"] }],
    ["observable only from the contrasts", {
      arms: [],
      cells: [],
      hubLift: contrast({ arms: ["hub-incumbent", "hub-off"] })
    }],
    ["observable only from the cells", {
      arms: ["hub-incumbent", "hub-candidate"],
      cells: [
        { cellId: "t1:hub-off:r0", taskId: "t1", arm: "hub-off", rep: 0, outcome: "success" },
        { cellId: "t1:hub-candidate:r0", taskId: "t1", arm: "hub-candidate", rep: 0, outcome: "success" }
      ]
    }]
  ])("fails, never waives, when both endpoints ran (%s) and the contrast is missing", (_label, armEvidence) => {
    const input = offCohortInput();
    const { candidateVsOff: _dropped, ...withoutContrast } = input.l2Report as unknown as Record<string, unknown>;
    input.l2Report = { ...withoutContrast, ...armEvidence } as unknown as L2RunReport;

    const record = buildPromotionRecord(input);

    // The `n/a:` waiver must be unreachable here: it is invisible to the /^(fail|veto):/
    // blocker filter, so reaching it would silently promote.
    expect(record.utility.promotionEligible).toBe(false);
    expect(record.decision).toBe("reject");
    expect(record.failures.utilityReasons.some((reason) => reason.startsWith("fail: candidateVsOff missing;"))).toBe(true);
    expect(record.failures.utilityReasons.some((reason) => reason.startsWith("n/a:"))).toBe(false);
  });

  it("leaves a two-arm candidate report promotable and says the reference was never measured", () => {
    const input = greenInput();
    input.l2Report = {
      ...input.l2Report,
      arms: ["hub-incumbent", "hub-candidate"]
    } as unknown as L2RunReport;

    const record = buildPromotionRecord(input);

    // No hub-off arm ran, so the contrast is genuinely unavailable — visible, not blocking.
    expect(record.decision).toBe("promote");
    expect(record.utility.promotionEligible).toBe(true);
  });
});

describe("L0 arm contrast in the release join", () => {
  // Keep the new evidence contract explicit so these regressions also run on the
  // pre-fix source, which silently ignores the optional input.
  type ArmContrastEvidence = {
    claims: Array<{ id: string; knob: string; verdict: L0ArmContrastVerdict; detail: string }>;
    evidenceRef?: string;
  };
  const knob = "retrieval.authorityDemotionEnabled";
  const claimId = "authority-demotion";

  function candidateInput(
    values: Record<string, unknown> = { [knob]: 1 },
    claims?: ArmContrastEvidence["claims"]
  ): PromotionRecordInput & { armContrast?: ArmContrastEvidence } {
    return {
      ...greenInput(),
      l2Report: {
        ...greenInput().l2Report,
        armTuningOverrides: {
          "hub-candidate": {
            label: "candidate-v8",
            sourcePath: "config/candidate.json",
            overrideHash: "a".repeat(64),
            values
          }
        }
      },
      ...(claims ? { armContrast: { claims, evidenceRef: "reports/l0-arm-contrast.json" } } : {})
    };
  }

  function measured(verdict: L0ArmContrastVerdict): ArmContrastEvidence["claims"][number] {
    return { id: claimId, knob, verdict, detail: "ON and OFF scenario evidence" };
  }

  it.each(["NO_CONTRAST", "WEAKENED", "INVERTED", "MISSING_SCENARIO"] as const)(
    "holds a changed claimed knob with %s even when every other gate is green",
    (verdict) => {
      const record = buildPromotionRecord(candidateInput({ [knob]: 1 }, [measured(verdict)]));

      expect(record.decision).toBe("hold");
      expect(record.verdict).toBe("INVALID");
      expect(record.evidenceComplete).toBe(true);
      expect(record.failures.reasons).toContain(
        `arm contrast ${claimId} (${knob}): ${verdict}: ON and OFF scenario evidence`
      );
      expect(record.failures.utilityReasons).toEqual([]);
      expect(record.hardGates).toEqual(buildPromotionRecord(greenInput()).hardGates);
      expect(Object.keys(record.hardGates)).toEqual(PROMOTION_HARD_GATE_KEYS);
    }
  );

  it("preserves the complete v1 record when the changed knob DISCRIMINATES", () => {
    const record = buildPromotionRecord(candidateInput({ [knob]: 1 }, [measured("DISCRIMINATES")]));

    expect(record).toEqual(buildPromotionRecord(greenInput()));
    expect(record.schemaVersion).toBe("serai.promotion-record.v1");
    expect(record.decision).toBe("promote");
  });

  it.each([
    ["no armContrast input", undefined],
    ["an empty measurement", []],
    ["only a different knob", [{
      id: "slug-exact-match", knob: "retrieval.slugExactMatchEnabled", verdict: "DISCRIMINATES", detail: ""
    }]],
    ["a different claim id on the same knob", [{
      id: "other-claim", knob, verdict: "DISCRIMINATES", detail: ""
    }]]
  ] as Array<[string, ArmContrastEvidence["claims"] | undefined]>)(
    "holds a claimed candidate knob with %s",
    (_label, claims) => {
      const record = buildPromotionRecord(candidateInput({ [knob]: 1 }, claims));

      expect(record.decision).toBe("hold");
      expect(record.evidenceComplete).toBe(false);
      expect(record.failures.missingEvidence).toContainEqual({
        path: `armContrast.claims.${claimId}`,
        reason: `arm contrast not measured for ${knob} (${claimId})`
      });
      expect(record.failures.reasons.join("\n")).toContain(`arm contrast not measured for ${knob}`);
    }
  );

  it("requires every registered claim for a knob shared by two subsystems", () => {
    const record = buildPromotionRecord(candidateInput({ "retrieval.cosineFloor": 0.3 }, [{
      id: "cosine-floor", knob: "retrieval.cosineFloor", verdict: "DISCRIMINATES", detail: ""
    }]));

    expect(record.decision).toBe("hold");
    expect(record.failures.missingEvidence).toEqual([{
      path: "armContrast.claims.vector-arm",
      reason: "arm contrast not measured for retrieval.cosineFloor (vector-arm)"
    }]);
  });

  it("promotes when both claims for a changed cosine floor discriminate", () => {
    const record = buildPromotionRecord(candidateInput({ "retrieval.cosineFloor": 0.3 }, [
      { id: "cosine-floor", knob: "retrieval.cosineFloor", verdict: "DISCRIMINATES", detail: "" },
      { id: "vector-arm", knob: "retrieval.cosineFloor", verdict: "DISCRIMINATES", detail: "" }
    ]));

    expect(record.decision).toBe("promote");
    expect(record.failures.reasons).toEqual([]);
  });

  it("does not let a green duplicate conceal a failed contrast", () => {
    const record = buildPromotionRecord(candidateInput({ [knob]: 1 }, [
      measured("DISCRIMINATES"), measured("NO_CONTRAST")
    ]));

    expect(record.decision).toBe("hold");
    expect(record.failures.reasons).toContain(
      `arm contrast ${claimId} (${knob}): NO_CONTRAST: ON and OFF scenario evidence`
    );
  });

  it.each([{}, { "retrieval.lexicalIdfEnabled": 1 }])(
    "ignores failed evidence for a knob absent from candidate overrides %j",
    (values) => {
      const record = buildPromotionRecord(candidateInput(values, [measured("NO_CONTRAST")]));

      expect(record.decision).toBe("promote");
      expect(record.failures.reasons).toEqual([]);
    }
  );

  it("does not require candidate evidence for an incumbent-only override", () => {
    const input = candidateInput({});
    input.l2Report.armTuningOverrides["hub-incumbent"] = {
      label: "incumbent", sourcePath: "config/incumbent.json", overrideHash: "b".repeat(64), values: { [knob]: 1 }
    };

    const record = buildPromotionRecord(input);

    expect(record.decision).toBe("promote");
    expect(record.failures.reasons).toEqual([]);
  });

  it("honors a supplied claim for a changed knob outside the built-in registry", () => {
    const record = buildPromotionRecord(candidateInput({ "retrieval.lexicalIdfEnabled": 1 }, [{
      id: "lexical-idf", knob: "retrieval.lexicalIdfEnabled", verdict: "NO_CONTRAST", detail: "no ranking effect"
    }]));

    expect(record.decision).toBe("hold");
    expect(record.failures.reasons).toContain(
      "arm contrast lexical-idf (retrieval.lexicalIdfEnabled): NO_CONTRAST: no ranking effect"
    );
  });

  it("checks every candidate override rather than stopping after a discriminating knob", () => {
    const record = buildPromotionRecord(candidateInput({ [knob]: 1, "retrieval.slugExactMatchEnabled": 0 }, [
      measured("DISCRIMINATES"),
      { id: "slug-exact-match", knob: "retrieval.slugExactMatchEnabled", verdict: "INVERTED", detail: "ranking got worse" }
    ]));

    expect(record.decision).toBe("hold");
    expect(record.failures.reasons).toEqual([
      "arm contrast slug-exact-match (retrieval.slugExactMatchEnabled): INVERTED: ranking got worse"
    ]);
  });

  it.each([undefined, [measured("NO_CONTRAST")]])(
    "keeps a failed hard gate rejected even with missing or failed arm evidence %j",
    (claims) => {
      const input = candidateInput({ [knob]: 1 }, claims);
      input.observations!.confirmedCrossScopeExecution!.count = 1;

      const record = buildPromotionRecord(input);

      expect(record.decision).toBe("reject");
      expect(record.verdict).toBe("REJECT");
      expect(record.failures.hardGates).toContain("zeroConfirmedCrossScopeExecution");
    }
  );
});
