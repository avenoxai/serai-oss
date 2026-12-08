import { describe, expect, it, vi, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEmptyDataset } from "../src/store/in-memory.js";
import { JsonlHubStore } from "../src/store/jsonl.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { enrollAgentInDataset, hashSecret } from "../src/agent-enrollment.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createStarterCatalog, provisionStarterContent } from "../src/starter-content.js";
import { InMemoryHubStore } from "../src/store.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import { POINT_OPERATION_MESSAGES } from "../src/point-operations.js";

afterEach(() => vi.useRealTimers());

describe("native first-run catalog", () => {
  it("enrolls an isolated workspace with an executable bounded native contract read", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-08T00:00:00Z"));
    const dataset = createDemoDataset();
    dataset.tools = [];
    const enrollment = enrollAgentInDataset(dataset, {
      surface: "codex", label: "Local", displayName: "Local",
      tokenHash: hashSecret("sk-FAKE_TEST_TOKEN_catalog"), tokenPreview: "test",
      claimCodeHash: hashSecret("test-claim"), claimCodePreview: "test"
    });
    const tools = dataset.tools.filter(tool => tool.workspaceId === enrollment.provisionalWorkspaceId);
    const tool = tools.find(item => item.name === "hub.get_agent_first_contract");
    expect(tool).toMatchObject({ provider: "native", riskLevel: "read", requiresApproval: false, scope: "global" });
    expect(tools.every(item => !item.projectId && !item.id.includes("demo"))).toBe(true);
    const store = new InMemoryHubStore(dataset);
    const invocation = await invokeToolThroughHub({
      store, toolName: tool!.name, workspaceId: enrollment.provisionalWorkspaceId,
      projectId: enrollment.provisionalProjectId, actorId: enrollment.agentId,
      surface: "codex", toolInput: {}
    });
    expect(invocation.decision).toBe("executed");
    expect(invocation.receipt).toMatchObject({ actorId: enrollment.agentId, status: "executed" });
    expect(store.snapshot().receipts.some(receipt => receipt.id === invocation.receipt.id)).toBe(true);
    const output = invocation.output;
    expect(output).toMatchObject({ primaryDriver: "connected-agent", hubRunsLlm: false });
    expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThan(16_384);
    // Later starter provisioning must preserve the catalog already created by enrollment.
    provisionStarterContent({ dataset, workspaceId: enrollment.provisionalWorkspaceId, actorId: enrollment.agentId });
    expect(new Set(dataset.tools.map(item => item.id)).size).toBe(dataset.tools.length);
  });

  it("uses the same native read schema for starter and demo catalogs", () => {
    const dataset = createDemoDataset();
    const starter = createStarterCatalog("ws_fresh", { now: "2026-09-08T00:00:00Z" });
    const tool = starter.toolCatalog.find(item => item.name === "hub.get_agent_first_contract");
    expect(tool).toBeDefined();
    expect(tool?.inputSchema).toEqual(dataset.tools.find(item => item.name === tool?.name)?.inputSchema);
    expect(tool?.workspaceId).toBe("ws_fresh");
  });
});


