import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, InMemoryHubStore, SCRATCHPAD_LABEL_GUIDANCE } from "@serai/core";
import { z, type ZodRawShape } from "zod";
import type { DeferredToolEntry, ToolHandlerContext } from "../src/tool-loader.js";

process.env.SERAI_RUNTIME_MODE = "demo";
process.env.SERAI_STORE_PATH = "";
process.env.SUPABASE_URL = "";
process.env.NEXT_PUBLIC_SUPABASE_URL = "";
process.env.SUPABASE_SERVICE_ROLE_KEY = "";
process.env.SERAI_HUB_TOKEN_SECRET = "";
process.env.SUPABASE_JWT_SECRET = "";

const { toolLoader } = await import("../src/server-context.js");
const { registerRunsTools } = await import("../src/tools/runs.js");
const { registerScratchpadTools } = await import("../src/tools/scratchpad.js");
registerRunsTools();
registerScratchpadTools();

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex"
};

const INTAKE_CONTRACT_FIELDS = [
  "content",
  "kind",
  "face",
  "tool",
  "labels",
  "severity",
  "area",
  "title",
  "idempotencyKey"
] as const;
const MCP_ENVELOPE_FIELDS = ["workspaceId", "projectId", "actorId", "surface", "hubToken"] as const;
const INTAKE_RESPONSE_ENVELOPE_FIELDS = [
  "noteId",
  "canonicalNoteId",
  "outcome",
  "occurrenceCount",
  "firstSeenAt",
  "lastSeenAt",
  "similarOpen"
] as const;

function entry(name: string): DeferredToolEntry {
  const registered = toolLoader.getEntry(name);
  expect(registered, `tool ${name} is not registered with the loader`).toBeDefined();
  return registered!;
}

function parseInput(name: string, input: Record<string, unknown>): Record<string, unknown> {
  return z.object(entry(name).inputSchema as ZodRawShape).parse(input);
}

function handlerContext(store: InMemoryHubStore, input: Record<string, unknown>): ToolHandlerContext {
  return {
    dataset: store.snapshot(),
    store,
    scopedInput: input,
    rawInput: input
  };
}

async function invoke(
  store: InMemoryHubStore,
  name: string,
  input: Record<string, unknown>
): Promise<any> {
  const registered = entry(name);
  const parsed = parseInput(name, input);
  const response = await registered.inspectionHandler!(parsed, handlerContext(store, parsed));
  return JSON.parse(response.content[0].text);
}

function harnessReport() {
  return {
    schemaVersion: "harness-run-report.v1",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    sessionId: "session_mcp_intake",
    task: "exercise unified MCP intake",
    status: "succeeded",
    summary: "Harness intake route stayed stable.",
    receiptIds: [],
    changedFiles: ["apps/mcp-server/src/tools/scratchpad.ts"],
    checks: [{ command: "pnpm --filter @serai/mcp-server test", status: "passed" }],
    warnings: [],
    nextActions: [],
    safeOutput: { route: "hub_intake" },
    createdAt: "2026-07-24T13:59:00.000Z"
  };
}

