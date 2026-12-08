import { planRuntimeStore, runtimeStoreFactsFromEnv } from "@serai/core/decisions";
import { accessSync, constants, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

/**
 * Can this process build the runtime store its dashboards read through?
 *
 * The probe calls the SAME `planRuntimeStore` that `createRuntimeStore` calls, with facts read by
 * the SAME `runtimeStoreFactsFromEnv`. No store is constructed or hydrated, so a readiness probe can run it on every hit without
 * the replay cost a real store build would carry. For the two file-backed backends it additionally
 * asks the file system (metadata and access checks only, nothing is opened, created or written)
 * whether the selected path can be used: a SQLite file that is missing while creation is off, or a
 * JSONL journal this process cannot read and append to, is a store that cannot serve.
 *
 * The failure it exists to catch is a disagreement between two layers, not a broken database:
 *
 *   - `detectDataSource` treats a missing Supabase env as demo mode and reports ready;
 *   - `createRuntimeStore` refuses an in-memory store whenever NODE_ENV=production, because an
 *     in-memory store is not durable.
 *
 * So `SERAI_FORCE_DEMO=1` with no `SERAI_STORE_PATH` produces a container whose database probe
 * passes and whose every /api/dashboards/* route throws. Probing only the database cannot see that.
 */
export type RuntimeStoreProbe =
  | { kind: "ok"; backend: string }
  | { kind: "error"; message: string };

// The refusal messages are authored in packages/core (decisions/runtime-store.ts) and are operator-facing: they
// name the missing variable and say why an in-memory store is not acceptable. This result is for
// the server log; /api/ready projects it to a static verdict before it reaches an unauthenticated
// caller. Still bounded here so a future message cannot grow without limit.
const MAX_MESSAGE_CHARS = 200;

function boundedMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const collapsed = raw.replace(/\s+/g, " ").trim();
  return collapsed.length > MAX_MESSAGE_CHARS ? `${collapsed.slice(0, MAX_MESSAGE_CHARS - 1)}…` : collapsed;
}

/** The file-system questions the probe asks; a seam so a refused access can be shown without a chmod. */
export type RuntimeStoreFileProbe = {
  /** "missing" when nothing holds the name; a name that cannot be inspected throws. */
  kind(path: string): "file" | "directory" | "other" | "missing";
  /** Throws when the process may not use `path` in the given `fs.constants` access mode. */
  assertAccessible(path: string, mode: number): void;
};

const runtimeStoreFileProbe: RuntimeStoreFileProbe = {
  kind: (path) => {
    const stats = statSync(path, { throwIfNoEntry: false });
    if (!stats) return "missing";
    return stats.isFile() ? "file" : stats.isDirectory() ? "directory" : "other";
  },
  assertAccessible: accessSync
};

// Static on purpose: the path is deployment configuration and stays out of the probe result.
const SQLITE_FILE_MISSING = "SQLite runtime store file does not exist and SERAI_SQLITE_CREATE_IF_MISSING is not set.";
const JSONL_NOT_A_FILE = "JSONL runtime store path is not a regular file.";
const JSONL_NOT_USABLE = "JSONL runtime store file is not readable and writable by this process.";
const JSONL_NOT_CREATABLE = "JSONL runtime store file does not exist and cannot be created by this process.";
const PATH_NOT_INSPECTABLE = "Runtime store path cannot be inspected by this process.";

/** What holds `path`. A refused inspection is reported as fixed text: the system's names the path. */
function kindOf(path: string, files: RuntimeStoreFileProbe): ReturnType<RuntimeStoreFileProbe["kind"]> {
  try {
    return files.kind(path);
  } catch {
    throw new Error(PATH_NOT_INSPECTABLE);
  }
}

/**
 * The JSONL store appends to its journal and creates missing parent directories on its first
 * write, so a journal that does not exist yet is usable exactly when its nearest existing ancestor
 * is a directory this process may create entries in.
 */
function assertJsonlPathUsable(path: string, files: RuntimeStoreFileProbe): void {
  const kind = kindOf(path, files);
  if (kind === "file") {
    try {
      files.assertAccessible(path, constants.R_OK | constants.W_OK);
    } catch {
      throw new Error(JSONL_NOT_USABLE);
    }
    return;
  }
  if (kind !== "missing") throw new Error(JSONL_NOT_A_FILE);
  let ancestor = dirname(resolve(path));
  for (;;) {
    const ancestorKind = kindOf(ancestor, files);
    if (ancestorKind === "directory") break;
    const parent = dirname(ancestor);
    if (ancestorKind !== "missing" || parent === ancestor) throw new Error(JSONL_NOT_CREATABLE);
    ancestor = parent;
  }
  try {
    files.assertAccessible(ancestor, constants.W_OK | constants.X_OK);
  } catch {
    throw new Error(JSONL_NOT_CREATABLE);
  }
}

export function resolveRuntimeStoreProbe(
  env: NodeJS.ProcessEnv = process.env,
  files: RuntimeStoreFileProbe = runtimeStoreFileProbe
): RuntimeStoreProbe {
  try {
    // The web surface has no warm mirror directory, so the facts carry none.
    const plan = planRuntimeStore(runtimeStoreFactsFromEnv(env));
    // The SQLite store refuses to create a fresh ledger unless creation was asked for.
    if (plan.backend === "sqlite" && !plan.createIfMissing && kindOf(plan.path, files) === "missing") {
      throw new Error(SQLITE_FILE_MISSING);
    }
    if (plan.backend === "jsonl") assertJsonlPathUsable(plan.path, files);
    return { kind: "ok", backend: plan.backend };
  } catch (error) {
    return { kind: "error", message: boundedMessage(error) };
  }
}
