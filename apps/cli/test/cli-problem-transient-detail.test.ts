import { describe, expect, it } from "vitest";
import {
  backendUnavailableProblem,
  bindingProblemFromCause,
  normalizeCliProblem,
  renderCliProblem
} from "../src/cli-problem.js";

// Regression 2026-07-25. `hub fleet launch` failed three times, 25s apart, with
//   {"code":"backend_unavailable","retryable":true,"hint":"Retry; run 'hub doctor' if it persists."}
// The failure was deterministic: the `receipts` facet could not read tool_call_receipts
// (71,945 rows) inside the 1500ms SERAI_SUPABASE_TIMEOUT_MS default. The transient branch
// overwrote the specific cause with the generic headline, so the only way to see WHICH facet and
// WHICH table had failed was to re-run under SERAI_DEBUG=1 and read stderr. The headline is still
// right for a human; the envelope now also carries what an agent needs to route around it.
const HYDRATE_CAUSE =
  "store hydrate failed for facet receipts table tool_call_receipts: tool_call_receipts select failed: AbortError: This operation was aborted";
const FAKE_SECRET = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";

describe("normalizeCliProblem preserves the cause of a transient failure", () => {

  it("preserves a local configuration error whose filesystem path contains timeout", () => {
    const message = "missing corpus directory /tmp/refresh-timeout-wt/x";
    const cause = new Error(message);
    const problem = normalizeCliProblem({ code: "command_error", message, retryable: false }, cause);

    expect(problem.code).toBe("command_error");
    expect(problem.message).toBe(message);
    expect(problem.retryable).toBe(false);
    expect(problem.detail).toBeUndefined();
    expect(bindingProblemFromCause(cause).retryable).toBe(false);
  });

  it("keeps original paths in the diagnostic detail for a real statement timeout", () => {
    const message = "statement timeout reading /tmp/refresh-timeout-wt/x";
    const problem = normalizeCliProblem({ code: "command_error", message, retryable: false }, new Error(message));

    expect(problem.code).toBe("backend_unavailable");
    expect(problem.retryable).toBe(true);
    expect(problem.detail).toBe(message);
  });

  it("carries the specific cause alongside the generic headline", () => {
    const problem = normalizeCliProblem(
      { code: "store_hydration_failed", message: HYDRATE_CAUSE, retryable: true },
      new Error(HYDRATE_CAUSE)
    );

    expect(problem.retryable).toBe(true);
    expect(problem.message).toBe("The hub backend is temporarily unavailable.");
    expect(problem.detail).toBe(HYDRATE_CAUSE);
  });

  it("names the failing facet and table so the diet can be found without a debug re-run", () => {
    const problem = normalizeCliProblem(
      { code: "store_hydration_failed", message: "boom", retryable: true },
      new Error(HYDRATE_CAUSE)
    );

    expect(problem.facet).toBe("receipts");
    expect(problem.table).toBe("tool_call_receipts");
  });

  it("omits facet/table when the cause is not a hydrate failure", () => {
    const problem = normalizeCliProblem(
      { code: "x", message: "y", retryable: true },
      new Error("TimeoutError: The operation was aborted due to timeout")
    );

    expect(problem.detail).toBe("TimeoutError: The operation was aborted due to timeout");
    expect(problem.facet).toBeUndefined();
    expect(problem.table).toBeUndefined();
  });

  it("adds no detail when the cause is already the generic headline", () => {
    const generic = "The hub backend is temporarily unavailable.";
    const problem = normalizeCliProblem({ code: "x", message: generic, retryable: true }, new Error(generic));

    expect(problem.detail).toBeUndefined();
  });

  it("truncates a runaway cause so it cannot flood an agent's context", () => {
    // Must carry a transient marker (AbortError) or the classifier routes it to the
    // non-retryable branch, which deliberately carries no detail.
    const huge = `store hydrate failed for facet receipts table tool_call_receipts: AbortError ${"x".repeat(5000)}`;
    const problem = normalizeCliProblem({ code: "x", message: "y", retryable: true }, new Error(huge));

    expect(String(problem.detail).length).toBeLessThanOrEqual(401);
    expect(String(problem.detail).endsWith("…")).toBe(true);
    // Truncation must not cost the structured fields — they are parsed from the head.
    expect(problem.facet).toBe("receipts");
    expect(problem.table).toBe("tool_call_receipts");
  });

  it("reads a plain string cause as well as an Error", () => {
    const problem = normalizeCliProblem({ code: "x", message: "y", retryable: true }, HYDRATE_CAUSE);
    expect(problem.detail).toBe(HYDRATE_CAUSE);
    expect(problem.table).toBe("tool_call_receipts");
  });

  it("falls back to the problem's own message when the cause carries none", () => {
    const problem = normalizeCliProblem(
      { code: "store_hydration_failed", message: HYDRATE_CAUSE, retryable: true },
      { code: "store_hydration_failed" }
    );
    expect(problem.detail).toBe(HYDRATE_CAUSE);
  });

  it("leaves the non-retryable path untouched — no detail, no retry prose", () => {
    const problem = normalizeCliProblem(
      { code: "unknown_workspace", message: "Workspace not found. Retry shortly.", retryable: false },
      new Error("Workspace not found")
    );

    expect(problem.retryable).toBe(false);
    expect(problem.detail).toBeUndefined();
    expect(problem.message).not.toMatch(/retry/i);
  });

  // A second-eye review caught that the first version of this fix only ever ran through
  // normalizeCliProblem directly. The REAL hydration catch sites (apps/cli/src/index.ts, the
  // warm-up hydrate and the dispatch catch) build their envelope through
  // backendUnavailableProblem, which took only a diagnostic code and therefore had no cause to
  // preserve — so the envelope that actually shipped to agents stayed generic. These pin the
  // seam those call sites use.
  describe("backendUnavailableProblem — the seam the real catch sites call", () => {
    it("preserves the caught error's cause, not just its diagnostic code", () => {
      const problem = backendUnavailableProblem("store_hydration_failed", new Error(HYDRATE_CAUSE));

      expect(problem.retryable).toBe(true);
      expect(problem.diagnosticRef).toBe("store_hydration_failed");
      expect(problem.detail).toBe(HYDRATE_CAUSE);
      expect(problem.facet).toBe("receipts");
      expect(problem.table).toBe("tool_call_receipts");
    });

    it("still works with no cause at all, for call sites that genuinely have none", () => {
      const problem = backendUnavailableProblem("store_hydration_failed");

      expect(problem.code).toBe("backend_unavailable");
      expect(problem.diagnosticRef).toBe("store_hydration_failed");
      expect(problem.detail).toBeUndefined();
    });

    it("bindingProblemFromCause carries the cause through on the transient path", () => {
      const problem = bindingProblemFromCause(
        Object.assign(new Error(HYDRATE_CAUSE), { code: "store_hydration_failed" })
      );

      expect(problem.retryable).toBe(true);
      expect(problem.detail).toBe(HYDRATE_CAUSE);
      expect(problem.table).toBe("tool_call_receipts");
    });

    it("redacts a secret-bearing cause while retaining its actionable hydration fields", () => {
      const cause = `${HYDRATE_CAUSE}; authorization failed for ${FAKE_SECRET}`;
      const problem = backendUnavailableProblem("store_hydration_failed", new Error(cause));

      expect(problem.detail).toContain("[REDACTED:openai-key]");
      expect(problem.detail).not.toContain(FAKE_SECRET);
      expect(problem).toMatchObject({ facet: "receipts", table: "tool_call_receipts" });
    });

    it("redacts the same cause when it enters through bindingProblemFromCause", () => {
      const problem = bindingProblemFromCause(
        Object.assign(new Error(`${HYDRATE_CAUSE}; token=${FAKE_SECRET}`), {
          code: "store_hydration_failed"
        })
      );

      expect(problem.detail).toContain("[REDACTED:high-entropy]");
      expect(problem.detail).not.toContain(FAKE_SECRET);
      expect(problem).toMatchObject({ facet: "receipts", table: "tool_call_receipts" });
    });

    it("never serializes the raw secret in the JSON problem envelope", () => {
      const output: string[] = [];
      const problem = {
        code: "backend_unavailable",
        message: "The hub backend is temporarily unavailable.",
        hint: "Retry; run 'hub doctor' if it persists.",
        retryable: true,
        detail: `${HYDRATE_CAUSE}; bearer ${FAKE_SECRET}`,
        facet: "receipts",
        table: "tool_call_receipts"
      };

      renderCliProblem(problem, {
        json: true,
        write: (value) => output.push(value),
        setExitCode: () => undefined
      });

      expect(output).toHaveLength(1);
      expect(output[0]).not.toContain(FAKE_SECRET);
      expect(output[0]).toContain("[REDACTED:openai-key]");
      expect(JSON.parse(output[0] ?? "{}").error).toMatchObject({
        facet: "receipts",
        table: "tool_call_receipts"
      });
    });

    it("redacts nested secret-bearing extras before returning the transient envelope", () => {
      const problem = normalizeCliProblem(
        {
          code: "backend_unavailable",
          message: "The hub backend is temporarily unavailable.",
          retryable: true,
          context: {
            authorization: `Bearer ${FAKE_SECRET}`,
            nested: { token: FAKE_SECRET }
          }
        },
        new Error(HYDRATE_CAUSE)
      );

      expect(JSON.stringify(problem)).not.toContain(FAKE_SECRET);
      expect(problem.context).toEqual({
        authorization: "[redacted]",
        nested: { token: "[redacted]" }
      });
      expect(problem).toMatchObject({ facet: "receipts", table: "tool_call_receipts" });
    });
  });

  it("keeps diagnosticRef, which is what the old envelope leaned on entirely", () => {
    const problem = normalizeCliProblem(
      { code: "x", message: "y", retryable: true },
      Object.assign(new Error(HYDRATE_CAUSE), { code: "store_hydration_failed" })
    );

    expect(problem.diagnosticRef).toBe("store_hydration_failed");
    expect(problem.facet).toBe("receipts");
  });
});
