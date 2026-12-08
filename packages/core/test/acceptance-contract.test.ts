import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  hashAcceptanceContract, resolveAcceptanceOwners, validateAcceptanceReview, validateCriterionReviews,
  type AcceptanceContractSnapshot, type AcceptanceReview, type AcceptanceReviewContext
} from "../src/verification/acceptance-contract.js";
import { requireExportedPath } from "./helpers/public-export-absent.js";

const head = "1".repeat(40);
// Digest of fixture().contract computed on the tree before requireDistinctOwner existed.
const PINNED_FIXTURE_HASH = "23fede15de5283d0eba637ebb5bea01419197dfe0b3f91b31cface81f841b93f";
function fixture() {
  const contract: AcceptanceContractSnapshot = {
    schemaVersion: 1, workspaceId: "workspace-fixture", projectId: "project-fixture",
    taskId: "task-fixture", taskGeneration: 1,
    criteria: [
      { id: "AC-1", text: "Reject unsafe claims", checkIds: ["check-reject"] },
      { id: "AC-2", text: "Accept safe claims", checkIds: ["check-accept"] }
    ],
    executorHeads: { "executor-task": head }
  };
  const review: AcceptanceReview = {
    schemaVersion: 1, workspaceId: contract.workspaceId, projectId: contract.projectId,
    taskId: contract.taskId, taskGeneration: 1, contractHash: hashAcceptanceContract(contract),
    reviewerActorId: "reviewer-fixture", reviewedHeads: { ...contract.executorHeads },
    criteria: contract.criteria.map((c) => ({
      criterionId: c.id, text: c.text, checkIds: [...c.checkIds], verdict: "pass", evidenceRefs: ["receipt-fixture"]
    }))
  };
  const context: AcceptanceReviewContext = {
    authenticatedReviewerActorId: "reviewer-fixture", executorActorIds: ["executor-fixture"],
    evidence: [{ id: "receipt-fixture", kind: "receipt", workspaceId: contract.workspaceId, projectId: contract.projectId }]
  };
  return { contract, review, context };
}

describe("hashAcceptanceContract", () => {
  it("hashes a canonical snapshot independent of object, criterion and check ordering", () => {
    const { contract } = fixture();
    contract.criteria[0]!.checkIds.push("check-second");
    contract.executorHeads["executor-two"] = "2".repeat(40);
    const reordered = { ...contract, executorHeads: { "executor-two": "2".repeat(40), "executor-task": head },
      criteria: [...contract.criteria].reverse().map((c) => ({ ...c, checkIds: [...c.checkIds].reverse() })) };
    expect(hashAcceptanceContract(contract)).toMatch(/^[a-f0-9]{64}$/);
    expect(hashAcceptanceContract(reordered)).toBe(hashAcceptanceContract(contract));
  });
  it.each(["text", "check", "head", "generation", "scope"])("binds %s to the digest", (change) => {
    const { contract } = fixture();
    const original = hashAcceptanceContract(contract);
    if (change === "text") contract.criteria[0]!.text += " changed";
    if (change === "check") contract.criteria[0]!.checkIds = ["other-check"];
    if (change === "head") contract.executorHeads["executor-task"] = "2".repeat(40);
    if (change === "generation") contract.taskGeneration++;
    if (change === "scope") contract.projectId = "other-project";
    expect(hashAcceptanceContract(contract)).not.toBe(original);
  });
  it.each([
    ["empty criteria", (c: AcceptanceContractSnapshot) => { c.criteria = []; }],
    ["duplicate criterion", (c: AcceptanceContractSnapshot) => { c.criteria[1]!.id = c.criteria[0]!.id; }],
    ["duplicate check", (c: AcceptanceContractSnapshot) => { c.criteria[0]!.checkIds.push(c.criteria[0]!.checkIds[0]!); }],
    ["missing head", (c: AcceptanceContractSnapshot) => { c.executorHeads = {}; }],
    ["invalid head", (c: AcceptanceContractSnapshot) => { c.executorHeads["executor-task"] = "branch-name"; }],
    ["zero generation", (c: AcceptanceContractSnapshot) => { c.taskGeneration = 0; }],
    ["too many criteria", (c: AcceptanceContractSnapshot) => { c.criteria = Array.from({ length: 257 }, (_, i) => ({ id: `c-${i}`, text: "requirement", checkIds: ["check"] })); }]
  ])("refuses %s", (_, mutate) => {
    const { contract } = fixture(); mutate(contract);
    expect(() => hashAcceptanceContract(contract)).toThrow(/^Invalid acceptance contract$/);
  });
  it("refuses unknown fields and preserves the caller's snapshot", () => {
    const { contract } = fixture(); const before = structuredClone(contract);
    hashAcceptanceContract(contract);
    expect(contract).toEqual(before);
    expect(() => hashAcceptanceContract({ ...contract, manifest: true } as AcceptanceContractSnapshot)).toThrow(/Invalid acceptance contract/);
  });
});

