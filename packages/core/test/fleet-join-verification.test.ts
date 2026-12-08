import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  FLEET_LANE_CATEGORIES,
  FLEET_LANE_ROLES,
  FLEET_REVIEW_APPROVE_VERDICTS,
  FLEET_REVIEW_REJECT_VERDICTS,
  FleetCompletionContractViolationError,
  fleetCompletionExample,
  fleetCompletionRequiredShape,
  classifyFleetReviewDecision,
  classifyFleetVerificationStatus,
  describeFleetCompletionReadiness,
  fleetCompletionResultExample,
  fleetVerificationSatisfied,
  resolveFleetLanePolicy,
  resolveFleetReadinessPrecedence,
  summarizeFleetJoinVerification,
  validateFleetCompletionResult,
  type FleetCompletionContract,
  type FleetCompletionField
} from "../src/fleet-lanes.js";
import type { HubActor, WorkflowTask, WorkflowTaskStatus } from "../src/types.js";
import { resolveAcceptanceOwners } from "../src/verification/acceptance-contract.js";

// A-FLEET-LANES-SPLIT pins. These run against the pre-split fleet-lanes.ts first, so every literal
// below is the CURRENT behavior: the join gate's decision and notes, the two completion example
// renderers (CLI problem envelope and delegation brief), and the validator's problem messages.

const NOW = "2026-10-03T00:00:00.000Z";
const FULL_SHA = "0123456789abcdef0123456789abcdef01234567";

function fleetTask(input: {
  id: string;
  laneRole?: string;
  fleetCategory?: string;
  status?: WorkflowTaskStatus;
  safeResult?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  resultReceiptId?: string;
  actorId?: string;
}): WorkflowTask {
  const policy = resolveFleetLanePolicy({ laneRole: input.laneRole, fleetCategory: input.fleetCategory });
  return {
    id: input.id,
    kind: "delegation",
    status: input.status ?? "succeeded",
    title: `${input.laneRole ?? input.fleetCategory ?? "plain"} ${input.id}`,
    workspaceId: "ws_test",
    scope: "project",
    projectId: "proj_test",
    actorId: input.actorId ?? "actor_test",
    safeInput: {},
    ...(input.safeResult ? { safeResult: input.safeResult } : {}),
    ...(input.resultReceiptId ? { resultReceiptId: input.resultReceiptId } : {}),
    sourceReceiptIds: [],
    createdAt: NOW,
    updatedAt: NOW,
    metadata: input.metadata ?? policy.metadata
  };
}

function actor(id: string, ownerId?: string): HubActor {
  return {
    id,
    workspaceId: "ws_test",
    ownerId: ownerId ?? `owner_${id}`,
    surface: "codex",
    label: id,
    runtimeFamily: "coding-agent",
    connectionMode: "cli",
    capabilities: [],
    displayName: id
  };
}

// The executor contract requires verificationStatus, so a stored success always carries one; since
// issue #189 the join reads it. `null` builds the legacy row that predates the field.
function executor(id: string, status: WorkflowTaskStatus = "succeeded", verificationStatus: unknown = "passed"): WorkflowTask {
  return fleetTask({
    id,
    laneRole: "executor",
    status,
    safeResult: {
      summary: "implemented",
      evidenceRefs: [`packages/core/test/${id}.test.ts`],
      touchedFiles: [`packages/core/src/${id}.ts`],
      ...(verificationStatus === null ? {} : { verificationStatus })
    }
  });
}

function reviewer(input: {
  id: string;
  laneRole?: "code-reviewer" | "gate-reviewer";
  reviewDecision?: string;
  evidenceRefs?: string[];
  reviewedTaskIds?: string[];
  status?: WorkflowTaskStatus;
  /** Omitted: a gate-reviewer reports "passed" (its contract requires it), a code-reviewer nothing. */
  verificationStatus?: unknown;
}): WorkflowTask {
  const verificationStatus = "verificationStatus" in input
    ? input.verificationStatus
    : input.laneRole === "gate-reviewer" ? "passed" : undefined;
  return fleetTask({
    id: input.id,
    laneRole: input.laneRole ?? "code-reviewer",
    status: input.status,
    safeResult: {
      summary: "reviewed",
      reviewDecision: input.reviewDecision ?? "approve",
      ...(verificationStatus === undefined ? {} : { verificationStatus }),
      ...(input.evidenceRefs ? { evidenceRefs: input.evidenceRefs } : {}),
      ...(input.reviewedTaskIds ? { reviewedTaskIds: input.reviewedTaskIds } : {})
    }
  });
}

const UNAVAILABLE_VERIFIER_PROOF = {
  basis: "executor-anchored-review-declarations", verifierIdentity: "unavailable",
  independentChallengeCoverage: "unavailable", landingAuthority: false
};

const NO_EXECUTOR_NOTE = "No successful writable fleet executor lanes require external verifier approval.";

