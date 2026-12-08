import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { requireExportedPath } from "./helpers/public-export-absent.js";
import { buildDelegationBrief } from "../src/delegation-messages.js";
import {
  DIAGNOSTICS_TEXT_MAX_LENGTH, redactDiagnosticsText, redactDiagnosticsTextWithCap
} from "../src/diagnostics-redaction.js";
import { DELEGATION_WATCH_SAFE_RESULT_MAX_BYTES, projectDelegationSafeResult } from "../src/delegation-watch.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import {
  buildSafeEnvelope, readSafeEnvelopeTruncation, SAFE_ENVELOPE_TRUNCATED_FIELDS_FIELD
} from "../src/war-room.js";

// Orvant N1 (collaboration.py:22-24, :44-53, :379-381): a client had to pre-measure every string
// against the hub's 800 UTF-16-unit cap because a cut was visible only as an inline suffix.
const CAP = 800;
const SUFFIX = "...[truncated]";
const words = (length: number) => "lorem ".repeat(Math.ceil(length / 6)).slice(0, length);

describe("redactDiagnosticsTextWithCap", () => {
  it("pins the cap and returns exactly what redactDiagnosticsText returns", () => {
    expect(DIAGNOSTICS_TEXT_MAX_LENGTH).toBe(CAP);
    for (const value of ["", "short", words(CAP), words(CAP + 1), words(5_000)]) {
      expect(redactDiagnosticsTextWithCap(value).text).toBe(redactDiagnosticsText(value));
    }
  });
  it.each([
    ["empty", 0, false], ["one under", CAP - 1, false], ["exactly the cap", CAP, false],
    ["one over", CAP + 1, true], ["far over", 10_000, true]
  ])("reports the cut at the boundary: %s", (_, length, truncated) => {
    const result = redactDiagnosticsTextWithCap(words(length));
    expect(result.truncated).toBe(truncated);
    expect(result.text.endsWith(SUFFIX)).toBe(truncated);
    expect(result.text.length).toBe(truncated ? CAP + SUFFIX.length : length);
  });
  it("does not report caller text that merely ends in the suffix", () => {
    expect(redactDiagnosticsTextWithCap(`a summary${SUFFIX}`)).toEqual({ text: `a summary${SUFFIX}`, truncated: false });
  });
  it("counts UTF-16 code units, not characters or bytes", () => {
    // Each astral character is 2 units and 4 UTF-8 bytes: 400 fit exactly, 401 do not.
    expect(redactDiagnosticsTextWithCap("\u{1F600}".repeat(400)).truncated).toBe(false);
    expect(redactDiagnosticsTextWithCap("\u{1F600}".repeat(401)).truncated).toBe(true);
    expect(redactDiagnosticsTextWithCap("ş".repeat(CAP)).truncated).toBe(false);
  });
  it("measures the cap after redaction and still collapses a surviving secret shape", () => {
    const fake = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    const result = redactDiagnosticsTextWithCap(`${words(900)} ${fake}`);
    expect(result.text).not.toContain(fake);
    expect(result.text).toBe(redactDiagnosticsText(`${words(900)} ${fake}`));
  });
});

