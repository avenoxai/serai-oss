import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CLI_TEST_COST_SECONDS } from "./cli-test-partition.mjs";
import { COST_THRESHOLD_SECONDS, costTable, fileCostsFromReports, packageTestPath, renderCostTable } from "./cli-test-costs.mjs";

const checkoutRoot = fileURLToPath(new URL("..", import.meta.url));
const tool = join(checkoutRoot, "scripts/cli-test-costs.mjs");
const at = Date.UTC(2026, 9, 3, 1, 2, 3);
const result = (file, seconds, start = at) => ({ name: `/work/serai/apps/cli/${file}`, startTime: start, endTime: start + seconds * 1000, status: "passed", assertionResults: [] });
const report = (results, extra = {}) => ({ success: true, startTime: at, testResults: results, ...extra });

describe("packageTestPath", () => {
  test("keeps the package-relative path of any checkout", () => {
    assert.equal(packageTestPath("/a/b/apps/cli/test/x.test.ts"), "test/x.test.ts");
    assert.equal(packageTestPath("/w/apps/cli/x/apps/cli/test/y.test.ts"), "test/y.test.ts");
    assert.equal(packageTestPath("C:\\w\\apps\\cli\\test\\z.test.ts"), "test/z.test.ts");
  });
  test("refuses a report entry outside apps/cli", () => {
    assert.throws(() => packageTestPath("/w/packages/core/test/x.test.ts"), /not an apps\/cli test file/u);
  });
});

describe("fileCostsFromReports and costTable", () => {
  test("a file at the 1.5 s threshold is listed, one just under keeps the default, values round to whole seconds", () => {
    const { seconds, passed, startTime } = fileCostsFromReports([report([
      result("test/fast.test.ts", 1.49), result("test/edge.test.ts", COST_THRESHOLD_SECONDS), result("test/slow.test.ts", 91.6), result("test/mid.test.ts", 20.4),
    ])]);
    assert.equal(passed, true);
    assert.equal(startTime, at);
    assert.deepEqual(costTable(seconds), { "test/edge.test.ts": 2, "test/mid.test.ts": 20, "test/slow.test.ts": 92 });
  });

  test("the shard reports of one sharded run merge; the earliest start dates the run; a red run is reported", () => {
    const { seconds, passed, startTime } = fileCostsFromReports([
      report([result("test/a.test.ts", 3)], { startTime: at + 5000 }),
      report([result("test/b.test.ts", 4)], { success: false }),
    ]);
    assert.deepEqual(Object.fromEntries(seconds), { "test/a.test.ts": 3, "test/b.test.ts": 4 });
    assert.equal(passed, false);
    assert.equal(startTime, at);
  });

  test("a file measured twice, a non-report and an empty report fail closed", () => {
    assert.throws(() => fileCostsFromReports([report([result("test/a.test.ts", 3)]), report([result("test/a.test.ts", 4)])]), /test\/a\.test\.ts appears in more than one/u);
    assert.throws(() => fileCostsFromReports([{ numTotalTests: 0 }]), /not a vitest JSON report/u);
    assert.throws(() => fileCostsFromReports([report([])]), /name no test files/u);
  });

  test("a file with no tests (span 0) is never listed", () => {
    const { seconds } = fileCostsFromReports([report([result("test/empty.test.ts", 0)])]);
    assert.deepEqual(costTable(seconds), {});
  });
});

describe("renderCostTable", () => {
  test("prints a frozen, sorted, evaluable table with the date and the command", async () => {
    const text = renderCostTable({ "test/a.test.ts": 3, "test/b.test.ts": 12 }, { date: "2026-10-03", command: "SERAI_CLI_TEST_SHARDS=1 pnpm test" });
    assert.match(text, /^\/\/ Scheduling hints from the complete CLI run of 2026-10-03 \(`SERAI_CLI_TEST_SHARDS=1 pnpm test`\), in seconds;/u);
    const module = await import(`data:text/javascript,${encodeURIComponent(text)}`);
    assert.deepEqual(module.CLI_TEST_COST_SECONDS, { "test/a.test.ts": 3, "test/b.test.ts": 12 });
    assert.ok(Object.isFrozen(module.CLI_TEST_COST_SECONDS));
  });
});

describe("the command line", () => {
  test("reads reports from disk and prints the block on stdout, the summary on stderr", () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-cli-costs-"));
    try {
      const first = join(dir, "r.json.shard-1");
      const second = join(dir, "r.json.shard-2");
      writeFileSync(first, JSON.stringify(report([result("test/a.test.ts", 7.2), result("test/tiny.test.ts", 0.3)])));
      writeFileSync(second, JSON.stringify(report([result("test/b.test.ts", 2)])));
      const run = spawnSync(process.execPath, [tool, "--command=pnpm test", first, second], { encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stderr, /3 files measured, 2 at or above 1\.5s/u);
      assert.match(run.stdout, /complete CLI run of 2026-10-03 \(`pnpm test`\)/u);
      assert.match(run.stdout, /"test\/a\.test\.ts": 7,\n {2}"test\/b\.test\.ts": 2\n\}\);/u);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("usage error without a report, failure on an unreadable one", () => {
    assert.equal(spawnSync(process.execPath, [tool], { encoding: "utf8" }).status, 2);
    const missing = spawnSync(process.execPath, [tool, join(tmpdir(), "serai-no-such-report.json")], { encoding: "utf8" });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /ENOENT/u);
  });
});

