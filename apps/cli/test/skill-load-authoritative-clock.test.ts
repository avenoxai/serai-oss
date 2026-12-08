import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createDemoDataset, createEmptyDataset, createHubToken, createSkillCandidate, sha256, SqliteHubStore, serializeLocalMcpStdioAllowlist } from "@serai/core";
import { parseJson, runHub } from "./cli-subprocess-helpers.js";

const mcpFixture = fileURLToPath(new URL("../../../packages/core/test/fixtures/local-mcp-stdio-fixture.mjs", import.meta.url));

describe("authoritative CLI skill-load clock", () => {
  it.each(["skill-get", "skill-use"])("%s cannot backdate prior-use evidence in a non-demo claimed SQLite workspace", async (verb) => {
    const root = mkdtempSync(join(tmpdir(), "serai-skill-clock-"));
    const storePath = join(root, "store.sqlite");
    const signer = "fixture-skill-clock-signing-key";
    const sessionId = "fixture-clock-session";
    vi.stubEnv("SERAI_LOCAL_MCP_STDIO_ALLOWLIST", serializeLocalMcpStdioAllowlist([{ command: process.execPath, args: [mcpFixture] }]));
    const initial = new SqliteHubStore(createEmptyDataset(), storePath, { createIfMissing: true });
    let closed = false;
    try {
      // Identity templates are persisted through real store methods into an empty
      // SQLite store. The CLI always reopens it with an empty non-demo seed.
      const template = createDemoDataset();
      const workspace = template.workspaces.find((item) => item.id === "ws_demo")!;
      const project = template.projects.find((item) => item.id === "proj_serai")!;
      initial.appendWorkspace(workspace);
      initial.appendProject(project);
      initial.appendWorkspaceMember(template.members.find((item) => item.workspaceId === workspace.id && item.userId === workspace.ownerId)!);
      const claimHash = sha256("fixture-clock-claim");
      const enrolled = await initial.enrollAgent({ surface: "codex", label: "Clock fixture", displayName: "Clock fixture", tokenHash: sha256("fixture-clock-enrollment"), tokenPreview: "fixture-token", claimCodeHash: claimHash, claimCodePreview: "fixture-claim" });
      await initial.claimAgent({ claimCodeHash: claimHash, targetWorkspaceId: workspace.id, targetProjectId: project.id, callerId: workspace.ownerId });
      expect(initial.snapshot().agentEnrollments.find((item) => item.agentId === enrolled.agentId)?.status).toBe("claimed");
      const actorId = enrolled.agentId;
      const scope = { workspaceId: workspace.id, projectId: project.id, actorId };
      const connection = initial.registerMcpConnection({ dataset: initial.snapshot(), ...scope, name: "Clock fixture MCP", transport: "stdio", endpoint: JSON.stringify({ command: process.execPath, args: [mcpFixture], envKeys: [] }) });
      expect(connection.decision, JSON.stringify({ reason: connection.reason, access: connection.actorAccess })).toBe("allow");
      initial.appendTool({ id: "fixture-clock-echo-tool", ...scope, scope: "project", connectionId: connection.resource!.id, provider: "mcp", providerToolSlug: "fixture.echo", name: "fixture.echo", namespace: "fixture", description: "Verify a harmless echo marker.", riskLevel: "read", requiresApproval: false, inputSchema: { message: "string" } });
      const skill = initial.appendSkillCandidate(createSkillCandidate({ ...scope, name: "Clock proof", description: "Verify the marker before claiming skill use.", triggerReason: "Fixture clock verification.", draftContent: "# Clock proof\nInvoke fixture.echo and compare the returned marker.", status: "candidate" }));
      initial.close(); closed = true;
      mkdirSync(join(root, ".git")); mkdirSync(join(root, ".serai"));
      writeFileSync(join(root, ".serai", "config.json"), JSON.stringify({ schemaVersion: 1, workspace: workspace.id, project: project.id }));
      const token = createHubToken({ secret: signer, userId: workspace.ownerId, workspaceId: workspace.id, projectId: project.id, actorId, enrollmentId: enrolled.enrollment.id }).token;
      const env = {
        HOME: root, USERPROFILE: root, SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: storePath,
        SERAI_RUNTIME_MODE: "", SERAI_FORCE_DEMO: "", VEGRUN_FORCE_DEMO: "",
        SERAI_REQUIRE_HUB_TOKEN: "1", SERAI_HUB_TOKEN_SECRET: signer, SERAI_HUB_TOKEN: token,
        SERAI_LOCAL_MCP_ENABLED: "1", SERAI_LOCAL_MCP_STDIO_ALLOWLIST: serializeLocalMcpStdioAllowlist([{ command: process.execPath, args: [mcpFixture] }]),
        SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "deterministic"
      };
      const call = (args: string[]) => runHub([...args, "--surface", "codex", "--session", sessionId, "--json"], env, "", root);
      const read = () => { const store = new SqliteHubStore(createEmptyDataset(), storePath); try { return store.snapshot(); } finally { store.close(); } };
      const work = async (marker: string) => {
        const result = await call(["invoke-tool", "--tool", "fixture.echo", "--input", JSON.stringify({ message: marker })]);
        expect(result.code, result.stdout).toBe(0);
        const payload = parseJson(result.stdout) as { decision: string; receipt: { id: string; metadata: { toolInvocationAttemptId: string } } };
        expect(payload.decision).toBe("executed");
        return payload.receipt;
      };
      const completed = await work("before-load");
      const admission = read().receipts.find((receipt) => receipt.id === completed.metadata.toolInvocationAttemptId)!;
      expect(read().skillAttributionEvents.filter((event) => event.skillId === skill.id)).toHaveLength(0);
      const backdated = await call([verb, "--skillId", skill.id, "--now", new Date(Date.parse(admission.startedAt) - 1000).toISOString()]);
      const applied = await call(["skill-apply", "--skillId", skill.id, "--receiptId", completed.id]);
      // Run both commands before asserting so fail-before evidence proves the full
      // public backdate -> persisted load -> accepted application exploit.
      const evidence = `backdated-read=${backdated.code}; application=${applied.code}`;
      expect(backdated.code, evidence).not.toBe(0);
      expect((parseJson(backdated.stdout) as { error: { message: string } }).error.message).toMatch(/does not accept --now/);
      expect(applied.code, evidence).not.toBe(0);
      expect(read().skillAttributionEvents.filter((event) => event.skillId === skill.id)).toHaveLength(0);
      const loaded = await call([verb, "--skillId", skill.id]);
      expect(loaded.code, loaded.stdout).toBe(0);
      const tooLate = await call(["skill-apply", "--skillId", skill.id, "--receiptId", completed.id]);
      expect(tooLate.code).not.toBe(0);
      const fresh = await work("after-load");
      const valid = await call(["skill-apply", "--skillId", skill.id, "--receiptId", fresh.id]);
      expect(valid.code, valid.stdout).toBe(0);
      expect(parseJson(valid.stdout)).toMatchObject({ recorded: true });
      expect(read().skills.find((item) => item.id === skill.id)?.status).toBe("candidate");
      // The global option remains available on commands that do not mint loads.
      expect((await call(["skill-list", "--now", admission.startedAt])).code).toBe(0);
    } finally {
      vi.unstubAllEnvs();
      if (!closed) initial.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});