describe("buildSafeEnvelope markTruncations", () => {
  it("leaves the default envelope byte-identical: inline suffix only, no marker", () => {
    const safe = buildSafeEnvelope({ summary: words(CAP + 1) });
    expect(Object.keys(safe)).toEqual(["summary"]);
    expect(String(safe.summary).endsWith(SUFFIX)).toBe(true);
    expect(readSafeEnvelopeTruncation(safe)).toEqual({ truncated: false, fields: [] });
  });
  it("names every cut path with its original and kept length, nested in objects and arrays", () => {
    const safe = buildSafeEnvelope({
      instructions: words(1_203),
      context: { policies: [words(10), words(CAP + 1)], note: words(CAP) },
      findings: [{ detail: words(2_000) }]
    }, { markTruncations: true });
    expect(safe[SAFE_ENVELOPE_TRUNCATED_FIELDS_FIELD]).toEqual([
      { path: "instructions", originalLength: 1_203, keptLength: CAP },
      { path: "context.policies[1]", originalLength: CAP + 1, keptLength: CAP },
      { path: "findings[0].detail", originalLength: 2_000, keptLength: CAP }
    ]);
    expect(readSafeEnvelopeTruncation(safe)).toMatchObject({ truncated: true });
    expect(readSafeEnvelopeTruncation(safe).fields.map((field) => field.path))
      .toEqual(["instructions", "context.policies[1]", "findings[0].detail"]);
  });
  it("changes no stored value: the marker is the only difference from the unmarked envelope", () => {
    const payload = { summary: words(3_000), nested: { ok: "fine", long: words(801) }, output: "raw" };
    const { truncatedFields, ...marked } = buildSafeEnvelope(payload, { markTruncations: true });
    expect(marked).toEqual(buildSafeEnvelope(payload));
    expect(truncatedFields).toHaveLength(2);
  });
  it("omits the marker when nothing was cut, including a value that already ends in the suffix", () => {
    expect(buildSafeEnvelope({ summary: words(CAP), note: `done${SUFFIX}` }, { markTruncations: true }))
      .toEqual({ summary: words(CAP), note: `done${SUFFIX}` });
    expect(buildSafeEnvelope(undefined, { markTruncations: true })).toEqual({});
  });
  it("drops a caller-supplied marker instead of trusting it", () => {
    const forgedClean = buildSafeEnvelope({ summary: words(900), truncatedFields: [] }, { markTruncations: true });
    expect(forgedClean.truncatedFields).toEqual([{ path: "summary", originalLength: 900, keptLength: CAP }]);
    const forgedDirty = buildSafeEnvelope({ summary: "short", truncatedFields: [{ path: "summary", originalLength: 9, keptLength: 1 }] }, { markTruncations: true });
    expect(forgedDirty).toEqual({ summary: "short" });
    // A long string smuggled inside the dropped caller marker is not reported as a stored cut.
    expect(buildSafeEnvelope({ summary: "short", truncatedFields: [words(900), { note: words(900) }] }, { markTruncations: true }))
      .toEqual({ summary: "short" });
    expect(buildSafeEnvelope({ truncatedFieldsNote: words(900) }, { markTruncations: true }).truncatedFields)
      .toEqual([{ path: "truncatedFieldsNote", originalLength: 900, keptLength: CAP }]);
    // ...and cannot exhaust the 100-entry bound to hide a real cut that follows it.
    const crowded = buildSafeEnvelope(
      { truncatedFields: Array.from({ length: 150 }, () => words(900)), summary: words(900) }, { markTruncations: true });
    expect(crowded.truncatedFields).toEqual([{ path: "summary", originalLength: 900, keptLength: CAP }]);
    // A nested key of the same name is ordinary data and is still measured.
    expect(buildSafeEnvelope({ detail: { truncatedFields: words(900) } }, { markTruncations: true }).truncatedFields)
      .toEqual([{ path: "detail.truncatedFields", originalLength: 900, keptLength: CAP }]);
  });
  it("composes with markRedactions and never carries content or stripped values in the marker", () => {
    const secretish = `PRIVATE-BODY ${words(1_000)}`;
    const safe = buildSafeEnvelope({ summary: secretish, output: secretish }, { markRedactions: true, markTruncations: true });
    expect(safe.redactedKeys).toEqual(["output"]);
    expect(safe.truncatedFields).toEqual([{ path: "summary", originalLength: secretish.length, keptLength: CAP }]);
    expect(JSON.stringify(safe.truncatedFields)).not.toContain("PRIVATE-BODY");
  });
  it("does not flag a structured payload that is redacted whole rather than cut", () => {
    const serialized = JSON.stringify({ body: words(2_000) });
    const safe = buildSafeEnvelope({ summary: serialized }, { markTruncations: true });
    expect(safe).toEqual({ summary: "[redacted:structured-payload]" });
  });
  it("bounds the marker at 100 paths", () => {
    const safe = buildSafeEnvelope({ items: Array.from({ length: 150 }, () => words(CAP + 1)) }, { markTruncations: true });
    expect(safe.truncatedFields).toHaveLength(100);
  });
  it("does not mutate the caller payload", () => {
    const payload = { summary: words(900), nested: { list: [words(900)] } };
    const before = structuredClone(payload);
    buildSafeEnvelope(payload, { markTruncations: true });
    expect(payload).toEqual(before);
  });
});

