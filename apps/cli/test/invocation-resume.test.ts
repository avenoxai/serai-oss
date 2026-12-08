import { describe, expect, it } from "vitest";
import {
  createDemoDataset,
  invokeToolThroughHub,
  InMemoryHubStore,
  type ComposioAdapter,
  type Mem0ProviderAdapter,
  type ToolCatalogEntry
} from "@serai/core";
import { cliDispatchHydrationOptionsForLabel, invocationEnvelopeExitStatus } from "../src/dispatch/helpers.js";
import { handleInvocationResumeCommand } from "../src/handlers/invocation-resume.js";
import { commandHelpDetails, commands } from "../src/cli-help.js";
import { recordHydrationReads } from "./helpers/hydration-read-recorder.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex"
};

function tool(): ToolCatalogEntry {
  return {
    id: "tool_cli_resume",
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    integrationConnectionId: "int_composio",
    provider: "composio",
    providerToolSlug: "CLI_RESUME",
    name: "cli.resume_external",
    namespace: "cli",
    description: "CLI resume fixture",
    riskLevel: "external",
    requiresApproval: true,
    inputSchema: { type: "object" }
  };
}

async function fixture() {
  const dataset = createDemoDataset();
  dataset.tools.push(tool());
  const store = new InMemoryHubStore(dataset);
  const gated = await invokeToolThroughHub({
    store,
    ...scope,
    surface: "codex",
    toolName: "cli.resume_external",
    toolInput: { exact: "cli-original" },
    enrichment: false
  });
  if (!gated.approval || !gated.resumeHandle) throw new Error("missing handle");
  return { store, approval: gated.approval, handle: gated.resumeHandle };
}

