import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  assignableSeatRoles,
  contextCollectionNames,
  goalStatuses,
  runEventKinds,
  runStatuses,
  seatProfileEventTypes,
  seatProfileInjectionModes,
  seatProfileStatuses,
  seatProfileVisibilities,
  soulEventTypes,
  soulInjectionLifecycles,
  soulInjectionModes,
  soulStatuses,
  soulVisibilityValues,
  toolExecutorBackends,
  versionedResourceKinds,
  warRoomEventTypes,
  workflowLiveKinds,
  workflowLiveStatuses
} from "@serai/core";
import { AGENT_SURFACES } from "@serai/core/hook";
import * as enums from "../src/cli-enums.js";
import * as validators from "../src/cli-validators.js";

const { assertStrictIsoTimestamp, documentWritePayloadFromFlags, parseStrictIsoTimestamp } = validators;

describe("stamped skill command clock", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("uses the current time only when --now is omitted", () => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-10-10T12:00:00.000Z");
    expect(validators.resolveNowFlag(undefined, "skill save")).toBe("2026-10-10T12:00:00.000Z");
  });

  it.each(["", " ", "tomorrow-ish", "2026-10-10 12:00", "2026-02-30T12:00:00Z", "2026-10-10T12:00:00"])("rejects explicit invalid --now %j", (value) => {
    expect(() => validators.resolveNowFlag(value, "skill rate")).toThrow(/skill rate --now must be an ISO-8601 instant/);
  });

  it.each([
    ["2026-10-10T12:00:00.000Z", "2026-10-10T12:00:00.000Z"],
    ["2026-10-10T15:00:00+03:00", "2026-10-10T12:00:00.000Z"],
    ["2026-10-10t12:00:00z", "2026-10-10T12:00:00.000Z"]
  ])("normalizes valid zoned --now %s to UTC", (value, expected) => {
    expect(validators.resolveNowFlag(value, "skill save")).toBe(expected);
  });
});

/**
 * The message an asserter throws, for a byte-exact comparison. `toThrow(string)` is only a
 * substring match, so a trailing period or a prefix added by a refactor would slip past it; the
 * enum error texts are part of the frozen CLI contract and are pinned with `toBe` instead.
 */
function thrownMessage(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return (error as Error).message;
  }
  throw new Error("expected the asserter to throw");
}