describe("validateAcceptanceReview", () => {
  it("accepts exact coverage backed by scoped evidence and a separate authenticated reviewer", () => {
    const { contract, review, context } = fixture();
    review.criteria.reverse();
    expect(validateAcceptanceReview(contract, review, context)).toEqual({
      approved: true, issues: [], missing: [], unresolved: [], failed: []
    });
  });
  it.each([
    ["missing criterion", "missing-criterion", (f: ReturnType<typeof fixture>) => { f.review.criteria.pop(); }],
    ["unknown criterion", "unknown-criterion", (f: ReturnType<typeof fixture>) => { f.review.criteria[1]!.criterionId = "AC-foreign"; }],
    ["duplicate criterion", "duplicate-criterion", (f: ReturnType<typeof fixture>) => { f.review.criteria[1]! = f.review.criteria[0]!; }],
    ["unresolved", "unresolved-criterion", (f: ReturnType<typeof fixture>) => { f.review.criteria[1]!.verdict = "unresolved"; }],
    ["failed", "failed-criterion", (f: ReturnType<typeof fixture>) => { f.review.criteria[1]!.verdict = "fail"; }],
    ["empty evidence", "missing-evidence", (f: ReturnType<typeof fixture>) => { f.review.criteria[1]!.evidenceRefs = []; }],
    ["foreign evidence", "foreign-evidence", (f: ReturnType<typeof fixture>) => { f.context.evidence[0]!.projectId = "foreign-project"; }],
    ["missing evidence", "unanchored-evidence", (f: ReturnType<typeof fixture>) => { f.review.criteria[1]!.evidenceRefs = ["unresolved-receipt"]; }],
    ["stale hash", "contract-hash-mismatch", (f: ReturnType<typeof fixture>) => { f.contract.criteria[0]!.text += " changed"; }],
    ["stale text", "criterion-text-mismatch", (f: ReturnType<typeof fixture>) => { f.review.criteria[0]!.text += " changed"; }],
    ["stale check", "criterion-check-mismatch", (f: ReturnType<typeof fixture>) => { f.review.criteria[0]!.checkIds = ["unknown-check"]; }],
    ["stale head", "executor-head-mismatch", (f: ReturnType<typeof fixture>) => { f.review.reviewedHeads["executor-task"] = "2".repeat(40); }],
    ["extra head", "executor-head-mismatch", (f: ReturnType<typeof fixture>) => { f.review.reviewedHeads["foreign-task"] = head; }],
    ["stale generation", "task-generation-mismatch", (f: ReturnType<typeof fixture>) => { f.review.taskGeneration++; }],
    ["foreign scope", "scope-mismatch", (f: ReturnType<typeof fixture>) => { f.review.workspaceId = "foreign-workspace"; }],
    ["foreign task", "task-mismatch", (f: ReturnType<typeof fixture>) => { f.review.taskId = "foreign-task"; }],
    ["self attestation", "self-review", (f: ReturnType<typeof fixture>) => { f.context.executorActorIds.push(f.review.reviewerActorId); }],
    ["forged actor", "reviewer-identity-mismatch", (f: ReturnType<typeof fixture>) => { f.review.reviewerActorId = "forged-reviewer"; }]
  ])("refuses %s", (_, issue, mutate) => {
    const f = fixture(); mutate(f);
    const result = validateAcceptanceReview(f.contract, f.review, f.context);
    expect(result.approved).toBe(false); expect(result.issues).toContain(issue);
  });
  it("separates missing, unresolved and failed criteria without exposing criterion text", () => {
    const { contract, review, context } = fixture();
    contract.criteria.push({ id: "AC-3", text: "private criterion body", checkIds: ["check-3"] });
    review.contractHash = hashAcceptanceContract(contract);
    review.criteria[0]!.verdict = "fail"; review.criteria[1]!.verdict = "unresolved";
    const result = validateAcceptanceReview(contract, review, context);
    expect(result).toMatchObject({ missing: ["AC-3"], unresolved: ["AC-2"], failed: ["AC-1"] });
    expect(JSON.stringify(result)).not.toContain("private criterion body");
  });
  it.each([null, {}, { extra: true }, "pass", []])("refuses malformed reviews %j", (bad) => {
    const { contract, context } = fixture();
    expect(validateAcceptanceReview(contract, bad, context)).toMatchObject({ approved: false, issues: ["malformed-review"] });
  });
  it("fails closed for invalid contracts, unauthenticated context and unknown review fields", () => {
    const { contract, review, context } = fixture();
    expect(validateAcceptanceReview({ ...contract, criteria: [] }, review, context).issues).toContain("malformed-contract");
    expect(validateAcceptanceReview(contract, review, { ...context, authenticatedReviewerActorId: "" }).issues).toContain("malformed-context");
    expect(validateAcceptanceReview(contract, { ...review, approved: true }, context).issues).toContain("malformed-review");
  });
  it.each(["receipt", "version", "host-artifact"] as const)("accepts resolved scoped %s evidence", (kind) => {
    const { contract, review, context } = fixture(); context.evidence[0]!.kind = kind;
    expect(validateAcceptanceReview(contract, review, context).approved).toBe(true);
  });
  it("refuses missing executor identities, duplicate evidence and forged evidence kinds", () => {
    const { contract, review, context } = fixture();
    for (const bad of [
      { ...context, executorActorIds: [] },
      { ...context, evidence: [...context.evidence, context.evidence[0]!] },
      { ...context, evidence: [{ ...context.evidence[0]!, kind: "summary" }] }
    ]) {
      expect(validateAcceptanceReview(contract, review, bad as AcceptanceReviewContext).issues).toContain("malformed-context");
    }
  });
  it("refuses whitespace evidence and duplicate or empty declared checks", () => {
    const { contract, review, context } = fixture();
    for (const changes of [{ evidenceRefs: [" "] }, { checkIds: [] }, { checkIds: ["check-reject", "check-reject"] }]) {
      const invalid = { ...review, criteria: [{ ...review.criteria[0]!, ...changes }, review.criteria[1]!] };
      expect(validateAcceptanceReview(contract, invalid, context).issues).toContain("malformed-review");
    }
  });
  it("returns no foreign resource ids or private text on a scope violation", () => {
    const { contract, review, context } = fixture();
    context.evidence[0]!.projectId = "PRIVATE_FOREIGN_SCOPE";
    review.criteria[0]!.text = "PRIVATE_FOREIGN_TEXT";
    const result = validateAcceptanceReview(contract, review, context);
    expect(result.approved).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE_FOREIGN/);
  });
  it("does not mutate a snapshot, review or caller evidence", () => {
    const f = fixture(); const before = structuredClone(f);
    validateAcceptanceReview(f.contract, f.review, f.context);
    expect(f).toEqual(before);
  });
});

