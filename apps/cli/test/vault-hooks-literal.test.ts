import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shellQuote } from "../src/hub-invocation.js";
import { installVaultHooks } from "../src/vault-hooks.js";

const HOOKS = ["post-commit", "post-merge", "post-rewrite"] as const;
const PREFIX = "#!/bin/sh\n# Keep the user's pre-existing hook.\n";
const SUFFIX = "# Keep the user's trailing hook.\n";

describe("vault hook literal replacement", () => {
  let root: string;
  let hooksDir: string;
  let argsPath: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "serai-vault-hook-literal-"));
    hooksDir = join(root, ".git", "hooks");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_CONFIG_GLOBAL", join(root, "no-global-config"));
    execFileSync("git", ["-c", "init.templateDir=", "init", root], { stdio: "ignore" });
    execFileSync("git", ["-C", root, "config", "--local", "core.hooksPath", ".git/hooks"]);
    mkdirSync(hooksDir, { recursive: true });
    // No real hub is invoked: this fixture only records the argument vector.
    const stubPath = join(root, "record-args.cjs");
    argsPath = join(root, "args.json");
    writeFileSync(stubPath, 'require("node:fs").writeFileSync(process.env.VAULT_HOOK_ARGS, JSON.stringify(process.argv.slice(2)));\n');
    vi.stubEnv("SERAI_HUB_INVOCATION", `${shellQuote(process.execPath)} ${shellQuote(stubPath)}`);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it.each(["plain", "$$", "$&", "$`", "$'"])("preserves %s in arguments when updating and reinstalling hooks", (literal) => {
    const input = {
      repoRoot: root,
      contextSourceId: `ctx-${literal}-fixture`,
      vaultRoot: join(root, `vault ${literal} notes`)
    };
    for (const hook of HOOKS) writeFileSync(join(hooksDir, hook), PREFIX);
    installVaultHooks(input);
    const expected = new Map(HOOKS.map((hook) => [hook, readFileSync(join(hooksDir, hook), "utf8") + SUFFIX]));

    // Update an existing block, not merely the already-covered first-install path.
    for (const hook of HOOKS) writeFileSync(join(hooksDir, hook), PREFIX);
    installVaultHooks({ ...input, contextSourceId: "ctx-old", vaultRoot: join(root, "old vault") });
    for (const hook of HOOKS) {
      const path = join(hooksDir, hook);
      writeFileSync(path, readFileSync(path, "utf8") + SUFFIX);
    }
    const updated = installVaultHooks(input);
    expect(updated.map((result) => result.action)).toEqual(["updated", "updated", "updated"]);
    for (const hook of HOOKS) {
      const path = join(hooksDir, hook);
      expect(readFileSync(path, "utf8")).toBe(expected.get(hook));
      if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o755);
      // Stub the hook's fixed Git substitution too; this executes only the fixture recorder.
      execFileSync("sh", ["-c", 'git() { printf "%s\\n" fixture-head; }; . "$1"', "fixture-hook", path], {
        cwd: root,
        env: { ...process.env, VAULT_HOOK_ARGS: argsPath }
      });
      expect(JSON.parse(readFileSync(argsPath, "utf8"))).toEqual([
        "vault", "sync", "--apply", "--contextSource", input.contextSourceId,
        "--vaultRoot", input.vaultRoot, "--head", "fixture-head"
      ]);
    }
    const repeated = installVaultHooks(input);
    expect(repeated.map((result) => result.action)).toEqual(["unchanged", "unchanged", "unchanged"]);
    for (const hook of HOOKS) expect(readFileSync(join(hooksDir, hook), "utf8")).toBe(expected.get(hook));
  });
});
