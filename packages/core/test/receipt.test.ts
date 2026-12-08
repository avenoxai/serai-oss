import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { redactDiagnosticsValue } from "../src/diagnostics-redaction.js";
import { sha256 as leafSha256, stableJson as leafStableJson } from "../src/ids.js";
import {
  MANUAL_RECEIPT_ORIGIN,
  buildReceiptSafeSummary,
  coerceReceiptUsageReport,
  createReceipt,
  isManualReceipt,
  isTrustedExecutionReceipt,
  manualReceiptMetadata,
  sha256,
  stableJson
} from "../src/receipt.js";
import type { ToolCallReceipt } from "../src/types.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

describe("stableJson", () => {
  describe("primitives", () => {
    it("serializes null as JSON null", () => {
      expect(stableJson(null)).toBe("null");
    });

    it("serializes numbers identically to JSON.stringify", () => {
      expect(stableJson(0)).toBe("0");
      expect(stableJson(-42)).toBe("-42");
      expect(stableJson(3.14)).toBe("3.14");
    });

    it("serializes strings with quoting and escaping", () => {
      expect(stableJson("hello")).toBe('"hello"');
      expect(stableJson('he said "hi"')).toBe(JSON.stringify('he said "hi"'));
      expect(stableJson("héllo 🦊")).toBe(JSON.stringify("héllo 🦊"));
    });

    it("serializes booleans as their JSON literals", () => {
      expect(stableJson(true)).toBe("true");
      expect(stableJson(false)).toBe("false");
    });

    it("serializes undefined the same way JSON.stringify does (undefined)", () => {
      expect(stableJson(undefined)).toBe(JSON.stringify(undefined));
      // JSON.stringify(undefined) is undefined, not a string
      expect(stableJson(undefined)).toBeUndefined();
    });
  });

  describe("arrays", () => {
    it("preserves array order", () => {
      expect(stableJson([3, 1, 2])).toBe("[3,1,2]");
    });

    it("recursively stabilizes array elements", () => {
      expect(stableJson([{ b: 1, a: 2 }, { d: 3, c: 4 }])).toBe('[{"a":2,"b":1},{"c":4,"d":3}]');
    });

    it("returns the canonical empty-array form", () => {
      expect(stableJson([])).toBe("[]");
    });

    it("handles deeply nested arrays of mixed types", () => {
      expect(stableJson([1, ["a", { x: 1 }], null])).toBe('[1,["a",{"x":1}],null]');
    });

    it("preserves undefined array slots as JSON null instead of collapsing them", () => {
      expect(stableJson([undefined])).toBe("[null]");
      expect(stableJson([1, undefined, 3])).toBe("[1,null,3]");
      expect(sha256([undefined])).not.toBe(sha256([]));
    });
  });

  describe("objects", () => {
    it("sorts keys lexicographically so reordered inputs produce identical output", () => {
      expect(stableJson({ a: 1, b: 2 })).toBe('{"a":1,"b":2}');
      expect(stableJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
    });

    it("regression: equal-shape objects with different key orders hash to the same string", () => {
      expect(stableJson({ a: 1, b: 2 })).toBe(stableJson({ b: 2, a: 1 }));
    });

    it("recurses into nested objects with sorted keys at every level", () => {
      expect(stableJson({ outer: { z: 1, a: 2 }, alpha: 3 })).toBe(
        '{"alpha":3,"outer":{"a":2,"z":1}}'
      );
    });

    it("returns the canonical empty-object form", () => {
      expect(stableJson({})).toBe("{}");
    });

    it("treats keys with special characters via JSON.stringify quoting", () => {
      expect(stableJson({ "with space": 1, 'quote"': 2 })).toBe(
        '{"quote\\"":2,"with space":1}'
      );
    });

    it("treats undefined object fields like missing optional fields", () => {
      expect(stableJson({ optional: undefined })).toBe("{}");
      expect(stableJson({ a: 1, optional: undefined })).toBe('{"a":1}');
      expect(sha256({ a: 1, optional: undefined })).toBe(sha256({ a: 1 }));
    });
  });
});

describe("sha256", () => {
  it("preserves receipt compatibility exports and historical canonical hashes", () => {
    expect(stableJson).toBe(leafStableJson);
    expect(sha256).toBe(leafSha256);
    expect(sha256("hello")).toBe("5aa762ae383fbb727af3c7a36d4940a5b8c40a989452d2304fc958ff3f354e7a");
    expect(sha256({ b: 2, a: 1, optional: undefined })).toBe(
      "43258cff783fe7036d8a43033f830adfc60ec037382473548ac742b888292777"
    );
    expect(sha256([1, undefined, 3])).toBe(
      "7db5b36a1553a4e31914df4beb60752bd07320e3056ac1d3790660c4cad6a173"
    );
  });

  it("returns a 64-character lowercase hex string", () => {
    const hash = sha256("hello");
    expect(hash).toMatch(SHA256_HEX_PATTERN);
    expect(hash).toHaveLength(64);
  });

  it("is deterministic for identical inputs", () => {
    expect(sha256({ a: 1, b: 2 })).toBe(sha256({ a: 1, b: 2 }));
    expect(sha256("constant")).toBe(sha256("constant"));
  });

  it("is tamper-evident: a single byte change yields a totally different hash", () => {
    const baseline = sha256("the quick brown fox");
    const tampered = sha256("the quick brown fox.");
    expect(tampered).not.toBe(baseline);
    // hex hashes must be the same length but different content
    expect(tampered).toHaveLength(64);
  });

  it("is key-order independent for objects", () => {
    expect(sha256({ a: 1, b: 2 })).toBe(sha256({ b: 2, a: 1 }));
  });

  it("is stable across deeply nested structures with reordered keys", () => {
    const left = { x: { c: 3, a: 1, b: 2 }, y: [1, { m: 1, n: 2 }] };
    const right = { y: [1, { n: 2, m: 1 }], x: { b: 2, c: 3, a: 1 } };
    expect(sha256(left)).toBe(sha256(right));
  });

  it("distinguishes between number and string of the same characters", () => {
    expect(sha256(1)).not.toBe(sha256("1"));
  });

  it("distinguishes between array and object that look similar", () => {
    expect(sha256([1, 2])).not.toBe(sha256({ 0: 1, 1: 2 }));
  });
});

describe("createReceipt", () => {
  const baseInput = {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    toolName: "hub.test_tool",
    riskLevel: "write" as const,
    status: "planned" as const,
    input: { foo: "bar", n: 42 }
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns a receipt with a UUID id", () => {
    const receipt = createReceipt({ ...baseInput });
    expect(receipt.id).toMatch(UUID_PATTERN);
  });

  it("uses a caller-supplied id when the caller pre-reserves a receipt id", () => {
    const receipt = createReceipt({ ...baseInput, id: "receipt_reserved" });
    expect(receipt.id).toBe("receipt_reserved");
  });

  it("computes inputHash as sha256 of the raw input payload", () => {
    const input = { foo: "bar", n: 42 };
    const receipt = createReceipt({ ...baseInput, input });
    expect(receipt.inputHash).toBe(sha256(input));
  });

  it("derives a scoped requestHash distinct from the raw inputHash by default", () => {
    const receipt = createReceipt({ ...baseInput });
    expect(receipt.requestHash).toMatch(SHA256_HEX_PATTERN);
    expect(receipt.requestHash).not.toBe(receipt.inputHash);
  });

  it("does not collapse identical raw inputs onto one default requestHash", () => {
    const first = createReceipt({ ...baseInput, input: { same: true } });
    const second = createReceipt({ ...baseInput, input: { same: true } });
    expect(first.inputHash).toBe(second.inputHash);
    expect(first.requestHash).not.toBe(second.requestHash);
  });

  it("preserves caller-supplied requestHash for approval dedupe", () => {
    const receipt = createReceipt({
      ...baseInput,
      requestHash: "approval_request_hash"
    });
    expect(receipt.requestHash).toBe("approval_request_hash");
  });

  it("derives the same requestHash for the same reserved id, scope, and structural input", () => {
    const left = createReceipt({
      ...baseInput,
      id: "receipt_fixed_request",
      input: { b: 2, a: 1 }
    });
    const right = createReceipt({
      ...baseInput,
      id: "receipt_fixed_request",
      input: { a: 1, b: 2 }
    });

    expect(left.inputHash).toBe(right.inputHash);
    expect(left.requestHash).toBe(right.requestHash);
  });

  it("separates project-scoped and workspace-global request hashes", () => {
    const scoped = createReceipt({
      ...baseInput,
      id: "receipt_scope_boundary",
      input: { same: true }
    });
    const { projectId: _projectId, ...globalInput } = baseInput;
    const global = createReceipt({
      ...globalInput,
      id: "receipt_scope_boundary",
      input: { same: true }
    });

    expect(scoped.inputHash).toBe(global.inputHash);
    expect(scoped.requestHash).not.toBe(global.requestHash);
  });

  it.each([
    { name: "actorId", overrides: { actorId: "agent_claude" } },
    { name: "sessionId", overrides: { sessionId: "session_other" } },
    { name: "toolName", overrides: { toolName: "hub.other_tool" } },
    { name: "riskLevel", overrides: { riskLevel: "read" as const } },
    { name: "idempotencyKey", overrides: { idempotencyKey: "idem_other" } }
  ])("includes $name in the default requestHash scope", ({ overrides }) => {
    const baseline = createReceipt({
      ...baseInput,
      id: "receipt_scope_field",
      input: { same: true }
    });
    const variant = createReceipt({
      ...baseInput,
      id: "receipt_scope_field",
      input: { same: true },
      ...overrides
    });

    expect(variant.inputHash).toBe(baseline.inputHash);
    expect(variant.requestHash).not.toBe(baseline.requestHash);
  });

  it("keeps the default requestHash stable across status transitions for the same reserved request", () => {
    const planned = createReceipt({
      ...baseInput,
      id: "receipt_status_transition",
      status: "planned",
      input: { same: true }
    });
    const executed = createReceipt({
      ...baseInput,
      id: "receipt_status_transition",
      status: "executed",
      input: { same: true }
    });

    expect(executed.requestHash).toBe(planned.requestHash);
    expect(executed.receiptHash).not.toBe(planned.receiptHash);
  });

  it("does not retain the raw input payload on the receipt envelope", () => {
    const receipt = createReceipt({ ...baseInput, input: { secret: "do-not-persist" } });
    expect(receipt).not.toHaveProperty("input");
    expect(JSON.stringify(receipt)).not.toContain("do-not-persist");
  });

  it("inputHash is key-order independent for the input payload", () => {
    const left = createReceipt({ ...baseInput, input: { a: 1, b: 2 } });
    const right = createReceipt({ ...baseInput, input: { b: 2, a: 1 } });
    expect(left.inputHash).toBe(right.inputHash);
  });

  it("inputHash treats undefined optional input fields the same as missing fields", () => {
    const withUndefined = createReceipt({ ...baseInput, input: { a: 1, optional: undefined } });
    const missing = createReceipt({ ...baseInput, input: { a: 1 } });
    expect(withUndefined.inputHash).toBe(missing.inputHash);
  });

  it("emits startedAt as a valid ISO 8601 timestamp matching the frozen clock", () => {
    const receipt = createReceipt({ ...baseInput });
    expect(receipt.startedAt).toBe("2026-05-17T12:00:00.000Z");
    expect(Number.isNaN(Date.parse(receipt.startedAt))).toBe(false);
  });

  it("receiptHash equals sha256 of the receipt excluding receiptHash itself", () => {
    const receipt = createReceipt({ ...baseInput });
    expect(receipt.receiptHash).toBeDefined();
    expect(receipt.receiptHash).toMatch(SHA256_HEX_PATTERN);

    // Reconstruct what the source code hashes: receipt minus receiptHash.
    const { receiptHash, ...rest } = receipt as ToolCallReceipt & {
      receiptHash: string;
    };
    expect(receiptHash).toBe(sha256(rest));
  });

  it("produces distinct ids on repeated calls (UUID randomness)", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 25; i += 1) {
      ids.add(createReceipt({ ...baseInput }).id);
    }
    expect(ids.size).toBe(25);
  });

  it("produces distinct receiptHashes on repeated calls because the id differs", () => {
    const hashes = new Set<string | undefined>();
    for (let i = 0; i < 10; i += 1) {
      hashes.add(createReceipt({ ...baseInput }).receiptHash);
    }
    expect(hashes.size).toBe(10);
  });

  it("passes through optional approvalId, previousReceiptHash, outputHash, and metadata", () => {
    const receipt = createReceipt({
      ...baseInput,
      approvalId: "approval_xyz",
      previousReceiptHash: "prev_hash_value",
      outputHash: "out_hash_value",
      metadata: { note: "hello", count: 3 }
    });
    expect(receipt.approvalId).toBe("approval_xyz");
    expect(receipt.previousReceiptHash).toBe("prev_hash_value");
    expect(receipt.outputHash).toBe("out_hash_value");
    expect(receipt.metadata).toEqual({ note: "hello", count: 3 });
  });

  it("identical structural inputs (different ids) still produce different receiptHashes", () => {
    const a = createReceipt({ ...baseInput });
    const b = createReceipt({ ...baseInput });
    // Same time, same payload, same workspace; only the random id and thus receiptHash differ.
    expect(a.inputHash).toBe(b.inputHash);
    expect(a.id).not.toBe(b.id);
    expect(a.receiptHash).not.toBe(b.receiptHash);
  });

  it("preserves the riskLevel, status, toolName, and scope identifiers", () => {
    const receipt = createReceipt({ ...baseInput });
    expect(receipt.workspaceId).toBe(baseInput.workspaceId);
    expect(receipt.projectId).toBe(baseInput.projectId);
    expect(receipt.actorId).toBe(baseInput.actorId);
    expect(receipt.toolName).toBe(baseInput.toolName);
    expect(receipt.riskLevel).toBe(baseInput.riskLevel);
    expect(receipt.status).toBe(baseInput.status);
  });
});

