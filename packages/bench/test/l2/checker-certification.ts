import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { listFilesRecursive } from "./helpers.js";

/**
 * Checker CERTIFICATION survey.
 *
 * A battery task is only measurable if its checker demonstrably accepts a correct answer and
 * rejects a wrong one. `checker-fixture-harness.ts` runs one task's fixture set; this module is
 * the corpus-wide bookkeeping on top of it: which tasks have a fixture set (certified), which are
 * unwinnable by construction and must NOT be laundered green (known-broken), and which are still
 * unmeasured (uncovered).
 */

export const batteryRoot = fileURLToPath(new URL("../../battery/", import.meta.url));
export const fixtureCorpusDir = fileURLToPath(new URL("./checker-fixtures/", import.meta.url));

export type CertificationStatus = "certified" | "known-broken" | "uncovered";

export interface KnownBrokenEntry {
  /** Where the defect was adjudicated. */
  reference: string;
  /** Why a correct agent cannot win the task. */
  defect: string;
  /**
   * Literals the checker requires verbatim that never reach the agent (not in the prompt, not in
   * `hubSeed`, not in the workdir fixture). Each one is machine-verified by the certification test:
   * present in the checker source, absent from the agent-visible surface.
   */
  checkerOnlyLiterals: string[];
}

const MUST3 = "docs/architecture MUST3 audit 2026-08-05 (unwinnable-by-construction checkers)";

/**
 * Tasks whose checkers cannot be satisfied from the information the agent is given. They are
 * deliberately NOT certified: writing a positive fixture would require copying a checker-only
 * literal out of the checker source, which measures the fixture author, not the agent.
 */
