import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { runHub } from "./cli-subprocess-helpers.js";
import { createEmptyDataset, createReceipt, hashSecret, JsonlHubStore } from "@serai/core";
import { asCliProblem } from "../src/cli-problem.js";

interface TestDatabase {
  exec(sql: string): void;
  prepare(sql: string): { pluck(): { get(): unknown } };
  close(): void;
}
const Database = createRequire(import.meta.url)("better-sqlite3") as new (
  path: string,
  options?: { readonly: boolean; fileMustExist: boolean }
) => TestDatabase;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("hub store-backup", () => {
  it("backs up an explicit SQLite source without repository or HOME configuration", async () => {
    const root = mkdtempSync(join(tmpdir(), "serai-cli-store-backup-")); roots.push(root);
    const source = join(root, "source.sqlite");
    const destination = join(root, "private", "backup.sqlite");
    const database = new Database(source);
    database.exec("create table proof(value text); insert into proof values ('online')");
    try {
      const result = await runHub(["store-backup", "--source", source, "--destination", destination, "--json"], {
        HOME: join(root, "absent-home"), SERAI_RUNTIME_MODE: ""
      }, "", root);
      expect(result.code, result.stderr || result.stdout).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ status: "created", source, destination });
      const snapshot = new Database(destination, { readonly: true, fileMustExist: true });
      try { expect(snapshot.prepare("select value from proof").pluck().get()).toBe("online"); }
      finally { snapshot.close(); }
    } finally { database.close(); }
  }, 120_000);

  it("reports failure and preserves an unrelated destination", async () => {
    const root = mkdtempSync(join(tmpdir(), "serai-cli-store-backup-refusal-")); roots.push(root);
    const destination = join(root, "backup.sqlite"); writeFileSync(destination, "keep");
    const result = await runHub(["store-backup", "--source", join(root, "missing.sqlite"), "--destination", destination, "--json"], {
      HOME: join(root, "absent-home"), SERAI_RUNTIME_MODE: ""
    }, "", root);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).error.code).toBe("store_backup_failed");
    expect(readFileSync(destination, "utf8")).toBe("keep");
    expect(existsSync(join(root, "missing.sqlite"))).toBe(false);
  }, 120_000);

  // Maintainer follow-up to PR #523: neither path may be inferred from the environment.
  it.each([
    ["--source alone", (source: string, _destination: string) => ["--source", source]],
    ["--destination alone", (_source: string, destination: string) => ["--destination", destination]]
  ])("refuses %s even when the environment names a store", async (_label, flagsFor) => {
    const root = mkdtempSync(join(tmpdir(), "serai-cli-store-backup-explicit-")); roots.push(root);
    const source = join(root, "source.sqlite");
    const destination = join(root, "private", "backup.sqlite");
    const database = new Database(source);
    try { database.exec("create table proof(value text)"); } finally { database.close(); }
    const result = await runHub(["store-backup", ...flagsFor(source, destination), "--json"], {
      HOME: join(root, "absent-home"), SERAI_RUNTIME_MODE: "", SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: source
    }, "", root);
    expect(result.code).toBe(1);
    const problem = JSON.parse(result.stdout).error;
    expect(problem.code).toBe("store_backup_failed");
    expect(problem.message).toMatch(/requires explicit --source and --destination/);
    expect(existsSync(join(root, "private"))).toBe(false);
  }, 120_000);
});

const hash = (value: Buffer) => createHash("sha256").update(value).digest("hex");
const fixtureRoot = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

