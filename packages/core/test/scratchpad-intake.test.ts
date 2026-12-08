import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildScratchpadIntake,
  buildScratchpadIntakeEnvelope,
  computeScratchpadContentKeyV3,
  computeScratchpadContentKeyV2,
  computeScratchpadContentKeyV1,
  computeScratchpadOccurrenceKeyV1,
  createDemoDataset,
  InMemoryHubStore,
  intakeObservation,
  normalizeScratchpadContentV1,
  normalizeScratchpadAreaV1,
  normalizeScratchpadTitleV2,
  normalizeScratchpadLabels,
  sha256,
  SCRATCHPAD_NORMALIZATION_VERSION,
  SCRATCHPAD_BODY_CODE_UNIT_LIMIT,
  SCRATCHPAD_BODY_UTF8_BYTE_LIMIT,
  SCRATCHPAD_KEY_INPUT_LIMIT,
  SCRATCHPAD_LABEL_GUIDANCE,
  SCRATCHPAD_LABEL_INPUT_LIMIT,
  SCRATCHPAD_LABEL_VOCABULARY,
  SCRATCHPAD_WRITE_TOOL,
  TOOL_ISSUE_REPORT_TOOL,
  type AgentSurface,
  type BuildScratchpadIntakeInput,
  type ScratchpadIntakeContext
} from "../src/index.js";

const FIRST_AT = "2026-07-20T10:05:00.000Z";
const SAME_HOUR_AT = "2026-07-20T10:49:59.999Z";
const NEXT_HOUR_AT = "2026-07-20T11:00:00.000Z";
const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_A = "agent_codex";
const ACTOR_B = "agent_hermes";
const SOURCE_A = "00000000-0000-4000-8000-000000000101";
const SOURCE_B = "00000000-0000-4000-8000-000000000102";
const TASK_ID = "00000000-0000-4000-8000-000000000103";
const RUN_ID = "00000000-0000-4000-8000-000000000104";
const FAKE_AWS_ACCESS_KEY = `AKIA${"FAKE".repeat(4)}`;

function freshStore(): InMemoryHubStore {
  const dataset = createDemoDataset();
  dataset.scratchpadNotes = [];
  dataset.scratchpadNoteOccurrences = [];
  dataset.receipts = [];
  return new InMemoryHubStore(dataset);
}

function buildInput(overrides: Partial<BuildScratchpadIntakeInput> = {}): BuildScratchpadIntakeInput {
  return {
    dataset: createDemoDataset(),
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_A,
    surface: "codex",
    sessionId: "session-a",
    kind: "friction",
    area: "scratchpad",
    body: "The exact observation",
    ...overrides
  };
}

function intakeContext(
  store: InMemoryHubStore,
  actorId: string,
  surface: AgentSurface,
  sessionId: string
): ScratchpadIntakeContext {
  return {
    dataset: store.snapshot(),
    repository: store,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId,
    surface,
    sessionId
  };
}

