import { describe, expect, it } from "vitest";

import {
  buildDoctorIdentityReport,
  deriveDoctorRestartReport
} from "../src/doctor-probe.js";

const processBeforeSource = {
  pid: 25033,
  startedAt: "2026-08-27T20:00:00.000Z",
  predatesSource: true
};

describe("doctor restart reason taxonomy", () => {
  it.each([
    ["harness artifacts", { harnessArtifactsRewritten: true }, "harness-artifacts-rewritten"],
    ["MCP dist", { mcpDistStale: true }, "mcp-dist-stale"],
    ["running MCP", { mcpProcesses: [processBeforeSource] }, "mcp-process-predates-source"],
    ["hook bundle", { hookBundleStale: true }, "hook-bundle-stale"]
  ])("names %s independently", (_label, input, reason) => {
    const report = deriveDoctorRestartReport({
      harnessArtifactsRewritten: false,
      mcpDistStale: false,
      mcpProcesses: [],
      hookBundleStale: false,
      ...input
    });
    expect(report.restartRequired).toBe(true);
    expect(report.restartReasons).toEqual([reason]);
    expect(report.restartFixes).toEqual([
      expect.objectContaining({ reason, fix: expect.any(String) })
    ]);
    expect(report.restartFixes[0]!.fix.length).toBeGreaterThan(10);
  });

  it("derives the boolean from the deterministic combined reason list", () => {
    const report = deriveDoctorRestartReport({
      harnessArtifactsRewritten: true,
      mcpDistStale: true,
      mcpProcesses: [processBeforeSource, { ...processBeforeSource, pid: 25034, predatesSource: false }],
      hookBundleStale: true,
      srcNewestAt: "2026-08-27T20:15:24.000Z"
    });
    expect(report.restartReasons).toEqual([
      "harness-artifacts-rewritten",
      "mcp-dist-stale",
      "mcp-process-predates-source",
      "hook-bundle-stale"
    ]);
    expect(report.restartRequired).toBe(report.restartReasons.length > 0);
    expect(report.restartFixes.find((item) => item.reason === "mcp-process-predates-source")?.fix)
      .toMatch(/pid 25033.*predates/i);
  });

  it("needs no restart when no named reason is present", () => {
    expect(deriveDoctorRestartReport({
      harnessArtifactsRewritten: false,
      mcpDistStale: false,
      mcpProcesses: [{ ...processBeforeSource, predatesSource: false }],
      hookBundleStale: false
    })).toEqual({ restartRequired: false, restartReasons: [], restartFixes: [] });
  });
});

describe("doctor enrollment divergence", () => {
  const config = (agentId: string, surface: string, createdAt: string) => ({
    token: "test-token",
    agentId,
    enrollmentId: `enrollment-${surface}`,
    surface,
    hubUrl: "https://example.invalid",
    createdAt
  });

  it("reports divergence across two on-disk identities and selects this invocation's file", () => {
    const report = buildDoctorIdentityReport([
      { surface: "codex", path: "/fixture/agent.codex.json", config: config("agent-new", "codex", "2026-08-27T00:00:00.000Z") },
      { path: "/fixture/agent.json", config: config("agent-old", "codex", "2026-08-20T00:00:00.000Z") }
    ], "codex", false);
    expect(report.divergent).toBe(true);
    expect(report.selectedFile).toBe("/fixture/agent.codex.json");
    expect(report.files.map((file) => file.agentId)).toEqual(["agent-new", "agent-old"]);
  });

  it("does not report divergence when all files name one identity", () => {
    const report = buildDoctorIdentityReport([
      { surface: "codex", path: "/fixture/agent.codex.json", config: config("same", "codex", "2026-08-27T00:00:00.000Z") },
      { path: "/fixture/agent.json", config: config("same", "codex", "2026-08-20T00:00:00.000Z") }
    ], "codex", false);
    expect(report.divergent).toBe(false);
  });
});
