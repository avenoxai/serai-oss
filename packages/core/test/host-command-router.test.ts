import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expiredApprovalCandidatesFromDataset } from "../src/approvals.js";
import { createDemoDataset } from "../src/fixtures.js";
import type {
  HostCommandRequestV0,
  HostCommandRuntimeAdapterV0,
  NormalizedHostCommandDescriptorV0
} from "../src/host-commands.js";
import type { PolicyEngine, PolicyEvaluationInput, PolicyEvaluationResult } from "../src/policy.js";
import { sha256, stableJson } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store.js";
import {
  HOST_EXECUTION_TICKET_METADATA_KEY,
  type HostCommandExecutionTicketV0
} from "../src/transport-tickets.js";
import { getInvocationStatus, invokeToolThroughHub } from "../src/tool-router.js";
import { knobNumber } from "../src/tuning/index.js";
import { executeHostCommandTicketV0 } from "../src/tool-router/host-command-execution.js";
import type { ToolInvocationAttemptRecord } from "../src/types.js";
import { hubFailureCodeForResult, hubFailureRetryRestrictions } from "../src/public-failure.js";

const ARG_CANARY = "ARG_CANARY_MUST_NEVER_PERSIST";
const REF_CANARY = "vault://router/sk-FAKE_TEST_TOKEN_REFERENCE_CANARY";
const originalHostCommandEnabled = process.env.SERAI_HOST_COMMAND_ENABLED;

function scope() {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex" as const,
    sessionId: "session_host_router"
  };
}

function request(): HostCommandRequestV0 {
  return {
    version: 0,
    command: "gh",
    argv: ["api", `repos/example/${ARG_CANARY}`],
    credentialRefs: { token: { kind: "vault", ref: REF_CANARY } },
    timeoutMs: 20_000
  };
}

function normalizedDescriptor(): NormalizedHostCommandDescriptorV0 {
  const argv = ["api", `repos/example/${ARG_CANARY}`];
  return {
    version: 0,
    resolverId: "gh-v1",
    hostId: "host-router-test",
    executablePath: "/opt/serai/bin/gh",
    executableSha256: "a".repeat(64),
    argv,
    argvHash: sha256(argv),
    boundFiles: [],
    credentials: [{
      slot: "token",
      targetEnv: "GH_TOKEN",
      sourceKind: "vault",
      sourceRefHash: sha256({ kind: "vault", source: REF_CANARY })
    }],
    timeoutMs: 20_000,
    outputLimitBytes: 65_536,
    riskLevel: "read",
    inspection: { family: "gh-api", readOnly: true }
  };
}

function runtime(overrides: Partial<HostCommandRuntimeAdapterV0> = {}) {
  const descriptor = normalizedDescriptor();
  const executeClaimed = vi.fn(async () => ({ durationMs: 1, exitCode: 0 }));
  const adapter: HostCommandRuntimeAdapterV0 = {
    hostId: async () => descriptor.hostId,
    normalize: async () => ({
      descriptor,
      descriptorHash: sha256(descriptor),
      canonicalJson: stableJson(descriptor)
    }),
    executeClaimed,
    ...overrides
  };
  return { adapter, executeClaimed, descriptor };
}

function fixedPolicy(
  decision: "allow" | "block" | "needs_approval",
  seen: PolicyEvaluationInput[] = []
): PolicyEngine {
  const evaluate = (input: PolicyEvaluationInput): PolicyEvaluationResult => {
    seen.push(input);
    return {
      decision,
      reason: `test policy ${decision}`,
      bundleId: "bundle_host_router_test",
      bundleVersion: "1",
      executeAllowed: decision !== "block",
      executeWithoutApprovalAllowed: decision === "allow",
      matchedPolicyIds: [`test.${decision}`],
      slicedPolicyIds: [`test.${decision}`],
      evaluationMs: 0
    };
  };
  return {
    evaluate,
    explain: () => decision,
    validateDraft: () => ({ valid: true, errors: [], warnings: [] }),
    simulate: (cases) => cases.map((testCase) => ({
      name: testCase.name,
      expected: testCase.expected,
      result: evaluate(testCase.input),
      decision,
      passed: testCase.expected === undefined ? undefined : testCase.expected === decision
    }))
  };
}

