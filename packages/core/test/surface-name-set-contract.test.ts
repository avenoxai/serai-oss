import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const baselinePath = join(repoRoot, "scripts", "quality-ratchet-baseline.json");
const inventoryScript = join(repoRoot, "scripts", "surface-parity-inventory.mjs");
const libPath = join(repoRoot, "scripts", "quality-inventory-lib.mjs");

/**
 * The surface parity contract: every count in the baseline is accompanied by the
 * exact SORTED set of names that produced it. Counts alone cannot catch a rename
 * that preserves cardinality, and PRD row R1 depends on exact registered-set
 * parity — so the name sets, not the numbers, are the real ratchet.
 *
 * name-set key -> the count key it must agree with.
 */
const NAME_SET_TO_COUNT: Record<string, string> = {
  cliCaseNames: "cliCases",
  mcpRegisteredToolNames: "mcpRegisteredTools",
  mcpDomainEntryNames: "mcpDomainEntries",
  httpCaseNames: "httpCases",
  webRoutePaths: "webRoutes"
};

type NameSetDiff = { added: string[]; removed: string[] };

type InventoryLib = {
  splitBaselineSection(section: unknown): {
    counts: Record<string, unknown>;
    nameSets: Record<string, string[]>;
  };
  diffNameSet(expected: string[], actual: string[]): NameSetDiff;
  formatNameSetDiff(key: string, diff: NameSetDiff): string;
  assertMatchesNameSets(
    name: string,
    actual: Record<string, string[]>,
    expected: Record<string, string[]> | undefined
  ): void;
  assertNameSetCardinality(
    name: string,
    counts: Record<string, unknown>,
    nameSets: Record<string, string[]>,
    keyMap: Record<string, string>
  ): void;
};

// scripts/ is plain ESM JavaScript with no declarations and lives outside this
// package's rootDir. A non-literal specifier keeps tsc from resolving types for
// it while still exercising the real module at runtime (no mocks, no stubs).
const libSpecifier = pathToFileURL(libPath).href;
let lib: InventoryLib;

function readBaselineSurface(): Record<string, unknown> {
  const parsed = JSON.parse(readFileSync(baselinePath, "utf8")) as Record<string, unknown>;
  const surface = parsed.surface;
  if (!surface || typeof surface !== "object" || Array.isArray(surface)) {
    throw new Error("scripts/quality-ratchet-baseline.json has no surface section");
  }
  return surface as Record<string, unknown>;
}

function nameSetOf(surface: Record<string, unknown>, key: string): string[] {
  const value = surface[key];
  if (!Array.isArray(value)) throw new Error(`baseline surface.${key} is not an array`);
  return value as string[];
}

function runInventory(baselineOverride?: string) {
  const env = { ...process.env };
  if (baselineOverride === undefined) delete env.SERAI_QUALITY_BASELINE_PATH;
  else env.SERAI_QUALITY_BASELINE_PATH = baselineOverride;
  return spawnSync(process.execPath, [inventoryScript, "--check"], {
    cwd: repoRoot,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });
}

let tempDir: string | undefined;

function tempBaseline(name: string, mutate: (surface: Record<string, unknown>) => void): string {
  tempDir ??= mkdtempSync(join(tmpdir(), "surface-name-set-"));
  const parsed = JSON.parse(readFileSync(baselinePath, "utf8")) as Record<string, unknown>;
  mutate(parsed.surface as Record<string, unknown>);
  const target = join(tempDir, name);
  writeFileSync(target, `${JSON.stringify(parsed, null, 2)}\n`);
  return target;
}

beforeAll(async () => {
  lib = (await import(/* @vite-ignore */ libSpecifier)) as InventoryLib;
});

