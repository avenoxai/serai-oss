import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

import type { CycleComparatorArtifact, L2RunReport } from "@serai/bench";
import {
  applyTuningOverrides,
  classifyTuningInterventions,
  sha256,
  type HubStore,
  type UUID
} from "@serai/core";
import { writeFileDurably } from "../durable-file.js";
import {
  assembleEvidenceBundle,
  EVIDENCE_BUNDLE_FILE,
  L2_CONFIRMATION_REPORT_FILE,
  type EvidenceBundle,
  type EvidenceBundleDependencies
} from "../bench/evidence-bundle.js";
import type { L2FrameReport } from "../bench/l2-frame-report.js";
import {
  defaultL2BatteryDir,
  loadBenchModule,
  loadL2BatteryWithManifestForCli,
  resolveBenchCodeVersion,
  writeFixedCycleComparatorArtifact
} from "../bench/run.js";
import { resolveL2ArmRuntimeTuning } from "../bench/l2-arm-tuning.js";
import { l2BenchActorId, l2BenchWorkspaceId } from "../bench/l2-seed.js";
import { assertBenchmarkWriteAccess, handleBenchCandidateCommand } from "./bench-candidate.js";
import { handleBenchCommand, type BenchCommandInput } from "./bench.js";
import { defaultRepoRoot } from "../onboard.js";

export const BENCH_CYCLE_LOCK_FILE = ".cycle.lock";
export const BENCH_CYCLE_LEDGER_FILE = "cycle-ledger.json";
export const BENCH_CYCLE_MANIFEST_FILE = "manifest.json";

export const BENCH_CYCLE_PHASES = [
  "select",
  "stage",
  "l0",
  "l1",
  "frame",
  "l2-candidate",
  "l2-incumbent",
  "report",
  "bundle",
  "ledger"
] as const;

export type BenchCyclePhase = typeof BENCH_CYCLE_PHASES[number];
type ExecutableBenchCyclePhase = Exclude<BenchCyclePhase, "ledger">;
export type BenchCycleOutcome = "rejected" | "proposed" | "blocked" | "exhausted";
export type ApprovalState = "pending" | "approved" | "denied" | "expired";

interface CandidateManifest {
  schemaVersion: 1;
  id: string;
  class: string;
  values: Record<string, unknown>;
  bounds: Record<string, unknown>;
  acceptanceFamilies: string[];
  queuePosition: number;
  notes: string;
}

interface PhaseArtifactRef {
  path: string;
  sha256: string;
}

interface PhaseRecord {
  status: "completed";
  result: unknown;
  resultHash: string;
  artifact?: PhaseArtifactRef;
  additionalArtifacts?: Partial<Record<"l2V1Confirmation", PhaseArtifactRef>>;
}

export interface BenchCycleLedger {
  schemaVersion: 1;
  cycleId: string;
  status: "running" | "parked" | "closed";
  candidate?: {
    id: string;
    manifestHash?: string;
    codeVersion?: string;
    revisionId?: string;
  };
  phases: Partial<Record<ExecutableBenchCyclePhase, PhaseRecord>>;
  caps: BenchCycleCaps;
  usage: {
    cellStarts: number;
    totalTokens: number;
    wallClockMs: number;
  };
  evidence: {
    incomplete: boolean;
    reasons: string[];
  };
  approval?: {
    approvalId: string;
    revisionId?: string;
    workspaceId?: string;
    state: ApprovalState;
    resumed: boolean;
  };
  outcome?: BenchCycleOutcome;
  terminalPhase?: ExecutableBenchCyclePhase;
  nextCycleNotes: string;
  updatedAt: string;
}

export interface BenchCycleCaps {
  maxCellStarts: number;
  wallClockMs: number;
  maxTotalTokens: number;
}

export interface BenchCycleCliInvocation {
  command: "bench-stage-candidate";
  args: string[];
}

export interface BenchCycleBudget {
  tryStartCell(): boolean;
  recordTokens(tokens: number): void;
  snapshot(): BenchCycleLedger["usage"];
  exhaustionReason(): string | undefined;
}

export interface BenchCyclePhaseContext {
  cycleId: string;
  cycleDir: string;
  manifestPath: string;
  manifest: CandidateManifest;
  manifestHash: string;
  codeVersion: string;
  candidateRevisionId?: string;
  store: HubStore;
}

export interface BenchCycleArtifactResult {
  artifactPath: string;
  confirmationArtifactPath?: string;
  result?: unknown;
}

export interface BenchCycleDependencies {
  invokeCli(invocation: BenchCycleCliInvocation): Promise<unknown>;
  runL0(context: BenchCyclePhaseContext): Promise<BenchCycleArtifactResult>;
  runL1(context: BenchCyclePhaseContext): Promise<BenchCycleArtifactResult>;
  runFramePreflight(context: BenchCyclePhaseContext): Promise<BenchCycleArtifactResult>;
  runL2Arm(
    context: BenchCyclePhaseContext & { arm: "hub-candidate" | "hub-incumbent"; budget: BenchCycleBudget }
  ): Promise<unknown>;
  buildL2Report(context: BenchCyclePhaseContext & { budget: BenchCycleBudget }): Promise<BenchCycleArtifactResult>;
  /** Test seam for the incumbent proposer only; the artifact gate itself is never replaceable. */
  proposePromotion?: EvidenceBundleDependencies["proposePromotion"];
  getApprovalState?(approvalId: string): Promise<ApprovalState>;
  resumeApproval?(input: {
    state: Exclude<ApprovalState, "pending">;
    approvalId: string;
    revisionId?: string;
    workspaceId?: string;
    context: BenchCyclePhaseContext;
  }): Promise<void>;
  nowMs?(): number;
  isProcessAlive?(pid: number): boolean;
  onLockReclaim?(path: string): void;
  onPhaseStart?(phase: BenchCyclePhase): void;
}

export interface RunBenchCycleInput {
  cycleId: string;
  cyclesRoot: string;
  candidateDir: string;
  codeVersion: string;
  caps: BenchCycleCaps;
  store: HubStore;
  nextCycleNotes?: string;
  dependencies: BenchCycleDependencies;
}

export interface BenchCycleRunResult {
  cycleId: string;
  status: BenchCycleLedger["status"] | "locked";
  outcome?: BenchCycleOutcome;
  exitCode: 0 | 5;
  holderCycleId?: string;
  ledgerPath: string;
  ledger?: BenchCycleLedger;
}

export interface BenchCycleCommandInput {
  command: "bench-cycle:run" | "bench-cycle-run";
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  dependencies: BenchCycleDependencies;
  repoRoot?: string;
}

export interface BenchCycleProductionRuntime {
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  argv: readonly string[];
  flushRuntimeStore(): Promise<void>;
  requireActorForCommand: BenchCommandInput["requireActorForCommand"];
  l2Defaults: BenchCommandInput["l2Defaults"];
  repoRoot?: string;
}

class CycleLockError extends Error {
  constructor(readonly holderCycleId: string) {
    super(`bench cycle is already locked by ${holderCycleId}`);
  }
}

interface CycleLockPayload {
  cycleId: string;
  pid: number;
  acquiredAt: string;
  lockId: string;
}

const LOCK_RECLAIM_WAIT = new Int32Array(new SharedArrayBuffer(4));
const LOCK_RECLAIM_ELECTION_MS = 20;
const LOCK_RECLAIM_CLAIM_TTL_MS = 5_000;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function finiteNonNegativeInteger(value: unknown, label: string): number {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || !Number.isInteger(number)) {
    throw new Error(`${label} must be a non-negative integer.`);
  }
  return number;
}

