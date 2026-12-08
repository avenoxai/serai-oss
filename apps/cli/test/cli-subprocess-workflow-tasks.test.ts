import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { runHub, parseJson } from "./cli-subprocess-helpers.js";
import { useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";

useSpawnSuiteTimeouts();

describe("hub CLI", () => {
describe("workflow task commands", () => {

    it("tasks-list scopes by assignedActor and status, not only workspace/project (P3.R3)", async () => {
      const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-cli-tasks-")));
      const storePath = join(tempDir, "store.jsonl");
      try {
        const env = { SERAI_STORE_PATH: storePath };
        const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];

        const a = await runHub(["delegate", "--json", ...scope, "--content", "task for A", "--assignedActor", "agent_worker_a"], env);
        expect(a.code).toBe(0);
        const taskA = (parseJson(a.stdout) as { task: { id: string } }).task;

        const b = await runHub(["delegate", "--json", ...scope, "--content", "task for B", "--assignedActor", "agent_worker_b"], env);
        expect(b.code).toBe(0);

        // tasks-list is scoped by assignee → only worker A's task.
        const listed = await runHub(["tasks-list", "--json", "--workspace", "ws_demo", "--project", "proj_serai", "--assignedActor", "agent_worker_a"], env);
        expect(listed.code).toBe(0);
        const tasks = (parseJson(listed.stdout) as { tasks: Array<{ id: string; assignedActorId: string; status: string; safeInput: Record<string, unknown> }> }).tasks;
        expect(tasks.map((task) => task.id)).toEqual([taskA.id]);
        expect(tasks[0]!.assignedActorId).toBe("agent_worker_a");
        expect(tasks[0]!.status).toBe("waiting_agent");
        expect(tasks[0]!.safeInput).toMatchObject({ instructions: "task for A" });

        // Regression: schedules-list still scopes its task rows by workspace/project ONLY,
        // so it sees BOTH delegated tasks — proving the assignee filter is distinct.
        const schedules = await runHub(["schedules-list", "--json", "--workspace", "ws_demo", "--project", "proj_serai", "--limit", "50"], env);
        expect(schedules.code).toBe(0);
        const scheduleTasks = (parseJson(schedules.stdout) as { tasks: Array<{ assignedActorId?: string }> }).tasks;
        const assignees = scheduleTasks.map((task) => task.assignedActorId);
        expect(assignees).toContain("agent_worker_a");
        expect(assignees).toContain("agent_worker_b");
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("schedules-list refuses a negative --limit instead of returning an ambiguous empty task page", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-sched-limit-"));
      const storePath = join(tempDir, "store.jsonl");
      try {
        const env = { SERAI_STORE_PATH: storePath };
        const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];
        for (const content of ["first lane", "second lane"]) {
          const delegated = await runHub(["delegate", "--json", ...scope, "--content", content, "--assignedActor", "agent_worker_a"], env);
          expect(delegated.code).toBe(0);
        }

        const list = async (limit: string) => {
          const listed = await runHub(["schedules-list", "--json", "--workspace", "ws_demo", "--project", "proj_serai", `--limit=${limit}`], env);
          return { listed, body: parseJson(listed.stdout) as { tasks?: unknown[]; error?: { message?: string } } };
        };
        const bounded = await list("1");
        expect(bounded.listed.code).toBe(0);
        expect(bounded.body.tasks).toHaveLength(1);
        for (const negative of ["-1", "-1000"]) {
          const refused = await list(negative);
          expect(refused.listed.code).toBe(1);
          expect(refused.body.error?.message).toMatch(/^schedules-list --limit must be a non-negative integer\.$/);
        }
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("does not expose delegation payloads to an actor who cannot read them through schedule listing", async () => {
      const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-cli-schedule-task-guard-")));
      const storePath = join(tempDir, "store.jsonl");
      try {
        const env = { SERAI_STORE_PATH: storePath };
        const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--surface", "cli"];
        const privateInstructions = "private schedule-list delegation payload";

        const delegated = await runHub([
          "delegate", "--json", ...scope, "--actor", "agent_claude_code",
          "--assignedActor", "agent_codex", "--content", privateInstructions
        ], env);
        expect(delegated.code).toBe(0);
        const privateTaskId = (parseJson(delegated.stdout) as { task: { id: string } }).task.id;

        const ownerListing = await runHub([
          "schedules-list", "--json", ...scope, "--actor", "agent_claude_code", "--limit", "50"
        ], env);
        const outsiderListing = await runHub([
          "schedules-list", "--json", ...scope, "--actor", "agent_readonly", "--limit", "50"
        ], env);
        expect(ownerListing.code).toBe(0);
        expect(outsiderListing.code).toBe(0);

        const ownerTasks = (parseJson(ownerListing.stdout) as { tasks: Array<{ id: string }> }).tasks;
        const outsiderPayload = parseJson(outsiderListing.stdout) as { tasks: Array<{ id: string }> };
        expect(ownerTasks.map((task) => task.id)).toContain(privateTaskId);
        expect(outsiderPayload.tasks.map((task) => task.id)).not.toContain(privateTaskId);
        expect(JSON.stringify(outsiderPayload)).not.toContain(privateInstructions);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("filters schedule-listing tasks before the limit and in the human rendering too", async () => {
      const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-cli-schedule-task-limit-guard-")));
      try {
        const env = { SERAI_STORE_PATH: join(tempDir, "store.jsonl") };
        const scope = ["--workspace", "ws_demo", "--project", "proj_serai"];
        const creator = [...scope, "--actor", "agent_claude_code", "--surface", "claude-code"];
        const hidden = ["hidden lane payload one", "hidden lane payload two"];
        const delegate = async (content: string, assignedActor: string) => {
          const delegated = await runHub(["delegate", "--json", ...creator, "--content", content, "--assignedActor", assignedActor], env);
          expect(delegated.code).toBe(0);
          return (parseJson(delegated.stdout) as { task: { id: string } }).task.id;
        };
        // The readable task sits between two unreadable ones, so neither storage order can put
        // it first by accident: a limit applied before the guard would return an empty page.
        await delegate(hidden[0]!, "agent_worker_a");
        const visibleTaskId = await delegate("visible lane payload", "agent_readonly");
        await delegate(hidden[1]!, "agent_worker_a");

        // The one demo actor on a viewer seat: every other one resolves to the workspace owner,
        // who may read all three and would prove nothing about the guard.
        const asDelegate = [...scope, "--actor", "agent_readonly", "--surface", "cli"];
        const limited = await runHub(["schedules-list", "--json", ...asDelegate, "--limit", "1"], env);
        expect(limited.code).toBe(0);
        expect((parseJson(limited.stdout) as { tasks: Array<{ id: string }> }).tasks.map((task) => task.id)).toEqual([visibleTaskId]);

        const human = await runHub(["schedules-list", ...asDelegate, "--limit", "50"], env);
        expect(human.code).toBe(0);
        expect(human.stdout).toContain(visibleTaskId);
        for (const payload of hidden) expect(`${human.stdout}\n${human.stderr}`).not.toContain(payload);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }, 120_000);

    it("guards delegation reads to the creator, delegate, or owner/admin", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-task-read-guard-"));
      const storePath = join(tempDir, "store.jsonl");
      try {
        const env = { SERAI_STORE_PATH: storePath };
        const orchestrator = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_claude_code", "--surface", "claude-code"];
        const delegate = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];
        const outsider = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_readonly", "--surface", "cli"];

        const delegated = await runHub(["delegate", "--json", ...orchestrator, "--content", "private lane", "--assignedActor", "agent_codex"], env);
        expect(delegated.code).toBe(0);
        const { task } = parseJson(delegated.stdout) as { task: { id: string; runId: string } };

        const asked = await runHub(["task", "ask", "--json", ...delegate, "--taskId", task.id, "--question", "Which file?", "--defaultAnswer", "index.ts"], env);
        expect(asked.code).toBe(0);

        const creatorStatus = await runHub(["task-status", "--json", ...orchestrator, "--taskId", task.id], env);
        expect(creatorStatus.code).toBe(0);
        expect((parseJson(creatorStatus.stdout) as {
          state: string;
          value?: { task?: { id: string } };
        })).toMatchObject({ state: "found", value: { task: { id: task.id } } });

        const delegateMessages = await runHub(["task", "messages", "--json", ...delegate, "--taskId", task.id], env);
        expect(delegateMessages.code).toBe(0);
        expect((parseJson(delegateMessages.stdout) as { messages: Array<{ taskId: string }> }).messages.map((message) => message.taskId)).toEqual([task.id]);

        for (const args of [
          ["task-status", "--json", ...outsider, "--taskId", task.id],
          ["task", "brief", task.id, "--json", ...outsider],
          ["task", "messages", "--json", ...outsider, "--taskId", task.id]
        ]) {
          const denied = await runHub(args, env);
          expect(denied.code).toBe(1);
          expect((parseJson(denied.stdout) as { error?: { message?: string } }).error?.message).toMatch(/may not read delegation state/);
        }

        const runScoped = await runHub(["task", "messages", "--json", ...outsider, "--runId", task.runId], env);
        expect(runScoped.code).toBe(0);
        expect((parseJson(runScoped.stdout) as { messages: unknown[] }).messages).toEqual([]);

        const inbox = await runHub(["tasks-list", "--json", ...outsider, "--assignedActor", "agent_codex"], env);
        expect(inbox.code).toBe(1);
        expect((parseJson(inbox.stdout) as { error?: { message?: string } }).error?.message).toMatch(/may not list delegation state assigned to agent_codex/);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
});
});