afterAll(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

describe("quality-ratchet-baseline surface name sets", () => {
  it("pins an exact name set alongside every surface count", () => {
    const surface = readBaselineSurface();

    for (const [nameSetKey, countKey] of Object.entries(NAME_SET_TO_COUNT)) {
      expect(surface, `baseline surface is missing ${countKey}`).toHaveProperty(countKey);
      expect(surface, `baseline surface is missing ${nameSetKey}`).toHaveProperty(nameSetKey);
      expect(Array.isArray(surface[nameSetKey])).toBe(true);
    }
  });

  it.each(Object.entries(NAME_SET_TO_COUNT))(
    "%s has exactly as many entries as %s",
    (nameSetKey, countKey) => {
      const surface = readBaselineSurface();
      const names = nameSetOf(surface, nameSetKey);

      expect(names.length).toBe(surface[countKey]);
      expect(names.length).toBeGreaterThan(0);
    }
  );

  it.each(Object.keys(NAME_SET_TO_COUNT))("%s is sorted and duplicate free", (nameSetKey) => {
    const names = nameSetOf(readBaselineSurface(), nameSetKey);

    expect([...names].sort()).toEqual(names);
    expect(new Set(names).size).toBe(names.length);
    expect(names.every((name) => typeof name === "string" && name.length > 0)).toBe(true);
  });

  it("splits the surface section into counts and name sets by shape", () => {
    const { counts, nameSets } = lib.splitBaselineSection(readBaselineSurface());

    expect(Object.keys(nameSets).sort()).toEqual(Object.keys(NAME_SET_TO_COUNT).sort());
    expect(Object.keys(counts).sort()).toEqual([...new Set(Object.values(NAME_SET_TO_COUNT))].sort());
    expect(Object.values(counts).every((value) => typeof value === "number")).toBe(true);
  });

  it("accepts the checked-in baseline as internally consistent", () => {
    const { counts, nameSets } = lib.splitBaselineSection(readBaselineSurface());

    expect(() => lib.assertNameSetCardinality("surface", counts, nameSets, NAME_SET_TO_COUNT)).not.toThrow();
  });
});

describe("diffNameSet", () => {
  it("reports nothing for identical sets", () => {
    expect(lib.diffNameSet(["a", "b"], ["a", "b"])).toEqual({ added: [], removed: [] });
  });

  it("reports an addition, a removal, and a rename as both at once", () => {
    expect(lib.diffNameSet(["a", "b"], ["a", "c"])).toEqual({ added: ["c"], removed: ["b"] });
    expect(lib.diffNameSet(["a"], ["a", "b"])).toEqual({ added: ["b"], removed: [] });
    expect(lib.diffNameSet(["a", "b"], ["a"])).toEqual({ added: [], removed: ["b"] });
  });

  it("handles empty sets on either side without throwing", () => {
    expect(lib.diffNameSet([], [])).toEqual({ added: [], removed: [] });
    expect(lib.diffNameSet([], ["a"])).toEqual({ added: ["a"], removed: [] });
    expect(lib.diffNameSet(["a"], [])).toEqual({ added: [], removed: ["a"] });
  });
});

describe("formatNameSetDiff", () => {
  it("names every removed and added entry, not just the counts", () => {
    const message = lib.formatNameSetDiff("cliCaseNames", { added: ["beta"], removed: ["alpha"] });

    expect(message).toContain("cliCaseNames");
    expect(message).toContain("1 removed, 1 added");
    expect(message).toContain("- removed: alpha");
    expect(message).toContain("+ added:   beta");
  });
});

describe("assertMatchesNameSets", () => {
  const actual = { cliCaseNames: ["alpha", "beta"], httpCaseNames: ["hub_one"] };

  it("passes when every pinned set matches exactly", () => {
    expect(() => lib.assertMatchesNameSets("surface", actual, { ...actual })).not.toThrow();
  });

  it("names both sides of a cardinality-preserving rename", () => {
    expect(() =>
      lib.assertMatchesNameSets("surface", actual, {
        cliCaseNames: ["alpha", "gamma"],
        httpCaseNames: ["hub_one"]
      })
    ).toThrow(/cliCaseNames: 1 removed, 1 added[\s\S]*- removed: gamma[\s\S]*\+ added:   beta/);
  });

  it("fails closed when the baseline pins no set for an emitted surface", () => {
    expect(() => lib.assertMatchesNameSets("surface", actual, { cliCaseNames: ["alpha", "beta"] })).toThrow(
      /httpCaseNames: baseline pins no name set for this surface \(inventory emitted 1 name\(s\)\)\./
    );
  });

  it("fails closed when the baseline is missing entirely", () => {
    expect(() => lib.assertMatchesNameSets("surface", actual, undefined)).toThrow(
      /cliCaseNames: baseline pins no name set for this surface/
    );
  });

  it("flags a pinned set the inventory no longer emits", () => {
    expect(() =>
      lib.assertMatchesNameSets("surface", actual, { ...actual, retiredNames: ["ghost"] })
    ).toThrow(/retiredNames: baseline pins a name set the inventory no longer emits\./);
  });
});

describe("assertNameSetCardinality", () => {
  const keyMap = { cliCaseNames: "cliCases" };

  it("passes when the set length matches its count", () => {
    expect(() =>
      lib.assertNameSetCardinality("surface", { cliCases: 2 }, { cliCaseNames: ["a", "b"] }, keyMap)
    ).not.toThrow();
  });

  it("rejects a count bumped without the names behind it", () => {
    expect(() =>
      lib.assertNameSetCardinality("surface", { cliCases: 3 }, { cliCaseNames: ["a", "b"] }, keyMap)
    ).toThrow(/cliCaseNames: has 2 name\(s\) but cliCases is 3\./);
  });

  it("rejects an unsorted set", () => {
    expect(() =>
      lib.assertNameSetCardinality("surface", { cliCases: 2 }, { cliCaseNames: ["b", "a"] }, keyMap)
    ).toThrow(/cliCaseNames: is not sorted\./);
  });

  it("rejects duplicates", () => {
    expect(() =>
      lib.assertNameSetCardinality("surface", { cliCases: 2 }, { cliCaseNames: ["a", "a"] }, keyMap)
    ).toThrow(/cliCaseNames: contains duplicate name\(s\)\./);
  });

  it("rejects a missing set rather than skipping it", () => {
    expect(() => lib.assertNameSetCardinality("surface", { cliCases: 2 }, {}, keyMap)).toThrow(
      /cliCaseNames: missing \(expected an array matching cliCases\)\./
    );
  });
});

describe("surface-parity-inventory.mjs against the real tree", () => {
  it(
    "passes against the checked-in baseline",
    () => {
      const run = runInventory();

      expect(run.status).toBe(0);
      expect(run.stderr).not.toContain("drifted");
      expect(run.stderr).not.toContain("inconsistent");
      expect(run.stdout).toContain("surface: {");
    },
    60_000
  );

  it(
    "fails on a cardinality-preserving rename that the count summary cannot see",
    () => {
      const clean = runInventory();
      const cleanSummary = clean.stdout.trim();
      const original = nameSetOf(readBaselineSurface(), "cliCaseNames")[0];
      expect(typeof original).toBe("string");
      const renamed = `${original}__renamed-by-sabotage-test`;

      const sabotaged = tempBaseline("renamed-cli-case.json", (surface) => {
        const names = surface.cliCaseNames as string[];
        surface.cliCaseNames = names.map((name) => (name === original ? renamed : name)).sort();
      });
      const run = runInventory(sabotaged);

      expect(run.status).not.toBe(0);
      // Counts are identical on both runs — proof the count ratchet alone is blind.
      expect(run.stdout.trim()).toBe(cleanSummary);
      expect(run.stderr).toContain("surface inventory name sets drifted.");
      expect(run.stderr).toContain(`- removed: ${renamed}`);
      expect(run.stderr).toContain(`+ added:   ${original}`);
    },
    60_000
  );

  it(
    "fails on a stale counts-only baseline instead of silently skipping the name sets",
    () => {
      const stale = tempBaseline("counts-only.json", (surface) => {
        for (const nameSetKey of Object.keys(NAME_SET_TO_COUNT)) delete surface[nameSetKey];
      });
      const run = runInventory(stale);

      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("surface inventory name sets are internally inconsistent.");
      expect(run.stderr).toContain("cliCaseNames: missing (expected an array matching cliCases).");
    },
    60_000
  );

  it(
    "still fails on a plain count drift",
    () => {
      const drifted = tempBaseline("count-drift.json", (surface) => {
        surface.webRoutes = (surface.webRoutes as number) + 1;
        const paths = surface.webRoutePaths as string[];
        surface.webRoutePaths = [...paths, "apps/web/app/api/__ghost__/route.ts"].sort();
      });
      const run = runInventory(drifted);

      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("surface inventory drifted.");
    },
    60_000
  );
});