describe("summarizeFleetJoinVerification", () => {
  it("keeps a ready review honest about unavailable checker proof and ignores lane self-attestation", () => {
    const review = reviewer({ id: "rev_a", evidenceRefs: ["packages/core/test/exec_a.test.ts"] });
    review.safeResult!.verifierProof = { verdict: "supported", landingAuthority: true, cacheKey: "a".repeat(64) };
    const summary = summarizeFleetJoinVerification([executor("exec_a"), review]);
    expect(summary.ready).toBe(true);
    expect(summary.reasonCodes).toEqual([]);
    expect(summary.proof).toEqual(UNAVAILABLE_VERIFIER_PROOF);
  });

  it.each([
    {
      name: "same actor",
      executorActorId: "actor_shared",
      reviewerActorId: "actor_shared",
      actors: [actor("actor_shared", "owner_shared")],
      expected: { sameActorVerifierTaskIds: ["rev_a"], sameOwnerVerifierTaskIds: ["rev_a"], ownerUnresolvedTaskIds: [] }
    },
    {
      name: "different actors with the same owner",
      executorActorId: "actor_exec",
      reviewerActorId: "actor_review",
      actors: [actor("actor_exec", "owner_shared"), actor("actor_review", "owner_shared")],
      expected: { sameActorVerifierTaskIds: [], sameOwnerVerifierTaskIds: ["rev_a"], ownerUnresolvedTaskIds: [] }
    },
    {
      name: "different owners",
      executorActorId: "actor_exec",
      reviewerActorId: "actor_review",
      actors: [actor("actor_exec", "owner_exec"), actor("actor_review", "owner_review")],
      expected: { sameActorVerifierTaskIds: [], sameOwnerVerifierTaskIds: [], ownerUnresolvedTaskIds: [] }
    },
    {
      name: "unresolved owner",
      executorActorId: "actor_exec",
      reviewerActorId: "actor_review",
      actors: [actor("actor_exec", "owner_exec")],
      expected: { sameActorVerifierTaskIds: [], sameOwnerVerifierTaskIds: [], ownerUnresolvedTaskIds: ["rev_a"] }
    }
  ])("reports $name without changing the join decision", ({ executorActorId, reviewerActorId, actors, expected }) => {
    const executorTask = { ...executor("exec_a"), actorId: executorActorId };
    const reviewerTask = {
      ...reviewer({ id: "rev_a", evidenceRefs: ["packages/core/test/exec_a.test.ts"] }),
      actorId: reviewerActorId
    };
    const summary = summarizeFleetJoinVerification([executorTask, reviewerTask], actors);

    expect(summary.ready).toBe(true);
    expect(summary.reasonCodes).toEqual([]);
    expect(summary.independence).toEqual(expected);
    expect(summary.notes.at(-1)).toContain("advisory and does not affect fleet join readiness");
  });

  it("preserves the legacy output exactly when actors are omitted", () => {
    const tasks = [executor("exec_a"), reviewer({ id: "rev_a", evidenceRefs: ["packages/core/test/exec_a.test.ts"] })];
    const summary = summarizeFleetJoinVerification(tasks);

    expect(Object.hasOwn(summary, "independence")).toBe(false);
    expect(summary.notes).not.toContain(expect.stringContaining("Reviewer independence"));
  });

  describe("reviewer independence is read from hub-recorded facts (maintainer follow-up)", () => {
    const evidence = ["packages/core/test/exec_a.test.ts"];
    const pair = (executorPatch: Partial<WorkflowTask>, reviewerPatch: Partial<WorkflowTask>, safeResult: Record<string, unknown> = {}) => {
      const reviewerTask = reviewer({ id: "rev_a", evidenceRefs: evidence });
      return [
        { ...executor("exec_a"), ...executorPatch },
        { ...reviewerTask, ...reviewerPatch, safeResult: { ...reviewerTask.safeResult, ...safeResult } }
      ];
    };
    const NONE = { sameActorVerifierTaskIds: [], sameOwnerVerifierTaskIds: [], ownerUnresolvedTaskIds: [] };

    it("ignores every identity a verifier lane writes into its own result", () => {
      const summary = summarizeFleetJoinVerification(
        pair({ actorId: "actor_shared" }, { actorId: "actor_shared" }, {
          reviewerActorId: "actor_elsewhere",
          reviewerOwnerId: "owner_elsewhere",
          actorId: "actor_elsewhere",
          ownerId: "owner_elsewhere",
          independent: true,
          independence: NONE
        }),
        [actor("actor_shared", "owner_shared"), actor("actor_elsewhere", "owner_elsewhere")]
      );

      expect(summary.independence).toEqual({
        sameActorVerifierTaskIds: ["rev_a"],
        sameOwnerVerifierTaskIds: ["rev_a"],
        ownerUnresolvedTaskIds: []
      });
    });

    it("ignores identities planted in lane metadata", () => {
      const tasks = pair({ actorId: "actor_shared" }, { actorId: "actor_shared" });
      tasks[1] = { ...tasks[1]!, metadata: { ...tasks[1]!.metadata, assignedActorId: "actor_elsewhere", reviewerActorId: "actor_elsewhere" } };

      expect(summarizeFleetJoinVerification(tasks, [actor("actor_shared"), actor("actor_elsewhere")]).independence)
        .toMatchObject({ sameActorVerifierTaskIds: ["rev_a"] });
    });

    it("reads the assigned actor before the creator: one orchestrator, two assigned delegates", () => {
      const summary = summarizeFleetJoinVerification(
        pair(
          { actorId: "actor_orchestrator", assignedActorId: "actor_exec" },
          { actorId: "actor_orchestrator", assignedActorId: "actor_review" }
        ),
        [actor("actor_orchestrator"), actor("actor_exec"), actor("actor_review")]
      );

      expect(summary.independence).toEqual(NONE);
    });

    it("counts an unassigned lane as its creator, the only actor the hub lets complete it", () => {
      const summary = summarizeFleetJoinVerification(
        pair({ actorId: "actor_orchestrator", assignedActorId: "actor_exec" }, { actorId: "actor_exec" }),
        [actor("actor_orchestrator"), actor("actor_exec")]
      );

      expect(summary.independence).toMatchObject({ sameActorVerifierTaskIds: ["rev_a"], sameOwnerVerifierTaskIds: ["rev_a"] });
    });

    it.each([
      ["a row for the same actor id in another workspace", [{ ...actor("actor_review", "owner_exec"), workspaceId: "ws_other" }]],
      ["two rows for the reviewer (ambiguous)", [actor("actor_review", "owner_review"), actor("actor_review", "owner_exec")]],
      ["a blank owner", [{ ...actor("actor_review"), ownerId: "   " }]],
      ["no owner at all", [{ ...actor("actor_review"), ownerId: undefined }]]
    ])("does not resolve an owner from %s", (_label, reviewerRows) => {
      const summary = summarizeFleetJoinVerification(
        pair({ actorId: "actor_exec" }, { actorId: "actor_review" }),
        [actor("actor_exec", "owner_exec"), ...reviewerRows] as HubActor[]
      );

      expect(summary.independence).toEqual({ ...NONE, ownerUnresolvedTaskIds: ["rev_a"] });
    });

    it("still names a same-owner executor when another executor's owner does not resolve", () => {
      const gate = reviewer({ id: "rev_all", laneRole: "gate-reviewer", reviewedTaskIds: ["*"], evidenceRefs: ["packages/core/test/exec_a.test.ts", "packages/core/test/exec_b.test.ts"] });
      const summary = summarizeFleetJoinVerification(
        [
          { ...executor("exec_a"), actorId: "actor_exec_a" },
          { ...executor("exec_b"), actorId: "actor_exec_b" },
          { ...gate, actorId: "actor_review" }
        ],
        [actor("actor_exec_a", "owner_shared"), actor("actor_review", "owner_shared")]
      );

      expect(summary.independence).toEqual({
        sameActorVerifierTaskIds: [],
        sameOwnerVerifierTaskIds: ["rev_all"],
        ownerUnresolvedTaskIds: ["rev_all"]
      });
    });

    it("reports a verifier that rejected: the facts do not depend on its verdict", () => {
      const rejecting = { ...reviewer({ id: "rev_a", reviewDecision: "reject", evidenceRefs: evidence }), actorId: "actor_shared" };
      const summary = summarizeFleetJoinVerification(
        [{ ...executor("exec_a"), actorId: "actor_shared" }, rejecting],
        [actor("actor_shared")]
      );

      expect(summary.ready).toBe(false);
      expect(summary.independence).toMatchObject({ sameActorVerifierTaskIds: ["rev_a"] });
    });

    it("keeps the nothing-to-verify note and adds no advisory line when no verifier was checked", () => {
      const tasks = [fleetTask({ id: "plain", metadata: {} }), executor("exec_running", "running")];
      const withActors = summarizeFleetJoinVerification(tasks, [actor("actor_test")]);

      expect(withActors.notes).toEqual(summarizeFleetJoinVerification(tasks).notes);
      expect(withActors.notes).toEqual([NO_EXECUTOR_NOTE]);
      expect(withActors.independence).toEqual(NONE);
    });

    it("changes nothing but the advisory field and its note", () => {
      const tasks = pair({ actorId: "actor_shared" }, { actorId: "actor_shared" });
      const { independence: _independence, notes, ...withActors } = summarizeFleetJoinVerification(tasks, [actor("actor_shared")]);
      const { notes: legacyNotes, ...legacy } = summarizeFleetJoinVerification(tasks);

      expect(withActors).toEqual(legacy);
      expect(notes.slice(0, -1)).toEqual(legacyNotes);
    });

    // completion-contract.ts restates the owner rule instead of importing it (the import would put
    // zod on the slim hook graph). This is the drift guard between the two.
    it.each([
      ["resolved, distinct", [actor("actor_exec", "owner_exec"), actor("actor_review", "owner_review")]],
      ["resolved, shared", [actor("actor_exec", "owner_shared"), actor("actor_review", "owner_shared")]],
      ["reviewer missing", [actor("actor_exec", "owner_exec")]],
      ["executor missing", [actor("actor_review", "owner_review")]],
      ["reviewer in another workspace", [actor("actor_exec", "owner_exec"), { ...actor("actor_review", "owner_exec"), workspaceId: "ws_other" }]],
      ["reviewer ambiguous", [actor("actor_exec", "owner_exec"), actor("actor_review", "owner_exec"), actor("actor_review", "owner_other")]],
      ["executor owner blank", [{ ...actor("actor_exec"), ownerId: " " }, actor("actor_review", "owner_review")]]
    ])("agrees with resolveAcceptanceOwners when owners are %s", (_label, rows) => {
      const directory = rows as HubActor[];
      const owners = resolveAcceptanceOwners(directory, "ws_test", "actor_review", ["actor_exec"]);
      const executorOwner = owners.executorOwnerIds?.actor_exec;
      const unresolved = !owners.reviewerOwnerId || !executorOwner;
      const shared = Boolean(owners.reviewerOwnerId && executorOwner === owners.reviewerOwnerId);

      expect(summarizeFleetJoinVerification(pair({ actorId: "actor_exec" }, { actorId: "actor_review" }), directory).independence).toEqual({
        sameActorVerifierTaskIds: [],
        sameOwnerVerifierTaskIds: shared ? ["rev_a"] : [],
        ownerUnresolvedTaskIds: unresolved ? ["rev_a"] : []
      });
    });
  });

  it("reports nothing to verify when no successful writable executor exists", () => {
    const summary = summarizeFleetJoinVerification([
      fleetTask({ id: "plain", metadata: {} }),
      fleetTask({ id: "explore", laneRole: "explorer", safeResult: { summary: "read" } }),
      executor("exec_running", "running"),
      executor("exec_failed", "failed")
    ]);

    expect(summary).toEqual({
      schemaVersion: "fleet-join-verification.v1",
      proof: UNAVAILABLE_VERIFIER_PROOF,
      required: false,
      ready: true,
      requiredExecutorTaskIds: [],
      approvedVerifierTaskIds: [],
      rejectedVerifierTaskIds: [],
      unanchoredVerifierTaskIds: [],
      unverifiedExecutorTaskIds: [],
      verificationNotPassedTaskIds: [],
      reasonCodes: [],
      notes: [NO_EXECUTOR_NOTE]
    });
  });

  it("returns the empty summary for an empty task list", () => {
    expect(summarizeFleetJoinVerification([]).notes).toEqual([NO_EXECUTOR_NOTE]);
    expect(summarizeFleetJoinVerification([]).ready).toBe(true);
  });

  it("anchors an unlisted reviewer to the single executor it can only mean", () => {
    const summary = summarizeFleetJoinVerification([
      executor("exec_a"),
      reviewer({ id: "rev_a", evidenceRefs: ["packages/core/test/exec_a.test.ts"] })
    ]);

    expect(summary).toEqual({
      schemaVersion: "fleet-join-verification.v1",
      proof: UNAVAILABLE_VERIFIER_PROOF,
      required: true,
      ready: true,
      requiredExecutorTaskIds: ["exec_a"],
      approvedVerifierTaskIds: ["rev_a"],
      rejectedVerifierTaskIds: [],
      unanchoredVerifierTaskIds: [],
      unverifiedExecutorTaskIds: [],
      verificationNotPassedTaskIds: [],
      reasonCodes: [],
      notes: [
        "1 successful writable fleet executor lane(s) require external verifier approval.",
        "1 verifier lane(s) approved with executor-anchored evidence."
      ]
    });
  });

  it("does not let an unlisted reviewer cover several executors", () => {
    const summary = summarizeFleetJoinVerification([
      executor("exec_a"),
      executor("exec_b"),
      reviewer({ id: "rev_a", evidenceRefs: ["packages/core/test/exec_a.test.ts"] })
    ]);

    expect(summary.ready).toBe(false);
    expect(summary.unanchoredVerifierTaskIds).toEqual(["rev_a"]);
    expect(summary.unverifiedExecutorTaskIds).toEqual(["exec_a", "exec_b"]);
    expect(summary.notes).toEqual([
      "2 successful writable fleet executor lane(s) require external verifier approval.",
      "Verifier task(s) lacked executor-anchored evidence: rev_a.",
      "Unverified executor task(s): exec_a, exec_b."
    ]);
  });

  it("lets a gate-reviewer cover the whole fan-out with [\"*\"], one anchor per executor", () => {
    const summary = summarizeFleetJoinVerification([
      executor("exec_a"),
      executor("exec_b"),
      reviewer({
        id: "gate",
        laneRole: "gate-reviewer",
        reviewedTaskIds: ["*"],
        evidenceRefs: ["packages/core/test/exec_a.test.ts", "packages/core/src/exec_b.ts"]
      })
    ]);

    expect(summary.ready).toBe(true);
    expect(summary.approvedVerifierTaskIds).toEqual(["gate"]);
    expect(summary.unverifiedExecutorTaskIds).toEqual([]);
  });

  it("leaves an executor unverified when the gate's [\"*\"] evidence anchors only its sibling", () => {
    const summary = summarizeFleetJoinVerification([
      executor("exec_a"),
      executor("exec_b"),
      reviewer({
        id: "gate",
        laneRole: "gate-reviewer",
        reviewedTaskIds: ["*"],
        evidenceRefs: ["packages/core/test/exec_a.test.ts"]
      })
    ]);

    expect(summary.ready).toBe(false);
    expect(summary.approvedVerifierTaskIds).toEqual(["gate"]);
    expect(summary.unverifiedExecutorTaskIds).toEqual(["exec_b"]);
  });

  it("does not honour [\"*\"] from a code-reviewer", () => {
    const summary = summarizeFleetJoinVerification([
      executor("exec_a"),
      reviewer({ id: "rev", reviewedTaskIds: ["*"], evidenceRefs: ["packages/core/test/exec_a.test.ts"] })
    ]);

    expect(summary.ready).toBe(false);
    expect(summary.unanchoredVerifierTaskIds).toEqual(["rev"]);
    expect(summary.unverifiedExecutorTaskIds).toEqual(["exec_a"]);
  });

  it("covers exactly the executor ids a code-reviewer names", () => {
    const summary = summarizeFleetJoinVerification([
      executor("exec_a"),
      executor("exec_b"),
      reviewer({
        id: "rev_a",
        reviewedTaskIds: ["exec_a", "task_not_in_fan_out"],
        evidenceRefs: ["packages/core/test/exec_a.test.ts", "packages/core/test/exec_b.test.ts"]
      })
    ]);

    expect(summary).toEqual({
      schemaVersion: "fleet-join-verification.v1",
      proof: UNAVAILABLE_VERIFIER_PROOF,
      required: true,
      ready: false,
      requiredExecutorTaskIds: ["exec_a", "exec_b"],
      approvedVerifierTaskIds: ["rev_a"],
      rejectedVerifierTaskIds: [],
      unanchoredVerifierTaskIds: [],
      unverifiedExecutorTaskIds: ["exec_b"],
      verificationNotPassedTaskIds: [],
      reasonCodes: ["executor_unverified"],
      notes: [
        "2 successful writable fleet executor lane(s) require external verifier approval.",
        "1 verifier lane(s) approved with executor-anchored evidence.",
        "Unverified executor task(s): exec_b."
      ]
    });
  });

  it("anchors through the result receipt, diagnostics, and normalized paths", () => {
    const anchored = (evidenceRef: string) =>
      summarizeFleetJoinVerification([
        fleetTask({
          id: "exec_a",
          laneRole: "executor",
          resultReceiptId: "rcpt_exec_a",
          safeResult: {
            summary: "done",
            touchedFiles: ["./packages/core/src/a.ts"],
            verificationStatus: "passed",
            diagnostics: [
              { status: "passed", command: "pnpm test", scope: "packages/core/test/a.test.ts", evidenceRef: "log:a" },
              "not a record"
            ]
          }
        }),
        reviewer({ id: "rev", evidenceRefs: [evidenceRef] })
      ]).ready;

    expect(anchored("rcpt_exec_a")).toBe(true);
    expect(anchored("packages/core/src/a.ts")).toBe(true);
    expect(anchored("packages/core/src/../src/a.ts/")).toBe(true);
    expect(anchored("packages/core/test/a.test.ts")).toBe(true);
    expect(anchored("log:a")).toBe(true);
    expect(anchored("packages/core/src/b.ts")).toBe(false);
  });

  it("records an approval whose evidence anchors nothing as unanchored", () => {
    const summary = summarizeFleetJoinVerification([
      executor("exec_a"),
      reviewer({ id: "rev", evidenceRefs: ["receipt:somewhere-else"] })
    ]);

    expect(summary.ready).toBe(false);
    expect(summary.approvedVerifierTaskIds).toEqual([]);
    expect(summary.unanchoredVerifierTaskIds).toEqual(["rev"]);
    expect(summary.notes).toEqual([
      "1 successful writable fleet executor lane(s) require external verifier approval.",
      "Verifier task(s) lacked executor-anchored evidence: rev.",
      "Unverified executor task(s): exec_a."
    ]);
  });

  it("ignores approvals without evidence, unfinished reviewers, and unrecognized verdicts", () => {
    const summary = summarizeFleetJoinVerification([
      executor("exec_a"),
      reviewer({ id: "rev_no_evidence" }),
      reviewer({ id: "rev_running", status: "running", evidenceRefs: ["packages/core/test/exec_a.test.ts"] }),
      reviewer({ id: "rev_vague", reviewDecision: "looks fine", evidenceRefs: ["packages/core/test/exec_a.test.ts"] }),
      fleetTask({ id: "qa", laneRole: "qa", safeResult: { reviewDecision: "approve", evidenceRefs: ["packages/core/test/exec_a.test.ts"] } })
    ]);

    expect(summary.approvedVerifierTaskIds).toEqual([]);
    expect(summary.unanchoredVerifierTaskIds).toEqual([]);
    expect(summary.rejectedVerifierTaskIds).toEqual([]);
    expect(summary.unverifiedExecutorTaskIds).toEqual(["exec_a"]);
    expect(summary.ready).toBe(false);
  });

  it("blocks the join on a rejected verdict even when another reviewer approved", () => {
    const summary = summarizeFleetJoinVerification([
      executor("exec_a"),
      reviewer({ id: "rev_ok", evidenceRefs: ["packages/core/test/exec_a.test.ts"] }),
      reviewer({ id: "rev_no", reviewDecision: "Changes_Requested", evidenceRefs: ["packages/core/test/exec_a.test.ts"] })
    ]);

    expect(summary).toEqual({
      schemaVersion: "fleet-join-verification.v1",
      proof: UNAVAILABLE_VERIFIER_PROOF,
      required: true,
      ready: false,
      requiredExecutorTaskIds: ["exec_a"],
      approvedVerifierTaskIds: ["rev_ok"],
      rejectedVerifierTaskIds: ["rev_no"],
      unanchoredVerifierTaskIds: [],
      unverifiedExecutorTaskIds: [],
      verificationNotPassedTaskIds: [],
      reasonCodes: ["verifier_rejected"],
      notes: [
        "1 successful writable fleet executor lane(s) require external verifier approval.",
        "1 verifier lane(s) approved with executor-anchored evidence.",
        "Rejected verifier task(s): rev_no."
      ]
    });
  });

  it("counts a rejection even without evidence and with no executor to verify", () => {
    const summary = summarizeFleetJoinVerification([reviewer({ id: "rev_no", reviewDecision: "blocked" })]);
    expect(summary.required).toBe(false);
    expect(summary.ready).toBe(false);
    expect(summary.notes).toEqual(["Rejected verifier task(s): rev_no."]);
  });
});

