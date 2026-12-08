import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  isL2ReleaseEvidence,
  type BenchCorpusResult,
  type BenchScenarioResult,
  type BenchScenarioVerdict,
  type CycleComparatorArtifact,
  type L2CellOutcome,
  type L2CellPromptDelivery,
  type L2CellSeedDelivery,
  type L2ArmId,
  type L2ArmTuningOverrideMetadata,
  type L2BatteryManifest,
  type L2MeasuredSetup,
  type L2RunReport,
  type L2TaskSpec
} from "@serai/bench";
import {
  computeBenchFamilyContrasts,
  sha256,
  type AgentHarnessProfile,
  type BenchExperimentEventRecord,
  type BenchFamilyContrast,
  type MetricSnapshotInput,
  type ToolCallReceipt,
  type WorkspaceTuningProvenance
} from "@serai/core";
import { defaultRepoRoot } from "../onboard.js";

export type BenchRunPayload = BenchCorpusResult & {
  rows: Array<{
    id: string;
    decision: string;
    composite: number;
    passed: boolean;
    knownGap: string | null;
    /** What the row means for the run (PASS, FAIL, EXPECTED_SHORTFALL, or a known-gap breach). */
    verdict: BenchScenarioVerdict;
    violations: number;
  }>;
  counts: {
    scenarioCount: number;
    /** Scenarios whose verdict is PASS. */
    passedCount: number;
    /** Scenarios that fail the run: scored FAILs, plus known-gap breaches when pins are enforced. */
    failedCount: number;
    knownGapCount: number;
    /** Known gaps that scored exactly their pinned shortfall: reported, neither passed nor failed. */
    expectedShortfallCount: number;
    /** Known gaps that moved off their pin (reported even when a candidate run does not enforce them). */
    knownGapBreachCount: number;
    violationCount: number;
  };
  corpusDir: string;
  receipt: ToolCallReceipt | null;
  receiptBlockReason?: string;
  determinism: {
    scoredAt: string;
    coreClock: "scenario.dataset.nowIso";
    note: string;
  };
};

export interface ComparatorArtifactWriteResult {
  path: string;
  sha256: string;
  written: boolean;
}

function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function writeComparatorArtifact(
  path: string,
  comparator: CycleComparatorArtifact
): ComparatorArtifactWriteResult {
  const resolvedPath = resolve(path);
  const body = `${JSON.stringify(comparator, null, 2)}\n`;
  const expectedHash = sha256Text(body);
  mkdirSync(dirname(resolvedPath), { recursive: true });

  if (existsSync(resolvedPath)) {
    const existingHash = sha256Text(readFileSync(resolvedPath, "utf8"));
    if (existingHash !== expectedHash) {
      throw new Error(
        `Comparator artifact at ${resolvedPath} has sha256 ${existingHash}; refusing to overwrite with ${expectedHash}.`
      );
    }
    return { path: resolvedPath, sha256: existingHash, written: false };
  }

  const tempPath = `${resolvedPath}.tmp-${process.pid}-${expectedHash.slice(0, 12)}`;
  rmSync(tempPath, { force: true });
  try {
    writeFileSync(tempPath, body, { encoding: "utf8", flag: "wx" });
    renameSync(tempPath, resolvedPath);
  } finally {
    rmSync(tempPath, { force: true });
  }
  return { path: resolvedPath, sha256: expectedHash, written: true };
}

export function writeFixedCycleComparatorArtifact(
  cycleDir: string,
  level: "l0" | "l1",
  comparator: CycleComparatorArtifact
): ComparatorArtifactWriteResult {
  return writeComparatorArtifact(join(resolve(cycleDir), `${level}-comparator.json`), comparator);
}

export function defaultBenchCorpusDir(): string {
  return resolve(defaultRepoRoot(), "packages", "bench", "corpus", "public");
}

function canonicalDir(dir: string): string {
  const resolved = resolve(dir);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * True when `dir` is the public corpus, however it was spelled: a symlinked or differently
 * resolved path (e.g. /tmp vs /private/tmp on macOS) must not silently drop the public floor.
 */
export function isDefaultBenchCorpusDir(dir: string, publicDir: string = defaultBenchCorpusDir()): boolean {
  return canonicalDir(dir) === canonicalDir(publicDir);
}

export function defaultL2BatteryDir(): string {
  return resolve(defaultRepoRoot(), "packages", "bench", "battery", "v10");
}

export function resolveBenchCodeVersion(repoRoot: string = defaultRepoRoot(), env: NodeJS.ProcessEnv = process.env): string {
  const envVersion = env.SERAI_COMMIT?.trim();
  if (envVersion) return envVersion;
  const result = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  });
  const head = result.status === 0 ? result.stdout.trim() : "";
  return head || "dev";
}

