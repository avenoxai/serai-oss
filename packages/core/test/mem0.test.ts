import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertMemoryMode,
  bootstrapMem0Agent,
  buildMem0AddCommand,
  buildMem0AgentInitCommand,
  buildMem0CredentialRef,
  buildMem0EntityScope,
  buildMem0ExistingAccountInitCommand,
  buildMem0EventStatusRequest,
  buildMem0MemoryListRequest,
  buildMem0MemorySearchRequest,
  buildMem0MemoryWriteRequest,
  buildMem0WorkspaceSecretCredentialRef,
  confirmMemoryOffload,
  createMem0ProviderProtocolAdapter,
  createMem0OffloadCandidate,
  mergeMem0SearchHits,
  extractMem0ApiKey,
  isMem0ExcludedOriginPath,
  parseMem0AddEventId,
  parseMem0ProviderEvent,
  redactMem0ApiKey,
  resolveMemoryProviderContext,
  sanitizeMem0AgentCaller
} from "../src/mem0.js";
import * as mem0 from "../src/mem0.js";
import { createDemoDataset } from "../src/fixtures.js";
import { sha256 } from "../src/receipt.js";
import { createResourceMarking, isAudienceReadable, resolveResourceViewer } from "../src/sharing.js";
import type { HubDataset, MemoryRecord } from "../src/types.js";

const providerAck = (suffix = "1") => ({
  eventId: `evt_${suffix}`,
  status: "succeeded" as const,
  providerStatus: "SUCCEEDED",
  externalMemoryIds: [`mem_${suffix}`],
  attempts: 1
});