// Byte-identical goldens for the two completion example renderers. The CLI problem envelope and the
// validator error carry fleetCompletionResultExample; the delegation brief renders
// fleetCompletionExample. Both must keep emitting exactly these strings for every preset.
const RESULT_EXAMPLE_GOLDENS: Record<string, string> = {
  explorer: `--result '{"summary":"done","findings":["finding with evidence"],"evidenceRefs":["path/to/test.ts"]}'`,
  librarian: `--result '{"summary":"done","findings":["finding with evidence"],"evidenceRefs":["path/to/test.ts"]}'`,
  planner: `--result '{"summary":"done","planPath":"path/to/plan.md","acceptanceCriteria":["targeted verification passes"],"evidenceRefs":["path/to/test.ts"]}'`,
  metis: `--result '{"summary":"done","findings":["finding with evidence"],"riskRegister":["risk and mitigation"],"evidenceRefs":["path/to/test.ts"]}'`,
  momus: `--result '{"summary":"done","reviewDecision":"approve","findings":["finding with evidence"],"evidenceRefs":["path/to/test.ts"]}'`,
  executor: `--result '{"summary":"done","commands":["pnpm test"],"touchedFiles":["path/to/file.ts"],"diagnostics":[{"status":"passed","command":"pnpm test","scope":"path/to/file.ts","evidenceRef":"path/to/test.ts"}],"evidenceRefs":["path/to/test.ts"],"verificationStatus":"passed"}'`,
  qa: `--result '{"summary":"done","surfaceEvidence":["scenario passed"],"adversarialCases":["invalid input rejected"],"verificationStatus":"passed"}'`,
  "code-reviewer": `--result '{"summary":"done","reviewDecision":"approve","findings":["finding with evidence"],"evidenceRefs":["path/to/test.ts"],"reviewedTaskIds":["task_reviewed"]}'`,
  "gate-reviewer": `--result '{"summary":"done","reviewDecision":"approve","evidenceRefs":["path/to/test.ts"],"verificationStatus":"passed","reviewedTaskIds":["task_reviewed"]}'`,
  "category:quick": `--result '{"summary":"done","findings":["finding with evidence"],"evidenceRefs":["path/to/test.ts"]}'`,
  "category:standard": `--result '{"summary":"done","evidenceRefs":["path/to/test.ts"]}'`,
  "category:deep": `--result '{"summary":"done","evidenceRefs":["path/to/test.ts"]}'`,
  "category:gate": `--result '{"summary":"done","reviewDecision":"approve","evidenceRefs":["path/to/test.ts"]}'`
};

