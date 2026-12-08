import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runMeasureAll } from "../../../src/system-eval/measure-all.js";
import { createPerfCapture } from "../../../src/system-eval/perf/capture.js";
import { runPerfCli } from "../../../src/system-eval/perf/cli.js";
import { readContainedStableJson } from "../../../src/system-eval/perf/report-reader.js";
import type { PerfGoal } from "../../../src/system-eval/perf/types.js";

function probeFileSymlink(): boolean {
  const root = mkdtempSync(join(tmpdir(), "serai-symlink-probe-"));
  try {
    const target = join(root, "target.txt");
    writeFileSync(target, "ok");
    symlinkSync(target, join(root, "link.txt"));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
// The probe decides only on win32 (unprivileged Windows cannot create file
// symlinks). Everywhere else the leaf-symlink assertion always runs, so a POSIX
// host where symlinks break fails loudly instead of skipping.
const canSymlinkFile = process.platform !== "win32" || probeFileSymlink();
// On Windows the test's own swap (renaming a directory that holds the open report
// descriptor) is refused with EPERM before the reader's identity check can see a
// replacement, so the ancestor/root cases would pass without exercising it. They
// are reported as skipped there instead of green.
const raceTargets = ["ancestor", "leaf", "root"];
const exercisedRaceTargets = process.platform === "win32" ? ["leaf"] : raceTargets;
const unexercisedRaceTargets = raceTargets.filter((target) => !exercisedRaceTargets.includes(target));

const MAX_REPORT_BYTES = 16 * 1024 * 1024;
const MAX_OBSERVATION_BYTES = 1024 * 1024 * 1024;
const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
const require = createRequire(import.meta.url);
const buildObservationPath = join(repoRoot, "apps/web/scripts/build-observation.cjs");

type FsFunction = (...args: unknown[]) => unknown;
type MutableFs = Record<"openSync" | "fstatSync" | "readFileSync" | "readSync" | "readvSync" | "closeSync", FsFunction>;

interface ProbeHooks {
  beforeTargetOpen?: () => void;
  afterFirstTargetFstat?: () => void;
  beforeFirstTargetRead?: () => void;
  readSyncResult?: (requestedBytes: number, call: number) => number | undefined;
  targetFstatSizeAfterFirst?: number;
}

interface ProbeResult<T> {
  value?: T;
  error?: unknown;
  observedBytes: number;
  targetOpened: boolean;
  targetReadCalls: number;
  descriptorClosed?: boolean;
  openedPaths: string[];
}

function runWithOwnedDescriptorProbe<T>(targetPath: string, hooks: ProbeHooks, action: () => T): ProbeResult<T> {
  const mutableFs = require("node:fs") as MutableFs;
  const original = {
    openSync: mutableFs.openSync,
    fstatSync: mutableFs.fstatSync,
    readFileSync: mutableFs.readFileSync,
    readSync: mutableFs.readSync,
    readvSync: mutableFs.readvSync,
    closeSync: mutableFs.closeSync
  };
  const absoluteTarget = realpathSync(targetPath);
  const openedPaths: string[] = [];
  let targetDescriptor: number | undefined;
  const activeTargetDescriptors = new Set<number>();
  let targetFstats = 0;
  let targetReadCalls = 0;
  let observedBytes = 0;
  let closeObserved = false;
  let readHookRan = false;
  let openHookRan = false;
  let insideReadFile = false;

  mutableFs.openSync = ((path: unknown, ...args: unknown[]) => {
    const absolute = typeof path === "string" ? resolve(path) : undefined;
    if (absolute) openedPaths.push(absolute);
    // The hook may itself open the target (appendFileSync). Inject the race
    // once, before the reader's open, rather than recursively reinjecting it.
    if (absolute === absoluteTarget && !openHookRan) {
      openHookRan = true;
      hooks.beforeTargetOpen?.();
    }
    const descriptor = original.openSync(path, ...args) as number;
    if (absolute === absoluteTarget) {
      targetDescriptor = descriptor;
      activeTargetDescriptors.add(descriptor);
    }
    return descriptor;
  });
  mutableFs.fstatSync = ((descriptor: unknown, ...args: unknown[]) => {
    const stat = original.fstatSync(descriptor, ...args);
    if (typeof descriptor === "number" && activeTargetDescriptors.has(descriptor)) {
      targetFstats += 1;
      if (targetFstats === 1) hooks.afterFirstTargetFstat?.();
      if (targetFstats > 1 && hooks.targetFstatSizeAfterFirst !== undefined) {
        return new Proxy(stat as object, {
          get(target, property, receiver) {
            if (property === "size") return hooks.targetFstatSizeAfterFirst;
            return Reflect.get(target, property, receiver);
          }
        });
      }
    }
    return stat;
  });
  const beforeRead = (descriptor: unknown) => {
    if (typeof descriptor !== "number" || !activeTargetDescriptors.has(descriptor)) return false;
    targetReadCalls += 1;
    if (!readHookRan) {
      readHookRan = true;
      hooks.beforeFirstTargetRead?.();
    }
    return true;
  };
  mutableFs.readFileSync = ((descriptorOrPath: unknown, ...args: unknown[]) => {
    const owned = beforeRead(descriptorOrPath);
    insideReadFile = owned;
    let result: unknown;
    try {
      result = original.readFileSync(descriptorOrPath, ...args);
    } finally {
      insideReadFile = false;
    }
    if (owned) observedBytes += typeof result === "string" ? Buffer.byteLength(result) : (result as Buffer).byteLength;
    return result;
  });
  mutableFs.readSync = ((descriptor: unknown, ...args: unknown[]) => {
    const owned = !insideReadFile && beforeRead(descriptor);
    const requested = typeof args[2] === "number" ? args[2] : 0;
    const synthetic = owned ? hooks.readSyncResult?.(requested, targetReadCalls) : undefined;
    if (synthetic !== undefined && Buffer.isBuffer(args[0])) {
      const offset = typeof args[1] === "number" ? args[1] : 0;
      args[0].fill(((targetReadCalls - 1) % 251) + 1, offset, offset + synthetic);
    }
    const bytesRead = synthetic ?? original.readSync(descriptor, ...args) as number;
    if (owned) observedBytes += bytesRead;
    return bytesRead;
  });
  mutableFs.readvSync = ((descriptor: unknown, ...args: unknown[]) => {
    const owned = !insideReadFile && beforeRead(descriptor);
    const bytesRead = original.readvSync(descriptor, ...args) as number;
    if (owned) observedBytes += bytesRead;
    return bytesRead;
  });
  mutableFs.closeSync = ((descriptor: unknown, ...args: unknown[]) => {
    if (typeof descriptor === "number" && activeTargetDescriptors.has(descriptor)) {
      closeObserved = true;
      activeTargetDescriptors.delete(descriptor);
    }
    return original.closeSync(descriptor, ...args);
  });
  syncBuiltinESMExports();

  let value: T | undefined;
  let error: unknown;
  let descriptorClosed: boolean | undefined;
  try {
    value = action();
  } catch (caught) {
    error = caught;
  } finally {
    if (targetDescriptor !== undefined) {
      try {
        original.fstatSync(targetDescriptor);
        descriptorClosed = false;
      } catch (caught) {
        descriptorClosed = (caught as NodeJS.ErrnoException).code === "EBADF";
      }
      descriptorClosed = descriptorClosed && closeObserved;
    }
    Object.assign(mutableFs, original);
    syncBuiltinESMExports();
  }
  return {
    value,
    error,
    observedBytes,
    targetOpened: targetDescriptor !== undefined,
    targetReadCalls,
    descriptorClosed,
    openedPaths
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function withCwd<T>(cwd: string, action: () => T): T {
  const previous = process.cwd();
  process.chdir(cwd);
  try {
    return action();
  } finally {
    process.chdir(previous);
  }
}

function contractGoal(): PerfGoal {
  return {
    schemaVersion: "serai.perf-goal.v1",
    goalId: "report-reader-contract",
    profiles: ["truth"],
    environment: { requireExactFingerprint: false },
    decision: { requireAllQuality: true, requireAllBudgets: true, requireOnePrimaryImproves: false },
    metrics: [{ key: "contract.synthetic", role: "protected", direction: "minimize", required: false }],
    quality: { absoluteFloors: [], baselineNonRegression: [], exactInvariants: [], minimumSignalCoverageRatio: 0 },
    requiredCollectors: [],
    protectedArtifacts: []
  };
}

function emptyCollection() {
  return {
    metrics: {},
    metricProvenance: {},
    quality: { floors: {}, signals: {}, invariants: {}, coverage: {} },
    collectors: {},
    artifactPaths: []
  };
}

interface BuildObservationModule {
  computeCoreSourceSnapshot(root: string): { totalBytes: number };
  computeWebBuildOutputSnapshot(root: string): { assetBytes: number };
}

function freshBuildObservation(): BuildObservationModule {
  const modulePath = require.resolve(buildObservationPath);
  delete require.cache[modulePath];
  return require(modulePath) as BuildObservationModule;
}

function clearBuildObservation(): void {
  delete require.cache[require.resolve(buildObservationPath)];
}

describe("sealed report-reader allocation contract", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function temp(label: string): string {
    const root = mkdtempSync(join(tmpdir(), `serai-report-contract-${label}-`));
    roots.push(root);
    return root;
  }

  function write(root: string, path: string, body: string | Buffer): string {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, body);
    return absolute;
  }

  it("accepts valid JSON whose body is exactly the 16 MiB limit", () => {
    const root = temp("exact-limit");
    const body = Buffer.from(`{\"x\":\"${"a".repeat(MAX_REPORT_BYTES - 8)}\"}`);
    expect(body.byteLength).toBe(MAX_REPORT_BYTES);
    const report = write(root, "reports/exact.json", body);
    const probed = runWithOwnedDescriptorProbe(report, {}, () => readContainedStableJson(root, "reports/exact.json"));
    expect(probed.error).toBeUndefined();
    expect(probed.value).toMatchObject({ bytes: MAX_REPORT_BYTES, relativePath: "reports/exact.json" });
    expect(probed.observedBytes).toBe(MAX_REPORT_BYTES);
    expect(probed.descriptorClosed).toBe(true);
  });

  it("rejects an initially oversized report before opening or reading a descriptor", () => {
    const root = temp("initial-oversize");
    const report = write(root, "reports/oversize.json", Buffer.alloc(MAX_REPORT_BYTES + 1, 0x20));
    const probed = runWithOwnedDescriptorProbe(report, {}, () => readContainedStableJson(root, "reports/oversize.json"));
    expect(errorText(probed.error)).toContain(`report exceeds ${MAX_REPORT_BYTES} bytes`);
    expect(probed.targetOpened).toBe(false);
    expect(probed.observedBytes).toBe(0);
  });

  it("[expected-red:R3] bounds body I/O when a file grows after path stat but before open", () => {
    const root = temp("grow-before-open");
    const report = write(root, "reports/grow.json", "{\"ok\":true}");
    const probed = runWithOwnedDescriptorProbe(report, {
      beforeTargetOpen: () => appendFileSync(report, Buffer.alloc(MAX_REPORT_BYTES + 1, 0x20))
    }, () => readContainedStableJson(root, "reports/grow.json"));
    expect(probed.error).toBeDefined();
    expect(probed.observedBytes).toBe(0);
    expect(probed.descriptorClosed).toBe(true);
  });

  it("[expected-red:R3] bounds body I/O when a file grows after the opened-descriptor stat", () => {
    const root = temp("grow-after-fstat");
    const report = write(root, "reports/grow.json", "{\"ok\":true}");
    const probed = runWithOwnedDescriptorProbe(report, {
      afterFirstTargetFstat: () => appendFileSync(report, Buffer.alloc(MAX_REPORT_BYTES + 1, 0x20))
    }, () => readContainedStableJson(root, "reports/grow.json"));
    expect(probed.error).toBeDefined();
    expect(probed.observedBytes).toBeLessThanOrEqual(MAX_REPORT_BYTES);
    expect(probed.descriptorClosed).toBe(true);
  });

  it("rejects descriptor shrink/change and closes the owned descriptor", () => {
    const root = temp("shrink");
    const report = write(root, "reports/shrink.json", "{\"ok\":true,\"padding\":\"abcdef\"}");
    const probed = runWithOwnedDescriptorProbe(report, {
      afterFirstTargetFstat: () => truncateSync(report, 4)
    }, () => readContainedStableJson(root, "reports/shrink.json"));
    expect(errorText(probed.error)).toMatch(/identity changed|Unexpected end/);
    expect(probed.observedBytes).toBeLessThanOrEqual(MAX_REPORT_BYTES);
    expect(probed.descriptorClosed).toBe(true);
  });

  it.skip.each(unexercisedRaceTargets)("rejects %s replacement during owned descriptor read and closes it (not exercised on Windows: the directory swap itself is refused with EPERM)", () => {});

  it.each(exercisedRaceTargets)("rejects %s replacement during owned descriptor read and closes it", (target) => {
    const root = temp(`replace-${target}`);
    const report = write(root, "reports/value.json", "{\"value\":1}");
    const saved = join(dirname(root), `${basename(root)}-saved-${target}`);
    roots.push(saved);
    const outside = temp(`replace-outside-${target}`);
    write(outside, "value.json", "{\"value\":2}");
    const probed = runWithOwnedDescriptorProbe(report, {
      beforeFirstTargetRead: () => {
        if (target === "ancestor") {
          renameSync(join(root, "reports"), saved);
          symlinkSync(outside, join(root, "reports"), process.platform === "win32" ? "junction" : "dir");
        } else if (target === "leaf") {
          renameSync(report, saved);
          writeFileSync(report, "{\"value\":2}");
        } else {
          renameSync(root, saved);
          mkdirSync(root);
        }
      }
    }, () => readContainedStableJson(root, "reports/value.json"));
    expect(errorText(probed.error)).toMatch(/identity changed|ENOENT/);
    expect(probed.targetReadCalls).toBeGreaterThan(0);
    expect(probed.observedBytes).toBeLessThanOrEqual(MAX_REPORT_BYTES);
    expect(probed.descriptorClosed).toBe(true);
    if (target === "ancestor" && existsSync(saved)) {
      rmSync(join(root, "reports"), { force: true });
      renameSync(saved, join(root, "reports"));
    } else if (target === "leaf" && existsSync(saved)) {
      rmSync(report, { force: true });
      renameSync(saved, report);
    } else if (target === "root" && existsSync(saved)) {
      rmSync(root, { recursive: true, force: true });
      renameSync(saved, root);
    }
  });

  it("resolves selected-root-relative API paths from outside and root cwd and supports absolute paths", () => {
    const root = temp("api-positive");
    const outside = temp("api-outside-cwd");
    const report = write(root, "reports/value.json", "{\"origin\":\"root\"}");
    for (const cwd of [outside, root]) {
      const relativeObservation = withCwd(cwd, () => readContainedStableJson(root, "reports/value.json"));
      expect(relativeObservation).toMatchObject({ relativePath: "reports/value.json", value: { origin: "root" } });
    }
    const absoluteObservation = withCwd(outside, () => readContainedStableJson(root, report));
    expect(absoluteObservation.sha256).toBe(createHash("sha256").update("{\"origin\":\"root\"}").digest("hex"));
  });

  it("[expected-red:R3] resolves selected-root-relative API paths from a nested cwd when the nested candidate is missing", () => {
    const root = temp("api-nested-missing");
    const nested = join(root, "nested", "cwd");
    mkdirSync(nested, { recursive: true });
    write(root, "reports/value.json", "{\"origin\":\"root\"}");
    const observation = withCwd(nested, () => readContainedStableJson(root, "reports/value.json"));
    expect(observation).toMatchObject({ relativePath: "reports/value.json", value: { origin: "root" } });
  });

  it("[expected-red:R3] resolves selected-root-relative API paths from a nested cwd even when a nested decoy exists", () => {
    const root = temp("api-nested-decoy");
    const nested = join(root, "nested", "cwd");
    mkdirSync(nested, { recursive: true });
    write(root, "reports/value.json", "{\"origin\":\"root\"}");
    write(nested, "reports/value.json", "{\"origin\":\"nested-decoy\"}");
    const observation = withCwd(nested, () => readContainedStableJson(root, "reports/value.json"));
    expect(observation).toMatchObject({ relativePath: "reports/value.json", value: { origin: "root" } });
  });

  it("rejects traversal, internal/external symlink ancestors, a symlink leaf, and a symlink root", () => {
    const root = temp("path-refusal");
    const outside = temp("path-refusal-outside");
    const internal = write(root, "actual/internal.json", "{\"internal\":true}");
    write(outside, "outside.json", "{\"outside\":true}");
    expect(() => readContainedStableJson(root, "../outside.json")).toThrow("report path resolves outside the selected root");
    symlinkSync(outside, join(root, "external-link"), process.platform === "win32" ? "junction" : "dir");
    expect(() => readContainedStableJson(root, "external-link/outside.json")).toThrow("report ancestor must be a canonical non-symlink directory");
    symlinkSync(dirname(internal), join(root, "internal-link"), process.platform === "win32" ? "junction" : "dir");
    expect(() => readContainedStableJson(root, "internal-link/internal.json")).toThrow("report ancestor must be a canonical non-symlink directory");
    if (canSymlinkFile) {
      symlinkSync(internal, join(root, "leaf.json"));
      expect(() => readContainedStableJson(root, "leaf.json")).toThrow("report must be a regular non-symlink file");
    }
    const rootLink = join(dirname(root), `${basename(root)}-link`);
    roots.push(rootLink);
    symlinkSync(root, rootLink, process.platform === "win32" ? "junction" : "dir");
    expect(() => readContainedStableJson(rootLink, "actual/internal.json")).toThrow("report root must be a directory, not a symlink");
  });

  it("preserves the normal createPerfCapture selected-root-relative route", () => {
    const root = temp("capture-route");
    const report = write(root, "reports/web.json", "{\"synthetic\":true}");
    let verified = false;
    const probed = runWithOwnedDescriptorProbe(report, {}, () => createPerfCapture({
      goal: contractGoal(), ref: "candidate", profile: "truth", root,
      webBudgetReport: { path: "reports/web.json", report: { synthetic: true } }
    }, {
      collect: emptyCollection,
      verifyWebReport: () => {
        verified = true;
        return { warnings: ["synthetic report intentionally lacks production build evidence"] };
      }
    }));
    expect(probed.error).toBeUndefined();
    expect(probed.observedBytes).toBe(Buffer.byteLength("{\"synthetic\":true}"));
    expect(probed.descriptorClosed).toBe(true);
    expect(verified).toBe(true);
  });

  it("preserves the normal runMeasureAll selected-root-relative route", () => {
    const root = temp("measure-route");
    const body = "{\"hubLift\":{\"u\":-11,\"deltaSuccessPp\":9,\"deltaKtokUncached\":20}}";
    const report = write(root, "reports/l2.json", body);
    const probed = runWithOwnedDescriptorProbe(report, {}, () => runMeasureAll({
      latency: false,
      live: false,
      pretty: false,
      noPersist: true,
      noAttribution: true,
      root,
      l2Path: "reports/l2.json"
    }, {
      token: () => ({ meanTokens: 1, medianTokens: 1, allSurvived: true }),
      perf: emptyCollection,
      git: () => ({ head: "a".repeat(40), dirty: false })
    }));
    expect(probed.error).toBeUndefined();
    expect(probed.value?.measurement.l2_u).toBe(-11);
    expect(probed.observedBytes).toBe(Buffer.byteLength(body));
    expect(probed.descriptorClosed).toBe(true);
  });

  it("preserves documented CLI cwd-relative syntax by normalizing once before the API boundary", () => {
    const fixture = mkdtempSync(join(repoRoot, ".report-reader-contract-cli-"));
    roots.push(fixture);
    const report = write(fixture, "cli-web.json", "{}");
    const goalPath = write(fixture, "goal.json", JSON.stringify(contractGoal()));
    const outPath = join(fixture, "capture.json");
    const relativeFromCwd = relative(fixture, report);
    const probed = runWithOwnedDescriptorProbe(report, {}, () => withCwd(fixture, () => runPerfCli([
      "capture",
      "--goal", goalPath,
      "--root", repoRoot,
      "--profile", "truth",
      "--web-budget", relativeFromCwd,
      "--out", outPath
    ])));
    expect(probed.error).toBeUndefined();
    expect(probed.value).toBe(2);
    expect(probed.openedPaths).toContain(report);
    expect(probed.observedBytes).toBe(2);
    expect(probed.descriptorClosed).toBe(true);
  });

  it("[expected-red:R3] bounds exported build-output control JSON I/O after an opened path grows", () => {
    const root = temp("build-control-growth");
    write(root, "apps/web/.next/BUILD_ID", "synthetic-build");
    const manifest = write(root, "apps/web/.next/app-build-manifest.json", JSON.stringify({ pages: { "/": ["static/a.js"] } }));
    write(root, "apps/web/.next/static/a.js", "export default 1;");
    const probed = runWithOwnedDescriptorProbe(manifest, {
      afterFirstTargetFstat: () => appendFileSync(manifest, Buffer.alloc(MAX_REPORT_BYTES + 1, 0x20))
    }, () => freshBuildObservation().computeWebBuildOutputSnapshot(root));
    clearBuildObservation();
    expect(probed.error).toBeDefined();
    expect(probed.observedBytes).toBeLessThanOrEqual(MAX_REPORT_BYTES);
    expect(probed.descriptorClosed).toBe(true);
  });

  it("rejects an exported build-output asset above its canonical producer budget before descriptor I/O", () => {
    const root = temp("build-asset-oversize");
    write(root, "apps/web/.next/BUILD_ID", "synthetic-build");
    write(root, "apps/web/.next/app-build-manifest.json", JSON.stringify({ pages: { "/": ["static/a.js"] } }));
    const asset = write(root, "apps/web/.next/static/a.js", "x");
    truncateSync(asset, MAX_OBSERVATION_BYTES + 1);
    const probed = runWithOwnedDescriptorProbe(asset, {}, () => freshBuildObservation().computeWebBuildOutputSnapshot(root));
    clearBuildObservation();
    expect(errorText(probed.error)).toContain(`exceeds ${MAX_OBSERVATION_BYTES} bytes`);
    expect(probed.targetOpened).toBe(false);
    expect(probed.observedBytes).toBe(0);
  });

  it("[expected-red:R3] bounds streamed exported core-source I/O when the descriptor grows after its first stat", () => {
    const root = temp("build-source-growth");
    const source = write(root, "packages/core/src/value.ts", "export const value = 1;\n");
    write(root, "packages/core/package.json", "{}");
    write(root, "packages/core/tsconfig.json", "{}");
    const probed = runWithOwnedDescriptorProbe(source, {
      targetFstatSizeAfterFirst: MAX_OBSERVATION_BYTES + 1,
      readSyncResult: (requested, call) => call <= (MAX_OBSERVATION_BYTES / (1024 * 1024)) + 1 ? requested : 0
    }, () => freshBuildObservation().computeCoreSourceSnapshot(root));
    clearBuildObservation();
    expect(probed.error).toBeDefined();
    expect(probed.observedBytes).toBeLessThanOrEqual(MAX_OBSERVATION_BYTES);
    expect(probed.descriptorClosed).toBe(true);
  });
});
