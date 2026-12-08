import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { agentConfigPath } from "../src/agent-config.js";

import { MULTI_COMMAND_TEST_TIMEOUT_MS, runHub, parseJson } from "./cli-subprocess-helpers.js";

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

    it("connect preserves a project explicitly selected by hub init", async () => {
      const home = mkdtempSync(join(tmpdir(), "serai-pkg1-selected-project-home-"));
      const seedRepo = mkdtempSync(join(tmpdir(), "serai-pkg1-selected-project-seed-"));
      const targetRepo = mkdtempSync(join(tmpdir(), "serai-pkg1-selected-project-target-"));
      const storePath = join(home, "hub-store.jsonl");
      mkdirSync(join(seedRepo, ".git"), { recursive: true });
      mkdirSync(join(targetRepo, ".git"), { recursive: true });
      try {
        const seedConnect = await runHub(
          ["connect", "--homeDir", home, "--projectRoot", seedRepo, "--surfaces", "codex", "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(seedConnect.code).toBe(0);
        const selectedProject = (parseJson(seedConnect.stdout) as { projectId?: string }).projectId;
        expect(selectedProject).toBeTruthy();

        const init = await runHub(
          ["init", "--homeDir", home, "--projectRoot", targetRepo, "--project", selectedProject!, "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(init.code).toBe(0);
        const initPayload = parseJson(init.stdout) as { project?: { id?: string }; configPath?: string };
        expect(initPayload.project?.id).toBe(selectedProject);
        expect(initPayload.configPath).toBe(join(targetRepo, ".serai", "config.json"));
        const bindingBefore = readFileSync(join(targetRepo, ".serai", "config.json"), "utf8");

        const connect = await runHub(
          ["connect", "--homeDir", home, "--projectRoot", targetRepo, "--surfaces", "codex", "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(connect.code).toBe(0);
        const connectPayload = parseJson(connect.stdout) as { projectId?: string; applied?: { repoBinding?: { action?: string } } };
        expect(connectPayload.projectId).toBe(selectedProject);
        expect(connectPayload.applied?.repoBinding?.action).toBe("skip-unchanged");
        expect(readFileSync(join(targetRepo, ".serai", "config.json"), "utf8")).toBe(bindingBefore);
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(seedRepo, { recursive: true, force: true });
        rmSync(targetRepo, { recursive: true, force: true });
      }
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);

    it("doctor treats a durable token in an unrelated unbound repo as disconnected", async () => {
      const home = mkdtempSync(join(tmpdir(), "serai-pkg1-unrelated-doctor-home-"));
      const connectedRepo = mkdtempSync(join(tmpdir(), "serai-pkg1-unrelated-doctor-bound-"));
      const unboundRepo = mkdtempSync(join(tmpdir(), "serai-pkg1-unrelated-doctor-unbound-"));
      const storePath = join(home, "hub-store.jsonl");
      mkdirSync(join(connectedRepo, ".git"), { recursive: true });
      mkdirSync(join(unboundRepo, ".git"), { recursive: true });
      try {
        const connect = await runHub(
          ["connect", "--homeDir", home, "--projectRoot", connectedRepo, "--surfaces", "codex", "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(connect.code).toBe(0);
        const oldScope = parseJson(connect.stdout) as { workspaceId?: string; projectId?: string };

        const doctor = await runHub(
          ["doctor", "--homeDir", home, "--projectRoot", unboundRepo, "--surfaces", "codex", "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(doctor.code).toBe(0);
        const payload = parseJson(doctor.stdout) as {
          connected?: boolean;
          activation?: { connected?: boolean; hint?: string };
          surfaces?: { checks?: { name?: string }[] }[];
        };
        expect(payload.connected).toBe(false);
        expect(payload.activation?.connected).toBe(false);
        expect(payload.activation?.hint).toMatch(/hub connect/);
        expect(payload.surfaces?.flatMap((surface) => surface.checks ?? []).some((check) => check.name === "hub-reachable")).toBe(false);
        expect(doctor.stdout).not.toContain(oldScope.workspaceId);
        expect(doctor.stdout).not.toContain(oldScope.projectId);
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(connectedRepo, { recursive: true, force: true });
        rmSync(unboundRepo, { recursive: true, force: true });
      }
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);

    it("update repairs global harness files without activating an unrelated unbound repo", async () => {
      const home = mkdtempSync(join(tmpdir(), "serai-pkg1-unrelated-update-home-"));
      const connectedRepo = mkdtempSync(join(tmpdir(), "serai-pkg1-unrelated-update-bound-"));
      const unboundRepo = mkdtempSync(join(tmpdir(), "serai-pkg1-unrelated-update-unbound-"));
      const storePath = join(home, "hub-store.jsonl");
      const unboundMemory = join(unboundRepo, "CLAUDE.md");
      const fakeLocalSecret = "sk_test_FAKE_DO_NOT_USE_UNBOUND_MEMORY_4dfe57c2";
      const unboundMemoryBefore = `# Local-only instructions\n\nAPI_KEY=${fakeLocalSecret}\n`;
      mkdirSync(join(connectedRepo, ".git"), { recursive: true });
      mkdirSync(join(unboundRepo, ".git"), { recursive: true });
      mkdirSync(join(home, ".claude"), { recursive: true });
      try {
        const connect = await runHub(
          ["connect", "--homeDir", home, "--projectRoot", connectedRepo, "--surfaces", "codex,claude-code", "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(connect.code).toBe(0);

        const globalHooks = join(home, ".codex", "hooks.json");
        const globalMemory = join(home, ".claude", "CLAUDE.md");
        expect(existsSync(globalHooks)).toBe(true);
        expect(existsSync(globalMemory)).toBe(true);
        rmSync(globalHooks, { force: true });

        writeFileSync(unboundMemory, unboundMemoryBefore, "utf8");
        const globalMemoryCanonical = readFileSync(globalMemory, "utf8");
        expect(globalMemoryCanonical).toContain("<!-- serai:start -->");
        const globalMemoryDrifted = globalMemoryCanonical.replace(
          "<!-- serai:start -->",
          "<!-- serai:start -->\nGLOBAL_MEMORY_DRIFT_FOR_UNBOUND_BACKUP_TEST"
        );
        writeFileSync(globalMemory, globalMemoryDrifted, "utf8");
        expect(readFileSync(unboundMemory, "utf8")).toBe(unboundMemoryBefore);
        expect(existsSync(join(unboundRepo, "AGENTS.md"))).toBe(false);

        const update = await runHub(
          [
            "update",
            "--homeDir", home,
            "--projectRoot", unboundRepo,
            "--surfaces", "codex,claude-code",
            "--include-local-modified",
            "--json"
          ],
          { SERAI_STORE_PATH: storePath }
        );
        expect(update.code).toBe(0);
        const updatePayload = parseJson(update.stdout) as { backupDir?: string };
        expect(updatePayload.backupDir).toBeDefined();
        const backupDir = updatePayload.backupDir!;
        const globalMemoryBackup = join(backupDir, "claude-code", "memory_claude-code_global");

        expect(existsSync(globalHooks)).toBe(true);
        expect(existsSync(globalMemoryBackup)).toBe(true);
        expect(readFileSync(globalMemoryBackup, "utf8")).toBe(globalMemoryDrifted);
        expect(readFileSync(globalMemory, "utf8")).toBe(globalMemoryCanonical);
        expect(existsSync(join(unboundRepo, ".serai", "config.json"))).toBe(false);
        expect(readFileSync(unboundMemory, "utf8")).toBe(unboundMemoryBefore);
        expect(existsSync(join(unboundRepo, "AGENTS.md"))).toBe(false);

        const backupFiles: string[] = [];
        const collectBackupFiles = (directory: string): void => {
          for (const entry of readdirSync(directory, { withFileTypes: true })) {
            const path = join(directory, entry.name);
            if (entry.isDirectory()) collectBackupFiles(path);
            else backupFiles.push(path);
          }
        };
        collectBackupFiles(join(home, ".serai", "backups", "harness"));
        expect(backupFiles.some((path) => path.endsWith("memory_claude-code_project") || path.endsWith("CLAUDE.md"))).toBe(false);
        expect(backupFiles.some((path) => readFileSync(path, "utf8").includes(fakeLocalSecret))).toBe(false);
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(connectedRepo, { recursive: true, force: true });
        rmSync(unboundRepo, { recursive: true, force: true });
      }
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);

    it("installed harness hooks run under the enrolled agent scope", async () => {
      const home = mkdtempSync(join(tmpdir(), "serai-pkg1-harness-home-"));
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-pkg1-harness-repo-"));
      const storePath = join(home, "hub-store.jsonl");
      mkdirSync(join(repoRoot, ".git"), { recursive: true });
      try {
        writeFileSync(join(repoRoot, "AGENTS.md"), "# Agents\n", "utf8");
        const connect = await runHub(
          ["connect", "--homeDir", home, "--projectRoot", repoRoot, "--surfaces", "codex", "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(connect.code).toBe(0);
        const parsed = parseJson(connect.stdout) as {
          projectId?: string;
          enrollment?: { workspaceId: string; agentId: string };
        };
        expect(parsed.enrollment).toBeDefined();

        const hook = await runHub(
          ["hook-start", "--surface", "codex", "--harness", "--homeDir", home, "--projectRoot", repoRoot],
          { SERAI_STORE_PATH: storePath }
        );
        expect(hook.code).toBe(0);

        const events = readFileSync(storePath, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { type?: string; record?: Record<string, unknown> });
        const hookEvents = events.filter((event) => event.type === "hook_event").map((event) => event.record);
        const lastHook = hookEvents.at(-1);
        expect(lastHook?.workspaceId).toBe(parsed.enrollment?.workspaceId);
        expect(lastHook?.projectId).toBe(parsed.projectId);
        expect(lastHook?.actorId).toBe(parsed.enrollment?.agentId);
      } finally {
        cleanup(home, repoRoot);
      }
    });
});
});
