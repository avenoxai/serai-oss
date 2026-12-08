import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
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
const GROWN_REPORT_BYTES = 1024 * 1024;
const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
const require = createRequire(import.meta.url);
const buildObservationPath = join(repoRoot, "apps/web/scripts/build-observation.cjs");

type FsFunction = (...args: unknown[]) => unknown;

interface ArtifactObservation {
  reportSha256?: string;
}

interface BuildObservationModule {
  captureWebArtifactObservation(root: string, reportPath: string, env: NodeJS.ProcessEnv, budgets: Readonly<Record<string, number>>): ArtifactObservation;
  captureWebArtifactEndState(root: string, reportPath: string, env: NodeJS.ProcessEnv, budgets: Readonly<Record<string, number>>): ArtifactObservation;
}

interface ProbeOptions {
  growReportAtOutputObservation?: boolean;
}

interface ProbeApi {
  readonly requestedBytes: number;
  readonly observedBytes: number;
  readonly reportBodyBytes: number;
  readonly openDescriptors: number;
  readonly reportGrown: boolean;
}

interface MutableFs {
  closeSync: FsFunction;
  openSync: FsFunction;
  readSync: FsFunction;
  lstatSync: FsFunction;
}

interface Fixture {
  bodyPaths: string[];
  buildId: string;
  huge: string;
  report: string;
  reportBytes: Buffer;
  root: string;
}