describe("invocation resume CLI handler", () => {
  it("reports pending and unknown handles without executing", async () => {
    const { store, handle } = await fixture();
    const pending = await handleInvocationResumeCommand({
      command: "invocation-status",
      flags: { handle },
      runtimeStore: store,
      ...scope
    }) as { status: string };
    expect(pending.status).toBe("resume_pending");

    const unknown = await handleInvocationResumeCommand({
      command: "invocation-status",
      flags: { handle: "missing" },
      runtimeStore: store,
      ...scope
    }) as { status: string };
    expect(unknown.status).toBe("resume_unknown");
  });

  it("resumes an approved handle with the original input", async () => {
    const { store, approval, handle } = await fixture();
    store.decideApproval({
      ...scope,
      approvalId: approval.id,
      actorId: scope.actorId,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approved CLI resume",
      ownerOverride: true
    });
    const observed: unknown[] = [];
    const adapter: ComposioAdapter = {
      executeTool: async (input) => {
        observed.push(input.arguments);
        return { successful: true, data: { ok: true } };
      }
    };
    const result = await handleInvocationResumeCommand({
      command: "invocation-resume",
      flags: { handle, surface: "codex" },
      runtimeStore: store,
      ...scope,
      composioAdapter: adapter
    }) as { status: string; decision: string };
    expect(result).toMatchObject({ status: "resumed", decision: "executed" });
    expect(observed).toEqual([{ exact: "cli-original" }]);
  });

  it("refuses an expected host-command binding mismatch before adapter execution", async () => {
    const { store, approval, handle } = await fixture();
    store.decideApproval({
      ...scope,
      approvalId: approval.id,
      actorId: scope.actorId,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approved mismatch probe",
      ownerOverride: true
    });
    let executions = 0;
    const result = await handleInvocationResumeCommand({
      command: "invocation-resume",
      flags: { handle, surface: "codex" },
      runtimeStore: store,
      ...scope,
      composioAdapter: {
        executeTool: async () => {
          executions += 1;
          return { successful: true, data: { ok: true } };
        }
      },
      expectedHostCommand: {
        toolName: "host.command.db-cost-snapshot-v1",
        resolverId: "db-cost-snapshot-v1",
        statementId: "Q10_RELATIONS_P25",
        offset: 0,
        idempotencyKey: "snapshot-page",
        descriptorHash: "a".repeat(64),
        argvHash: "b".repeat(64)
      }
    }) as { status: string; code: string };

    expect(result).toMatchObject({
      status: "binding_mismatch",
      code: "invocation_resume_binding_mismatch"
    });
    expect(executions).toBe(0);
    expect(store.snapshot().approvals.find((candidate) => candidate.id === handle)?.consumedAt)
      .toBeUndefined();
  });

  it("preserves the Mem0 transport and credential resolver across approval resume", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const gated = await invokeToolThroughHub({
      store,
      ...scope,
      surface: "codex",
      toolName: "hub.offload_memory_to_mem0",
      toolInput: {
        namespace: "project.fact",
        subject: "CLI resume Mem0",
        content: "The CLI must preserve provider runtime dependencies across approval resume.",
        sourceReceiptIds: ["receipt_context"]
      },
      enrichment: false
    });
    if (!gated.approval || !gated.resumeHandle) throw new Error("missing Mem0 approval handle");
    store.decideApproval({
      ...scope,
      approvalId: gated.approval.id,
      actorId: scope.actorId,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approved CLI Mem0 resume",
      ownerOverride: true
    });

    const resolvedRefs: string[] = [];
    const requests: unknown[] = [];
    const mem0Adapter: Mem0ProviderAdapter = {
      addAndAwaitAcknowledgement: async (input) => {
        requests.push(input.request);
        return {
          eventId: "evt_cli_resume",
          status: "succeeded",
          providerStatus: "SUCCEEDED",
          externalMemoryIds: ["mem_cli_resume"],
          attempts: 1
        };
      }
    };
    const result = await handleInvocationResumeCommand({
      command: "invocation-resume",
      flags: { handle: gated.resumeHandle, surface: "codex" },
      runtimeStore: store,
      ...scope,
      resolveCredential: async (credentialRef) => {
        resolvedRefs.push(credentialRef);
        return "mem0_test_cli_resume";
      },
      mem0Adapter
    }) as {
      status: string;
      decision: string;
      output?: { candidateStatus?: string; providerAcknowledgement?: { eventId?: string; externalMemoryIds?: string[] } };
    };

    expect(result).toMatchObject({
      status: "resumed",
      decision: "executed",
      output: {
        candidateStatus: "offloaded",
        reconciliationRequired: true,
        memoryId: undefined,
        providerAcknowledgement: {
          eventId: "evt_cli_resume",
          externalMemoryIds: ["mem_cli_resume"]
        }
      }
    });
    expect(resolvedRefs).toEqual(["vault://mem0/ws_demo/agent_codex"]);
    expect(requests).toHaveLength(1);
    expect(store.snapshot().memories.some((memory) => memory.subject === "CLI resume Mem0")).toBe(false);
  });

  it("requires a handle and extends the bounded invoke-tool diet with the recovery preflight facets", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await expect(handleInvocationResumeCommand({
      command: "invocation-resume",
      flags: { surface: "codex" },
      runtimeStore: store,
      ...scope
    })).rejects.toThrow(/requires --handle/i);
    const base = cliDispatchHydrationOptionsForLabel("invoke-tool");
    for (const command of ["invocation-resume", "invocation-status"]) {
      const options = cliDispatchHydrationOptionsForLabel(command);
      expect(new Set(options.sections)).toEqual(new Set([...(base.sections ?? []), "approvals", "encryption"]));
      expect(new Set(options.requiredSections)).toEqual(new Set([...base.requiredSections, "approvals", "encryption"]));
    }
    expect(commands).toEqual(expect.arrayContaining(["invocation-resume", "invocation-status"]));
    expect(commandHelpDetails["invocation-resume"]?.examples)
      .toContain("hub invocation-resume --handle <resume-handle> --json");
    expect(commandHelpDetails["invocation-resume"]?.synopsis).toContain("same trusted adapter");
    expect(cliDispatchHydrationOptionsForLabel("invoke-host-command").sections)
      .toEqual(cliDispatchHydrationOptionsForLabel("invoke-tool").sections);
  });
});