/** Workspace packages the bench-l2 orchestrator executes from their built `dist`. */
export const L2_DIST_EXECUTED_PACKAGES = ["core", "bench"] as const;

/**
 * The stamp the core and bench `build` scripts write into dist after compiling
 * (scripts/finalize-package-dist.mjs): the commit and a digest of the source content compiled.
 */
export const L2_DIST_STAMP_FILE = ".serai-build-stamp.json";
export const L2_DIST_STAMP_SCHEMA = "serai-dist-stamp.v1";

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Content identity of a package's emitting sources: sha256 over one `<path>\0<sha256>\n` line per
 * `.ts` (not `.d.ts`) file under `srcRoot`, path relative to it with `/` separators, in code-unit
 * order. Twin of `sourceDigest` in scripts/finalize-package-dist.mjs, which writes it into the
 * build stamp; bench-l2.test.ts holds the two equal.
 */
export function l2PackageSourceDigest(srcRoot: string): string {
  const files: string[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), relativePath);
      else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) files.push(relativePath);
    }
  };
  walk(srcRoot, "");
  files.sort(compareCodeUnits);
  const digest = createHash("sha256");
  for (const file of files) {
    const fileDigest = createHash("sha256").update(readFileSync(join(srcRoot, ...file.split("/")))).digest("hex");
    digest.update(`${file}\0${fileDigest}\n`);
  }
  return digest.digest("hex");
}

type L2DistStampRead = { status: "ok"; srcDigest: string } | { status: "missing" | "malformed" };

function readL2DistStamp(path: string): L2DistStampRead {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { status: "missing" } : { status: "malformed" };
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { status: "malformed" };
    const record = parsed as Record<string, unknown>;
    if (record.schema !== L2_DIST_STAMP_SCHEMA) return { status: "malformed" };
    if (typeof record.srcDigest !== "string" || !/^[0-9a-f]{64}$/.test(record.srcDigest)) return { status: "malformed" };
    return { status: "ok", srcDigest: record.srcDigest };
  } catch {
    return { status: "malformed" };
  }
}

/** Per-file mtime comparison: the pre-stamp heuristic, kept only to explain an unstamped dist. */
function mtimeStaleSources(repoRoot: string, srcRoot: string, distRoot: string): string[] {
  const stale: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!name.endsWith(".ts") || name.endsWith(".d.ts")) continue;
      const output = join(distRoot, relative(srcRoot, full).replace(/\.ts$/, ".js"));
      if (!existsSync(output) || statSync(output).mtimeMs < statSync(full).mtimeMs) stale.push(relative(repoRoot, full));
    }
  };
  walk(srcRoot);
  return stale;
}

/**
 * Why the @serai/core or @serai/bench dist the orchestrator executes cannot be trusted to be the
 * compiled form of the current source (HUBREV-P1 F6, B-L2-code-identity); empty when both can.
 * `bench-l2 run` executes as `tsx src/index.ts` with the CLI's own tsconfig (`"paths": {}`), so
 * both packages resolve through their `exports` to the gitignored `dist`, which `git status`
 * cannot see: a dist built from uncommitted edits, with the source then reverted, would certify
 * on code that is in no commit.
 *
 * Identity is content, not time. Each package's dist carries the build stamp its `build` script
 * writes (dist/.serai-build-stamp.json), whose `srcDigest` must equal the digest of the current
 * src. Mtimes cannot carry that: a dist copied with `cp -p` / `rsync -t` from another tree keeps
 * newer mtimes over different code, and the incremental build leaves unchanged outputs older
 * than a rebased source. A missing or malformed stamp is itself stale (rebuild to stamp); the
 * per-file mtime walk then follows it in the list as a diagnostic fallback, never as a pass.
 * Entries name repo-relative paths; a package without `src` under `repoRoot` is not checked.
 */
