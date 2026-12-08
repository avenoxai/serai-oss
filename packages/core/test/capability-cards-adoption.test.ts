import { describe, expect, it } from "vitest";

import { computeTeachingAdoption, type CapabilityCard, type HookEventRecord, type ToolCallReceipt } from "../src/index.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

const MEMORY_CARD: CapabilityCard = {
  slug: "memory",
  title: "Memory",
  domains: ["memory"],
  oneLiner: "Use governed memory for durable facts.",
  whenRelevant: { tokens: ["memory"], text: "Persist durable facts." },
  agentDo: {
    durablePath: 'hub_load_tools("memory") -> hub_record_memory',
    tool: "hub_record_memory",
    requiredFields: ["namespace", "content"],
    note: "Record a durable memory."
  },
  utilitySeconds: 60
};

function offer(at: string, extra: Partial<HookEventRecord> = {}): HookEventRecord {
  return {
    id: `hook_${at}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    actorId: ACTOR,
    surface: "codex",
    sessionId: "session_offer",
    eventName: "UserPromptSubmit",
    decision: "allow",
    reason: "offer",
    createdAt: at,
    metadata: {
      capabilityCardOffers: [{ slug: "memory", signalClass: "capability-unused", basis: "test" }]
    },
    ...extra
  };
}

function receipt(toolName: string, at: string, extra: Partial<ToolCallReceipt> = {}): ToolCallReceipt {
  return {
    id: `receipt_${toolName}_${at}`,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    sessionId: "session_offer",
    toolName,
    riskLevel: "write",
    inputHash: "input",
    status: "executed",
    startedAt: at,
    ...extra
  };
}

describe("computeTeachingAdoption", () => {
  it("returns honest nulls when a card has no offer data", () => {
    const projection = computeTeachingAdoption({
      cards: [MEMORY_CARD],
      hookEvents: [],
      receipts: [],
      suppressions: [],
      workspaceId: WS,
      projectId: PROJECT,
      seatId: ACTOR,
      surface: "codex",
      now: "2026-07-10T00:00:00.000Z"
    });

    expect(projection.rows).toHaveLength(1);
    expect(projection.rows[0]).toMatchObject({
      slug: "memory",
      offered: null,
      taught: { value: null, reason: "no-offer" },
      adopted: { value: null, reason: "no-offer" }
    });
  });

  it("projects offered -> taught by acceptance -> adopted by first in-window domain receipt", () => {
    const projection = computeTeachingAdoption({
      cards: [MEMORY_CARD],
      hookEvents: [offer("2026-07-01T00:00:00.000Z")],
      receipts: [receipt("hub_record_memory", "2026-07-03T00:00:00.000Z")],
      suppressions: [{
        id: "suppress_accept",
        workspaceId: WS,
        projectId: PROJECT,
        scope: "project",
        ownerId: ACTOR,
        actorId: ACTOR,
        seatId: ACTOR,
        suggestionKey: "coach:capability-unused:memory:proj_serai",
        signalClass: "capability-unused",
        status: "accepted",
        createdBy: ACTOR,
        sourceReceiptIds: [],
        createdAt: "2026-07-02T00:00:00.000Z",
        updatedAt: "2026-07-02T00:00:00.000Z"
      }],
      workspaceId: WS,
      projectId: PROJECT,
      seatId: ACTOR,
      surface: "codex",
      now: "2026-07-20T00:00:00.000Z"
    });

    expect(projection.rows[0]).toMatchObject({
      offered: { count: 1, firstAt: "2026-07-01T00:00:00.000Z", basis: ["test"] },
      taught: { value: true, firstAt: "2026-07-02T00:00:00.000Z", basis: "accepted-suppression" },
      adopted: { value: true, firstAt: "2026-07-03T00:00:00.000Z", domain: "memory" },
      window: { days: 14, startsAt: "2026-07-01T00:00:00.000Z", endsAt: "2026-07-15T00:00:00.000Z" }
    });
  });

  it("marks taught when the agent invokes the card tool in the same session after the offer", () => {
    const projection = computeTeachingAdoption({
      cards: [MEMORY_CARD],
      hookEvents: [offer("2026-07-01T00:00:00.000Z")],
      receipts: [receipt("hub_record_memory", "2026-07-01T00:01:00.000Z")],
      suppressions: [],
      workspaceId: WS,
      projectId: PROJECT,
      seatId: ACTOR,
      surface: "codex",
      now: "2026-07-02T00:00:00.000Z"
    });

    expect(projection.rows[0]?.taught).toMatchObject({
      value: true,
      firstAt: "2026-07-01T00:01:00.000Z",
      basis: "agent-tool-invoked"
    });
  });

  it("keeps adoption null while the adoption window is still open", () => {
    const projection = computeTeachingAdoption({
      cards: [MEMORY_CARD],
      hookEvents: [offer("2026-07-01T00:00:00.000Z")],
      receipts: [],
      suppressions: [],
      workspaceId: WS,
      projectId: PROJECT,
      seatId: ACTOR,
      surface: "codex",
      now: "2026-07-05T00:00:00.000Z"
    });

    expect(projection.rows[0]?.adopted).toEqual({ value: null, reason: "window-open" });
    expect(projection.rows[0]?.window.truncated).toBe(true);
  });

  const adoptionFor = (toolName: string) => computeTeachingAdoption({
    cards: [MEMORY_CARD],
    hookEvents: [offer("2026-07-01T00:00:00.000Z")],
    receipts: [receipt(toolName, "2026-07-02T00:00:00.000Z")],
    suppressions: [],
    workspaceId: WS,
    projectId: PROJECT,
    seatId: ACTOR,
    surface: "codex",
    now: "2026-07-20T00:00:00.000Z"
  });

  it.each(["toString", "valueOf", "__proto__", "constructor", "hasOwnProperty", ""])(
    "does not count a receipt for the inherited or empty tool name %j as adoption",
    (toolName) => {
      expect(adoptionFor(toolName).rows[0]?.adopted).toEqual({ value: false, reason: "no-domain-receipt" });
    }
  );

  it("maps only registered tool names to a domain, never a value inherited through Object.prototype", () => {
    const inheritedToolName = "hub_inherited_memory_tool";
    Object.defineProperty(Object.prototype, inheritedToolName, { configurable: true, enumerable: false, value: "memory" });
    try {
      expect(adoptionFor(inheritedToolName).rows[0]?.adopted).toEqual({ value: false, reason: "no-domain-receipt" });
    } finally {
      delete (Object.prototype as Record<string, unknown>)[inheritedToolName];
    }
    // The registered tool for the same domain is still recognised.
    expect(adoptionFor("hub_record_memory").rows[0]?.adopted).toMatchObject({ value: true, domain: "memory" });
  });

  it("reports cap truncation instead of fabricating a negative", () => {
    const projection = computeTeachingAdoption({
      cards: [MEMORY_CARD],
      hookEvents: [offer("2026-07-01T00:00:00.000Z")],
      receipts: [
        receipt("hub_list_tools", "2026-07-02T00:00:00.000Z"),
        receipt("hub_record_memory", "2026-07-03T00:00:00.000Z")
      ],
      suppressions: [],
      workspaceId: WS,
      projectId: PROJECT,
      seatId: ACTOR,
      surface: "codex",
      now: "2026-07-20T00:00:00.000Z",
      maxReceipts: 1
    });

    expect(projection.truncation.receipts).toBe(true);
    expect(projection.rows[0]?.adopted).toEqual({ value: null, reason: "cap-truncated" });
  });
});