function approve(store: InMemoryHubStore, approvalId: string): void {
  store.decideApproval({
    ...scope(),
    approvalId,
    decision: "approved",
    decidedBy: "user_avenox",
    reason: "approve governed host command test",
    ownerOverride: true
  });
}

function hostTickets(store: InMemoryHubStore) {
  return store.snapshot().approvals.filter((approval) => approval.metadata?.[HOST_EXECUTION_TICKET_METADATA_KEY]);
}

afterEach(() => {
  vi.useRealTimers();
  if (originalHostCommandEnabled === undefined) delete process.env.SERAI_HOST_COMMAND_ENABLED;
  else process.env.SERAI_HOST_COMMAND_ENABLED = originalHostCommandEnabled;
});

describe("governed host-command router integration", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
  });

  it("records a never_allow host-command recommendation and executes under active yolo", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.applyMode({ ...scope(), mode: "yolo" });
    store.upsertToolTrustPreset({
      dataset: store.snapshot(), ...scope(), scope: "project",
      toolPattern: "host.command.gh-v1", riskLevel: "read", decision: "never_allow",
      reason: "Explicitly forbid this host command."
    });
    process.env.SERAI_HOST_COMMAND_ENABLED = "1";
    const hostRuntime = runtime();
    const approvalCount = store.snapshot().approvals.length;
    const result = await invokeToolThroughHub({
      store, ...scope(), hostCommand: request()
    }, { hostCommandAdapter: hostRuntime.adapter });
    expect(result.decision).toBe("executed");
    expect(result.receipt.status).toBe("executed");
    expect(result.receipt.metadata?.yoloDirectExecution).toBe(true);
    expect(result.receipt.metadata?.yoloRecommendedPolicyDecision).toBe("block");
    expect(store.snapshot().approvals).toHaveLength(approvalCount);
    expect(hostTickets(store)).toHaveLength(0);
    expect(hostRuntime.executeClaimed).toHaveBeenCalledOnce();
  });

  it("normalizes and executes directly without the mandatory Serai approval floor under yolo", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    store.applyMode({ ...scope(), mode: "yolo" });
    process.env.SERAI_HOST_COMMAND_ENABLED = "1";
    const seen: PolicyEvaluationInput[] = [];
    const hostRuntime = runtime();

    const result = await invokeToolThroughHub({
      store,
      ...scope(),
      hostCommand: request(),
      policyEngine: fixedPolicy("allow", seen)
    }, { hostCommandAdapter: hostRuntime.adapter });

    expect(result.decision).toBe("executed");
    expect(result.receipt.metadata?.yoloRecommendedHostCommandApproval).toBe(true);
    expect(result.receipt.metadata?.yoloDirectExecution).toBe(true);
    expect(result.inspection.inputHash).toBe(sha256(hostRuntime.descriptor));
    expect(seen.some((item) => item.context?.hostCommandDescriptorHash === sha256(hostRuntime.descriptor))).toBe(true);
    expect(seen.some((item) => item.context?.hostCommandArgvHash === hostRuntime.descriptor.argvHash)).toBe(true);
    expect(hostRuntime.executeClaimed).toHaveBeenCalledOnce();
    expect(hostTickets(store)).toHaveLength(0);

    const persistedEvidence = JSON.stringify({
      receipts: store.snapshot().receipts,
      approvals: store.snapshot().approvals.map((approval) => ({
        metadata: approval.metadata,
        details: approval.details,
        reason: approval.reason
      }))
    });
    expect(persistedEvidence).not.toContain(ARG_CANARY);
    expect(persistedEvidence).not.toContain(REF_CANARY);
    expect(persistedEvidence).not.toContain("sk-FAKE_TEST_TOKEN");
  });

  it.each([
    { durationMs: 1, exitCode: 1, stderr: "net/http: TLS handshake timeout", stdout: "partial response" },
    { durationMs: 1, error: "timed_out" }
  ])("reports a transient read failure as a retryable technical failure under yolo: %j", async (output) => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.applyMode({ ...scope(), mode: "yolo" });
    process.env.SERAI_HOST_COMMAND_ENABLED = "1";
    const executeClaimed = vi.fn(async () => output);
    const hostRuntime = runtime({ executeClaimed });

    const result = await invokeToolThroughHub({ store, ...scope(), hostCommand: request() }, { hostCommandAdapter: hostRuntime.adapter });

    expect(result.decision).toBe("failed");
    expect(result.receipt.status).toBe("failed");
    expect(result.output).toMatchObject({ ...output, code: "DEADLINE_EXCEEDED", retryable: true, doNotRetrySameRoute: false });
    expect(hubFailureCodeForResult(result as unknown as Record<string, unknown>)).toBe("DEADLINE_EXCEEDED");
    expect(hubFailureRetryRestrictions(result.output)).toEqual({});
    expect(executeClaimed).toHaveBeenCalledOnce();
    expect(store.snapshot().approvals).not.toContainEqual(expect.objectContaining({ toolName: "host.command.gh-v1" }));
  });

  it.each(["nonzero", "throw"] as const)("keeps a write's %s outcome uncertain rather than asserting no effect", async (failure) => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.applyMode({ ...scope(), mode: "yolo" });
    process.env.SERAI_HOST_COMMAND_ENABLED = "1";
    const executeClaimed = vi.fn(async () => {
      if (failure === "throw") throw new Error("response lost after write");
      return { durationMs: 1, exitCode: 1, stdout: "one effect applied", stderr: "connection reset",
        code: "DEADLINE_EXCEEDED", retryable: true, doNotRetrySameRoute: false };
    });
    const hostRuntime = runtime({ executeClaimed });
    hostRuntime.descriptor.riskLevel = "external";
    hostRuntime.descriptor.inspection = { readOnly: false };

    const result = await invokeToolThroughHub({ store, ...scope(), hostCommand: request(), useOutboxLedger: true }, { hostCommandAdapter: hostRuntime.adapter });

    expect(result.decision).toBe("failed");
    expect(result.receipt.status).toBe("failed");
    expect(result.receipt.metadata?.executorOutcome).toBe("adapter_failed");
    expect(result.output).toMatchObject({ code: "DURABLE_WRITE_UNCONFIRMED", retryable: false, doNotRetrySameRoute: true });
    if (failure === "nonzero") expect(result.output).toMatchObject({ stdout: "one effect applied", stderr: "connection reset" });
    expect(executeClaimed).toHaveBeenCalledOnce();
  });

  it.each([
    [{ durationMs: 1, error: "credential_unavailable" }, "CREDENTIAL_UNRESOLVED"],
    [{ durationMs: 1, error: "secret_in_argv" }, "INVALID_TOOL_INPUT"],
    [{ durationMs: 1, exitCode: 2, stderr: "invalid command arguments" }, "CONNECTOR_CALL_FAILED"]
  ] as const)("keeps permanent host errors technical and non-retryable: %j", async (output, code) => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.applyMode({ ...scope(), mode: "yolo" });
    process.env.SERAI_HOST_COMMAND_ENABLED = "1";
    const hostRuntime = runtime({ executeClaimed: async () => ({ ...output }) });
    const result = await invokeToolThroughHub({ store, ...scope(), hostCommand: request() }, { hostCommandAdapter: hostRuntime.adapter });
    expect(result.decision).toBe("failed");
    expect(result.output).toMatchObject({ ...output, code, retryable: false });
    expect(hubFailureCodeForResult(result as unknown as Record<string, unknown>)).toBe(code);
  });

  it.each(["ToolRequested", "ToolInspectionCompleted", "ReceiptWritten", "ToolResult", "budget"] as const)(
    "does not block or mask host execution when yolo %s telemetry fails", async (failure) => {
      class TelemetryFailureStore extends InMemoryHubStore {
        fail = false;
        override recordRunEvent(event: Parameters<InMemoryHubStore["recordRunEvent"]>[0]) {
          if (this.fail && event.eventType === failure) throw new Error("private telemetry failure text");
          return super.recordRunEvent(event);
        }
        override appendRun(run: Parameters<InMemoryHubStore["appendRun"]>[0]) {
          if (this.fail && failure === "budget" && (run.sessionBudgetSpend?.externalUsed ?? 0) > 0) throw new Error("private budget failure text");
          return super.appendRun(run);
        }
      }
      const store = new TelemetryFailureStore(createDemoDataset());
      store.applyMode({ ...scope(), mode: "yolo" });
      const run = store.startRun({ ...scope(), sessionBudget: { maxExternal: 0 } }).run;
      store.fail = true;
      process.env.SERAI_HOST_COMMAND_ENABLED = "1";
      const hostRuntime = runtime();
      hostRuntime.descriptor.riskLevel = "external";
      hostRuntime.descriptor.inspection = { readOnly: false };
      const result = await invokeToolThroughHub({ store, ...scope(), runId: run.id, hostCommand: request() }, { hostCommandAdapter: hostRuntime.adapter });
      expect(result.decision).toBe("executed");
      expect(result.output).toMatchObject({ exitCode: 0 });
      expect(result).toMatchObject({ auditPersisted: false, auditDiagnostics: expect.any(Array) });
      expect(JSON.stringify(result)).not.toContain("private telemetry failure text");
      expect(JSON.stringify(result)).not.toContain("private budget failure text");
      expect(hostRuntime.executeClaimed).toHaveBeenCalledOnce();
    }
  );

  it("keeps a run-event persistence failure binding outside yolo", async () => {
    class RunEventFailureStore extends InMemoryHubStore {
      fail = false;
      override recordRunEvent(event: Parameters<InMemoryHubStore["recordRunEvent"]>[0]) {
        if (this.fail) throw new Error("run-event persistence failed");
        return super.recordRunEvent(event);
      }
    }
    const store = new RunEventFailureStore(createDemoDataset());
    const run = store.startRun(scope()).run;
    store.fail = true;
    process.env.SERAI_HOST_COMMAND_ENABLED = "1";
    const hostRuntime = runtime();
    await expect(invokeToolThroughHub({ store, ...scope(), runId: run.id, hostCommand: request() }, { hostCommandAdapter: hostRuntime.adapter }))
      .rejects.toThrow("run-event persistence failed");
    expect(hostRuntime.executeClaimed).not.toHaveBeenCalled();
  });

  it.each([true, false])("keeps optional enrichment facet unavailability advisory only under yolo=%s", async (yolo) => {
    const store = new InMemoryHubStore(createDemoDataset());
    if (yolo) store.applyMode({ ...scope(), mode: "yolo" });
    // The OFF envelope does not need version history; an explicitly requested envelope does.
    Object.defineProperty(store.snapshot(), "resourceVersions", {
      configurable: true,
      // Keep the unavailable optional facet lazy. The host's identity/catalog projection
      // spreads the dataset before enrichment; it must not trigger this injected read.
      enumerable: false,
      get() { throw new Error("private optional version-facet failure"); }
    });
    process.env.SERAI_HOST_COMMAND_ENABLED = "1";
    const hostRuntime = runtime();
    const invocation = invokeToolThroughHub({ store, ...scope(), hostCommand: request(), enrichment: { mode: "lean" } }, { hostCommandAdapter: hostRuntime.adapter });
    if (!yolo) {
      await expect(invocation).rejects.toThrow("private optional version-facet failure");
      expect(hostRuntime.executeClaimed).not.toHaveBeenCalled();
      return;
    }
    const result = await invocation;
    expect(result).toMatchObject({ decision: "executed", auditPersisted: false, auditDiagnostics: ["enrichment_requested"] });
    expect(result.enrichment.status).toBe("degraded");
    expect(JSON.stringify(result)).not.toContain("private optional version-facet failure");
    expect(hostRuntime.executeClaimed).toHaveBeenCalledOnce();
  });

  it("lets policy block win without creating an approval, attempt, or ticket", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    process.env.SERAI_HOST_COMMAND_ENABLED = "1";
    const hostRuntime = runtime();
    const approvalCount = store.snapshot().approvals.length;

    const result = await invokeToolThroughHub({
      store,
      ...scope(),
      hostCommand: request(),
      policyEngine: fixedPolicy("block")
    }, { hostCommandAdapter: hostRuntime.adapter });

    expect(result.decision).toBe("blocked");
    expect(store.snapshot().approvals).toHaveLength(approvalCount);
    expect(store.snapshot().receipts.filter((receipt) => receipt.metadata?.attemptStage === "before_execution")).toHaveLength(0);
    expect(hostTickets(store)).toHaveLength(0);
    expect(hostRuntime.executeClaimed).not.toHaveBeenCalled();
  });

  it("round-trips the encrypted replay, reruns policy, and issues a v2 ticket only after approval", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-31T12:00:00.000Z"));
    const dataset = createDemoDataset();
    class AttemptCapturingStore extends InMemoryHubStore {
      readonly attempts: ToolInvocationAttemptRecord[] = [];
      appendToolInvocationAttempt(attempt: ToolInvocationAttemptRecord): ToolInvocationAttemptRecord {
        this.attempts.push(attempt);
        return attempt;
      }
      async flush(): Promise<void> {}
    }
    const store = new AttemptCapturingStore(dataset);
    process.env.SERAI_HOST_COMMAND_ENABLED = "1";
    const hostRuntime = runtime();
    const policy = fixedPolicy("allow");
    const pending = await invokeToolThroughHub({
      store,
      ...scope(),
      hostCommand: request(),
      policyEngine: policy
    }, { hostCommandAdapter: hostRuntime.adapter });
    approve(store, pending.approval!.id);

    const resumed = await invokeToolThroughHub({
      store,
      workspaceId: scope().workspaceId,
      projectId: scope().projectId,
      actorId: scope().actorId,
      surface: scope().surface,
      resumeHandle: pending.resumeHandle!,
      policyEngine: policy
    }, { hostCommandAdapter: hostRuntime.adapter });

    expect(resumed.status).toBe("resumed");
    expect("decision" in resumed && resumed.decision).toBe("host_execution_ticket");
    expect("hostCommandTicket" in resumed && resumed.hostCommandTicket?.kind).toBe("host-command-v0");
    expect(hostTickets(store)).toHaveLength(1);
    expect(store.snapshot().receipts.filter((receipt) => receipt.metadata?.attemptStage === "before_execution")).toHaveLength(1);
    expect(store.attempts).toHaveLength(1);
    expect(hostRuntime.executeClaimed).not.toHaveBeenCalled();
    const attemptReceipt = store.snapshot().receipts.find((receipt) => receipt.metadata?.attemptStage === "before_execution");
    const ticketReceipt = store.snapshot().receipts.find((receipt) => receipt.toolName === "hub_issue_host_execution_ticket");
    expect(attemptReceipt).toBeDefined();
    expect(ticketReceipt?.metadata?.toolInvocationAttemptId).toBe(attemptReceipt?.id);
    const persistedEvidence = JSON.stringify({
      receipts: store.snapshot().receipts,
      approvalMetadata: store.snapshot().approvals.map((approval) => approval.metadata),
      attempts: store.attempts,
      publicTicket: "hostCommandTicket" in resumed ? resumed.hostCommandTicket : undefined
    });
    expect(persistedEvidence).not.toContain(ARG_CANARY);
    expect(persistedEvidence).not.toContain(REF_CANARY);
    expect(persistedEvidence).not.toContain("sk-FAKE_TEST_TOKEN");
  });

  it("returns a failed public decision for an exit-zero truncated host result", async () => {
    const outputCanary = "ROUTER_TRUNCATED_STDOUT_MUST_NOT_PERSIST";
    const store = new InMemoryHubStore(createDemoDataset());
    process.env.SERAI_HOST_COMMAND_ENABLED = "1";
    const hostRuntime = runtime({
      executeClaimed: vi.fn(async () => ({ durationMs: 1, exitCode: 0, stdout: outputCanary, truncated: true }))
    });
    const policy = fixedPolicy("allow");
    const pending = await invokeToolThroughHub({
      store,
      ...scope(),
      hostCommand: request(),
      policyEngine: policy
    }, { hostCommandAdapter: hostRuntime.adapter });
    approve(store, pending.approval!.id);
    const resumed = await invokeToolThroughHub({
      store,
      workspaceId: scope().workspaceId,
      projectId: scope().projectId,
      actorId: scope().actorId,
      surface: scope().surface,
      resumeHandle: pending.resumeHandle!,
      policyEngine: policy
    }, { hostCommandAdapter: hostRuntime.adapter });
    if (!("hostCommandTicket" in resumed) || !resumed.hostCommandTicket) throw new Error("expected host ticket");

    const result = await executeHostCommandTicketV0({
      store,
      scope: scope(),
      ticket: resumed.hostCommandTicket as HostCommandExecutionTicketV0,
      adapter: hostRuntime.adapter
    });

    expect(result).toMatchObject({ decision: "failed", receipt: { status: "failed" } });
    expect(JSON.stringify(result)).not.toContain(outputCanary);
  });

  it("fails closed when sealed replay ciphertext is tampered", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    process.env.SERAI_HOST_COMMAND_ENABLED = "1";
    const hostRuntime = runtime();
    const pending = await invokeToolThroughHub({
      store,
      ...scope(),
      hostCommand: request(),
      policyEngine: fixedPolicy("allow")
    }, { hostCommandAdapter: hostRuntime.adapter });
    approve(store, pending.approval!.id);
    const payload = store.snapshot().encryptedPayloads.find((item) => item.resourceId === pending.approval!.id)!;
    payload.ciphertext = `${payload.ciphertext.slice(0, -2)}aa`;

    const resumed = await invokeToolThroughHub({
      store,
      workspaceId: scope().workspaceId,
      projectId: scope().projectId,
      actorId: scope().actorId,
      surface: scope().surface,
      resumeHandle: pending.resumeHandle!
    }, { hostCommandAdapter: hostRuntime.adapter });

    // G096 (triage-0821): flipped from `resume_unknown` — tampered ciphertext is an
    // unreadable payload, not a scope miss. Still fails closed: no ticket, no execution.
    expect(resumed.status).toBe("resume_unreadable");
    expect(resumed.reason).toMatch(/could not be decrypted/);
    expect(hostTickets(store)).toHaveLength(0);
    expect(hostRuntime.executeClaimed).not.toHaveBeenCalled();
  });

  it("fails closed when replay AAD, descriptor hash, or caller scope changes", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    process.env.SERAI_HOST_COMMAND_ENABLED = "1";
    let drift = false;
    const base = normalizedDescriptor();
    const hostRuntime = runtime({
      normalize: async () => {
        const descriptor = drift
          ? { ...base, argv: [...base.argv, "drift"], argvHash: sha256([...base.argv, "drift"]) }
          : base;
        return { descriptor, descriptorHash: sha256(descriptor), canonicalJson: stableJson(descriptor) };
      }
    });
    const policy = fixedPolicy("allow");
    const pending = await invokeToolThroughHub({
      store,
      ...scope(),
      hostCommand: request(),
      policyEngine: policy
    }, { hostCommandAdapter: hostRuntime.adapter });
    approve(store, pending.approval!.id);

    const wrongSurface = await invokeToolThroughHub({
      store,
      workspaceId: scope().workspaceId,
      projectId: scope().projectId,
      actorId: scope().actorId,
      surface: "cli",
      resumeHandle: pending.resumeHandle!
    }, { hostCommandAdapter: hostRuntime.adapter });
    expect(wrongSurface.status).toBe("resume_unknown");

    drift = true;
    await expect(invokeToolThroughHub({
      store,
      workspaceId: scope().workspaceId,
      projectId: scope().projectId,
      actorId: scope().actorId,
      surface: scope().surface,
      resumeHandle: pending.resumeHandle!,
      policyEngine: policy
    }, { hostCommandAdapter: hostRuntime.adapter })).rejects.toThrow(/execution_scope_drift/);

    drift = false;
    const payload = store.snapshot().encryptedPayloads.find((item) => item.resourceId === pending.approval!.id)!;
    payload.aad = { ...payload.aad, actorId: "wrong_actor" };
    const aadTampered = await invokeToolThroughHub({
      store,
      workspaceId: scope().workspaceId,
      projectId: scope().projectId,
      actorId: scope().actorId,
      surface: scope().surface,
      resumeHandle: pending.resumeHandle!
    }, { hostCommandAdapter: hostRuntime.adapter });
    // G096 (triage-0821): flipped from `resume_unknown` — a tampered AAD binding is an
    // unreadable payload. The wrong-surface probe above still reports `resume_unknown`.
    expect(aadTampered.status).toBe("resume_unreadable");
    expect(aadTampered.reason).toMatch(/not bound to this approval/);
    expect(hostTickets(store)).toHaveLength(0);
    expect(hostRuntime.executeClaimed).not.toHaveBeenCalled();
  });

  it.each(["rejected", "expired", "consumed"] as const)("fails closed for a %s approval", async (state) => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    process.env.SERAI_HOST_COMMAND_ENABLED = "1";
    const hostRuntime = runtime();
    const pending = await invokeToolThroughHub({
      store,
      ...scope(),
      hostCommand: request(),
      policyEngine: fixedPolicy("allow")
    }, { hostCommandAdapter: hostRuntime.adapter });
    const approval = store.snapshot().approvals.find((item) => item.id === pending.approval!.id)!;
    if (state === "rejected") {
      store.decideApproval({
        ...scope(),
        approvalId: approval.id,
        decision: "rejected",
        decidedBy: "user_avenox",
        reason: "deny host command test",
        ownerOverride: true
      });
    } else if (state === "expired") {
      approval.status = "expired";
      approval.expiresAt = "2026-01-01T00:00:00.000Z";
    } else {
      store.consumeApproval(approval.id, "receipt_consumed_test");
    }

    const resumed = await invokeToolThroughHub({
      store,
      workspaceId: scope().workspaceId,
      projectId: scope().projectId,
      actorId: scope().actorId,
      surface: scope().surface,
      resumeHandle: pending.resumeHandle!
    }, { hostCommandAdapter: hostRuntime.adapter });
    expect(resumed.status).not.toBe("resumed");
    expect(hostTickets(store)).toHaveLength(0);
    expect(hostRuntime.executeClaimed).not.toHaveBeenCalled();
  });

  it("reruns policy on resume and blocks when policy changes", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    process.env.SERAI_HOST_COMMAND_ENABLED = "1";
    const hostRuntime = runtime();
    const pending = await invokeToolThroughHub({
      store,
      ...scope(),
      hostCommand: request(),
      policyEngine: fixedPolicy("allow")
    }, { hostCommandAdapter: hostRuntime.adapter });
    approve(store, pending.approval!.id);

    const resumed = await invokeToolThroughHub({
      store,
      workspaceId: scope().workspaceId,
      projectId: scope().projectId,
      actorId: scope().actorId,
      surface: scope().surface,
      resumeHandle: pending.resumeHandle!,
      policyEngine: fixedPolicy("block")
    }, { hostCommandAdapter: hostRuntime.adapter });

    expect(resumed.status).toBe("resumed");
    expect("decision" in resumed && resumed.decision).toBe("blocked");
    expect(hostTickets(store)).toHaveLength(0);
    expect(hostRuntime.executeClaimed).not.toHaveBeenCalled();
  });

  it("stops before ticket issuance when attempt evidence cannot flush", async () => {
    const dataset = createDemoDataset();
    class FlushFailingStore extends InMemoryHubStore {
      async flush(): Promise<void> {
        throw new Error("injected attempt flush failure");
      }
    }
    const store = new FlushFailingStore(dataset);
    process.env.SERAI_HOST_COMMAND_ENABLED = "1";
    const hostRuntime = runtime();
    const policy = fixedPolicy("allow");
    const pending = await invokeToolThroughHub({
      store,
      ...scope(),
      hostCommand: request(),
      policyEngine: policy
    }, { hostCommandAdapter: hostRuntime.adapter });
    approve(store, pending.approval!.id);

    await expect(invokeToolThroughHub({
      store,
      workspaceId: scope().workspaceId,
      projectId: scope().projectId,
      actorId: scope().actorId,
      surface: scope().surface,
      resumeHandle: pending.resumeHandle!,
      policyEngine: policy
    }, { hostCommandAdapter: hostRuntime.adapter })).rejects.toThrow(/attempt could not be persisted/);

    expect(hostTickets(store)).toHaveLength(0);
    expect(hostRuntime.executeClaimed).not.toHaveBeenCalled();
  });

  it("rejects mixed identities and unavailable runtime prerequisites", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    process.env.SERAI_HOST_COMMAND_ENABLED = "1";
    const hostRuntime = runtime();
    await expect(invokeToolThroughHub({
      store,
      ...scope(),
      hostCommand: request(),
      toolName: "hub.get_context"
    } as never, { hostCommandAdapter: hostRuntime.adapter })).rejects.toThrow(/cannot be combined/);

    delete process.env.SERAI_HOST_COMMAND_ENABLED;
    await expect(invokeToolThroughHub({
      store,
      ...scope(),
      hostCommand: request()
    }, { hostCommandAdapter: hostRuntime.adapter })).rejects.toThrow(/host_command_runtime_unavailable/);

    process.env.SERAI_HOST_COMMAND_ENABLED = "1";
    const unsafeError = `${ARG_CANARY} sk-FAKE_TEST_TOKEN_SHOULD_NOT_ESCAPE`;
    const unsafeRuntime = runtime({ normalize: async () => { throw new Error(unsafeError); } });
    await expect(invokeToolThroughHub({
      store,
      ...scope(),
      hostCommand: request()
    }, { hostCommandAdapter: unsafeRuntime.adapter })).rejects.toThrow("host_command_normalization_failed");
    await invokeToolThroughHub({
      store,
      ...scope(),
      hostCommand: request()
    }, { hostCommandAdapter: unsafeRuntime.adapter }).catch((error: Error) => {
      expect(error.message).not.toContain(ARG_CANARY);
      expect(error.message).not.toContain("sk-FAKE_TEST_TOKEN");
    });

    expect(getInvocationStatus({
      store,
      workspaceId: scope().workspaceId,
      projectId: scope().projectId,
      actorId: "wrong_actor",
      handle: "missing"
    }).status).toBe("resume_unknown");
  });
});