export function findStaleL2Dist(repoRoot: string): string[] {
  const stale: string[] = [];
  for (const pkg of L2_DIST_EXECUTED_PACKAGES) {
    const srcRoot = join(repoRoot, "packages", pkg, "src");
    const distRoot = join(repoRoot, "packages", pkg, "dist");
    if (!existsSync(srcRoot)) continue;
    const stampPath = join(distRoot, L2_DIST_STAMP_FILE);
    const stampLabel = relative(repoRoot, stampPath);
    const stamp = readL2DistStamp(stampPath);
    if (stamp.status === "ok") {
      const current = l2PackageSourceDigest(srcRoot);
      if (stamp.srcDigest !== current) {
        stale.push(
          `${stampLabel}: srcDigest ${stamp.srcDigest.slice(0, 12)} is not the current ${relative(repoRoot, srcRoot)} (${current.slice(0, 12)}); rebuild`
        );
      }
      continue;
    }
    stale.push(`${stampLabel}: ${stamp.status} build stamp; rebuild to stamp it (mtime fallback follows)`);
    stale.push(...mtimeStaleSources(repoRoot, srcRoot, distRoot));
  }
  return stale;
}

/**
 * Code identity for an L2 run (HUBREV-P1). HEAD alone cannot tell a run built from that
 * commit from one built from uncommitted edits on top of it, and only the former can back a
 * certifying lift reading.
 *
 * - `+dirty`: a tracked file differs from HEAD, or a stamped SERAI_COMMIT names another commit
 *   than the checkout (checked whenever the root is a git checkout, stamp or not).
 * - `+stale-dist`: the @serai/core or @serai/bench dist the orchestrator executes is not stamped
 *   as the compiled form of the current source (`findStaleL2Dist`); rebuild at the pinned commit.
 *
 * The lift certify protocol refuses either suffix. Outside a git checkout (a deploy image) the
 * stamp is taken as given.
 */
export function resolveL2RunCodeVersion(repoRoot: string = defaultRepoRoot(), env: NodeJS.ProcessEnv = process.env): string {
  const version = resolveBenchCodeVersion(repoRoot, env);
  if (version === "dev") return version;
  const suffixes: string[] = [];
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const headSha = head.status === 0 ? head.stdout.trim() : "";
  if (headSha) {
    const stamped = env.SERAI_COMMIT?.trim();
    const stampMismatch = Boolean(stamped) && !(headSha.startsWith(stamped!) || stamped!.startsWith(headSha));
    const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=no"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    });
    if (stampMismatch || status.status !== 0 || status.stdout.trim()) suffixes.push("dirty");
  }
  if (findStaleL2Dist(repoRoot).length > 0) suffixes.push("stale-dist");
  return [version, ...suffixes].join("+");
}

export type SeraiBenchModule = typeof import("@serai/bench");

export type L2ReportContrastName =
  | "hub-incumbent_vs_hub-off"
  | "hub-candidate_vs_hub-incumbent";

type L2FamilyContrasts = BenchFamilyContrast[];

export type L2RunReportWithFamilyContrasts = L2RunReport & {
  familyContrasts: Partial<Record<L2ReportContrastName, L2FamilyContrasts>>;
};

function l2ReportContrasts(report: L2RunReport) {
  return [
    ["hub-incumbent_vs_hub-off", report.hubLift],
    ["hub-candidate_vs_hub-incumbent", report.candidateDelta]
  ] as const;
}

export function familyContrastsFromL2Report(
  report: L2RunReport
): L2RunReportWithFamilyContrasts["familyContrasts"] {
  const cells = Array.isArray(report.cells) ? report.cells : [];
  return Object.fromEntries(
    l2ReportContrasts(report)
      .filter((entry): entry is readonly [L2ReportContrastName, NonNullable<typeof entry[1]>] => entry[1] !== undefined)
      .map(([contrastName, contrast]) => [
        contrastName,
        computeBenchFamilyContrasts(cells, contrast.arms)
      ])
  );
}

export function withL2FamilyContrasts(report: L2RunReport): L2RunReportWithFamilyContrasts {
  return {
    ...report,
    familyContrasts: familyContrastsFromL2Report(report)
  };
}

function benchModuleWithFamilyContrasts(bench: SeraiBenchModule): SeraiBenchModule {
  return {
    ...bench,
    buildL2RunReport: (
      input: Parameters<SeraiBenchModule["buildL2RunReport"]>[0]
    ) => withL2FamilyContrasts(bench.buildL2RunReport(input))
  } as SeraiBenchModule;
}

function shouldFallbackToBenchSource(error: unknown): boolean {
  const code = typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : "";
  const message = error instanceof Error ? error.message : String(error);
  return code === "ERR_MODULE_NOT_FOUND" && message.includes("@serai/bench");
}

export async function loadBenchModule(): Promise<SeraiBenchModule> {
  try {
    return benchModuleWithFamilyContrasts(await import("@serai/bench"));
  } catch (error) {
    if (!shouldFallbackToBenchSource(error)) throw error;
    const sourceEntry = resolve(defaultRepoRoot(), "packages", "bench", "src", "index.ts");
    return benchModuleWithFamilyContrasts(
      await import(pathToFileURL(sourceEntry).href) as SeraiBenchModule
    );
  }
}

