#!/usr/bin/env node
import { spawn as spawnChild, spawnSync } from "./lib/portable-spawn.mjs";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { posix, win32, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

export const UNUSED_DIAGNOSTIC_CODES = Object.freeze([
  6133,
  6138,
  6192,
  6196,
  6198,
  6199,
  6205
]);

export const PACKAGE_SPECS = Object.freeze([
  Object.freeze({
    id: "core",
    name: "@serai/core",
    root: "packages/core",
    tsconfig: "packages/core/tsconfig.json"
  }),
  Object.freeze({
    id: "cli",
    name: "@serai/cli",
    root: "apps/cli",
    tsconfig: "apps/cli/tsconfig.json"
  }),
  Object.freeze({
    id: "mcp",
    name: "@serai/mcp-server",
    root: "apps/mcp-server",
    tsconfig: "apps/mcp-server/tsconfig.json"
  }),
  Object.freeze({
    id: "web",
    name: "@serai/web",
    root: "apps/web",
    tsconfig: "apps/web/tsconfig.json"
  })
]);

const GENERATED_OR_DEPENDENCY_SEGMENTS = new Set([
  "node_modules",
  "dist",
  ".next",
  ".turbo",
  "coverage",
  "generated",
  "__generated__"
]);
const UNUSED_CODE_SET = new Set(UNUSED_DIAGNOSTIC_CODES);
const EXPECTED_PACKAGE_IDS = PACKAGE_SPECS.map(({ id }) => id);
const DEFAULT_BASELINE_PATH = resolve(repoRoot, "scripts", "unused-symbol-ratchet-baseline.json");
const FILE_DIAGNOSTIC_PATTERN =
  /^(.*)\((\d+),(\d+)\): (?:error|warning) TS(\d+): (.*)$/;
const GLOBAL_DIAGNOSTIC_PATTERN = /^(?:error|warning) TS(\d+): (.*)$/;

export class CompilerSetupError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "CompilerSetupError";
    this.outcomeClass = "compiler-setup-failure";
  }
}

function normalizePath(path, root) {
  const slashPath = path.replaceAll("\\", "/");
  const slashRoot = root.replaceAll("\\", "/");
  // Compiler logs can come from a different OS than the process inspecting them.
  const paths = /^[A-Za-z]:\//.test(slashRoot) || /^\/\/[^/]+\/[^/]+/.test(slashRoot) ? win32 : posix;
  const repoRelative = paths.isAbsolute(slashPath)
    ? paths.relative(slashRoot, slashPath)
    : paths.normalize(slashPath);
  return repoRelative.replaceAll("\\", "/").replace(/^\.\/+/, "");
}

function isGeneratedOrDependencyPath(path) {
  return path.split("/").some((segment) => GENERATED_OR_DEPENDENCY_SEGMENTS.has(segment));
}

export function parseCompilerDiagnostics(output, { packageRoot, root = repoRoot }) {
  const packagePrefix = `${packageRoot.replaceAll("\\", "/").replace(/\/+$/, "")}/`;
  const seenFileDiagnostics = new Set();
  const seenGlobalDiagnostics = new Set();
  const fileDiagnostics = [];
  const globalDiagnostics = [];

  for (const rawLine of String(output).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const fileMatch = FILE_DIAGNOSTIC_PATTERN.exec(line);
    if (fileMatch) {
      const [, rawPath, rawLineNumber, rawColumnNumber, rawCode, message] = fileMatch;
      const path = normalizePath(rawPath, root);
      const code = Number(rawCode);
      const lineNumber = Number(rawLineNumber);
      const columnNumber = Number(rawColumnNumber);
      const key = `${path}:${lineNumber}:${columnNumber}:TS${code}`;
      if (seenFileDiagnostics.has(key)) continue;
      seenFileDiagnostics.add(key);
      fileDiagnostics.push({
        path,
        line: lineNumber,
        column: columnNumber,
        code,
        message,
        packageOwned:
          path.startsWith(packagePrefix) && !isGeneratedOrDependencyPath(path)
      });
      continue;
    }

    const globalMatch = GLOBAL_DIAGNOSTIC_PATTERN.exec(line);
    if (!globalMatch) continue;
    const [, rawCode, message] = globalMatch;
    const code = Number(rawCode);
    const key = `TS${code}:${message}`;
    if (seenGlobalDiagnostics.has(key)) continue;
    seenGlobalDiagnostics.add(key);
    globalDiagnostics.push({ code, message });
  }

  const ownedUnusedDiagnostics = fileDiagnostics.filter(
    ({ code, packageOwned }) => packageOwned && UNUSED_CODE_SET.has(code)
  );
  return {
    fileDiagnostics,
    globalDiagnostics,
    ownedUnusedDiagnostics,
    ownedUnusedCount: ownedUnusedDiagnostics.length,
    otherFileDiagnosticCount:
      fileDiagnostics.length -
      fileDiagnostics.filter(({ code }) => UNUSED_CODE_SET.has(code)).length
  };
}