describe("mem0 provider helpers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-03T00:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("normalizes agent callers for mem0 CLI signup", () => {
    expect(sanitizeMem0AgentCaller("Claude Code")).toBe("claude-code");
    expect(sanitizeMem0AgentCaller("ChatGPT_Desktop")).toBe("chatgpt-desktop");
    expect(sanitizeMem0AgentCaller("")).toBe("agent");
    expect(buildMem0AgentInitCommand("Codex")).toBe("mem0 init --agent --agent-caller codex --json");
  });

  it("extracts API keys from JSON or text output", () => {
    expect(extractMem0ApiKey('{"api_key":"mem0_test_123456789abcdef"}')).toBe("mem0_test_123456789abcdef");
    expect(extractMem0ApiKey("created key mem0_live_123456789abcdef")).toBe("mem0_live_123456789abcdef");
  });

  it("redacts keys and uses deterministic vault refs", () => {
    expect(redactMem0ApiKey("mem0_test_123456789abcdef")).toBe("mem0_t...cdef");
    expect(buildMem0CredentialRef("ws_demo", "agent_codex")).toBe("vault://mem0/ws_demo/agent_codex");
    expect(buildMem0WorkspaceSecretCredentialRef()).toBe("vault://workspace-secret/SERAI_MEM0_API_KEY");
  });

  it("parses async add and acknowledgement envelopes without accepting missing ids", () => {
    expect(parseMem0AddEventId({ status: "PENDING", event_id: "evt_1" })).toBe("evt_1");
    expect(parseMem0ProviderEvent({ status: "SUCCEEDED", results: [{ id: "mem_1" }] })).toEqual({
      state: "succeeded",
      providerStatus: "SUCCEEDED",
      externalMemoryIds: ["mem_1"]
    });
    expect(parseMem0ProviderEvent({ status: "FAILED" }).state).toBe("failed");
    expect(() => parseMem0AddEventId({ status: "PENDING" })).toThrow(/event_id/);
  });

  it("runs a bounded add -> pending -> acknowledged provider protocol", async () => {
    let now = 0;
    const requestJson = vi.fn()
      .mockResolvedValueOnce({ status: "PENDING", event_id: "evt_protocol" })
      .mockResolvedValueOnce({ status: "PENDING" })
      .mockResolvedValueOnce({ status: "SUCCEEDED", results: [{ id: "mem_protocol" }] });
    const adapter = createMem0ProviderProtocolAdapter({
      requestJson,
      now: () => now,
      delay: async (milliseconds) => { now += milliseconds; }
    });

    const request = { method: "POST" as const, url: "https://api.mem0.ai/v3/memories/add/", body: {} };
    await expect(adapter.addAndAwaitAcknowledgement({
      request,
      credential: "redacted-test-credential",
      timeoutMs: 15_000
    })).resolves.toEqual({
      eventId: "evt_protocol",
      status: "succeeded",
      providerStatus: "SUCCEEDED",
      externalMemoryIds: ["mem_protocol"],
      attempts: 2
    });
    expect(requestJson).toHaveBeenCalledTimes(3);
    expect(requestJson).toHaveBeenNthCalledWith(1, request, "redacted-test-credential", 5_000);
  });

  it("fails on terminal provider errors, missing ids, malformed add responses, and bounded timeout", async () => {
    const request = { method: "POST" as const, url: "https://api.mem0.ai/v3/memories/add/", body: {} };
    const failed = createMem0ProviderProtocolAdapter({
      requestJson: vi.fn()
        .mockResolvedValueOnce({ status: "PENDING", event_id: "evt_failed" })
        .mockResolvedValueOnce({ status: "FAILED" })
    });
    await expect(failed.addAndAwaitAcknowledgement({ request, credential: "test" })).rejects.toThrow(/FAILED/);

    const missingId = createMem0ProviderProtocolAdapter({
      requestJson: vi.fn()
        .mockResolvedValueOnce({ status: "PENDING", event_id: "evt_no_id" })
        .mockResolvedValueOnce({ status: "SUCCEEDED" })
    });
    await expect(missingId.addAndAwaitAcknowledgement({ request, credential: "test" })).rejects.toThrow(/without an external memory id/);

    const malformed = createMem0ProviderProtocolAdapter({ requestJson: vi.fn().mockResolvedValue({ status: "PENDING" }) });
    await expect(malformed.addAndAwaitAcknowledgement({ request, credential: "test" })).rejects.toThrow(/event_id/);

    let now = 0;
    const timedOut = createMem0ProviderProtocolAdapter({
      requestJson: vi.fn()
        .mockResolvedValueOnce({ status: "PENDING", event_id: "evt_timeout" })
        .mockResolvedValue({ status: "PROCESSING" }),
      now: () => now,
      delay: async (milliseconds) => { now += milliseconds; }
    });
    await expect(timedOut.addAndAwaitAcknowledgement({ request, credential: "test", timeoutMs: 500 })).rejects.toThrow(/timed out after 3 attempts/);
  });

  it("renders an existing-account mem0 init command without raw API key material", () => {
    expect(buildMem0ExistingAccountInitCommand("mem0_user_existing")).toBe(
      "mem0 init --api-key <existing-mem0-api-key> --user-id mem0_user_existing"
    );
  });

  it("bootstraps an agent account without returning the raw key", () => {
    const dataset = createDemoDataset();
    // agent_claude_code has no seeded mem0 connection, so this exercises the
    // genuine first-time bootstrap (key-minting) path. agent_codex is already
    // bootstrapped in the demo dataset (mem0_conn_codex) and would idempotently
    // short-circuit — see the dedicated idempotency regression test below.
    const result = bootstrapMem0Agent({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      apiKey: "mem0_test_123456789abcdef",
      ownerEmail: "owner@example.com"
    });

    expect(result.alreadyBootstrapped ?? false).toBe(false);
    expect(result.connection.provider).toBe("mem0");
    expect(result.connection.credentialRef).toBe("vault://mem0/ws_demo/agent_claude_code");
    expect(result.connection.keyPreview).toBe("mem0_t...cdef");
    expect(result.connection.claimCommand).toBe("mem0 init --email owner@example.com");
    expect(JSON.stringify(result)).not.toContain("mem0_test_123456789abcdef");
    expect(result.receipt.toolName).toBe("hub_bootstrap_mem0_agent");
  });

  it("preserves existing mem0 identity metadata for V3 requests", () => {
    const dataset = createDemoDataset();
    // First-time bootstrap on an un-bootstrapped actor (agent_codex is already
    // seeded with mem0_conn_codex and would idempotently short-circuit).
    const result = bootstrapMem0Agent({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      apiKey: "mem0_test_123456789abcdef",
      mem0UserId: "mem0_user_existing",
      mem0AgentId: "mem0_agent_codex",
      mem0AppId: "existing-app"
    });

    expect(result.alreadyBootstrapped ?? false).toBe(false);
    expect(result.connection.metadata).toMatchObject({
      accountMode: "existing-account",
      mem0UserId: "mem0_user_existing",
      mem0AgentId: "mem0_agent_codex",
      mem0AppId: "existing-app"
    });
    expect(result.connection.status).toBe("owner-claimed");
    expect(result.command).toBe("mem0 init --api-key <existing-mem0-api-key> --user-id mem0_user_existing");
    expect(buildMem0EntityScope({ connection: result.connection, workspaceId: "ws_demo", actorId: "agent_codex" })).toEqual({
      userId: "mem0_user_existing",
      agentId: "mem0_agent_codex",
      appId: "existing-app"
    });
    expect(JSON.stringify(result)).not.toContain("mem0_test_123456789abcdef");
  });

  it("accepts an existing vault credential reference without pretending a raw API key was supplied", () => {
    const dataset = createDemoDataset();
    const result = bootstrapMem0Agent({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      credentialRef: buildMem0WorkspaceSecretCredentialRef(),
      mem0UserId: "taha",
      mem0AgentId: "codex",
      mem0AppId: "avenoxai-serai"
    });

    expect(result.connection.status).toBe("owner-claimed");
    expect(result.connection.credentialRef).toBe("vault://workspace-secret/SERAI_MEM0_API_KEY");
    expect(result.parsedKey.found).toBe(true);
    expect(result.receipt.status).toBe("planned");
    expect(result.receipt.inputHash).toBe(sha256({
      command: "mem0 init --api-key <existing-mem0-api-key> --user-id taha",
      agentCaller: "claude-code",
      hasRawOutput: false,
      hasApiKey: false,
      mem0UserIdPresent: true,
      mem0AgentIdPresent: true,
      mem0AppIdPresent: true
    }));
  });

  // B4 regression: a second `hub mem0-bootstrap` for an already-bootstrapped
  // (actor, provider, scope) must be an idempotent no-op, not a duplicate insert
  // that trips the `memory_provider_connections_actor_provider_idx` unique index.
  it("is idempotent for an already-bootstrapped (actor, provider) — no duplicate connection", () => {
    const dataset = createDemoDataset();
    // agent_claude_code has NO seeded mem0 connection, so the first call is a genuine
    // first-time bootstrap (the demo dataset only seeds mem0_conn_codex for agent_codex).
    const bootstrap = () =>
      bootstrapMem0Agent({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_claude_code",
        apiKey: "mem0_test_123456789abcdef",
        ownerEmail: "owner@example.com"
      });

    const countConnections = () =>
      dataset.memoryProviderConnections.filter(
        (connection) =>
          connection.provider === "mem0" &&
          connection.scope === "project" &&
          connection.workspaceId === "ws_demo" &&
          connection.projectId === "proj_serai" &&
          connection.actorId === "agent_claude_code"
      ).length;

    expect(countConnections()).toBe(0);

    // First bootstrap: pure helper mints the connection; mirror the store wrapper
    // (supabase-store.ts ~5102) by persisting it into the dataset.
    const first = bootstrapMem0Agent({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      apiKey: "mem0_test_123456789abcdef",
      ownerEmail: "owner@example.com"
    });
    expect(first.alreadyBootstrapped ?? false).toBe(false);
    dataset.memoryProviderConnections.push(first.connection);
    expect(countConnections()).toBe(1);

    // Second bootstrap for the SAME (actor, provider, scope): must NOT mint a new
    // connection. Old code returns a fresh randomUUID() connection (which the store
    // would push + upsert, colliding with the unique index). New code short-circuits
    // and returns the existing connection flagged alreadyBootstrapped.
    const second = bootstrap();
    expect(second.alreadyBootstrapped).toBe(true);
    expect(second.connection.id).toBe(first.connection.id);

    // The store wrapper only pushes/persists when !alreadyBootstrapped; assert the
    // invariant that makes that safe — the existing connection is returned verbatim,
    // so the (actor, provider, scope) row count stays at exactly 1.
    if (!second.alreadyBootstrapped) {
      dataset.memoryProviderConnections.push(second.connection);
    }
    expect(countConnections()).toBe(1);
  });

  it("upgrades a placeholder connection in place when a key arrives on the second bootstrap step", () => {
    const dataset = createDemoDataset();
    // Step 1: plan-only bootstrap (no key) -> placeholder connection: status "missing", no credentialRef.
    const planned = bootstrapMem0Agent({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      ownerEmail: "owner@example.com"
    });
    expect(planned.alreadyBootstrapped ?? false).toBe(false);
    expect(planned.connection.status).toBe("missing");
    expect(planned.connection.credentialRef).toBeUndefined();
    expect(planned.parsedKey.found).toBe(false);
    dataset.memoryProviderConnections.push(planned.connection); // mirror the store push

    // Step 2: the agent runs `mem0 init`, feeds the key back. The prior behavior treated this as an
    // idempotent no-op (alreadyBootstrapped:true, parsedKey.found:false) and the placeholder could
    // NEVER capture credentials. It must now UPGRADE the existing row in place.
    const captured = bootstrapMem0Agent({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      apiKey: "mem0_test_123456789abcdef",
      ownerEmail: "owner@example.com"
    });
    expect(captured.alreadyBootstrapped ?? false).toBe(false);
    expect(captured.upgraded).toBe(true);
    expect(captured.parsedKey.found).toBe(true);
    expect(captured.connection.id).toBe(planned.connection.id); // same row, upgraded in place
    expect(captured.connection.credentialRef).toBeTruthy();
    expect(captured.connection.status).toBe("owner-claim-pending");

    // Mirror the store's upgrade branch (replace in place by id) and assert no duplicate row.
    const index = dataset.memoryProviderConnections.findIndex((connection) => connection.id === captured.connection.id);
    expect(index).toBeGreaterThanOrEqual(0);
    dataset.memoryProviderConnections[index] = captured.connection;
    const count = dataset.memoryProviderConnections.filter(
      (connection) =>
        connection.provider === "mem0" &&
        connection.workspaceId === "ws_demo" &&
        connection.projectId === "proj_serai" &&
        connection.actorId === "agent_claude_code"
    ).length;
    expect(count).toBe(1);
    expect(dataset.memoryProviderConnections[index]?.credentialRef).toBeTruthy();
  });

  it("reconciles existing mem0 identity metadata in place without rotating its credential", () => {
    const dataset = createDemoDataset();
    const existing = dataset.memoryProviderConnections.find((connection) => connection.actorId === "agent_codex")!;
    const result = bootstrapMem0Agent({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      mem0UserId: "taha",
      mem0AgentId: "codex",
      mem0AppId: "avenoxai-serai"
    });

    expect(result.reconfigured).toBe(true);
    expect(result.connection.id).toBe(existing.id);
    expect(result.connection.credentialRef).toBe(existing.credentialRef);
    expect(result.connection.metadata).toMatchObject({
      mem0UserId: "taha",
      mem0AgentId: "codex",
      mem0AppId: "avenoxai-serai"
    });
    expect(result.parsedKey.found).toBe(true);
    expect(result.receipt.inputHash).toBe(sha256({
      command: "mem0 init --api-key <existing-mem0-api-key> --user-id taha",
      agentCaller: "codex",
      upgraded: false,
      reconfigured: true,
      existingConnectionId: existing.id,
      hasApiKey: false
    }));
  });

  it("creates a project-scoped bootstrap even when a global mem0 connection is visible", () => {
    const dataset = createDemoDataset();
    const global = bootstrapMem0Agent({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_claude_code",
      apiKey: "mem0_test_global_123456789abcdef",
      ownerEmail: "owner@example.com"
    });
    dataset.memoryProviderConnections.push(global.connection);

    const project = bootstrapMem0Agent({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      apiKey: "mem0_test_project_123456789abcdef",
      ownerEmail: "owner@example.com"
    });

    expect(project.alreadyBootstrapped ?? false).toBe(false);
    expect(project.connection.id).not.toBe(global.connection.id);
    expect(project.connection.scope).toBe("project");
    expect(project.connection.projectId).toBe("proj_serai");
    expect(global.connection.scope).toBe("global");
  });

  it("resolves provider context with bootstrap and offload commands", () => {
    const dataset = createDemoDataset();
    const context = resolveMemoryProviderContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });

    expect(context.provider).toBe("mem0");
    expect(context.connection?.id).toBe("mem0_conn_codex");
    expect(context.policy.rawKeyVisibleToAgent).toBe(false);
    expect(context.offloadPlan.commands.bootstrapAgent).toBe("mem0 init --agent --agent-caller codex --json");
    expect(context.offloadCandidates.length).toBeGreaterThanOrEqual(2);
  });

  it("supports wiki-only memory mode without requiring mem0 offload", () => {
    const dataset = createDemoDataset();
    const context = resolveMemoryProviderContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      memoryMode: "wiki"
    });

    expect(context.mode).toBe("wiki");
    expect(context.capabilities).toEqual({ mem0: false, wiki: true });
    expect(context.offloadRequired).toBe(false);
    expect(context.policy.agentCanBootstrap).toBe(false);
    expect(context.offloadPlan.instruction).toMatch(/Wiki memory mode is active/);
  });

  it("does not expose offload candidates when the requested actor is unknown", () => {
    const dataset = createDemoDataset();
    const context = resolveMemoryProviderContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_missing"
    });

    expect(context.offloadCandidates).toEqual([]);
  });

  it("does not require offload when an offloaded candidate is outside the returned display slice", () => {
    const dataset = createDemoDataset();
    dataset.memoryOffloadCandidates = [];
    for (let index = 0; index < 17; index += 1) {
      const { candidate } = createMem0OffloadCandidate({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        namespace: "project.fact",
        subject: `slice candidate ${index}`,
        content: `Durable slice candidate ${index}.`
      });
      candidate.status = index === 16 ? "offloaded" : "candidate";
      dataset.memoryOffloadCandidates.push(candidate);
    }

    const context = resolveMemoryProviderContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      limit: 16
    });

    expect(context.offloadCandidates).toHaveLength(16);
    expect(context.offloadCandidates.every((candidate) => candidate.status !== "offloaded")).toBe(true);
    expect(context.offloadRequired).toBe(false);
  });

  it("creates a mem0 offload candidate and provider request through a credential ref", () => {
    const dataset = createDemoDataset();
    const result = createMem0OffloadCandidate({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      namespace: "project.decision",
      subject: "MVP memory provider",
      content: "MVP memory quality is outsourced to mem0 while Serai owns scope and receipts.",
      confidence: 0.91,
      originPath: "docs/PRD.md"
    });

    expect(result.candidate.status).toBe("candidate");
    expect(result.candidate.metadata?.providerAckRequired).toBe(true);
    expect(result.candidate.metadata).toMatchObject({
      provider: "mem0",
      providerApiVersion: "v3",
      providerAckStatusPath: "/v1/event/{event_id}/"
    });
    expect(result.providerRequest.credentialRef).toBe("vault://mem0/ws_demo/agent_codex");
    expect(result.providerRequest.url).toBe("https://api.mem0.ai/v3/memories/add/");
    expect(result.providerRequest.body).toMatchObject({
      messages: [{ role: "user", content: result.candidate.content }],
      user_id: "user_avenox",
      agent_id: "agent_codex",
      app_id: "serai",
      metadata: {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        namespace: "project.decision",
        subject: "MVP memory provider",
        confidence: 0.91,
        originPath: "docs/PRD.md",
        source: "serai",
        providerApiVersion: "v3"
      }
    });
    expect(result.receipt.toolName).toBe("hub_offload_memory_to_mem0");
    expect(result.mem0CliCommand).toBe(buildMem0AddCommand(result.candidate.content));
  });

  it("rejects secret-looking mem0 offload content", () => {
    const dataset = createDemoDataset();

    expect(() => createMem0OffloadCandidate({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      namespace: "project.fact",
      subject: "Credential handling",
      content: "Do not offload sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx."
    })).toThrow(/secret-looking material/);
  });

  it("rejects mem0 offload candidates from excluded origin paths", () => {
    const dataset = createDemoDataset();

    expect(isMem0ExcludedOriginPath("config/token-rotation.md")).toBe(true);
    expect(() => createMem0OffloadCandidate({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      namespace: "project.fact",
      subject: "Origin path guard",
      content: "Durable fact.",
      originPath: "config/token-rotation.md"
    })).toThrow(/originPath .* is excluded/);
  });
});

