import { createHash } from "node:crypto";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, createSkillCandidate, createReceipt, createSkillServeBoundaryCheckpoint,
  createSkillLoadAttributionEvent, createSkillApplicationAttributionEvent, createReceiptLinkedSkillApplicationCheckpoint,
  createReceiptUpgradedSkillOutcomeAttributionEvent, projectSkillAttribution, evaluateAutonomousSkillPromotion,
  applySkillOutcomesToDataset, type HubDataset, type SkillCandidate } from "../src/index.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
const A = "\uFEFF# Verify A\r\n\r\nCheck the observed result.  \r\n";
const B = "# Verify B\nCompare the observed result with the expected value.\n";
const digest = (body: string) => createHash("sha256").update(Buffer.from(body, "utf8")).digest("hex");
const at = (n: number) => new Date(Date.UTC(2026, 8, 12, 0, 0, n)).toISOString();
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(at(0))); });
afterEach(() => vi.useRealTimers());
function candidate(body: string | undefined = A) {
  return createSkillCandidate({ ...scope, name: "Body revision verification", description: "Verify the current authored procedure.", triggerReason: "Repeatable checks.", draftContent: body, origin: "agent", status: "candidate" });
}
function serve(dataset: HubDataset, skill: SkillCandidate, sessionId: string, n: number) {
  return createSkillServeBoundaryCheckpoint({ dataset, skill, actorId: scope.actorId, sessionId, sourceKind: "skill_read", servePath: "skill-get", occurredAt: at(n) });
}
function successfulSession(dataset: HubDataset, skill: SkillCandidate, sessionId: string, n: number, outcome: "helped" | "misled" = "helped") {
  const load = serve(dataset, skill, sessionId, n)!;
  dataset.skillAttributionEvents.push(load);
  vi.setSystemTime(new Date(at(n + 1)));
  const receipt = createReceipt({ ...scope, sessionId, toolName: "fixture.verify", riskLevel: "read", status: "executed", input: { marker: sessionId } });
  dataset.receipts.push(receipt);
  const runId = `run-${sessionId}`;
  const application = createReceiptLinkedSkillApplicationCheckpoint({ dataset, skill, actorId: scope.actorId, sessionId, receiptId: receipt.id, runId }).applicationEvent;
  dataset.skillAttributionEvents.push(application);
  dataset.runs.push({ ...scope, scope: "project", id: runId, sessionId, status: "succeeded", surface: "codex", safeSummary: {}, lastSequence: 0, startedAt: at(n), updatedAt: at(n + 2) });
  const rated = createReceiptUpgradedSkillOutcomeAttributionEvent({ skill, outcome, receipt, sessionId, runId, occurredAt: at(n + 2) });
  dataset.skillAttributionEvents.push(rated);
  return { load, application, rated, receipt };
}
function baseline() {
  const dataset = createDemoDataset(); const skill = candidate(); dataset.skills = [skill];
  successfulSession(dataset, skill, "session-a1", 0); successfulSession(dataset, skill, "session-a2", 3);
  return { dataset, skill };
}

