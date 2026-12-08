import type {
  L2ArmContrast,
  L2ArmId,
  L2CapsuleRenderer,
  L2CellOutcome,
  L2CellPromptDelivery,
  L2CellSessionStartDelivery,
  L2MeasuredSetup,
  L2SeedDeliveryMode,
  L2SessionStartTransport,
  L2TaskSpec
} from "./types.js";

/**
 * HUBREV-P1: the named protocol a hub-lift claim (hub-incumbent versus hub-off) is
 * certified under. A report either satisfies every term below and reads
 * `certifying`, or it is `exploratory` and says exactly which terms it missed.
 *
 * This is NOT the release certificate. `evaluateL2ReleaseEvidence` gates candidate
 * promotion and demands a runner-isolated held-out producer that does not exist yet
 * (`L2_RELEASE_PROTOCOL_UNIMPLEMENTED`, OSS-W1.10). A certifying lift run answers
 * "does the shipping hub help an agent"; it never authorizes a tuning promotion.
 */
export const L2_LIFT_CERTIFY_PROTOCOL = "serai-l2-lift.v1" as const;

/** Both endpoints of the lift contrast must run in the same report. */
export const L2_LIFT_CERTIFY_REQUIRED_ARMS: readonly L2ArmId[] = ["hub-off", "hub-incumbent"];

/**
 * Infra-failure cells are excluded from the contrast, so a run that loses many of
 * them measures a self-selected subset. Above this share of any arm's planned cells
 * the run is exploratory.
 */
export const L2_LIFT_CERTIFY_MAX_INFRA_FAILURE_RATE = 0.05;

const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface L2SizeSummary {
  /** Cells that carried the measurement. */
  n: number;
  mean: number | null;
  p50: number | null;
  min: number | null;
  max: number | null;
}

export interface L2ArmDeliveredContext {
  cells: number;
  /** Cells carrying a `promptDelivery` record; the summaries below cover only these. */
  measuredCells: number;
  renderers: Array<L2CellPromptDelivery["renderer"]>;
  /** The hub-injected prefix: what the hub added to the agent's first turn. */
  injectedChars: L2SizeSummary;
  injectedTokens: L2SizeSummary;
  /** The whole first-turn prompt: injection + arm preamble + task. */
  promptChars: L2SizeSummary;
  promptTokens: L2SizeSummary;
  /** How the installed SessionStart hook went for this arm's cells (shipping lane). */
  sessionStart: L2ArmSessionStartSummary;
}

export interface L2ArmSessionStartSummary {
  /** Cells whose promptDelivery carries a SessionStart record. */
  measuredCells: number;
  outcomes: Record<L2CellSessionStartDelivery["outcome"], number>;
  /** How the hook processes ran; `unreported` counts records that predate transport recording. */
  transports: Record<L2SessionStartTransport | "unreported", number>;
  /**
   * True when any measured SessionStart did not run on the built hub CLI bundle: tsx cold start
   * then counted against the hook deadline and host timeout, so `outcomes.degraded` and
   * `outcomes["host-timeout"]` are upper bounds of what the installed hook would produce.
   */
  outcomeCountsAreUpperBounds: boolean;
  /** Hook wall time: the tail is what a SessionStart deadline cuts. */
  wallMs: L2SizeSummary;
  /** Host-maintenance tokens the hook adapter appended after the handler render. */
  adapterAppendTokens: L2SizeSummary;
}

export interface L2DeliveredContextReport {
  role: "diagnostic-only";
  tokenEstimator: "countTokens(mixed)";
  perArm: Partial<Record<L2ArmId, L2ArmDeliveredContext>>;
}

type L2DeliveryAxis<T extends string> = T | "mixed" | "unmeasured" | "not-applicable";

export interface L2LiftCertification {
  protocol: typeof L2_LIFT_CERTIFY_PROTOCOL;
  status: "certifying" | "exploratory";
  /** Every unmet term. Empty exactly when `status` is `certifying`. */
  reasons: string[];
  /** The configuration the verdict read, for checking a run against its preregistration. */
  config: {
    arms: L2ArmId[];
    reps: number;
    seed: number;
    taskCount: number;
    adapter: string | null;
    codeVersion: string | null;
    batteryDigest: string | null;
    capsuleRenderer: L2DeliveryAxis<L2CapsuleRenderer>;
    seedDelivery: L2DeliveryAxis<L2SeedDeliveryMode>;
    tuningVersions: Partial<Record<L2ArmId, string>>;
    plannedCells: number;
    infraFailureCells: number;
    /**
     * What was measured (F8): the governing harness profile and its rules digest, the scratch
     * home, the surface. "mixed" when a replayed run's events disagree; null when not recorded.
     */
    measuredSetup: L2MeasuredSetup | "mixed" | null;
  };
  /** A lift certificate never authorizes promotion; `releaseEvidenceReasons` does. */
  promotionEvidence: "separate-release-certificate";
}

