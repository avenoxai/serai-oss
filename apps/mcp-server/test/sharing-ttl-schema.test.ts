import { describe, expect, it } from "vitest";
import { z, type ZodRawShape } from "zod";

process.env.SERAI_RUNTIME_MODE = "demo";
process.env.SERAI_STORE_PATH = "";
process.env.SUPABASE_URL = "";
process.env.NEXT_PUBLIC_SUPABASE_URL = "";
process.env.SUPABASE_SERVICE_ROLE_KEY = "";
process.env.SERAI_HUB_TOKEN_SECRET = "";
process.env.SUPABASE_JWT_SECRET = "";

const { toolLoader } = await import("../src/server-context.js");
const { registerSharingTools } = await import("../src/tools/sharing.js");
registerSharingTools();

// The CLI help and the core handler both take a fractional `ttlMinutes`; the MCP input schema is
// the third statement of the same rule and must agree with them.
function grantShareSchema() {
  const entry = toolLoader.getEntry("hub_grant_resource_share");
  expect(entry, "hub_grant_resource_share must be registered").toBeDefined();
  return z.object(entry!.inputSchema as ZodRawShape);
}

const base = { resourceKind: "memory", resourceId: "memory_surfaces", granteeWorkspaceId: "ws_other" };

describe("hub_grant_resource_share ttlMinutes schema", () => {
  it.each([[0.5], [1], [1.5], [90]])("accepts ttlMinutes %s and passes it through unchanged", (ttlMinutes) => {
    const parsed = grantShareSchema().safeParse({ ...base, ttlMinutes });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.ttlMinutes).toBe(ttlMinutes);
  });

  it("keeps ttlMinutes optional", () => {
    const parsed = grantShareSchema().safeParse(base);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.ttlMinutes).toBeUndefined();
  });

  it.each([
    ["zero", 0],
    ["negative", -1],
    ["negative fraction", -0.5],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["numeric string", "30"],
    ["null", null],
    ["boolean", true]
  ])("still refuses a %s ttlMinutes", (_label, ttlMinutes) => {
    expect(grantShareSchema().safeParse({ ...base, ttlMinutes }).success).toBe(false);
  });
});
