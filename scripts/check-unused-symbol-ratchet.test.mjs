import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { isMainModule } from "./lib/script-entry.mjs";
import { pnpmCommand, portableCommand, spawn, spawnSync } from "./lib/portable-spawn.mjs";
import {
  CompilerSetupError,
  MAX_COMPILER_OUTPUT_BYTES,
  PACKAGE_SPECS,
  UNUSED_DIAGNOSTIC_CODES,
  assessRatchet,
  classifyCompilerRun,
  defaultCompilerConcurrency,
  formatRatchetRow,
  main,
  measureAllPackages,
  measurePackage,
  parseCompilerDiagnostics,
  repoRoot,
  runCompilerProcess,
  validateBaseline
} from "./check-unused-symbol-ratchet.mjs";

const exactBaseline = {
  schemaVersion: 1,
  packages: { core: 10, cli: 20, mcp: 30, web: 40 }
};

function measurements(overrides = {}) {
  return PACKAGE_SPECS.map(({ id, name }) => ({
    id,
    name,
    current: overrides[id] ?? exactBaseline.packages[id],
    compilerExitCode: 2,
    otherFileDiagnosticCount: 0
  }));
}

test("equal package counts pass with no ratchet opportunity", () => {
  const result = assessRatchet(measurements(), exactBaseline);
  assert.equal(result.passed, true);
  assert.deepEqual(
    result.rows.map(({ id, status, delta, ratchetOpportunity }) => ({
      id,
      status,
      delta,
      ratchetOpportunity
    })),
    [
      { id: "core", status: "equal", delta: 0, ratchetOpportunity: 0 },
      { id: "cli", status: "equal", delta: 0, ratchetOpportunity: 0 },
      { id: "mcp", status: "equal", delta: 0, ratchetOpportunity: 0 },
      { id: "web", status: "equal", delta: 0, ratchetOpportunity: 0 }
    ]
  );
});

test("lower package counts pass and make the baseline-tightening opportunity visible", () => {
  const result = assessRatchet(measurements({ core: 7 }), exactBaseline);
  const core = result.rows.find(({ id }) => id === "core");
  assert.equal(result.passed, true);
  assert.equal(core.status, "lower");
  assert.equal(core.delta, -3);
  assert.equal(core.ratchetOpportunity, 3);
  assert.match(formatRatchetRow(core), /delta=-3 status=lower ratchetOpportunity=3/);
});

test("a higher package count is the only debt comparison that fails", () => {
  const result = assessRatchet(measurements({ web: 41 }), exactBaseline);
  assert.equal(result.passed, false);
  assert.deepEqual(result.exceeded.map(({ id, delta }) => ({ id, delta })), [
    { id: "web", delta: 1 }
  ]);
  assert.match(formatRatchetRow(result.exceeded[0]), /delta=\+1 status=exceeded/);
});

test("the parser recognizes and deduplicates the complete noUnusedLocals diagnostic family", () => {
  const lines = UNUSED_DIAGNOSTIC_CODES.map(
    (code, index) =>
      `packages/core/src/example-${index}.ts(${index + 1},2): error TS${code}: unused`
  );
  const result = parseCompilerDiagnostics(
    [
      ...lines,
      lines[0],
      "noise from a package manager",
      "packages/core/node_modules/dep/index.ts(1,1): error TS6133: generated dependency",
      "packages/core/dist/index.d.ts(1,1): error TS6196: generated output",
      "apps/cli/src/foreign.ts(1,1): error TS6133: another package"
    ].join("\n"),
    { packageRoot: "packages/core", root: repoRoot }
  );

  assert.equal(result.ownedUnusedCount, UNUSED_DIAGNOSTIC_CODES.length);
  assert.deepEqual(
    result.ownedUnusedDiagnostics.map(({ code }) => code),
    UNUSED_DIAGNOSTIC_CODES
  );
});

