import { describe, expect, it } from "vitest";
import {
  HUB_ERROR_CATEGORIES,
  HUB_ERROR_CODES,
  HUB_ERROR_MESSAGE_MAX_LENGTH,
  HUB_ERROR_RECOVERY_MAX_LENGTH,
  HUB_ERROR_TAXONOMY,
  buildHubErrorEnvelope,
  isHubErrorEnvelope,
  type HubErrorCategory,
  type HubErrorCode
} from "../src/error-envelope.js";

describe("HUB_ERROR_TAXONOMY", () => {
  it("covers the 62 categorized families plus the structurally distinct resume family", () => {
    expect(HUB_ERROR_CODES).toHaveLength(63);
    const counts = Object.fromEntries(
      HUB_ERROR_CATEGORIES.map((category) => [category, 0])
    ) as Record<HubErrorCategory, number>;
    for (const code of HUB_ERROR_CODES) {
      if (code !== "RESUME_FAILURE") counts[HUB_ERROR_TAXONOMY[code].category] += 1;
    }
    expect(counts).toEqual({
      identity: 8,
      scope: 9,
      policy: 7,
      validation: 9,
      availability: 11,
      stale_catalog: 9,
      connector: 5,
      internal: 4
    });
    expect(HUB_ERROR_TAXONOMY.RESUME_FAILURE.category).toBe("internal");
  });

  it.each(HUB_ERROR_CODES)("defines complete, internally consistent defaults for %s", (code) => {
    const entry = HUB_ERROR_TAXONOMY[code];
    expect(HUB_ERROR_CATEGORIES).toContain(entry.category);
    expect(entry.recovery.trim().length).toBeGreaterThan(0);
    expect(typeof entry.retryable).toBe("boolean");
    expect(typeof entry.restartRequired).toBe("boolean");
    expect(typeof entry.doNotRetrySameRoute).toBe("boolean");
    if (entry.restartRequired) expect(entry.retryable).toBe(false);
    if (entry.retryable) expect(entry.doNotRetrySameRoute).toBe(false);
  });
});

