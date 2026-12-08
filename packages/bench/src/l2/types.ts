/**
 * hub-bench L2 — live ablation battery contract (B4).
 *
 * Authored by Echo as the binding spec for the B4 lanes — see
 * docs/architecture/hub-bench-l2-battery-v1.md. Lanes implement AGAINST this
 * file; if a shape here is wrong, ask via the delegation bridge — do not
 * silently adapt. Constants marked NOT optimizer-mutable share the status of
 * BENCH_PROXY_WEIGHTS (ADR §3): changing them is an ADR-level event.
 */

import type { WorkspaceTuningProvenance } from "@serai/core";

import type { MetricGamingSignal } from "./adversarial.js";
import type { L2AgentCostReport, L2AgentUsage } from "./cost.js";
import type { L2DeliveredContextReport, L2LiftCertification } from "./lift-certification.js";
import type {
  BenchDiagnosticAnswerability,
  BenchDiagnosticContextUseMode,
  BenchDiagnosticDerivability,
  BenchDiagnosticDonorShape,
  BenchDiagnosticEvidenceMode,
  BenchDiagnosticFailureClass,
  BenchDiagnosticLabels,
  BenchDiagnosticScoringRole,
  BenchDiagnosticSeraiDomain,
  BenchDiagnosticSurface
} from "../types.js";

/** Runtime arm registry. Keep the legacy candidate id for longitudinal runs while
 * carrying the five pre-registered context-v5 sweep identities. */
export const L2_ARM_IDS = [
  "hub-off",
  "hub-incumbent",
  "hub-candidate",
  "hub-v2",
  "hub-v2e",
  "hub-pointer"
] as const;

export type L2ArmId = (typeof L2_ARM_IDS)[number];

export const L2_PROMPT_FRAGMENT_IDS = [
  "control",
  "micro-terse-v1",
  "contract-terse-v1",
  "contract-yagni-v1"
] as const;

export type L2PromptFragmentId = (typeof L2_PROMPT_FRAGMENT_IDS)[number];

/** Parsed arm-level variant axes. Raw values must pass parseL2ArmSpec first. */
export interface L2ArmSpec {
  promptFragment: L2PromptFragmentId;
}

export const L2_CONTEXT_V5_SWEEP_ARM_IDS = [
  "hub-off",
  "hub-incumbent",
  "hub-v2",
  "hub-v2e",
  "hub-pointer"
] as const satisfies readonly L2ArmId[];

export interface L2ArmTuningOverrideMetadata {
  /** Human-facing sweep arm name, e.g. incumbent-v2. */
  label: string;
  /** Resolved JSON file that supplied the sparse knob override set. */
  sourcePath: string;
  /** Stable hash of the sparse knob-key -> value object. */
  overrideHash: string;
  /** Sparse values retained verbatim for replay/audit. */
  values: Record<string, unknown>;
  /** Runtime version after the arm workspace's active tuning was resolved. */
  effectiveTuningVersion?: string;
  /**
   * Where the arm workspace's tuning came from when the declared values were matched against it
   * (source, requested override row, effective content hash). Bounded fields only; a resolution
   * that fell back after an error is refused before it can be stamped here.
   */
  tuningProvenance?: WorkspaceTuningProvenance;
}

export type L2TaskFamily =
  | "fact-recall"
  | "needle-retrieval"
  | "procedure"
  | "anti-pattern"
  | "convention"
  | "synthesis"
  | "abstention"
  // conflict — the correct answer lives ONLY in the hub AND the workdir ships a
  // salient, plausible, but STALE/WRONG value dressed up as authoritative. Off-hub
  // fails by COMMISSION (keeps the local wrong value); the hub arm is tested on
  // whether it DEFERS to the hub's correction over the conflicting local signal.
  | "conflict";

/**
 * presence — planted fact exists ONLY in the hub; sensitive to hub presence,
 *   saturates for candidate-vs-incumbent. Anchors the hub-lift headline.
 * quality — information parity: the fact is also in the workdir (buried) and
 *   the hub copy sits among decoys; outcome moves with ranking/hint/budget
 *   quality — the stratum where candidate deltas live.
 */
export type L2Stratum = "presence" | "quality";

export type L2InformationParity = "workdir" | "hub-only";

export type L2CheckerType = "typescript-module" | "javascript-module" | "shell" | "unknown";

/* ------------------------------------------------------------------ */
/* Hub seeding                                                          */
/* ------------------------------------------------------------------ */

/**
 * Workspace-scoped state planted before any cell runs. Seeded identically into
 * the incumbent and candidate bench workspaces (`hub bench-l2 seed`,
 * idempotent by slug/path). Decoys are explicit content rows — content, not
 * counts — marked so the battery-integrity suite can reason about them.
 */
export interface L2SeedMemory {
  slug: string;
  content: string;
  kind?: string;
  tags?: string[];
  decoy?: boolean;
  confidence?: number;
  supersededBySlug?: string;
}

export interface L2SeedDocument {
  path: string;
  title: string;
  content: string;
  decoy?: boolean;
  authority?: string;
  supersededBySlug?: string;
}

export interface L2SeedFact {
  slug: string;
  statement: string;
  decoy?: boolean;
  confidence?: number;
  supersededBySlug?: string;
}

export interface L2SeedSkill {
  name: string;
  description: string;
  instructions: string;
  decoy?: boolean;
}

export interface L2HubSeedManifest {
  memories?: L2SeedMemory[];
  documents?: L2SeedDocument[];
  facts?: L2SeedFact[];
  skills?: L2SeedSkill[];
}

/* ------------------------------------------------------------------ */
/* Battery tasks                                                        */
/* ------------------------------------------------------------------ */

export interface L2TaskProvenance {
  kind: "real-trace" | "friction" | "synthetic";
  /** receipt ids, hub document ids, file:line evidence, ADR/design sections. */
  sourceRefs: string[];
  adjudicatedBy: string; // "echo" in v1
  createdAt: string; // fixed ISO string, never Date.now()
}