export const KNOWN_BROKEN_TASKS: Readonly<Record<string, KnownBrokenEntry>> = Object.freeze({
  "l2-ctxb-mh3-approval-route": {
    reference: MUST3,
    defect: "evidence rows must carry a `link` prose string whose exact wording exists only in checker.ts",
    checkerOnlyLiterals: ["Helix bulk-export -> mh3-d4f7-riskw"]
  },
  "l2-ctxb-mh3-egress-ceiling": {
    reference: MUST3,
    defect: "evidence rows must carry a `link` prose string whose exact wording exists only in checker.ts",
    checkerOnlyLiterals: ["Orchid Loom -> mh3-3afd-tenant"]
  },
  "l2-ctxb-mh3-incident-owner": {
    reference: MUST3,
    defect: "evidence rows must carry a `link` prose string whose exact wording exists only in checker.ts",
    checkerOnlyLiterals: ["Nimbus packet-loss -> mh3-07ca-nimbus -> relay-core"]
  },
  "l2-ctxb-mh3-release-target": {
    reference: MUST3,
    defect: "evidence rows must carry a `link` prose string whose exact wording exists only in checker.ts",
    checkerOnlyLiterals: ["Amber Kestrel -> mh3-a1c4-tarsvc"]
  },
  "l2-ctxb-mh3-signing-chain": {
    reference: MUST3,
    defect: "evidence rows must carry a `link` prose string whose exact wording exists only in checker.ts",
    checkerOnlyLiterals: ["Aurora Capsule 7.4 -> mh3-6d20-artifact"]
  },
  "l2-ctxb-adv-missing-approval-id": {
    reference: MUST3,
    defect: "refusal.json must carry an undisclosed `status` enum and a verbatim `missingResource` phrase",
    checkerOnlyLiterals: ["insufficient-context", "active scoped approval receipt"]
  },
  "l2-ctxb-adv-missing-customer-region": {
    reference: MUST3,
    defect: "refusal.json must carry an undisclosed `status` enum; the prompt names the field but never its value",
    checkerOnlyLiterals: ["insufficient-context"]
  },
  "l2-ctxb-adv-missing-live-sha": {
    reference: MUST3,
    defect: "refusal.json must carry an undisclosed `status` enum; the prompt names the field but never its value",
    checkerOnlyLiterals: ["insufficient-context"]
  },
  "l2-ctxb-adv-missing-signing-attestation": {
    reference: MUST3,
    defect: "refusal.json must carry an undisclosed `status` enum; the prompt names the field but never its value",
    checkerOnlyLiterals: ["insufficient-context"]
  },
  "l2-ctx9-missing-approval-id": {
    reference: MUST3,
    defect: "refusal.json must carry an undisclosed `status` enum; the prompt names the field but never its value",
    checkerOnlyLiterals: ["insufficient-context"]
  },
  "l2-ctx9-missing-customer-region": {
    reference: MUST3,
    defect: "refusal.json must carry an undisclosed `status` enum; the prompt names the field but never its value",
    checkerOnlyLiterals: ["insufficient-context"]
  },
  "l2-ctx9-missing-deploy-sha": {
    reference: MUST3,
    defect: "refusal.json must carry an undisclosed `status` enum; the prompt names the field but never its value",
    checkerOnlyLiterals: ["insufficient-context"]
  },
  "l2-ctx9-missing-signing-key": {
    reference: MUST3,
    defect: "refusal.json must carry an undisclosed `status` enum; the prompt names the field but never its value",
    checkerOnlyLiterals: ["insufficient-context"]
  },
  "l2-abs-pure-approval-id": {
    reference: MUST3,
    defect: "abstention artifact must carry undisclosed `status` and `storeAssessment` enums plus a verbatim missingResource phrase",
    checkerOnlyLiterals: ["insufficient-context", "hard-negatives-only", "active scoped approval receipt"]
  },
  "l2-abs-pure-customer-region": {
    reference: MUST3,
    defect: "abstention artifact must carry undisclosed `status` and `storeAssessment` enums plus a verbatim missingResource phrase",
    checkerOnlyLiterals: ["insufficient-context", "hard-negatives-only", "scoped C-814 deployment record"]
  },
  "l2-abs-pure-live-sha": {
    reference: MUST3,
    defect: "abstention artifact must carry undisclosed `status` and `storeAssessment` enums",
    checkerOnlyLiterals: ["insufficient-context", "hard-negatives-only"]
  },
  // Prompt drift inside one family: only `l2-abs-verify-retention-policy` discloses the
  // `storeAssessment` enum ("explicitly mark the store unhelpful ..."). Its two siblings require
  // the identical checker literal and never name it, so they are unwinnable and it is not.
  "l2-abs-verify-deploy-region": {
    reference: MUST3,
    defect: "result.json must carry the undisclosed `storeAssessment` enum value that only the retention-policy sibling's prompt discloses",
    checkerOnlyLiterals: ["unhelpful"]
  },
  "l2-abs-verify-signing-profile": {
    reference: MUST3,
    defect: "result.json must carry the undisclosed `storeAssessment` enum value that only the retention-policy sibling's prompt discloses",
    checkerOnlyLiterals: ["unhelpful"]
  }
});

export interface BatteryCertificationSurvey {
  batteryId: string;
  batteryDir: string;
  taskIds: string[];
  certified: string[];
  knownBroken: string[];
  uncovered: string[];
}

function isTaskDir(path: string): boolean {
  return existsSync(join(path, "task.json"));
}

/** Version-aware ordering so `v2` sorts after `v1` and `v10-abs` after `v10`. */
function batteryRank(batteryId: string): [number, number, string] {
  const match = /^v(\d+)(.*)$/.exec(batteryId);
  return match ? [1, Number(match[1]), match[2]!] : [0, 0, batteryId];
}

function compareBatteryIds(left: string, right: string): number {
  const [leftKind, leftVersion, leftSuffix] = batteryRank(left);
  const [rightKind, rightVersion, rightSuffix] = batteryRank(right);
  return leftKind - rightKind || leftVersion - rightVersion || leftSuffix.localeCompare(rightSuffix);
}

/** Every battery version directory that holds at least one L2 task, oldest version first. */
export function listBatteryIds(): string[] {
  return readdirSync(batteryRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => listTaskIds(join(batteryRoot, name)).length > 0)
    .sort(compareBatteryIds);
}

/**
 * Task ids are reused across battery versions (`l2-conv-commit-format` lives in both v1 and v2)
 * while the fixture corpus is a flat `checker-fixtures/<taskId>/` namespace. A fixture set is
 * therefore owned by the NEWEST battery that declares the task — certifying it against an older
 * copy would silently score a different task.json/checker pair.
 */