function isBelow(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function write(root: string, path: string, body: string | Buffer = ""): string {
  const absolute = join(root, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, body);
  return absolute;
}

function makeExactFixture(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-report-input-overlap-")));
  const bodyPaths = [
    write(root, "apps/web/package.json", "{\"dependencies\":{},\"devDependencies\":{}}"),
    write(root, "apps/web/review-report.json", "{}"),
    write(root, "packages/core/package.json", "{}"),
    write(root, "packages/core/tsconfig.json", "{}"),
    write(root, "packages/core/src/index.ts", "export {};\n"),
    write(root, "packages/core/dist/index.js", "export {};\n"),
    write(root, "package.json", "{}"),
    write(root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n"),
    write(root, "pnpm-workspace.yaml", "packages: []\n"),
    write(root, "tsconfig.base.json", "{}"),
    write(root, "apps/web/.next/BUILD_ID", "synthetic-build\n"),
    write(root, "apps/web/.next/app-build-manifest.json", "{\"pages\":{\"/app/layout\":[\"static/app.js\"]}}"),
    write(root, "apps/web/.next/serai-build-provenance.v1.json", "{}"),
    write(root, "apps/web/.next/static/app.js", "x")
  ];
  mkdirSync(join(root, ".git/objects"), { recursive: true });
  writeFileSync(join(root, ".git/HEAD"), `${"a".repeat(40)}\n`);
  writeFileSync(join(root, ".git/index"), "");
  const huge = write(root, "apps/web/src/exact.ts");
  bodyPaths.push(huge);
  const fixedBytes = bodyPaths.reduce((sum, path) => sum + lstatSync(path).size, 0);
  truncateSync(huge, MAX_OBSERVATION_BYTES - fixedBytes);
  const report = join(root, "apps/web/review-report.json");
  return {
    bodyPaths,
    buildId: join(root, "apps/web/.next/BUILD_ID"),
    huge,
    report,
    reportBytes: Buffer.from("{}"),
    root
  };
}

function withObservationProbe<T>(fixture: Fixture, options: ProbeOptions, action: (module: BuildObservationModule, probe: ProbeApi) => T): T {
  const mutableFs = require("node:fs") as MutableFs;
  const mutableChildProcess = require("node:child_process") as { execFileSync: FsFunction };
  const original = {
    closeSync: mutableFs.closeSync,
    openSync: mutableFs.openSync,
    readSync: mutableFs.readSync,
    lstatSync: mutableFs.lstatSync,
    execFileSync: mutableChildProcess.execFileSync
  };
  const descriptors = new Map<number, string>();
  let requestedBytes = 0;
  let observedBytes = 0;
  let reportBodyBytes = 0;
  let reportGrown = false;

  const isBody = (candidate: string): boolean => isBelow(candidate, fixture.root) && !isBelow(candidate, join(fixture.root, ".git"));
  mutableFs.lstatSync = ((candidate: unknown, ...args: unknown[]) => {
    const absolute = typeof candidate === "string" ? resolve(candidate) : undefined;
    if (options.growReportAtOutputObservation && !reportGrown && absolute === fixture.buildId) {
      const grown = Buffer.alloc(GROWN_REPORT_BYTES, 0x20);
      fixture.reportBytes.copy(grown);
      writeFileSync(fixture.report, grown);
      reportGrown = true;
    }
    return original.lstatSync(candidate, ...args);
  }) as FsFunction;
  mutableFs.openSync = ((candidate: unknown, ...args: unknown[]) => {
    const descriptor = original.openSync(candidate, ...args) as number;
    if (typeof candidate === "string") descriptors.set(descriptor, resolve(candidate));
    return descriptor;
  }) as FsFunction;
  mutableFs.readSync = ((descriptor: unknown, ...args: unknown[]) => {
    if (typeof descriptor !== "number") return original.readSync(descriptor, ...args);
    const path = descriptors.get(descriptor);
    const requested = typeof args[2] === "number" ? args[2] : 0;
    if (!path || !isBody(path)) return original.readSync(descriptor, ...args);
    requestedBytes += requested;
    let count: number;
    if (path === fixture.huge && Buffer.isBuffer(args[0])) {
      const offset = typeof args[1] === "number" ? args[1] : 0;
      args[0].fill(0x5a, offset, offset + requested);
      count = requested;
    } else {
      count = original.readSync(descriptor, ...args) as number;
    }
    observedBytes += count;
    if (path === fixture.report) reportBodyBytes += count;
    return count;
  }) as FsFunction;
  mutableFs.closeSync = ((descriptor: unknown, ...args: unknown[]) => {
    if (typeof descriptor === "number") descriptors.delete(descriptor);
    return original.closeSync(descriptor, ...args);
  }) as FsFunction;
  mutableChildProcess.execFileSync = (() => "") as FsFunction;

  const modulePath = require.resolve(buildObservationPath);
  delete require.cache[modulePath];
  const probe: ProbeApi = {
    get requestedBytes() { return requestedBytes; },
    get observedBytes() { return observedBytes; },
    get reportBodyBytes() { return reportBodyBytes; },
    get openDescriptors() { return descriptors.size; },
    get reportGrown() { return reportGrown; }
  };
  try {
    return action(require(modulePath) as BuildObservationModule, probe);
  } finally {
    delete require.cache[modulePath];
    mutableFs.closeSync = original.closeSync;
    mutableFs.openSync = original.openSync;
    mutableFs.readSync = original.readSync;
    mutableFs.lstatSync = original.lstatSync;
    mutableChildProcess.execFileSync = original.execFileSync;
  }
}

describe("sealed report/input overlap observation contract", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  const captures = [
    ["captureWebArtifactObservation", (module: BuildObservationModule, fixture: Fixture) => module.captureWebArtifactObservation(fixture.root, "apps/web/review-report.json", { NODE_ENV: "production" }, { "/app/layout": 1024 })],
    ["captureWebArtifactEndState", (module: BuildObservationModule, fixture: Fixture) => module.captureWebArtifactEndState(fixture.root, "apps/web/review-report.json", { NODE_ENV: "production" }, { "/app/layout": 1024 })]
  ] as const;

  it.each(captures)("[expected-red:P01-report-input-overlap] %s reuses one exact-limit report observation", (_name, capture) => {
    const fixture = makeExactFixture();
    roots.push(fixture.root);
    expect(fixture.bodyPaths.reduce((sum, path) => sum + lstatSync(path).size, 0)).toBe(MAX_OBSERVATION_BYTES);
    withObservationProbe(fixture, {}, (module, probe) => {
      const observation = capture(module, fixture);
      if (observation.reportSha256 !== undefined) {
        expect(observation.reportSha256).toBe(createHash("sha256").update(fixture.reportBytes).digest("hex"));
      }
      expect({
        requestedBytes: probe.requestedBytes,
        observedBytes: probe.observedBytes,
        reportBodyBytes: probe.reportBodyBytes,
        openDescriptors: probe.openDescriptors
      }).toEqual({
        requestedBytes: MAX_OBSERVATION_BYTES,
        observedBytes: MAX_OBSERVATION_BYTES,
        reportBodyBytes: fixture.reportBytes.length,
        openDescriptors: 0
      });
    });
  });

  it.each(captures)("[expected-red:P01-report-input-overlap] %s refuses report growth observed at the later output phase without over-budget I/O", (_name, capture) => {
    const fixture = makeExactFixture();
    roots.push(fixture.root);
    expect(fixture.bodyPaths.reduce((sum, path) => sum + lstatSync(path).size, 0)).toBe(MAX_OBSERVATION_BYTES);
    withObservationProbe(fixture, { growReportAtOutputObservation: true }, (module, probe) => {
      let error: unknown;
      try {
        capture(module, fixture);
      } catch (caught) {
        error = caught;
      }
      expect({
        refused: error !== undefined,
        requestedWithinBudget: probe.requestedBytes <= MAX_OBSERVATION_BYTES,
        observedWithinBudget: probe.observedBytes <= MAX_OBSERVATION_BYTES,
        reportBodyBytes: probe.reportBodyBytes,
        reportGrown: probe.reportGrown,
        openDescriptors: probe.openDescriptors
      }).toEqual({
        refused: true,
        requestedWithinBudget: true,
        observedWithinBudget: true,
        reportBodyBytes: fixture.reportBytes.length,
        reportGrown: true,
        openDescriptors: 0
      });
    });
  });
});
