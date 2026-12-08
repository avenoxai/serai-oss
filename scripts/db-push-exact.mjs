#!/usr/bin/env node
// Exact-queue migration wrapper.
//
// `supabase db push` applies every pending migration. This wrapper captures the complete
// local Supabase input set once, inside a private snapshot, and makes that snapshot the
// only filesystem root used by both queue inspections and the mutation. The operator's
// requested versions must equal the inspected queue exactly. An apply authorization binds
// the ordered migration plan to the snapshot root and full manifest, then the guarded
// executor repeats the inspection and removes the snapshot before repository postflights.
//
// Usage:
//   pnpm db:push:exact 20260806160000 20260807120000
//   pnpm db:push:exact 20260806160000 --apply
//   node scripts/db-push-exact.mjs --list
//   node scripts/db-push-exact.mjs --assert-none

import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  assertSnapshotManifest,
  assertSourceSnapshotUnchanged,
  captureDeploymentSnapshot,
  createDbPushAuthorization,
  DB_PUSH_AUTH_ENV,
  DB_PUSH_PLAN_ENV,
  finalizeFirstInspectionSnapshot,
  inspectSnapshotQueue,
  parsePendingVersions,
  redact,
  removeDeploymentSnapshot,
  run as runGuardedDbPush,
  validateDbPushInputs
} from "./db-push-guarded.mjs";

export { createDbPushAuthorization, parsePendingVersions, redact } from "./db-push-guarded.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATION_FILE = /^([0-9]{6,})_(.+)\.sql$/;

const EXIT_OK = 0;
const EXIT_USAGE = 1;
const EXIT_SET_MISMATCH = 2;
const EXIT_PENDING = 3;

class Fail extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** version -> filename, for every migration in the selected immutable tree. */
export function readLocalMigrations(dir) {
  const local = new Map();
  let entries;
  try {
    entries = readdirSync(dir);
  } catch (error) {
    throw new Fail(EXIT_USAGE, `cannot read ${dir}: ${error && error.message}`);
  }
  for (const entry of entries.sort()) {
    const match = MIGRATION_FILE.exec(entry);
    if (match) local.set(match[1], entry);
  }
  return local;
}

/** Accepts 20260806160000 | 20260806160000_x.sql | supabase/migrations/20260806160000_x.sql */
export function normalizeVersionArg(raw) {
  const base = String(raw).split(/[/\\]/).pop() ?? "";
  const fromFile = MIGRATION_FILE.exec(base);
  if (fromFile) return fromFile[1];
  if (/^[0-9]{6,}$/.test(base)) return base;
  throw new Fail(EXIT_USAGE, `not a migration version or filename: ${raw}`);
}

export function parseArgs(argv) {
  const options = {
    apply: false,
    list: false,
    assertNone: false,
    json: false,
    versions: [],
    passthrough: []
  };
  let afterSeparator = false;
  for (const arg of argv) {
    if (afterSeparator) {
      options.passthrough.push(arg);
      continue;
    }
    switch (arg) {
      case "--":
        afterSeparator = true;
        break;
      case "--apply":
        options.apply = true;
        break;
      case "--list":
        options.list = true;
        break;
      case "--assert-none":
        options.assertNone = true;
        break;
      case "--json":
        options.json = true;
        break;
      case "-h":
      case "--help":
        options.help = true;
        break;
      default:
        if (arg.startsWith("-")) throw new Fail(EXIT_USAGE, `unknown flag: ${arg}`);
        options.versions.push(normalizeVersionArg(arg));
    }
  }
  if (options.list && options.assertNone) throw new Fail(EXIT_USAGE, "--list and --assert-none are mutually exclusive.");
  if ((options.list || options.assertNone) && options.versions.length > 0) {
    throw new Fail(EXIT_USAGE, "--list/--assert-none inspect the queue; they take no versions.");
  }
  if ((options.list || options.assertNone) && options.apply) {
    throw new Fail(EXIT_USAGE, "--list/--assert-none never apply anything; drop --apply.");
  }
  return options;
}