test("compiler ownership follows Windows drive and UNC path semantics", () => {
  for (const [root, diagnosticPath] of [
    ["C:\\Repo", "C:\\Repo\\packages\\core\\src\\owned.ts"],
    ["C:\\Repo", "c:/repo/packages/core/src/owned.ts"],
    ["\\\\server\\share\\Repo", "\\\\SERVER\\SHARE\\repo\\packages\\core\\src\\owned.ts"]
  ]) {
    const result = parseCompilerDiagnostics(`${diagnosticPath}(1,2): error TS6133: unused`, { root, packageRoot: "packages/core" });
    assert.equal(result.ownedUnusedCount, 1);
    assert.equal(result.fileDiagnostics[0].path, "packages/core/src/owned.ts");
  }
});

test("compiler ownership preserves POSIX case and rejects outside-root or escaped package paths", () => {
  for (const [root, diagnosticPath] of [
    ["/work/Repo", "/work/repo/packages/core/src/foreign.ts"],
    ["/work/repo", "/work/repo-other/packages/core/src/foreign.ts"],
    ["C:\\Repo", "D:\\Repo\\packages\\core\\src\\foreign.ts"],
    ["C:\\Repo", "C:\\Repo-other\\packages\\core\\src\\foreign.ts"],
    ["/work/repo", "packages/core/../bench/src/foreign.ts"],
    ["C:\\Repo", "packages\\core\\..\\bench\\src\\foreign.ts"]
  ]) {
    const result = parseCompilerDiagnostics(`${diagnosticPath}(1,2): error TS6133: unused`, { root, packageRoot: "packages/core" });
    assert.equal(result.ownedUnusedCount, 0, `${root}: ${diagnosticPath}`);
    assert.equal(result.fileDiagnostics.length, 1);
  }
});

test("diagnostic message text does not silently suppress unused-symbol evidence", () => {
  const result = parseCompilerDiagnostics([
    "packages/core/src/file.ts(1,2): error TS6133: 'await import(\"module\")' is declared but its value is never read.",
    "packages/core/src/file.ts(2,2): error TS6133: '`template`' is declared but its value is never read."
  ].join("\n"), { root: "/work/repo", packageRoot: "packages/core" });
  assert.equal(result.ownedUnusedCount, 2);
});

test("baseline validation rejects missing, unknown, and malformed package ceilings", () => {
  assert.throws(
    () =>
      validateBaseline({
        schemaVersion: 1,
        packages: { core: 1, cli: 2, mcp: 3 }
      }),
    /missing: web/
  );
  assert.throws(
    () =>
      validateBaseline({
        schemaVersion: 1,
        packages: { core: 1, cli: 2, mcp: 3, web: 4, desktop: 5 }
      }),
    /unknown: desktop/
  );
  assert.throws(
    () =>
      validateBaseline({
        schemaVersion: 1,
        packages: { core: 1, cli: 2, mcp: -1, web: 4 }
      }),
    /mcp must be a non-negative safe integer/
  );
});

test("compiler execution failure is never mistaken for zero unused debt", () => {
  assert.throws(
    () =>
      classifyCompilerRun(
        {
          error: Object.assign(new Error("spawn pnpm ENOENT"), { code: "ENOENT" }),
          status: null,
          signal: null,
          stdout: "",
          stderr: ""
        },
        PACKAGE_SPECS[0]
      ),
    (error) =>
      error instanceof CompilerSetupError &&
      error.outcomeClass === "compiler-setup-failure" &&
      /ENOENT/.test(error.message)
  );

  assert.throws(
    () =>
      classifyCompilerRun(
        {
          status: 2,
          signal: null,
          stdout: "",
          stderr: "error TS5083: Cannot read file 'missing-tsconfig.json'."
        },
        PACKAGE_SPECS[0]
      ),
    (error) =>
      error instanceof CompilerSetupError &&
      /TypeScript configuration failed/.test(error.message)
  );
});

test("a post-build module-resolution error is setup failure, never unused debt", () => {
  assert.throws(
    () =>
      classifyCompilerRun(
        {
          status: 2,
          signal: null,
          stdout: [
            "apps/mcp-server/src/a.ts(1,1): error TS6133: unused",
            "apps/mcp-server/src/b.ts(2,2): error TS2307: missing module"
          ].join("\n"),
          stderr: ""
        },
        PACKAGE_SPECS.find(({ id }) => id === "mcp")
      ),
    (error) =>
      error instanceof CompilerSetupError &&
      error.outcomeClass === "compiler-setup-failure" &&
      /TS2307/.test(error.message)
  );
});

