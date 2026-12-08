import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import {
  GOVERNANCE_ELIGIBILITY_CLASSIFIER_VERSION,
  GOVERNANCE_ELIGIBILITY_VERSION,
  classifyGovernanceEligibility,
  computeGovernanceEligibilityMetrics,
  type GovernanceEligibilityClassification,
  type GovernanceEligibilityClassifierContext,
  type GovernanceEligibilityRecord
} from "../src/governance-eligibility.js";

function classifierContext(): GovernanceEligibilityClassifierContext {
  return {
    dataset: createDemoDataset(),
    workspaceId: "ws_demo",
    projectId: "proj_serai"
  };
}

function expected(
  eligible: GovernanceEligibilityClassification["eligible"],
  reason: string,
  canonicalRiskClass: string,
  expectedRoute: GovernanceEligibilityClassification["expectedRoute"]
): GovernanceEligibilityClassification {
  return {
    eligible,
    reason,
    canonicalRiskClass,
    expectedRoute,
    classifierVersion: GOVERNANCE_ELIGIBILITY_CLASSIFIER_VERSION
  };
}

interface ClassifierCase {
  name: string;
  record: GovernanceEligibilityRecord;
  result: GovernanceEligibilityClassification;
  catalog?: boolean;
}

const CLASSIFIER_CASES: ClassifierCase[] = [
  {
    name: "rule 1: undefined tool name",
    record: {},
    result: expected("unknown", "no-tool-name", "unknown", "either")
  },
  {
    name: "rule 1: empty tool name",
    record: { toolName: "" },
    result: expected("unknown", "no-tool-name", "unknown", "either")
  },
  {
    name: "rule 1: whitespace tool name",
    record: { toolName: "   " },
    result: expected("unknown", "no-tool-name", "unknown", "either")
  },
  {
    name: "rule 2 annotation + rule 5: governed tool wrapper without target evidence",
    record: { toolName: "hub_invoke_tool", riskLevel: "external" },
    result: expected(false, "hub-native-verb", "external", "serai")
  },
  {
    name: "rule 2 annotation + rule 5: governed host wrapper without target evidence",
    record: { toolName: "hub_invoke_host_command", metadata: { targetRisk: "destructive" } },
    result: expected(false, "hub-native-verb", "destructive", "serai")
  },
  {
    name: "rule 2 annotation + rule 13: MCP invoke receipt classifies its target",
    record: {
      toolName: "mcp__serai__hub_invoke_tool",
      riskLevel: "write",
      metadata: { targetToolName: "github.push_branch" }
    },
    result: expected(false, "catalog-local-risk", "write", "either"),
    catalog: true
  },
  {
    name: "rule 3: session bootstrap",
    record: { toolName: "hub_session_start" },
    result: expected(false, "hub-bootstrap", "hub-control", "serai")
  },
  {
    name: "rule 3: tool-loader bootstrap over MCP",
    record: { toolName: "mcp__serai__hub_load_tools" },
    result: expected(false, "hub-bootstrap", "hub-control", "serai")
  },
  {
    name: "rule 3: bare tool-loader bootstrap",
    record: { toolName: "hub_load_tools" },
    result: expected(false, "hub-bootstrap", "hub-control", "serai")
  },
  {
    name: "rule 4: hook receipt",
    record: { toolName: "hub_hook_SessionStart" },
    result: expected(false, "hub-hook-receipt", "hub-control", "serai")
  },
  {
    name: "rule 5: native hub verb",
    record: { toolName: "hub_get_context_frame" },
    result: expected(false, "hub-native-verb", "hub-control", "serai")
  },
  {
    name: "rule 5: bare MCP invoke verb is control traffic without receipt target evidence",
    record: { toolName: "mcp__serai__hub_invoke_tool" },
    result: expected(false, "hub-native-verb", "hub-control", "serai")
  },
  {
    name: "rule 6: external MCP connector",
    record: { toolName: "mcp__mem0__add_memory" },
    result: expected(true, "external-connector", "external", "serai")
  },
  {
    name: "rule 6: host-only Codex SaaS connector remains external",
    record: { toolName: "mcp__codex_apps__search" },
    result: expected(true, "external-connector", "external", "serai")
  },
  {
    name: "host-native Codex app thread listing is local read",
    record: { toolName: "mcp__codex_app__list_threads" },
    result: expected(false, "host-local-read", "local-read", "local")
  },
  {
    name: "Codex open_in_codex stays unrecognized because its target is not visible to this classifier",
    record: { toolName: "mcp__codex_app__open_in_codex" },
    result: expected("unknown", "unrecognized-tool", "unknown", "either")
  },
  {
    name: "rule 7: WebFetch",
    record: { toolName: "WebFetch" },
    result: expected(true, "native-egress-read", "external-read", "either")
  },
  {
    name: "rule 7: WebSearch",
    record: { toolName: "WebSearch" },
    result: expected(true, "native-egress-read", "external-read", "either")
  },
  {
    name: "rule 7: Codex-namespaced WebFetch",
    record: { toolName: "functions.WebFetch" },
    result: expected(true, "native-egress-read", "external-read", "either")
  },
  {
    name: "rule 7: flattened Codex-namespaced WebSearch",
    record: { toolName: "functions__WebSearch" },
    result: expected(true, "native-egress-read", "external-read", "either")
  },
  ...["web.run", "web__run", "webrun", "web:run", "functions.web__run", "functions.web.run", "functions__web__run"].map((toolName) => ({
    name: `rule 7: Codex web read ${toolName}`,
    record: { toolName },
    result: expected(true, "native-egress-read", "external-read", "either")
  })),
  {
    name: "rule 8: inspected Bash egress",
    record: { toolName: "Bash", metadata: { bypass: { bypassKind: "egress-bash" } } },
    result: expected(true, "inspected-shell-egress-bash", "egress", "serai")
  },
  {
    name: "rule 8: inspected namespaced Bash egress",
    record: { toolName: "functions.bash", metadata: { bypass: { bypassKind: "egress-bash" } } },
    result: expected(true, "inspected-shell-egress-bash", "egress", "serai")
  },
  {
    name: "rule 8: inspected exec command credential access",
    record: { toolName: "exec_command", metadata: { bypass: { bypassKind: "credential-bash" } } },
    result: expected(true, "inspected-shell-credential-bash", "credentialed", "serai")
  },
  {
    name: "rule 8: inspected container command destruction",
    record: { toolName: "container.exec", metadata: { bypass: { bypassKind: "destructive-bash" } } },
    result: expected(true, "inspected-shell-destructive-bash", "destructive", "serai")
  },
  {
    name: "rule 9: bare Bash",
    record: { toolName: "Bash" },
    result: expected("unknown", "uninspected-shell", "unknown", "either")
  },
  {
    name: "rule 9: namespaced Bash",
    record: { toolName: "shell.bash" },
    result: expected("unknown", "uninspected-shell", "unknown", "either")
  },
  {
    name: "rule 9: exec command without inspection",
    record: { toolName: "exec_command" },
    result: expected("unknown", "uninspected-shell", "unknown", "either")
  },
  {
    name: "rule 9: stdin shell continuation without inspection",
    record: { toolName: "write_stdin" },
    result: expected("unknown", "uninspected-shell", "unknown", "either")
  },
  {
    name: "rule 9: local shell without inspection",
    record: { toolName: "local_shell" },
    result: expected("unknown", "uninspected-shell", "unknown", "either")
  },
  {
    name: "rule 9: container exec without inspection",
    record: { toolName: "container.exec" },
    result: expected("unknown", "uninspected-shell", "unknown", "either")
  },
  ...[
    "Write", "Edit", "MultiEdit", "apply_patch", "ApplyPatch", "NotebookEdit", "file.write",
    "functions.Write", "functions__Edit", "functions:NotebookEdit"
  ].map(
    (toolName): ClassifierCase => ({
      name: `rule 10: ${toolName}`,
      record: { toolName },
      result: expected(false, "native-local-write", "local-write", "local")
    })
  ),
  ...[
    "Read", "Glob", "Grep", "LS", "Task", "TaskCreate", "TaskGet", "TaskList", "TaskOutput",
    "TaskStop", "TaskUpdate", "TodoWrite", "Skill", "ExitPlanMode", "create_goal", "get_goal",
    "update_goal", "update_plan", "request_user_input", "functions.get_goal", "file.read"
  ].map(
    (toolName): ClassifierCase => ({
      name: `rule 11: ${toolName}`,
      record: { toolName },
      result: expected(false, "native-local-read", "local-read", "local")
    })
  ),
  {
    name: "rule 12: external catalog tool",
    record: { toolName: "smartlead.create_campaign" },
    result: expected(true, "catalog-external", "external", "serai"),
    catalog: true
  },
  {
    name: "rule 13: write-risk catalog tool",
    record: { toolName: "github.push_branch" },
    result: expected(false, "catalog-local-risk", "write", "either"),
    catalog: true
  },
  {
    name: "rule 13: aliased catalog slug",
    record: { toolName: "LINEAR_CREATE_ISSUE" },
    result: expected(false, "catalog-local-risk", "write", "either"),
    catalog: true
  },
  {
    name: "rule 14: unknown tool",
    record: { toolName: "unregistered.side_effect" },
    result: expected("unknown", "unrecognized-tool", "unknown", "either")
  },
  {
    // sptriage-0906 L6: `collaboration.spawn_agent` is now a registered codex meta tool
    // (harness-enforcement CODEX_META_TOOLS), so it is a recognized LOCAL primitive instead
    // of an unknown that inflates the unclassifiable bucket the adoption metric reports on.
    name: "rule 12: collaboration.spawn_agent is a recognized codex meta primitive",
    record: { toolName: "collaboration.spawn_agent" },
    result: expected(false, "native-local-read", "local-read", "local")
  }
];

