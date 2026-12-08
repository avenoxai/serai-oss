import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { captureMeasurementIdentity } from "../measurement-identity.js";
import { bindSystemEvalEvidence, type SystemEvalBoundSource } from "./evidence-envelope.js";
import { SYSTEM_EVAL_FRONTEND_SCOPE } from "./admission.js";
import { readContainedStableJson } from "./perf/report-reader.js";
import {
  parseMeasureAllArgs,
  resolveRepoRoot,
  runMeasureAll,
  type MeasureAllOptions,
  type MeasureAllOutput
} from "./measure-all.js";

export interface MeasureTruthOptions {
  root?: string;
  reportDir?: string;
  outPath?: string;
  stamp?: string;
  pretty: boolean;
  dryRun: boolean;
  liveL2: boolean;
  l2Path?: string;
  noAttribution?: boolean;
  noPersist?: boolean;
}

export interface MeasureTruthStep {
  id: string;
  label: string;
  args: string[];
  command: string;
  outputPath?: string;
  writesStdout?: boolean;
  env?: Record<string, string>;
}

export interface MeasureTruthReportPaths {
  reportDir: string;
  measureAll: string;
  l2?: string;
  webBudget: string;
  coldStart: string;
  hookLatency: string;
  benchLatency: string;
  frontend: string;
}

export interface MeasureTruthOutput {
  schemaVersion: "serai.measure-truth.v1";
  stamp: string;
  root: string;
  dryRun: boolean;
  liveL2: boolean;
  reportPaths: MeasureTruthReportPaths;
  plan: MeasureTruthStep[];
  measureAllCommand: string;
  measurement: MeasureAllOutput | null;
  evidenceBindings: Array<{ source: SystemEvalBoundSource; status: "bound" | "unavailable"; reasons: string[] }>;
}

export interface MeasureTruthDeps {
  execFile?: (file: string, args: string[], cwd: string) => string;
  measureAll?: typeof runMeasureAll;
  now?: () => Date;
  captureIdentity?: typeof captureMeasurementIdentity;
}

const BOUND_SOURCE_STEPS: Readonly<Record<string, SystemEvalBoundSource>> = {
  "cold-start": "coldStart", "hook-latency": "hookLatency", "bench-latency": "benchLatency", frontend: "frontend", "l2-live": "l2"
};

export function parseMeasureTruthArgs(argv: string[]): MeasureTruthOptions {
  const opts: MeasureTruthOptions = { pretty: false, dryRun: false, liveL2: false };
  const value = (i: number): { v: string | undefined; next: number } => {
    const arg = argv[i] ?? "";
    const eq = arg.indexOf("=");
    if (eq >= 0) return { v: arg.slice(eq + 1), next: i };
    return { v: argv[i + 1], next: i + 1 };
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    const head = arg.split("=", 1)[0];
    if (arg === "--pretty") opts.pretty = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--live-l2") opts.liveL2 = true;
    else if (arg === "--no-attribution") opts.noAttribution = true;
    else if (arg === "--no-persist") opts.noPersist = true;
    else if (head === "--root") { const r = value(i); opts.root = r.v; i = r.next; }
    else if (head === "--report-dir") { const r = value(i); opts.reportDir = r.v; i = r.next; }
    else if (head === "--out") { const r = value(i); opts.outPath = r.v; i = r.next; }
    else if (head === "--stamp") { const r = value(i); opts.stamp = r.v; i = r.next; }
    else if (head === "--l2") { const r = value(i); opts.l2Path = r.v; i = r.next; }
  }
  if (opts.liveL2 && opts.l2Path) {
    throw new Error("measure:truth cannot combine --live-l2 with --l2; use --live-l2 to write a fresh L2 report or --l2 to reuse one.");
  }
  return opts;
}

function sanitizeStampForPath(stamp: string): string {
  return stamp.replace(/[^0-9A-Za-z_-]+/g, "-").replace(/^-+|-+$/g, "") || "unstamped";
}

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function renderCommand(args: string[]): string {
  return args.map(shellQuote).join(" ");
}

