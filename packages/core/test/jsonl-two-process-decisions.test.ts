import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { JsonlHubStore } from "../src/store.js";

// Two REAL processes over one JSONL journal, both opened before either writes (so each is a
// stale writer from its first call on), racing for decisions that must have exactly one winner:
//
//  - a run's terminal status: one process finishes every run, the other fails every run;
//  - an approval request under one idempotency key, once with the same payload (both must hold
//    the same approval and the same request receipt) and once with different payloads (one
//    approval, the other process is refused).
//
// The in-process two-instance tests pin each decision; this pins that the read, the decision and
// the append are one critical section under actual contention, and that replay agrees.

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RUNS = 10;
const KEYS = 10;
const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
const SESSION = "session_two_process_decisions";

const WRITER = `
  import { existsSync, writeFileSync } from "node:fs";
  import { createDemoDataset } from "./src/fixtures.js";
  import { JsonlHubStore } from "./src/store.js";

  const { Q_FILE, Q_GO, Q_TAG, Q_RESULT } = process.env;
  // Opposite orders, so each process reaches about half of the runs first.
  const runIds = Q_TAG === "alpha" ? JSON.parse(process.env.Q_RUNS) : JSON.parse(process.env.Q_RUNS).reverse();
  const keys = Number(process.env.Q_KEYS);
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
  const store = new JsonlHubStore(createDemoDataset(), Q_FILE);
  writeFileSync(Q_GO + "." + Q_TAG + ".ready", "");
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(Q_GO)) Atomics.wait(wait, 0, 0, 5);

  const approval = (key, branch) => store.requestApproval({
    ...scope, actorId: "agent_codex", sessionId: "session_two_process_decisions",
    toolName: "github.push_branch", riskLevel: "write", reason: "ship from " + Q_TAG,
    input: { repo: "avenox/serai", branch }, idempotencyKey: key
  });
  const runs = {};
  const same = {};
  const conflicting = {};
  for (let index = 0; index < Math.max(runIds.length, keys); index += 1) {
    const runId = runIds[index];
    if (runId) {
      try {
        const done = Q_TAG === "alpha"
          ? store.finishRun({ ...scope, runId, summary: "alpha finished" })
          : store.failRun({ ...scope, runId, summary: "beta failed" });
        runs[runId] = { status: done.run.status, existing: done.existing === true };
      } catch (error) {
        runs[runId] = { error: String(error && error.message) };
      }
    }
    if (index < keys) {
      const replay = approval("same-" + index, "main");
      same[index] = { approvalId: replay.approval.id, receiptId: replay.receipt.id, linked: replay.receipt.approvalId };
      try {
        const won = approval("conflict-" + index, Q_TAG);
        conflicting[index] = { approvalId: won.approval.id, inputHash: won.approval.inputHash };
      } catch (error) {
        conflicting[index] = { error: String(error && error.message) };
      }
    }
  }
  writeFileSync(Q_RESULT, JSON.stringify({ runs, same, conflicting }));
`;

type JournalEvent = { type: string; record?: Record<string, unknown> };
type RunOutcome = { status?: string; existing?: boolean; error?: string };
type WriterResult = {
  runs: Record<string, RunOutcome>;
  same: Record<string, { approvalId: string; receiptId: string; linked: string }>;
  conflicting: Record<string, { approvalId?: string; inputHash?: string; error?: string }>;
};

function runWriter(env: Record<string, string>): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", WRITER], {
      cwd: packageRoot,
      env: { ...process.env, IGNORE_DOTENV: "1", ...env },
      stdio: ["ignore", "ignore", "pipe"]
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4000); });
    child.on("error", rejectRun);
    child.on("close", (code) => resolveRun({ code, stderr }));
  });
}

async function waitForFiles(paths: string[], timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!paths.every((path) => existsSync(path))) {
    if (Date.now() > deadline) throw new Error(`writers did not become ready within ${timeoutMs}ms`);
    await new Promise((tick) => setTimeout(tick, 20));
  }
}

