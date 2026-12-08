import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { describePublishedInputSchema, publishToolSchema } from "../src/published-schema.js";

const toolsSourcePath = resolve(dirname(fileURLToPath(import.meta.url)), "../src/tools/tools.ts");

describe("MCP tools metadata", () => {
  it("serializes published Zod input schemas into compact JSON-safe field metadata", () => {
    const published = publishToolSchema("hub_list_tools", {
      workspaceId: z.string().optional(),
      surface: z.enum(["mcp", "codex"]).default("mcp").describe("Calling agent surface."),
      include: z.array(z.string()).optional(),
      limit: z.number().default(20)
    }, { stripScope: true });

    const described = describePublishedInputSchema(published);

    expect(Object.keys(described).sort()).toEqual(["include", "limit", "surface"]);
    expect(described.surface).toEqual({
      type: "enum",
      required: false,
      values: ["mcp", "codex"],
      description: "Calling agent surface.",
      default: "mcp"
    });
    expect(described.include).toEqual({
      type: "array",
      required: false,
      items: { type: "string" }
    });
    expect(described.limit).toEqual({
      type: "number",
      required: false,
      default: 20
    });
    expect(JSON.parse(JSON.stringify(described))).toEqual(described);
  });

  it("terminates a recursive array descriptor with unknown items", () => {
    const recursiveArray: { _def: Record<string, unknown> } = { _def: { typeName: "ZodArray" } };
    recursiveArray._def.element = recursiveArray;

    expect(describePublishedInputSchema({ recursiveArray })).toEqual({
      recursiveArray: { type: "array", required: true, items: { type: "unknown" } }
    });
  });

  it("preserves optional metadata when its inner schema points to itself", () => {
    const optional: { _def: Record<string, unknown> } = { _def: { typeName: "ZodOptional" } };
    optional._def.innerType = optional;

    expect(describePublishedInputSchema({ optional })).toEqual({
      optional: { type: "optional", required: false }
    });
  });

  it("retains non-required and default hints on mutually recursive wrappers", () => {
    const nullable: { _def: Record<string, unknown> } = { _def: { typeName: "ZodNullable" } };
    const fallback: { _def: Record<string, unknown> } = {
      _def: { typeName: "ZodDefault", innerType: nullable, defaultValue: () => "fallback" }
    };
    nullable._def.innerType = fallback;

    expect(describePublishedInputSchema({ nullable })).toEqual({
      nullable: { type: "default", required: false, default: "fallback" }
    });
  });

  it("describes shared valid schemas independently across fields", () => {
    const shared = z.enum(["read", "write"]);

    expect(describePublishedInputSchema({ first: shared.optional().default("read"), second: shared })).toEqual({
      first: { type: "enum", required: false, values: ["read", "write"], default: "read" },
      second: { type: "enum", required: true, values: ["read", "write"] }
    });
  });

  it("publishes hub_list_tools surface input and hub_load_tools schema metadata", async () => {
    const source = await readFile(toolsSourcePath, "utf8");
    const listToolsBlock = source.match(/registerTool\(\s*"hub_list_tools",[\s\S]*?\n\);/)?.[0] ?? "";
    const loadToolsBlock = source.match(/registerTool\(\s*"hub_load_tools",[\s\S]*?\n\);/)?.[0] ?? "";

    expect(listToolsBlock).toContain("surface: agentSurfaceSchema.default(\"mcp\")");
    expect(listToolsBlock).toContain("surface: input.surface");
    expect(loadToolsBlock).toContain("inputSchema: published.inputSchema");
    expect(loadToolsBlock).toContain("getPublishedToolDefinition(name)");
  });
});