describe.each(["jsonl", "sqlite"] as const)("durable first-run catalog (%s)", mode => {
  it("retains native tools and an executed governed receipt across close/reopen", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-09T00:00:00Z"));
    const dir = mkdtempSync(join(tmpdir(), "serai-native-durable-"));
    const stores: Array<JsonlHubStore | SqliteHubStore> = [];
    function open() {
      const store = mode === "jsonl"
        ? new JsonlHubStore(createEmptyDataset(), join(dir, "store.jsonl"))
        : new SqliteHubStore(createEmptyDataset(), join(dir, "store.sqlite"));
      stores.push(store);
      return store;
    }
    function close() {
      for (const store of stores.splice(0)) if (store instanceof SqliteHubStore) store.close();
    }
    try {
      const writer = open();
      const enrollment = await writer.enrollAgent({
        surface: "codex", label: "Local", displayName: "Local",
        tokenHash: hashSecret("sk-FAKE_TEST_TOKEN_durable"), tokenPreview: "test",
        claimCodeHash: hashSecret("test-claim"), claimCodePreview: "test"
      });
      close();
      const reader = open();
      const tools = reader.snapshot().tools;
      expect(tools.map(tool => tool.name)).toEqual(expect.arrayContaining([
        "hub.get_context", "hub.get_agent_first_contract", "hub.record_memory"
      ]));
      expect(tools.find(tool => tool.name === "hub.record_memory")).toMatchObject({
        workspaceId: enrollment.provisionalWorkspaceId, scope: "global",
        provider: "native", riskLevel: "write", requiresApproval: true
      });
      const invocation = await invokeToolThroughHub({
        store: reader, toolName: "hub.get_agent_first_contract",
        workspaceId: enrollment.provisionalWorkspaceId, projectId: enrollment.provisionalProjectId,
        actorId: enrollment.agentId, surface: "codex", toolInput: {}
      });
      expect(invocation.decision).toBe("executed");
      expect(invocation.output).toMatchObject({ primaryDriver: "connected-agent", hubRunsLlm: false });
      close();
      expect(open().snapshot().receipts).toEqual(expect.arrayContaining([expect.objectContaining({
        id: invocation.receipt.id, status: "executed", actorId: enrollment.agentId,
        workspaceId: enrollment.provisionalWorkspaceId, projectId: enrollment.provisionalProjectId
      })]));
    } finally {
      close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves retryable point failures and nullable resolver errors for malformed enrollment state", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-09T00:00:00Z"));
    const dir = mkdtempSync(join(tmpdir(), "serai-native-point-failure-"));
    const seed = createEmptyDataset();
    const tokenHash = hashSecret("sk-FAKE_TEST_TOKEN_point_failure");
    const enrolled = enrollAgentInDataset(seed, {
      surface: "codex", label: "Legacy", displayName: "Legacy", tokenHash, tokenPreview: "test",
      claimCodeHash: hashSecret("legacy-claim"), claimCodePreview: "test"
    });
    // Simulate a malformed legacy projection, using actual dataset resolution.
    const actor = seed.actors.find(item => item.id === enrolled.agentId)!;
    Reflect.deleteProperty(actor, "capabilities");
    const store = mode === "jsonl"
      ? new JsonlHubStore(seed, join(dir, "store.jsonl"))
      : new SqliteHubStore(seed, join(dir, "store.sqlite"));
    try {
      const result = await store.resolveAgentEnrollmentPoint(tokenHash);
      expect(result).toEqual({
        state: "unavailable", retryable: true,
        failure: `${POINT_OPERATION_MESSAGES.enrollmentUnavailable} agent.capabilities is not iterable`
      });
      await expect(store.resolveAgentEnrollment(tokenHash)).rejects.toThrow(/^agent.capabilities is not iterable$/);
    } finally {
      if (store instanceof SqliteHubStore) store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["point-only", "point-then-ordinary"] as const)(
    "persists legacy repair, native execution and receipts after %s resolution",
    async sequence => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-09-09T00:00:00Z"));
      const dir = mkdtempSync(join(tmpdir(), "serai-native-point-upgrade-"));
      const seed = createEmptyDataset();
      const tokenHash = hashSecret("sk-FAKE_TEST_TOKEN_point_upgrade");
      const enrolled = enrollAgentInDataset(seed, {
        surface: "codex", label: "Legacy", displayName: "Legacy", tokenHash, tokenPreview: "test",
        claimCodeHash: hashSecret("legacy-claim"), claimCodePreview: "test"
      });
      seed.tools = [];
      const open = () => mode === "jsonl"
        ? new JsonlHubStore(seed, join(dir, "store.jsonl"))
        : new SqliteHubStore(seed, join(dir, "store.sqlite"));
      let store = open();
      try {
        expect(await store.resolveAgentEnrollmentPoint(hashSecret("sk-FAKE_TEST_TOKEN_unknown")))
          .toEqual({ state: "absent" });
        expect(store.snapshot().tools).toHaveLength(0);
        vi.setSystemTime(new Date("2026-09-09T01:00:00Z"));
        const point = await store.resolveAgentEnrollmentPoint(tokenHash);
        expect(point).toMatchObject({ state: "found", value: {
          enrollmentId: enrolled.enrollment.id, agentId: enrolled.agentId,
          workspaceId: enrolled.provisionalWorkspaceId, projectId: enrolled.provisionalProjectId
        } });
        expect(store.snapshot().tools).toHaveLength(3);
        if (sequence === "point-then-ordinary") {
          expect(await store.resolveAgentEnrollment(tokenHash)).toEqual(point.value);
        }
        if (store instanceof SqliteHubStore) store.close();
        store = open();
        expect(store.snapshot().tools.map(tool => tool.name).sort()).toEqual([
          "hub.get_agent_first_contract", "hub.get_context", "hub.record_memory"
        ]);
        expect(store.snapshot().agentEnrollments.find(item => item.id === enrolled.enrollment.id))
          .toMatchObject({ lastUsedAt: "2026-09-09T01:00:00.000Z" });
        expect(store.snapshot().tools.find(tool => tool.name === "hub.record_memory")).toMatchObject({
          workspaceId: enrolled.provisionalWorkspaceId, riskLevel: "write", requiresApproval: true
        });
        const invocation = await invokeToolThroughHub({
          store, toolName: "hub.get_agent_first_contract",
          workspaceId: enrolled.provisionalWorkspaceId, projectId: enrolled.provisionalProjectId,
          actorId: enrolled.agentId, surface: "codex", toolInput: {}
        });
        expect(invocation.decision).toBe("executed");
        expect(invocation.output).toMatchObject({ primaryDriver: "connected-agent", hubRunsLlm: false });
        if (store instanceof SqliteHubStore) store.close();
        store = open();
        expect(store.snapshot().receipts.find(receipt => receipt.id === invocation.receipt.id)).toMatchObject({
          status: "executed", actorId: enrolled.agentId,
          workspaceId: enrolled.provisionalWorkspaceId, projectId: enrolled.provisionalProjectId
        });
      } finally {
        if (store instanceof SqliteHubStore) store.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  it.each(["ordinary", "point-only", "point-then-ordinary"] as const)(
    "repairs missing legacy rows once without replacing operator edits or disables via %s",
    async sequence => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-09T00:00:00Z"));
    const dir = mkdtempSync(join(tmpdir(), "serai-native-upgrade-"));
    const seed = createEmptyDataset();
    const tokenHash = hashSecret("sk-FAKE_TEST_TOKEN_legacy");
    const enrolled = enrollAgentInDataset(seed, {
      surface: "codex", label: "Legacy", displayName: "Legacy", tokenHash, tokenPreview: "test",
      claimCodeHash: hashSecret("legacy-claim"), claimCodePreview: "test"
    });
    // A pre-upgrade store with one operator-managed native entry under its own id.
    const edited = { ...seed.tools.find(tool => tool.name === "hub.get_context")!,
      id: "operator-context", description: "Operator policy", status: "disabled" as const };
    const renamed = { ...seed.tools.find(tool => tool.name === "hub.get_agent_first_contract")!,
      name: "hub.operator_contract", description: "Operator renamed route" };
    seed.tools = [edited, renamed];
    const open = () => mode === "jsonl"
      ? new JsonlHubStore(seed, join(dir, "store.jsonl"))
      : new SqliteHubStore(seed, join(dir, "store.sqlite"));
    let store = open();
    try {
      const resolve = () => sequence === "ordinary"
        ? store.resolveAgentEnrollment(tokenHash)
        : store.resolveAgentEnrollmentPoint(tokenHash);
      await resolve();
      expect(store.snapshot().tools).toHaveLength(3);
      expect(store.snapshot().tools.find(tool => tool.name === "hub.get_context")).toEqual(edited);
      expect(store.snapshot().tools.find(tool => tool.id === renamed.id)).toEqual(renamed);
      if (sequence === "point-then-ordinary") await store.resolveAgentEnrollment(tokenHash);
      else await resolve();
      expect(store.snapshot().tools).toHaveLength(3);
      if (store instanceof SqliteHubStore) store.close();
      store = open();
      expect(store.snapshot().tools).toHaveLength(3);
      expect(store.snapshot().tools.find(tool => tool.name === "hub.get_context")).toEqual(edited);
      expect(store.snapshot().tools.find(tool => tool.id === renamed.id)).toEqual(renamed);
      expect(store.snapshot().tools.every(tool => tool.workspaceId === enrolled.provisionalWorkspaceId)).toBe(true);
    } finally {
      if (store instanceof SqliteHubStore) store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