describe("confirmMemoryOffload — P5.R2 candidate -> durable MemoryRecord", () => {
  function seedCandidate(dataset: ReturnType<typeof createDemoDataset>) {
    const { candidate } = createMem0OffloadCandidate({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      namespace: "project.decision",
      subject: "deploy host",
      content: "Deploy via the Cloudflare tunnel to Contabo."
    });
    dataset.memoryOffloadCandidates.push(candidate);
    return candidate;
  }

  it("builds a durable integration-sourced memory and flips the candidate to offloaded", () => {
    const dataset = createDemoDataset();
    const candidate = seedCandidate(dataset);

    const { memory, candidate: updated } = confirmMemoryOffload(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      candidateId: candidate.id,
      providerAck: providerAck()
    });

    expect(memory.namespace).toBe(candidate.namespace);
    expect(memory.subject).toBe(candidate.subject);
    expect(memory.content).toBe(candidate.content);
    expect(memory.source).toBe("integration");
    expect(updated.status).toBe("offloaded");
    expect(updated.metadata).toMatchObject({
      providerAckStatus: "succeeded",
      providerEventId: "evt_1",
      externalMemoryId: "mem_1"
    });
  });

  it("refuses to confirm an agent offload before provider acknowledgement", () => {
    const dataset = createDemoDataset();
    const candidate = seedCandidate(dataset);
    expect(() => confirmMemoryOffload(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      candidateId: candidate.id
    })).toThrow(/provider acknowledgement/);
    expect(candidate.status).toBe("candidate");
  });

  it("throws for an unknown candidate id", () => {
    const dataset = createDemoDataset();
    expect(() => confirmMemoryOffload(dataset, { workspaceId: "ws_demo", projectId: "proj_serai", candidateId: "cand_missing" })).toThrow(/Unknown memory offload candidate/);
  });

  it("does not promote a candidate from another project scope", () => {
    const dataset = createDemoDataset();
    const candidate = seedCandidate(dataset);

    expect(() => confirmMemoryOffload(dataset, { workspaceId: "ws_demo", projectId: "proj_other", candidateId: candidate.id })).toThrow(/Unknown memory offload candidate in scope/);

    expect(candidate.status).toBe("candidate");
    expect(dataset.memories.some((memory) => memory.subject === candidate.subject && memory.content === candidate.content)).toBe(false);
  });

  it("does not promote a candidate owned by another actor in the same project", () => {
    const dataset = createDemoDataset();
    const candidate = seedCandidate(dataset);

    expect(() =>
      confirmMemoryOffload(dataset, {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_readonly",
        candidateId: candidate.id
      })
    ).toThrow(/Unknown memory offload candidate in scope/);

    expect(candidate.status).toBe("candidate");
    expect(dataset.memories.some((memory) => memory.subject === candidate.subject && memory.content === candidate.content)).toBe(false);
  });

  it("re-runs the safe-content guard and refuses secret-looking candidate content", () => {
    const dataset = createDemoDataset();
    const valid = seedCandidate(dataset);
    const tainted = { ...valid, id: "cand_tainted", content: "key sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" };
    dataset.memoryOffloadCandidates.push(tainted);

    expect(() => confirmMemoryOffload(dataset, { workspaceId: "ws_demo", projectId: "proj_serai", candidateId: "cand_tainted" })).toThrow(/secret-looking material/);
  });
});

