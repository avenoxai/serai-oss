import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { agentConfigPath } from "../src/agent-config.js";

import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
  const stagingHomes: string[] = [];
  afterEach(() => {
    for (const home of stagingHomes.splice(0)) rmSync(home, { recursive: true, force: true });
  });

  it("hub disconnect --purge removes a fresh staging-only credential and reports removal", async () => {
    const home = mkdtempSync(join(tmpdir(), "serai-staging-purge-"));
    stagingHomes.push(home);
    const repoRoot = join(home, "repo");
    mkdirSync(join(repoRoot, ".git"), { recursive: true });
    mkdirSync(join(home, ".serai"));
    const staging = join(home, ".serai", "agent.json.00000000-0000-0000-0000-000000000001.tmp");
    writeFileSync(staging, "FAKE_STAGING_CREDENTIAL");
    const purge = await runHub(
      ["disconnect", "--homeDir", home, "--projectRoot", repoRoot, "--purge", "--json"],
      { HOME: home, SERAI_STORE_PATH: join(home, "hub-store.jsonl"), SERAI_AGENT_TOKEN: "" }
    );
    expect(purge.code).toBe(0);
    expect(parseJson(purge.stdout)).toMatchObject({ purge: true, agentConfigRemoved: true });
    expect(existsSync(staging)).toBe(false);
  });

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

    it("hub init --global is management state, not ambient project authority", async () => {
      const home = mkdtempSync(join(tmpdir(), "serai-pkg1-global-home-"));
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-pkg1-global-repo-"));
      const storePath = join(home, "hub-store.jsonl");
      try {
        const gitInit = (await import("node:child_process")).spawnSync("git", ["init", "-q"], { cwd: repoRoot });
        expect(gitInit.status).toBe(0);
        (await import("node:child_process")).spawnSync(
          "git",
          ["remote", "add", "origin", "https://example.com/avenox/serai-global-test.git"],
          { cwd: repoRoot }
        );

        const result = await runHub(
          ["init", "--global", "--homeDir", home, "--projectRoot", repoRoot, "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(result.code).toBe(0);
        const parsed = parseJson(result.stdout) as {
          scope: string;
          configPath: string;
          project: { id: string };
        };
        expect(parsed.scope).toBe("global");
        expect(parsed.configPath).toBe(join(home, ".serai", "config.json"));
        expect(existsSync(join(repoRoot, ".serai", "config.json"))).toBe(false);

        const frame = await runHub(
          ["context-frame", "--homeDir", home, "--projectRoot", repoRoot, "--task", "global binding smoke", "--json"],
          { SERAI_STORE_PATH: storePath, SERAI_RUNTIME_MODE: "production" }
        );
        expect(frame.code).not.toBe(0);
        expect(frame.stdout + frame.stderr).toMatch(/repo_unbound/);
        expect(frame.stdout + frame.stderr).not.toContain(parsed.project.id);
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("hub disconnect removes the repo binding but preserves identity until --purge", async () => {
      const { home, repoRoot, storePath, connect } = await freshConnect();
      try {
        expect(connect.code).toBe(0);
        const connected = parseJson(connect.stdout);
        if (!connected || typeof connected !== "object" || !("projectId" in connected) || typeof connected.projectId !== "string") {
          throw new Error("connect payload did not include projectId");
        }
        const oldProjectId = connected.projectId;
        const nestedProjectRoot = join(repoRoot, "apps", "cli");
        const repoBindingPath = join(repoRoot, ".serai", "config.json");
        const globalBindingPath = join(home, ".serai", "config.json");
        const globalMemoryPath = join(home, ".claude", "CLAUDE.md");
        const seraiDirectory = join(repoRoot, ".serai");
        const retainedSeraiEntries = readdirSync(seraiDirectory).filter((name) => name !== "config.json").sort();
        const agentJsonPath = reportedAgentConfigPath(connect);
        mkdirSync(nestedProjectRoot, { recursive: true });
        writeFileSync(globalBindingPath, readFileSync(repoBindingPath, "utf8"));

        expect(oldProjectId.length).toBeGreaterThan(0);
        expect(existsSync(repoBindingPath)).toBe(true);
        expect(existsSync(globalBindingPath)).toBe(true);
        expect(existsSync(agentJsonPath)).toBe(true);
        expect(readFileSync(join(repoRoot, "CLAUDE.md"), "utf8")).toContain(SENTINEL);
        expect(readFileSync(globalMemoryPath, "utf8")).toContain(SENTINEL);

        // Global disconnect removes only home management state and global memory.
        // A nested projectRoot must not make it unbind or strip the current repo.
        const globalDisconnect = await runHub(
          ["disconnect", "--global", "--homeDir", home, "--projectRoot", nestedProjectRoot, "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(globalDisconnect.code).toBe(0);
        expect(parseJson(globalDisconnect.stdout)).toMatchObject({ global: true, purge: false, repoBindingRemoved: true });
        expect(existsSync(globalBindingPath)).toBe(false);
        expect(existsSync(repoBindingPath)).toBe(true);
        expect(readFileSync(join(repoRoot, "CLAUDE.md"), "utf8")).toContain(SENTINEL);
        expect(existsSync(globalMemoryPath) ? readFileSync(globalMemoryPath, "utf8") : "").not.toContain(SENTINEL);
        expect(existsSync(agentJsonPath)).toBe(true);

        // Soft disconnect resolves the nearest repository root before removing
        // ambient project authority and repo-local sentinel wiring.
        const soft = await runHub(
          ["disconnect", "--homeDir", home, "--projectRoot", nestedProjectRoot, "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(soft.code).toBe(0);
        expect(parseJson(soft.stdout)).toMatchObject({ global: false, purge: false, repoBindingRemoved: true });
        expect(existsSync(join(repoRoot, "CLAUDE.md"))).toBe(false);
        expect(existsSync(repoBindingPath)).toBe(false);
        expect(existsSync(seraiDirectory)).toBe(true);
        expect(readdirSync(seraiDirectory).filter((name) => name !== "config.json").sort()).toEqual(retainedSeraiEntries);
        expect(existsSync(agentJsonPath)).toBe(true);

        const frame = await runHub(
          ["context-frame", "--homeDir", home, "--projectRoot", nestedProjectRoot, "--task", "post-disconnect scope", "--json"],
          { SERAI_STORE_PATH: storePath, SERAI_RUNTIME_MODE: "production" }
        );
        const frameOutput = frame.stdout + frame.stderr;
        expect(frame.code).not.toBe(0);
        expect(frameOutput).toMatch(/repo_unbound/);
        expect(frameOutput).not.toContain(oldProjectId);

        // Missing repo bindings are an idempotent skip and do not consume identity.
        const softAgain = await runHub(
          ["disconnect", "--homeDir", home, "--projectRoot", nestedProjectRoot, "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(softAgain.code).toBe(0);
        expect(parseJson(softAgain.stdout)).toMatchObject({ global: false, purge: false, repoBindingRemoved: false });
        expect(existsSync(agentJsonPath)).toBe(true);

        // Purge from the now-unbound repo still revokes the durable enrollment and
        // removes every on-disk identity without treating the missing binding as an error.
        const purge = await runHub(
          ["disconnect", "--homeDir", home, "--projectRoot", nestedProjectRoot, "--purge", "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(purge.code).toBe(0);
        const parsedPurge = parseJson(purge.stdout);
        expect(parsedPurge).toMatchObject({
          global: false,
          purge: true,
          agentConfigRemoved: true,
          repoBindingRemoved: false,
          revokedEnrollment: { status: "revoked" }
        });
        if (!parsedPurge || typeof parsedPurge !== "object" || !("revokedEnrollment" in parsedPurge)) {
          throw new Error("purge payload did not include revokedEnrollment");
        }
        const revokedEnrollment = parsedPurge.revokedEnrollment;
        if (!revokedEnrollment || typeof revokedEnrollment !== "object") {
          throw new Error("purge payload included an invalid revokedEnrollment");
        }
        expect("error" in revokedEnrollment ? revokedEnrollment.error : undefined).toBeUndefined();
        expect(existsSync(agentJsonPath)).toBe(false);
        // Every per-surface token file is removed, not just the primary.
        const remaining = readdirSync(join(home, ".serai")).filter((name) => /^agent.*\.json$/.test(name));
        expect(remaining).toEqual([]);
      } finally {
        cleanup(home, repoRoot);
      }
    });

    it("hub disconnect --purge revokes an env-only agent token", async () => {
      const { home, repoRoot, storePath, connect } = await freshConnect();
      try {
        expect(connect.code).toBe(0);
        const persisted = JSON.parse(readFileSync(reportedAgentConfigPath(connect), "utf8")) as {
          token: string;
          enrollmentId: string;
        };
        // Remove ALL per-surface token files so this is genuinely env-only on disk.
        for (const name of readdirSync(join(home, ".serai"))) {
          if (/^agent.*\.json$/.test(name)) rmSync(join(home, ".serai", name), { force: true });
        }

        const purge = await runHub(
          ["disconnect", "--homeDir", home, "--projectRoot", repoRoot, "--purge", "--json"],
          { SERAI_STORE_PATH: storePath, SERAI_AGENT_TOKEN: persisted.token }
        );
        expect(purge.code).toBe(0);
        const parsed = parseJson(purge.stdout) as {
          agentConfigRemoved: boolean;
          purge: boolean;
          revokedEnrollment?: { source?: string; enrollmentId?: string; status?: string; error?: string };
          revokedEnrollments?: { source?: string; enrollmentId?: string; status?: string; error?: string }[];
        };
        expect(parsed.purge).toBe(true);
        expect(parsed.agentConfigRemoved).toBe(false);
        expect(parsed.revokedEnrollment).toMatchObject({
          source: "env",
          enrollmentId: persisted.enrollmentId,
          status: "revoked"
        });
        expect(parsed.revokedEnrollment?.error).toBeUndefined();
        expect(parsed.revokedEnrollments).toEqual([
          expect.objectContaining({ source: "env", enrollmentId: persisted.enrollmentId, status: "revoked" })
        ]);

        const events = readFileSync(storePath, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { type?: string; enrollmentId?: string });
        expect(events.some((event) => event.type === "agent_revoke" && event.enrollmentId === persisted.enrollmentId)).toBe(true);
      } finally {
        cleanup(home, repoRoot);
      }
    });
});
});