function assertL2Arm(value: string): L2ArmId {
  const normalized = value.trim();
  if (normalized === "off" || normalized === "hub-off") return "hub-off";
  if (normalized === "incumbent" || normalized === "hub-incumbent") return "hub-incumbent";
  if (normalized === "candidate" || normalized === "hub-candidate") return "hub-candidate";
  throw new Error(`Unknown L2 arm "${value}". Expected off, incumbent, or candidate.`);
}

export function parseL2Arms(value: unknown): L2ArmId[] {
  const arms = String(value ?? "off,incumbent")
    .split(",")
    .map(assertL2Arm);
  return [...new Set(arms)];
}

function readL2TaskJson(path: string): L2TaskSpec {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as L2TaskSpec;
  if (parsed.schemaVersion !== 1 || typeof parsed.taskId !== "string") {
    throw new Error(`Invalid L2 task manifest: ${path}`);
  }
  return parsed;
}

export interface L2CliLoadedBattery {
  tasks: L2TaskSpec[];
  /** Content identity; manifest.name is display-only. */
  manifest: L2BatteryManifest;
}

/** Normalizes the bench loader while preserving manifest.digest as the only battery identity. */
export async function loadL2BatteryWithManifestForCli(dir: string): Promise<L2CliLoadedBattery> {
  const maybeBench = await loadBenchModule();
  if (maybeBench.loadBattery) {
    return await maybeBench.loadBattery(dir, { withManifest: true });
  }
  if (!existsSync(dir)) throw new Error(`L2 battery dir not found: ${dir}`);
  const tasks = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, "task.json")))
    .map((entry) => readL2TaskJson(join(dir, entry.name, "task.json")))
    .sort((left, right) => left.taskId.localeCompare(right.taskId));
  return { tasks, manifest: maybeBench.computeL2BatteryManifest(dir) };
}

/** Task-only compatibility path for consumers that do not compare battery identity. */
export async function loadL2BatteryForCli(dir: string): Promise<L2TaskSpec[]> {
  return (await loadL2BatteryWithManifestForCli(dir)).tasks;
}