/** A compiler run that stays pending until the test settles it. */
function deferredRun() {
  const calls = [];
  const run = (command, args, options) =>
    new Promise((resolveRun) => {
      calls.push({ command, args, options, resolve: resolveRun });
    });
  return { calls, run };
}

function packageIdForArgs(args) {
  const tsconfig = args[args.indexOf("-p") + 1];
  return PACKAGE_SPECS.find((spec) => spec.tsconfig === tsconfig).id;
}

function unusedOutput(spec, count) {
  return Array.from(
    { length: count },
    (_, index) => `${spec.root}/src/unused-${index}.ts(${index + 1},1): error TS6133: unused`
  ).join("\n");
}

const flush = () => new Promise((resolveFlush) => setImmediate(resolveFlush));

test("every compiler program starts before any finishes, and rows return in PACKAGE_SPECS order", async () => {
  const { calls, run } = deferredRun();
  const pending = measureAllPackages({ prepare: false, run, concurrency: 4 });
  await flush();
  assert.deepEqual(
    calls.map(({ args }) => packageIdForArgs(args)),
    ["core", "cli", "mcp", "web"],
    "all four programs must be in flight before any resolves"
  );

  const counts = { core: 3, cli: 2, mcp: 1, web: 0 };
  for (const call of [...calls].reverse()) {
    const spec = PACKAGE_SPECS.find(({ id }) => id === packageIdForArgs(call.args));
    call.resolve({ status: counts[spec.id] ? 2 : 0, signal: null, stdout: unusedOutput(spec, counts[spec.id]), stderr: "" });
    await flush();
  }
  const rows = await pending;
  assert.deepEqual(rows.map(({ id, current }) => [id, current]), [
    ["core", 3],
    ["cli", 2],
    ["mcp", 1],
    ["web", 0]
  ]);
});

test("the concurrency cap bounds in-flight programs and still measures every package in order", async () => {
  let inFlight = 0;
  let peak = 0;
  const started = [];
  const run = async (_command, args) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    started.push(packageIdForArgs(args));
    await flush();
    inFlight -= 1;
    return { status: 0, signal: null, stdout: "", stderr: "" };
  };

  for (const concurrency of [1, 2, 3]) {
    peak = 0;
    started.length = 0;
    const rows = await measureAllPackages({ prepare: false, run, concurrency });
    assert.equal(peak, concurrency, `concurrency ${concurrency}`);
    assert.deepEqual(started, ["core", "cli", "mcp", "web"]);
    assert.deepEqual(rows.map(({ id }) => id), ["core", "cli", "mcp", "web"]);
  }
});

test("invalid concurrency is refused before anything is spawned", async () => {
  for (const concurrency of [0, -1, 1.5, Number.NaN]) {
    await assert.rejects(
      measureAllPackages({
        prepare: true,
        spawn: () => assert.fail("must not build"),
        run: () => assert.fail("must not compile"),
        concurrency
      }),
      /concurrency must be a positive integer/
    );
  }
});

test("default concurrency is half the host parallelism, between one and one per package", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 6, 8, 10, 64].map((cores) => defaultCompilerConcurrency(cores)),
    [1, 1, 1, 2, 3, 4, 4, 4]
  );
  assert.equal(defaultCompilerConcurrency(Number.NaN), 1);
  const actual = defaultCompilerConcurrency();
  assert.ok(Number.isSafeInteger(actual) && actual >= 1 && actual <= PACKAGE_SPECS.length);
});

test("dependency builds finish, core before bench, before any compiler program starts", async () => {
  const events = [];
  const spawn = (command, args) => {
    events.push(`build ${args[1]}`);
    return { status: 0, signal: null, stdout: "", stderr: "" };
  };
  const run = async (_command, args) => {
    events.push(`tsc ${packageIdForArgs(args)}`);
    return { status: 0, signal: null, stdout: "", stderr: "" };
  };
  await measureAllPackages({ spawn, run, concurrency: 4 });
  assert.deepEqual(events.slice(0, 2), ["build @serai/core", "build @serai/bench"]);
  assert.deepEqual(events.slice(2).sort(), ["tsc cli", "tsc core", "tsc mcp", "tsc web"]);
});