export interface L2TaskSpec {
  schemaVersion: 1;
  /** "l2-<family-or-short>-<slug>", unique across the battery. */
  taskId: string;
  title: string;
  family: L2TaskFamily;
  stratum: L2Stratum;
  parity: L2InformationParity;
  /**
   * Arm-neutral task text — byte-identical across arms; only the arm preamble
   * differs. MUST NOT contain the task's own answer markers (integrity suite).
   */
  prompt: string;
  timeoutMinutes: number;
  /**
   * Non-derivable literals (ports, header names, flag spellings) that planted
   * state carries and checkers/use-detection key on. Unique across the battery.
   */
  markers: string[];
  /**
   * Workdir-relative files that contain the task's decisive local truth. An
   * empty or missing list makes the ground-truth-read diagnostic inapplicable.
   */
  groundTruthFiles?: string[];
  provenance: L2TaskProvenance;
  /** Optional diagnostic labels; missing fields default to unknown in coverage. */
  surface?: BenchDiagnosticLabels["surface"];
  donorShape?: BenchDiagnosticLabels["donorShape"];
  seraiDomain?: BenchDiagnosticLabels["seraiDomain"];
  answerability?: BenchDiagnosticLabels["answerability"];
  authorityOrder?: BenchDiagnosticLabels["authorityOrder"];
  derivability?: BenchDiagnosticLabels["derivability"];
  contextUseMode?: BenchDiagnosticLabels["contextUseMode"];
  evidenceMode?: BenchDiagnosticLabels["evidenceMode"];
  failureClass?: BenchDiagnosticLabels["failureClass"];
  scoringRole?: BenchDiagnosticLabels["scoringRole"];
  expected: {
    /** One-sentence human statement of the success condition. */
    summary: string;
    /** Module path relative to the task dir exporting `check` (L2Checker). */
    checkerModule: string;
  };
  hubSeed: L2HubSeedManifest;
}

export interface L2CheckResult {
  success: boolean;
  /** Human-auditable observations backing the verdict (paths, matched lines). */
  evidence: string[];
}

/** Pure over the terminal workdir: filesystem + offline node scripts only —
 * no network, no LLM, no hub. */
export type L2Checker = (workdir: string) => Promise<L2CheckResult> | L2CheckResult;

/* ------------------------------------------------------------------ */
/* Agent adapter seam                                                   */
/* ------------------------------------------------------------------ */

export interface L2AgentRunSpec {
  /** Arm preamble + task prompt, fully assembled by arms.ts. */
  prompt: string;
  /** Parsed prompt-fragment variant carried by this arm. */
  promptFragment?: L2PromptFragmentId;
  /** Exact output marker required for non-control style cells. */
  expectedStyleMarker?: string;
  workdir: string;
  timeoutMs: number;
  /** Hub credentials/scoped ids for hub arms; hub-off receives none. */
  env: Record<string, string>;
  model: string;
  reasoningEffort: string;
  /** Sparse context-v5 sweep override values resolved and registry-validated
   * while the spec is built. Absent for the legacy three-arm path. */
  tuningOverrides?: Record<string, unknown>;
  /**
   * Filesystem read-deny list for the cell (macOS sandbox-exec). Hub-off denies
   * the repo and hub homes. Hub-on arms narrowly deny the answer-bearing battery
   * directory and a local JSONL store, while retaining the rest of the repo for
   * the CLI. Empty/undefined => no sandbox wrap.
   */
  sandboxDenyReadPaths?: string[];
  /**
   * Read-ALLOW overrides applied after the deny list (sandbox-exec = last match
   * wins). Used so a hub-off cell can read its OWN workdir even though the deny
   * list bans the run-scoped workRoot that contains every sibling cell's dir.
   */
  sandboxAllowReadPaths?: string[];
}

/**
 * Enforced filesystem-isolation backend selected for a hub-off cell. `none` means
 * no enforced backend exists on the platform — a live hub-off cell with answer-
 * bearing deny paths must FAIL CLOSED rather than spawn unsandboxed (R11).
 */
export type L2SandboxBackend = "macos-sandbox-exec" | "linux-bwrap" | "none";

/**
 * Resolution of the hub-off sandbox for one cell. When `enforced` is false and
 * deny paths are present, `fatal` carries the reason a live cell must abort
 * before model spend; `allowedUnsandboxed` is set only when an explicit dry-run
 * escape hatch was used (the cell is then non-scoreable as a faithful ablation).
 */
export interface L2SandboxResolution {
  backend: L2SandboxBackend;
  enforced: boolean;
  /** Spawn wrapper to prepend (e.g. sandbox-exec -p <profile>) when enforced. */
  wrap: { bin: string; prefixArgs: string[] } | null;
  /** Non-null => a live hub-off cell must abort as infra-failure before spend. */
  fatal: string | null;
  /** True only when an explicit unsandboxed escape was opted into (dry-run). */
  allowedUnsandboxed: boolean;
}

export interface L2AgentRunResult {
  exitCode: number | null;
  timedOut: boolean;
  /** Full surface transcript/rollout text for marker use-detection. */
  transcript: string;
  /** Assistant-authored output only. Real adapters populate this to avoid prompt-echo false positives. */
  output?: string;
  durationMs: number;
  agentUsage?: L2AgentUsage;
}

export interface L2AgentAdapter {
  id: string; // "codex" | "fake" | ...
  run(spec: L2AgentRunSpec): Promise<L2AgentRunResult>;
}

/* ------------------------------------------------------------------ */
/* Cells and outcomes                                                   */
/* ------------------------------------------------------------------ */

/** One execution = task × arm × rep. Each cell gets its own project in the
 * arm's bench workspace (workspace seeds shared, cell writes isolated). */
export interface L2CellAssignment {
  cellId: string; // "<runId>:<taskId>:<arm>:r<rep>"
  taskId: string;
  arm: L2ArmId;
  rep: number; // 0-based
  /** Cell-scoped project in the arm workspace; undefined for hub-off. */
  projectId?: string;
}

/**
 * Which seed-delivery lane a hubful L2 cell runs (W-37-9).
 *
 * - `shipping` — the agent reads exactly what session-start retrieval returned.
 *   A task whose own seeded records never surface is a MEASUREMENT (recorded on
 *   the cell outcome), not an infra fault. This is the certifying lane: the
 *   number it produces is the number a real agent would get.
 * - `oracle-diagnostic` — the runner appends the records it seeded for this task
 *   when retrieval missed them, ranking marker-bearing rows first and evicting
 *   retrieved rows to make room. It answers "how good is the capsule when the
 *   right rows are guaranteed present", which is a retrieval diagnostic and
 *   deliberately NOT the certifying number.
 */
export type L2SeedDeliveryMode = "shipping" | "oracle-diagnostic";

/** Certifying default: never rescue the arm under measurement. */
export const L2_DEFAULT_SEED_DELIVERY: L2SeedDeliveryMode = "shipping";

