import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// Run the actual suite in a disposable checkout shape. Never move/touch real core dist,
// mock the freshness inspector, or duplicate the suite's gate decision in this regression.
function runSuite(state: "missing" | "stale", flags: Record<string, string>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-mcp-gate-")));
  roots.push(root);
  const pkg = join(root, "apps", "mcp-server");
  const core = join(root, "packages", "core");
  for (const dir of ["test", "scripts"]) mkdirSync(join(pkg, dir), { recursive: true });
  mkdirSync(join(core, "src"), { recursive: true });
  mkdirSync(join(root, "home"));
  writeFileSync(join(core, "src", "index.ts"), "export {};\n");
  utimesSync(join(core, "src", "index.ts"), 2, 2);
  if (state === "stale") {
    mkdirSync(join(core, "dist"));
    writeFileSync(join(core, "dist", "index.js"), "export {};\n");
    utimesSync(join(core, "dist", "index.js"), 1, 1);
  }
  symlinkSync(join(packageRoot, "node_modules"), join(pkg, "node_modules"), "dir");
  symlinkSync(join(packageRoot, "src"), join(pkg, "src"), "dir");
  for (const file of [
    "test/mcp-bundle-launcher.test.ts", "test/setup-env.ts",
    "scripts/build-mcp-bundle.mjs", "scripts/mcp-launcher-source.mjs"
  ]) copyFileSync(join(packageRoot, file), join(pkg, file));
  writeFileSync(join(pkg, "package.json"), '{"type":"module"}');
  const importsPath = join(root, "transformed-modules.txt");
  // Observe real Vite transforms without substituting a dependency or changing its bytes.
  // The suite marker proves this observer ran; domain markers expose an eager core import.
  writeFileSync(join(pkg, "vitest.config.mjs"), `import { appendFileSync } from "node:fs";
  export default {
    plugins: [{
      name: "observe-bundle-gate-imports",
      transform(_source, id) {
        const normalized = id.split("?")[0].replaceAll("\\\\", "/");
        for (const [suffix, label] of [
          ["/test/mcp-bundle-launcher.test.ts", "suite"],
          ["/src/tool-domains.ts", "tool-domains"],
          ["/src/proxy-tools.ts", "proxy-tools"]
        ]) {
          if (normalized.endsWith(suffix)) appendFileSync(${JSON.stringify(importsPath)}, label + "\\n");
        }
        return null;
      }
    }],
    test: { include: ["test/*.test.ts"], setupFiles: ["./test/setup-env.ts"],
      pool: "forks", maxWorkers: 2, minWorkers: 1, fileParallelism: false }
  };`);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: join(root, "home"), VITEST_MAX_FORKS: "2", VITEST_MIN_FORKS: "1" };
  delete env.CI;
  delete env.SERAI_GATE;
  // Two nested Vitest runs can consume 90s in one case. Await the child rather than
  // blocking this worker from reading progress RPC replies throughout that interval.
  return new Promise<{ status: number | null; stdout: string; stderr: string; error: Error | undefined; transformedModules: string[] }>(resolveResult => {
    execFile(process.execPath, [
      join(packageRoot, "node_modules", "vitest", "vitest.mjs"), "run",
      "test/mcp-bundle-launcher.test.ts", "--config", "vitest.config.mjs",
      "-t", "resolves the target relative to the launcher, never to cwd"
    ], { cwd: pkg, env: { ...env, ...flags }, encoding: "utf8", timeout: 45_000 },
    (error, stdout, stderr) => resolveResult({
      status: error ? typeof error.code === "number" ? error.code : null : 0,
      stdout, stderr, error: error && typeof error.code !== "number" ? error : undefined,
      transformedModules: existsSync(importsPath) ? readFileSync(importsPath, "utf8").trim().split("\n").sort() : []
    }));
  });
}

describe("MCP bundle suite prerequisites", () => {
  it.each(["missing", "stale"] as const)("allows an unbuilt developer checkout with %s core dist and a reason", async (state) => {
    let workerAdvanced = false;
    const heartbeat = setImmediate(() => { workerAdvanced = true; });
    const result = await runSuite(state, {});
    clearImmediate(heartbeat);
    expect(workerAdvanced, "worker must process I/O while nested Vitest runs").toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stderr).toContain("Skipping MCP bundle build and protocol parity:");
    expect(result.stdout).toMatch(/1 passed/);
    expect(result.transformedModules).toEqual(["suite"]);
  }, 60_000);

  it.each([
    ["CI", { CI: "1" }],
    ["SERAI_GATE", { SERAI_GATE: "1" }],
    ["SERAI_GATE with empty CI", { CI: "", SERAI_GATE: "1" }]
  ] as const)("fails collection under %s for missing and stale core dist", async (_label, flags) => {
    for (const state of ["missing", "stale"] as const) {
      const result = await runSuite(state, flags);
      expect(result.error).toBeUndefined();
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain("gate requires a built core dist:");
      // Error code frames can quote the adjacent console.warn without executing it.
      expect(result.stderr).not.toMatch(/^Skipping MCP bundle build and protocol parity:/m);
      expect(result.transformedModules).toEqual(["suite"]);
    }
  }, 120_000);
});