describe("CLI enum asserters", () => {
  it("takes the CLI surface list from the core registry instead of a second literal", () => {
    expect(enums.surfaces).toBe(AGENT_SURFACES);
    for (const surface of AGENT_SURFACES) expect(validators.assertSurface(surface)).toBe(surface);
  });

  const regularCases: ReadonlyArray<{
    name: string;
    assert: (value: string) => string;
    values: readonly string[];
    label: string;
  }> = [
    { name: "surface", assert: validators.assertSurface, values: enums.surfaces, label: "surface" },
    { name: "risk", assert: validators.assertRisk, values: enums.risks, label: "risk" },
    { name: "audience", assert: validators.assertAudience, values: validators.audiences, label: "audience" },
    { name: "assignable seat role", assert: validators.assertAssignableSeatRole, values: assignableSeatRoles, label: "or unassignable role" },
    { name: "seat template status", assert: validators.assertSeatTemplateStatus, values: validators.seatTemplateStatusValues, label: "seat template status" },
    { name: "trigger kind", assert: validators.assertTriggerKind, values: enums.triggerKinds, label: "trigger kind" },
    { name: "trigger managed-by", assert: validators.assertTriggerManagedBy, values: enums.triggerManagedByValues, label: "trigger managed-by" },
    { name: "trigger status", assert: validators.assertTriggerStatus, values: enums.triggerStatuses, label: "trigger status" },
    { name: "inbound event status", assert: validators.assertInboundEventStatus, values: enums.inboundEventStatuses, label: "inbound event status" },
    { name: "schedule status", assert: validators.assertWorkflowScheduleStatus, values: enums.workflowScheduleStatuses, label: "schedule status" },
    { name: "compaction artifact kind", assert: validators.assertCompactionArtifactKind, values: enums.compactionArtifactKinds, label: "compaction artifact kind" },
    { name: "seat role", assert: validators.assertSeatRole, values: enums.seatRoleValues, label: "seat role" },
    { name: "integration provider", assert: validators.assertIntegrationProvider, values: enums.integrationProviders, label: "integration provider" },
    { name: "MCP transport", assert: validators.assertMcpTransport, values: enums.mcpTransports, label: "MCP transport" },
    { name: "executor backend", assert: validators.assertToolExecutorBackend, values: toolExecutorBackends, label: "executor backend" },
    { name: "presence status", assert: validators.assertPresenceStatus, values: enums.presenceStatuses, label: "presence status" },
    { name: "receipt status", assert: validators.assertReceiptStatus, values: ["planned", "blocked", "executed", "failed"], label: "receipt status" },
    { name: "version operation", assert: validators.assertResourceVersionOperation, values: enums.resourceVersionOperations, label: "version operation" },
    { name: "Skill Forge signal kind", assert: validators.assertSkillSignalKind, values: enums.skillSignalKinds, label: "Skill Forge signal kind" },
    { name: "Skill Forge feedback verdict", assert: validators.assertSkillForgeFeedbackVerdict, values: enums.skillForgeFeedbackVerdicts, label: "Skill Forge feedback verdict" },
    { name: "Soul injection mode", assert: validators.assertSoulInjectionMode, values: soulInjectionModes, label: "Soul injection mode" },
    { name: "Soul lifecycle", assert: validators.assertSoulInjectionLifecycle, values: soulInjectionLifecycles, label: "Soul lifecycle" },
    { name: "Soul status", assert: validators.assertSoulStatus, values: soulStatuses, label: "Soul status" },
    { name: "goal status", assert: validators.assertGoalStatus, values: goalStatuses, label: "goal status" },
    { name: "Soul visibility", assert: validators.assertSoulVisibility, values: soulVisibilityValues, label: "Soul visibility" },
    { name: "Soul event type", assert: validators.assertSoulEventType, values: soulEventTypes, label: "Soul event type" },
    { name: "seat profile status", assert: validators.assertSeatProfileStatus, values: seatProfileStatuses, label: "seat profile status" },
    { name: "seat profile visibility", assert: validators.assertSeatProfileVisibility, values: seatProfileVisibilities, label: "seat profile visibility" },
    { name: "seat profile injection mode", assert: validators.assertSeatProfileInjectionMode, values: seatProfileInjectionModes, label: "seat profile injection mode" },
    { name: "seat profile event type", assert: validators.assertSeatProfileEventType, values: seatProfileEventTypes, label: "seat profile event type" },
    { name: "hook event", assert: validators.assertHookEvent, values: enums.hookEvents, label: "hook event" },
    { name: "run event", assert: validators.assertRunEventKind, values: runEventKinds, label: "run event" },
    { name: "run status", assert: validators.assertRunStatus, values: runStatuses, label: "run status" },
    { name: "war room event type", assert: validators.assertWarRoomEventType, values: warRoomEventTypes, label: "war room event type" },
    { name: "live item kind", assert: validators.assertWorkflowLiveKind, values: workflowLiveKinds, label: "live item kind" },
    { name: "live item status", assert: validators.assertWorkflowLiveStatus, values: workflowLiveStatuses, label: "live item status" },
    { name: "context collection", assert: validators.assertContextCollectionName, values: contextCollectionNames, label: "context collection" },
    { name: "context include", assert: validators.assertContextFrameInclude, values: enums.contextFrameIncludes, label: "context include" },
    { name: "retrieval budget mode", assert: validators.assertRetrievalBudgetMode, values: enums.retrievalBudgetModes, label: "retrieval budget mode" },
    { name: "retrieval budget tier", assert: validators.assertRetrievalBudgetTier, values: enums.retrievalBudgetTiers, label: "retrieval budget tier" },
    { name: "key scope", assert: validators.assertKeyScope, values: enums.keyScopes, label: "key scope" },
    { name: "sensitivity", assert: validators.assertSensitivity, values: enums.sensitivities, label: "sensitivity" },
    { name: "share permission", assert: validators.assertSharePermission, values: validators.sharePermissionValues, label: "permission" },
    { name: "skill-improvements status", assert: validators.assertSkillImprovementStatus, values: validators.skillImprovementStatuses, label: "skill-improvements status" }
  ];

  // Asserters whose message does not follow the shared `Unknown <label> "<value>". Expected one of:`
  // shape. Each keeps its own text; the expected message is built from the same exported array the
  // source joins, so a new enum member does not rot the pin.
  const bespokeCases = [
    ["approval decision", validators.assertApprovalDecision, "Approval decision must be one of: approve, deny, approved, rejected."],
    ["gated risk", validators.assertGatedRisk, `Approval risk must be one of: ${enums.gatedRisks.join(", ")}`],
    ["versioned resource kind", validators.assertVersionedResourceKind, 'Unknown versioned resource kind "invalid-value". Expected a supported kind such as memory, skill, context-source, mcp-connection, integration, tool, or workflow-state.'],
    ["workflow schedule target kind", validators.assertWorkflowScheduleTargetKind, `Unknown schedule target kind "invalid-value". Expected one of: ${enums.workflowScheduleTargetKinds.join(", ")}`],
    ["harness enforcement mode", validators.assertHarnessEnforcementMode, 'Unknown harness enforcement mode "invalid-value". Expected one of: advisory, binding'],
    ["dataset status", validators.assertDatasetStatus, `--status must be one of ${enums.datasetStatusValues.join(", ")} (got "invalid-value").`],
    ["operation status", validators.assertOperationStatus, `--status must be one of ${enums.operationStatusValues.join(", ")} (got "invalid-value").`],
    ["operation dataset link role", validators.assertOperationDatasetLinkRole, `--role must be one of ${enums.operationDatasetLinkRoles.join(", ")} (got "invalid-value").`],
    ["projection format", validators.assertProjectionFormat, "--format must be json or yaml."]
  ] as const;

  const bespokeAccepts: ReadonlyArray<readonly [string, string, string, (value: string) => string]> = [
    ...(["approve", "approved"] as const).map((input) => ["approval decision", input, "approved", validators.assertApprovalDecision] as const),
    ...(["deny", "denied", "reject", "rejected"] as const).map((input) => ["approval decision", input, "rejected", validators.assertApprovalDecision] as const),
    ...enums.gatedRisks.map((risk) => ["gated risk", risk, risk, validators.assertGatedRisk] as const),
    ...versionedResourceKinds.map((kind) => ["versioned resource kind", kind, kind, validators.assertVersionedResourceKind] as const),
    ...enums.workflowScheduleTargetKinds.map((kind) => ["workflow schedule target kind", kind, kind, validators.assertWorkflowScheduleTargetKind] as const),
    ...(["advisory", "binding"] as const).map((mode) => ["harness enforcement mode", mode, mode, validators.assertHarnessEnforcementMode] as const),
    ...enums.datasetStatusValues.map((status) => ["dataset status", status, status, validators.assertDatasetStatus] as const),
    ...enums.operationStatusValues.map((status) => ["operation status", status, status, validators.assertOperationStatus] as const),
    ...enums.operationDatasetLinkRoles.map((role) => ["operation dataset link role", role, role, validators.assertOperationDatasetLinkRole] as const),
    ...(["json", "yaml"] as const).map((format) => ["projection format", format, format, validators.assertProjectionFormat] as const)
  ];

  it("pins every exported asserter, so a new one cannot ship without a message pin", () => {
    const exported = Object.entries(validators)
      .filter(([name, value]) => name.startsWith("assert") && typeof value === "function")
      .map(([name]) => name)
      .sort();
    // assertStrictIsoTimestamp is a timestamp normalizer, not an enum asserter; its own describe
    // block below pins it.
    const pinned = [
      ...regularCases.map(({ assert }) => assert.name),
      ...bespokeCases.map(([, assert]) => assert.name),
      validators.assertStrictIsoTimestamp.name
    ].sort();
    expect(regularCases.length).toBeGreaterThanOrEqual(37);
    expect(new Set(pinned).size).toBe(pinned.length);
    expect(pinned).toEqual(exported);
  });

  it.each(regularCases)("round-trips every valid $name value", ({ assert, values }) => {
    expect(values.length).toBeGreaterThan(0);
    for (const value of values) expect(assert(value)).toBe(value);
  });

  it.each(regularCases)("preserves the exact $name error", ({ assert, values, label }) => {
    expect(thrownMessage(() => assert("invalid-value"))).toBe(
      `Unknown ${label} "invalid-value". Expected one of: ${values.join(", ")}`
    );
  });

  it.each(bespokeCases)("preserves the exact bespoke %s error", (_name, assert, message) => {
    expect(thrownMessage(() => assert("invalid-value"))).toBe(message);
  });

  it.each(bespokeAccepts)("bespoke %s accepts %s as %s", (_name, input, expected, assert) => {
    expect(assert(input)).toBe(expected);
  });
});