describe("validateCriterionReviews nightly compatibility", () => {
  it("refuses an absent or duplicate expected contract even when all supplied reviews pass", () => {
    expect(validateCriterionReviews([], [], []).approved).toBe(false);
    expect(validateCriterionReviews([{ id: "same" }, { id: "same" }], [], []).approved).toBe(false);
  });
  it("accepts legacy extra fields and checks exact criterion coverage", () => {
    const criteria = [{ id: "AC-1" }, { id: "AC-2" }];
    const reviews = criteria.map((c) => ({ criterionId: c.id, verdict: "pass", evidenceRefs: ["legacy-ref"], explanation: "extra" }));
    expect(validateCriterionReviews(criteria, reviews.reverse(), ["legacy-ref"]).approved).toBe(true);
    expect(validateCriterionReviews(criteria, reviews.slice(1), ["legacy-ref"]).missing).toHaveLength(1);
    expect(validateCriterionReviews(criteria, reviews, []).approved).toBe(false);
  });
  it("guards against non-array or nullish criteria, evidence and reviews without throwing unhandled exceptions", () => {
    expect(validateCriterionReviews(undefined as any, [], []).approved).toBe(false);
    expect(validateCriterionReviews(null as any, [], []).issues).toContain("malformed-contract");
    expect(validateCriterionReviews([{ id: undefined as any }], [], []).issues).toContain("malformed-contract");
    expect(validateCriterionReviews([null as any], [], []).issues).toContain("malformed-contract");
    expect(validateCriterionReviews([{ id: "AC-1" }], [], undefined as any).approved).toBe(false);
    expect(validateCriterionReviews([{ id: "AC-1" }], undefined, []).issues).toContain("malformed-review");
  });
});

