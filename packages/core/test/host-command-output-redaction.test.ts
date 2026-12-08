import { describe, expect, it } from "vitest";

import {
  redactDiagnosticsValue,
  redactHostCommandOutputValue
} from "../src/diagnostics-redaction.js";

/**
 * The governed host-command transport must hand its caller the WHOLE validated result while
 * keeping every secret guarantee. Before this seam existed the diagnostics length cap truncated
 * host-command stdout at 800 characters, which silently turned every non-empty
 * `db-cost-snapshot-v1` page (~25 KB) into `invalid_db_cost_result` — an approved, correctly
 * resolved, exitCode-0 read that returned nothing.
 */
describe("redactHostCommandOutputValue", () => {
  /** One realistic Q10_RELATIONS_P25 page: far past the 800-char diagnostics cap. */
  const page = JSON.stringify(
    Array.from({ length: 25 }, (_, index) => ({
      relation_name: `table_${index}`,
      total_bytes: 1_048_576 + index,
      heap_bytes: 524_288,
      index_bytes: 262_144,
      n_live_tup: 4_096,
      captured_at: "2026-08-25T00:00:00.000Z"
    }))
  );

  it("preserves a large clean payload whole where the diagnostics redactor truncates it", () => {
    expect(page.length).toBeGreaterThan(800);

    const preserved = redactHostCommandOutputValue(page);
    expect(preserved).toBe(page);
    expect(preserved).not.toContain("[truncated]");
    // The value must survive a round-trip, which is exactly what the transport validator needs.
    expect(JSON.parse(preserved as string)).toHaveLength(25);

    // Contrast: the general diagnostics redactor still caps, and that cap is what broke the path.
    const capped = redactDiagnosticsValue(page) as string;
    expect(capped).toContain("...[truncated]");
    expect(capped.length).toBeLessThan(page.length);
  });

  it.each([
    ["openai-style key", "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"],
    ["github pat", "github_pat_FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxx"],
    ["bearer header", "Authorization: Bearer FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxx"],
    ["private key header", "-----BEGIN RSA PRIVATE KEY-----"],
    ["vault reference", "vault://serai/prod/service-role"]
  ])("still collapses a payload carrying a %s, however long", (_label, secret) => {
    const poisoned = `${page.slice(0, 4_000)} ${secret} ${page.slice(4_000)}`;
    expect(poisoned.length).toBeGreaterThan(800);

    const redacted = redactHostCommandOutputValue(poisoned) as string;
    // THE invariant: the secret does not survive, at any length. How it dies is an
    // implementation detail — a key/value or URI match is excised in place (keeping the
    // surrounding prose), anything still secret-shaped collapses the whole string. Both are
    // acceptable; leaking the literal is not.
    expect(redacted).not.toContain(secret);
    expect(redacted === "[redacted]" || redacted.includes("[REDACTED")).toBe(true);
  });

  it("redacts a secret-named key even when the value itself looks innocuous", () => {
    expect(redactHostCommandOutputValue("plain-value", "authorization")).toBe("[redacted]");
    expect(redactHostCommandOutputValue("plain-value", "relation_name")).toBe("plain-value");
  });

  it("delegates every non-string shape to the diagnostics redactor unchanged", () => {
    expect(redactHostCommandOutputValue(42)).toBe(42);
    expect(redactHostCommandOutputValue(true)).toBe(true);
    expect(redactHostCommandOutputValue(null)).toBeNull();
    expect(redactHostCommandOutputValue(undefined)).toBeUndefined();
    expect(redactHostCommandOutputValue({ relation_name: "hook_events", total_bytes: 10 }))
      .toEqual({ relation_name: "hook_events", total_bytes: 10 });
  });

  it("caps a long string nested inside an object, because only the top-level output is preserved", () => {
    // Nested strings go through the ordinary diagnostics path: the exemption is deliberately
    // narrow, covering the transport's own stdout/stderr/error strings and nothing else.
    const nested = redactHostCommandOutputValue({ stdout: page }) as Record<string, unknown>;
    expect(nested.stdout).toContain("...[truncated]");
  });
});