describe("manual receipt metadata and trust helpers", () => {
  it("forces manual origin, producer, and untrusted execution even when caller metadata tries to spoof them", () => {
    expect(manualReceiptMetadata("cli-user", {
      origin: "automated",
      producer: "worker",
      trustedExecution: true,
      note: "operator attested result"
    })).toEqual({
      origin: MANUAL_RECEIPT_ORIGIN,
      producer: "cli-user",
      trustedExecution: false,
      note: "operator attested result"
    });
  });

  it.each([
    { name: "missing metadata", receipt: {}, expected: false },
    { name: "manual origin", receipt: { metadata: { origin: MANUAL_RECEIPT_ORIGIN } }, expected: true },
    { name: "non-manual origin", receipt: { metadata: { origin: "tool" } }, expected: false },
    { name: "manual-looking producer only", receipt: { metadata: { producer: "manual" } }, expected: false }
  ])("classifies manual receipts: $name", ({ receipt, expected }) => {
    expect(isManualReceipt(receipt)).toBe(expected);
  });

  it.each([
    { status: "executed" as const, metadata: undefined, expected: true },
    { status: "executed" as const, metadata: { origin: "tool" }, expected: true },
    { status: "planned" as const, metadata: { origin: "tool" }, expected: false },
    { status: "blocked" as const, metadata: { origin: "tool" }, expected: false },
    { status: "failed" as const, metadata: { origin: "tool" }, expected: false },
    { status: "executed" as const, metadata: manualReceiptMetadata("operator"), expected: false }
  ])("classifies trusted execution receipts by status and non-manual origin: $status", ({ status, metadata, expected }) => {
    expect(isTrustedExecutionReceipt({ status, metadata })).toBe(expected);
  });

  it("handles nullish and non-object inputs in receipt classification and timestamp helpers without throwing", async () => {
    const { canonicalReceiptTimestamps, isAdvisoryScorerReceipt } = await import("../src/receipt.js");
    expect(isManualReceipt(null)).toBe(false);
    expect(isManualReceipt(undefined)).toBe(false);
    expect(isTrustedExecutionReceipt(null)).toBe(false);
    expect(isTrustedExecutionReceipt(undefined)).toBe(false);
    expect(isAdvisoryScorerReceipt(null)).toBe(false);
    expect(isAdvisoryScorerReceipt(undefined)).toBe(false);
    expect(canonicalReceiptTimestamps(null as unknown as { startedAt: string })).toBeNull();
    expect(canonicalReceiptTimestamps(undefined as unknown as { startedAt: string })).toBeUndefined();
  });
});

