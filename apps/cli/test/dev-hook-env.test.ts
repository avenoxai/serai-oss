import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// dev-hook.mjs only dispatches when run as a binary; importing it is side-effect free.
import { applyEnvFile, resolveTsxTsconfigPath } from "../bin/dev-hook.mjs";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("dev-hook applyEnvFile", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "serai-dev-hook-env-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("loads variables from the env file into the target env", () => {
    const envPath = join(dir, ".env");
    writeFileSync(envPath, 'ALPHA=one\nBETA="two words"\n# COMMENT=ignored\n');
    const env: Record<string, string | undefined> = {};

    expect(applyEnvFile(envPath, env)).toBe(true);
    expect(env.ALPHA).toBe("one");
    expect(env.BETA).toBe("two words");
    expect(env.COMMENT).toBeUndefined();
  });

  it("never clobbers variables already present in the environment", () => {
    const envPath = join(dir, ".env");
    writeFileSync(envPath, "SUPABASE_URL=https://from-file.example\nEXTRA=added\n");
    const env: Record<string, string | undefined> = { SUPABASE_URL: "https://from-caller.example" };

    applyEnvFile(envPath, env);

    expect(env.SUPABASE_URL).toBe("https://from-caller.example");
    expect(env.EXTRA).toBe("added");
  });

  it("treats an empty-string value as present and does not overwrite it", () => {
    const envPath = join(dir, ".env");
    writeFileSync(envPath, "FLAG=from-file\n");
    const env: Record<string, string | undefined> = { FLAG: "" };

    applyEnvFile(envPath, env);

    expect(env.FLAG).toBe("");
  });

  it("returns false and leaves the env untouched when the file is missing", () => {
    const env: Record<string, string | undefined> = { KEEP: "me" };

    expect(applyEnvFile(join(dir, "does-not-exist.env"), env)).toBe(false);
    expect(env).toEqual({ KEEP: "me" });
  });

  it("handles a malformed env file without throwing and still applies valid lines", () => {
    const envPath = join(dir, ".env");
    writeFileSync(envPath, "not a valid line!!!\nVALID=yes\n");
    const env: Record<string, string | undefined> = {};

    expect(() => applyEnvFile(envPath, env)).not.toThrow();
    expect(env.VALID).toBe("yes");
  });
});

// G041 (triage-0821): the launcher used `??=`, so an INHERITED TSX_TSCONFIG_PATH won. Because
// apps/cli/package.json exported a cwd-RELATIVE `tsconfig.source.json` into every descendant,
// a `hub` invoked from a fleet lane worktree made tsx resolve that name against the LANE cwd —
// where it does not exist — and the CLI died before dispatch. The cliRoot-absolute path must win.
describe("dev-hook resolveTsxTsconfigPath", () => {
  let dir: string;
  let fallback: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "serai-dev-hook-tsconfig-"));
    fallback = join(dir, "cli-root", "tsconfig.source.json");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ["a bare relative filename (the poisonous package.json export)", "tsconfig.source.json"],
    ["a dotted relative path", "./tsconfig.source.json"],
    ["a parent-relative path", "../apps/cli/tsconfig.source.json"]
  ])("overrides %s with the absolute fallback", (_label, inherited) => {
    expect(resolveTsxTsconfigPath(inherited, fallback)).toBe(fallback);
  });

  it.each([
    ["undefined", undefined],
    ["an empty string", ""],
    ["whitespace", "   "]
  ])("falls back when the inherited value is %s", (_label, inherited) => {
    expect(resolveTsxTsconfigPath(inherited as string | undefined, fallback)).toBe(fallback);
  });

  it("overrides an absolute inherited path that does not exist on disk", () => {
    expect(resolveTsxTsconfigPath(join(dir, "gone", "tsconfig.source.json"), fallback)).toBe(fallback);
  });

  it("honors a deliberate absolute override that actually exists", () => {
    const override = join(dir, "tsconfig.alt.json");
    writeFileSync(override, "{}\n");
    expect(resolveTsxTsconfigPath(override, fallback)).toBe(override);
  });

  it("defaults to the launcher's own cli root when no fallback is supplied", () => {
    const resolved = resolveTsxTsconfigPath("tsconfig.source.json");
    expect(resolved).toBe(resolve(cliRoot, "tsconfig.source.json"));
    expect(existsSync(resolved)).toBe(true);
  });
});
