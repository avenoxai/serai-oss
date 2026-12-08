import { describe, expect, it, vi } from "vitest";
import { buildAgentFirstContract, resolveAgentFirstContract } from "../src/agent-first.js";
import { buildContextBundle } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { setJevConsentOnStore } from "../src/jev/consent.js";
import { JEV_DISCLOSURE_VERSION } from "../src/jev/disclosure.js";
import { workspaceJevScorerEnabled } from "../src/modes.js";
import { sha256 } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { executeNative } from "../src/tool-executors/native-dispatch.js";
import type { ToolExecutionInput } from "../src/tool-executors.js";

describe("buildAgentFirstContract", () => {
  it("makes the connected agent the primary driver and forbids hub LLM execution", () => {
    const contract = buildAgentFirstContract({
      surface: "codex",
      actorId: "agent_codex",
      projectId: "proj_serai"
    });

    expect(contract.primaryDriver).toBe("connected-agent");
    expect(contract.hubRunsLlm).toBe(false);
    expect(contract.hubLlmExecutionMode).toBe("none");
    expect(contract.policy.agentDrivesPlanning).toBe(true);
    expect(contract.policy.hubExecutesLlmCalls).toBe(false);
    expect(contract.prohibitedHubBehaviors.join(" ")).toContain("No proprietary agent");
  });

  it("delegates only memory quality to mem0 while keeping hub custody and policy", () => {
    const contract = buildAgentFirstContract();

    expect(contract.delegatedIntelligence).toEqual([
      expect.objectContaining({
        provider: "mem0",
        purpose: "memory-quality"
      })
    ]);
    expect(contract.policy.mem0OnlyDelegatedIntelligence).toBe(true);
    expect(contract.policy.credentialsStayInHub).toBe(true);
  });

  it("keeps authority in the hub while external agents drive reasoning and mutations", () => {
    const contract = buildAgentFirstContract();

    expect(contract.policy.hubAutonomyForbidden).toBe(true);
    expect(contract.policy.agentMustIdentify).toBe(true);
    expect(contract.policy.toolsRequireHubRoute).toBe(true);
    expect(contract.policy.receiptsRequired).toBe(true);
    expect(contract.hubResponsibilities.join(" ")).toContain("identity, project/global boundaries, and seat permissions");
    expect(contract.hubResponsibilities.join(" ")).toContain("credentials, mem0 API keys");
    expect(contract.hubResponsibilities.join(" ")).toContain("append-only versions and checkpoints");
    expect(contract.prohibitedHubBehaviors).toContain("No proprietary agent, planner, or background LLM worker inside Serai.");
    expect(contract.prohibitedHubBehaviors).toContain("No autonomous hub mutation without a connected actor, permission check, version, and receipt.");
  });

  it("requires routes agents use to operate the hub instead of bypassing it", () => {
    const contract = buildAgentFirstContract();

    expect(contract.requiredAgentRoutes).toEqual(
      expect.arrayContaining([
        "hub_session_start",
        "hub_identify_agent",
        "hub_get_agent_first_contract",
        "hub_get_context_frame",
        "hub_list_documents",
        "hub_get_document_lines",
        "hub_patch_document_lines",
        "hub_get_document_history",
        "hub_restore_document_revision",
        "hub_list_tools",
        "hub_record_receipt",
        "hub_record_resource_version",
        "hub_evaluate_skill_forge"
      ])
    );
    expect(contract.managedResourceKinds).toEqual(
      expect.arrayContaining(["memory", "memory-provider", "skill", "context-source", "document", "mcp-connection", "integration", "tool"])
    );
  });
});

