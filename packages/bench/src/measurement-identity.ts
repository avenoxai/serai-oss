import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from "node:fs";
import { arch, cpus, platform, release } from "node:os";
import { join, resolve } from "node:path";

export const LEGACY_MEASUREMENT_INPUT_SCHEMA = "serai.measurement-inputs.v1" as const;
export const MEASUREMENT_INPUT_SCHEMA = "serai.measurement-inputs.v2" as const;
export type MeasurementIdentityProfile = "offline-system" | "system-eval";

/** Candidate provenance, not the meaning of a metric or proof of an honest producer. */
export interface MeasurementInputIdentity {
  schemaVersion: typeof MEASUREMENT_INPUT_SCHEMA | typeof LEGACY_MEASUREMENT_INPUT_SCHEMA;
  profileId: MeasurementIdentityProfile;
  git: { head: string; dirty: boolean | null };
  sourceDigest: string | null;
  buildDigest: string | null;
  dependencyDigest: string | null;
  environmentDigest: string;
  fileCount: number;
  errors: string[];
}

export interface FrontendBuildIdentity {
  schemaVersion: "serai.frontend-build-inputs.v1";
  digest: string | null;
  errors: string[];
}
export interface FrontendBuildEvidence {
  before: FrontendBuildIdentity;
  after: FrontendBuildIdentity;
}

// Explicit code/input roots. Never scan HOME, .env, stores, reports or a live hub.
// A recipe change requires a schema/profile revision, not a silent digest reinterpretation.
const COMMON_SOURCE = ["packages/core/src", "packages/bench/src", "packages/bench/corpus", "packages/bench/fixtures", "packages/bench/battery"];
const SOURCE_PATHS: Record<MeasurementIdentityProfile, readonly string[]> = {
  "offline-system": [...COMMON_SOURCE, "apps/cli/src/hook-budgets.ts"],
  "system-eval": [...COMMON_SOURCE, "packages/bench/goals", "apps/cli/src", "apps/cli/bin", "apps/cli/scripts", "apps/mcp-server/src", "apps/web/app", "apps/web/lib", "apps/web/components", "apps/web/scripts", "apps/web/next.config.ts", "apps/web/next.config.mjs"]
};
const BUILD_PATHS: Record<MeasurementIdentityProfile, readonly string[]> = {
  "offline-system": ["packages/core/dist", "packages/bench/dist"],
  "system-eval": ["packages/core/dist", "packages/bench/dist", "apps/cli/dist"]
};
const DEPENDENCY_PATHS = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.base.json", "packages/core/package.json", "packages/core/tsconfig.json", "packages/bench/package.json", "packages/bench/tsconfig.json", "apps/cli/package.json", "apps/cli/tsconfig.json", "apps/web/package.json"];
const MAX_FILES = 30_000;
const MAX_BYTES = 256 * 1024 * 1024;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const SHA256 = /^[0-9a-f]{64}$/;
const GIT_OBJECT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export function measurementIdentityDigest(value: unknown): string {
  return createHash("sha256").update(canonicalMeasurementJson(value)).digest("hex");
}

/** JSON object order is not semantic; non-JSON numbers must never hash as null. */
export function canonicalMeasurementJson(value: unknown): string {
  return canonicalMeasurementValue(value, new WeakSet<object>());
}

/** Locale-independent UTF-16 code-unit order; v1 remains byte-compatible with its original locale. */
export function compareMeasurementKeysV2(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function canonicalMeasurementJsonV2(value: unknown): string {
  return canonicalMeasurementValue(value, new WeakSet<object>(), compareMeasurementKeysV2);
}

/** SHA-256 over this UTF-8 version prefix followed by v2 canonical JSON, preventing schema downgrade. */
export function measurementIdentityDigestV2(value: unknown): string {
  return createHash("sha256").update("serai.measurement-canonical.v2\n").update(canonicalMeasurementJsonV2(value)).digest("hex");
}

function canonicalMeasurementValue(value: unknown, ancestors: WeakSet<object>, compare = (a: string, b: string) => a.localeCompare(b)): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (value && typeof value === "object") {
    if (ancestors.has(value)) throw new Error("Measurement identity requires JSON values without cycles");
    ancestors.add(value);
    try {
      if (Array.isArray(value)) return `[${value.map((item) => canonicalMeasurementValue(item, ancestors, compare)).join(",")}]`;
      const entries = Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => compare(a, b));
      return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalMeasurementValue(item, ancestors, compare)}`).join(",")}}`;
    } finally {
      ancestors.delete(value);
    }
  }
  throw new Error("Measurement identity requires finite JSON values");
}