function makeStep(
  id: string,
  label: string,
  args: string[],
  options: { outputPath?: string; writesStdout?: boolean; env?: Record<string, string> } = {}
): MeasureTruthStep {
  return {
    id,
    label,
    args,
    command: renderCommand(args),
    ...(options.outputPath ? { outputPath: options.outputPath } : {}),
    ...(options.writesStdout ? { writesStdout: true } : {}),
    ...(options.env ? { env: options.env } : {}),
  };
}

function resolveWithinRoot(root: string, path: string): string {
  return resolve(root, path);
}

function buildReportPaths(root: string, options: MeasureTruthOptions, stamp: string): MeasureTruthReportPaths {
  const reportDir = options.reportDir
    ? resolveWithinRoot(root, options.reportDir)
    : join(root, ".bench", "truth", sanitizeStampForPath(stamp));
  const liveL2Path = join(reportDir, "bench-l2-live.json");
  return {
    reportDir,
    measureAll: join(reportDir, "measure-all.json"),
    ...(options.l2Path ? { l2: resolveWithinRoot(root, options.l2Path) } : options.liveL2 ? { l2: liveL2Path } : {}),
    webBudget: join(reportDir, "web-budget.json"),
    coldStart: join(reportDir, "bench-cold-start.json"),
    hookLatency: join(reportDir, "bench-hook-latency.json"),
    benchLatency: join(reportDir, "bench-latency.json"),
    frontend: join(reportDir, "bench-frontend.json")
  };
}

export function buildMeasureTruthPlan(
  options: MeasureTruthOptions,
  rootInput: string = resolve(options.root ?? resolveRepoRoot()),
  stampInput?: string
): { stamp: string; root: string; reportPaths: MeasureTruthReportPaths; plan: MeasureTruthStep[]; measureAllCommand: string } {
  const root = resolve(rootInput);
  const stamp = stampInput ?? options.stamp ?? new Date().toISOString();
  const paths = buildReportPaths(root, options, stamp);
  const localFixtureEnv = {
    SERAI_RUNTIME_MODE: "demo",
    SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO: "1",
    SERAI_AGENT_TOKEN: "",
    SERAI_HUB_TOKEN: ""
  };
  const plan: MeasureTruthStep[] = [
    makeStep("web-build", "Build the production web app", ["corepack", "pnpm", "--filter", "@serai/web", "build"]),
    makeStep(
      "web-budget",
      "Capture production bundle budget",
      ["node", "apps/web/scripts/check-build-budgets.mjs", "--json"],
      { outputPath: paths.webBudget, writesStdout: true }
    ),
    makeStep("cli-build", "Build the CLI before CLI timing probes", ["corepack", "pnpm", "--filter", "@serai/cli", "build"]),
    makeStep(
      "cold-start",
      "Capture CLI cold/warm session-start timing",
      ["node", "apps/cli/scripts/bench-cold-start.mjs", "--json"],
      { outputPath: paths.coldStart, writesStdout: true }
    ),
    makeStep(
      "hook-latency",
      "Capture CLI hook timing",
      ["node", "apps/cli/scripts/bench-hook-latency.mjs", "--json"],
      { outputPath: paths.hookLatency, writesStdout: true }
    ),
    makeStep(
      "bench-latency",
      "Capture standard context/retrieval latency suite",
      [
        "corepack",
        "pnpm",
        "--filter",
        "@serai/cli",
        "dev",
        "bench-latency-run",
        "--workspace", SYSTEM_EVAL_FRONTEND_SCOPE.workspaceId,
        "--project", SYSTEM_EVAL_FRONTEND_SCOPE.projectId,
        "--actor", SYSTEM_EVAL_FRONTEND_SCOPE.actorId,
        "--surface", "codex",
        "--suite",
        "standard",
        "--json",
        "--reportPath",
        paths.benchLatency
      ],
      { outputPath: paths.benchLatency, env: localFixtureEnv }
    ),
    makeStep(
      "frontend",
      "Capture full-gate frontend build profiles and API probes",
      [
        "corepack",
        "pnpm",
        "--filter",
        "@serai/cli",
        "dev",
        "bench-frontend-run",
        "--workspace", SYSTEM_EVAL_FRONTEND_SCOPE.workspaceId,
        "--project", SYSTEM_EVAL_FRONTEND_SCOPE.projectId,
        "--actor", SYSTEM_EVAL_FRONTEND_SCOPE.actorId,
        "--surface", "codex",
        "--webMode",
        "build",
        "--profiles",
        "all",
        "--json",
        "--reportPath",
        paths.frontend
      ],
      { outputPath: paths.frontend, env: localFixtureEnv }
    )
  ];

  if (options.liveL2 && paths.l2) {
    plan.push(makeStep(
      "l2-live",
      "Capture paid live L2 ablation battery",
      [
        "corepack",
        "pnpm",
        "--filter",
        "@serai/cli",
        "dev",
        "bench-l2",
        "run",
        "--live",
        "--json",
        "--reportPath",
        paths.l2
      ],
      { outputPath: paths.l2 }
    ));
  }

  const measureAllArgs = [
    "corepack",
    "pnpm",
    "--filter",
    "@serai/bench",
    "measure:all",
    "--release",
    "--latency",
    "--root",
    root,
    "--web-budget",
    paths.webBudget,
    "--cold-start",
    paths.coldStart,
    "--hook-latency",
    paths.hookLatency,
    "--bench-latency",
    paths.benchLatency,
    "--frontend",
    paths.frontend,
    "--stamp",
    stamp,
    "--out",
    paths.measureAll
  ];
  if (paths.l2) measureAllArgs.push("--l2", paths.l2);
  if (options.pretty) measureAllArgs.push("--pretty");
  if (options.noAttribution) measureAllArgs.push("--no-attribution");
  if (options.noPersist) measureAllArgs.push("--no-persist");

  plan.push(makeStep("measure-all", "Score every captured report in release mode", measureAllArgs, {
    outputPath: paths.measureAll
  }));

  return {
    stamp,
    root,
    reportPaths: paths,
    plan,
    measureAllCommand: renderCommand(measureAllArgs)
  };
}

