import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  createScratchpadNote,
  defaultsForSurface,
  isScratchpadEnabled,
  isScratchpadListStatus,
  listScratchpadNotes,
  listScratchpadNotesForScope,
  resolveScratchpadNote,
  reportToolIssue,
  scratchpadSessionStartNote,
  SCRATCHPAD_ACTIVE_QUEUE_SDK_IMPACT,
  SCRATCHPAD_METADATA_ARRAY_ITEM_LIMIT,
  SCRATCHPAD_METADATA_DEPTH_LIMIT,
  SCRATCHPAD_METADATA_KEY_LIMIT,
  SCRATCHPAD_METADATA_STRING_LIMIT,
  SCRATCHPAD_METADATA_UTF8_BYTE_LIMIT,
  SCRATCHPAD_NOTE_KINDS,
  SCRATCHPAD_RESOLVE_TOOL,
  SCRATCHPAD_WRITE_TOOL,
  TESTING_STAGE_OFF,
  TOOL_ISSUE_REPORT_TOOL,
} from "../src/index.js";
import { buildSearchableRecords, retrievalRecordAclStamp } from "../src/retrieval/records.js";
import { buildRetrievalDocumentEmbeddingRequest } from "../src/retrieval/embedding-keys.js";
import type { HubDataset } from "../src/index.js";
import { InMemoryHubStore, JsonlHubStore, SqliteHubStore } from "../src/store.js";

const NOW = "2026-06-15T12:00:00.000Z";

function freshDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.scratchpadNotes = [];
  dataset.receipts = [];
  return dataset;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("createScratchpadNote", () => {
  it("redacts secret-looking note text before persistence and embedding assembly", () => {
    const dataset = freshDataset();
    const fakeToken = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    const { record } = createScratchpadNote({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      area: `auth-${fakeToken}`,
      title: `Rotate ${fakeToken}`,
      body: `Observed leaked token ${fakeToken}`,
      now: NOW
    });
    dataset.scratchpadNotes.push(record);

    expect(JSON.stringify(record)).not.toContain(fakeToken);
    const searchable = buildSearchableRecords(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    }).find((item) => item.sourceId === record.id);
    expect(searchable).toBeDefined();
    expect(JSON.stringify(buildRetrievalDocumentEmbeddingRequest(searchable!))).not.toContain(fakeToken);
  });

  it("stamps provenance and sensible defaults, returning an executed write receipt", () => {
    const dataset = freshDataset();
    const actor = dataset.actors.find((item) => item.id === "agent_codex" && item.workspaceId === "ws_demo");
    expect(actor).toBeDefined();

    const { record, receipt } = createScratchpadNote({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      body: "Approval gate latency makes the loop painful.",
      now: NOW
    });

    expect(record.kind).toBe("friction");
    expect(record.status).toBe("open");
    expect(record.surface).toBe("codex");
    expect(record.metadata?.surfaceAdjusted).toBeUndefined();
    expect(record.runtimeFamily).toBe(actor!.runtimeFamily ?? defaultsForSurface("codex").family);
    expect(record.createdBy).toBe("agent_codex");
    expect(record.ownerId).toBe(actor!.ownerId);
    expect(record.scope).toBe("project");
    expect(record.projectId).toBe("proj_serai");
    expect(record.title).toBe("Approval gate latency makes the loop painful.");
    expect(record.body).toBe("Approval gate latency makes the loop painful.");
    expect(record.createdAt).toBe(NOW);
    expect(record.updatedAt).toBe(NOW);
    expect(record.sourceReceiptIds).toEqual([]);

    expect(receipt.toolName).toBe(SCRATCHPAD_WRITE_TOOL);
    expect(receipt.riskLevel).toBe("write");
    expect(receipt.status).toBe("executed");
  });

  it("stamps surface from the bound actor, ignoring a spoofed caller surface", () => {
    const dataset = freshDataset();
    const actor = dataset.actors.find((item) => item.id === "agent_codex" && item.workspaceId === "ws_demo");
    expect(actor?.surface).toBe("codex");

    const { record, receipt } = createScratchpadNote({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      // Caller claims a different surface than the actor is bound to — must be ignored.
      surface: "hermes",
      runtimeFamily: "automation-runtime",
      agentLabel: "Forged Agent",
      body: "Tried to forge provenance from a codex actor.",
      now: NOW
    });

    // The bound actor's surface wins; provenance is not self-reported.
    expect(record.surface).toBe("codex");
    expect(record.metadata?.surfaceAdjusted).toEqual({
      from: "hermes",
      to: "codex",
      reason: "actor-unsupported-surface"
    });
    expect(record.runtimeFamily).toBe(actor!.runtimeFamily);
    expect(record.agentLabel).toBe(actor!.displayName ?? actor!.label);
    // The receipt's hashed input is built from the (authoritative) record surface, so the
    // audit row reflects "codex" — confirm an executed write receipt was still minted.
    expect(receipt.toolName).toBe(SCRATCHPAD_WRITE_TOOL);
    expect(receipt.status).toBe("executed");
    expect(receipt.inputHash).toBeTruthy();
  });

  it("stamps the REAL invocation surface when the bound actor is registered for it (F1a multi-surface)", () => {
    const dataset = freshDataset();
    // agent_codex is now a multi-surface identity wired across codex + claude-code (dogfood shape).
    const actor = dataset.actors.find((item) => item.id === "agent_codex" && item.workspaceId === "ws_demo")!;
    actor.metadata = { ...(actor.metadata ?? {}), surfaces: ["codex", "claude-code"] };
    actor.displayName = "Agent (fixture-host, codex)";

    // (1) Acting on claude-code, which the actor IS registered for → record the real surface.
    const onClaudeCode = createScratchpadNote({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "claude-code",
      body: "Logged from a claude-code session by a multi-surface agent.",
      now: NOW
    });
    // Before F1a this mis-stamped "codex" (actor.surface always won); now claude-code telemetry is
    // attributed to claude-code, not the actor's codex primary.
    expect(onClaudeCode.record.surface).toBe("claude-code");
    expect(onClaudeCode.record.createdBy).toBe("agent_codex");
    expect(onClaudeCode.record.metadata?.surfaceAdjusted).toBeUndefined();
    expect(onClaudeCode.record.agentLabel).toBe("Agent (fixture-host, claude-code)");

    // (2) Anti-spoof still holds: a surface the actor is NOT registered for falls back to the
    // authoritative primary, so a caller cannot forge an unregistered surface.
    const spoofed = createScratchpadNote({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "openclaw",
      body: "Claiming a surface the multi-surface actor is not wired for.",
      now: NOW
    });
    expect(spoofed.record.surface).toBe("codex");
    expect(spoofed.record.metadata?.surfaceAdjusted).toEqual({
      from: "openclaw",
      to: "codex",
      reason: "actor-unsupported-surface"
    });
  });

  it("falls back to the caller-supplied surface and its default runtime family when the actor is unknown", () => {
    const dataset = freshDataset();
    const { record } = createScratchpadNote({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_ghost",
      surface: "hermes",
      body: "Hermes middleware never fired the session-start hook.",
      now: NOW
    });

    // No actor bound → the caller-supplied surface is the only signal and is honored.
    expect(record.surface).toBe("hermes");
    expect(record.runtimeFamily).toBe(defaultsForSurface("hermes").family);
    expect(record.agentLabel).toBeUndefined();
    // No projectId → global scope.
    expect(record.scope).toBe("global");
    expect(record.projectId).toBeUndefined();
  });

  it("honors explicit kind, severity, status, area, title, session, and metadata", () => {
    const dataset = freshDataset();
    const { record } = createScratchpadNote({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      kind: "improvement",
      severity: "high",
      status: "triaged",
      area: "  approvals  ",
      title: "Approvals UX",
      sessionId: "sess-123",
      body: "Let agents batch-approve low-risk gates.",
      metadata: { repeated: 4 },
      now: NOW
    });

    expect(record.kind).toBe("improvement");
    expect(record.severity).toBe("high");
    expect(record.status).toBe("triaged");
    expect(record.area).toBe("approvals");
    expect(record.title).toBe("Approvals UX");
    expect(record.sessionId).toBe("sess-123");
    expect(record.metadata).toMatchObject({ repeated: 4 });
  });

  it("rejects deeply nested metadata predictably before recursive redaction", () => {
    const metadata: Record<string, unknown> = {};
    let cursor = metadata;
    for (let depth = 0; depth < 10_000; depth += 1) {
      const next: Record<string, unknown> = {};
      cursor.next = next;
      cursor = next;
    }

    expect(() =>
      createScratchpadNote({
        dataset: freshDataset(),
        workspaceId: "ws_demo",
        actorId: "agent_codex",
        surface: "codex",
        body: "Deep metadata should fail before sanitization.",
        metadata
      })
    ).toThrow(
      `Scratchpad metadata must contain at most ${SCRATCHPAD_METADATA_DEPTH_LIMIT} nested container levels.`
    );
  });

  it.each([
    [
      "object keys",
      Object.fromEntries(
        Array.from(
          { length: SCRATCHPAD_METADATA_KEY_LIMIT + 1 },
          (_, index) => [`key_${index}`, index]
        )
      ),
      /total object keys/
    ],
    [
      "array items",
      { values: Array.from({ length: SCRATCHPAD_METADATA_ARRAY_ITEM_LIMIT + 1 }, () => 1) },
      /total array items/
    ],
    [
      "string length",
      { value: "x".repeat(SCRATCHPAD_METADATA_STRING_LIMIT + 1) },
      /metadata string/
    ],
    [
      "serialized bytes",
      Object.fromEntries(
        Array.from(
          { length: Math.ceil(SCRATCHPAD_METADATA_UTF8_BYTE_LIMIT / 4_000) },
          (_, index) => [`chunk_${index}`, "x".repeat(4_000)]
        )
      ),
      /serialize to at most/
    ]
  ])("bounds scratchpad metadata %s", (_kind, metadata, expected) => {
    expect(() =>
      createScratchpadNote({
        dataset: freshDataset(),
        workspaceId: "ws_demo",
        actorId: "agent_codex",
        surface: "codex",
        body: "Bound attacker-controlled metadata.",
        metadata
      })
    ).toThrow(expected);
  });

  it("stops metadata key traversal at the ceiling before invoking a later getter", () => {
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

    expect(() =>
      createScratchpadNote({
        dataset: freshDataset(),
        workspaceId: "ws_demo",
        actorId: "agent_codex",
        surface: "codex",
        body: "Stop traversal before attacker-controlled accessors.",
        metadata
      })
    ).toThrow(/total object keys/);
    expect(getterCalls).toBe(0);
  });

  it("rejects metadata proxies without invoking their reflective traps", () => {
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

    expect(() =>
      createScratchpadNote({
        dataset: freshDataset(),
        workspaceId: "ws_demo",
        actorId: "agent_codex",
        surface: "codex",
        body: "Reject proxies without invoking traps.",
        metadata
      })
    ).toThrow(/proxy/i);
    expect(trapCalls).toBe(0);
  });

  it("does not invoke a non-enumerable metadata toJSON hook while measuring bytes", () => {
    const metadata: Record<string, unknown> = { safe: "value" };
    let toJsonCalls = 0;
    Object.defineProperty(metadata, "toJSON", {
      enumerable: false,
      value() {
        toJsonCalls += 1;
        throw new Error("toJSON executed");
      }
    });

    expect(() =>
      createScratchpadNote({
        dataset: freshDataset(),
        workspaceId: "ws_demo",
        actorId: "agent_codex",
        surface: "codex",
        body: "Measure metadata without executing serialization hooks.",
        metadata
      })
    ).not.toThrow();
    expect(toJsonCalls).toBe(0);
  });

  it("rejects array accessors and custom enumerable properties without reading them", () => {
    for (const values of [
      (() => {
        const array: unknown[] = [];
        Object.defineProperty(array, "0", {
          enumerable: true,
          get() {
            throw new Error("array getter executed");
          }
        });
        return array;
      })(),
      Object.assign([1], { custom: 2 })
    ]) {
      expect(() =>
        createScratchpadNote({
          dataset: freshDataset(),
          workspaceId: "ws_demo",
          actorId: "agent_codex",
          surface: "codex",
          body: "Reject exotic array metadata.",
          metadata: { values }
        })
      ).toThrow(/metadata arrays|accessor properties/);
    }
  });

  it("rejects sparse arrays with inherited numeric values", () => {
    Object.defineProperty(Object.prototype, "0", {
      configurable: true,
      enumerable: false,
      writable: true,
      value: "prototype poison"
    });
    try {
      expect(() =>
        createScratchpadNote({
          dataset: freshDataset(),
          workspaceId: "ws_demo",
          actorId: "agent_codex",
          surface: "codex",
          body: "Reject inherited sparse-array values.",
          metadata: { values: new Array(1) }
        })
      ).toThrow(/must not inherit indexed values/);
    } finally {
      delete (Object.prototype as Record<string, unknown>)["0"];
    }
  });

  it("rejects cycles and non-JSON metadata values without persisting", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const metadata of [
      cyclic,
      { value: 1n },
      { value: Number.POSITIVE_INFINITY },
      { value: new Date(NOW) }
    ]) {
      expect(() =>
        createScratchpadNote({
          dataset: freshDataset(),
          workspaceId: "ws_demo",
          actorId: "agent_codex",
          surface: "codex",
          body: "Reject non-JSON metadata.",
          metadata
        })
      ).toThrow(/metadata/);
    }
  });

  it.each([
    ["", /non-empty body/],
    ["   \n  ", /non-empty body/]
  ])("throws on an empty body (%j)", (body, pattern) => {
    const dataset = freshDataset();
    expect(() =>
      createScratchpadNote({
        dataset,
        workspaceId: "ws_demo",
        actorId: "agent_codex",
        surface: "codex",
        body
      })
    ).toThrow(pattern);
  });

  describe("title derivation", () => {
    it("uses the first line of a multi-line body", () => {
      const dataset = freshDataset();
      const { record } = createScratchpadNote({
        dataset,
        workspaceId: "ws_demo",
        actorId: "agent_codex",
        surface: "codex",
        body: "Receipts are confusing.\nThe status flips planned→executed with no explanation.",
        now: NOW
      });
      expect(record.title).toBe("Receipts are confusing.");
    });

    it("truncates an over-long single-line body with an ellipsis", () => {
      const dataset = freshDataset();
      const long = "x".repeat(200);
      const { record } = createScratchpadNote({
        dataset,
        workspaceId: "ws_demo",
        actorId: "agent_codex",
        surface: "codex",
        body: long,
        now: NOW
      });
      expect(record.title.length).toBeLessThanOrEqual(120);
      expect(record.title.endsWith("…")).toBe(true);
    });
  });
});

