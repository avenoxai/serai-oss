import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("run event commands", () => {
    it("starts, appends, lists, and finishes a run through the JSONL runtime store", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-runs-"));
      const storePath = join(tempDir, "store.jsonl");
      try {
        const env = { SERAI_STORE_PATH: storePath };
        const start = await runHub([
          "run-start",
          "--json",
          "--title",
          "CLI run",
          "--task",
          "smoke",
          "--idempotencyKey",
          "cli-run-smoke",
          "--input",
          JSON.stringify({ visible: "yes", token: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" })
        ], env);
        expect(start.code).toBe(0);
        const started = parseJson(start.stdout) as { run: { id: string; safeSummary: Record<string, unknown> }; event: { sequence: number } };
        expect(started.event.sequence).toBe(1);
        expect(started.run.safeSummary).toEqual({ visible: "yes" });

        const appended = await runHub([
          "run-event",
          "--json",
          "--runId",
          started.run.id,
          "--runEvent",
          "ContextCompiled",
          "--idempotencyKey",
          "ctx-smoke",
          "--input",
          JSON.stringify({ contextSnapshotId: "snap_cli", apiKey: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" })
        ], env);
        expect(appended.code).toBe(0);
        const event = parseJson(appended.stdout) as { event: { sequence: number; safePayload: Record<string, unknown> } };
        expect(event.event.sequence).toBe(2);
        expect(event.event.safePayload).toEqual({ contextSnapshotId: "snap_cli" });
        expect((event.event as { risk?: string }).risk).toBeUndefined();

        const explicitRisk = await runHub([
          "run-event",
          "--json",
          "--runId",
          started.run.id,
          "--runEvent",
          "ToolRequested",
          "--tool",
          "github.push_branch",
          "--risk",
          "external",
          "--idempotencyKey",
          "tool-risk-smoke"
        ], env);
        expect(explicitRisk.code).toBe(0);
        expect((parseJson(explicitRisk.stdout) as { event: { risk?: string } }).event.risk).toBe("external");

        const timeline = await runHub(["run-timeline", "--json", "--runId", started.run.id], env);
        expect(timeline.code).toBe(0);
        const listed = parseJson(timeline.stdout) as { timeline: { items: Array<{ eventType: string }>; cursors: { latestSequence: number } } };
        expect(listed.timeline.items.map((item) => item.eventType)).toEqual(["RunStarted", "ContextCompiled", "ToolRequested"]);
        expect(listed.timeline.cursors.latestSequence).toBe(3);

        const finished = await runHub(["run-finish", "--json", "--runId", started.run.id, "--summary", "done"], env);
        expect(finished.code).toBe(0);
        const done = parseJson(finished.stdout) as { run: { status: string }; event: { eventType: string; sequence: number } };
        expect(done.run.status).toBe("succeeded");
        expect(done.event).toMatchObject({ eventType: "RunFinished", sequence: 4 });
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("P5.R6: hook-precompact auto-creates a compaction artifact only with --auto-artifact", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-autoartifact-"));
      const storePath = join(tempDir, "store.jsonl");
      try {
        const env = { SERAI_STORE_PATH: storePath };
        const start = await runHub(["run-start", "--json", "--title", "compact run", "--task", "snapshot"], env);
        expect(start.code).toBe(0);
        const runId = (parseJson(start.stdout) as { run: { id: string } }).run.id;

        // Opt-in: the flag auto-snapshots the active run.
        const withFlag = await runHub(["hook-precompact", "--surface", "codex", "--runId", runId, "--autoArtifact", "--json"], env);
        expect(withFlag.code).toBe(0);
        const withResp = parseJson(withFlag.stdout) as { autoArtifact?: { artifact: { kind: string; sourceRunId?: string } } };
        expect(withResp.autoArtifact?.artifact.kind).toBe("run-summary");
        expect(withResp.autoArtifact?.artifact.sourceRunId).toBe(runId);

        // Default: no flag, no artifact (opt-in only).
        const withoutFlag = await runHub(["hook-precompact", "--surface", "codex", "--runId", runId, "--json"], env);
        expect(withoutFlag.code).toBe(0);
        const withoutResp = parseJson(withoutFlag.stdout) as { autoArtifact?: unknown };
        expect(withoutResp.autoArtifact).toBeUndefined();
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("B8: compaction-artifact requires --sourceReceipt before creating an artifact", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-compaction-artifact-"));
      const storePath = join(tempDir, "store.jsonl");
      try {
        const result = await runHub([
          "compaction-artifact",
          "--json",
          "--workspace",
          "ws_demo",
          "--project",
          "proj_serai",
          "--actor",
          "agent_codex",
          "--surface",
          "codex",
          "--subject",
          "missing source receipt",
          "--content",
          "{\"note\":\"no source receipt\"}"
        ], { SERAI_STORE_PATH: storePath });

        expect(result.code).not.toBe(0);
        const parsed = parseJson(result.stdout) as { error?: { message?: string } };
        expect(parsed.error?.message).toBe("compaction-artifact requires --sourceReceipt with at least one source receipt id.");
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