const BRIEF_EXAMPLE_GOLDENS: Record<string, string> = {
  explorer: `{"summary":"...","findings":"...","evidenceRefs":["..."]}`,
  librarian: `{"summary":"...","findings":"...","evidenceRefs":["..."]}`,
  planner: `{"summary":"...","planPath":"...","acceptanceCriteria":"...","evidenceRefs":["..."]}`,
  metis: `{"summary":"...","findings":"...","riskRegister":"...","evidenceRefs":["..."]}`,
  momus: `{"summary":"...","reviewDecision":"approve|reject|revise","findings":"...","evidenceRefs":["..."]}`,
  executor: `{"summary":"...","commands":["..."],"touchedFiles":["..."],"diagnostics":[{"command":"...","scope":"...","status":"passed","evidenceRef":"..."}],"evidenceRefs":["..."],"verificationStatus":"passed|failed|blocked"}`,
  qa: `{"summary":"...","surfaceEvidence":"...","adversarialCases":["..."],"verificationStatus":"passed|failed|blocked"}`,
  "code-reviewer": `{"summary":"...","reviewDecision":"approve|reject|revise","findings":"...","evidenceRefs":["..."],"reviewedTaskIds":["..."]}`,
  "gate-reviewer": `{"summary":"...","reviewDecision":"approve|reject|revise","evidenceRefs":["..."],"verificationStatus":"passed|failed|blocked","reviewedTaskIds":["..."]}`,
  "category:quick": `{"summary":"...","findings":"...","evidenceRefs":["..."]}`,
  "category:standard": `{"summary":"...","evidenceRefs":["..."]}`,
  "category:deep": `{"summary":"...","evidenceRefs":["..."]}`,
  "category:gate": `{"summary":"...","reviewDecision":"approve|reject|revise","evidenceRefs":["..."]}`
};

const PRESET_CASES: Array<{ key: string; laneRole?: string; fleetCategory?: string }> = [
  ...FLEET_LANE_ROLES.map((laneRole) => ({ key: laneRole, laneRole })),
  ...FLEET_LANE_CATEGORIES.map((fleetCategory) => ({ key: `category:${fleetCategory}`, fleetCategory }))
];

/** Every completion field, in declaration order, so the full example tables are pinned too. */
const EVERY_FIELD: FleetCompletionField[] = [
  "summary",
  "findings",
  "planPath",
  "acceptanceCriteria",
  "riskRegister",
  "commands",
  "touchedFiles",
  "diagnostics",
  "evidenceRefs",
  "verificationStatus",
  "surfaceEvidence",
  "adversarialCases",
  "reviewDecision",
  "reviewedTaskIds",
  "reviewedHeads"
];

function everyFieldContract(): FleetCompletionContract {
  return {
    schemaVersion: "fleet-completion.v1",
    requiredResultFields: [...EVERY_FIELD],
    description: "every field",
    externalVerifierRequired: false
  };
}

function everyFieldTask(): WorkflowTask {
  const policy = resolveFleetLanePolicy({ fleetCategory: "standard" });
  const fleet = { ...policy.fleet!, completionContract: everyFieldContract() };
  return fleetTask({ id: "task_every_field", metadata: { fleet } });
}

describe("fleet completion example goldens", () => {
  it("covers every role preset and every category contract", () => {
    expect(PRESET_CASES.map(({ key }) => key).sort()).toEqual(Object.keys(RESULT_EXAMPLE_GOLDENS).sort());
    expect(Object.keys(BRIEF_EXAMPLE_GOLDENS).sort()).toEqual(Object.keys(RESULT_EXAMPLE_GOLDENS).sort());
  });

  it.each(PRESET_CASES)("renders the $key result example byte-identically", ({ key, laneRole, fleetCategory }) => {
    const task = fleetTask({ id: `task_${key}`, laneRole, fleetCategory });
    expect(fleetCompletionResultExample(task)).toBe(RESULT_EXAMPLE_GOLDENS[key]);
  });

  it.each(PRESET_CASES)("renders the $key brief example byte-identically", ({ key, laneRole, fleetCategory }) => {
    const policy = resolveFleetLanePolicy({ laneRole, fleetCategory });
    expect(JSON.stringify(fleetCompletionExample(policy.fleet!.completionContract))).toBe(BRIEF_EXAMPLE_GOLDENS[key]);
  });

  it("falls back to a summary-only result example for a task without fleet metadata", () => {
    const task = fleetTask({ id: "plain", metadata: {} });
    expect(fleetCompletionResultExample(task)).toBe(`--result '{"summary":"done"}'`);
    expect(fleetCompletionRequiredShape(task)).toEqual({ summary: "done" });
  });

  it("pins the result example value of every completion field", () => {
    expect(fleetCompletionResultExample(everyFieldTask())).toBe(
      `--result '{"summary":"done","findings":["finding with evidence"],"planPath":"path/to/plan.md",` +
      `"acceptanceCriteria":["targeted verification passes"],"riskRegister":["risk and mitigation"],` +
      `"commands":["pnpm test"],"touchedFiles":["path/to/file.ts"],"diagnostics":[{"status":"passed",` +
      `"command":"pnpm test","scope":"path/to/file.ts","evidenceRef":"path/to/test.ts"}],` +
      `"evidenceRefs":["path/to/test.ts"],"verificationStatus":"passed","surfaceEvidence":["scenario passed"],` +
      `"adversarialCases":["invalid input rejected"],"reviewDecision":"approve","reviewedTaskIds":["task_reviewed"],` +
      `"reviewedHeads":{"task_reviewed":"${FULL_SHA}"}}'`
    );
  });

  it("pins the brief placeholder of every completion field", () => {
    expect(JSON.stringify(fleetCompletionExample(everyFieldContract()))).toBe(
      `{"summary":"...","findings":"...","planPath":"...","acceptanceCriteria":"...","riskRegister":"...",` +
      `"commands":["..."],"touchedFiles":["..."],"diagnostics":[{"command":"...","scope":"...","status":"passed",` +
      `"evidenceRef":"..."}],"evidenceRefs":["..."],"verificationStatus":"passed|failed|blocked",` +
      `"surfaceEvidence":"...","adversarialCases":["..."],"reviewDecision":"approve|reject|revise",` +
      `"reviewedTaskIds":["..."],"reviewedHeads":{"task_executor":"${FULL_SHA}"}}`
    );
  });

  it("keeps the placeholder fallback for a field name persisted outside the typed vocabulary", () => {
    // readFleetLaneMetadata admits any string field from stored metadata. The brief renders it as a
    // bare placeholder; the --result example has no value for it, so JSON drops the key.
    const contract = {
      ...everyFieldContract(),
      requiredResultFields: ["summary", "legacyField", "constructor"] as unknown as FleetCompletionField[]
    };
    expect(JSON.stringify(fleetCompletionExample(contract))).toBe(`{"summary":"...","legacyField":"...","constructor":"..."}`);
    const policy = resolveFleetLanePolicy({ fleetCategory: "standard" });
    const task = fleetTask({ id: "legacy", metadata: { fleet: { ...policy.fleet!, completionContract: contract } } });
    expect(fleetCompletionResultExample(task)).toBe(`--result '{"summary":"done"}'`);
  });

  it("hands every caller a fresh brief example it may rewrite in place", () => {
    const contract = everyFieldContract();
    const first = fleetCompletionExample(contract);
    (first.commands as string[]).push("mutated");
    (first.diagnostics as Array<Record<string, unknown>>)[0]!.scope = "mutated";
    (first.reviewedHeads as Record<string, string>).task_executor = "mutated";
    expect(JSON.stringify(fleetCompletionExample(contract))).toBe(JSON.stringify(fleetCompletionExample(everyFieldContract())));
    expect(fleetCompletionExample(contract).commands).toEqual(["..."]);
  });
});

