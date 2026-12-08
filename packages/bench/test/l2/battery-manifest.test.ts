import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeL2BatteryManifest,
  extractRelativeModuleSpecifiers,
  L2_BATTERY_MANIFEST_SCHEMA_VERSION
} from "../../src/l2/battery.js";
import { L2_LEGACY_RELEASE_BATTERY_DIGESTS, L2_RELEASE_BATTERY_DIGEST } from "../../src/l2/types.js";

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "serai-l2-battery-manifest-"));
  tempRoots.push(root);
  return root;
}

const TASK_ID = "l2-manifest-fixture";

interface BatteryShape {
  /** Flipping this byte is the fixture-corpus perturbation. */
  fixtureByte?: string;
  /** Body of the battery-root shared module the checker reaches through a task-local hop. */
  sharedBody?: string;
  /** Body of the task-local module the checker imports; `null` makes the checker re-export directly. */
  helperBody?: string | null;
  /** `null` omits `setup.ts` entirely. */
  setupBody?: string | null;
  /** Lands in `task.json` under `hubSeed`. */
  seedStatement?: string;
  /** Extra files written into the task directory, keyed by task-relative path. */
  extraTaskFiles?: Record<string, string>;
}

/**
 * A battery in the exact shape that defeated schema v1: the task checker holds no logic,
 * it hops through a task-local module into a battery-root shared module where the expected
 * values live (`battery/v9/_checker.ts`), and a `setup.ts` mutates every materialized workdir.
 */
function writeBattery(dir: string, shape: BatteryShape = {}): void {
  const {
    fixtureByte = "A",
    sharedBody = "export const check = () => ({ success: true, evidence: [\"shared-v1\"] });\n",
    helperBody = "export { check } from \"../_shared.js\";\n",
    setupBody = "export const setup = (workdir: string): void => { void workdir; };\n",
    seedStatement = "fixture fact",
    extraTaskFiles = {}
  } = shape;
  const taskDir = join(dir, TASK_ID);
  mkdirSync(join(taskDir, "fixture", "nested"), { recursive: true });
  writeFileSync(join(dir, "_shared.ts"), sharedBody, "utf8");
  writeFileSync(join(taskDir, "task.json"), `${JSON.stringify({
    schemaVersion: 1,
    taskId: TASK_ID,
    title: "Manifest fixture",
    family: "fact-recall",
    stratum: "presence",
    parity: "workdir",
    prompt: "Read the fixture.",
    timeoutMinutes: 1,
    markers: ["manifest-fixture-marker"],
    provenance: {
      kind: "synthetic",
      sourceRefs: ["test"],
      adjudicatedBy: "test",
      createdAt: "2026-08-05T00:00:00.000Z"
    },
    expected: { summary: "fixture read", checkerModule: "./checker.ts" },
    hubSeed: { facts: [{ slug: "manifest-fixture", statement: seedStatement }] }
  }, null, 2)}\n`, "utf8");
  if (helperBody === null) {
    writeFileSync(join(taskDir, "checker.ts"), "export { check } from \"../_shared.js\";\n", "utf8");
  } else {
    writeFileSync(join(taskDir, "checker.ts"), "export { check } from \"./local-helper.js\";\n", "utf8");
    writeFileSync(join(taskDir, "local-helper.ts"), helperBody, "utf8");
  }
  if (setupBody !== null) writeFileSync(join(taskDir, "setup.ts"), setupBody, "utf8");
  for (const [relativePath, contents] of Object.entries(extraTaskFiles)) {
    writeFileSync(join(taskDir, relativePath), contents, "utf8");
  }
  writeFileSync(join(taskDir, "fixture", "nested", "payload.bin"), Buffer.from([fixtureByte.charCodeAt(0), 0, 255]));
}

/** Digest of a battery written from `shape`, under a throwaway root. */
function digestOf(shape: BatteryShape = {}): { digest: string; taskDigest: string } {
  const dir = join(tempRoot(), "battery");
  writeBattery(dir, shape);
  const manifest = computeL2BatteryManifest(dir);
  return { digest: manifest.digest, taskDigest: manifest.taskDigests[TASK_ID]! };
}

