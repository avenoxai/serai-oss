import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryHubStore,
  createDemoDataset,
  finalizeClaimedHostCommandExecution,
  invokeToolThroughHub,
  sha256,
  stableJson,
  type EnrichedToolInvocationResult,
  type HostCommandExecutionResultV0,
  type HostCommandRuntimeAdapterV0,
  type HostCommandScopeV0,
  type NormalizedHostCommandDescriptorV0
} from "@serai/core";
import { executeHostCommandInvocationResult } from "../src/handlers/host-command.js";

const scope: HostCommandScopeV0 = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex",
  sessionId: "session_host_command_envelope"
};

const request = {
  version: 0 as const,
  command: "gh",
  argv: ["api", "repos/example/demo"],
  credentialRefs: {
    token: { kind: "vault" as const, ref: "vault://github/host-command-envelope" as const }
  }
};

type HostInvocationResult = EnrichedToolInvocationResult & { status?: string; resumeHandle?: string };
type ExecutionScript =
  | { kind: "return"; result: HostCommandExecutionResultV0 }
  | { kind: "throw" }
  | { kind: "reject-finalize"; store: InMemoryHubStore };

function scriptedAdapter(input: {
  execution?: ExecutionScript;
  hostId?: () => string | Promise<string>;
} = {}): HostCommandRuntimeAdapterV0 {
  const argv = ["api", "repos/example/demo"];
  const descriptor: NormalizedHostCommandDescriptorV0 = {
    version: 0,
    resolverId: "gh-v1",
    hostId: "host-envelope-test",
    executablePath: "/opt/gh",
    executableSha256: "a".repeat(64),
    argv,
    argvHash: sha256(argv),
    boundFiles: [],
    credentials: [{
      slot: "token",
      targetEnv: "GH_TOKEN",
      sourceKind: "vault",
      sourceRefHash: sha256({ kind: "vault", source: request.credentialRefs.token.ref })
    }],
    timeoutMs: 20_000,
    outputLimitBytes: 65_536,
    riskLevel: "read",
    inspection: { readOnly: true }
  };
  return {
    hostId: input.hostId ?? (async () => descriptor.hostId),
    normalize: async () => ({
      descriptor,
      descriptorHash: sha256(descriptor),
      canonicalJson: stableJson(descriptor)
    }),
    executeClaimed: async (claim) => {
      const script = input.execution ?? {
        kind: "return" as const,
        result: { durationMs: 2, exitCode: 0, stdout: "sanitized stdout" }
      };
      if (script.kind === "throw") throw new Error("scripted adapter failure");
      if (script.kind === "reject-finalize") {
        const finalized = finalizeClaimedHostCommandExecution({
          store: script.store,
          scope,
          ticketId: claim.ticketId,
          claimSecret: claim.claimSecret,
          inputHash: claim.descriptorHash,
          result: { durationMs: 1, exitCode: 0, stdout: "first sanitized result" }
        });
        if (finalized.status !== "finalized") throw new Error("failed to prime finalization mismatch");
        return { durationMs: 2, exitCode: 0, stdout: "different sanitized result" };
      }
      return script.result;
    }
  };
}

function createStore(): InMemoryHubStore {
  return new InMemoryHubStore(createDemoDataset());
}

async function issueApprovedTicket(input: {
  store: InMemoryHubStore;
  adapter: HostCommandRuntimeAdapterV0;
  scope?: HostCommandScopeV0;
}): Promise<HostInvocationResult> {
  const issuingScope = input.scope ?? scope;
  const pending = await invokeToolThroughHub({
    store: input.store,
    ...issuingScope,
    hostCommand: request
  }, { hostCommandAdapter: input.adapter });
  if (pending.decision !== "needs_approval" || !pending.approval || !pending.resumeHandle) {
    throw new Error("expected host command approval");
  }
  input.store.decideApproval({
    ...issuingScope,
    approvalId: pending.approval.id,
    decision: "approved",
    decidedBy: "user_avenox",
    reason: "approve envelope equivalence fixture",
    ownerOverride: true
  });
  const resumed = await invokeToolThroughHub({
    store: input.store,
    ...issuingScope,
    resumeHandle: pending.resumeHandle
  }, { hostCommandAdapter: input.adapter });
  if (!("decision" in resumed) || resumed.decision !== "host_execution_ticket" || !resumed.hostCommandTicket) {
    throw new Error("expected host command execution ticket");
  }
  return resumed;
}

async function pendingApprovalEnvelope(): Promise<HostInvocationResult> {
  const store = createStore();
  const adapter = scriptedAdapter();
  const pending = await invokeToolThroughHub({ store, ...scope, hostCommand: request }, { hostCommandAdapter: adapter });
  if (pending.decision !== "needs_approval") throw new Error("expected pending approval");
  return pending;
}

function normalizeVolatile(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeVolatile);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, normalizeVolatile(entry)]));
  }
  if (typeof value !== "string") return value;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    return "<uuid>";
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return "<timestamp>";
  if (/^[0-9a-f]{64}$/i.test(value)) return "<sha256>";
  return value;
}

function serializedEnvelope(value: unknown): string {
  return stableJson(normalizeVolatile(value));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-07-31T12:00:00.000Z"));
  process.env.SERAI_HOST_COMMAND_ENABLED = "1";
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.SERAI_HOST_COMMAND_ENABLED;
});