export function classifyCompilerRun(result, spec, { root = repoRoot } = {}) {
  if (result.error) {
    throw new CompilerSetupError(
      `${spec.name} TypeScript execution failed: ${result.error.message}`,
      { cause: result.error }
    );
  }
  if (result.signal) {
    throw new CompilerSetupError(
      `${spec.name} TypeScript execution ended by signal ${result.signal}`
    );
  }
  if (!Number.isInteger(result.status)) {
    throw new CompilerSetupError(
      `${spec.name} TypeScript execution returned no exit status`
    );
  }

  const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
  const diagnostics = parseCompilerDiagnostics(output, {
    packageRoot: spec.root,
    root
  });

  if (diagnostics.globalDiagnostics.length > 0) {
    const summary = diagnostics.globalDiagnostics
      .map(({ code, message }) => `TS${code}: ${message}`)
      .join("; ");
    throw new CompilerSetupError(
      `${spec.name} TypeScript configuration failed: ${summary}`
    );
  }
  if (diagnostics.otherFileDiagnosticCount > 0) {
    const summary = diagnostics.fileDiagnostics
      .filter(({ code }) => !UNUSED_CODE_SET.has(code))
      .map(({ path, line, column, code }) => `${path}:${line}:${column} TS${code}`)
      .join("; ");
    throw new CompilerSetupError(
      `${spec.name} TypeScript scan failed outside unused-symbol debt: ${summary}`
    );
  }
  if (result.status !== 0 && diagnostics.fileDiagnostics.length === 0) {
    const detail = output.trim() || "no compiler output";
    throw new CompilerSetupError(
      `${spec.name} TypeScript execution failed with exit ${result.status}: ${detail}`
    );
  }

  return {
    id: spec.id,
    name: spec.name,
    current: diagnostics.ownedUnusedCount,
    compilerExitCode: result.status,
    otherFileDiagnosticCount: diagnostics.otherFileDiagnosticCount,
    diagnostics
  };
}

export function validateBaseline(baseline) {
  if (
    !baseline ||
    baseline.schemaVersion !== 1 ||
    !baseline.packages ||
    typeof baseline.packages !== "object" ||
    Array.isArray(baseline.packages)
  ) {
    throw new Error(
      "unused-symbol baseline must contain schemaVersion 1 and a packages object"
    );
  }

  const actualIds = Object.keys(baseline.packages).sort();
  const expectedIds = [...EXPECTED_PACKAGE_IDS].sort();
  const missing = expectedIds.filter((id) => !actualIds.includes(id));
  const unknown = actualIds.filter((id) => !expectedIds.includes(id));
  if (missing.length || unknown.length) {
    const details = [
      missing.length ? `missing: ${missing.join(", ")}` : "",
      unknown.length ? `unknown: ${unknown.join(", ")}` : ""
    ]
      .filter(Boolean)
      .join("; ");
    throw new Error(`unused-symbol baseline package set is invalid (${details})`);
  }

  for (const id of expectedIds) {
    const ceiling = baseline.packages[id];
    if (!Number.isSafeInteger(ceiling) || ceiling < 0) {
      throw new Error(
        `unused-symbol baseline ceiling for ${id} must be a non-negative safe integer`
      );
    }
  }
  return baseline;
}

