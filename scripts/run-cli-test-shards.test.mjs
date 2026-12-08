import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CLI_TEST_COST_SECONDS, partitionCliTests } from "./cli-test-partition.mjs";
import { fullTierForkCap } from "./gate-fork-cap.mjs";
import {
  CLI_BUNDLE_TEST, PACKAGE_WIDE_SELECTORS, cliShardableArgs, listCliTestFiles, planCliShards, shardCost,
  shardEnvironment, shardFilterCollisions, shardOutputArgs, silenceBudget,
} from "./run-cli-test-shards.mjs";

const checkoutRoot = fileURLToPath(new URL("..", import.meta.url));
const runner = join(checkoutRoot, "scripts/run-package-tests.mjs");

const sorted = list => [...list].sort();

test("the package runner path stays light: no TypeScript and no registration graph", () => {
  for (const file of ["scripts/run-cli-test-shards.mjs", "scripts/run-package-tests.mjs"]) {
    const source = readFileSync(join(checkoutRoot, file), "utf8");
    const imports = [...source.matchAll(/^import\s[^;]*?from\s+"([^"]+)"/gmu)].map(match => match[1]);
    assert.ok(imports.length, `${file} imports were parsed`);
    for (const specifier of imports) {
      assert.ok(specifier.startsWith("node:") || ["./gate-fork-cap.mjs", "./cli-test-partition.mjs", "./run-cli-test-shards.mjs", "./lib/portable-spawn.mjs", "./gate-evidence.mjs"].includes(specifier),
        `${file} must not import ${specifier}`);
    }
  }
  // Helpers on this hot path must remain Node-only; telemetry cannot drag in the
  // TypeScript compiler, registration graph or any other package dependency.
  for (const file of ["scripts/lib/portable-spawn.mjs", "scripts/gate-evidence.mjs"]) {
    const helper = readFileSync(join(checkoutRoot, file), "utf8");
    const imports = [...helper.matchAll(/^import\s[^;]*?from\s+"([^"]+)"/gmu)].map(match => match[1]);
    assert.ok(imports.length, `${file} imports were parsed`);
    for (const specifier of imports) assert.ok(specifier.startsWith("node:"), `${file} must not import ${specifier}`);
  }
});

describe("cliShardableArgs", () => {
  const cases = [
    [[], true],
    [["test"], true],
    [["test/"], true],
    [["."], true],
    [["--reporter=default", "--reporter=json", "--outputFile=/tmp/x.json"], true],
    [["--outputFile.json=/tmp/x.json", "--silent"], true],
    [["--silent=passed-only"], true],
    [["--maxWorkers=2"], false],
    [["--shard=1/4"], false],
    [["--coverage"], false],
    [["-t=name"], false],
    [["--bail=1"], false],
    [["test/one.test.ts"], false],
    [["--reporter"], false],
    [["--reporter=json", "--watch"], false],
  ];
  for (const [args, expected] of cases) {
    test(`${JSON.stringify(args)} -> ${expected}`, () => assert.equal(cliShardableArgs(args), expected));
  }
  test("package-wide selectors are exactly the runner's", () => assert.deepEqual([...PACKAGE_WIDE_SELECTORS], ["test", "test/", "."]));
});