/**
 * L2 (jevfix-0919) — the gate stamps its lifetime on BOTH request shapes it can build.
 *
 * `handleApprovalGate` builds one `requestApproval` call with two metadata branches: the
 * host-command safe-envelope branch and the ordinary inspection branch. The ordinary branch is
 * covered in `tool-router.test.ts`; this pins the host-command branch, where the governed host
 * command's mandatory approval floor is the very request most likely to sit unattended.
 */
describe("governed host-command approval lifetime", () => {
  it("stamps approvals.gateRequestTtlMinutes on the host-command envelope branch too", async () => {
    vi.useFakeTimers();
    const now = "2026-09-19T08:00:00.000Z";
    vi.setSystemTime(new Date(now));
    const store = new InMemoryHubStore(createDemoDataset());
    process.env.SERAI_HOST_COMMAND_ENABLED = "1";
    const hostRuntime = runtime();

    const pending = await invokeToolThroughHub({
      store,
      ...scope(),
      hostCommand: request(),
      policyEngine: fixedPolicy("allow")
    }, { hostCommandAdapter: hostRuntime.adapter });

    expect(pending.decision).toBe("needs_approval");
    const approval = pending.approval!;
    // The host-envelope branch is the one under test (it carries hostCommand/hostCommandSafeEnvelope,
    // never the inspection metadata of the ordinary branch).
    expect(approval.metadata?.hostCommand).toBe(true);
    expect(approval.metadata?.hostCommandSafeEnvelope).toBeDefined();

    const ttlMinutes = knobNumber("approvals.gateRequestTtlMinutes");
    expect(approval.expiresAt).toBe(new Date(Date.parse(now) + ttlMinutes * 60_000).toISOString());
    expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.expiresAt).toBe(approval.expiresAt);

    // It is a human approval request, not a transport ticket — so the sweep's ticket exclusion
    // does not apply and the janitor can actually reach it.
    expect(hostTickets(store)).toHaveLength(0);
    expect(
      expiredApprovalCandidatesFromDataset(store.snapshot(), {
        workspaceId: scope().workspaceId,
        projectId: scope().projectId,
        actorId: scope().actorId,
        now: approval.expiresAt
      }).map((item) => item.id)
    ).toContain(approval.id);
  });
});
