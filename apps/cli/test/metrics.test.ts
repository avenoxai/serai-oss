import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createDemoDataset, hydrationSectionsForCliCommand, InMemoryHubStore, type HookEventRecord, type ToolCallReceipt } from "@serai/core";
import { asCliProblem } from "../src/cli-problem.js";
import { handleMetricsCommand, renderHubAdoptionLines } from "../src/handlers/metrics.js";
import { commandHelpDetails } from "../src/cli-help.js";
import { handleHookEventCountCommand } from "../src/handlers/hooks.js";
import { cliNodeArgs } from "./cli-launch.js";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxLoader = pathToFileURL(resolve(cliRoot, "node_modules/tsx/dist/loader.mjs")).href;

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

async function runHub(args: string[], env?: Record<string, string>): Promise<RunResult> {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return await new Promise<RunResult>((resolveResult, reject) => {
    const child = spawn(process.execPath, cliNodeArgs(args, ["--import", tsxLoader, cliEntry]), {
      cwd: workspaceRoot,
      env: {
        ...parentEnv,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        SERAI_CONTEXT_CACHE_PATH: "off",
        SERAI_ENFORCEMENT: "",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: "",
        ...env
      }
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", reject);
    child.on("close", (code) => resolveResult({ stdout, stderr, code }));
  });
}

function parseJson(stdout: string): unknown {
  return JSON.parse(stdout.trim());
}

describe("hooks count command", () => {
  it("counts the authoritative scoped ledger through the real store path at inclusive boundaries", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const event = dataset.hookEvents.find((item) => item.workspaceId === "ws_demo" && item.projectId === "proj_serai");
    expect(event).toBeDefined();

    const result = await handleHookEventCountCommand({
      runtimeStore: store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      since: event!.createdAt,
      until: event!.createdAt
    });

    expect(result).toMatchObject({
      command: "hooks:count",
      scope: { workspaceId: "ws_demo", projectId: "proj_serai" },
      window: { since: event!.createdAt, until: event!.createdAt },
      counts: { hookEvents: 1 }
    });
  });

  it("rejects missing, reversed, and corrupt store windows instead of widening or lying", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await expect(handleHookEventCountCommand({ runtimeStore: store, workspaceId: "ws_demo" }))
      .rejects.toThrow("requires --since");
    await expect(handleHookEventCountCommand({
      runtimeStore: store, workspaceId: "ws_demo", since: "2026-09-02T00:00:00Z", until: "2026-09-01T00:00:00Z"
    })).rejects.toThrow("--since must be at or before --until");
    await expect(handleHookEventCountCommand({
      runtimeStore: { countLedgerWindow: async () => ({ hookEvents: Number.MAX_SAFE_INTEGER + 1, toolCallReceipts: 0 }) },
      workspaceId: "ws_demo", since: "2026-09-01T00:00:00Z", until: "2026-09-02T00:00:00Z"
    })).rejects.toThrow("invalid hookEvents count");
  });

  // The shared `--until` help says only `receipts` resolves relative values. Hold both halves
  // of that sentence to the code: this verb refuses them, and no third verb takes the flag.
  it.each(["24h", "7d", "90m", "yesterday", "2026-09-02"])("refuses the relative or loose --until %j", async (until) => {
    const store = new InMemoryHubStore(createDemoDataset());
    await expect(handleHookEventCountCommand({
      runtimeStore: store, workspaceId: "ws_demo", since: "2026-09-01T00:00:00Z", until
    })).rejects.toThrow(new RegExp(`^--until must be a strict ISO-8601 UTC timestamp \\(got "${until}"\\)\\.$`));
  });

  it("is, with receipts, the only verb that takes --until", () => {
    const verbs = Object.entries(commandHelpDetails)
      .filter(([, detail]) => detail.flagNames?.includes("until"))
      .map(([verb]) => verb)
      .sort();
    expect(verbs).toEqual(["hooks:count", "receipts"]);
  });

  it("dispatches as a scoped JSON-only count without exposing event metadata", async () => {
    const result = await runHub([
      "hooks", "count", "--since", "2020-01-01T00:00:00Z", "--until", "2030-01-01T00:00:00Z",
      "--json", "--workspace", "ws_demo", "--project", "proj_serai"
    ]);
    expect(result.code).toBe(0);
    const payload = parseJson(result.stdout) as Record<string, unknown>;
    expect(payload).toMatchObject({ command: "hooks:count", counts: { hookEvents: expect.any(Number), toolCallReceipts: expect.any(Number) } });
    expect(JSON.stringify(payload)).not.toContain("metadata");
  }, 120_000);

  it("never counts another workspace's rows, and a project scope sees only its own and global rows", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const event = dataset.hookEvents.find((item) => item.workspaceId === "ws_demo" && item.projectId === "proj_serai");
    expect(event).toBeDefined();
    const at = { since: event!.createdAt, until: event!.createdAt };
    const sameInstant = dataset.hookEvents.filter((item) => item.workspaceId === "ws_demo" && item.createdAt === event!.createdAt);

    const elsewhere = await handleHookEventCountCommand({ runtimeStore: store, workspaceId: "ws_elsewhere", projectId: "proj_serai", ...at });
    expect(elsewhere.scope).toEqual({ workspaceId: "ws_elsewhere", projectId: "proj_serai" });
    expect(elsewhere.counts).toEqual({ hookEvents: 0, toolCallReceipts: 0 });

    const otherProject = await handleHookEventCountCommand({ runtimeStore: store, workspaceId: "ws_demo", projectId: "proj_elsewhere", ...at });
    expect(otherProject.counts.hookEvents).toBe(sameInstant.filter((item) => item.projectId === undefined).length);
    expect(otherProject.counts.hookEvents).toBeLessThan(sameInstant.length);
  });

  it("refuses a malformed bound before the store is asked, and hands the store exactly the validated window", async () => {
    const queries: unknown[] = [];
    const runtimeStore = {
      countLedgerWindow: async (query: unknown) => {
        queries.push(query);
        return { hookEvents: 2, toolCallReceipts: 3 };
      }
    };
    for (const bad of ["yesterday", "24h", "2026-09-01", ""]) {
      await expect(handleHookEventCountCommand({ runtimeStore, workspaceId: "ws_demo", since: bad, until: "2026-09-02T00:00:00Z" }))
        .rejects.toThrow(bad === "" ? /requires --since/ : /--since must be a strict ISO-8601/);
    }
    await expect(handleHookEventCountCommand({ runtimeStore, workspaceId: "ws_demo", since: "2026-09-01T00:00:00Z", until: "24h" }))
      .rejects.toThrow(/--until must be a strict ISO-8601/);
    await expect(handleHookEventCountCommand({
      runtimeStore: { countLedgerWindow: async () => ({ hookEvents: 0, toolCallReceipts: -1 }) },
      workspaceId: "ws_demo", since: "2026-09-01T00:00:00Z", until: "2026-09-02T00:00:00Z"
    })).rejects.toThrow("invalid toolCallReceipts count");
    expect(queries).toEqual([]);

    const result = await handleHookEventCountCommand({
      runtimeStore, workspaceId: "ws_demo", projectId: "proj_serai", since: "2026-09-01T00:00:00Z", until: "2026-09-02T00:00:00Z"
    });
    expect(queries).toEqual([{ workspaceId: "ws_demo", projectId: "proj_serai", since: "2026-09-01T00:00:00Z", until: "2026-09-02T00:00:00Z" }]);
    expect(result.counts).toEqual({ hookEvents: 2, toolCallReceipts: 3 });
  });

  it("exits non-zero when the required window is missing instead of listing or counting everything", async () => {
    const result = await runHub(["hooks", "count", "--json", "--workspace", "ws_demo", "--project", "proj_serai"]);
    expect(result.code).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain("hooks count requires --since");
    expect(result.stdout).not.toContain("\"counts\"");
  }, 120_000);
});