export function loadBaseline(path = DEFAULT_BASELINE_PATH) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`failed to load unused-symbol baseline at ${path}`, {
      cause: error
    });
  }
  return validateBaseline(parsed);
}

export function assessRatchet(measurements, baseline) {
  validateBaseline(baseline);
  const measurementMap = new Map(measurements.map((measurement) => [measurement.id, measurement]));
  const missing = EXPECTED_PACKAGE_IDS.filter((id) => !measurementMap.has(id));
  const unknown = [...measurementMap.keys()].filter(
    (id) => !EXPECTED_PACKAGE_IDS.includes(id)
  );
  if (missing.length || unknown.length || measurementMap.size !== measurements.length) {
    throw new Error("unused-symbol measurements must contain each known package exactly once");
  }

  const rows = PACKAGE_SPECS.map((spec) => {
    const measurement = measurementMap.get(spec.id);
    const ceiling = baseline.packages[spec.id];
    const delta = measurement.current - ceiling;
    return {
      ...measurement,
      baseline: ceiling,
      delta,
      ratchetOpportunity: Math.max(0, -delta),
      status: delta > 0 ? "exceeded" : delta < 0 ? "lower" : "equal"
    };
  });
  return {
    rows,
    exceeded: rows.filter(({ status }) => status === "exceeded"),
    passed: rows.every(({ status }) => status !== "exceeded")
  };
}

function runChecked(spawn, command, args, { root, label }) {
  const result = spawn(command, args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024
  });
  if (result.error) {
    throw new CompilerSetupError(`${label} failed to start: ${result.error.message}`, {
      cause: result.error
    });
  }
  if (result.signal) {
    throw new CompilerSetupError(`${label} ended by signal ${result.signal}`);
  }
  if (result.status !== 0) {
    const detail = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    throw new CompilerSetupError(
      `${label} failed with exit ${String(result.status)}${detail ? `: ${detail}` : ""}`
    );
  }
}

export function prepareCompilerDependencies({
  root = repoRoot,
  spawn = spawnSync
} = {}) {
  for (const packageName of ["@serai/core", "@serai/bench"]) {
    runChecked(spawn, "pnpm", ["--filter", packageName, "build"], {
      root,
      label: `${packageName} dependency build`
    });
  }
}

/** Per-stream output cap for one compiler run; the same 128 MiB `maxBuffer` spawnSync applied. */
export const MAX_COMPILER_OUTPUT_BYTES = 128 * 1024 * 1024;

/**
 * Asynchronous twin of `spawnSync(command, args, { cwd, encoding: "utf8", maxBuffer })`: resolves
 * (never rejects) with the same `{ status, signal, stdout, stderr, error? }` shape, so
 * `classifyCompilerRun` keeps one classification for every failure. A start failure surfaces as
 * `error`; a stream past `maxBuffer` kills the child and surfaces as an ENOBUFS `error`.
 */
