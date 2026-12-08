import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("workflow scheduler commands", () => {
    it("creates a schedule, runs it now, lists timeline events, and cancels the task", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-workflows-"));
      const storePath = join(tempDir, "events.jsonl");
      const env = { SERAI_STORE_PATH: storePath };
      try {
        const created = await runHub([
          "schedules",
          "create",
          "--json",
          "--title",
          "CLI governed schedule",
          "--targetKind",
          "recipe",
          "--targetRecipe",
          "governed-release-review",
          "--nextRunAt",
          "2026-05-25T09:00:00.000Z",
          "--input",
          "{\"branch\":\"main\"}"
        ], env);
        expect(created.code).toBe(0);
        const createPayload = parseJson(created.stdout) as { schedule: { id: string }; receipt: { toolName: string } };
        expect(createPayload.receipt.toolName).toBe("hub_create_workflow_schedule");

        const runNow = await runHub([
          "schedules",
          "run-now",
          "--json",
          "--scheduleId",
          createPayload.schedule.id,
          "--nextRunAt",
          "2026-05-25T09:00:00.000Z"
        ], env);
        expect(runNow.code).toBe(0);
        const runPayload = parseJson(runNow.stdout) as {
          task: { id: string; scheduleId: string };
          receipt: { toolName: string };
          recipeRun?: { run: { id: string } };
        };
        expect(runPayload.task.scheduleId).toBe(createPayload.schedule.id);
        expect(runPayload.receipt.toolName).toBe("hub_create_workflow_task");

        const listed = await runHub(["schedules", "list", "--json"], env);
        expect(listed.code).toBe(0);
        expect(parseJson(listed.stdout)).toMatchObject({
          schedules: [expect.objectContaining({ id: createPayload.schedule.id })],
          tasks: expect.arrayContaining([expect.objectContaining({ id: runPayload.task.id })])
        });

        const timeline = await runHub(["run-timeline", "--json", "--runId", runPayload.recipeRun!.run.id], env);
        expect(timeline.code).toBe(0);
        const timelinePayload = parseJson(timeline.stdout) as { timeline: { items: Array<{ eventType: string }> } };
        expect(timelinePayload.timeline.items.map((item) => item.eventType)).toEqual(expect.arrayContaining(["RunStarted", "RecipeRunStarted", "CheckpointWritten"]));

        const cancelled = await runHub(["task-cancel", "--json", "--taskId", runPayload.task.id, "--reason", "cli smoke"], env);
        expect(cancelled.code).toBe(0);
        expect(parseJson(cancelled.stdout)).toMatchObject({ task: { id: runPayload.task.id, status: "cancelled" } });
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
describe("ACP commands", () => {
    it("renders descriptors, creates sessions, and routes invocations through hub approval", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-acp-"));
      const storePath = join(tempDir, "events.jsonl");
      try {
        const env = { SERAI_STORE_PATH: storePath };
        const catalog = await runHub(["extensions", "catalog", "--json"], env);
        expect(catalog.code).toBe(0);
        const remote = (parseJson(catalog.stdout) as { catalog: Array<{ id: string; slug: string }> }).catalog.find((entry) => entry.slug === "remote-mcp-http");
        expect(remote).toBeDefined();

        const installed = await runHub([
          "extensions",
          "install",
          "--json",
          "--catalogEntryId",
          remote!.id,
          "--credentialRefs",
          "{\"authorization\":\"vault://supabase/mcp/remote-http\"}"
        ], env);
        expect(installed.code).toBe(0);
        const installId = (parseJson(installed.stdout) as { resource: { id: string } }).resource.id;

        const bound = await runHub([
          "extensions",
          "bind",
          "--json",
          "--installId",
          installId,
          "--toolSlug",
          "search",
          "--allowedSurfaces",
          "codex"
        ], env);
        expect(bound.code).toBe(0);
        const bindingId = (parseJson(bound.stdout) as { resource: { binding: { id: string } } }).resource.binding.id;

        const activated = await runHub(["extensions", "activate", "--json", "--bindingId", bindingId], env);
        expect(activated.code).toBe(0);

        const descriptor = await runHub(["acp", "descriptor", "--json"], env);
        expect(descriptor.code).toBe(0);
        const descriptorPayload = parseJson(descriptor.stdout) as { descriptor: { tools: Array<{ name: string }>; mcpServers: unknown[] }; receipt: { toolName: string } };
        expect(descriptorPayload.descriptor.tools.map((tool) => tool.name)).toContain("remote.search");
        expect(JSON.stringify(descriptorPayload)).not.toContain("vault://");
        expect(descriptorPayload.receipt.toolName).toBe("hub_acp_render_descriptor");

        const session = await runHub(["acp", "session", "--json", "--providerAdapter", "zed"], env);
        expect(session.code).toBe(0);
        const sessionPayload = parseJson(session.stdout) as { acpSession: { id: string; capabilitySnapshotId: string }; receipt: { toolName: string } };
        expect(sessionPayload.receipt.toolName).toBe("hub_acp_create_session");

        const invoked = await runHub([
          "acp",
          "invoke",
          "--json",
          "--acpSessionId",
          sessionPayload.acpSession.id,
          "--tool",
          "remote.search",
          "--input",
          "{\"query\":\"goose\"}"
        ], env);
        // The tool did not run: the envelope still prints in full, and the verb exits 1 like
        // `hub invoke-tool` does for the same decision.
        expect(invoked.code).toBe(1);
        expect(parseJson(invoked.stdout)).toMatchObject({
          invocation: {
            decision: "needs_approval",
            approval: { toolName: "remote.search", status: "pending" },
            receipt: { toolName: "hub_invoke_tool" }
          }
        });
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
