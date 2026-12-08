import { describe, expect, it } from "vitest";
import { rowsForActiveWorkspace } from "../../lib/shell-scope.js";

describe("shell workspace shadow gating", () => {
  const projects = [{ id: "proj_one" }, { id: "proj_two" }];

  it("keeps loaded project options visible while their workspace remains active", () => {
    expect(rowsForActiveWorkspace(projects, "ws_one", "ws_one")).toBe(projects);
  });

  it("hides stale project options immediately when the active workspace changes", () => {
    expect(rowsForActiveWorkspace(projects, "ws_one", "ws_two")).toEqual([]);
    expect(rowsForActiveWorkspace(projects, "ws_one", null)).toEqual([]);
  });

  it("allows the empty-workspace shell to retain its own empty-scope rows", () => {
    expect(rowsForActiveWorkspace(projects, null, null)).toBe(projects);
  });
});