// The exit status index.ts applies is `invocationEnvelopeExitStatus(commandVariant, payload)` over
// the payload the handler returned. These run the real handler on a real store and read the status
// with that same helper: a resume that ran nothing must not look like success to `&&`.
describe("invocation resume exit status", () => {
  const adapter: ComposioAdapter = {
    executeTool: async () => ({ successful: true, data: { ok: true } })
  };

  async function run(command: "invocation-resume" | "invocation-status", store: InMemoryHubStore, handle: string) {
    const payload = await handleInvocationResumeCommand({
      command,
      flags: { handle, surface: "codex" },
      runtimeStore: store,
      ...scope,
      composioAdapter: adapter
    }) as { status?: string; decision?: string };
    return { payload, exit: invocationEnvelopeExitStatus(command, payload) };
  }

  function decide(store: InMemoryHubStore, approvalId: string, decision: "approved" | "rejected") {
    store.decideApproval({
      ...scope,
      approvalId,
      actorId: scope.actorId,
      decision,
      decidedBy: "user_avenox",
      reason: `${decision} for the exit-status probe`,
      ownerOverride: true
    });
  }

  it("exits 1 while the approval is still pending and runs nothing", async () => {
    const { store, handle } = await fixture();
    const receipts = store.snapshot().receipts.length;

    const resumed = await run("invocation-resume", store, handle);

    expect(resumed.payload.status).toBe("resume_pending");
    expect(resumed.payload.decision).toBeUndefined();
    expect(resumed.exit).toBe(1);
    expect(store.snapshot().receipts).toHaveLength(receipts);
  });

  it("exits 0 once approved and executed, then 1 for a second resume that cannot run again", async () => {
    const { store, approval, handle } = await fixture();
    decide(store, approval.id, "approved");

    const first = await run("invocation-resume", store, handle);
    expect(first.payload).toMatchObject({ status: "resumed", decision: "executed" });
    expect(first.exit).toBe(0);

    const second = await run("invocation-resume", store, handle);
    expect(second.payload.status).toBe("resume_already_executed");
    expect(second.exit).toBe(1);
  });

  it("exits 1 for a denied approval", async () => {
    const { store, approval, handle } = await fixture();
    decide(store, approval.id, "rejected");

    const resumed = await run("invocation-resume", store, handle);

    expect(resumed.payload.status).toBe("resume_denied");
    expect(resumed.exit).toBe(1);
  });

  it("exits 1 for a handle that does not exist in the caller's scope", async () => {
    const { store } = await fixture();

    const resumed = await run("invocation-resume", store, "approval_that_does_not_exist");

    expect(resumed.payload.status).toBe("resume_unknown");
    expect(resumed.exit).toBe(1);
  });

  it("exits 1 for a blocked binding mismatch", async () => {
    const { store, approval, handle } = await fixture();
    decide(store, approval.id, "approved");
    const payload = await handleInvocationResumeCommand({
      command: "invocation-resume",
      flags: { handle, surface: "codex" },
      runtimeStore: store,
      ...scope,
      composioAdapter: adapter,
      expectedHostCommand: {
        toolName: "host.command.db-cost-snapshot-v1",
        resolverId: "db-cost-snapshot-v1",
        statementId: "Q10_RELATIONS_P25",
        offset: 0,
        idempotencyKey: "snapshot-page",
        descriptorHash: "a".repeat(64),
        argvHash: "b".repeat(64)
      }
    });

    expect(payload).toMatchObject({ decision: "blocked", status: "binding_mismatch" });
    expect(invocationEnvelopeExitStatus("invocation-resume", payload)).toBe(1);
  });

  it.each([
    ["pending", undefined, "resume_pending"],
    ["approved", "approved", "resume_resumable"],
    ["denied", "rejected", "resume_denied"]
  ] as const)("invocation-status claims no exit status for a %s handle (a read that succeeded exits 0)", async (_label, decision, expected) => {
    const { store, approval, handle } = await fixture();
    if (decision) decide(store, approval.id, decision);
    const receipts = store.snapshot().receipts.length;

    const read = await run("invocation-status", store, handle);

    expect(read.payload.status).toBe(expected);
    expect(read.exit).toBeUndefined();
    // A status read executes nothing and writes no receipt.
    expect(store.snapshot().receipts).toHaveLength(receipts);
  });

  it("invocation-status claims no exit status for an unknown or already executed handle", async () => {
    const { store, approval, handle } = await fixture();
    expect((await run("invocation-status", store, "approval_that_does_not_exist")).exit).toBeUndefined();
    decide(store, approval.id, "approved");
    expect((await run("invocation-resume", store, handle)).exit).toBe(0);

    const after = await run("invocation-status", store, handle);
    expect(after.payload.status).toBe("resume_already_executed");
    expect(after.exit).toBeUndefined();
  });
});

// GPF A2 (re-ported 2026-09-26): the recovery verbs read their approval, and resume/status open the
// sealed replay, before any governed invoke reaches phase two. The borrowed invoke-tool phase-one
// diet names neither facet, so on the live store every handle read as unknown. These recorded proofs
// run the real handlers over an instrumented store and fail on any read outside the dispatch diet.
describe("recovery CLI hydration before governed phase two", () => {
  it.each(["invocation-status", "invocation-resume"] as const)("%s reads the approval and the sealed replay inside its diet", async (command) => {
    const { store, handle, approval } = await fixture();
    expect(approval.metadata?.resumableInvocation).toBeDefined();
    const recorder = recordHydrationReads(store);
    try {
      const options = cliDispatchHydrationOptionsForLabel(command);
      const result = await handleInvocationResumeCommand({ command, flags: { handle, surface: "codex" }, runtimeStore: recorder.store, ...scope });
      expect(result).toMatchObject({ status: "resume_pending" });
      for (const collection of ["approvals", "encryptedPayloads", "keyRecords"]) expect(recorder.reads).toContain(collection);
      expect(recorder.violations(options.sections)).toEqual([]);
      // Without the recovery facets the same reads fall outside the borrowed invoke diet.
      expect(recorder.violations(cliDispatchHydrationOptionsForLabel("invoke-tool").sections))
        .toEqual(expect.arrayContaining([expect.stringMatching(/^approvals: /), expect.stringMatching(/^encryptedPayloads: /)]));
    } finally { recorder.restore(); }
  });
});
