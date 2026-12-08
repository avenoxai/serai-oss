import { afterEach, describe, expect, it, vi } from "vitest";

// Functional handler tests for the scratchpad MCP tools: pull each deferred handler
// out of the toolLoader and invoke it against the demo runtime store — the same wiring
// hub_load_tools("scratchpad") materializes for a live MCP client. Demo mode must be set
// BEFORE the server-context import constructs the runtime store.
process.env.SERAI_RUNTIME_MODE = "demo";
process.env.SERAI_STORE_PATH = "";
process.env.SUPABASE_URL = "";
process.env.NEXT_PUBLIC_SUPABASE_URL = "";
process.env.SUPABASE_SERVICE_ROLE_KEY = "";
process.env.SERAI_HUB_TOKEN_SECRET = "";
process.env.SUPABASE_JWT_SECRET = "";

const {
  createScratchpadNote,
  pendingScratchpadAudit,
  SCRATCHPAD_METADATA_KEY_LIMIT,
  SCRATCHPAD_METADATA_STRING_LIMIT
} = await import("@serai/core");
const { getRuntimeStore, mcpToolError, toolLoader } = await import("../src/server-context.js");
const { GENERIC_MCP_TOOL_ERROR } = await import("../src/errors.js");
const runtimeStore = getRuntimeStore();
const { registerScratchpadTools } = await import("../src/tools/scratchpad.js");
registerScratchpadTools();

async function invoke(name: string, input: Record<string, unknown>): Promise<any> {
  const response = await invokeRaw(name, input);
  return JSON.parse(response.content[0].text);
}

async function invokeRaw(name: string, input: Record<string, unknown>): Promise<any> {
  const entry = toolLoader.getEntry(name);
  expect(entry, `tool ${name} is not registered with the loader`).toBeDefined();
  return entry!.handler(input);
}

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