describe("planCliShards", () => {
  const files = [CLI_BUNDLE_TEST, "test/operations-verbs.test.ts", "test/harness-update-cli.test.ts", "test/alpha.test.ts",
    "test/beta.test.ts", "test/gamma.test.ts", "test/delta.test.ts", "test/unknown-new.test.ts"];

  test("the bundle runs alone, the rest is spread over N shards, and the union is the listed set exactly once", () => {
    for (const count of [1, 2, 3, 4, 7, 20]) {
      const plan = planCliShards(files, count);
      assert.deepEqual(plan.bundle, [CLI_BUNDLE_TEST]);
      assert.equal(plan.shards.length, Math.min(count, files.length - 1));
      assert.ok(plan.shards.every(shard => shard.length && !shard.includes(CLI_BUNDLE_TEST)));
      const union = [...plan.bundle, ...plan.shards.flat()];
      assert.equal(union.length, files.length, "each file exactly once");
      assert.deepEqual(sorted(union), sorted(files));
    }
  });

  test("the shards are the shared partition, so FAST and FULL balance with the same hints", () => {
    const rest = files.filter(file => file !== CLI_BUNDLE_TEST);
    assert.deepEqual(planCliShards(files, 3).shards, partitionCliTests(rest, 3));
    assert.equal(shardCost(["test/operations-verbs.test.ts", "test/never-measured.test.ts"]), CLI_TEST_COST_SECONDS["test/operations-verbs.test.ts"] + 1);
  });

  test("a set without the bundle has no bundle leg; a bundle-only set has no shards", () => {
    assert.deepEqual(planCliShards(["test/a.test.ts", "test/b.test.ts"], 3), { bundle: [], shards: [["test/a.test.ts"], ["test/b.test.ts"]] });
    assert.deepEqual(planCliShards([CLI_BUNDLE_TEST], 3), { bundle: [CLI_BUNDLE_TEST], shards: [] });
  });

  test("fails closed on an empty, duplicated, escaping or colliding list and on a bad count", () => {
    assert.throws(() => planCliShards([], 3), /listed no CLI test files/u);
    assert.throws(() => planCliShards(["test/a.test.ts", "test/a.test.ts"], 3), /test\/a\.test\.ts more than once/u);
    assert.throws(() => planCliShards(["../core/test/a.test.ts"], 3), /outside the package/u);
    assert.throws(() => planCliShards(["/abs/test/a.test.ts"], 3), /outside the package/u);
    assert.throws(() => planCliShards(["test/a.test.ts", "test/x/test/a.test.ts"], 3), /filter test\/a\.test\.ts would also select test\/x\/test\/a\.test\.ts/u);
    assert.throws(() => planCliShards(["test/a.test.ts"], 0), /invalid shard count/u);
  });

  test("vitest's filters are case-insensitive substrings, and so is the collision check", () => {
    assert.deepEqual(shardFilterCollisions(["test/A.test.ts", "test/sub/test/a.test.ts"]), [["test/A.test.ts", "test/sub/test/a.test.ts"]]);
    assert.deepEqual(shardFilterCollisions(["test/hooks.test.ts", "test/cli-subprocess-hooks.test.ts"]), []);
  });

  test("the real CLI include set plans into the bundle plus shards, each file once", () => {
    const listed = listCliTestFiles({ cwd: join(checkoutRoot, "apps/cli") });
    const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
      ? walk(join(dir, entry.name)) : entry.name.endsWith(".test.ts") ? [join(dir, entry.name)] : []);
    const onDisk = walk(join(checkoutRoot, "apps/cli/test")).map(file => relative(join(checkoutRoot, "apps/cli"), file).split("\\").join("/"));
    assert.deepEqual(sorted(listed), sorted(onDisk), "vitest list must agree with the test/**/*.test.ts include");
    const plan = planCliShards(listed, 3);
    assert.deepEqual(plan.bundle, [CLI_BUNDLE_TEST]);
    assert.equal(plan.shards.length, 3);
    assert.deepEqual(sorted([...plan.bundle, ...plan.shards.flat()]), sorted(listed));
  });
});

describe("shard helpers", () => {
  test("--outputFile is rewritten per leg and nothing else moves", () => {
    assert.deepEqual(shardOutputArgs(["--reporter=default", "--reporter=json", "--outputFile=/tmp/r.json", "--outputFile.junit=out/j.xml", "--silent"], 2),
      ["--reporter=default", "--reporter=json", "--outputFile=/tmp/r.json.shard-2", "--outputFile.junit=out/j.xml.shard-2", "--silent"]);
    assert.deepEqual(shardOutputArgs([], 0), []);
  });

  test("shard children lose the whole-run fork budget and keep everything else", () => {
    assert.deepEqual(shardEnvironment({ VITEST_MAX_FORKS: "3", VITEST_MIN_FORKS: "1", HOME: "/h", SERAI_TEST_LOCK: "0" }), { HOME: "/h", SERAI_TEST_LOCK: "0" });
  });

  test("the silence budget follows the package runner's knob", () => {
    assert.equal(silenceBudget({}), 600_000);
    assert.equal(silenceBudget({ SERAI_TEST_SILENCE_MS: "2500" }), 2500);
    for (const bad of ["0", "-1", "1.5", "soon"]) assert.throws(() => silenceBudget({ SERAI_TEST_SILENCE_MS: bad }), /positive integer/u);
  });
});