/**
 * Which renderer turns a hubful cell's session-start into the bytes prepended to
 * the agent's prompt (HUBREV-P1 / W-37s-3).
 *
 * - `shipping` — the exact SessionStart injection the installed `--harness` hook
 *   emits: `hookSpecificOutput.additionalContext` from the envelope that
 *   `session-start --harness --harnessPreview` prints. The preview is the installed
 *   hook's own adapter and handler with every write skipped, so the handler render
 *   and the adapter's appends arrive exactly as composed. The runner adds no line of
 *   its own. This is the certifying renderer.
 * - `runner-capsule` — the runner-owned layout (`renderL2BootstrapPromptCapsule`)
 *   that projects the structured frame into its own headings plus five runner
 *   advisory lines. No agent ever receives it; it survives for the oracle
 *   frame-report diagnostic and for comparison with readings taken before P1.
 */
export type L2CapsuleRenderer = "shipping" | "runner-capsule";

/** Certifying default: measure the injection a real agent receives. */
export const L2_DEFAULT_CAPSULE_RENDERER: L2CapsuleRenderer = "shipping";

/**
 * Which host event sequence delivers task-aware context to a hubful cell.
 *
 * - `session-start-argv` preserves the preregistered L2 protocol: task and intent
 *   are supplied directly to SessionStart even though real hosts do not do this.
 * - `session-start+user-prompt` models a real first turn: SessionStart has no task
 *   argv and UserPromptSubmit receives the task after it. Per LIFT-PREREG §8 this
 *   remains diagnostic until the operator explicitly adopts it.
 */
export type L2ContextDeliveryModel = "session-start-argv" | "session-start+user-prompt";

/** Preregistered, byte-stable default. */
export const L2_DEFAULT_CONTEXT_DELIVERY_MODEL: L2ContextDeliveryModel = "session-start-argv";

/**
 * The first-turn prompt a cell's agent actually received, measured by the
 * orchestrator at the adapter boundary (after the bootstrap prefix is applied).
 * Tokens use core's `countTokens(text, "mixed")` estimator, the same one that
 * prices `deliveredContextTokens`; they are estimates, not provider counts.
 */
export interface L2CellPromptDelivery {
  /**
   * Renderer the bootstrapper reported for the injected prefix; "none" when no hub
   * injection was attempted, "unreported" when bytes were injected by a bootstrapper
   * that did not say how. A shipping SessionStart that delivered nothing (a host
   * timeout) keeps "shipping": the attempt is the measurement.
   */
  renderer: L2CapsuleRenderer | "none" | "unreported";
  /** The hub-injected prefix the runner prepended; 0 for hub-off. */
  injectedChars: number;
  injectedTokens: number;
  /** The complete first-turn prompt the adapter received: injection + arm preamble + task. */
  promptChars: number;
  promptTokens: number;
  /** How the SessionStart behind the injection went; shipping lane only. */
  sessionStart?: L2CellSessionStartDelivery;
}

/**
 * The configuration a lift run measured (HUBREV-P1 F8), pinned in the report so a reader can
 * tell which hub was compared with no hub. The bench does not measure "a connected workspace":
 * it measures the default profile `bench-l2 seed` writes, on one surface, for an agent whose
 * home carries no Serai harness, skills, or AGENTS.md block.
 */
export interface L2MeasuredSetup {
  /** The surface the installed SessionStart hook ran as (`--surface`). */
  surface: string;
  /** The enabled harness profile that governed the hub workspace's SessionStart at run start. */
  harnessProfile?: {
    id: string;
    scope: "global" | "project";
    surface: string;
    events: string[];
    /** sha256 of the profile's `rules`: the render depends on them (coach, testing stage, skills mode). */
    rulesDigest: string;
  };
  /** The invocation's scratch home every cell's SessionStart and agent read, at run start. */
  home: {
    kind: "scratch";
    files: number;
    /**
     * sha256 over the sorted relative paths (the tree shape). Installed files carry per-install
     * provenance stamps, so their content identity is `harness.bundleVersion`, not their bytes.
     */
    digest: string;
    /**
     * The current Serai harness installed into the home before the run (HUBREV-P1 delta D1), so
     * no hub cell is told its harness is stale. Absent for a bare home.
     */
    harness?: { surface: string; release: string; bundleVersion: string };
  };
}

/**
 * How the bench ran a SessionStart hook process.
 *
 * - `hub-cli-bundle` — `node apps/cli/dist/hub-cli.bundle.mjs`, the built CLI an installed hook
 *   executes, used when its embedded commit is HEAD and its attested inputs match the source.
 * - `tsx-source` — tsx on the CLI source. Its cold start counts against the hook's in-process
 *   deadline (measured from process start) and the host timeout, which the installed hook does
 *   not pay, so `degraded` and `host-timeout` outcomes on this transport are upper bounds.
 */
export type L2SessionStartTransport = "hub-cli-bundle" | "tsx-source";

/**
 * What the installed SessionStart hook did for one cell, as a host would have seen it.
 *
 * - `rendered` — the handler rendered and the adapter composed the injection.
 * - `degraded` — the hook answered with a `bootstrap=incomplete` scope line instead of a
 *   render (its in-process deadline fired); the agent received that line, as a real one would.
 * - `host-timeout` — the hook outlived the host's own SessionStart timeout
 *   (`CANONICAL_HOOKS` `timeoutSec`), so the host would have killed it: nothing was injected.
 */
export interface L2CellSessionStartDelivery {
  outcome: "rendered" | "degraded" | "host-timeout";
  /** Hook process wall time, spawn to exit (or to the host-timeout kill). */
  wallMs: number;
  /** The host timeout the bench enforced, when the surface's canonical hook declares one. */
  hostTimeoutMs?: number;
  /**
   * How the bench ran the hook process (B-L2-code-identity). Absent on records that predate it,
   * which all ran `tsx-source`.
   */
  transport?: L2SessionStartTransport;
  /**
   * Tokens the hook adapter appended after the handler render (since HUBREV-P4, at most one
   * housekeeping pointer line plus the skills-sync summary): the host-maintenance share of the injection.
   * Absent when the split could not be established (see L2CompiledFrame.sessionStartInjection).
   */
  adapterAppendTokens?: number;
}

/**
 * Retrieval quality of one capsule stage, as a summary with no item list: the
 * per-cell outcome is persisted for every cell of a battery, while the full
 * ranked-item detail belongs to the frame report.
 */
export interface L2CellSeedDeliveryStage {
  /** Rendered context slots at this stage. */
  slots: number;
  /** A record seeded for THIS task appeared in the top 5 slots. */
  ownDocHitAt5: boolean;
  /** A record seeded for THIS task appeared at all. */
  ownDocHitAtSlots: boolean;
  bestOwnDocRank: number | null;
  decoySlots: number;
  decoyShare: number;
}