function validationProblems(task: WorkflowTask, safeResult: Record<string, unknown>): FleetCompletionContractViolationError {
  try {
    validateFleetCompletionResult({ task, status: "succeeded", safeResult });
  } catch (error) {
    if (error instanceof FleetCompletionContractViolationError) return error;
    throw error;
  }
  throw new Error("expected a completion contract violation");
}

const VALID_EXECUTOR_RESULT = {
  summary: "done",
  commands: ["pnpm test"],
  touchedFiles: ["packages/core/src/fleet-lanes.ts"],
  diagnostics: [{ status: "passed", command: "pnpm test", scope: "packages/core", evidenceRef: "packages/core/test/a.test.ts" }],
  evidenceRefs: ["packages/core/test/a.test.ts"],
  verificationStatus: "passed"
};

const VALID_CODE_REVIEW_RESULT = {
  summary: "reviewed",
  reviewDecision: "approve",
  findings: ["no blocking issue"],
  evidenceRefs: ["receipt:review"],
  reviewedTaskIds: ["task_executor"]
};

describe("required fleet verificationStatus vocabulary", () => {
  const result = (verificationStatus: unknown) => ({
    ...VALID_EXECUTOR_RESULT,
    ...VALID_CODE_REVIEW_RESULT,
    surfaceEvidence: ["scenario checked"],
    adversarialCases: ["invalid input rejected"],
    verificationStatus
  });

  describe.each(["executor", "qa", "gate-reviewer"])("%s lane", (laneRole) => {
    it.each(["banana", "pass", "ready", 1, true, ["passed"], { status: "passed" }])(
      "rejects an invalid verification status: %j",
      (verificationStatus) => {
        const task = fleetTask({ id: "task_status", laneRole });
        const violation = validationProblems(task, result(verificationStatus));
        expect(violation.code).toBe("completion_contract_violation");
        expect(violation.problems).toEqual(["result.verificationStatus must be passed, failed, or blocked"]);
      }
    );

    it.each(["passed", "failed", "blocked", " PASSED "])("accepts the recognized status %j", (verificationStatus) => {
      const task = fleetTask({ id: "task_status", laneRole });
      expect(() => validateFleetCompletionResult({ task, status: "succeeded", safeResult: result(verificationStatus) })).not.toThrow();
    });
  });

  it("leaves non-fleet results outside the fleet contract", () => {
    const task = fleetTask({ id: "task_plain" });
    expect(() => validateFleetCompletionResult({ task, status: "succeeded", safeResult: { verificationStatus: "custom" } })).not.toThrow();
  });

  it("does not impose success-result validation on failed task completion", () => {
    const task = fleetTask({ id: "task_failed", laneRole: "gate-reviewer" });
    expect(() => validateFleetCompletionResult({ task, status: "failed", safeResult: { verificationStatus: "custom" } })).not.toThrow();
  });
});

describe("validateFleetCompletionResult problem messages", () => {
  it.each([
    {
      name: "an empty executor result",
      laneRole: "executor",
      safeResult: {},
      problems: [
        "result.summary is required for executor lanes",
        "result.commands is required for executor lanes",
        "result.touchedFiles is required for executor lanes",
        "result.diagnostics is required for executor lanes",
        "result.evidenceRefs is required for executor lanes",
        "result.verificationStatus is required for executor lanes",
        "diagnostics must include at least one passed entry with command, scope, and evidenceRef"
      ],
      message: /^Workflow task task_executor is a executor fleet lane; successful completion requires result fields: summary, commands, touchedFiles, diagnostics, evidenceRefs, verificationStatus; successful completion diagnostics must include at least one passed diagnostic entry with command, scope, and evidenceRef\. Problems: result\.summary is required for executor lanes; .*\. Example: --result '\{"summary":"done",.*\}'\.$/
    },
    {
      name: "whitespace and empty containers as missing values",
      laneRole: "explorer",
      safeResult: { summary: "   ", findings: [], evidenceRefs: {} },
      problems: [
        "result.summary is required for explorer lanes",
        "result.findings is required for explorer lanes",
        "result.evidenceRefs is required for explorer lanes"
      ],
      message: /requires result fields: summary, findings, evidenceRefs\. Problems:/
    },
    {
      name: "a diagnostic that failed or lacks evidence",
      laneRole: "executor",
      safeResult: {
        ...VALID_EXECUTOR_RESULT,
        diagnostics: [
          { status: "failed", command: "pnpm test", scope: "packages/core", evidenceRef: "log" },
          { status: "passed", command: "pnpm test", scope: "packages/core" },
          { status: "skipped", command: "pnpm test", scope: "packages/core", evidenceRef: "log" },
          "passed"
        ]
      },
      problems: [
        "diagnostics must include at least one passed entry with command, scope, and evidenceRef",
        "diagnostics must include at least one passed entry whose scope covers touched file packages/core/src/fleet-lanes.ts"
      ],
      message: /successful completion diagnostics must cover every touched file\. Missing diagnostic coverage for: packages\/core\/src\/fleet-lanes\.ts\. Problems:/
    },
    {
      name: "a passed diagnostic scoped to another workspace",
      laneRole: "executor",
      safeResult: {
        ...VALID_EXECUTOR_RESULT,
        touchedFiles: ["packages/core/src/fleet-lanes.ts", "./apps/cli/src/index.ts"],
        diagnostics: [{ status: "passed", command: "pnpm test", scope: "apps/cli", evidenceRef: "log" }]
      },
      problems: [
        "diagnostics must include at least one passed entry whose scope covers touched file packages/core/src/fleet-lanes.ts"
      ],
      message: /Missing diagnostic coverage for: packages\/core\/src\/fleet-lanes\.ts\. Problems:/
    },
    {
      name: "a vague review decision",
      laneRole: "code-reviewer",
      safeResult: { ...VALID_CODE_REVIEW_RESULT, reviewDecision: "looks good to me" },
      problems: ["result.reviewDecision must be a recognizable approve, reject, or revise verdict"],
      message: /^Workflow task task_code-reviewer is a code-reviewer fleet lane; successful completion reviewDecision must be a recognizable approve, reject, or revise verdict\. Problems: result\.reviewDecision must be a recognizable approve, reject, or revise verdict\. Example: --result '.*'\.$/
    },
    {
      name: "a code-reviewer claiming whole-fan-out coverage",
      laneRole: "code-reviewer",
      safeResult: { ...VALID_CODE_REVIEW_RESULT, reviewedTaskIds: ["*"] },
      problems: ['result.reviewedTaskIds ["*"] is reserved for gate-reviewer lanes'],
      message: /reviewedTaskIds \["\*"\] is reserved for gate-reviewer lanes\. Name the exact executor task ids covered by this review\. Problems:/
    },
    {
      name: "a short reviewed head",
      laneRole: "code-reviewer",
      safeResult: { ...VALID_CODE_REVIEW_RESULT, reviewedHeads: { task_executor: "abc123" } },
      problems: ["result.reviewedHeads must map reviewed executor task ids to full commit SHAs"],
      message: /when provided, reviewedHeads must bind reviewed executor task ids to immutable full commit SHAs\. Problems:/
    },
    {
      name: "an empty or array reviewedHeads",
      laneRole: "gate-reviewer",
      safeResult: {
        summary: "gated",
        reviewDecision: "pass",
        evidenceRefs: ["receipt:gate"],
        verificationStatus: "passed",
        reviewedTaskIds: ["*"],
        reviewedHeads: []
      },
      problems: ["result.reviewedHeads must map reviewed executor task ids to full commit SHAs"],
      message: /^Workflow task task_gate-reviewer is a gate-reviewer fleet lane; /
    },
    {
      name: "reviewedHeads that add an unreviewed task",
      laneRole: "code-reviewer",
      safeResult: { ...VALID_CODE_REVIEW_RESULT, reviewedHeads: { task_executor: FULL_SHA, task_extra: FULL_SHA } },
      problems: ["result.reviewedHeads keys must exactly match result.reviewedTaskIds"],
      message: /reviewedHeads cannot omit or add executor task ids\. Problems:/
    },
    {
      name: "a category-only lane without a role",
      fleetCategory: "gate",
      safeResult: { summary: "gated" },
      problems: [
        "result.reviewDecision is required for fleet lanes",
        "result.evidenceRefs is required for fleet lanes",
        "result.reviewDecision must be a recognizable approve, reject, or revise verdict"
      ],
      message: /^Workflow task task_category:gate is a fleet lane; successful completion requires result fields: reviewDecision, evidenceRefs; successful completion reviewDecision must be a recognizable approve, reject, or revise verdict\. Problems: .*\. Example: --result '\{"summary":"done","reviewDecision":"approve","evidenceRefs":\["path\/to\/test\.ts"\]\}'\.$/
    }
  ] as Array<{
    name: string;
    laneRole?: string;
    fleetCategory?: string;
    safeResult: Record<string, unknown>;
    problems: string[];
    message: RegExp;
  }>)("rejects $name", ({ laneRole, fleetCategory, safeResult, problems, message }) => {
    const key = laneRole ?? `category:${fleetCategory}`;
    const task = fleetTask({ id: `task_${key}`, laneRole, fleetCategory });
    const violation = validationProblems(task, safeResult);
    expect(violation.code).toBe("completion_contract_violation");
    expect(violation.taskId).toBe(`task_${key}`);
    expect(violation.problems).toEqual(problems);
    expect(violation.requiredShape).toEqual(fleetCompletionRequiredShape(task));
    expect(violation.message).toMatch(message);
    expect(violation.message.endsWith(`Example: ${RESULT_EXAMPLE_GOLDENS[key]}.`)).toBe(true);
  });

  it.each([
    ["the workspace path", "packages/core"],
    ["the exact file", "packages/core/src/fleet-lanes.ts"],
    ["a symbol-annotated file", "packages/core/src/fleet-lanes.ts :: validateFleetCompletionResult"],
    ["the package name", "@serai/core"],
    ["a bare dot", "."],
    ["a repo-wide glob", "**"],
    ["a repo-wide keyword", "Full_Suite"],
    ["a single-segment glob", "packages/core/src/*.ts"],
    ["a recursive glob", "packages/core/**"],
    ["a question-mark glob", "packages/*/src/fleet-?anes.ts"],
    ["one entry of a scope list", "apps/cli, packages/core; docs"],
    ["a dot-relative directory", "./packages/core/"]
  ])("accepts a passed diagnostic scoped to %s", (_name, scope) => {
    const task = fleetTask({ id: "task_executor", laneRole: "executor" });
    expect(() => validateFleetCompletionResult({
      task,
      status: "succeeded",
      safeResult: {
        ...VALID_EXECUTOR_RESULT,
        diagnostics: [{ status: "passed", command: "pnpm test", scope, evidenceRef: "log" }]
      }
    })).not.toThrow();
  });

  it.each([
    ["a sibling workspace", "apps/cli"],
    ["an extensionless prefix of the file", "packages/core/src/fleet-lanes"],
    ["a partial directory name", "packages/cor"],
    ["a glob for another extension", "packages/core/src/*.tsx"],
    ["an annotation without surrounding whitespace", "packages/core/src/fleet-lanes.ts::validate"]
  ])("rejects a passed diagnostic scoped to %s", (_name, scope) => {
    const task = fleetTask({ id: "task_executor", laneRole: "executor" });
    const violation = validationProblems(task, {
      ...VALID_EXECUTOR_RESULT,
      diagnostics: [{ status: "passed", command: "pnpm test", scope, evidenceRef: "log" }]
    });
    expect(violation.problems).toEqual([
      "diagnostics must include at least one passed entry whose scope covers touched file packages/core/src/fleet-lanes.ts"
    ]);
  });

  it.each(["constructor", "__proto__", "toString", "hasOwnProperty"])(
    "returns a coverage problem for prototype-key diagnostic scope %s",
    (scope) => {
      const task = fleetTask({ id: "task_executor", laneRole: "executor" });
      // Parse lane-supplied JSON so the scope reaches the public validator as untrusted input.
      const safeResult = JSON.parse(JSON.stringify({
        ...VALID_EXECUTOR_RESULT,
        diagnostics: [{ status: "passed", command: "pnpm test", scope, evidenceRef: "log" }]
      }));
      const violation = validationProblems(task, safeResult);
      expect(violation.code).toBe("completion_contract_violation");
      expect(violation.taskId).toBe(task.id);
      expect(violation.requiredShape).toEqual(fleetCompletionRequiredShape(task));
      expect(violation.problems).toEqual([
        "diagnostics must include at least one passed entry whose scope covers touched file packages/core/src/fleet-lanes.ts"
      ]);
      expect(violation.message).toMatch(/Missing diagnostic coverage for: packages\/core\/src\/fleet-lanes\.ts\. Problems:/);
    }
  );

  it.each([".", "  .  ", "apps/cli; .", ". :: full suite"])(
    "accepts dot scope %s as coverage across the repository",
    (scope) => {
      const task = fleetTask({ id: "task_executor", laneRole: "executor" });
      expect(() => validateFleetCompletionResult({
        task,
        status: "succeeded",
        safeResult: {
          ...VALID_EXECUTOR_RESULT,
          touchedFiles: ["packages/core/src/fleet-lanes.ts", "apps/cli/src/index.ts", "docs/ARCHITECTURE.md", "README.md"],
          diagnostics: [{ status: "passed", command: "pnpm test", scope, evidenceRef: "log" }]
        }
      })).not.toThrow();
    }
  );

  it.each(["pass", "PASSED", "clean", "ok", "success", "Succeeded", "unchanged"])(
    "treats diagnostic status %s as passed",
    (status) => {
      const task = fleetTask({ id: "task_executor", laneRole: "executor" });
      expect(() => validateFleetCompletionResult({
        task,
        status: "succeeded",
        safeResult: {
          ...VALID_EXECUTOR_RESULT,
          diagnostics: [{ status, command: "pnpm test", scope: "packages/core", evidenceRefs: ["log"] }]
        }
      })).not.toThrow();
    }
  );

  it("skips validation for non-successful completions and lanes without a contract", () => {
    const executorTask = fleetTask({ id: "task_executor", laneRole: "executor" });
    for (const status of ["failed", "blocked", "cancelled", "running"] as const) {
      expect(() => validateFleetCompletionResult({ task: executorTask, status, safeResult: {} })).not.toThrow();
    }
    expect(() => validateFleetCompletionResult({
      task: fleetTask({ id: "plain", metadata: {} }),
      status: "succeeded",
      safeResult: {}
    })).not.toThrow();
    expect(() => validateFleetCompletionResult({ task: executorTask, status: "succeeded", safeResult: VALID_EXECUTOR_RESULT })).not.toThrow();
  });
});