// Orvant N2 (collaboration.py:85,172-195): two agents enrolled by the same human are not
// independent reviewers. Opt-in per contract; the actor-level default must not move.
describe("validateAcceptanceReview owner-level independence (requireDistinctOwner)", () => {
  const owned = (reviewerOwnerId: string | undefined, executorOwnerIds: Record<string, string> | undefined) => {
    const f = fixture();
    f.contract.requireDistinctOwner = true;
    f.review.contractHash = hashAcceptanceContract(f.contract);
    if (reviewerOwnerId !== undefined) f.context.reviewerOwnerId = reviewerOwnerId;
    if (executorOwnerIds !== undefined) f.context.executorOwnerIds = executorOwnerIds;
    return f;
  };
  it("refuses a different reviewer actor owned by the executor's user with a stable code", () => {
    const f = owned("user-one", { "executor-fixture": "user-one" });
    const result = validateAcceptanceReview(f.contract, f.review, f.context);
    expect(result.approved).toBe(false);
    expect(result.issues).toEqual(["reviewer-shares-owner-with-executor"]);
    expect(result.issues).not.toContain("self-review");
  });
  it("approves when every executor is owned by a different user than the reviewer", () => {
    const f = owned("user-two", { "executor-fixture": "user-one" });
    expect(validateAcceptanceReview(f.contract, f.review, f.context)).toEqual({
      approved: true, issues: [], missing: [], unresolved: [], failed: []
    });
  });
  it("keeps the actor-level default: the same owners pass when the contract does not opt in", () => {
    for (const flag of [undefined, false]) {
      const f = fixture();
      if (flag !== undefined) f.contract.requireDistinctOwner = flag;
      f.review.contractHash = hashAcceptanceContract(f.contract);
      f.context.reviewerOwnerId = "user-one";
      f.context.executorOwnerIds = { "executor-fixture": "user-one" };
      expect(validateAcceptanceReview(f.contract, f.review, f.context).approved).toBe(true);
    }
    const bare = fixture();
    expect(validateAcceptanceReview(bare.contract, bare.review, bare.context).approved).toBe(true);
  });
  it.each([
    ["no owners supplied at all", undefined, undefined, ["executor-owner-unresolved", "reviewer-owner-unresolved"]],
    ["unknown reviewer owner", undefined, { "executor-fixture": "user-one" }, ["reviewer-owner-unresolved"]],
    ["unknown executor owner", "user-two", {}, ["executor-owner-unresolved"]],
    ["owner map naming only a non-executor", "user-two", { "bystander-actor": "user-one" }, ["executor-owner-unresolved"]]
  ] as const)("fails closed on %s", (_, reviewerOwner, executorOwners, issues) => {
    const f = owned(reviewerOwner, executorOwners ? { ...executorOwners } : undefined);
    const result = validateAcceptanceReview(f.contract, f.review, f.context);
    expect(result.approved).toBe(false);
    expect(result.issues).toEqual(issues);
  });
  it("refuses when any one of several executors shares the reviewer's owner or is unresolved", () => {
    const f = owned("user-two", { "executor-fixture": "user-one", "executor-b": "user-two" });
    f.context.executorActorIds.push("executor-b", "executor-c");
    const result = validateAcceptanceReview(f.contract, f.review, f.context);
    expect(result.issues).toEqual(["executor-owner-unresolved", "reviewer-shares-owner-with-executor"]);
    f.context.executorOwnerIds = { "executor-fixture": "user-one", "executor-b": "user-three", "executor-c": "user-one" };
    expect(validateAcceptanceReview(f.contract, f.review, f.context).approved).toBe(true);
  });
  it("still reports self-review alongside the owner code when the reviewer is an executor", () => {
    const f = owned("user-one", { "executor-fixture": "user-one", "reviewer-fixture": "user-one" });
    f.context.executorActorIds.push("reviewer-fixture");
    expect(validateAcceptanceReview(f.contract, f.review, f.context).issues)
      .toEqual(["reviewer-shares-owner-with-executor", "self-review"]);
  });
  it("cannot be satisfied or switched off from the review payload", () => {
    const f = owned("user-one", { "executor-fixture": "user-one" });
    for (const forged of [
      { ...f.review, reviewerOwnerId: "user-two" },
      { ...f.review, requireDistinctOwner: false },
      { ...f.review, executorOwnerIds: { "executor-fixture": "user-nine" } }
    ]) {
      const result = validateAcceptanceReview(f.contract, forged, f.context);
      expect(result.approved).toBe(false);
      expect(result.issues).toEqual(["malformed-review"]);
    }
    // A review hashed against the non-opted contract cannot be replayed onto the opted one.
    const relaxed = fixture();
    f.review.contractHash = hashAcceptanceContract(relaxed.contract);
    f.context.reviewerOwnerId = "user-two";
    expect(validateAcceptanceReview(f.contract, f.review, f.context).issues).toEqual(["contract-hash-mismatch"]);
  });
  it("treats special property names literally instead of resolving them from the prototype", () => {
    const f = owned("user-two", {});
    f.context.executorActorIds = ["constructor", "toString"];
    expect(validateAcceptanceReview(f.contract, f.review, f.context).issues).toEqual(["executor-owner-unresolved"]);
  });
  it.each([
    ["blank reviewer owner", (c: AcceptanceReviewContext) => { c.reviewerOwnerId = " "; }],
    ["blank executor owner", (c: AcceptanceReviewContext) => { c.executorOwnerIds = { "executor-fixture": "" }; }],
    ["null executor owner", (c: AcceptanceReviewContext) => { c.executorOwnerIds = { "executor-fixture": null } as unknown as Record<string, string>; }],
    ["array owner map", (c: AcceptanceReviewContext) => { c.executorOwnerIds = ["user-one"] as unknown as Record<string, string>; }],
    ["oversized owner map", (c: AcceptanceReviewContext) => { c.executorOwnerIds = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`actor-${i}`, "user-one"])); }]
  ])("refuses a malformed owner context: %s (even without the opt-in)", (_, mutate) => {
    for (const optIn of [true, false]) {
      const f = optIn ? owned("user-two", { "executor-fixture": "user-one" }) : fixture();
      mutate(f.context);
      expect(validateAcceptanceReview(f.contract, f.review, f.context)).toMatchObject({ approved: false, issues: ["malformed-context"] });
    }
  });
  it("binds the opt-in into the digest without moving any existing digest", () => {
    const { contract } = fixture();
    const base = hashAcceptanceContract(contract);
    expect(hashAcceptanceContract({ ...contract, requireDistinctOwner: false })).toBe(base);
    expect(hashAcceptanceContract({ ...contract, requireDistinctOwner: true })).not.toBe(base);
    expect(() => hashAcceptanceContract({ ...contract, requireDistinctOwner: "yes" } as unknown as AcceptanceContractSnapshot))
      .toThrow(/^Invalid acceptance contract$/);
    // Pinned literal for the shared fixture: a digest change here means every stored contract hash moved.
    expect(base).toBe(PINNED_FIXTURE_HASH);
  });
  it("never leaks owner ids into the verdict and does not mutate inputs", () => {
    const f = owned("PRIVATE_OWNER_A", { "executor-fixture": "PRIVATE_OWNER_A" });
    const before = structuredClone(f);
    const result = validateAcceptanceReview(f.contract, f.review, f.context);
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE_OWNER/);
    expect(f).toEqual(before);
  });
});

