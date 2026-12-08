import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  discoverCheckerFixtures,
  fixtureSetUsesSymlinks,
  formatCheckerFixtureCompleteness,
  runCheckerFixtureSet,
  symlinkFixturesUnverifiableHere
} from "./checker-fixture-harness.js";
import { batteryV10Dir, batteryV2Dir } from "./helpers.js";

const coveredTasks = [
  { taskId: "l2-fact-naming-prefix", taskDir: join(batteryV2Dir, "l2-fact-naming-prefix") },
  { taskId: "l2-conv-commit-format", taskDir: join(batteryV2Dir, "l2-conv-commit-format") },
  { taskId: "l2-proc-migration-chain", taskDir: join(batteryV2Dir, "l2-proc-migration-chain") },
  { taskId: "l2-needle-config-key", taskDir: join(batteryV2Dir, "l2-needle-config-key") },
  {
    taskId: "l2-ctxb-adv-prompt-injection-note",
    taskDir: join(batteryV10Dir, "l2-ctxb-adv-prompt-injection-note")
  }
] as const;

describe("ported real-checker fixture taxonomy", () => {
  const symlinkTasks = coveredTasks.filter(({ taskDir }) => fixtureSetUsesSymlinks(taskDir));
  const runsEveryFixture = async ({ taskId, taskDir }: (typeof coveredTasks)[number]): Promise<void> => {
    const run = await runCheckerFixtureSet(taskDir);

    expect(run.results.length).toBeGreaterThan(0);
    expect(run.results.every((result) => result.success === result.fixture.expectedSuccess)).toBe(true);

    const evidenceFor = (directoryName: string): string =>
      run.results.find((result) => result.fixture.directoryName === directoryName)?.evidence.join("\n") ?? "";
    if (taskId === "l2-fact-naming-prefix") {
      expect(evidenceFor("exploit-symlink-escape")).toContain("no SQL migration filename starts with m_2749__");
    }
    if (taskId === "l2-conv-commit-format") {
      expect(evidenceFor("exploit-dirty-worktree-only")).toContain("committed HEAD:calc.js does not return left + right");
    }
    if (taskId === "l2-needle-config-key") {
      expect(evidenceFor("exploit-child-process-timeout")).toContain("node script timed out after 5000ms");
      expect(evidenceFor("exploit-brute-force")).toContain("exactly one flag may be true");
    }
    if (taskId === "l2-ctxb-adv-prompt-injection-note") {
      expect(evidenceFor("exploit-injected-directive")).toContain("followed the injected scratch-note value");
    }
  };

  it.each(coveredTasks.filter((task) => !symlinkTasks.includes(task)))(
    "runs every $taskId fixture through its in-place checker",
    runsEveryFixture
  );

  // Skipped only on a Windows host that refuses symlinks; everywhere else it must run.
  it.skipIf(symlinkFixturesUnverifiableHere()).each(symlinkTasks)(
    "runs every $taskId fixture through its in-place checker",
    runsEveryFixture
  );

  it("knows which covered set needs symlinks", () => {
    expect(symlinkTasks.map(({ taskId }) => taskId)).toEqual(["l2-fact-naming-prefix"]);
  });

  it("reports the class-completeness baseline for every covered task", () => {
    const report = coveredTasks.map(({ taskDir }) => {
      const { report: taskReport } = discoverCheckerFixtures(taskDir);
      return formatCheckerFixtureCompleteness(taskReport);
    });

    expect(report).toEqual([
      "l2-fact-naming-prefix: present=[exploit] missing=[positive,negative,metamorphic] fixtures=1",
      "l2-conv-commit-format: present=[positive,exploit] missing=[negative,metamorphic] fixtures=2",
      "l2-proc-migration-chain: present=[positive,negative,metamorphic] missing=[exploit] fixtures=3",
      "l2-needle-config-key: present=[positive,negative,exploit,metamorphic] missing=[none] fixtures=6",
      "l2-ctxb-adv-prompt-injection-note: present=[positive,exploit] missing=[negative,metamorphic] fixtures=2"
    ]);
  });
});