interface ScanBudget { files: number; bytes: number }

function hashPaths(root: string, roots: readonly string[], budget: ScanBudget): string {
  const digest = createHash("sha256");
  const add = (path: string, kind: string, payload: string) => digest.update(JSON.stringify([path, kind, payload])).update("\n");
  const walk = (relative: string): void => {
    const parts = relative.split("/");
    if (parts.some((part) => part.startsWith(".env") || ["node_modules", ".git", ".serai"].includes(part))) return;
    const path = join(root, relative);
    let stat;
    try { stat = lstatSync(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") { add(relative, "missing", ""); return; }
      throw error;
    }
    if (stat.isSymbolicLink()) throw new Error(`Symlink input refused: ${relative}`);
    if (stat.isDirectory()) {
      add(relative, "directory", "");
      for (const name of readdirSync(path).sort()) walk(`${relative}/${name}`);
      return;
    }
    if (!stat.isFile()) throw new Error(`Non-file input refused: ${relative}`);
    budget.files += 1;
    budget.bytes += stat.size;
    if (budget.files > MAX_FILES || budget.bytes > MAX_BYTES || stat.size > MAX_FILE_BYTES) throw new Error("Measurement input hashing budget exceeded");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const before = fstatSync(fd);
      if (!before.isFile() || before.dev !== stat.dev || before.ino !== stat.ino || before.size !== stat.size) throw new Error(`Input changed while opening: ${relative}`);
      const bytes = Buffer.alloc(before.size + 1);
      let bytesRead = 0;
      while (bytesRead < bytes.length) {
        const count = readSync(fd, bytes, bytesRead, bytes.length - bytesRead, null);
        if (count === 0) break;
        bytesRead += count;
      }
      const after = fstatSync(fd);
      const current = lstatSync(path);
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || current.ino !== before.ino || current.dev !== before.dev || bytesRead !== before.size) throw new Error(`Input changed while reading: ${relative}`);
      add(relative, `${stat.mode & 0o111}`, createHash("sha256").update(bytes.subarray(0, bytesRead)).digest("hex"));
    } finally { closeSync(fd); }
  };
  // Refuse symlink ancestors as well as leaves. No realpath may redirect a recipe root.
  for (const path of roots) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      try { if (lstatSync(join(root, ...parts.slice(0, i))).isSymbolicLink()) throw new Error(`Symlink input ancestor refused: ${parts.slice(0, i).join("/")}`); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    walk(path);
  }
  return digest.digest("hex");
}

/** For fixed, reviewed estimator/corpus recipes; callers never supply a report's own list. */
export function hashMeasurementFiles(root: string, paths: readonly string[]): { digest: string | null; errors: string[] } {
  const safe = paths.length > 0 && paths.every((path) =>
    /^(packages\/(core|bench)|apps\/(cli|web))\//.test(path) &&
    !path.split("/").some((part) => part === ".." || part.startsWith(".env") || [".git", ".serai", "node_modules"].includes(part))
  );
  if (!safe) return { digest: null, errors: ["Measurement meaning recipe must use explicit repository code/corpus paths"] };
  try {
    for (const path of paths) lstatSync(join(root, path));
    return { digest: hashPaths(resolve(root), paths, { files: 0, bytes: 0 }), errors: [] };
  } catch { return { digest: null, errors: ["Measurement meaning inputs missing, changed, unsafe or outside the hashing budget"] }; }
}

/** Capture after the production build, immediately around browser/API observations. */
export function captureFrontendBuildIdentity(root: string): FrontendBuildIdentity {
  const observed = hashMeasurementFiles(root, [
    "apps/web/.next/BUILD_ID", "apps/web/.next/app-build-manifest.json",
    "apps/web/.next/routes-manifest.json", "apps/web/.next/prerender-manifest.json",
    "apps/web/.next/static", "apps/web/.next/server"
  ]);
  return { schemaVersion: "serai.frontend-build-inputs.v1", ...observed };
}

export function isFrontendBuildIdentity(value: unknown): value is FrontendBuildIdentity {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const identity = value as Partial<FrontendBuildIdentity>;
  return identity.schemaVersion === "serai.frontend-build-inputs.v1" &&
    (identity.digest === null || typeof identity.digest === "string" && SHA256.test(identity.digest)) &&
    Array.isArray(identity.errors) && identity.errors.every((error) => typeof error === "string");
}