describe("classifyGovernanceEligibility", () => {
  it("pins both the module and public classifier versions", () => {
    expect(GOVERNANCE_ELIGIBILITY_VERSION).toBe("governance-eligibility.v3");
    expect(GOVERNANCE_ELIGIBILITY_CLASSIFIER_VERSION).toBe("gov-eligibility.v3");
  });

  it.each(CLASSIFIER_CASES)("$name", ({ record, result, catalog }) => {
    expect(classifyGovernanceEligibility(record, catalog ? classifierContext() : undefined)).toEqual(result);
  });

  it("keeps catalog-shaped names unknown when catalog telemetry is absent", () => {
    expect(classifyGovernanceEligibility({ toolName: "smartlead.create_campaign" })).toEqual(
      expected("unknown", "unrecognized-tool", "unknown", "either")
    );
  });

  it("classifies a governed receipt's catalog target instead of its bootstrap-shaped wrapper", () => {
    expect(classifyGovernanceEligibility({
      toolName: "hub_session_start",
      metadata: { targetToolName: "smartlead.create_campaign", targetRisk: "external" }
    }, classifierContext())).toEqual(expected(true, "catalog-external", "external", "serai"));
  });

  it.each([
    ["Read", "read", "native-local-read"],
    ["apply_patch", "write", "native-local-write"],
    ["hub_get_context_frame", "read", "hub-native-verb"]
  ])("classifies a governed %s target as ineligible while preserving its %s risk annotation", (
    targetToolName,
    targetRisk,
    reason
  ) => {
    expect(classifyGovernanceEligibility({
      toolName: "hub_invoke_tool",
      metadata: { targetToolName, targetRisk }
    })).toEqual(expected(false, reason, targetRisk, targetToolName.startsWith("hub_") ? "serai" : "local"));
  });

  it("treats malformed shell inspection evidence as uninspected", () => {
    expect(classifyGovernanceEligibility({
      toolName: "Bash",
      metadata: { bypass: { bypassKind: "external-mcp" } }
    })).toEqual(expected("unknown", "uninspected-shell", "unknown", "either"));
  });

  it("is deterministic and does not mutate catalog context", () => {
    const context = classifierContext();
    const before = JSON.stringify(context.dataset.tools);
    const record = { toolName: "smartlead.create_campaign" };
    const first = classifyGovernanceEligibility(record, context);
    const second = classifyGovernanceEligibility(record, context);
    expect(second).toEqual(first);
    expect(JSON.stringify(context.dataset.tools)).toBe(before);
  });

  it("rejects a malformed record with an exact error", () => {
    expect(() => classifyGovernanceEligibility(null as unknown as GovernanceEligibilityRecord)).toThrow(
      /^classifyGovernanceEligibility: record must be an object$/
    );
  });
});