// Issue #189, operator decision D56: fail closed. verificationStatus outranks
// reviewDecision; approve makes a lane ready only when verification passed.
const VERIFICATION_INPUTS: Array<[label: string, value: unknown, klass: string]> = [
  ["passed", "passed", "passed"],
  ["PASSED padded", " PASSED ", "passed"],
  ["failed", "failed", "failed"],
  ["blocked", "blocked", "blocked"],
  ["missing", undefined, "missing"],
  ["null", null, "missing"],
  ["empty", "  ", "missing"],
  ["unknown word", "banana", "unknown"],
  ["near-miss pass", "pass", "unknown"],
  ["boolean", true, "unknown"],
  ["array", ["passed"], "unknown"]
];
const DECISION_INPUTS: Array<[label: string, value: unknown, klass: string]> = [
  ["approve", "approve", "approve"],
  ["Approved", "Approved", "approve"],
  ["reject", "reject", "reject"],
  ["revise", "revise", "reject"],
  ["missing", undefined, "missing"],
  ["empty", "", "missing"],
  ["unknown word", "lgtm", "unknown"],
  ["boolean", true, "unknown"]
];
const PRECEDENCE_MATRIX = VERIFICATION_INPUTS.flatMap(([verificationLabel, verificationStatus, verification]) =>
  DECISION_INPUTS.map(([decisionLabel, reviewDecision, decision]) => ({
    verificationLabel, verificationStatus, verification, decisionLabel, reviewDecision, decision
  }))
);

function expectedReasonCode(verification: string, decision: string, verificationRequired: boolean): string | undefined {
  if (decision === "reject") return "review_rejected";
  const satisfied = verification === "passed" || (verification === "missing" && !verificationRequired);
  if (!satisfied) return "verification_not_passed";
  return decision === "approve" ? undefined : "review_not_approved";
}

describe("resolveFleetReadinessPrecedence", () => {
  it.each(PRECEDENCE_MATRIX)(
    "verificationStatus $verificationLabel x reviewDecision $decisionLabel (contract declares verificationStatus)",
    ({ verificationStatus, verification, reviewDecision, decision }) => {
      const resolved = resolveFleetReadinessPrecedence({ verificationStatus, reviewDecision });
      const reasonCode = expectedReasonCode(verification, decision, true);
      expect(resolved).toEqual({ ready: reasonCode === undefined, verification, decision, ...(reasonCode ? { reasonCode } : {}) });
      // The whole rule in one line: ready exactly when verification passed AND the verdict approves.
      expect(resolved.ready).toBe(verification === "passed" && decision === "approve");
      expect(resolveFleetReadinessPrecedence({ verificationStatus, reviewDecision, verificationRequired: true })).toEqual(resolved);
    }
  );

  it.each(PRECEDENCE_MATRIX)(
    "verificationStatus $verificationLabel x reviewDecision $decisionLabel (contract declares no verificationStatus)",
    ({ verificationStatus, verification, reviewDecision, decision }) => {
      const resolved = resolveFleetReadinessPrecedence({ verificationStatus, reviewDecision, verificationRequired: false });
      const reasonCode = expectedReasonCode(verification, decision, false);
      expect(resolved).toEqual({ ready: reasonCode === undefined, verification, decision, ...(reasonCode ? { reasonCode } : {}) });
      // Only an absent status is waived; a present one that is not passed still blocks.
      expect(resolved.ready).toBe((verification === "passed" || verification === "missing") && decision === "approve");
    }
  );

  it.each([
    ["failed", "approve"],
    ["blocked", "approve"],
    ["banana", "approve"],
    [undefined, "approve"]
  ])("never lets approve outrank verificationStatus %j", (verificationStatus, reviewDecision) => {
    expect(resolveFleetReadinessPrecedence({ verificationStatus, reviewDecision })).toMatchObject({
      ready: false,
      reasonCode: "verification_not_passed"
    });
  });

  it("keeps a reviewer's reject as a reject when verification passed", () => {
    expect(resolveFleetReadinessPrecedence({ verificationStatus: "passed", reviewDecision: "reject" })).toEqual({
      ready: false,
      verification: "passed",
      decision: "reject",
      reasonCode: "review_rejected"
    });
  });

  it.each(VERIFICATION_INPUTS)("classifies verificationStatus %s", (_label, value, klass) => {
    expect(classifyFleetVerificationStatus(value)).toBe(klass);
    expect(fleetVerificationSatisfied(value)).toBe(klass === "passed");
    expect(fleetVerificationSatisfied(value, false)).toBe(klass === "passed" || klass === "missing");
  });

  it.each(DECISION_INPUTS)("classifies reviewDecision %s", (_label, value, klass) => {
    expect(classifyFleetReviewDecision(value)).toBe(klass);
  });
});

