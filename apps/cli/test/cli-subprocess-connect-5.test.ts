import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hashClaimCode } from "@serai/core";
import { agentConfigPath, type AgentConfig } from "../src/agent-config.js";

import { workspaceRoot, runHub, parseJson } from "./cli-subprocess-helpers.js";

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

    it("connect reissues pending claim codes without persisting env-only agent tokens", async () => {
      const { home, repoRoot, connect, storePath } = await freshConnect();
      try {
        expect(connect.code).toBe(0);
        const agentJsonPath = reportedAgentConfigPath(connect);
        const persisted = JSON.parse(readFileSync(agentJsonPath, "utf8")) as { token: string };
        rmSync(agentJsonPath, { force: true });

        const reissue = await runHub(
          ["connect", "--homeDir", home, "--projectRoot", repoRoot, "--json"],
          { SERAI_STORE_PATH: storePath, SERAI_AGENT_TOKEN: persisted.token }
        );

        expect(reissue.code).toBe(0);
        const parsed = parseJson(reissue.stdout) as {
          enrollment?: { status: string; agentConfigPersisted: boolean; claimCode?: string };
        };
        expect(parsed.enrollment?.status).toBe("reissued");
        expect(parsed.enrollment?.agentConfigPersisted).toBe(false);
        expect(parsed.enrollment?.claimCode).toMatch(/^SERAI-/);
        expect(existsSync(agentJsonPath)).toBe(false);
      } finally {
        cleanup(home, repoRoot);
      }
    });

    it("connect reissue does not overwrite an existing disk token with a different env token", async () => {
      const { home, repoRoot, connect, storePath } = await freshConnect();
      const envHome = mkdtempSync(join(tmpdir(), "serai-pkg1-env-token-home-"));
      const envRepoRoot = mkdtempSync(join(tmpdir(), "serai-pkg1-env-token-repo-"));
      try {
        mkdirSync(join(envRepoRoot, ".git"), { recursive: true });
        expect(connect.code).toBe(0);
        writeFileSync(join(envRepoRoot, "AGENTS.md"), "# Agents\n", "utf8");
        const diskConfigPath = reportedAgentConfigPath(connect);
        const diskConfigBefore = JSON.parse(readFileSync(diskConfigPath, "utf8")) as { token: string; agentId: string };

        const envConnect = await runHub(
          ["connect", "--homeDir", envHome, "--projectRoot", envRepoRoot, "--surfaces", "codex", "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(envConnect.code).toBe(0);
        const envConfig = JSON.parse(readFileSync(reportedAgentConfigPath(envConnect), "utf8")) as { token: string; agentId: string };
        expect(envConfig.token).not.toBe(diskConfigBefore.token);

        const reissue = await runHub(
          ["connect", "--homeDir", home, "--projectRoot", repoRoot, "--json"],
          { SERAI_STORE_PATH: storePath, SERAI_AGENT_TOKEN: envConfig.token }
        );

        expect(reissue.code).toBe(0);
        const parsed = parseJson(reissue.stdout) as {
          enrollment?: { status: string; agentId: string; agentConfigPersisted: boolean };
        };
        expect(parsed.enrollment?.status).toBe("reissued");
        expect(parsed.enrollment?.agentId).toBe(diskConfigBefore.agentId);
        expect(parsed.enrollment?.agentConfigPersisted).toBe(true);
        const diskConfigAfter = JSON.parse(readFileSync(diskConfigPath, "utf8")) as { token: string; agentId: string };
        expect(diskConfigAfter.token).toBe(diskConfigBefore.token);
        expect(diskConfigAfter.agentId).toBe(diskConfigBefore.agentId);
      } finally {
        cleanup(home, repoRoot);
        cleanup(envHome, envRepoRoot);
      }
    });

    it("running connect twice does NOT mint a duplicate enrollment", async () => {
      const { home, repoRoot, connect, storePath } = await freshConnect();
      try {
        const firstPayload = parseJson(connect.stdout) as { enrollment?: { agentId: string; status: string } };
        const firstAgentId = firstPayload.enrollment?.agentId;
        expect(firstAgentId).toBeTruthy();

        const second = await runHub(
          ["connect", "--homeDir", home, "--projectRoot", repoRoot, "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(second.code).toBe(0);
        const secondPayload = parseJson(second.stdout) as { enrollment?: { agentId: string; status: string } };
        // Same identity; status flips to "reissued" (fresh claim code) or "reused" (already claimed).
        expect(secondPayload.enrollment?.agentId).toBe(firstAgentId);
        expect(["reissued", "reused"]).toContain(secondPayload.enrollment?.status ?? "");
      } finally {
        cleanup(home, repoRoot);
      }
    });

    it("claimed reconnect persists the shared token for newly added surfaces", async () => {
      const home = mkdtempSync(join(tmpdir(), "serai-pkg1-add-surface-home-"));
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-pkg1-add-surface-repo-"));
      const storePath = join(home, "hub-store.jsonl");
      mkdirSync(join(repoRoot, ".git"), { recursive: true });
      mkdirSync(join(home, ".codex"), { recursive: true });
      try {
        const first = await runHub(
          ["connect", "--homeDir", home, "--projectRoot", repoRoot, "--surfaces", "codex", "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(first.code).toBe(0);
        const firstPayload = parseJson(first.stdout) as {
          enrollment?: { agentId: string; claimCode: string };
        };
        writeFileSync(
          storePath,
          `${JSON.stringify({
            type: "agent_claim",
            claimCodeHash: hashClaimCode(firstPayload.enrollment!.claimCode),
            targetWorkspaceId: "ws_demo",
            callerId: "user_avenox",
            now: "2026-05-28T00:00:00.000Z"
          })}\n`,
          { flag: "a" }
        );

        const reconnect = await runHub(
          [
            "connect",
            "--homeDir", home,
            "--projectRoot", repoRoot,
            "--repoRoot", workspaceRoot,
            "--surfaces", "codex,hermes",
            "--json"
          ],
          { SERAI_STORE_PATH: storePath }
        );

        expect(reconnect.code).toBe(0);
        const reconnectPayload = parseJson(reconnect.stdout) as {
          enrollment?: { status: string; agentId: string; agentConfigPersisted: boolean };
        };
        expect(reconnectPayload.enrollment).toMatchObject({
          status: "reused",
          agentId: firstPayload.enrollment?.agentId,
          agentConfigPersisted: true
        });
        const codexConfig = JSON.parse(readFileSync(agentConfigPath(home, "codex"), "utf8")) as AgentConfig;
        const hermesConfig = JSON.parse(readFileSync(agentConfigPath(home, "hermes"), "utf8")) as AgentConfig;
        expect(hermesConfig).toMatchObject({
          token: codexConfig.token,
          agentId: codexConfig.agentId,
          enrollmentId: codexConfig.enrollmentId,
          surface: "hermes"
        });
      } finally {
        cleanup(home, repoRoot);
      }
    });

    it("connect --force rotates a claimed agent identity instead of reusing it", async () => {
      const { home, repoRoot, connect, storePath } = await freshConnect();
      try {
        expect(connect.code).toBe(0);
        const firstPayload = parseJson(connect.stdout) as {
          enrollment?: { agentId: string; enrollmentId: string; claimCode: string };
        };
        const firstConfigPath = reportedAgentConfigPath(connect);
        const firstConfig = JSON.parse(readFileSync(firstConfigPath, "utf8")) as { token: string; agentId: string };
        expect(firstPayload.enrollment?.agentId).toBe(firstConfig.agentId);
        writeFileSync(
          storePath,
          `${JSON.stringify({
            type: "agent_claim",
            claimCodeHash: hashClaimCode(firstPayload.enrollment!.claimCode),
            targetWorkspaceId: "ws_demo",
            callerId: "user_avenox",
            now: "2026-05-28T00:00:00.000Z"
          })}\n`,
          { flag: "a" }
        );

        const forced = await runHub(
          ["connect", "--homeDir", home, "--projectRoot", repoRoot, "--force", "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(forced.code).toBe(0);
        const forcedPayload = parseJson(forced.stdout) as {
          enrollment?: { status: string; agentId: string; enrollmentId: string; claimCode?: string };
        };
        expect(forcedPayload.enrollment?.status).toBe("enrolled");
        expect(forcedPayload.enrollment?.agentId).not.toBe(firstPayload.enrollment?.agentId);
        expect(forcedPayload.enrollment?.enrollmentId).not.toBe(firstPayload.enrollment?.enrollmentId);
        expect(forcedPayload.enrollment?.claimCode).toMatch(/^SERAI-/);
        const forcedConfig = JSON.parse(readFileSync(firstConfigPath, "utf8")) as { token: string; agentId: string };
        expect(forcedConfig.token).not.toBe(firstConfig.token);
        expect(forcedConfig.agentId).toBe(forcedPayload.enrollment?.agentId);

        const events = readFileSync(storePath, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { type?: string; enrollmentId?: string });
        expect(events.some((event) => event.type === "agent_revoke" && event.enrollmentId === firstPayload.enrollment?.enrollmentId)).toBe(true);
      } finally {
        cleanup(home, repoRoot);
      }
    });
});
});
