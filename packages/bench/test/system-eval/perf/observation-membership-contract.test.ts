import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
const require = createRequire(import.meta.url);
const buildObservationPath = join(repoRoot, "apps/web/scripts/build-observation.cjs");

type FsFunction = (...args: unknown[]) => unknown;

interface ArtifactObservation {
  closureDigest: string;
  input?: { digest: string };
  reportSha256?: string;
}

interface BuildObservationModule {
  captureWebArtifactObservation(root: string, reportPath: string, env: NodeJS.ProcessEnv, budgets: Readonly<Record<string, number>>): ArtifactObservation;
  captureWebArtifactEndState(root: string, reportPath: string, env: NodeJS.ProcessEnv, budgets: Readonly<Record<string, number>>): ArtifactObservation;
  computeCoreSourceSnapshot(root: string): { digest: string; fileCount: number };
  computeWebBuildInputSnapshot(root: string, env: NodeJS.ProcessEnv): { digest: string };
}

interface Fixture {
  buildId: string;
  corePackage: string;
  report: string;
  reportBytes: Buffer;
  root: string;
  webSource: string;
}

interface ProbeOptions {
  atCoreControl?: (fixture: Fixture) => void;
  atGitObservation?: (fixture: Fixture) => void;
  atOutputObservation?: (fixture: Fixture) => void;
}

interface ProbeApi {
  readonly mutationTriggered: boolean;
  readonly openDescriptors: number;
}

interface MutableFs {
  closeSync: FsFunction;
  lstatSync: FsFunction;
  openSync: FsFunction;
}

function write(root: string, relativePath: string, body: string | Buffer = ""): string {
  const absolute = join(root, relativePath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, body);
  return absolute;
}

