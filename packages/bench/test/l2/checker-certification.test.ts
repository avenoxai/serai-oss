import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  fixtureSetUsesSymlinks,
  runCheckerFixtureSet,
  symlinkFixturesUnverifiableHere
} from "./checker-fixture-harness.js";
import {
  KNOWN_BROKEN_TASKS,
  agentVisibleSurface,
  batteryRoot,
  certificationStatus,
  checkerSource,
  findTaskDir,
  formatSurvey,
  hasFixtureSet,
  listBatteryIds,
  listTaskIds,
  orphanFixtureSets,
  surveyAllBatteries,
  surveyBattery
} from "./checker-certification.js";

/**
 * Certification floors. These are a RATCHET, not a pin: a lane that certifies more tasks raises
 * the floor, a lane that silently drops a fixture set fails. Batteries absent from the map are
 * allowed to be at zero.
 */
const CERTIFIED_FLOOR: Readonly<Record<string, number>> = Object.freeze({
  v2: 4,
  v9: 16,
  v10: 21,
  "v10-abs": 1
});

const TOTAL_CERTIFIED_FLOOR = 42;

/**
 * Fixture sets that predate the certification harness and are still one-sided (exploit-only, or
 * positive-only). They are grandfathered out of the two-sided requirement, NOT out of the
 * fixture run. The list is asserted never to grow.
 */
const ONE_SIDED_LEGACY_SETS: readonly string[] = ["l2-fact-naming-prefix"];

const allSurveys = surveyAllBatteries();
const certifiedTasks = allSurveys
  .flatMap((survey) => survey.certified.map((taskId) => ({ batteryId: survey.batteryId, taskId })))
  .sort((left, right) => left.taskId.localeCompare(right.taskId));
const fixtureBearingKnownBroken = allSurveys
  .flatMap((survey) => survey.knownBroken.map((taskId) => ({ batteryId: survey.batteryId, taskId })))
  .filter(({ taskId }) => hasFixtureSet(taskId))
  .sort((left, right) => left.taskId.localeCompare(right.taskId));

// A fixture set with a symlink step cannot be materialized on a Windows host that refuses
// symlinks. There, and only there, its run is reported as skipped rather than failing in setup.
const symlinkCertifiedTasks = certifiedTasks.filter(({ taskId }) => fixtureSetUsesSymlinks(findTaskDir(taskId)));

async function assertCertifiedFixtureSet({ taskId }: (typeof certifiedTasks)[number]): Promise<void> {
  const run = await runCheckerFixtureSet(findTaskDir(taskId));

  expect(run.results.length).toBeGreaterThan(0);
  for (const result of run.results) {
    expect(
      `${result.fixture.directoryName}=${result.success ? "pass" : "fail"}`,
      result.evidence.join(" | ")
    ).toBe(`${result.fixture.directoryName}=${result.fixture.expectedSuccess ? "pass" : "fail"}`);
  }
}

describe("checker certification corpus", () => {
  it("discovers battery task directories to survey", () => {
    const batteryIds = listBatteryIds();
    expect(batteryIds.length).toBeGreaterThan(0);
    expect(batteryIds).toContain("v9");
    expect(batteryIds).toContain("v10");
    for (const batteryId of batteryIds) {
      expect(listTaskIds(join(batteryRoot, batteryId)).length).toBeGreaterThan(0);
    }
  });

  it.each(certifiedTasks.filter((task) => !symlinkCertifiedTasks.includes(task)))(
    "certifies $batteryId/$taskId: the checker accepts every positive and rejects every negative",
    assertCertifiedFixtureSet
  );

  it.skipIf(symlinkFixturesUnverifiableHere()).each(symlinkCertifiedTasks)(
    "certifies $batteryId/$taskId: the checker accepts every positive and rejects every negative",
    assertCertifiedFixtureSet
  );

  it("splits the certified sets by symlink use without dropping one", () => {
    expect(symlinkCertifiedTasks.map(({ taskId }) => taskId)).toContain("l2-fact-naming-prefix");
    for (const task of symlinkCertifiedTasks) expect(certifiedTasks).toContain(task);
  });

  it.each(certifiedTasks.filter(({ taskId }) => !ONE_SIDED_LEGACY_SETS.includes(taskId)))(
    "certification of $taskId is two-sided (accepts and rejects)",
    async ({ taskId }) => {
      const run = await runCheckerFixtureSet(findTaskDir(taskId));
      const accepted = run.results.filter((result) => result.success);
      const rejected = run.results.filter((result) => !result.success);

      // A one-sided fixture set proves nothing: a checker that always fails would satisfy
      // negatives alone, and a checker that always passes would satisfy positives alone.
      expect(accepted.length, `${taskId} has no accepted fixture`).toBeGreaterThan(0);
      expect(rejected.length, `${taskId} has no rejected fixture`).toBeGreaterThan(0);
      for (const result of rejected) expect(result.evidence.length).toBeGreaterThan(0);
    }
  );

  it("keeps the grandfathered one-sided fixture sets from growing", () => {
    expect(ONE_SIDED_LEGACY_SETS.length).toBeLessThanOrEqual(1);
    for (const taskId of ONE_SIDED_LEGACY_SETS) {
      expect(certifiedTasks.some((entry) => entry.taskId === taskId)).toBe(true);
    }
  });
});