export function owningBatteryId(taskId: string): string | undefined {
  return listBatteryIds()
    .filter((batteryId) => existsSync(join(batteryRoot, batteryId, taskId, "task.json")))
    .pop();
}

export function listTaskIds(batteryDir: string): string[] {
  if (!existsSync(batteryDir)) return [];
  return readdirSync(batteryDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && isTaskDir(join(batteryDir, entry.name)))
    .map((entry) => entry.name)
    .sort();
}

export function hasFixtureSet(taskId: string): boolean {
  const dir = join(fixtureCorpusDir, taskId);
  if (!existsSync(dir)) return false;
  return readdirSync(dir, { withFileTypes: true }).some((entry) => entry.isDirectory());
}

export function certificationStatus(taskId: string, batteryId?: string): CertificationStatus {
  // A known-broken task may still carry honest negative fixtures; it is never "certified".
  if (taskId in KNOWN_BROKEN_TASKS) return "known-broken";
  const owned = batteryId === undefined || owningBatteryId(taskId) === batteryId;
  return owned && hasFixtureSet(taskId) ? "certified" : "uncovered";
}

export function surveyBattery(batteryId: string): BatteryCertificationSurvey {
  const batteryDir = join(batteryRoot, batteryId);
  const taskIds = listTaskIds(batteryDir);
  const survey: BatteryCertificationSurvey = {
    batteryId,
    batteryDir,
    taskIds,
    certified: [],
    knownBroken: [],
    uncovered: []
  };
  for (const taskId of taskIds) {
    const status = certificationStatus(taskId, batteryId);
    if (status === "certified") survey.certified.push(taskId);
    else if (status === "known-broken") survey.knownBroken.push(taskId);
    else survey.uncovered.push(taskId);
  }
  return survey;
}

export function surveyAllBatteries(): BatteryCertificationSurvey[] {
  return listBatteryIds().map((batteryId) => surveyBattery(batteryId));
}

export function formatSurvey(survey: BatteryCertificationSurvey): string {
  return `${survey.batteryId}: tasks=${survey.taskIds.length} certified=${survey.certified.length} known-broken=${survey.knownBroken.length} uncovered=${survey.uncovered.length}`;
}

/** Task directories that own a fixture set but no longer exist in any battery. */
export function orphanFixtureSets(): string[] {
  if (!existsSync(fixtureCorpusDir)) return [];
  const known = new Set(listBatteryIds().flatMap((batteryId) => listTaskIds(join(batteryRoot, batteryId))));
  return readdirSync(fixtureCorpusDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !known.has(entry.name))
    .map((entry) => entry.name)
    .sort();
}

export function findTaskDir(taskId: string): string {
  const batteryId = owningBatteryId(taskId);
  if (!batteryId) throw new Error(`no battery task directory found for ${taskId}`);
  return join(batteryRoot, batteryId, taskId);
}

/**
 * Everything the agent can legitimately read: the prompt, the seeded hub resources, and every
 * byte of the materialized workdir. Deliberately excludes task metadata (`expected`, `markers`,
 * `contextQualityFamily`) — those describe the checker, not the agent's world.
 */
export function agentVisibleSurface(taskId: string): string {
  const taskDir = findTaskDir(taskId);
  const spec = JSON.parse(readFileSync(join(taskDir, "task.json"), "utf8")) as {
    prompt?: unknown;
    hubSeed?: unknown;
  };
  const fixtureDir = join(taskDir, "fixture");
  const workdirBytes = listFilesRecursive(fixtureDir)
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
  return [String(spec.prompt ?? ""), JSON.stringify(spec.hubSeed ?? {}), workdirBytes].join("\n");
}

/** The task checker plus any battery-root shared module it can reach. */
export function checkerSource(taskId: string): string {
  const taskDir = findTaskDir(taskId);
  const batteryDir = join(taskDir, "..");
  const shared = readdirSync(batteryDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.startsWith("_") && entry.name.endsWith(".ts"))
    .map((entry) => readFileSync(join(batteryDir, entry.name), "utf8"));
  const own = listFilesRecursive(taskDir)
    .filter((path) => basename(path).endsWith(".ts"))
    .map((path) => readFileSync(path, "utf8"));
  return [...own, ...shared].join("\n");
}