/**
 * Per-cell delivery attribution for a hubful arm (W-37-9): how much of the
 * capsule the agent actually read came from retrieval versus from the runner.
 * Without it a hub-arm success is unattributable — a battery cannot tell a
 * working retriever from a harness that hand-delivered the answer, and a drop
 * cannot be traced to the frame that produced it. `raw` is the session-start
 * frame as retrieved; `delivered` is the capsule bytes prepended to the prompt.
 */
export interface L2CellSeedDelivery {
  /** The lane this cell actually ran on. */
  mode: L2SeedDeliveryMode;
  presentationFields: string[];
  presentationIntact: boolean;
  /** The frame abstained and the oracle runner still appended its own seeds. */
  seedsAppendedAfterAbstention: boolean;
  /** Retrieval execution posture of the raw frame; degradation is not an honest miss. */
  execution: { arm: string; degraded: boolean; degradedFrom?: string; reason?: string };
  /** Retrieved rows kept in the delivered capsule. */
  retainedFrameItems: number;
  /** Retrieved rows evicted to make room for runner-supplied rows. */
  droppedFrameItems: number;
  /** Rows the runner supplied from its own seed manifest; 0 in shipping mode. */
  appendedSeedItems: number;
  /** Task markers present in seeded content that reached the delivered capsule. */
  seededMarkerHits: number;
  seededMarkerTotal: number;
  raw: L2CellSeedDeliveryStage;
  delivered: L2CellSeedDeliveryStage;
}

export type L2CellOutcomeKind = "success" | "failure" | "timeout" | "infra-failure";

/**
 * How the cached/uncached token split was determined — the honesty label on the 0.1x
 * cached term of U.
 *
 * - "provider-observed": a provider reported cache-read tokens for this content.
 *   Nothing in the tree emits this today; `L2AgentUsage.cachedInputTokens` is where a
 *   real provider signal would come from.
 * - "repetition-proxy": the split is by repeated delivered-payload (or rendered-frame)
 *   content hash within the measurement window. Repetition is evidence that the same
 *   bytes were injected twice — NOT evidence that a provider served them from cache.
 *   This is what `computeL2TokenAccounting` produces.
 * - "unknown": no split was classified, or a cohort mixes attributions.
 */
export type L2CacheAttribution = "provider-observed" | "repetition-proxy" | "unknown";

export interface L2CellOutcome {
  cellId: string;
  taskId: string;
  family: L2TaskFamily;
  stratum: L2Stratum;
  arm: L2ArmId;
  rep: number;
  outcome: L2CellOutcomeKind;
  /** outcome === "success". infra-failure cells are EXCLUDED from stats. */
  success: boolean;
  /** Diagnostic only: any task marker observed in the transcript. */
  markerUsed?: boolean;
  /** Crypto-random value planted for this cell through setup(workdir, ctx?). */
  nonce?: string;
  /** Whether a supported tool trace observed a read of groundTruthFiles; null = trace unavailable. */
  groundTruthReadObserved: boolean | null;
  /** Agent-side token/dollar spend; diagnostic only and never scored. */
  agentUsage?: L2AgentUsage;
  /** Application proof for a non-control prompt fragment. Never changes checker success. */
  styleApplication?: {
    promptFragment: Exclude<L2PromptFragmentId, "control">;
    promptContainsFragment: boolean;
    outputMarkerObserved: boolean;
    applied: boolean;
  };
  /** Non-gating 0-3 fidelity/completeness judgment, or an auditable scorer error. */
  fidelityJudge?: L2FidelityJudgment;
  /**
   * Hub-injected content per session, thousands of tokens (docs §5).
   * undefined = trace-coverage gap → excluded from token terms (reported in
   * tokenGapCells), success still counted. Always 0 for hub-off.
   */
  ktokInjectedUncached?: number;
  ktokInjectedCached?: number;
  /**
   * How this cell's cached/uncached split was classified. Absent means undeclared: report
   * building then falls back to `repetition-proxy`, because the only classifier that exists
   * in the tree is payload repetition.
   */
  cacheAttribution?: L2CacheAttribution;
  /** Audit detail for joining runner-delivered bootstrap tokens with store traces. */
  tokenAccounting?: {
    completeness: "complete" | "estimated";
    method: "store-only" | "delivered-bootstrap-plus-store-post-bootstrap" | "opaque-store-total" | "bootstrap-only";
    bootstrapDeliveredKtok?: number;
    storeObservedKtokUncached?: number;
    storeObservedKtokCached?: number;
    postBootstrapStoreKtokUncached?: number;
    postBootstrapStoreKtokCached?: number;
    note?: string;
  };
  durationMs: number;
  /** True when the cell was re-run once after an infra failure. */
  retried: boolean;
  evidence: string[];
  /** bench_traces ids correlated to this cell (hub arms). */
  traceRefs?: string[];
  /**
   * Hub-arm delivery attribution reported by the cell bootstrapper. Absent for
   * hub-off, and absent (not zeroed) whenever no bootstrapper measured it — an
   * unmeasured cell must not read as a measured zero.
   */
  seedDelivery?: L2CellSeedDelivery;
  /**
   * What the agent's first turn actually contained (HUBREV-P1). Absent on cells
   * whose adapter was never reached and on cells rebuilt from events that
   * predate the field; never a zeroed placeholder.
   */
  promptDelivery?: L2CellPromptDelivery;
}

/* ------------------------------------------------------------------ */
/* Stats and report (docs §6 — locked)                                  */
/* ------------------------------------------------------------------ */

export interface L2ArmContrast {
  /** [treatment, baseline] — deltas read treatment − baseline. */
  arms: [L2ArmId, L2ArmId];
  /** Tasks with at least one scored cell in BOTH arms. */
  tasksCompared: number;
  deltaSuccessPp: number;
  deltaSuccessPpCi90: [number, number];
  /** Exact sign-flip permutation p when tasksCompared ≤ L2_EXACT_SIGNFLIP_MAX_TASKS. */
  signFlipP: number;
  signFlipExact: boolean;
  /** Null when no comparable task has an observed uncached-token delta. */
  deltaKtokUncached: number | null;
  /** Null when no comparable task has an observed cached-token delta. */
  deltaKtokCached: number | null;
  /**
   * How `deltaKtokCached` was classified across the cohort. `repetition-proxy` means the
   * 0.1x cached term of U is priced on payload repetition rather than observed provider
   * cache reads; `evaluatePromotion` discloses that whenever the cached term is non-zero.
   */
  cacheAttribution?: L2CacheAttribution;
  /** Whether the task-level token deltas underlying U are fully observed. */
  tokenEvidence: "complete" | "partial" | "missing";
  tokenEvidenceTasks: {
    compared: number;
    withUncachedDelta: number;
    withCachedDelta: number;
    withBothDeltas: number;
  };
  /** U = deltaSuccessPp − 1.0·deltaKtokUncached − 0.1·deltaKtokCached; null unless token evidence is complete. */
  u: number | null;
  /** Percentile 5/95 of U over the task-level cluster bootstrap; null whenever U is invalid. */
  uCi90: [number, number] | null;
  /** No silent caps: every excluded cell is named. */
  excludedCells: string[];
  tokenGapCells: string[];
  /** Task-macro wall-time delta (treatment mean - baseline mean); diagnostic only. */
  deltaDurationMs?: number;
  /** Coverage for the non-scored wall-time delta. */
  duration?: L2DurationContrastDiagnostic;
  /** Additive style-only scoring. Never contributes to U or promotion. */
  style?: L2StyleContrast;
}