describe("mergeMem0SearchHits — P5.R1 semantic-recall merge", () => {
  const now = "2026-05-30T12:00:00.000Z";

  it("injects ranked hits as retr_mem0_-prefixed records the bundle can recall", () => {
    const dataset = createDemoDataset();
    dataset.memories = [];
    const added = mergeMem0SearchHits(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      now,
      hits: [
        {
          id: "ext1",
          memory: "Deploys go through the Cloudflare tunnel to Contabo.",
          score: 0.91,
          metadata: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_claude_code", namespace: "project.decision", subject: "deploy" }
        },
        {
          id: "ext2",
          text: "pgvector backs semantic recall.",
          score: 0.77,
          metadata: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_claude_code" }
        }
      ]
    });

    expect(added.map((m) => m.id)).toEqual(["retr_mem0_ext1", "retr_mem0_ext2"]);
    expect(added[0]!.source).toBe("integration");
    expect(added[0]!.confidence).toBe(0.91);
    // The records are now in the dataset retrieval reads.
    expect(dataset.memories.some((m) => m.id === "retr_mem0_ext1")).toBe(true);
  });

  it("clamps provider scores before storing them as memory confidence", () => {
    const dataset = createDemoDataset();
    dataset.memories = [];
    const added = mergeMem0SearchHits(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      now,
      hits: [
        { id: "overconfident", memory: "Provider returned an over-one score.", score: 1.7, metadata: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_claude_code" } },
        { id: "negative", memory: "Provider returned a negative score.", score: -0.4, metadata: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_claude_code" } }
      ]
    });

    expect(added.map((m) => m.confidence)).toEqual([1, 0]);
  });

  it("dedups by id and by (namespace, subject, content) against existing local memories", () => {
    const dataset = createDemoDataset();
    dataset.memories = [
      { id: "local1", workspaceId: "ws_demo", projectId: "proj_serai", scope: "project", namespace: "project.decision", subject: "deploy", content: "Already known locally.", source: "agent", confidence: 0.8, createdAt: now }
    ];
    const added = mergeMem0SearchHits(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      now,
      hits: [
        { id: "ext1", memory: "Already known locally.", metadata: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_claude_code", namespace: "project.decision", subject: "deploy" } }, // dup by ns+subject+content
        { id: "ext1", memory: "Re-id of the same external hit.", metadata: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_claude_code" } } // dup by id (retr_mem0_ext1 once added)
      ]
    });
    // The first hit dups an existing local memory; nothing new is injected for it.
    expect(added.some((m) => m.content === "Already known locally.")).toBe(false);
  });

  it("skips a hit whose content is secret-shaped (no secret-shaped recall injected)", () => {
    const dataset = createDemoDataset();
    dataset.memories = [];
    const added = mergeMem0SearchHits(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      now,
      hits: [{ id: "leak", memory: "the key is sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx", metadata: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_claude_code" } }]
    });
    expect(added).toHaveLength(0);
    expect(dataset.memories.some((m) => m.id === "retr_mem0_leak")).toBe(false);
  });

  it("binds each merged record seat-private to the recalling actor (no audience widening)", () => {
    const dataset = createDemoDataset();
    dataset.memories = [];
    mergeMem0SearchHits(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code", // owned by user_avenox
      now,
      hits: [{ id: "scoped", memory: "Echo prefers linear history on main.", metadata: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_claude_code", namespace: "project.decision", subject: "git" } }]
    });
    const record = dataset.memories.find((m) => m.id === "retr_mem0_scoped");
    expect(record).toBeDefined();

    const base = { dataset, resource: record!, resourceKind: "memory" as const, resourceId: record!.id };
    // The recalling actor's owner reads it back...
    const owner = resolveResourceViewer(dataset, "ws_demo", "agent_claude_code", { projectId: "proj_serai" });
    expect(isAudienceReadable({ ...base, viewer: owner })).toBe(true);
    // ...a different, non-privileged actor in the SAME workspace does NOT (no widening).
    const other = resolveResourceViewer(dataset, "ws_demo", "agent_readonly", { projectId: "proj_serai" });
    expect(isAudienceReadable({ ...base, viewer: other })).toBe(false);
  });

  it("drops hits explicitly tagged to another workspace, project, or actor before merge", () => {
    const dataset = createDemoDataset();
    dataset.memories = [];
    const added = mergeMem0SearchHits(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now,
      hits: [
        { id: "other_workspace", memory: "other workspace recall", metadata: { workspaceId: "ws_other", projectId: "proj_serai" } },
        { id: "other_project", memory: "other project recall", metadata: { workspaceId: "ws_demo", projectId: "proj_other" } },
        { id: "other_actor", memory: "other actor recall", metadata: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_claude_code" } },
        { id: "same_scope", memory: "same scope recall", metadata: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" } }
      ]
    });

    expect(added.map((m) => m.id)).toEqual(["retr_mem0_same_scope"]);
    expect(dataset.memories.map((m) => m.id)).toEqual(["retr_mem0_same_scope"]);
  });

  it("requires exact actor ownership metadata before merging external recall", () => {
    const dataset = createDemoDataset();
    dataset.memories = [];
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
    const added = mergeMem0SearchHits(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now,
      hits: [
        { id: "missing_actor", memory: "missing actor", metadata: scope },
        { id: "malformed_actor", memory: "malformed actor", metadata: { ...scope, actorId: 123 } },
        { id: "blank_actor", memory: "blank actor", metadata: { ...scope, actorId: "   " } },
        { id: "other_actor", memory: "other actor", metadata: { ...scope, actorId: "agent_claude_code" } },
        { id: "matching_camel", memory: "matching camel actor", metadata: { ...scope, actorId: "agent_codex" } },
        { id: "matching_snake", memory: "matching snake actor", metadata: { ...scope, actor_id: "agent_codex" } }
      ]
    });

    expect(added.map((memory) => memory.id)).toEqual([
      "retr_mem0_matching_camel",
      "retr_mem0_matching_snake"
    ]);
  });

  it("rejects unstamped mem0 hits instead of merging them into the requested workspace", () => {
    const dataset = createDemoDataset();
    dataset.memories = [];

    const unstamped = mergeMem0SearchHits(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now,
      hits: [{ id: "unstamped", memory: "Unscoped external memory from a shared mem0 account." }]
    });
    expect(unstamped).toEqual([]);
    expect(dataset.memories).toEqual([]);

    const stamped = mergeMem0SearchHits(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now,
      hits: [{
        id: "stamped",
        memory: "Same-workspace stamped external memory.",
        metadata: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" }
      }]
    });

    expect(stamped.map((memory) => memory.id)).toEqual(["retr_mem0_stamped"]);
  });

  it("uses Serai-written actor metadata to reject cross-actor mem0 recall", () => {
    const dataset = createDemoDataset();
    dataset.memories = [];
    const write = buildMem0MemoryWriteRequest({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      namespace: "project.fact",
      subject: "actor-local fact",
      content: "Actor-local memory should not cross into another actor recall.",
      confidence: 0.8
    });
    const metadata = write.body?.metadata as Record<string, unknown>;

    expect(metadata.actorId).toBe("agent_codex");

    const added = mergeMem0SearchHits(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      now,
      hits: [{ id: "actor_local", memory: "Actor-local memory should not cross into another actor recall.", metadata }]
    });

    expect(added).toEqual([]);
    expect(dataset.memories).toEqual([]);
  });
});

