import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { measureBoundaryConsumer } from "../scripts/measure-boundaries.js";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const repositoryRoot = resolve(packageRoot, "../..");
const require = createRequire(import.meta.url);

beforeAll(() => {
  // Exercise package dist exports, not a source alias. Missing/stale artifacts must not pass.
  const { INCREMENTAL_TSC_ARGS, finalizePackageDist } = require(
    resolve(repositoryRoot, "scripts/finalize-package-dist.mjs")
  );
  const deadline = performance.now() + 60_000;
  const remainingTime = () => {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw new Error("Built consumer preparation exceeded its 60s deadline");
    return remaining;
  };
  const runCompiler = (directory: string) => {
    // Reuse CI's content-checked incremental prebuild without bypassing the real compiler.
    execFileSync(process.execPath, [require.resolve("typescript/lib/tsc.js"), ...INCREMENTAL_TSC_ARGS], {
      cwd: directory, encoding: "utf8", timeout: remainingTime(), maxBuffer: 4 * 1024 * 1024
    });
    return 0;
  };
  runCompiler(packageRoot);
  // A missing output must rebuild within the SAME budget, not spawn an unbounded compiler.
  finalizePackageDist(packageRoot, {
    runCompiler,
    resolveCommit: (directory: string) => execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: directory, encoding: "utf8", timeout: remainingTime()
    }).trim()
  });
  remainingTime();
}, 65_000);

describe("built package consumers retain dependency boundaries", () => {
  it("loads no hosted code before or after opening a disposable local runtime", async () => {
    const result = await measureBoundaryConsumer(repositoryRoot, "lazy-runtime");
    expect(result.observed.value).toEqual({ backend: "sqlite", workspaces: 0 });
    expect(result.bundle.afterImport.providerModules).toEqual([]);
    expect(result.bundle.afterOperation.providerModules).toEqual([]);
    expect(result.bundle.afterImport.bytes).toBeLessThan(result.bundle.afterOperation.bytes);
    expect(result.bundle.afterOperation.bytes).toBeLessThan(result.bundle.totalBytes);
  }, 60_000);

  it("still loads and constructs the hosted backend when selected, without a network request", async () => {
    const result = await measureBoundaryConsumer(repositoryRoot, "lazy-runtime", "supabase");
    expect(result.observed.value).toEqual({ backend: "supabase", workspaces: 0 });
    expect(result.bundle.afterImport.providerModules).toEqual([]);
    expect(result.bundle.afterOperation.providerModules.length).toBeGreaterThan(0);
  }, 60_000);

  it("supports a built SQLite-only consumer with no provider chunks", async () => {
    const result = await measureBoundaryConsumer(repositoryRoot, "sqlite");
    expect(result.observed.value).toEqual({ backend: "sqlite", workspaces: 0 });
    expect(result.bundle.afterOperation.providerModules).toEqual([]);
  }, 60_000);

  it("runs a built two-collection timeline consumer through its narrow package export", async () => {
    const result = await measureBoundaryConsumer(repositoryRoot, "runs");
    expect(result.observed.value).toMatchObject({ workspaceId: "fixture", items: [] });
    expect(result.bundle.afterImport.providerModules).toEqual([]);
    expect(result.bundle.afterImport.coreModules).toBeLessThan(30);
    expect(result.bundle.totalChunks).toBe(1);
  }, 60_000);

  it("keeps the public passive export narrow in a built decision consumer", async () => {
    const result = await measureBoundaryConsumer(repositoryRoot, "decisions");
    expect(result.observed.value).toEqual({ backend: "sqlite", path: "/fixture/local.sqlite", createIfMissing: false });
    expect(result.bundle.afterImport.providerModules).toEqual([]);
    expect(result.bundle.afterImport.coreModules).toBeLessThan(30);
    expect(result.bundle.totalChunks).toBe(1);
  }, 60_000);
});
