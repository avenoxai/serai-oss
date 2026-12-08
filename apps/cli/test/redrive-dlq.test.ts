import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendOutboxRecord,
  readOutboxRecords,
  writeSyncState,
  type OutboxRecord
} from "@serai/core";
import { daemonPidfilePath } from "../src/agent-config.js";
import {
  handleRedriveDlqCommand,
  REDRIVABLE_DLQ_ERROR_KIND_HELP,
  REDRIVABLE_DLQ_ERROR_KINDS,
  PRE_REDRIVE_SNAPSHOT_KEEP,
  REFUSED_REDRIVE_METHOD_ALLOWLIST
} from "../src/handlers/sync-triage.js";

const NOW = new Date("2026-07-12T12:00:00.000Z");

let root: string;
let cacheDir: string;
let homeDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-redrive-dlq-"));
  cacheDir = join(root, "repo", ".serai", "cache");
  homeDir = join(root, "home");
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(join(homeDir, ".serai"), { recursive: true });
  writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: 0, pushedKeys: [] });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function coach(seq: number, id: string, updatedAt: string, suggestionKey = "same-key"): OutboxRecord {
  return {
    schemaVersion: 2,
    seq,
    operationId: `operation-${seq}`,
    key: `operation-${seq}`,
    method: "appendCoachSuppression",
    args: [{
      id,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      suggestionKey,
      updatedAt
    }],
    createdAt: updatedAt
  };
}

function receipt(seq: number, id: string): OutboxRecord {
  return {
    schemaVersion: 2,
    seq,
    operationId: `operation-${seq}`,
    key: `operation-${seq}`,
    method: "appendReceipt",
    args: [{ id, updatedAt: `2026-07-12T11:00:0${seq}.000Z` }],
    createdAt: `2026-07-12T11:00:0${seq}.000Z`
  };
}

function letter(
  record: OutboxRecord,
  errorKind: "permanent" | "capacity" | "unknown-method" = "permanent",
  error?: string
): string {
  return JSON.stringify({
    schemaVersion: 2,
    failedAt: record.createdAt,
    seq: record.seq,
    operationId: record.operationId,
    key: record.key,
    method: record.method,
    errorKind,
    error: error ?? (errorKind === "capacity" ? "Outbox total cap exceeded" : "test quarantine"),
    ...(errorKind === "capacity" ? { spilled: "outbox-cap" } : {}),
    record
  });
}

function writeDlq(generation: "current" | "rotated", lines: string[]): string {
  const path = join(cacheDir, `outbox.dlq.jsonl${generation === "rotated" ? ".1" : ""}`);
  writeFileSync(path, `${lines.join("\n")}\n`);
  return path;
}

/**
 * The 2026-09 Skill Forge cohort: production refused every observation with the same
 * server-side predicate error for a week, the drain classified each refusal `permanent`,
 * and the high-water mark advanced past all of them. Nothing was ever written remotely.
 */
const REFUSAL = "observation_actor_authority_mismatch";

function observation(seq: number, id: string, updatedAt?: string): OutboxRecord {
  const stamp = updatedAt ?? `2026-07-12T10:${String(seq % 60).padStart(2, "0")}:00.000Z`;
  return {
    schemaVersion: 2,
    seq,
    operationId: `operation-${seq}`,
    key: `operation-${seq}`,
    method: "appendSkillForgeObservation",
    args: [{ id, workspaceId: "ws_demo", projectId: "proj_serai", updatedAt: stamp }],
    createdAt: stamp
  };
}

/** A payload-keyless write: no `id`, no `sourceHash`, so its identity falls back to operationId. */
function intentState(seq: number, method: OutboxRecord["method"]): OutboxRecord {
  const stamp = `2026-07-12T10:${String(seq % 60).padStart(2, "0")}:00.000Z`;
  return {
    schemaVersion: 2,
    seq,
    operationId: `operation-${seq}`,
    key: `operation-${seq}`,
    method,
    args: [{ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "actor_1", intent: "governed" }],
    createdAt: stamp
  };
}

/** Flags that together unlock a named-refusal re-drive; every one of them is mandatory. */
const REFUSED_FLAGS = {
  requeueRefused: true,
  errorKind: "permanent",
  method: "appendSkillForgeObservation",
  errorContains: REFUSAL
} as const;

/**
 * Reproduce the production shape: the drain acked PAST every refused letter, so the mark is
 * above their seqs, while the outbox sequence counter kept climbing beyond the mark.
 */
function seedAckedPastRefusals(): void {
  writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: 900, pushedKeys: [] });
  writeFileSync(
    join(cacheDir, "outbox.seq.json"),
    JSON.stringify({ schemaVersion: 2, nextSeq: 1000, committedSeq: 999 })
  );
}

function pendingIds(): string[] {
  return readOutboxRecords(cacheDir).map((record) => (record.args[0] as { id: string }).id);
}

/** Byte-exact snapshot of a directory tree, so a dry run can be proved inert. */
function snapshotTree(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (current: string, prefix: string): void => {
    const entries = readdirSync(current, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const full = join(current, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, relative);
      else files[relative] = readFileSync(full).toString("base64");
    }
  };
  walk(dir, "");
  return files;
}

function dlqLines(generation: "current" | "rotated"): string[] {
  const path = join(cacheDir, `outbox.dlq.jsonl${generation === "rotated" ? ".1" : ""}`);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean);
}

