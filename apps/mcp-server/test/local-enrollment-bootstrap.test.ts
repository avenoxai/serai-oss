import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createEmptyDataset, JsonlHubStore, SqliteHubStore, createDemoDataset, hashSecret, InMemoryHubStore } from "@serai/core";
import { ensureMcpHubTokenFromAgentConfig, validateLocalMcpEnrollmentIdentity } from "../src/agent-token-bootstrap.js";
import { authenticateMcpRequest } from "../src/auth.js";

describe("credential-free MCP enrollment identity", () => {
  let homeDir: string;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-08T00:00:00Z"));
    homeDir = mkdtempSync(join(tmpdir(), "serai-local-identity-"));
    mkdirSync(join(homeDir, ".serai"));
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(homeDir, { recursive: true, force: true });
  });
  async function enroll() {
    const store = new InMemoryHubStore(createDemoDataset());
    const token = "sk-FAKE_TEST_TOKEN_local_enrollment";
    const result = await store.enrollAgent({
      surface: "codex", label: "Local agent", displayName: "Local agent",
      tokenHash: hashSecret(token), tokenPreview: "test",
      claimCodeHash: hashSecret("test-claim"), claimCodePreview: "test"
    });
    writeFileSync(join(homeDir, ".serai", "agent.json"), JSON.stringify({
      token, agentId: result.agentId, enrollmentId: result.enrollment.id, surface: "codex"
    }));
    return { store, result };
  }
  it("resolves a saved token to an actor without selecting the repository scope or minting JWTs", async () => {
    const { store, result } = await enroll();
    const env: NodeJS.ProcessEnv = { SERAI_MCP_SURFACE: "codex" };
    const bootstrap = await ensureMcpHubTokenFromAgentConfig({ store, homeDir, env });
    expect(bootstrap).toMatchObject({ status: "auth-not-required", actorId: result.agentId });
    expect(env.SERAI_HUB_TOKEN).toBeUndefined();
    await validateLocalMcpEnrollmentIdentity(store, env);
    expect(() => authenticateMcpRequest({}, [], env)).toThrow(/workspaceId is required/);
    expect(authenticateMcpRequest({ workspaceId: result.provisionalWorkspaceId, projectId: "repo-project" }, [], env))
      .toEqual({ workspaceId: result.provisionalWorkspaceId, projectId: "repo-project", actorId: result.agentId });
    expect(() => authenticateMcpRequest({ workspaceId: "foreign" }, [], env)).toThrow(/workspace mismatch/i);
    expect(() => authenticateMcpRequest({ workspaceId: result.provisionalWorkspaceId, actorId: "foreign" }, [], env))
      .toThrow(/actor mismatch/i);
  });
  it("rejects a revoked cached token and clears the previous inferred identity", async () => {
    const { store, result } = await enroll();
    const env: NodeJS.ProcessEnv = {};
    await ensureMcpHubTokenFromAgentConfig({ store, homeDir, env });
    await store.revokeAgentEnrollment({ enrollmentId: result.enrollment.id, tokenHash: hashSecret("sk-FAKE_TEST_TOKEN_local_enrollment") });
    expect(await ensureMcpHubTokenFromAgentConfig({ store, homeDir, env })).toMatchObject({ status: "unavailable" });
    expect(() => authenticateMcpRequest({ workspaceId: result.provisionalWorkspaceId }, [], env)).toThrow(/enrollment is unavailable/);
  });
  it("clears inferred identity when its owning user loses the current workspace role", async () => {
    const { store, result } = await enroll();
    const env: NodeJS.ProcessEnv = {};
    await ensureMcpHubTokenFromAgentConfig({ store, homeDir, env });
    const workspace = store.snapshot().workspaces.find(item => item.id === result.provisionalWorkspaceId)!;
    store.appendWorkspace({ ...workspace, ownerId: "replacement-owner" });
    await expect(validateLocalMcpEnrollmentIdentity(store, env)).rejects.toThrow(/no longer active/);
    expect(() => authenticateMcpRequest({ workspaceId: result.provisionalWorkspaceId, actorId: result.agentId }, [], env))
      .toThrow(/enrollment is unavailable/);
  });
  it("preserves explicit local/demo identity when no enrollment file exists", async () => {
    const env: NodeJS.ProcessEnv = {};
    const store = new InMemoryHubStore(createDemoDataset());
    expect(await ensureMcpHubTokenFromAgentConfig({ store, homeDir, env })).toMatchObject({ status: "auth-not-required" });
    expect(authenticateMcpRequest({ workspaceId: "ws_demo", actorId: "agent_codex" }, [], env).actorId).toBe("agent_codex");
  });
});