describe("buildMem0MemorySearchRequest — P5.R1 semantic-recall request builder", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("builds a V3 POST search request carrying query/filters/top_k + credentialRef", () => {
    const dataset = createDemoDataset();
    const connection = dataset.memoryProviderConnections[0]!;
    const request = buildMem0MemorySearchRequest({
      connection,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      query: "memory provider decision",
      limit: 5
    });

    expect(request.method).toBe("POST");
    expect(request.url).toBe("https://api.mem0.ai/v3/memories/search/");
    expect(request.credentialRef).toBe(connection.credentialRef);
    expect(request.body).toEqual({
      query: "memory provider decision",
      filters: {
        user_id: connection.ownerId,
        agent_id: "agent_codex",
        app_id: "serai"
      },
      top_k: 5,
      threshold: 0.1,
      rerank: false
    });
  });

  it("falls back to workspaceId for V3 filters and undefined credentialRef when no connection is given", () => {
    const request = buildMem0MemorySearchRequest({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      query: "anything"
    });

    expect(request.credentialRef).toBeUndefined();
    expect(request.body).toMatchObject({
      filters: {
        user_id: "ws_demo",
        agent_id: "agent_codex",
        app_id: "serai"
      },
      top_k: 10,
      threshold: 0.1,
      rerank: false
    });
    expect(request.body).not.toHaveProperty("user_id");
    expect(request.body).not.toHaveProperty("agent_id");
    expect(request.body).not.toHaveProperty("app_id");
    expect(request.body).not.toHaveProperty("limit");
  });

  it("uses stored mem0 identity metadata for V3 write/search/list descriptors", () => {
    const dataset = createDemoDataset();
    const connection = {
      ...dataset.memoryProviderConnections[0]!,
      metadata: {
        ...dataset.memoryProviderConnections[0]!.metadata,
        mem0UserId: "mem0_user_existing",
        mem0AgentId: "mem0_agent_codex",
        mem0AppId: "existing-app"
      }
    };

    const write = buildMem0MemoryWriteRequest({
      connection,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      namespace: "project.fact",
      subject: "Existing account",
      content: "Existing mem0 account memories remain addressable by user scope.",
      confidence: 0.9
    });
    expect(write.body).toMatchObject({
      user_id: "mem0_user_existing",
      agent_id: "mem0_agent_codex",
      app_id: "existing-app"
    });

    const search = buildMem0MemorySearchRequest({
      connection,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      query: "existing memories"
    });
    expect(search.body?.filters).toEqual({
      user_id: "mem0_user_existing",
      agent_id: "mem0_agent_codex",
      app_id: "existing-app"
    });

    const list = buildMem0MemoryListRequest({
      connection,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      page: 2,
      pageSize: 25
    });
    expect(list.method).toBe("POST");
    expect(list.url).toBe("https://api.mem0.ai/v3/memories/?page=2&page_size=25");
    expect(list.body).toEqual({
      filters: {
        user_id: "mem0_user_existing",
        agent_id: "mem0_agent_codex",
        app_id: "existing-app"
      }
    });
  });

  it("allows explicit V3 filters for narrower onboarding or diagnostics flows", () => {
    const request = buildMem0MemorySearchRequest({
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      query: "project-specific",
      filters: { AND: [{ user_id: "mem0_user_existing" }, { app_id: "serai" }] },
      threshold: 0.25,
      rerank: true
    });

    expect(request.body).toMatchObject({
      filters: { AND: [{ user_id: "mem0_user_existing" }, { app_id: "serai" }] },
      top_k: 10,
      threshold: 0.25,
      rerank: true
    });
  });

  it("builds a V3 list request and an async event status request", () => {
    const dataset = createDemoDataset();
    const connection = dataset.memoryProviderConnections[0]!;
    const list = buildMem0MemoryListRequest({
      connection,
      workspaceId: "ws_demo",
      actorId: "agent_codex"
    });
    const event = buildMem0EventStatusRequest({ connection, eventId: "evt 1/2" });

    expect(list).toEqual({
      method: "POST",
      url: "https://api.mem0.ai/v3/memories/?page=1&page_size=50",
      credentialRef: connection.credentialRef,
      body: {
        filters: {
          user_id: connection.ownerId,
          agent_id: "agent_codex",
          app_id: "serai"
        }
      }
    });
    expect(event).toEqual({
      method: "GET",
      url: "https://api.mem0.ai/v1/event/evt%201%2F2/",
      credentialRef: connection.credentialRef
    });
  });

  it("is a PURE builder — it performs no network fetch", () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("the builder must not touch the network");
    });
    vi.stubGlobal("fetch", fetchSpy);

    const request = buildMem0MemorySearchRequest({
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      query: "no fetch please"
    });
    const list = buildMem0MemoryListRequest({
      workspaceId: "ws_demo",
      actorId: "agent_codex"
    });
    const event = buildMem0EventStatusRequest({ eventId: "evt_no_fetch" });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(request).toMatchObject({ method: "POST" });
    expect(list).toMatchObject({ method: "POST" });
    expect(event).toMatchObject({ method: "GET" });
    vi.unstubAllGlobals();
  });
});