const USAGE = `Usage:
  pnpm db:push:exact <version|filename>...            plan only (dry-run, applies nothing)
  pnpm db:push:exact <version|filename>... --apply    apply exactly that set
  node scripts/db-push-exact.mjs --list               print the pending queue
  node scripts/db-push-exact.mjs --assert-none        exit 3 if anything is pending

The pending queue must EQUAL the versions you name. The only passthrough options accepted
after -- are --include-all and --include-seed; path/target redirects are always rejected.`;

function describe(versions, local) {
  return versions.map((version) => `  ${version}  ${local.get(version) ?? "(no local file!)"}`).join("\n");
}

function manifestPlan(snapshot, requested, local) {
  const manifest = new Map(snapshot.files.map((file) => [file.path, file]));
  return requested.map((version) => {
    const file = local.get(version);
    const snapshotted = manifest.get(`supabase/migrations/${file}`);
    if (!snapshotted) throw new Fail(EXIT_USAGE, `planned migration is absent from the private snapshot: ${file}`);
    return { version, file, sha256: snapshotted.sha256 };
  });
}

function gitHead(cwd) {
  const result = spawnSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return result.status === 0 ? String(result.stdout).trim() : null;
}

function writeReceipt(entry, { env, cwd, stderr }) {
  const receipts = env.SERAI_DB_PUSH_RECEIPTS || join(cwd, "reports", "db-push-receipts.jsonl");
  try {
    mkdirSync(dirname(receipts), { recursive: true });
    appendFileSync(receipts, `${JSON.stringify(entry)}\n`, "utf8");
    return receipts;
  } catch (error) {
    stderr.write(`[db:push:exact] WARN could not write the migration receipt: ${error && error.message}\n`);
    return null;
  }
}

/**
 * Invoke the guarded executor in-process. The snapshot capability cannot be reconstructed
 * by a bare `pnpm db:push`, while tests can still inject a fake spawn and fake executable.
 */
export function spawnAuthorizedDbPush({
  authorization,
  plan,
  snapshot,
  argv = [],
  spawn = spawnSync,
  env = process.env,
  cwd = repoRoot,
  stderr = process.stderr,
  executables,
  guardedRun = runGuardedDbPush
} = {}) {
  if (!Array.isArray(plan) || plan.length === 0) throw new TypeError("db:push plan must be a non-empty array");
  if (typeof authorization !== "string" || createDbPushAuthorization(plan, snapshot, argv) !== authorization) {
    throw new TypeError("db:push authorization must match the plan and private snapshot");
  }
  const guardedEnv = {
    ...env,
    [DB_PUSH_AUTH_ENV]: authorization,
    [DB_PUSH_PLAN_ENV]: JSON.stringify(plan)
  };
  return {
    status: guardedRun({
      argv,
      env: guardedEnv,
      spawn,
      cwd,
      stderr,
      snapshot,
      executables
    })
  };
}

