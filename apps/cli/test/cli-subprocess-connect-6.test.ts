import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createEmptyDataset, JsonlHubStore } from "@serai/core";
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

    it("status auto-scopes to the resolved agent workspace while keeping the actor project-neutral", async () => {
      const { home, repoRoot, storePath, connect } = await freshConnect();
      try {
        expect(connect.code).toBe(0);
        const connectPayload = parseJson(connect.stdout) as { enrollment?: { agentId: string } };
        const status = await runHub(
          ["status", "--homeDir", home, "--projectRoot", repoRoot, "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(status.code).toBe(0);
        const parsed = parseJson(status.stdout) as {
          workspace?: { id: string };
          projects: { id: string }[];
          agents: { id: string; projectId?: string }[];
        };
        expect(parsed.workspace?.id).toMatch(/^ws_agent_/);
        expect(parsed.workspace?.id).not.toBe("ws_demo");
        const resolvedAgent = parsed.agents.find((agent) => agent.id === connectPayload.enrollment?.agentId);
        expect(resolvedAgent).toBeTruthy();
        expect(resolvedAgent?.projectId).toBeUndefined();
        const binding = JSON.parse(readFileSync(join(repoRoot, ".serai", "config.json"), "utf8")) as { project: string };
        expect(parsed.projects.some((project) => project.id === binding.project)).toBe(true);
      } finally {
        cleanup(home, repoRoot);
      }
    });

    it("uses the live repo project as authority instead of enrollment history", async () => {
      const { home, repoRoot, storePath, connect } = await freshConnect();
      try {
        expect(connect.code).toBe(0);
        const connectPayload = parseJson(connect.stdout) as {
          workspaceId?: string;
          projectId?: string;
        };
        expect(connectPayload.workspaceId).toBeTruthy();
        expect(connectPayload.projectId).toBeTruthy();
        const conflictingProject = `${connectPayload.projectId}_other`;
        const store = new JsonlHubStore(createEmptyDataset(), storePath);
        const ownerId = store.snapshot().workspaces.find((item) => item.id === connectPayload.workspaceId)?.ownerId ?? "owner_test";
        store.appendProject({
          id: conflictingProject,
          workspaceId: connectPayload.workspaceId ?? "",
          ownerId,
          slug: conflictingProject,
          name: "Second live repo project",
          createdAt: new Date().toISOString()
        });
        writeFileSync(
          join(repoRoot, ".serai", "config.json"),
          `${JSON.stringify({ workspace: connectPayload.workspaceId, project: conflictingProject, schemaVersion: 1 })}\n`
        );

        const frame = await runHub(
          ["context-frame", "--homeDir", home, "--projectRoot", repoRoot, "--task", "repo project authority", "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(frame.code).toBe(0);
        const framePayload = parseJson(frame.stdout) as { scope?: { projectId?: string } };
        expect(framePayload.scope?.projectId).toBe(conflictingProject);

        const globalStatus = await runHub(
          ["status", "--homeDir", home, "--projectRoot", repoRoot, "--global", "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(globalStatus.code).toBe(0);
      } finally {
        cleanup(home, repoRoot);
      }
    });

    it("fails closed when a repo binding points at a workspace that no longer exists", async () => {
      const { home, repoRoot, storePath, connect } = await freshConnect();
      try {
        expect(connect.code).toBe(0);
        writeFileSync(
          join(repoRoot, ".serai", "config.json"),
          `${JSON.stringify({
            workspace: "ws_missing_cross_project_guard",
            project: "proj_missing_cross_project_guard",
            schemaVersion: 1
          })}\n`
        );

        const status = await runHub(
          ["status", "--homeDir", home, "--projectRoot", repoRoot, "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(status.code).not.toBe(0);
        const parsed = parseJson(status.stdout) as { error?: { code?: string; hint?: string; retryable?: boolean } };
        expect(parsed.error).toMatchObject({
          code: "stale_binding",
          hint: expect.stringMatching(/hub connect/i),
          retryable: false
        });
      } finally {
        cleanup(home, repoRoot);
      }
    });

    it("fails closed when a repo binding project no longer exists in the token workspace", async () => {
      const { home, repoRoot, storePath, connect } = await freshConnect();
      try {
        expect(connect.code).toBe(0);
        const connectPayload = parseJson(connect.stdout) as { enrollment?: { workspaceId?: string } };
        writeFileSync(
          join(repoRoot, ".serai", "config.json"),
          `${JSON.stringify({
            workspace: connectPayload.enrollment?.workspaceId,
            project: "proj_missing_cross_project_guard",
            schemaVersion: 1
          })}\n`
        );

        const status = await runHub(
          ["status", "--homeDir", home, "--projectRoot", repoRoot, "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(status.code).not.toBe(0);
        const parsed = parseJson(status.stdout) as { error?: { code?: string; hint?: string; retryable?: boolean } };
        expect(parsed.error).toMatchObject({
          code: "stale_binding",
          hint: expect.stringMatching(/hub connect/i),
          retryable: false
        });
      } finally {
        cleanup(home, repoRoot);
      }
    });

    it("rejects an explicit workspace conflict but allows sat_ workspace-global scope", async () => {
      const { home, repoRoot, storePath, connect } = await freshConnect();
      try {
        expect(connect.code).toBe(0);
        const connectPayload = parseJson(connect.stdout) as { enrollment?: { workspaceId?: string } };
        const status = await runHub(
          ["status", "--homeDir", home, "--projectRoot", repoRoot, "--workspace", "ws_demo", "--json"],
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

        const globalStatus = await runHub(
          ["status", "--homeDir", home, "--projectRoot", repoRoot, "--global", "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(globalStatus.code).toBe(0);
        const globalPayload = parseJson(globalStatus.stdout) as { workspace?: { id?: string } };
        expect(globalPayload.workspace?.id).toBe(connectPayload.enrollment?.workspaceId);
      } finally {
        cleanup(home, repoRoot);
      }
    });
});
});