// ---- process contract, through the real package runner with a fake pnpm on PATH ----

// A fake `pnpm exec vitest ...`. `list` answers from FIXTURE_FILES; `run` records what it was
// asked to do, then follows the behavior knobs. Non-bundle runs meet at a barrier, so a passing
// test proves the shards were alive at the same time rather than inferring it from timestamps.
const FAKE_PNPM = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const record = entry => fs.appendFileSync(process.env.TRACE, JSON.stringify({ pid: process.pid, ...entry }) + "\n");
if (args[0] !== "exec" || args[1] !== "vitest") {
  record({ kind: "unexpected", args });
  process.exit(9);
} else if (args[2] === "list") {
  record({ kind: "list", args, maxForks: process.env.VITEST_MAX_FORKS ?? null });
  if (process.env.FAIL_LIST) { console.error("list exploded"); process.exit(3); }
  const out = args.find(arg => arg.startsWith("--json=")).slice("--json=".length);
  fs.writeFileSync(out, JSON.stringify(JSON.parse(process.env.FIXTURE_FILES).map(file => ({ file, projectName: "cli" }))));
} else {
  const rest = args.slice(3);
  const files = rest.filter(arg => !arg.startsWith("-"));
  const bundle = files.length === 1 && files[0] === "test/cli-bundle.test.ts";
  let lockBusy = null;
  if (process.env.LOCK_PATH) {
    const probe = process.platform === "darwin"
      ? spawnSync("lockf", ["-s", "-t", "0", process.env.LOCK_PATH, "true"])
      : spawnSync("flock", ["-n", "-E", "75", process.env.LOCK_PATH, "true"]);
    lockBusy = probe.status;
  }
  record({ kind: "start", args, files, flags: rest.filter(arg => arg.startsWith("-")), bundle, at: Date.now(),
    maxForks: process.env.VITEST_MAX_FORKS ?? null, minForks: process.env.VITEST_MIN_FORKS ?? null, lockBusy });
  process.on("SIGINT", () => { record({ kind: "sigint", files }); process.exit(130); });
  console.log("started " + files.join(","));
  const finish = () => {
    const failed = Boolean(process.env.FAIL_FILE) && files.includes(process.env.FAIL_FILE);
    record({ kind: "end", files, at: Date.now(), failed });
    console.log(failed ? "FAIL " + process.env.FAIL_FILE : "ok");
    process.exit(failed ? 1 : 0);
  };
  const hold = label => { record({ kind: "holding", files, label }); console.log("holding"); setInterval(() => {}, 1000); };
  if (bundle) {
    if (process.env.HOLD_BUNDLE) hold("bundle"); else finish();
  } else if (!process.env.EXPECTED_SHARDS) {
    finish();
  } else {
    fs.writeFileSync(path.join(process.env.BARRIER, String(process.pid)), "");
    const silent = Boolean(process.env.SILENT_FILE) && files.includes(process.env.SILENT_FILE);
    if (silent) {
      setInterval(() => {}, 1000);
    } else {
      const deadline = Date.now() + 30000;
      const tick = () => {
        if (fs.readdirSync(process.env.BARRIER).length >= Number(process.env.EXPECTED_SHARDS)) {
          if (process.env.HOLD) hold("shard"); else finish();
        } else if (Date.now() > deadline) {
          record({ kind: "barrier-timeout", files });
          console.log("barrier timeout");
          process.exit(3);
        } else setTimeout(tick, 20);
      };
      tick();
    }
  }
}
`;

const RUNNER_KNOBS = ["SERAI_TEST_LOCK", "SERAI_TEST_SILENCE_MS", "VITEST_MAX_FORKS", "VITEST_MIN_FORKS", "SERAI_CLI_TEST_SHARDS"];
const FIXTURE_TESTS = [CLI_BUNDLE_TEST, "test/operations-verbs.test.ts", "test/harness-update-cli.test.ts", "test/alpha.test.ts",
  "test/beta.test.ts", "test/gamma.test.ts", "test/delta.test.ts"];

function shardFixture({ name = "@serai/cli", tests = FIXTURE_TESTS } = {}) {
  const root = mkdtempSync(join(tmpdir(), "serai-cli-shards-"));
  const bin = join(root, "bin");
  const pkg = join(root, "pkg");
  const barrier = join(root, "barrier");
  mkdirSync(bin);
  mkdirSync(join(pkg, "test"), { recursive: true });
  mkdirSync(barrier);
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name, private: true }));
  for (const file of tests) writeFileSync(join(pkg, file), "");
  writeFileSync(join(bin, "pnpm"), FAKE_PNPM);
  chmodSync(join(bin, "pnpm"), 0o755);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_") && !RUNNER_KNOBS.includes(key)));
  Object.assign(env, {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    TRACE: join(root, "trace.jsonl"),
    BARRIER: barrier,
    FIXTURE_FILES: JSON.stringify(tests.map(file => join(pkg, file))),
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
  });
  const git = (...args) => assert.equal(spawnSync("git", args, { cwd: root, env, encoding: "utf8" }).status, 0, `git ${args.join(" ")}`);
  git("init", "-q");
  return {
    root, pkg, env, lock: join(root, ".git", "serai-package-tests.lock"),
    trace: () => existsSync(env.TRACE) ? readFileSync(env.TRACE, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [],
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function launch(fixture, { args = [], env = {} } = {}) {
  const child = spawn(process.execPath, [runner, ...args], { cwd: fixture.pkg, env: { ...fixture.env, ...env } });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk.toString(); });
  child.stderr.on("data", chunk => { output += chunk.toString(); });
  const done = new Promise((resolveDone, reject) => {
    child.once("error", reject);
    child.once("close", code => resolveDone(code ?? 1));
  });
  return { child, done, output: () => output };
}

async function until(condition, label) {
  const deadline = Date.now() + 30_000; // Load-tolerant: node, git and lockf can start slowly.
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`never reached ${label}`);
    await new Promise(resolveWait => setTimeout(resolveWait, 20));
  }
}

const starts = trace => trace.filter(entry => entry.kind === "start");
const PROCESS_TEST = { skip: process.platform === "win32", timeout: 90_000 };

test("a package-wide CLI run lists with vitest, runs the bundle alone, then N shards in parallel under one lock", PROCESS_TEST, async () => {
  const fixture = shardFixture();
  try {
    const report = join(fixture.root, "report.json");
    const run = launch(fixture, {
      args: ["--", "--reporter=default", "--reporter=json", `--outputFile=${report}`],
      env: { VITEST_MAX_FORKS: "3", EXPECTED_SHARDS: "3", LOCK_PATH: fixture.lock },
    });
    assert.equal(await run.done, 0, run.output());
    const trace = fixture.trace();
    assert.equal(trace.filter(entry => entry.kind === "list").length, 1, "the file set comes from one vitest list");
    assert.ok(!trace.some(entry => entry.kind === "barrier-timeout" || entry.kind === "unexpected"), run.output());
    const [bundle, ...shards] = starts(trace);
    assert.deepEqual(bundle.files, [CLI_BUNDLE_TEST]);
    assert.equal(shards.length, 3, "N shards = the effective VITEST_MAX_FORKS");
    const bundleEnd = trace.find(entry => entry.kind === "end" && entry.files.includes(CLI_BUNDLE_TEST));
    assert.ok(shards.every(shard => shard.at >= bundleEnd.at), "no shard starts before the bundle leg ends");
    assert.deepEqual(sorted([...bundle.files, ...shards.flatMap(shard => shard.files)]), sorted(FIXTURE_TESTS));
    assert.deepEqual(sorted(shards.map(shard => shard.files.join(","))),
      sorted(partitionCliTests(FIXTURE_TESTS.filter(file => file !== CLI_BUNDLE_TEST), 3).map(list => list.join(","))));
    const outputs = [];
    for (const leg of [bundle, ...shards]) {
      assert.equal(leg.lockBusy, 75, "the runner's single lock is held for the whole sharded run");
      assert.equal(leg.maxForks, null, "the whole-run fork budget is not handed to each shard");
      assert.equal(leg.minForks, null);
      assert.deepEqual(leg.flags.slice(0, 4), ["--maxWorkers=1", "--passWithNoTests=false", "--reporter=default", "--reporter=json"]);
      outputs.push(leg.flags.find(flag => flag.startsWith("--outputFile=")));
    }
    // The bundle leg is 0; the parallel shards start in any order.
    assert.equal(outputs[0], `--outputFile=${report}.shard-0`);
    assert.deepEqual(sorted(outputs.slice(1)), [1, 2, 3].map(index => `--outputFile=${report}.shard-${index}`));
    assert.match(run.output(), /cli shards: 7 files from vitest list; test\/cli-bundle\.test\.ts alone first, then 3 parallel shards/u);
    for (const label of ["cli bundle", "cli shard 1/3", "cli shard 2/3", "cli shard 3/3"]) {
      assert.match(run.output(), new RegExp(`cli shards: ${label} — \\d+ files \\(cost hint \\d+s\\) exit 0 in`, "u"));
      assert.match(run.output(), new RegExp(`\\[${label}\\] started `, "u"), "shard output is prefixed with its leg");
    }
    assert.match(run.output(), /cli shards: 4 legs finished in [\d.]+s — exit 0/u);
  } finally { fixture.cleanup(); }
});

test("without an exported cap the shard count is the computed fork cap", PROCESS_TEST, async () => {
  const fixture = shardFixture();
  try {
    const expected = Math.min(fullTierForkCap({}).maxForks, FIXTURE_TESTS.length - 1);
    const run = launch(fixture, { env: { EXPECTED_SHARDS: String(expected) } });
    assert.equal(await run.done, 0, run.output());
    assert.equal(starts(fixture.trace()).filter(entry => !entry.bundle).length, expected);
  } finally { fixture.cleanup(); }
});

test("a failing file fails the run while every other shard still finishes", PROCESS_TEST, async () => {
  const fixture = shardFixture();
  try {
    const run = launch(fixture, { env: { VITEST_MAX_FORKS: "3", EXPECTED_SHARDS: "3", FAIL_FILE: "test/alpha.test.ts" } });
    assert.equal(await run.done, 1, run.output());
    const ends = fixture.trace().filter(entry => entry.kind === "end");
    assert.equal(ends.length, 4, "the bundle and all three shards ran to the end");
    assert.equal(ends.filter(entry => entry.failed).length, 1);
    assert.match(run.output(), /exit 1 in/u);
    assert.match(run.output(), /legs finished in [\d.]+s — exit 1/u);
  } finally { fixture.cleanup(); }
});

test("a failing bundle leg fails the run but the shards still run", PROCESS_TEST, async () => {
  const fixture = shardFixture();
  try {
    const run = launch(fixture, { env: { VITEST_MAX_FORKS: "2", EXPECTED_SHARDS: "2", FAIL_FILE: CLI_BUNDLE_TEST } });
    assert.equal(await run.done, 1, run.output());
    assert.equal(fixture.trace().filter(entry => entry.kind === "end").length, 3);
  } finally { fixture.cleanup(); }
});

test("a silent shard is killed, the others finish, and the run exits 124", PROCESS_TEST, async () => {
  const fixture = shardFixture();
  try {
    const run = launch(fixture, { env: { VITEST_MAX_FORKS: "3", EXPECTED_SHARDS: "3", SILENT_FILE: "test/beta.test.ts", SERAI_TEST_SILENCE_MS: "4000" } });
    assert.equal(await run.done, 124, run.output());
    const trace = fixture.trace();
    const silent = starts(trace).find(entry => entry.files.includes("test/beta.test.ts"));
    assert.equal(trace.filter(entry => entry.kind === "end").length, 3, "the bundle and the two live shards finished");
    assert.ok(!trace.some(entry => entry.kind === "end" && entry.files.includes("test/beta.test.ts")));
    assert.match(run.output(), /printed nothing for 4000ms; killing|no output for 4000ms; killing stalled suite/u);
    // The runner exits once it has signalled the stalled shard; the kernel may need a moment to
    // tear the process down on a loaded host, so wait for the exit instead of sampling it once.
    const gone = () => {
      const probe = spawnSync("ps", ["-p", String(silent.pid), "-o", "stat="], { encoding: "utf8" });
      return probe.status !== 0 || !probe.stdout.trim() || probe.stdout.trim().startsWith("Z");
    };
    const deadline = Date.now() + 5_000;
    while (!gone() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(gone(), "the silent shard must not keep running");
  } finally { fixture.cleanup(); }
});

test("Ctrl-C reaches every running shard and the run exits 130", PROCESS_TEST, async () => {
  const fixture = shardFixture();
  let run;
  try {
    run = launch(fixture, { env: { VITEST_MAX_FORKS: "3", EXPECTED_SHARDS: "3", HOLD: "1" } });
    await until(() => fixture.trace().filter(entry => entry.kind === "holding").length === 3, "three holding shards");
    run.child.kill("SIGINT");
    assert.equal(await run.done, 130, run.output());
    const handled = fixture.trace().filter(entry => entry.kind === "sigint");
    assert.deepEqual(sorted(handled.map(entry => entry.files.join(","))),
      sorted(starts(fixture.trace()).filter(entry => !entry.bundle).map(entry => entry.files.join(","))));
  } finally {
    run?.child.kill("SIGKILL");
    await Promise.allSettled([run?.done]);
    fixture.cleanup();
  }
});

test("Ctrl-C during the bundle leg starts no shard", PROCESS_TEST, async () => {
  const fixture = shardFixture();
  let run;
  try {
    run = launch(fixture, { env: { VITEST_MAX_FORKS: "3", HOLD_BUNDLE: "1" } });
    await until(() => fixture.trace().some(entry => entry.kind === "holding"), "holding bundle");
    run.child.kill("SIGINT");
    assert.equal(await run.done, 130, run.output());
    assert.deepEqual(starts(fixture.trace()).map(entry => entry.files), [[CLI_BUNDLE_TEST]]);
  } finally {
    run?.child.kill("SIGKILL");
    await Promise.allSettled([run?.done]);
    fixture.cleanup();
  }
});

test("a failed vitest list fails the run before any shard starts", PROCESS_TEST, async () => {
  const fixture = shardFixture();
  try {
    const run = launch(fixture, { env: { FAIL_LIST: "1" } });
    assert.equal(await run.done, 1, run.output());
    assert.match(run.output(), /vitest list exited 3\s+list exploded/u);
    assert.equal(starts(fixture.trace()).length, 0);
  } finally { fixture.cleanup(); }
});

describe("everything else keeps today's single vitest process with the caller's exact argv", () => {
  const plain = [
    ["the serial escape hatch", { SERAI_CLI_TEST_SHARDS: "1" }, []],
    ["the escape hatch with forwarded flags", { SERAI_CLI_TEST_SHARDS: "1" }, ["--reporter=json", "--outputFile=r.json"]],
    ["an explicit worker count (CI full.yml)", {}, ["--shard=1/4", "--maxWorkers=2", "--reporter=json"]],
    ["an unforwarded flag", {}, ["--shard=1/4"]],
    ["a targeted run (quality:surface)", {}, ["test/hook-parity.test.ts", "test/cli-contract-drift.test.ts"]],
  ];
  for (const [name, env, args] of plain) {
    test(name, PROCESS_TEST, async () => {
      const fixture = shardFixture();
      try {
        const run = launch(fixture, { args: ["--", ...args], env });
        assert.equal(await run.done, 0, run.output());
        const trace = fixture.trace();
        assert.equal(trace.filter(entry => entry.kind === "list").length, 0);
        assert.deepEqual(starts(trace).map(entry => entry.args), [["exec", "vitest", "run", ...args]]);
        assert.doesNotMatch(run.output(), /cli shards:/u);
      } finally { fixture.cleanup(); }
    });
  }

  test("another package's package-wide run", PROCESS_TEST, async () => {
    const fixture = shardFixture({ name: "@serai/core" });
    try {
      const run = launch(fixture);
      assert.equal(await run.done, 0, run.output());
      assert.deepEqual(starts(fixture.trace()).map(entry => entry.args), [["exec", "vitest", "run"]]);
    } finally { fixture.cleanup(); }
  });
});

test("the shard runner refuses arguments it cannot forward when called directly", PROCESS_TEST, () => {
  const result = spawnSync(process.execPath, [join(checkoutRoot, "scripts/run-cli-test-shards.mjs"), "--maxWorkers=2"], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unsupported arguments for a sharded run \(--maxWorkers=2\); use SERAI_CLI_TEST_SHARDS=1/u);
});