afterEach(() => {
  delete process.env.SERAI_SCRATCHPAD_ENABLED;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("scratchpad MCP tools", () => {
  it("registers write, tool issue report, list, get, and resolve as deferred members of the scratchpad domain", () => {
    const names = toolLoader.domainNames("scratchpad");
    expect(names).toContain("hub_scratchpad_write");
    expect(names).toContain("hub_report_tool_issue");
    expect(names).toContain("hub_scratchpad_list");
    expect(names).toContain("hub_scratchpad_get");
    expect(names).toContain("hub_scratchpad_resolve");
  });

  it("writes a note stamped with surface + runtime family and lists it back", async () => {
    const written = await invoke("hub_scratchpad_write", {
      ...SCOPE,
      surface: "codex",
      kind: "improvement",
      area: "approvals",
      body: "Let agents batch-approve low-risk gates."
    });
    expect(written.note).toMatchObject({
      kind: "improvement",
      area: "approvals",
      status: "open",
      surface: "codex",
      runtimeFamily: "coding-agent",
      body: "Let agents batch-approve low-risk gates."
    });
    expect(Object.keys(written).sort()).toEqual(["note", "receipt"]);
    expect(written.note.contentKey).toMatch(/^[a-f0-9]{64}$/);
    expect(written.note.occurrenceCount).toBe(1);
    expect(written.receipt.toolName).toBe("hub_scratchpad_write");

    const listed = await invoke("hub_scratchpad_list", { ...SCOPE, kind: "improvement" });
    const match = (listed.scratchpad as Array<Record<string, unknown>>).find((note) => note.id === written.note.id);
    expect(match).toBeDefined();
    expect(match).toMatchObject({ surface: "codex", kind: "improvement" });
  });

  it("warns when the bound actor cannot write on the requested surface", async () => {
    const written = await invoke("hub_scratchpad_write", {
      ...SCOPE,
      surface: "claude-code",
      body: "Surface adjustment must be visible in the write envelope."
    });
    expect(written.note.metadata.surfaceAdjusted).toMatchObject({ from: "claude-code", to: "codex" });
    expect(written.warning).toMatch(/surface adjusted to codex/);
  });

  it("reports an MCP-qualified tool name without constraining it to an enum", async () => {
    const reported = await invoke("hub_report_tool_issue", {
      ...SCOPE,
      surface: "codex",
      toolName: "mcp__serai_hub_session_start",
      report: "SERAI_HUB_TOKEN was missing during MCP bootstrap."
    });

    expect(reported.issue).toMatchObject({
      kind: "bug",
      area: "tool:mcp__serai_hub_session_start",
      severity: "medium",
      metadata: {
        reportKind: "tool-issue",
        toolName: "mcp__serai_hub_session_start"
      }
    });
    expect(Object.keys(reported).sort()).toEqual(["issue", "receipt"]);
    expect(reported.issue.contentKey).toMatch(/^[a-f0-9]{64}$/);
    expect(reported.issue.occurrenceCount).toBe(1);
    expect(reported.receipt.toolName).toBe("hub_report_tool_issue");
  });

  it("returns a committed-error envelope and records a failed diagnostic receipt when the primary receipt append fails", async () => {
    const secret = "sk-FAKE_TEST_TOKEN_receipt_xxxxxxxxxxxxx";
    const rawNoteMarker = "RAW_NOTE_BODY_MARKER_receipt_append";
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(runtimeStore, "appendReceipt").mockImplementationOnce(() => {
      throw new Error(`provider echoed ${rawNoteMarker}; password=${secret}`);
    });
    const beforeReceipts = runtimeStore.snapshot().receipts.length;

    const response = await invokeRaw("hub_scratchpad_write", {
      ...SCOPE,
      surface: "codex",
      kind: "bug",
      area: "mcp-intake",
      body: rawNoteMarker
    });
    const written = JSON.parse(response.content[0].text);

    expect(response.isError).toBe(true);
    expect(response.structuredContent).toEqual(written);
    expect(written).toMatchObject({
      error: "scratchpad_receipt_append_failed",
      requestedTool: "hub_scratchpad_write",
      diagnosticRef: expect.any(String),
      commitState: "committed",
      receiptState: "unavailable",
      diagnosticReceiptState: "recorded",
      retryable: false,
      note: { body: rawNoteMarker },
      receipt: null,
      diagnosticReceipt: {
        id: expect.any(String),
        toolName: "hub_scratchpad_write",
        status: "failed",
        metadata: {
          errorCode: "scratchpad_receipt_append_failed",
          failurePhase: "receipt",
          commitState: "committed",
          receiptState: "unavailable"
        }
      }
    });
    expect(written.diagnosticRef).toBe(written.diagnosticReceipt.id);
    // The AGENT payload stays sanitized: fixed message + diagnosticRef, no provider text.
    expect(JSON.stringify(written)).not.toContain(secret);
    expect(JSON.stringify(written)).not.toContain("provider echoed");
    // The SERVER log must carry the raw cause. The agent is told to check server logs, so
    // logging only the sanitized constant would leave the cause existing nowhere
    // (errors.ts logRawMcpToolError contract). Secret-shaped substrings are still redacted.
    const logged = stderr.mock.calls.flat().join(" ");
    expect(logged).not.toContain(secret);
    expect(logged).toContain(written.diagnosticRef);
    expect(logged, "the raw provider cause must reach the server log").toContain("provider echoed");
    expect(pendingScratchpadAudit(
      runtimeStore.snapshot().scratchpadNotes.find((note) => note.id === written.note.id)!
    )).toMatchObject({ status: "pending" });
    expect(runtimeStore.snapshot().receipts.slice(beforeReceipts)).toContainEqual(
      expect.objectContaining({
        id: written.diagnosticRef,
        toolName: "hub_scratchpad_write",
        status: "failed"
      })
    );
  });

  it("keeps committed-error diagnostics honest when both primary and diagnostic receipt persistence fail", async () => {
    const rawNoteMarker = "RAW_NOTE_BODY_MARKER_double_receipt_failure";
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(runtimeStore, "appendReceipt").mockImplementation(() => {
      throw new Error(`receipt provider echoed ${rawNoteMarker}`);
    });

    const response = await invokeRaw("hub_scratchpad_write", {
      ...SCOPE,
      surface: "codex",
      body: rawNoteMarker
    });
    const written = JSON.parse(response.content[0].text);

    expect(response.isError).toBe(true);
    expect(written).toMatchObject({
      error: "scratchpad_receipt_append_failed",
      diagnosticRef: expect.any(String),
      commitState: "committed",
      receiptState: "unavailable",
      diagnosticReceiptState: "unavailable",
      retryable: false,
      note: { body: rawNoteMarker },
      receipt: null
    });
    expect(written).not.toHaveProperty("diagnosticReceipt");
    // Even when BOTH receipt writes fail, the server log still carries the raw cause —
    // that is the only channel left for an operator to see why.
    expect(stderr.mock.calls.flat().join(" ")).toContain("receipt provider echoed");
    expect(pendingScratchpadAudit(
      runtimeStore.snapshot().scratchpadNotes.find((note) => note.id === written.note.id)!
    )).toMatchObject({ status: "pending" });
  });

  it("defaults missing note facets and derives the title from the trimmed body", async () => {
    const written = await invoke("hub_scratchpad_write", {
      ...SCOPE,
      surface: "codex",
      body: "  First line becomes the title\nSecond line stays in the body."
    });

    expect(written.note).toMatchObject({
      kind: "friction",
      status: "open",
      title: "First line becomes the title",
      body: "First line becomes the title\nSecond line stays in the body."
    });
  });

  it("rejects unbounded metadata through both write faces before persistence", async () => {
    const nested: Record<string, unknown> = {};
    let cursor = nested;
    for (let depth = 0; depth < 10_000; depth += 1) {
      const next: Record<string, unknown> = {};
      cursor.next = next;
      cursor = next;
    }

    await expect(
      invoke("hub_scratchpad_write", {
        ...SCOPE,
        surface: "codex",
        body: "Reject deep metadata.",
        metadata: nested
      })
    ).rejects.toThrow(/metadata.*nested container levels/i);
    await expect(
      invoke("hub_report_tool_issue", {
        ...SCOPE,
        surface: "codex",
        toolName: "mcp__test",
        report: "Reject deep metadata.",
        metadata: nested
      })
    ).rejects.toThrow(/metadata.*nested container levels/i);
  });

  it.each([
    ["hub_scratchpad_write", { body: "Reject wide metadata." }],
    ["hub_report_tool_issue", { toolName: "mcp__test", report: "Reject wide metadata." }]
  ])("streams top-level metadata bounds before Zod can invoke a late getter for %s", async (toolName, fields) => {
    const metadata: Record<string, unknown> = {};
    for (let index = 0; index <= SCRATCHPAD_METADATA_KEY_LIMIT; index += 1) {
      metadata[`key_${String(index).padStart(3, "0")}`] = index;
    }
    let getterCalls = 0;
    Object.defineProperty(metadata, "late_getter", {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error("late getter executed");
      }
    });

    await expect(invoke(toolName, {
      ...SCOPE,
      surface: "codex",
      ...fields,
      metadata
    })).rejects.toThrow(/metadata.*total object keys/i);
    expect(getterCalls).toBe(0);
  });

  it.each([
    ["hub_scratchpad_write", { body: "Reject proxy metadata." }],
    ["hub_report_tool_issue", { toolName: "mcp__test", report: "Reject proxy metadata." }]
  ])("rejects metadata proxies before Zod invokes reflective traps for %s", async (toolName, fields) => {
    let trapCalls = 0;
    const metadata = new Proxy({}, {
      getPrototypeOf() {
        trapCalls += 1;
        throw new Error("getPrototypeOf trap executed");
      },
      ownKeys() {
        trapCalls += 1;
        throw new Error("ownKeys trap executed");
      }
    });

    await expect(invoke(toolName, {
      ...SCOPE,
      surface: "codex",
      ...fields,
      metadata
    })).rejects.toThrow(/metadata.*proxy/i);
    expect(trapCalls).toBe(0);
  });

  it("filters listed notes by area, surface, status, and limit", async () => {
    vi.useFakeTimers();
    const area = "mcp-scratchpad-filter-test";
    vi.setSystemTime(new Date("2026-06-21T12:00:00.000Z"));
    const first = await invoke("hub_scratchpad_write", {
      ...SCOPE,
      surface: "codex",
      kind: "bug",
      status: "triaged",
      area,
      title: "First filtered fixture",
      body: "First filtered note."
    });
    vi.setSystemTime(new Date("2026-06-21T12:00:01.000Z"));
    const second = await invoke("hub_scratchpad_write", {
      ...SCOPE,
      surface: "codex",
      kind: "bug",
      status: "triaged",
      area,
      title: "Second filtered fixture",
      body: "Second filtered note."
    });
    vi.setSystemTime(new Date("2026-06-21T12:00:02.000Z"));
    await invoke("hub_scratchpad_write", {
      ...SCOPE,
      actorId: "agent_claude_code",
      surface: "mcp",
      kind: "bug",
      status: "triaged",
      area,
      title: "Wrong surface fixture",
      body: "Wrong surface note."
    });

    const listed = await invoke("hub_scratchpad_list", {
      ...SCOPE,
      surface: "codex",
      kind: "bug",
      status: "triaged",
      area,
      limit: 1
    });

    expect(listed.scratchpad).toHaveLength(1);
    expect(listed.scratchpad[0].id).toBe(second.note.id);
    expect(listed.scratchpad[0].id).not.toBe(first.note.id);
  });

  it("paginates more than 200 notes without gaps or duplicates", async () => {
    const area = "mcp-scratchpad-pagination-test";
    const seededIds = new Set<string>();
    for (let index = 0; index < 451; index += 1) {
      const { record } = createScratchpadNote({
        dataset: runtimeStore.snapshot(),
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        actorId: SCOPE.actorId,
        surface: "codex",
        area,
        body: `Pagination fixture ${index}.`,
        now: new Date(Date.UTC(2026, 5, 22, 0, 0, 0, Math.floor(index / 3))).toISOString()
      });
      runtimeStore.appendScratchpadNote(record);
      seededIds.add(record.id);
    }

    const expectedIds = runtimeStore.snapshot().scratchpadNotes
      .filter((note) => note.area === area)
      .sort((left, right) =>
        Date.parse(right.updatedAt) - Date.parse(left.updatedAt)
        || left.id.localeCompare(right.id)
      )
      .map((note) => note.id);

    const traversedIds: string[] = [];
    let cursor: string | undefined;
    const pageSizes: number[] = [];
    do {
      const page = await invoke("hub_scratchpad_list", {
        ...SCOPE,
        area,
        limit: 200,
        ...(cursor ? { cursor } : {})
      });
      pageSizes.push(page.scratchpad.length);
      traversedIds.push(...page.scratchpad.map((note: { id: string }) => note.id));
      if (page.hasMore) {
        expect(page.nextCursor).toEqual(expect.any(String));
        cursor = page.nextCursor;
      } else {
        expect(page.nextCursor).toBeUndefined();
        cursor = undefined;
      }
    } while (cursor);

    expect(pageSizes).toEqual([200, 200, 51]);
    expect(traversedIds).toEqual(expectedIds);
    expect(new Set(traversedIds)).toEqual(seededIds);
    expect(new Set(traversedIds).size).toBe(451);

    const legacyUnbounded = await invoke("hub_scratchpad_list", { ...SCOPE, area });
    expect(legacyUnbounded.scratchpad.map((note: { id: string }) => note.id)).toEqual(expectedIds);
    expect(legacyUnbounded.hasMore).toBe(false);
    expect(legacyUnbounded.nextCursor).toBeUndefined();
  });

  it("pages precise update timestamps in newest-first order without skipping older notes", async () => {
    const area = "mcp-scratchpad-precise-pagination";
    const timestamps = [
      "2026-06-22T00:00:00.000100+00:00",
      "2026-06-22T00:00:00.000500Z",
      "2026-06-22T02:00:00.000500+02:00",
      "2026-06-22T00:00:00.000900Z",
      "Mon, 22 Jun 2026 00:00:00 GMT"
    ];
    for (const [index, updatedAt] of timestamps.entries()) {
      const { record } = createScratchpadNote({
        dataset: runtimeStore.snapshot(),
        ...SCOPE,
        surface: "codex",
        area,
        body: `Precise pagination fixture ${index}.`,
        now: updatedAt
      });
      runtimeStore.appendScratchpadNote({ ...record, id: `precise-note-${index}` });
    }
    const ids: string[] = [];
    let cursor: string | undefined;
    for (let index = 0; index < timestamps.length; index += 1) {
      const page = await invoke("hub_scratchpad_list", { ...SCOPE, area, limit: 1, cursor });
      expect(page.scratchpad).toHaveLength(1);
      ids.push(page.scratchpad[0].id);
      expect(page.hasMore).toBe(index < timestamps.length - 1);
      cursor = page.nextCursor;
    }
    expect(cursor).toBeUndefined();
    expect(ids).toEqual(["precise-note-3", "precise-note-1", "precise-note-2", "precise-note-0", "precise-note-4"]);
  });

  it("rejects malformed cursors and cursors reused with different filters", async () => {
    await expect(invoke("hub_scratchpad_list", {
      ...SCOPE,
      area: "mcp-scratchpad-invalid-cursor",
      cursor: "not-a-valid-cursor"
    })).rejects.toThrow(/Invalid scratchpad cursor/);

    const area = "mcp-scratchpad-cursor-binding";
    for (let index = 0; index < 2; index += 1) {
      const { record } = createScratchpadNote({
        dataset: runtimeStore.snapshot(),
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        actorId: SCOPE.actorId,
        surface: "codex",
        area,
        body: `Cursor binding fixture ${index}.`,
        now: new Date(Date.UTC(2026, 5, 22, 1, 0, 0, index)).toISOString()
      });
      runtimeStore.appendScratchpadNote(record);
    }
    const firstPage = await invoke("hub_scratchpad_list", { ...SCOPE, area, limit: 1 });
    expect(firstPage.hasMore).toBe(true);
    await expect(invoke("hub_scratchpad_list", {
      ...SCOPE,
      area: `${area}-different`,
      limit: 1,
      cursor: firstPage.nextCursor
    })).rejects.toThrow(/Invalid scratchpad cursor/);
  });

  it("reads an exact scoped note with its full body and metadata", async () => {
    const written = await invoke("hub_scratchpad_write", {
      ...SCOPE,
      surface: "codex",
      kind: "improvement",
      area: "mcp-scratchpad-get-test",
      body: "Exact lookup preserves the full scratchpad body.",
      metadata: { source: "contract-test", sequence: 7 }
    });

    const fetched = await invoke("hub_scratchpad_get", {
      ...SCOPE,
      noteId: written.note.id
    });
    expect(fetched.note).toMatchObject({
      id: written.note.id,
      body: "Exact lookup preserves the full scratchpad body.",
      metadata: { source: "contract-test", sequence: 7 }
    });

    await expect(invoke("hub_scratchpad_get", {
      ...SCOPE,
      noteId: "note_missing"
    })).rejects.toThrow(/was not found in the requested scope/);

    const { record: otherProjectNote } = createScratchpadNote({
      dataset: runtimeStore.snapshot(),
      workspaceId: SCOPE.workspaceId,
      projectId: "proj_other",
      actorId: SCOPE.actorId,
      surface: "codex",
      area: "mcp-scratchpad-get-test",
      body: "This note belongs to another project."
    });
    runtimeStore.appendScratchpadNote(otherProjectNote);
    await expect(invoke("hub_scratchpad_get", {
      ...SCOPE,
      noteId: otherProjectNote.id
    })).rejects.toThrow(/was not found in the requested scope/);
  });

  it("returns a non-retryable scoped-miss envelope for an absent note", async () => {
    let failure: unknown;
    try {
      await invokeRaw("hub_scratchpad_get", { ...SCOPE, noteId: "note_absent_from_scope" });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(Error);
    const response = mcpToolError(failure, "hub_scratchpad_get");
    expect(response).toMatchObject({
      isError: true,
      structuredContent: {
        ok: false,
        code: "RESOURCE_NOT_IN_SCOPE",
        category: "stale_catalog",
        message: GENERIC_MCP_TOOL_ERROR,
        retryable: false,
        doNotRetrySameRoute: true
      }
    });
    expect(response.content[0]?.text).not.toContain("note_absent_from_scope");
  });

  it("rejects a blank body with the core validation message", async () => {
    await expect(
      invoke("hub_scratchpad_write", { ...SCOPE, surface: "codex", body: "   " })
    ).rejects.toThrow(/A scratchpad note requires a non-empty body\./);
  });

  it("rejects oversized write and tool-issue inputs at the MCP boundary", async () => {
    await expect(invoke("hub_scratchpad_write", {
      ...SCOPE,
      surface: "codex",
      body: "x".repeat(32_769)
    })).rejects.toThrow(/body must contain at most 32768 UTF-16 code units/);

    await expect(invoke("hub_report_tool_issue", {
      ...SCOPE,
      surface: "codex",
      toolName: "t".repeat(257),
      report: "bounded report"
    })).rejects.toThrow(/toolName must contain at most 256 UTF-16 code units/);
  });

  it("refuses to write when the feature is disabled via env", async () => {
    process.env.SERAI_SCRATCHPAD_ENABLED = "0";
    await expect(
      invoke("hub_scratchpad_write", { ...SCOPE, surface: "codex", body: "should not persist" })
    ).rejects.toThrow(/disabled/);
  });

  it("requires a bound actor to write", async () => {
    await expect(
      invoke("hub_scratchpad_write", { workspaceId: "ws_demo", projectId: "proj_serai", surface: "codex", body: "no actor" })
    ).rejects.toThrow(/actorId/);
  });

  it("resolves a note by id with a reason and a hub_scratchpad_resolve receipt", async () => {
    const written = await invoke("hub_scratchpad_write", {
      ...SCOPE, surface: "codex", kind: "bug", area: "mcp-resolve-test", body: "MCP resolve target."
    });
    expect(written.note.status).toBe("open");

    const resolved = await invoke("hub_scratchpad_resolve", {
      ...SCOPE, noteId: written.note.id, reason: "fixed and verified"
    });
    expect(resolved.note.id).toBe(written.note.id);
    expect(resolved.note.status).toBe("resolved");
    expect(resolved.note.metadata.resolution).toMatchObject({
      by: "agent_codex",
      status: "resolved",
      reason: "fixed and verified"
    });
    expect(resolved.receipt.toolName).toBe("hub_scratchpad_resolve");

    // The resolved note drops out of an open-only list and shows up in a resolved list.
    const open = await invoke("hub_scratchpad_list", { ...SCOPE, status: "open", area: "mcp-resolve-test" });
    expect((open.scratchpad as Array<{ id: string }>).some((note) => note.id === written.note.id)).toBe(false);
    const closed = await invoke("hub_scratchpad_list", { ...SCOPE, status: "resolved", area: "mcp-resolve-test" });
    expect((closed.scratchpad as Array<{ id: string }>).some((note) => note.id === written.note.id)).toBe(true);
  });

  it("bounds resolution reasons at the MCP schema edge without changing rejected notes", async () => {
    const rejected = await invoke("hub_scratchpad_write", {
      ...SCOPE,
      surface: "codex",
      area: "mcp-resolve-reason-bounds",
      body: "Oversized reason target."
    });
    await expect(invoke("hub_scratchpad_resolve", {
      ...SCOPE,
      noteId: rejected.note.id,
      reason: "x".repeat(1_000_000)
    })).rejects.toThrow(/reason.*4096 UTF-16 code units/i);
    const stillOpen = await invoke("hub_scratchpad_list", {
      ...SCOPE,
      status: "open",
      area: "mcp-resolve-reason-bounds"
    });
    expect((stillOpen.scratchpad as Array<{ id: string }>).some((note) => note.id === rejected.note.id)).toBe(true);

    const edge = await invoke("hub_scratchpad_write", {
      ...SCOPE,
      surface: "codex",
      area: "mcp-resolve-reason-bounds",
      body: "Edge-valid reason target."
    });
    const reason = "r".repeat(SCRATCHPAD_METADATA_STRING_LIMIT);
    const resolved = await invoke("hub_scratchpad_resolve", {
      ...SCOPE,
      noteId: edge.note.id,
      reason
    });
    expect(resolved.note.status).toBe("resolved");
    expect(resolved.note.metadata.resolution.reason).toContain("[truncated]");
  });

  it("requires a bound actor to resolve", async () => {
    const written = await invoke("hub_scratchpad_write", { ...SCOPE, surface: "codex", body: "needs an actor to resolve" });
    await expect(
      invoke("hub_scratchpad_resolve", { workspaceId: "ws_demo", projectId: "proj_serai", noteId: written.note.id })
    ).rejects.toThrow(/actorId/);
  });
});


describe("scratchpad active history selectors", () => {
  it("hides closed notes by default while retaining exact reads and invalidating cursors across history selectors", async () => {
    const area = "active-history-selector-test";
    for (const status of ["open", "triaged", "resolved", "wontfix"] as const) {
      const result = runtimeStore.createScratchpadNote({ dataset: runtimeStore.snapshot(), ...SCOPE, surface: "codex", area, status, body: `history selector ${status}` });
      if (status === "resolved") {
        expect((await invoke("hub_scratchpad_get", { ...SCOPE, noteId: result.record.id })).note.status).toBe("resolved");
      }
    }
    const active = await invoke("hub_scratchpad_list", { ...SCOPE, area });
    expect(active.scratchpad.map((n: { status: string }) => n.status).sort()).toEqual(["open", "triaged"]);
    expect((await invoke("hub_scratchpad_list", { ...SCOPE, area, status: "all" })).scratchpad).toHaveLength(4);
    const page = await invoke("hub_scratchpad_list", { ...SCOPE, area, limit: 1 });
    expect(page.nextCursor).toBeTruthy();
    expect((await invoke("hub_scratchpad_list", { ...SCOPE, area, status: "active", limit: 1, cursor: page.nextCursor })).scratchpad).toHaveLength(1);
    await expect(invoke("hub_scratchpad_list", { ...SCOPE, area, status: "all", limit: 1, cursor: page.nextCursor })).rejects.toThrow(/cursor/i);
  });
});
