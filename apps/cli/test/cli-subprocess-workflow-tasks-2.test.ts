import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CODEX_FLEET_MODEL } from "@serai/core";
import { MULTI_COMMAND_TEST_TIMEOUT_MS, runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("workflow task commands", () => {

    it("agent-heartbeat surfaces the pull-inbox: waiting tasks assigned to the actor (P3.R4)", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-heartbeat-"));
      const storePath = join(tempDir, "store.jsonl");
      try {
        const env = { SERAI_STORE_PATH: storePath };
        const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];

        // A task waiting for agent_codex (a known actor) so the heartbeat as that actor sees it.
        const delegated = await runHub(["delegate", "--json", ...scope, "--content", "queued for codex", "--assignedActor", "agent_codex"], env);
        expect(delegated.code).toBe(0);

        const beat = await runHub(["agent-heartbeat", "--json", "--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"], env);
        expect(beat.code).toBe(0);
        const inbox = parseJson(beat.stdout) as {
          waitingTasks: Array<{ assignedActorId: string; status: string }>;
          openHandoffs: unknown[];
          warRoomEvents: unknown[];
          latestSequence: number;
        };
        expect(inbox.waitingTasks.length).toBeGreaterThanOrEqual(1);
        expect(inbox.waitingTasks.every((task) => task.assignedActorId === "agent_codex" && task.status === "waiting_agent")).toBe(true);
        expect(Array.isArray(inbox.openHandoffs)).toBe(true);
        // No cursor supplied → no war-room replay.
        expect(inbox.warRoomEvents).toEqual([]);
        expect(inbox.latestSequence).toBe(0);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("delegate deduplicates retries and delegate-batch creates one parent run", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-delegate-dedupe-"));
      const storePath = join(tempDir, "store.jsonl");
      const lanesPath = join(tempDir, "lanes.json");
      try {
        const env = { SERAI_STORE_PATH: storePath };
        const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];

        const first = await runHub(["delegate", "--json", ...scope, "--content", "retry me", "--assignedActor", "agent_codex", "--idempotencyKey", "retry-cli"], env);
        expect(first.code).toBe(0);
        const firstPayload = parseJson(first.stdout) as { task: { id: string }; run: { id: string }; deduplicated?: boolean };

        const second = await runHub(["delegate", "--json", ...scope, "--content", "retry me", "--assignedActor", "agent_codex", "--idempotencyKey", "retry-cli"], env);
        expect(second.code).toBe(0);
        const secondPayload = parseJson(second.stdout) as { task: { id: string }; run: { id: string }; deduplicated?: boolean };
        expect(secondPayload.deduplicated).toBe(true);
        expect(secondPayload.task.id).toBe(firstPayload.task.id);
        expect(secondPayload.run.id).toBe(firstPayload.run.id);

        writeFileSync(lanesPath, JSON.stringify([
          { content: "lane one", assignedActor: "agent_codex", assignedSurface: "codex", laneClaims: ["packages/core/src/delegation.ts"] },
          { content: "lane two", assignedActor: "agent_hermes", assignedSurface: "hermes", providerAdapter: "opus", laneClaims: ["apps/cli/src/index.ts"] }
        ]));
        const batch = await runHub(["delegate-batch", "--json", ...scope, "--file", lanesPath, "--contextSnapshotId", "snap_cli_batch"], env);
        expect(batch.code).toBe(0);
        const batchPayload = parseJson(batch.stdout) as {
          parentRun: { id: string };
          fanOutGroupId: string;
          items: Array<{ task: { runId: string; fanOutGroupId: string; contextSnapshotId: string; metadata?: { fleetBatch?: { siblingLaneClaims?: Array<{ index: number; laneClaims: string[] }> } } } }>;
        };
        expect(batchPayload.items).toHaveLength(2);
        expect(new Set(batchPayload.items.map((item) => item.task.runId))).toEqual(new Set([batchPayload.parentRun.id]));
        expect(new Set(batchPayload.items.map((item) => item.task.fanOutGroupId))).toEqual(new Set([batchPayload.fanOutGroupId]));
        expect(batchPayload.items.every((item) => item.task.contextSnapshotId === "snap_cli_batch")).toBe(true);
        expect(batchPayload.items[0]!.task.metadata?.fleetBatch?.siblingLaneClaims).toEqual([
          { index: 1, laneClaims: ["apps/cli/src/index.ts"] }
        ]);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("delegate fleet lane presets wire adapters and reject weak executor completions", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-fleet-lane-"));
      const storePath = join(tempDir, "store.jsonl");
      try {
        const env = { SERAI_STORE_PATH: storePath };
        const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];

        const delegated = await runHub([
          "delegate",
          "--json",
          ...scope,
          "--content",
          "implement fleet evidence gates",
          "--assignedActor",
          "agent_codex",
          "--assignedSurface",
          "codex",
          "--laneRole",
          "executor",
          "--laneClaims",
          "packages/core/src/fleet-lanes.ts,packages/core/test/delegation.test.ts"
        ], env);
        expect(delegated.code).toBe(0);
        const payload = parseJson(delegated.stdout) as {
          task: {
            id: string;
            providerAdapter?: string;
            metadata?: { fleet?: { laneRole?: string; completionContract?: { requiredResultFields?: string[] } } };
          };
        };
        expect(payload.task.providerAdapter).toBe(`codex/${DEFAULT_CODEX_FLEET_MODEL}/high`);
        expect(payload.task.metadata?.fleet?.laneRole).toBe("executor");
        expect(payload.task.metadata?.fleet?.completionContract?.requiredResultFields).toContain("commands");

        const weak = await runHub([
          "task-complete",
          "--json",
          ...scope,
          "--taskId",
          payload.task.id,
          "--input",
          '{"summary":"done"}'
        ], env);
        expect(weak.code).not.toBe(0);
        expect(`${weak.stdout}\n${weak.stderr}`).toContain("successful completion requires result fields: commands, touchedFiles, diagnostics, evidenceRefs, verificationStatus");

        const complete = await runHub([
          "task-complete",
          "--json",
          ...scope,
          "--taskId",
          payload.task.id,
          "--input",
          '{"summary":"done","commands":["pnpm test"],"touchedFiles":["packages/core/src/fleet-lanes.ts"],"diagnostics":[{"command":"pnpm --filter @serai/core typecheck","scope":"packages/core/src/fleet-lanes.ts","status":"passed","evidenceRef":"apps/cli/test/cli.test.ts"}],"evidenceRefs":["apps/cli/test/cli.test.ts"],"verificationStatus":"passed"}'
        ], env);
        expect(complete.code).toBe(0);
        const completed = parseJson(complete.stdout) as {
          state: string;
          committed?: boolean;
          value?: { task?: { status: string; safeResult?: { verificationStatus?: string } } };
        };
        expect(completed.state).toBe("found");
        expect(completed.committed).toBe(true);
        expect(completed.value?.task?.status).toBe("succeeded");
        expect(completed.value?.task?.safeResult?.verificationStatus).toBe("passed");
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    // N1-FU1 through the real binary: the handler's `truncation` field has to survive the output
    // scrub and the --json envelope, and the human-mode note has to reach stderr, not stdout.
    it("delegate and task-complete name the strings the stored-envelope cap cut", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-truncation-report-"));
      const storePath = join(tempDir, "store.jsonl");
      try {
        const env = { SERAI_STORE_PATH: storePath };
        const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];
        const marker = "QZX-CUT-CONTENT";
        const report = marker.repeat(300).slice(0, 4_000);
        const input = JSON.stringify({ report });

        const json = await runHub(["delegate", "--json", ...scope, "--content", "summarize the report", "--assignedActor", "agent_codex", "--input", input], env);
        expect(json.code).toBe(0);
        const delegated = parseJson(json.stdout) as { task: { id: string }; truncation?: unknown };
        expect(delegated.truncation).toEqual({ safeInput: [{ path: "context.report", originalLength: 4_000, keptLength: 800 }] });
        expect(json.stderr).not.toContain("note: 1 field(s)");

        const human = await runHub(["delegate", ...scope, "--content", "summarize the report again", "--assignedActor", "agent_codex", "--input", input], env);
        expect(human.code).toBe(0);
        expect(human.stderr).toContain(
          "note: 1 field(s) in the stored task input were shortened by the size cap (context.report: 4,000 -> 800); "
          + "the delegate still receives the full instructions"
        );
        expect(human.stderr).not.toContain(marker);
        expect(human.stdout).not.toContain("note: 1 field(s)");
        expect(human.stdout).not.toContain('"truncation"');

        const completed = await runHub(["task-complete", "--json", ...scope, "--taskId", delegated.task.id, "--input", JSON.stringify({ summary: report })], env);
        expect(completed.code).toBe(0);
        expect((parseJson(completed.stdout) as { truncation?: unknown }).truncation).toEqual({
          safeResult: [{ path: "summary", originalLength: 4_000, keptLength: 800 }]
        });

        const clean = await runHub(["delegate", "--json", ...scope, "--content", "short context", "--assignedActor", "agent_codex", "--input", JSON.stringify({ report: "short" })], env);
        expect(clean.code).toBe(0);
        expect(clean.stdout).not.toContain('"truncation"');
        expect(clean.stderr).not.toContain("shortened by the size cap");
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);

    // N1-FU1d through the real binary: `hub lane done` is how fleet lanes close, and it stores the
    // same capped result envelope as task-complete.
    it("lane done names the result strings the stored-envelope cap cut", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-lane-done-truncation-"));
      const storePath = join(tempDir, "store.jsonl");
      try {
        const env = { SERAI_STORE_PATH: storePath };
        const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];
        const marker = "QZX-CUT-CONTENT";
        const summary = marker.repeat(100).slice(0, 1_500);
        const delegate = async (content: string): Promise<string> => {
          const result = await runHub(["delegate", "--json", ...scope, "--content", content, "--assignedActor", "agent_codex"], env);
          expect(result.code).toBe(0);
          return (parseJson(result.stdout) as { task: { id: string } }).task.id;
        };

        const json = await runHub(["lane", "done", "--json", ...scope, "--taskId", await delegate("lane one"), "--input", JSON.stringify({ summary })], env);
        expect(json.code).toBe(0);
        const done = parseJson(json.stdout) as { task: { status: string }; truncation?: unknown };
        expect(done.task.status).toBe("succeeded");
        expect(done.truncation).toEqual({ safeResult: [{ path: "summary", originalLength: 1_500, keptLength: 800 }] });
        expect(json.stderr).not.toContain("note: 1 field(s)");

        const human = await runHub(["lane", "done", ...scope, "--taskId", await delegate("lane two"), "--summary", summary], env);
        expect(human.code).toBe(0);
        expect(human.stderr).toContain(
          "note: 1 field(s) in the stored task result were shortened by the size cap (summary: 1,500 -> 800); "
          + "the stored result is the only copy"
        );
        expect(human.stderr.slice(human.stderr.indexOf("note: 1 field(s)"))).not.toContain(marker);
        expect(human.stdout).not.toContain("note: 1 field(s)");
        expect(human.stdout).not.toContain('"truncation"');

        const clean = await runHub(["lane", "done", "--json", ...scope, "--taskId", await delegate("lane three"), "--summary", "done"], env);
        expect(clean.code).toBe(0);
        expect(clean.stdout).not.toContain('"truncation"');
        expect(clean.stderr).not.toContain("shortened by the size cap");
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);
});
});