describe("resolveAcceptanceOwners", () => {
  const actors = [
    { id: "reviewer-fixture", workspaceId: "workspace-fixture", ownerId: "user-two" },
    { id: "executor-fixture", workspaceId: "workspace-fixture", ownerId: "user-one" },
    { id: "ownerless", workspaceId: "workspace-fixture" },
    { id: "blank-owner", workspaceId: "workspace-fixture", ownerId: "  " },
    { id: "null-owner", workspaceId: "workspace-fixture", ownerId: null },
    { id: "twin", workspaceId: "workspace-fixture", ownerId: "user-one" },
    { id: "twin", workspaceId: "workspace-fixture", ownerId: "user-three" },
    { id: "foreign", workspaceId: "other-workspace", ownerId: "user-nine" }
  ];
  it("resolves owners from exactly one in-workspace row and feeds an approving verdict", () => {
    const owners = resolveAcceptanceOwners(actors, "workspace-fixture", "reviewer-fixture", ["executor-fixture", "executor-fixture"]);
    expect(owners).toEqual({ reviewerOwnerId: "user-two", executorOwnerIds: { "executor-fixture": "user-one" } });
    const f = fixture();
    f.contract.requireDistinctOwner = true;
    f.review.contractHash = hashAcceptanceContract(f.contract);
    expect(validateAcceptanceReview(f.contract, f.review, { ...f.context, ...owners }).approved).toBe(true);
  });
  it.each(["ownerless", "blank-owner", "null-owner", "twin", "foreign", "absent"])(
    "leaves %s unresolved so the opted-in contract refuses it", (actorId) => {
      const asExecutor = resolveAcceptanceOwners(actors, "workspace-fixture", "reviewer-fixture", [actorId]);
      expect(asExecutor.executorOwnerIds).toEqual({});
      const asReviewer = resolveAcceptanceOwners(actors, "workspace-fixture", actorId, ["executor-fixture"]);
      expect(asReviewer).toEqual({ executorOwnerIds: { "executor-fixture": "user-one" } });
      const f = fixture();
      f.contract.requireDistinctOwner = true;
      f.review.contractHash = hashAcceptanceContract(f.contract);
      f.context.executorActorIds = [actorId];
      const result = validateAcceptanceReview(f.contract, f.review, { ...f.context, ...asExecutor });
      expect(result.issues).toEqual(["executor-owner-unresolved"]);
    });
  it("does not mutate the directory and handles an empty one", () => {
    const before = structuredClone(actors);
    expect(resolveAcceptanceOwners([], "workspace-fixture", "reviewer-fixture", ["executor-fixture"])).toEqual({ executorOwnerIds: {} });
    resolveAcceptanceOwners(actors, "workspace-fixture", "reviewer-fixture", ["executor-fixture"]);
    expect(actors).toEqual(before);
  });
  it("safely handles non-array actors, executor lists, or nullish entries without throwing", () => {
    expect(resolveAcceptanceOwners(undefined as any, "workspace-fixture", "reviewer-fixture", ["executor-fixture"])).toEqual({ executorOwnerIds: {} });
    expect(resolveAcceptanceOwners(actors, "workspace-fixture", "reviewer-fixture", undefined as any)).toEqual({
      reviewerOwnerId: "user-two",
      executorOwnerIds: {}
    });
    expect(resolveAcceptanceOwners([null as any, undefined as any], "workspace-fixture", "reviewer-fixture", ["executor-fixture"])).toEqual({ executorOwnerIds: {} });
  });
});