function round(value: number): number {
  return Number(value.toFixed(2));
}

function summarize(values: readonly number[]): L2SizeSummary {
  if (values.length === 0) return { n: 0, mean: null, p50: null, min: null, max: null };
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const p50 = sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
  return {
    n: sorted.length,
    mean: round(sorted.reduce((sum, value) => sum + value, 0) / sorted.length),
    p50: round(p50),
    min: sorted[0]!,
    max: sorted[sorted.length - 1]!
  };
}

/** Per-arm size of what the agent actually received, from the adapter-boundary measurement. */
export function summarizeL2DeliveredContext(
  cells: readonly L2CellOutcome[],
  arms: readonly L2ArmId[]
): L2DeliveredContextReport {
  const perArm: Partial<Record<L2ArmId, L2ArmDeliveredContext>> = {};
  for (const arm of arms) {
    const armCells = cells.filter((cell) => cell.arm === arm);
    const measured = armCells.flatMap((cell) => cell.promptDelivery ? [cell.promptDelivery] : []);
    const sessionStarts = measured.flatMap((delivery) => delivery.sessionStart ? [delivery.sessionStart] : []);
    perArm[arm] = {
      cells: armCells.length,
      measuredCells: measured.length,
      renderers: [...new Set(measured.map((delivery) => delivery.renderer))].sort(),
      injectedChars: summarize(measured.map((delivery) => delivery.injectedChars)),
      injectedTokens: summarize(measured.map((delivery) => delivery.injectedTokens)),
      promptChars: summarize(measured.map((delivery) => delivery.promptChars)),
      promptTokens: summarize(measured.map((delivery) => delivery.promptTokens)),
      sessionStart: {
        measuredCells: sessionStarts.length,
        outcomes: {
          rendered: sessionStarts.filter((entry) => entry.outcome === "rendered").length,
          degraded: sessionStarts.filter((entry) => entry.outcome === "degraded").length,
          "host-timeout": sessionStarts.filter((entry) => entry.outcome === "host-timeout").length
        },
        transports: {
          "hub-cli-bundle": sessionStarts.filter((entry) => entry.transport === "hub-cli-bundle").length,
          "tsx-source": sessionStarts.filter((entry) => entry.transport === "tsx-source").length,
          unreported: sessionStarts.filter((entry) => entry.transport === undefined).length
        },
        outcomeCountsAreUpperBounds: sessionStarts.some((entry) => entry.transport !== "hub-cli-bundle"),
        wallMs: summarize(sessionStarts.map((entry) => entry.wallMs)),
        adapterAppendTokens: summarize(sessionStarts.flatMap((entry) =>
          typeof entry.adapterAppendTokens === "number" ? [entry.adapterAppendTokens] : []
        ))
      }
    };
  }
  return { role: "diagnostic-only", tokenEstimator: "countTokens(mixed)", perArm };
}

function axis<T extends string>(values: ReadonlyArray<T | undefined>, applicable: boolean): L2DeliveryAxis<T> {
  if (!applicable) return "not-applicable";
  if (values.length === 0 || values.some((value) => value === undefined)) return "unmeasured";
  const distinct = new Set(values);
  return distinct.size === 1 ? [...distinct][0] as T : "mixed";
}

function identityIsPinned(value: string | undefined): boolean {
  const trimmed = value?.trim();
  return Boolean(trimmed && trimmed !== "mixed" && trimmed !== "dev" && trimmed !== "unknown" && !trimmed.includes(","));
}

export interface L2LiftCertificationInput {
  arms: readonly L2ArmId[];
  reps: number;
  seed: number;
  tasks: readonly Pick<L2TaskSpec, "taskId">[];
  cells: readonly L2CellOutcome[];
  adapter?: string;
  codeVersion?: string;
  batteryDigest?: string;
  runStatus?: "completed" | "incomplete" | "legacy" | "mixed";
  tuningVersions: Partial<Record<L2ArmId, string>>;
  hubLift?: Pick<L2ArmContrast, "tasksCompared">;
  measuredSetup?: L2MeasuredSetup | "mixed";
}

/**
 * Decide whether a report is a certifying hub-lift reading under
 * `L2_LIFT_CERTIFY_PROTOCOL`. Every term is evaluated so the report names all of
 * them at once; `certifying` means the reasons list is empty.
 */