describe("scratchpad intake service", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FIRST_AT));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("normalizer v1", () => {
    it("normalizes Unicode and line endings while preserving meaningful content", () => {
      const uuid = "550E8400-E29B-41D4-A716-446655440000";
      const path = "/Users/Avenox/Some Path/file.ts:42:7";
      const url = "https://example.test/A/B?q=Keep%20Case#Frame!";
      const input = `  Cafe\u0301\r\n  KEEP  Case\t \r${uuid}\r\n${path}  \r\n${url}\r\n    at fn (${path})  \r\n\`\`\`ts\r\n  const x  =  1;  \r\n\`\`\`  `;

      expect(normalizeScratchpadContentV1(input)).toBe(
        `Café\n  KEEP  Case\n${uuid}\n${path}\n${url}\n    at fn (${path})\n\`\`\`ts\n  const x  =  1;\n\`\`\``
      );
      expect(SCRATCHPAD_NORMALIZATION_VERSION).toBe(3);
    });

    it("retains the historical v1 content-key contract", () => {
      expect(computeScratchpadContentKeyV1({
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        kind: "friction",
        area: " scratchpad ",
        body: "Historical body  \r\n"
      })).toBe(sha256([
        "scratchpad-exact-v1",
        WORKSPACE_ID,
        PROJECT_ID,
        "friction",
        "scratchpad",
        "Historical body"
      ]));
    });

    it("normalizes canonically equivalent areas and tool names", () => {
      expect(normalizeScratchpadAreaV1("  Cafe\u0301  ")).toBe("Café");
      expect(computeScratchpadContentKeyV2({
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        kind: "friction",
        area: "Café",
        body: "Same body"
      })).toBe(computeScratchpadContentKeyV2({
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        kind: "friction",
        area: " Cafe\u0301 ",
        body: "Same body"
      }));

      const toolIssue = buildScratchpadIntake(buildInput({
        body: "Tool symptom",
        toolName: " Cafe\u0301 "
      }), { face: "tool-issue" });
      expect(toolIssue.request.record).toMatchObject({
        area: "tool:Café",
        title: "Tool issue: Café",
        metadata: { toolName: "Café" }
      });
    });

    it("rejects an empty-after-normalization body at the intake boundary", () => {
      expect(() => buildScratchpadIntake(buildInput({ body: " \r\n\t  " }))).toThrow(
        /^A scratchpad note requires a non-empty body\.$/
      );
    });

    it("accepts exact body limits and rejects one code unit or UTF-8 byte beyond them", () => {
      expect(buildScratchpadIntake(buildInput({
        body: "x".repeat(SCRATCHPAD_BODY_CODE_UNIT_LIMIT)
      })).request.record.body).toHaveLength(SCRATCHPAD_BODY_CODE_UNIT_LIMIT);
      expect(() => buildScratchpadIntake(buildInput({
        body: "x".repeat(SCRATCHPAD_BODY_CODE_UNIT_LIMIT + 1)
      }))).toThrow(/body must contain at most 32768 UTF-16 code units/);

      const exactUnicode = "😀".repeat(SCRATCHPAD_BODY_UTF8_BYTE_LIMIT / 4);
      expect(buildScratchpadIntake(buildInput({ body: exactUnicode })).request.record.body).toBe(exactUnicode);
      expect(() => buildScratchpadIntake(buildInput({ body: `${exactUnicode}😀` }))).toThrow(
        /body must contain at most 32768 UTF-8 bytes/
      );
    });

    it("rejects oversized dimensions and duplicate-label floods before normalization", () => {
      expect(() => buildScratchpadIntake(buildInput({
        sessionId: "s".repeat(SCRATCHPAD_KEY_INPUT_LIMIT + 1)
      }))).toThrow(/sessionId must contain at most 256 UTF-16 code units/);
      expect(normalizeScratchpadLabels(Array.from({ length: SCRATCHPAD_LABEL_INPUT_LIMIT }, () => "ux")))
        .toEqual(["ux"]);
      expect(() => normalizeScratchpadLabels(
        Array.from({ length: SCRATCHPAD_LABEL_INPUT_LIMIT + 1 }, () => "ux")
      )).toThrow(/labels input must contain at most 64 items/);
    });
  });

  describe("content keys", () => {
    it("normalizes stable titles by case, punctuation, and digit runs", () => {
      expect(normalizeScratchpadTitleV2("  RPC-123 failed, retry 456!  "))
        .toBe("rpc # failed retry #");
    });

    it("truncates explicit titles before key normalization at the display-title boundary", () => {
      const base = {
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        kind: "bug" as const,
        area: "router",
        body: "Same body"
      };
      expect(computeScratchpadContentKeyV2({
        ...base,
        title: `${"x".repeat(119)}ab`
      })).toBe(computeScratchpadContentKeyV2({
        ...base,
        title: `${"x".repeat(119)}ac`
      }));
    });

    it("isolates different prose even when stable facets normalize equally", () => {
      const first = buildScratchpadIntake(buildInput({
        actorId: ACTOR_A,
        surface: "codex",
        sessionId: "session-a",
        kind: "bug",
        area: "router",
        toolName: "hub_call",
        title: "RPC request 123 failed!",
        body: "The first free-text account of the defect",
        severity: "low",
        labels: ["ux"]
      })).request;
      const second = buildScratchpadIntake(buildInput({
        actorId: ACTOR_B,
        surface: "hermes",
        sessionId: "session-b",
        kind: "bug",
        area: "router",
        toolName: "hub_call",
        title: " rpc-request 456 failed ",
        body: "Different prose describing the same recurring defect",
        severity: "high",
        labels: ["security"]
      })).request;

      // v2 hashed the facets alone and swallowed the second report's body; v3 keeps
      // two distinct problem statements distinct.
      expect(second.contentKey).not.toBe(first.contentKey);
      expect(second.record.id).not.toBe(first.record.id);
    });

    it("converges across provenance when the stable facets AND the normalized body match", () => {
      const shared = {
        kind: "bug" as const,
        area: "router",
        toolName: "hub_call",
        body: "The recurring defect, reported verbatim twice"
      };
      const first = buildScratchpadIntake(buildInput({
        ...shared,
        actorId: ACTOR_A,
        surface: "codex",
        sessionId: "session-a",
        title: "RPC request 123 failed!",
        severity: "low",
        labels: ["ux"]
      })).request;
      const second = buildScratchpadIntake(buildInput({
        ...shared,
        actorId: ACTOR_B,
        surface: "hermes",
        sessionId: "session-b",
        title: " rpc-request 456 failed ",
        severity: "high",
        labels: ["security"]
      })).request;

      expect(second.contentKey).toBe(first.contentKey);
      expect(second.record.id).not.toBe(first.record.id);
    });

    it("isolates genuinely distinct normalized titles", () => {
      const base = {
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        kind: "bug" as const,
        area: "router",
        toolName: "hub_call",
        title: "RPC request 123 failed",
        body: "Same body"
      };
      expect(computeScratchpadContentKeyV2(base)).not.toBe(
        computeScratchpadContentKeyV2({ ...base, title: "Authentication failed" })
      );
    });

    it.each([
      ["workspace", { workspaceId: "ws_other" }],
      ["project", { projectId: "proj_other" }],
      ["kind", { kind: "friction" as const }],
      ["area", { area: "receipts" }],
      ["tool", { toolName: "hub_search" }]
    ])("isolates a different %s", (_field, override) => {
      const base = {
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        kind: "bug" as const,
        area: "router",
        toolName: "hub_call",
        title: "RPC request 123 failed",
        body: "Same body"
      };
      expect(computeScratchpadContentKeyV2({ ...base, ...override })).not.toBe(
        computeScratchpadContentKeyV2(base)
      );
    });

    it("isolates global content from project content", () => {
      const base = {
        workspaceId: WORKSPACE_ID,
        kind: "friction" as const,
        area: "scratchpad",
        title: "Stable title",
        body: "Same body"
      };
      expect(computeScratchpadContentKeyV2(base)).not.toBe(
        computeScratchpadContentKeyV2({ ...base, projectId: PROJECT_ID })
      );
    });

    it("uses normalized body only for the facet-less fallback", () => {
      const base = {
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        kind: "friction" as const,
        body: "Fallback body"
      };
      expect(computeScratchpadContentKeyV2(base)).toBe(
        computeScratchpadContentKeyV2({ ...base, body: "Fallback body  \r\n" })
      );
      expect(computeScratchpadContentKeyV2(base)).not.toBe(
        computeScratchpadContentKeyV2({ ...base, body: "A distinct fallback body" })
      );
    });

    describe("v3 body-aware identity", () => {
      const base = {
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        kind: "bug" as const,
        area: "router",
        toolName: "hub_call",
        title: "RPC request 123 failed",
        body: "Same body"
      };

      it("separates two different bodies that share every stable facet", () => {
        expect(computeScratchpadContentKeyV3(base)).not.toBe(
          computeScratchpadContentKeyV3({ ...base, body: "A genuinely different defect" })
        );
      });

      it("collapses bodies that differ only by the v1 normalizer's whitespace contract", () => {
        expect(computeScratchpadContentKeyV3(base)).toBe(
          computeScratchpadContentKeyV3({ ...base, body: "  Same body \t \r\n" })
        );
      });

      it.each([
        ["a uuid", "Same body 550e8400-e29b-41d4-a716-446655440000"],
        ["a timestamp", "Same body 2026-09-06T01:02:03.000Z"]
      ])("does NOT collapse bodies differing by %s (the v1 normalizer strips whitespace only)", (
        _label,
        body
      ) => {
        expect(computeScratchpadContentKeyV3({ ...base, body })).not.toBe(
          computeScratchpadContentKeyV3(base)
        );
      });

      it.each([
        ["workspace", { workspaceId: "ws_other" }],
        ["project", { projectId: "proj_other" }],
        ["kind", { kind: "friction" as const }],
        ["area", { area: "receipts" }],
        ["tool", { toolName: "hub_search" }],
        ["title", { title: "Authentication failed" }]
      ])("isolates a different %s", (_field, override) => {
        expect(computeScratchpadContentKeyV3({ ...base, ...override })).not.toBe(
          computeScratchpadContentKeyV3(base)
        );
      });

      it("keeps the title facet normalized by case, punctuation, and digit runs", () => {
        expect(computeScratchpadContentKeyV3(base)).toBe(
          computeScratchpadContentKeyV3({ ...base, title: " rpc-request 456 failed! " })
        );
      });

      it("hashes a distinct payload from the frozen v2 recipe", () => {
        expect(computeScratchpadContentKeyV3(base)).not.toBe(
          computeScratchpadContentKeyV2(base)
        );
        expect(computeScratchpadContentKeyV3(base)).toBe(sha256([
          "scratchpad-content-v3",
          WORKSPACE_ID,
          PROJECT_ID,
          "bug",
          "router",
          "hub_call",
          "rpc request # failed",
          "Same body"
        ]));
      });

      it("frames tuple boundaries so delimiter lookalikes cannot collide", () => {
        const framed = {
          workspaceId: WORKSPACE_ID,
          kind: "friction" as const,
          title: "Stable title",
          body: "body"
        };
        expect(computeScratchpadContentKeyV3({ ...framed, area: "alpha\",\"tool" })).not.toBe(
          computeScratchpadContentKeyV3({ ...framed, area: "alpha", toolName: "tool\",\"title" })
        );
      });
    });

    it("frames tuple boundaries so delimiter lookalikes cannot collide", () => {
      const base = {
        workspaceId: WORKSPACE_ID,
        kind: "friction" as const,
        title: "Stable title",
        body: "body"
      };
      expect(computeScratchpadContentKeyV2({ ...base, area: "alpha\",\"tool" })).not.toBe(
        computeScratchpadContentKeyV2({ ...base, area: "alpha", toolName: "tool\",\"title" })
      );
    });

    it("keeps the content key stable when a kind default supplies severity", () => {
      const input = buildInput({
        kind: "friction",
        area: "scratchpad",
        body: "Severity defaults must not affect dedupe"
      });
      const defaulted = buildScratchpadIntake(input).request;
      const declared = buildScratchpadIntake({ ...input, severity: "low" }).request;

      expect(defaulted.contentKey).toBe(declared.contentKey);
    });
  });

  describe("severity defaults", () => {
    it.each([
      ["bug", "medium", true],
      ["friction", "low", true],
      ["improvement", "low", true],
      ["idea", "low", true],
      ["praise", undefined, undefined]
    ] as const)("defaults %s notes to %s", (kind, expectedSeverity, expectedDefaulted) => {
      const { record } = buildScratchpadIntake(buildInput({ kind })).request;

      expect(record.severity).toBe(expectedSeverity);
      expect(record.metadata?.severityDefaulted).toBe(expectedDefaulted);
    });

    it("preserves an explicit severity without marking it defaulted", () => {
      const { record } = buildScratchpadIntake(buildInput({
        kind: "friction",
        severity: "high"
      })).request;

      expect(record.severity).toBe("high");
      expect(record.metadata).not.toHaveProperty("severityDefaulted");
    });
  });

  describe("intakeObservation content-key rollup", () => {
    it("aggregates the same normalized body under the same normalized stable facets", async () => {
      const store = freshStore();
      const first = await intakeObservation(
        intakeContext(store, ACTOR_A, "codex", "rollup-a"),
        {
          kind: "bug",
          area: "router",
          toolName: "hub_call",
          title: "RPC request 123 failed!",
          body: "The first free-text account of the defect"
        }
      );
      const second = await intakeObservation(
        intakeContext(store, ACTOR_B, "hermes", "rollup-b"),
        {
          kind: "bug",
          area: "router",
          toolName: "hub_call",
          title: " rpc-request 456 failed ",
          body: "The first free-text account of the defect  \r\n"
        }
      );

      expect(first.outcome).toBe("created");
      expect(second.outcome).toBe("aggregated");
      expect(second.note).toMatchObject({ id: first.note.id, occurrenceCount: 2 });
      expect(store.snapshot().scratchpadNotes).toHaveLength(1);
      expect(store.snapshot().scratchpadNoteOccurrences).toHaveLength(2);
    });

    it("does not aggregate a different area or tool", async () => {
      const store = freshStore();
      const first = await intakeObservation(
        intakeContext(store, ACTOR_A, "codex", "isolation-a"),
        {
          kind: "bug",
          area: "router",
          toolName: "hub_call",
          title: "RPC request 123 failed",
          body: "First prose"
        }
      );
      const differentArea = await intakeObservation(
        intakeContext(store, ACTOR_B, "hermes", "isolation-b"),
        {
          kind: "bug",
          area: "receipts",
          toolName: "hub_call",
          title: "RPC request 456 failed",
          body: "Second prose"
        }
      );
      const differentTool = await intakeObservation(
        intakeContext(store, ACTOR_B, "hermes", "isolation-c"),
        {
          kind: "bug",
          area: "router",
          toolName: "hub_search",
          title: "RPC request 789 failed",
          body: "Third prose"
        }
      );

      expect([first.outcome, differentArea.outcome, differentTool.outcome])
        .toEqual(["created", "created", "created"]);
      expect(new Set(store.snapshot().scratchpadNotes.map((note) => note.contentKey)).size).toBe(3);
      expect(store.snapshot().scratchpadNotes).toHaveLength(3);
    });

    it("aggregates repeats of the same title-less prose by kind and area", async () => {
      const store = freshStore();
      const first = await intakeObservation(
        intakeContext(store, ACTOR_A, "codex", "area-rollup-a"),
        { kind: "friction", area: "router", body: "Prose A" }
      );
      const second = await intakeObservation(
        intakeContext(store, ACTOR_B, "hermes", "area-rollup-b"),
        { kind: "friction", area: "router", body: "  Prose A  " }
      );

      expect([first.outcome, second.outcome]).toEqual(["created", "aggregated"]);
      expect(second.note).toMatchObject({
        id: first.note.id,
        body: "Prose A",
        occurrenceCount: 2,
        metadata: {
          scratchpadContentKeyV2: { toolName: null, title: null }
        }
      });
      expect(store.snapshot().scratchpadNotes).toHaveLength(1);
      expect(store.snapshot().scratchpadNoteOccurrences).toHaveLength(2);
    });

    it("keeps explicit-title presence as part of canonical identity", async () => {
      const store = freshStore();
      const titled = await intakeObservation(
        intakeContext(store, ACTOR_A, "codex", "title-presence-a"),
        { kind: "bug", area: "router", title: "X", body: "Same observation" }
      );
      const untitled = await intakeObservation(
        intakeContext(store, ACTOR_B, "hermes", "title-presence-b"),
        { kind: "bug", area: "router", body: "Same observation" }
      );

      expect([titled.outcome, untitled.outcome]).toEqual(["created", "created"]);
      expect(titled.note.contentKey).not.toBe(untitled.note.contentKey);
      expect(store.snapshot().scratchpadNotes).toHaveLength(2);
      expect(titled.note.metadata).toMatchObject({
        scratchpadContentKeyV2: { toolName: null, title: "x" }
      });
      expect(untitled.note.metadata).toMatchObject({
        scratchpadContentKeyV2: { toolName: null, title: null }
      });
    });

    it("aggregates repeated tool issues per tool and keeps different tools distinct", async () => {
      const store = freshStore();
      const first = await intakeObservation(
        intakeContext(store, ACTOR_A, "codex", "tool-rollup-a"),
        { toolName: "hub_call", body: "First hub_call symptom" },
        { face: "tool-issue" }
      );
      const second = await intakeObservation(
        intakeContext(store, ACTOR_B, "hermes", "tool-rollup-b"),
        { toolName: "hub_call", body: "First hub_call symptom\r\n" },
        { face: "tool-issue" }
      );
      const differentTool = await intakeObservation(
        intakeContext(store, ACTOR_B, "hermes", "tool-rollup-c"),
        { toolName: "hub_search", body: "hub_search symptom" },
        { face: "tool-issue" }
      );

      expect([first.outcome, second.outcome, differentTool.outcome])
        .toEqual(["created", "aggregated", "created"]);
      expect(second.note).toMatchObject({
        id: first.note.id,
        area: "tool:hub_call",
        body: "First hub_call symptom",
        occurrenceCount: 2,
        metadata: {
          scratchpadContentKeyV2: { toolName: "hub_call", title: null }
        }
      });
      expect(differentTool.note.id).not.toBe(first.note.id);
      expect(store.snapshot().scratchpadNotes).toHaveLength(2);
      expect(store.snapshot().scratchpadNoteOccurrences).toHaveLength(3);
      expect(store.snapshot().scratchpadNoteOccurrences.every(
        (occurrence) => !("body" in occurrence)
      )).toBe(true);
    });

    it("falls back to exact normalized body when title, tool, and area are absent", async () => {
      const store = freshStore();
      const first = await intakeObservation(
        intakeContext(store, ACTOR_A, "codex", "fallback-a"),
        { body: "Fallback body" }
      );
      const repeated = await intakeObservation(
        intakeContext(store, ACTOR_B, "hermes", "fallback-b"),
        { body: "Fallback body  \r\n" }
      );
      const distinct = await intakeObservation(
        intakeContext(store, ACTOR_B, "hermes", "fallback-c"),
        { body: "A distinct fallback body" }
      );

      expect([first.outcome, repeated.outcome, distinct.outcome])
        .toEqual(["created", "aggregated", "created"]);
      expect(repeated.note).toMatchObject({ id: first.note.id, occurrenceCount: 2 });
      expect(store.snapshot().scratchpadNotes).toHaveLength(2);
      expect(store.snapshot().scratchpadNoteOccurrences).toHaveLength(3);
    });

    it("keeps distinct bodies distinct under identical stable facets", async () => {
      const store = freshStore();
      const first = await intakeObservation(
        intakeContext(store, ACTOR_A, "codex", "body-distinct-a"),
        { kind: "bug", area: "router", body: "The router drops the trailing slash" }
      );
      const second = await intakeObservation(
        intakeContext(store, ACTOR_B, "hermes", "body-distinct-b"),
        { kind: "bug", area: "router", body: "The router 502s on empty query strings" }
      );

      expect([first.outcome, second.outcome]).toEqual(["created", "created"]);
      expect(second.note.id).not.toBe(first.note.id);
      expect(second.note.body).toBe("The router 502s on empty query strings");
      expect(store.snapshot().scratchpadNotes).toHaveLength(2);
    });

    it("keeps distinct tool-issue reports for the same tool distinct", async () => {
      const store = freshStore();
      const first = await intakeObservation(
        intakeContext(store, ACTOR_A, "codex", "tool-distinct-a"),
        { toolName: "hub_call", body: "hub_call times out after 30s" },
        { face: "tool-issue" }
      );
      const second = await intakeObservation(
        intakeContext(store, ACTOR_B, "hermes", "tool-distinct-b"),
        { toolName: "hub_call", body: "hub_call rejects a valid workspace id" },
        { face: "tool-issue" }
      );

      expect([first.outcome, second.outcome]).toEqual(["created", "created"]);
      expect(second.note.body).toBe("hub_call rejects a valid workspace id");
      expect(store.snapshot().scratchpadNotes).toHaveLength(2);
    });

    it("still aggregates a genuine repeat of the same normalized body", async () => {
      const store = freshStore();
      const first = await intakeObservation(
        intakeContext(store, ACTOR_A, "codex", "body-repeat-a"),
        { kind: "bug", area: "router", title: "Router failure", body: "Same symptom  \r\n  reported twice" }
      );
      const repeat = await intakeObservation(
        intakeContext(store, ACTOR_B, "hermes", "body-repeat-b"),
        { kind: "bug", area: "router", title: "Router failure", body: "Same symptom\n  reported twice   " }
      );

      expect([first.outcome, repeat.outcome]).toEqual(["created", "aggregated"]);
      expect(repeat.note).toMatchObject({ id: first.note.id, occurrenceCount: 2 });
      expect(store.snapshot().scratchpadNotes).toHaveLength(1);
    });
  });

  describe("occurrence keys", () => {
    const base = { actorId: ACTOR_A, contentKey: "content-key" };

    it("collapses the same actor, session, content, and UTC hour", () => {
      vi.setSystemTime(new Date(FIRST_AT));
      const first = computeScratchpadOccurrenceKeyV1({ ...base, sessionId: "session-a", at: new Date() });
      vi.setSystemTime(new Date(SAME_HOUR_AT));
      const second = computeScratchpadOccurrenceKeyV1({ ...base, sessionId: "session-a", at: new Date() });
      expect(second).toBe(first);
    });

    it("changes at an hour rollover", () => {
      expect(computeScratchpadOccurrenceKeyV1({ ...base, sessionId: "session-a", at: FIRST_AT })).not.toBe(
        computeScratchpadOccurrenceKeyV1({ ...base, sessionId: "session-a", at: NEXT_HOUR_AT })
      );
    });

    it("prefers sessionId, then sourceReceiptId, then null", () => {
      const withSession = computeScratchpadOccurrenceKeyV1({
        ...base,
        sessionId: "session-a",
        sourceReceiptId: SOURCE_A,
        at: FIRST_AT
      });
      expect(withSession).toBe(computeScratchpadOccurrenceKeyV1({
        ...base,
        sessionId: "session-a",
        sourceReceiptId: SOURCE_B,
        at: FIRST_AT
      }));

      const withReceipt = computeScratchpadOccurrenceKeyV1({ ...base, sourceReceiptId: SOURCE_A, at: FIRST_AT });
      expect(withReceipt).not.toBe(
        computeScratchpadOccurrenceKeyV1({ ...base, sourceReceiptId: SOURCE_B, at: FIRST_AT })
      );
      expect(withReceipt).not.toBe(computeScratchpadOccurrenceKeyV1({ ...base, at: FIRST_AT }));
      expect(computeScratchpadOccurrenceKeyV1({ ...base, at: FIRST_AT })).toBe(
        computeScratchpadOccurrenceKeyV1({ ...base, sessionId: null, sourceReceiptId: null, at: FIRST_AT })
      );
    });
  });

  describe("labels", () => {
    it("normalizes, sorts, deduplicates, and accepts namespaced extensions", () => {
      expect(normalizeScratchpadLabels([
        " UX ",
        "operator experience",
        "Component: Hub_Router ",
        "team:CORE-platform",
        "ux"
      ])).toEqual([
        "component:hub-router",
        "operator-experience",
        "team:core-platform",
        "ux"
      ]);
    });

    it("enforces the eight-label cap after normalization and dedupe", () => {
      expect(() => normalizeScratchpadLabels([
        "optimization",
        "performance",
        "reliability",
        "ux",
        "dx",
        "docs",
        "security",
        "tooling",
        "integration"
      ])).toThrow(/^Scratchpad labels must contain at most 8 unique labels\.$/);
    });

    it.each([
      "unregistered-label",
      "owner:platform",
      `component:${"x".repeat(31)}`
    ])("lists the invalid offender %s", (label) => {
      expect(() => normalizeScratchpadLabels([label])).toThrow(
        `Invalid scratchpad label "${label}". ${SCRATCHPAD_LABEL_GUIDANCE}`
      );
    });

    // G139 (triage-0821): the rejection named only what was wrong, so a caller with
    // ordinary-sounding labels had nothing to correct toward and just guessed again.
    it.each([
      "unregistered-label",
      "owner:platform",
      "",
      `component:${"x".repeat(31)}`
    ])("tells the caller what IS accepted when rejecting %s", (label) => {
      let message = "";
      try {
        normalizeScratchpadLabels([label]);
      } catch (caught) {
        message = (caught as Error).message;
      }
      expect(message).toContain("Accepted labels:");
      for (const accepted of SCRATCHPAD_LABEL_VOCABULARY) expect(message).toContain(accepted);
      expect(message).toContain("component|team");
      expect(message).toContain("max 40 chars");
    });

    it("rejects secret-looking raw labels before normalization can erase the signature", async () => {
      const label = `team:${FAKE_AWS_ACCESS_KEY}`;
      let error: unknown;
      try {
        normalizeScratchpadLabels([label]);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(
        "Scratchpad labels must not contain secret-looking content."
      );
      expect((error as Error).message).not.toContain(FAKE_AWS_ACCESS_KEY);

      const store = freshStore();
      const repository = {
        intakeScratchpadNote: vi.fn(store.intakeScratchpadNote.bind(store)),
        appendReceipt: vi.fn(store.appendReceipt.bind(store))
      };
      await expect(
        intakeObservation(
          {
            ...intakeContext(store, ACTOR_A, "codex", "ambient-secret-label"),
            repository
          },
          {
            body: "Credential accidentally pasted into a label",
            labels: [label]
          }
        )
      ).rejects.toThrow("Scratchpad labels must not contain secret-looking content.");
      expect(repository.intakeScratchpadNote).not.toHaveBeenCalled();
      expect(repository.appendReceipt).not.toHaveBeenCalled();
      expect(JSON.stringify(store.snapshot())).not.toContain(FAKE_AWS_ACCESS_KEY);
    });
  });

  it("applies the env gate and tool-issue face in the shared builder", () => {
    expect(() => buildScratchpadIntake(
      buildInput(),
      { env: { SERAI_SCRATCHPAD_ENABLED: "off" } }
    )).toThrow(/^Scratchpad intake is disabled\.$/);

    const { request, receipt } = buildScratchpadIntake(
      buildInput({
        body: "Tool failed",
        kind: "praise",
        area: "ignored",
        severity: undefined,
        status: "resolved",
        title: "Ignored title",
        toolName: "mcp__server__call"
      }),
      { face: "tool-issue" }
    );
    expect(request.record).toMatchObject({
      kind: "bug",
      area: "tool:mcp__server__call",
      severity: "medium",
      status: "open",
      title: "Tool issue: mcp__server__call",
      metadata: { reportKind: "tool-issue", toolName: "mcp__server__call" }
    });
    expect(request.record.metadata).not.toHaveProperty("severityDefaulted");
    expect(receipt.toolName).toBe(TOOL_ISSUE_REPORT_TOOL);
  });

  it("persists created, aggregated, replayed, and reopened observations through the real store", async () => {
    const store = freshStore();

    const created = await intakeObservation(
      intakeContext(store, ACTOR_A, "codex", "ambient-a"),
      {
        sessionId: "caller-session-is-secondary",
        body: "Café\r\n  exact observation  ",
        area: " scratchpad ",
        title: "Café incident 100!",
        severity: "low",
        labels: ["UX", "performance"],
        sourceReceiptId: SOURCE_A,
        taskId: TASK_ID,
        runId: RUN_ID
      }
    );
    expect(created.outcome).toBe("created");
    expect(created.note).toMatchObject({
      body: "Café\n  exact observation",
      area: "scratchpad",
      sessionId: "ambient-a",
      occurrenceCount: 1,
      reporterActorIds: [ACTOR_A],
      reporterSurfaces: ["codex"],
      labels: ["performance", "ux"]
    });
    expect(created.receipt.toolName).toBe(SCRATCHPAD_WRITE_TOOL);
    expect(created.receipt.outputHash).toBe(sha256(created.note));
    expect(store.snapshot().receipts.map((receipt) => receipt.id)).toContain(created.receipt.id);
    expect(store.snapshot().scratchpadNoteOccurrences[0]).toMatchObject({
      sourceReceiptId: SOURCE_A,
      taskId: TASK_ID,
      runId: RUN_ID
    });

    vi.setSystemTime(new Date("2026-07-20T10:15:00.000Z"));
    const aggregated = await intakeObservation(
      intakeContext(store, ACTOR_B, "hermes", "ambient-b"),
      {
        body: "Cafe\u0301\n  exact observation",
        area: "scratchpad",
        title: " café-incident 200 ",
        severity: "high",
        labels: ["security", "ux"],
        sourceReceiptId: SOURCE_B
      }
    );
    expect(aggregated.outcome).toBe("aggregated");
    expect(aggregated.note).toMatchObject({
      id: created.note.id,
      title: "Café incident 100!",
      occurrenceCount: 2,
      reporterActorIds: [ACTOR_A, ACTOR_B],
      reporterSurfaces: ["codex", "hermes"],
      labels: ["performance", "security", "ux"],
      sourceReceiptIds: [SOURCE_A, SOURCE_B]
    });
    expect(aggregated.receipt.outputHash).toBe(sha256(aggregated.note));
    expect(aggregated.receipt.actorId).toBe(ACTOR_B);
    expect(store.snapshot().receipts.map((receipt) => receipt.id)).toContain(aggregated.receipt.id);

    vi.setSystemTime(new Date("2026-07-20T10:45:00.000Z"));
    const replayed = await intakeObservation(
      intakeContext(store, ACTOR_B, "hermes", "ambient-b"),
      {
        body: "Café\n  exact observation",
        title: "CAFÉ incident 300.",
        area: "scratchpad",
        labels: ["docs"],
        sourceReceiptId: SOURCE_B
      }
    );
    expect(replayed.outcome).toBe("replayed");
    expect(replayed.note.occurrenceCount).toBe(2);
    expect(replayed.note.labels).not.toContain("docs");
    expect(replayed.receipt.outputHash).toBe(sha256(replayed.note));
    expect(store.snapshot().receipts.map((receipt) => receipt.id)).toContain(replayed.receipt.id);

    store.resolveScratchpadNote({
      dataset: store.snapshot(),
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_A,
      noteId: created.note.id,
      status: "resolved"
    });
    vi.setSystemTime(new Date(NEXT_HOUR_AT));
    const reopened = await intakeObservation(
      intakeContext(store, ACTOR_B, "hermes", "ambient-b"),
      {
        body: "Café\n  exact observation",
        title: "café incident 400",
        area: "scratchpad",
        sourceReceiptId: SOURCE_B
      }
    );
    expect(reopened.outcome).toBe("reopened");
    expect(reopened.note).toMatchObject({ status: "open", occurrenceCount: 3 });
    expect(reopened.receipt.outputHash).toBe(sha256(reopened.note));
    expect(store.snapshot().receipts.map((receipt) => receipt.id)).toContain(reopened.receipt.id);
    expect(reopened.envelope).toEqual({
      noteId: created.note.id,
      canonicalNoteId: created.note.id,
      outcome: "reopened",
      occurrenceCount: 3,
      firstSeenAt: FIRST_AT,
      lastSeenAt: NEXT_HOUR_AT,
      similarOpen: []
    });
    expect(buildScratchpadIntakeEnvelope({ note: reopened.note, outcome: "reopened" })).toEqual(
      reopened.envelope
    );
    expect(store.snapshot().scratchpadNoteOccurrences).toHaveLength(3);
  });

  it("replays and aggregates title-less occurrences after a manual wontfix reopen", async () => {
    const store = freshStore();
    const created = await intakeObservation(
      intakeContext(store, ACTOR_A, "codex", "manual-reopen-a"),
      { body: "Manual reopen recurrence", kind: "bug", area: "scratchpad" }
    );
    const replayed = await intakeObservation(
      intakeContext(store, ACTOR_A, "codex", "manual-reopen-a"),
      { body: "Manual reopen recurrence", kind: "bug", area: "scratchpad" }
    );
    expect(replayed.outcome).toBe("replayed");
    expect(store.snapshot().scratchpadNoteOccurrences).toHaveLength(1);
    store.resolveScratchpadNote({
      dataset: store.snapshot(),
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_A,
      noteId: created.note.id,
      status: "wontfix",
      reason: "accepted limitation"
    });
    store.resolveScratchpadNote({
      dataset: store.snapshot(),
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_B,
      noteId: created.note.id,
      status: "open",
      reason: "new evidence invalidated the closure"
    });

    vi.setSystemTime(new Date(NEXT_HOUR_AT));
    const aggregated = await intakeObservation(
      intakeContext(store, ACTOR_B, "hermes", "manual-reopen-b"),
      { body: "Manual reopen recurrence", kind: "bug", area: "scratchpad" }
    );

    expect(aggregated.outcome).toBe("aggregated");
    expect(aggregated.note).toMatchObject({
      id: created.note.id,
      status: "open",
      occurrenceCount: 2,
      metadata: {
        reopened: {
          from: "wontfix",
          by: ACTOR_B,
          reason: "new evidence invalidated the closure"
        }
      }
    });
    expect(store.snapshot().scratchpadNoteOccurrences).toHaveLength(2);
  });

  it("returns similar open siblings in the post-write intake envelope", async () => {
    const store = freshStore();
    const first = await intakeObservation(
      intakeContext(store, ACTOR_A, "codex", "similar-a"),
      {
        body: "The first distinct observation",
        kind: "bug",
        area: "scratchpad",
        title: "The first distinct observation"
      }
    );
    vi.setSystemTime(new Date("2026-07-20T10:06:00.000Z"));

    const second = await intakeObservation(
      intakeContext(store, ACTOR_B, "hermes", "similar-b"),
      {
        body: "The second distinct observation",
        kind: "bug",
        area: "scratchpad",
        title: "The second distinct observation"
      }
    );

    expect(first.envelope.similarOpen).toEqual([]);
    expect(second.envelope.similarOpen).toEqual([
      {
        id: first.note.id,
        title: first.note.title,
        area: first.note.area,
        occurrenceCount: 1
      }
    ]);
  });
});

