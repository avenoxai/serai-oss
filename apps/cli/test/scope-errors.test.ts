import { describe, expect, it } from "vitest";
import { dispatchScopeLookupProblem, isScopeNotFoundError, scopeLookupMismatch, staleScopeHint, withStaleScopeHint } from "../src/scope-errors.js";

// Dogfood F2: stale-binding failures must carry the remedy, not a bare UUID.
describe("scope-errors", () => {
  describe("isScopeNotFoundError", () => {
    it("extracts the disagreeing backend lookup field and id", () => {
      expect(scopeLookupMismatch(new Error("Project not found for SupabaseHubStore: project_123"))).toEqual({
        source: "scope-lookup", field: "project", observed: "project_123"
      });
      expect(scopeLookupMismatch(new Error("Workspace not found for SupabaseHubStore: workspace_123"))).toEqual({
        source: "scope-lookup", field: "workspace", observed: "workspace_123"
      });
      expect(scopeLookupMismatch(new Error("backend down"))).toBeUndefined();
    });
    it("reports a later store disagreement without telling the operator to rebind first", () => {
      const problem = dispatchScopeLookupProblem(new Error("Project not found for SupabaseHubStore: project_123"), true);
      expect(problem.code).toBe("stale_binding");
      expect(problem.message).toMatch(/Supabase store project lookup/);
      expect(problem.mismatch).toEqual({ source: "scope-lookup", field: "project", observed: "project_123" });
      expect(problem.hint).toMatch(/Pre-dispatch binding validation completed/);
      expect(problem.hint).toMatch(/backend hydration/);
      expect(problem.hint).not.toMatch(/Run ['"]hub connect/);
    });
    it("retains reconnect advice when the token path did not validate the binding", () => {
      const problem = dispatchScopeLookupProblem(new Error("Project not found for SupabaseHubStore: project_123"));
      expect(problem.message).not.toMatch(/after repository binding validation/);
      expect(problem.hint).toMatch(/hub connect/);
      expect(problem.hint).not.toMatch(/validation completed/);
    });
    it.each([
      ["Workspace not found for SupabaseHubStore: 5e1a0042-0000-4000-8000-000000000042", true],
      ["Project not found for SupabaseHubStore: 5e1a0000-0000-4000-8000-00000000b002", true],
      ["workspace resolve failed: fetch failed", false],
      ["Some other error mentioning Workspace not found for SupabaseHubStore: in the middle", false],
      ["", false]
    ])("classifies %j as %s", (message, expected) => {
      expect(isScopeNotFoundError(new Error(message))).toBe(expected);
    });

    it("handles non-Error throwables", () => {
      expect(isScopeNotFoundError("Workspace not found for SupabaseHubStore: x")).toBe(true);
      expect(isScopeNotFoundError(42)).toBe(false);
      expect(isScopeNotFoundError(undefined)).toBe(false);
    });
  });

  describe("withStaleScopeHint", () => {
    it("appends the remedy and the binding path to a scope-not-found error", () => {
      const shaped = withStaleScopeHint(
        new Error("Workspace not found for SupabaseHubStore: 60e4e5b3"),
        "/repo/.serai/config.json"
      );
      expect(shaped.message).toContain("Workspace not found for SupabaseHubStore: 60e4e5b3");
      expect(shaped.message).toContain("/repo/.serai/config.json");
      expect(shaped.message).toContain('hub connect');
      expect(shaped.message).toContain('hub init');
    });

    it("falls back to a generic binding mention when no path is known", () => {
      const shaped = withStaleScopeHint(new Error("Project not found for SupabaseHubStore: p1"));
      expect(shaped.message).toContain(".serai/config.json");
      expect(shaped.message).toContain("hub connect");
    });

    it("passes through non-matching errors unchanged", () => {
      const original = new Error("network down");
      expect(withStaleScopeHint(original, "/x")).toBe(original);
    });

    it("wraps non-Error throwables into an Error without inventing a hint", () => {
      const shaped = withStaleScopeHint("boom");
      expect(shaped).toBeInstanceOf(Error);
      expect(shaped.message).toBe("boom");
    });
  });

  describe("staleScopeHint", () => {
    it("names the provisional-workspace cause so the post-claim failure mode is searchable", () => {
      expect(staleScopeHint()).toMatch(/provisional enrollment workspace/);
      expect(staleScopeHint()).toMatch(/re-homed on claim/);
    });
  });
});