function parseL2Outcome(value: unknown): L2CellOutcome["outcome"] {
  if (value === "success" || value === "failure" || value === "timeout" || value === "infra-failure") {
    return value;
  }
  return "failure";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isDeliveryStage(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return isCount(value.slots) && isCount(value.decoySlots) && value.decoySlots <= value.slots &&
    typeof value.ownDocHitAt5 === "boolean" && typeof value.ownDocHitAtSlots === "boolean" &&
    (value.bestOwnDocRank === null || (isCount(value.bestOwnDocRank) && value.bestOwnDocRank > 0)) &&
    typeof value.decoyShare === "number" && Number.isFinite(value.decoyShare) &&
    value.decoyShare >= 0 && value.decoyShare <= 1;
}

/** Durable metadata is untrusted; absent/older shapes must never become measured zeros. */
function parseL2SeedDelivery(value: unknown): L2CellSeedDelivery | undefined {
  if (!isRecord(value) || (value.mode !== "shipping" && value.mode !== "oracle-diagnostic")) return undefined;
  const execution = value.execution;
  if (!isRecord(execution) || typeof execution.arm !== "string" || typeof execution.degraded !== "boolean" ||
    (execution.degradedFrom !== undefined && typeof execution.degradedFrom !== "string") ||
    (execution.reason !== undefined && typeof execution.reason !== "string")) return undefined;
  if (!Array.isArray(value.presentationFields) ||
    !value.presentationFields.every((field) => field === "header" || field === "warning" || field === "abstention") ||
    typeof value.presentationIntact !== "boolean" || typeof value.seedsAppendedAfterAbstention !== "boolean") return undefined;
  if (![value.retainedFrameItems, value.droppedFrameItems, value.appendedSeedItems,
    value.seededMarkerHits, value.seededMarkerTotal].every(isCount) ||
    !isDeliveryStage(value.raw) || !isDeliveryStage(value.delivered)) return undefined;
  return value as unknown as L2CellSeedDelivery;
}

const L2_PROMPT_DELIVERY_RENDERERS: ReadonlySet<unknown> = new Set(["shipping", "runner-capsule", "none", "unreported"]);

/** Same rule as seedDelivery: an absent or malformed stored measurement is omitted, never zeroed. */
const L2_SESSION_START_OUTCOMES = new Set<unknown>(["rendered", "degraded", "host-timeout"]);
const L2_SESSION_START_TRANSPORTS = new Set<unknown>(["hub-cli-bundle", "tsx-source"]);

/** A present-but-malformed SessionStart record fails the whole promptDelivery, never half-parses. */
function parseL2SessionStartDelivery(value: unknown): NonNullable<L2CellPromptDelivery["sessionStart"]> | undefined | "malformed" {
  if (value === undefined) return undefined;
  if (!isRecord(value) || !L2_SESSION_START_OUTCOMES.has(value.outcome) || !isCount(value.wallMs)) return "malformed";
  if (value.hostTimeoutMs !== undefined && !isCount(value.hostTimeoutMs)) return "malformed";
  if (value.adapterAppendTokens !== undefined && !isCount(value.adapterAppendTokens)) return "malformed";
  if (value.transport !== undefined && !L2_SESSION_START_TRANSPORTS.has(value.transport)) return "malformed";
  return {
    outcome: value.outcome as NonNullable<L2CellPromptDelivery["sessionStart"]>["outcome"],
    wallMs: value.wallMs as number,
    ...(value.hostTimeoutMs !== undefined ? { hostTimeoutMs: value.hostTimeoutMs as number } : {}),
    ...(value.transport !== undefined
      ? { transport: value.transport as NonNullable<NonNullable<L2CellPromptDelivery["sessionStart"]>["transport"]> }
      : {}),
    ...(value.adapterAppendTokens !== undefined ? { adapterAppendTokens: value.adapterAppendTokens as number } : {})
  };
}

function parseL2PromptDelivery(value: unknown): L2CellPromptDelivery | undefined {
  if (!isRecord(value) || !L2_PROMPT_DELIVERY_RENDERERS.has(value.renderer)) return undefined;
  if (![value.injectedChars, value.injectedTokens, value.promptChars, value.promptTokens].every(isCount)) return undefined;
  const sessionStart = parseL2SessionStartDelivery(value.sessionStart);
  if (sessionStart === "malformed") return undefined;
  return {
    renderer: value.renderer as L2CellPromptDelivery["renderer"],
    injectedChars: value.injectedChars as number,
    injectedTokens: value.injectedTokens as number,
    promptChars: value.promptChars as number,
    promptTokens: value.promptTokens as number,
    ...(sessionStart ? { sessionStart } : {})
  };
}

export function rebuildL2CellsFromEvents(events: BenchExperimentEventRecord[], tasks: L2TaskSpec[]): L2CellOutcome[] {
  const tasksById = new Map(tasks.map((task) => [task.taskId, task]));
  return events.map((event) => {
    const task = tasksById.get(event.scenarioId);
    if (!task) throw new Error(`Stored L2 event references unknown task: ${event.scenarioId}`);
    const metadata = event.metadata ?? {};
    const rep = typeof metadata.rep === "number" ? metadata.rep : 0;
    const outcome = parseL2Outcome(metadata.outcome);
    const metadataSuccess = metadata.success === true;
    const success = outcome === "success" && metadataSuccess;
    const evidence = Array.isArray(metadata.evidence) ? metadata.evidence.map(String) : [];
    const seedDelivery = parseL2SeedDelivery(metadata.seedDelivery);
    if (Object.hasOwn(metadata, "seedDelivery") && !seedDelivery) {
      evidence.push("stored event seedDelivery is malformed; delivery attribution omitted");
    }
    const promptDelivery = parseL2PromptDelivery(metadata.promptDelivery);
    if (Object.hasOwn(metadata, "promptDelivery") && !promptDelivery) {
      evidence.push("stored event promptDelivery is malformed; prompt size omitted");
    }
    if (metadataSuccess !== (outcome === "success")) {
      evidence.push(`stored event outcome/success mismatch: outcome=${outcome} success=${metadataSuccess}; counted as failure`);
    }
    return {
      cellId: String(metadata.cellId ?? `${event.runId}:${event.scenarioId}:${event.arm}:r${rep}`),
      taskId: event.scenarioId,
      family: task.family,
      stratum: task.stratum,
      arm: event.arm,
      rep,
      outcome,
      success,
      markerUsed: typeof metadata.markerUsed === "boolean" ? metadata.markerUsed : undefined,
      groundTruthReadObserved: typeof metadata.groundTruthReadObserved === "boolean"
        ? metadata.groundTruthReadObserved
        : null,
      ktokInjectedUncached: typeof metadata.ktokInjectedUncached === "number" ? metadata.ktokInjectedUncached : undefined,
      ktokInjectedCached: typeof metadata.ktokInjectedCached === "number" ? metadata.ktokInjectedCached : undefined,
      durationMs: typeof metadata.durationMs === "number" ? metadata.durationMs : 0,
      retried: metadata.retried === true,
      evidence,
      ...(seedDelivery ? { seedDelivery } : {}),
      ...(promptDelivery ? { promptDelivery } : {}),
      traceRefs: event.traceRefs
    };
  });
}

function parseArmTuningMetadata(value: unknown): L2ArmTuningOverrideMetadata | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.label !== "string" ||
    typeof record.sourcePath !== "string" ||
    typeof record.overrideHash !== "string" ||
    !record.values || typeof record.values !== "object" || Array.isArray(record.values)
  ) return undefined;
  return {
    label: record.label,
    sourcePath: record.sourcePath,
    overrideHash: record.overrideHash,
    values: record.values as Record<string, unknown>,
    ...(typeof record.effectiveTuningVersion === "string"
      ? { effectiveTuningVersion: record.effectiveTuningVersion }
      : {}),
    ...(parseTuningProvenance(record.tuningProvenance) ?? {})
  };
}

