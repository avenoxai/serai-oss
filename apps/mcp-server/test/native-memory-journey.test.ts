import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createEmptyDataset, createMemoryRecord, createReceipt, createResourceMarking, hashSecret, SqliteHubStore } from "@serai/core";
import { expect, it } from "vitest";

it("recalls an owner-approved CLI A write through authenticated warm and cold MCP B", async () => {
  const root = mkdtempSync(join(tmpdir(), "serai-native-memory-"));
  const repo = join(root, "repo");
  const homes = [join(root, "home-a"), join(root, "home-b")] as const;
  for (const dir of [join(repo, ".git"), join(repo, ".serai"), ...homes.map(home => join(home, ".serai"))]) mkdirSync(dir, { recursive: true });
  const storePath = join(root, "store.sqlite");
  const writer = new SqliteHubStore(createEmptyDataset(), storePath);
  const clients: Client[] = [];
  const workspaceId = "ws_memory_journey", projectId = "proj_memory_journey";
  const now = "2026-09-09T00:00:00Z";
  const env = (home: string) => ({ PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home,
    ...(process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot, SystemDrive: process.env.SystemDrive ?? "C:" } : {}),
    TMPDIR: root, SERAI_STORE_PATH: storePath, SERAI_STORE_MODE: "sqlite", SERAI_MCP_SURFACE: "codex", NO_COLOR: "1" });
  const cliEntry = fileURLToPath(new URL("../../cli/dist/index.js", import.meta.url));
  async function cli(args: string[], expectedRc = 0) {
    const result = await new Promise<{ rc: number | string; stdout: string }>(resolve => {
      execFile(process.execPath, [cliEntry, ...args, "--surface", "codex", "--json"],
        { cwd: repo, env: env(homes[0]), timeout: 60_000, maxBuffer: 2 * 1024 * 1024 },
        (error, stdout) => resolve({ rc: error?.code ?? 0, stdout }));
    });
    // Do not include authentication material or raw subprocess output in assertions.
    expect(result.rc, `CLI ${args[0]} exit`).toBe(expectedRc);
    return JSON.parse(result.stdout);
  }
  async function start() {
    const client = new Client({ name: "native-memory-journey", version: "1" });
    clients.push(client);
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href, fileURLToPath(new URL("../src/index.ts", import.meta.url))],
      cwd: repo, env: env(homes[1]), stderr: "pipe" }));
    expect((await client.callTool({ name: "hub_load_tools", arguments: { domain: "memory" } })).isError).not.toBe(true);
    return client;
  }
  async function read(client: Client, name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError, `${name} must be a native memory read`).not.toBe(true);
    return JSON.parse((result.content as Array<{ type: string; text?: string }>).find(item => item.type === "text")!.text!);
  }
  try {
    writer.appendWorkspace({ id: workspaceId, ownerId: "owner_a", name: "Memory", slug: "memory", createdAt: now });
    writer.appendProject({ id: projectId, workspaceId, ownerId: "owner_a", name: "Memory", slug: "memory", createdAt: now });
    writer.appendWorkspaceMember({ id: "member_b", workspaceId, userId: "owner_b", role: "admin", status: "active", createdAt: now });
    const actorIds: string[] = [];
    for (const [index, home] of homes.entries()) {
      const token = `fixture-only-memory-identity-${index}`;
      const claimCodeHash = hashSecret(`fixture-only-memory-claim-${index}`);
      const enrollment = await writer.enrollAgent({ surface: "codex", label: `Actor ${index}`, displayName: `Actor ${index}`,
        tokenHash: hashSecret(token), tokenPreview: "test", claimCodeHash, claimCodePreview: "test" });
      await writer.claimAgent({ claimCodeHash, targetWorkspaceId: workspaceId, callerId: index ? "owner_b" : "owner_a" });
      actorIds.push(enrollment.agentId);
      writeFileSync(join(home, ".serai", "agent.codex.json"), JSON.stringify({ token, agentId: enrollment.agentId,
        enrollmentId: enrollment.enrollment.id, surface: "codex" }));
    }
    // Claiming requires an admin; subsequent reads exercise an ordinary viewer seat.
    writer.updateWorkspaceMember({ id: "member_b", workspaceId, userId: "owner_b", role: "viewer", status: "active", createdAt: now });
    const sourceReceipt = writer.appendReceipt(createReceipt({
      workspaceId,
      projectId,
      actorId: actorIds[0]!,
      toolName: "fixture.memory_evidence",
      riskLevel: "read",
      status: "executed",
      input: { verified: true },
      completedAt: now
    }));
    writeFileSync(join(repo, ".serai", "config.json"), JSON.stringify({ workspace: workspaceId, project: projectId }));
    const warm = await start();
    const tools = await warm.listTools();
    expect(tools.tools.map(tool => tool.name)).toContain("hub_search_memories");
    expect(tools.tools.map(tool => tool.name)).toContain("hub_list_memories");
    const searchSchema = tools.tools.find(tool => tool.name === "hub_search_memories")!.inputSchema;
    expect(searchSchema.required).toContain("query");
    expect(searchSchema.properties).toMatchObject({ query: { type: "string", minLength: 1, maxLength: 4096 },
      namespace: { type: "string", minLength: 1, maxLength: 256 }, limit: { type: "integer", minimum: 1, maximum: 100 } });
    expect((await read(warm, "hub_search_memories", { query: "cobalt orchard" })).memories).toEqual([]);
    const memoryArgs = ["memory", "record", "--namespace", "agent.note", "--subject", "Shared decision",
      "--content", "Cobalt orchard is the shared fixture decision.", "--sourceReceipt", sourceReceipt.id,
      "--idempotencyKey", "native-memory-journey-write-v1"];
    // A governed verb whose tool did not run exits 1; the approval request is still on stdout.
    const pending = await cli(memoryArgs, 1);
    expect(pending.decision).toBe("needs_approval");
    expect((await read(warm, "hub_list_memories")).memories).toEqual([]);
    const approved = await cli(["approval", "decide", "--approval", pending.approval.id, "--decision", "approve", "--ownerOverride", "--reason", "Local owner approves fixture memory"]);
    expect(approved.approval.status).toBe("approved");
    const written = await cli([...memoryArgs, "--approvalId", pending.approval.id]);
    expect(written.decision).toBe("executed");
    expect(written.receipt).toMatchObject({ actorId: actorIds[0], workspaceId, projectId, approvalId: pending.approval.id, status: "executed" });
    const writeReadback = new SqliteHubStore(createEmptyDataset(), storePath);
    const writtenMemory = writeReadback.snapshot().memories.find((memory) => memory.subject === "Shared decision")!;
    writeReadback.close();
    expect(writtenMemory).toBeDefined();
    // Capture defaults to the writer's private seat. A separate explicit grant
    // authorizes B; the transport must never silently broaden that write authority.
    expect((await read(warm, "hub_search_memories", { query: "cobalt orchard" })).memories).toEqual([]);
    await cli(["grant-share", "--resourceKind", "memory", "--resourceId", writtenMemory.id,
      "--granteeWorkspace", workspaceId, "--granteeOwner", "owner_b", "--permission", "read", "--ttlMinutes", "30"]);
    const independent = new SqliteHubStore(createEmptyDataset(), storePath);
    try {
      for (const [subject, scope, audience] of [["Private", projectId, "seat-private"], ["Foreign project", "foreign_project", "project-shared"], ["Other namespace", projectId, "project-shared"]] as const) {
        const memory = independent.appendMemory(createMemoryRecord({ workspaceId, projectId: scope, namespace: subject === "Other namespace" ? "project.decision" : "agent.note", subject, content: "Cobalt orchard fixture decoy." }));
        independent.appendResourceMarking(createResourceMarking({ workspaceId, projectId: scope, resourceKind: "memory", resourceId: memory.id,
          audience, seatOwnerId: "owner_a", createdBy: "owner_a" }));
      }
      independent.appendMemory(createMemoryRecord({ workspaceId: "foreign_workspace", projectId, namespace: "agent.note", subject: "Foreign workspace", content: "Cobalt orchard foreign." }));
    } finally { independent.close(); }
    for (const client of [warm, await start()]) {
      const result = await read(client, "hub_search_memories", { query: "cobalt orchard", namespace: "agent.note", limit: 100 });
      expect(result.store).toBe("hub");
      expect(result.memories).toEqual([expect.objectContaining({ id: writtenMemory.id, namespace: "agent.note", match: "exact" })]);
      expect((await read(client, "hub_list_memories", { namespace: "agent.note", limit: 1 })).memories.map((m: { id: string }) => m.id)).toEqual([writtenMemory.id]);
      expect((await read(client, "hub_list_memories")).memories).toHaveLength(2);
      expect((await read(client, "hub_search_memories", { query: "unfindable-zirconium" })).memories).toEqual([]);
      for (const args of [{ query: "" }, { query: " " }, { query: "x".repeat(4097) }, { query: "cobalt", limit: 0 }, { query: "cobalt", limit: 101 }, { query: "cobalt", limit: 1.5 }, { query: "cobalt", namespace: " " }, { query: "cobalt", namespace: "x".repeat(257) }, { query: "cobalt", actorId: 7 }, { query: "cobalt", actorId: actorIds[0] }, { query: "cobalt", workspaceId: "foreign_workspace" }, { query: "cobalt", projectId: "foreign_project" }]) {
        expect((await client.callTool({ name: "hub_search_memories", arguments: args })).isError).toBe(true);
      }
      for (const args of [{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { namespace: " " }]) {
        expect((await client.callTool({ name: "hub_list_memories", arguments: args })).isError).toBe(true);
      }
    }
  } finally {
    for (const client of clients) await client.close();
    writer.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 180_000);