describe("readSafeEnvelopeTruncation", () => {
  it.each([
    [undefined], [{}], [{ truncatedFields: "yes" }], [{ truncatedFields: [null, "x", { path: 1 }, { path: "a", originalLength: "9", keptLength: 1 }] }]
  ])("reads a missing or malformed marker as no marker: %j", (envelope) => {
    expect(readSafeEnvelopeTruncation(envelope as Record<string, unknown> | undefined)).toEqual({ truncated: false, fields: [] });
  });
  it("returns only the documented fields of a well-formed entry", () => {
    expect(readSafeEnvelopeTruncation({ truncatedFields: [{ path: "a.b", originalLength: 900, keptLength: 800, content: "leak" }] }))
      .toEqual({ truncated: true, fields: [{ path: "a.b", originalLength: 900, keptLength: 800 }] });
  });
});

describe("delegated task input and result truncation is explicit", () => {
  const WS = "ws_demo";
  const PROJECT = "proj_serai";
  const WORKER = "agent_worker_a";
  const delegate = (instructions: string, context?: Record<string, unknown>) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = store.delegateTask({
      workspaceId: WS, projectId: PROJECT, actorId: "agent_codex", surface: "codex",
      instructions, context, assignedActorId: WORKER, now: "2026-05-20T12:00:00.000Z"
    });
    return { store, delegated };
  };

  it("keeps the full instructions on the copy the delegate brief reads", () => {
    const instructions = `${words(1_500)} FINAL-STEP`;
    const { delegated } = delegate(instructions);
    expect(delegated.task.description).toBe(instructions);
    expect(delegated.delegation.instructions).toBe(instructions);
    const brief = buildDelegationBrief({ task: delegated.task, delegation: delegated.delegation });
    expect(brief).toContain(instructions);
    expect(brief).toContain("FINAL-STEP");
  });
  it("marks the capped safeInput copy and the context a delegate can only read capped", () => {
    const instructions = words(801);
    const { store, delegated } = delegate(instructions, { resultContract: words(1_000), note: "short" });
    const stored = store.listWorkflowTasks({ workspaceId: WS, projectId: PROJECT, assignedActorId: WORKER })
      .find((task) => task.id === delegated.task.id)!;
    expect(String(stored.safeInput.instructions).endsWith(SUFFIX)).toBe(true);
    expect(stored.safeInput.truncatedFields).toEqual([
      { path: "instructions", originalLength: 801, keptLength: CAP },
      { path: "context.resultContract", originalLength: 1_000, keptLength: CAP }
    ]);
    expect(readSafeEnvelopeTruncation(stored.safeInput).truncated).toBe(true);
  });
  it("adds no marker to an input that fits, at exactly the cap", () => {
    const { delegated } = delegate(words(CAP), { note: words(CAP) });
    expect(delegated.task.safeInput).toEqual({ instructions: words(CAP), context: { note: words(CAP) } });
    expect(readSafeEnvelopeTruncation(delegated.task.safeInput)).toEqual({ truncated: false, fields: [] });
  });
  it("marks a cut result, the only copy a reviewer reads, and keeps the redaction marker beside it", () => {
    const { store, delegated } = delegate("review the change");
    const claimed = store.claimWorkflowTask({
      workspaceId: WS, projectId: PROJECT, actorId: WORKER, taskId: delegated.task.id, leaseSeconds: 60, now: "2026-05-20T12:00:10.000Z"
    });
    const completed = store.completeWorkflowTask({
      workspaceId: WS, projectId: PROJECT, actorId: WORKER, taskId: delegated.task.id, claimToken: claimed.task.claimToken,
      safeResult: { summary: words(2_400), findings: [words(10), words(900)], output: "raw", truncatedFields: [] },
      now: "2026-05-20T12:00:30.000Z"
    });
    const result = completed.task.safeResult as Record<string, unknown>;
    expect(String(result.summary).length).toBe(CAP + SUFFIX.length);
    expect(result.truncatedFields).toEqual([
      { path: "summary", originalLength: 2_400, keptLength: CAP },
      { path: "findings[1]", originalLength: 900, keptLength: CAP }
    ]);
    expect(result.redactedKeys).toEqual(["output"]);
    expect(readSafeEnvelopeTruncation(result)).toMatchObject({ truncated: true });
  });
  it("stores a result that fits without any marker", () => {
    const { store, delegated } = delegate("review the change");
    const claimed = store.claimWorkflowTask({
      workspaceId: WS, projectId: PROJECT, actorId: WORKER, taskId: delegated.task.id, leaseSeconds: 60, now: "2026-05-20T12:00:10.000Z"
    });
    const completed = store.completeWorkflowTask({
      workspaceId: WS, projectId: PROJECT, actorId: WORKER, taskId: delegated.task.id, claimToken: claimed.task.claimToken,
      safeResult: { summary: words(CAP) }, now: "2026-05-20T12:00:30.000Z"
    });
    expect(completed.task.safeResult).toEqual({ summary: words(CAP) });
  });
});