// The legacy module path is also dynamically loaded by the slim hook host.
const PINNED_MEM0_EXPORTS = [
  "MEM0_WORKSPACE_SECRET_NAME",
  "MEMORY_MODES",
  "applyMem0ImportPlan",
  "assertMem0ImportApplyAuthorized",
  "assertMemoryMode",
  "bootstrapMem0Agent",
  "buildMem0AddCommand",
  "buildMem0AgentInitCommand",
  "buildMem0CredentialRef",
  "buildMem0EntityScope",
  "buildMem0EventStatusRequest",
  "buildMem0ExistingAccountInitCommand",
  "buildMem0MemoryListRequest",
  "buildMem0MemorySearchRequest",
  "buildMem0MemoryWriteRequest",
  "buildMem0OffloadPlan",
  "buildMem0OwnerClaimCommand",
  "buildMem0V3EntityFilters",
  "buildMem0WorkspaceSecretCredentialRef",
  "buildMemoryReconciliationProposalFromOffload",
  "confirmMemoryOffload",
  "createMem0OffloadCandidate",
  "createMem0ProviderProtocolAdapter",
  "extractMem0ApiKey",
  "findMemoryOffloadCandidate",
  "isMem0ExcludedOriginPath",
  "measureMemoryOffloadCandidateAging",
  "measureMemoryOffloadCandidateConversion",
  "mem0CredentialRefWorkspace",
  "memoryModeUsesMem0",
  "memoryModeUsesWiki",
  "mergeMem0SearchHits",
  "parseMem0AddEventId",
  "parseMem0ProviderEvent",
  "planMem0Import",
  "redactMem0ApiKey",
  "resolveMem0Connection",
  "resolveMemoryProviderContext",
  "sanitizeMem0AgentCaller",
] as const;

describe("bootstrapMem0Agent receipt and credential contract", () => {
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_claude_code" };
  const apiKey = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
  const command = "mem0 init --agent --agent-caller claude-code --json";
  const rawKeyNote = "Raw mem0 API key parsed and must be stored only in the hub credential vault.";
  const workspaceSecretNote = "mem0 credential is stored behind an encrypted workspace-secret reference.";
  const noKeyNote = "No mem0 API key was parsed yet. Run the command and pass the output back to the hub bootstrap route.";
  const noOpNote = "mem0 already bootstrapped for this actor; returned the existing connection (idempotent no-op, no new key parsed).";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-03T00:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  function expectReceipt(
    result: mem0.Mem0BootstrapResult,
    status: "planned" | "blocked" | "executed",
    input: Record<string, unknown>,
    outputFlags: Record<string, boolean> = {}
  ): void {
    expect(result.receipt).toMatchObject({
      ...scope,
      toolName: "hub_bootstrap_mem0_agent",
      riskLevel: "write",
      status,
      startedAt: new Date().toISOString()
    });
    // Receipts expose the hash rather than retaining raw input. Hashing the entire expected
    // object pins every input key, including false values and branch-specific flags.
    expect(result.receipt.inputHash).toBe(sha256(input));
    expect(result.receipt.outputHash).toBe(sha256({
      provider: result.connection.provider,
      actorId: result.connection.actorId,
      status: result.connection.status,
      credentialRef: result.connection.credentialRef,
      keyPreview: result.connection.keyPreview,
      ...outputFlags
    }));
    expect(JSON.stringify(result)).not.toContain(apiKey);
  }

  it.each([
    { name: "without a key", input: {}, status: "blocked", connectionStatus: "missing", found: false, hasRawOutput: false, hasApiKey: false, note: noKeyNote },
    { name: "with an explicit key", input: { apiKey }, status: "planned", connectionStatus: "owner-claim-pending", found: true, hasRawOutput: false, hasApiKey: true, note: rawKeyNote },
    { name: "with parsed command output", input: { rawOutput: JSON.stringify({ api_key: apiKey }) }, status: "planned", connectionStatus: "owner-claim-pending", found: true, hasRawOutput: true, hasApiKey: true, note: rawKeyNote },
    { name: "with a workspace-secret reference", input: { credentialRef: "vault://workspace-secret/SERAI_MEM0_API_KEY" }, status: "planned", connectionStatus: "owner-claim-pending", found: true, hasRawOutput: false, hasApiKey: false, note: workspaceSecretNote },
    { name: "with a legacy vault reference", input: { credentialRef: "vault://mem0/ws_demo/agent_claude_code" }, status: "planned", connectionStatus: "owner-claim-pending", found: true, hasRawOutput: false, hasApiKey: false, note: "mem0 credential is referenced through the hub credential vault." }
  ] as const)("pins first-time bootstrap $name", (scenario) => {
    const dataset = createDemoDataset();
    dataset.memoryProviderConnections = [];
    const result = bootstrapMem0Agent({ dataset, ...scope, ...scenario.input });
    expect(result.connection.status).toBe(scenario.connectionStatus);
    expect(result.connection.metadata?.rawKeyStored).toBe(scenario.note === workspaceSecretNote);
    expect(result.alreadyBootstrapped).toBeUndefined();
    expect(result.upgraded).toBeUndefined();
    expect(result.reconfigured).toBeUndefined();
    expect(result.parsedKey).toEqual({
      found: scenario.found,
      keyPreview: scenario.hasApiKey ? "sk-FAK...xxxx" : undefined,
      credentialRef: scenario.found
        ? ("credentialRef" in scenario.input ? scenario.input.credentialRef : "vault://mem0/ws_demo/agent_claude_code")
        : undefined,
      note: scenario.note
    });
    expectReceipt(result, scenario.status, {
      command,
      agentCaller: "claude-code",
      hasRawOutput: scenario.hasRawOutput,
      hasApiKey: scenario.hasApiKey,
      mem0UserIdPresent: false,
      mem0AgentIdPresent: false,
      mem0AppIdPresent: false
    });
    expect(dataset.memoryProviderConnections).toEqual([]);
  });

  it.each([false, true])("pins idempotent bootstrap with captured credential = %s", (captured) => {
    const dataset = createDemoDataset();
    dataset.memoryProviderConnections = [];
    const first = bootstrapMem0Agent({ dataset, ...scope, ...(captured ? { apiKey } : {}) });
    dataset.memoryProviderConnections.push(first.connection);
    const result = bootstrapMem0Agent({ dataset, ...scope });
    expect(result.connection).toBe(first.connection);
    expect(result.alreadyBootstrapped).toBe(true);
    expect(result.parsedKey).toEqual({
      found: captured,
      keyPreview: first.connection.keyPreview,
      credentialRef: first.connection.credentialRef,
      note: noOpNote
    });
    expectReceipt(result, "executed", {
      command,
      agentCaller: "claude-code",
      alreadyBootstrapped: true,
      existingConnectionId: first.connection.id
    }, { alreadyBootstrapped: true });
  });

  it("captures receipt scope before reading raw-output bookkeeping", () => {
    const dataset = createDemoDataset();
    dataset.memoryProviderConnections = [];
    const input = { dataset, ...scope, apiKey };
    Object.defineProperty(input, "rawOutput", {
      get: () => {
        input.workspaceId = "ws_other";
        return "";
      }
    });
    const result = bootstrapMem0Agent(input);
    expect(input.workspaceId).toBe("ws_other");
    expect(result.connection.workspaceId).toBe(scope.workspaceId);
    expectReceipt(result, "planned", {
      command,
      agentCaller: "claude-code",
      hasRawOutput: false,
      hasApiKey: true,
      mem0UserIdPresent: false,
      mem0AgentIdPresent: false,
      mem0AppIdPresent: false
    });
  });

  it.each([
    { name: "placeholder key capture", captured: false, input: { apiKey }, upgraded: true, reconfigured: false, hasApiKey: true, command, note: rawKeyNote },
    { name: "placeholder workspace-secret capture", captured: false, input: { credentialRef: "vault://workspace-secret/SERAI_MEM0_API_KEY" }, upgraded: true, reconfigured: true, hasApiKey: false, command, note: workspaceSecretNote },
    { name: "identity-only reconfiguration", captured: true, input: { mem0UserId: "existing-user", mem0AgentId: "existing-agent", mem0AppId: "existing-app" }, upgraded: false, reconfigured: true, hasApiKey: false, command: "mem0 init --api-key <existing-mem0-api-key> --user-id existing-user", note: "mem0 connection identity was reconciled in place." },
    { name: "credential-reference reconfiguration", captured: true, input: { credentialRef: "vault://workspace-secret/SERAI_MEM0_API_KEY" }, upgraded: false, reconfigured: true, hasApiKey: false, command, note: workspaceSecretNote }
  ] as const)("pins $name without changing the existing row", (scenario) => {
    const dataset = createDemoDataset();
    dataset.memoryProviderConnections = [];
    const first = bootstrapMem0Agent({ dataset, ...scope, ...(scenario.captured ? { apiKey } : {}) });
    dataset.memoryProviderConnections.push(first.connection);
    vi.setSystemTime(new Date("2026-10-03T00:01:00.000Z"));
    const result = bootstrapMem0Agent({ dataset, ...scope, ...scenario.input });
    expect(result.connection.id).toBe(first.connection.id);
    expect(result.connection.status).toBe("mem0UserId" in scenario.input ? "owner-claimed" : "owner-claim-pending");
    expect(result.connection.metadata?.rawKeyStored).toBe(scenario.note === workspaceSecretNote);
    expect(result.connection.createdAt).toBe(first.connection.createdAt);
    expect(result.connection.updatedAt).toBe("2026-10-03T00:01:00.000Z");
    expect(result.alreadyBootstrapped).toBeUndefined();
    expect(result.upgraded).toBe(scenario.upgraded || undefined);
    expect(result.reconfigured).toBe(scenario.reconfigured || undefined);
    expect(result.parsedKey).toEqual({
      found: true,
      keyPreview: scenario.hasApiKey || scenario.captured ? "sk-FAK...xxxx" : undefined,
      credentialRef: "credentialRef" in scenario.input ? scenario.input.credentialRef : first.connection.credentialRef ?? "vault://mem0/ws_demo/agent_claude_code",
      note: scenario.note
    });
    // The helper plans a replacement; persistence remains the store's responsibility.
    expect(dataset.memoryProviderConnections).toEqual([first.connection]);
    expect(result.receipt.startedAt).toBe("2026-10-03T00:01:00.000Z");
    expectReceipt(result, "planned", {
      command: scenario.command,
      agentCaller: "claude-code",
      upgraded: scenario.upgraded,
      reconfigured: scenario.reconfigured,
      existingConnectionId: first.connection.id,
      hasApiKey: scenario.hasApiKey
    }, { upgraded: scenario.upgraded, reconfigured: scenario.reconfigured });
  });

  it.each([
    { name: "workspace-global row visible to a project", existingScope: "global", existingProjectId: undefined, requestedProjectId: "proj_serai", matches: false },
    { name: "global row carrying a project id", existingScope: "global", existingProjectId: "proj_serai", requestedProjectId: undefined, matches: false },
    { name: "global row carrying the requested project id", existingScope: "global", existingProjectId: "proj_serai", requestedProjectId: "proj_serai", matches: false },
    { name: "project row in another project", existingScope: "project", existingProjectId: "proj_other", requestedProjectId: "proj_serai", matches: false },
    { name: "exact project row", existingScope: "project", existingProjectId: "proj_serai", requestedProjectId: "proj_serai", matches: true },
    { name: "exact workspace-global row", existingScope: "global", existingProjectId: undefined, requestedProjectId: undefined, matches: true }
  ] as const)("preserves bootstrap exact-scope rules for $name", (scenario) => {
    const dataset = createDemoDataset();
    dataset.memoryProviderConnections = [];
    const first = bootstrapMem0Agent({ dataset, ...scope, apiKey }).connection;
    const existing = { ...first, scope: scenario.existingScope, projectId: scenario.existingProjectId };
    dataset.memoryProviderConnections.push(existing);
    const result = bootstrapMem0Agent({ dataset, ...scope, projectId: scenario.requestedProjectId });
    expect(result.alreadyBootstrapped).toBe(scenario.matches || undefined);
    if (scenario.matches) {
      expect(result.connection).toBe(existing);
    } else {
      expect(result.connection.id).not.toBe(existing.id);
      expect(result.connection.scope).toBe(scenario.requestedProjectId ? "project" : "global");
      expect(result.connection.projectId).toBe(scenario.requestedProjectId);
      expect(result.parsedKey.found).toBe(false);
    }
  });
});