function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text.endsWith("\n") ? text : `${text}\n`, "utf8");
}

function runCommand(step: MeasureTruthStep, root: string, deps: MeasureTruthDeps): void {
  if (step.id === "measure-all") return;
  const [file, ...args] = step.args;
  if (!file) throw new Error(`empty command for truth step ${step.id}`);
  const stdout = deps.execFile
    ? deps.execFile(file, args, root)
    : execFileSync(file, args, {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, ...(step.env ?? {}) }
      });
  if (step.outputPath && step.writesStdout) writeText(step.outputPath, stdout);
}

function writeJson(path: string, value: unknown, pretty: boolean): void {
  writeText(path, JSON.stringify(value, null, pretty ? 2 : 0));
}

function measureAllOptions(root: string, paths: MeasureTruthReportPaths, options: MeasureTruthOptions, stamp: string): MeasureAllOptions {
  const parsed = parseMeasureAllArgs([
    "--release",
    "--latency",
    "--root",
    root,
    "--web-budget",
    paths.webBudget,
    "--cold-start",
    paths.coldStart,
    "--hook-latency",
    paths.hookLatency,
    "--bench-latency",
    paths.benchLatency,
    "--frontend",
    paths.frontend,
    "--stamp",
    stamp,
    ...(paths.l2 ? ["--l2", paths.l2] : []),
    ...(options.noAttribution ? ["--no-attribution"] : []),
    ...(options.noPersist ? ["--no-persist"] : [])
  ]);
  return parsed;
}