describe("documentWritePayloadFromFlags fileRef handling", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function tempFile(name: string, content: string): string {
    const root = mkdtempSync(join(tmpdir(), "serai-file-ref-"));
    roots.push(root);
    const file = join(root, name);
    writeFileSync(file, content);
    return file;
  }

  it("imports a local text file as inline content without rawContentRef", () => {
    const file = tempFile("create.md", "# Create\n\nText body.\n");

    const payload = documentWritePayloadFromFlags({ path: "docs/create.md", title: "Create", fileRef: file });

    expect(payload).toMatchObject({
      path: "docs/create.md",
      title: "Create",
      content: "# Create\n\nText body.\n"
    });
    expect(payload.rawContentRef).toBeUndefined();
  });

  it("preserves vault file references as rawContentRef", () => {
    const payload = documentWritePayloadFromFlags({ path: "images/context-map.png", fileRef: "vault://blobs/context-map.png", mimeType: "image/png" });

    expect(payload.content).toBeUndefined();
    expect(payload.rawContentRef).toBe("vault://blobs/context-map.png");
  });

  it("throws a clear error for missing local files", () => {
    expect(() => documentWritePayloadFromFlags({ fileRef: "/tmp/serai-missing-file-ref.md" })).toThrow(/document --fileRef could not read text file/);
  });

  it("throws a clear error for binary local file refs", () => {
    const file = tempFile("blob.bin", "not imported as document text");

    expect(() => documentWritePayloadFromFlags({ fileRef: file, mimeType: "application/octet-stream" })).toThrow(/only imports text files/);
  });
});