describe("resolveMemoryProviderContext candidate slicing", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-03T00:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    { projectId: "proj_serai", actorId: "agent_codex", limit: 0, expectedIds: [] },
    { projectId: "proj_serai", actorId: "agent_codex", limit: 1, expectedIds: ["global"] },
    { projectId: "proj_serai", actorId: "agent_codex", limit: 3, expectedIds: ["global", "project", "confirmed"] },
    { projectId: "proj_serai", actorId: "agent_codex", limit: -1, expectedIds: [] },
    { projectId: "proj_serai", actorId: "agent_missing", limit: 2, expectedIds: [] },
    { projectId: undefined, actorId: "agent_codex", limit: 2, expectedIds: ["global"] },
    { projectId: "proj_serai", actorId: undefined, limit: 20, expectedIds: ["other-actor", "global", "project", "confirmed"] }
  ])("filters scope and actor before applying $limit to $projectId/$actorId", (input) => {
    const dataset = createDemoDataset();
    const { candidate } = createMem0OffloadCandidate({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      namespace: "workspace.fact",
      subject: "shared fact",
      content: "The hub owns durable memory."
    });
    dataset.memoryOffloadCandidates = [
      { ...candidate, id: "foreign-workspace", workspaceId: "ws_other" },
      { ...candidate, id: "foreign-project", scope: "project", projectId: "proj_other" },
      { ...candidate, id: "other-actor", actorId: "agent_claude_code" },
      { ...candidate, id: "global" },
      { ...candidate, id: "project", scope: "project", projectId: "proj_serai" },
      { ...candidate, id: "confirmed", scope: "project", projectId: "proj_serai", status: "offloaded" }
    ];
    const expected = dataset.memoryOffloadCandidates.filter((item) =>
      item.workspaceId === "ws_demo" &&
      (item.scope === "global" || Boolean(input.projectId && item.projectId === input.projectId)) &&
      (!input.actorId || item.actorId === input.actorId)
    );
    const result = resolveMemoryProviderContext(dataset, { workspaceId: "ws_demo", ...input });
    // Pin the scoped page itself: a negative limit is empty, never Array.slice's tail removal.
    expect(result.offloadCandidates.map((item) => item.id)).toEqual(input.expectedIds);
    expect(result.candidateConversion.totalCount).toBe(expected.length);
    expect(result.candidateConversion.confirmedCount).toBe(expected.filter((item) => item.status === "offloaded").length);
  });

  it("returns no candidates for an empty dataset collection", () => {
    const dataset = createDemoDataset();
    dataset.memoryOffloadCandidates = [];
    expect(resolveMemoryProviderContext(dataset, { workspaceId: "ws_demo" }).offloadCandidates).toEqual([]);
  });

  it.each([undefined, null])("preserves diagnostic fallbacks without accepting a %s provider-context collection", (missing) => {
    const dataset = createDemoDataset();
    Object.assign(dataset, { memoryOffloadCandidates: missing });
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
    expect(mem0.measureMemoryOffloadCandidateAging(dataset, scope)).toEqual({ count: 0, oldestAgeMs: null });
    expect(mem0.measureMemoryOffloadCandidateConversion(dataset, scope)).toEqual({
      totalCount: 0,
      confirmedCount: 0,
      conversionRate: 0
    });
    expect(() => resolveMemoryProviderContext(dataset, scope)).toThrow(TypeError);
    expect(() => resolveMemoryProviderContext(dataset, scope)).toThrow(
      new RegExp(`^Cannot read properties of ${String(missing)} \\(reading 'filter'\\)$`)
    );
  });

  it("narrows candidates by the actor resolved from the requested surface before slicing", () => {
    const dataset = createDemoDataset();
    const actor = dataset.actors.find((item) => item.workspaceId === "ws_demo" && item.surface === "codex")!;
    const { candidate } = createMem0OffloadCandidate({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: actor.id,
      namespace: "project.fact",
      subject: "surface resolution",
      content: "Every surface uses the same scoped memory candidates."
    });
    const otherActor = { ...candidate, id: "other-actor", actorId: "agent_claude_code" };
    const resolvedActor = { ...candidate, id: "resolved-actor" };
    dataset.memoryOffloadCandidates = [otherActor, resolvedActor];
    const result = resolveMemoryProviderContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex",
      limit: 1
    });
    expect(result.offloadCandidates).toEqual([resolvedActor]);
    expect(result.candidateConversion.totalCount).toBe(1);
  });
});