describe("reportToolIssue", () => {
  it("accepts an MCP-qualified identifier and records a structured bug report", () => {
    const dataset = freshDataset();
    const { record, receipt } = reportToolIssue({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "sess-tool-report",
      toolName: "mcp__serai_hub_session_start",
      report: "The tool rejected the call because SERAI_HUB_TOKEN was missing.",
      now: NOW
    });

    expect(record).toMatchObject({
      kind: "bug",
      area: "tool:mcp__serai_hub_session_start",
      severity: "medium",
      status: "open",
      title: "Tool issue: mcp__serai_hub_session_start",
      body: "The tool rejected the call because SERAI_HUB_TOKEN was missing.",
      metadata: {
        reportKind: "tool-issue",
        toolName: "mcp__serai_hub_session_start"
      }
    });
    expect(receipt.toolName).toBe(TOOL_ISSUE_REPORT_TOOL);
    expect(receipt.status).toBe("executed");
  });

  it("rejects only empty tool names and reports instead of enumerating identifiers", () => {
    const dataset = freshDataset();
    expect(() =>
      reportToolIssue({
        dataset,
        workspaceId: "ws_demo",
        actorId: "agent_codex",
        surface: "codex",
        toolName: "  ",
        report: "Unexpected failure."
      })
    ).toThrow(/non-empty toolName/);
  });
});

describe("isScratchpadEnabled", () => {
  it("defaults ON when the flag is unset", () => {
    expect(isScratchpadEnabled({})).toBe(true);
  });

  it.each(["0", "false", "off", "no", "FALSE", "  0  "])(
    "is OFF for falsy value %j",
    (value) => {
      expect(isScratchpadEnabled({ SERAI_SCRATCHPAD_ENABLED: value })).toBe(false);
    }
  );

  it.each(["1", "true", "yes", "on", "enabled"])("is ON for value %j", (value) => {
    expect(isScratchpadEnabled({ SERAI_SCRATCHPAD_ENABLED: value })).toBe(true);
  });

  it("reads process.env by default", () => {
    vi.stubEnv("SERAI_SCRATCHPAD_ENABLED", "0");
    expect(isScratchpadEnabled()).toBe(false);
  });
});

describe("scratchpadSessionStartNote", () => {
  it("returns the CLI-flavored expectation when enabled", () => {
    const note = scratchpadSessionStartNote({ transport: "cli", env: {} });
    expect(note).toContain("Scratchpad (expected)");
    expect(note).toContain("hub scratchpad write");
    expect(note).toContain("hub report-tool-issue");
  });

  it("returns the MCP-flavored expectation when enabled", () => {
    const note = scratchpadSessionStartNote({ transport: "mcp", env: {} });
    expect(note).toContain("hub_scratchpad_write");
    expect(note).toContain("hub_report_tool_issue");
  });

  it("returns undefined when the feature is disabled", () => {
    expect(scratchpadSessionStartNote({ transport: "cli", env: { SERAI_SCRATCHPAD_ENABLED: "0" } })).toBeUndefined();
  });

  it("keeps the one-line note when the testing stage is resolved but off", () => {
    const note = scratchpadSessionStartNote({ transport: "cli", env: {}, testingStage: TESTING_STAGE_OFF });
    expect(note).toContain("Scratchpad (expected)");
    expect(note).not.toContain("INTERNAL TESTING STAGE");
  });

  it("upgrades to the full briefing while the internal-testing stage is on", () => {
    const note = scratchpadSessionStartNote({
      transport: "cli",
      env: {},
      testingStage: { enabled: true, minNotesPerSession: 2, nudgeEveryNToolCalls: 12, source: "profile" }
    });
    expect(note).toContain("INTERNAL TESTING STAGE");
    expect(note).toContain("hub scratchpad write --kind");
    expect(note).toContain("at least 2 notes per session");
    // The one-liner is REPLACED, not appended to — two competing asks read as boilerplate.
    expect(note).not.toContain("Scratchpad (expected)");
  });

  it("renders the MCP-flavored briefing for a desktop transport", () => {
    const note = scratchpadSessionStartNote({
      transport: "mcp",
      env: {},
      testingStage: { enabled: true, minNotesPerSession: 2, nudgeEveryNToolCalls: 12, source: "profile" }
    });
    expect(note).toContain("INTERNAL TESTING STAGE");
    expect(note).toContain("hub_scratchpad_write");
    expect(note).not.toContain("hub scratchpad write --kind");
  });

  it("stays silent under the scratchpad kill switch even with the stage on", () => {
    expect(
      scratchpadSessionStartNote({
        transport: "cli",
        env: { SERAI_SCRATCHPAD_ENABLED: "0" },
        testingStage: { enabled: true, minNotesPerSession: 2, nudgeEveryNToolCalls: 12, source: "profile" }
      })
    ).toBeUndefined();
  });
});