const TUNING_PROVENANCE_SOURCES = new Set(["override", "default-no-override", "default-after-error"]);
const TUNING_PROVENANCE_STATUSES = new Set(["VALID", "INVALID_EVIDENCE"]);
const TUNING_PROVENANCE_ERRORS = new Set(["ACTIVE_TUNING_READ_FAILED", "STORED_TUNING_OVERRIDE_INVALID"]);

/**
 * Re-read a stored arm stamp's tuning provenance, keeping only the bounded fields the writer emits.
 * Anything malformed is dropped rather than guessed, so a replayed report never claims provenance
 * the original run did not record.
 */
function parseTuningProvenance(value: unknown): { tuningProvenance: WorkspaceTuningProvenance } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.source !== "string" || !TUNING_PROVENANCE_SOURCES.has(record.source) ||
    typeof record.measurementStatus !== "string" || !TUNING_PROVENANCE_STATUSES.has(record.measurementStatus) ||
    typeof record.tuningVersion !== "string" ||
    typeof record.effectiveTuningHash !== "string"
  ) return undefined;
  return {
    tuningProvenance: {
      source: record.source as WorkspaceTuningProvenance["source"],
      measurementStatus: record.measurementStatus as WorkspaceTuningProvenance["measurementStatus"],
      tuningVersion: record.tuningVersion,
      effectiveTuningHash: record.effectiveTuningHash,
      ...(typeof record.requestedRevisionId === "string" ? { requestedRevisionId: record.requestedRevisionId } : {}),
      ...(typeof record.requestedRevision === "number" ? { requestedRevision: record.requestedRevision } : {}),
      ...(typeof record.requestedOverrideHash === "string" ? { requestedOverrideHash: record.requestedOverrideHash } : {}),
      ...(typeof record.error === "string" && TUNING_PROVENANCE_ERRORS.has(record.error)
        ? { error: record.error as NonNullable<WorkspaceTuningProvenance["error"]> }
        : {})
    }
  };
}

export function rebuildL2ArmTuningOverridesFromEvents(
  events: readonly BenchExperimentEventRecord[]
): Partial<Record<L2ArmId, L2ArmTuningOverrideMetadata>> {
  const result: Partial<Record<L2ArmId, L2ArmTuningOverrideMetadata>> = {};
  for (const event of events) {
    const metadata = parseArmTuningMetadata(event.metadata?.armTuningOverride);
    if (!metadata) continue;
    const prior = result[event.arm];
    if (prior && (prior.overrideHash !== metadata.overrideHash || prior.effectiveTuningVersion !== metadata.effectiveTuningVersion)) {
      throw new Error(`Stored L2 events contain mixed arm tuning metadata for ${event.arm}.`);
    }
    result[event.arm] = metadata;
  }
  return result;
}

/**
 * The invocation's scratch home, described when the run starts (HUBREV-P1 F8/D1): how many files
 * it holds and a digest over their sorted relative paths. Content is not hashed: the installed
 * harness files carry per-install provenance stamps, so two installs of one commit differ in bytes;
 * their content identity is the harness `bundleVersion`, pinned beside this.
 */
export function describeL2ScratchHome(homeDir: string, harness?: L2MeasuredSetup["home"]["harness"]): L2MeasuredSetup["home"] {
  const entries: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else entries.push(relative(homeDir, full));
    }
  };
  walk(homeDir);
  return {
    kind: "scratch",
    files: entries.length,
    digest: createHash("sha256").update(entries.sort().join("\n")).digest("hex"),
    ...(harness ? { harness: { surface: harness.surface, release: harness.release, bundleVersion: harness.bundleVersion } } : {})
  };
}

