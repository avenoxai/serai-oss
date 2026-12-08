import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  rmSync,
  truncateSync,
  writeFileSync
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const MAX_OBSERVATION_BYTES = 1024 * 1024 * 1024;
const MAX_OBSERVATION_ENTRIES = 50_000;
const MiB = 1024 * 1024;
const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
const require = createRequire(import.meta.url);
const buildObservationPath = join(repoRoot, "apps/web/scripts/build-observation.cjs");

type FsFunction = (...args: unknown[]) => unknown;

interface BuildObservationModule {
  captureWebArtifactObservation(
    root: string,
    reportPath: string,
    env: NodeJS.ProcessEnv,
    canonicalBudgets: Readonly<Record<string, number>>
  ): { entries: ReadonlyArray<{ path: string; bytes: number }> };
  captureWebArtifactEndState(
    root: string,
    reportPath: string,
    env: NodeJS.ProcessEnv,
    canonicalBudgets: Readonly<Record<string, number>>
  ): { entries: ReadonlyArray<{ path: string; bytes: number }> };
  computeCoreSourceSnapshot(root: string): { fileCount: number; totalBytes: number };
  computeWebBuildInputSnapshot(root: string, env?: NodeJS.ProcessEnv): {
    web: { fileCount: number; totalBytes: number };
    coreSource: { fileCount: number; totalBytes: number };
    coreDist: { fileCount: number; totalBytes: number };
    dependencyInputs: { fileCount: number; totalBytes: number };
  };
  computeWebBuildOutputSnapshot(root: string): { assetCount: number; assetBytes: number };
  measurementHarnessIdentity(root: string): string;
}

interface SparseTarget {
  afterOpenedFstat?: () => void;
  beforeOpen?: () => void;
}

interface ProbeOptions {
  bodyRoots?: string[];
  recordBodyStats?: boolean;
  sparseTargets?: ReadonlyMap<string, SparseTarget>;
  virtualDirectories?: ReadonlyMap<string, number>;
}

interface ProbeCounters {
  requestedBytes: number;
  observedBytes: number;
  bodyOpens: number;
  bodyStats: string[];
}

interface ProbeApi extends ProbeCounters {
  snapshot(): ProbeCounters;
}