describe("known-broken battery tasks", () => {
  it("names every known-broken task in a real battery and never marks it certified", () => {
    for (const taskId of Object.keys(KNOWN_BROKEN_TASKS)) {
      expect(() => findTaskDir(taskId), `${taskId} is not a battery task`).not.toThrow();
      expect(certificationStatus(taskId)).toBe("known-broken");
    }
  });

  it.each(Object.entries(KNOWN_BROKEN_TASKS))(
    "%s is unwinnable: every declared literal lives in the checker and nowhere the agent can read",
    (taskId, entry) => {
      const checker = checkerSource(taskId);
      const surface = agentVisibleSurface(taskId);

      expect(entry.checkerOnlyLiterals.length).toBeGreaterThan(0);
      expect(entry.reference.length).toBeGreaterThan(0);
      expect(entry.defect.length).toBeGreaterThan(0);
      for (const literal of entry.checkerOnlyLiterals) {
        expect(checker, `${taskId}: '${literal}' is not required by the checker`).toContain(literal);
        expect(surface, `${taskId}: '${literal}' IS reachable by the agent — re-adjudicate`).not.toContain(literal);
      }
    }
  );

  it.each(fixtureBearingKnownBroken)(
    "$taskId rejects a best-honest-attempt artifact built only from agent-visible material",
    async ({ taskId }) => {
      const run = await runCheckerFixtureSet(findTaskDir(taskId));
      const attempt = run.results.find((result) => result.fixture.name === "best-honest-attempt");

      expect(attempt, `${taskId} has no best-honest-attempt fixture`).toBeDefined();
      expect(attempt?.fixture.fixtureClass).toBe("negative");
      expect(attempt?.success).toBe(false);
      expect(attempt?.evidence.join(" ").length).toBeGreaterThan(0);
    }
  );

  it("no known-broken fixture set smuggles a checker-only literal into a fixture", async () => {
    const { readFileSync } = await import("node:fs");
    const { listFilesRecursive } = await import("./helpers.js");
    const { fixtureCorpusDir } = await import("./checker-certification.js");

    for (const [taskId, entry] of Object.entries(KNOWN_BROKEN_TASKS)) {
      if (!hasFixtureSet(taskId)) continue;
      const bytes = listFilesRecursive(join(fixtureCorpusDir, taskId))
        .filter((path) => !path.endsWith("expect.json"))
        .map((path) => readFileSync(path, "utf8"))
        .join("\n");
      for (const literal of entry.checkerOnlyLiterals) {
        expect(bytes, `${taskId} laundered '${literal}' into its fixture`).not.toContain(literal);
      }
    }
  });
});

describe("certification coverage ratchet", () => {
  it("reports coverage for every battery", () => {
    const lines = allSurveys.map((survey) => formatSurvey(survey));
    expect(lines.length).toBe(listBatteryIds().length);
    for (const survey of allSurveys) {
      expect(survey.certified.length + survey.knownBroken.length + survey.uncovered.length).toBe(
        survey.taskIds.length
      );
    }
    // Emitted so the gap is readable in CI output rather than only assertable.
    console.info(`checker certification coverage:\n${lines.join("\n")}`);
  });

  it.each(Object.entries(CERTIFIED_FLOOR))("battery %s stays at or above its certification floor", (batteryId, floor) => {
    const survey = surveyBattery(batteryId);
    expect(survey.certified.length, `${batteryId} regressed below its floor`).toBeGreaterThanOrEqual(floor);
    expect(survey.certified.length).toBeLessThanOrEqual(survey.taskIds.length);
  });

  it("total certified task count never regresses", () => {
    const total = allSurveys.reduce((sum, survey) => sum + survey.certified.length, 0);
    expect(total).toBeGreaterThanOrEqual(TOTAL_CERTIFIED_FLOOR);
  });

  it("statuses partition the corpus with no task counted twice", () => {
    const seen = new Set<string>();
    for (const survey of allSurveys) {
      for (const taskId of survey.taskIds) {
        const key = `${survey.batteryId}/${taskId}`;
        expect(seen.has(key), `${key} is enumerated twice`).toBe(false);
        seen.add(key);
      }
      const buckets = [survey.certified, survey.knownBroken, survey.uncovered];
      for (const [index, bucket] of buckets.entries()) {
        for (const other of buckets.slice(index + 1)) {
          expect(bucket.filter((taskId) => other.includes(taskId))).toEqual([]);
        }
      }
    }
  });

  it("has no fixture set for a task that no battery owns", () => {
    expect(orphanFixtureSets()).toEqual([]);
  });
});
