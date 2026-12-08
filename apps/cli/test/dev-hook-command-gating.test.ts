import { grantCodebaseBypass } from "../src/bypass-marker.js";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const launcherPath = resolve(cliRoot, "bin/dev-hook.mjs");

// F-CLI-BYPASS-NONHOOK-SILENT-EXIT-001: the `.serai-bypass` / SERAI_BYPASS opt-out must ONLY
// short-circuit the harness LIFECYCLE commands the launcher exists to accelerate (every `hook-*`
// plus `session-start`/`start`). Before the fix the launcher checked the marker BEFORE command
// classification, so ANY command routed through it (mcp serve, help, doctor, …) silently exited 0
// under a marker — swallowed as a governance no-op and never run.
describe("bin/dev-hook.mjs — bypass is scoped to harness lifecycle commands", () => {
  function runHook(cwd: string, args: string[], env: Record<string, string | undefined> = {}) {
    return spawnSync(process.execPath, [launcherPath, ...args], {
      encoding: "utf8",
      timeout: 60_000,
      cwd,
      env: { ...process.env, ...env }
    });
  }

  // Marker fixtures live under the OS tmpdir — outside the real home, where markers are no longer
  // honored (F-CLI-BYPASS-MARKER-TRUST-BOUNDARY-001) — so marker cases inject HOME=<fixture root>
  // to make the fixture the child's os.homedir(). That keeps these tests about command GATING.
  // Roots are realpath'd: macOS tmpdir is a symlink, the child's cwd reports the real path, and
  // the boundary check does no symlink resolution (a mismatch fails closed, governance on).
  it("still exits 0 silently for hook + session-start under a marker (lifecycle commands stay bypassed)", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-gate-life-")));
    try {
      writeFileSync(join(root, ".serai-bypass"), "");
      grantCodebaseBypass(root, root);
      for (const args of [
        ["hook-prompt", "--surface", "claude-code", "--harness"],
        ["hook-pretool", "--surface", "claude-code", "--harness"],
        ["session-start", "--surface", "claude-code", "--harness"]
      ]) {
        const result = runHook(root, args, { HOME: root, USERPROFILE: root });
        expect(result.status).toBe(0);
        expect(result.stdout).toBe("");
        expect(result.stderr).toBe("");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 90_000);

  // The load-bearing invariant is "not a silent governance no-op": a bypass short-circuit is exactly
  // `status === 0 && stdout === "" && stderr === ""`. A non-lifecycle command must NOT produce that
  // signature under a marker — it must actually run (succeed with output, or fail loudly). This is
  // robust to whether the full CLI boots cleanly in the current tree.
  function isSilentBypass(result: { status: number | null; stdout: string; stderr: string }): boolean {
    return result.status === 0 && result.stdout === "" && result.stderr === "";
  }

  it("does NOT silently swallow a non-lifecycle command (help) under a marker", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-gate-nonlife-")));
    try {
      writeFileSync(join(root, ".serai-bypass"), "");
      grantCodebaseBypass(root, root);
      // Pre-fix: a marker made even `help` exit 0 with ZERO output (silent bypass). Post-fix: help
      // is not a lifecycle command, so the marker is ignored and the command runs (or fails loudly).
      // HOME injection keeps the marker within the boundary — this test pins gating, not boundary.
      expect(isSilentBypass(runHook(root, ["help"], { HOME: root, USERPROFILE: root }))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 90_000);

  it("does NOT silently swallow a non-lifecycle command under the SERAI_BYPASS env twin either", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-gate-env-"));
    try {
      expect(isSilentBypass(runHook(root, ["help"], { SERAI_BYPASS: "1" }))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 90_000);

  it("routes a manual hook-stop --json through the full CLI and always emits a JSON envelope", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-gate-manual-stop-")));
    try {
      mkdirSync(join(root, ".git"), { recursive: true });
      mkdirSync(join(root, ".serai"), { recursive: true });
      writeFileSync(
        join(root, ".serai", "config.json"),
        JSON.stringify({ workspace: "ws_demo", project: "proj_serai", schemaVersion: 1 })
      );
      const result = runHook(root, [
        "hook-stop",
        "--json",
        "--surface",
        "codex",
        "--session",
        "sess_manual_json_envelope",
        "--loadedSkill",
        "serai-agent-bootstrap"
      ], {
        HOME: root,
        USERPROFILE: root,
        SERAI_ENV_FILE: join(root, "missing.env"),
        SERAI_RUNTIME_MODE: "demo",
        SERAI_CONTEXT_CACHE_PATH: "off",
        SERAI_STORE_PATH: "",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: ""
      });

      expect(result.status).toBe(0);
      expect(result.stdout.trim()).not.toBe("");
      expect(() => JSON.parse(result.stdout)).not.toThrow();
      expect(JSON.parse(result.stdout)).toMatchObject({
        decision: "record",
        event: { eventName: "Stop", sessionId: "sess_manual_json_envelope" }
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 90_000);
});