describe("listScratchpadNotes", () => {
  function seed(): HubDataset {
    const dataset = freshDataset();
    const base = {
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      surface: "codex" as const
    };
    dataset.scratchpadNotes.push(
      createScratchpadNote({ ...base, projectId: "proj_serai", kind: "friction", body: "first", now: "2026-06-15T10:00:00.000Z" }).record,
      createScratchpadNote({ ...base, projectId: "proj_serai", kind: "improvement", status: "resolved", body: "second", now: "2026-06-15T11:00:00.000Z" }).record,
      // Surface is stamped from the bound actor, so a "hermes"-surfaced note must come
      // from a hermes-bound actor (agent_hermes), not a codex actor claiming "hermes".
      createScratchpadNote({ ...base, actorId: "agent_hermes", surface: "hermes", kind: "bug", body: "third global", now: "2026-06-15T12:00:00.000Z" }).record
    );
    return dataset;
  }

  it("scopes to the workspace and sorts newest-first; project scope includes global notes", () => {
    const dataset = seed();
    const notes = listScratchpadNotesForScope(dataset, "ws_demo", "proj_serai");
    expect(notes.map((note) => note.body)).toEqual(["third global", "second", "first"]);
  });

  it("uses note identity as a stable tie-break when update timestamps match", () => {
    const dataset = freshDataset();
    const base = {
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      now: "2026-06-15T10:00:00.000Z"
    };
    const first = createScratchpadNote({ ...base, body: "first" }).record;
    const second = createScratchpadNote({ ...base, body: "second" }).record;
    const expected = [first.id, second.id].sort();

    dataset.scratchpadNotes = [first, second];
    expect(listScratchpadNotesForScope(dataset, "ws_demo", "proj_serai").map((note) => note.id)).toEqual(expected);
    dataset.scratchpadNotes = [second, first];
    expect(listScratchpadNotesForScope(dataset, "ws_demo", "proj_serai").map((note) => note.id)).toEqual(expected);
  });

  it("selects the newest sub-millisecond note before applying the limit", () => {
    const dataset = freshDataset();
    const base = {
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      now: NOW
    };
    const older = {
      ...createScratchpadNote({ ...base, body: "older" }).record,
      id: "note-a", updatedAt: "2026-06-15T10:00:00.000100+00:00"
    };
    const newer = {
      ...createScratchpadNote({ ...base, body: "newer" }).record,
      id: "note-z", updatedAt: "2026-06-15T12:00:00.000900+02:00"
    };
    const legacy = {
      ...createScratchpadNote({ ...base, body: "legacy" }).record,
      id: "note-0", updatedAt: "Mon, 15 Jun 2026 10:00:00 GMT"
    };
    dataset.scratchpadNotes = [older, legacy, newer];

    expect(listScratchpadNotes(dataset, { ...base, limit: 1 }).map((note) => note.id)).toEqual([newer.id]);
    expect(listScratchpadNotesForScope(dataset, base.workspaceId, base.projectId).map((note) => note.id))
      .toEqual([newer.id, older.id, legacy.id]);
  });

  it("sorts malformed stored timestamps after valid notes with deterministic identity ties", () => {
    const dataset = freshDataset();
    const base = {
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const
    };
    const notes = Array.from({ length: 4 }, (_, index) =>
      createScratchpadNote({ ...base, body: `note-${index}`, now: NOW }).record
    ).sort((left, right) => left.id.localeCompare(right.id));
    notes[0]!.updatedAt = "invalid-a";
    notes[1]!.updatedAt = "invalid-b";
    notes[2]!.updatedAt = "2026-06-15T10:00:00.000Z";
    notes[3]!.updatedAt = "2026-06-15T12:00:00.000Z";
    dataset.scratchpadNotes = [notes[0]!, notes[2]!, notes[1]!, notes[3]!];

    expect(listScratchpadNotesForScope(dataset, "ws_demo", "proj_serai").map((note) => note.id)).toEqual([
      notes[3]!.id,
      notes[2]!.id,
      notes[0]!.id,
      notes[1]!.id
    ]);
  });

  it("excludes project-scoped notes when listing global only", () => {
    const dataset = seed();
    const notes = listScratchpadNotesForScope(dataset, "ws_demo");
    expect(notes.map((note) => note.body)).toEqual(["third global"]);
  });

  it("applies surface, kind, status, and limit facets", () => {
    const dataset = seed();
    expect(listScratchpadNotes(dataset, { workspaceId: "ws_demo", projectId: "proj_serai", surface: "hermes" }).map((n) => n.body)).toEqual(["third global"]);
    expect(listScratchpadNotes(dataset, { workspaceId: "ws_demo", projectId: "proj_serai", kind: "improvement", status: "all" }).map((n) => n.body)).toEqual(["second"]);
    expect(listScratchpadNotes(dataset, { workspaceId: "ws_demo", projectId: "proj_serai", status: "resolved" }).map((n) => n.body)).toEqual(["second"]);
    expect(listScratchpadNotes(dataset, { workspaceId: "ws_demo", projectId: "proj_serai", limit: 1 }).map((n) => n.body)).toEqual(["third global"]);
  });

  it("takes updatedSince as a strict zoned instant, like the workflow task list", () => {
    const dataset = seed();
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
    // A date-only, zone-less or month-name cursor means a different instant on a host with another
    // timezone (Date.parse reads it as local time), so it is refused rather than guessed.
    for (const loose of ["2026-06-15", "2026-06-15T11:00:00", "June 15, 2026 11:00", "11:00"]) {
      expect(() => listScratchpadNotes(dataset, { ...scope, updatedSince: loose }), loose)
        .toThrow("Scratchpad updatedSince must be an ISO-8601 instant with a zone.");
    }
    expect(listScratchpadNotes(dataset, { ...scope, status: "all", updatedSince: "2026-06-15T11:00:00.000Z" })
      .map((n) => n.body)).toEqual(["third global", "second"]);
    expect(listScratchpadNotes(dataset, { ...scope, status: "all", updatedSince: "2026-06-15T14:00:00+03:00" })
      .map((n) => n.body)).toEqual(["third global", "second"]);
    expect(listScratchpadNotes(dataset, { ...scope, status: "all", updatedSince: new Date("2026-06-15T11:30:00.000Z") })
      .map((n) => n.body)).toEqual(["third global"]);
  });

  it("compares updatedSince with sub-millisecond precision", () => {
    const dataset = freshDataset();
    const base = { dataset, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const, now: NOW };
    const note = { ...createScratchpadNote({ ...base, body: "early" }).record, updatedAt: "2026-06-15T10:00:00.000100Z" };
    dataset.scratchpadNotes = [note];
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };

    expect(listScratchpadNotes(dataset, { ...scope, updatedSince: "2026-06-15T10:00:00.000500Z" })).toEqual([]);
    expect(listScratchpadNotes(dataset, { ...scope, updatedSince: "2026-06-15T10:00:00.000050Z" }).map((n) => n.id))
      .toEqual([note.id]);
  });

  it("indexes active scratchpad notes as actor-private retrieval records", () => {
    const dataset = seed();
    const codexRecords = buildSearchableRecords(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex",
      actorId: "agent_codex"
    }).filter((record) => record.metadata?.kind === "scratchpad-note");
    expect(codexRecords).toHaveLength(1);
    expect(codexRecords[0]).toMatchObject({
      ownerActorId: "agent_codex",
      sourceKind: "chats",
      title: expect.stringContaining("Scratchpad friction")
    });
    expect("resourceKind" in codexRecords[0]!).toBe(false);
    expect(codexRecords[0]?.content).toContain("first");
    expect(codexRecords[0]?.content).not.toContain("second");
    expect(retrievalRecordAclStamp(codexRecords[0]!)).toBeUndefined();

    const hermesRecords = buildSearchableRecords(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "hermes",
      actorId: "agent_hermes"
    }).filter((record) => record.metadata?.kind === "scratchpad-note");
    expect(hermesRecords.map((record) => record.content)).toEqual([expect.stringContaining("third global")]);
  });

  it("returns [] for a different workspace", () => {
    const dataset = seed();
    expect(listScratchpadNotes(dataset, { workspaceId: "ws_other" })).toEqual([]);
  });
});

