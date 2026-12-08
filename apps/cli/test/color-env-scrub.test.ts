import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { launcherSource } from "../scripts/hub-launcher-source.mjs";

import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";

// This suite spawns the dev launcher and the direct CLI entry per case;
// a single child costs seconds under fleet load, so the package's 30s default is an arithmetic
// false red here, not a hang signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const devLauncher = resolve(cliRoot, "bin/dev-hook.mjs");
const directCliEntry = resolve(cliRoot, "src/index.ts");
const startupScrub = resolve(cliRoot, "startup-color-env.mjs");
const fixtureHome = mkdtempSync(join(tmpdir(), "serai-color-env-home-"));
const fixtureEnv = join(fixtureHome, "empty.env");
writeFileSync(fixtureEnv, "");

afterAll(() => {
  rmSync(fixtureHome, { recursive: true, force: true });
});

describe("CLI color environment normalization", () => {
  it("keeps direct TSX machine output clean when NO_COLOR and FORCE_COLOR conflict", async () => {
    const result = await new Promise<{ stdout: string; stderr: string; code: number | null }>((resolveResult, reject) => {
      const child = spawn(process.execPath, [
        "--import",
        startupScrub,
        "--import",
        "tsx",
        `--env-file-if-exists=${fixtureEnv}`,
        directCliEntry,
        "--json",
        "--homeDir",
        fixtureHome,
        "--projectRoot",
        fixtureHome
      ], {
        cwd: cliRoot,
        env: {
          ...process.env,
          HOME: fixtureHome,
          NO_COLOR: "1",
          FORCE_COLOR: "3",
          SERAI_AGENT_TOKEN: "",
          SERAI_HUB_TOKEN: "",
          SERAI_RUNTIME_MODE: "demo",
          TSX_TSCONFIG_PATH: resolve(cliRoot, "tsconfig.source.json"),
          SERAI_ENV_FILE: fixtureEnv
        }
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`conflicting-color CLI probe timed out\n${stdout}\n${stderr}`));
      }, SPAWN_CHILD_WATCHDOG_MS);
      timer.unref?.();
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolveResult({ stdout, stderr, code });
      });
    });

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).not.toMatch(/\u001b\[[0-9;]*m/);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "not-connected" });
  });

  it("preloads the same scrub in both installed CLI launchers", () => {
    // The hook-bundle launcher template lives in hub-launcher-source.mjs (extracted
    // by the a13 launcher work); it inlines the scrub so emitted launchers stay
    // location-independent. The CLI bundle and dev launcher import the shared file.
    const launcherTemplate = readFileSync(resolve(cliRoot, "scripts", "hub-launcher-source.mjs"), "utf8");
    expect(launcherTemplate).toContain("delete process.env.FORCE_COLOR;");
    expect(readFileSync(resolve(cliRoot, "scripts", "build-hub-cli-bundle.mjs"), "utf8")).toContain(
      'import "../startup-color-env.mjs";'
    );
    expect(readFileSync(devLauncher, "utf8")).toContain('import "../startup-color-env.mjs";');
  });

  it("preloads the scrub before TSX in both repository source entrypoints", () => {
    const packageJson = JSON.parse(readFileSync(resolve(cliRoot, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    for (const scriptName of ["dev", "dev:hook"]) {
      const script = packageJson.scripts[scriptName];
      expect(script, `${scriptName} script must exist`).toBeTypeOf("string");
      if (!script) throw new Error(`missing ${scriptName} script`);
      expect(script).toMatch(/^node --import \.\/scripts\/source-environment\.mjs /u);
      expect(script).toContain("--import ./startup-color-env.mjs --import tsx");
      expect(script.indexOf("--import ./startup-color-env.mjs")).toBeLessThan(
        script.indexOf("--import tsx")
      );
    }
  });
});