test("a failed dependency build is a setup failure and no compiler program starts", async () => {
  const spawn = () => ({ status: 1, signal: null, stdout: "", stderr: "src/index.ts(1,1): error TS2322: broken" });
  await assert.rejects(
    measureAllPackages({ spawn, run: () => assert.fail("must not compile"), concurrency: 4 }),
    (error) =>
      error instanceof CompilerSetupError &&
      /@serai\/core dependency build failed with exit 1: .*TS2322/.test(error.message)
  );
});

test("each program keeps the exact non-incremental argv, cwd, and output cap", async () => {
  const seen = [];
  const run = async (command, args, options) => {
    seen.push({ command, args, options });
    return { status: 0, signal: null, stdout: "", stderr: "" };
  };
  const spec = PACKAGE_SPECS.find(({ id }) => id === "web");
  const row = await measurePackage(spec, { root: repoRoot, run });
  assert.equal(row.current, 0);
  assert.deepEqual(seen, [
    {
      command: "pnpm",
      args: ["exec", "tsc", "-p", "apps/web/tsconfig.json", "--noUnusedLocals", "--noEmit", "--incremental", "false", "--pretty", "false"],
      options: { cwd: repoRoot, maxBuffer: MAX_COMPILER_OUTPUT_BYTES }
    }
  ]);
});

test("a compiler failure in one concurrent program surfaces as CompilerSetupError after the others settle", async () => {
  const { calls, run } = deferredRun();
  const pending = measureAllPackages({ prepare: false, run, concurrency: 4 });
  await flush();
  for (const call of calls) {
    const id = packageIdForArgs(call.args);
    call.resolve(
      id === "mcp"
        ? {
            status: 2,
            signal: null,
            stdout: "apps/mcp-server/src/b.ts(2,2): error TS2307: missing module",
            stderr: ""
          }
        : { status: 0, signal: null, stdout: "", stderr: "" }
    );
  }
  await assert.rejects(
    pending,
    (error) =>
      error instanceof CompilerSetupError &&
      error.outcomeClass === "compiler-setup-failure" &&
      /@serai\/mcp-server TypeScript scan failed outside unused-symbol debt: .*TS2307/.test(error.message)
  );
});

test("when several programs fail, the first failure in PACKAGE_SPECS order is reported, as the serial loop did", async () => {
  const { calls, run } = deferredRun();
  // Observe the outcome now: the programs below settle across several turns before the assertion.
  const outcome = measureAllPackages({ prepare: false, run, concurrency: 4 }).then(
    () => assert.fail("a failing program must reject the measurement"),
    (error) => error
  );
  await flush();
  // web settles first, cli second: completion order must not decide which failure surfaces.
  for (const id of ["web", "core", "mcp", "cli"]) {
    const call = calls.find(({ args }) => packageIdForArgs(args) === id);
    call.resolve(
      id === "web" || id === "cli"
        ? { error: Object.assign(new Error(`spawn pnpm ENOENT (${id})`), { code: "ENOENT" }), status: null, signal: null, stdout: "", stderr: "" }
        : { status: 0, signal: null, stdout: "", stderr: "" }
    );
    await flush();
  }
  const error = await outcome;
  assert.ok(error instanceof CompilerSetupError, String(error));
  assert.match(error.message, /^@serai\/cli TypeScript execution failed: spawn pnpm ENOENT \(cli\)$/);
});

test("main exits 2 with the setup-failure class when a concurrent program fails, 1 on exceeded debt, 0 on pass", async () => {
  const lines = [];
  const log = (line) => lines.push(`out ${line}`);
  const logError = (line) => lines.push(`err ${line}`);
  const baseline = () => exactBaseline;

  const failing = await main({
    baseline,
    log,
    logError,
    measure: () => Promise.reject(new CompilerSetupError("@serai/web TypeScript execution ended by signal SIGKILL"))
  });
  assert.equal(failing, 2);
  assert.deepEqual(lines.splice(0), ["err compiler-setup-failure: @serai/web TypeScript execution ended by signal SIGKILL"]);

  assert.equal(await main({ baseline, log, logError, measure: async () => measurements({ cli: 21 }) }), 1);
  assert.match(lines.at(-1), /^err unused-symbol-ratchet: failed \(1 package ceiling exceeded\)$/);
  lines.length = 0;

  assert.equal(await main({ baseline, log, logError, measure: async () => measurements() }), 0);
  assert.deepEqual(lines.map((line) => line.split(" ")[0]), ["out", "out", "out", "out", "out"]);
  assert.equal(lines.at(-1), "out unused-symbol-ratchet: passed");
});

