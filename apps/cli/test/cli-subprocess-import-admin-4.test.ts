import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { printHuman } from "../src/dispatch/print-human.js";
import { MULTI_COMMAND_TEST_TIMEOUT_MS, runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("owner-elevation ('sudo mode') commands", () => {
  const HUB_TOKEN_SECRET = "cli-owner-elevation-test-secret";

  it("rejects malformed tuning proposal values with a parseable error", async () => {
    const result = await runHub([
      "tuning", "propose", "--json",
      "--workspace", "ws_demo",
      "--project", "proj_serai",
      "--actor", "agent_codex",
      "--surface", "codex",
      "--values", "[]"
    ]);

    expect(result.code).not.toBe(0);
    expect((parseJson(result.stdout) as { error: { message: string } }).error.message).toMatch(/--values must be a JSON object/);
  });
});
describe("roi command", () => {
  it("emits a receipt-native governance ROI rollup for the resolved scope", async () => {
    const result = await runHub(["roi", "--json", "--workspace", "ws_demo", "--project", "proj_serai"]);
    expect(result.code).toBe(0);
    const roi = parseJson(result.stdout) as {
      command: string;
      receiptCount: number;
      byStatus: Record<string, number>;
      byRisk: Record<string, number>;
      latencyMs: { measuredCount: number };
      reportedCost: { receiptsWithUsage: number; usd: number };
      chainContiguousByScope: boolean;
      gaps: string[];
    };
    expect(roi.command).toBe("roi");
    expect(roi.receiptCount).toBeGreaterThanOrEqual(0);
    // The four status + four risk buckets are always present (no silent shape drift).
    expect(Object.keys(roi.byStatus).sort()).toEqual(["blocked", "executed", "failed", "planned"]);
    expect(Object.keys(roi.byRisk).sort()).toEqual(["destructive", "external", "read", "write"]);
    expect(typeof roi.chainContiguousByScope).toBe("boolean");
    expect(roi.latencyMs.measuredCount).toBeGreaterThanOrEqual(0);
    // Honesty contract: not-yet-emitted dimensions are surfaced, not faked; demo
    // receipts carry no metadata.usage so reported cost is exactly 0.
    expect(roi.gaps.length).toBeGreaterThanOrEqual(3);
    expect(roi.reportedCost.usd).toBe(0);
  });
});
describe("skills-adoption command", () => {
  it("emits the adoption readout with honest statuses for the resolved scope", async () => {
    const result = await runHub(["skills-adoption", "--json", "--workspace", "ws_demo", "--project", "proj_serai"]);
    expect(result.code).toBe(0);
    const readout = parseJson(result.stdout) as {
      command: string;
      version: string;
      windowDays: number;
      source: string;
      funnel: {
        status: string;
        total: { offered: number; acceptanceRate: number | null };
        sessionlessOffers: { ledger: number; hookFallback: number };
      };
      lifecycleCoverage: {
        status: string;
        loadedToAppliedRate: number | null;
        appliedToRatedRate: number | null;
        sessionless: { loadEvents: number; loadSource: string };
      };
      outcomeCoverage: { status: string; discardedRawOutcomeEvents: number; discardedLedgerOutcomeEvents: number };
      closeoutCompliance: {
        status: string;
        sessionlessEligible: number;
        sessionlessNoSkillCloseouts: number;
        attribution: { outcome: string; noSkill: string };
      };
      forgeActivity: { status: string; basis: string };
      windowCoverage: { source: string; hookEvents: { cap: number } };
      missingSignals: Array<{ section: string }>;
    };
    expect(readout.command).toBe("skills-adoption");
    expect(readout.version).toBe("skill-adoption-v1");
    expect(readout.windowDays).toBe(14);
    expect(readout.source).toBe("store-snapshot");
    expect(readout.funnel.status).toMatch(/scored|insufficient-data/);
    expect(readout.lifecycleCoverage.status).toMatch(/scored|insufficient-data/);
    // Honesty contract: a section without evidence reports null rates, never fabricated zeros.
    if (readout.funnel.status === "insufficient-data") {
      expect(readout.funnel.total.acceptanceRate).toBeNull();
    }
    expect(readout.closeoutCompliance.attribution).toEqual({ outcome: "session-exact", noSkill: "session-exact" });
    // Sessionless evidence is quarantined out of every conversion denominator, but never deleted:
    // each excluded family is reported with its own counter at the JSON boundary.
    expect(Object.keys(readout.funnel.sessionlessOffers).sort()).toEqual(["hookFallback", "ledger"]);
    expect(readout.closeoutCompliance.sessionlessEligible).toBeGreaterThanOrEqual(0);
    expect(readout.closeoutCompliance.sessionlessNoSkillCloseouts).toBeGreaterThanOrEqual(0);
    expect(["ledger", "hook-fallback"]).toContain(readout.lifecycleCoverage.sessionless.loadSource);
    // The rating families are unioned, not eclipsed — the dedupe reports what it collapsed.
    expect(readout.outcomeCoverage.discardedRawOutcomeEvents).toBeGreaterThanOrEqual(0);
    expect(readout.outcomeCoverage.discardedLedgerOutcomeEvents).toBeGreaterThanOrEqual(0);
    expect(readout.forgeActivity.basis).toBe("candidate-evidence");
    expect(readout.windowCoverage.hookEvents.cap).toBe(2000);
    expect(Array.isArray(readout.missingSignals)).toBe(true);
  });

  it("honors --days and --topN", async () => {
    const result = await runHub(["skills-adoption", "--json", "--days", "7", "--topN", "3", "--workspace", "ws_demo", "--project", "proj_serai"]);
    expect(result.code).toBe(0);
    const readout = parseJson(result.stdout) as { windowDays: number; leaderboards: { bestHelped: unknown[] } };
    expect(readout.windowDays).toBe(7);
    expect(readout.leaderboards.bestHelped.length).toBeLessThanOrEqual(3);
  });

  it("renders the human readout without --json", async () => {
    const result = await runHub(["skills-adoption", "--workspace", "ws_demo", "--project", "proj_serai"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("skills-adoption window=14d scope=ws_demo/proj_serai");
    expect(result.stdout).toContain("funnel [");
    expect(result.stdout).toContain("lifecycle [");
    expect(result.stdout).toContain("closeout compliance [");
    expect(result.stdout).toContain("reuse after change [");
  });

  it("renders reuseAfterChange with its status and counters in both adoption states", async () => {
    // The human readout is the only surface for this metric on the CLI, so it needs its own pin:
    // the missing-signal exhaustiveness list in core covers REPORTING, not RENDERING.
    const json = await runHub(["skills-adoption", "--json", "--workspace", "ws_demo", "--project", "proj_serai"]);
    expect(json.code).toBe(0);
    const readout = parseJson(json.stdout) as Record<string, unknown>;

    function render(reuseAfterChange: Record<string, unknown>): string {
      const lines: string[] = [];
      printHuman("skills-adoption", { ...readout, reuseAfterChange }, (line) => lines.push(line));
      return lines.join("\n");
    }

    // Scored: status plus both counters and the rate are all rendered.
    expect(render({ status: "scored", reusedSkills: 3, changedSkills: 4, reuseRate: 0.75, bySkill: [] })).toContain(
      "reuse after change [scored]: reused=3 changed=4 rate=75.0%"
    );
    // insufficient-data is a first-class rendered state, not a hidden or swallowed line.
    const bare = render({ status: "insufficient-data", reusedSkills: 0, changedSkills: 0, reuseRate: null, bySkill: [] });
    expect(bare).toContain("reuse after change [insufficient-data]: reused=0 changed=0 rate=n/a");
    expect(bare).toMatch(/reuse after change \[insufficient-data\]/);
  });
});
describe("health command", () => {
  it("emits the computed hub health projection for the resolved scope", async () => {
    const result = await runHub(["health", "--json", "--workspace", "ws_demo", "--project", "proj_serai"]);
    expect(result.code).toBe(0);
    const health = parseJson(result.stdout) as {
      command: string;
      axes: Record<string, { score: number | null; status: string; strongestEvidence: string; missingSignals: unknown[] }>;
      missingSignals: unknown[];
      repoBenchReward?: unknown;
    };
    expect(health.command).toBe("health");
    expect(Object.keys(health.axes).sort()).toEqual(["governance", "reliability", "retrieval", "skills"]);
    expect(health.axes.retrieval?.status).toMatch(/scored|insufficient-data/);
    expect(health.axes.skills?.strongestEvidence).toBeTruthy();
    expect(Array.isArray(health.missingSignals)).toBe(true);
    expect(health.repoBenchReward).toBeUndefined();
  });

  it("persists a health snapshot on demand when the schema v2 switch is unset", async () => {
    const result = await runHub(["health", "--json", "--snapshot", "--workspace", "ws_demo", "--project", "proj_serai"]);
    expect(result.code).toBe(0);
    const health = parseJson(result.stdout) as {
      snapshot?: { id: string; computedAt: string; scoreVersion: string };
      snapshotSkipped?: unknown;
    };
    expect(health.snapshot?.id).toBeTruthy();
    expect(health.snapshotSkipped).toBeUndefined();
  });

  it("persists a health snapshot on demand when schema v2 writes are enabled", async () => {
    const result = await runHub(
      ["health", "--snapshot", "--workspace", "ws_demo", "--project", "proj_serai"],
      { SERAI_SCHEMA_V2_WRITES: "1" }
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("hub health computedAt=");
    expect(result.stdout).toContain("last snapshot: 0s");
    expect(result.stdout).not.toContain("snapshot skipped");
  });

  it("prints bench reward beside human health output when --benchReport is provided", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-health-bench-"));
    const report = join(dir, "measure-all.json");
    writeFileSync(report, JSON.stringify({ score: 0.12345, floorsOk: true, commitReady: false, presentAxisCount: 6, worstAxisKey: "context.compile.ms" }));
    const result = await runHub(["health", "--workspace", "ws_demo", "--project", "proj_serai", "--benchReport", report]);
    rmSync(dir, { recursive: true, force: true });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("axis         score  evidence");
    expect(result.stdout).toContain("repo bench reward (separate stream): score=0.12345");
    expect(result.stdout).toContain("commitReady=false");
  });
});
describe("F6 local argument preflight is wired into dispatch", () => {
  // The unit tests in cli-local-validation.test.ts prove preflightCliArguments and its guard
  // reject invalid input without touching a store. This spawns the real CLI to prove the
  // preflight is actually CALLED before store resolution in the dispatch path — a malformed
  // agent-facing command must fail with the invalid_arguments code, not reach the backend
  // (dogfood J1/T1 BP-3: a malformed command hid behind a ~35s backend timeout).
  it("runs argument preflight before store resolution for a malformed agent-facing command", async () => {
    // The governed mutation requires an idempotency key before store resolution.
    const result = await runHub(["memory", "record", "--json"]);
    expect(result.code).not.toBe(0);
    const parsed = parseJson(result.stdout) as { error?: { code?: string; message?: string } };
    expect(parsed.error?.code).toBe("invalid_arguments");
    expect(parsed.error?.message).toMatch(/--idempotencyKey/);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  // End-to-end twin of the memory-verbs unit case: the real dispatcher hands the handler the raw
  // oclif argv, where the colon spelling is ONE token, so the id is argv[1]. Before the fix the
  // colon form refused its own id ("requires a memory id"); now it reaches the next gate.
  it.each([
    ["memory", "delete", "mem_colon_fixture"],
    ["memory:delete", "mem_colon_fixture"]
  ])("reads the delete id from the real %s invocation", async (...verb) => {
    const result = await runHub([...verb, "--json"]);
    expect(result.code).not.toBe(0);
    const parsed = parseJson(result.stdout) as { error?: { message?: string } };
    expect(parsed.error?.message).not.toMatch(/requires a memory id/);
    expect(parsed.error?.message).toMatch(/--idempotencyKey/);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  // The same fixed-index read lived in every handler family; each case proves the real dispatcher
  // hands the colon spelling's positional to the handler (the reply names the fixture target
  // instead of "requires an id" or a flag taken as the target). All refused their id before.
  it.each([
    [["operation:brief", "fixture-op-l3"], /fixture-op-l3/],
    [["dataset:describe", "fixture-dataset-l3"], /"dataset":\s*"fixture-dataset-l3"/],
    [["task:brief", "fixture-task-l3"], /Workflow task fixture-task-l3 not found/],
    [["coach:card", "fixture-card-l3"], /"slug":\s*"fixture-card-l3"/]
  ] as const)("reads the positional of the real %j invocation", async (verb, reply) => {
    const result = await runHub([...verb, "--json"]);
    expect(result.code).not.toBe(0);
    const parsed = parseJson(result.stdout) as { error?: Record<string, unknown> };
    // A fixed-text miss carries the target in a field, not in the message.
    expect(JSON.stringify(parsed.error)).toMatch(reply);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it("reads the repo URL of the real vault:connect invocation", async () => {
    const result = await runHub(["vault:connect", "https://example.invalid/fixture-vault.git", "--json"]);
    expect(result.code, result.stdout).toBe(0);
    expect((parseJson(result.stdout) as { source?: { alias?: string } }).source?.alias).toBe("fixture-vault");
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it("leaves a well-formed command's dispatch unaffected by the preflight", async () => {
    // A valid scratchpad write flows past preflight into normal (demo-backed) handling.
    const result = await runHub([
      "scratchpad", "write", "--kind", "bug", "--area", "approvals",
      "--content", "Approval latency blocks the loop.", "--json"
    ]);
    const parsed = parseJson(result.stdout) as { error?: { code?: string } };
    // Whatever the demo backend does with it, the preflight did not reject it as invalid_arguments.
    expect(parsed.error?.code).not.toBe("invalid_arguments");
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);
});