describe("cache redrive-dlq", () => {
  it("derives the advertised --errorKind choices from the accepted runtime set", () => {
    expect(REDRIVABLE_DLQ_ERROR_KIND_HELP).toContain(`(${REDRIVABLE_DLQ_ERROR_KINDS.join(" | ")})`);
    expect(REDRIVABLE_DLQ_ERROR_KINDS).toEqual([
      "capacity",
      "permanent",
      "unknown-method",
      "attempts-exhausted",
      "already-applied"
    ]);
  });

  it.each([
    {
      label: "sequence",
      mutate: (value: Record<string, unknown>) => ({ ...value, seq: 99 })
    },
    {
      label: "method",
      mutate: (value: Record<string, unknown>) => ({ ...value, method: "appendReceipt" })
    }
  ])("keeps a DLQ line with a mismatched $label envelope quarantined", async ({ mutate }) => {
    const source = coach(1, "coach-id", "2026-07-12T11:00:00.000Z");
    const envelope = JSON.parse(letter(source)) as Record<string, unknown>;
    const dlqPath = writeDlq("current", [JSON.stringify(mutate(envelope))]);

    const result = await handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true },
      now: NOW
    });

    expect(result).toMatchObject({ malformed: 1, requeued: 0, archived: 0 });
    expect(readOutboxRecords(cacheDir)).toEqual([]);
    expect(readFileSync(dlqPath, "utf8")).toContain("coach-id");
  });

  it("plans oldest-first dedup while leaving malformed, acked, and currently-pending rows safe", async () => {
    writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: 1, pushedKeys: [] });
    const old = coach(2, "old-id", "2026-07-12T10:00:00.000Z");
    const newest = coach(3, "new-id", "2026-07-12T11:00:00.000Z");
    const pending = receipt(4, "already-pending");
    writeDlq("rotated", ["{malformed", letter(receipt(1, "acked")), letter(old)]);
    writeDlq("current", [letter(newest), letter(pending)]);
    appendOutboxRecord(cacheDir, "appendReceipt", pending.args);

    const result = await handleRedriveDlqCommand({ flags: { cacheDir, homeDir }, now: NOW });

    expect(result).toMatchObject({
      mode: "dry-run",
      scanned: 5,
      malformed: 1,
      deduped: 1,
      requeued: 1,
      skipped: 2,
      archived: 0
    });
    expect(readFileSync(join(cacheDir, "outbox.dlq.jsonl.1"), "utf8")).toContain("malformed");
  });

  it("applies a method-filtered re-drive with new seqs and archives only consumed lines", async () => {
    const old = coach(1, "old-id", "2026-07-12T10:00:00.000Z");
    const newest = coach(2, "new-id", "2026-07-12T11:00:00.000Z");
    const unrelated = receipt(3, "keep-me");
    writeDlq("rotated", [letter(old)]);
    const currentPath = writeDlq("current", [letter(newest), letter(unrelated)]);

    const result = await handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, method: "appendCoachSuppression" },
      now: NOW
    });

    expect(result).toMatchObject({
      mode: "apply",
      scanned: 3,
      filteredOut: 1,
      deduped: 1,
      requeued: 1,
      archived: 2,
      archivedGenerations: 2
    });
    const pending = readOutboxRecords(cacheDir);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ seq: 1, method: "appendCoachSuppression" });
    expect(pending[0]!.args[0]).toMatchObject({ id: "new-id" });
    expect(readFileSync(currentPath, "utf8")).toContain("keep-me");
    expect(readdirSync(cacheDir).filter((name) => name.includes("redriven"))).toHaveLength(2);
  });

  it("requeues a capacity (cap-spill) dead letter by default — no method filter needed", async () => {
    // The Jul 14 outage spilled ~10k appendHookEvent records to the DLQ when the
    // outbox hit its total cap. Those are recoverable, so a plain redrive (no
    // errorKind gate) must requeue them; if it silently left them, the outage's
    // data would stay lost.
    const spilled = receipt(1, "cap-spilled-hook-event");
    const dlqPath = writeDlq("current", [letter(spilled, "capacity")]);

    const result = await handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true },
      now: NOW
    });

    expect(result).toMatchObject({ requeued: 1, skipped: 0, archived: 1 });
    const pending = readOutboxRecords(cacheDir);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ method: "appendReceipt" });
    expect(pending[0]!.args[0]).toMatchObject({ id: "cap-spilled-hook-event" });
    expect(existsSync(dlqPath)).toBe(false);
  });

  it("requeues only capacity spills under --errorKind, leaving terminal failures quarantined", async () => {
    // The gate the unattended daemon redrive relies on: a cap-spill never failed a real push,
    // but a "permanent" letter did. Replaying the latter on a timer would churn a poison record
    // forever, so it has to stay in the DLQ untouched — including its raw line.
    const spilled = receipt(1, "cap-spilled");
    const terminal = receipt(2, "validation-rejected");
    const dlqPath = writeDlq("current", [letter(spilled, "capacity"), letter(terminal, "permanent")]);

    const result = await handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, errorKind: "capacity" },
      now: NOW
    });

    expect(result).toMatchObject({
      mode: "apply",
      errorKind: "capacity",
      scanned: 2,
      filteredOut: 1,
      requeued: 1,
      archived: 1
    });
    const pending = readOutboxRecords(cacheDir);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.args[0]).toMatchObject({ id: "cap-spilled" });
    const remaining = readFileSync(dlqPath, "utf8");
    expect(remaining).toContain("validation-rejected");
    expect(remaining).not.toContain("cap-spilled");
  });

  it("re-drives a capacity spill whose seq trails the high-water mark", async () => {
    // Regression (observed live 2026-07-25): 10,265 cap-spills sat at seq <= 519455 while the
    // drain's lastPushedSeq had advanced to 577636 on later records, so the acked-seq guard
    // skipped every one of them — `hub cache:redrive-dlq` reported "requeued 0" and the crit
    // telling the operator to run it could never clear. A cap-spill never reached the push path,
    // so the high-water mark says nothing about it.
    writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: 900, pushedKeys: [] });
    const spilled = receipt(1, "cap-spilled-below-hwm");
    writeDlq("current", [letter(spilled, "capacity")]);

    const result = await handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, errorKind: "capacity" },
      now: NOW
    });

    expect(result).toMatchObject({ requeued: 1, skipped: 0, archived: 1 });
    expect(readOutboxRecords(cacheDir)[0]!.args[0]).toMatchObject({ id: "cap-spilled-below-hwm" });
  });

  it("still treats a terminal dead letter below the high-water mark as already acked", async () => {
    // The guard stays intact for every other kind: a "permanent" letter did reach the push path,
    // so a seq at or under the mark really does mean the drain acked it.
    writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: 900, pushedKeys: [] });
    const dlqPath = writeDlq("current", [letter(receipt(1, "acked-terminal"), "permanent")]);

    const result = await handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true },
      now: NOW
    });

    expect(result).toMatchObject({ requeued: 0, skipped: 1 });
    expect(readOutboxRecords(cacheDir)).toEqual([]);
    // A letter that was NOT re-queued must stay the operator's surviving copy. Archiving it into a
    // `.redriven-*` file that no code path reads used to make the DLQ look drained while nothing
    // had been delivered.
    expect(result).toMatchObject({ archived: 0, retained: 1 });
    expect(readFileSync(dlqPath, "utf8")).toContain("acked-terminal");
    expect(readdirSync(cacheDir).filter((name) => name.includes("redriven"))).toEqual([]);
  });

  it("rejects an unknown --errorKind instead of silently re-driving everything", async () => {
    writeDlq("current", [letter(receipt(1, "cap-spilled"), "capacity")]);

    await expect(handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, errorKind: "transient" },
      now: NOW
    })).rejects.toThrow(
      `Unknown DLQ errorKind: transient. Expected one of ${REDRIVABLE_DLQ_ERROR_KINDS.join(", ")}.`
    );
    expect(readOutboxRecords(cacheDir)).toEqual([]);
  });

  it("recovers a crash after requeue by deduping the new pending record before archive", async () => {
    writeDlq("current", [letter(coach(1, "coach-id", "2026-07-12T11:00:00.000Z"))]);

    await expect(handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true },
      now: NOW,
      afterRequeue: () => { throw new Error("injected crash before archive"); }
    })).rejects.toThrow("injected crash before archive");
    expect(readOutboxRecords(cacheDir)).toHaveLength(1);
    expect(existsSync(join(cacheDir, "outbox.dlq.jsonl"))).toBe(true);

    const recovered = await handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true },
      now: new Date("2026-07-12T12:01:00.000Z")
    });

    expect(recovered).toMatchObject({ requeued: 0, skipped: 1, archived: 1 });
    expect(readOutboxRecords(cacheDir)).toHaveLength(1);
    expect(existsSync(join(cacheDir, "outbox.dlq.jsonl"))).toBe(false);
  });

  it("refuses apply while a live daemon owns the pidfile unless force is explicit", async () => {
    writeDlq("current", [letter(coach(1, "coach-id", "2026-07-12T11:00:00.000Z"))]);
    writeFileSync(daemonPidfilePath(homeDir), JSON.stringify({
      schemaVersion: 1,
      pid: process.pid,
      startedAt: NOW.toISOString(),
      heartbeatAt: NOW.toISOString(),
      surface: "codex"
    }));

    await expect(handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true },
      now: NOW
    })).rejects.toThrow("sync daemon is live");

    await expect(handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, force: true },
      now: NOW
    })).resolves.toMatchObject({ requeued: 1, archived: 1 });
  });
});