export function runExact({
  argv = process.argv.slice(2),
  env = process.env,
  spawn = spawnSync,
  cwd = repoRoot,
  stdout = process.stdout,
  stderr = process.stderr,
  executables,
  now = () => new Date().toISOString(),
  getGitHead = () => gitHead(cwd)
} = {}) {
  let options;
  try {
    options = parseArgs(argv);
    validateDbPushInputs(options.passthrough, env);
  } catch (error) {
    stderr.write(`${error.message}\n`);
    return error instanceof Fail ? error.code : EXIT_USAGE;
  }

  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return EXIT_OK;
  }

  let snapshot;
  try {
    snapshot = captureDeploymentSnapshot({ cwd, env });
    const pending = inspectSnapshotQueue({
      snapshot,
      argv: options.passthrough,
      env,
      spawn,
      executables,
      stderr
    });
    snapshot = finalizeFirstInspectionSnapshot(snapshot);
    assertSnapshotManifest(snapshot);
    assertSourceSnapshotUnchanged(snapshot);

    const migrationsDir = join(snapshot.root, "supabase", "migrations");
    const local = readLocalMigrations(migrationsDir);
    const emit = (payload) => {
      if (options.json) stdout.write(`${JSON.stringify(payload)}\n`);
    };

    if (options.list) {
      emit({ mode: "list", pending, files: pending.map((version) => local.get(version) ?? null) });
      if (!options.json) {
        stdout.write(pending.length === 0 ? "no pending migrations\n" : `pending migrations (${pending.length}):\n${describe(pending, local)}\n`);
      }
      return EXIT_OK;
    }

    if (options.assertNone) {
      emit({ mode: "assert-none", pending, ok: pending.length === 0 });
      if (pending.length === 0) {
        if (!options.json) stdout.write("no pending migrations — remote schema is at or ahead of this tree\n");
        return EXIT_OK;
      }
      stderr.write(
        `remote Supabase has NOT applied ${pending.length} migration(s) present in this tree:\n${describe(pending, local)}\n` +
          `Apply exactly that set with:\n  pnpm db:push:exact ${pending.join(" ")} --apply\n`
      );
      return EXIT_PENDING;
    }

    if (options.versions.length === 0) {
      stderr.write(
        `${USAGE}\n\nName the versions you intend to apply. Currently pending:\n${
          pending.length === 0 ? "  (none)" : describe(pending, local)
        }\n`
      );
      return EXIT_USAGE;
    }

    const requested = [...new Set(options.versions)].sort();
    const missingLocally = requested.filter((version) => !local.has(version));
    if (missingLocally.length > 0) {
      stderr.write(`no such migration file in the private snapshot: ${missingLocally.join(", ")}\n`);
      return EXIT_USAGE;
    }

    const unexpected = pending.filter((version) => !requested.includes(version));
    const notPending = requested.filter((version) => !pending.includes(version));
    if (unexpected.length > 0 || notPending.length > 0) {
      let message = "the pending queue is not the set you named — applying NOTHING.\n";
      if (unexpected.length > 0) {
        message += `pending but NOT requested (someone else's work would ride along):\n${describe(unexpected, local)}\n`;
      }
      if (notPending.length > 0) {
        message += `requested but NOT pending (already applied, or unknown to the remote):\n${describe(notPending, local)}\n`;
      }
      message += "Re-run naming the full intended set, or revert the migrations that should not ship.\n";
      stderr.write(message);
      emit({ mode: "verify", ok: false, requested, pending, unexpected, notPending });
      return EXIT_SET_MISMATCH;
    }

    const plan = manifestPlan(snapshot, requested, local);
    if (!options.apply) {
      emit({ mode: "plan", ok: true, applied: false, plan });
      if (!options.json) {
        stdout.write(`queue matches exactly (${plan.length} migration(s)):\n${describe(requested, local)}\nDry run only. Re-run with --apply to push.\n`);
      }
      return EXIT_OK;
    }

    // Recheck every original identity after inspection one and immediately before the
    // authorization is minted. The authorization itself binds the same root and manifest.
    assertSnapshotManifest(snapshot);
    assertSourceSnapshotUnchanged(snapshot);
    const authorization = createDbPushAuthorization(plan, snapshot, options.passthrough);
    stdout.write(`applying exactly ${plan.length} migration(s):\n${describe(requested, local)}\n`);
    const started = now();
    const push = spawnAuthorizedDbPush({
      authorization,
      plan,
      snapshot,
      argv: options.passthrough,
      spawn,
      env,
      cwd,
      stderr,
      executables
    });
    const finished = now();
    const ok = push.status === 0;
    const receipt = writeReceipt(
      {
        at: finished,
        startedAt: started,
        kind: "db.push.exact",
        ok,
        exitCode: push.status,
        repoCommit: getGitHead(),
        snapshotManifest: snapshot.manifestDigest,
        migrationHead: plan[plan.length - 1]?.version ?? null,
        migrations: plan
      },
      { env, cwd, stderr }
    );

    if (!ok) {
      stderr.write(`guarded db push exited ${push.status} — see its output above.${receipt ? ` Receipt: ${receipt}` : ""}\n`);
      return Number.isInteger(push.status) ? push.status : EXIT_USAGE;
    }
    emit({ mode: "apply", ok: true, applied: true, plan, receipt });
    if (!options.json) stdout.write(`applied ✓${receipt ? ` (receipt: ${receipt})` : ""}\n`);
    return EXIT_OK;
  } catch (error) {
    stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return error instanceof Fail ? error.code : EXIT_USAGE;
  } finally {
    removeDeploymentSnapshot(snapshot?.root);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = runExact();
}