export function runCompilerProcess(command, args, { cwd, maxBuffer = MAX_COMPILER_OUTPUT_BYTES } = {}) {
  return new Promise((resolveRun) => {
    const chunks = { stdout: [], stderr: [] };
    const bytes = { stdout: 0, stderr: 0 };
    let error;
    let settled = false;
    const text = (name) => Buffer.concat(chunks[name]).toString("utf8");
    const settle = (status, signal) => {
      if (settled) return;
      settled = true;
      resolveRun({
        status,
        signal,
        stdout: text("stdout"),
        stderr: text("stderr"),
        ...(error ? { error } : {})
      });
    };

    let child;
    try {
      child = spawnChild(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    } catch (startError) {
      error = startError;
      settle(null, null);
      return;
    }
    for (const name of ["stdout", "stderr"]) {
      child[name].on("data", (chunk) => {
        if (error) return;
        bytes[name] += chunk.length;
        if (bytes[name] > maxBuffer) {
          error = Object.assign(new Error(`${command} ${name} exceeded maxBuffer of ${maxBuffer} bytes`), {
            code: "ENOBUFS"
          });
          child.kill("SIGTERM");
          return;
        }
        chunks[name].push(chunk);
      });
    }
    child.on("error", (startError) => {
      error ??= startError;
      settle(null, null);
    });
    child.on("close", (status, signal) => settle(status, signal));
  });
}

export async function measurePackage(spec, { root = repoRoot, run = runCompilerProcess } = {}) {
  const result = await run(
    "pnpm",
    [
      "exec",
      "tsc",
      "-p",
      spec.tsconfig,
      "--noUnusedLocals",
      "--noEmit",
      "--incremental",
      "false",
      "--pretty",
      "false"
    ],
    { cwd: root, maxBuffer: MAX_COMPILER_OUTPUT_BYTES }
  );
  return classifyCompilerRun(result, spec, { root });
}

/**
 * How many of the four compiler programs run at once: half the host's parallelism, at least one,
 * at most one per package. A two-core runner stays serial; a laptop runs all four together,
 * matching the four-way fan-out `pnpm -r typecheck` already applies right after this ratchet.
 */
export function defaultCompilerConcurrency(parallelism = availableParallelism()) {
  const half = Math.floor(Number(parallelism) / 2);
  return Math.max(1, Math.min(PACKAGE_SPECS.length, Number.isFinite(half) ? half : 1));
}

/**
 * Measure every package. Dependency builds stay serial (bench compiles against core's dist);
 * the four `--noUnusedLocals` programs are independent and run concurrently, up to
 * `concurrency` at a time. Rows always come back in PACKAGE_SPECS order, and when programs fail
 * the failure reported is the first in PACKAGE_SPECS order — exactly what the serial loop threw.
 */
export async function measureAllPackages({
  root = repoRoot,
  spawn = spawnSync,
  run = runCompilerProcess,
  prepare = true,
  concurrency = defaultCompilerConcurrency()
} = {}) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error(`unused-symbol compiler concurrency must be a positive integer (got ${String(concurrency)})`);
  }
  if (prepare) prepareCompilerDependencies({ root, spawn });
  const outcomes = new Array(PACKAGE_SPECS.length);
  let next = 0;
  const worker = async () => {
    while (next < PACKAGE_SPECS.length) {
      const index = next;
      next += 1;
      try {
        outcomes[index] = { ok: true, value: await measurePackage(PACKAGE_SPECS[index], { root, run }) };
      } catch (error) {
        outcomes[index] = { ok: false, error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, PACKAGE_SPECS.length) }, worker));
  const failure = outcomes.find((outcome) => !outcome.ok);
  if (failure) throw failure.error;
  return outcomes.map((outcome) => outcome.value);
}

function formatDelta(delta) {
  return delta > 0 ? `+${delta}` : String(delta);
}

export function formatRatchetRow(row) {
  const opportunity =
    row.ratchetOpportunity > 0
      ? ` ratchetOpportunity=${row.ratchetOpportunity}`
      : "";
  const otherDiagnostics =
    row.otherFileDiagnosticCount > 0
      ? ` otherCompilerDiagnostics=${row.otherFileDiagnosticCount}`
      : "";
  return `${row.name} current=${row.current} baseline=${row.baseline} delta=${formatDelta(
    row.delta
  )} status=${row.status}${opportunity}${otherDiagnostics}`;
}

export async function main({
  baseline: readBaseline = loadBaseline,
  measure = measureAllPackages,
  log = console.log,
  logError = console.error
} = {}) {
  try {
    const baseline = readBaseline();
    const measurements = await measure();
    const result = assessRatchet(measurements, baseline);
    for (const row of result.rows) log(formatRatchetRow(row));
    if (!result.passed) {
      logError(
        `unused-symbol-ratchet: failed (${result.exceeded.length} package ceiling${
          result.exceeded.length === 1 ? "" : "s"
        } exceeded)`
      );
      return 1;
    }
    log("unused-symbol-ratchet: passed");
    return 0;
  } catch (error) {
    const outcomeClass =
      error instanceof CompilerSetupError
        ? error.outcomeClass
        : "baseline-or-ratchet-failure";
    logError(`${outcomeClass}: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