afterEach(() => {
  delete process.env.SERAI_SCRATCHPAD_ENABLED;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("hub_intake MCP face", () => {
  it("registers in the scratchpad domain and pins contract fields in both directions", () => {
    expect(toolLoader.domainNames("scratchpad")).toContain("hub_intake");

    const actual = Object.keys(entry("hub_intake").inputSchema).sort();
    const contract = [...INTAKE_CONTRACT_FIELDS];
    const allowed = [...INTAKE_CONTRACT_FIELDS, ...MCP_ENVELOPE_FIELDS];
    expect(contract.filter((field) => !actual.includes(field))).toEqual([]);
    expect(actual.filter((field) => !allowed.includes(field as typeof allowed[number]))).toEqual([]);

    const parsed = parseInput("hub_intake", { ...SCOPE, content: "default face" });
    expect(parsed.face).toBe("scratchpad");
  });

  it("rejects an invalid kind at the MCP schema boundary", () => {
    expect(() => parseInput("hub_intake", {
      ...SCOPE,
      content: "invalid kind",
      kind: "optimization"
    })).toThrow(/Invalid enum value/);
  });

  it.each([
    { labels: Array.from({ length: 9 }, (_, index) => `component:label-${index}`) },
    { labels: [`component:${"x".repeat(31)}`] },
    { labels: ["CALLER_AUTHORED_INVALID_LABEL"] }
  ])("rejects invalid labels at the schema boundary without echoing authored values: %j", async ({ labels }) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot().scratchpadNotes.length;
    expect(SCRATCHPAD_LABEL_GUIDANCE).toContain("max 40 chars");
    expect(SCRATCHPAD_LABEL_GUIDANCE).toContain("at most 8 unique labels");
    await expect(invoke(store, "hub_intake", {
      ...SCOPE, content: "invalid label boundary", labels
    })).rejects.toMatchObject({
      issues: [{ code: "custom", path: ["labels"], message: SCRATCHPAD_LABEL_GUIDANCE }]
    });
    expect(labels.every((label) => !SCRATCHPAD_LABEL_GUIDANCE.includes(label))).toBe(true);
    expect(store.snapshot().scratchpadNotes).toHaveLength(before);
  });

  it("accepts the eight-unique-label and forty-character boundaries after deduplication", async () => {
    const labels = [`component:${"x".repeat(30)}`, ...Array.from({ length: 7 }, (_, index) => `team:label-${index}`)];
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await invoke(store, "hub_intake", {
      ...SCOPE, content: "valid label boundaries", labels: [...labels, ...labels]
    });
    expect(result.note.labels).toEqual(labels);
  });

  it("passes through every core envelope field plus similar-open and correlation data", async () => {
    // Content-key V2 collapses the tool-issue face per {kind, area, tool}, so two
    // reports for the same tool aggregate instead of creating a correlated pair.
    // Distinct explicit titles on the scratchpad face (with a tool for correlation)
    // exercise the same envelope + similar-open + correlation pass-through, mirroring
    // packages/core/test/scratchpad-similar-open.test.ts.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-24T14:00:00.000Z"));
    const store = new InMemoryHubStore(createDemoDataset());
    const first = await invoke(store, "hub_intake", {
      ...SCOPE,
      face: "scratchpad",
      title: "First MCP bootstrap symptom",
      area: "tool:mcp__serai_hub_session_start",
      tool: "mcp__serai_hub_session_start",
      content: "The first MCP bootstrap observation."
    });

    vi.setSystemTime(new Date("2026-07-24T14:01:00.000Z"));
    const correlated = await invoke(store, "hub_intake", {
      ...SCOPE,
      face: "scratchpad",
      title: "A distinct second MCP bootstrap symptom",
      area: "tool:mcp__serai_hub_session_start",
      tool: "mcp__serai_hub_session_start",
      content: "A distinct symptom from the same MCP bootstrap tool."
    });

    for (const field of INTAKE_RESPONSE_ENVELOPE_FIELDS) {
      expect(correlated).toHaveProperty(field);
    }
    expect(correlated).toMatchObject({
      noteId: correlated.note.id,
      canonicalNoteId: correlated.note.id,
      outcome: "created",
      occurrenceCount: 1,
      firstSeenAt: correlated.note.firstSeenAt,
      lastSeenAt: correlated.note.lastSeenAt,
      relatedNoteIds: [first.noteId]
    });
    expect(correlated.similarOpen).toContainEqual(expect.objectContaining({
      id: first.noteId,
      occurrenceCount: 1
    }));
    expect(correlated.note.relatedNoteIds).toEqual([first.noteId]);
  });

  it("aggregates same-tool tool-issue reports under the V3 per-tool-and-body identity", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-24T14:00:00.000Z"));
    const store = new InMemoryHubStore(createDemoDataset());
    const first = await invoke(store, "hub_intake", {
      ...SCOPE,
      face: "tool-issue",
      tool: "mcp__serai_hub_session_start",
      content: "The first MCP bootstrap observation."
    });

    vi.setSystemTime(new Date("2026-07-24T14:01:00.000Z"));
    const repeat = await invoke(store, "hub_intake", {
      ...SCOPE,
      face: "tool-issue",
      tool: "mcp__serai_hub_session_start",
      // Verbatim repeat of the first report: the V3 content key hashes the tool
      // facet AND the normalized body, so only an identical body aggregates.
      content: "The first MCP bootstrap observation.",
      idempotencyKey: "mcp-tool-issue-second-report"
    });

    expect(repeat.canonicalNoteId).toBe(first.noteId);
    expect(["aggregated", "replayed"]).toContain(repeat.outcome);
    expect(repeat.receipt).toMatchObject({ toolName: "hub_report_tool_issue" });
  });

  it("keeps a different tool-issue body under the same tool as its own canonical note", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-24T14:00:00.000Z"));
    const store = new InMemoryHubStore(createDemoDataset());
    const first = await invoke(store, "hub_intake", {
      ...SCOPE,
      face: "tool-issue",
      tool: "mcp__serai_hub_session_start",
      content: "The first MCP bootstrap observation."
    });

    vi.setSystemTime(new Date("2026-07-24T14:01:00.000Z"));
    const distinct = await invoke(store, "hub_intake", {
      ...SCOPE,
      face: "tool-issue",
      tool: "mcp__serai_hub_session_start",
      content: "A distinct symptom from the same MCP bootstrap tool.",
      idempotencyKey: "mcp-tool-issue-distinct-report"
    });

    expect(distinct.canonicalNoteId).not.toBe(first.noteId);
    expect(distinct.canonicalNoteId).toBe(distinct.note.id);
    expect(distinct.outcome).toBe("created");
    expect(distinct.occurrenceCount).toBe(1);
    expect(distinct.receipt).toMatchObject({ toolName: "hub_report_tool_issue" });
  });

  it("replays an idempotency key without bumping occurrenceCount", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const input = {
      ...SCOPE,
      content: "Replay-safe MCP intake.",
      labels: ["reliability"],
      idempotencyKey: "mcp-intake-replay-contract"
    };
    const first = await invoke(store, "hub_intake", input);
    const replayed = await invoke(store, "hub_intake", input);

    expect(first).toMatchObject({ outcome: "created", occurrenceCount: 1 });
    expect(replayed).toMatchObject({
      noteId: first.noteId,
      canonicalNoteId: first.canonicalNoteId,
      outcome: "replayed",
      occurrenceCount: 1
    });
  });

  it("keeps scratchpad and tool-issue aliases on the same intake repository seam", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const intake = vi.spyOn(store, "intakeScratchpadNote");

    await invoke(store, "hub_intake", {
      ...SCOPE,
      content: "Unified face call.",
      labels: ["tooling"],
      idempotencyKey: "unified-face-call"
    });
    await invoke(store, "hub_scratchpad_write", {
      ...SCOPE,
      body: "Legacy scratchpad alias call.",
      labels: ["tooling"],
      idempotencyKey: "scratchpad-alias-call"
    });
    await invoke(store, "hub_report_tool_issue", {
      ...SCOPE,
      toolName: "mcp__fixture_tool",
      report: "Legacy tool issue alias call.",
      labels: ["integration"],
      idempotencyKey: "tool-issue-alias-call"
    });

    expect(intake).toHaveBeenCalledTimes(3);
    expect(intake.mock.calls.map(([request]) => request.record.labels)).toEqual([
      ["tooling"],
      ["tooling"],
      ["integration"]
    ]);
  });

  it("routes harness-report through the existing MCP harness ingestion path unchanged", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-24T14:00:00.000Z"));
    const report = harnessReport();
    const store = new InMemoryHubStore(createDemoDataset());
    const existing = await invoke(
      store,
      "hub_ingest_harness_run_report",
      { ...SCOPE, report, idempotencyKey: "harness-route-parity" }
    );
    const unified = await invoke(
      store,
      "hub_intake",
      {
        ...SCOPE,
        face: "harness-report",
        content: JSON.stringify(report),
        idempotencyKey: "harness-route-parity"
      }
    );

    expect(unified).toEqual(existing);
    expect(unified.receipt.toolName).toBe("hub_ingest_harness_run_report");
  });

  it("exposes shared list DTO filters without dropping legacy scope evidence", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-24T12:00:00.000Z"));
    const store = new InMemoryHubStore(createDemoDataset());
    await invoke(store, "hub_intake", {
      ...SCOPE,
      content: "Recurring performance observation.",
      labels: ["performance", "component:mcp"],
      severity: "high",
      area: "mcp-intake"
    });
    vi.setSystemTime(new Date("2026-07-24T13:00:00.000Z"));
    await invoke(store, "hub_intake", {
      ...SCOPE,
      content: "Recurring performance observation.",
      labels: ["performance", "component:mcp"],
      severity: "high",
      area: "mcp-intake"
    });
    await invoke(store, "hub_intake", {
      ...SCOPE,
      face: "tool-issue",
      tool: "mcp__other_tool",
      content: "A tool issue excluded by the face filter.",
      labels: ["performance"],
      severity: "high"
    });

    const listed = await invoke(store, "hub_scratchpad_list", {
      ...SCOPE,
      face: "scratchpad",
      labels: ["performance", "component:mcp"],
      severity: "high",
      minOccurrenceCount: 2,
      updatedSince: "2026-07-24T12:30:00.000Z",
      canonicalOnly: true
    });

    expect(listed.scratchpad).toHaveLength(1);
    expect(listed.scratchpad[0]).toMatchObject({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      face: "scratchpad",
      labels: ["component:mcp", "performance"],
      severity: "high",
      occurrenceCount: 2
    });
    expect(listed.scratchpad[0]).not.toHaveProperty("body");
  });
});