export function evaluateL2LiftCertification(input: L2LiftCertificationInput): L2LiftCertification {
  const reasons: string[] = [];
  const arms = [...input.arms];
  const missingArms = L2_LIFT_CERTIFY_REQUIRED_ARMS.filter((arm) => !arms.includes(arm));
  if (missingArms.length > 0) {
    reasons.push(`lift contrast needs arms ${L2_LIFT_CERTIFY_REQUIRED_ARMS.join(" and ")}; missing ${missingArms.join(", ")}`);
  }

  // Delivery: every hubful cell that reached the agent must have read the shipping render
  // with shipping seed delivery. An unmeasured cell cannot certify what the agent read.
  const hubfulCells = input.cells.filter((cell) => cell.arm !== "hub-off");
  const scoredHubful = hubfulCells.filter((cell) => cell.outcome !== "infra-failure");
  const hubfulApplicable = arms.some((arm) => arm !== "hub-off");
  const renderedBy = (cell: L2CellOutcome): L2CapsuleRenderer | undefined => {
    const renderer = cell.promptDelivery?.renderer;
    return renderer === "shipping" || renderer === "runner-capsule" ? renderer : undefined;
  };
  const capsuleRenderer = axis(scoredHubful.map(renderedBy), hubfulApplicable);
  // A SessionStart that degraded or hit the host timeout rendered no retrieval, so there is
  // nothing to attribute: its cell is measured (the agent got what a real one gets) but carries
  // no seed-delivery record by construction.
  const rendersRetrieval = (cell: L2CellOutcome): boolean => {
    const outcome = cell.promptDelivery?.sessionStart?.outcome;
    return outcome === undefined || outcome === "rendered";
  };
  const seedDelivery = axis(scoredHubful.filter(rendersRetrieval).map((cell) => cell.seedDelivery?.mode), hubfulApplicable);
  const unrendered = scoredHubful.filter((cell) => !cell.promptDelivery || cell.promptDelivery.renderer === "none").length;
  if (unrendered > 0) {
    reasons.push(`${unrendered} scored hubful cell(s) carry no hub-injection record, so what the agent read is unobservable`);
  }
  const unreported = scoredHubful.filter((cell) => cell.promptDelivery?.renderer === "unreported").length;
  if (unreported > 0) {
    reasons.push(`${unreported} scored hubful cell(s) received an injection whose renderer was not reported`);
  }
  const runnerCapsule = scoredHubful.filter((cell) => cell.promptDelivery?.renderer === "runner-capsule").length;
  if (runnerCapsule > 0) {
    reasons.push(`${runnerCapsule} scored hubful cell(s) read the runner-capsule renderer, not the shipping SessionStart render`);
  }
  const unmeasuredSeed = scoredHubful.filter((cell) => !cell.seedDelivery && rendersRetrieval(cell)).length;
  if (unmeasuredSeed > 0) {
    reasons.push(`${unmeasuredSeed} scored hubful cell(s) carry no seed-delivery record`);
  }
  const rescued = scoredHubful.filter((cell) => cell.seedDelivery && cell.seedDelivery.mode !== "shipping").length;
  if (rescued > 0) {
    reasons.push(`${rescued} scored hubful cell(s) ran the oracle-diagnostic seed rescue`);
  }
  const untimedShipping = scoredHubful.filter((cell) => cell.promptDelivery?.renderer === "shipping" && !cell.promptDelivery.sessionStart).length;
  if (untimedShipping > 0) {
    reasons.push(
      `${untimedShipping} scored shipping cell(s) carry no SessionStart record (outcome, wall time), ` +
      "so a deadline or host timeout could have been hidden"
    );
  }
  const leakedOff = input.cells.filter((cell) =>
    cell.arm === "hub-off" && cell.promptDelivery && (cell.promptDelivery.renderer !== "none" || cell.promptDelivery.injectedChars > 0)
  ).length;
  if (leakedOff > 0) {
    reasons.push(`${leakedOff} hub-off cell(s) received a hub injection`);
  }

  // Cohort: the planned task x arm x rep grid, each coordinate exactly once.
  const plannedPerArm = input.tasks.length * input.reps;
  const taskIds = new Set(input.tasks.map((task) => task.taskId));
  const coordinates = new Set<string>();
  let duplicates = 0;
  let offGrid = 0;
  for (const cell of input.cells) {
    const coordinate = `${cell.taskId}:${cell.arm}:r${cell.rep}`;
    if (coordinates.has(coordinate)) duplicates += 1;
    coordinates.add(coordinate);
    if (!taskIds.has(cell.taskId) || !arms.includes(cell.arm) || !Number.isInteger(cell.rep) || cell.rep < 0 || cell.rep >= input.reps) {
      offGrid += 1;
    }
  }
  if (duplicates > 0) reasons.push(`${duplicates} duplicate cell coordinate(s)`);
  if (offGrid > 0) reasons.push(`${offGrid} cell(s) outside the planned task x arm x rep grid`);
  if (!Number.isInteger(input.reps) || input.reps < 1 || input.tasks.length === 0) {
    reasons.push(`planned grid is empty (tasks=${input.tasks.length}, reps=${input.reps})`);
  }
  let infraFailureCells = 0;
  for (const arm of arms) {
    const armCells = input.cells.filter((cell) => cell.arm === arm);
    if (armCells.length !== plannedPerArm) reasons.push(`${arm} observed ${armCells.length} cell(s); planned ${plannedPerArm}`);
    const infra = armCells.filter((cell) => cell.outcome === "infra-failure").length;
    infraFailureCells += infra;
    if (plannedPerArm > 0 && infra / plannedPerArm > L2_LIFT_CERTIFY_MAX_INFRA_FAILURE_RATE) {
      reasons.push(
        `${arm} infra-failure rate ${infra}/${plannedPerArm} exceeds ${L2_LIFT_CERTIFY_MAX_INFRA_FAILURE_RATE * 100}%`
      );
    }
  }
  if ((input.runStatus ?? "completed") !== "completed") reasons.push(`run status is ${input.runStatus}`);

  // Identity: one adapter, one commit, one battery content digest, one tuning per hub arm.
  const adapter = input.adapter?.trim() ? input.adapter.trim() : null;
  if (!adapter || adapter === "mixed" || adapter === "fake") {
    reasons.push(`adapter is ${adapter ?? "missing"}; a certifying run pins one real agent adapter`);
  }
  if (!identityIsPinned(input.codeVersion)) {
    reasons.push(`codeVersion is ${input.codeVersion?.trim() || "missing"}; a certifying run pins one commit`);
  } else {
    const code = input.codeVersion!.trim();
    const suffixes = code.split("+").slice(1);
    if (suffixes.includes("dirty")) {
      reasons.push(`codeVersion ${code} was built from uncommitted changes; a certifying run pins one commit`);
    }
    if (suffixes.includes("stale-dist")) {
      reasons.push(`codeVersion ${code} ran a @serai/core or @serai/bench dist not stamped as built from its current source; rebuild at the pinned commit`);
    }
    const unknown = suffixes.filter((suffix) => suffix !== "dirty" && suffix !== "stale-dist");
    if (unknown.length > 0) {
      reasons.push(`codeVersion ${code} carries unrecognized identity suffix(es) ${unknown.join(", ")}; a certifying run pins one commit`);
    }
  }
  if (typeof input.batteryDigest !== "string" || !SHA256_HEX.test(input.batteryDigest)) {
    reasons.push("battery content digest is missing or not a full sha256");
  }
  for (const arm of arms) {
    if (arm === "hub-off") continue;
    if (!identityIsPinned(input.tuningVersions[arm])) {
      reasons.push(`${arm} tuning version is ${input.tuningVersions[arm]?.trim() || "missing"}; a certifying run pins one per hub arm`);
    }
  }

  // Setup: which hub was measured. A hub arm's render depends on the governing profile's rules
  // and on what the agent's home holds, so a certifying run names both.
  if (hubfulApplicable) {
    if (input.measuredSetup === undefined) {
      reasons.push("measured setup is not recorded (governing harness profile, scratch home, surface); a certifying run pins it");
    } else if (input.measuredSetup === "mixed") {
      reasons.push("measured setup differs across the run's events; a certifying run measures one configuration");
    } else {
      if (!input.measuredSetup.harnessProfile) {
        reasons.push("no governing harness profile was recorded for the hub workspace; the shipping render was not pinned to one");
      }
      if (!input.measuredSetup.home.harness) {
        reasons.push(
          "the scratch home carried no current Serai harness install, so hub cells were told their harness is stale; " +
          "a certifying run measures a current install"
        );
      }
    }
  }

  if (!input.hubLift || input.hubLift.tasksCompared < 1) {
    reasons.push("hub lift contrast (hub-incumbent vs hub-off) compared no task");
  }

  return {
    protocol: L2_LIFT_CERTIFY_PROTOCOL,
    status: reasons.length === 0 ? "certifying" : "exploratory",
    reasons,
    config: {
      arms,
      reps: input.reps,
      seed: input.seed,
      taskCount: input.tasks.length,
      adapter,
      codeVersion: input.codeVersion?.trim() || null,
      batteryDigest: input.batteryDigest ?? null,
      capsuleRenderer,
      seedDelivery,
      tuningVersions: { ...input.tuningVersions },
      plannedCells: plannedPerArm * arms.length,
      infraFailureCells,
      measuredSetup: input.measuredSetup ?? null
    },
    promotionEvidence: "separate-release-certificate"
  };
}