describe("Orvant N2 owner independence SDK impact and attribution", () => {
  const repoFile = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
  it("classifies the opt-in as runtime-only under the existing task capabilities", async (context) => {
    const { ACCEPTANCE_OWNER_INDEPENDENCE_SDK_IMPACT: impact, ACCEPTANCE_CONTRACT_SDK_IMPACT } = await import("../src/sdk-evolution.js");
    expect(impact.ownerCapabilities).toEqual(ACCEPTANCE_CONTRACT_SDK_IMPACT.ownerCapabilities);
    expect(impact.distinctOwner.disposition).toBe("runtime-only");
    expect(impact.distinctOwner.reason).toMatch(/never from the review payload.*unresolved owner refuses/);
    expect(impact.distinctOwner.reason).toMatch(/actor-level default is unchanged/);
    // The runtime classification above is checked in every tree; the architecture doc only exists privately.
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    expect(repoFile("docs/ARCHITECTURE.md")).toContain("ACCEPTANCE_OWNER_INDEPENDENCE_SDK_IMPACT");
  });
  it("names the Orvant source once in NOTICE and keeps every package copy byte-identical with one MIT text", () => {
    const notice = repoFile("NOTICE");
    expect(notice).toContain("collaboration.py:85,172-195");
    expect(notice.split("Copyright (c) 2026 Orvant contributors").length - 1).toBe(1);
    for (const pkg of ["packages/core", "apps/cli", "apps/mcp-server", "packages/bench"]) {
      expect(repoFile(`${pkg}/NOTICE`)).toBe(notice);
    }
  });
});

