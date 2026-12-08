import { describe, expect, it } from "vitest";

import {
  createDemoDataset,
  InMemoryHubStore,
  isRawObjectJsonSchema,
  registerLocalToolOnStore
} from "../src/index.js";

const baseInput = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  name: "manual.raw_schema",
  riskLevel: "read" as const,
  description: "A manually registered schema-aware tool."
};

describe("raw object JSON Schema registration", () => {
  it.each([
    [{ type: "object" }, true],
    [{ type: "object", properties: {} }, true],
    [{ type: "string" }, false],
    [{ type: "object", properties: [] }, false],
    [{}, false],
    [[], false],
    [null, false]
  ])("pins the proxy acceptance matrix for %j", (schema, accepted) => {
    expect(isRawObjectJsonSchema(schema)).toBe(accepted);
  });

  it("keeps the legacy registration API read-compatible but refuses executable manual writes", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const inputSchema = {
      type: "object",
      properties: { message: { type: "string" } },
      required: ["message"]
    };
    const toolsBefore = store.snapshot().tools.length;
    const receiptsBefore = store.snapshot().receipts.length;

    expect(() => registerLocalToolOnStore(store, { ...baseInput, inputSchema })).toThrow(/manual tools are reference-only/i);

    expect(store.snapshot().tools).toHaveLength(toolsBefore);
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
  });

  it("refuses a not-implemented backend as a new selection", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    expect(() => registerLocalToolOnStore(store, {
      ...baseInput,
      executorBackend: "cloudflare-sandbox"
    })).toThrow(/historical compatibility but is not executable/i);
  });
});