// P1.A4: receipts gain recallable substance — bounded, secret-scrubbed digests of
// decision/args/result. The scrub test is mandatory: a digest must never carry a
// secret-shaped value or a secret-named key's content.
describe("buildReceiptSafeSummary", () => {
  const baseInput = {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    toolName: "hub_invoke_tool",
    riskLevel: "write" as const,
    status: "executed" as const,
    input: { example: true }
  };

  it("carries decision, argDigest, and resultDigest for a normal call", () => {
    const summary = buildReceiptSafeSummary({
      decision: "executed",
      args: { toolName: "github.push_branch", toolInput: { branch: "main", files: 3 } },
      result: { pushed: true, commit: "abc123" }
    });
    expect(summary?.decision).toBe("executed");
    expect(summary?.argDigest).toContain("github.push_branch");
    expect(summary?.argDigest).toContain("main");
    expect(summary?.resultDigest).toContain("abc123");
  });

  it("scrubs secret-shaped values and secret-named keys from both digests", () => {
    const fakeKey = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    const summary = buildReceiptSafeSummary({
      decision: "executed",
      args: { apiKey: fakeKey, query: "list repos", authorization: "Bearer FAKE_TEST_BEARER_xxxxxxxxxxxxxxxx" },
      result: { token: fakeKey, ok: true }
    });
    expect(summary?.argDigest).not.toContain(fakeKey);
    expect(summary?.argDigest).not.toContain("FAKE_TEST_BEARER");
    expect(summary?.resultDigest).not.toContain(fakeKey);
    // The non-secret substance survives.
    expect(summary?.argDigest).toContain("list repos");
  });

  it("scrubs Serai service keys from receipt metadata and caller-provided summaries", () => {
    const fakeServiceKey = "serai_sk_FAKE_TEST_KEY_AAAABBBBCCCCDDDDEEEE";
    const receipt = createReceipt({
      ...baseInput,
      metadata: {
        note: `rotate ${fakeServiceKey}`,
        nested: { serviceKey: fakeServiceKey, count: 1 }
      },
      safeSummary: {
        decision: `executed with ${fakeServiceKey}`,
        argDigest: `input ${fakeServiceKey}`
      }
    });

    expect(JSON.stringify(receipt)).not.toContain(fakeServiceKey);
    expect(receipt.metadata).toEqual({ note: "[redacted]", nested: { serviceKey: "[redacted]", count: 1 } });
    expect(receipt.safeSummary).toEqual({ decision: "[redacted]", argDigest: "[redacted]" });
  });

  it("scrubs camelCase and mixed-separator secret keys before diagnostics or receipt egress", () => {
    const opaqueAccessToken = "opaque-access-token-value-without-provider-prefix";
    const opaqueClientSecret = "opaque-client-secret-value-without-provider-prefix";
    const opaqueAwsSecret = "opaque-aws-secret-access-key-without-provider-prefix";
    const opaqueSigningSecret = "opaque-signing-secret-value-without-provider-prefix";
    const redacted = redactDiagnosticsValue({
      accessToken: opaqueAccessToken,
      clientSecret: opaqueClientSecret,
      awsSecretAccessKey: opaqueAwsSecret,
      signingSecret: opaqueSigningSecret,
      bodyTokens: 123,
      note: "keep me"
    });

    expect(redacted).toEqual({
      accessToken: "[redacted]",
      clientSecret: "[redacted]",
      awsSecretAccessKey: "[redacted]",
      signingSecret: "[redacted]",
      bodyTokens: 123,
      note: "keep me"
    });

    const summary = buildReceiptSafeSummary({
      decision: "executed",
      args: {
        clientSecret: opaqueClientSecret,
        bodyTokens: 123,
        query: "list repos"
      }
    });
    expect(summary?.argDigest).not.toContain(opaqueClientSecret);
    expect(summary?.argDigest).toContain("[redacted]");
    expect(summary?.argDigest).toContain("list repos");
    expect(summary?.argDigest).toContain("bodyTokens");
  });

  it("bounds digests to 240 chars with an ellipsis", () => {
    const summary = buildReceiptSafeSummary({
      args: { blob: "x".repeat(2000) }
    });
    expect(summary?.argDigest?.length).toBeLessThanOrEqual(241);
    expect(summary?.argDigest?.endsWith("…")).toBe(true);
  });

  it("returns undefined when nothing survives", () => {
    expect(buildReceiptSafeSummary({})).toBeUndefined();
    expect(buildReceiptSafeSummary({ args: {}, result: undefined })).toBeUndefined();
  });

  it("rides createReceipt into the receipt hash", () => {
    const withSummary = createReceipt({
      ...baseInput,
      safeSummary: buildReceiptSafeSummary({ decision: "executed", args: { a: 1 } })
    });
    const without = createReceipt({ ...baseInput });
    expect(withSummary.safeSummary?.decision).toBe("executed");
    // safeSummary participates in the receipt hash like any other field.
    const { receiptHash: _h1, id: _i1, requestHash: _r1, startedAt: _s1, ...restWith } = withSummary;
    const { receiptHash: _h2, id: _i2, requestHash: _r2, startedAt: _s2, ...restWithout } = without;
    expect(restWith).not.toEqual(restWithout);
  });
});