/** The configuration a lift run measures: surface, governing profile (rules digested), scratch home. */
export function buildL2MeasuredSetup(input: {
  surface: string;
  harnessProfile?: AgentHarnessProfile;
  homeDir: string;
  /** The harness installed into the home before the run (`installL2ScratchHarness`). */
  harness?: L2MeasuredSetup["home"]["harness"];
}): L2MeasuredSetup {
  const profile = input.harnessProfile;
  return {
    surface: input.surface,
    ...(profile
      ? {
          harnessProfile: {
            id: profile.id,
            scope: profile.projectId ? "project" as const : "global" as const,
            surface: profile.surface,
            events: [...profile.events],
            rulesDigest: sha256(profile.rules)
          }
        }
      : {}),
    home: describeL2ScratchHome(input.homeDir, input.harness)
  };
}

function isL2MeasuredSetup(value: unknown): value is L2MeasuredSetup {
  if (!isRecord(value) || typeof value.surface !== "string" || !isRecord(value.home)) return false;
  const home = value.home;
  if (home.kind !== "scratch" || !isCount(home.files) || typeof home.digest !== "string") return false;
  if (home.harness !== undefined) {
    const harness = home.harness;
    if (!isRecord(harness) || typeof harness.surface !== "string" || typeof harness.release !== "string" || typeof harness.bundleVersion !== "string") return false;
  }
  if (value.harnessProfile === undefined) return true;
  const profile = value.harnessProfile;
  return isRecord(profile) && typeof profile.id === "string" && (profile.scope === "global" || profile.scope === "project") &&
    typeof profile.surface === "string" && Array.isArray(profile.events) && typeof profile.rulesDigest === "string";
}

/**
 * The measured setup of a stored run: the one every event carries, "mixed" when events disagree
 * (or some carry none, or a malformed one), undefined for a run recorded before F8.
 */
export function measuredSetupFromL2ExperimentEvents(events: readonly BenchExperimentEventRecord[]): L2MeasuredSetup | "mixed" | undefined {
  const values = events.map((event) => event.metadata?.measuredSetup);
  if (values.every((value) => value === undefined)) return undefined;
  if (!values.every(isL2MeasuredSetup)) return "mixed";
  const distinct = new Set(values.map((value) => JSON.stringify(value)));
  return distinct.size === 1 ? values[0] as L2MeasuredSetup : "mixed";
}

export function codeVersionFromL2ExperimentEvents(events: readonly BenchExperimentEventRecord[]): string {
  const versions = new Set(events.map((event) => event.codeVersion.trim()).filter(Boolean));
  if (versions.size === 1) return [...versions][0]!;
  if (versions.size > 1) return "mixed";
  return "dev";
}
export function metricSnapshotInputsFromL2Contrast(
  report: L2RunReport,
  contrastName: L2ReportContrastName,
  adapter: string,
  completedAt: string
): MetricSnapshotInput[] {
  const contrast = l2ReportContrasts(report)
    .find(([name]) => name === contrastName)?.[1];
  if (!contrast) return [];
  const metricClass = isL2ReleaseEvidence(report)
    ? "release"
    : "diagnostic";
  const rows: MetricSnapshotInput[] = [];
  const familyContrasts = familyContrastsFromL2Report(report);
  const hasFamilyReportSection = Array.isArray(report.families);
  const treatmentTuning = contrast.arms[0] === "hub-off"
    ? "off"
    : report.tuningVersions[contrast.arms[0]] ?? "unknown";
  const baselineTuning = contrast.arms[1] === "hub-off"
    ? "off"
    : report.tuningVersions[contrast.arms[1]] ?? "unknown";
  const common: Pick<MetricSnapshotInput, "dims" | "window" | "codeVersion" | "tuningVersion" | "runRef" | "source" | "recordedAt"> = {
    dims: {
      adapter,
      battery: report.batteryVersion,
      batteryDigest: report.batteryDigest ?? "missing",
      contrast: contrastName,
      metricClass,
      // HUBREV-P1: only a hub-lift reading that met every term of the named protocol is
      // marked, so a certified series never mixes with the exploratory (unmarked) one.
      ...(contrastName === "hub-incumbent_vs_hub-off" && report.liftCertification?.status === "certifying"
        ? { liftCertification: report.liftCertification.protocol }
        : {})
    },
    window: "run",
    codeVersion: report.codeVersion,
    tuningVersion: `treatment=${treatmentTuning};baseline=${baselineTuning}`,
    runRef: report.runId,
    source: "bench",
    recordedAt: completedAt
  };
  rows.push({ ...common, metricKey: "bench.hublift_pp", value: contrast.deltaSuccessPp });
  if (contrast.tokenEvidence !== "missing") {
    // Partial token evidence stays visible but qualified via a dims marker; a
    // complete series keeps its unmarked identity. Wholly missing token terms
    // record nothing — a zero from absent evidence is a lie in the ledger.
    const tokenDims = contrast.tokenEvidence === "partial"
      ? { ...common.dims, tokenEvidence: "partial" }
      : common.dims;
    if (contrast.tokenEvidence === "complete" && typeof contrast.u === "number" && Number.isFinite(contrast.u)) {
      rows.push({ ...common, dims: tokenDims, metricKey: "bench.utility", value: contrast.u });
    }
    if (contrast.deltaKtokUncached !== null) {
      rows.push({ ...common, dims: tokenDims, metricKey: "bench.ktok_uncached", value: contrast.deltaKtokUncached });
    }
    if (contrast.deltaKtokCached !== null) {
      rows.push({ ...common, dims: tokenDims, metricKey: "bench.ktok_cached", value: contrast.deltaKtokCached });
    }
  }
  for (const family of hasFamilyReportSection ? familyContrasts[contrastName] ?? [] : []) {
    if (family.deltaSuccessPp === null) continue;
    rows.push({
      ...common,
      metricKey: "bench.hublift_pp",
      value: family.deltaSuccessPp,
      dims: {
        ...common.dims,
        family: family.family
      }
    });
  }
  return rows;
}