// The note and its receipt commit at different moments: the intake seam commits note +
// occurrence in one transaction, and only then can the authoritative receipt be built,
// because its outputHash covers the CANONICAL note that dedupe/aggregation resolved.
// Dogfood J8 T1/T10 observed the resulting gap live — a document row committed while the
// client saw an error and the receipt insert timed out, leaving durable content with no
// audit row. Both dishonest reports are regressions: throwing claims the write failed when
// it landed, and silently succeeding claims an audit trail that does not exist.
describe("scratchpad intake audit honesty", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FIRST_AT));
  });

  it("reports audit recorded when the receipt reaches the store", async () => {
    const store = freshStore();
    const result = await intakeObservation(
      intakeContext(store, ACTOR_A, "codex", "audit-session"),
      { kind: "friction", area: "scratchpad", body: "The exact observation" } as const
    );

    expect(result.audit.status).toBe("recorded");
    expect(result.audit.receipt.id).toBe(result.receipt.id);
    expect(store.snapshot().receipts.map((item) => item.id)).toContain(result.receipt.id);
  });

  it("keeps the durable note visible when the receipt append fails, and does not throw", async () => {
    const store = freshStore();
    const context = intakeContext(store, ACTOR_A, "codex", "audit-session");
    const failure = new Error("tool_call_receipts insert failed: TimeoutError");
    const repository = {
      intakeScratchpadNote: (request: Parameters<InMemoryHubStore["intakeScratchpadNote"]>[0]) =>
        store.intakeScratchpadNote(request),
      appendReceipt: () => {
        throw failure;
      }
    };

    const result = await intakeObservation({ ...context, repository }, { kind: "friction", area: "scratchpad", body: "The exact observation" } as const);

    // The note landed — reporting a bare failure here would be the J8 lie.
    expect(result.note.id).toBeTruthy();
    expect(store.snapshot().scratchpadNotes.map((note) => note.id)).toContain(result.note.id);
    // ...and the missing audit row is stated, not hidden.
    expect(result.audit.status).toBe("pending");
    expect(result.audit).toMatchObject({ reason: expect.stringMatching(/TimeoutError/) });
    expect(store.snapshot().receipts.map((item) => item.id)).not.toContain(result.audit.receipt.id);
  });

  it("hands the reconciler the authoritative receipt for the canonical note", async () => {
    const store = freshStore();
    const context = intakeContext(store, ACTOR_A, "codex", "audit-session");
    const repository = {
      intakeScratchpadNote: (request: Parameters<InMemoryHubStore["intakeScratchpadNote"]>[0]) =>
        store.intakeScratchpadNote(request),
      appendReceipt: () => {
        throw new Error("backend_unavailable");
      }
    };

    const result = await intakeObservation({ ...context, repository }, { kind: "friction", area: "scratchpad", body: "The exact observation" } as const);

    // A reconciler must be able to persist the exact row that was owed: same canonical
    // note hash, same tool, same scope. Minting a fresh receipt later would hash a note
    // that has since aggregated and break the audit correspondence.
    expect(result.audit.receipt.outputHash).toBe(sha256(result.note));
    expect(result.audit.receipt.toolName).toBe(SCRATCHPAD_WRITE_TOOL);
    expect(result.audit.receipt.workspaceId).toBe(result.note.workspaceId);
    expect(result.audit.receipt.status).toBe("executed");
  });
});
