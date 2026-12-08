import { createClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { SupabaseHubStore } from "../src/supabase-store.js";

const url = "https://tuning-query.invalid";
const key = ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-");
const workspaceId = "10000000-0000-4000-8000-000000000001";
const projectId = "10000000-0000-4000-8000-000000000002";

describe("Supabase tuning override query limit serialization", () => {
  it.each([
    [undefined, "50"], [NaN, "50"], [Infinity, "50"], [-Infinity, "50"],
    [-2, "0"], [0, "0"], [3.9, "3"], [7, "7"]
  ])("normalizes %s to the wire limit %s", async (limit, expected) => {
    const requests: Request[] = [];
    const client = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: async (input, init) => {
        requests.push(new Request(input, init));
        return Response.json([]);
      } }
    });
    const store = new SupabaseHubStore(createDemoDataset(), { url, serviceRoleKey: key, client });
    await expect(store.listWorkspaceTuningOverrides({ workspaceId, projectId, status: ["active"], limit }))
      .resolves.toEqual([]);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("GET");
    const request = new URL(requests[0]!.url);
    expect(request.pathname).toBe("/rest/v1/workspace_tuning_overrides");
    expect(Object.fromEntries(request.searchParams)).toEqual({
      select: "*", workspace_id: `eq.${workspaceId}`, project_id: `eq.${projectId}`,
      status: "in.(active)", order: "revision.desc,proposed_at.desc", limit: expected
    });
  });
});