function sha256Bytes(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function stableNow(nowMs: () => number): string {
  return new Date(nowMs()).toISOString();
}

/**
 * Publish one cycle artifact: the ledger, a staged manifest, a phase result. The ledger is what
 * lets an interrupted cycle resume without repeating a completed phase, and every artifact is
 * hash-bound into it, so each one is flushed before it replaces the previous file. A reader sees
 * the old artifact or the whole new one, never a file cut short.
 */
function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path) && readFileSync(path, "utf8") === content) return;
  writeFileDurably(path, content, { mode: 0o644 });
}

function atomicWriteJson(path: string, value: unknown): void {
  atomicWrite(path, `${JSON.stringify(value, null, 2)}\n`);
}

function relativeCyclePath(cycleDir: string, path: string): string {
  const local = relative(resolve(cycleDir), resolve(path));
  if (!local || local === ".." || local.startsWith(`..${sep}`)) {
    throw new Error(`Cycle artifact must be inside ${cycleDir}: ${path}`);
  }
  return local.split(sep).join("/");
}

function artifactRef(cycleDir: string, path: string): PhaseArtifactRef {
  if (!existsSync(path)) throw new Error(`Cycle phase did not write its artifact: ${path}`);
  return {
    path: relativeCyclePath(cycleDir, path),
    sha256: sha256Bytes(readFileSync(path))
  };
}

function artifactVerdict(path: string): string | undefined {
  try {
    const payload = asRecord(JSON.parse(readFileSync(path, "utf8")) as unknown);
    return nonEmptyString(payload?.verdict) ?? nonEmptyString(asRecord(payload?.report)?.verdict);
  } catch {
    return undefined;
  }
}

function validPhaseRecord(cycleDir: string, record: PhaseRecord | undefined): boolean {
  if (!record || record.status !== "completed" || sha256(record.result) !== record.resultHash) return false;
  const artifacts = [
    ...(record.artifact ? [record.artifact] : []),
    ...Object.values(record.additionalArtifacts ?? {})
  ];
  return artifacts.every((artifact) => {
    const path = resolve(cycleDir, artifact.path);
    return existsSync(path) && sha256Bytes(readFileSync(path)) === artifact.sha256;
  });
}

function parseManifest(path: string): CandidateManifest {
  const payload = asRecord(JSON.parse(readFileSync(path, "utf8")) as unknown);
  if (!payload) throw new Error(`Candidate manifest ${path} must be a JSON object.`);
  const id = nonEmptyString(payload.id);
  const className = nonEmptyString(payload.class);
  const values = asRecord(payload.values);
  const bounds = asRecord(payload.bounds);
  const notes = nonEmptyString(payload.notes);
  const acceptanceFamilies = Array.isArray(payload.acceptanceFamilies)
    ? payload.acceptanceFamilies.map(nonEmptyString).filter((value): value is string => Boolean(value))
    : [];
  const queuePosition = Number(payload.queuePosition);
  if (payload.schemaVersion !== 1 || !id || !className || !values || !bounds || !notes || acceptanceFamilies.length === 0 || !Number.isInteger(queuePosition)) {
    throw new Error(`Candidate manifest ${path} does not satisfy the shared v1 selection shape.`);
  }
  return {
    schemaVersion: 1,
    id,
    class: className,
    values,
    bounds,
    acceptanceFamilies,
    queuePosition,
    notes
  };
}

function readLedger(path: string): BenchCycleLedger | undefined {
  if (!existsSync(path)) return undefined;
  const parsed = JSON.parse(readFileSync(path, "utf8")) as BenchCycleLedger | null;
  if (parsed?.schemaVersion !== 1) throw new Error(`Unsupported cycle ledger schema at ${path}.`);
  return parsed as BenchCycleLedger;
}

function writeLedger(path: string, ledger: BenchCycleLedger, nowMs: () => number): void {
  ledger.updatedAt = stableNow(nowMs);
  atomicWriteJson(path, ledger);
}

function completedCandidateIds(cyclesRoot: string): Set<string> {
  const ids = new Set<string>();
  if (!existsSync(cyclesRoot)) return ids;
  for (const entry of readdirSync(cyclesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      const ledger = readLedger(join(cyclesRoot, entry.name, BENCH_CYCLE_LEDGER_FILE));
      if (ledger?.status === "closed" && ledger.candidate?.id) ids.add(ledger.candidate.id);
    } catch {
      // A malformed sibling ledger cannot make this runner guess that its candidate completed.
    }
  }
  return ids;
}

function findForeignPendingCycle(cyclesRoot: string, cycleId: string): BenchCycleLedger | undefined {
  if (!existsSync(cyclesRoot)) return undefined;
  for (const entry of readdirSync(cyclesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === cycleId) continue;
    try {
      const ledger = readLedger(join(cyclesRoot, entry.name, BENCH_CYCLE_LEDGER_FILE));
      if (ledger?.status === "parked" && ledger.approval?.state === "pending") return ledger;
    } catch {
      // Corrupt sibling state is surfaced by its own cycle; it is not silently treated as pending.
    }
  }
  return undefined;
}

function selectCandidate(candidateDir: string, cyclesRoot: string): { manifest: CandidateManifest; sourcePath: string } {
  if (!existsSync(candidateDir)) throw new Error(`Candidate directory not found: ${candidateDir}`);
  const completed = completedCandidateIds(cyclesRoot);
  const candidates = readdirSync(candidateDir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => {
      const sourcePath = join(candidateDir, name);
      return { manifest: parseManifest(sourcePath), sourcePath };
    })
    .filter(({ manifest }) => !completed.has(manifest.id))
    .sort((left, right) => left.manifest.queuePosition - right.manifest.queuePosition || left.manifest.id.localeCompare(right.manifest.id));
  if (!candidates[0]) throw new Error("No uncompleted candidate manifest remains in the static queue.");
  return candidates[0];
}

function readLock(path: string): CycleLockPayload | undefined {
  try {
    const payload = asRecord(JSON.parse(readFileSync(path, "utf8")) as unknown);
    const cycleId = nonEmptyString(payload?.cycleId);
    const acquiredAt = nonEmptyString(payload?.acquiredAt);
    const lockId = nonEmptyString(payload?.lockId);
    const pid = Number(payload?.pid);
    if (!cycleId || !acquiredAt || !lockId || !Number.isSafeInteger(pid) || pid <= 0) return undefined;
    return { cycleId, acquiredAt, lockId, pid };
  } catch {
    return undefined;
  }
}

function lockHolder(path: string): string {
  return readLock(path)?.cycleId ?? "unknown-cycle";
}

function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function lockOwnerIsLive(owner: CycleLockPayload, isProcessAlive: (pid: number) => boolean): boolean {
  return owner.pid === process.pid || isProcessAlive(owner.pid);
}

function publishLock(path: string, payload: CycleLockPayload): void {
  const candidate = `${path}.${payload.lockId}.candidate`;
  try {
    writeFileSync(candidate, `${JSON.stringify(payload)}\n`, { encoding: "utf8", flag: "wx", mode: 0o644 });
    // Hard-link publication is atomic: the canonical lock is either absent or
    // already contains the complete owner payload, never a partial write.
    linkSync(candidate, path);
  } finally {
    if (existsSync(candidate)) unlinkSync(candidate);
  }
}