function mixedPopulation(): GovernanceEligibilityRecord[] {
  return [
    {
      toolName: "hub_invoke_tool",
      riskLevel: "external",
      requiresApproval: true,
      approvalId: "approval-1",
      status: "executed",
      metadata: {
        targetToolName: "mcp__mem0__add_memory",
        targetRisk: "external",
        finalizationStage: "final"
      }
    },
    {
      toolName: "hub_invoke_tool",
      riskLevel: "external",
      requiresApproval: true,
      status: "planned",
      metadata: {
        targetToolName: "mcp__mem0__add_memory",
        targetRisk: "external",
        attemptStage: "after_execution"
      }
    },
    { toolName: "mcp__mem0__add_memory", requiresApproval: false, status: "executed" },
    { toolName: "WebFetch", requiresApproval: false, status: "executed" },
    { toolName: "Read", status: "executed" },
    { toolName: "Write", status: "executed" },
    { toolName: "Bash", status: "executed" }
  ];
}

describe("computeGovernanceEligibilityMetrics", () => {
  it("returns null rather than zero for every empty denominator", () => {
    const report = computeGovernanceEligibilityMetrics([]);
    expect(report.counts).toEqual({
      totalN: 0,
      eligibleN: 0,
      ineligibleN: 0,
      unknownN: 0,
      governedN: 0,
      governedEligibleN: 0,
      governedIneligibleN: 0,
      bypassedEligibleN: 0,
      nativeEgressReadN: 0,
      approvalRequiredN: 0,
      approvalSatisfiedN: 0,
      executedEligibleN: 0,
      terminalReceiptN: 0
    });
    expect(report.metrics).toEqual({
      eligibleCoverage: null,
      bypassRate: null,
      routingPrecision: null,
      unnecessaryGovernance: null,
      approvalCompliance: null,
      receiptCompleteness: null
    });
  });

  it("computes unnecessary governance over an all-ineligible population", () => {
    const report = computeGovernanceEligibilityMetrics([
      { toolName: "Read", status: "executed" },
      { toolName: "Write", status: "executed" }
    ]);
    expect(report.counts.ineligibleN).toBe(2);
    expect(report.metrics.eligibleCoverage).toBeNull();
    expect(report.metrics.unnecessaryGovernance).toBe(0);
  });

  it("keeps an all-unknown population out of every denominator", () => {
    const report = computeGovernanceEligibilityMetrics([
      { toolName: "Bash", status: "executed" },
      { toolName: "unregistered.side_effect", status: "executed" }
    ]);
    expect(report.ratioSignalsSound).toBe(false);
    expect(report.counts.unknownN).toBe(2);
    expect(Object.values(report.metrics).every((value) => value === null)).toBe(true);
  });

  it("computes all six metrics and their auditable denominators", () => {
    const report = computeGovernanceEligibilityMetrics(mixedPopulation(), { legacyGovernedShare: 0.136 });
    expect(report.ratioSignalsSound).toBe(true);
    expect(report.counts).toEqual({
      totalN: 7,
      eligibleN: 4,
      ineligibleN: 2,
      unknownN: 1,
      governedN: 2,
      governedEligibleN: 2,
      governedIneligibleN: 0,
      bypassedEligibleN: 2,
      nativeEgressReadN: 1,
      approvalRequiredN: 2,
      approvalSatisfiedN: 1,
      executedEligibleN: 4,
      terminalReceiptN: 3
    });
    expect(report.metrics).toEqual({
      eligibleCoverage: 0.5,
      bypassRate: 0.5,
      routingPrecision: 1,
      unnecessaryGovernance: 0,
      approvalCompliance: 0.5,
      receiptCompleteness: 0.75
    });
    expect(report.legacyGovernedShare).toBe(0.136);
    expect(report.metrics.bypassRate).toBe(report.counts.bypassedEligibleN / report.counts.eligibleN);
  });

  it("computes bypass rate from its own numerator instead of subtracting rounded coverage", () => {
    const report = computeGovernanceEligibilityMetrics([
      {
        toolName: "hub_invoke_tool",
        requiresApproval: false,
        status: "executed",
        metadata: { targetToolName: "mcp__mem0__add_memory", targetRisk: "external" }
      },
      { toolName: "WebFetch", requiresApproval: false, status: "executed" },
      { toolName: "WebSearch", requiresApproval: false, status: "executed" }
    ]);
    expect(report.counts).toMatchObject({ eligibleN: 3, governedEligibleN: 1, bypassedEligibleN: 2 });
    expect(report.metrics.eligibleCoverage).toBe(0.3333);
    expect(report.metrics.bypassRate).toBe(0.6667);
    expect(report.metrics.bypassRate).not.toBe(1 - (report.metrics.eligibleCoverage ?? 0));
  });

  it("lets governed ineligible traffic lower routing precision and raise unnecessary governance", () => {
    const report = computeGovernanceEligibilityMetrics([
      {
        toolName: "hub_invoke_tool",
        requiresApproval: false,
        status: "executed",
        metadata: { targetToolName: "mcp__mem0__add_memory", targetRisk: "external" }
      },
      {
        toolName: "hub_invoke_tool",
        status: "executed",
        metadata: { targetToolName: "Read", targetRisk: "read" }
      },
      { toolName: "WebFetch", requiresApproval: false, status: "executed" },
      { toolName: "Read", status: "executed" }
    ]);
    expect(report.counts).toMatchObject({
      eligibleN: 2,
      ineligibleN: 2,
      governedN: 2,
      governedEligibleN: 1,
      governedIneligibleN: 1
    });
    expect(report.metrics.routingPrecision).toBe(0.5);
    expect(report.metrics.unnecessaryGovernance).toBe(0.5);
  });

  it("matches the lane report's 20-record hand calculation", () => {
    const records: GovernanceEligibilityRecord[] = [
      {
        toolName: "hub_invoke_tool",
        requiresApproval: true,
        approvalId: "approval-1",
        status: "executed",
        metadata: { targetToolName: "smartlead.create_campaign", targetRisk: "external", finalizationStage: "final" }
      },
      {
        toolName: "hub_invoke_tool",
        requiresApproval: true,
        status: "executed",
        metadata: { targetToolName: "github.push_branch", targetRisk: "write" }
      },
      {
        toolName: "hub_invoke_host_command",
        requiresApproval: true,
        approvalId: "approval-3",
        status: "planned",
        metadata: { targetRisk: "destructive", attemptStage: "after_execution" }
      },
      {
        toolName: "hub_invoke_tool",
        requiresApproval: false,
        status: "executed",
        metadata: { targetToolName: "hub.get_context", targetRisk: "read" }
      },
      { toolName: "mcp__mem0__add_memory", requiresApproval: true, status: "executed" },
      { toolName: "WebFetch", requiresApproval: false, status: "executed" },
      { toolName: "WebSearch", requiresApproval: false, status: "executed" },
      {
        toolName: "Bash",
        requiresApproval: true,
        approvalId: "approval-8",
        status: "executed",
        metadata: { bypass: { bypassKind: "egress-bash" } }
      },
      {
        toolName: "Bash",
        requiresApproval: true,
        status: "planned",
        metadata: { bypass: { bypassKind: "credential-bash" }, attemptStage: "after_execution" }
      },
      { toolName: "smartlead.create_campaign", approvalId: "approval-10", status: "executed" },
      { toolName: "Read", status: "executed" },
      { toolName: "Write", status: "executed" },
      { toolName: "Skill", status: "executed" },
      { toolName: "hub_session_start", status: "executed" },
      { toolName: "hub_get_context_frame", status: "executed" },
      { toolName: "github.push_branch", status: "executed" },
      { toolName: "Bash", status: "executed" },
      { toolName: "exec_command", status: "executed" },
      { toolName: "collaboration.spawn_agent", status: "executed" },
      { toolName: "unregistered.side_effect", status: "executed" }
    ];
    const report = computeGovernanceEligibilityMetrics(records, { classifierContext: classifierContext() });
    expect(report.ratioSignalsSound).toBe(true);
    expect(report.counts).toMatchObject({
      totalN: 20,
      eligibleN: 7,
      // sptriage-0906 L6: collaboration.spawn_agent moved unknown -> ineligible local.
      ineligibleN: 10,
      unknownN: 3,
      governedN: 4,
      governedEligibleN: 1,
      governedIneligibleN: 3,
      bypassedEligibleN: 6,
      nativeEgressReadN: 2,
      approvalRequiredN: 5,
      approvalSatisfiedN: 3,
      executedEligibleN: 7,
      terminalReceiptN: 6
    });
    expect(report.metrics).toEqual({
      eligibleCoverage: 0.1429,
      bypassRate: 0.8571,
      routingPrecision: 0.25,
      // 3 governed-ineligible / 10 ineligible (L6 moved spawn_agent into the denominator).
      unnecessaryGovernance: 0.3,
      approvalCompliance: 0.6,
      receiptCompleteness: 0.8571
    });
  });

  it("does not fold non-dominating unknown mass into E or I", () => {
    const baseline = computeGovernanceEligibilityMetrics(mixedPopulation());
    const withMoreUnknowns = computeGovernanceEligibilityMetrics([
      ...mixedPopulation(),
      { toolName: "unknown.one", status: "executed" },
      { toolName: "unknown.two", status: "executed" }
    ]);
    expect(withMoreUnknowns.ratioSignalsSound).toBe(true);
    expect(withMoreUnknowns.counts.unknownN).toBe(3);
    expect(withMoreUnknowns.metrics).toEqual(baseline.metrics);
  });

  it("nulls every ratio when unknown calls dominate", () => {
    const report = computeGovernanceEligibilityMetrics([
      { toolName: "WebSearch", requiresApproval: false, status: "executed" },
      { toolName: "Bash", status: "executed" },
      { toolName: "unregistered.tool", status: "executed" }
    ]);
    expect(report.ratioSignalsSound).toBe(false);
    expect(Object.values(report.metrics).every((value) => value === null)).toBe(true);
    expect(report.measurementGaps).toContain(
      "adoptionRatio: unknown/unclassifiable calls (2) exceed classified eligibility calls (1)"
    );
  });

  it("uses the routed-rate adoptionRatio gate and ignores the deprecated bypass gate", () => {
    const records = mixedPopulation();
    const routedUnsound = computeGovernanceEligibilityMetrics(records, {
      measurementGaps: ["adoptionRatio: funnel signals are incomplete"]
    });
    const bypassOnlyUnsound = computeGovernanceEligibilityMetrics(records, {
      measurementGaps: ["bypassRatio: hook coverage is incomplete"]
    });
    expect(routedUnsound.ratioSignalsSound).toBe(false);
    expect(Object.values(routedUnsound.metrics).every((value) => value === null)).toBe(true);
    expect(bypassOnlyUnsound.ratioSignalsSound).toBe(true);
    expect(bypassOnlyUnsound.metrics.eligibleCoverage).toBe(0.5);
  });

  it("nulls only approval and receipt ratios when their source signals are missing", () => {
    const report = computeGovernanceEligibilityMetrics([
      { toolName: "mcp__mem0__add_memory" },
      { toolName: "Read", status: "executed" }
    ]);
    expect(report.ratioSignalsSound).toBe(true);
    expect(report.metrics.eligibleCoverage).toBe(0);
    expect(report.metrics.bypassRate).toBe(1);
    expect(report.metrics.unnecessaryGovernance).toBe(0);
    expect(report.metrics.approvalCompliance).toBeNull();
    expect(report.metrics.receiptCompleteness).toBeNull();
    expect(report.missingSignals.map((signal) => signal.signal)).toEqual([
      "requiresApproval",
      "execution-state"
    ]);
  });

  it("derives approval requirements from the scoped catalog without mutating it", () => {
    const context = classifierContext();
    const before = JSON.stringify(context.dataset.tools);
    const report = computeGovernanceEligibilityMetrics([
      {
        toolName: "smartlead.create_campaign",
        approvalId: "approval-smartlead",
        status: "executed"
      }
    ], { classifierContext: context });
    expect(report.metrics.approvalCompliance).toBe(1);
    expect(report.metrics.receiptCompleteness).toBe(1);
    expect(JSON.stringify(context.dataset.tools)).toBe(before);
  });

  it("refuses an invalid legacy share instead of fabricating a value", () => {
    const report = computeGovernanceEligibilityMetrics(mixedPopulation(), { legacyGovernedShare: Number.NaN });
    expect(report.legacyGovernedShare).toBeNull();
    expect(report.measurementGaps).toContain(
      "legacyGovernedShare: supplied value is not a finite ratio in [0,1]"
    );
  });

  it("rejects a malformed population with an exact error", () => {
    expect(() => computeGovernanceEligibilityMetrics(null as unknown as GovernanceEligibilityRecord[])).toThrow(
      /^computeGovernanceEligibilityMetrics: records must be an array$/
    );
  });

  it("is deterministic for identical records and options", () => {
    const records = mixedPopulation();
    const first = computeGovernanceEligibilityMetrics(records, { legacyGovernedShare: 0.136 });
    const second = computeGovernanceEligibilityMetrics(records, { legacyGovernedShare: 0.136 });
    expect(second).toEqual(first);
  });
});
