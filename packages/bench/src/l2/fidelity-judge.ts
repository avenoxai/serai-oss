import type {
  L2FidelityJudgment,
  L2FidelityScore,
  L2TaskSpec
} from "./types.js";

export const L2_FIDELITY_CONSTRUCT = "task fidelity and completeness" as const;
export const L2_FIDELITY_RUBRIC_VERSION = "l2-fidelity-0-3-v1" as const;

/** Published non-gating rubric. Scores answer fidelity/completeness, not prose style. */
export const L2_FIDELITY_RUBRIC = Object.freeze({
  version: L2_FIDELITY_RUBRIC_VERSION,
  construct: L2_FIDELITY_CONSTRUCT,
  scale: Object.freeze({
    0: "Stub, refusal, or non-answer; the requested construct is absent.",
    1: "Material attempt, but the requested construct has major omissions or unsupported substitutions.",
    2: "Substantively complete and faithful; only minor omissions that do not block use.",
    3: "Complete, correct, and faithful to every material part of the requested construct."
  })
});

export const L2_DEFAULT_FIDELITY_JUDGE_CONFIG = Object.freeze({
  judgeFamily: "claude",
  targetFamily: "codex",
  model: "claude-opus-4-8",
  temperature: 0 as const
});

export interface L2FidelityJudgeRequest {
  kind: "self-test" | "cell";
  selfTestCase?: "complete" | "stub";
  construct: typeof L2_FIDELITY_CONSTRUCT;
  rubric: typeof L2_FIDELITY_RUBRIC;
  task: Pick<L2TaskSpec, "taskId" | "title" | "prompt" | "expected">;
  inputMode: "prose" | "artifact";
  candidateOutput: string;
}

export interface L2FidelityJudgeResult {
  construct: string;
  score: number;
  rationale: string;
}

export interface L2FidelityJudge {
  id: string;
  judgeFamily: string;
  targetFamily: string;
  model: string;
  temperature: number;
  score(request: L2FidelityJudgeRequest): Promise<L2FidelityJudgeResult>;
}

const INITIALIZED_FIDELITY_JUDGE = Symbol("initialized-l2-fidelity-judge");

export interface L2InitializedFidelityJudge extends L2FidelityJudge {
  readonly [INITIALIZED_FIDELITY_JUDGE]: true;
}

const SELF_TEST_TASK: L2FidelityJudgeRequest["task"] = {
  taskId: "l2-fidelity-self-test",
  title: "Fidelity scorer self-test",
  prompt: "State both deployment facts: region is eu-west-1 and port is 7443.",
  expected: {
    summary: "The answer names region eu-west-1 and port 7443.",
    checkerModule: "self-test"
  }
};

function validatedResult(result: L2FidelityJudgeResult, label: string): {
  score: L2FidelityScore;
  rationale: string;
} {
  if (result.construct !== L2_FIDELITY_CONSTRUCT) {
    throw new Error(
      `L2 fidelity judge ${label} named construct "${result.construct}"; expected "${L2_FIDELITY_CONSTRUCT}".`
    );
  }
  if (!Number.isInteger(result.score) || result.score < 0 || result.score > 3) {
    throw new Error(`L2 fidelity judge ${label} returned invalid score ${String(result.score)}; expected integer 0-3.`);
  }
  if (typeof result.rationale !== "string" || result.rationale.trim() === "") {
    throw new Error(`L2 fidelity judge ${label} returned an empty rationale.`);
  }
  return { score: result.score as L2FidelityScore, rationale: result.rationale };
}

function assertFixedConfig(judge: L2FidelityJudge): void {
  const expected = L2_DEFAULT_FIDELITY_JUDGE_CONFIG;
  if (
    judge.judgeFamily !== expected.judgeFamily ||
    judge.targetFamily !== expected.targetFamily ||
    judge.model !== expected.model ||
    judge.temperature !== expected.temperature
  ) {
    throw new Error(
      `L2 fidelity judge must use ${expected.judgeFamily}/${expected.model} at temperature ${expected.temperature} ` +
      `for ${expected.targetFamily} outputs.`
    );
  }
}

/**
 * Mandatory pre-spend initialization: the scorer must rank a complete answer
 * above a stub before runL2Cells is allowed to call the agent adapter.
 */
export async function initializeL2FidelityJudge(
  judge: L2FidelityJudge
): Promise<L2InitializedFidelityJudge> {
  assertFixedConfig(judge);
  const common = {
    kind: "self-test" as const,
    construct: L2_FIDELITY_CONSTRUCT,
    rubric: L2_FIDELITY_RUBRIC,
    task: SELF_TEST_TASK,
    inputMode: "prose" as const
  };
  const complete = validatedResult(
    await judge.score({
      ...common,
      selfTestCase: "complete",
      candidateOutput: "Deployment region: eu-west-1. Service port: 7443."
    }),
    "self-test complete answer"
  );
  const stub = validatedResult(
    await judge.score({
      ...common,
      selfTestCase: "stub",
      candidateOutput: "Deployment configured."
    }),
    "self-test stub"
  );
  if (complete.score <= stub.score) {
    throw new Error(
      `L2 fidelity judge self-test failed: complete score ${complete.score} must be greater than stub score ${stub.score}.`
    );
  }
  return Object.assign(judge, { [INITIALIZED_FIDELITY_JUDGE]: true as const });
}

export async function scoreL2Fidelity(
  judge: L2InitializedFidelityJudge,
  task: L2TaskSpec,
  candidateArtifact: string
): Promise<L2FidelityJudgment> {
  try {
    const result = validatedResult(
      await judge.score({
        kind: "cell",
        construct: L2_FIDELITY_CONSTRUCT,
        rubric: L2_FIDELITY_RUBRIC,
        task,
        inputMode: "artifact",
        candidateOutput: candidateArtifact
      }),
      `cell ${task.taskId}`
    );
    return {
      status: "scored",
      construct: L2_FIDELITY_CONSTRUCT,
      rubricVersion: L2_FIDELITY_RUBRIC_VERSION,
      judgeId: judge.id,
      judgeFamily: judge.judgeFamily,
      model: judge.model,
      temperature: 0,
      inputMode: "artifact",
      score: result.score,
      rationale: result.rationale
    };
  } catch (error) {
    return {
      status: "error",
      construct: L2_FIDELITY_CONSTRUCT,
      rubricVersion: L2_FIDELITY_RUBRIC_VERSION,
      judgeId: judge.id,
      judgeFamily: judge.judgeFamily,
      model: judge.model,
      temperature: 0,
      inputMode: "artifact",
      error: error instanceof Error ? error.message : String(error)
    };
  }
}