test("the checked-in table names its measured run and the generator", () => {
  const source = readFileSync(join(checkoutRoot, "scripts/cli-test-partition.mjs"), "utf8");
  assert.match(source, /\/\/ Scheduling hints from the complete CLI run of \d{4}-\d{2}-\d{2} \(`[^`]+`\), in seconds;\n\/\/ regenerate with scripts\/cli-test-costs\.mjs\./u);
  assert.ok(Object.values(CLI_TEST_COST_SECONDS).every(cost => Number.isInteger(cost) && cost >= 2), "listed hints are whole seconds above the default of 1");
});

// A suite that drives the real CLI through `runHub` (apps/cli/test/cli-subprocess-helpers.ts) pays
// for a process per call. Left at the default cost of 1 it is scheduled as if it were free, and the
// shard that receives it runs long. Every such suite the 2026-10-03 run measured with five or more
// call sites was at or above the listing threshold, so five is where a missing hint is an omission.
const SUBPROCESS_CALL_SITE_FLOOR = 5;
const RUN_HUB_IMPORT = /import\s*(?:type\s*)?\{[^}]*\brunHub\b[^}]*\}\s*from\s*["']\.\/cli-subprocess-helpers\.js["']/u;
function unhintedSubprocessSuites(sources, hints) {
  return [...sources]
    .filter(([file, source]) => RUN_HUB_IMPORT.test(source) && (source.match(/\brunHub\(/gu) ?? []).length >= SUBPROCESS_CALL_SITE_FLOOR && !Object.hasOwn(hints, file))
    .map(([file, source]) => `${file} (${source.match(/\brunHub\(/gu).length} runHub call sites)`)
    .sort();
}

describe("subprocess suites carry a cost hint", () => {
  const helperImport = 'import { parseJson, runHub } from "./cli-subprocess-helpers.js";\n';
  const calls = count => "await runHub([]);\n".repeat(count);

  test("a suite at the call-site floor with no hint is named; one below it, a hinted one and an in-process one are not", () => {
    const sources = new Map([
      ["test/at-floor.test.ts", helperImport + calls(SUBPROCESS_CALL_SITE_FLOOR)],
      ["test/heavy.test.ts", helperImport + calls(26)],
      ["test/below.test.ts", helperImport + calls(SUBPROCESS_CALL_SITE_FLOOR - 1)],
      ["test/hinted.test.ts", helperImport + calls(26)],
      // A local helper that happens to share the name spawns nothing the hints are about.
      ["test/in-process.test.ts", "const runHub = async () => ({});\n" + calls(40)],
      ["test/other-helper.test.ts", 'import { runHub } from "./some-other-helper.js";\n' + calls(40)],
      ["test/multiline.test.ts", 'import {\n  MULTI_COMMAND_TEST_TIMEOUT_MS,\n  runHub\n} from "./cli-subprocess-helpers.js";\n' + calls(6)],
      // `runHubHome` and `runHubish(` are different names.
      ["test/lookalike.test.ts", 'import { runHubHome } from "./cli-subprocess-helpers.js";\n' + "runHubish(runHubHome);\n".repeat(9)],
      ["test/empty.test.ts", ""],
    ]);
    assert.deepEqual(unhintedSubprocessSuites(sources, { "test/hinted.test.ts": 17 }), [
      "test/at-floor.test.ts (5 runHub call sites)",
      "test/heavy.test.ts (26 runHub call sites)",
      "test/multiline.test.ts (6 runHub call sites)",
    ]);
    assert.deepEqual(unhintedSubprocessSuites(new Map(), {}), []);
    // An inherited property name is not a hint.
    assert.deepEqual(unhintedSubprocessSuites(new Map([["toString", helperImport + calls(5)]]), {}), ["toString (5 runHub call sites)"]);
  });

  test("every apps/cli subprocess suite at the floor is listed in CLI_TEST_COST_SECONDS", () => {
    const directory = join(checkoutRoot, "apps/cli/test");
    const sources = new Map(readdirSync(directory).filter(name => name.endsWith(".test.ts")).sort()
      .map(name => [`test/${name}`, readFileSync(join(directory, name), "utf8")]));
    assert.ok(sources.size > 100, "the CLI suite directory was read");
    const subprocess = [...sources].filter(([, source]) => RUN_HUB_IMPORT.test(source));
    assert.ok(subprocess.length > 20, "the runHub import shape still matches the subprocess suites");
    assert.deepEqual(unhintedSubprocessSuites(sources, CLI_TEST_COST_SECONDS), [],
      "add a whole-second hint (about 0.67 s per runHub call site until measured) to CLI_TEST_COST_SECONDS in scripts/cli-test-partition.mjs");
    for (const file of ["test/trigger-register-owner.test.ts", "test/crew-create-governed.test.ts"]) {
      assert.ok(sources.has(file), `${file} still exists`);
      assert.ok(CLI_TEST_COST_SECONDS[file] >= 2, `${file} is scheduled above the default cost`);
    }
  });

  test("every hint names a suite that exists and the table stays sorted", () => {
    const directory = join(checkoutRoot, "apps/cli");
    const files = Object.keys(CLI_TEST_COST_SECONDS);
    for (const file of files) assert.doesNotThrow(() => readFileSync(join(directory, file)), `${file} is hinted but missing`);
    assert.deepEqual(files, [...files].sort((a, b) => a.localeCompare(b)), "scripts/cli-test-costs.mjs prints the table in this order");
  });
});