describe("resolveAgentFirstContract (P2.R4 warm short-circuit)", () => {
  const scope = { surface: "codex" as const, actorId: "agent_codex", projectId: "proj_serai" };

  it("cold call (no knownContractHash) includes the full contract", () => {
    const result = resolveAgentFirstContract(scope);
    expect(result.contractStatus).toBe("included");
    expect(typeof result.contractHash).toBe("string");
    expect(result.contractHash.length).toBeGreaterThan(0);
    // Discriminated union: the contract body is present on a non-"known" result.
    if (result.contractStatus === "known") throw new Error("expected included");
    expect(result.agentFirst.primaryDriver).toBe("connected-agent");
    // The hash matches a direct hash of the built contract (no hidden wrapping).
    expect(result.agentFirst.hubRunsLlm).toBe(false);
  });

  it("warm call with the matching hash omits the contract body (status known)", () => {
    const cold = resolveAgentFirstContract(scope);
    const warm = resolveAgentFirstContract({ ...scope, knownContractHash: cold.contractHash });
    expect(warm.contractStatus).toBe("known");
    expect(warm.contractHash).toBe(cold.contractHash);
    expect(warm).not.toHaveProperty("agentFirst");
  });

  it("stale hash returns the full contract with status changed", () => {
    const result = resolveAgentFirstContract({ ...scope, knownContractHash: "deadbeef-not-a-real-hash" });
    expect(result.contractStatus).toBe("changed");
    if (result.contractStatus === "known") throw new Error("expected changed");
    expect(result.agentFirst.primaryDriver).toBe("connected-agent");
    expect(result.contractHash).not.toBe("deadbeef-not-a-real-hash");
  });

  it("is deterministic: two identical calls produce the same hash", () => {
    const a = resolveAgentFirstContract(scope);
    const b = resolveAgentFirstContract(scope);
    expect(a.contractHash).toBe(b.contractHash);
  });

  it("different scope yields a different hash (warm omission is per surface/actor/project)", () => {
    const base = resolveAgentFirstContract(scope);
    const otherActor = resolveAgentFirstContract({ ...scope, actorId: "agent_claude_code" });
    const otherProject = resolveAgentFirstContract({ ...scope, projectId: "proj_other" });
    expect(otherActor.contractHash).not.toBe(base.contractHash);
    expect(otherProject.contractHash).not.toBe(base.contractHash);
  });

  it("ctx·A5: a warm call with knownAgentFirstHash omits the body (status known)", () => {
    const cold = resolveAgentFirstContract(scope);
    const warm = resolveAgentFirstContract({ ...scope, knownAgentFirstHash: cold.contractHash });
    expect(warm.contractStatus).toBe("known");
    expect(warm.contractHash).toBe(cold.contractHash);
    expect(warm).not.toHaveProperty("agentFirst");
  });

  it("ctx·A5: knownAgentFirstHash suppresses even when a stale frame-shaped knownContractHash is also sent", () => {
    const cold = resolveAgentFirstContract(scope);
    const warm = resolveAgentFirstContract({ ...scope, knownAgentFirstHash: cold.contractHash, knownContractHash: "frame-hash-not-the-agent-first-hash" });
    expect(warm.contractStatus).toBe("known");
  });

  it("ctx·A5: legacy knownContractHash still suppresses as a one-release fallback", () => {
    const cold = resolveAgentFirstContract(scope);
    const warm = resolveAgentFirstContract({ ...scope, knownContractHash: cold.contractHash });
    expect(warm.contractStatus).toBe("known");
    expect(warm.contractHash).toBe(cold.contractHash);
  });
});