describe("hub store-migrate", () => {
  it("migrates real nonempty state and reopens receipts and sidecars in another process", async () => {
    const root = fixtureRoot("serai-cli-store-migrate-"); roots.push(root);
    const source = join(root, "store.jsonl");
    const destination = join(root, "store.sqlite");
    const home = join(root, "home");
    const xdg = join(root, "xdg");
    mkdirSync(home, { mode: 0o700 }); mkdirSync(xdg, { mode: 0o700 });
    const seed = createEmptyDataset();
    const seedPath = join(root, "seed.json"); writeFileSync(seedPath, JSON.stringify(seed));
    const writer = new JsonlHubStore(seed, source);
    const enrolled = await writer.enrollAgent({
      surface: "codex", label: "Migration fixture", displayName: "Migration fixture",
      tokenHash: hashSecret("fixture-migration-token"), tokenPreview: "fixture",
      claimCodeHash: hashSecret("fixture-migration-claim"), claimCodePreview: "fixture"
    });
    const scope = { workspaceId: enrolled.provisionalWorkspaceId, projectId: enrolled.provisionalProjectId,
      actorId: enrolled.agentId, sessionId: "migration-fixture-session" };
    const approval = writer.requestApproval({ ...scope, toolName: "fixture.migrate", riskLevel: "write",
      reason: "nontrivial migration fixture", input: { marker: "approval" } });
    const second = writer.appendReceipt(createReceipt({ id: randomUUID(), ...scope,
      toolName: "fixture.after_approval", riskLevel: "read", status: "executed", input: { marker: "second" } }));
    const trace = { id: randomUUID(), at: "2026-10-04T00:00:00.000Z", ...scope, surface: "codex" as const,
      sessionRef: scope.sessionId, decisionKind: "hints.skills" as const, inputsRef: {},
      payload: { kind: "hints.skills" as const, limit: 1, candidates: [] }, timingMs: 7,
      tuningVersion: "default", codeVersion: "migration-fixture" };
    await writer.appendBenchTraces([trace]);
    const expectedReceipts = writer.snapshot().receipts.map(({ id, receiptHash, previousReceiptHash, sequence }) =>
      ({ id, receiptHash, previousReceiptHash, sequence }));
    expect(expectedReceipts.length).toBeGreaterThanOrEqual(2);
    expect(second.previousReceiptHash).toBe(approval.receipt.receiptHash);
    const before = [source, `${source}.bench-traces.jsonl`].map(path => {
      const bytes = readFileSync(path); return { path, bytes, hash: hash(bytes) };
    });

    const result = await runHub(["store-migrate", "--source", source, "--destination", destination,
      "--migration-seed", "empty", "--json"], {
      HOME: home, XDG_CONFIG_HOME: xdg, TMPDIR: root, SERAI_RUNTIME_MODE: "", SERAI_STORE_PATH: "",
      SERAI_AGENT_TOKEN: "", SERAI_HUB_TOKEN: "", SUPABASE_URL: "", NEXT_PUBLIC_SUPABASE_URL: "",
      SUPABASE_SERVICE_ROLE_KEY: ""
    }, "", root);
    expect(result.code, result.stderr || result.stdout).toBe(0);
    const payload = JSON.parse(result.stdout);
    expect(payload).toMatchObject({ status: "created", seedDeclaration: "empty",
      counts: { receipts: expectedReceipts.length, benchTraces: 1 } });
    expect(payload.stages).toEqual(["source_validated", "archive_created", "target_imported",
      "target_verified", "source_rechecked", "target_promoted"]);
    for (const item of before) {
      expect(readFileSync(item.path)).toEqual(item.bytes);
      expect(hash(readFileSync(item.path))).toBe(item.hash);
    }
    const manifest = JSON.parse(readFileSync(payload.archiveManifestPath, "utf8"));
    for (const item of before) {
      expect(manifest.files).toContainEqual(expect.objectContaining({
        fileName: item.path.split("/").pop(), bytes: item.bytes.length, sha256: item.hash
      }));
    }

    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      const [url,path,seedPath,workspaceId,projectId] = process.argv.slice(1);
      const { SqliteHubStore } = await import(url); const { readFileSync } = await import('node:fs');
      const store = new SqliteHubStore(JSON.parse(readFileSync(seedPath,'utf8')), path);
      try { const snapshot=store.snapshot(); const traces=await store.listBenchTraces({workspaceId,projectId});
        process.stdout.write(JSON.stringify({receipts:snapshot.receipts.map(({id,receiptHash,previousReceiptHash,sequence})=>({id,receiptHash,previousReceiptHash,sequence})), approvals:snapshot.approvals.map(({id,status})=>({id,status})), enrollments:snapshot.agentEnrollments.map(({id,status})=>({id,status})), traces}));
      } finally { store.close(); }
    `, new URL("../../../packages/core/dist/index.js", import.meta.url).href, destination, seedPath,
    scope.workspaceId, scope.projectId], {
      env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: xdg, TMPDIR: root,
        SERAI_STORE_PATH: "", SERAI_AGENT_TOKEN: "", SERAI_HUB_TOKEN: "", SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "", SUPABASE_SERVICE_ROLE_KEY: "" },
      encoding: "utf8", timeout: 20_000
    });
    expect(child.error).toBeUndefined(); expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({ receipts: expectedReceipts,
      approvals: [{ id: approval.approval.id, status: "pending" }],
      enrollments: [{ id: enrolled.enrollment.id, status: "pending" }], traces: [trace] });
  }, 120_000);

  it("refuses unsupported seeds and path collisions without publishing a destination", async () => {
    const root = fixtureRoot("serai-cli-store-migrate-refusal-"); roots.push(root);
    const source = join(root, "store.jsonl"); writeFileSync(source, "");
    const fixtureEnv = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "xdg"), TMPDIR: root,
      SERAI_STORE_PATH: "", SERAI_AGENT_TOKEN: "", SERAI_HUB_TOKEN: "", SUPABASE_URL: "",
      NEXT_PUBLIC_SUPABASE_URL: "", SUPABASE_SERVICE_ROLE_KEY: "" };
    for (const argv of [
      ["store-migrate", "--source", source, "--destination", join(root, "target.sqlite"), "--json"],
      ["store-migrate", "--source", source, "--destination", join(root, "target.sqlite"), "--migration-seed", "seeded", "--json"],
      ["store-migrate", "--source", source, "--destination", source, "--migration-seed", "empty", "--json"]
    ]) {
      const result = await runHub(argv, fixtureEnv, "", root);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout).error.code).toBe("store_migration_failed");
    }
    const protectedFile = join(root, "protected"); const link = join(root, "linked.sqlite");
    writeFileSync(protectedFile, "keep"); symlinkSync(protectedFile, link);
    const collision = await runHub(["store-migrate", "--source", source, "--destination", link,
      "--migration-seed", "empty", "--json"], fixtureEnv, "", root);
    expect(collision.code).toBe(1);
    expect(JSON.parse(collision.stdout).error).toMatchObject({
      code: "store_migration_failed", migrationStatus: "failed", stages: []
    });
    expect(readFileSync(protectedFile, "utf8")).toBe("keep");
  }, 120_000);

  it("proves handler failure deterministically after real target verification", async () => {
    const root = fixtureRoot("serai-cli-store-migrate-barrier-"); roots.push(root);
    const source = join(root, "store.jsonl"); const destination = join(root, "store.sqlite");
    const writer = new JsonlHubStore(createEmptyDataset(), source);
    writer.appendReceipt(createReceipt({ workspaceId: "ws-race", projectId: "project-race",
      actorId: "actor-race", toolName: "fixture.race", riskLevel: "read", status: "executed",
      input: { before: true } }));
    // The handler's own stage seam, not a module mock: the real library runs untouched and the
    // source is changed underneath it at the moment the handler records `target_verified`.
    const observed: string[] = [];
    const { handleStoreMigrateCommand } = await import("../src/handlers/store.js");
    let thrown: unknown;
    try {
      await handleStoreMigrateCommand({ source, destination, migrationSeed: "empty" }, {
        onStage: (code) => {
          observed.push(code);
          if (code === "target_verified") appendFileSync(source, "\n");
        }
      });
    } catch (error) { thrown = error; }
    expect(asCliProblem(thrown, { code: "store_migration_failed" })).toMatchObject({
      code: "store_migration_failed", migrationStatus: "failed",
      stages: ["source_validated", "archive_created", "target_imported", "target_verified"]
    });
    // The seam sees each stage once, in the order the payload reports them.
    expect(observed).toEqual(["source_validated", "archive_created", "target_imported", "target_verified"]);
    expect(existsSync(destination)).toBe(false);
    expect(readFileSync(source, "utf8").endsWith("\n\n")).toBe(true);
    expect(readdirSync(root).some(name => name.includes("source-archive"))).toBe(true);
  });

  it("migrates the same fixture cleanly when the stage seam only observes, and when it is absent", async () => {
    const { handleStoreMigrateCommand } = await import("../src/handlers/store.js");
    const payloads: Array<{ status: string; stages: string[] }> = [];
    const observed: string[] = [];
    for (const seams of [{ onStage: (code: string) => { observed.push(code); } }, undefined]) {
      const root = fixtureRoot("serai-cli-store-migrate-seam-"); roots.push(root);
      const source = join(root, "store.jsonl"); const destination = join(root, "store.sqlite");
      new JsonlHubStore(createEmptyDataset(), source).appendReceipt(createReceipt({ workspaceId: "ws-seam",
        projectId: "project-seam", actorId: "actor-seam", toolName: "fixture.seam", riskLevel: "read",
        status: "executed", input: { before: true } }));
      const payload = await (seams
        ? handleStoreMigrateCommand({ source, destination, migrationSeed: "empty" }, seams)
        : handleStoreMigrateCommand({ source, destination, migrationSeed: "empty" })) as { status: string; stages: string[] };
      expect(payload.status).toBe("created");
      expect(existsSync(destination)).toBe(true);
      payloads.push(payload);
    }
    expect(payloads[0]!.stages.slice(0, 4)).toEqual(["source_validated", "archive_created", "target_imported", "target_verified"]);
    expect(observed).toEqual(payloads[0]!.stages);
    expect(payloads[1]!.stages).toEqual(payloads[0]!.stages);
  });
  // Maintainer follow-ups to PR #540.
  const hermeticEnv = (root: string) => ({ HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "xdg"), TMPDIR: root,
    SERAI_RUNTIME_MODE: "", SERAI_STORE_PATH: "", SERAI_AGENT_TOKEN: "", SERAI_HUB_TOKEN: "", SUPABASE_URL: "",
    NEXT_PUBLIC_SUPABASE_URL: "", SUPABASE_SERVICE_ROLE_KEY: "" });
  // TMPDIR is the fixture root, so the spawned tsx loader keeps its own cache directory there.
  const entries = (directory: string) => readdirSync(directory).filter((name) => !name.startsWith("tsx-")).sort();

  it("refuses a source that does not exist instead of creating an empty store", async () => {
    const root = fixtureRoot("serai-cli-store-migrate-missing-"); roots.push(root);
    const destination = join(root, "out", "store.sqlite");
    const result = await runHub(["store-migrate", "--source", join(root, "typo.jsonl"), "--destination", destination,
      "--migration-seed", "empty", "--json"], hermeticEnv(root), "", root);
    expect(result.code).toBe(1);
    const problem = JSON.parse(result.stdout).error;
    expect(problem.code).toBe("store_migration_failed");
    expect(problem.message).toMatch(/source file does not exist/);
    // No destination, no destination directory, no archive, no lock file, no source created.
    expect(entries(root)).toEqual([]);
  }, 120_000);

  it("refuses an existing destination store and leaves it and the source byte-identical", async () => {
    const root = fixtureRoot("serai-cli-store-migrate-occupied-"); roots.push(root);
    const source = join(root, "store.jsonl");
    const writer = new JsonlHubStore(createEmptyDataset(), source);
    writer.appendReceipt(createReceipt({ workspaceId: "ws-occupied", projectId: "project-occupied",
      actorId: "actor-occupied", toolName: "fixture.occupied", riskLevel: "read", status: "executed", input: {} }));
    const destination = join(root, "store.sqlite");
    const occupied = new Database(destination);
    try { occupied.exec("create table proof(value text); insert into proof values ('kept')"); } finally { occupied.close(); }
    const before = { source: readFileSync(source), destination: readFileSync(destination) };

    const result = await runHub(["store-migrate", "--source", source, "--destination", destination,
      "--migration-seed", "empty", "--json"], hermeticEnv(root), "", root);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).error).toMatchObject({
      code: "store_migration_failed", migrationStatus: "failed", stages: []
    });
    expect(readFileSync(source)).toEqual(before.source);
    expect(readFileSync(destination)).toEqual(before.destination);
    expect(entries(root)).toEqual(["store.jsonl", "store.sqlite"]);
  }, 120_000);

  // PRN3-4: the verb read only its paths and the seed declaration, so `--dry-run` ran the real
  // migration and an occupied destination could not be replaced without calling the library.
  function seededSource(root: string, label: string): string {
    const source = join(root, "store.jsonl");
    const writer = new JsonlHubStore(createEmptyDataset(), source);
    writer.appendReceipt(createReceipt({ workspaceId: `ws-${label}`, projectId: `project-${label}`,
      actorId: `actor-${label}`, toolName: `fixture.${label}`, riskLevel: "read", status: "executed", input: {} }));
    return source;
  }
  function occupy(destination: string): Buffer {
    const occupied = new Database(destination);
    try { occupied.exec("create table proof(value text); insert into proof values ('kept')"); } finally { occupied.close(); }
    return readFileSync(destination);
  }

  it("--dry-run validates the source, writes nothing and reports whether the destination is taken", async () => {
    const root = fixtureRoot("serai-cli-store-migrate-dry-"); roots.push(root);
    const source = seededSource(root, "dry");
    const sourceBytes = readFileSync(source);
    const destination = join(root, "out", "store.sqlite");

    const free = await runHub(["store-migrate", "--source", source, "--destination", destination,
      "--migration-seed", "empty", "--dry-run", "--json"], hermeticEnv(root), "", root);
    expect(free.code, free.stderr || free.stdout).toBe(0);
    const freePayload = JSON.parse(free.stdout);
    expect(freePayload).toMatchObject({
      status: "dry_run", dryRun: true, targetExists: false, seedDeclaration: "empty",
      stages: ["source_validated", "dry_run_complete"], targetPath: destination
    });
    expect(freePayload.counts.receipts).toBe(1);
    expect(freePayload.archiveDirectory).toBeUndefined();
    // No destination, no destination directory, no archive, no lock file.
    expect(entries(root)).toEqual(["store.jsonl"]);
    expect(readFileSync(source)).toEqual(sourceBytes);

    const taken = join(root, "store.sqlite");
    const takenBytes = occupy(taken);
    const occupied = await runHub(["store-migrate", "--source", source, "--destination", taken,
      "--migration-seed", "empty", "--dryRun", "--json"], hermeticEnv(root), "", root);
    expect(occupied.code, occupied.stderr || occupied.stdout).toBe(0);
    expect(JSON.parse(occupied.stdout)).toMatchObject({ status: "dry_run", dryRun: true, targetExists: true });
    expect(readFileSync(taken)).toEqual(takenBytes);
    expect(readFileSync(source)).toEqual(sourceBytes);
    expect(entries(root)).toEqual(["store.jsonl", "store.sqlite"]);
  }, 120_000);

  it("--force quarantines an existing destination store and publishes the migrated one", async () => {
    const root = fixtureRoot("serai-cli-store-migrate-force-"); roots.push(root);
    const source = seededSource(root, "force");
    const sourceBytes = readFileSync(source);
    const destination = join(root, "store.sqlite");
    const previousBytes = occupy(destination);

    const result = await runHub(["store-migrate", "--source", source, "--destination", destination,
      "--migration-seed", "empty", "--force", "--json"], hermeticEnv(root), "", root);
    expect(result.code, result.stderr || result.stdout).toBe(0);
    const payload = JSON.parse(result.stdout);
    expect(payload).toMatchObject({ status: "created", dryRun: false, targetPath: destination });
    expect(payload.stages).toEqual(["source_validated", "archive_created", "target_imported", "target_verified",
      "source_rechecked", "target_promoted"]);
    // The replaced store is moved aside whole, never deleted or overwritten.
    expect(typeof payload.replacedTargetQuarantine).toBe("string");
    expect(payload.replacedTargetQuarantine.startsWith(`${destination}.quarantine.`)).toBe(true);
    expect(readFileSync(join(payload.replacedTargetQuarantine, "store.sqlite"))).toEqual(previousBytes);
    expect(statSync(payload.replacedTargetQuarantine).mode & 0o777).toBe(0o700);
    const migrated = new Database(destination, { readonly: true, fileMustExist: true });
    try {
      expect(migrated.prepare("select count(*) from sqlite_master where name = 'proof'").pluck().get()).toBe(0);
      expect(migrated.prepare("select count(*) from store_events").pluck().get()).toBe(1);
    } finally { migrated.close(); }
    expect(statSync(destination).mode & 0o777).toBe(0o600);
    expect(readFileSync(source)).toEqual(sourceBytes);
  }, 120_000);

  describe("handler flag reading", () => {
    it("lets a dry run win over force: an occupied destination is reported, not quarantined", async () => {
      const root = fixtureRoot("serai-cli-store-migrate-dry-force-"); roots.push(root);
      const source = seededSource(root, "dryforce");
      const destination = join(root, "store.sqlite");
      const previousBytes = occupy(destination);
      const { handleStoreMigrateCommand } = await import("../src/handlers/store.js");
      const payload = await handleStoreMigrateCommand({ source, destination, migrationSeed: "empty", dryRun: true, force: true });
      expect(payload).toMatchObject({ status: "dry_run", dryRun: true, targetExists: true, stages: ["source_validated", "dry_run_complete"] });
      expect(readFileSync(destination)).toEqual(previousBytes);
      expect(readdirSync(root).filter((name) => name.includes("quarantine") || name.includes("source-archive"))).toEqual([]);
    });

    it.each([
      ["a false force", { force: false }],
      ["an absent force", {}]
    ])("still refuses an occupied destination for %s", async (_label, extra) => {
      const root = fixtureRoot("serai-cli-store-migrate-noforce-"); roots.push(root);
      const source = seededSource(root, "noforce");
      const destination = join(root, "store.sqlite");
      const previousBytes = occupy(destination);
      const { handleStoreMigrateCommand } = await import("../src/handlers/store.js");
      await expect(handleStoreMigrateCommand({ source, destination, migrationSeed: "empty", ...extra }))
        .rejects.toMatchObject({ message: expect.stringMatching(/already exists; pass force to quarantine and replace it/), migrationStatus: "failed", stages: [] });
      expect(readFileSync(destination)).toEqual(previousBytes);
      expect(readdirSync(root).sort()).toEqual(["store.jsonl", "store.sqlite"]);
    });

    // Only the parsed boolean counts, and anything else is refused instead of being read as false:
    // `dryRun: "true"` read as "not a dry run" would publish a store the caller asked only to preview.
    it.each([
      ["a string dryRun 'true'", { dryRun: "true" }],
      ["a string dryRun 'false'", { dryRun: "false" }],
      ["a numeric dryRun", { dryRun: 1 }],
      ["a null dryRun", { dryRun: null }],
      ["a string force", { force: "true" }],
      ["a string force beside a real dry run", { dryRun: true, force: "false" }]
    ])("refuses %s before anything is read or written", async (_label, extra) => {
      const root = fixtureRoot("serai-cli-store-migrate-flagtype-"); roots.push(root);
      const source = seededSource(root, "flagtype");
      const sourceBytes = readFileSync(source);
      const destination = join(root, "store.sqlite");
      const previousBytes = occupy(destination);
      const free = join(root, "out", "free.sqlite");
      const { handleStoreMigrateCommand } = await import("../src/handlers/store.js");
      for (const target of [destination, free]) {
        await expect(handleStoreMigrateCommand({ source, destination: target, migrationSeed: "empty", ...extra }))
          .rejects.toThrow(/^store-migrate --dryRun and --force take no value; nothing was created\.$/);
      }
      expect(readFileSync(destination)).toEqual(previousBytes);
      expect(readFileSync(source)).toEqual(sourceBytes);
      expect(readdirSync(root).sort()).toEqual(["store.jsonl", "store.sqlite"]);
    });
  });

  it("publishes the migrated store, its new directory and the source archive private to the owner", async () => {
    const root = fixtureRoot("serai-cli-store-migrate-private-"); roots.push(root);
    const source = join(root, "store.jsonl");
    const writer = new JsonlHubStore(createEmptyDataset(), source);
    writer.appendReceipt(createReceipt({ workspaceId: "ws-private", projectId: "project-private",
      actorId: "actor-private", toolName: "fixture.private", riskLevel: "read", status: "executed", input: {} }));
    const destination = join(root, "private", "store.sqlite");

    const result = await runHub(["store-migrate", "--source", source, "--destination", destination,
      "--migration-seed", "empty", "--json"], hermeticEnv(root), "", root);
    expect(result.code, result.stderr || result.stdout).toBe(0);
    const payload = JSON.parse(result.stdout);
    expect(payload.counts.receipts).toBe(1);
    // The store holds receipts and enrollment token hashes: never group- or world-readable.
    expect(statSync(destination).mode & 0o777).toBe(0o600);
    expect(statSync(join(root, "private")).mode & 0o777).toBe(0o700);
    expect(statSync(payload.archiveDirectory).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(root, "private")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  }, 120_000);
});

// A refusal that only reads like an outage ("timeout", a number that looks like an HTTP status)
// must keep the handler's own message: both verbs work on local files and never reach a backend.
describe("hub store-backup and store-migrate local refusals", () => {
  it("keeps a backup refusal naming a path with a transient-looking segment non-retryable", async () => {
    const root = fixtureRoot("serai-cli-store-local-backup-"); roots.push(root);
    const source = join(root, "source.sqlite");
    const database = new Database(source);
    try { database.exec("create table proof(value text)"); } finally { database.close(); }
    // The classifier scrubs a path only up to its first space, so "timeout 503" survives.
    const occupied = join(root, "a timeout 503", "backup.sqlite");
    mkdirSync(join(root, "a timeout 503")); writeFileSync(occupied, "keep");
    const env = { HOME: join(root, "absent-home"), SERAI_RUNTIME_MODE: "" };
    const result = await runHub(["store-backup", "--source", source, "--destination", occupied, "--json"], env, "", root);
    expect(result.code).toBe(1);
    const problem = JSON.parse(result.stdout).error;
    expect(problem).toMatchObject({ code: "store_backup_failed", retryable: false });
    expect(problem.message).toMatch(/destination already exists/);
    expect(readFileSync(occupied, "utf8")).toBe("keep");
    const text = await runHub(["store-backup", "--source", source, "--destination", occupied], env, "", root);
    expect(text.code).toBe(1);
    expect(`${text.stdout}${text.stderr}`).not.toMatch(/temporarily unavailable/i);
  }, 120_000);

  it("keeps a migration refusal naming a transient-looking file non-retryable and keeps its fields", async () => {
    const root = fixtureRoot("serai-cli-store-local-migrate-"); roots.push(root);
    const real = join(root, "store.jsonl"); writeFileSync(real, "");
    const link = join(root, "timeout.jsonl"); symlinkSync(real, link);
    const result = await runHub(["store-migrate", "--source", link, "--destination", join(root, "target.sqlite"),
      "--migration-seed", "empty", "--json"], { HOME: join(root, "home"), SERAI_RUNTIME_MODE: "" }, "", root);
    expect(result.code).toBe(1);
    const problem = JSON.parse(result.stdout).error;
    expect(problem).toMatchObject({ code: "store_migration_failed", retryable: false, migrationStatus: "failed", stages: [] });
    expect(problem.message).toMatch(/regular, non-symlink file: timeout\.jsonl/);
    expect(existsSync(join(root, "target.sqlite"))).toBe(false);
  }, 120_000);
});
