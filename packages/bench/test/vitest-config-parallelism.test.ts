import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import config from "../vitest.config.js";

// C-GATE-core-bench-parallel (night-1002). Bench test files run in parallel forks: a package-wide run
// is capped at VITEST_MAX_FORKS by scripts/run-package-tests.mjs (scripts/gate-fork-cap.mjs), and an
// explicit --maxWorkers wins otherwise. A global `fileParallelism: false` stacked the fixture-heavy
// certification suites end to end and made both knobs no-ops. The suites materialize their fixtures
// in mkdtemp directories, so files do not share state. A file that genuinely cannot share the host
// with its siblings goes into a named serial group whose every entry states the observed coupling;
// it never turns the whole package serial again.
const source = readFileSync(fileURLToPath(new URL("../vitest.config.ts", import.meta.url)), "utf8");

describe("bench vitest file parallelism", () => {
  it("does not serialize the package", () => {
    expect(config.test?.fileParallelism).not.toBe(false);
    expect(source).not.toMatch(/fileParallelism\s*:\s*false/u);
    expect(config.test?.poolOptions?.forks?.singleFork).not.toBe(true);
    expect(config.test?.poolOptions?.forks?.maxForks).toBeUndefined();
    // The worker count belongs to the caller (fork cap or --maxWorkers), never to the config.
    expect(config.test?.maxWorkers).toBeUndefined();
  });

  it("keeps per-file isolation and the load-tolerant timeout the parallel run relies on", () => {
    expect(config.test?.isolate).not.toBe(false);
    expect(config.test?.pool ?? "forks").toBe("forks");
    expect(config.test?.testTimeout).toBe(30_000);
  });

  it("has no serial group, so no file runs serially without a stated coupling", () => {
    // Adding one means a `projects` split with a serial group: every file entry in it must carry a
    // comment naming the coupling observed in parallel, and this case must be extended to check it.
    expect(config.test?.projects).toBeUndefined();
    expect(source).not.toMatch(/sequence\s*:|groupOrder/u);
  });
});