describe.each(["jsonl", "sqlite"] as const)("long-lived local MCP identity (%s)", mode => {
  it("rejects a claimed enrollment revoked by an independent writer, warm and cold", async () => {
    const root = mkdtempSync(join(tmpdir(), "serai-mcp-revoke-"));
    const home = join(root, "home");
    const repo = join(root, "repo");
    for (const dir of [join(home, ".serai"), join(repo, ".git"), join(repo, ".serai")]) mkdirSync(dir, { recursive: true });
    const storePath = join(root, `events.${mode}`);
    const open = () => mode === "jsonl"
      ? new JsonlHubStore(createEmptyDataset(), storePath)
      : new SqliteHubStore(createEmptyDataset(), storePath);
    const writer = open();
    const clients: Client[] = [];
    const token = "sk-FAKE_TEST_TOKEN_warm_revocation";
    const claimHash = hashSecret("local-claim");
    async function client() {
      const connection = new Client({ name: "local-revocation-regression", version: "1" });
      clients.push(connection);
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href, fileURLToPath(new URL("../src/index.ts", import.meta.url))],
        cwd: repo,
        env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home,
          ...(process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot, SystemDrive: process.env.SystemDrive ?? "C:" } : {}),
          SERAI_STORE_PATH: storePath, SERAI_STORE_MODE: mode, SERAI_MCP_SURFACE: "codex", NO_COLOR: "1" },
        stderr: "pipe"
      });
      await connection.connect(transport);
      return connection;
    }
    const call = (connection: Client) => connection.callTool({
      name: "hub_session_start", arguments: { surface: "codex", task: "Check durable identity" }
    });
    try {
      const enrolled = await writer.enrollAgent({
        surface: "codex", label: "Local", displayName: "Local", tokenHash: hashSecret(token), tokenPreview: "test",
        claimCodeHash: claimHash, claimCodePreview: "test"
      });
      const now = "2026-09-09T00:00:00Z";
      writer.appendWorkspace({ id: "ws_local_owner", ownerId: "local_owner", name: "Local", slug: "local", createdAt: now });
      writer.appendProject({ id: "proj_local_default", workspaceId: "ws_local_owner", ownerId: "local_owner", name: "Default", slug: "default", createdAt: now });
      writer.appendProject({ id: "proj_local_repo", workspaceId: "ws_local_owner", ownerId: "local_owner", name: "Repo", slug: "repo", createdAt: now });
      await writer.claimAgent({ claimCodeHash: claimHash, targetWorkspaceId: "ws_local_owner", callerId: "local_owner" });
      writeFileSync(join(home, ".serai", "agent.codex.json"), JSON.stringify({ token,
        agentId: enrolled.agentId, enrollmentId: enrolled.enrollment.id, surface: "codex" }));
      // The repo selects a different project from the actor's historical default.
      writeFileSync(join(repo, ".serai", "config.json"), JSON.stringify({ workspace: "ws_local_owner", project: "proj_local_repo" }));
      const warm = await client();
      const before = await call(warm);
      expect(before.isError).not.toBe(true);
      const text = (before.content as Array<{ type: string; text?: string }>).find(item => item.type === "text")?.text;
      const session = JSON.parse(text!);
      expect(session.identity.actor.id).toBe(enrolled.agentId);
      expect(session.frame.scope.projectId).toBe("proj_local_repo");
      const independent = open();
      try {
        await independent.revokeAgentEnrollment({ enrollmentId: enrolled.enrollment.id, callerId: "local_owner" });
        expect(await independent.resolveAgentEnrollment(hashSecret(token))).toBeNull();
        expect(independent.snapshot().actors.some(actor => actor.id === enrolled.agentId)).toBe(true);
      } finally {
        if (independent instanceof SqliteHubStore) independent.close();
      }
      expect((await call(warm)).isError).toBe(true);
      expect((await call(warm)).isError).toBe(true);
      const cold = await client();
      expect((await call(cold)).isError).toBe(true);
    } finally {
      for (const connection of clients) await connection.close();
      if (writer instanceof SqliteHubStore) writer.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