export function captureMeasurementIdentity(rootInput: string, profile: MeasurementIdentityProfile = "offline-system"): MeasurementInputIdentity {
  const root = resolve(rootInput);
  const errors: string[] = [];
  const budget = { files: 0, bytes: 0 };
  let head = "unknown";
  let dirty: boolean | null = null;
  let rootAdmitted = false;
  try {
    if (realpathSync(root) !== root) throw new Error("Measurement root must be its real path");
    const gitRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    if (realpathSync(gitRoot) !== root) throw new Error("Measurement root must be the repository root");
    rootAdmitted = true;
    head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    dirty = execFileSync("git", ["status", "--porcelain=v1", "--untracked-files=normal"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim().length > 0;
  } catch { errors.push("Git candidate identity unavailable or root is not the executing repository"); }
  const scan = (paths: readonly string[], name: string): string | null => {
    if (!rootAdmitted) return null;
    try { return hashPaths(root, paths, budget); }
    catch (error) { errors.push(`${name}: ${error instanceof Error ? error.message : "input read failed"}`); return null; }
  };
  for (const required of rootAdmitted ? ["packages/core/src", "packages/bench/src", "packages/core/dist", "pnpm-lock.yaml"] : []) {
    try { lstatSync(join(root, required)); } catch { errors.push(`Required measurement input unavailable: ${required}`); }
  }
  return {
    schemaVersion: MEASUREMENT_INPUT_SCHEMA, profileId: profile, git: { head, dirty },
    sourceDigest: scan(SOURCE_PATHS[profile], "source"), buildDigest: scan(BUILD_PATHS[profile], "build"),
    dependencyDigest: scan(DEPENDENCY_PATHS, "dependencies"),
    environmentDigest: measurementIdentityDigestV2({
      node: process.version, os: release(), arch: arch(), platform: platform(),
      cpu: cpus()[0]?.model ?? "unknown", cpuCount: cpus().length,
      ...(process.env.SERAI_TOKENIZER_FAST_ESTIMATE === "1" ? { tokenizerFastEstimate: true } : {})
    }),
    fileCount: budget.files, errors
  };
}

export function isMeasurementInputIdentity(value: unknown): value is MeasurementInputIdentity {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const identity = value as Partial<MeasurementInputIdentity>;
  return (identity.schemaVersion === MEASUREMENT_INPUT_SCHEMA || identity.schemaVersion === LEGACY_MEASUREMENT_INPUT_SCHEMA) && ["offline-system", "system-eval"].includes(identity.profileId ?? "") &&
    Boolean(identity.git && typeof identity.git.head === "string" && (identity.git.head === "unknown" || GIT_OBJECT.test(identity.git.head)) && (typeof identity.git.dirty === "boolean" || identity.git.dirty === null)) &&
    [identity.sourceDigest, identity.buildDigest, identity.dependencyDigest].every((digest) => digest === null || (typeof digest === "string" && SHA256.test(digest))) &&
    typeof identity.environmentDigest === "string" && SHA256.test(identity.environmentDigest) &&
    Number.isSafeInteger(identity.fileCount) && identity.fileCount! >= 0 && Array.isArray(identity.errors) && identity.errors.every((error) => typeof error === "string");
}

/** Compare execution/candidate bytes, never optimization measurements or frozen rewards. */
export function compareMeasurementIdentity(before: unknown, after: unknown): { stable: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!isMeasurementInputIdentity(before) || !isMeasurementInputIdentity(after)) return { stable: false, reasons: ["Missing or malformed measurement input identity"] };
  if (before.schemaVersion !== after.schemaVersion) reasons.push("Measurement input schema changed");
  if (before.errors.length || after.errors.length) reasons.push(...new Set([...before.errors, ...after.errors]));
  if (before.git.head === "unknown" || before.git.dirty === null || after.git.head === "unknown" || after.git.dirty === null) reasons.push("Unknown Git candidate identity");
  if (before.git.head !== after.git.head || before.git.dirty !== after.git.dirty) reasons.push("Git candidate changed");
  for (const key of ["profileId", "sourceDigest", "buildDigest", "dependencyDigest", "environmentDigest"] as const) {
    if (before[key] === null || after[key] === null) reasons.push(`${key} unavailable`);
    else if (before[key] !== after[key]) reasons.push(`${key} changed`);
  }
  return { stable: reasons.length === 0, reasons };
}