describe("buildHubErrorEnvelope", () => {
  it("requires explicit schema refresh without requesting restart or blind retry", () => {
    expect(buildHubErrorEnvelope({ code: "TOOL_SCHEMA_STALE", message: "The tool contract changed." })).toMatchObject({
      category: "stale_catalog", retryable: false, restartRequired: false, doNotRetrySameRoute: false
    });
  });
  it("uses taxonomy defaults and omits absent correlation fields", () => {
    const envelope = buildHubErrorEnvelope({
      code: "TOOL_NOT_LOADED",
      message: "Tool hub_list_documents is not loaded."
    });
    expect(envelope).toEqual({
      ok: false,
      code: "TOOL_NOT_LOADED",
      category: "stale_catalog",
      message: "Tool hub_list_documents is not loaded.",
      retryable: false,
      restartRequired: false,
      recovery: "Call `hub_load_tools` with the named domain, then retry.",
      doNotRetrySameRoute: false
    });
    expect(envelope).not.toHaveProperty("diagnosticRef");
    expect(envelope).not.toHaveProperty("receiptId");
  });

  it("keeps REQUEST_CANCELLED canonical instead of coercing it to INTERNAL_ERROR", () => {
    const envelope = buildHubErrorEnvelope({
      code: "REQUEST_CANCELLED",
      message: "The caller aborted hub_list_tools before completion."
    });
    expect(envelope).toEqual({
      ok: false,
      code: "REQUEST_CANCELLED",
      category: "availability",
      message: "The caller aborted hub_list_tools before completion.",
      retryable: true,
      restartRequired: false,
      recovery: "The caller cancelled this request; re-issue it if the result is still needed.",
      doNotRetrySameRoute: false
    });
    expect(isHubErrorEnvelope(envelope)).toBe(true);
  });

  it("honors an instance retry verdict without violating retry invariants", () => {
    const exhausted = buildHubErrorEnvelope({
      code: "STORE_TEMPORARILY_UNAVAILABLE",
      message: "The store retry budget is exhausted.",
      retryable: false
    });
    expect(exhausted.retryable).toBe(false);

    const normalized = buildHubErrorEnvelope({
      code: "INTERNAL_ERROR",
      message: "The hub request failed.",
      retryable: true,
      restartRequired: true,
      doNotRetrySameRoute: true
    });
    expect(normalized).toMatchObject({
      retryable: false,
      restartRequired: true,
      doNotRetrySameRoute: true
    });
  });

  it("redacts secrets and absolute paths in every model-visible string", () => {
    const token = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxx"].join("-");
    const databaseUri = ["postgresql", "://worker:db-secret@db.internal/serai"].join("");
    const privateKeyHeader = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
    const absolutePath = ["", "Users", "internal", "provider.ts:42:7"].join("/");
    const envelope = buildHubErrorEnvelope({
      code: "CONNECTOR_CALL_FAILED",
      message: `provider echoed ${token}, ${databaseUri}, ${privateKeyHeader}, ${absolutePath}`,
      recovery: `inspect ${absolutePath} with authorization=${token}`,
      diagnosticRef: token,
      receiptId: databaseUri
    });
    const serialized = JSON.stringify(envelope);
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain("db-secret");
    expect(serialized).not.toContain(privateKeyHeader);
    expect(serialized).not.toContain(absolutePath);
    expect(serialized).toMatch(/\[(?:redacted|REDACTED:[^\]]+)\]/i);
    expect(serialized).toContain("[redacted-path]");
    expect(envelope).not.toHaveProperty("diagnosticRef");
    expect(envelope).not.toHaveProperty("receiptId");
  });

  it.each([
    ["POSIX filesystem root", "/"],
    ["single-segment Linux config root", "/etc"],
    ["single-segment Linux service root", "/srv"],
    ["single-segment macOS private root", "/private"],
    ["single-segment macOS volume root", "/Volumes"],
    ["single-segment arbitrary root", "/a"],
    ["arbitrary POSIX", "/etc/serai/provider.json"],
    ["local file URI", "file:///etc/serai/provider.json"],
    ["compact local file URI", "file:/etc/serai/provider.json"],
    ["colon-prefixed POSIX path", "path:/etc/serai/provider.json"],
    ["label-prefixed POSIX path", "location:/private/var/serai/provider.json"],
    ["Linux service root", "/srv/serai/runtime/provider.json"],
    ["macOS private root", "/private/var/folders/xy/serai.json"],
    ["macOS volume root", "/Volumes/Internal/Serai/provider.json"],
    ["quoted macOS volume with spaces", '"/Volumes/Serai Disk/provider.json"'],
    ["Windows drive with backslashes", String.raw`C:\Serai\runtime\provider.json`],
    ["Windows drive with slashes", "D:/Serai/runtime/provider.json"],
    ["Windows UNC", String.raw`\\fileserver\private-share\Serai\provider.json`]
  ] as const)("redacts %s paths from every model-visible field", (_label, absolutePath) => {
    const envelope = buildHubErrorEnvelope({
      code: "CONNECTOR_CALL_FAILED",
      message: `Provider failed while reading ${absolutePath}`,
      recovery: `Inspect ${absolutePath} before retrying`,
      diagnosticRef: absolutePath,
      receiptId: absolutePath
    });

    expect(envelope.message).toContain("[redacted-path]");
    expect(envelope.recovery).toContain("[redacted-path]");
    expect(envelope.message).not.toContain(absolutePath);
    expect(envelope.recovery).not.toContain(absolutePath);
    expect(envelope.message).not.toMatch(/[\\/]/);
    expect(envelope.recovery).not.toMatch(/[\\/]/);
    expect(envelope).not.toHaveProperty("diagnosticRef");
    expect(envelope).not.toHaveProperty("receiptId");
  });

  it("does not mistake an HTTPS URL for an absolute host path", () => {
    const url = "https://docs.example.test/serai/errors/provider";
    const envelope = buildHubErrorEnvelope({
      code: "CONNECTOR_CALL_FAILED",
      message: `Read ${url} for the public error contract.`
    });

    expect(envelope.message).toContain(url);
    expect(envelope.message).not.toContain("[redacted-path]");
  });

  it("bounds message and recovery lengths", () => {
    const envelope = buildHubErrorEnvelope({
      code: "INVALID_TOOL_INPUT",
      message: `Invalid input ${"x".repeat(500)}`,
      recovery: `Correct the request ${"y".repeat(500)}.`
    });
    expect(envelope.message.length).toBeLessThanOrEqual(HUB_ERROR_MESSAGE_MAX_LENGTH);
    expect(envelope.recovery.length).toBeLessThanOrEqual(HUB_ERROR_RECOVERY_MAX_LENGTH);
    expect(envelope.message.endsWith("...")).toBe(true);
    expect(envelope.recovery.endsWith("...")).toBe(true);
  });

  it("fails closed to INTERNAL_ERROR for an unknown runtime code", () => {
    const envelope = buildHubErrorEnvelope({
      code: "FREE_TEXT_CODE" as HubErrorCode,
      message: "provider leaked an internal implementation detail"
    });
    expect(envelope).toMatchObject({
      code: "INTERNAL_ERROR",
      category: "internal",
      message: "The hub request failed inside the server."
    });
  });
});

describe("isHubErrorEnvelope", () => {
  const valid = buildHubErrorEnvelope({
    code: "INTERNAL_ERROR",
    message: "MCP tool failed inside the hub.",
    diagnosticRef: "00000000-0000-4000-8000-000000000001"
  });

  it("accepts a built envelope", () => {
    expect(isHubErrorEnvelope(valid)).toBe(true);
  });

  it.each([
    null,
    [],
    { ...valid, ok: true },
    { ...valid, code: "UNKNOWN_CODE" },
    { ...valid, category: "validation" },
    { ...valid, retryable: true, doNotRetrySameRoute: true }
  ])("rejects malformed envelope %#", (candidate) => {
    expect(isHubErrorEnvelope(candidate)).toBe(false);
  });
});