describe("cache redrive-dlq --archiveRetained", () => {
  it("clears selected-but-undeliverable letters out of the live DLQ", async () => {
    // After round 1 nothing could clear a terminal letter that will never be deliverable, and the
    // only remaining removal was the 32 MiB rotation that UNLINKS the older generation — the file
    // where retained refused letters sit. This is that removal, opt-in and named.
    writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: 900, pushedKeys: [] });
    const junk = letter(receipt(1, "never-deliverable"), "permanent", "schema_rejected");
    const keep = letter(coach(2, "other-method", "2026-07-12T11:00:00.000Z"), "permanent", "schema_rejected");
    const dlqPath = writeDlq("current", [junk, keep]);

    const result = await handleRedriveDlqCommand({
      flags: {
        cacheDir,
        homeDir,
        apply: true,
        archiveRetained: true,
        method: "appendReceipt",
        errorKind: "permanent",
        errorContains: "schema_rejected"
      },
      now: NOW
    });

    expect(result).toMatchObject({
      requeued: 0,
      archivedRetained: 1,
      archived: 1,
      retained: 0,
      archivedGenerations: 1
    });
    expect(readOutboxRecords(cacheDir)).toEqual([]);
    expect(readFileSync(dlqPath, "utf8")).toBe(`${keep}\n`);
  });

  it("refuses to bury the cohort --requeueRefused would recover", async () => {
    // The reviewer's probe: one flag different from the recovery command cleared all five
    // recoverable letters, the live DLQ file vanished, and a later --requeueRefused dry run
    // reported `scanned: 0`. Nothing warned.
    seedAckedPastRefusals();
    writeDlq("current", Array.from({ length: 5 }, (_, index) =>
      letter(observation(101 + index, `obs-${index}`), "permanent", REFUSAL)));
    const before = snapshotTree(cacheDir);

    await expect(handleRedriveDlqCommand({
      flags: {
        cacheDir,
        homeDir,
        apply: true,
        archiveRetained: true,
        method: "appendSkillForgeObservation",
        errorKind: "permanent",
        errorContains: REFUSAL
      },
      now: NOW
    })).rejects.toThrow(
      "Refusing to archive 5 RECOVERABLE letter(s): a further re-drive would still deliver them. "
      + "Recover them first with --requeueRefused --errorKind permanent --method appendSkillForgeObservation "
      + `--errorContains '${REFUSAL}', or pass --discardRecoverable to destroy the only copy on purpose.`
    );
    // Refusal must precede every mutation, snapshot included.
    expect(snapshotTree(cacheDir)).toEqual(before);
  });

  it.each([
    {
      label: "capacity letters held back by --limit",
      errorKind: "capacity" as const,
      method: "appendSkillForgeObservation",
      needle: "Outbox total cap exceeded",
      build: (index: number) => letter(observation(101 + index, `obs-${index}`), "capacity")
    },
    {
      label: "above-the-mark permanent letters of a non-allowlisted method",
      errorKind: "permanent" as const,
      method: "appendReceipt",
      needle: "schema_rejected_by_server",
      build: (index: number) => letter(receipt(1001 + index, `junk-${index}`), "permanent", "schema_rejected_by_server")
    }
  ])("refuses to bury $label", async ({ errorKind, method, needle, build }) => {
    // `recoverableIdentities` was gated on the --requeueRefused cohort only, so an ORDINARY
    // re-drive's leftovers — capacity spills, and permanent letters above the high-water mark —
    // were swept into the archive with `recoverableLetters: 0` and no refusal (reviewer probe P6:
    // wouldRequeue 5 -> archivedRetained 4, live DLQ gone).
    writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: 900, pushedKeys: [] });
    writeDlq("current", Array.from({ length: 5 }, (_, index) => build(index)));
    const clearFlags = { cacheDir, homeDir, archiveRetained: true, method, errorKind, errorContains: needle };
    const argv = ["cache", "redrive-dlq", "--limit", "1"];

    const plan = await handleRedriveDlqCommand({
      flags: { ...clearFlags, limit: 1 },
      argv,
      now: NOW
    });

    expect(plan).toMatchObject({ recoverableLetters: 4, wouldArchiveRetained: 4 });
    expect(plan.humanLines.join("\n")).toContain("! 4 of the selected letter(s) are RECOVERABLE");

    const before = snapshotTree(cacheDir);
    await expect(handleRedriveDlqCommand({
      flags: { ...clearFlags, apply: true, limit: 1 },
      argv,
      now: NOW
    })).rejects.toThrow(/^Refusing to archive 4 RECOVERABLE letter\(s\)/);
    expect(snapshotTree(cacheDir)).toEqual(before);

    // The override still works and says what it destroyed.
    const forced = await handleRedriveDlqCommand({
      flags: { ...clearFlags, apply: true, limit: 1, discardRecoverable: true },
      argv,
      now: NOW
    });
    expect(forced).toMatchObject({ requeued: 1, archivedRetained: 4, archivedRecoverableLetters: 4 });
  });

  it("clears the recoverable cohort only behind --discardRecoverable", async () => {
    seedAckedPastRefusals();
    const dlqPath = writeDlq("current", [
      letter(observation(101, "obs-a"), "permanent", REFUSAL),
      letter(observation(102, "obs-b"), "permanent", REFUSAL)
    ]);

    const result = await handleRedriveDlqCommand({
      flags: {
        cacheDir,
        homeDir,
        apply: true,
        archiveRetained: true,
        discardRecoverable: true,
        method: "appendSkillForgeObservation",
        errorKind: "permanent",
        errorContains: REFUSAL
      },
      now: NOW
    });

    expect(result).toMatchObject({
      recoverableLetters: 2,
      archivedRecoverableLetters: 2,
      archivedRetained: 2,
      archived: 2,
      requeued: 0
    });
    expect(existsSync(dlqPath)).toBe(false);
  });

  it("warns in the dry run when the selection is recoverable", async () => {
    seedAckedPastRefusals();
    writeDlq("current", [letter(observation(101, "obs-a"), "permanent", REFUSAL)]);

    const result = await handleRedriveDlqCommand({
      flags: {
        cacheDir,
        homeDir,
        archiveRetained: true,
        method: "appendSkillForgeObservation",
        errorKind: "permanent",
        errorContains: REFUSAL
      },
      now: NOW
    });

    expect(result).toMatchObject({ recoverableLetters: 1, wouldArchiveRetained: 1 });
    expect(result.humanLines.join("\n")).toContain(
      "! 1 of the selected letter(s) are RECOVERABLE: a further re-drive would still deliver them."
    );
  });

  it("refuses --archiveRetained without --errorContains", async () => {
    writeDlq("current", [letter(receipt(1, "junk"), "permanent")]);
    const before = snapshotTree(cacheDir);

    await expect(handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, archiveRetained: true, method: "appendReceipt", errorKind: "permanent" },
      now: NOW
    })).rejects.toThrow(
      "--archiveRetained requires --errorContains <text>: clearing dead letters is always for a named error, never for a whole method."
    );
    expect(snapshotTree(cacheDir)).toEqual(before);
  });

  it.each([
    {
      label: "--method",
      flags: { errorKind: "permanent", errorContains: "schema_rejected" },
      message: "--archiveRetained requires --method <outboxMethod> and --errorKind <kind>: clearing dead letters is never a whole-DLQ sweep."
    },
    {
      label: "--errorKind",
      flags: { method: "appendReceipt", errorContains: "schema_rejected" },
      message: "--archiveRetained requires --method <outboxMethod> and --errorKind <kind>: clearing dead letters is never a whole-DLQ sweep."
    }
  ])("refuses --archiveRetained without $label", async ({ flags, message }) => {
    writeDlq("current", [letter(receipt(1, "junk"), "permanent")]);
    const before = snapshotTree(cacheDir);

    await expect(handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, archiveRetained: true, ...flags },
      now: NOW
    })).rejects.toThrow(message);
    expect(snapshotTree(cacheDir)).toEqual(before);
  });

  it("refuses to combine --archiveRetained with --requeueRefused", async () => {
    seedAckedPastRefusals();
    writeDlq("current", [letter(observation(101, "obs-a"), "permanent", REFUSAL)]);

    await expect(handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, archiveRetained: true, ...REFUSED_FLAGS },
      now: NOW
    })).rejects.toThrow(
      "--archiveRetained cannot be combined with --requeueRefused: one invocation either recovers letters or clears them, never both."
    );
    expect(readOutboxRecords(cacheDir)).toEqual([]);
  });

  it("previews the clear-out without mutating anything", async () => {
    writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: 900, pushedKeys: [] });
    writeDlq("current", [
      letter(receipt(1, "junk-a"), "permanent", "schema_rejected"),
      letter(receipt(2, "junk-b"), "permanent", "schema_rejected")
    ]);
    const before = snapshotTree(cacheDir);

    const result = await handleRedriveDlqCommand({
      flags: {
        cacheDir,
        homeDir,
        archiveRetained: true,
        method: "appendReceipt",
        errorKind: "permanent",
        errorContains: "schema_rejected"
      },
      now: NOW
    });

    expect(result).toMatchObject({
      mode: "dry-run",
      wouldRequeue: 0,
      wouldArchive: 2,
      wouldArchiveRetained: 2,
      wouldRetain: 0,
      archived: 0
    });
    expect(result.humanLines.join("\n")).toContain("Would archive 2 retained");
    expect(snapshotTree(cacheDir)).toEqual(before);
  });
});

