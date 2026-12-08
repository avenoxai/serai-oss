import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createEmptyDataset, JsonlHubStore } from "../src/store.js";

// Two REAL processes over one JSONL journal. Both open the store before either writes, so each
// is a stale writer from its first call on: every guarded decision (skill canonical-key
// collision, memory supersession, observation coalescing, receipt chaining) is only right if
// the write path catches up under the file lock before it decides. The in-process two-instance
// tests in store.test.ts pin each decision; this one pins that the lock window holds up under
// actual contention: no deadlock, no lost append, one deterministic order for both processes.

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROUNDS = 12;
const SESSION = "session_two_process_writers";
const SUBJECT = "two-process-db";

const WRITER = `
  import { existsSync, writeFileSync } from "node:fs";
  import { createEmptyDataset, JsonlHubStore } from "./src/store.js";
  import { createMemoryRecord } from "./src/memory.js";
  import { createReceipt } from "./src/receipt.js";
  import { createSkillCandidate } from "./src/skills.js";
  import { createSkillForgeObservation } from "./src/skill-forge.js";

  const { Q_FILE, Q_GO, Q_TAG, Q_RESULT } = process.env;
  const rounds = Number(process.env.Q_ROUNDS);
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
  const session = "session_two_process_writers";
  const store = new JsonlHubStore(createEmptyDataset(), Q_FILE);
  writeFileSync(Q_GO + "." + Q_TAG + ".ready", "");
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(Q_GO)) Atomics.wait(wait, 0, 0, 5);

  let skill = "won";
  try {
    store.appendSkillCandidate(createSkillCandidate({
      ...scope,
      name: "Two process guarded write",
      description: "Both writers race for one canonical key.",
      triggerReason: "Two-process JSONL contention coverage."
    }));
  } catch (error) {
    if (!/canonical-key collision/i.test(String(error))) throw error;
    skill = "collision";
  }

  for (let round = 0; round < rounds; round += 1) {
    store.appendMemory(createMemoryRecord({
      ...scope, namespace: "project.decision", subject: "two-process-db", content: Q_TAG + " round " + round
    }));
    store.appendReceipt(createReceipt({
      ...scope, actorId: "agent_codex", sessionId: session,
      toolName: "hub.two_process_writer", riskLevel: "write", status: "executed",
      input: { writer: Q_TAG, round }
    }));
    store.appendSkillForgeObservation(createSkillForgeObservation({
      ...scope, actorId: "agent_codex", sessionId: session, surface: "codex",
      eventName: "PostToolUse", task: "two process journal contention", toolName: "pnpm.test",
      sourceReceiptIds: ["receipt_" + Q_TAG + "_" + round]
    }));
  }
  writeFileSync(Q_RESULT, JSON.stringify({ skill }));
`;

type JournalEvent = { type: string; record?: Record<string, unknown> };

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

describe("JSONL journal under two real writer processes", () => {
  it("keeps one deterministic order: no deadlock, no lost append, no stale guarded decision", async () => {
    const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-two-process-writers-")));
    const filePath = join(tempDir, "events.jsonl");
    const goPath = join(tempDir, "go");
    const tags = ["alpha", "beta"];
    try {
      const writers = tags.map((tag) => runWriter({
        Q_FILE: filePath, Q_GO: goPath, Q_TAG: tag, Q_ROUNDS: String(ROUNDS), Q_RESULT: join(tempDir, `${tag}.json`)
      }));
      const exits = Promise.all(writers);
      // A writer that dies before it is ready must fail the test at once, not as a ready timeout.
      const early = exits.then((results) => { throw new Error(`writers exited early: ${JSON.stringify(results)}`); });
      early.catch(() => undefined);
      await Promise.race([waitForFiles(tags.map((tag) => `${goPath}.${tag}.ready`), 90_000), early]);
      writeFileSync(goPath, "");
      const results = await exits;

      // No deadlock and no poisoned writer: both processes ran every round to completion.
      expect(results.map(({ code, stderr }) => (code === 0 ? "ok" : stderr))).toEqual(["ok", "ok"]);
      const skillOutcomes = tags
        .map((tag) => (JSON.parse(readFileSync(join(tempDir, `${tag}.json`), "utf8")) as { skill: string }).skill)
        .sort();
      expect(skillOutcomes).toEqual(["collision", "won"]);

      const events = readFileSync(filePath, "utf8").split("\n").filter(Boolean)
        .map((line) => JSON.parse(line) as JournalEvent);
      const records = (type: string) => events.filter((event) => event.type === type).map((event) => event.record!);
      const replayed = new JsonlHubStore(createEmptyDataset(), filePath).snapshot();

      // Guarded skill write: the losing candidate never reached the journal.
      expect(records("skill")).toHaveLength(1);

      // Memory supersession: every writer decided against the journal as it stood under the
      // lock, so each row supersedes exactly the row journaled before it and none was persisted
      // already invalid. Replay leaves the last journaled row as the only live one.
      const memories = records("memory");
      expect(memories).toHaveLength(tags.length * ROUNDS);
      expect(memories.filter((memory) => memory.invalidAt !== undefined)).toEqual([]);
      expect(memories.map((memory) => memory.supersedes)).toEqual(
        memories.map((_, index) => (index === 0 ? undefined : [memories[index - 1]!.id]))
      );
      const replayedMemories = replayed.memories.filter((memory) => memory.subject === SUBJECT);
      expect(replayedMemories).toHaveLength(memories.length);
      expect(replayedMemories.filter((memory) => !memory.invalidAt).map((memory) => memory.id))
        .toEqual([memories.at(-1)!.id]);

      // Receipt chain: one unbroken sequence in journal order, every receipt exactly once, and
      // replay reproduces the journaled hashes.
      const receipts = records("receipt");
      expect(receipts).toHaveLength(tags.length * ROUNDS);
      expect(new Set(receipts.map((receipt) => receipt.id)).size).toBe(receipts.length);
      expect(receipts.map((receipt) => [receipt.sequence, receipt.previousReceiptHash])).toEqual(
        receipts.map((_, index) => [index + 1, index === 0 ? undefined : receipts[index - 1]!.receiptHash])
      );
      expect(replayed.receipts.filter((receipt) => receipt.sessionId === SESSION)
        .map((receipt) => [receipt.id, receipt.sequence, receipt.receiptHash]))
        .toEqual(receipts.map((receipt) => [receipt.id, receipt.sequence, receipt.receiptHash]));

      // Observation coalescing: both writers folded every repeat into the one canonical row.
      const observations = replayed.skillForgeObservations.filter((observation) => observation.sessionId === SESSION);
      expect(observations).toHaveLength(1);
      expect(observations[0]!.metadata?.occurrenceCount).toBe(tags.length * ROUNDS);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 120_000);
});