describe("acceptance review compatibility preserved during PR cleanup", () => {
  it("orders failed and unresolved criteria without changing shared-reference semantics", () => {
    const criteria = ["c3", "c4", "c2", "c1"].map((id) => ({ id }));
    const reviews = [
      { criterionId: "c3", verdict: "fail", evidenceRefs: ["r1"] },
      { criterionId: "c4", verdict: "unresolved", evidenceRefs: ["r1"] },
      { criterionId: "c2", verdict: "unresolved", evidenceRefs: ["r1"] },
      { criterionId: "c1", verdict: "fail", evidenceRefs: ["r1"] }
    ];
    const result = validateCriterionReviews(criteria, reviews, ["r1"]);
    expect(result.failed).toEqual(["c1", "c3"]);
    expect(result.unresolved).toEqual(["c2", "c4"]);
    expect(result.approved).toBe(false);
    expect(result.issues).not.toContain("unanchored-evidence");
  });
  it("permits shared anchored evidence and an unused anchor without inventing single-use authority", () => {
    const criteria = [{ id: "c1" }, { id: "c2" }];
    const reviews = criteria.map(({ id }) => ({ criterionId: id, verdict: "pass", evidenceRefs: ["shared"] }));
    expect(validateCriterionReviews(criteria, reviews, ["shared", "unused"]).approved).toBe(true);
  });
});