describe("the served contract derives the typed-scorer admission from workspace consent (issue-42)", () => {
  // sha256 of the contract `main` (0b4222124, before the Jev substrate) served for these inputs,
  // computed from that build. Off must stay byte-identical to it, for every surface/actor/project.
  const MAIN_CONTRACT_HASHES: ReadonlyArray<readonly [Parameters<typeof buildAgentFirstContract>[0], string]> = [
    [undefined, "c3eb6eba9ae893b03fafb741f4c243ea64efa97cba3486c5b9f0b542e10e410c"],
    [{ surface: "mcp", actorId: "agent_codex", projectId: "proj_serai" }, "c204fe160da3f4f9f2d7eff65240ed5deb248df7d885eb6a815e97eab6503378"],
    [{ surface: "claude-code", actorId: "agent_claude_code" }, "3ce01a76bc7f0ed9fb3637c79c3257b37278a34266f053a0c80f9c1d6be686ea"]
  ];

  it.each(MAIN_CONTRACT_HASHES)("off is byte-identical to main for %j", (input, mainHash) => {
    expect(sha256(buildAgentFirstContract(input))).toBe(mainHash);
    expect(sha256(buildAgentFirstContract({ ...input, typedScorerEnabled: false }))).toBe(mainHash);
    expect(resolveAgentFirstContract({ ...input, typedScorerEnabled: false }).contractHash).toBe(mainHash);
  });

  it("on names the scorer as a delegated provider and states the shadow execution mode honestly", () => {
    const contract = buildAgentFirstContract({ surface: "mcp", actorId: "agent_codex", typedScorerEnabled: true });
    expect(contract.hubRunsLlm).toBe(false);
    // No boolean is left saying "no inference" while the hub may call a hosted model.
    expect(contract.policy.hubExecutesLlmCalls).toBe(true);
    expect(contract.hubLlmExecutionMode).toBe("opt-in-shadow-numeric-scorer");
    expect(contract.policy.mem0OnlyDelegatedIntelligence).toBe(false);
    expect(contract.delegatedIntelligence.map((entry) => [entry.provider, entry.purpose])).toEqual([
      ["mem0", "memory-quality"],
      ["typesafe-jev", "shadow-numeric-scoring"]
    ]);
    const boundary = contract.delegatedIntelligence[1]!.boundary;
    for (const claim of ["model inference", "numbers only", "shadow", "never gate", "jev-1.13.0", "owner or admin"]) expect(boundary).toContain(claim);
    expect(contract.prohibitedHubBehaviors.at(-1)).toMatch(/never evidence of safety/);
    expect(contract.notes.at(-1)).toMatch(/hosted model inference \(hubExecutesLlmCalls is true\)/);
    // Honest dark (review F3, prland-0923): the note says where the arm cannot run, and the
    // boundary does not claim answers are recorded everywhere.
    expect(contract.notes.at(-1)).toMatch(/Nothing is sent or recorded on a backend whose ledger is windowed \(the hosted Supabase backend today\) or without a workspace-scoped JEV_API_KEY/);
    expect(contract.notes.at(-1)).toMatch(/hub jev-consent status/);
    expect(boundary).toMatch(/Where the arm can run, its answers are recorded in shadow/);
  });

  it("a consent change changes the contract hash, so a warm agent is re-sent the contract", () => {
    const off = resolveAgentFirstContract({ surface: "cli" });
    const on = resolveAgentFirstContract({ surface: "cli", typedScorerEnabled: true, knownAgentFirstHash: off.contractHash });
    expect(on.contractStatus).toBe("changed");
    expect(on.contractHash).not.toBe(off.contractHash);
  });

  it("the context bundle serves the contract from the dataset's real consent", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-09-21T00:00:00.000Z"));
    try {
      const store = new InMemoryHubStore(createDemoDataset());
      const scope = { workspaceId: "ws_demo", actorId: "agent_codex" };
      expect(buildContextBundle(store.snapshot(), { ...scope, projectId: "proj_serai", surface: "codex", task: "t" }).agentFirst.hubLlmExecutionMode).toBe("none");
      await setJevConsentOnStore(store, async () => undefined, { ...scope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
      expect(workspaceJevScorerEnabled(store.snapshot(), "ws_demo")).toBe(true);
      expect(buildContextBundle(store.snapshot(), { ...scope, projectId: "proj_serai", surface: "codex", task: "t" }).agentFirst.hubLlmExecutionMode).toBe("opt-in-shadow-numeric-scorer");
      await setJevConsentOnStore(store, async () => undefined, { ...scope, enabled: false });
      expect(buildContextBundle(store.snapshot(), { ...scope, projectId: "proj_serai", surface: "codex", task: "t" }).agentFirst.hubLlmExecutionMode).toBe("none");
    } finally {
      vi.useRealTimers();
    }
  });

  // Review finding F5 (prland-0923): the native `hub.get_agent_first_contract` executor passes the
  // consent as an optional argument; pin it so dropping the read turns this red.
  it("the native hub.get_agent_first_contract executor serves the dataset's real consent", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-09-21T00:00:00.000Z"));
    try {
      const store = new InMemoryHubStore(createDemoDataset());
      const scope = { workspaceId: "ws_demo", actorId: "agent_codex" };
      const native = async () => await executeNative({
        dataset: store.snapshot(), ...scope, projectId: "proj_serai", surface: "codex",
        tool: { name: "hub.get_agent_first_contract" } as ToolExecutionInput["tool"], toolInput: {}, executorBackend: "direct"
      } as ToolExecutionInput) as { hubLlmExecutionMode: string; policy: { hubExecutesLlmCalls: boolean } };
      expect((await native()).hubLlmExecutionMode).toBe("none");
      await setJevConsentOnStore(store, async () => undefined, { ...scope, enabled: true, acknowledgement: JEV_DISCLOSURE_VERSION });
      const on = await native();
      expect(on.hubLlmExecutionMode).toBe("opt-in-shadow-numeric-scorer");
      expect(on.policy.hubExecutesLlmCalls).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