describe("assertMemoryMode", () => {
  it.each(["mem0", "wiki", "hybrid"])("accepts %s", (mode) => {
    expect(assertMemoryMode(mode)).toBe(mode);
  });

  it.each([undefined, null, "", "MEM0", " mem0 ", "other", 0, {}, ["mem0"]])("rejects %j with the exact message", (mode) => {
    expect(() => assertMemoryMode(mode)).toThrow(/^Memory mode must be mem0, wiki, or hybrid\.$/);
  });
});

describe("mergeMem0SearchHits — content dedup stays inside what the recalling viewer can read", () => {
  const now = "2026-05-30T12:00:00.000Z";
  // agent_readonly is owned by user_reader; every hidden row below belongs to someone or somewhere else.
  const reader = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_readonly" };
  const namespace = "project.decision";
  const subject = "rotation window";
  const content = "The signing key rotates on the first Monday of the quarter.";
  const hit = { id: "probe", memory: content, score: 0.8, metadata: { ...reader, namespace, subject } };

  function localDuplicate(overrides: Partial<MemoryRecord>): MemoryRecord {
    return {
      id: "local_duplicate",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      namespace,
      subject,
      content,
      source: "agent",
      confidence: 0.9,
      createdAt: "2026-05-01T00:00:00.000Z",
      ...overrides
    };
  }

  function datasetWith(memory?: MemoryRecord, seatPrivateTo?: string): HubDataset {
    const dataset = createDemoDataset();
    dataset.memories = memory ? [memory] : [];
    if (memory && seatPrivateTo) {
      dataset.resourceMarkings.push(createResourceMarking({
        workspaceId: memory.workspaceId,
        projectId: memory.projectId,
        resourceKind: "memory",
        resourceId: memory.id,
        audience: "seat-private",
        seatOwnerId: seatPrivateTo,
        createdBy: seatPrivateTo,
        now: memory.createdAt
      }));
    }
    return dataset;
  }

  function recall(dataset: HubDataset) {
    const added = mergeMem0SearchHits(dataset, { ...reader, now, hits: [hit] });
    const marking = dataset.resourceMarkings.find((item) => item.resourceKind === "memory" && item.resourceId === "retr_mem0_probe");
    return { added, marking: marking ? { ...marking, id: "<generated>" } : undefined };
  }

  const hiddenDuplicates: Array<[label: string, memory: MemoryRecord, seatPrivateTo?: string]> = [
    ["lives in another workspace", localDuplicate({ workspaceId: "ws_other", projectId: undefined, scope: "global" })],
    ["lives in another workspace under the same project id", localDuplicate({ workspaceId: "ws_other" })],
    ["lives in another project of the same workspace", localDuplicate({ projectId: "proj_avenoxos" })],
    ["is seat-private to another owner", localDuplicate({}), "user_avenox"],
    ["is a seat-private global memory of another owner", localDuplicate({ projectId: undefined, scope: "global" }), "user_avenox"],
    ["has already expired", localDuplicate({ validUntil: "2026-05-30T12:00:00.000Z" })],
    ["was invalidated", localDuplicate({ invalidAt: "2026-05-29T00:00:00.000Z" })],
    ["is not valid yet", localDuplicate({ validAt: "2026-06-30T00:00:00.000Z" })]
  ];

  it.each(hiddenDuplicates)(
    "returns the same recall whether or not an identical memory that %s exists",
    (_label, hidden, seatPrivateTo) => {
      const baseline = recall(datasetWith());
      const dataset = datasetWith(hidden, seatPrivateTo);
      const hiddenBefore = structuredClone(hidden);
      const markingsBefore = structuredClone(dataset.resourceMarkings);

      const observed = recall(dataset);

      // No oracle: the caller sees exactly what it would see if the hidden row did not exist.
      expect(baseline.added).toHaveLength(1);
      expect(observed).toEqual(baseline);
      // No merge into the hidden row: it and its marking are untouched, and the recalled record is
      // a separate row in the caller's own scope, private to the caller's seat owner.
      expect(dataset.memories[0]).toBe(hidden);
      expect(hidden).toEqual(hiddenBefore);
      expect(dataset.resourceMarkings.slice(0, markingsBefore.length)).toEqual(markingsBefore);
      expect(dataset.memories.map((memory) => memory.id)).toEqual(["local_duplicate", "retr_mem0_probe"]);
      expect(observed.added[0]).toMatchObject({ id: "retr_mem0_probe", workspaceId: "ws_demo", projectId: "proj_serai", scope: "project" });
      expect(observed.marking).toMatchObject({ audience: "seat-private", seatOwnerId: "user_reader", workspaceId: "ws_demo", projectId: "proj_serai" });
    }
  );

  it.each([
    ["a project memory in the requested project", localDuplicate({})],
    ["a workspace-global memory", localDuplicate({ projectId: undefined, scope: "global" })],
    ["the viewer's own seat-private memory", localDuplicate({}), "user_reader"]
  ] as Array<[string, MemoryRecord, string?]>)("still suppresses a hit that duplicates %s the viewer can read", (_label, visible, seatPrivateTo) => {
    const dataset = datasetWith(visible, seatPrivateTo);
    const markingCount = dataset.resourceMarkings.length;

    const observed = recall(dataset);

    expect(observed.added).toEqual([]);
    expect(dataset.memories).toEqual([visible]);
    expect(dataset.resourceMarkings).toHaveLength(markingCount);
  });
});

describe("mem0.js public exports", () => {
  it("preserves the complete runtime export name set", async () => {
    expect(Object.keys(await import("../src/mem0.js")).sort()).toEqual(PINNED_MEM0_EXPORTS);
  });
});