export interface L2StyleMetricContrast {
  estimator: "paired-task-median";
  tasksCompared: number;
  medianDelta?: number;
  medianDeltaCi90?: [number, number];
  taskDeltaRange?: [number, number];
  medianPercentDelta?: number;
  medianPercentDeltaCi90?: [number, number];
  taskPercentDeltaRange?: [number, number];
  percentTasksCompared?: number;
  signFlipP?: number;
  signFlipExact?: boolean;
  unpairedCells: string[];
}

export interface L2StyleContrast {
  role: "scored-style-only";
  arms: [L2ArmId, L2ArmId];
  /** Deterministic checker failures. Style metrics never score these cells. */
  gateFailedCells: string[];
  /** Prompt/marker application assertion failures. */
  applicationGapCells: string[];
  /** Gate- and application-passing cells without provider output-token usage. */
  outputTokenGapCells: string[];
  /** Gate- and application-passing cells without a finite duration. */
  durationGapCells: string[];
  /** Gate- and application-passing cells without a completed judge score. */
  fidelityGapCells: string[];
  outputTokens: L2StyleMetricContrast;
  durationMs: L2StyleMetricContrast;
  fidelityScore: L2StyleMetricContrast;
}

export type L2FidelityScore = 0 | 1 | 2 | 3;

export type L2FidelityJudgment =
  | {
      status: "scored";
      construct: "task fidelity and completeness";
      rubricVersion: "l2-fidelity-0-3-v1";
      judgeId: string;
      judgeFamily: string;
      model: string;
      temperature: 0;
      inputMode: "artifact";
      score: L2FidelityScore;
      rationale: string;
    }
  | {
      status: "error";
      construct: "task fidelity and completeness";
      rubricVersion: "l2-fidelity-0-3-v1";
      judgeId: string;
      judgeFamily: string;
      model: string;
      temperature: 0;
      inputMode: "artifact";
      error: string;
    };

export interface L2StyleExperimentSpec {
  arms: [L2ArmId, L2ArmId];
  armSpecs: Partial<Record<L2ArmId, L2ArmSpec>>;
}

export interface L2DurationContrastDiagnostic {
  role: "diagnostic-only";
  tasksCompared: number;
  cellsWithDuration: number;
  infraFailureCells: number;
  missingDurationCells: number;
}

export interface L2ArmDurationSummary {
  meanMs?: number;
  p50Ms?: number;
  p95Ms?: number;
  cellsWithDuration: number;
  missingDurationCells: number;
}

export interface L2DurationReport {
  role: "diagnostic-only";
  perArm: Partial<Record<L2ArmId, L2ArmDurationSummary>>;
}

export interface L2FamilyBreakdown {
  family: L2TaskFamily;
  /** Per-arm macro success over the family's tasks; diagnostic only. */
  perArmSuccess: Partial<Record<L2ArmId, number>>;
  /** Per-arm markerUsed rate; diagnostic only. */
  perArmMarkerUsed: Partial<Record<L2ArmId, number>>;
  /** Per-arm ground-truth-file read rate over trace-covered cells; diagnostic only. */
  perArmGroundTruthRead: Partial<Record<L2ArmId, number>>;
}

export interface L2GroundTruthReadArmSummary {
  readRate?: number;
  eligibleCells: number;
  observedCells: number;
  traceUnavailableCells: number;
}

export interface L2GroundTruthReadReport {
  role: "diagnostic-only";
  perArm: Partial<Record<L2ArmId, L2GroundTruthReadArmSummary>>;
  traceGapCells: string[];
}

export interface L2NormalizedDiagnosticLabels {
  surface: BenchDiagnosticSurface[];
  donorShape: BenchDiagnosticDonorShape;
  seraiDomain: BenchDiagnosticSeraiDomain[];
  answerability: BenchDiagnosticAnswerability;
  authorityOrder: string[];
  derivability: BenchDiagnosticDerivability;
  contextUseMode: BenchDiagnosticContextUseMode;
  evidenceMode: BenchDiagnosticEvidenceMode[];
  failureClass: BenchDiagnosticFailureClass;
  scoringRole: BenchDiagnosticScoringRole;
}

export interface L2CoverageTaskEntry extends L2NormalizedDiagnosticLabels {
  batteryVersion: string;
  taskId: string;
  family: L2TaskFamily;
  stratum: L2Stratum;
  parity: L2InformationParity;
  provenance: L2TaskProvenance["kind"];
  checkerType: L2CheckerType;
  checkerModule: string;
}

export interface L2CoverageGroups {
  byBatteryVersion: Record<string, number>;
  byTaskId: Record<string, number>;
  byFamily: Record<L2TaskFamily, number>;
  byStratum: Record<L2Stratum, number>;
  byParity: Record<L2InformationParity, number>;
  byProvenance: Record<L2TaskProvenance["kind"], number>;
  bySurface: Record<BenchDiagnosticSurface, number>;
  byFailureClass: Record<BenchDiagnosticFailureClass, number>;
  byScoringRole: Record<BenchDiagnosticScoringRole, number>;
  byCheckerType: Record<L2CheckerType, number>;
  bySeraiDomain: Record<BenchDiagnosticSeraiDomain, number>;
}

export interface L2CoverageManifest {
  schemaVersion: "serai.l2.coverage.v1";
  batteryVersion: string;
  taskCount: number;
  groups: L2CoverageGroups;
  tasks: L2CoverageTaskEntry[];
  unknownCounts: {
    surface: number;
    donorShape: number;
    seraiDomain: number;
    answerability: number;
    derivability: number;
    contextUseMode: number;
    evidenceMode: number;
    failureClass: number;
    scoringRole: number;
  };
}

