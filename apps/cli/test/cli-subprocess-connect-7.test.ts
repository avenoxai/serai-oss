import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { agentConfigPath } from "../src/agent-config.js";

import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("Package 1 onboarding wizard — connect + memory + init + disconnect", () => {
    const SENTINEL = "<!-- serai:start -->";

    async function freshConnect(extraEnv: Record<string, string> = {}) {
      const home = mkdtempSync(join(tmpdir(), "serai-pkg1-home-"));
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-pkg1-repo-"));
      const storePath = join(home, "hub-store.jsonl");
      mkdirSync(join(repoRoot, ".git"), { recursive: true });
      mkdirSync(join(home, ".codex"), { recursive: true });
      mkdirSync(join(home, ".claude"), { recursive: true });
      const connect = await runHub(
        ["connect", "--homeDir", home, "--projectRoot", repoRoot, "--json"],
        { SERAI_STORE_PATH: storePath, ...extraEnv }
      );
      return { home, repoRoot, storePath, connect };
    }

    function cleanup(home: string, repoRoot: string) {
      rmSync(home, { recursive: true, force: true });
      rmSync(repoRoot, { recursive: true, force: true });
    }

    // The token now lives in a per-surface file (`agent.<surface>.json`), so
    // tests read the path the CLI itself reports rather than the legacy
    // `~/.serai/agent.json` literal.
    function reportedAgentConfigPath(run: { stdout: string }): string {
      const parsed = parseJson(run.stdout) as { enrollment?: { agentConfigPath?: string } };
      const path = parsed.enrollment?.agentConfigPath;
      if (!path) throw new Error("connect payload did not include enrollment.agentConfigPath");
      return path;
    }

    // The durable sat_ token authenticates identity/workspace only. An explicit
    // project still cannot override the repository-local project authority.
    it("rejects an explicit --project that conflicts with the repo binding", async () => {
      const { home, repoRoot, storePath, connect } = await freshConnect();
      try {
        expect(connect.code).toBe(0);
        const connectPayload = parseJson(connect.stdout) as { projectId?: string };
        const repoProject = connectPayload.projectId;
        expect(repoProject).toBeTruthy();
        const conflictingProject = `${repoProject}_other`;
        const status = await runHub(
          ["status", "--homeDir", home, "--projectRoot", repoRoot, "--project", conflictingProject, "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(status.code).not.toBe(0);
        const statusPayload = parseJson(status.stdout) as {
          error?: { code?: string; hint?: string; retryable?: boolean };
        };
        expect(statusPayload.error).toMatchObject({
          code: "stale_binding",
          hint: expect.stringMatching(/hub connect/i),
          retryable: false
        });
        expect(status.stdout).not.toMatch(/Hub token project mismatch/);
      } finally {
        cleanup(home, repoRoot);
      }
    });

    it("doctor on a connected home reports agent-token-present and memory-block-injected", async () => {
      const { home, repoRoot, storePath, connect } = await freshConnect();
      try {
        expect(connect.code).toBe(0);
        const doctor = await runHub(
          ["doctor", "--homeDir", home, "--projectRoot", repoRoot, "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(doctor.code).toBe(0);
        const parsed = parseJson(doctor.stdout) as {
          identity: { verified: boolean };
          connectState: { state: string; verified: boolean };
          surfaces: { surface: string; checks: { name: string; ok: boolean }[]; missing: string[] }[];
        };
        expect(parsed.identity.verified).toBe(false);
        expect(parsed.connectState).toMatchObject({ state: "unverified", verified: false });
        for (const surface of parsed.surfaces) {
          const names = surface.checks.map((check) => check.name);
          expect(names).toContain("agent-token-present");
          expect(surface.checks.find((check) => check.name === "hub-round-trip-skipped")?.ok).toBe(true);
          expect(names).not.toContain("hub-reachable");
          // memory-block-injected only lands on surfaces with on-disk targets.
          if (surface.surface !== "mcp") {
            expect(names).toContain("memory-block-injected");
          }
          // Neither check should be in missing post-connect.
          expect(surface.missing).not.toContain("agent-token-present");
          expect(surface.missing).not.toContain("hub-round-trip-skipped");
          if (surface.surface !== "mcp") {
            expect(surface.missing).not.toContain("memory-block-injected");
          }
        }

        const deepDoctor = await runHub(
          ["doctor", "--homeDir", home, "--projectRoot", repoRoot, "--deep", "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(deepDoctor.code).toBe(0);
        const deepParsed = parseJson(deepDoctor.stdout) as {
          surfaces: { checks: { name: string; ok: boolean }[]; missing: string[] }[];
        };
        for (const surface of deepParsed.surfaces) {
          expect(surface.checks.find((check) => check.name === "hub-reachable")?.ok).toBe(true);
          expect(surface.missing).not.toContain("hub-reachable");
        }
      } finally {
        cleanup(home, repoRoot);
      }
    });

    it("doctor on an unwired home lists agent-token-present and memory-block-injected in `missing`", async () => {
      const home = mkdtempSync(join(tmpdir(), "serai-pkg1-doctor-fresh-"));
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-pkg1-doctor-fresh-repo-"));
      mkdirSync(join(repoRoot, ".git"), { recursive: true });
      try {
        mkdirSync(join(home, ".claude"), { recursive: true });
        const result = await runHub([
          "doctor",
          "--homeDir", home,
          "--projectRoot", repoRoot,
          "--surfaces", "claude-code",
          "--json"
        ]);
        expect(result.code).toBe(0);
        const parsed = parseJson(result.stdout) as {
          surfaces: { surface: string; missing: string[] }[];
        };
        const claudeCode = parsed.surfaces.find((surface) => surface.surface === "claude-code");
        expect(claudeCode?.missing).toContain("agent-token-present");
        expect(claudeCode?.missing).toContain("memory-block-injected");
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("bare `hub` on an empty home prints the friendly nudge instead of oclif help", async () => {
      const home = mkdtempSync(join(tmpdir(), "serai-pkg1-bare-"));
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-pkg1-bare-repo-"));
      mkdirSync(join(repoRoot, ".git"), { recursive: true });
      try {
        const result = await runHub(["--homeDir", home, "--projectRoot", repoRoot]);
        expect(result.code).toBe(0);
        expect(result.stdout).toContain("No Serai connection found on this machine.");
        expect(result.stdout).toContain("hub connect --surfaces codex");
        expect(result.stdout).not.toContain("hub connect <surface>");
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("bare `hub --json` on an empty home returns a structured not-connected payload", async () => {
      const home = mkdtempSync(join(tmpdir(), "serai-pkg1-bare-json-"));
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-pkg1-bare-json-repo-"));
      mkdirSync(join(repoRoot, ".git"), { recursive: true });
      try {
        const result = await runHub(["--homeDir", home, "--projectRoot", repoRoot, "--json"]);
        expect(result.code).toBe(0);
        const parsed = parseJson(result.stdout) as { status: string; hasAgent: boolean; hasProject: boolean };
        expect(parsed.status).toBe("not-connected");
        expect((parsed as { hint?: string }).hint).toContain("hub connect --surfaces codex");
        expect(parsed.hasAgent).toBe(false);
        expect(parsed.hasProject).toBe(false);
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("hub init writes .serai/config.json with a stable proj_<slug> id", async () => {
      const home = mkdtempSync(join(tmpdir(), "serai-pkg1-init-home-"));
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-pkg1-init-repo-"));
      const storePath = join(home, "hub-store.jsonl");
      try {
        // Make repoRoot a real git repo with an `origin` remote so `git remote get-url origin` succeeds.
        const gitInit = (await import("node:child_process")).spawnSync("git", ["init", "-q"], { cwd: repoRoot });
        expect(gitInit.status).toBe(0);
        (await import("node:child_process")).spawnSync(
          "git",
          ["remote", "add", "origin", "https://example.com/avenox/serai-test.git"],
          { cwd: repoRoot }
        );

        const result = await runHub(
          ["init", "--homeDir", home, "--projectRoot", repoRoot, "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(result.code).toBe(0);
        const parsed = parseJson(result.stdout) as {
          mode: string;
          configPath: string;
          project: { id: string; slug: string };
          gitRemote?: string;
        };
        expect(parsed.mode).toBe("created");
        expect(parsed.project.id).toMatch(/^proj_/);
        expect(parsed.gitRemote).toContain("example.com");

        const configPath = join(repoRoot, ".serai", "config.json");
        expect(existsSync(configPath)).toBe(true);
        const persisted = JSON.parse(readFileSync(configPath, "utf8")) as { workspace: string; project: string; schemaVersion: number };
        expect(persisted.workspace).toBe("ws_demo");
        expect(persisted.project).toBe(parsed.project.id);
        expect(persisted.schemaVersion).toBe(1);

        const status = await runHub(
          ["status", "--homeDir", home, "--projectRoot", repoRoot, "--actor", "agent_codex", "--surface", "codex", "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(status.code).toBe(0);
        const statusPayload = parseJson(status.stdout) as {
          projects: { id: string }[];
        };
        expect(statusPayload.projects.some((project) => project.id === parsed.project.id)).toBe(true);

        // Re-running without --force errors instead of clobbering.
        const second = await runHub(
          ["init", "--homeDir", home, "--projectRoot", repoRoot, "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(second.code).not.toBe(0);
        expect(second.stderr + second.stdout).toMatch(/already bound/i);
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });
});
});
