import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isAbsolute } from "node:path";

// Config-contract test for F1: `pnpm --filter @serai/cli dev <cmd>` must load the
// repo-root .env so packages/core hasSupabaseRuntimeEnv() is true and `hub connect`
// enrolls into the durable Supabase-backed store instead of an ephemeral
// InMemoryHubStore. We assert the contract on the script string itself — no DB,
// no network, no spawning the CLI.
//
// The env-load mechanism was proven empirically (see the F1 fix notes): both
// `node --env-file-if-exists` and `tsx --env-file-if-exists` load ../../.env, and
// the `if-exists` variant warns-and-continues when the file is absent (CI-safe).

const packageJsonPath = fileURLToPath(new URL("../package.json", import.meta.url));
const agentGuidancePath = fileURLToPath(new URL("../../../AGENTS.md", import.meta.url));
const claudeGuidancePath = fileURLToPath(new URL("../../../CLAUDE.md", import.meta.url));
// CLAUDE.md pulls the shared rules in with `@AGENTS.md`-style import lines, so the
// guidance Claude reads is CLAUDE.md plus every file it imports.
function readGuidance(path: string): string {
  const text = readFileSync(path, "utf8");
  const imports = text.match(/^@\S+$/gmu) ?? [];
  return [text, ...imports.map((line) => readFileSync(new URL(line.slice(1), new URL(`file://${path}`)), "utf8"))].join("\n");
}
const fleetSkillPath = fileURLToPath(new URL("../../../.agents/skills/serai-codex-fleet/SKILL.md", import.meta.url));
const fleetRuntimePath = fileURLToPath(new URL("../../../.agents/skills/serai-codex-fleet/references/read-only-runtime.md", import.meta.url));

function readScript(name: string): string {
  const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
    scripts?: Record<string, string>;
  };
  const script = pkg.scripts?.[name];
  if (typeof script !== "string") {
    throw new Error(`apps/cli package.json is missing a string scripts.${name}`);
  }
  return script;
}

function readDevScript(): string {
  return readScript("dev");
}

describe("apps/cli dev script env loading (F1)", () => {
  it("still launches the CLI entrypoint via tsx", () => {
    const dev = readDevScript();
    expect(dev).toMatch(/tsx\b/);
    expect(dev).toContain("src/index.ts");
  });

  it("loads the repo-root .env (apps/cli -> ../../.env)", () => {
    const dev = readDevScript();
    // The flag must reference the repo-root env file relative to apps/cli.
    expect(dev).toMatch(/--env-file(?:-if-exists)?=\.\.\/\.\.\/\.env/);
  });

  it("uses the if-exists env-file variant so a missing .env will not crash CI", () => {
    const dev = readDevScript();
    // Edge: in CI the committed .env may be absent; only --env-file-if-exists
    // tolerates that. A plain --env-file=... would abort the process.
    expect(dev).toContain("--env-file-if-exists=../../.env");
    expect(dev).not.toMatch(/--env-file=\.\.\/\.\.\/\.env\b/);
  });

  it("orders the env-file flag before the entrypoint (flag applies to the launch)", () => {
    const dev = readDevScript();
    const flagIndex = dev.indexOf("--env-file-if-exists=");
    const entryIndex = dev.indexOf("src/index.ts");
    expect(flagIndex).toBeGreaterThanOrEqual(0);
    expect(entryIndex).toBeGreaterThanOrEqual(0);
    expect(flagIndex).toBeLessThan(entryIndex);
  });

  // G041 (triage-0821): these scripts export TSX_TSCONFIG_PATH into EVERY descendant process.
  // A cwd-relative value is resolved by tsx against the descendant's cwd, so a `hub` run from a
  // fleet lane worktree inherited `tsconfig.source.json` and died on a file that does not exist
  // there. The exported value must be cwd-independent.
  it.each(["dev", "dev:hook"] as const)(
    "exports a cwd-independent TSX_TSCONFIG_PATH from scripts.%s",
    async (scriptName) => {
      const script = readScript(scriptName);
      expect(script).toMatch(/^node --import \.\/scripts\/source-environment\.mjs /u);
      expect(script.indexOf("--import ./scripts/source-environment.mjs")).toBeLessThan(script.indexOf("--import tsx"));
      const preload = await import(new URL("../scripts/source-environment.mjs", import.meta.url).href);
      const exported = preload.sourceTsconfigPath();
      expect(exported).toBe(fileURLToPath(new URL("../tsconfig.source.json", import.meta.url)));
      expect(isAbsolute(exported)).toBe(true);
      expect(process.env.TSX_TSCONFIG_PATH).toBe(exported);
      expect(exported).not.toBe("tsconfig.source.json");
    }
  );
});

describe("detached-worktree probe guidance", () => {
  it("offers a read-only baseline runtime and identifies when lane changes need installation", () => {
    const agents = readFileSync(agentGuidancePath, "utf8");
    const skill = readFileSync(fleetSkillPath, "utf8");
    const runtime = readFileSync(fleetRuntimePath, "utf8");

    expect(agents).toMatch(/read-only.*node_modules/i);
    expect(agents).toMatch(/git worktree list --porcelain/);
    expect(agents).toMatch(/baseline.*main checkout/i);
    expect(agents).toMatch(/lane changes.*pnpm install/i);
    expect(skill).toContain("references/read-only-runtime.md");
    expect(runtime).toMatch(/test -x node_modules\/\.bin\/vitest/);
    expect(runtime).toMatch(/main.*cannot verify lane changes/i);
    expect(runtime).toMatch(/writable lane.*pnpm install/i);
  });

  it("CLAUDE.md imports the shared AGENTS.md rules instead of carrying a second copy", () => {
    expect(readFileSync(claudeGuidancePath, "utf8")).toMatch(/^@AGENTS\.md$/mu);
  });

  it("attributes absent env values to a missing root file while allowing pnpm --dir", () => {
    for (const guidancePath of [agentGuidancePath, claudeGuidancePath]) {
      const guidance = readGuidance(guidancePath);
      expect(guidance).toMatch(/pnpm --dir apps\/web exec tsx --env-file-if-exists=\.\.\/\.\.\/\.env.*resolves the env path from `apps\/web`/);
      expect(guidance).toMatch(/detached worktree.*gitignored root `\.env`/i);
      expect(guidance).toMatch(/tsx -e.*CJS.*async IIFE.*\.mts/i);
    }
  });
});
