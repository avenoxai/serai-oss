import { createHubToken } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

// Backlog SP-9 on the MCP surface: `include[]` is an array here (the CLI's repeatable /
// comma-joined flag is the same ask in argv form), a requested section is reserved rather than
// dropped whole, and `perSourceSoftCap` shipped with no documented unit at all.

const SECRET = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

const CONTEXT_FRAME_INCLUDES = [
  "contractBody",
  "tools",
  "versionLedger",
  "receipts",
  "checkpoints",
  "agentDirectory",
  "mcpConnections",
  "skillForgeClusters",
  "skillImprovements",
  "goals",
  "documents",
  "memories",
  "facts",
  "skills"
] as const;

function parseToolResponse<T>(response: { content: Array<{ text: string }> }): T {
  return JSON.parse(response.content[0]!.text) as T;
}

async function registeredTool(name: "hub_get_context_frame" | "hub_session_start") {
  const context = await import("../src/server-context.js");
  const { registerContextTools } = await import("../src/tools/context.js");
  registerContextTools();
  const entry = context.toolLoader.getEntry(name);
  if (!entry) throw new Error(`${name} is not registered`);
  const hubToken = createHubToken({
    secret: SECRET,
    userId: "user_avenox",
    workspaceId: SCOPE.workspaceId,
    actorId: SCOPE.actorId,
    expiresInSeconds: 900
  }).token;
  return { entry, hubToken };
}

type FramePayload = {
  frame: {
    included?: Record<string, unknown>;
    hydrationHints?: string[];
    diagnostics: {
      budget?: {
        overBudget: boolean;
        droppedSections: string[];
        droppedRequested?: Array<{
          rel: string;
          reason: string;
          flooredToItems?: number;
          neededTokens: number;
          neededBytes: number;
          availableTokens: number;
        }>;
      };
      trimmed?: {
        requestedFloors?: Array<{ rel: string; keptItems: number; droppedItems: number; totalItems: number }>;
      };
    };
  };
};