describe("runCompilerProcess keeps spawnSync's result contract", () => {
  const nodeScript = (source) => [process.execPath, ["-e", source]];

  test("captures stdout, stderr, and a non-zero exit status", async () => {
    const [command, args] = nodeScript('process.stdout.write("out-ü"); process.stderr.write("err"); process.exitCode = 3;');
    const result = await runCompilerProcess(command, args, { cwd: repoRoot });
    assert.deepEqual(result, { status: 3, signal: null, stdout: "out-ü", stderr: "err" });
  });

  test("a command that cannot start resolves with the start error instead of rejecting", async () => {
    const result = await runCompilerProcess("serai-ratchet-no-such-command", [], { cwd: repoRoot });
    assert.equal(result.status, null);
    assert.equal(result.error?.code, "ENOENT");
    assert.throws(() => classifyCompilerRun(result, PACKAGE_SPECS[0]), (error) => error instanceof CompilerSetupError && /ENOENT/.test(error.message));
  });

  test("output past maxBuffer kills the program and is a setup failure, never a partial count", async () => {
    const [command, args] = nodeScript('process.stdout.write("x".repeat(4096)); setTimeout(() => {}, 30_000);');
    const result = await runCompilerProcess(command, args, { cwd: repoRoot, maxBuffer: 1024 });
    assert.equal(result.error?.code, "ENOBUFS");
    assert.equal(result.signal, "SIGTERM");
    assert.throws(() => classifyCompilerRun(result, PACKAGE_SPECS[1]), (error) => error instanceof CompilerSetupError && /@serai\/cli TypeScript execution failed: .*maxBuffer/.test(error.message));
  });

  test("a program ended by a signal is a setup failure", async () => {
    const [command, args] = nodeScript('process.kill(process.pid, "SIGTERM"); setTimeout(() => {}, 30_000);');
    const result = await runCompilerProcess(command, args, { cwd: repoRoot });
    assert.equal(result.signal, "SIGTERM");
    assert.equal(result.status, null);
    assert.throws(() => classifyCompilerRun(result, PACKAGE_SPECS[2]), /ended by signal SIGTERM/);
  });
});

test(
  "real repository production configs reproduce the checked-in package ceilings",
  { timeout: 600_000 },
  async () => {
    const actual = await measureAllPackages();
    const result = assessRatchet(actual, {
      schemaVersion: 1,
      packages: { core: 692, cli: 321, mcp: 4, web: 2 }
    });
    assert.equal(result.passed, true);
    assert.deepEqual(
      result.rows.map(({ id, current }) => [id, current]),
      [
        ["core", 692],
        ["cli", 321],
        ["mcp", 4],
        ["web", 2]
      ]
    );
  }
);