function makeFixture(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-observation-membership-")));
  const reportBytes = Buffer.from("{\"ok\":true}\n");
  const report = write(root, "apps/web/review-report.json", reportBytes);
  const webSource = write(root, "apps/web/src/index.ts", "export const current = true;\n");
  write(root, "apps/web/package.json", "{\"dependencies\":{},\"devDependencies\":{}}");
  const corePackage = write(root, "packages/core/package.json", "{}");
  write(root, "packages/core/tsconfig.json", "{}");
  write(root, "packages/core/src/index.ts", "export {};\n");
  write(root, "packages/core/dist/index.js", "export {};\n");
  write(root, "package.json", "{}");
  write(root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  write(root, "pnpm-workspace.yaml", "packages: []\n");
  write(root, "tsconfig.base.json", "{}");
  const buildId = write(root, "apps/web/.next/BUILD_ID", "synthetic-build\n");
  write(root, "apps/web/.next/app-build-manifest.json", "{\"pages\":{\"/app/layout\":[\"static/app.js\"]}}");
  write(root, "apps/web/.next/serai-build-provenance.v1.json", "{}");
  write(root, "apps/web/.next/static/app.js", Buffer.from([0x01, 0x02, 0x03, 0x04]));
  mkdirSync(join(root, ".git/objects"), { recursive: true });
  writeFileSync(join(root, ".git/HEAD"), `${"a".repeat(40)}\n`);
  writeFileSync(join(root, ".git/index"), "");
  return { buildId, corePackage, report, reportBytes, root, webSource };
}

function withObservationProbe<T>(fixture: Fixture, options: ProbeOptions, action: (module: BuildObservationModule, probe: ProbeApi) => T): T {
  const mutableFs = require("node:fs") as MutableFs;
  const mutableChildProcess = require("node:child_process") as { execFileSync: FsFunction };
  const original = {
    closeSync: mutableFs.closeSync,
    execFileSync: mutableChildProcess.execFileSync,
    lstatSync: mutableFs.lstatSync,
    openSync: mutableFs.openSync
  };
  const descriptors = new Set<number>();
  let coreMutationTriggered = false;
  let gitMutationTriggered = false;
  let outputMutationTriggered = false;

  mutableFs.lstatSync = ((candidate: unknown, ...args: unknown[]) => {
    const absolute = typeof candidate === "string" ? resolve(candidate) : undefined;
    if (!coreMutationTriggered && absolute === fixture.corePackage && options.atCoreControl) {
      options.atCoreControl(fixture);
      coreMutationTriggered = true;
    }
    if (!outputMutationTriggered && absolute === fixture.buildId && options.atOutputObservation) {
      options.atOutputObservation(fixture);
      outputMutationTriggered = true;
    }
    return original.lstatSync(candidate, ...args);
  }) as FsFunction;
  mutableFs.openSync = ((candidate: unknown, ...args: unknown[]) => {
    const descriptor = original.openSync(candidate, ...args) as number;
    descriptors.add(descriptor);
    return descriptor;
  }) as FsFunction;
  mutableFs.closeSync = ((descriptor: unknown, ...args: unknown[]) => {
    if (typeof descriptor === "number") descriptors.delete(descriptor);
    return original.closeSync(descriptor, ...args);
  }) as FsFunction;
  mutableChildProcess.execFileSync = ((..._args: unknown[]) => {
    if (!gitMutationTriggered && options.atGitObservation) {
      options.atGitObservation(fixture);
      gitMutationTriggered = true;
    }
    return "";
  }) as FsFunction;

  const modulePath = require.resolve(buildObservationPath);
  delete require.cache[modulePath];
  const probe: ProbeApi = {
    get mutationTriggered() { return coreMutationTriggered || gitMutationTriggered || outputMutationTriggered; },
    get openDescriptors() { return descriptors.size; }
  };
  try {
    return action(require(modulePath) as BuildObservationModule, probe);
  } finally {
    delete require.cache[modulePath];
    mutableFs.closeSync = original.closeSync;
    mutableFs.lstatSync = original.lstatSync;
    mutableFs.openSync = original.openSync;
    mutableChildProcess.execFileSync = original.execFileSync;
  }
}

function capturedError(action: () => unknown): unknown {
  try {
    action();
    return undefined;
  } catch (error) {
    return error;
  }
}

describe("sealed artifact observation membership and absence contract", () => {
  const roots: string[] = [];
  const captures = [
    ["captureWebArtifactObservation", (module: BuildObservationModule, fixture: Fixture) => module.captureWebArtifactObservation(fixture.root, "apps/web/review-report.json", { NODE_ENV: "production" }, { "/app/layout": 1024 })],
    ["captureWebArtifactEndState", (module: BuildObservationModule, fixture: Fixture) => module.captureWebArtifactEndState(fixture.root, "apps/web/review-report.json", { NODE_ENV: "production" }, { "/app/layout": 1024 })]
  ] as const;

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it.each(captures)("[expected-red:P01-membership] %s refuses a canonical input that appears at the later output phase", (_name, capture) => {
    const fixture = makeFixture();
    roots.push(fixture.root);
    withObservationProbe(fixture, {
      atOutputObservation: ({ root }) => { write(root, ".env.local", "LATE_CANONICAL_INPUT=1\n"); }
    }, (module, probe) => {
      const error = capturedError(() => capture(module, fixture));
      expect({ refused: error !== undefined, mutationTriggered: probe.mutationTriggered, openDescriptors: probe.openDescriptors }).toEqual({
        refused: true,
        mutationTriggered: true,
        openDescriptors: 0
      });
    });
  });

  it.each(captures)("[expected-red:P01-membership] %s refuses a new enumerated web source at the later output phase", (_name, capture) => {
    const fixture = makeFixture();
    roots.push(fixture.root);
    withObservationProbe(fixture, {
      atOutputObservation: ({ root }) => { write(root, "apps/web/src/late-created.ts", "export const late = true;\n"); }
    }, (module, probe) => {
      const error = capturedError(() => capture(module, fixture));
      expect({ refused: error !== undefined, mutationTriggered: probe.mutationTriggered, openDescriptors: probe.openDescriptors }).toEqual({
        refused: true,
        mutationTriggered: true,
        openDescriptors: 0
      });
    });
  });

  const existingMembershipMutations = [
    ["removes", (fixture: Fixture) => { unlinkSync(fixture.webSource); }],
    ["renames", (fixture: Fixture) => { renameSync(fixture.webSource, join(fixture.root, "apps/web/src/renamed.ts")); }]
  ] as const;

  it.each(captures.flatMap(([captureName, capture]) => existingMembershipMutations.map(([mutationName, mutate]) => [captureName, mutationName, capture, mutate] as const)))(
    "%s refuses when the later output phase %s an observed web source",
    (_captureName, _mutationName, capture, mutate) => {
      const fixture = makeFixture();
      roots.push(fixture.root);
      withObservationProbe(fixture, { atOutputObservation: mutate }, (module, probe) => {
        const error = capturedError(() => capture(module, fixture));
        expect({ refused: error !== undefined, mutationTriggered: probe.mutationTriggered, openDescriptors: probe.openDescriptors }).toEqual({
          refused: true,
          mutationTriggered: true,
          openDescriptors: 0
        });
      });
    }
  );

  it.each(captures)("%s accepts an unchanged small root and retains real report hashing", (_name, capture) => {
    const fixture = makeFixture();
    roots.push(fixture.root);
    withObservationProbe(fixture, {}, (module, probe) => {
      const observation = capture(module, fixture);
      expect(observation.closureDigest).toMatch(/^[a-f0-9]{64}$/);
      if (observation.reportSha256 !== undefined) {
        expect(observation.reportSha256).toBe(createHash("sha256").update(fixture.reportBytes).digest("hex"));
      }
      expect(probe).toMatchObject({ mutationTriggered: false, openDescriptors: 0 });
    });
  });

  it("[expected-red:P01-membership] computeWebBuildInputSnapshot refuses a web source added during its later Git observation", () => {
    const fixture = makeFixture();
    roots.push(fixture.root);
    withObservationProbe(fixture, {
      atGitObservation: ({ root }) => { write(root, "apps/web/src/late-during-git.ts", "export const late = true;\n"); }
    }, (module, probe) => {
      const error = capturedError(() => module.computeWebBuildInputSnapshot(fixture.root, { NODE_ENV: "production" }));
      expect({ refused: error !== undefined, mutationTriggered: probe.mutationTriggered, openDescriptors: probe.openDescriptors }).toEqual({
        refused: true,
        mutationTriggered: true,
        openDescriptors: 0
      });
    });
  });

  it("[expected-red:P01-membership] computeCoreSourceSnapshot refuses a core source added during later canonical-file observation", () => {
    const fixture = makeFixture();
    roots.push(fixture.root);
    withObservationProbe(fixture, {
      atCoreControl: ({ root }) => { write(root, "packages/core/src/late-created.ts", "export const late = true;\n"); }
    }, (module, probe) => {
      const error = capturedError(() => module.computeCoreSourceSnapshot(fixture.root));
      expect({ refused: error !== undefined, mutationTriggered: probe.mutationTriggered, openDescriptors: probe.openDescriptors }).toEqual({
        refused: true,
        mutationTriggered: true,
        openDescriptors: 0
      });
    });
  });

  it("excluded output and dependency directories do not become selected web-input membership", () => {
    const fixture = makeFixture();
    roots.push(fixture.root);
    write(fixture.root, "apps/web/.next/unselected.txt", "output-only\n");
    write(fixture.root, "apps/web/node_modules/unselected/package.json", "{\"version\":\"1.0.0\"}");
    withObservationProbe(fixture, {}, (module, probe) => {
      const before = module.computeWebBuildInputSnapshot(fixture.root, { NODE_ENV: "production" });
      write(fixture.root, "apps/web/.next/another-unselected.txt", "output-only\n");
      write(fixture.root, "apps/web/node_modules/unselected/extra.txt", "dependency-only\n");
      const after = module.computeWebBuildInputSnapshot(fixture.root, { NODE_ENV: "production" });
      expect(after.digest).toBe(before.digest);
      expect(probe).toMatchObject({ mutationTriggered: false, openDescriptors: 0 });
    });
  });
});