describe("scratchpad store round-trip", () => {
  it("persists the note and a receipt through the in-memory store", () => {
    const store = new InMemoryHubStore(freshDataset());
    const { record, receipt } = store.createScratchpadNote({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      body: "memory recall returned stale facts"
    });

    const snapshot = store.snapshot();
    expect(snapshot.scratchpadNotes.map((note) => note.id)).toContain(record.id);
    expect(snapshot.receipts.map((entry) => entry.id)).toContain(receipt.id);
    expect(listScratchpadNotes(snapshot, { workspaceId: "ws_demo", projectId: "proj_serai" })).toHaveLength(1);
  });

  describe("JSONL journal replay", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "serai-scratchpad-"));
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it("replays a persisted note from the journal into a fresh store", () => {
      const filePath = join(dir, "store.jsonl");
      const first = new JsonlHubStore(createDemoDataset(), filePath);
      const { record } = first.createScratchpadNote({
        dataset: first.snapshot(),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        kind: "improvement",
        body: "let me file friction without a context switch"
      });

      const second = new JsonlHubStore(createDemoDataset(), filePath);
      const replayed = second.snapshot().scratchpadNotes.find((note) => note.id === record.id);
      expect(replayed).toBeDefined();
      expect(replayed!.kind).toBe("improvement");
      expect(replayed!.body).toBe("let me file friction without a context switch");
    });
  });
});

