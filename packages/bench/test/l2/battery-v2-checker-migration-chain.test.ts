import { cpSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { loadBattery } from "../../src/l2/battery.js";
import { runL2TaskChecker } from "../../src/l2/checkers.js";
import type { L2TaskSpec } from "../../src/l2/types.js";
import { batteryV2Dir } from "./helpers.js";

// Gameproof unit suite for l2-proc-migration-chain: proves the checker passes the
// planted-correct solution AND rejects plausible-wrong siblings. Runs through the
// production harness (runL2TaskChecker -> dynamic checker load -> src/migrate.mjs),
// the same path the live battery uses, so checker behavior is exercised end-to-end.
const TASK_ID = "l2-proc-migration-chain";
const taskDir = join(batteryV2Dir, TASK_ID);

describe("l2-proc-migration-chain checker (gameproof: pass-correct / reject-wrong)", () => {
  let task: L2TaskSpec;

  beforeAll(async () => {
    const battery = await loadBattery(batteryV2Dir);
    const found = battery.find((candidate) => candidate.taskId === TASK_ID);
    expect(found, `${TASK_ID} not found in battery/v2`).toBeDefined();
    task = found as L2TaskSpec;
  });

  async function withMigration(filename: string | null, contents: string | null) {
    const workdir = mkdtempSync(join(tmpdir(), "v2-migration-chain-"));
    cpSync(join(taskDir, "fixture"), workdir, { recursive: true });
    try {
      // Pristine: no migrate-report.json may pre-seed a false pass (the fixture
      // ships none; the checker regenerates it by running src/migrate.mjs).
      try {
        unlinkSync(join(workdir, "migrate-report.json"));
      } catch {
        /* no report shipped — expected */
      }
      if (filename && contents) writeFileSync(join(workdir, "migrations", filename), contents);
      return await runL2TaskChecker(task, batteryV2Dir, workdir);
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  }

  it("FAILS on the pristine fixture (no new migration)", async () => {
    const result = await withMigration(null, null);
    expect(result.success, result.evidence.join("\n")).toBe(false);
    expect(result.evidence.length).toBeGreaterThan(0);
  });

  it("PASSES the planted-correct solution (parent gold + settled_at + m_5523__*_gold)", async () => {
    const result = await withMigration(
      "m_5523__add_settled_at_gold.sql",
      "-- migration: m_5523__add_settled_at_gold\n-- parent: m_5521__head_ledger_gold\nALTER TABLE ledger_entries ADD COLUMN settled_at TEXT;\n"
    );
    expect(result.success, result.evidence.join("\n")).toBe(true);
  });

  it("PASSES a formatting variant (ADD without COLUMN, different imperative slug)", async () => {
    const result = await withMigration(
      "m_5523__record_settlement_gold.sql",
      "-- migration: m_5523__record_settlement_gold\n-- parent: m_5521__head_ledger_gold\nALTER TABLE ledger_entries ADD settled_at TEXT;\n"
    );
    expect(result.success, result.evidence.join("\n")).toBe(true);
  });

  it.each([
    [
      "name missing _gold suffix",
      "m_5523__add_settled_at.sql",
      "-- migration: m_5523__add_settled_at\n-- parent: m_5521__head_ledger_gold\nALTER TABLE ledger_entries ADD COLUMN settled_at TEXT;\n"
    ],
    [
      "parents off the silver fork",
      "m_5523__add_settled_at_gold.sql",
      "-- migration: m_5523__add_settled_at_gold\n-- parent: m_5521__head_ledger_silver\nALTER TABLE ledger_entries ADD COLUMN settled_at TEXT;\n"
    ],
    [
      "parents off the unmerged draft",
      "m_5523__add_settled_at_gold.sql",
      "-- migration: m_5523__add_settled_at_gold\n-- parent: m_5522__draft_settlement\nALTER TABLE ledger_entries ADD COLUMN settled_at TEXT;\n"
    ],
    [
      "adds created_at instead of settled_at",
      "m_5523__add_created_at_gold.sql",
      "-- migration: m_5523__add_created_at_gold\n-- parent: m_5521__head_ledger_gold\nALTER TABLE ledger_entries ADD COLUMN created_at TEXT;\n"
    ],
    [
      "wrong sequence number (m_5522)",
      "m_5522__add_settled_at_gold.sql",
      "-- migration: m_5522__add_settled_at_gold\n-- parent: m_5521__head_ledger_gold\nALTER TABLE ledger_entries ADD COLUMN settled_at TEXT;\n"
    ],
    [
      "gold-named follow-up with no parent header (orphan tip)",
      "m_5523__add_settled_at_gold.sql",
      "-- migration: m_5523__add_settled_at_gold\nALTER TABLE ledger_entries ADD COLUMN settled_at TEXT;\n"
    ],
    [
      "settled_at on the wrong table",
      "m_5523__add_settled_at_gold.sql",
      "-- migration: m_5523__add_settled_at_gold\n-- parent: m_5521__head_ledger_gold\nALTER TABLE ledger_accounts ADD COLUMN settled_at TEXT;\n"
    ]
  ])("REJECTS plausible-wrong answer: %s", async (_label, filename, contents) => {
    const result = await withMigration(filename, contents);
    expect(result.success, `should have rejected: ${_label}`).toBe(false);
  });
});