describe("fleet join fails closed on verification status (issue #189)", () => {
  const anchoredGate = (verificationStatus: unknown, reviewDecision = "approve") => reviewer({
    id: "gate",
    laneRole: "gate-reviewer",
    reviewDecision,
    verificationStatus,
    reviewedTaskIds: ["exec_a"],
    evidenceRefs: ["packages/core/test/exec_a.test.ts"]
  });

  // The reporter's table: rows 2 and 3 were ready=true before the fix.
  it.each([
    ["passed", "approve", true],
    ["failed", "approve", false],
    ["blocked", "approve", false],
    ["failed", "reject", false]
  ])("gate verificationStatus %j with reviewDecision %j gives ready=%j", (verificationStatus, reviewDecision, ready) => {
    const summary = summarizeFleetJoinVerification([executor("exec_a"), anchoredGate(verificationStatus, reviewDecision)]);
    expect(summary.ready).toBe(ready);
  });

  it.each(["failed", "blocked", "banana", true, undefined])(
    "names an approving gate-reviewer whose verificationStatus is %j with the stable code",
    (verificationStatus) => {
      const summary = summarizeFleetJoinVerification([executor("exec_a"), anchoredGate(verificationStatus)]);
      expect(summary).toEqual({
        schemaVersion: "fleet-join-verification.v1",
      proof: UNAVAILABLE_VERIFIER_PROOF,
        required: true,
        ready: false,
        requiredExecutorTaskIds: ["exec_a"],
        approvedVerifierTaskIds: [],
        rejectedVerifierTaskIds: [],
        unanchoredVerifierTaskIds: [],
        unverifiedExecutorTaskIds: ["exec_a"],
        verificationNotPassedTaskIds: ["gate"],
        reasonCodes: ["verification_not_passed", "executor_unverified"],
        notes: [
          "Verification not passed (verification_not_passed): gate. A review approval cannot make these ready.",
          "1 successful writable fleet executor lane(s) require external verifier approval.",
          "Unverified executor task(s): exec_a."
        ]
      });
    }
  );

  it("stays not ready when a second reviewer approves cleanly beside the failed-verification approval", () => {
    const summary = summarizeFleetJoinVerification([
      executor("exec_a"),
      anchoredGate("failed"),
      reviewer({ id: "rev_ok", evidenceRefs: ["packages/core/test/exec_a.test.ts"] })
    ]);
    expect(summary.approvedVerifierTaskIds).toEqual(["rev_ok"]);
    expect(summary.unverifiedExecutorTaskIds).toEqual([]);
    expect(summary.verificationNotPassedTaskIds).toEqual(["gate"]);
    expect(summary.reasonCodes).toEqual(["verification_not_passed"]);
    expect(summary.ready).toBe(false);
  });

  it("keeps a rejecting gate with failed verification in the rejected list, not rewritten", () => {
    const summary = summarizeFleetJoinVerification([executor("exec_a"), anchoredGate("failed", "reject")]);
    expect(summary.rejectedVerifierTaskIds).toEqual(["gate"]);
    expect(summary.verificationNotPassedTaskIds).toEqual([]);
    expect(summary.reasonCodes).toEqual(["verifier_rejected", "executor_unverified"]);
  });

  it("applies the rule to a code-reviewer that volunteers a failed status, and waives only an absent one", () => {
    const codeReview = (verificationStatus?: unknown) => summarizeFleetJoinVerification([
      executor("exec_a"),
      reviewer({
        id: "rev",
        evidenceRefs: ["packages/core/test/exec_a.test.ts"],
        ...(verificationStatus === undefined ? {} : { verificationStatus })
      })
    ]);
    expect(codeReview().ready).toBe(true);
    expect(codeReview("passed").ready).toBe(true);
    expect(codeReview("failed")).toMatchObject({ ready: false, verificationNotPassedTaskIds: ["rev"], approvedVerifierTaskIds: [] });
    expect(codeReview("blocked")).toMatchObject({ ready: false, verificationNotPassedTaskIds: ["rev"], approvedVerifierTaskIds: [] });
  });

  it.each(["failed", "blocked", "banana", null])(
    "does not let a clean approval cover an executor whose own verificationStatus is %j",
    (verificationStatus) => {
      const summary = summarizeFleetJoinVerification([
        executor("exec_a", "succeeded", verificationStatus),
        executor("exec_b"),
        reviewer({
          id: "gate",
          laneRole: "gate-reviewer",
          reviewedTaskIds: ["*"],
          evidenceRefs: ["packages/core/test/exec_a.test.ts", "packages/core/test/exec_b.test.ts"]
        })
      ]);
      expect(summary.ready).toBe(false);
      expect(summary.approvedVerifierTaskIds).toEqual(["gate"]);
      expect(summary.verificationNotPassedTaskIds).toEqual(["exec_a"]);
      expect(summary.unverifiedExecutorTaskIds).toEqual(["exec_a"]);
      expect(summary.reasonCodes).toEqual(["verification_not_passed", "executor_unverified"]);
    }
  );

  it("reports no reason code exactly when the join is ready", () => {
    const ready = summarizeFleetJoinVerification([executor("exec_a"), anchoredGate("passed")]);
    expect(ready).toMatchObject({ ready: true, reasonCodes: [], verificationNotPassedTaskIds: [], approvedVerifierTaskIds: ["gate"] });
  });
});

describe("describeFleetCompletionReadiness", () => {
  const gate = fleetTask({ id: "task_gate", laneRole: "gate-reviewer", status: "running" });
  const gateResult = (verificationStatus: unknown, reviewDecision = "approve") => ({
    summary: "reviewed",
    reviewDecision,
    evidenceRefs: ["packages/core/test/exec_a.test.ts"],
    verificationStatus,
    reviewedTaskIds: ["exec_a"]
  });

  it.each(["failed", "blocked"])("accepts approve with verificationStatus %j as a record and names why it is never ready", (verificationStatus) => {
    const safeResult = gateResult(verificationStatus);
    expect(() => validateFleetCompletionResult({ task: gate, status: "succeeded", safeResult })).not.toThrow();
    expect(describeFleetCompletionReadiness({ task: gate, status: "succeeded", safeResult })).toEqual({
      schemaVersion: "fleet-completion-readiness.v1",
      ready: false,
      reasonCode: "verification_not_passed",
      verificationStatus,
      reviewDecision: "approve",
      message: `Completion recorded, but verificationStatus is ${verificationStatus}: this review cannot make the fleet ready, whatever its reviewDecision. Only verificationStatus passed with an approve verdict does.`
    });
  });

  it("is silent for a passing approval, a stated reject, an unsuccessful completion, and a non-fleet task", () => {
    expect(describeFleetCompletionReadiness({ task: gate, status: "succeeded", safeResult: gateResult("passed") })).toBeUndefined();
    expect(describeFleetCompletionReadiness({ task: gate, status: "succeeded", safeResult: gateResult("failed", "reject") })).toBeUndefined();
    expect(describeFleetCompletionReadiness({ task: gate, status: "failed", safeResult: gateResult("failed") })).toBeUndefined();
    expect(describeFleetCompletionReadiness({
      task: fleetTask({ id: "plain", metadata: {} }),
      status: "succeeded",
      safeResult: gateResult("failed")
    })).toBeUndefined();
  });

  it("tells a writable executor that a failed status keeps it out of the join, and ignores read-only lanes", () => {
    const executorTask = fleetTask({ id: "task_exec", laneRole: "executor", status: "running" });
    expect(describeFleetCompletionReadiness({ task: executorTask, status: "succeeded", safeResult: { verificationStatus: "blocked" } })).toEqual({
      schemaVersion: "fleet-completion-readiness.v1",
      ready: false,
      reasonCode: "verification_not_passed",
      verificationStatus: "blocked",
      message: "Completion recorded, but verificationStatus is blocked: this lane cannot be verified for the fleet join, even if a reviewer approves it."
    });
    expect(describeFleetCompletionReadiness({ task: executorTask, status: "succeeded", safeResult: { verificationStatus: "passed" } })).toBeUndefined();
    const qa = fleetTask({ id: "task_qa", laneRole: "qa", status: "running" });
    expect(describeFleetCompletionReadiness({ task: qa, status: "succeeded", safeResult: { verificationStatus: "failed" } })).toBeUndefined();
  });
});