describe("computeL2BatteryManifest", () => {
  it("keeps the release digest pin synchronized with battery/v1 content", () => {
    const releaseBatteryDir = fileURLToPath(new URL("../../battery/v1", import.meta.url));

    expect(computeL2BatteryManifest(releaseBatteryDir).digest).toBe(L2_RELEASE_BATTERY_DIGEST);
  });

  it("derives the same identity from identical content under differently named roots", () => {
    const root = tempRoot();
    const firstDir = join(root, "v10");
    const secondDir = join(root, "v99");
    writeBattery(firstDir);
    writeBattery(secondDir);

    const first = computeL2BatteryManifest(firstDir);
    const second = computeL2BatteryManifest(secondDir);

    expect(first.name).toBe("battery-v10");
    expect(second.name).toBe("battery-v99");
    expect(second.taskDigests).toEqual(first.taskDigests);
    expect(second.digest).toBe(first.digest);
    expect(first.taskCount).toBe(1);
    expect(first.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects an empty battery instead of minting an identity for no work", () => {
    const dir = join(tempRoot(), "empty");
    mkdirSync(dir, { recursive: true });

    expect(() => computeL2BatteryManifest(dir)).toThrow(/contains no l2- task directories/);
  });

  it.each([
    ["invalid task JSON", (taskDir: string) => writeFileSync(join(taskDir, "task.json"), "{not-json", "utf8"), /task\.json is not valid JSON/],
    ["missing checker", (taskDir: string) => rmSync(join(taskDir, "checker.ts")), /checker module not found/],
    ["missing fixture directory", (taskDir: string) => rmSync(join(taskDir, "fixture"), { recursive: true }), /fixture directory not found/]
  ])("rejects malformed batteries with %s", (_label, corrupt, expected) => {
    const dir = join(tempRoot(), "malformed");
    writeBattery(dir);
    corrupt(join(dir, TASK_ID));

    expect(() => computeL2BatteryManifest(dir)).toThrow(expected);
  });
});

describe("computeL2BatteryManifest identity coverage (battery-manifest v2)", () => {
  const baseline = () => digestOf();

  it("stamps and hashes the manifest schema version", () => {
    const dir = join(tempRoot(), "schema");
    writeBattery(dir);

    const manifest = computeL2BatteryManifest(dir);

    expect(manifest.schemaVersion).toBe(L2_BATTERY_MANIFEST_SCHEMA_VERSION);
    expect(L2_BATTERY_MANIFEST_SCHEMA_VERSION).toBe("serai.l2.battery-manifest.v2");
    // The version is part of the hashed payload, so no v1-era digest can survive the bump.
    expect(L2_LEGACY_RELEASE_BATTERY_DIGESTS).not.toContain(L2_RELEASE_BATTERY_DIGEST);
    expect(L2_LEGACY_RELEASE_BATTERY_DIGESTS.length).toBeGreaterThan(0);
    for (const legacy of L2_LEGACY_RELEASE_BATTERY_DIGESTS) expect(legacy).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([
    ["a fixture byte", { fixtureByte: "B" } satisfies BatteryShape],
    [
      "the battery-root shared checker module the task checker re-exports",
      { sharedBody: "export const check = () => ({ success: true, evidence: [\"shared-v2\"] });\n" } satisfies BatteryShape
    ],
    [
      "the task-local module between the checker and the shared module",
      { helperBody: "export { check } from \"../_shared.js\";\n// second hop rewritten\n" } satisfies BatteryShape
    ],
    ["setup.ts", { setupBody: "export const setup = (): void => { throw new Error(\"changed\"); };\n" } satisfies BatteryShape],
    ["the hub seed inside task.json", { seedStatement: "fixture fact, restated" } satisfies BatteryShape],
    ["an extra seed file dropped into the task directory", { extraTaskFiles: { "seed.json": "{\"rows\":1}\n" } } satisfies BatteryShape]
  ])("moves task and manifest identity when %s changes", (_label, shape) => {
    const before = baseline();
    const after = digestOf(shape);

    expect(after.taskDigest).not.toBe(before.taskDigest);
    expect(after.digest).not.toBe(before.digest);
  });

  it("moves identity when setup.ts is removed entirely", () => {
    const before = baseline();
    const after = digestOf({ setupBody: null });

    expect(after.taskDigest).not.toBe(before.taskDigest);
    expect(after.digest).not.toBe(before.digest);
  });

  it("keeps identity stable when unrelated bytes do not move", () => {
    expect(digestOf().digest).toBe(baseline().digest);
  });

  it("closes the v9 re-export hole on the checked-in battery/v9", () => {
    const source = fileURLToPath(new URL("../../battery/v9", import.meta.url));
    const dir = join(tempRoot(), "v9");
    cpSync(source, dir, { recursive: true });
    const before = computeL2BatteryManifest(dir);

    // battery/v9 task checkers are one-line re-exports; the reward logic lives here.
    writeFileSync(join(dir, "_checker.ts"), `${readFileSync(join(dir, "_checker.ts"), "utf8")}\n// closure probe\n`, "utf8");
    const after = computeL2BatteryManifest(dir);

    expect(after.digest).not.toBe(before.digest);
    const moved = Object.keys(before.taskDigests).filter((taskId) => before.taskDigests[taskId] !== after.taskDigests[taskId]);
    expect(moved).toEqual(Object.keys(before.taskDigests));
    expect(moved.length).toBe(before.taskCount);
  });

  it("ignores dependencies that escape the battery root so a copied battery keeps its identity", () => {
    // battery checkers import `../../../src/l2/types.js` — runner code tracked by codeVersion,
    // not battery content. A battery copied out of the repo must still hash identically.
    const source = fileURLToPath(new URL("../../battery/v9", import.meta.url));
    const copy = join(tempRoot(), "v9");
    cpSync(source, copy, { recursive: true });

    expect(computeL2BatteryManifest(copy).digest).toBe(computeL2BatteryManifest(source).digest);
  });

  it("fails loud when an in-battery checker dependency does not resolve", () => {
    const dir = join(tempRoot(), "dangling");
    writeBattery(dir, { helperBody: "export { check } from \"../_missing-shared.js\";\n" });

    expect(() => computeL2BatteryManifest(dir)).toThrow(
      /l2-manifest-fixture dependency '\.\.\/_missing-shared\.js' referenced by l2-manifest-fixture\/local-helper\.ts does not resolve to a file/
    );
  });

  it("fails loud when setup.ts imports a missing in-battery module", () => {
    const dir = join(tempRoot(), "dangling-setup");
    writeBattery(dir, { setupBody: "import \"../_missing-setup-helper.js\";\nexport const setup = (): void => {};\n" });

    expect(() => computeL2BatteryManifest(dir)).toThrow(/dependency '\.\.\/_missing-setup-helper\.js'/);
  });
});

describe("extractRelativeModuleSpecifiers", () => {
  it.each([
    ["static import", "import { check } from \"../_shared.js\";", ["../_shared.js"]],
    ["re-export", "export { check } from \"./local.js\";", ["./local.js"]],
    ["type-only import", "import type { L2Checker } from \"./types.js\";", ["./types.js"]],
    ["side-effect import", "import \"./register.js\";", ["./register.js"]],
    ["dynamic import", "const mod = await import(\"./late.js\");", ["./late.js"]],
    ["require", "const mod = require(\"../legacy.cjs\");", ["../legacy.cjs"]],
    ["multiline import clause", "import {\n  a,\n  b\n} from \"../_shared.js\";", ["../_shared.js"]]
  ])("captures the specifier of a %s", (_label, source, expected) => {
    expect(extractRelativeModuleSpecifiers(source)).toEqual(expected);
  });

  it.each([
    ["bare package specifiers", "import { z } from \"zod\";"],
    ["node builtins", "import { join } from \"node:path\";"],
    ["absolute specifiers", "import x from \"/abs/mod.js\";"],
    ["line-commented imports", "// import { check } from \"../_shared.js\";"],
    ["block-commented imports", "/* import { check } from \"../_shared.js\"; */"],
    ["empty sources", ""]
  ])("ignores %s", (_label, source) => {
    expect(extractRelativeModuleSpecifiers(source)).toEqual([]);
  });

  it("deduplicates and sorts repeated specifiers", () => {
    const source = [
      "import { b } from \"./b.js\";",
      "import { a } from \"./a.js\";",
      "export { b as bb } from \"./b.js\";"
    ].join("\n");

    expect(extractRelativeModuleSpecifiers(source)).toEqual(["./a.js", "./b.js"]);
  });
});