export function runMeasureTruth(options: MeasureTruthOptions, deps: MeasureTruthDeps = {}): MeasureTruthOutput {
  if (options.liveL2 && options.l2Path) {
    throw new Error("measure:truth cannot combine --live-l2 with --l2; use --live-l2 to write a fresh L2 report or --l2 to reuse one.");
  }
  const root = resolve(options.root ?? resolveRepoRoot());
  const stamp = options.stamp ?? (deps.now ?? (() => new Date()))().toISOString();
  const built = buildMeasureTruthPlan(options, root, stamp);
  if (!options.dryRun) mkdirSync(built.reportPaths.reportDir, { recursive: true });
  const evidenceBindings: MeasureTruthOutput["evidenceBindings"] = [];
  const producerEvidenceFailures: MeasureAllOptions["producerEvidenceFailures"] = {};

  for (const step of built.plan) {
    if (step.id === "measure-all" || options.dryRun) continue;
    const source = BOUND_SOURCE_STEPS[step.id];
    const before = source ? (deps.captureIdentity ?? captureMeasurementIdentity)(built.root, "system-eval") : undefined;
    let previous: ReturnType<typeof readContainedStableJson> | undefined;
    if (source && step.outputPath && !step.writesStdout) {
      try { previous = readContainedStableJson(built.root, step.outputPath); } catch { /* A first capture has no prior output. */ }
    }
    const observedStartedAt = (deps.now ?? (() => new Date()))().toISOString();
    try { runCommand(step, built.root, deps); }
    catch {
      const affected: readonly SystemEvalBoundSource[] = source ? [source]
        : step.id === "web-build" ? ["webBudget", "frontend"]
        : step.id === "cli-build" ? ["coldStart", "hookLatency", "benchLatency", "frontend"]
        : step.id === "web-budget" ? ["webBudget"] : [];
      if (affected.length === 0) throw new Error(`Truth step ${step.id} failed before evidence admission`);
      for (const failedSource of affected) {
        const reasons = [...(producerEvidenceFailures[failedSource] ?? []), `Truth step ${step.id} failed; its obligation cannot be satisfied by an earlier report`];
        producerEvidenceFailures[failedSource] = reasons;
        evidenceBindings.push({ source: failedSource, status: "unavailable", reasons });
      }
      continue;
    }
    if (source && before && step.outputPath) {
      const after = (deps.captureIdentity ?? captureMeasurementIdentity)(built.root, "system-eval");
      try {
        const observed = readContainedStableJson(built.root, step.outputPath);
        if (previous && observed.sha256 === previous.sha256 && observed.mtimeMs === previous.mtimeMs) {
          throw new Error("Producer did not replace its previous output");
        }
        const report = bindSystemEvalEvidence(observed.value, {
          source, before, after, observedStartedAt, capturedAt: (deps.now ?? (() => new Date()))().toISOString()
        });
        writeJson(step.outputPath, report, options.pretty);
        evidenceBindings.push({ source, status: "bound", reasons: [] });
      } catch {
        const reasons = ["New producer output could not be bound; missing, unchanged or malformed output cannot reuse a previous release claim"];
        producerEvidenceFailures[source] = [...(producerEvidenceFailures[source] ?? []), ...reasons];
        evidenceBindings.push({ source, status: "unavailable", reasons });
      }
    }
  }

  const measurement = options.dryRun
    ? null
    : (deps.measureAll ?? runMeasureAll)(
        { ...measureAllOptions(built.root, built.reportPaths, options, built.stamp), producerEvidenceFailures }
      );

  if (measurement) writeJson(built.reportPaths.measureAll, measurement, options.pretty);

  return {
    schemaVersion: "serai.measure-truth.v1",
    stamp: built.stamp,
    root: built.root,
    dryRun: options.dryRun,
    liveL2: options.liveL2,
    reportPaths: built.reportPaths,
    plan: built.plan,
    measureAllCommand: built.measureAllCommand,
    measurement,
    evidenceBindings
  };
}

function main(): void {
  const options = parseMeasureTruthArgs(process.argv.slice(2));
  const out = runMeasureTruth(options);
  const json = JSON.stringify(out, null, options.pretty ? 2 : 0);
  if (options.outPath) writeText(resolve(options.root ?? resolveRepoRoot(), options.outPath), json);
  console.log(json);
  process.exitCode = measureTruthExitCode(out);
}

/** A printed blocked release must not be mistaken for a successful truth gate. */
export function measureTruthExitCode(output: MeasureTruthOutput): number {
  return output.dryRun || output.measurement?.commitReady === true ? 0 : 1;
}

const invokedPath = process.argv[1] ?? "";
if (invokedPath.endsWith("truth-run.ts") || invokedPath.endsWith("truth-run.js")) {
  main();
}