describe("coerceReceiptUsageReport", () => {
  it("passes through the canonical fields verbatim", () => {
    expect(
      coerceReceiptUsageReport({
        inputTokens: 1200,
        outputTokens: 340,
        cachedInputTokens: 800,
        costUsd: 0.0182,
        provider: "anthropic"
      })
    ).toEqual({
      inputTokens: 1200,
      outputTokens: 340,
      cachedInputTokens: 800,
      costUsd: 0.0182,
      provider: "anthropic"
    });
  });

  it("maps the tolerated aliases onto the canonical names", () => {
    expect(
      coerceReceiptUsageReport({ tokensIn: 100, tokensOut: 50, cachedTokens: 30, usd: 0.01 })
    ).toEqual({ inputTokens: 100, outputTokens: 50, cachedInputTokens: 30, costUsd: 0.01 });
  });

  it("prefers the canonical field over its alias when both are present", () => {
    const report = coerceReceiptUsageReport({ inputTokens: 9, tokensIn: 1, outputTokens: 8, tokensOut: 2 });
    expect(report).toEqual({ inputTokens: 9, outputTokens: 8 });
  });

  it("accepts zero as a real value", () => {
    expect(coerceReceiptUsageReport({ inputTokens: 0, costUsd: 0 })).toEqual({ inputTokens: 0, costUsd: 0 });
  });

  it.each([
    ["negative", { inputTokens: -5, outputTokens: 10 }, { outputTokens: 10 }],
    ["NaN", { inputTokens: Number.NaN, costUsd: 0.5 }, { costUsd: 0.5 }],
    ["Infinity", { costUsd: Number.POSITIVE_INFINITY, outputTokens: 3 }, { outputTokens: 3 }],
    ["string-number", { inputTokens: "1200", outputTokens: 4 }, { outputTokens: 4 }]
  ])("drops a non-finite/negative/non-number %s field, keeping the rest", (_label, raw, expected) => {
    expect(coerceReceiptUsageReport(raw)).toEqual(expected);
  });

  it("ignores unknown keys", () => {
    expect(coerceReceiptUsageReport({ inputTokens: 7, totallyUnknown: "x", nested: { a: 1 } })).toEqual({ inputTokens: 7 });
  });

  it("returns undefined when no numeric cost field survives", () => {
    expect(coerceReceiptUsageReport({ provider: "anthropic" })).toBeUndefined(); // bare provider is not a cost report
    expect(coerceReceiptUsageReport({ inputTokens: -1 })).toBeUndefined();
    expect(coerceReceiptUsageReport({})).toBeUndefined();
  });

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["a number", 42],
    ["a string", "200 tokens"],
    ["an array", [{ inputTokens: 1 }]]
  ])("returns undefined for a non-object input (%s)", (_label, value) => {
    expect(coerceReceiptUsageReport(value)).toBeUndefined();
  });

  it("never injects a bare provider without numbers, but keeps provider alongside real numbers", () => {
    expect(coerceReceiptUsageReport({ provider: "openai", outputTokens: 5 })).toEqual({ outputTokens: 5, provider: "openai" });
    expect(coerceReceiptUsageReport({ provider: "", inputTokens: 5 })).toEqual({ inputTokens: 5 }); // empty provider dropped
  });
});