describe("single-winner decisions under two real JSONL writer processes", () => {
  it("gives every run one terminal status and every approval key one approval, in the journal and on replay", async () => {
    const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-two-process-decisions-")));
    const filePath = join(tempDir, "events.jsonl");
    const goPath = join(tempDir, "go");
    const tags = ["alpha", "beta"] as const;
    try {
      const seed = new JsonlHubStore(createDemoDataset(), filePath);
      const runIds = Array.from({ length: RUNS }, (_, index) =>
        seed.startRun({ ...SCOPE, surface: "codex", title: `contended run ${index}` }).run.id);

      const writers = tags.map((tag) => runWriter({
        Q_FILE: filePath, Q_GO: goPath, Q_TAG: tag, Q_RUNS: JSON.stringify(runIds), Q_KEYS: String(KEYS),
        Q_RESULT: join(tempDir, `${tag}.json`)
      }));
      const exits = Promise.all(writers);
      const early = exits.then((results) => { throw new Error(`writers exited early: ${JSON.stringify(results)}`); });
      early.catch(() => undefined);
      await Promise.race([waitForFiles(tags.map((tag) => `${goPath}.${tag}.ready`), 90_000), early]);
      writeFileSync(goPath, "");
      const results = await exits;
      expect(results.map(({ code, stderr }) => (code === 0 ? "ok" : stderr))).toEqual(["ok", "ok"]);

      const [alpha, beta] = tags.map((tag) => JSON.parse(readFileSync(join(tempDir, `${tag}.json`), "utf8")) as WriterResult);
      const events = readFileSync(filePath, "utf8").split("\n").filter(Boolean)
        .map((line) => JSON.parse(line) as JournalEvent);
      const records = (type: string) => events.filter((event) => event.type === type).map((event) => event.record!);
      const replayedStore = new JsonlHubStore(createDemoDataset(), filePath);
      const replayed = replayedStore.snapshot();

      // Terminal run decisions: exactly one process won each run, the other was refused with the
      // winner's status, and neither the journal nor the replay holds a second terminal event.
      const terminalTypes = new Set(["RunFinished", "RunFailed", "RunCancelled"]);
      for (const runId of runIds) {
        const outcomes = [alpha!.runs[runId]!, beta!.runs[runId]!];
        const winners = outcomes.filter((outcome) => outcome.status !== undefined);
        expect(winners).toHaveLength(1);
        expect(winners[0]!.existing).toBe(false);
        const status = winners[0]!.status!;
        expect(status).toBe(outcomes[0]!.status ? "succeeded" : "failed");
        expect(outcomes.find((outcome) => outcome.error !== undefined)?.error).toBe(
          `Run ${runId} is already ${status}; cannot transition to ${status === "succeeded" ? "failed" : "succeeded"}.`
        );
        const journaled = records("run_event").filter((event) => event.runId === runId);
        expect(journaled.filter((event) => terminalTypes.has(String(event.eventType))).map((event) => event.eventType))
          .toEqual([status === "succeeded" ? "RunFinished" : "RunFailed"]);
        expect(journaled.map((event) => event.sequence)).toEqual([1, 2]);
        expect(replayed.runs.find((run) => run.id === runId)?.status).toBe(status);
        expect(replayedStore.getRunTimeline({ workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, runId })
          .items.map((event) => event.eventType))
          .toEqual(["RunStarted", status === "succeeded" ? "RunFinished" : "RunFailed"]);
      }

      // Same key, same payload: both processes hold the one approval and its one request receipt.
      for (let index = 0; index < KEYS; index += 1) {
        const key = `same-${index}`;
        expect(beta!.same[index]).toEqual(alpha!.same[index]);
        const held = alpha!.same[index]!;
        expect(held.linked).toBe(held.approvalId);
        expect(records("approval").filter((approval) => (approval.metadata as { idempotencyKey?: string })?.idempotencyKey === key)
          .map((approval) => [approval.id, approval.requestReceiptId])).toEqual([[held.approvalId, held.receiptId]]);
        expect(records("receipt").filter((receipt) => receipt.idempotencyKey === key && receipt.sessionId === SESSION)
          .map((receipt) => [receipt.id, receipt.approvalId])).toEqual([[held.receiptId, held.approvalId]]);
      }

      // Same key, different payloads: one approval exists, bound to the winner's input, and the
      // other process was refused instead of being handed that approval.
      for (let index = 0; index < KEYS; index += 1) {
        const key = `conflict-${index}`;
        const outcomes = [alpha!.conflicting[index]!, beta!.conflicting[index]!];
        const winners = outcomes.filter((outcome) => outcome.approvalId !== undefined);
        expect(winners).toHaveLength(1);
        expect(outcomes.find((outcome) => outcome.error !== undefined)?.error).toMatch(
          new RegExp(`^Approval idempotency key "${key}" is already held by receipt \\S+ for a different tool, risk or input \\(approval ${winners[0]!.approvalId}\\); retry with a fresh idempotency key\\.$`)
        );
        const stored = replayed.approvals.filter((approval) => approval.metadata?.idempotencyKey === key);
        expect(stored.map((approval) => [approval.id, approval.inputHash, approval.status]))
          .toEqual([[winners[0]!.approvalId, winners[0]!.inputHash, "pending"]]);
        expect(replayed.receipts.filter((receipt) => receipt.idempotencyKey === key).map((receipt) => receipt.approvalId))
          .toEqual([winners[0]!.approvalId]);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 120_000);
});