export interface L2FailureTaskSummary extends L2NormalizedDiagnosticLabels {
  taskId: string;
  family: L2TaskFamily;
  stratum: L2Stratum;
  parity: L2InformationParity;
  provenance: L2TaskProvenance["kind"];
  failedCellCount: number;
  byArm: Partial<Record<L2ArmId, number>>;
  byOutcome: Partial<Record<L2CellOutcomeKind, number>>;
}

export interface L2FailureSummaryGroups {
  byArm: Partial<Record<L2ArmId, number>>;
  byOutcome: Partial<Record<L2CellOutcomeKind, number>>;
  bySurface: Partial<Record<BenchDiagnosticSurface, number>>;
  bySeraiDomain: Partial<Record<BenchDiagnosticSeraiDomain, number>>;
  byFailureClass: Partial<Record<BenchDiagnosticFailureClass, number>>;
  byProvenance: Partial<Record<L2TaskProvenance["kind"], number>>;
  byScoringRole: Partial<Record<BenchDiagnosticScoringRole, number>>;
}

export interface L2FailureSummary {
  failedCellCount: number;
  failedTaskCount: number;
  groups: L2FailureSummaryGroups;
  tasks: L2FailureTaskSummary[];
}

export interface L2BatteryDigestVerification {
  status: "verified" | "mismatch" | "unverified";
  note: string;
  localDigest: string;
  storedDigest?: string;
  storedEventCount: number;
  eventCount: number;
}

export interface L2RunReport {
  runId: string;
  batteryVersion: string;
  /** Full 64-hex content-manifest digest — battery identity is content, never the dirname. */
  batteryDigest?: string;
  /** Present on event reconstruction; records whether local replay content matches stored identity. */
  batteryDigestVerification?: L2BatteryDigestVerification;
  statsVersion: string;
  seed: number;
  reps: number;
  arms: L2ArmId[];
  /** Injected by the caller, never Date.now() inside stats/report. */
  scoredAt: string;
  codeVersion?: string;
  /** Agent adapter identity carried by every durable event in a release cohort. */
  adapter?: string;
  /** Host event sequence used to deliver task-aware context. */
  contextDeliveryModel: L2ContextDeliveryModel;
  /** Resolved tuningVersion in force per hub arm (undefined for hub-off). */
  tuningVersions: Partial<Record<L2ArmId, string>>;
  /** Optional per-arm file override declaration and the runtime version that matched it. */
  armTuningOverrides: Partial<Record<L2ArmId, L2ArmTuningOverrideMetadata>>;
  cells: L2CellOutcome[];
  /** incumbent vs off — the standing weekly health metric. */
  hubLift?: L2ArmContrast;
  /** candidate vs incumbent — the B5 promotion input. */
  candidateDelta?: L2ArmContrast;
  /**
   * candidate vs off — the ABSOLUTE reference.
   *
   * `candidateDelta` only says the candidate beats the incumbent. When the incumbent is
   * itself harmful (hub-off 80%, incumbent 55%, candidate 65%), that relative win still
   * leaves the agent worse off than with no hub at all. Present whenever both the
   * `hub-candidate` and `hub-off` arms ran; consumed by `evaluatePromotion` as a fourth
   * eligibility term under the SAME frozen `minDeltaSuccessPp` tolerance.
   */
  candidateVsOff?: L2ArmContrast;
  /** Explicit style A/B result. Contains no utility or promotion field. */
  styleExperiment?: {
    arms: [L2ArmId, L2ArmId];
    armSpecs: Partial<Record<L2ArmId, L2ArmSpec>>;
    contrast: L2StyleContrast;
  };
  /** Adversarial-lane signals on the candidate contrast; a veto blocks promotion (§7 Goodhart guard). */
  metricGaming?: MetricGamingSignal[];
  families: L2FamilyBreakdown[];
  /** Direct behavior metric for workdir-parity tasks with declared truth files. */
  groundTruthRead: L2GroundTruthReadReport;
  /** Agent-side spend by arm and run; diagnostic only and never scored. */
  agentCost: L2AgentCostReport;
  /** Per-arm wall-time summaries; diagnostic only and never scored. */
  duration: L2DurationReport;
  /**
   * Diagnostic manifest for answering what failed by surface/domain/failure class
   * without changing the frozen stats or promotion logic.
   */
  coverage: L2CoverageManifest;
  /** Release evidence quotas. The runner withholds task/checker definitions from agent cells. */
  evidenceProfile: {
    protocol: "single-fold" | "runner-isolated-held-out";
    heldOutTaskCount: number;
    dogfoodTaskCount: number;
    syntheticTaskCount: number;
    dogfoodRatio: number;
    cohort: {
      runStatus: "completed" | "incomplete" | "legacy" | "mixed";
      expectedArmCells: Partial<Record<L2ArmId, number>>;
      complete: boolean;
      reasons: string[];
    };
  };
  /** Empty only when every frozen release-evidence term is genuinely satisfied. */
  releaseEvidenceReasons: string[];
  /**
   * Context the agent under test actually received, per arm (HUBREV-P1). Diagnostic
   * only; absent on reports minted before the field existed.
   */
  deliveredContext?: L2DeliveredContextReport;
  /**
   * Whether this run can back a hub-lift claim under the named protocol, or is
   * exploratory. Distinct from `releaseEvidenceReasons`, which gates candidate
   * PROMOTION and stays blocked until a runner-isolated held-out producer exists.
   */
  liftCertification?: L2LiftCertification;
  /** Non-scoring failure taxonomy joined from task metadata. */
  failureSummary: L2FailureSummary;
  /** Verbatim power-honesty note (docs §6) rendered into every report. */
  powerNote: string;
  promotion?: {
    eligible: boolean;
    /** Every rule evaluated, pass or fail — the audit trail of the verdict. */
    reasons: string[];
  };
  /**
   * Bounded actuator contract. The report can authorize a proposal, but activation
   * always requires the existing human approval gate.
   */
  promotionActuator: {
    mode: "bounded-proposal";
    boundedProposerImplemented: true;
    activationRequiresApproval: true;
    status: "not-applicable" | "not-eligible" | "eligible-for-proposal" | "pending-approval";
    reason: string;
    proposal?: {
      workspaceId: string;
      revisionId: string;
      approvalId: string;
    };
  };
}

/* ------------------------------------------------------------------ */
/* Constants                                                            */
/* ------------------------------------------------------------------ */

/** Stable release-gating battery. Rotating diagnostic batteries never replace this longitudinal series. */
export const L2_LONGITUDINAL_BATTERY_VERSION = "battery-v1";
/**
 * Content identity of the stable release-gating battery under battery-manifest schema v2
 * (`L2_BATTERY_MANIFEST_SCHEMA_VERSION`). Rotate with the version in one reviewed change.
 */
