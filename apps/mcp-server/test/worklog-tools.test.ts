import { describe, expect, it } from "vitest";

process.env.SERAI_RUNTIME_MODE = "demo";
process.env.SERAI_STORE_PATH = "";
process.env.SUPABASE_URL = "";
process.env.NEXT_PUBLIC_SUPABASE_URL = "";
process.env.SUPABASE_SERVICE_ROLE_KEY = "";
process.env.SERAI_HUB_TOKEN_SECRET = "";
process.env.SUPABASE_JWT_SECRET = "";

const { toolLoader } = await import("../src/server-context.js");
const { registerWorklogTools } = await import("../src/tools/worklog.js");
registerWorklogTools();

async function invoke(name: string, input: Record<string, unknown>): Promise<any> {
  const entry = toolLoader.getEntry(name);
  expect(entry, `tool ${name} is not registered with the loader`).toBeDefined();
  const response = await entry!.handler(input);
  return JSON.parse(response.content[0].text);
}

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

describe("worklog MCP tools", () => {
  it("registers append and read as deferred members of the worklog domain", () => {
    const names = toolLoader.domainNames("worklog");
    expect(names).toContain("hub_append_worklog");
    expect(names).toContain("hub_get_worklog");
    expect(toolLoader.getEntry("hub_get_worklog")?.description).toMatch(/since accepts an ISO-8601 timestamp with a zone, or a YYYY-MM-DD date read as UTC midnight; a time without a zone is refused\./);
  });

  it("appends an entry and reads it back", async () => {
    const written = await invoke("hub_append_worklog", {
      ...SCOPE,
      surface: "codex",
      kind: "decision",
      title: "Use the worklog",
      summary: "Record handoff-critical decisions in the hub worklog.",
      refs: { commits: ["abc123"], tasks: ["task_1"] },
      recordedAt: "2026-07-06T12:00:00.000Z"
    });

    expect(written.entry).toMatchObject({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      kind: "decision",
      title: "Use the worklog",
      refs: { commits: ["abc123"], tasks: ["task_1"] }
    });
    expect(written.receipt.toolName).toBe("hub_append_worklog");

    const listed = await invoke("hub_get_worklog", {
      ...SCOPE,
      kind: "decision",
      since: "2026-07-06T00:00:00.000Z",
      limit: 1
    });
    expect(listed.worklog).toHaveLength(1);
    expect(listed.worklog[0].id).toBe(written.entry.id);
  });

  it("supports workspace-global entries", async () => {
    const written = await invoke("hub_append_worklog", {
      ...SCOPE,
      global: true,
      surface: "codex",
      kind: "direction",
      title: "Global operator direction",
      summary: "This direction applies to the whole workspace."
    });

    expect(written.entry.scope).toBe("global");
    expect(written.entry).not.toHaveProperty("projectId");

    const listed = await invoke("hub_get_worklog", {
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      global: true,
      kind: "direction",
      limit: 1
    });
    expect(listed.worklog[0].id).toBe(written.entry.id);
  });

  it("requires a bound actor to append", async () => {
    await expect(
      invoke("hub_append_worklog", {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        surface: "codex",
        kind: "decision",
        title: "No actor",
        summary: "Should fail."
      })
    ).rejects.toThrow(/actorId/);
  });
});