describe("cache redrive-dlq --requeueRefused", () => {
  it.each([
    { method: "setSessionIntentState" as const },
    { method: "setActorScopeIntentState" as const }
  ])("refuses --requeueRefused for the payload-keyless method $method", async ({ method }) => {
    // These payloads carry no `id`/`sourceHash`, so naturalOperationIdentity falls back to the
    // operationId that appendOutboxRecord re-mints. Identity dedupe AND the pending-identity guard
    // become no-ops and a re-run double-enqueues (verified by the reviewer: 2 letters -> 4 records).
    seedAckedPastRefusals();
    writeDlq("current", [letter(intentState(101, method), "permanent", REFUSAL)]);

    await expect(handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, ...REFUSED_FLAGS, method },
      now: NOW
    })).rejects.toThrow(
      `--requeueRefused does not accept --method ${method}. Eligible methods: `
      + `${REFUSED_REDRIVE_METHOD_ALLOWLIST.join(", ")}. A refused letter is re-driven only for a method whose `
      + "payload carries its own natural identity and whose durable write is idempotent on that key, "
      + "so neither identity dedupe nor a second delivery can turn into a duplicate row."
    );
    expect(readOutboxRecords(cacheDir)).toEqual([]);
  });

  it("accepts exactly the allowlisted method", async () => {
    expect(REFUSED_REDRIVE_METHOD_ALLOWLIST).toEqual(["appendSkillForgeObservation"]);
    seedAckedPastRefusals();
    writeDlq("current", [letter(observation(101, "obs-a"), "permanent", REFUSAL)]);

    await expect(handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, ...REFUSED_FLAGS },
      now: NOW
    })).resolves.toMatchObject({ requeued: 1 });
  });

  it("re-queues server-refused letters below the high-water mark with fresh seqs in seq order", async () => {
    seedAckedPastRefusals();
    writeDlq("rotated", [letter(observation(101, "obs-a"), "permanent", REFUSAL)]);
    writeDlq("current", [
      letter(observation(102, "obs-b"), "permanent", REFUSAL),
      letter(observation(103, "obs-c"), "permanent", REFUSAL)
    ]);

    const result = await handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, ...REFUSED_FLAGS },
      now: NOW
    });

    expect(result).toMatchObject({
      mode: "apply",
      requeueRefused: true,
      errorContains: REFUSAL,
      scanned: 3,
      filteredOut: 0,
      eligibleByErrorText: 3,
      requeued: 3,
      skipped: 0,
      archived: 3,
      retained: 0,
      archivedGenerations: 2
    });
    // Original seq order, and every replay carries a NEW outbox sequence above the drain mark.
    expect(pendingIds()).toEqual(["obs-a", "obs-b", "obs-c"]);
    expect(readOutboxRecords(cacheDir).map((record) => record.seq)).toEqual([1000, 1001, 1002]);
    expect(existsSync(join(cacheDir, "outbox.dlq.jsonl"))).toBe(false);
    expect(existsSync(join(cacheDir, "outbox.dlq.jsonl.1"))).toBe(false);
    expect(readdirSync(cacheDir).filter((name) => name.includes("redriven"))).toHaveLength(2);
  });

  it.each([
    {
      label: "--errorKind permanent",
      flags: { method: "appendSkillForgeObservation", errorContains: REFUSAL },
      message:
        "--requeueRefused requires --errorKind permanent: a refused letter is re-driven only for the refusal kind it was recorded under."
    },
    {
      label: "--method",
      flags: { errorKind: "permanent", errorContains: REFUSAL },
      message:
        "--requeueRefused requires --method <outboxMethod>: a refused letter is re-driven only for one named write method."
    },
    {
      label: "--errorContains",
      flags: { errorKind: "permanent", method: "appendSkillForgeObservation" },
      message:
        "--requeueRefused requires --errorContains <text>: a refused letter is re-driven only for a named server refusal, never for every permanent failure."
    }
  ])("refuses --requeueRefused without $label", async ({ flags, message }) => {
    seedAckedPastRefusals();
    writeDlq("current", [letter(observation(101, "obs-a"), "permanent", REFUSAL)]);
    const before = snapshotTree(cacheDir);

    await expect(handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, requeueRefused: true, ...flags },
      now: NOW
    })).rejects.toThrow(message);
    expect(snapshotTree(cacheDir)).toEqual(before);
  });

  it("refuses an --errorContains needle shorter than eight characters", async () => {
    seedAckedPastRefusals();
    writeDlq("current", [letter(observation(101, "obs-a"), "permanent", REFUSAL)]);

    await expect(handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, ...REFUSED_FLAGS, errorContains: "mismatch".slice(0, 5) },
      now: NOW
    })).rejects.toThrow(
      "--errorContains must be at least 8 characters (got 5): a shorter needle would select unrelated dead letters."
    );
    expect(readOutboxRecords(cacheDir)).toEqual([]);
  });

  it("leaves a permanent letter whose error text does not name the refusal in place", async () => {
    seedAckedPastRefusals();
    const dlqPath = writeDlq("current", [
      letter(observation(101, "obs-named"), "permanent", REFUSAL),
      letter(observation(102, "obs-other"), "permanent", "observation_payload_invalid")
    ]);

    const result = await handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, ...REFUSED_FLAGS },
      now: NOW
    });

    expect(result).toMatchObject({
      scanned: 2,
      filteredOut: 1,
      eligibleByErrorText: 1,
      requeued: 1,
      archived: 1,
      retained: 0
    });
    expect(pendingIds()).toEqual(["obs-named"]);
    const remaining = readFileSync(dlqPath, "utf8");
    expect(remaining).toContain("obs-other");
    expect(remaining).not.toContain("obs-named");
  });

  it("matches --errorContains case-sensitively", async () => {
    seedAckedPastRefusals();
    writeDlq("current", [letter(observation(101, "obs-a"), "permanent", REFUSAL)]);

    const result = await handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, ...REFUSED_FLAGS, errorContains: REFUSAL.toUpperCase() },
      now: NOW
    });

    expect(result).toMatchObject({ filteredOut: 1, eligibleByErrorText: 0, requeued: 0, archived: 0 });
    expect(readOutboxRecords(cacheDir)).toEqual([]);
  });

  it("re-queues --limit oldest letters per invocation and retains the rest in place", async () => {
    seedAckedPastRefusals();
    const ids = ["obs-1", "obs-2", "obs-3", "obs-4", "obs-5"];
    writeDlq("current", ids.map((id, index) => letter(observation(101 + index, id), "permanent", REFUSAL)));
    const argv = ["cache", "redrive-dlq", "--limit", "2"];

    const first = await handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, limit: 2, ...REFUSED_FLAGS },
      argv,
      now: NOW
    });

    expect(first).toMatchObject({ limit: 2, requeued: 2, skipped: 3, archived: 2, retained: 3 });
    expect(pendingIds()).toEqual(["obs-1", "obs-2"]);
    // The three that did not fit stay in the live DLQ, in their original order and bytes.
    expect(dlqLines("current")).toEqual(
      ["obs-3", "obs-4", "obs-5"].map((id, index) => letter(observation(103 + index, id), "permanent", REFUSAL))
    );

    const second = await handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, limit: 2, ...REFUSED_FLAGS },
      argv,
      now: new Date("2026-07-12T12:01:00.000Z")
    });

    expect(second).toMatchObject({ requeued: 2, archived: 2, retained: 1 });
    expect(pendingIds()).toEqual(["obs-1", "obs-2", "obs-3", "obs-4"]);

    const third = await handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, limit: 2, ...REFUSED_FLAGS },
      argv,
      now: new Date("2026-07-12T12:02:00.000Z")
    });

    expect(third).toMatchObject({ requeued: 1, archived: 1, retained: 0 });
    expect(pendingIds()).toEqual(["obs-1", "obs-2", "obs-3", "obs-4", "obs-5"]);
    expect(existsSync(join(cacheDir, "outbox.dlq.jsonl"))).toBe(false);

    const fourth = await handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, limit: 2, ...REFUSED_FLAGS },
      argv,
      now: new Date("2026-07-12T12:03:00.000Z")
    });

    expect(fourth).toMatchObject({ scanned: 0, requeued: 0, archived: 0, retained: 0 });
  });

  it("ignores the shared --limit default when the operator did not type it", async () => {
    seedAckedPastRefusals();
    const ids = Array.from({ length: 20 }, (_, index) => `obs-${index + 1}`);
    writeDlq("current", ids.map((id, index) => letter(observation(101 + index, id), "permanent", REFUSAL)));

    const result = await handleRedriveDlqCommand({
      // `--limit` carries a shared oclif default of 16; silently capping a recovery at 16 letters
      // would strand the rest with no explanation.
      flags: { cacheDir, homeDir, apply: true, limit: 16, ...REFUSED_FLAGS },
      argv: ["cache", "redrive-dlq"],
      now: NOW
    });

    expect(result).toMatchObject({ requeued: 20, retained: 0 });
    expect(result).not.toHaveProperty("limit");
  });

  it.each([
    { label: "zero", limit: 0 },
    { label: "negative", limit: -1 },
    { label: "fractional", limit: 1.5 }
  ])("rejects a non-positive-integer --limit ($label)", async ({ limit }) => {
    seedAckedPastRefusals();
    writeDlq("current", [letter(observation(101, "obs-a"), "permanent", REFUSAL)]);

    await expect(handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, limit, ...REFUSED_FLAGS },
      argv: ["cache", "redrive-dlq", "--limit", String(limit)],
      now: NOW
    })).rejects.toThrow("cache redrive-dlq --limit must be a positive integer.");
    expect(readOutboxRecords(cacheDir)).toEqual([]);
  });

  it("refuses to re-queue past the outbox byte cap and mutates nothing", async () => {
    vi.stubEnv("SERAI_OUTBOX_MAX_BYTES", "400");
    seedAckedPastRefusals();
    writeDlq("current", [
      letter(observation(101, "obs-a"), "permanent", REFUSAL),
      letter(observation(102, "obs-b"), "permanent", REFUSAL),
      letter(observation(103, "obs-c"), "permanent", REFUSAL)
    ]);
    const before = snapshotTree(cacheDir);

    // Re-queuing past the cap would spill the very records being recovered straight back
    // into the DLQ as `capacity` letters. Refuse, name the numbers, and suggest a batch size.
    await expect(handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, ...REFUSED_FLAGS },
      now: NOW
    })).rejects.toThrow(
      /^Refusing to re-queue 3 refused letter\(s\): \d+ byte\(s\) needed but only 400 byte\(s\) of outbox headroom \(cap 400, used 0\)\. .*--limit/s
    );
    expect(snapshotTree(cacheDir)).toEqual(before);

    const recovered = await handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, limit: 1, ...REFUSED_FLAGS },
      argv: ["cache", "redrive-dlq", "--limit", "1"],
      now: NOW
    });

    expect(recovered).toMatchObject({ requeued: 1, retained: 2 });
    // Recovery must never manufacture the failure mode it is recovering from.
    expect(dlqLines("current").some((line) => line.includes("\"errorKind\":\"capacity\""))).toBe(false);
  });

  it("archives a refused letter whose identity is already pending instead of re-queueing it twice", async () => {
    seedAckedPastRefusals();
    const already = observation(101, "obs-a");
    appendOutboxRecord(cacheDir, "appendSkillForgeObservation", already.args);
    writeDlq("current", [letter(already, "permanent", REFUSAL)]);

    const result = await handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, ...REFUSED_FLAGS },
      now: NOW
    });

    expect(result).toMatchObject({ requeued: 0, skipped: 1, archived: 1, retained: 0 });
    expect(pendingIds()).toEqual(["obs-a"]);
    expect(existsSync(join(cacheDir, "outbox.dlq.jsonl"))).toBe(false);
  });

  it("preserves every retained line byte-for-byte, including CRLF, blanks and a missing final newline", async () => {
    // The round-1 rewrite read through readline and re-joined with "\n" plus a forced trailing
    // newline, so blank lines vanished, CRLF folded to LF and a terminator-less last line grew one.
    // "byte-for-byte" is claimed in the synopsis, the docs and this test title; make it true.
    seedAckedPastRefusals();
    const keepCrlf = `${letter(receipt(5, "other-method"), "permanent", REFUSAL)}\r\n`;
    const keepUtf8 = `${letter(observation(106, "obs-ünïcode-☃"), "permanent", "payload_invalid")}\n`;
    const rotatedBytes = [
      "{malformed\n",
      "\n",
      keepCrlf,
      `${letter(observation(101, "obs-a"), "permanent", REFUSAL)}\n`,
      "\n",
      keepUtf8.replace(/\n$/, "")
    ].join("");
    const currentBytes = [
      `${letter(observation(102, "obs-b"), "permanent", REFUSAL)}\r\n`,
      "\n",
      `${letter(observation(103, "obs-c"), "capacity")}\n`
    ].join("");
    writeFileSync(join(cacheDir, "outbox.dlq.jsonl.1"), rotatedBytes);
    writeFileSync(join(cacheDir, "outbox.dlq.jsonl"), currentBytes);

    const result = await handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, ...REFUSED_FLAGS },
      now: NOW
    });

    expect(result).toMatchObject({ malformed: 1, requeued: 2, archived: 2, archivedGenerations: 2 });
    expect(pendingIds()).toEqual(["obs-a", "obs-b"]);
    // Every surviving byte, in order, terminators included. No line gained or lost one.
    expect(readFileSync(join(cacheDir, "outbox.dlq.jsonl.1"), "utf8"))
      .toBe(["{malformed\n", "\n", keepCrlf, "\n", keepUtf8.replace(/\n$/, "")].join(""));
    expect(readFileSync(join(cacheDir, "outbox.dlq.jsonl"), "utf8"))
      .toBe(["\n", `${letter(observation(103, "obs-c"), "capacity")}\n`].join(""));
    // The archive keeps the consumed lines with their own original terminators too.
    const archives = readdirSync(cacheDir).filter((name) => name.includes("redriven"));
    expect(archives).toHaveLength(2);
    const currentArchive = archives.find((name) => name.startsWith("outbox.dlq.jsonl.redriven"));
    expect(readFileSync(join(cacheDir, currentArchive!), "utf8"))
      .toBe(`${letter(observation(102, "obs-b"), "permanent", REFUSAL)}\r\n`);
  });

  it("never decodes surviving bytes: invalid UTF-8 survives in the file and in the snapshot", async () => {
    // Round 2 read and wrote through utf8, so an invalid byte became U+FFFD on the way back out —
    // in the rollback snapshot too, meaning even the safety copy could not restore the original.
    seedAckedPastRefusals();
    const consumed = Buffer.from(`${letter(observation(101, "obs-a"), "permanent", REFUSAL)}\n`, "utf8");
    // A letter whose payload carries raw invalid UTF-8; it is filtered out, so it must survive.
    const dirtyLetter = Buffer.concat([
      Buffer.from(`{"schemaVersion":2,"failedAt":"x","seq":7,"key":"k","method":"appendReceipt","errorKind":"permanent","error":"`, "utf8"),
      Buffer.from([0xc3, 0x28, 0xff]),
      Buffer.from(`","record":{"seq":7,"method":"appendReceipt","args":[{"id":"dirty"}]}}\n`, "utf8")
    ]);
    const garbage = Buffer.concat([Buffer.from("{not-json", "utf8"), Buffer.from([0xff, 0xfe]), Buffer.from("\n", "utf8")]);
    const rotatedBytes = Buffer.concat([garbage, consumed, dirtyLetter]);
    const currentBytes = Buffer.concat([
      Buffer.from(`${letter(observation(102, "obs-b"), "permanent", REFUSAL)}\n`, "utf8"),
      Buffer.from([0xfe, 0xff, 0x0a])
    ]);
    const rotatedPath = join(cacheDir, "outbox.dlq.jsonl.1");
    const currentPath = join(cacheDir, "outbox.dlq.jsonl");
    writeFileSync(rotatedPath, rotatedBytes);
    writeFileSync(currentPath, currentBytes);

    const result = await handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, ...REFUSED_FLAGS },
      now: NOW
    });

    expect(result).toMatchObject({ requeued: 2, archived: 2 });
    const stamp = NOW.toISOString().replace(/[:.]/g, "-");
    // The rollback snapshot is a byte-exact copy of what was on disk.
    expect(Buffer.compare(readFileSync(`${rotatedPath}.pre-redrive-${stamp}`), rotatedBytes)).toBe(0);
    expect(Buffer.compare(readFileSync(`${currentPath}.pre-redrive-${stamp}`), currentBytes)).toBe(0);
    // Surviving lines keep their exact bytes; no U+FFFD substitution anywhere.
    expect(Buffer.compare(readFileSync(rotatedPath), Buffer.concat([garbage, dirtyLetter]))).toBe(0);
    expect(Buffer.compare(readFileSync(currentPath), Buffer.from([0xfe, 0xff, 0x0a]))).toBe(0);
    expect(readFileSync(rotatedPath).includes(Buffer.from([0xef, 0xbf, 0xbd]))).toBe(false);
  });

  it("preserves malformed and filtered lines byte-for-byte across both generations", async () => {
    seedAckedPastRefusals();
    const rotated = [
      "{malformed",
      letter(receipt(5, "other-method"), "permanent", REFUSAL),
      letter(observation(101, "obs-a"), "permanent", REFUSAL)
    ];
    const current = [
      letter(observation(102, "obs-b"), "permanent", REFUSAL),
      letter(observation(103, "obs-c"), "capacity")
    ];
    writeDlq("rotated", rotated);
    writeDlq("current", current);

    const result = await handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, ...REFUSED_FLAGS },
      now: NOW
    });

    expect(result).toMatchObject({
      scanned: 5,
      malformed: 1,
      filteredOut: 2,
      requeued: 2,
      archived: 2,
      archivedGenerations: 2
    });
    expect(pendingIds()).toEqual(["obs-a", "obs-b"]);
    expect(dlqLines("rotated")).toEqual([rotated[0], rotated[1]]);
    expect(dlqLines("current")).toEqual([current[1]]);
  });

  it("refuses apply while a live daemon owns the pidfile, and --force cannot override it", async () => {
    // A live drain racing the re-queue IS crash-window (b): the daemon can ack the fresh records
    // between the append and the DLQ rewrite, after which a re-run delivers them a second time.
    // For `capacity` letters --force is legitimate (the daemon re-drives itself); here it is not.
    seedAckedPastRefusals();
    writeDlq("current", [letter(observation(101, "obs-a"), "permanent", REFUSAL)]);
    writeFileSync(daemonPidfilePath(homeDir), JSON.stringify({
      schemaVersion: 1,
      pid: process.pid,
      startedAt: NOW.toISOString(),
      heartbeatAt: NOW.toISOString(),
      surface: "codex"
    }));

    await expect(handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, ...REFUSED_FLAGS },
      now: NOW
    })).rejects.toThrow(/Refusing to re-drive server-refused dead letters while the sync daemon is live \(pid \d+\)\. Stop the daemon first; --force does not override this\. If no daemon is actually running, inspect or remove its pidfile: \S+/);

    await expect(handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, force: true, ...REFUSED_FLAGS },
      now: NOW
    })).rejects.toThrow("--force does not override this");
    expect(readOutboxRecords(cacheDir)).toEqual([]);
    expect(dlqLines("current")).toHaveLength(1);
  });

  it("recovers from a crash between append and rewrite when re-run BEFORE a drain", async () => {
    // Crash window (a): the records are queued but the DLQ was not rewritten. Re-running the same
    // command before any drain is the CORRECT recovery — the pending-identity guard recognises them
    // and archives the letters as superseded. `requeued: 0` with `archived: N` is the healthy shape.
    seedAckedPastRefusals();
    writeDlq("current", [
      letter(observation(101, "obs-a"), "permanent", REFUSAL),
      letter(observation(102, "obs-b"), "permanent", REFUSAL)
    ]);

    await expect(handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, ...REFUSED_FLAGS },
      now: NOW,
      afterRequeue: () => { throw new Error("injected crash before rewrite"); }
    })).rejects.toThrow("injected crash before rewrite");
    expect(pendingIds()).toEqual(["obs-a", "obs-b"]);
    expect(dlqLines("current")).toHaveLength(2);

    const rerun = await handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, ...REFUSED_FLAGS },
      now: new Date("2026-07-12T12:05:00.000Z")
    });

    expect(rerun).toMatchObject({ requeued: 0, supersededLetters: 2, archived: 2, retained: 0 });
    expect(pendingIds()).toEqual(["obs-a", "obs-b"]);
    expect(existsSync(join(cacheDir, "outbox.dlq.jsonl"))).toBe(false);
  });

  it("delivers twice when the same crash is re-run AFTER a drain", async () => {
    // Crash window (b), pinned as characterization: once the drain acks the fresh sequences the
    // pending-identity guard can no longer see them, so the re-run queues the records a second
    // time. This is harmless ONLY because REFUSED_REDRIVE_METHOD_ALLOWLIST restricts the mode to
    // methods whose durable write is idempotent on a payload-carried natural key.
    seedAckedPastRefusals();
    writeDlq("current", [
      letter(observation(101, "obs-a"), "permanent", REFUSAL),
      letter(observation(102, "obs-b"), "permanent", REFUSAL)
    ]);

    await expect(handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, ...REFUSED_FLAGS },
      now: NOW,
      afterRequeue: () => { throw new Error("injected crash before rewrite"); }
    })).rejects.toThrow("injected crash before rewrite");
    const drainedThrough = Math.max(...readOutboxRecords(cacheDir).map((record) => record.seq));
    writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: drainedThrough, pushedKeys: [] });

    const rerun = await handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, ...REFUSED_FLAGS },
      now: new Date("2026-07-12T12:05:00.000Z")
    });

    expect(rerun).toMatchObject({ requeued: 2, archived: 2 });
    expect(pendingIds()).toEqual(["obs-a", "obs-b", "obs-a", "obs-b"]);
  });

  it.each([
    { label: "after the archive is written", step: "archive-written" as const, index: 0 },
    { label: "after the first generation is installed", step: "generation-installed" as const, index: 0 },
    { label: "after the second generation is installed", step: "generation-installed" as const, index: 1 }
  ])("restores every DLQ generation when the rewrite fails $label", async ({ step, index }) => {
    // The DLQ is the only surviving copy. A failure part-way through the rewrite must leave the
    // live generations byte-identical to the pre-run state; the queued outbox records are the
    // documented consistent remainder (crash window (a): re-run before a drain to settle them).
    seedAckedPastRefusals();
    const rotatedBytes = `${letter(observation(101, "obs-a"), "permanent", REFUSAL)}\n`
      + `${letter(receipt(5, "keep-rotated"), "permanent", REFUSAL)}\n`;
    const currentBytes = `${letter(observation(102, "obs-b"), "permanent", REFUSAL)}\n`
      + `${letter(receipt(6, "keep-current"), "permanent", REFUSAL)}\n`;
    writeFileSync(join(cacheDir, "outbox.dlq.jsonl.1"), rotatedBytes);
    writeFileSync(join(cacheDir, "outbox.dlq.jsonl"), currentBytes);

    await expect(handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, ...REFUSED_FLAGS },
      now: NOW,
      afterRewriteStep: (emitted, emittedIndex) => {
        if (emitted === step && emittedIndex === index) throw new Error("injected rewrite failure");
      }
    })).rejects.toThrow("injected rewrite failure");

    expect(readFileSync(join(cacheDir, "outbox.dlq.jsonl.1"), "utf8")).toBe(rotatedBytes);
    expect(readFileSync(join(cacheDir, "outbox.dlq.jsonl"), "utf8")).toBe(currentBytes);
    // Half-written archives from the failed attempt must not be left to block a re-run.
    expect(readdirSync(cacheDir).filter((name) => name.includes("redriven"))).toEqual([]);
    expect(pendingIds()).toEqual(["obs-a", "obs-b"]);
  });

  it("restores every generation it can, names the ones it cannot, and keeps the original failure", async () => {
    // The round-2 rollback aborted at the first failing generation, replaced the original error
    // with the restore error, and reported no snapshot paths — leaving a half-rewritten last copy
    // and a bare EACCES with no recovery instruction.
    seedAckedPastRefusals();
    const rotatedBytes = `${letter(observation(101, "obs-a"), "permanent", REFUSAL)}\n`
      + `${letter(receipt(5, "keep-rotated"), "permanent", REFUSAL)}\n`;
    const currentBytes = `${letter(observation(102, "obs-b"), "permanent", REFUSAL)}\n`
      + `${letter(receipt(6, "keep-current"), "permanent", REFUSAL)}\n`;
    const rotatedPath = join(cacheDir, "outbox.dlq.jsonl.1");
    const currentPath = join(cacheDir, "outbox.dlq.jsonl");
    writeFileSync(rotatedPath, rotatedBytes);
    writeFileSync(currentPath, currentBytes);

    const stamp = NOW.toISOString().replace(/[:.]/g, "-");
    const rotatedSnapshot = `${rotatedPath}.pre-redrive-${stamp}`;
    const currentSnapshot = `${currentPath}.pre-redrive-${stamp}`;
    let caught: (Error & { snapshots?: string[] }) | undefined;
    try {
      await handleRedriveDlqCommand({
        flags: { cacheDir, homeDir, apply: true, ...REFUSED_FLAGS },
        now: NOW,
        afterRewriteStep: (step, index) => {
          if (step !== "generation-installed" || index !== 0) return;
          // Make the FIRST generation's restore fail the way the reviewer's probe did — its
          // snapshot becomes unreadable — while the second generation's stays intact.
          chmodSync(rotatedSnapshot, 0o000);
          throw new Error("injected failure after first generation installed");
        }
      });
    } catch (error) {
      caught = error as Error & { snapshots?: string[] };
    } finally {
      chmodSync(rotatedSnapshot, 0o600);
    }

    expect(caught).toBeDefined();
    // (a) the original failure survives, in the message and as `cause`.
    expect(caught!.message).toContain("injected failure after first generation installed");
    expect((caught!.cause as Error | undefined)?.message).toContain("injected failure after first generation installed");
    // (b) every snapshot path is named, machine-readably and in the message.
    expect(caught!.snapshots).toEqual([rotatedSnapshot, currentSnapshot]);
    expect(caught!.message).toContain(rotatedSnapshot);
    expect(caught!.message).toContain(currentSnapshot);
    // (c) which generations came back, and the exact manual line for the one that did not.
    expect(caught!.message).toContain(`cp -p '${rotatedSnapshot}' '${rotatedPath}'`);
    expect(caught!.message).not.toContain(`cp -p '${currentSnapshot}' '${currentPath}'`);
    // The second generation was still restored even though the first failed.
    expect(readFileSync(currentPath, "utf8")).toBe(currentBytes);
    // Snapshots survive a failed run.
    expect(existsSync(rotatedSnapshot)).toBe(true);
    expect(existsSync(currentSnapshot)).toBe(true);
  });

  it("never prunes the snapshot of a run that ended in an error", async () => {
    seedAckedPastRefusals();
    const currentPath = join(cacheDir, "outbox.dlq.jsonl");
    const body = (run: number): string =>
      `${letter(observation(101 + run, `obs-${run}`), "permanent", REFUSAL)}\n`
      + `${letter(receipt(50 + run, `keep-${run}`), "permanent", REFUSAL)}\n`;

    writeFileSync(currentPath, body(0));
    await expect(handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, ...REFUSED_FLAGS },
      now: new Date("2026-07-12T13:00:00.000Z"),
      afterRewriteStep: () => { throw new Error("injected failure"); }
    })).rejects.toThrow("injected failure");
    const failedSnapshot = `${currentPath}.pre-redrive-2026-07-12T13-00-00-000Z`;
    expect(existsSync(failedSnapshot)).toBe(true);

    // Four more SUCCESSFUL runs would evict the oldest under keep-3 if failed snapshots counted.
    for (let run = 1; run <= PRE_REDRIVE_SNAPSHOT_KEEP + 1; run += 1) {
      writeFileSync(currentPath, body(run));
      await handleRedriveDlqCommand({
        flags: { cacheDir, homeDir, apply: true, ...REFUSED_FLAGS },
        now: new Date(`2026-07-12T13:0${run}:00.000Z`)
      });
    }

    expect(existsSync(failedSnapshot)).toBe(true);
    const kept = readdirSync(cacheDir)
      .filter((name) => name.includes("pre-redrive") && !name.endsWith(".tmp") && !name.endsWith(".ok"));
    expect(kept).toHaveLength(PRE_REDRIVE_SNAPSHOT_KEEP + 1);
  });

  it("does not let a leftover staging file occupy a keep-3 slot", async () => {
    seedAckedPastRefusals();
    const currentPath = join(cacheDir, "outbox.dlq.jsonl");
    // A crash between stage and rename leaves this behind; it sorts AFTER the real snapshot.
    const leftover = `${currentPath}.pre-redrive-2026-07-12T99-00-00-000Z.999.${"a".repeat(8)}-0000-0000-0000-000000000000.tmp`;
    writeFileSync(leftover, "leftover");

    for (let run = 0; run < PRE_REDRIVE_SNAPSHOT_KEEP; run += 1) {
      writeFileSync(
        currentPath,
        `${letter(observation(101 + run, `obs-${run}`), "permanent", REFUSAL)}\n`
        + `${letter(receipt(50 + run, `keep-${run}`), "permanent", REFUSAL)}\n`
      );
      await handleRedriveDlqCommand({
        flags: { cacheDir, homeDir, apply: true, ...REFUSED_FLAGS },
        now: new Date(`2026-07-12T14:0${run}:00.000Z`)
      });
    }

    const snapshots = readdirSync(cacheDir)
      .filter((name) => name.includes("pre-redrive") && !name.endsWith(".tmp") && !name.endsWith(".ok"));
    expect(snapshots).toHaveLength(PRE_REDRIVE_SNAPSHOT_KEEP);
    // The leftover was swept, not counted.
    expect(existsSync(leftover)).toBe(false);
  });

  it("snapshots every rewritten generation at 0600 before the first mutation and never overwrites one", async () => {
    seedAckedPastRefusals();
    const currentBytes = `${letter(observation(101, "obs-a"), "permanent", REFUSAL)}\n`
      + `${letter(receipt(6, "keep-current"), "permanent", REFUSAL)}\n`;
    writeFileSync(join(cacheDir, "outbox.dlq.jsonl"), currentBytes);

    const result = await handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, ...REFUSED_FLAGS },
      now: NOW
    });

    const snapshots = readdirSync(cacheDir)
      .filter((name) => name.includes("pre-redrive") && !name.endsWith(".ok") && !name.endsWith(".tmp"));
    expect(snapshots).toHaveLength(1);
    expect(result.snapshots).toEqual([join(cacheDir, snapshots[0]!)]);
    expect(readFileSync(join(cacheDir, snapshots[0]!), "utf8")).toBe(currentBytes);
    expect(statSync(join(cacheDir, snapshots[0]!)).mode & 0o777).toBe(0o600);

    // A second run at the identical timestamp must refuse rather than clobber the first snapshot.
    writeFileSync(join(cacheDir, "outbox.dlq.jsonl"), currentBytes);
    await expect(handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, apply: true, ...REFUSED_FLAGS },
      now: NOW
    })).rejects.toThrow(/Refusing to overwrite an existing pre-redrive snapshot/);
    expect(readFileSync(join(cacheDir, snapshots[0]!), "utf8")).toBe(currentBytes);
  });

  it("keeps only the newest pre-redrive snapshots per generation", async () => {
    seedAckedPastRefusals();
    for (let run = 0; run < PRE_REDRIVE_SNAPSHOT_KEEP + 2; run += 1) {
      writeFileSync(
        join(cacheDir, "outbox.dlq.jsonl"),
        `${letter(observation(101 + run, `obs-${run}`), "permanent", REFUSAL)}\n`
        + `${letter(receipt(50 + run, `keep-${run}`), "permanent", REFUSAL)}\n`
      );
      await handleRedriveDlqCommand({
        flags: { cacheDir, homeDir, apply: true, ...REFUSED_FLAGS },
        now: new Date(`2026-07-12T13:0${run}:00.000Z`)
      });
    }

    const snapshots = readdirSync(cacheDir)
      .filter((name) => name.includes("pre-redrive") && !name.endsWith(".ok") && !name.endsWith(".tmp")).sort();
    expect(snapshots).toHaveLength(PRE_REDRIVE_SNAPSHOT_KEEP);
    // The survivors are the newest ones; the stamp sorts chronologically.
    expect(snapshots.at(-1)).toContain("13-04");
  });

  it("flags a headroom shortfall in the dry run instead of waiting for apply to throw", async () => {
    vi.stubEnv("SERAI_OUTBOX_MAX_BYTES", "400");
    seedAckedPastRefusals();
    writeDlq("current", [
      letter(observation(101, "obs-a"), "permanent", REFUSAL),
      letter(observation(102, "obs-b"), "permanent", REFUSAL),
      letter(observation(103, "obs-c"), "permanent", REFUSAL)
    ]);

    const result = await handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, ...REFUSED_FLAGS },
      now: NOW
    });

    expect(result.outbox.wouldExceedHeadroomBy).toBe(result.outbox.projectedBytes - 400);
    expect(result.outbox.wouldExceedHeadroomBy).toBeGreaterThan(0);
    expect(result.humanLines.join("\n"))
      .toMatch(/^! Outbox headroom shortfall: this re-drive needs \d+ more byte\(s\) than the cap allows; re-run with --limit \d+ or fewer\.$/m);
  });

  it("lists the distinct error texts the --errorContains needle matched", async () => {
    // The needle is only length-checked, so the operator must be able to SEE what a substring
    // swept in across thousands of free-text errors before applying it.
    seedAckedPastRefusals();
    const longTail = `${REFUSAL}: ${"detail-".repeat(40)}`;
    writeDlq("current", [
      letter(observation(101, "obs-a"), "permanent", REFUSAL),
      letter(observation(102, "obs-b"), "permanent", REFUSAL),
      letter(observation(103, "obs-c"), "permanent", longTail)
    ]);

    const result = await handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, ...REFUSED_FLAGS },
      now: NOW
    });

    expect(result.matchedErrorTexts).toEqual([
      { error: REFUSAL, letters: 2 },
      { error: `${longTail.slice(0, 160)}…`, letters: 1 }
    ]);
    expect(result.matchedErrorTexts!.every((entry) => entry.error.length <= 161)).toBe(true);
    expect(result.humanLines.join("\n")).toContain(`2x ${REFUSAL}`);
  });

  it("reports what apply would do without touching a single byte", async () => {
    seedAckedPastRefusals();
    writeDlq("current", [
      letter(observation(101, "obs-a"), "permanent", REFUSAL),
      letter(observation(102, "obs-b"), "permanent", REFUSAL),
      letter(observation(103, "obs-c"), "permanent", REFUSAL),
      letter(observation(104, "obs-other"), "permanent", "observation_payload_invalid")
    ]);
    const before = snapshotTree(cacheDir);

    const result = await handleRedriveDlqCommand({
      flags: { cacheDir, homeDir, limit: 2, ...REFUSED_FLAGS },
      argv: ["cache", "redrive-dlq", "--limit", "2"],
      now: NOW
    });

    expect(result).toMatchObject({
      mode: "dry-run",
      eligibleByErrorText: 3,
      requeued: 2,
      skipped: 1,
      wouldRequeue: 2,
      wouldArchive: 2,
      wouldRetain: 1,
      archived: 0,
      retained: 0
    });
    expect(result.outbox).toMatchObject({ capBytes: 64 * 1024 * 1024, usedBytes: 0 });
    expect(result.outbox!.headroomBytes).toBe(result.outbox!.capBytes - result.outbox!.usedBytes);
    expect(result.outbox!.projectedBytes).toBeGreaterThan(0);
    const printed = result.humanLines.join("\n");
    expect(printed).toContain("Would re-queue 2");
    expect(printed).toContain("Would archive 2");
    expect(printed).toContain("Would retain 1");
    expect(printed).toContain(REFUSAL);
    expect(printed).toMatch(/Outbox headroom: \d+ byte\(s\) free of a \d+-byte cap/);
    expect(snapshotTree(cacheDir)).toEqual(before);
    expect(readOutboxRecords(cacheDir)).toEqual([]);
  });
});