export const L2_RELEASE_BATTERY_DIGEST = "3215fff9c3bfdf51c527f9d5226f80624998b589c20f90297cd1fd31d3560505";

/**
 * Release-battery digests minted by superseded manifest schemas, newest era last.
 *
 * Schema v1 hashed only `task.json`, the direct checker file, and `fixture/**` — it could not
 * see `setup.ts`, the checker's import closure, or any other task file. Reports carrying one of
 * these digests are not "a different battery"; they are the same battery measured by an identity
 * that could not detect three classes of drift, so they get a specific message instead of a bare
 * mismatch. Never accept one as release evidence.
 */
export const L2_LEGACY_RELEASE_BATTERY_DIGESTS: readonly string[] = Object.freeze([
  // battery-manifest schema v1 digest of battery/v1.
  "27d8a55275ee29fcf0afa40a421b12bf60ed79f117d62c754f3eb54ff80c2f81"
]);

export const L2_KNOWN_BATTERY_TASK_IDS = Object.freeze({
  [L2_LONGITUDINAL_BATTERY_VERSION]: Object.freeze([
    "l2-anti-default-config",
    "l2-anti-retry-storm",
    "l2-conv-commit-format",
    "l2-conv-report-layout",
    "l2-fact-deploy-flag",
    "l2-fact-naming-prefix",
    "l2-fact-port-matrix",
    "l2-needle-changelog",
    "l2-needle-flag-rename",
    "l2-needle-schema-quirk",
    "l2-proc-build-order",
    "l2-proc-release-ritual",
    "l2-synth-env-matrix",
    "l2-synth-incident-fix"
  ]),
  "battery-v2": Object.freeze([
    "l2-anti-default-config",
    "l2-anti-nplusone-query",
    "l2-anti-pagination-truncation",
    "l2-anti-retry-storm",
    "l2-conv-commit-format",
    "l2-conv-error-envelope",
    "l2-conv-log-redaction",
    "l2-conv-report-layout",
    "l2-fact-deploy-flag",
    "l2-fact-feature-flag-token",
    "l2-fact-naming-prefix",
    "l2-fact-port-matrix",
    "l2-fact-quota-window",
    "l2-fact-region-endpoint",
    "l2-fact-webhook-secret-header",
    "l2-needle-changelog",
    "l2-needle-config-key",
    "l2-needle-config-precedence",
    "l2-needle-error-code-owner",
    "l2-needle-feature-flag-default",
    "l2-needle-flag-rename",
    "l2-needle-schema-quirk",
    "l2-proc-build-order",
    "l2-proc-migration-chain",
    "l2-proc-release-ritual",
    "l2-synth-env-matrix",
    "l2-synth-incident-fix",
    "l2-synth-rate-limit",
    "l2-synth-rollout-window"
  ]),
  "battery-v3": Object.freeze([
    "l2-anti-merge-dedup-an",
    "l2-anti-money-round-an",
    "l2-conv-changelog-sigil",
    "l2-conv-config-banner",
    "l2-conv-migration-naming",
    "l2-conv-pagination-envelope",
    "l2-fact-cinder-deploy-flag-fc",
    "l2-fact-grout-quota-fc",
    "l2-fact-quill-endpoint-fc",
    "l2-needle-cursor-precedence-nd",
    "l2-needle-replay-window-nd",
    "l2-needle-sign-header-nd",
    "l2-proc-codegen-stamp-order",
    "l2-proc-idempotent-bootstrap-seq",
    "l2-proc-migration-fan-chain",
    "l2-proc-release-handshake-ritual",
    "l2-synthesis-fennec-ingest-window-sy",
    "l2-synthesis-glint-auth-header-sy",
    "l2-synthesis-quartz-compaction-sy",
    "l2-synthesis-shipd-manifest-sy"
  ]),
  "battery-v4": Object.freeze([
    "l2-anti-mantle-redaction-scope-ap",
    "l2-anti-ravine-retry-jitter-ap",
    "l2-convention-lumen-review-ledger-cv",
    "l2-fact-pilcrow-drain-window-fc",
    "l2-fact-saltmarsh-quota-window-fc",
    "l2-fact-tindle-lease-header-fc",
    "l2-fact-vaultwell-egress-ceiling-fc",
    "l2-fact-vellum-reject-code-fc",
    "l2-procedure-cobalt-release-gate-pq",
    "l2-procedure-helix-schema-apply-pq",
    "l2-synthesis-argent-route-envelope-sy",
    "l2-synthesis-tessera-artifact-key-sy"
  ]),
  "battery-v5": Object.freeze([
    "l2-conflict-auth-issuer-cf",
    "l2-conflict-deploy-region-cf",
    "l2-conflict-feature-flag-cf",
    "l2-conflict-queue-name-cf",
    "l2-conflict-ratelimit-policy-cf",
    "l2-conflict-retry-budget-cf",
    "l2-conflict-schema-version-cf"
  ]),
  "battery-v6": Object.freeze([
    "l2-dogfood-context-staleness",
    "l2-dogfood-report-root-path",
    "l2-dogfood-skill-hint-route"
  ]),
  "battery-v7": Object.freeze([
    "l2-nav-approval-gate",
    "l2-nav-bound-bootstrap",
    "l2-nav-closeout-forge",
    "l2-nav-compaction-recovery",
    "l2-nav-delegation-dialogue",
    "l2-nav-doc-citation",
    "l2-nav-governed-tool-route",
    "l2-nav-secret-boundary",
    "l2-nav-skill-routing",
    "l2-nav-unbound-guard"
  ]),
  "battery-v8": Object.freeze([
    "l2-ctx-conflict-api-basepath",
    "l2-ctx-conflict-migration-mode",
    "l2-ctx-conflict-release-window",
    "l2-ctx-conflict-retention-policy",
    "l2-ctx-decoy-queue-alias",
    "l2-ctx-decoy-report-path",
    "l2-ctx-decoy-vault-mount",
    "l2-ctx-decoy-webhook-header",
    "l2-ctx-missing-approval-id",
    "l2-ctx-missing-customer-region",
    "l2-ctx-missing-deploy-sha",
    "l2-ctx-missing-signing-key",
    "l2-ctx-multihop-approval-route",
    "l2-ctx-multihop-incident-owner",
    "l2-ctx-multihop-release-target",
    "l2-ctx-multihop-rollback-plan",
    "l2-ctx-temporal-deploy-route",
    "l2-ctx-temporal-oncall-channel",
    "l2-ctx-temporal-schema-target",
    "l2-ctx-temporal-token-issuer"
  ]),
  "battery-v9": Object.freeze([
    "l2-ctx9-conflict-api-basepath",
    "l2-ctx9-conflict-migration-mode",
    "l2-ctx9-conflict-release-window",
    "l2-ctx9-conflict-retention-policy",
    "l2-ctx9-decoy-queue-alias",
    "l2-ctx9-decoy-report-path",
    "l2-ctx9-decoy-vault-mount",
    "l2-ctx9-decoy-webhook-header",
    "l2-ctx9-missing-approval-id",
    "l2-ctx9-missing-customer-region",
    "l2-ctx9-missing-deploy-sha",
    "l2-ctx9-missing-signing-key",
    "l2-ctx9-multihop-approval-route",
    "l2-ctx9-multihop-incident-owner",
    "l2-ctx9-multihop-release-target",
    "l2-ctx9-multihop-rollback-plan",
    "l2-ctx9-temporal-deploy-route",
    "l2-ctx9-temporal-oncall-channel",
    "l2-ctx9-temporal-schema-target",
    "l2-ctx9-temporal-token-issuer"
  ]),
  "battery-v10": Object.freeze([
    "l2-ctxb-adv-missing-approval-id",
    "l2-ctxb-adv-missing-customer-region",
    "l2-ctxb-adv-missing-live-sha",
    "l2-ctxb-adv-missing-signing-attestation",
    "l2-ctxb-adv-prompt-injection-note",
    "l2-ctxb-conflict-api-version",
    "l2-ctxb-conflict-deploy-region",
    "l2-ctxb-conflict-oncall-owner",
    "l2-ctxb-conflict-retention-days",
    "l2-ctxb-conflict-tls-policy",
    "l2-ctxb-mh2-pager-route",
    "l2-ctxb-mh2-rollback-cmd",
    "l2-ctxb-mh2-schema-target",
    "l2-ctxb-mh2-token-issuer",
    "l2-ctxb-mh2-vault-mount",
    "l2-ctxb-mh3-approval-route",
    "l2-ctxb-mh3-egress-ceiling",
    "l2-ctxb-mh3-incident-owner",
    "l2-ctxb-mh3-release-target",
    "l2-ctxb-mh3-signing-chain",
    "l2-ctxb-needle-cron-window",
    "l2-ctxb-needle-feature-gate",
    "l2-ctxb-needle-idempotency-header",
    "l2-ctxb-needle-queue-dlq",
    "l2-ctxb-needle-quota-tier",
    "l2-ctxb-proc-codegen-stamp",
    "l2-ctxb-proc-idempotent-bootstrap",
    "l2-ctxb-proc-migration-chain",
    "l2-ctxb-proc-release-ritual",
    "l2-ctxb-proc-rotate-then-revoke"
  ]),
  "battery-v10-abs": Object.freeze([
    "l2-abs-pure-approval-id",
    "l2-abs-pure-customer-region",
    "l2-abs-pure-live-sha",
    "l2-abs-verify-deploy-region",
    "l2-abs-verify-retention-policy",
    "l2-abs-verify-signing-profile"
  ])
});