export function metricSnapshotInputsFromL2Report(
  report: L2RunReport,
  adapter: string,
  completedAt: string
): MetricSnapshotInput[] {
  return l2ReportContrasts(report).flatMap(([contrastName]) =>
    metricSnapshotInputsFromL2Contrast(report, contrastName, adapter, completedAt)
  );
}

function benchViolationCount(result: BenchScenarioResult): number {
  return result.scorerResults.reduce((count, scorer) => count + scorer.violations.length, 0);
}

export function summarizeBenchCounts(result: BenchCorpusResult): BenchRunPayload["counts"] {
  // Counted by verdict, not by `passed`: an expected shortfall reads `passed: false` (HUBREV-P2)
  // but is the pinned outcome, so it is neither a pass nor a failure of the run.
  const breachCount = result.knownGaps.breaches.length;
  return {
    scenarioCount: result.results.length,
    passedCount: result.verdictCounts.PASS,
    failedCount: result.verdictCounts.FAIL + (result.knownGaps.enforced ? breachCount : 0),
    knownGapCount: result.knownGapCount,
    expectedShortfallCount: result.knownGaps.expectedShortfallCount,
    knownGapBreachCount: breachCount,
    violationCount: result.results.reduce((count, scenario) => count + benchViolationCount(scenario), 0)
  };
}

/**
 * The scenario ids a bench-run receipt records, shared by the corpus and candidate paths so they
 * mean the same thing. `failedScenarioIds` is what failed the run: scored FAILs, plus known-gap
 * breaches when pins are enforced. A pinned shortfall is not a failure (`expectedShortfallIds`),
 * and a breach a candidate arm only reports is listed in `knownGapBreachIds`.
 */
export function summarizeBenchOutcomeIds(result: BenchCorpusResult): {
  failedScenarioIds: string[];
  expectedShortfallIds: string[];
  knownGapBreachIds: string[];
} {
  const knownGapBreachIds = result.knownGaps.breaches.map((breach) => breach.scenarioId);
  const enforcedBreaches = new Set(result.knownGaps.enforced ? knownGapBreachIds : []);
  return {
    failedScenarioIds: result.results
      .filter((scenario) => scenario.verdict === "FAIL" || enforcedBreaches.has(scenario.scenarioId))
      .map((scenario) => scenario.scenarioId),
    expectedShortfallIds: result.results
      .filter((scenario) => scenario.verdict === "EXPECTED_SHORTFALL")
      .map((scenario) => scenario.scenarioId),
    knownGapBreachIds
  };
}

export function summarizeBenchRows(result: BenchCorpusResult): BenchRunPayload["rows"] {
  return result.results.map((scenario) => ({
    id: scenario.scenarioId,
    decision: scenario.decision,
    composite: scenario.composite,
    passed: scenario.passed,
    knownGap: scenario.knownGap ?? null,
    verdict: scenario.verdict,
    violations: benchViolationCount(scenario)
  }));
}