function publishReclaimClaim(directory: string, payload: CycleLockPayload): string {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const candidate = join(directory, `${payload.lockId}.candidate`);
  const claim = join(directory, `${payload.lockId}.json`);
  try {
    writeFileSync(candidate, `${JSON.stringify(payload)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
    renameSync(candidate, claim);
    return claim;
  } finally {
    if (existsSync(candidate)) unlinkSync(candidate);
  }
}

function reclaimLockByElection(
  path: string,
  payload: CycleLockPayload,
  nowMs: () => number,
  isProcessAlive: (pid: number) => boolean,
  onLockReclaim?: (path: string) => void
): void {
  const claimDirectory = `${path}.reclaim`;
  const ownClaimPath = publishReclaimClaim(claimDirectory, payload);
  try {
    onLockReclaim?.(path);
    // Give contenders that observed the same stale owner one bounded window to
    // publish. Late contenders will observe the winner's canonical live lock.
    Atomics.wait(LOCK_RECLAIM_WAIT, 0, 0, LOCK_RECLAIM_ELECTION_MS);
    const claims = readdirSync(claimDirectory)
      .filter((name) => name.endsWith(".json"))
      .flatMap((name) => {
        const claimPath = join(claimDirectory, name);
        const claim = readLock(claimPath);
        const claimAgeMs = claim ? nowMs() - Date.parse(claim.acquiredAt) : Number.POSITIVE_INFINITY;
        const eligible = claim !== undefined && (claim.lockId === payload.lockId || (
          lockOwnerIsLive(claim, isProcessAlive) &&
          Number.isFinite(claimAgeMs) &&
          claimAgeMs >= 0 &&
          claimAgeMs <= LOCK_RECLAIM_CLAIM_TTL_MS
        ));
        if (!eligible) {
          try {
            unlinkSync(claimPath);
          } catch {
            // Unique immutable claim names make a lost cleanup race harmless.
          }
          return [];
        }
        return [claim];
      })
      .sort((left, right) => left.acquiredAt.localeCompare(right.acquiredAt) || left.lockId.localeCompare(right.lockId));
    if (claims[0]?.lockId !== payload.lockId) {
      throw new CycleLockError(claims[0]?.cycleId ?? lockHolder(path));
    }

    const current = readLock(path);
    if (current && lockOwnerIsLive(current, isProcessAlive)) throw new CycleLockError(current.cycleId);
    try {
      unlinkSync(path);
    } catch (unlinkError) {
      if ((unlinkError as NodeJS.ErrnoException).code !== "ENOENT") throw unlinkError;
    }
    try {
      publishLock(path, payload);
    } catch (publishError) {
      if ((publishError as NodeJS.ErrnoException).code === "EEXIST") {
        throw new CycleLockError(lockHolder(path));
      }
      throw publishError;
    }
  } finally {
    try {
      unlinkSync(ownClaimPath);
    } catch {
      // The claim may have been cleaned only if this process lost ownership.
    }
  }
}

function acquireLock(
  path: string,
  cycleId: string,
  nowMs: () => number,
  isProcessAlive: (pid: number) => boolean,
  onLockReclaim?: (path: string) => void
): () => void {
  mkdirSync(dirname(path), { recursive: true });
  const payload: CycleLockPayload = {
    cycleId,
    pid: process.pid,
    acquiredAt: stableNow(nowMs),
    lockId: randomUUID()
  };
  try {
    publishLock(path, payload);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = readLock(path);
    if (existing && lockOwnerIsLive(existing, isProcessAlive)) throw new CycleLockError(existing.cycleId);
    reclaimLockByElection(path, payload, nowMs, isProcessAlive, onLockReclaim);
  }
  return () => {
    if (readLock(path)?.lockId === payload.lockId) unlinkSync(path);
  };
}

function createBudget(
  ledger: BenchCycleLedger,
  activeWallClockMs: () => number,
  checkpoint: () => void
): BenchCycleBudget {
  let deniedReason: string | undefined;
  const overLimit = (): string | undefined => {
    if (ledger.usage.totalTokens > ledger.caps.maxTotalTokens) {
      return `maxTotalTokens exceeded (${ledger.usage.totalTokens}/${ledger.caps.maxTotalTokens})`;
    }
    if (activeWallClockMs() > ledger.caps.wallClockMs) {
      return `wall-clock ceiling exceeded (${activeWallClockMs()}/${ledger.caps.wallClockMs}ms)`;
    }
    return deniedReason;
  };
  return {
    tryStartCell() {
      if (ledger.usage.cellStarts >= ledger.caps.maxCellStarts) {
        deniedReason = `maxCellStarts exhausted (${ledger.usage.cellStarts}/${ledger.caps.maxCellStarts})`;
        return false;
      }
      if (ledger.usage.totalTokens >= ledger.caps.maxTotalTokens) {
        deniedReason = `maxTotalTokens exhausted (${ledger.usage.totalTokens}/${ledger.caps.maxTotalTokens})`;
        return false;
      }
      if (activeWallClockMs() >= ledger.caps.wallClockMs) {
        deniedReason = `wall-clock ceiling exhausted (${activeWallClockMs()}/${ledger.caps.wallClockMs}ms)`;
        return false;
      }
      ledger.usage.cellStarts += 1;
      checkpoint();
      return true;
    },
    recordTokens(tokens) {
      const normalized = finiteNonNegativeInteger(tokens, "cell token usage");
      ledger.usage.totalTokens += normalized;
      checkpoint();
    },
    snapshot() {
      return { ...ledger.usage, wallClockMs: activeWallClockMs() };
    },
    exhaustionReason: overLimit
  };
}

function stageIdentity(result: unknown, fallbackCodeVersion: string): {
  manifestHash: string;
  codeVersion: string;
  revisionId?: string;
} {
  const payload = asRecord(result);
  const candidate = asRecord(payload?.candidate) ?? asRecord(payload?.override);
  const manifestHash = nonEmptyString(payload?.manifestHash) ?? nonEmptyString(candidate?.manifestHash);
  if (!manifestHash) throw new Error("bench-stage-candidate returned no manifestHash.");
  return {
    manifestHash,
    codeVersion: nonEmptyString(payload?.codeVersion) ?? fallbackCodeVersion,
    ...(nonEmptyString(payload?.revisionId) ?? nonEmptyString(candidate?.id)
      ? { revisionId: nonEmptyString(payload?.revisionId) ?? nonEmptyString(candidate?.id) }
      : {})
  };
}

function terminalRecordsValid(cycleDir: string, ledger: BenchCycleLedger): boolean {
  if (!ledger.terminalPhase) return false;
  const terminalIndex = BENCH_CYCLE_PHASES.indexOf(ledger.terminalPhase);
  return BENCH_CYCLE_PHASES.slice(0, terminalIndex + 1)
    .filter((phase): phase is ExecutableBenchCyclePhase => phase !== "ledger")
    .every((phase) => validPhaseRecord(cycleDir, ledger.phases[phase]));
}

function invalidateFrom(ledger: BenchCycleLedger, phase: ExecutableBenchCyclePhase): void {
  const index = BENCH_CYCLE_PHASES.indexOf(phase);
  for (const later of BENCH_CYCLE_PHASES.slice(index)) {
    if (later !== "ledger") delete ledger.phases[later];
  }
  ledger.status = "running";
  delete ledger.outcome;
  delete ledger.terminalPhase;
  delete ledger.approval;
  ledger.evidence = { incomplete: false, reasons: [] };
}

function phaseResult(record: PhaseRecord): Record<string, unknown> {
  return asRecord(record.result) ?? {};
}

function approvalFromBundle(bundle: EvidenceBundle): BenchCycleLedger["approval"] | undefined {
  if (bundle.proposal.status !== "pending-approval" || !bundle.proposal.approvalId) return undefined;
  return {
    approvalId: bundle.proposal.approvalId,
    ...(bundle.proposal.revisionId ? { revisionId: bundle.proposal.revisionId } : {}),
    ...(bundle.proposal.workspaceId ? { workspaceId: bundle.proposal.workspaceId } : {}),
    state: "pending",
    resumed: false
  };
}

export async function runBenchCycle(input: RunBenchCycleInput): Promise<BenchCycleRunResult> {
  const nowMs = input.dependencies.nowMs ?? Date.now;
  const isProcessAlive = input.dependencies.isProcessAlive ?? defaultIsProcessAlive;
  const invocationStartedAt = nowMs();
  const cyclesRoot = resolve(input.cyclesRoot);
  const cycleDir = resolve(cyclesRoot, input.cycleId);
  if (dirname(cycleDir) !== cyclesRoot || basename(cycleDir) !== input.cycleId) {
    throw new Error(`cycleId must be one safe path segment: ${input.cycleId}`);
  }
  const ledgerPath = join(cycleDir, BENCH_CYCLE_LEDGER_FILE);
  const globalLockPath = join(cyclesRoot, BENCH_CYCLE_LOCK_FILE);
  const cycleLockPath = join(cycleDir, BENCH_CYCLE_LOCK_FILE);
  const lockedResult = (holderCycleId: string, outcome?: "blocked"): BenchCycleRunResult => ({
    cycleId: input.cycleId,
    status: "locked",
    ...(outcome ? { outcome } : {}),
    exitCode: 5,
    holderCycleId,
    ledgerPath
  });

  let releaseGlobalLock: (() => void) | undefined;
  try {
    releaseGlobalLock = acquireLock(
      globalLockPath,
      input.cycleId,
      nowMs,
      isProcessAlive,
      input.dependencies.onLockReclaim
    );
  } catch (error) {
    if (error instanceof CycleLockError) return lockedResult(error.holderCycleId);
    throw error;
  }

  const foreignPending = findForeignPendingCycle(cyclesRoot, input.cycleId);
  if (foreignPending) {
    releaseGlobalLock();
    return lockedResult(foreignPending.cycleId, "blocked");
  }

  let releaseCycleLock: (() => void) | undefined;
  try {
    releaseCycleLock = acquireLock(
      cycleLockPath,
      input.cycleId,
      nowMs,
      isProcessAlive,
      input.dependencies.onLockReclaim
    );
  } catch (error) {
    releaseGlobalLock();
    if (error instanceof CycleLockError) return lockedResult(error.holderCycleId);
    throw error;
  }

  let ledger: BenchCycleLedger;
  try {
    ledger = readLedger(ledgerPath) ?? {
      schemaVersion: 1,
      cycleId: input.cycleId,
      status: "running",
      phases: {},
      caps: { ...input.caps },
      usage: { cellStarts: 0, totalTokens: 0, wallClockMs: 0 },
      evidence: { incomplete: false, reasons: [] },
      nextCycleNotes: input.nextCycleNotes ?? "",
      updatedAt: stableNow(nowMs)
    } satisfies BenchCycleLedger;
  } catch (error) {
    releaseCycleLock();
    releaseGlobalLock();
    throw error;
  }

  let accountedAt = invocationStartedAt;
  const accountWallClock = (): void => {
    const current = nowMs();
    ledger.usage.wallClockMs += Math.max(0, current - accountedAt);
    accountedAt = current;
  };
  const checkpointLedger = (): void => {
    accountWallClock();
    writeLedger(ledgerPath, ledger, nowMs);
  };
  const finishInvocation = (): void => {
    accountWallClock();
    writeLedger(ledgerPath, ledger, nowMs);
  };

  try {
    if (ledger.cycleId !== input.cycleId) throw new Error(`Cycle ledger ${ledgerPath} belongs to ${ledger.cycleId}.`);
    if (ledger.status !== "running" && terminalRecordsValid(cycleDir, ledger)) {
      if (ledger.status === "parked" && ledger.approval) {
        const state = input.dependencies.getApprovalState
          ? await input.dependencies.getApprovalState(ledger.approval.approvalId)
          : ledger.approval.state;
        if (state === "pending") {
          finishInvocation();
          return { cycleId: input.cycleId, status: "parked", outcome: ledger.outcome, exitCode: 0, ledgerPath, ledger };
        }
        if (!ledger.approval.resumed && input.dependencies.resumeApproval) {
          const select = phaseResult(ledger.phases.select!);
          const stage = phaseResult(ledger.phases.stage!);
          const context: BenchCyclePhaseContext = {
            cycleId: input.cycleId,
            cycleDir,
            manifestPath: join(cycleDir, BENCH_CYCLE_MANIFEST_FILE),
            manifest: select.manifest as unknown as CandidateManifest,
            manifestHash: String(stage.manifestHash),
            codeVersion: String(stage.codeVersion),
            candidateRevisionId: nonEmptyString(stage.revisionId),
            store: input.store
          };
          await input.dependencies.resumeApproval({
            state,
            approvalId: ledger.approval.approvalId,
            revisionId: ledger.approval.revisionId,
            workspaceId: ledger.approval.workspaceId,
            context
          });
        }
        ledger.approval.state = state;
        ledger.approval.resumed = true;
        ledger.status = "closed";
        ledger.outcome = state === "approved" ? "proposed" : "rejected";
        ledger.nextCycleNotes = state === "approved"
          ? "Approval resolved approved; activation resumption completed idempotently."
          : `Approval resolved ${state}; candidate closed without activation.`;
        input.dependencies.onPhaseStart?.("ledger");
        finishInvocation();
        return { cycleId: input.cycleId, status: "closed", outcome: ledger.outcome, exitCode: 0, ledgerPath, ledger };
      }
      finishInvocation();
      return { cycleId: input.cycleId, status: ledger.status, outcome: ledger.outcome, exitCode: 0, ledgerPath, ledger };
    }
    if (ledger.status !== "running") invalidateFrom(ledger, ledger.terminalPhase ?? "select");

    const ensurePhase = async (
      phase: ExecutableBenchCyclePhase,
      execute: () => Promise<{
        result: unknown;
        artifactPath?: string;
        additionalArtifactPaths?: Partial<Record<"l2V1Confirmation", string>>;
      }>
    ): Promise<PhaseRecord> => {
      const existing = ledger.phases[phase];
      if (validPhaseRecord(cycleDir, existing)) return existing!;
      invalidateFrom(ledger, phase);
      input.dependencies.onPhaseStart?.(phase);
      const output = await execute();
      const record: PhaseRecord = {
        status: "completed",
        result: output.result,
        resultHash: sha256(output.result),
        ...(output.artifactPath ? { artifact: artifactRef(cycleDir, output.artifactPath) } : {}),
        ...(output.additionalArtifactPaths ? {
          additionalArtifacts: Object.fromEntries(Object.entries(output.additionalArtifactPaths).map(([key, path]) => [
            key,
            artifactRef(cycleDir, path)
          ]))
        } : {})
      };
      ledger.phases[phase] = record;
      writeLedger(ledgerPath, ledger, nowMs);
      return record;
    };

    const select = await ensurePhase("select", async () => {
      const selected = selectCandidate(input.candidateDir, input.cyclesRoot);
      const manifestPath = join(cycleDir, BENCH_CYCLE_MANIFEST_FILE);
      atomicWrite(manifestPath, readFileSync(selected.sourcePath, "utf8"));
      ledger.candidate = { id: selected.manifest.id };
      return {
        result: { manifest: selected.manifest, source: basename(selected.sourcePath) },
        artifactPath: manifestPath
      };
    });
    const manifest = phaseResult(select).manifest as unknown as CandidateManifest;
    const manifestPath = join(cycleDir, BENCH_CYCLE_MANIFEST_FILE);

    const stage = await ensurePhase("stage", async () => {
      const result = await input.dependencies.invokeCli({
        command: "bench-stage-candidate",
        args: ["--cycleId", input.cycleId, "--manifest", manifestPath, "--json"]
      });
      return { result: stageIdentity(result, input.codeVersion) };
    });
    const identity = phaseResult(stage);
    ledger.candidate = {
      id: manifest.id,
      manifestHash: String(identity.manifestHash),
      codeVersion: String(identity.codeVersion),
      ...(nonEmptyString(identity.revisionId) ? { revisionId: String(identity.revisionId) } : {})
    };
    const context: BenchCyclePhaseContext = {
      cycleId: input.cycleId,
      cycleDir,
      manifestPath,
      manifest,
      manifestHash: String(identity.manifestHash),
      codeVersion: String(identity.codeVersion),
      candidateRevisionId: nonEmptyString(identity.revisionId),
      store: input.store
    };

    const close = (outcome: BenchCycleOutcome, terminalPhase: ExecutableBenchCyclePhase, notes: string, incomplete = false): BenchCycleRunResult => {
      ledger.status = "closed";
      ledger.outcome = outcome;
      ledger.terminalPhase = terminalPhase;
      ledger.nextCycleNotes = notes;
      ledger.evidence.incomplete = incomplete;
      if (incomplete && !ledger.evidence.reasons.includes(notes)) ledger.evidence.reasons.push(notes);
      input.dependencies.onPhaseStart?.("ledger");
      finishInvocation();
      return { cycleId: input.cycleId, status: "closed", outcome, exitCode: 0, ledgerPath, ledger };
    };

    for (const [phase, executor] of [
      ["l0", input.dependencies.runL0],
      ["l1", input.dependencies.runL1],
      ["frame", input.dependencies.runFramePreflight]
    ] as const) {
      const record = await ensurePhase(phase, async () => {
        const result = await executor(context);
        return { result: result.result ?? { artifactPath: basename(result.artifactPath) }, artifactPath: result.artifactPath };
      });
      const verdict = record.artifact ? artifactVerdict(resolve(cycleDir, record.artifact.path)) : undefined;
      if (verdict !== "pass") {
        const outcome = verdict === "fail" ? "rejected" : "blocked";
        return close(outcome, phase, `${phase} gate closed with verdict ${verdict ?? "missing"}.`, verdict !== "fail");
      }
    }

    const budget = createBudget(
      ledger,
      () => ledger.usage.wallClockMs + Math.max(0, nowMs() - accountedAt),
      checkpointLedger
    );
    for (const [phase, arm] of [
      ["l2-candidate", "hub-candidate"],
      ["l2-incumbent", "hub-incumbent"]
    ] as const) {
      await ensurePhase(phase, async () => ({
        result: await input.dependencies.runL2Arm({ ...context, arm, budget })
      }));
      const exhaustion = budget.exhaustionReason();
      if (exhaustion) return close("exhausted", phase, exhaustion, true);
    }

    const report = await ensurePhase("report", async () => {
      const result = await input.dependencies.buildL2Report({ ...context, budget });
      return {
        result: result.result ?? { artifactPath: basename(result.artifactPath) },
        artifactPath: result.artifactPath,
        ...(result.confirmationArtifactPath ? {
          additionalArtifactPaths: { l2V1Confirmation: result.confirmationArtifactPath }
        } : {})
      };
    });
    const reportVerdict = report.artifact ? artifactVerdict(resolve(cycleDir, report.artifact.path)) : undefined;
    if (reportVerdict !== "pass") {
      return close(reportVerdict === "fail" ? "rejected" : "blocked", "report", `v10 report closed with verdict ${reportVerdict ?? "missing"}.`, reportVerdict !== "fail");
    }

    const bundleRecord = await ensurePhase("bundle", async () => {
      const confirmation = ledger.phases.report?.additionalArtifacts?.l2V1Confirmation;
      const bundle = await assembleEvidenceBundle({
        cycleDir,
        cycleId: input.cycleId,
        expectedManifestHash: context.manifestHash,
        expectedCodeVersion: context.codeVersion,
        store: input.store,
        expectedArtifactSha256: {
          l0Comparator: ledger.phases.l0!.artifact!.sha256,
          l1Comparator: ledger.phases.l1!.artifact!.sha256,
          framePreflight: ledger.phases.frame!.artifact!.sha256,
          l2V10Report: ledger.phases.report!.artifact!.sha256,
          ...(confirmation ? { l2V1Confirmation: confirmation.sha256 } : {})
        },
        ...(confirmation ? { confirmationReportPath: confirmation.path } : {})
      }, input.dependencies.proposePromotion
        ? { proposePromotion: input.dependencies.proposePromotion }
        : {});
      return { result: bundle, artifactPath: join(cycleDir, EVIDENCE_BUNDLE_FILE) };
    });
    const bundle = bundleRecord.result as EvidenceBundle;
    if (bundle.status !== "verified") {
      return close("blocked", "bundle", `Evidence bundle blocked: ${bundle.reasons.join("; ") || "unknown reason"}.`, true);
    }
    ledger.approval = approvalFromBundle(bundle);
    if (ledger.approval) {
      ledger.status = "parked";
      ledger.outcome = "proposed";
      ledger.terminalPhase = "bundle";
      ledger.nextCycleNotes = `Pending incumbent approval ${ledger.approval.approvalId}; no new cycle may start.`;
      input.dependencies.onPhaseStart?.("ledger");
      finishInvocation();
      return { cycleId: input.cycleId, status: "parked", outcome: "proposed", exitCode: 0, ledgerPath, ledger };
    }
    return close("blocked", "bundle", "Verified bundle did not produce one pending incumbent approval.", true);
  } catch (error) {
    ledger.status = "running";
    ledger.evidence.incomplete = true;
    ledger.evidence.reasons.push(`interrupted: ${error instanceof Error ? error.message : String(error)}`);
    finishInvocation();
    throw error;
  } finally {
    releaseCycleLock();
    releaseGlobalLock();
  }
}

function cycleComparatorFrom(value: unknown, source: string): CycleComparatorArtifact {
  const comparator = asRecord(value);
  if (
    !comparator ||
    typeof comparator.incumbent !== "number" ||
    typeof comparator.candidate !== "number" ||
    (comparator.delta !== null && typeof comparator.delta !== "number") ||
    typeof comparator.insufficientData !== "boolean" ||
    (comparator.verdict !== "pass" && comparator.verdict !== "fail" && comparator.verdict !== "insufficient-data")
  ) {
    throw new Error(`${source} returned no valid cycle comparator.`);
  }
  return comparator as unknown as CycleComparatorArtifact;
}

function frameReportFrom(value: unknown, arm: string): L2FrameReport {
  const report = asRecord(value);
  if (report?.kind !== "bench-l2-frame-report" || report.arm !== arm || !Array.isArray(report.tasks)) {
    throw new Error(`bench-l2 frame-report returned malformed ${arm} output.`);
  }
  return report as unknown as L2FrameReport;
}

function l2ReportFrom(value: unknown, source: string): L2RunReport {
  const payload = asRecord(value);
  const report = asRecord(payload?.report);
  if (!report || typeof report.runId !== "string" || !Array.isArray(report.arms) || !Array.isArray(report.cells)) {
    throw new Error(`${source} returned no valid L2 report.`);
  }
  return report as unknown as L2RunReport;
}

function framePreflightReasons(
  context: BenchCyclePhaseContext,
  candidate: L2FrameReport,
  incumbent: L2FrameReport
): string[] {
  const reasons: string[] = [];
  const expectedOverrideHash = sha256(context.manifest.values);
  if (candidate.tuningOverride?.overrideHash !== expectedOverrideHash) {
    reasons.push(
      `candidate override hash ${candidate.tuningOverride?.overrideHash ?? "missing"} does not match manifest values ${expectedOverrideHash}`
    );
  }
  const degraded = candidate.tasks.filter((task) => task.execution.degraded).map((task) => task.taskId);
  if (degraded.length > 0) reasons.push(`candidate frame execution degraded for: ${degraded.join(", ")}`);
  const evicted = candidate.tasks.filter((task) => task.divergence.ownDocEvicted).map((task) => task.taskId);
  if (evicted.length > 0) reasons.push(`candidate delivery evicted its own document for: ${evicted.join(", ")}`);

  const incumbentByTask = new Map(incumbent.tasks.map((task) => [task.taskId, task]));
  const regressedOwnDocument = candidate.tasks
    .filter((task) => incumbentByTask.get(task.taskId)?.delivered.ownDocHitAtSlots && !task.delivered.ownDocHitAtSlots)
    .map((task) => task.taskId);
  if (regressedOwnDocument.length > 0) {
    reasons.push(`candidate lost incumbent own-document coverage for: ${regressedOwnDocument.join(", ")}`);
  }

  const candidateConflict = candidate.rollups.families.find((rollup) => rollup.dims.family === "conflict");
  const incumbentConflict = incumbent.rollups.families.find((rollup) => rollup.dims.family === "conflict");
  if (
    candidateConflict &&
    candidateConflict.delivered.meanDecoyShare > candidateConflict.raw.meanDecoyShare
  ) {
    reasons.push("candidate delivery increased conflict-family decoy share over its raw frame");
  }
  if (
    candidateConflict &&
    incumbentConflict &&
    candidateConflict.delivered.meanDecoyShare > incumbentConflict.delivered.meanDecoyShare
  ) {
    reasons.push("candidate delivery increased conflict-family decoy share over incumbent");
  }
  return reasons;
}

function familyMatchesAcceptance(family: string, acceptance: string): boolean {
  return family === acceptance ||
    family.startsWith(`${acceptance}-`) ||
    acceptance.startsWith(`${family}-`);
}

function l2ReportGateReasons(context: BenchCyclePhaseContext, report: L2RunReport): string[] {
  const reasons: string[] = [];
  if (report.runId !== productionBenchCycleRunId(context)) {
    reasons.push(`runId is ${report.runId}; expected ${productionBenchCycleRunId(context)}`);
  }
  if (report.batteryVersion !== "battery-v10") {
    reasons.push(`batteryVersion is ${report.batteryVersion}; expected battery-v10`);
  }
  if (report.codeVersion !== context.codeVersion) {
    reasons.push(`codeVersion is ${report.codeVersion ?? "missing"}; expected ${context.codeVersion}`);
  }
  if (!report.evidenceProfile.cohort.complete) {
    reasons.push(`L2 cohort is incomplete: ${report.evidenceProfile.cohort.reasons.join("; ") || "unspecified"}`);
  }
  if (!report.promotion?.eligible) {
    reasons.push(`frozen promotion thresholds failed: ${report.promotion?.reasons.join("; ") || "promotion result missing"}`);
  }
  const expectedOverrideHash = sha256(context.manifest.values);
  const candidateOverride = report.armTuningOverrides["hub-candidate"];
  if (candidateOverride?.overrideHash !== expectedOverrideHash) {
    reasons.push(
      `candidate override hash ${candidateOverride?.overrideHash ?? "missing"} does not match manifest values ${expectedOverrideHash}`
    );
  }
  for (const acceptance of context.manifest.acceptanceFamilies) {
    const family = report.families.find((row) => familyMatchesAcceptance(row.family, acceptance));
    if (!family) {
      reasons.push(`acceptance family ${acceptance} is absent from the L2 report`);
      continue;
    }
    const candidate = family.perArmSuccess["hub-candidate"];
    const incumbent = family.perArmSuccess["hub-incumbent"];
    if (candidate === undefined || incumbent === undefined) {
      reasons.push(`acceptance family ${acceptance} has incomplete candidate/incumbent success rates`);
    } else if (candidate < incumbent) {
      reasons.push(`acceptance family ${acceptance} regressed by ${(100 * (candidate - incumbent)).toFixed(2)}pp`);
    }
  }
  return reasons;
}

function l2ConfirmationGateReasons(
  context: BenchCyclePhaseContext,
  report: L2RunReport,
  expectedRunId: string
): string[] {
  const reasons: string[] = [];
  if (report.runId !== expectedRunId) {
    reasons.push(`runId is ${report.runId}; expected ${expectedRunId}`);
  }
  if (report.batteryVersion !== "battery-v1") {
    reasons.push(`batteryVersion is ${report.batteryVersion}; expected battery-v1`);
  }
  if (report.codeVersion !== context.codeVersion) {
    reasons.push(`codeVersion is ${report.codeVersion ?? "missing"}; expected ${context.codeVersion}`);
  }
  if (!report.evidenceProfile.cohort.complete) {
    reasons.push(`release cohort is incomplete: ${report.evidenceProfile.cohort.reasons.join("; ") || "unspecified"}`);
  }
  if (report.releaseEvidenceReasons.length > 0) {
    reasons.push(`release evidence is incomplete: ${report.releaseEvidenceReasons.join("; ")}`);
  }
  if (!report.promotion?.eligible) {
    reasons.push(`frozen promotion thresholds failed: ${report.promotion?.reasons.join("; ") || "promotion result missing"}`);
  }
  if (report.promotionActuator.status !== "eligible-for-proposal") {
    reasons.push(`promotion actuator is ${report.promotionActuator.status}, not eligible-for-proposal`);
  }
  const expectedOverrideHash = sha256(context.manifest.values);
  const candidateOverride = report.armTuningOverrides["hub-candidate"];
  if (candidateOverride?.overrideHash !== expectedOverrideHash) {
    reasons.push(
      `candidate override hash ${candidateOverride?.overrideHash ?? "missing"} does not match manifest values ${expectedOverrideHash}`
    );
  }
  return reasons;
}


function productionBenchCycleRunId(context: BenchCyclePhaseContext): string {
  return `bench_cycle_${sha256({
    cycleId: context.cycleId,
    manifestHash: context.manifestHash,
    codeVersion: context.codeVersion
  }).slice(0, 16)}`;
}

function productionBenchCycleConfirmationRunId(context: BenchCyclePhaseContext): string {
  return `${productionBenchCycleRunId(context)}_confirmation`;
}

function benchCycleInvocationFlags(invocation: BenchCycleCliInvocation): Record<string, unknown> {
  const flags: Record<string, unknown> = {};
  for (let index = 0; index < invocation.args.length; index += 1) {
    const name = invocation.args[index];
    if (name === "--json") continue;
    if (name !== "--cycleId" && name !== "--manifest") {
      throw new Error(`Unsupported ${invocation.command} adapter argument: ${name ?? "(missing)"}`);
    }
    const value = invocation.args[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`${invocation.command} adapter argument ${name} requires a value.`);
    }
    flags[name.slice(2)] = value;
    index += 1;
  }
  return flags;
}

/**
 * Binds the deterministic cycle state machine to the existing production bench
 * handlers. The cycle owns orchestration and evidence identity; the adapters
 * below keep each phase on the same public command/artifact contract an
 * operator would invoke independently.
 */
export function createBenchCycleDependencies(input: BenchCycleProductionRuntime): BenchCycleDependencies {
  assertBenchmarkWriteAccess({
    runtimeStore: input.runtimeStore,
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    command: "bench-cycle:run"
  });
  const repoRoot = input.repoRoot ?? defaultRepoRoot();
  const discoveryBatteryDir = resolve(
    input.flags.battery ? String(input.flags.battery) : defaultL2BatteryDir()
  );
  const commonBenchFlags = (overrides: Record<string, unknown>): Record<string, unknown> => ({
    surface: input.flags.surface ?? "codex",
    corpus: input.flags.corpus,
    battery: input.flags.battery,
    reps: input.flags.reps ?? input.l2Defaults.reps,
    seed: input.flags.seed ?? 1,
    concurrency: input.flags.concurrency ?? input.l2Defaults.concurrency,
    adapter: input.flags.adapter ?? "codex",
    model: input.flags.model,
    ...overrides
  });
  const invokeBench = async (command: string, overrides: Record<string, unknown>): Promise<unknown> => {
    const previousExitCode = process.exitCode;
    try {
      return await handleBenchCommand({
        command,
        flags: commonBenchFlags(overrides),
        runtimeStore: input.runtimeStore,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        argv: input.argv,
        flushRuntimeStore: input.flushRuntimeStore,
        requireActorForCommand: input.requireActorForCommand,
        l2Defaults: input.l2Defaults
      });
    } finally {
      process.exitCode = previousExitCode;
    }
  };
  const candidateSweepConfig = (context: BenchCyclePhaseContext): string => {
    const valuesPath = join(context.cycleDir, "candidate-values.json");
    const configPath = join(context.cycleDir, "l2-arm-tuning.json");
    atomicWriteJson(valuesPath, context.manifest.values);
    atomicWriteJson(configPath, {
      schemaVersion: 1,
      armTuning: {
        candidate: {
          label: `bench-cycle-${context.cycleId}`,
          overridesFile: basename(valuesPath)
        }
      }
    });
    return configPath;
  };
  const runLiveArm = async (
    context: BenchCyclePhaseContext & { arm: "hub-candidate" | "hub-incumbent"; budget: BenchCycleBudget },
    options: { batteryDir?: string; runId?: string } = {}
  ): Promise<unknown> => {
    const batteryDir = options.batteryDir ?? discoveryBatteryDir;
    const runId = options.runId ?? productionBenchCycleRunId(context);
    const { tasks } = await loadL2BatteryWithManifestForCli(batteryDir);
    const reps = finiteNonNegativeInteger(input.flags.reps ?? input.l2Defaults.reps, "--reps");
    const plannedCellStarts = tasks.length * reps;
    for (let cell = 0; cell < plannedCellStarts; cell += 1) {
      // The current L2 orchestrator has no per-cell start callback. Reserve the
      // complete arm before dispatch so a partial reservation can never launch
      // an arm beyond the cycle's hard start cap.
      if (!context.budget.tryStartCell()) {
        return { arm: context.arm, mode: "budget-exhausted", plannedCellStarts, started: false };
      }
    }
    const candidateConfig = context.arm === "hub-candidate"
      ? candidateSweepConfig(context)
      : undefined;
    const result = await invokeBench("bench-l2-run", {
      arms: context.arm,
      battery: batteryDir,
      runId,
      live: true,
      ...(candidateConfig ? { file: candidateConfig } : {})
    });
    const report = l2ReportFrom(result, `bench-l2 run ${context.arm}`);
    context.budget.recordTokens(report.agentCost.total.totalTokens);
    return result;
  };

  return {
    invokeCli: async (invocation) => await handleBenchCandidateCommand({
      flags: benchCycleInvocationFlags(invocation),
      runtimeStore: input.runtimeStore,
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      flushRuntimeStore: input.flushRuntimeStore
    }),
    runL0: async (context) => {
      const result = asRecord(await invokeBench("bench-run", {
        candidateOverride: JSON.stringify(context.manifest.values),
        cycleId: context.cycleId
      }));
      const comparator = cycleComparatorFrom(result?.comparator, "bench-run candidate pair");
      const identifiedComparator: CycleComparatorArtifact & { codeVersion: string } = {
        ...comparator,
        cycleId: context.cycleId,
        manifestHash: context.manifestHash,
        codeVersion: context.codeVersion
      };
      const artifact = writeFixedCycleComparatorArtifact(context.cycleDir, "l0", identifiedComparator);
      return {
        artifactPath: artifact.path,
        result: {
          comparator,
          candidateHash: result?.candidateHash
        }
      };
    },
    runL1: async (context) => {
      const bench = await loadBenchModule();
      const fixture = bench.readL1CounterfactualFixture(
        join(repoRoot, "packages", "bench", "fixtures", "l1-counterfactual", "cases.json")
      );
      // The baseline is the tuning the incumbent arm actually runs, resolved through the same
      // workspace store path the L2 leg uses. Rebasing onto DEFAULT_TUNING drops any deployed
      // workspace override, so a candidate could win at L1 against a baseline nobody runs.
      const incumbentWorkspaceId = l2BenchWorkspaceId("hub-incumbent");
      const { tuning: incumbentTuning } = await resolveL2ArmRuntimeTuning(
        input.runtimeStore,
        incumbentWorkspaceId,
        "hub-incumbent"
      );
      const candidateTuning = applyTuningOverrides(incumbentTuning, context.manifest.values, 0);
      // What the candidate actually changes relative to the ACTIVE incumbent, with the
      // deprecated authority alias resolved through its successors. A manifest whose knobs are
      // already active changes nothing: that is NO_INTERVENTION, not a measured zero delta.
      const interventions = classifyTuningInterventions({
        incumbent: incumbentTuning,
        candidate: candidateTuning,
        keys: Object.keys(context.manifest.values)
      });
      if (interventions.result === "NO_INTERVENTION") {
        throw new Error(
          `bench-cycle L1 candidate ${context.manifest.id} is NO_INTERVENTION against the active incumbent `
          + `(${incumbentTuning.tuningVersion}): ${interventions.rows.map((row) => `${row.key}=${JSON.stringify(row.after)}`).join(", ") || "no declared knobs"}. `
          + "Nothing changed, so there is no delta to measure."
        );
      }
      // NOTE: the comparator's own `incumbent` field is the composite SCORE, so the baseline's
      // identity travels under `incumbentTuningIdentity`.
      const incumbentTuningIdentity = {
        workspaceId: incumbentWorkspaceId,
        tuningVersion: incumbentTuning.tuningVersion,
        tuningSha256: sha256(incumbentTuning)
      };
      const pair = bench.runL1CounterfactualPair({
        fixture,
        incumbentTuning,
        candidateTuning,
        cycleId: context.cycleId,
        manifestHash: context.manifestHash
      });
      const identifiedComparator: CycleComparatorArtifact & {
        codeVersion: string;
        incumbentTuningIdentity: typeof incumbentTuningIdentity;
        candidateTuningSha256: string;
        interventions: typeof interventions;
      } = {
        ...pair.comparator,
        codeVersion: context.codeVersion,
        incumbentTuningIdentity,
        candidateTuningSha256: sha256(candidateTuning),
        interventions
      };
      const artifact = writeFixedCycleComparatorArtifact(context.cycleDir, "l1", identifiedComparator);
      return {
        artifactPath: artifact.path,
        result: {
          comparator: pair.comparator,
          discriminatingCaseIds: pair.discriminatingCaseIds,
          incumbentTuningIdentity,
          interventions
        }
      };
    },
    runFramePreflight: async (context) => {
      await invokeBench("bench-l2-seed", {
        arms: "candidate,incumbent",
        battery: discoveryBatteryDir
      });
      const configPath = candidateSweepConfig(context);
      const candidate = frameReportFrom(await invokeBench("bench-l2-frame-report", {
        arm: "hub-candidate",
        file: configPath,
        out: join(context.cycleDir, "frame-candidate.json")
      }), "hub-candidate");
      const incumbent = frameReportFrom(await invokeBench("bench-l2-frame-report", {
        arm: "hub-incumbent",
        out: join(context.cycleDir, "frame-incumbent.json")
      }), "hub-incumbent");
      const reasons = framePreflightReasons(context, candidate, incumbent);
      const artifactPath = join(context.cycleDir, "frame-preflight.json");
      atomicWriteJson(artifactPath, {
        schemaVersion: 1,
        kind: "frame-preflight",
        cycleId: context.cycleId,
        manifestHash: context.manifestHash,
        codeVersion: context.codeVersion,
        verdict: reasons.length === 0 ? "pass" : "fail",
        reasons,
        report: { candidate, incumbent }
      });
      return {
        artifactPath,
        result: {
          verdict: reasons.length === 0 ? "pass" : "fail",
          reasons,
          candidateRunId: candidate.runId,
          incumbentRunId: incumbent.runId
        }
      };
    },
    runL2Arm: async (context) => await runLiveArm(context),
    buildL2Report: async (context) => {
      const runId = productionBenchCycleRunId(context);
      const result = await invokeBench("bench-l2-report", {
        battery: discoveryBatteryDir,
        runId
      });
      const report = l2ReportFrom(result, "bench-l2 report");
      const reasons = l2ReportGateReasons(context, report);
      const artifactPath = join(context.cycleDir, "l2-report.json");
      atomicWriteJson(artifactPath, {
        schemaVersion: 1,
        kind: "bench-cycle-l2-report",
        cycleId: context.cycleId,
        manifestHash: context.manifestHash,
        codeVersion: context.codeVersion,
        verdict: reasons.length === 0 ? "pass" : "fail",
        reasons,
        report
      });

      let confirmationArtifactPath: string | undefined;
      let confirmationReasons: string[] = [];
      if (reasons.length === 0) {
        const confirmationBatteryDir = resolve(repoRoot, "packages", "bench", "battery", "v1");
        const confirmationRunId = productionBenchCycleConfirmationRunId(context);
        confirmationArtifactPath = join(context.cycleDir, L2_CONFIRMATION_REPORT_FILE);
        await invokeBench("bench-l2-seed", {
          arms: "candidate,incumbent",
          battery: confirmationBatteryDir
        });
        await runLiveArm(
          { ...context, arm: "hub-candidate" },
          { batteryDir: confirmationBatteryDir, runId: confirmationRunId }
        );
        let exhaustion = context.budget.exhaustionReason();
        if (!exhaustion) {
          await runLiveArm(
            { ...context, arm: "hub-incumbent" },
            { batteryDir: confirmationBatteryDir, runId: confirmationRunId }
          );
          exhaustion = context.budget.exhaustionReason();
        }

        let confirmationReport: L2RunReport | undefined;
        if (exhaustion) {
          confirmationReasons = [`release confirmation budget exhausted: ${exhaustion}`];
        } else {
          confirmationReport = l2ReportFrom(await invokeBench("bench-l2-report", {
            battery: confirmationBatteryDir,
            runId: confirmationRunId
          }), "bench-l2 release confirmation report");
          confirmationReasons = l2ConfirmationGateReasons(context, confirmationReport, confirmationRunId);
        }
        atomicWriteJson(confirmationArtifactPath, {
          schemaVersion: 1,
          kind: "bench-cycle-l2-confirmation-report",
          cycleId: context.cycleId,
          manifestHash: context.manifestHash,
          codeVersion: context.codeVersion,
          verdict: confirmationReasons.length === 0 ? "pass" : "fail",
          reasons: confirmationReasons,
          report: confirmationReport ?? {
            runId: confirmationRunId,
            batteryVersion: "battery-v1",
            codeVersion: context.codeVersion
          }
        });
      }

      return {
        artifactPath,
        ...(confirmationArtifactPath ? { confirmationArtifactPath } : {}),
        result: {
          verdict: reasons.length === 0 ? "pass" : "fail",
          reasons,
          runId: report.runId,
          ...(confirmationArtifactPath ? {
            confirmationVerdict: confirmationReasons.length === 0 ? "pass" : "fail",
            confirmationReasons
          } : {})
        }
      };
    },
    getApprovalState: async (approvalId) => {
      const approval = input.runtimeStore.snapshot().approvals.find((row) => row.id === approvalId);
      if (!approval) throw new Error(`Bench cycle approval not found: ${approvalId}`);
      return approval.status === "rejected" ? "denied" : approval.status;
    },
    resumeApproval: async (approval) => {
      if (approval.state !== "approved") return;
      if (!approval.workspaceId || !approval.revisionId) {
        throw new Error(`Approved bench cycle proposal ${approval.approvalId} is missing workspace or revision identity.`);
      }
      await input.runtimeStore.activateWorkspaceTuningOverride({
        workspaceId: approval.workspaceId,
        actorId: l2BenchActorId("hub-incumbent"),
        revisionId: approval.revisionId,
        approvalId: approval.approvalId
      });
      await input.flushRuntimeStore();
    }
  };
}

export async function handleBenchCycleCommand(input: BenchCycleCommandInput): Promise<BenchCycleRunResult> {
  if (input.command !== "bench-cycle:run" && input.command !== "bench-cycle-run") {
    throw new Error(`Unsupported bench cycle command: ${input.command}`);
  }
  assertBenchmarkWriteAccess({
    runtimeStore: input.runtimeStore,
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    command: input.command
  });
  const repoRoot = input.repoRoot ?? defaultRepoRoot();
  const cycleId = nonEmptyString(input.flags.cycleId);
  if (!cycleId) throw new Error("bench-cycle run requires --cycleId.");
  const cyclesRoot = resolve(repoRoot, nonEmptyString(input.flags.cyclesRoot) ?? "fleets/self-improve-tuning/cycles");
  const candidateDir = resolve(repoRoot, nonEmptyString(input.flags.candidates) ?? "fleets/self-improve-tuning/candidates");
  const maxCellStarts = finiteNonNegativeInteger(input.flags.maxCellStarts ?? 240, "--maxCellStarts");
  const maxTotalTokens = finiteNonNegativeInteger(input.flags.maxTotalTokens ?? 4_000_000, "--maxTotalTokens");
  const wallClockSeconds = finiteNonNegativeInteger(input.flags.wallClockSeconds ?? 14_400, "--wallClockSeconds");
  const result = await runBenchCycle({
    cycleId,
    cyclesRoot,
    candidateDir,
    codeVersion: nonEmptyString(input.flags.codeVersion) ?? process.env.SERAI_COMMIT ?? resolveBenchCodeVersion(repoRoot),
    caps: { maxCellStarts, maxTotalTokens, wallClockMs: wallClockSeconds * 1_000 },
    store: input.runtimeStore,
    nextCycleNotes: nonEmptyString(input.flags.nextCycleNotes),
    dependencies: input.dependencies
  });
  if (result.exitCode === 5) process.exitCode = 5;
  return result;
}