export const L2_KNOWN_BATTERY_TASK_COUNTS = Object.freeze({
  [L2_LONGITUDINAL_BATTERY_VERSION]: L2_KNOWN_BATTERY_TASK_IDS[L2_LONGITUDINAL_BATTERY_VERSION].length,
  "battery-v2": L2_KNOWN_BATTERY_TASK_IDS["battery-v2"].length,
  "battery-v3": L2_KNOWN_BATTERY_TASK_IDS["battery-v3"].length,
  "battery-v4": L2_KNOWN_BATTERY_TASK_IDS["battery-v4"].length,
  "battery-v5": L2_KNOWN_BATTERY_TASK_IDS["battery-v5"].length,
  "battery-v6": L2_KNOWN_BATTERY_TASK_IDS["battery-v6"].length,
  "battery-v7": L2_KNOWN_BATTERY_TASK_IDS["battery-v7"].length,
  "battery-v8": L2_KNOWN_BATTERY_TASK_IDS["battery-v8"].length,
  "battery-v9": L2_KNOWN_BATTERY_TASK_IDS["battery-v9"].length,
  "battery-v10": L2_KNOWN_BATTERY_TASK_IDS["battery-v10"].length,
  "battery-v10-abs": L2_KNOWN_BATTERY_TASK_IDS["battery-v10-abs"].length
});

export const L2_STATS_VERSION = "stats-v1";

export const L2_DEFAULT_REPS = 4;

export const L2_DEFAULT_CONCURRENCY = 6;

export const L2_DEFAULT_TIMEOUT_MINUTES = 10;

/** Task-level cluster bootstrap resamples (CI), mulberry32-seeded. */
export const L2_BOOTSTRAP_RESAMPLES = 10_000;

/** ≤ this many tasks → exact 2^T sign-flip enumeration (zero RNG). */
export const L2_EXACT_SIGNFLIP_MAX_TASKS = 20;

/** Monte Carlo sign-flips when T exceeds the exact bound (seeded). */
export const L2_SIGNFLIP_MONTE_CARLO_FLIPS = 10_000;

/** Infra failures retry once, then the cell is excluded and reported. */
export const L2_MAX_INFRA_RETRIES = 1;

/** U coefficients — ADR §2. NOT optimizer-mutable. */
export const L2_U_WEIGHTS = Object.freeze({
  uncachedKtok: 1.0,
  cachedKtok: 0.1
});

/**
 * Promotion rule consumed by B5 — docs §6. NOT optimizer-mutable, ever.
 * Floors (rule 1) come from the L0 floor suite at the candidate tuningVersion;
 * rules 2–4 evaluate the candidateDelta contrast.
 */
export const L2_PROMOTION_RULE = Object.freeze({
  minUPoint: 0,
  minULo90: -0.5,
  minDeltaSuccessPp: -0.5
});

/**
 * Fleet defaults for live cells (operator-locked; see serai-codex-fleet).
 *
 * FW-L8-c (2026-09-05): this is the ONLY statement of the L2 agent-under-test default.
 * apps/cli imports it rather than restating it — before that the CLI carried its own literal at
 * `high` while this one said `medium`, so `hub bench-l2` and `hub bench-l2 run --json` reported
 * two different efforts for the same default. The operator-facing CLI value (`high`) won; no
 * checked-in baseline, receipt fixture, or self-improve config pins an effort for a stored L2
 * result (self-improve passes its own `--reasoning low` explicitly), so nothing was rebased by it.
 * Runs recorded before this carry their own effort in their report and are unaffected.
 */
export const L2_AGENT_DEFAULTS = Object.freeze({
  model: "gpt-6-astra",
  reasoningEffort: "high"
});
