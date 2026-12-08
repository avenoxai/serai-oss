import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import config from "../vitest.config.js";

// C-GATE-core-bench-parallel (night-1002). Core test files run in parallel forks: a package-wide run
// is capped at VITEST_MAX_FORKS by scripts/run-package-tests.mjs (scripts/gate-fork-cap.mjs), and an
// explicit --maxWorkers wins otherwise. A global `fileParallelism: false` — added without a rationale
// in an unrelated 2026-05-20 commit — serialized every file and made both knobs no-ops. Isolation is
// already per file: test/setup-env.ts claims hydrate slots in a throwaway dir, and the SQL suites
// provision private clusters on private unix sockets (test/helpers/disposable-postgres.ts). A file
// that genuinely cannot share the host with its siblings goes into a named serial group whose every
// entry states the observed coupling; it never turns the whole package serial again.
const source = readFileSync(fileURLToPath(new URL("../vitest.config.ts", import.meta.url)), "utf8");

describe("core vitest file parallelism", () => {
  it("does not serialize the package", () => {
    expect(config.test?.fileParallelism).not.toBe(false);
    expect(source).not.toMatch(/fileParallelism\s*:\s*false/u);
    expect(config.test?.poolOptions?.forks?.singleFork).not.toBe(true);
    expect(config.test?.poolOptions?.forks?.maxForks).toBeUndefined();
    // The worker count belongs to the caller (fork cap or --maxWorkers), never to the config.
    expect(config.test?.maxWorkers).toBeUndefined();
  });

  it("keeps the per-file isolation the parallel run relies on", () => {
    expect(config.test?.setupFiles).toEqual(["test/setup-env.ts", "../../scripts/vitest-worker-yield.mjs"]);
    expect(config.test?.isolate).not.toBe(false);
    expect(config.test?.pool ?? "forks").toBe("forks");
  });

  it("keeps runtime graphs out of the per-file isolation setup", () => {
    const setup = readFileSync(fileURLToPath(new URL("./setup-env.ts", import.meta.url)), "utf8");
    expect(setup).not.toMatch(/(?:import|export)\s+[^;]*["']\.\.\/src\//u);
  });

  it("has no serial group, so no file runs serially without a stated coupling", () => {
    // Adding one means a `projects` split with a serial group: every file entry in it must carry a
    // comment naming the coupling observed in parallel, and this case must be extended to check it.
    expect(config.test?.projects).toBeUndefined();
    expect(source).not.toMatch(/sequence\s*:|groupOrder/u);
  });
});