describe("pnpmCommand", () => {
  const args = ["exec", "node", "--eval", 'console.log("a & b")\nconsole.log("%PATH% ! ^ | < >")', "", "two words"];
  const entry = String.raw`C:\Program Files\pnpm\bin\pnpm.cjs`;
  const execPath = String.raw`C:\Program Files\nodejs\node.exe`;
  test("Windows runs the active pnpm entry through Node without a shell", () => {
    assert.deepEqual(pnpmCommand(args, { platform: "win32", env: { npm_execpath: entry }, execPath }),
      { command: execPath, args: [entry, ...args] });
  });
  for (const [name, suffix] of [
    ["npm global", String.raw`node_modules\pnpm\bin\pnpm.cjs`],
    ["Corepack", String.raw`node_modules\corepack\dist\pnpm.js`],
    ["standalone", "pnpm.exe"]
  ]) {
    test(`Windows resolves a ${name} install from a case-insensitive PATH key`, () => {
      const candidate = win32.join(String.raw`C:\Program Files\tools`, suffix);
      const result = pnpmCommand(args, { platform: "win32", execPath,
        env: { Path: String.raw`;C:\missing;"C:\Program Files\tools"`, npm_execpath: String.raw`C:\npm\npm-cli.js` },
        fileExists: file => file === candidate });
      assert.deepEqual(result, suffix.endsWith(".exe")
        ? { command: candidate, args }
        : { command: execPath, args: [candidate, ...args] });
    });
  }
  test("Windows refuses an unresolved shim instead of interpreting argument text", () => {
    assert.throws(() => pnpmCommand(args, { platform: "win32", env: {}, fileExists: () => false }),
      /^Error: Cannot resolve pnpm on Windows: run this command through pnpm or install pnpm\/Corepack on PATH\.$/u);
  });
  for (const platform of ["darwin", "linux"]) {
    test(`${platform} retains a bare pnpm spawn and does not mistake npm for pnpm`, () => {
      assert.deepEqual(pnpmCommand(args, { platform, env: { npm_execpath: "/npm/npm-cli.js" } }),
        { command: "pnpm", args });
      assert.deepEqual(portableCommand("pnpm", args, { platform, env: { npm_execpath: entry } }),
        { command: "pnpm", args });
    });
  }
  test("the Windows launch plan actually preserves multiline and special argv values", async t => {
    const directory = mkdtempSync(join(tmpdir(), "serai-pnpm-argv-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const fixture = join(directory, "pnpm.cjs");
    writeFileSync(fixture, "process.stdout.write(JSON.stringify(process.argv.slice(2))); process.exitCode = 7;\n");
    const result = spawnSync("pnpm", args, { env: { ...process.env, npm_execpath: fixture }, encoding: "utf8", shell: false }, { platform: "win32" });
    assert.equal(result.status, 7);
    assert.deepEqual(JSON.parse(result.stdout), args);
    const child = spawn("pnpm", args, { env: { ...process.env, npm_execpath: fixture }, stdio: ["ignore", "pipe", "pipe"], shell: false }, { platform: "win32" });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    const code = await new Promise((accept, reject) => { child.once("error", reject); child.once("close", accept); });
    assert.equal(code, 7);
    assert.deepEqual(JSON.parse(output), args);
  });
});

describe("portableCommand", () => {
  test("Windows package runners and gates share the same pnpm invocation", () => {
    const env = { npm_execpath: String.raw`C:\tools\pnpm.cjs` };
    for (const command of ["pnpm", "pnpm.cmd"]) {
      assert.deepEqual(portableCommand(command, ["exec", "vitest", "run"], { platform: "win32", env }),
        pnpmCommand(["exec", "vitest", "run"], { platform: "win32", env }));
    }
    assert.deepEqual(portableCommand("node", ["--test"], { platform: "win32", execPath: "node.exe" }),
      { command: "node.exe", args: ["--test"] });
    assert.deepEqual(portableCommand("git", ["status"], { platform: "win32" }),
      { command: "git", args: ["status"] });
  });
  test("both spawn wrappers preserve Node output and nonzero status", async () => {
    const args = ["-e", 'process.stdout.write("literal & % !\\n"); process.exitCode = 9;'];
    const result = spawnSync(process.execPath, args, { encoding: "utf8" });
    assert.equal(result.status, 9);
    assert.equal(result.stdout, "literal & % !\n");
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    const code = await new Promise((accept, reject) => { child.once("error", reject); child.once("close", accept); });
    assert.equal(code, 9);
    assert.equal(output, result.stdout);
  });
});


describe("isMainModule", () => {
  for (const [name, file, url, windows] of [
    ["Windows drive", String.raw`C:\Serai Project\scripts\check.mjs`, "file:///C:/Serai%20Project/scripts/check.mjs", true],
    ["Windows UNC", String.raw`\\server\share\Serai # 100%\check.mjs`, "file://server/share/Serai%20%23%20100%25/check.mjs", true],
    ["POSIX", "/repo/Serai # 100%/check.mjs", "file:///repo/Serai%20%23%20100%25/check.mjs", false]
  ]) {
    test(`${name} paths recognize direct invocation and reject imports`, () => {
      assert.equal(isMainModule(url, file, { windows }), true);
      assert.equal(isMainModule(url + ".other", file, { windows }), false);
      assert.equal(isMainModule(url, "", { windows }), false);
    });
  }
});