describe("watch projection of a stored result keeps the truncation marker", () => {
  const stored = (reports: number) => buildSafeEnvelope(
    Object.fromEntries(Array.from({ length: reports }, (_, index) => [`report${index}`, words(4_000)])),
    { markRedactions: true, markTruncations: true }
  );
  it("returns an in-budget result untouched, marker included", () => {
    const result = stored(3);
    expect(projectDelegationSafeResult(result)).toBe(result);
  });
  it("drops content before the marker when the stored result is over the watch budget", () => {
    const result = stored(40);
    const projected = projectDelegationSafeResult(result)!;
    expect(new TextEncoder().encode(JSON.stringify(projected)).byteLength).toBeLessThanOrEqual(DELEGATION_WATCH_SAFE_RESULT_MAX_BYTES);
    expect(projected.truncated).toBe(true);
    const marker = projected[SAFE_ENVELOPE_TRUNCATED_FIELDS_FIELD] as Array<Record<string, unknown>>;
    expect(marker.slice(0, 16)).toEqual((result.truncatedFields as unknown[]).slice(0, 16));
    expect(marker[16]).toEqual({ truncated: true, omittedItems: 24 });
    expect(projected.droppedFields).toContain(SAFE_ENVELOPE_TRUNCATED_FIELDS_FIELD);
    expect(Object.keys(projected).filter((key) => key.startsWith("report") && projected[key] === null).length).toBeGreaterThan(0);
  });
  it("still fits a tiny budget by giving the marker up last rather than overflowing", () => {
    const projected = projectDelegationSafeResult(stored(40), 256)!;
    expect(new TextEncoder().encode(JSON.stringify(projected)).byteLength).toBeLessThanOrEqual(256);
    expect(projected.truncated).toBe(true);
  });
});

describe("Orvant N1 truncation marker SDK impact and attribution", () => {
  const repoFile = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
  it("classifies the marker as runtime-only without touching redaction", async (context) => {
    const { SAFE_ENVELOPE_TRUNCATION_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");
    expect(impact.ownerCapabilities).toEqual(["workflowTasks", "delegation"]);
    expect(impact.truncationMarker.disposition).toBe("runtime-only");
    expect(impact.truncationMarker.reason).toMatch(/never content/);
    expect(impact.truncationMarker.reason).toMatch(/Redaction, the cap, stored string values .* are unchanged/);
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    expect(repoFile("docs/ARCHITECTURE.md")).toContain("SAFE_ENVELOPE_TRUNCATION_SDK_IMPACT");
  });
  it("names the Orvant source in NOTICE and keeps every package copy byte-identical", () => {
    const notice = repoFile("NOTICE");
    expect(notice).toContain("collaboration.py:22-24,44-53,379-381");
    expect(notice.split("Copyright (c) 2026 Orvant contributors").length - 1).toBe(1);
    for (const pkg of ["packages/core", "apps/cli", "apps/mcp-server", "packages/bench"]) {
      expect(repoFile(`${pkg}/NOTICE`)).toBe(notice);
    }
  });
});