describe("authored skill body evidence", () => {
  it("does not credit two old-body sessions to changed bytes", () => {
    const { dataset, skill } = baseline();
    expect(projectSkillAttribution({ dataset, skill })).toMatchObject({ helped: 2, distinctPositiveSessions: 2 });
    expect(evaluateAutonomousSkillPromotion({ dataset, candidate: { ...skill, draftContent: B }, mode: "auto_bounded" })).toMatchObject({ allowed: false, evidence: { helped: 0, distinctPositiveSessions: 0 } });
  });
  it.each([undefined, "", " \r\n", "\ud800"])("does not promote a bodyless or non-UTF8 candidate %j", (draftContent) => {
    const { dataset, skill } = baseline();
    expect(projectSkillAttribution({ dataset, skill: { ...skill, draftContent } })).toMatchObject({ helped: 0, distinctPositiveSessions: 0 });
  });
  it("does not promote a generated scaffold", () => {
    const { dataset, skill } = baseline();
    expect(projectSkillAttribution({ dataset, skill: { ...skill, draftManifest: { contract: "connected-agent-drafts", hubGeneratedDraftContent: true } } })).toMatchObject({ helped: 0 });
  });
  it("stamps the exact UTF8 body after caller metadata and separates revision identities", () => {
    const skill = candidate(); const common = { skill, sessionId: "s", actorId: scope.actorId, occurredAt: at(0), metadata: { bodyDigest: "spoof", bodyEvidenceModel: "spoof" } };
    const load = createSkillLoadAttributionEvent({ ...common, sourceKind: "skill_read" });
    const application = createSkillApplicationAttributionEvent({ ...common, sourceKind: "tool_receipt" });
    for (const event of [load, application]) expect(event.metadata).toMatchObject({ bodyEvidenceModel: "authored-skill-body.v1", bodyDigest: digest(A) });
    const revised = createSkillLoadAttributionEvent({ ...common, skill: { ...skill, draftContent: B }, sourceKind: "skill_read" });
    expect(revised.id).not.toBe(load.id);
    expect(revised.metadata?.bodyDigest).toBe(digest(B));
  });
  it("does not let caller metadata give an absent body an identity", () => {
    const skill = { ...candidate(), draftContent: undefined };
    const event = createSkillLoadAttributionEvent({ skill, sourceKind: "skill_read", metadata: { bodyDigest: digest(A), bodyEvidenceModel: "authored-skill-body.v1" } });
    expect(event.metadata?.bodyDigest).toBeNull();
  });
  it("treats line-ending, BOM and whitespace changes as distinct revisions", () => {
    const skill = candidate();
    for (const body of [A.replace(/\r\n/g, "\n"), A.slice(1), A.trim()]) {
      const event = createSkillLoadAttributionEvent({ skill: { ...skill, draftContent: body }, sourceKind: "skill_read" });
      expect(event.metadata?.bodyDigest).toBe(digest(body));
      expect(event.metadata?.bodyDigest).not.toBe(digest(A));
    }
  });
  it.each(["load", "application", "verified_outcome"])("requires the %s member's body identity, not just the other members", (eventKind) => {
    const { dataset, skill } = baseline();
    for (const event of dataset.skillAttributionEvents) if (event.skillId === skill.id && event.eventKind === eventKind) event.metadata!.bodyDigest = digest(B);
    expect(projectSkillAttribution({ dataset, skill })).toMatchObject({ helped: 0 });
  });
  it("re-serves a changed body in the same session without duplicating identical serves", () => {
    const dataset = createDemoDataset(); const skill = candidate();
    const first = serve(dataset, skill, "same-session", 0)!; dataset.skillAttributionEvents.push(first);
    expect(serve(dataset, skill, "same-session", 1)).toBeUndefined();
    const revised = serve(dataset, { ...skill, draftContent: B }, "same-session", 1);
    expect(revised).toBeDefined(); expect(revised?.id).not.toBe(first.id);
  });
  it("requires a new matching load when the body changes before work", () => {
    const dataset = createDemoDataset(); const skill = candidate(); const sessionId = "changed-before-work";
    dataset.skillAttributionEvents.push(serve(dataset, skill, sessionId, 0)!);
    vi.setSystemTime(new Date(at(1))); const receipt = createReceipt({ ...scope, sessionId, toolName: "fixture.verify", riskLevel: "read", status: "executed", input: {} }); dataset.receipts.push(receipt);
    expect(() => createReceiptLinkedSkillApplicationCheckpoint({ dataset, skill: { ...skill, draftContent: B }, actorId: scope.actorId, sessionId, receiptId: receipt.id })).toThrow(/prior load/);
  });
  it("does not upgrade old-body work into a new-body outcome at closeout", () => {
    const dataset = createDemoDataset(); const skill = candidate(); dataset.skills = [skill];
    const chain = successfulSession(dataset, skill, "changed-at-closeout", 0);
    dataset.skillAttributionEvents = [chain.load, chain.application];
    const revised = { ...skill, draftContent: B }; dataset.skills = [revised];
    const summary = applySkillOutcomesToDataset({ dataset, ...scope, sessionId: "changed-at-closeout", loadedSkillSlugs: new Set(["body-revision-verification"]), skillOutcomes: [{ slug: "body-revision-verification", outcome: "helped", receiptIds: [chain.receipt.id] }], now: at(3) });
    const outcomes = summary?.attributionEvents.filter((event) => event.eventKind === "verified_outcome");
    expect(outcomes).toHaveLength(1);
    expect(outcomes?.[0]).toMatchObject({ evidenceClass: "self_report" });
  });
  it("quarantines unbound positives without deleting history and preserves adverse history", () => {
    const { dataset, skill } = baseline();
    for (const event of dataset.skillAttributionEvents) if (event.skillId === skill.id) { delete event.metadata?.bodyDigest; delete event.metadata?.bodyEvidenceModel; }
    expect(projectSkillAttribution({ dataset, skill })).toMatchObject({ helped: 0, distinctPositiveSessions: 0 });
    expect(dataset.skillAttributionEvents.filter((event) => event.skillId === skill.id && event.polarity === "positive")).toHaveLength(2);
    successfulSession(dataset, skill, "adverse-a", 6, "misled");
    expect(projectSkillAttribution({ dataset, skill: { ...skill, draftContent: B } })).toMatchObject({ misled: 1, currentBodyDigest: digest(B), positiveEvidenceScope: "current-authored-body", adverseEvidenceScope: "historical-validated-v2" });
  });
  it("allows the fresh authored revision to qualify after two new sessions", () => {
    const { dataset, skill } = baseline(); const revised = { ...skill, draftContent: B };
    successfulSession(dataset, revised, "session-b1", 6); successfulSession(dataset, revised, "session-b2", 9);
    expect(evaluateAutonomousSkillPromotion({ dataset, candidate: revised, mode: "auto_bounded" })).toMatchObject({ allowed: true, evidence: { helped: 2, distinctPositiveSessions: 2 } });
    expect(skill.status).toBe("candidate");
  });
});