describe("assertStrictIsoTimestamp", () => {
  it.each([
    "2026-06-11T19:14:45Z",
    "2026-06-11T19:14:45.3Z",
    "2026-06-11T19:14:45.123456789Z"
  ])("returns canonical UTC %s verbatim (preserving sub-ms precision)", (value) => {
    expect(assertStrictIsoTimestamp(value, "--sinceTime")).toBe(value);
  });

  it.each([
    ["2026-06-11T19:14:45+00:00", "2026-06-11T19:14:45.000Z"],
    ["2026-06-11T22:14:45+03:00", "2026-06-11T19:14:45.000Z"],
    ["2026-06-11T14:14:45-05:00", "2026-06-11T19:14:45.000Z"],
    ["2026-06-11T19:14:45.250+00:00", "2026-06-11T19:14:45.250Z"]
  ])("normalizes RFC3339 offset %s to canonical UTC Z", (input, expected) => {
    expect(assertStrictIsoTimestamp(input, "--sinceTime")).toBe(expected);
  });

  it("re-normalizes its own output to a fixed point (relaunch cursor is byte-stable)", () => {
    const once = assertStrictIsoTimestamp("2026-06-11T22:14:45+03:00", "--sinceTime");
    expect(assertStrictIsoTimestamp(once, "--sinceTime")).toBe(once);
  });

  it.each([
    "2026-06-11T19:14:45.3NZ", // the pinned malformed contract value (junk char)
    "2026-06-11T19:14:45",      // naive, no zone
    "2026-06-11 19:14:45Z",     // space instead of T
    "2026-06-11T19:14:45+99:99", // syntactically-offset but not a real instant
    "not-a-timestamp"
  ])("rejects %s with the stable strict-UTC message", (value) => {
    expect(() => assertStrictIsoTimestamp(value, "--sinceTime")).toThrow(
      new RegExp(`--sinceTime must be a strict ISO-8601 UTC timestamp \\(got "${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\)`)
    );
  });

  it.each([
    ["February 30", "2026-02-30T00:00:00Z"],
    ["February 31", "2026-02-31T00:00:00Z"],
    ["February 29 in a common year", "2026-02-29T00:00:00Z"],
    ["month 13", "2026-13-01T00:00:00Z"],
    ["month 00", "2026-00-01T00:00:00Z"],
    ["day 00", "2026-06-00T00:00:00Z"],
    ["day 32", "2026-01-32T00:00:00Z"],
    ["April 31", "2026-04-31T00:00:00Z"],
    ["hour 24", "2026-06-11T24:00:00Z"],
    ["hour 25", "2026-06-11T25:00:00Z"],
    ["minute 60", "2026-06-11T19:60:00Z"],
    ["second 60", "2026-06-11T19:14:60Z"],
    ["offset minute 60", "2026-06-11T19:14:45+03:60"],
    ["offset hour 24", "2026-06-11T19:14:45-24:00"],
    ["February 30 behind an offset", "2026-02-30T22:14:45+03:00"]
  ])("rejects calendar-impossible %s (%s) that Date.parse silently normalizes", (_label, value) => {
    expect(() => assertStrictIsoTimestamp(value, "--sinceTime")).toThrow(
      new RegExp(`--sinceTime must be a strict ISO-8601 UTC timestamp \\(got "${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\)`)
    );
  });

  it("rejects the exact instant Date.parse would relocate to a different day", () => {
    // Date.parse("2026-02-30T00:00:00Z") is a VALID number pointing at March 2nd. Accepting it
    // meant an operator's window bound silently meant a day they never typed.
    expect(Number.isNaN(Date.parse("2026-02-30T00:00:00Z"))).toBe(false);
    expect(new Date(Date.parse("2026-02-30T00:00:00Z")).getUTCMonth()).toBe(2);
    expect(() => assertStrictIsoTimestamp("2026-02-30T00:00:00Z", "--since")).toThrow(/--since must be a strict ISO-8601 UTC timestamp/);
  });

  it.each([
    "2024-02-29T00:00:00Z",
    "2000-02-29T12:00:00Z",
    "2026-12-31T23:59:59.999Z",
    "2026-01-31T23:59:59Z",
    "2026-06-11T23:59:59.999999999Z"
  ])("still accepts real boundary instant %s", (value) => {
    expect(assertStrictIsoTimestamp(value, "--sinceTime")).toBe(value);
  });

  it.each([
    ["2024-02-29T02:00:00+03:00", "2024-02-28T23:00:00.000Z"],
    ["2026-12-31T23:59:59-01:00", "2027-01-01T00:59:59.000Z"]
  ])("normalizes real offset boundary %s to %s", (input, expected) => {
    expect(assertStrictIsoTimestamp(input, "--sinceTime")).toBe(expected);
  });
});

