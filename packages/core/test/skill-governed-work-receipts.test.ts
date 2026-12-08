import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createDemoDataset, createSkillCandidate, createSkillLoadAttributionEvent,
  createReceiptLinkedSkillApplicationCheckpoint, createReceiptUpgradedSkillOutcomeAttributionEvent,
  createSkillApplicationAttributionEvent, resolveReceiptLinkedSkillApplicationCheckpoint, SKILL_APPLICATION_CHECKPOINT_MODEL_V1,
  InMemoryHubStore, invokeToolThroughHub, projectSkillAttribution, serializeLocalMcpStdioAllowlist,
  hashReceipt, manualReceiptMetadata, type HubDataset, type SkillCandidate, type ToolCallReceipt
} from "../src/index.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
const sessionId = "fixture-canonical-skill-work";
let baseline: HubDataset;
let skill: SkillCandidate;
let workReceiptId: string;
let attemptId: string;
let bookkeepingReceiptId: string;

function rehash(receipt: ToolCallReceipt) {
  const { receiptHash: _hash, ...unsigned } = receipt;
  receipt.receiptHash = hashReceipt(unsigned);
}
function checkpoint(dataset: HubDataset, receiptId = workReceiptId) {
  return createReceiptLinkedSkillApplicationCheckpoint({ dataset, skill, actorId: scope.actorId, sessionId, receiptId });
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-12T00:00:00.000Z"));
  const fixture = fileURLToPath(new URL("./fixtures/local-mcp-stdio-fixture.mjs", import.meta.url));
  vi.stubEnv("SERAI_LOCAL_MCP_ENABLED", "1");
  vi.stubEnv("SERAI_LOCAL_MCP_STDIO_ALLOWLIST", serializeLocalMcpStdioAllowlist([{ command: process.execPath, args: [fixture] }]));
  const dataset = createDemoDataset();
  skill = createSkillCandidate({ ...scope, name: "Fixture governed work", description: "Verify the echoed marker.", triggerReason: "Repeated fixture verification", draftContent: "# Verify the echoed marker", status: "candidate" });
  dataset.skills.push(skill);
  dataset.mcpConnections.push({ id: "mcp-skill-evidence-fixture", ...scope, scope: "project", ownerId: dataset.workspaces[0]!.ownerId,
    name: "Skill evidence fixture", transport: "stdio", endpoint: JSON.stringify({ command: process.execPath, args: [fixture] }), enabled: true, createdAt: "2026-01-01T00:00:00.000Z" });
  dataset.tools.push({ id: "tool-skill-evidence-fixture", ...scope, scope: "project", provider: "mcp", connectionId: "mcp-skill-evidence-fixture", name: "fixture.echo", providerToolSlug: "fixture.echo", namespace: "fixture", description: "Echo a marker.", riskLevel: "read", requiresApproval: false, inputSchema: { message: "string" } });
  const store = new InMemoryHubStore(dataset);
  store.appendSkillAttributionEvent(createSkillLoadAttributionEvent({ skill, actorId: scope.actorId, sessionId, sourceKind: "hub_use_skill", occurredAt: "2026-01-01T00:00:00.000Z" }));
  const result = await invokeToolThroughHub({ store, ...scope, sessionId, surface: "codex", toolName: "fixture.echo", toolInput: { message: "verified" }, enrichment: false });
  expect(result.decision).toBe("executed");
  expect(result.output).toMatchObject({ structuredContent: { echoed: "verified" } });
  workReceiptId = result.receipt.id;
  attemptId = String(result.receipt.metadata?.toolInvocationAttemptId);
  store.appendSkillAttributionEvent(checkpoint(store.snapshot()).applicationEvent);
  store.appendSkillAttributionEvent(createReceiptUpgradedSkillOutcomeAttributionEvent({ skill, outcome: "helped", receipt: result.receipt, sessionId, occurredAt: new Date(Date.now() + 1).toISOString() }));
  const bookkeeping = await invokeToolThroughHub({ store, ...scope, sessionId, surface: "codex", toolName: "hub.get_context", toolInput: { task: "Read fixture context" }, enrichment: false });
  expect(bookkeeping.decision).toBe("executed");
  bookkeepingReceiptId = bookkeeping.receipt.id;
  baseline = store.snapshot();
});
afterAll(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

describe("canonical governed work receipts for skill evidence", () => {
  it("accepts a real local MCP final receipt joined to its exact admission receipt", () => {
    const dataset = structuredClone(baseline);
    expect(checkpoint(dataset)).toMatchObject({ workReceipt: { id: workReceiptId, toolName: "hub_invoke_tool" } });
    expect(projectSkillAttribution({ dataset, skill })).toMatchObject({ helped: 1, distinctPositiveSessions: 1 });
  });

  function withExecutionWindow(loadAt: string, applicationAt?: string) {
    const dataset = structuredClone(baseline);
    const admittedAt = "2026-09-12T00:00:00.000Z";
    const finalizedAt = "2026-09-12T00:00:02.000Z";
    const attempt = dataset.receipts.find((receipt) => receipt.id === attemptId)!;
    const final = dataset.receipts.find((receipt) => receipt.id === workReceiptId)!;
    // Exact canonical fixture derived from real router output, with a deliberately
    // nonzero execution window and real envelope/hash primitives preserved.
    attempt.startedAt = admittedAt;
    rehash(attempt);
    final.startedAt = finalizedAt;
    final.metadata!.toolInvocationAttemptHash = attempt.receiptHash;
    rehash(final);
    const load = createSkillLoadAttributionEvent({ skill, actorId: scope.actorId, sessionId, sourceKind: "hub_use_skill", occurredAt: loadAt });
    const oldApplication = createSkillApplicationAttributionEvent({
      skill, actorId: scope.actorId, sessionId, sourceKind: "tool_receipt", evidenceClass: "self_report",
      receiptId: final.id, occurredAt: applicationAt ?? finalizedAt,
      metadata: { evidenceModel: SKILL_APPLICATION_CHECKPOINT_MODEL_V1, checkpointKind: "receipt-linked", causalClaim: "actor-attested", loadEventId: load.id, workReceiptId: final.id }
    });
    const outcome = createReceiptUpgradedSkillOutcomeAttributionEvent({ skill, outcome: "helped", receipt: final, sessionId, occurredAt: "2026-09-12T00:00:03.000Z" });
    dataset.skillAttributionEvents = [load, oldApplication, outcome];
    return { dataset, admittedAt, finalizedAt, oldApplication, load, outcome };
  }

  it("rejects application creation when the skill was learned between dispatch and finalization", () => {
    const { dataset } = withExecutionWindow("2026-09-12T00:00:01.000Z");
    expect(() => checkpoint(dataset)).toThrow(/no prior load/);
  });

  it("refuses prior-use credit from a finalization-stamped application with a post-dispatch load", () => {
    const { dataset, oldApplication } = withExecutionWindow("2026-09-12T00:00:01.000Z");
    expect(resolveReceiptLinkedSkillApplicationCheckpoint({ dataset, skill, applicationEvent: oldApplication })).toBeUndefined();
    expect(projectSkillAttribution({ dataset, skill })).toMatchObject({ helped: 0, distinctPositiveSessions: 0 });
  });

  it.each(["2026-09-12T00:00:00.000Z", "2026-09-12T00:00:02.000Z"])("excludes post-dispatch learning from positive projection with application timestamp %s", (applicationAt) => {
    const { dataset } = withExecutionWindow("2026-09-12T00:00:01.000Z", applicationAt);
    expect(projectSkillAttribution({ dataset, skill })).toMatchObject({ helped: 0, distinctPositiveSessions: 0 });
  });

  it("anchors genuine prior-use credit to admission rather than final receipt creation", () => {
    const { dataset, admittedAt, load, outcome } = withExecutionWindow("2026-09-11T23:59:59.000Z");
    const application = checkpoint(dataset).applicationEvent;
    expect(application.occurredAt).toBe(admittedAt);
    dataset.skillAttributionEvents = [load, application, outcome];
    expect(resolveReceiptLinkedSkillApplicationCheckpoint({ dataset, skill, applicationEvent: application })).toBeDefined();
    expect(projectSkillAttribution({ dataset, skill })).toMatchObject({ helped: 1, distinctPositiveSessions: 1 });
  });

  it("does not upgrade an outcome by citing work admitted before its application but finalized later", () => {
    const { dataset, load } = withExecutionWindow("2026-09-11T23:59:59.000Z");
    const admitted = dataset.receipts.find((receipt) => receipt.id === attemptId)!;
    const final = dataset.receipts.find((receipt) => receipt.id === workReceiptId)!;
    const earlierAdmission = structuredClone(admitted);
    earlierAdmission.id = "fixture-earlier-admission";
    earlierAdmission.startedAt = "2026-09-11T23:59:58.000Z";
    earlierAdmission.sequence = 1;
    earlierAdmission.metadata!.invocationId = "fixture-earlier-invocation";
    delete earlierAdmission.previousReceiptHash;
    rehash(earlierAdmission);
    admitted.sequence = 2;
    admitted.previousReceiptHash = earlierAdmission.receiptHash;
    rehash(admitted);
    const earlierFinal = structuredClone(final);
    earlierFinal.id = "fixture-earlier-final";
    earlierFinal.startedAt = "2026-09-12T00:00:01.000Z";
    earlierFinal.sequence = 3;
    earlierFinal.previousReceiptHash = admitted.receiptHash;
    earlierFinal.metadata!.invocationId = "fixture-earlier-invocation";
    earlierFinal.metadata!.toolInvocationAttemptId = earlierAdmission.id;
    earlierFinal.metadata!.toolInvocationAttemptHash = earlierAdmission.receiptHash;
    rehash(earlierFinal);
    final.sequence = 4;
    final.previousReceiptHash = earlierFinal.receiptHash;
    final.metadata!.toolInvocationAttemptHash = admitted.receiptHash;
    rehash(final);
    dataset.receipts.push(earlierAdmission, earlierFinal);
    const application = checkpoint(dataset).applicationEvent;
    const outcome = createReceiptUpgradedSkillOutcomeAttributionEvent({ skill, outcome: "helped", receipt: earlierFinal, sessionId, occurredAt: "2026-09-12T00:00:03.000Z" });
    dataset.skillAttributionEvents = [load, application, outcome];
    expect(resolveReceiptLinkedSkillApplicationCheckpoint({ dataset, skill, applicationEvent: application })).toBeDefined();
    expect(projectSkillAttribution({ dataset, skill })).toMatchObject({ helped: 0, distinctPositiveSessions: 0 });
  });

  it("rejects a real executed canonical wrapper whose admitted target is hub bookkeeping", () => {
    expect(() => checkpoint(structuredClone(baseline), bookkeepingReceiptId)).toThrow(/not governed work/);
  });

  it.each([
    ["missing attempt", (d: HubDataset, r: ToolCallReceipt) => { d.receipts = d.receipts.filter((item) => item.id !== attemptId); }],
    ["manual final", (_d: HubDataset, r: ToolCallReceipt) => { r.metadata = { ...r.metadata, ...manualReceiptMetadata("fixture", { targetToolName: "fixture.echo" }) }; }],
    ["renamed wrapper", (_d: HubDataset, r: ToolCallReceipt) => { r.toolName = "fixture.echo"; }],
    ["unbound target", (_d: HubDataset, r: ToolCallReceipt) => { r.metadata!.targetToolName = "fixture.other"; }],
    ["missing target", (_d: HubDataset, r: ToolCallReceipt) => { delete r.metadata!.targetToolName; }],
    ["bookkeeping target", (_d: HubDataset, r: ToolCallReceipt) => { r.metadata!.targetToolName = "hub.get_context"; }],
    ["wrong attempt hash", (_d: HubDataset, r: ToolCallReceipt) => { r.metadata!.toolInvocationAttemptHash = "0".repeat(64); }],
    ["wrong envelope", (_d: HubDataset, r: ToolCallReceipt) => { r.inputHash = "0".repeat(64); }],
    ["wrong invocation", (_d: HubDataset, r: ToolCallReceipt) => { r.metadata!.invocationId = "another-invocation"; }],
    ["wrong final stage", (_d: HubDataset, r: ToolCallReceipt) => { r.metadata!.finalizationStage = "preflight"; }],
    ["failed executor", (_d: HubDataset, r: ToolCallReceipt) => { r.metadata!.executorOutcome = "failed"; }],
    ["attempt from another actor", (d: HubDataset, r: ToolCallReceipt) => { const a = d.receipts.find((item) => item.id === attemptId)!; a.actorId = "agent_readonly"; rehash(a); r.metadata!.toolInvocationAttemptHash = a.receiptHash; }],
    ["attempt from another workspace", (d: HubDataset, r: ToolCallReceipt) => { const a = d.receipts.find((item) => item.id === attemptId)!; a.workspaceId = "fixture-other-workspace"; rehash(a); r.metadata!.toolInvocationAttemptHash = a.receiptHash; }],
    ["attempt from another project", (d: HubDataset, r: ToolCallReceipt) => { const a = d.receipts.find((item) => item.id === attemptId)!; a.projectId = "fixture-other-project"; rehash(a); r.metadata!.toolInvocationAttemptHash = a.receiptHash; }],
    ["attempt from another session", (d: HubDataset, r: ToolCallReceipt) => { const a = d.receipts.find((item) => item.id === attemptId)!; a.sessionId = "fixture-other-session"; rehash(a); r.metadata!.toolInvocationAttemptHash = a.receiptHash; }],
    ["manual attempt", (d: HubDataset, r: ToolCallReceipt) => { const a = d.receipts.find((item) => item.id === attemptId)!; a.metadata = { ...a.metadata, ...manualReceiptMetadata("fixture") }; rehash(a); r.metadata!.toolInvocationAttemptHash = a.receiptHash; }],
    ["attempt after final", (d: HubDataset, r: ToolCallReceipt) => { const a = d.receipts.find((item) => item.id === attemptId)!; a.sequence = r.sequence! + 1; rehash(a); r.metadata!.toolInvocationAttemptHash = a.receiptHash; }]
  ] as const)("rejects %s even when edited rows have valid hashes", (_label, mutate) => {
    const dataset = structuredClone(baseline);
    const receipt = dataset.receipts.find((item) => item.id === workReceiptId)!;
    mutate(dataset, receipt);
    rehash(receipt);
    expect(() => checkpoint(dataset)).toThrow(/not governed work/);
    expect(projectSkillAttribution({ dataset, skill })).toMatchObject({ helped: 0, distinctPositiveSessions: 0 });
  });

  it("rejects an unrehashable modification to canonical receipt bytes", () => {
    const dataset = structuredClone(baseline);
    dataset.receipts.find((item) => item.id === workReceiptId)!.outputHash = "0".repeat(64);
    expect(() => checkpoint(dataset)).toThrow(/not governed work/);
  });
});
