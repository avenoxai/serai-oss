import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildLaneEnv } from "../src/fleet-supervisor.js";
import { NEUTRALIZED_AMBIENT_LANE_ENV, runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("identity attribution (P0.R1)", () => {
    it("resolves the claude-code actor by surface single-match when --actor is omitted", async () => {
      // Fails-before: --actor defaulted to agent_codex, so a claude-code session
      // was identified as Codex (surface:codex). Passes-after: the sole
      // claude-code actor is resolved by single-match.
      const result = await runHub(["identify-agent", "--json", "--surface", "claude-code"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { actor?: { id?: string; surface?: string }; contract?: { label?: string } };
      expect(parsed.actor?.id).toBe("agent_claude_code");
      expect(parsed.actor?.surface).toBe("claude-code");
      expect(parsed.contract?.label).toBe("Claude Code");
    });

    it("context surface reflects the resolved actor's surface for claude-code (no --actor)", async () => {
      const result = await runHub(["context", "--json", "--surface", "claude-code"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { surface?: string };
      expect((parsed as { scope?: { surface?: string } }).scope?.surface).toBe("claude-code");
    });

    it("still resolves the codex actor for a bare context call (regression guard)", async () => {
      const result = await runHub(["context", "--json"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { surface?: string };
      expect((parsed as { scope?: { surface?: string } }).scope?.surface).toBe("codex");
    });

    it("identify-agent still honors an explicit --actor (no single-match override)", async () => {
      const result = await runHub(["identify-agent", "--json", "--surface", "claude-code", "--actor", "agent_codex"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { actor?: { id?: string } };
      expect(parsed.actor?.id).toBe("agent_codex");
    });

    it("attributes a bare call to claude-code when the CLAUDECODE env marker is present", async () => {
      // Fails-before: an agent running ad-hoc `hub` commands inside a Claude Code
      // session (no --surface) fell through to the flag's codex default and was
      // recorded as Codex. Passes-after: detectInvokingSurface reads CLAUDECODE=1.
      const result = await runHub(["context", "--json"], { CLAUDECODE: "1" });
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { scope?: { surface?: string } };
      expect(parsed.scope?.surface).toBe("claude-code");
    });

    it("resolves the claude-code actor by single-match from the env marker alone", async () => {
      const result = await runHub(["identify-agent", "--json"], { CLAUDE_CODE_ENTRYPOINT: "cli" });
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { actor?: { id?: string; surface?: string } };
      expect(parsed.actor?.id).toBe("agent_claude_code");
      expect(parsed.actor?.surface).toBe("claude-code");
    });

    it("an explicit --surface wins over the env marker", async () => {
      const result = await runHub(["context", "--json", "--surface", "codex"], { CLAUDECODE: "1" });
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { scope?: { surface?: string } };
      expect(parsed.scope?.surface).toBe("codex");
    });

    // Fails-before / passes-after for the fleet-lane leak: when this suite itself runs
    // inside a lane, the lane's SERAI_* markers reach vitest and then every child runHub
    // spawns, so bare-invocation cases silently asserted the LANE's surface and identity.
    describe("ambient lane env insulation", () => {
      afterEach(() => {
        vi.unstubAllEnvs();
      });

      it("neutralizes every fleet-lane env marker a lane exports into its children", () => {
        const laneEnv = buildLaneEnv({
          workspaceId: "ws_lane",
          projectId: "proj_lane",
          actorId: "agent_lane",
          surface: "hermes",
          sessionId: "session_lane",
          taskId: "task_lane",
          runId: "run_lane",
          fanOutGroupId: "fanout_lane",
          laneRole: "executor",
          laneClaims: ["apps/cli/src"],
          manifestPath: "/tmp/fleets/lane/manifest.json"
        });

        expect(Object.keys(laneEnv).length).toBeGreaterThan(0);
        for (const key of Object.keys(laneEnv)) {
          expect(NEUTRALIZED_AMBIENT_LANE_ENV, `runHub must neutralize ${key}`).toHaveProperty(key, "");
        }
      });

      it("keeps a bare call on the codex default when the parent process is a lane", async () => {
        vi.stubEnv("SERAI_INVOKING_SURFACE", "hermes");
        const result = await runHub(["context", "--json"]);
        expect(result.code).toBe(0);
        const parsed = parseJson(result.stdout) as { scope?: { surface?: string } };
        expect(parsed.scope?.surface).toBe("codex");
      });

      it("reports no observed medium when only the parent lane declared one", async () => {
        vi.stubEnv("SERAI_RUNTIME_MEDIUM", "omp");
        const result = await runHub([
          "start",
          "--json",
          "--workspace", "ws_demo",
          "--project", "proj_serai",
          "--task", "bootstrap without inheriting the lane medium"
        ]);
        expect(result.code).toBe(0);
        const parsed = parseJson(result.stdout) as {
          provenance?: { observedMedium?: string; effectiveSurface?: string; corrected?: boolean };
        };
        // "supports hub start as the zero-choice bootstrap wrapper" (session-start P1.B1)
        // passes SERAI_RUNTIME_MEDIUM=omp explicitly and DOES observe omp. Inheriting the
        // marker from the parent process must not be equivalent to declaring it.
        expect(parsed.provenance).toMatchObject({
          observedMedium: "unknown",
          effectiveSurface: "codex",
          corrected: false
        });
      });
    });
  });
describe("harness-version failure path", () => {
    it.each([[true], [false]])("an unreadable --repoRoot exits 1 with the standard problem (json=%s)", async (json) => {
      const root = mkdtempSync(join(tmpdir(), "serai-harness-version-"));
      try {
        const result = await runHub(["harness-version", "--repoRoot", join(root, "no-such-repo"), "--homeDir", root, ...(json ? ["--json"] : [])], { HOME: root }, "", root);
        expect(result.code).toBe(1);
        if (json) {
          const parsed = JSON.parse(result.stdout) as { error: { code: string; message: string; retryable: boolean } };
          expect(parsed.error).toMatchObject({ code: "command_error", retryable: false });
          expect(parsed.error.message).toContain("Skill source not found");
        } else {
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain("Skill source not found");
        }
      } finally { rmSync(root, { recursive: true, force: true }); }
    }, 120_000);

    // The verb only reads local files, and its message names the path it was given.
    it("keeps the failure a local one when the --repoRoot path reads like an outage", async () => {
      const root = mkdtempSync(join(tmpdir(), "serai-harness-version-"));
      try {
        const result = await runHub(["harness-version", "--repoRoot", join(root, "a timeout 503", "no-such-repo"), "--homeDir", root, "--json"], { HOME: root }, "", root);
        expect(result.code).toBe(1);
        const parsed = JSON.parse(result.stdout) as { error: { code: string; message: string; retryable: boolean; hint?: string } };
        expect(parsed.error).toMatchObject({ code: "command_error", retryable: false });
        expect(parsed.error.message).toContain("Skill source not found");
        expect(parsed.error.hint).toBeUndefined();
      } finally { rmSync(root, { recursive: true, force: true }); }
    }, 120_000);
  });
});