describe("parseStrictIsoTimestamp", () => {
  it("orders sub-millisecond instants exactly instead of truncating to Date.parse resolution", () => {
    const older = parseStrictIsoTimestamp("2026-06-11T19:14:45.000400Z", "--since");
    const newer = parseStrictIsoTimestamp("2026-06-11T19:14:45.000500Z", "--since");

    expect(older.epochMs).toBe(newer.epochMs);
    expect(newer.epochNanos > older.epochNanos).toBe(true);
  });

  it("folds a numeric offset into the comparison key without a lossy string rewrite", () => {
    const utc = parseStrictIsoTimestamp("2026-06-11T19:14:45.000500Z", "--since");
    const plus3 = parseStrictIsoTimestamp("2026-06-11T22:14:45.000500+03:00", "--since");

    expect(plus3.epochNanos).toBe(utc.epochNanos);
    // assertStrictIsoTimestamp's canonical string drops those sub-ms digits; epochNanos does not.
    expect(assertStrictIsoTimestamp("2026-06-11T22:14:45.000500+03:00", "--since")).toBe("2026-06-11T19:14:45.000Z");
  });

  it("throws the shared strict-ISO message under the caller's own flag name", () => {
    expect(() => parseStrictIsoTimestamp("2026-02-30T00:00:00Z", "--since")).toThrow(
      '--since must be a strict ISO-8601 UTC timestamp (got "2026-02-30T00:00:00Z").'
    );
  });
});

describe("parseRetrievalBudget --budget tier", () => {
  it("refuses an unknown tier with the shared enum wording, as --budgetMode does", () => {
    expect(thrownMessage(() => validators.parseRetrievalBudget({ budget: "huge" }))).toBe(
      'Unknown retrieval budget tier "huge". Expected one of: low, medium, high, custom'
    );
    expect(thrownMessage(() => validators.parseRetrievalBudget({ budgetMode: "bogus" }))).toBe(
      'Unknown retrieval budget mode "bogus". Expected one of: wire, content'
    );
  });

  it("keeps every known tier and the implied custom tier", () => {
    for (const tier of ["low", "medium", "high", "custom"]) {
      expect(validators.parseRetrievalBudget({ budget: tier })?.tier).toBe(tier);
    }
    expect(validators.parseRetrievalBudget({ maxItems: 4 })?.tier).toBe("custom");
  });
});