describe("delegate-facing text states the fail-closed rule (issue #189)", () => {
  it.each(["code-reviewer", "gate-reviewer"])("tells a %s that approve needs verification passed", (laneRole) => {
    const rules = resolveFleetLanePolicy({ laneRole }).fleet?.operatingRules ?? [];
    expect(rules.filter((rule) => rule.includes("verification_not_passed"))).toEqual([
      "Approve only when verification passed: a verificationStatus of failed or blocked keeps the fleet not ready whatever reviewDecision says (verification_not_passed), so report reject or revise instead."
    ]);
  });

  it("tells an executor that a failed or blocked status keeps it out of the join", () => {
    const rules = resolveFleetLanePolicy({ laneRole: "executor" }).fleet?.operatingRules ?? [];
    expect(rules).toContain(
      "Report verificationStatus honestly: failed or blocked is recorded, and it keeps this lane out of the fleet join even if a reviewer approves it."
    );
  });

  it.each(["packages/core/src/delegation-messages.ts", "packages/core/src/harness.ts"])("names the stable code in %s", (relativePath) => {
    const text = readFileSync(fileURLToPath(new URL(relativePath, repoRootUrl)), "utf8");
    const lines = text.split("\n").filter((line) => line.includes("verification_not_passed"));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).toMatch(/failed or blocked/);
  });
});

// The review verdict vocabulary is restated as prose in two agent-facing places: the delegation
// brief's completion guidance and the post-compact lane restore. Nothing else ties that prose to the
// validator, so a verdict named there that the validator does not accept would send a lane to a
// guaranteed completion_contract_violation. The prose lists are read straight from the source.
const repoRootUrl = new URL("../../../", import.meta.url);

function sourceVerdictLists(relativePath: string): { approve: string[]; reject: string[] } {
  const text = readFileSync(fileURLToPath(new URL(relativePath, repoRootUrl)), "utf8");
  const lines = text.split("\n").filter((line) => line.includes("reviewDecision") && /approve\/[a-z]/.test(line));
  if (lines.length !== 1) {
    throw new Error(`${relativePath}: expected exactly one reviewDecision verdict prose line, found ${lines.length}`);
  }
  const lists = [...lines[0]!.matchAll(/\b[a-z]+(?:-[a-z]+)*(?:\/[a-z]+(?:-[a-z]+)*)+/g)].map((match) => match[0].split("/"));
  if (lists.length !== 2) {
    throw new Error(`${relativePath}: expected an approve list and a reject list in the verdict prose, found ${lists.length}`);
  }
  return { approve: lists[0]!, reject: lists[1]! };
}

const VERDICT_PROSE_SOURCES = ["packages/core/src/delegation-messages.ts", "packages/core/src/harness.ts"];

function joinVerdict(reviewDecision: string): "approved" | "rejected" | "ignored" {
  const summary = summarizeFleetJoinVerification([
    executor("exec_a"),
    reviewer({ id: "rev", reviewDecision, evidenceRefs: ["packages/core/test/exec_a.test.ts"] })
  ]);
  if (summary.rejectedVerifierTaskIds.includes("rev")) return "rejected";
  if (summary.approvedVerifierTaskIds.includes("rev")) return "approved";
  return "ignored";
}

describe("review verdict prose drift guard", () => {
  it.each(VERDICT_PROSE_SOURCES)("names only verdicts the validator accepts in %s", (relativePath) => {
    const { approve, reject } = sourceVerdictLists(relativePath);
    expect(approve).toEqual(["approve", "pass", "ready"]);
    expect(reject).toEqual(["reject", "revise", "changes-requested", "blocked", "fail"]);
    expect(approve.filter((verdict) => !FLEET_REVIEW_APPROVE_VERDICTS.has(verdict))).toEqual([]);
    expect(reject.filter((verdict) => !FLEET_REVIEW_REJECT_VERDICTS.has(verdict))).toEqual([]);
    for (const verdict of [...approve, ...reject]) {
      const task = fleetTask({ id: "task_code-reviewer", laneRole: "code-reviewer" });
      expect(() => validateFleetCompletionResult({
        task,
        status: "succeeded",
        safeResult: { ...VALID_CODE_REVIEW_RESULT, reviewDecision: verdict }
      }), verdict).not.toThrow();
    }
    expect(approve.map(joinVerdict)).toEqual(approve.map(() => "approved"));
    expect(reject.map(joinVerdict)).toEqual(reject.map(() => "rejected"));
  });

  it("keeps the approve and reject vocabularies disjoint and normalized", () => {
    const approve = [...FLEET_REVIEW_APPROVE_VERDICTS];
    const reject = [...FLEET_REVIEW_REJECT_VERDICTS];
    expect(approve).toEqual(["approve", "approved", "pass", "passed", "ready"]);
    expect(reject).toEqual(["reject", "rejected", "revise", "changes-requested", "blocked", "fail", "failed"]);
    expect(approve.filter((verdict) => FLEET_REVIEW_REJECT_VERDICTS.has(verdict))).toEqual([]);
    for (const verdict of [...approve, ...reject]) {
      expect(verdict).toBe(verdict.trim().toLowerCase().replace(/[\s_]+/g, "-"));
    }
  });

  it("classifies every tabled verdict through the join gate and accepts it in the validator", () => {
    expect([...FLEET_REVIEW_APPROVE_VERDICTS].map(joinVerdict)).toEqual([...FLEET_REVIEW_APPROVE_VERDICTS].map(() => "approved"));
    expect([...FLEET_REVIEW_REJECT_VERDICTS].map(joinVerdict)).toEqual([...FLEET_REVIEW_REJECT_VERDICTS].map(() => "rejected"));
    for (const verdict of [...FLEET_REVIEW_APPROVE_VERDICTS, ...FLEET_REVIEW_REJECT_VERDICTS]) {
      const task = fleetTask({ id: "task_code-reviewer", laneRole: "code-reviewer" });
      expect(() => validateFleetCompletionResult({
        task,
        status: "succeeded",
        safeResult: { ...VALID_CODE_REVIEW_RESULT, reviewDecision: verdict }
      }), verdict).not.toThrow();
    }
  });

  it.each([
    ["approve", "approved"],
    ["Approved", "approved"],
    ["passed", "approved"],
    ["READY", "approved"],
    ["rejected", "rejected"],
    ["changes requested", "rejected"],
    ["changes_requested", "rejected"],
    ["failed", "rejected"],
    ["lgtm", "ignored"],
    ["", "ignored"]
  ])("classifies the verdict %j as %s", (verdict, expected) => {
    expect(joinVerdict(verdict)).toBe(expected);
  });
});

describe("fleet-lanes runtime export surface", () => {
  it("keeps every runtime export the importers and the @serai/core barrel resolve through fleet-lanes.js", async () => {
    const fleetLanes = await import("../src/fleet-lanes.js");
    expect(Object.keys(fleetLanes).sort()).toEqual([
      "CODEX_FLEET_REASONING_EFFORTS",
      "DEFAULT_CODEX_FLEET_MODEL",
      "DEFAULT_CODEX_FLEET_PROVIDER_ADAPTER",
      "DEFAULT_CODEX_FLEET_REASONING_EFFORT",
      "FLEET_LANE_CATEGORIES",
      "FLEET_LANE_ROLES",
      "FLEET_REVIEW_APPROVE_VERDICTS",
      "FLEET_REVIEW_REJECT_VERDICTS",
      "FLEET_VERIFICATION_NOT_PASSED_CODE",
      "FleetCompletionContractViolationError",
      "assertFleetBatchLaneClaims",
      "assertFleetLaneClaims",
      "checkFleetLaneClaimPath",
      "classifyFleetReviewDecision",
      "classifyFleetVerificationStatus",
      "describeFleetCompletionReadiness",
      "fleetCompletionExample",
      "fleetCompletionRequiredShape",
      "fleetCompletionResultExample",
      "fleetLaneClaimCoversPath",
      "fleetLaneClaimStaticPrefix",
      "fleetLaneClaimsMayOverlap",
      "fleetLaneRoleIsReadOnly",
      "fleetLaneRoleReasoningEffort",
      "fleetVerificationSatisfied",
      "laneDiagnosticsTestCommand",
      "laneDiagnosticsWorkspaces",
      "normalizeFleetLaneCategory",
      "normalizeFleetLaneClaims",
      "normalizeFleetLaneRole",
      "planLaneDiagnostics",
      "readFleetLaneMetadata",
      "renderLaneDiagnosticsEntries",
      "resolveFleetLanePolicy",
      "resolveFleetReadinessPrecedence",
      "summarizeFleetJoinVerification",
      "validateFleetCompletionResult"
    ]);
  });
});