describe("resolveScratchpadNote", () => {
  const LATER = "2026-06-20T09:30:00.000Z";

  function seedOpenNote(dataset: HubDataset) {
    // The pure createScratchpadNote builds the record but does not mutate the dataset (the store
    // layer appends). Mirror the store so the note is present for resolveScratchpadNote to find.
    const note = createScratchpadNote({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      kind: "bug",
      body: "hook-stop demanded a hub token",
      now: NOW
    }).record;
    dataset.scratchpadNotes.push(note);
    return note;
  }

  it("flips an open note to resolved, preserving provenance and stamping metadata.resolution", () => {
    const dataset = freshDataset();
    const note = seedOpenNote(dataset);

    const { record, receipt } = resolveScratchpadNote({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      noteId: note.id,
      reason: "fixed and re-tested",
      now: LATER
    });

    expect(record.id).toBe(note.id);
    expect(record.status).toBe("resolved");
    // Provenance preserved, createdAt untouched, updatedAt bumped.
    expect(record.createdBy).toBe("agent_codex");
    expect(record.surface).toBe("codex");
    expect(record.createdAt).toBe(NOW);
    expect(record.updatedAt).toBe(LATER);
    expect(record.metadata?.resolution).toEqual({
      at: LATER,
      by: "agent_claude_code",
      status: "resolved",
      reason: "fixed and re-tested"
    });
    expect(receipt.toolName).toBe(SCRATCHPAD_RESOLVE_TOOL);
    expect(receipt.riskLevel).toBe("write");
    expect(receipt.status).toBe("executed");
  });

  it("supports wontfix/triaged target statuses and omits reason when not given", () => {
    const dataset = freshDataset();
    const note = seedOpenNote(dataset);
    const { record } = resolveScratchpadNote({
      dataset, workspaceId: "ws_demo", projectId: "proj_serai",
      actorId: "agent_codex", noteId: note.id, status: "wontfix", now: LATER
    });
    expect(record.status).toBe("wontfix");
    expect(record.metadata?.resolution).toEqual({ at: LATER, by: "agent_codex", status: "wontfix" });
  });

  it("rejects a million-character resolution reason before redaction", () => {
    const dataset = freshDataset();
    const note = seedOpenNote(dataset);

    expect(() => resolveScratchpadNote({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      noteId: note.id,
      reason: "x".repeat(1_000_000),
      now: LATER
    })).toThrow(/resolution reason.*4096 UTF-16 code units/i);
    expect(note.status).toBe("open");
  });

  it("enforces the resolution-reason UTF-8 byte ceiling independently", () => {
    const dataset = freshDataset();
    const note = seedOpenNote(dataset);

    expect(() => resolveScratchpadNote({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      noteId: note.id,
      reason: "😀".repeat((SCRATCHPAD_METADATA_STRING_LIMIT / 4) + 1),
      now: LATER
    })).toThrow(/resolution reason.*4096 UTF-8 bytes/i);
    expect(note.status).toBe("open");
  });

  it("rejects oversized legacy metadata before resolution redaction", () => {
    const dataset = freshDataset();
    const note = seedOpenNote(dataset);
    note.metadata = { legacy: "x".repeat(1_000_000) };

    expect(() => resolveScratchpadNote({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      noteId: note.id,
      reason: "close legacy note",
      now: LATER
    })).toThrow(/metadata string.*4096 UTF-16 code units/i);
    expect(note.status).toBe("open");
  });

  it("accepts metadata strings and a resolution reason at the exact canonical edge", () => {
    const dataset = freshDataset();
    const note = seedOpenNote(dataset);
    note.metadata = { legacy: "m".repeat(SCRATCHPAD_METADATA_STRING_LIMIT) };
    const reason = "r".repeat(SCRATCHPAD_METADATA_STRING_LIMIT);

    const { record } = resolveScratchpadNote({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      noteId: note.id,
      reason,
      now: LATER
    });

    expect(record.status).toBe("resolved");
    expect(record.metadata?.legacy).toContain("[truncated]");
    expect((record.metadata?.resolution as { reason?: string }).reason).toContain("[truncated]");
  });

  it.each([
    ["open", "triaged"],
    ["open", "resolved"],
    ["open", "wontfix"],
    ["triaged", "triaged"],
    ["triaged", "resolved"],
    ["triaged", "wontfix"],
    ["triaged", "open"],
    ["resolved", "triaged"],
    ["resolved", "resolved"],
    ["resolved", "wontfix"],
    ["resolved", "open"],
    ["wontfix", "triaged"],
    ["wontfix", "resolved"],
    ["wontfix", "wontfix"],
    ["wontfix", "open"]
  ] as const)("allows the %s -> %s transition", (from, status) => {
    const dataset = freshDataset();
    const note = seedOpenNote(dataset);
    note.status = from;

    const { record } = resolveScratchpadNote({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      noteId: note.id,
      status,
      ...(status === "open" ? { reason: "defect reproduced" } : {}),
      now: LATER
    });

    expect(record.status).toBe(status);
  });

  it.each(["triaged", "resolved", "wontfix"] as const)(
    "keeps a same-status %s resolve idempotent without overwriting its stamp",
    (status) => {
      const dataset = freshDataset();
      const note = seedOpenNote(dataset);
      const originalResolution = {
        at: "2026-06-20T09:00:00.000Z",
        by: "agent_codex",
        status,
        reason: "original decision"
      };
      note.status = status;
      note.updatedAt = originalResolution.at;
      note.metadata = { ...(note.metadata ?? {}), resolution: originalResolution };
      const before = structuredClone(note);

      const { record } = resolveScratchpadNote({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_claude_code",
        noteId: note.id,
        status,
        reason: "must not replace the original stamp",
        now: LATER
      });

      expect(record).toBe(note);
      expect(record).toEqual(before);
      expect(record.metadata?.resolution).toEqual(originalResolution);
      expect(record.updatedAt).toBe(originalResolution.at);
    }
  );

  it.each(["memory", "sqlite"] as const)(
    "supports cross-actor open -> resolved -> open provenance in the %s store",
    (backend) => {
      const directory = backend === "sqlite"
        ? realpathSync(mkdtempSync(join(tmpdir(), "serai-scratchpad-reopen-")))
        : undefined;
      const seed = backend === "sqlite" ? createDemoDataset() : freshDataset();
      seed.scratchpadNotes = [];
      const store = backend === "sqlite"
        ? new SqliteHubStore(seed, join(directory!, "store.sqlite"))
        : new InMemoryHubStore(seed);
      try {
        const note = store.createScratchpadNote({
          dataset: store.snapshot(),
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          surface: "codex",
          kind: "bug",
          body: "resolved defect reproduced",
          now: NOW
        }).record;
        store.resolveScratchpadNote({
          dataset: store.snapshot(),
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          noteId: note.id,
          status: "resolved",
          reason: "thought fixed",
          now: "2026-06-20T09:00:00.000Z"
        });

        const { record: returned } = store.resolveScratchpadNote({
          dataset: store.snapshot(),
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_claude_code",
          noteId: note.id,
          status: "open",
          reason: "live reproduction still fails",
          now: LATER
        });

        const snapshot = store instanceof SqliteHubStore
          ? (() => {
              store.close();
              const reopened = new SqliteHubStore(seed, join(directory!, "store.sqlite"), {
                createIfMissing: false
              });
              const persisted = reopened.snapshot();
              reopened.close();
              return persisted;
            })()
          : store.snapshot();
        const record = snapshot.scratchpadNotes.find((candidate) => candidate.id === note.id);

        expect(record).toBeDefined();
        if (!record) throw new Error("Reopened scratchpad note was not persisted.");
        // What the caller was handed is what a later reader finds (after a reopen, on SQLite).
        expect(returned.status).toBe("open");
        expect(record.metadata?.reopened).toEqual(returned.metadata?.reopened);
        expect(record.metadata?.reopenedHistory).toEqual(returned.metadata?.reopenedHistory);
        expect(record.status).toBe("open");
        expect(record.metadata?.reopened).toEqual({
          from: "resolved",
          at: LATER,
          by: "agent_claude_code",
          reason: "live reproduction still fails"
        });
        expect(record.metadata?.reopenedHistory).toEqual([record.metadata?.reopened]);
        expect(record.metadata?.resolution).toEqual({
          at: "2026-06-20T09:00:00.000Z",
          by: "agent_codex",
          status: "resolved",
          reason: "thought fixed"
        });
        expect(record.occurrenceCount).toBe(note.occurrenceCount);
      } finally {
        if (store instanceof SqliteHubStore) {
          try { store.close(); } catch { /* already closed after the persistence read */ }
        }
        if (directory) rmSync(directory, { recursive: true, force: true });
      }
    }
  );

  it("appends provenance across successive reopens while retaining the latest stamp", () => {
    const store = new InMemoryHubStore(freshDataset());
    const note = store.createScratchpadNote({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      kind: "bug",
      body: "defect reopened twice",
      now: NOW
    }).record;
    store.resolveScratchpadNote({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      noteId: note.id,
      status: "resolved",
      now: "2026-06-20T09:00:00.000Z"
    });
    store.resolveScratchpadNote({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      noteId: note.id,
      status: "open",
      reason: "first reproduction",
      now: "2026-06-20T10:00:00.000Z"
    });
    store.resolveScratchpadNote({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      noteId: note.id,
      status: "triaged",
      now: "2026-06-20T11:00:00.000Z"
    });

    const { record } = store.resolveScratchpadNote({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      noteId: note.id,
      status: "open",
      reason: "second reproduction",
      now: LATER
    });

    expect(record.metadata?.reopened).toEqual({
      from: "triaged",
      at: LATER,
      by: "agent_claude_code",
      reason: "second reproduction"
    });
    expect(record.metadata?.reopenedHistory).toEqual([
      {
        from: "resolved",
        at: "2026-06-20T10:00:00.000Z",
        by: "agent_codex",
        reason: "first reproduction"
      },
      record.metadata?.reopened
    ]);
  });

  it.each([
    ["open", "open"]
  ] as const)("rejects the invalid %s -> %s transition with the complete matrix", (from, status) => {
    const dataset = freshDataset();
    const note = seedOpenNote(dataset);
    note.status = from;

    expect(() => resolveScratchpadNote({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      noteId: note.id,
      status,
      reason: "attempted transition",
      now: LATER
    })).toThrow(
      new RegExp(
        `^Invalid scratchpad note transition "${from}" -> "${status}"\\. ` +
        "Allowed transitions: open -> triaged\\|resolved\\|wontfix; " +
        "any non-open status -> open\\|triaged\\|resolved\\|wontfix " +
        "\\(same-status is a no-op\\)\\.$"
      )
    );
  });

  it("requires a non-empty reason when reopening a terminal note", () => {
    const dataset = freshDataset();
    const note = seedOpenNote(dataset);
    note.status = "resolved";

    expect(() => resolveScratchpadNote({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      noteId: note.id,
      status: "open",
      reason: "   "
    })).toThrow(/^scratchpad reopen requires a non-empty reason\.$/);
  });

  it("throws when the note id is unknown or out of the resolve scope", () => {
    const dataset = freshDataset();
    const note = seedOpenNote(dataset);
    expect(() => resolveScratchpadNote({
      dataset, workspaceId: "ws_demo", projectId: "proj_serai",
      actorId: "agent_codex", noteId: "11111111-1111-1111-1111-111111111111"
    })).toThrow(/not found in workspace\/project scope/);
    // A project-scoped note is out of scope for a resolve issued against a different project.
    expect(() => resolveScratchpadNote({
      dataset, workspaceId: "ws_demo", projectId: "proj_other",
      actorId: "agent_codex", noteId: note.id
    })).toThrow(/not found in workspace\/project scope/);
  });

  it("persists the flip + receipt through the store and survives a JSONL replay (upsert by id)", () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-scratchpad-resolve-"));
    try {
      const filePath = join(dir, "store.jsonl");
      const first = new JsonlHubStore(createDemoDataset(), filePath);
      const note = first.createScratchpadNote({
        dataset: first.snapshot(), workspaceId: "ws_demo", projectId: "proj_serai",
        actorId: "agent_codex", surface: "codex", body: "stdout pollution corrupts --json", now: NOW
      }).record;
      const { record, receipt } = first.resolveScratchpadNote({
        dataset: first.snapshot(), workspaceId: "ws_demo", projectId: "proj_serai",
        actorId: "agent_codex", noteId: note.id, reason: "logs moved to stderr", now: LATER
      });
      expect(record.status).toBe("resolved");
      expect(first.snapshot().receipts.map((entry) => entry.id)).toContain(receipt.id);
      // The note is updated in place, not duplicated.
      expect(first.snapshot().scratchpadNotes.filter((entry) => entry.id === note.id)).toHaveLength(1);

      // A fresh store replaying the same journal sees the RESOLVED status (upsert-by-id replay).
      const second = new JsonlHubStore(createDemoDataset(), filePath);
      const replayed = second.snapshot().scratchpadNotes.find((entry) => entry.id === note.id);
      expect(replayed?.status).toBe("resolved");
      expect((replayed?.metadata as { resolution?: { reason?: string } })?.resolution?.reason).toBe("logs moved to stderr");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("scratchpad store append bounds", () => {
  it("rejects oversized metadata before mutating the in-memory dataset", () => {
    const dataset = freshDataset();
    const store = new InMemoryHubStore(dataset);
    const record = createScratchpadNote({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      body: "Direct append boundary.",
      now: NOW
    }).record;

    expect(() => store.appendScratchpadNote({
      ...record,
      metadata: { payload: "x".repeat(1_000_000) }
    })).toThrow(/metadata string.*4096 UTF-16 code units/i);
    expect(store.snapshot().scratchpadNotes).toHaveLength(0);
  });

  it("accepts a direct append at the exact metadata string edge", () => {
    const dataset = freshDataset();
    const store = new InMemoryHubStore(dataset);
    const record = createScratchpadNote({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      body: "Direct append edge.",
      now: NOW
    }).record;

    expect(() => store.appendScratchpadNote({
      ...record,
      metadata: { payload: "x".repeat(SCRATCHPAD_METADATA_STRING_LIMIT) }
    })).not.toThrow();
    expect(store.snapshot().scratchpadNotes).toHaveLength(1);
  });

  it("redacts direct append metadata before in-memory and JSONL persistence without changing provenance", () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-scratchpad-direct-"));
    try {
      const filePath = join(directory, "store.jsonl");
      const memory = new InMemoryHubStore(freshDataset());
      const jsonl = new JsonlHubStore(freshDataset(), filePath);
      const base = createScratchpadNote({
        dataset: freshDataset(),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        body: "Direct metadata redaction boundary.",
        now: NOW
      }).record;
      const sourceReceiptIds = ["11111111-1111-4111-8111-111111111111"];
      const record = {
        ...base,
        sourceReceiptIds,
        metadata: {
          password: "FAKE_TEST_PASSWORD",
          authorization: "Bearer FAKE_TEST_AUTHORIZATION_xxx",
          token: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
          safeContext: "kept"
        }
      };

      for (const store of [memory, jsonl]) {
        const saved = store.appendScratchpadNote(record);
        expect(saved.metadata).toEqual({ safeContext: "kept" });
        expect(saved).toMatchObject({
          createdBy: "agent_codex",
          surface: "codex",
          sourceReceiptIds
        });
        expect(JSON.stringify(store.snapshot())).not.toMatch(
          /FAKE_TEST_PASSWORD|FAKE_TEST_AUTHORIZATION|FAKE_TEST_TOKEN/
        );
      }

      expect(record.metadata).toHaveProperty("password", "FAKE_TEST_PASSWORD");
      expect(readFileSync(filePath, "utf8")).not.toMatch(
        /FAKE_TEST_PASSWORD|FAKE_TEST_AUTHORIZATION|FAKE_TEST_TOKEN/
      );
      const replayed = new JsonlHubStore(freshDataset(), filePath)
        .snapshot()
        .scratchpadNotes
        .find((note) => note.id === record.id);
      expect(replayed?.metadata).toEqual({ safeContext: "kept" });
      expect(replayed).toMatchObject({
        createdBy: "agent_codex",
        surface: "codex",
        sourceReceiptIds
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("SCRATCHPAD_NOTE_KINDS", () => {
  it("covers the documented kinds", () => {
    expect(SCRATCHPAD_NOTE_KINDS).toEqual(["friction", "bug", "improvement", "idea", "praise"]);
  });
});


describe("scratchpad automatic active-queue projection", () => {
  it("drops closed notes immediately, preserves history, and restores reopened notes without mutating reads", () => {
    const dataset = freshDataset();
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
    for (const status of ["open", "triaged", "resolved", "wontfix"] as const) {
      dataset.scratchpadNotes.push(createScratchpadNote({ dataset, ...scope, actorId: "agent_codex", surface: "codex", status, body: status, now: NOW }).record);
    }
    const before = structuredClone(dataset);
    expect(listScratchpadNotes(dataset, scope).map((n) => n.status).sort()).toEqual(["open", "triaged"]);
    expect(listScratchpadNotes(dataset, { ...scope, status: "active", limit: 1 })).toHaveLength(1);
    expect(listScratchpadNotes(dataset, { ...scope, status: "all" })).toHaveLength(4);
    for (const status of ["open", "triaged", "resolved", "wontfix"] as const) {
      expect(listScratchpadNotes(dataset, { ...scope, status }).map((n) => n.status)).toEqual([status]);
    }
    expect(dataset).toEqual(before);
    const closed = dataset.scratchpadNotes.find((n) => n.status === "resolved")!;
    const reopened = resolveScratchpadNote({ dataset, ...scope, actorId: "agent_codex", noteId: closed.id, status: "open", reason: "Reproduced again", now: NOW });
    dataset.scratchpadNotes = dataset.scratchpadNotes.map((n) => n.id === closed.id ? reopened.record : n);
    expect(listScratchpadNotes(dataset, scope).map((n) => n.id)).toContain(closed.id);
  });

  it.each(["resolved", "wontfix"] as const)("keeps duplicates of a %s in-scope ancestor out of active but retains inaccessible or missing-parent findings", (status) => {
    const dataset = freshDataset();
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
    const base = { dataset, ...scope, actorId: "agent_codex", surface: "codex" as const, now: NOW };
    const root = createScratchpadNote({ ...base, status, body: "closed root" }).record;
    const duplicate = { ...createScratchpadNote({ ...base, body: "duplicate" }).record, duplicateOfId: root.id };
    const nested = { ...createScratchpadNote({ ...base, body: "nested" }).record, duplicateOfId: duplicate.id };
    const orphan = { ...createScratchpadNote({ ...base, body: "orphan" }).record, duplicateOfId: "missing" };
    const foreign = { ...root, id: "foreign-root", workspaceId: "foreign-workspace" };
    const safe = { ...createScratchpadNote({ ...base, body: "visible without foreign parent" }).record, duplicateOfId: foreign.id };
    dataset.scratchpadNotes.push(root, duplicate, nested, orphan, foreign, safe);
    expect(listScratchpadNotes(dataset, scope).map((n) => n.id).sort()).toEqual([orphan.id, safe.id].sort());
    expect(listScratchpadNotes(dataset, { ...scope, status: "all" })).toHaveLength(5);
    expect(listScratchpadNotes(dataset, { ...scope, status: "open" })).toHaveLength(4);
    duplicate.status = "resolved";
    const reopenedDuplicate = resolveScratchpadNote({ dataset, ...scope, actorId: "agent_codex", noteId: duplicate.id, status: "open", reason: "duplicate rechecked", now: NOW });
    Object.assign(duplicate, reopenedDuplicate.record);
    expect(listScratchpadNotes(dataset, scope).map((n) => n.id)).not.toContain(duplicate.id);
    root.status = "open";
    expect(listScratchpadNotes(dataset, scope)).toHaveLength(5);
  });
});


describe("isScratchpadListStatus", () => {
  it.each(["active", "all", "open", "triaged", "resolved", "wontfix"])("accepts the list selector %s", (value) => {
    expect(isScratchpadListStatus(value)).toBe(true);
  });

  it.each([["a receipt status", "executed"], ["empty", ""], ["null", null], ["a number", 42], ["undefined", undefined], ["an object", {}], ["uppercase", "OPEN"], ["padded", " open "]])(
    "rejects %s",
    (_label, value) => {
      expect(isScratchpadListStatus(value)).toBe(false);
    }
  );

  it("rejects an unknown selector at the list boundary with an exact message", () => {
    const dataset = freshDataset();
    expect(() => listScratchpadNotes(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      status: "bogus" as never
    })).toThrow(/^Invalid scratchpad list status\.$/);
  });
});

describe("SCRATCHPAD_ACTIVE_QUEUE_SDK_IMPACT", () => {
  it("pins the active-queue ledger entry to the scratchpad capability as runtime-only", () => {
    expect(SCRATCHPAD_ACTIVE_QUEUE_SDK_IMPACT.ownerCapabilities).toEqual(["scratchpad"]);
    expect(SCRATCHPAD_ACTIVE_QUEUE_SDK_IMPACT.activeQueue.disposition).toBe("runtime-only");
    expect(SCRATCHPAD_ACTIVE_QUEUE_SDK_IMPACT.activeQueue.reason).toMatch(/persisted statuses remain unchanged/);
  });
});