describe("adoption command", () => {
  it("retains adjacent complete ledger counts but refuses a trend without catalog evidence", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-11T00:00:00.000Z"));
    try {
      const dataset = createDemoDataset();
      dataset.hookEvents = [];
      dataset.receipts = [];
      const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
      const appendWindow = (prefix: string, at: string, routed: number, declined: number): void => {
        const hook = (id: string, overrides: Partial<HookEventRecord> = {}): HookEventRecord => ({
          id: `${prefix}-${id}`, ...scope, scope: "project", surface: "codex", eventName: "PostToolUse",
          toolName: "Read", decision: "record", reason: "fixture", createdAt: at, ...overrides
        });
        dataset.hookEvents.push(hook("local"), hook("pre", {
          eventName: "PreToolUse", metadata: { harnessDecisionCategory: "ungoverned-external" }
        }));
        for (let i = 0; i < declined; i += 1) dataset.hookEvents.push(hook(`direct-${i}`, {
          toolName: "mcp__github__create_issue", metadata: { governedRewrite: { tool: "hub_invoke_tool", confidence: "exact", input: {} } }
        }));
        for (let i = 0; i < routed; i += 1) {
          const base = { ...scope, sessionId: `${prefix}-session`, toolName: "hub_invoke_tool", riskLevel: "external" as const, inputHash: `${prefix}-${i}`, startedAt: at };
          dataset.receipts.push(
            { ...base, id: `${prefix}-attempt-${i}`, status: "planned", metadata: { invocationId: `${prefix}-${i}`, surface: "codex", attemptStage: "before_execution" } },
            { ...base, id: `${prefix}-final-${i}`, status: "executed", completedAt: at, metadata: { invocationId: `${prefix}-${i}`, surface: "codex", finalizationStage: "final" } }
          );
        }
      };
      appendWindow("previous", "2026-07-03T12:00:00.000Z", 1, 3);
      appendWindow("current", "2026-07-10T12:00:00.000Z", 3, 1);
      const result = await handleMetricsCommand({
        command: "adoption", flags: { days: 7 }, runtimeStore: new InMemoryHubStore(dataset), ...scope
      }) as import("../src/handlers/metrics.js").HubAdoptionCliPayload;
      expect(result.coverage.complete).toBe(true);
      expect(result.interpretation?.catalogIdentity).toBeNull();
      expect(result.total).toMatchObject({
        routedRate: 0.75, declinedRate: 0.25, classCounts: { routed: 3, declined: 1, unknown: 0 }
      });
      expect(result.trend).toMatchObject({
        status: "incomparable", routedRateDeltaPercentagePoints: null, governanceBenefit: "UNKNOWN",
        breaks: expect.arrayContaining(["catalog-unavailable"]),
        countChanges: { routed: 2, declined: -2, unknown: 0 },
        previousWindow: { end: "2026-07-03T23:59:59.999Z", days: 7 }
      });
      expect(result.humanLines.some((line) => line.includes("observed routed share +50.00pp"))).toBe(false);
      expect(result.humanLines.some((line) => line.includes("trend: INCOMPARABLE") && line.includes("catalog-unavailable"))).toBe(true);
      expect(result.humanLines.some((line) => line.includes("ratio basis:") && line.includes("3/4"))).toBe(true);
      expect(result.humanLines).toContain("governance benefit=UNKNOWN: routing observations do not establish authorization correctness, avoided harm, task value or savings");
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders top bypass tools when the readout includes them", () => {
    const readout: Parameters<typeof renderHubAdoptionLines>[0] = {
      version: "hub-adoption-v1",
      scope: { workspaceId: "ws_demo", projectId: "proj_serai" },
      computedAt: "2026-07-11T00:00:00.000Z",
      windowDays: 14,
      windowStart: "2026-06-27T00:00:00.000Z",
      total: {
        actorId: "total",
        surface: "all",
        observedToolCalls: 3,
        hubRoutedCalls: 1,
        bypassEvents: 2,
        bypassByKind: { "egress-bash": 0, "external-mcp": 2, "destructive-bash": 0, "credential-bash": 0 },
        bypassRate: 0.6667,
        topBypassCommands: [],
        topBypassTools: [
          { toolName: "mcp__github__create_issue", count: 2 },
          { toolName: "mcp__slack__post_message", count: 1 }
        ]
      },
      byActorSurface: [],
      truncatedRows: 0,
      coverage: {
        rows: 4,
        window: { start: "2026-06-27T00:00:00.000Z", end: "2026-07-11T00:00:00.000Z", days: 14 },
        observedSpan: { oldest: null, newest: null },
        complete: true
      },
      windowCoverage: {
        source: "store-snapshot",
        truncated: false,
        hookEvents: { considered: 3, cap: 2000, truncated: false },
        receipts: { considered: 1, cap: 2000, truncated: false }
      },
      missingSignals: []
    };

    expect(renderHubAdoptionLines(readout)).toContain(
      "top bypass tools: mcp__github__create_issue=2, mcp__slack__post_message=1"
    );
  });

  it("emits hub adoption readout with bypass and hub-routed funnel fields", async () => {
    const result = await runHub(["adoption", "--json", "--workspace", "ws_demo", "--project", "proj_serai"]);
    expect(result.code).toBe(0);
    const readout = parseJson(result.stdout) as {
      command: string;
      version: string;
      total: {
        observedToolCalls: number;
        hubRoutedCalls: number;
        bypassEvents: number;
        bypassByKind: Record<string, number>;
        bypassRate: number | null;
        topBypassCommands: Array<{ commandHead: string; count: number }>;
        topBypassTools: Array<{ toolName: string; count: number }>;
      };
      byActorSurface: unknown[];
      windowCoverage: { source: string; hookEvents: { cap: number }; receipts: { cap: number } };
      humanLines: string[];
    };
    expect(readout.command).toBe("adoption");
    expect(readout.version).toBe("hub-adoption-v1");
    expect(readout.total.observedToolCalls).toBeGreaterThanOrEqual(0);
    expect(readout.total.hubRoutedCalls).toBeGreaterThanOrEqual(0);
    expect(readout.total.bypassEvents).toBeGreaterThanOrEqual(0);
    expect(Array.isArray(readout.total.topBypassTools)).toBe(true);
    expect(Object.keys(readout.total.bypassByKind).sort()).toEqual(["credential-bash", "destructive-bash", "egress-bash", "external-mcp"]);
    expect(Array.isArray(readout.byActorSurface)).toBe(true);
    expect(readout.windowCoverage.source).toBe("store-snapshot");
    expect(readout.windowCoverage.hookEvents.cap).toBe(2000);
    expect(readout.windowCoverage.receipts.cap).toBe(2000);
    expect(readout.humanLines[0]).toContain("adoption window=");
  });

  it("pins adoption to the host+receipts hydration diet", () => {
    expect(hydrationSectionsForCliCommand("adoption")).toEqual(["kernel", "host", "receipts"]);
  });

  it("returns a non-null bounded ratio with an explicit partial-coverage statement", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-11T00:00:00.000Z"));
    try {
      const dataset = createDemoDataset();
      dataset.hookEvents = [
        {
          id: "adoption_partial_declined",
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          scope: "project",
          actorId: "agent_codex",
          surface: "codex",
          eventName: "PostToolUse",
          toolName: "mcp__github__create_issue",
          decision: "record",
          reason: "partial coverage fixture",
          createdAt: "2026-07-10T21:00:00.000Z",
          metadata: {
            ordinaryTelemetry: true,
            governedRewrite: { tool: "hub_invoke_tool", confidence: "exact", input: {} }
          }
        },
        {
          id: "adoption_partial_offer",
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          scope: "project",
          actorId: "agent_codex",
          surface: "codex",
          eventName: "PreToolUse",
          toolName: "mcp__github__create_issue",
          decision: "needs_approval",
          reason: "partial coverage fixture",
          createdAt: "2026-07-10T20:00:00.000Z",
          metadata: { harnessDecisionCategory: "ungoverned-external" }
        }
      ] satisfies HookEventRecord[];
      dataset.receipts = [
        {
          id: "adoption_partial_attempt",
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          toolName: "hub_invoke_tool",
          riskLevel: "external",
          inputHash: "adoption-partial-attempt",
          status: "planned",
          startedAt: "2026-07-10T22:00:00.000Z",
          metadata: { invocationId: "adoption_partial_invocation", attemptStage: "before_execution", surface: "codex" }
        },
        {
          id: "adoption_partial_final",
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          toolName: "hub_invoke_tool",
          riskLevel: "external",
          inputHash: "adoption-partial-final",
          status: "executed",
          startedAt: "2026-07-10T22:00:00.000Z",
          completedAt: "2026-07-10T22:00:01.000Z",
          metadata: { invocationId: "adoption_partial_invocation", finalizationStage: "final", surface: "codex" }
        }
      ] satisfies ToolCallReceipt[];

      class PartialCoverageStore extends InMemoryHubStore {
        override async countLedgerWindow() {
          return { hookEvents: 57_000, toolCallReceipts: 57_000 };
        }
      }

      const result = await handleMetricsCommand({
        command: "adoption",
        flags: { days: 7 },
        runtimeStore: new PartialCoverageStore(dataset),
        workspaceId: "ws_demo",
        projectId: "proj_serai"
      }) as {
        total: { routedRate: number | null; declinedRate: number | null };
        coverage: {
          rows: number;
          window: { start: string; end: string; days: number };
          observedSpan: { oldest: string | null; newest: string | null };
          complete: boolean;
        };
        humanLines: string[];
      };

      expect(result.total.routedRate).toBe(0.5);
      expect(result.total.declinedRate).toBe(0.5);
      expect(result.coverage).toEqual({
        rows: 4,
        window: { start: "2026-07-04T00:00:00.000Z", end: "2026-07-11T00:00:00.000Z", days: 7 },
        observedSpan: { oldest: "2026-07-10T20:00:00.000Z", newest: "2026-07-10T22:00:00.000Z" },
        complete: false
      });
      expect(result.humanLines).toContain(
        "coverage: rows=4 window=2026-07-04T00:00:00.000Z..2026-07-11T00:00:00.000Z (7d) observed=2026-07-10T20:00:00.000Z..2026-07-10T22:00:00.000Z complete=false"
      );
      expect(result.humanLines.some((line) => line.includes("routed_rate=50.0% declined=1 declined_rate=50.0%"))).toBe(true);
      expect(result.humanLines.some((line) => line.startsWith("! ADOPTION RATIO UNAVAILABLE:"))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses the ratio instead of dropping a catalog-matched miss its diet cannot classify", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-11T00:00:00.000Z"));
    try {
      const dataset = createDemoDataset();
      const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
      const at = "2026-07-10T21:00:00.000Z";
      // The demo catalog holds this tool, so a catalog read would count the call as a declined
      // miss (1 routed of 2). Without one it is unknown; 1/1 must not be published.
      dataset.hookEvents = [
        { id: "catalog_free_direct", ...scope, scope: "project", surface: "codex", eventName: "PostToolUse",
          toolName: "mcp__github__create_issue", decision: "record", reason: "fixture", createdAt: at, metadata: { ordinaryTelemetry: true } },
        { id: "catalog_free_offer", ...scope, scope: "project", surface: "codex", eventName: "PreToolUse",
          toolName: "mcp__github__create_issue", decision: "needs_approval", reason: "fixture", createdAt: at,
          metadata: { harnessDecisionCategory: "ungoverned-external" } }
      ] satisfies HookEventRecord[];
      const base = { ...scope, sessionId: "catalog-free-session", toolName: "hub_invoke_tool", riskLevel: "external" as const, startedAt: at };
      dataset.receipts = [
        { ...base, id: "catalog_free_attempt", inputHash: "catalog-free-attempt", status: "planned",
          metadata: { invocationId: "catalog_free_invocation", attemptStage: "before_execution", surface: "codex" } },
        { ...base, id: "catalog_free_final", inputHash: "catalog-free-final", status: "executed", completedAt: at,
          metadata: { invocationId: "catalog_free_invocation", finalizationStage: "final", surface: "codex" } }
      ] satisfies ToolCallReceipt[];
      const result = await handleMetricsCommand({
        command: "adoption", flags: { days: 7 }, runtimeStore: new InMemoryHubStore(dataset), ...scope
      }) as import("../src/handlers/metrics.js").HubAdoptionCliPayload;
      expect(result.total).toMatchObject({ classCounts: { routed: 1, declined: 0, unknown: 1 } });
      expect(result.total.routedRate).toBeNull();
      expect(result.total.declinedRate).toBeNull();
      expect(result.measurementGaps).toContain(
        "adoptionRatio: the tool catalog was not hydrated, so 1 external calls cannot be classified as declined or inexpressible"
      );
      expect(result.humanLines.some((line) => line.startsWith("! ADOPTION RATIO UNAVAILABLE:"))).toBe(true);
      expect(result.humanLines.join("\n")).not.toContain("routed_rate=100.0%");
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders a zero-receipt hydration gap loudly in JSON and human output", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-11T00:00:00.000Z"));
    try {
      const dataset = createDemoDataset();
      dataset.hookEvents = [{
        id: "adoption_zero_receipts_bypass",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        actorId: "agent_codex",
        surface: "codex",
        eventName: "PostToolUse",
        toolName: "Bash",
        decision: "record",
        reason: "zero-receipt regression",
        createdAt: "2026-07-10T00:00:00.000Z",
        metadata: { bypass: { bypassKind: "credential-bash", commandHead: "credential-helper" } }
      } satisfies HookEventRecord];
      dataset.receipts = [];

      const result = await handleMetricsCommand({
        command: "adoption",
        flags: { days: 7 },
        runtimeStore: new InMemoryHubStore(dataset),
        workspaceId: "ws_demo",
        projectId: "proj_serai"
      }) as {
        total: { bypassRate: number | null; routedRate: number | null };
        windowCoverage: { truncated: boolean | "unknown" };
        measurementGaps: string[];
        humanLines: string[];
      };

      expect(result.windowCoverage.truncated).toBe(false);
      expect(result.total.bypassRate).toBeNull();
      expect(result.total.routedRate).toBeNull();
      expect(result.measurementGaps).toContain(
        "adoptionRatio: receipts.available=0 while bypass/hook events exist — hydration incomplete or store degraded; ratio not computable"
      );
      expect(result.humanLines.some((line) => line.startsWith("! ADOPTION RATIO UNAVAILABLE:"))).toBe(true);
      // The label was renamed to tagged_bypass_proxy; the guard has to follow it, or a refused
      // rate rendered as 0.0% would pass unnoticed.
      const human = result.humanLines.join("\n");
      expect(human).toContain("routed_rate=n/a");
      expect(human).toContain("tagged_bypass_proxy=n/a");
      expect(human).not.toMatch(/(?:bypass_rate|tagged_bypass_proxy|routed_rate|declined_rate)=0\.0%/);
      // No governed receipt was retained, so shares of the population are not measurements either.
      expect(human).toContain("denominator coverage=n/a unknown share=n/a; unavailable");
      expect(JSON.stringify(result)).toContain('"bypassRate":null');
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders the human adoption funnel without --json", async () => {
    const result = await runHub(["adoption", "--workspace", "ws_demo", "--project", "proj_serai"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("adoption window=");
    expect(result.stdout).toContain("funnel: observed=");
    expect(result.stdout).toContain("bypass=");
  });
});

describe("metrics flag refusals never let the value pick the verdict", () => {
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
  const refuse = async (command: string, flags: Record<string, unknown>) => {
    const thrown = await Promise.resolve()
      .then(() => handleMetricsCommand({ command, flags, runtimeStore: new InMemoryHubStore(createDemoDataset()), ...scope }))
      .then(() => undefined, (error: unknown) => error);
    return asCliProblem(thrown);
  };

  it.each(["dim-503", "timeout"])("answers --dim %s without k=v as non-retryable", async (dim) => {
    const problem = await refuse("metrics:trend", { metric: "m", dim });
    expect(problem).toMatchObject({ retryable: false });
    expect(problem.code).not.toBe("backend_unavailable");
  });

  it.each(["metric-503", "timeout"])("answers --threshold %s without metric=drop as non-retryable", async (threshold) => {
    const problem = await refuse("metrics:guard", { threshold });
    expect(problem).toMatchObject({ retryable: false });
    expect(problem.code).not.toBe("backend_unavailable");
  });
});
