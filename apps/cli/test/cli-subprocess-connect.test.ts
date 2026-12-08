import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createEmptyDataset, JsonlHubStore } from "@serai/core";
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

    it("connect writes a private agent config and reports a local claim code without a hosted URL", async () => {
      const { home, repoRoot, storePath, connect } = await freshConnect();
      try {
        expect(connect.code).toBe(0);
        const parsed = parseJson(connect.stdout) as {
          enrollment?: {
            status: string;
            agentId: string;
            tokenPreview: string;
            claimUrl?: string;
            backend?: string;
            storePath?: string;
            claimCode?: string;
            agentConfigPath: string;
          };
        };
        expect(parsed.enrollment?.status).toBe("enrolled");
        expect(parsed.enrollment?.agentId).toMatch(/^agent_/);
        expect(parsed.enrollment?.tokenPreview).toMatch(/^\u2026/);
        expect(parsed.enrollment?.claimUrl).toBeUndefined();
        expect(parsed.enrollment?.backend).toBe("jsonl");
        expect(parsed.enrollment?.storePath).toBe(storePath);
        expect(parsed.enrollment?.claimCode).toMatch(/^SERAI-/);

        const agentJsonPath = reportedAgentConfigPath(connect);
        expect(agentJsonPath).toMatch(/agent\.[a-z0-9-]+\.json$/);
        expect(existsSync(agentJsonPath)).toBe(true);
        const mode = statSync(agentJsonPath).mode & 0o777;
        expect(mode).toBe(0o600);

        const persisted = JSON.parse(readFileSync(agentJsonPath, "utf8")) as Record<string, unknown>;
        expect(typeof persisted.token).toBe("string");
        expect((persisted.token as string).startsWith("sat_")).toBe(true);
        // The plaintext claim code must NEVER be persisted — only its preview.
        expect(persisted).not.toHaveProperty("claimCode");
        expect(persisted.claimCodePreview).toBeTruthy();
      } finally {
        cleanup(home, repoRoot);
      }
    });

    // Dogfood F4: the shared identity records every surface this connect wired, so
    // the control plane can stop labeling a multi-surface machine by its primary.
    it("connect stamps the full wired-surfaces list into the identity metadata", async () => {
      const { home, repoRoot, storePath, connect } = await freshConnect();
      try {
        expect(connect.code).toBe(0);
        const parsed = parseJson(connect.stdout) as { enrollment?: { agentId?: string }; surfaces?: string[] };
        expect(parsed.surfaces?.length).toBeGreaterThan(0);
        const store = new JsonlHubStore(createEmptyDataset(), storePath);
        const actor = store.snapshot().actors.find((item) => item.id === parsed.enrollment?.agentId);
        expect(actor).toBeDefined();
        expect(actor?.metadata?.surfaces).toEqual(parsed.surfaces);
        // F5: the persisted machine label is never an IP-shaped hostname.
        expect(String(actor?.metadata?.machineLabel ?? "")).not.toMatch(/^\d{1,3}(\.\d{1,3}){3}$/);
      } finally {
        cleanup(home, repoRoot);
      }
    });

    // Dogfood F6: a fresh identity must warn that already-running sessions keep the
    // old token until the client restarts.
    it("connect (human output) warns that running sessions keep the old token on a fresh enrollment", async () => {
      const home = mkdtempSync(join(tmpdir(), "serai-pkg1-restart-home-"));
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-pkg1-restart-repo-"));
      const storePath = join(home, "hub-store.jsonl");
      mkdirSync(join(repoRoot, ".git"), { recursive: true });
      mkdirSync(join(home, ".codex"), { recursive: true });
      try {
        const connect = await runHub(
          ["connect", "--homeDir", home, "--projectRoot", repoRoot, "--surfaces", "codex"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(connect.code).toBe(0);
        expect(connect.stdout).toContain("Restart required");
        expect(connect.stdout).toContain("OLD token until restarted");
      } finally {
        cleanup(home, repoRoot);
      }
    });

    it("connect registers detected context sources under the fresh enrollment scope", async () => {
      const home = mkdtempSync(join(tmpdir(), "serai-pkg1-scope-home-"));
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-pkg1-scope-repo-"));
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
          applied?: {
            contextSources?: {
              source?: { workspaceId: string; projectId?: string };
              receipt?: { workspaceId: string; projectId?: string; actorId: string };
            }[];
            verification?: { actorId: string; actorFound: boolean; contextSources: number }[];
          };
        };
        expect(parsed.enrollment?.workspaceId).toMatch(/^ws_agent_/);
        expect(parsed.projectId).toMatch(/^proj_/);
        const registered = parsed.applied?.contextSources?.filter((item) => item.source) ?? [];
        expect(registered.length).toBeGreaterThan(0);
        expect(registered.every((item) => item.source?.workspaceId === parsed.enrollment?.workspaceId)).toBe(true);
        expect(registered.every((item) => item.source?.projectId === parsed.projectId)).toBe(true);
        expect(registered.every((item) => item.receipt?.workspaceId === parsed.enrollment?.workspaceId)).toBe(true);
        expect(registered.every((item) => item.receipt?.projectId === parsed.projectId)).toBe(true);
        expect(registered.every((item) => item.receipt?.actorId === parsed.enrollment?.agentId)).toBe(true);
        expect(parsed.applied?.verification?.every((item) => item.actorId === parsed.enrollment?.agentId && item.actorFound)).toBe(true);
      } finally {
        cleanup(home, repoRoot);
      }
    });

    it("connect scopes managed context source ids to the enrollment boundary", async () => {
      const firstHome = mkdtempSync(join(tmpdir(), "serai-pkg1-source-id-home-a-"));
      const secondHome = mkdtempSync(join(tmpdir(), "serai-pkg1-source-id-home-b-"));
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-pkg1-source-id-repo-"));
      const storePath = join(firstHome, "hub-store.jsonl");
      mkdirSync(join(repoRoot, ".git"), { recursive: true });
      try {
        writeFileSync(join(repoRoot, "AGENTS.md"), "# Agents\n", "utf8");
        const first = await runHub(
          ["connect", "--homeDir", firstHome, "--projectRoot", repoRoot, "--surfaces", "codex", "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        rmSync(join(repoRoot, ".serai", "config.json"), { force: true });
        const second = await runHub(
          ["connect", "--homeDir", secondHome, "--projectRoot", repoRoot, "--surfaces", "codex", "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(first.code).toBe(0);
        expect(second.code).toBe(0);

        type ConnectPayload = {
          workspaceId?: string;
          projectId?: string;
          enrollment?: { workspaceId: string };
          applied?: {
            contextSources?: {
              source?: { id: string; workspaceId: string; projectId?: string; rootUri: string; alias: string };
            }[];
          };
        };
        const firstParsed = parseJson(first.stdout) as ConnectPayload;
        const secondParsed = parseJson(second.stdout) as ConnectPayload;
        const firstSource = firstParsed.applied?.contextSources?.find((item) => item.source?.alias === "project-agents")?.source;
        const secondSource = secondParsed.applied?.contextSources?.find((item) => item.source?.alias === "project-agents")?.source;

        expect(firstSource).toBeDefined();
        expect(secondSource).toBeDefined();
        expect(firstSource?.workspaceId).toBe(firstParsed.workspaceId);
        expect(firstSource?.projectId).toBe(firstParsed.projectId);
        expect(secondSource?.workspaceId).toBe(secondParsed.workspaceId);
        expect(secondSource?.projectId).toBe(secondParsed.projectId);
        expect(firstSource?.workspaceId).not.toBe(secondSource?.workspaceId);
        expect(firstSource?.projectId).toBe(secondSource?.projectId);
        expect(firstSource?.rootUri).toBe(secondSource?.rootUri);
        expect(firstSource?.alias).toBe(secondSource?.alias);
        expect(firstSource?.id).not.toBe(secondSource?.id);
      } finally {
        rmSync(firstHome, { recursive: true, force: true });
        rmSync(secondHome, { recursive: true, force: true });
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("reuses one durable actor across repos while each repo keeps its own project", async () => {
      const home = mkdtempSync(join(tmpdir(), "serai-pkg1-multi-repo-home-"));
      const repoA = mkdtempSync(join(tmpdir(), "serai-pkg1-multi-repo-a-"));
      const repoB = mkdtempSync(join(tmpdir(), "serai-pkg1-multi-repo-b-"));
      const storePath = join(home, "hub-store.jsonl");
      mkdirSync(join(repoA, ".git"), { recursive: true });
      mkdirSync(join(repoB, ".git"), { recursive: true });
      try {
        const first = await runHub(
          ["connect", "--homeDir", home, "--projectRoot", repoA, "--surfaces", "codex", "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        const second = await runHub(
          ["connect", "--homeDir", home, "--projectRoot", repoB, "--surfaces", "codex", "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(first.code).toBe(0);
        expect(second.code).toBe(0);

        type ConnectPayload = {
          projectId?: string;
          enrollment?: { workspaceId?: string; agentId?: string };
        };
        const firstPayload = parseJson(first.stdout) as ConnectPayload;
        const secondPayload = parseJson(second.stdout) as ConnectPayload;
        expect(firstPayload.enrollment?.agentId).toBeTruthy();
        expect(secondPayload.enrollment?.agentId).toBe(firstPayload.enrollment?.agentId);
        expect(secondPayload.enrollment?.workspaceId).toBe(firstPayload.enrollment?.workspaceId);
        expect(firstPayload.projectId).toMatch(/^proj_/);
        expect(secondPayload.projectId).toMatch(/^proj_/);
        expect(secondPayload.projectId).not.toBe(firstPayload.projectId);

        const store = new JsonlHubStore(createEmptyDataset(), storePath);
        const matchingActors = store.snapshot().actors.filter((actor) =>
          actor.workspaceId === firstPayload.enrollment?.workspaceId &&
          actor.id === firstPayload.enrollment?.agentId
        );
        expect(matchingActors).toHaveLength(1);

        const frameA = await runHub(
          ["context-frame", "--homeDir", home, "--projectRoot", repoA, "--task", "repo A isolation", "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        const frameB = await runHub(
          ["context-frame", "--homeDir", home, "--projectRoot", repoB, "--task", "repo B isolation", "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(frameA.code).toBe(0);
        expect(frameB.code).toBe(0);
        const frameAPayload = parseJson(frameA.stdout) as { scope?: { projectId?: string } };
        const frameBPayload = parseJson(frameB.stdout) as { scope?: { projectId?: string } };
        expect(frameAPayload.scope?.projectId).toBe(firstPayload.projectId);
        expect(frameBPayload.scope?.projectId).toBe(secondPayload.projectId);
        expect(frameA.stdout).not.toContain(secondPayload.projectId);
        expect(frameB.stdout).not.toContain(firstPayload.projectId);
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(repoA, { recursive: true, force: true });
        rmSync(repoB, { recursive: true, force: true });
      }
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);
});
});
