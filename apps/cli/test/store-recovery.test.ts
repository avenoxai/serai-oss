import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { captureSqliteRecoveryIdentity, createEmptyDataset, createReceipt, runSqliteBackupPolicy, SqliteHubStore } from "@serai/core";

import { handleLocalStoreRecoveryCommand, localStoreRecoveryExitCode } from "../src/handlers/store-recovery.js";
import { runHub } from "./cli-subprocess-helpers.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-cli-recovery-")));
  roots.push(root);
  const source = join(root, "source.sqlite");
  const seed = createEmptyDataset();
  const writer = new SqliteHubStore(seed, source);
  const env = { HOME: join(root, "absent-home"), XDG_CONFIG_HOME: join(root, "absent-xdg"), TMPDIR: root,
    SERAI_RUNTIME_MODE: "", SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: join(root, "missing-selected.sqlite"),
    SERAI_AGENT_TOKEN: "", SERAI_HUB_TOKEN: "", SUPABASE_URL: "", NEXT_PUBLIC_SUPABASE_URL: "", SUPABASE_SERVICE_ROLE_KEY: "" };
  return { root, source, seed, writer, env };
}

describe("explicit local recovery CLI", () => {
  it("does not report a successful new backup when only an older usable point survives", async () => {
    const { root, source, seed, writer } = fixture();
    const policy = { id: "generation-exit", directory: join(root, "backups"), maxAgeMs: 86_400_000,
      retainedGenerations: 1, diskBudgetBytes: 1024 ** 3 };
    try {
      const expectedIdentity = await captureSqliteRecoveryIdentity({ source, seed });
      const first = await runSqliteBackupPolicy({ source, seed, expectedIdentity, policy });
      const second = await runSqliteBackupPolicy({ source, seed, expectedIdentity, policy, onStage(stage) {
        if (stage !== "retention-started") return;
        const created = readdirSync(policy.directory).find(name => name.endsWith(".sqlite") && name !== first.generation.snapshot.file);
        expect(created).toBeDefined();
        appendFileSync(join(policy.directory, created!), "fixture damage after verification");
      } });
      expect(second.inspection.latestUsable?.generationId).toBe(first.generation.generationId);
      expect(second.inspection.generations).toContainEqual(expect.objectContaining({ generationId: second.generation.generationId, status: "tampered" }));
      expect(localStoreRecoveryExitCode("store-backup-policy", { action: "run", ...second })).toBe(1);
      expect(localStoreRecoveryExitCode("store-backup-policy", { action: "status", ...second.inspection })).toBe(0);
    } finally { writer.close(); }
  });

  it("captures trusted identity and proves a clean candidate through real CLI processes", async () => {
    const { root, source, seed, writer, env } = fixture();
    const identityPath = join(root, "expected-identity.json");
    const candidate = join(root, "candidate.sqlite");
    const receipt = writer.appendReceipt(createReceipt({ id: randomUUID(), workspaceId: "recovery-fixture-workspace",
      actorId: "recovery-fixture-actor", toolName: "fixture.before-backup", riskLevel: "read", status: "executed", input: {} }));
    const before = JSON.stringify(writer.snapshot());
    try {
      const captured = await runHub(["store-recovery-identity", "--source", source, "--destination", identityPath,
        "--recovery-seed", "empty", "--json"], env, "", root);
      expect(captured.code, captured.stderr || captured.stdout).toBe(0);
      expect(JSON.parse(captured.stdout)).toMatchObject({ status: "captured", destination: identityPath });
      const identity = JSON.parse(readFileSync(identityPath, "utf8"));
      expect(identity.formatVersion).toBe(1);
      if (process.platform !== "win32") expect(statSync(identityPath).mode & 0o777).toBe(0o600);

      const restored = await runHub(["store-restore-rehearse", "--source", source, "--destination", candidate,
        "--identity-file", identityPath, "--recovery-seed", "empty", "--json"], env, "", root);
      expect(restored.code, restored.stderr || restored.stdout).toBe(0);
      expect(JSON.parse(restored.stdout)).toMatchObject({ status: "verified", cutover: "not-performed",
        identity, recoveryPoint: { receipts: 1 }, drill: { isolated: true, persistedReopen: "verified" } });
      const reopened = new SqliteHubStore(seed, candidate, { createIfMissing: false });
      try { expect(reopened.snapshot().receipts.map(row => row.id)).toEqual([receipt.id]); }
      finally { reopened.close(); }
      expect(JSON.stringify(writer.snapshot())).toBe(before);
      expect(existsSync(env.SERAI_STORE_PATH)).toBe(false);
      expect(existsSync(env.HOME)).toBe(false);
    } finally { writer.close(); }
  }, 120_000);

  it("runs and reads policy evidence through CLI and signals disk-budget failure without deleting its last point", async () => {
    const { root, source, writer, env } = fixture();
    const identityPath = join(root, "expected-identity.json");
    const policyPath = join(root, "policy.json");
    const policy = { id: "fixture", directory: join(root, "backups"), maxAgeMs: 86_400_000, retainedGenerations: 2, diskBudgetBytes: 1 };
    writeFileSync(policyPath, JSON.stringify(policy), { mode: 0o600 });
    try {
      await handleLocalStoreRecoveryCommand("store-recovery-identity", { source, destination: identityPath, recoverySeed: "empty" });
      const run = await runHub(["store-backup-policy", "--action", "run", "--source", source, "--policy-file", policyPath,
        "--identity-file", identityPath, "--recovery-seed", "empty", "--runtime-version", "fixture-commit", "--json"], env, "", root);
      expect(run.code, run.stderr || run.stdout).toBe(1);
      const result = JSON.parse(run.stdout);
      expect(result).toMatchObject({ action: "run", status: "completed", retention: { deleted: [] },
        inspection: { status: "ready", disk: { budgetMode: "advisory", overBudget: true } } });
      expect(existsSync(result.inspection.latestUsable.path)).toBe(true);
      const rehearsal = await runHub(["store-restore-rehearse", "--source", result.inspection.latestUsable.path,
        "--destination", join(root, "sealed-candidate.sqlite"), "--identity-file", identityPath,
        "--recovery-seed", "empty", "--snapshot-sha256", result.generation.snapshot.sha256,
        "--snapshot-bytes", String(result.generation.snapshot.bytes), "--json"], env, "", root);
      expect(rehearsal.code, rehearsal.stderr || rehearsal.stdout).toBe(0);
      expect(JSON.parse(rehearsal.stdout)).toMatchObject({ status: "verified", verification: { sourceRead: "verified-sealed-copy" } });
      const status = await runHub(["store-backup-policy", "--action", "status", "--policy-file", policyPath,
        "--identity-file", identityPath, "--json"], env, "", root);
      expect(status.code, status.stderr || status.stdout).toBe(1);
      expect(JSON.parse(status.stdout)).toMatchObject({ action: "status", latestUsable: {
        generationId: result.generation.generationId, applicationVerification: "recorded_for_identical_bytes", runtimeVersion: "fixture-commit"
      }, inspection: { readOnly: true, complete: true } });
    } finally { writer.close(); }
  }, 120_000);

  it("inspects a damaged explicit file before runtime selection and does not create a replacement", async () => {
    const { root, source, writer, env } = fixture();
    writer.close();
    writeFileSync(source, "damaged fixture database");
    const before = readFileSync(source);
    const result = await runHub(["store-inspect", "--source", source, "--json"], env, "", root);
    expect(result.code, result.stderr || result.stdout).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "blocked", sourceOpenedBySqlite: false,
      sourceWritesAttempted: false, readyForCutover: false, applicationVerification: { status: "not_run" } });
    expect(readFileSync(source)).toEqual(before);
    expect(existsSync(env.SERAI_STORE_PATH)).toBe(false);
  }, 120_000);

  it("refuses occupied identity destinations, conflicting seeds and secret-bearing malformed input", async () => {
    const { root, source, writer } = fixture();
    const destination = join(root, "identity.json");
    const linked = join(root, "linked-identity.json");
    writeFileSync(destination, "keep");
    symlinkSync(destination, linked);
    const fakeSecret = ["sk", "FAKE_TEST_TOKEN_recovery_input"].join("-");
    const malformed = join(root, "seed.json");
    writeFileSync(malformed, `{ "private": "${fakeSecret}"`);
    try {
      await expect(handleLocalStoreRecoveryCommand("store-recovery-identity", { source, destination, recoverySeed: "empty" })).rejects.toThrow(/occupied/);
      await expect(handleLocalStoreRecoveryCommand("store-recovery-identity", { source, destination: linked, recoverySeed: "empty" })).rejects.toThrow(/symbolic links/);
      await expect(handleLocalStoreRecoveryCommand("store-recovery-identity", { source, destination: join(root, "other.json"),
        recoverySeed: "empty", seedFile: malformed })).rejects.toThrow(/exactly one/);
      let error: unknown;
      try { await handleLocalStoreRecoveryCommand("store-recovery-identity", { source, destination: join(root, "other.json"), seedFile: malformed }); }
      catch (cause) { error = cause; }
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).not.toContain(fakeSecret);
      expect(existsSync(join(root, "other.json"))).toBe(false);
      expect(readFileSync(destination, "utf8")).toBe("keep");
    } finally { writer.close(); }
  });

  it("does not publish or remove another process's replacement of a reserved identity file", async () => {
    const { root, source, writer } = fixture();
    const destination = join(root, "nested", "private", "identity.json");
    let replacement: string | undefined;
    try {
      await expect(handleLocalStoreRecoveryCommand("store-recovery-identity", { source, destination, recoverySeed: "empty" }, {
        beforeIdentityPublication(temporary) {
          renameSync(temporary, `${temporary}.held`);
          writeFileSync(temporary, "another process owns this file");
          replacement = temporary;
        }
      })).rejects.toThrow(/could not be published/);
      expect(existsSync(destination)).toBe(false);
      expect(readFileSync(replacement!, "utf8")).toBe("another process owns this file");
    } finally { writer.close(); }
  });

  it("refuses an in-place replacement of the trusted identity bytes before publication", async () => {
    const { root, source, writer } = fixture();
    const destination = join(root, "identity.json");
    try {
      await expect(handleLocalStoreRecoveryCommand("store-recovery-identity", { source, destination, recoverySeed: "empty" }, {
        beforeIdentityPublication(temporary) {
          const original = statSync(temporary);
          const changed = JSON.parse(readFileSync(temporary, "utf8"));
          changed.scopeHash = changed.scopeHash === "a".repeat(64) ? "b".repeat(64) : "a".repeat(64);
          writeFileSync(temporary, `${JSON.stringify(changed, null, 2)}\n`);
          expect(statSync(temporary).ino).toBe(original.ino);
          expect(statSync(temporary).size).toBe(original.size);
        }
      })).rejects.toThrow(/could not be published/);
      expect(existsSync(destination)).toBe(false);
    } finally { writer.close(); }
  });

  it("refuses symlink parents even when their POSIX names contain a backslash", async () => {
    const { root, source, seed, writer } = fixture();
    const direct = join(root, "private");
    const alias = join(root, process.platform === "win32" ? "linked-parent" : "linked\\parent");
    mkdirSync(direct, { mode: 0o700 });
    symlinkSync(direct, alias, "junction");
    const identityPath = join(direct, "identity.json");
    const candidate = join(root, "candidate.sqlite");
    try {
      writeFileSync(identityPath, JSON.stringify(await captureSqliteRecoveryIdentity({ source, seed })), { mode: 0o600 });
      await expect(handleLocalStoreRecoveryCommand("store-restore-rehearse", {
        source, destination: candidate, recoverySeed: "empty", identityFile: join(alias, "identity.json")
      })).rejects.toThrow(/without symbolic links/);
      await expect(handleLocalStoreRecoveryCommand("store-recovery-identity", {
        source, destination: join(alias, "new.json"), recoverySeed: "empty"
      })).rejects.toThrow(/symbolic links/);
      expect(existsSync(candidate)).toBe(false);
      expect(existsSync(join(direct, "new.json"))).toBe(false);
    } finally { writer.close(); }
  });
});