interface MutableFs {
  closeSync: FsFunction;
  existsSync: FsFunction;
  fstatSync: FsFunction;
  lstatSync: FsFunction;
  openSync: FsFunction;
  readSync: FsFunction;
  readdirSync: FsFunction;
  realpathSync: FsFunction;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function expectAggregateRefusal(error: unknown, counters: ProbeCounters): void {
  const message = errorText(error);
  if (
    !message.includes(`exceeds ${MAX_OBSERVATION_BYTES} bytes`) ||
    counters.requestedBytes > MAX_OBSERVATION_BYTES ||
    counters.observedBytes > MAX_OBSERVATION_BYTES
  ) {
    throw new Error(
      `aggregate byte budget violated: error=${JSON.stringify(message)} requestedBytes=${counters.requestedBytes} observedBytes=${counters.observedBytes} limit=${MAX_OBSERVATION_BYTES}`
    );
  }
}

function delta(after: ProbeCounters, before: ProbeCounters): ProbeCounters {
  return {
    requestedBytes: after.requestedBytes - before.requestedBytes,
    observedBytes: after.observedBytes - before.observedBytes,
    bodyOpens: after.bodyOpens - before.bodyOpens,
    bodyStats: after.bodyStats.slice(before.bodyStats.length)
  };
}

function isBelow(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function withObservationProbe<T>(options: ProbeOptions, action: (module: BuildObservationModule, probe: ProbeApi) => T): T {
  const mutableFs = require("node:fs") as MutableFs;
  const mutableChildProcess = require("node:child_process") as { execFileSync: FsFunction };
  const original = {
    closeSync: mutableFs.closeSync,
    existsSync: mutableFs.existsSync,
    fstatSync: mutableFs.fstatSync,
    lstatSync: mutableFs.lstatSync,
    openSync: mutableFs.openSync,
    readSync: mutableFs.readSync,
    readdirSync: mutableFs.readdirSync,
    realpathSync: mutableFs.realpathSync,
    execFileSync: mutableChildProcess.execFileSync
  };
  const bodyRoots = (options.bodyRoots ?? []).map((root) => realpathSync(root));
  const sparseTargets = new Map(
    [...(options.sparseTargets ?? new Map<string, SparseTarget>())].map(([path, target]) => [realpathSync(path), target])
  );
  const virtualDirectories = new Map(
    [...(options.virtualDirectories ?? new Map<string, number>())].map(([path, count]) => [realpathSync(path), count])
  );
  const virtualDirectoryEntries = new Map([...virtualDirectories].map(([directory, count]) => {
    const names = Array.from({ length: count }, (_, index) => `virtual-${index}.txt`).sort((a, b) => a.localeCompare(b));
    return [directory, {
      names,
      dirents: names.map((name) => ({
        name,
        isBlockDevice: () => false,
        isCharacterDevice: () => false,
        isDirectory: () => false,
        isFIFO: () => false,
        isFile: () => true,
        isSocket: () => false,
        isSymbolicLink: () => false
      }))
    }];
  }));
  const virtualLocationCache = new Map<string, { directory: string; index: number } | null>();
  const templateRoot = mkdtempSync(join(tmpdir(), "serai-observation-budget-probe-"));
  const templateFile = join(templateRoot, "empty");
  writeFileSync(templateFile, "");
  const templateStat = lstatSync(templateFile);
  const stableDirectoryPaths = new Set<string>();
  for (const directory of virtualDirectories.keys()) {
    let current = directory;
    const root = bodyRoots.find((candidate) => isBelow(current, candidate));
    if (!root) continue;
    for (;;) {
      stableDirectoryPaths.add(current);
      if (current === root) break;
      current = dirname(current);
    }
  }
  const stableDirectoryStats = new Map([...stableDirectoryPaths].map((path) => [path, original.lstatSync(path)]));
  const stableDirectoryRealpaths = new Map([...stableDirectoryPaths].map((path) => [path, original.realpathSync(path)]));
  const descriptorPaths = new Map<number, string>();
  const virtualDescriptors = new Set<number>();
  const openedFstats = new Map<number, number>();
  const descriptorReads = new Map<number, number>();
  let nextVirtualDescriptor = 1_000_000;
  let requestedBytes = 0;
  let observedBytes = 0;
  let bodyOpens = 0;
  const bodyStats: string[] = [];

  const virtualLocation = (candidate: string): { directory: string; index: number } | undefined => {
    const absolute = resolve(candidate);
    const cached = virtualLocationCache.get(absolute);
    if (cached !== undefined) return cached ?? undefined;
    const directory = dirname(absolute);
    const count = virtualDirectories.get(directory);
    const match = /^virtual-(\d+)\.txt$/.exec(absolute.slice(directory.length + 1));
    if (count === undefined || !match) {
      virtualLocationCache.set(absolute, null);
      return undefined;
    }
    const index = Number(match[1]);
    const location = index >= 0 && index < count ? { directory, index } : null;
    virtualLocationCache.set(absolute, location);
    return location ?? undefined;
  };
  const isBody = (candidate: string): boolean => bodyRoots.some((root) => isBelow(candidate, root) && !isBelow(candidate, join(root, ".git")));
  const markStat = (candidate: string) => {
    const absolute = resolve(candidate);
    if (options.recordBodyStats && isBody(absolute)) bodyStats.push(absolute);
  };

  mutableFs.existsSync = ((candidate: unknown) => {
    if (typeof candidate === "string" && virtualLocation(candidate)) return true;
    return original.existsSync(candidate);
  }) as FsFunction;
  mutableFs.lstatSync = ((candidate: unknown, ...args: unknown[]) => {
    if (typeof candidate === "string") {
      markStat(candidate);
      if (virtualLocation(candidate)) return templateStat;
      const stable = stableDirectoryStats.get(resolve(candidate));
      if (stable) return stable;
    }
    return original.lstatSync(candidate, ...args);
  }) as FsFunction;
  mutableFs.realpathSync = ((candidate: unknown, ...args: unknown[]) => {
    if (typeof candidate === "string") {
      const stable = stableDirectoryRealpaths.get(resolve(candidate));
      if (stable) return stable;
    }
    return original.realpathSync(candidate, ...args);
  }) as FsFunction;
  mutableFs.readdirSync = ((candidate: unknown, optionsArg?: unknown) => {
    const absolute = typeof candidate === "string" ? resolve(candidate) : undefined;
    const entries = absolute ? virtualDirectoryEntries.get(absolute) : undefined;
    if (!entries) return original.readdirSync(candidate, optionsArg);
    if (!optionsArg || typeof optionsArg !== "object" || !(optionsArg as { withFileTypes?: boolean }).withFileTypes) return [...entries.names];
    return [...entries.dirents];
  }) as FsFunction;
  mutableFs.openSync = ((candidate: unknown, ...args: unknown[]) => {
    const absolute = typeof candidate === "string" ? resolve(candidate) : undefined;
    if (absolute) sparseTargets.get(absolute)?.beforeOpen?.();
    const virtual = absolute ? virtualLocation(absolute) : undefined;
    const descriptor = virtual ? nextVirtualDescriptor++ : original.openSync(candidate, ...args) as number;
    if (virtual) virtualDescriptors.add(descriptor);
    if (absolute) {
      descriptorPaths.set(descriptor, absolute);
      if (isBody(absolute)) bodyOpens += 1;
    }
    return descriptor;
  }) as FsFunction;
  mutableFs.fstatSync = ((descriptor: unknown, ...args: unknown[]) => {
    if (typeof descriptor !== "number") return original.fstatSync(descriptor, ...args);
    const stat = virtualDescriptors.has(descriptor) ? templateStat : original.fstatSync(descriptor, ...args);
    const count = (openedFstats.get(descriptor) ?? 0) + 1;
    openedFstats.set(descriptor, count);
    if (count === 1) {
      const path = descriptorPaths.get(descriptor);
      if (path) sparseTargets.get(path)?.afterOpenedFstat?.();
    }
    return stat;
  }) as FsFunction;
  mutableFs.readSync = ((descriptor: unknown, ...args: unknown[]) => {
    const requested = typeof args[2] === "number" ? args[2] : 0;
    const path = typeof descriptor === "number" ? descriptorPaths.get(descriptor) : undefined;
    if (!path || !isBody(path)) return original.readSync(descriptor, ...args);
    requestedBytes += requested;
    const synthetic = sparseTargets.has(path) || virtualDescriptors.has(descriptor as number);
    if (synthetic && Buffer.isBuffer(args[0])) {
      const numericDescriptor = descriptor as number;
      const call = (descriptorReads.get(numericDescriptor) ?? 0) + 1;
      descriptorReads.set(numericDescriptor, call);
      const offset = typeof args[1] === "number" ? args[1] : 0;
      args[0].fill(((call - 1) % 251) + 1, offset, offset + requested);
    }
    const count = synthetic ? requested : original.readSync(descriptor, ...args) as number;
    observedBytes += count;
    return count;
  }) as FsFunction;
  mutableFs.closeSync = ((descriptor: unknown, ...args: unknown[]) => {
    if (typeof descriptor === "number") {
      descriptorPaths.delete(descriptor);
      openedFstats.delete(descriptor);
      descriptorReads.delete(descriptor);
      if (virtualDescriptors.delete(descriptor)) return undefined;
    }
    return original.closeSync(descriptor, ...args);
  }) as FsFunction;
  mutableChildProcess.execFileSync = (() => "") as FsFunction;

  const modulePath = require.resolve(buildObservationPath);
  delete require.cache[modulePath];
  const probe: ProbeApi = {
    get requestedBytes() { return requestedBytes; },
    get observedBytes() { return observedBytes; },
    get bodyOpens() { return bodyOpens; },
    get bodyStats() { return bodyStats; },
    snapshot: () => ({ requestedBytes, observedBytes, bodyOpens, bodyStats: [...bodyStats] })
  };
  try {
    const module = require(modulePath) as BuildObservationModule;
    return action(module, probe);
  } finally {
    delete require.cache[modulePath];
    Object.assign(mutableFs, {
      closeSync: original.closeSync,
      existsSync: original.existsSync,
      fstatSync: original.fstatSync,
      lstatSync: original.lstatSync,
      openSync: original.openSync,
      readSync: original.readSync,
      readdirSync: original.readdirSync,
      realpathSync: original.realpathSync
    });
    mutableChildProcess.execFileSync = original.execFileSync;
    rmSync(templateRoot, { recursive: true, force: true });
  }
}

function write(root: string, path: string, body: string | Buffer = ""): string {
  const absolute = join(root, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, body);
  return absolute;
}

function sparse(root: string, path: string, size: number): string {
  const absolute = write(root, path);
  truncateSync(absolute, size);
  return absolute;
}

function sumFileBytes(paths: string[]): number {
  return paths.reduce((sum, path) => sum + lstatSync(path).size, 0);
}

function makeGitFixture(root: string): void {
  mkdirSync(join(root, ".git/objects"), { recursive: true });
  write(root, ".git/HEAD", `${"a".repeat(40)}\n`);
  write(root, ".git/index");
}

interface InputFixture {
  bodyPaths: string[];
  huge?: string;
}

function makeInputFixture(root: string): InputFixture {
  const bodyPaths = [
    write(root, "apps/web/package.json", "{\"dependencies\":{},\"devDependencies\":{}}"),
    write(root, "packages/core/package.json", "{}"),
    write(root, "packages/core/tsconfig.json", "{}"),
    write(root, "packages/core/dist/index.js", "export {};\n"),
    write(root, "package.json", "{}"),
    write(root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n"),
    write(root, "pnpm-workspace.yaml", "packages: []\n"),
    write(root, "tsconfig.base.json", "{}"),
    write(root, ".env", "SYNTHETIC=1\n"),
    write(root, ".env.local", "SYNTHETIC_LOCAL=1\n"),
    write(root, ".env.production", "SYNTHETIC_PRODUCTION=1\n"),
    write(root, ".env.production.local", "SYNTHETIC_PRODUCTION_LOCAL=1\n"),
    write(root, ".npmrc", "synthetic=true\n"),
    write(root, ".pnpmfile.cjs", "module.exports = {};\n"),
    write(root, ".gitignore", "synthetic-ignored\n"),
    write(root, ".gitattributes", "* text=auto\n")
  ];
  makeGitFixture(root);
  return { bodyPaths };
}

interface CaptureFixture extends InputFixture {
  asset: string;
  coreDist: string;
  coreSource: string;
  report: string;
  webSource: string;
}

function makeCaptureFixture(root: string, componentBytes: number, assetBytes: number): CaptureFixture {
  const input = makeInputFixture(root);
  const webSource = sparse(root, "apps/web/src/large.ts", componentBytes);
  const coreSource = sparse(root, "packages/core/src/large.ts", componentBytes);
  const coreDist = sparse(root, "packages/core/dist/large.js", componentBytes);
  const asset = sparse(root, "apps/web/.next/static/chunks/app.js", assetBytes);
  input.bodyPaths.push(
    webSource,
    coreSource,
    coreDist,
    asset,
    write(root, "apps/web/.next/BUILD_ID", "synthetic-build\n"),
    write(root, "apps/web/.next/app-build-manifest.json", "{\"pages\":{\"/app/layout\":[\"static/chunks/app.js\"]}}"),
    write(root, "apps/web/.next/serai-build-provenance.v1.json", "{\"schemaVersion\":\"synthetic\"}"),
  );
  const report = write(root, "reports/web-budget.json", "{\"synthetic\":true}");
  input.bodyPaths.push(report);
  return { ...input, asset, coreDist, coreSource, report, webSource };
}

function snapshotInputBytes(snapshot: ReturnType<BuildObservationModule["computeWebBuildInputSnapshot"]>): number {
  return snapshot.web.totalBytes + snapshot.coreSource.totalBytes + snapshot.coreDist.totalBytes + snapshot.dependencyInputs.totalBytes;
}

describe("sealed aggregate root observation budget contract", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function temp(label: string): string {
    const root = mkdtempSync(join(tmpdir(), `serai-observation-budget-${label}-`));
    roots.push(root);
    return root;
  }

  it("[expected-red:P01-aggregate] refuses two individually sub-limit core files before cumulative body I/O exceeds 1 GiB", () => {
    const root = temp("two-source-files");
    const first = sparse(root, "packages/core/src/first.ts", 600 * MiB);
    const second = sparse(root, "packages/core/src/second.ts", 600 * MiB);
    write(root, "packages/core/package.json", "{}");
    write(root, "packages/core/tsconfig.json", "{}");
    let error: unknown;
    withObservationProbe({ bodyRoots: [root], sparseTargets: new Map([[first, {}], [second, {}]]) }, (module, probe) => {
      try {
        module.computeCoreSourceSnapshot(root);
      } catch (caught) {
        error = caught;
      }
      expectAggregateRefusal(error, probe.snapshot());
    });
  });

  it("[expected-red:P01-aggregate] applies the same cumulative budget to exported build-output snapshots", () => {
    const root = temp("output-assets");
    const first = sparse(root, "apps/web/.next/static/a.js", 600 * MiB);
    const second = sparse(root, "apps/web/.next/static/b.js", 600 * MiB);
    write(root, "apps/web/.next/BUILD_ID", "synthetic\n");
    write(root, "apps/web/.next/app-build-manifest.json", "{\"pages\":{\"/app/layout\":[\"static/a.js\",\"static/b.js\"]}}");
    let error: unknown;
    withObservationProbe({
      bodyRoots: [root],
      sparseTargets: new Map([[first, {}], [second, {}]])
    }, (module, probe) => {
      try {
        module.computeWebBuildOutputSnapshot(root);
      } catch (caught) {
        error = caught;
      }
      expectAggregateRefusal(error, probe.snapshot());
    });
  });

  it("[expected-red:P01-aggregate] applies the same cumulative budget to the public harness-identity snapshot", () => {
    const root = temp("harness");
    const targets = [
      sparse(root, "apps/web/scripts/check-build-budgets.mjs", 400 * MiB),
      sparse(root, "apps/web/scripts/build-provenance.mjs", 400 * MiB),
      sparse(root, "apps/web/scripts/build-observation.cjs", 400 * MiB)
    ];
    let error: unknown;
    withObservationProbe({ bodyRoots: [root], sparseTargets: new Map(targets.map((path) => [path, {}])) }, (module, probe) => {
      try {
        module.measurementHarnessIdentity(root);
      } catch (caught) {
        error = caught;
      }
      expectAggregateRefusal(error, probe.snapshot());
    });
  });

  it.each([
    ["captureWebArtifactObservation", (module: BuildObservationModule, root: string) => module.captureWebArtifactObservation(root, "reports/web-budget.json", { NODE_ENV: "production" }, { "/app/layout": 10_240 })],
    ["captureWebArtifactEndState", (module: BuildObservationModule, root: string) => module.captureWebArtifactEndState(root, "reports/web-budget.json", { NODE_ENV: "production" }, { "/app/layout": 10_240 })]
  ] as const)("[expected-red:P01-aggregate] shares one root budget across mixed web/core/dist/control/output paths through %s", (_name, capture) => {
    const root = temp("mixed-capture");
    const fixture = makeCaptureFixture(root, 340 * MiB, 6 * MiB);
    const sparseTargets = new Map([
      [fixture.webSource, {}],
      [fixture.coreSource, {}],
      [fixture.coreDist, {}],
      [fixture.asset, {}]
    ]);
    let error: unknown;
    withObservationProbe({ bodyRoots: [root], recordBodyStats: true, sparseTargets }, (module, probe) => {
      try {
        capture(module, root);
      } catch (caught) {
        error = caught;
      }
      expectAggregateRefusal(error, probe.snapshot());
      for (const path of [fixture.webSource, fixture.coreSource, fixture.coreDist, fixture.asset, fixture.report]) {
        expect(probe.bodyStats).toContain(realpathSync(path));
      }
    });
  });

  it("[expected-red:P01-aggregate] accepts the exact 1 GiB input boundary and reuses a duplicate control observation", () => {
    const root = temp("exact-input");
    const fixture = makeInputFixture(root);
    const huge = write(root, "apps/web/src/exact.ts");
    fixture.bodyPaths.push(huge);
    const fixedBytes = sumFileBytes(fixture.bodyPaths);
    truncateSync(huge, MAX_OBSERVATION_BYTES - fixedBytes);
    withObservationProbe({ bodyRoots: [root], sparseTargets: new Map([[huge, {}]]) }, (module, probe) => {
      const snapshot = module.computeWebBuildInputSnapshot(root, { NODE_ENV: "production" });
      expect(snapshotInputBytes(snapshot)).toBe(MAX_OBSERVATION_BYTES);
      expect(probe.requestedBytes).toBe(MAX_OBSERVATION_BYTES);
      expect(probe.observedBytes).toBe(MAX_OBSERVATION_BYTES);
    });
  });

  it.each(["before-open", "after-opened-fstat"])("keeps cumulative requests within the exact remaining budget when the last file grows %s", (phase) => {
    const root = temp(`growth-${phase}`);
    const packagePath = write(root, "packages/core/package.json", "{}");
    const tsconfigPath = write(root, "packages/core/tsconfig.json", "{}");
    const first = sparse(root, "packages/core/src/first.ts", 600 * MiB);
    const fixedBytes = lstatSync(packagePath).size + lstatSync(tsconfigPath).size + lstatSync(first).size;
    const secondSize = MAX_OBSERVATION_BYTES - fixedBytes;
    const second = sparse(root, "packages/core/src/second.ts", secondSize);
    const grow = () => truncateSync(second, secondSize + MiB);
    let error: unknown;
    const targets = new Map<string, SparseTarget>([
      [first, {}],
      [second, phase === "before-open" ? { beforeOpen: grow } : { afterOpenedFstat: grow }]
    ]);
    withObservationProbe({
      bodyRoots: [root],
      sparseTargets: targets
    }, (module, probe) => {
      try {
        module.computeCoreSourceSnapshot(root);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeDefined();
      expect(probe.requestedBytes).toBeLessThanOrEqual(MAX_OBSERVATION_BYTES);
      expect(probe.observedBytes).toBeLessThanOrEqual(MAX_OBSERVATION_BYTES);
    });
  });

  it("[expected-red:P01-aggregate] aggregates the 50,000-entry boundary across web/core/dist/control components", ({ task }) => {
    // This boundary must retain its explicit fleet-load budget.
    expect(task.timeout).toBe(90_000);
    const exactRoot = temp("entry-exact");
    const excessRoot = temp("entry-excess");
    makeInputFixture(exactRoot);
    makeInputFixture(excessRoot);
    const virtualDirectories = new Map([
      [join(exactRoot, "apps/web/virtual"), 24_992],
      [join(exactRoot, "packages/core/src"), 24_992],
      [join(excessRoot, "apps/web/virtual"), 24_993],
      [join(excessRoot, "packages/core/src"), 24_992]
    ]);
    for (const directory of virtualDirectories.keys()) mkdirSync(directory, { recursive: true });
    withObservationProbe({ bodyRoots: [exactRoot, excessRoot], virtualDirectories }, (module, probe) => {
      const beforeExact = probe.snapshot();
      let exact: ReturnType<BuildObservationModule["computeWebBuildInputSnapshot"]> | undefined;
      let exactError: unknown;
      try {
        exact = module.computeWebBuildInputSnapshot(exactRoot, { NODE_ENV: "production" });
      } catch (caught) {
        exactError = caught;
      }
      const exactDelta = delta(probe.snapshot(), beforeExact);
      const exactEntries = exact
        ? exact.web.fileCount + exact.coreSource.fileCount + exact.coreDist.fileCount + exact.dependencyInputs.fileCount
        : -1;

      const beforeExcess = probe.snapshot();
      let excessError: unknown;
      try {
        module.computeWebBuildInputSnapshot(excessRoot, { NODE_ENV: "production" });
      } catch (caught) {
        excessError = caught;
      }
      const excessDelta = delta(probe.snapshot(), beforeExcess);
      if (
        exactError !== undefined ||
        exactEntries !== MAX_OBSERVATION_ENTRIES ||
        exactDelta.bodyOpens > MAX_OBSERVATION_ENTRIES ||
        !errorText(excessError).includes(`exceeds ${MAX_OBSERVATION_ENTRIES} files`) ||
        excessDelta.bodyOpens > MAX_OBSERVATION_ENTRIES
      ) {
        throw new Error(
          `aggregate entry budget violated: exactError=${JSON.stringify(errorText(exactError))} exactEntries=${exactEntries} exactBodyOpens=${exactDelta.bodyOpens} excessError=${JSON.stringify(errorText(excessError))} excessBodyOpens=${excessDelta.bodyOpens} limit=${MAX_OBSERVATION_ENTRIES}`
        );
      }
    });
  }, 90_000);

  it("gives separate roots and a final recapture independent exact-boundary lifetimes", () => {
    const firstRoot = temp("lifetime-first");
    const secondRoot = temp("lifetime-second");
    const fixtures = [firstRoot, secondRoot].map((root) => {
      const packagePath = write(root, "packages/core/package.json", "{}");
      const tsconfigPath = write(root, "packages/core/tsconfig.json", "{}");
      const huge = sparse(root, "packages/core/src/exact.ts", MAX_OBSERVATION_BYTES - lstatSync(packagePath).size - lstatSync(tsconfigPath).size);
      return huge;
    });
    withObservationProbe({ bodyRoots: [firstRoot, secondRoot], sparseTargets: new Map(fixtures.map((path) => [path, {}])) }, (module, probe) => {
      for (const root of [firstRoot, secondRoot, firstRoot]) {
        const before = probe.snapshot();
        const snapshot = module.computeCoreSourceSnapshot(root);
        const observed = delta(probe.snapshot(), before);
        expect(snapshot.totalBytes).toBe(MAX_OBSERVATION_BYTES);
        expect(observed.requestedBytes).toBe(MAX_OBSERVATION_BYTES);
        expect(observed.observedBytes).toBe(MAX_OBSERVATION_BYTES);
      }
    });
  });
});
