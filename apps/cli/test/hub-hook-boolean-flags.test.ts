import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { resolveEffectiveSurface } from "../src/surface-detect.js";
import { BOOLEAN_HOOK_FLAGS } from "../src/hook-flag-schema.js";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hookEntry = resolve(cliRoot, "src/hub-hook.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

// hub-hook.ts is an executable entrypoint (`void main()` at module top level), so it cannot be
// imported into a vitest worker without executing the hook + calling process.exit.
// However, hook-flag-schema.ts contains no executable side effects and can be safely imported.

function booleanHookFlagsFromSource(): string[] {
  return [...BOOLEAN_HOOK_FLAGS];
}

function oclifBooleanFlags(): Set<string> {
  const src = readFileSync(resolve(cliRoot, "src/index.ts"), "utf8");
  const names = new Set<string>();
  for (const match of src.matchAll(/^\s*([A-Za-z0-9]+): Flags\.boolean\(/gm)) {
    if (match[1]) names.add(match[1]);
  }
  return names;
}

const homes: string[] = [];
afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

function runHubHook(args: string[]): { stdout: string; stderr: string; status: number | null } {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  const home = mkdtempSync(join(tmpdir(), "serai-hubhook-flags-"));
  homes.push(home);
  const result = spawnSync(process.execPath, [tsxCli, hookEntry, ...args], {
    encoding: "utf8",
    timeout: 30_000,
    cwd: home,
    input: "{}",
    env: {
      ...parentEnv,
      HOME: home,
      USERPROFILE: home,
      NO_COLOR: "1",
      SERAI_RUNTIME_MODE: "demo",
      SUPABASE_URL: "",
      NEXT_PUBLIC_SUPABASE_URL: "",
      SUPABASE_SERVICE_ROLE_KEY: "",
      SERAI_CONTEXT_CACHE_PATH: "off",
      CLAUDECODE: "",
      CLAUDE_CODE_ENTRYPOINT: ""
    }
  });
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", status: result.status };
}

// F-CLI-HOOK-FORCE-SURFACE-IGNORED-001 / F-CLI-HUBHOOK-AUTOARTIFACT-BOOLEAN-PARITY-001
describe("hub-hook BOOLEAN_HOOK_FLAGS parity", () => {
  it("includes the previously-missing boolean hook flags forceSurface + autoArtifact", () => {
    const set = booleanHookFlagsFromSource();
    expect(set).toContain("forceSurface");
    expect(set).toContain("autoArtifact");
  });

  it("keeps the original boolean hook flags", () => {
    const set = booleanHookFlagsFromSource();
    for (const flag of ["harness", "global", "json", "strictSurface"]) expect(set).toContain(flag);
  });

  it("every BOOLEAN_HOOK_FLAGS entry is a real Flags.boolean() on the oclif Hub schema (no drift/typos)", () => {
    const booleanFlags = oclifBooleanFlags();
    expect(booleanFlags.size).toBeGreaterThan(10);
    for (const name of booleanHookFlagsFromSource()) {
      expect(booleanFlags.has(name), `"${name}" is in BOOLEAN_HOOK_FLAGS but is not a Flags.boolean() on Hub`).toBe(true);
    }
  });
});

describe("slim hub-hook parser treats hook boolean flags as valueless (spawned)", () => {
  it("bare --autoArtifact on hook-precompact is NOT rejected as a missing value", () => {
    const result = runHubHook(["hook-precompact", "--surface", "claude-code", "--harness", "--autoArtifact"]);
    expect(result.stderr).not.toContain("missing value for --autoArtifact");
  }, 35_000);

  it("bare --forceSurface on hook-start is NOT rejected as a missing value", () => {
    const result = runHubHook(["hook-start", "--surface", "codex", "--harness", "--forceSurface"]);
    expect(result.stderr).not.toContain("missing value for --forceSurface");
  }, 35_000);
});

describe("slim hub-hook parser stops reading flags at a bare -- (spawned)", () => {
  // oclif treats everything after `--` as positional. The slim parser used to keep reading: it
  // took `--` itself for a flag missing its value, and with a filler operand in between it set
  // `workspace`/`project`/`actor`/`surface` from tokens the full CLI would never read as flags.
  it.each([
    ["a flag-shaped operand", ["--", "--workspace"]],
    ["a filler operand, then a scope flag with no value", ["--", "operand", "--project"]]
  ])("does not parse %s behind the terminator", (_label, tail) => {
    const result = runHubHook(["hook-start", "--surface", "codex", "--harness", ...tail]);
    expect(result.status).not.toBeNull(); // the spawn finished: an empty stderr is not a timeout
    expect(result.stderr).not.toContain("missing value for");
  }, 120_000);
});

// F-CLI-HOOK-FORCE-SURFACE-IGNORED-001 (mechanism + compatibility wiring)
describe("hook-start surface resolution honors explicit hook surfaces", () => {
  it("resolveEffectiveSurface with hookSurface + forceSurface keeps the requested surface under a claude-code runtime", () => {
    const resolution = resolveEffectiveSurface({
      requestedSurface: "codex",
      surfaceFlagProvided: true,
      forceSurface: true,
      hookSurface: true,
      env: { CLAUDECODE: "1" } as NodeJS.ProcessEnv
    });
    expect(resolution.effectiveSurface).toBe("codex");
    expect(resolution.forced).toBe(true);
    expect(resolution.corrected).toBe(false);
    expect(resolution.surfaceSource).toBe("hook");
    expect(resolution.requestedSurfaceSource).toBe("hook");
  });

  it("without forceSurface the same hook-owned explicit surface still wins over ambient runtime markers", () => {
    const resolution = resolveEffectiveSurface({
      requestedSurface: "codex",
      surfaceFlagProvided: true,
      hookSurface: true,
      env: { CLAUDECODE: "1" } as NodeJS.ProcessEnv
    });
    expect(resolution.effectiveSurface).toBe("codex");
    expect(resolution.corrected).toBe(false);
    expect(resolution.forced).toBe(true);
    expect(resolution.surfaceSource).toBe("hook");
    expect(resolution.requestedSurfaceSource).toBe("hook");
  });

  it("keeps rival runtime evidence even when one medium corroborates the hook surface", () => {
    const resolution = resolveEffectiveSurface({
      requestedSurface: "codex",
      surfaceFlagProvided: true,
      hookSurface: true,
      env: {
        SERAI_INVOKING_SURFACE: "codex",
        SERAI_RUNTIME_MEDIUM: "omp",
        CLAUDECODE: "1"
      } as NodeJS.ProcessEnv
    });

    expect(resolution.observedMedia).toEqual(["omp", "claude-code"]);
    expect(resolution.observedMedium).toBe(resolution.observedMedia[0]);
  });

  it("resolveHookSurfaceFlags still threads flags.forceSurface into the surface resolver (compatibility guard)", () => {
    // The flag remains accepted as a compatibility alias for older hook configs and must stay wired
    // through to the resolver even though an explicit hook surface now wins without it.
    const src = readFileSync(resolve(cliRoot, "src/harness-hook-core.ts"), "utf8");
    const start = src.indexOf("function resolveHookSurfaceFlags(");
    expect(start).toBeGreaterThan(-1);
    const body = src.slice(start, start + 1200);
    expect(body).toContain("forceSurface: flags.forceSurface === true");
  });
});