describe("CLI host-command envelope equivalence", () => {
  it.each([
    {
      name: "ticket has session and run while resume omits both",
      issuingScope: { ...scope, runId: "run_approval_demo" },
      executingScope: {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        surface: scope.surface
      }
    },
    {
      name: "ticket omits session and run while resume supplies both",
      issuingScope: {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        surface: scope.surface
      },
      executingScope: { ...scope, runId: "run_approval_demo" }
    }
  ])("keeps the pre-repoint envelope when $name", async ({ issuingScope, executingScope }) => {
    const matchingStore = createStore();
    const matchingAdapter = scriptedAdapter();
    const matchingResult = await issueApprovedTicket({
      store: matchingStore,
      adapter: matchingAdapter,
      scope: issuingScope
    });
    const matchingEnvelope = await executeHostCommandInvocationResult({
      result: matchingResult,
      store: matchingStore,
      scope: issuingScope,
      adapter: matchingAdapter
    });

    const resumeStore = createStore();
    const resumeAdapter = scriptedAdapter();
    const resumeResult = await issueApprovedTicket({
      store: resumeStore,
      adapter: resumeAdapter,
      scope: issuingScope
    });
    const resumeEnvelope = await executeHostCommandInvocationResult({
      result: resumeResult,
      store: resumeStore,
      scope: executingScope,
      adapter: resumeAdapter
    });

    expect(resumeEnvelope).toMatchObject({ decision: "executed", status: "resumed" });
    expect(serializedEnvelope(resumeEnvelope)).toBe(serializedEnvelope(matchingEnvelope));
  });

  it("pins every caller-visible claim class as byte-exact stable JSON", async () => {
    const executedStore = createStore();
    const executedAdapter = scriptedAdapter();
    const executedResult = await issueApprovedTicket({ store: executedStore, adapter: executedAdapter });

    const failedStore = createStore();
    const failedAdapter = scriptedAdapter({
      execution: { kind: "return", result: { durationMs: 3, exitCode: 7, stderr: "sanitized stderr" } }
    });
    const failedResult = await issueApprovedTicket({ store: failedStore, adapter: failedAdapter });

    const rejectedStore = createStore();
    const rejectedAdapter = scriptedAdapter({ hostId: async () => "host-envelope-mismatch" });
    const rejectedResult = await issueApprovedTicket({ store: rejectedStore, adapter: rejectedAdapter });

    const scopeStore = createStore();
    const scopeAdapter = scriptedAdapter();
    const scopeResult = await issueApprovedTicket({ store: scopeStore, adapter: scopeAdapter });

    const throwStore = createStore();
    const throwAdapter = scriptedAdapter({ execution: { kind: "throw" } });
    const throwResult = await issueApprovedTicket({ store: throwStore, adapter: throwAdapter });

    const finalizeStore = createStore();
    const finalizeAdapter = scriptedAdapter({ execution: { kind: "reject-finalize", store: finalizeStore } });
    const finalizeResult = await issueApprovedTicket({ store: finalizeStore, adapter: finalizeAdapter });

    const unavailableStore = createStore();
    const unavailableAdapter = scriptedAdapter();
    const unavailableResult = await issueApprovedTicket({ store: unavailableStore, adapter: unavailableAdapter });

    const hostIdStore = createStore();
    const hostIdAdapter = scriptedAdapter({ hostId: async () => { throw new Error("adapter unavailable"); } });
    const hostIdResult = await issueApprovedTicket({ store: hostIdStore, adapter: hostIdAdapter });

    const needsApproval = await pendingApprovalEnvelope();
    const pendingPassthrough = await executeHostCommandInvocationResult({
      result: unavailableResult,
      store: unavailableStore,
      scope,
      adapter: undefined
    });

    const envelopes = {
      claimed_executed: serializedEnvelope(await executeHostCommandInvocationResult({
        result: executedResult,
        store: executedStore,
        scope,
        adapter: executedAdapter
      })),
      claimed_failed_receipt: serializedEnvelope(await executeHostCommandInvocationResult({
        result: failedResult,
        store: failedStore,
        scope,
        adapter: failedAdapter
      })),
      claim_rejected: serializedEnvelope(await executeHostCommandInvocationResult({
        result: rejectedResult,
        store: rejectedStore,
        scope,
        adapter: rejectedAdapter
      })),
      scope_mismatch: serializedEnvelope(await executeHostCommandInvocationResult({
        result: scopeResult,
        store: scopeStore,
        scope: { ...scope, actorId: "agent_other" },
        adapter: scopeAdapter
      })),
      execute_claimed_throw: serializedEnvelope(await executeHostCommandInvocationResult({
        result: throwResult,
        store: throwStore,
        scope,
        adapter: throwAdapter
      })),
      finalize_rejected: serializedEnvelope(await executeHostCommandInvocationResult({
        result: finalizeResult,
        store: finalizeStore,
        scope,
        adapter: finalizeAdapter
      })),
      adapter_absent: serializedEnvelope(pendingPassthrough),
      adapter_host_id_unavailable: serializedEnvelope(await executeHostCommandInvocationResult({
        result: hostIdResult,
        store: hostIdStore,
        scope,
        adapter: hostIdAdapter
      })),
      pending_passthrough: serializedEnvelope(await executeHostCommandInvocationResult({
        result: pendingPassthrough as unknown as HostInvocationResult,
        store: unavailableStore,
        scope,
        adapter: unavailableAdapter
      })),
      needs_approval_passthrough: serializedEnvelope(await executeHostCommandInvocationResult({
        result: needsApproval,
        store: createStore(),
        scope,
        adapter: scriptedAdapter()
      }))
    };

    expect(JSON.parse(envelopes.claimed_failed_receipt)).toMatchObject({
      decision: "failed",
      receipt: { status: "failed" },
      output: { code: "CONNECTOR_CALL_FAILED", retryable: false, doNotRetrySameRoute: true }
    });

    expect(stableJson(envelopes)).toMatchInlineSnapshot(`"{"adapter_absent":"{\\"code\\":\\"host_command_ticket_pending\\",\\"decision\\":\\"failed\\",\\"enrichment\\":{\\"budget\\":{\\"allowPaidPrewarm\\":false,\\"contextTokenBudget\\":0,\\"hardLatencyMs\\":0,\\"maxPrewarmTools\\":0,\\"mode\\":\\"off\\",\\"paidPrewarmBudget\\":0,\\"softLatencyMs\\":0},\\"budgetReport\\":{\\"elapsedMs\\":0,\\"hardExceeded\\":false,\\"hardLatencyMs\\":0,\\"softExceeded\\":false,\\"softLatencyMs\\":0},\\"cache\\":{\\"key\\":\\"<sha256>\\",\\"resourceVersionHead\\":\\"<sha256>\\"},\\"components\\":{\\"approver\\":{\\"facet\\":\\"approver\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"checkpoint\\":{\\"facet\\":\\"checkpoint\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"context\\":{\\"facet\\":\\"context\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"pattern\\":{\\"facet\\":\\"pattern\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"prewarm\\":{\\"facet\\":\\"prewarm\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"provenance\\":{\\"facet\\":\\"provenance\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"skill\\":{\\"facet\\":\\"skill\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"tone\\":{\\"facet\\":\\"tone\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"}},\\"mode\\":\\"off\\",\\"omissions\\":[],\\"requested\\":false,\\"status\\":\\"skipped\\",\\"trace\\":{\\"completedAt\\":\\"<timestamp>\\",\\"startedAt\\":\\"<timestamp>\\",\\"steps\\":[]},\\"traceId\\":\\"<uuid>\\"},\\"inputHash\\":\\"<sha256>\\",\\"inspection\\":{\\"actorId\\":\\"agent_codex\\",\\"createdAt\\":\\"<timestamp>\\",\\"id\\":\\"<uuid>\\",\\"inputHash\\":\\"<sha256>\\",\\"projectId\\":\\"proj_serai\\",\\"results\\":[],\\"scope\\":\\"project\\",\\"sessionId\\":\\"session_host_command_envelope\\",\\"summary\\":{\\"hasCredentialExposure\\":false,\\"hasDestructiveShell\\":false,\\"hasGitHistory\\":false,\\"hasInspectorError\\":false,\\"hasPromptInjection\\":false,\\"hasRepetition\\":false,\\"hasUnknownEgress\\":false,\\"maxSeverity\\":\\"info\\",\\"receiptCoverage\\":{\\"basis\\":\\"retained-records\\",\\"complete\\":true,\\"observedSpan\\":{\\"from\\":\\"<timestamp>\\",\\"to\\":\\"<timestamp>\\"}},\\"recommendedAction\\":\\"allow\\",\\"resultCount\\":0},\\"surface\\":\\"codex\\",\\"toolId\\":\\"host.command.gh-v1\\",\\"toolName\\":\\"host.command.gh-v1\\",\\"workspaceId\\":\\"ws_demo\\"},\\"reason\\":\\"host_command_runtime_unavailable\\",\\"receipt\\":{\\"id\\":\\"<uuid>\\",\\"inputHash\\":\\"<sha256>\\",\\"outputHash\\":\\"<sha256>\\",\\"receiptHash\\":\\"<sha256>\\",\\"riskLevel\\":\\"read\\",\\"startedAt\\":\\"<timestamp>\\",\\"status\\":\\"planned\\",\\"toolName\\":\\"hub_issue_host_execution_ticket\\"},\\"status\\":\\"pending\\"}","adapter_host_id_unavailable":"{\\"code\\":\\"host_command_ticket_pending\\",\\"decision\\":\\"failed\\",\\"enrichment\\":{\\"budget\\":{\\"allowPaidPrewarm\\":false,\\"contextTokenBudget\\":0,\\"hardLatencyMs\\":0,\\"maxPrewarmTools\\":0,\\"mode\\":\\"off\\",\\"paidPrewarmBudget\\":0,\\"softLatencyMs\\":0},\\"budgetReport\\":{\\"elapsedMs\\":0,\\"hardExceeded\\":false,\\"hardLatencyMs\\":0,\\"softExceeded\\":false,\\"softLatencyMs\\":0},\\"cache\\":{\\"key\\":\\"<sha256>\\",\\"resourceVersionHead\\":\\"<sha256>\\"},\\"components\\":{\\"approver\\":{\\"facet\\":\\"approver\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"checkpoint\\":{\\"facet\\":\\"checkpoint\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"context\\":{\\"facet\\":\\"context\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"pattern\\":{\\"facet\\":\\"pattern\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"prewarm\\":{\\"facet\\":\\"prewarm\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"provenance\\":{\\"facet\\":\\"provenance\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"skill\\":{\\"facet\\":\\"skill\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"tone\\":{\\"facet\\":\\"tone\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"}},\\"mode\\":\\"off\\",\\"omissions\\":[],\\"requested\\":false,\\"status\\":\\"skipped\\",\\"trace\\":{\\"completedAt\\":\\"<timestamp>\\",\\"startedAt\\":\\"<timestamp>\\",\\"steps\\":[]},\\"traceId\\":\\"<uuid>\\"},\\"inputHash\\":\\"<sha256>\\",\\"inspection\\":{\\"actorId\\":\\"agent_codex\\",\\"createdAt\\":\\"<timestamp>\\",\\"id\\":\\"<uuid>\\",\\"inputHash\\":\\"<sha256>\\",\\"projectId\\":\\"proj_serai\\",\\"results\\":[],\\"scope\\":\\"project\\",\\"sessionId\\":\\"session_host_command_envelope\\",\\"summary\\":{\\"hasCredentialExposure\\":false,\\"hasDestructiveShell\\":false,\\"hasGitHistory\\":false,\\"hasInspectorError\\":false,\\"hasPromptInjection\\":false,\\"hasRepetition\\":false,\\"hasUnknownEgress\\":false,\\"maxSeverity\\":\\"info\\",\\"receiptCoverage\\":{\\"basis\\":\\"retained-records\\",\\"complete\\":true,\\"observedSpan\\":{\\"from\\":\\"<timestamp>\\",\\"to\\":\\"<timestamp>\\"}},\\"recommendedAction\\":\\"allow\\",\\"resultCount\\":0},\\"surface\\":\\"codex\\",\\"toolId\\":\\"host.command.gh-v1\\",\\"toolName\\":\\"host.command.gh-v1\\",\\"workspaceId\\":\\"ws_demo\\"},\\"reason\\":\\"host_command_runtime_unavailable\\",\\"receipt\\":{\\"id\\":\\"<uuid>\\",\\"inputHash\\":\\"<sha256>\\",\\"outputHash\\":\\"<sha256>\\",\\"receiptHash\\":\\"<sha256>\\",\\"riskLevel\\":\\"read\\",\\"startedAt\\":\\"<timestamp>\\",\\"status\\":\\"planned\\",\\"toolName\\":\\"hub_issue_host_execution_ticket\\"},\\"status\\":\\"pending\\"}","claim_rejected":"{\\"code\\":\\"host_command_ticket_claim_rejected\\",\\"decision\\":\\"failed\\",\\"enrichment\\":{\\"budget\\":{\\"allowPaidPrewarm\\":false,\\"contextTokenBudget\\":0,\\"hardLatencyMs\\":0,\\"maxPrewarmTools\\":0,\\"mode\\":\\"off\\",\\"paidPrewarmBudget\\":0,\\"softLatencyMs\\":0},\\"budgetReport\\":{\\"elapsedMs\\":0,\\"hardExceeded\\":false,\\"hardLatencyMs\\":0,\\"softExceeded\\":false,\\"softLatencyMs\\":0},\\"cache\\":{\\"key\\":\\"<sha256>\\",\\"resourceVersionHead\\":\\"<sha256>\\"},\\"components\\":{\\"approver\\":{\\"facet\\":\\"approver\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"checkpoint\\":{\\"facet\\":\\"checkpoint\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"context\\":{\\"facet\\":\\"context\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"pattern\\":{\\"facet\\":\\"pattern\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"prewarm\\":{\\"facet\\":\\"prewarm\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"provenance\\":{\\"facet\\":\\"provenance\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"skill\\":{\\"facet\\":\\"skill\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"tone\\":{\\"facet\\":\\"tone\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"}},\\"mode\\":\\"off\\",\\"omissions\\":[],\\"requested\\":false,\\"status\\":\\"skipped\\",\\"trace\\":{\\"completedAt\\":\\"<timestamp>\\",\\"startedAt\\":\\"<timestamp>\\",\\"steps\\":[]},\\"traceId\\":\\"<uuid>\\"},\\"inputHash\\":\\"<sha256>\\",\\"inspection\\":{\\"actorId\\":\\"agent_codex\\",\\"createdAt\\":\\"<timestamp>\\",\\"id\\":\\"<uuid>\\",\\"inputHash\\":\\"<sha256>\\",\\"projectId\\":\\"proj_serai\\",\\"results\\":[],\\"scope\\":\\"project\\",\\"sessionId\\":\\"session_host_command_envelope\\",\\"summary\\":{\\"hasCredentialExposure\\":false,\\"hasDestructiveShell\\":false,\\"hasGitHistory\\":false,\\"hasInspectorError\\":false,\\"hasPromptInjection\\":false,\\"hasRepetition\\":false,\\"hasUnknownEgress\\":false,\\"maxSeverity\\":\\"info\\",\\"receiptCoverage\\":{\\"basis\\":\\"retained-records\\",\\"complete\\":true,\\"observedSpan\\":{\\"from\\":\\"<timestamp>\\",\\"to\\":\\"<timestamp>\\"}},\\"recommendedAction\\":\\"allow\\",\\"resultCount\\":0},\\"surface\\":\\"codex\\",\\"toolId\\":\\"host.command.gh-v1\\",\\"toolName\\":\\"host.command.gh-v1\\",\\"workspaceId\\":\\"ws_demo\\"},\\"reason\\":\\"Host command ticket execution scope changed before claim.\\",\\"receipt\\":{\\"id\\":\\"<uuid>\\",\\"inputHash\\":\\"<sha256>\\",\\"outputHash\\":\\"<sha256>\\",\\"receiptHash\\":\\"<sha256>\\",\\"riskLevel\\":\\"write\\",\\"startedAt\\":\\"<timestamp>\\",\\"status\\":\\"blocked\\",\\"toolName\\":\\"hub_claim_host_execution_ticket\\"},\\"status\\":\\"failed\\"}","claimed_executed":"{\\"decision\\":\\"executed\\",\\"enrichment\\":{\\"budget\\":{\\"allowPaidPrewarm\\":false,\\"contextTokenBudget\\":0,\\"hardLatencyMs\\":0,\\"maxPrewarmTools\\":0,\\"mode\\":\\"off\\",\\"paidPrewarmBudget\\":0,\\"softLatencyMs\\":0},\\"budgetReport\\":{\\"elapsedMs\\":0,\\"hardExceeded\\":false,\\"hardLatencyMs\\":0,\\"softExceeded\\":false,\\"softLatencyMs\\":0},\\"cache\\":{\\"key\\":\\"<sha256>\\",\\"resourceVersionHead\\":\\"<sha256>\\"},\\"components\\":{\\"approver\\":{\\"facet\\":\\"approver\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"checkpoint\\":{\\"facet\\":\\"checkpoint\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"context\\":{\\"facet\\":\\"context\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"pattern\\":{\\"facet\\":\\"pattern\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"prewarm\\":{\\"facet\\":\\"prewarm\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"provenance\\":{\\"facet\\":\\"provenance\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"skill\\":{\\"facet\\":\\"skill\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"tone\\":{\\"facet\\":\\"tone\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"}},\\"mode\\":\\"off\\",\\"omissions\\":[],\\"requested\\":false,\\"status\\":\\"skipped\\",\\"trace\\":{\\"completedAt\\":\\"<timestamp>\\",\\"startedAt\\":\\"<timestamp>\\",\\"steps\\":[]},\\"traceId\\":\\"<uuid>\\"},\\"inputHash\\":\\"<sha256>\\",\\"inspection\\":{\\"actorId\\":\\"agent_codex\\",\\"createdAt\\":\\"<timestamp>\\",\\"id\\":\\"<uuid>\\",\\"inputHash\\":\\"<sha256>\\",\\"projectId\\":\\"proj_serai\\",\\"results\\":[],\\"scope\\":\\"project\\",\\"sessionId\\":\\"session_host_command_envelope\\",\\"summary\\":{\\"hasCredentialExposure\\":false,\\"hasDestructiveShell\\":false,\\"hasGitHistory\\":false,\\"hasInspectorError\\":false,\\"hasPromptInjection\\":false,\\"hasRepetition\\":false,\\"hasUnknownEgress\\":false,\\"maxSeverity\\":\\"info\\",\\"receiptCoverage\\":{\\"basis\\":\\"retained-records\\",\\"complete\\":true,\\"observedSpan\\":{\\"from\\":\\"<timestamp>\\",\\"to\\":\\"<timestamp>\\"}},\\"recommendedAction\\":\\"allow\\",\\"resultCount\\":0},\\"surface\\":\\"codex\\",\\"toolId\\":\\"host.command.gh-v1\\",\\"toolName\\":\\"host.command.gh-v1\\",\\"workspaceId\\":\\"ws_demo\\"},\\"output\\":{\\"durationMs\\":2,\\"exitCode\\":0,\\"stdout\\":\\"sanitized stdout\\"},\\"reason\\":\\"Host command execution finalized.\\",\\"receipt\\":{\\"completedAt\\":\\"<timestamp>\\",\\"id\\":\\"<uuid>\\",\\"inputHash\\":\\"<sha256>\\",\\"outputHash\\":\\"<sha256>\\",\\"receiptHash\\":\\"<sha256>\\",\\"riskLevel\\":\\"read\\",\\"safeSummary\\":{\\"decision\\":\\"executed\\",\\"resultDigest\\":\\"{\\\\\\"exitCategory\\\\\\":\\\\\\"exit_0\\\\\\",\\\\\\"output\\\\\\":{\\\\\\"exitCode\\\\\\":0,\\\\\\"stdout\\\\\\":\\\\\\"sanitized stdout\\\\\\",\\\\\\"truncated\\\\\\":false},\\\\\\"resolverId\\\\\\":\\\\\\"gh-v1\\\\\\"}\\"},\\"startedAt\\":\\"<timestamp>\\",\\"status\\":\\"executed\\",\\"toolName\\":\\"hub_invoke_host_command\\"},\\"status\\":\\"resumed\\"}","claimed_failed_receipt":"{\\"decision\\":\\"failed\\",\\"enrichment\\":{\\"budget\\":{\\"allowPaidPrewarm\\":false,\\"contextTokenBudget\\":0,\\"hardLatencyMs\\":0,\\"maxPrewarmTools\\":0,\\"mode\\":\\"off\\",\\"paidPrewarmBudget\\":0,\\"softLatencyMs\\":0},\\"budgetReport\\":{\\"elapsedMs\\":0,\\"hardExceeded\\":false,\\"hardLatencyMs\\":0,\\"softExceeded\\":false,\\"softLatencyMs\\":0},\\"cache\\":{\\"key\\":\\"<sha256>\\",\\"resourceVersionHead\\":\\"<sha256>\\"},\\"components\\":{\\"approver\\":{\\"facet\\":\\"approver\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"checkpoint\\":{\\"facet\\":\\"checkpoint\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"context\\":{\\"facet\\":\\"context\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"pattern\\":{\\"facet\\":\\"pattern\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"prewarm\\":{\\"facet\\":\\"prewarm\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"provenance\\":{\\"facet\\":\\"provenance\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"skill\\":{\\"facet\\":\\"skill\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"tone\\":{\\"facet\\":\\"tone\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"}},\\"mode\\":\\"off\\",\\"omissions\\":[],\\"requested\\":false,\\"status\\":\\"skipped\\",\\"trace\\":{\\"completedAt\\":\\"<timestamp>\\",\\"startedAt\\":\\"<timestamp>\\",\\"steps\\":[]},\\"traceId\\":\\"<uuid>\\"},\\"inputHash\\":\\"<sha256>\\",\\"inspection\\":{\\"actorId\\":\\"agent_codex\\",\\"createdAt\\":\\"<timestamp>\\",\\"id\\":\\"<uuid>\\",\\"inputHash\\":\\"<sha256>\\",\\"projectId\\":\\"proj_serai\\",\\"results\\":[],\\"scope\\":\\"project\\",\\"sessionId\\":\\"session_host_command_envelope\\",\\"summary\\":{\\"hasCredentialExposure\\":false,\\"hasDestructiveShell\\":false,\\"hasGitHistory\\":false,\\"hasInspectorError\\":false,\\"hasPromptInjection\\":false,\\"hasRepetition\\":false,\\"hasUnknownEgress\\":false,\\"maxSeverity\\":\\"info\\",\\"receiptCoverage\\":{\\"basis\\":\\"retained-records\\",\\"complete\\":true,\\"observedSpan\\":{\\"from\\":\\"<timestamp>\\",\\"to\\":\\"<timestamp>\\"}},\\"recommendedAction\\":\\"allow\\",\\"resultCount\\":0},\\"surface\\":\\"codex\\",\\"toolId\\":\\"host.command.gh-v1\\",\\"toolName\\":\\"host.command.gh-v1\\",\\"workspaceId\\":\\"ws_demo\\"},\\"output\\":{\\"code\\":\\"CONNECTOR_CALL_FAILED\\",\\"doNotRetrySameRoute\\":true,\\"durationMs\\":3,\\"exitCode\\":7,\\"retryable\\":false,\\"stderr\\":\\"sanitized stderr\\"},\\"reason\\":\\"Host command failure finalized.\\",\\"receipt\\":{\\"completedAt\\":\\"<timestamp>\\",\\"id\\":\\"<uuid>\\",\\"inputHash\\":\\"<sha256>\\",\\"outputHash\\":\\"<sha256>\\",\\"receiptHash\\":\\"<sha256>\\",\\"riskLevel\\":\\"read\\",\\"safeSummary\\":{\\"decision\\":\\"failed\\",\\"resultDigest\\":\\"{\\\\\\"exitCategory\\\\\\":\\\\\\"nonzero_exit\\\\\\",\\\\\\"output\\\\\\":{\\\\\\"exitCode\\\\\\":7,\\\\\\"stderr\\\\\\":\\\\\\"sanitized stderr\\\\\\",\\\\\\"truncated\\\\\\":false},\\\\\\"resolverId\\\\\\":\\\\\\"gh-v1\\\\\\"}\\"},\\"startedAt\\":\\"<timestamp>\\",\\"status\\":\\"failed\\",\\"toolName\\":\\"hub_invoke_host_command\\"},\\"status\\":\\"resumed\\"}","execute_claimed_throw":"{\\"code\\":\\"claimed_ambiguous\\",\\"decision\\":\\"failed\\",\\"enrichment\\":{\\"budget\\":{\\"allowPaidPrewarm\\":false,\\"contextTokenBudget\\":0,\\"hardLatencyMs\\":0,\\"maxPrewarmTools\\":0,\\"mode\\":\\"off\\",\\"paidPrewarmBudget\\":0,\\"softLatencyMs\\":0},\\"budgetReport\\":{\\"elapsedMs\\":0,\\"hardExceeded\\":false,\\"hardLatencyMs\\":0,\\"softExceeded\\":false,\\"softLatencyMs\\":0},\\"cache\\":{\\"key\\":\\"<sha256>\\",\\"resourceVersionHead\\":\\"<sha256>\\"},\\"components\\":{\\"approver\\":{\\"facet\\":\\"approver\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"checkpoint\\":{\\"facet\\":\\"checkpoint\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"context\\":{\\"facet\\":\\"context\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"pattern\\":{\\"facet\\":\\"pattern\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"prewarm\\":{\\"facet\\":\\"prewarm\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"provenance\\":{\\"facet\\":\\"provenance\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"skill\\":{\\"facet\\":\\"skill\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"tone\\":{\\"facet\\":\\"tone\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"}},\\"mode\\":\\"off\\",\\"omissions\\":[],\\"requested\\":false,\\"status\\":\\"skipped\\",\\"trace\\":{\\"completedAt\\":\\"<timestamp>\\",\\"startedAt\\":\\"<timestamp>\\",\\"steps\\":[]},\\"traceId\\":\\"<uuid>\\"},\\"inputHash\\":\\"<sha256>\\",\\"inspection\\":{\\"actorId\\":\\"agent_codex\\",\\"createdAt\\":\\"<timestamp>\\",\\"id\\":\\"<uuid>\\",\\"inputHash\\":\\"<sha256>\\",\\"projectId\\":\\"proj_serai\\",\\"results\\":[],\\"scope\\":\\"project\\",\\"sessionId\\":\\"session_host_command_envelope\\",\\"summary\\":{\\"hasCredentialExposure\\":false,\\"hasDestructiveShell\\":false,\\"hasGitHistory\\":false,\\"hasInspectorError\\":false,\\"hasPromptInjection\\":false,\\"hasRepetition\\":false,\\"hasUnknownEgress\\":false,\\"maxSeverity\\":\\"info\\",\\"receiptCoverage\\":{\\"basis\\":\\"retained-records\\",\\"complete\\":true,\\"observedSpan\\":{\\"from\\":\\"<timestamp>\\",\\"to\\":\\"<timestamp>\\"}},\\"recommendedAction\\":\\"allow\\",\\"resultCount\\":0},\\"surface\\":\\"codex\\",\\"toolId\\":\\"host.command.gh-v1\\",\\"toolName\\":\\"host.command.gh-v1\\",\\"workspaceId\\":\\"ws_demo\\"},\\"reason\\":\\"The host command ticket was claimed, but final execution evidence is unavailable.\\",\\"receipt\\":{\\"id\\":\\"<uuid>\\",\\"inputHash\\":\\"<sha256>\\",\\"outputHash\\":\\"<sha256>\\",\\"receiptHash\\":\\"<sha256>\\",\\"riskLevel\\":\\"read\\",\\"startedAt\\":\\"<timestamp>\\",\\"status\\":\\"planned\\",\\"toolName\\":\\"hub_issue_host_execution_ticket\\"},\\"status\\":\\"ambiguous\\"}","finalize_rejected":"{\\"code\\":\\"claimed_ambiguous\\",\\"decision\\":\\"failed\\",\\"enrichment\\":{\\"budget\\":{\\"allowPaidPrewarm\\":false,\\"contextTokenBudget\\":0,\\"hardLatencyMs\\":0,\\"maxPrewarmTools\\":0,\\"mode\\":\\"off\\",\\"paidPrewarmBudget\\":0,\\"softLatencyMs\\":0},\\"budgetReport\\":{\\"elapsedMs\\":0,\\"hardExceeded\\":false,\\"hardLatencyMs\\":0,\\"softExceeded\\":false,\\"softLatencyMs\\":0},\\"cache\\":{\\"key\\":\\"<sha256>\\",\\"resourceVersionHead\\":\\"<sha256>\\"},\\"components\\":{\\"approver\\":{\\"facet\\":\\"approver\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"checkpoint\\":{\\"facet\\":\\"checkpoint\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"context\\":{\\"facet\\":\\"context\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"pattern\\":{\\"facet\\":\\"pattern\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"prewarm\\":{\\"facet\\":\\"prewarm\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"provenance\\":{\\"facet\\":\\"provenance\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"skill\\":{\\"facet\\":\\"skill\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"tone\\":{\\"facet\\":\\"tone\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"}},\\"mode\\":\\"off\\",\\"omissions\\":[],\\"requested\\":false,\\"status\\":\\"skipped\\",\\"trace\\":{\\"completedAt\\":\\"<timestamp>\\",\\"startedAt\\":\\"<timestamp>\\",\\"steps\\":[]},\\"traceId\\":\\"<uuid>\\"},\\"inputHash\\":\\"<sha256>\\",\\"inspection\\":{\\"actorId\\":\\"agent_codex\\",\\"createdAt\\":\\"<timestamp>\\",\\"id\\":\\"<uuid>\\",\\"inputHash\\":\\"<sha256>\\",\\"projectId\\":\\"proj_serai\\",\\"results\\":[],\\"scope\\":\\"project\\",\\"sessionId\\":\\"session_host_command_envelope\\",\\"summary\\":{\\"hasCredentialExposure\\":false,\\"hasDestructiveShell\\":false,\\"hasGitHistory\\":false,\\"hasInspectorError\\":false,\\"hasPromptInjection\\":false,\\"hasRepetition\\":false,\\"hasUnknownEgress\\":false,\\"maxSeverity\\":\\"info\\",\\"receiptCoverage\\":{\\"basis\\":\\"retained-records\\",\\"complete\\":true,\\"observedSpan\\":{\\"from\\":\\"<timestamp>\\",\\"to\\":\\"<timestamp>\\"}},\\"recommendedAction\\":\\"allow\\",\\"resultCount\\":0},\\"surface\\":\\"codex\\",\\"toolId\\":\\"host.command.gh-v1\\",\\"toolName\\":\\"host.command.gh-v1\\",\\"workspaceId\\":\\"ws_demo\\"},\\"reason\\":\\"The host command ticket was claimed, but final execution evidence is unavailable.\\",\\"receipt\\":{\\"id\\":\\"<uuid>\\",\\"inputHash\\":\\"<sha256>\\",\\"outputHash\\":\\"<sha256>\\",\\"receiptHash\\":\\"<sha256>\\",\\"riskLevel\\":\\"read\\",\\"startedAt\\":\\"<timestamp>\\",\\"status\\":\\"planned\\",\\"toolName\\":\\"hub_issue_host_execution_ticket\\"},\\"status\\":\\"ambiguous\\"}","needs_approval_passthrough":"{\\"approval\\":{\\"actorId\\":\\"agent_codex\\",\\"expiresAt\\":\\"<timestamp>\\",\\"id\\":\\"<uuid>\\",\\"inputHash\\":\\"<sha256>\\",\\"metadata\\":{\\"hostCommand\\":true,\\"hostCommandSafeEnvelope\\":{\\"argCount\\":2,\\"argvHash\\":\\"<sha256>\\",\\"boundFileHashes\\":[],\\"commandBasename\\":\\"gh\\",\\"credentialCount\\":1,\\"credentialKinds\\":[\\"vault\\"],\\"descriptorHash\\":\\"<sha256>\\",\\"hostIdHash\\":\\"<sha256>\\",\\"outputLimitBytes\\":65536,\\"resolverId\\":\\"gh-v1\\",\\"timeoutMs\\":20000,\\"version\\":0},\\"lifetime\\":{\\"grantTtlMinutes\\":1440,\\"kind\\":\\"gate\\"},\\"policyExplanation\\":{\\"binding\\":\\"cedar\\",\\"contributions\\":[{\\"basis\\":\\"default_deny\\",\\"bundleId\\":\\"bundle_default_cedar_v1\\",\\"bundleVersion\\":\\"2026-05-20\\",\\"decision\\":\\"needs_approval\\",\\"matchedRuleIds\\":[],\\"source\\":\\"cedar\\"}]},\\"reasonCode\\":\\"host_command_v0_mandatory_approval\\",\\"resumableInvocation\\":{\\"actorId\\":\\"agent_codex\\",\\"createdAt\\":\\"<timestamp>\\",\\"inputHash\\":\\"<sha256>\\",\\"projectId\\":\\"proj_serai\\",\\"sessionId\\":\\"session_host_command_envelope\\",\\"surface\\":\\"codex\\",\\"toolInputPayloadId\\":\\"<uuid>\\",\\"toolName\\":\\"host.command.gh-v1\\",\\"version\\":2,\\"workspaceId\\":\\"ws_demo\\"}},\\"projectId\\":\\"proj_serai\\",\\"reason\\":\\"Governed host commands require mandatory human approval.\\",\\"requestHash\\":\\"<sha256>\\",\\"requestReceiptId\\":\\"<uuid>\\",\\"requestedAt\\":\\"<timestamp>\\",\\"reusable\\":false,\\"riskLevel\\":\\"read\\",\\"sessionId\\":\\"session_host_command_envelope\\",\\"status\\":\\"pending\\",\\"surface\\":\\"codex\\",\\"toolName\\":\\"host.command.gh-v1\\",\\"workspaceId\\":\\"ws_demo\\"},\\"approvalReceipt\\":{\\"actorId\\":\\"agent_codex\\",\\"approvalId\\":\\"<uuid>\\",\\"id\\":\\"<uuid>\\",\\"inputHash\\":\\"<sha256>\\",\\"metadata\\":{\\"approvalInputHash\\":\\"<sha256>\\",\\"hostCommand\\":true,\\"hostCommandSafeEnvelope\\":{\\"argCount\\":2,\\"argvHash\\":\\"<sha256>\\",\\"boundFileHashes\\":[],\\"commandBasename\\":\\"gh\\",\\"credentialCount\\":1,\\"credentialKinds\\":[\\"vault\\"],\\"descriptorHash\\":\\"<sha256>\\",\\"hostIdHash\\":\\"<sha256>\\",\\"outputLimitBytes\\":65536,\\"resolverId\\":\\"gh-v1\\",\\"timeoutMs\\":20000,\\"version\\":0},\\"lifetime\\":{\\"grantTtlMinutes\\":1440,\\"kind\\":\\"gate\\"},\\"policyExplanation\\":{\\"binding\\":\\"cedar\\",\\"contributions\\":[{\\"basis\\":\\"default_deny\\",\\"bundleId\\":\\"bundle_default_cedar_v1\\",\\"bundleVersion\\":\\"2026-05-20\\",\\"decision\\":\\"needs_approval\\",\\"matchedRuleIds\\":[],\\"source\\":\\"cedar\\"}]},\\"reasonCode\\":\\"host_command_v0_mandatory_approval\\",\\"resumableInvocation\\":{\\"actorId\\":\\"agent_codex\\",\\"createdAt\\":\\"<timestamp>\\",\\"inputHash\\":\\"<sha256>\\",\\"projectId\\":\\"proj_serai\\",\\"sessionId\\":\\"session_host_command_envelope\\",\\"surface\\":\\"codex\\",\\"toolInputPayloadId\\":\\"<uuid>\\",\\"toolName\\":\\"host.command.gh-v1\\",\\"version\\":2,\\"workspaceId\\":\\"ws_demo\\"}},\\"projectId\\":\\"proj_serai\\",\\"receiptHash\\":\\"<sha256>\\",\\"requestHash\\":\\"<sha256>\\",\\"riskLevel\\":\\"read\\",\\"sequence\\":1,\\"sessionId\\":\\"session_host_command_envelope\\",\\"startedAt\\":\\"<timestamp>\\",\\"status\\":\\"blocked\\",\\"toolName\\":\\"hub_request_approval\\",\\"workspaceId\\":\\"ws_demo\\"},\\"decision\\":\\"needs_approval\\",\\"enrichment\\":{\\"budget\\":{\\"allowPaidPrewarm\\":false,\\"contextTokenBudget\\":0,\\"hardLatencyMs\\":0,\\"maxPrewarmTools\\":0,\\"mode\\":\\"off\\",\\"paidPrewarmBudget\\":0,\\"softLatencyMs\\":0},\\"budgetReport\\":{\\"elapsedMs\\":0,\\"hardExceeded\\":false,\\"hardLatencyMs\\":0,\\"softExceeded\\":false,\\"softLatencyMs\\":0},\\"cache\\":{\\"key\\":\\"<sha256>\\",\\"resourceVersionHead\\":\\"<sha256>\\"},\\"components\\":{\\"approver\\":{\\"facet\\":\\"approver\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"checkpoint\\":{\\"facet\\":\\"checkpoint\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"context\\":{\\"facet\\":\\"context\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"pattern\\":{\\"facet\\":\\"pattern\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"prewarm\\":{\\"facet\\":\\"prewarm\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"provenance\\":{\\"facet\\":\\"provenance\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"skill\\":{\\"facet\\":\\"skill\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"tone\\":{\\"facet\\":\\"tone\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"}},\\"mode\\":\\"off\\",\\"omissions\\":[],\\"requested\\":false,\\"status\\":\\"skipped\\",\\"trace\\":{\\"completedAt\\":\\"<timestamp>\\",\\"startedAt\\":\\"<timestamp>\\",\\"steps\\":[]},\\"traceId\\":\\"<uuid>\\"},\\"inputHash\\":\\"<sha256>\\",\\"inspection\\":{\\"actorId\\":\\"agent_codex\\",\\"createdAt\\":\\"<timestamp>\\",\\"id\\":\\"<uuid>\\",\\"inputHash\\":\\"<sha256>\\",\\"projectId\\":\\"proj_serai\\",\\"results\\":[],\\"scope\\":\\"project\\",\\"sessionId\\":\\"session_host_command_envelope\\",\\"summary\\":{\\"hasCredentialExposure\\":false,\\"hasDestructiveShell\\":false,\\"hasGitHistory\\":false,\\"hasInspectorError\\":false,\\"hasPromptInjection\\":false,\\"hasRepetition\\":false,\\"hasUnknownEgress\\":false,\\"maxSeverity\\":\\"info\\",\\"receiptCoverage\\":{\\"basis\\":\\"retained-records\\",\\"complete\\":true,\\"observedSpan\\":{\\"from\\":\\"<timestamp>\\",\\"to\\":\\"<timestamp>\\"}},\\"recommendedAction\\":\\"allow\\",\\"resultCount\\":0},\\"surface\\":\\"codex\\",\\"toolId\\":\\"host.command.gh-v1\\",\\"toolName\\":\\"host.command.gh-v1\\",\\"workspaceId\\":\\"ws_demo\\"},\\"output\\":{\\"approvalId\\":\\"<uuid>\\",\\"plan\\":{\\"aliases\\":[\\"host.command.gh-v1\\",\\"host_command_gh-v1\\",\\"gh-v1\\",\\"mcp__host.command__gh-v1\\"],\\"allowedWithoutApproval\\":false,\\"reason\\":\\"host.command.gh-v1 is read risk and must pass an approval gate before execution.\\",\\"requiresApproval\\":true,\\"tool\\":{\\"description\\":\\"Governed host command resolver gh-v1.\\",\\"executorBackend\\":\\"host-command\\",\\"id\\":\\"host.command.gh-v1\\",\\"inputSchema\\":{\\"additionalProperties\\":false,\\"properties\\":{\\"argv\\":{\\"items\\":{\\"type\\":\\"string\\"},\\"maxItems\\":128,\\"type\\":\\"array\\"},\\"command\\":{\\"type\\":\\"string\\"},\\"credentialRefs\\":{\\"additionalProperties\\":false,\\"properties\\":{\\"token\\":{\\"oneOf\\":[{\\"additionalProperties\\":false,\\"properties\\":{\\"kind\\":{\\"const\\":\\"vault\\"},\\"ref\\":{\\"pattern\\":\\"^vault://\\",\\"type\\":\\"string\\"}},\\"required\\":[\\"kind\\",\\"ref\\"],\\"type\\":\\"object\\"},{\\"additionalProperties\\":false,\\"properties\\":{\\"kind\\":{\\"const\\":\\"host-env\\"},\\"name\\":{\\"type\\":\\"string\\"}},\\"required\\":[\\"kind\\",\\"name\\"],\\"type\\":\\"object\\"}]}},\\"required\\":[\\"token\\"],\\"type\\":\\"object\\"},\\"timeoutMs\\":{\\"maximum\\":120000,\\"minimum\\":1,\\"type\\":\\"integer\\"},\\"version\\":{\\"const\\":0}},\\"required\\":[\\"version\\",\\"command\\",\\"argv\\"],\\"type\\":\\"object\\"},\\"metadata\\":{\\"ephemeral\\":true,\\"inspection\\":{\\"readOnly\\":true},\\"persisted\\":false,\\"resolverId\\":\\"gh-v1\\"},\\"name\\":\\"host.command.gh-v1\\",\\"namespace\\":\\"host.command\\",\\"projectId\\":\\"proj_serai\\",\\"provider\\":\\"manual\\",\\"providerToolSlug\\":\\"gh-v1\\",\\"requiresApproval\\":true,\\"riskLevel\\":\\"read\\",\\"scope\\":\\"project\\",\\"status\\":\\"active\\",\\"workspaceId\\":\\"ws_demo\\"}},\\"reason\\":\\"Governed host commands require mandatory human approval.\\",\\"resumeHandle\\":\\"<uuid>\\"},\\"plan\\":{\\"aliases\\":[\\"host.command.gh-v1\\",\\"host_command_gh-v1\\",\\"gh-v1\\",\\"mcp__host.command__gh-v1\\"],\\"allowedWithoutApproval\\":false,\\"reason\\":\\"host.command.gh-v1 is read risk and must pass an approval gate before execution.\\",\\"requiresApproval\\":true,\\"tool\\":{\\"description\\":\\"Governed host command resolver gh-v1.\\",\\"executorBackend\\":\\"host-command\\",\\"id\\":\\"host.command.gh-v1\\",\\"inputSchema\\":{\\"additionalProperties\\":false,\\"properties\\":{\\"argv\\":{\\"items\\":{\\"type\\":\\"string\\"},\\"maxItems\\":128,\\"type\\":\\"array\\"},\\"command\\":{\\"type\\":\\"string\\"},\\"credentialRefs\\":{\\"additionalProperties\\":false,\\"properties\\":{\\"token\\":{\\"oneOf\\":[{\\"additionalProperties\\":false,\\"properties\\":{\\"kind\\":{\\"const\\":\\"vault\\"},\\"ref\\":{\\"pattern\\":\\"^vault://\\",\\"type\\":\\"string\\"}},\\"required\\":[\\"kind\\",\\"ref\\"],\\"type\\":\\"object\\"},{\\"additionalProperties\\":false,\\"properties\\":{\\"kind\\":{\\"const\\":\\"host-env\\"},\\"name\\":{\\"type\\":\\"string\\"}},\\"required\\":[\\"kind\\",\\"name\\"],\\"type\\":\\"object\\"}]}},\\"required\\":[\\"token\\"],\\"type\\":\\"object\\"},\\"timeoutMs\\":{\\"maximum\\":120000,\\"minimum\\":1,\\"type\\":\\"integer\\"},\\"version\\":{\\"const\\":0}},\\"required\\":[\\"version\\",\\"command\\",\\"argv\\"],\\"type\\":\\"object\\"},\\"metadata\\":{\\"ephemeral\\":true,\\"inspection\\":{\\"readOnly\\":true},\\"persisted\\":false,\\"resolverId\\":\\"gh-v1\\"},\\"name\\":\\"host.command.gh-v1\\",\\"namespace\\":\\"host.command\\",\\"projectId\\":\\"proj_serai\\",\\"provider\\":\\"manual\\",\\"providerToolSlug\\":\\"gh-v1\\",\\"requiresApproval\\":true,\\"riskLevel\\":\\"read\\",\\"scope\\":\\"project\\",\\"status\\":\\"active\\",\\"workspaceId\\":\\"ws_demo\\"}},\\"reason\\":\\"Governed host commands require mandatory human approval.\\",\\"receipt\\":{\\"actorId\\":\\"agent_codex\\",\\"approvalId\\":\\"<uuid>\\",\\"id\\":\\"<uuid>\\",\\"inputHash\\":\\"<sha256>\\",\\"metadata\\":{\\"approvalRequestId\\":\\"<uuid>\\",\\"approvalRequestReceiptId\\":\\"<uuid>\\",\\"approvalValidation\\":\\"Governed host commands require mandatory human approval.\\",\\"hostCommand\\":true,\\"hostCommandSafeEnvelope\\":{\\"argCount\\":2,\\"argvHash\\":\\"<sha256>\\",\\"boundFileHashes\\":[],\\"commandBasename\\":\\"gh\\",\\"credentialCount\\":1,\\"credentialKinds\\":[\\"vault\\"],\\"descriptorHash\\":\\"<sha256>\\",\\"hostIdHash\\":\\"<sha256>\\",\\"outputLimitBytes\\":65536,\\"resolverId\\":\\"gh-v1\\",\\"timeoutMs\\":20000,\\"version\\":0},\\"inspectionMaxSeverity\\":\\"info\\",\\"inspectionRecommendedAction\\":\\"allow\\",\\"inspectionResultCount\\":0,\\"inspectionTraceId\\":\\"<uuid>\\",\\"invocationId\\":\\"<uuid>\\",\\"reasonCode\\":\\"host_command_v0_mandatory_approval\\",\\"resumeHandle\\":\\"<uuid>\\",\\"surface\\":\\"codex\\",\\"targetInputHash\\":\\"<sha256>\\",\\"targetToolName\\":\\"host.command.gh-v1\\"},\\"outputHash\\":\\"<sha256>\\",\\"previousReceiptHash\\":\\"<sha256>\\",\\"projectId\\":\\"proj_serai\\",\\"receiptHash\\":\\"<sha256>\\",\\"requestHash\\":\\"<sha256>\\",\\"riskLevel\\":\\"read\\",\\"safeSummary\\":{\\"argDigest\\":\\"{\\\\\\"argCount\\\\\\":2,\\\\\\"argvHash\\\\\\":\\\\\\"085afb4b8b8529c8222cf552d5848993182057043f9e6c56e88bf6b1f08d6534\\\\\\",\\\\\\"boundFileHashes\\\\\\":[],\\\\\\"commandBasename\\\\\\":\\\\\\"gh\\\\\\",\\\\\\"credentialCount\\\\\\":1,\\\\\\"credentialKinds\\\\\\":[\\\\\\"vault\\\\\\"],\\\\\\"descriptorHash\\\\\\":\\\\\\"93b5ab17867c856c655cd004ef54dd4aa24399…\\",\\"decision\\":\\"blocked\\"},\\"sequence\\":2,\\"sessionId\\":\\"session_host_command_envelope\\",\\"startedAt\\":\\"<timestamp>\\",\\"status\\":\\"blocked\\",\\"toolName\\":\\"hub_invoke_host_command\\",\\"workspaceId\\":\\"ws_demo\\"},\\"requiredAction\\":\\"request_approval\\",\\"resumeHandle\\":\\"<uuid>\\"}","pending_passthrough":"{\\"code\\":\\"host_command_ticket_pending\\",\\"decision\\":\\"failed\\",\\"enrichment\\":{\\"budget\\":{\\"allowPaidPrewarm\\":false,\\"contextTokenBudget\\":0,\\"hardLatencyMs\\":0,\\"maxPrewarmTools\\":0,\\"mode\\":\\"off\\",\\"paidPrewarmBudget\\":0,\\"softLatencyMs\\":0},\\"budgetReport\\":{\\"elapsedMs\\":0,\\"hardExceeded\\":false,\\"hardLatencyMs\\":0,\\"softExceeded\\":false,\\"softLatencyMs\\":0},\\"cache\\":{\\"key\\":\\"<sha256>\\",\\"resourceVersionHead\\":\\"<sha256>\\"},\\"components\\":{\\"approver\\":{\\"facet\\":\\"approver\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"checkpoint\\":{\\"facet\\":\\"checkpoint\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"context\\":{\\"facet\\":\\"context\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"pattern\\":{\\"facet\\":\\"pattern\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"prewarm\\":{\\"facet\\":\\"prewarm\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"provenance\\":{\\"facet\\":\\"provenance\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"skill\\":{\\"facet\\":\\"skill\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"tone\\":{\\"facet\\":\\"tone\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"}},\\"mode\\":\\"off\\",\\"omissions\\":[],\\"requested\\":false,\\"status\\":\\"skipped\\",\\"trace\\":{\\"completedAt\\":\\"<timestamp>\\",\\"startedAt\\":\\"<timestamp>\\",\\"steps\\":[]},\\"traceId\\":\\"<uuid>\\"},\\"inputHash\\":\\"<sha256>\\",\\"inspection\\":{\\"actorId\\":\\"agent_codex\\",\\"createdAt\\":\\"<timestamp>\\",\\"id\\":\\"<uuid>\\",\\"inputHash\\":\\"<sha256>\\",\\"projectId\\":\\"proj_serai\\",\\"results\\":[],\\"scope\\":\\"project\\",\\"sessionId\\":\\"session_host_command_envelope\\",\\"summary\\":{\\"hasCredentialExposure\\":false,\\"hasDestructiveShell\\":false,\\"hasGitHistory\\":false,\\"hasInspectorError\\":false,\\"hasPromptInjection\\":false,\\"hasRepetition\\":false,\\"hasUnknownEgress\\":false,\\"maxSeverity\\":\\"info\\",\\"receiptCoverage\\":{\\"basis\\":\\"retained-records\\",\\"complete\\":true,\\"observedSpan\\":{\\"from\\":\\"<timestamp>\\",\\"to\\":\\"<timestamp>\\"}},\\"recommendedAction\\":\\"allow\\",\\"resultCount\\":0},\\"surface\\":\\"codex\\",\\"toolId\\":\\"host.command.gh-v1\\",\\"toolName\\":\\"host.command.gh-v1\\",\\"workspaceId\\":\\"ws_demo\\"},\\"reason\\":\\"host_command_runtime_unavailable\\",\\"receipt\\":{\\"id\\":\\"<uuid>\\",\\"inputHash\\":\\"<sha256>\\",\\"outputHash\\":\\"<sha256>\\",\\"receiptHash\\":\\"<sha256>\\",\\"riskLevel\\":\\"read\\",\\"startedAt\\":\\"<timestamp>\\",\\"status\\":\\"planned\\",\\"toolName\\":\\"hub_issue_host_execution_ticket\\"},\\"status\\":\\"pending\\"}","scope_mismatch":"{\\"code\\":\\"host_command_ticket_pending\\",\\"decision\\":\\"failed\\",\\"enrichment\\":{\\"budget\\":{\\"allowPaidPrewarm\\":false,\\"contextTokenBudget\\":0,\\"hardLatencyMs\\":0,\\"maxPrewarmTools\\":0,\\"mode\\":\\"off\\",\\"paidPrewarmBudget\\":0,\\"softLatencyMs\\":0},\\"budgetReport\\":{\\"elapsedMs\\":0,\\"hardExceeded\\":false,\\"hardLatencyMs\\":0,\\"softExceeded\\":false,\\"softLatencyMs\\":0},\\"cache\\":{\\"key\\":\\"<sha256>\\",\\"resourceVersionHead\\":\\"<sha256>\\"},\\"components\\":{\\"approver\\":{\\"facet\\":\\"approver\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"checkpoint\\":{\\"facet\\":\\"checkpoint\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"context\\":{\\"facet\\":\\"context\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"pattern\\":{\\"facet\\":\\"pattern\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"prewarm\\":{\\"facet\\":\\"prewarm\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"provenance\\":{\\"facet\\":\\"provenance\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"skill\\":{\\"facet\\":\\"skill\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"},\\"tone\\":{\\"facet\\":\\"tone\\",\\"reason\\":\\"Enrichment mode is off for this invocation.\\",\\"status\\":\\"skipped\\"}},\\"mode\\":\\"off\\",\\"omissions\\":[],\\"requested\\":false,\\"status\\":\\"skipped\\",\\"trace\\":{\\"completedAt\\":\\"<timestamp>\\",\\"startedAt\\":\\"<timestamp>\\",\\"steps\\":[]},\\"traceId\\":\\"<uuid>\\"},\\"inputHash\\":\\"<sha256>\\",\\"inspection\\":{\\"actorId\\":\\"agent_codex\\",\\"createdAt\\":\\"<timestamp>\\",\\"id\\":\\"<uuid>\\",\\"inputHash\\":\\"<sha256>\\",\\"projectId\\":\\"proj_serai\\",\\"results\\":[],\\"scope\\":\\"project\\",\\"sessionId\\":\\"session_host_command_envelope\\",\\"summary\\":{\\"hasCredentialExposure\\":false,\\"hasDestructiveShell\\":false,\\"hasGitHistory\\":false,\\"hasInspectorError\\":false,\\"hasPromptInjection\\":false,\\"hasRepetition\\":false,\\"hasUnknownEgress\\":false,\\"maxSeverity\\":\\"info\\",\\"receiptCoverage\\":{\\"basis\\":\\"retained-records\\",\\"complete\\":true,\\"observedSpan\\":{\\"from\\":\\"<timestamp>\\",\\"to\\":\\"<timestamp>\\"}},\\"recommendedAction\\":\\"allow\\",\\"resultCount\\":0},\\"surface\\":\\"codex\\",\\"toolId\\":\\"host.command.gh-v1\\",\\"toolName\\":\\"host.command.gh-v1\\",\\"workspaceId\\":\\"ws_demo\\"},\\"reason\\":\\"host_command_ticket_scope_mismatch\\",\\"receipt\\":{\\"id\\":\\"<uuid>\\",\\"inputHash\\":\\"<sha256>\\",\\"outputHash\\":\\"<sha256>\\",\\"receiptHash\\":\\"<sha256>\\",\\"riskLevel\\":\\"read\\",\\"startedAt\\":\\"<timestamp>\\",\\"status\\":\\"planned\\",\\"toolName\\":\\"hub_issue_host_execution_ticket\\"},\\"status\\":\\"pending\\"}"}"`);
  });
});