describe("hub_get_context_frame include[] schema contract", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    vi.stubEnv("SUPABASE_JWT_SECRET", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", SECRET);
    vi.stubEnv("SERAI_HUB_TOKEN", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each([["hub_get_context_frame"], ["hub_session_start"]] as const)(
    "%s advertises include[] as an optional array of every frame section",
    async (toolName) => {
      const { entry } = await registeredTool(toolName);
      const schema = z.object(entry.inputSchema as z.ZodRawShape);

      expect(schema.safeParse({ include: ["goals", "skills"] }).success).toBe(true);
      expect(schema.safeParse({ include: [] }).success).toBe(true);
      expect(schema.safeParse({}).success).toBe(true);
      expect(schema.safeParse({ include: "goals,skills" }).success).toBe(false);
      expect(schema.safeParse({ include: ["bogus"] }).success).toBe(false);
      for (const rel of CONTEXT_FRAME_INCLUDES) {
        expect(schema.safeParse({ include: [rel] }).success).toBe(true);
      }
    }
  );

  it.each([["hub_get_context_frame"], ["hub_session_start"]] as const)(
    "%s documents both include[] call forms and the reservation contract",
    async (toolName) => {
      const { entry } = await registeredTool(toolName);
      const description = (entry.inputSchema as Record<string, { description?: string }>).include?.description ?? "";

      // The MCP caller passes an array; the CLI equivalent is repeatable AND comma-joined. Both
      // facts were undocumented, which is half of SG13.
      expect(description).toMatch(/array/i);
      expect(description).toMatch(/--include/);
      expect(description).toMatch(/repeatable/i);
      expect(description).toMatch(/comma-joined/i);
      // And the caller must be able to learn the SP-9 budget contract from the schema alone.
      expect(description).toMatch(/requestedFloors/);
      expect(description).toMatch(/droppedRequested/);
    }
  );

  it("documents perSourceSoftCap as a ratio of maxItems, not an item count", async () => {
    const { entry } = await registeredTool("hub_get_context_frame");
    const budget = (entry.inputSchema as Record<string, z.ZodTypeAny>).budget!;
    const union = (budget as unknown as { _def: { innerType: { options: z.ZodTypeAny[] } } })._def.innerType;
    const objectOption = union.options.find((option) => option instanceof z.ZodObject) as z.ZodObject<z.ZodRawShape>;
    const description = objectOption.shape.perSourceSoftCap?.description ?? "";

    expect(description).toMatch(/ratio/i);
    expect(description).toMatch(/maxItems/);
    expect(description).toMatch(/NOT an item count/);

    const schema = z.object(entry.inputSchema as z.ZodRawShape);
    expect(schema.safeParse({ budget: { tier: "custom", maxItems: 10, perSourceSoftCap: 0.5 } }).success).toBe(true);
    expect(schema.safeParse({ budget: { tier: "custom", maxItems: 10, perSourceSoftCap: 1 } }).success).toBe(true);
    // A caller who read the unit as "items" would send something out of the (0, 1] range.
    expect(schema.safeParse({ budget: { tier: "custom", maxItems: 10, perSourceSoftCap: 8 } }).success).toBe(false);
    expect(schema.safeParse({ budget: { tier: "custom", maxItems: 10, perSourceSoftCap: 0 } }).success).toBe(false);
  });

  it("delivers an array include[] and never leaves a requested section silently absent", async () => {
    const { entry, hubToken } = await registeredTool("hub_get_context_frame");
    const schema = z.object(entry.inputSchema as z.ZodRawShape);

    const roomy = parseToolResponse<FramePayload>(await entry.handler(schema.parse({
      hubToken,
      projectId: SCOPE.projectId,
      surface: SCOPE.surface,
      framePurpose: "boot",
      include: ["goals", "memories"],
      noExternalMemory: true
    })));

    expect(Object.keys(roomy.frame.included ?? {}).sort()).toEqual(["goals", "memories"]);
    expect(roomy.frame.diagnostics.budget?.droppedRequested).toBeUndefined();
  });

  it("reports droppedRequested over the wire when a requested section cannot fit", async () => {
    const { entry, hubToken } = await registeredTool("hub_get_context_frame");
    const schema = z.object(entry.inputSchema as z.ZodRawShape);

    const payload = parseToolResponse<FramePayload>(await entry.handler(schema.parse({
      hubToken,
      projectId: SCOPE.projectId,
      surface: SCOPE.surface,
      framePurpose: "boot",
      include: ["memories"],
      maxFrameTokens: 900,
      noExternalMemory: true
    })));

    expect(payload.frame.included?.memories).toBeUndefined();
    const dropped = payload.frame.diagnostics.budget?.droppedRequested;
    expect(dropped).toHaveLength(1);
    expect(dropped?.[0]).toMatchObject({ rel: "memories", reason: "budget" });
    expect(dropped?.[0]?.neededTokens).toBeGreaterThan(0);
    expect(dropped?.[0]?.neededBytes).toBeGreaterThan(0);
    expect(payload.frame.hydrationHints).toContain('explicit include "memories" dropped: budget');
  });

  it("keeps the default no-include frame free of the SP-9 fields", async () => {
    const { entry, hubToken } = await registeredTool("hub_get_context_frame");
    const schema = z.object(entry.inputSchema as z.ZodRawShape);

    const payload = parseToolResponse<FramePayload>(await entry.handler(schema.parse({
      hubToken,
      projectId: SCOPE.projectId,
      surface: SCOPE.surface,
      framePurpose: "boot",
      maxFrameTokens: 900,
      noExternalMemory: true
    })));

    expect(payload.frame.diagnostics.budget?.droppedRequested).toBeUndefined();
    expect(payload.frame.diagnostics.trimmed?.requestedFloors).toBeUndefined();
    expect(JSON.stringify(payload.frame)).not.toContain("droppedRequested");
    expect(JSON.stringify(payload.frame)).not.toContain("requestedFloors");
  });
});
