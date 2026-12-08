import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  countExpiredUnfinalizedHostExecutionTickets,
  DB_COST_SNAPSHOT_STATEMENTS,
  claimHostCommandExecutionTicket,
  createReceipt,
  createDemoDataset,
  expiredApprovalCandidatesFromDataset,
  finalizeHostExecution,
  finalizeClaimedHostCommandExecution,
  InMemoryHubStore,
  invokeToolThroughHub,
  JsonlHubStore,
  SqliteHubStore,
  issueHostCommandExecutionTicket,
  listPendingApprovalsFromDataset,
  registerMcpConnectionAdapter,
  sha256,
  showHostExecutionTicket,
  showHostCommandExecutionTicket,
  HOST_COMMAND_MAX_OUTPUT_BYTES,
  type HostCommandScopeV0,
  type NormalizedHostCommandDescriptorV0,
  type McpConnection,
  type ToolCatalogEntry
} from "../src/index.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  sessionId: "session_transport_ticket"
};

const hostScope: HostCommandScopeV0 = {
  ...scope,
  runId: "run_transport_ticket"
};

const hostDescriptor: NormalizedHostCommandDescriptorV0 = {
  version: 0,
  resolverId: "gh-v1",
  hostId: "host-primary",
  executablePath: "/usr/local/bin/gh",
  executableSha256: "a".repeat(64),
  argv: ["repo", "view", "owner/repo"],
  argvHash: sha256(["repo", "view", "owner/repo"]),
  boundFiles: [{ path: "/etc/serai/gh-policy", sha256: "b".repeat(64) }],
  credentials: [{
    slot: "token",
    targetEnv: "GH_TOKEN",
    sourceKind: "vault",
    sourceRefHash: sha256({ kind: "vault", source: "vault://github/operator" })
  }],
  timeoutMs: 30_000,
  outputLimitBytes: 65_536,
  riskLevel: "read",
  inspection: { family: "gh-repo", readOnly: true }
};

const hostCredentialRefs = {
  token: { kind: "vault" as const, ref: "vault://github/operator" as const }
};

function hostTicketFixture(options: { ttlMs?: number; descriptor?: NormalizedHostCommandDescriptorV0 } = {}) {
  const descriptor = options.descriptor ?? hostDescriptor;
  const credentialRefs = descriptor.credentials.length === 0 ? {} : hostCredentialRefs;
  const store = new InMemoryHubStore(createDemoDataset());
  const approval = store.requestApproval({
    workspaceId: hostScope.workspaceId,
    projectId: hostScope.projectId,
    actorId: hostScope.actorId,
    surface: hostScope.surface,
    sessionId: hostScope.sessionId,
    runId: hostScope.runId,
    toolName: `host.command.${descriptor.resolverId}`,
    reason: "Approve exact governed host command.",
    riskLevel: descriptor.riskLevel,
    inputHash: sha256(descriptor)
  }).approval;
  approval.status = "approved";
  const attemptReceipt = store.appendReceipt(createReceipt({
    id: "host_attempt_receipt",
    workspaceId: hostScope.workspaceId,
    projectId: hostScope.projectId,
    actorId: hostScope.actorId,
    sessionId: hostScope.sessionId,
    toolName: "hub_invoke_host_command",
    riskLevel: descriptor.riskLevel,
    status: "planned",
    input: { descriptorHash: sha256(descriptor) },
    outputHash: sha256({ stage: "attempt" })
  }));
  const descriptorHash = sha256(descriptor);
  const inputHash = descriptorHash;
  const issued = issueHostCommandExecutionTicket({
    store,
    scope: hostScope,
    descriptor,
    descriptorHash,
    inputHash,
    credentialRefs,
    attemptReceipt,
    finalReceiptId: "host_final_receipt",
    invocationId: "host_invocation",
    approvalId: approval.id,
    ttlMs: options.ttlMs
  });
  const claimInput = {
    store,
    scope: hostScope,
    ticketId: issued.ticket.ticketId,
    invocationId: "host_invocation",
    approvalId: approval.id,
    hostId: descriptor.hostId,
    inputHash,
    descriptorHash,
    argvHash: descriptor.argvHash,
    executableSha256: descriptor.executableSha256,
    boundFileHashes: descriptor.boundFiles.map((file) => file.sha256),
    credentialRefHashes: Object.entries(credentialRefs).map(([slot, ref]) => sha256({ slot, ref })),
    timeoutMs: descriptor.timeoutMs
  };
  return { store, approval, attemptReceipt, issued, claimInput };
}

function fixtureDataset() {
  const dataset = createDemoDataset();
  const connection: McpConnection = {
    id: "mcp_transport_ticket",
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    ownerId: "user_avenox",
    scope: "project",
    name: "transport-ticket",
    transport: "http",
    endpoint: "https://mcp.example.test",
    enabled: true,
    createdAt: "2026-07-13T00:00:00.000Z"
  };
  const tool: ToolCatalogEntry = {
    id: "tool_transport_ticket",
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    connectionId: connection.id,
    provider: "mcp",
    providerToolSlug: "echo.host",
    name: "transport.echo",
    namespace: "transport",
    description: "Host transport fixture.",
    riskLevel: "read",
    requiresApproval: false,
    inputSchema: { type: "object" },
    executorBackend: "local-mcp",
    status: "active"
  };
  dataset.mcpConnections.push(connection);
  dataset.tools.push(tool);
  return { dataset, tool };
}

function fixture() {
  const { dataset, tool } = fixtureDataset();
  return { store: new InMemoryHubStore(dataset), tool };
}

const durableDirs: string[] = [];
const durableSqlite: SqliteHubStore[] = [];

function durableDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "serai-transport-ticket-")));
  durableDirs.push(dir);
  return dir;
}

async function offer(store: InMemoryHubStore, extra: Record<string, unknown> = {}) {
  return await invokeToolThroughHub({
    store,
    ...scope,
    toolName: "transport.echo",
    toolInput: { message: "host me" },
    hostTransport: "offer",
    enrichment: false,
    ...extra
  });
}

afterEach(() => {
  registerMcpConnectionAdapter(undefined);
  vi.useRealTimers();
  for (const store of durableSqlite.splice(0)) store.close();
  for (const dir of durableDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("host execution transport tickets", () => {
  it("issues only after the attempt receipt and leaves the no-offer result byte-compatible", async () => {
    const withoutOffer = fixture();
    const legacy = await invokeToolThroughHub({
      store: withoutOffer.store,
      ...scope,
      toolName: "transport.echo",
      toolInput: { message: "host me" },
      enrichment: false
    });
    expect(legacy).toMatchObject({
      decision: "blocked",
      output: { executorOutcome: "feature_flag_disabled", executorBackend: "local-mcp", provider: "mcp" }
    });
    expect(legacy.hostExecutionTicket).toBeUndefined();

    const { store } = fixture();
    const result = await offer(store);
    expect(result.decision).toBe("host_execution_ticket");
    expect(result.hostExecutionTicket).toMatchObject({
      connectionId: "mcp_transport_ticket",
      providerToolName: "echo.host",
      toolName: "transport.echo",
      inputHash: sha256({ message: "host me" }),
      resolvedDescriptor: { transport: "http", scope: "project" }
    });
    const receipts = store.snapshot().receipts;
    const attempt = receipts.find((item) => item.metadata?.attemptStage === "before_execution")!;
    const issue = receipts.find((item) => item.metadata?.ticketId === result.hostExecutionTicket?.ticketId)!;
    expect(attempt.sequence).toBeLessThan(issue.sequence!);
    expect(issue.status).toBe("planned");
    expect(receipts.filter((item) => item.metadata?.finalizationStage === "final")).toHaveLength(0);
  });

  it("finalizes once with a redacted output hash and rejects the second finalization", async () => {
    const { store } = fixture();
    const issued = await offer(store);
    const ticket = issued.hostExecutionTicket!;
    const finalized = await finalizeHostExecution({
      store,
      ...scope,
      ticketId: ticket.ticketId,
      inputHash: ticket.inputHash,
      output: { ok: true, apiKey: "do-not-persist-this" },
      durationMs: 17
    });
    expect(finalized.status).toBe("finalized");
    expect(finalized.receipt).toMatchObject({
      status: "executed",
      idempotencyKey: `host-execution-final:${ticket.ticketId}`,
      metadata: { hostTransport: true, ticketId: ticket.ticketId, outputHash: sha256({ ok: true, apiKey: "[redacted]" }) }
    });
    expect(finalized.receipt.safeSummary?.resultDigest).not.toContain("do-not-persist-this");
    expect(showHostExecutionTicket({ store, ...scope, ticketId: ticket.ticketId }).status).toBe("consumed");

    const second = await finalizeHostExecution({ store, ...scope, ticketId: ticket.ticketId, output: { ok: true }, durationMs: 1 });
    expect(second).toMatchObject({ status: "rejected", receipt: { status: "blocked", metadata: { rejectionCode: "consumed" } } });
    expect(store.snapshot().receipts.filter((item) => item.id === finalized.receipt.id)).toHaveLength(1);
  });

  it("rejects expiry, input hash mismatch, and caller scope mismatch with receipts", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-13T00:00:00.000Z"));
    const { store } = fixture();
    const issued = await offer(store, { hostTransportTtlMs: 60_000 });
    const ticket = issued.hostExecutionTicket!;

    const mismatch = await finalizeHostExecution({ store, ...scope, ticketId: ticket.ticketId, inputHash: "wrong", output: {}, durationMs: 1 });
    expect(mismatch).toMatchObject({ status: "rejected", receipt: { metadata: { rejectionCode: "input_hash_mismatch" } } });
    const otherActor = await finalizeHostExecution({ store, ...scope, actorId: "agent_other", ticketId: ticket.ticketId, output: {}, durationMs: 1 });
    expect(otherActor).toMatchObject({ status: "rejected", receipt: { metadata: { rejectionCode: "scope_mismatch" } } });

    vi.setSystemTime(new Date("2026-07-13T00:02:00.000Z"));
    const expired = await finalizeHostExecution({ store, ...scope, ticketId: ticket.ticketId, output: {}, durationMs: 1 });
    expect(expired).toMatchObject({ status: "rejected", receipt: { metadata: { rejectionCode: "expired" } } });
    expect(countExpiredUnfinalizedHostExecutionTickets({ store, workspaceId: scope.workspaceId, projectId: scope.projectId })).toBe(1);
  });

  it("keeps transport tickets out of human approval polling and decisions", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-13T00:00:00.000Z"));
    const { store } = fixture();
    const issued = await offer(store, { hostTransportTtlMs: 60_000 });
    const ticket = issued.hostExecutionTicket!;

    expect(listPendingApprovalsFromDataset(store.snapshot(), {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId
    }).approvals.map((approval) => approval.id)).not.toContain(ticket.ticketId);
    vi.setSystemTime(new Date("2026-07-13T00:02:00.000Z"));
    expect(expiredApprovalCandidatesFromDataset(store.snapshot(), {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      now: new Date()
    }).map((approval) => approval.id)).not.toContain(ticket.ticketId);
    expect(() => store.decideApproval({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      approvalId: ticket.ticketId,
      decision: "rejected",
      decidedBy: "user_avenox",
      ownerOverride: true,
      reason: "This is not a human approval."
    })).toThrow(/host transport state/i);
    expect(store.snapshot().approvals.find((approval) => approval.id === ticket.ticketId)?.status).toBe("pending");
  });

  it("resumes after receipt creation fails behind the one-time reservation", async () => {
    const { store } = fixture();
    const issued = await offer(store);
    const ticket = issued.hostExecutionTicket!;
    const appendReceipt = store.appendReceipt.bind(store);
    let failFinalReceipt = true;
    store.appendReceipt = ((receipt) => {
      if (failFinalReceipt && receipt.id === store.snapshot().approvals.find((item) => item.id === ticket.ticketId)?.consumedReceiptId) {
        failFinalReceipt = false;
        throw new Error("simulated final receipt failure");
      }
      return appendReceipt(receipt);
    }) as typeof store.appendReceipt;

    await expect(finalizeHostExecution({
      store,
      ...scope,
      ticketId: ticket.ticketId,
      output: { ok: true },
      durationMs: 4
    })).rejects.toThrow(/simulated final receipt failure/);
    expect(showHostExecutionTicket({ store, ...scope, ticketId: ticket.ticketId })).toMatchObject({
      status: "pending",
      reason: expect.stringMatching(/resumed/i)
    });

    const recovered = await finalizeHostExecution({
      store,
      ...scope,
      ticketId: ticket.ticketId,
      output: { ok: true },
      durationMs: 4
    });
    expect(recovered.status).toBe("finalized");
    expect(store.snapshot().receipts.filter((receipt) => receipt.id === recovered.receipt.id)).toHaveLength(1);
  });

  it("reconciles an existing final receipt when original approval consumption failed", async () => {
    const { store } = fixture();
    const original = store.requestApproval({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      toolName: "transport.echo",
      reason: "Original human gate.",
      riskLevel: "write"
    }).approval;
    original.status = "approved";
    const issued = await offer(store);
    const ticket = issued.hostExecutionTicket!;
    const ticketApproval = store.snapshot().approvals.find((item) => item.id === ticket.ticketId)!;
    const ticketMetadata = ticketApproval.metadata?.hostExecutionTicket as Record<string, unknown>;
    ticketMetadata.originalApprovalId = original.id;
    const consumeApproval = store.consumeApproval.bind(store);
    let failOriginal = true;
    store.consumeApproval = ((approvalId, receiptId, consumedAt) => {
      if (approvalId === original.id && failOriginal) {
        failOriginal = false;
        return undefined;
      }
      return consumeApproval(approvalId, receiptId, consumedAt);
    }) as typeof store.consumeApproval;

    await expect(finalizeHostExecution({
      store,
      ...scope,
      ticketId: ticket.ticketId,
      output: { ok: true },
      durationMs: 5
    })).rejects.toThrow(/could not be consumed during host finalization/);
    const finalReceiptId = ticketApproval.consumedReceiptId!;
    expect(store.snapshot().receipts.filter((receipt) => receipt.id === finalReceiptId)).toHaveLength(1);
    expect(original.consumedReceiptId).toBeUndefined();

    const recovered = await finalizeHostExecution({
      store,
      ...scope,
      ticketId: ticket.ticketId,
      output: { ignoredOnRecovery: true },
      durationMs: 6
    });
    expect(recovered.status).toBe("finalized");
    expect(recovered.receipt.id).toBe(finalReceiptId);
    expect(original.consumedReceiptId).toBe(finalReceiptId);
    expect(store.snapshot().receipts.filter((receipt) => receipt.id === finalReceiptId)).toHaveLength(1);
  });

  it("keeps one final receipt when a second finalizer resumes the reservation mid-flight", async () => {
    const { store } = fixture();
    const issued = await offer(store);
    const ticket = issued.hostExecutionTicket!;
    // The first caller takes the one-time reservation and yields; the second sees a resumable
    // reservation with no final receipt yet and writes it; the first then reaches its own append.
    const results = await Promise.all([
      finalizeHostExecution({ store, ...scope, ticketId: ticket.ticketId, output: { caller: "first" }, durationMs: 3, now: "2026-07-13T00:00:01.000Z" }),
      finalizeHostExecution({ store, ...scope, ticketId: ticket.ticketId, output: { caller: "second" }, durationMs: 9, now: "2026-07-13T00:00:02.000Z" })
    ]);
    const approval = store.snapshot().approvals.find((item) => item.id === ticket.ticketId)!;
    const finalReceiptId = approval.consumedReceiptId!;
    const ledger = store.snapshot().receipts.filter((receipt) =>
      receipt.workspaceId === scope.workspaceId && receipt.projectId === scope.projectId &&
      receipt.actorId === scope.actorId && receipt.sessionId === results[0].receipt.sessionId
    );
    const finals = ledger.filter((receipt) => receipt.id === finalReceiptId);
    expect(finals).toHaveLength(1);
    // One chain position per receipt: a second row under the final id would also take a sequence.
    expect(new Set(ledger.map((receipt) => receipt.sequence)).size).toBe(ledger.length);
    expect(new Set(ledger.map((receipt) => receipt.id)).size).toBe(ledger.length);
    // Both callers are answered with the receipt that was written, and it records the result of
    // the caller that wrote it rather than a blend of the two.
    expect(results.map((result) => result.status)).toEqual(["finalized", "finalized"]);
    expect(results[0].receipt).toBe(finals[0]);
    expect(results[1].receipt).toBe(finals[0]);
    expect(finals[0]).toMatchObject({
      status: "executed",
      outputHash: sha256({ caller: "second" }),
      completedAt: "2026-07-13T00:00:02.000Z",
      metadata: { ticketId: ticket.ticketId, executorDurationMs: 9 }
    });
    expect(showHostExecutionTicket({ store, ...scope, ticketId: ticket.ticketId }).status).toBe("consumed");
    const late = await finalizeHostExecution({ store, ...scope, ticketId: ticket.ticketId, output: { caller: "third" }, durationMs: 1 });
    expect(late).toMatchObject({ status: "rejected", receipt: { status: "blocked", metadata: { rejectionCode: "consumed" } } });
    expect(store.snapshot().receipts.filter((receipt) => receipt.id === finalReceiptId)).toHaveLength(1);
  });

  // The durable stores are where a second row would outlive the process: the journal would keep
  // both under one id, and the SQLite projection would refuse the second with a raw constraint
  // error after the tool had already run. Both must answer the late finalizer with the receipt
  // already written, and a fresh open of the same file must still hold exactly one.
  it.each([
    ["jsonl", () => {
      const file = join(durableDir(), "events.jsonl");
      return { store: new JsonlHubStore(fixtureDataset().dataset, file), reopen: () => new JsonlHubStore(fixtureDataset().dataset, file) };
    }],
    ["sqlite", () => {
      const file = join(durableDir(), "store.sqlite");
      const open = () => { const store = new SqliteHubStore(fixtureDataset().dataset, file); durableSqlite.push(store); return store; };
      const store = open();
      return { store, reopen: () => { store.close(); durableSqlite.splice(durableSqlite.indexOf(store), 1); return open(); } };
    }]
  ] as const)("keeps one durable final receipt when two finalizers overlap on the %s store", async (_name, make) => {
    const { store, reopen } = make();
    const issued = await offer(store);
    const ticket = issued.hostExecutionTicket!;
    const results = await Promise.all([
      finalizeHostExecution({ store, ...scope, ticketId: ticket.ticketId, output: { caller: "first" }, durationMs: 3, now: "2026-07-13T00:00:01.000Z" }),
      finalizeHostExecution({ store, ...scope, ticketId: ticket.ticketId, output: { caller: "second" }, durationMs: 9, now: "2026-07-13T00:00:02.000Z" })
    ]);
    expect(results.map((result) => result.status)).toEqual(["finalized", "finalized"]);
    const finalReceiptId = store.snapshot().approvals.find((item) => item.id === ticket.ticketId)!.consumedReceiptId!;
    expect(results.map((result) => result.receipt.id)).toEqual([finalReceiptId, finalReceiptId]);
    expect(results[0].receipt.receiptHash).toBe(results[1].receipt.receiptHash);
    for (const view of [store, reopen()]) {
      const ledger = view.snapshot().receipts.filter((receipt) => receipt.sessionId === scope.sessionId);
      const finals = ledger.filter((receipt) => receipt.id === finalReceiptId);
      expect(finals).toHaveLength(1);
      expect(finals[0]).toMatchObject({
        status: "executed",
        outputHash: sha256({ caller: "second" }),
        receiptHash: results[0].receipt.receiptHash,
        idempotencyKey: `host-execution-final:${ticket.ticketId}`
      });
      expect(new Set(ledger.map((receipt) => receipt.sequence)).size).toBe(ledger.length);
      expect(view.snapshot().approvals.find((item) => item.id === ticket.ticketId)!.consumedReceiptId).toBe(finalReceiptId);
    }
  });

  // The final-receipt key lives in the caller's own receipt scope. A receipt that already holds
  // it for something else must stop finalization loudly; it is never returned as the ticket's
  // final receipt, and the ticket is not marked consumed against it.
  it("refuses to adopt an unrelated receipt that already holds the final-receipt key", async () => {
    const { store } = fixture();
    const issued = await offer(store);
    const ticket = issued.hostExecutionTicket!;
    const unrelated = store.appendReceipt(createReceipt({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      sessionId: scope.sessionId,
      toolName: "transport.echo",
      riskLevel: "read",
      status: "executed",
      idempotencyKey: `host-execution-final:${ticket.ticketId}`,
      input: { unrelated: true }
    }));
    await expect(finalizeHostExecution({ store, ...scope, ticketId: ticket.ticketId, output: { ok: true }, durationMs: 1 }))
      .rejects.toThrow(`Host execution ticket ${ticket.ticketId} final receipt id is bound to unrelated evidence.`);
    // The reservation still names the ticket's own final receipt id, and no receipt carries it:
    // the ticket stays visibly unfinalized instead of pointing at the unrelated receipt.
    const approval = store.snapshot().approvals.find((item) => item.id === ticket.ticketId)!;
    expect(approval.consumedReceiptId).not.toBe(unrelated.id);
    expect(store.snapshot().receipts.some((receipt) => receipt.id === approval.consumedReceiptId)).toBe(false);
    expect(store.snapshot().receipts.filter((receipt) => receipt.idempotencyKey === `host-execution-final:${ticket.ticketId}`)).toEqual([unrelated]);
    expect(showHostExecutionTicket({ store, ...scope, ticketId: ticket.ticketId }))
      .toMatchObject({ status: "pending", reason: "Host execution ticket finalization is reserved and can be resumed." });
    await expect(finalizeHostExecution({ store, ...scope, ticketId: ticket.ticketId, output: { ok: true }, durationMs: 1 }))
      .rejects.toThrow("final receipt id is bound to unrelated evidence.");
  });

  it("treats a legacy non-pending ticket verdict as authoritative", async () => {
    const { store } = fixture();
    const issued = await offer(store);
    const ticket = issued.hostExecutionTicket!;
    store.snapshot().approvals.find((item) => item.id === ticket.ticketId)!.status = "rejected";

    const result = await finalizeHostExecution({
      store,
      ...scope,
      ticketId: ticket.ticketId,
      output: { shouldNotRun: true },
      durationMs: 1
    });
    expect(result).toMatchObject({
      status: "rejected",
      receipt: { status: "blocked", metadata: { rejectionCode: "cancelled" } }
    });
    expect(store.snapshot().receipts.filter((receipt) => receipt.id === result.receipt.id)).toHaveLength(1);
  });
});

describe("governed host-command v2 execution tickets", () => {
  it("keeps v1 fixture behavior unchanged and exposes only hashes in the v2 public view", () => {
    const { store, issued } = hostTicketFixture();
    const view = showHostCommandExecutionTicket({ store, scope: hostScope, ticketId: issued.ticket.ticketId });
    expect(view).toMatchObject({
      status: "pending",
      ticket: {
        kind: "host-command-v0",
        descriptorHash: sha256(hostDescriptor),
        argvHash: hostDescriptor.argvHash,
        resolverId: "gh-v1"
      }
    });
    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain(hostDescriptor.hostId);
    expect(serialized).not.toContain(hostDescriptor.executablePath);
    expect(serialized).not.toContain("vault://github/operator");
    expect(serialized).not.toContain("GH_TOKEN");
  });

  it("round-trips the closed db-cost resolver id through the ticket binding", async () => {
    const argv = ["/repo/scripts/db-q.mjs", "SELECT 'Q00_ANCHOR_START' AS statement_id"];
    const descriptor: NormalizedHostCommandDescriptorV0 = {
      ...hostDescriptor,
      resolverId: "db-cost-snapshot-v1",
      executablePath: "/usr/bin/node",
      argv,
      argvHash: sha256(argv),
      timeoutMs: 5_000,
      inspection: { family: "database-cost-snapshot", statementId: "Q00_ANCHOR_START" }
    };
    const { store, issued, claimInput } = hostTicketFixture({ descriptor });
    expect(showHostCommandExecutionTicket({
      store,
      scope: hostScope,
      ticketId: issued.ticket.ticketId
    })).toMatchObject({ ticket: { resolverId: "db-cost-snapshot-v1" } });
    await expect(claimHostCommandExecutionTicket(claimInput)).resolves.toMatchObject({
      status: "claimed",
      claim: { descriptor: { resolverId: "db-cost-snapshot-v1", timeoutMs: 5_000 } }
    });
  });

  it.each(["git-v1", "ssh-script-v1"] as const)(
    "round-trips the fleet %s resolver id through the ticket binding",
    async (resolverId) => {
      const descriptor: NormalizedHostCommandDescriptorV0 = {
        ...hostDescriptor,
        resolverId,
        credentials: []
      };
      const { store, issued, claimInput } = hostTicketFixture({ descriptor });

      expect(showHostCommandExecutionTicket({
        store,
        scope: hostScope,
        ticketId: issued.ticket.ticketId
      })).toMatchObject({ ticket: { resolverId } });
      await expect(claimHostCommandExecutionTicket(claimInput)).resolves.toMatchObject({
        status: "claimed",
        claim: { descriptor: { resolverId } }
      });
    }
  );

  it("reserves atomically before any spawn signal so exactly one concurrent claim succeeds", async () => {
    const { claimInput } = hostTicketFixture();
    const [left, right] = await Promise.all([
      claimHostCommandExecutionTicket(claimInput),
      claimHostCommandExecutionTicket(claimInput)
    ]);
    expect([left.status, right.status].sort()).toEqual(["claimed", "rejected"]);
    expect([left, right].filter((result) => result.status === "claimed")).toHaveLength(1);
  });

  it("allows only one ticket issued from the same approval to reach the spawn boundary", async () => {
    const { store, approval, attemptReceipt, claimInput } = hostTicketFixture();
    const second = issueHostCommandExecutionTicket({
      store,
      scope: hostScope,
      descriptor: hostDescriptor,
      descriptorHash: claimInput.descriptorHash,
      inputHash: claimInput.inputHash,
      credentialRefs: hostCredentialRefs,
      attemptReceipt,
      finalReceiptId: "host_second_final_receipt",
      invocationId: "host_second_invocation",
      approvalId: approval.id
    });
    const [left, right] = await Promise.all([
      claimHostCommandExecutionTicket(claimInput),
      claimHostCommandExecutionTicket({
        ...claimInput,
        ticketId: second.ticket.ticketId,
        invocationId: "host_second_invocation"
      })
    ]);

    expect([left.status, right.status].sort()).toEqual(["claimed", "rejected"]);
    const claimed = [left, right].find((result) => result.status === "claimed");
    const rejected = [left, right].find((result) => result.status === "rejected");
    expect(claimed?.status).toBe("claimed");
    expect(rejected).toMatchObject({
      status: "rejected",
      receipt: {
        status: "failed",
        metadata: {
          outcomeCode: "approval_claim_race",
          preSpawnFailure: true,
          toolInvocationAttemptId: attemptReceipt.id,
          toolInvocationAttemptHash: attemptReceipt.receiptHash,
          invocationId: expect.any(String),
          approvalId: approval.id
        }
      }
    });
    if (rejected?.status !== "rejected" || !rejected.ticket) throw new Error("expected one rejected ticket");
    const rejectedApproval = store.snapshot().approvals.find((item) => item.id === rejected.ticket?.ticketId);
    const rejectedBinding = rejectedApproval?.metadata?.hostExecutionTicket as { finalReceiptId?: string } | undefined;
    expect(rejected.receipt.id).toBe(rejectedBinding?.finalReceiptId);
    expect(showHostCommandExecutionTicket({
      store,
      scope: hostScope,
      ticketId: rejected.ticket.ticketId
    })).toMatchObject({ status: "consumed", consumedReceiptId: rejected.receipt.id });
    if (claimed?.status !== "claimed") throw new Error("expected one claimed ticket");
    expect(approval.consumptionReservationId ?? approval.consumedReceiptId).toBe(claimed.claim.finalReceiptId);
  });

  it("terminally fails a claimed ticket and its approval when the sealed payload is unavailable", async () => {
    const { store, approval, claimInput, issued } = hostTicketFixture();
    store.snapshot().encryptedPayloads.splice(0);

    const result = await claimHostCommandExecutionTicket(claimInput);

    expect(result).toMatchObject({
      status: "rejected",
      receipt: {
        id: "host_final_receipt",
        status: "failed",
        approvalId: approval.id,
        metadata: {
          outcomeCode: "claimed_payload_unavailable",
          preSpawnFailure: true,
          toolInvocationAttemptId: "host_attempt_receipt",
          toolInvocationAttemptHash: expect.any(String),
          invocationId: "host_invocation",
          approvalId: approval.id
        }
      }
    });
    expect(showHostCommandExecutionTicket({
      store,
      scope: hostScope,
      ticketId: issued.ticket.ticketId
    })).toMatchObject({ status: "consumed", consumedReceiptId: result.receipt.id });
    expect(approval.consumedReceiptId).toBe(result.receipt.id);
    expect(store.snapshot().receipts.filter((receipt) => receipt.id === result.receipt.id)).toHaveLength(1);
  });

  it("terminally fails and links a claimed ticket whose sealed payload binding mismatches", async () => {
    const { store, approval, attemptReceipt, claimInput, issued } = hostTicketFixture();
    const ticketApproval = store.snapshot().approvals.find((item) => item.id === issued.ticket.ticketId);
    const binding = ticketApproval?.metadata?.hostExecutionTicket as { argvHash?: string } | undefined;
    if (!binding) throw new Error("host command ticket binding missing");
    binding.argvHash = "9".repeat(64);

    const result = await claimHostCommandExecutionTicket({
      ...claimInput,
      argvHash: binding.argvHash
    });

    expect(result).toMatchObject({
      status: "rejected",
      receipt: {
        id: "host_final_receipt",
        status: "failed",
        approvalId: approval.id,
        metadata: {
          outcomeCode: "claimed_payload_mismatch",
          preSpawnFailure: true,
          toolInvocationAttemptId: attemptReceipt.id,
          toolInvocationAttemptHash: attemptReceipt.receiptHash,
          invocationId: "host_invocation",
          approvalId: approval.id
        }
      }
    });
    expect(ticketApproval?.consumedReceiptId).toBe(result.receipt.id);
    expect(approval.consumedReceiptId).toBe(result.receipt.id);
  });

  it("applies the two-minute default and clamps TTL to 15 seconds through five minutes", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-13T00:00:00.000Z"));
    expect(hostTicketFixture().issued.ticket.expiresAt).toBe("2026-07-13T00:02:00.000Z");
    expect(hostTicketFixture({ ttlMs: 1 }).issued.ticket.expiresAt).toBe("2026-07-13T00:00:15.000Z");
    expect(hostTicketFixture({ ttlMs: 10 * 60_000 }).issued.ticket.expiresAt).toBe("2026-07-13T00:05:00.000Z");
  });

  it("refuses to issue a ticket when credential references differ from the approved descriptor", () => {
    const { store, approval, attemptReceipt } = hostTicketFixture();
    expect(() => issueHostCommandExecutionTicket({
      store,
      scope: hostScope,
      descriptor: hostDescriptor,
      descriptorHash: sha256(hostDescriptor),
      inputHash: sha256(hostDescriptor),
      credentialRefs: { token: { kind: "vault", ref: "vault://github/different" } },
      attemptReceipt,
      finalReceiptId: "host_other_final_receipt",
      invocationId: "host_other_invocation",
      approvalId: approval.id
    })).toThrow(/credential references/i);
  });

  it.each([
    ["workspace", { scope: { ...hostScope, workspaceId: "ws_other" } }],
    ["project", { scope: { ...hostScope, projectId: "proj_other" } }],
    ["actor", { scope: { ...hostScope, actorId: "agent_other" } }],
    ["surface", { scope: { ...hostScope, surface: "cli" as const } }],
    ["session", { scope: { ...hostScope, sessionId: "session_other" } }],
    ["run", { scope: { ...hostScope, runId: "run_other" } }],
    ["host", { hostId: "host-other" }]
  ])("rejects wrong %s scope before claim", async (_label, override) => {
    const { claimInput } = hostTicketFixture();
    const result = await claimHostCommandExecutionTicket({ ...claimInput, ...override });
    expect(result.status).toBe("rejected");
    expect(result.receipt.status).toBe("blocked");
  });

  it.each([
    ["invocationId", "other-invocation"],
    ["approvalId", "other-approval"],
    ["inputHash", "0".repeat(64)],
    ["descriptorHash", "1".repeat(64)],
    ["argvHash", "2".repeat(64)],
    ["executableSha256", "3".repeat(64)],
    ["boundFileHashes", ["4".repeat(64)]],
    ["credentialRefHashes", ["5".repeat(64)]],
    ["timeoutMs", hostDescriptor.timeoutMs + 1]
  ])("rejects %s widening as execution_scope_drift", async (field, value) => {
    const { claimInput } = hostTicketFixture();
    const result = await claimHostCommandExecutionTicket({ ...claimInput, [field]: value });
    expect(result).toMatchObject({
      status: "rejected",
      receipt: { metadata: { outcomeCode: "execution_scope_drift" } }
    });
  });

  it("rejects expiry before claim using a deterministic clock", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-13T00:00:00.000Z"));
    const { store, claimInput, issued } = hostTicketFixture();
    vi.setSystemTime(new Date("2026-07-13T00:03:00.000Z"));
    const result = await claimHostCommandExecutionTicket(claimInput);
    expect(result).toMatchObject({ status: "rejected", receipt: { metadata: { outcomeCode: "expired" } } });
    expect(showHostCommandExecutionTicket({ store, scope: hostScope, ticketId: issued.ticket.ticketId }).status).toBe("expired");
  });

  it("rechecks the exact original approval before reserving a claim", async () => {
    const { approval, claimInput } = hostTicketFixture();
    approval.status = "rejected";
    const result = await claimHostCommandExecutionTicket(claimInput);
    expect(result).toMatchObject({ status: "rejected", receipt: { metadata: { outcomeCode: "approval_invalid" } } });
  });

  it("makes a claimed ticket ambiguous and permanently non-replayable", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-13T00:00:00.000Z"));
    const { store, claimInput, issued } = hostTicketFixture();
    const claimed = await claimHostCommandExecutionTicket(claimInput);
    expect(claimed.status).toBe("claimed");
    expect(showHostCommandExecutionTicket({ store, scope: hostScope, ticketId: issued.ticket.ticketId }).status).toBe("claimed_ambiguous");
    vi.setSystemTime(new Date("2026-07-13T01:00:00.000Z"));
    const replay = await claimHostCommandExecutionTicket(claimInput);
    expect(replay).toMatchObject({ status: "rejected", receipt: { metadata: { outcomeCode: "already_claimed" } } });
    expect(showHostCommandExecutionTicket({ store, scope: hostScope, ticketId: issued.ticket.ticketId }).status).toBe("claimed_ambiguous");
  });

  it("rejects v2 through the generic public finalizer", async () => {
    const { store, issued } = hostTicketFixture();
    const result = await finalizeHostExecution({
      store,
      ...hostScope,
      ticketId: issued.ticket.ticketId,
      output: { shouldNotFinalize: true },
      durationMs: 1
    });
    expect(result).toMatchObject({
      status: "rejected",
      receipt: { metadata: { rejectionCode: "host_command_ticket_requires_internal_claim" } }
    });
  });

  it("binds internal finalization to the one-time secret and makes identical retries idempotent", async () => {
    const { store, claimInput } = hostTicketFixture();
    const claimed = await claimHostCommandExecutionTicket(claimInput);
    expect(claimed.status).toBe("claimed");
    if (claimed.status !== "claimed") throw new Error("expected claimed ticket");
    const wrongSecret = finalizeClaimedHostCommandExecution({
      store,
      scope: hostScope,
      ticketId: claimed.claim.ticketId,
      claimSecret: "wrong-secret",
      inputHash: claimed.claim.descriptorHash,
      result: { durationMs: 5, exitCode: 0, stdout: "ok" }
    });
    expect(wrongSecret).toMatchObject({ status: "rejected", receipt: { metadata: { outcomeCode: "claim_secret_mismatch" } } });

    const first = finalizeClaimedHostCommandExecution({
      store,
      scope: hostScope,
      ticketId: claimed.claim.ticketId,
      claimSecret: claimed.claim.claimSecret,
      inputHash: claimed.claim.descriptorHash,
      result: { durationMs: 5, exitCode: 0, stdout: "ok" }
    });
    expect(first).toMatchObject({ status: "finalized", receipt: { id: claimed.claim.finalReceiptId, status: "executed" } });
    const identical = finalizeClaimedHostCommandExecution({
      store,
      scope: hostScope,
      ticketId: claimed.claim.ticketId,
      claimSecret: claimed.claim.claimSecret,
      inputHash: claimed.claim.descriptorHash,
      result: { durationMs: 5, exitCode: 0, stdout: "ok" }
    });
    expect(identical).toMatchObject({ status: "idempotent", receipt: { id: first.receipt.id } });
    const changed = finalizeClaimedHostCommandExecution({
      store,
      scope: hostScope,
      ticketId: claimed.claim.ticketId,
      claimSecret: claimed.claim.claimSecret,
      inputHash: claimed.claim.descriptorHash,
      result: { durationMs: 5, exitCode: 0, stdout: "changed" }
    });
    expect(changed).toMatchObject({ status: "rejected", receipt: { metadata: { outcomeCode: "finalize_result_mismatch" } } });
    expect(store.snapshot().receipts.filter((receipt) => receipt.id === first.receipt.id)).toHaveLength(1);
  });

  it("fails closed on exit zero plus truncation and does not persist captured stdout", async () => {
    const canary = "TRUNCATED_STDOUT_MUST_NOT_ENTER_RECEIPTS";
    const { store, claimInput } = hostTicketFixture();
    const claimed = await claimHostCommandExecutionTicket(claimInput);
    if (claimed.status !== "claimed") throw new Error("expected claimed ticket");

    const finalized = finalizeClaimedHostCommandExecution({
      store,
      scope: hostScope,
      ticketId: claimed.claim.ticketId,
      claimSecret: claimed.claim.claimSecret,
      inputHash: claimed.claim.descriptorHash,
      result: { durationMs: 5, exitCode: 0, stdout: canary, truncated: true }
    });

    expect(finalized).toMatchObject({
      status: "finalized",
      reason: "Host command failure finalized.",
      receipt: {
        status: "failed",
        metadata: { exitCategory: "truncated", truncated: true }
      }
    });
    expect(JSON.stringify(finalized.receipt)).not.toContain(canary);
  });

  it("fails db-cost exit-zero results closed on malformed JSON, row shape, max rows, and the exact output cap", async () => {
    const statement = DB_COST_SNAPSHOT_STATEMENTS.Q00_ANCHOR_START;
    const argv = ["/repo/scripts/db-q.mjs", statement.sql];
    const descriptor: NormalizedHostCommandDescriptorV0 = {
      ...hostDescriptor,
      resolverId: "db-cost-snapshot-v1",
      executablePath: "/usr/bin/node",
      argv,
      argvHash: sha256(argv),
      timeoutMs: statement.clientBudgetMs,
      inspection: {
        family: "database-cost-snapshot",
        statementId: statement.id,
        sqlSha256: statement.sha256
      }
    };
    const validRow = Object.fromEntries(statement.resultSchema.map((column) => [column, null]));
    const atCapRow = { ...validRow, database_name: "" };
    const unpadded = JSON.stringify([atCapRow]);
    atCapRow.database_name = "x".repeat(HOST_COMMAND_MAX_OUTPUT_BYTES - Buffer.byteLength(unpadded, "utf8"));
    const exactCap = JSON.stringify([atCapRow]);
    expect(Buffer.byteLength(exactCap, "utf8")).toBe(HOST_COMMAND_MAX_OUTPUT_BYTES);

    const cases = [
      "DB_COST_MALFORMED_JSON_CANARY",
      JSON.stringify([{}]),
      JSON.stringify([validRow, validRow]),
      exactCap
    ];
    for (const stdout of cases) {
      const { store, claimInput } = hostTicketFixture({ descriptor });
      const claimed = await claimHostCommandExecutionTicket(claimInput);
      if (claimed.status !== "claimed") throw new Error("expected claimed db-cost ticket");
      const finalized = finalizeClaimedHostCommandExecution({
        store,
        scope: hostScope,
        ticketId: claimed.claim.ticketId,
        claimSecret: claimed.claim.claimSecret,
        inputHash: claimed.claim.descriptorHash,
        result: { durationMs: 5, exitCode: 0, stdout }
      });
      expect(finalized).toMatchObject({
        status: "finalized",
        receipt: { status: "failed", metadata: { exitCategory: "invalid_result" } }
      });
      expect(JSON.stringify(finalized)).not.toContain(stdout);
    }
  });

  it("retries only final receipt persistence after a claimed execution", async () => {
    const { store, claimInput } = hostTicketFixture();
    const claimed = await claimHostCommandExecutionTicket(claimInput);
    if (claimed.status !== "claimed") throw new Error("expected claimed ticket");
    const appendReceipt = store.appendReceipt.bind(store);
    let failOnce = true;
    store.appendReceipt = ((receipt) => {
      if (failOnce && receipt.id === claimed.claim.finalReceiptId) {
        failOnce = false;
        throw new Error("simulated host final receipt failure");
      }
      return appendReceipt(receipt);
    }) as typeof store.appendReceipt;
    const finalizeInput = {
      store,
      scope: hostScope,
      ticketId: claimed.claim.ticketId,
      claimSecret: claimed.claim.claimSecret,
      inputHash: claimed.claim.descriptorHash,
      result: { durationMs: 7, exitCode: 0, stdout: "ok" }
    };
    expect(() => finalizeClaimedHostCommandExecution(finalizeInput)).toThrow(/simulated host final receipt failure/);
    expect(showHostCommandExecutionTicket({ store, scope: hostScope, ticketId: claimed.claim.ticketId }).status).toBe("claimed_ambiguous");
    const pendingPayloads = store.snapshot().encryptedPayloads.filter((payload) =>
      payload.resourceId === claimed.claim.finalReceiptId
    );
    expect(pendingPayloads).toHaveLength(1);

    const restartedStore = new InMemoryHubStore(store.snapshot());
    const restartedFinalizeInput = { ...finalizeInput, store: restartedStore };
    const changed = finalizeClaimedHostCommandExecution({
      ...restartedFinalizeInput,
      result: { durationMs: 7, exitCode: 0, stdout: "changed" }
    });
    expect(changed).toMatchObject({
      status: "rejected",
      receipt: { metadata: { outcomeCode: "finalize_result_mismatch" } }
    });
    expect(restartedStore.snapshot().encryptedPayloads.filter((payload) =>
      payload.resourceId === claimed.claim.finalReceiptId
    )).toEqual(pendingPayloads);

    const recovered = finalizeClaimedHostCommandExecution(restartedFinalizeInput);
    expect(recovered).toMatchObject({ status: "finalized", receipt: { id: claimed.claim.finalReceiptId } });
    expect(restartedStore.snapshot().receipts.filter((receipt) => receipt.id === claimed.claim.finalReceiptId)).toHaveLength(1);
    expect(recovered.receipt.metadata?.hostCommandResultPayloadId).toBe(pendingPayloads[0]?.id);
    expect(restartedStore.snapshot().encryptedPayloads.filter((payload) =>
      payload.resourceId === claimed.claim.finalReceiptId
    )).toEqual(pendingPayloads);
  });

  it("does not attach an expired retained result payload to a final receipt", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-13T00:00:00.000Z"));
    const { store, claimInput } = hostTicketFixture();
    const claimed = await claimHostCommandExecutionTicket(claimInput);
    if (claimed.status !== "claimed") throw new Error("expected claimed ticket");
    const appendReceipt = store.appendReceipt.bind(store);
    store.appendReceipt = ((receipt) => {
      if (receipt.id === claimed.claim.finalReceiptId) throw new Error("simulated host final receipt failure");
      return appendReceipt(receipt);
    }) as typeof store.appendReceipt;
    const finalizeInput = {
      store,
      scope: hostScope,
      ticketId: claimed.claim.ticketId,
      claimSecret: claimed.claim.claimSecret,
      inputHash: claimed.claim.descriptorHash,
      result: { durationMs: 7, exitCode: 0, stdout: "ok" }
    };
    expect(() => finalizeClaimedHostCommandExecution(finalizeInput)).toThrow(/simulated host final receipt failure/);
    const restartedStore = new InMemoryHubStore(store.snapshot());
    vi.setSystemTime(new Date("2026-07-21T00:00:00.000Z"));

    expect(() => finalizeClaimedHostCommandExecution({ ...finalizeInput, store: restartedStore }))
      .toThrow(/result payload is expired or unavailable/);
    expect(restartedStore.snapshot().encryptedPayloads.filter((payload) =>
      payload.resourceId === claimed.claim.finalReceiptId
    )).toHaveLength(1);
    expect(restartedStore.snapshot().receipts.filter((receipt) =>
      receipt.id === claimed.claim.finalReceiptId
    )).toHaveLength(0);
  });

  it("does not accept an existing optimistic final receipt after its bound result payload expires", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-13T00:00:00.000Z"));
    const { store, claimInput } = hostTicketFixture();
    const claimed = await claimHostCommandExecutionTicket(claimInput);
    if (claimed.status !== "claimed") throw new Error("expected claimed ticket");
    const finalizeInput = {
      store,
      scope: hostScope,
      ticketId: claimed.claim.ticketId,
      claimSecret: claimed.claim.claimSecret,
      inputHash: claimed.claim.descriptorHash,
      result: { durationMs: 7, exitCode: 0, stdout: "ok" },
      now: "2026-07-13T00:00:01.000Z"
    };
    const finalized = finalizeClaimedHostCommandExecution(finalizeInput);
    expect(finalized).toMatchObject({ status: "finalized", receipt: { id: claimed.claim.finalReceiptId } });
    const payloads = store.snapshot().encryptedPayloads.filter((payload) =>
      payload.resourceId === claimed.claim.finalReceiptId
    );
    expect(payloads).toHaveLength(1);
    vi.setSystemTime(new Date("2026-07-21T00:00:00.000Z"));

    expect(() => finalizeClaimedHostCommandExecution({
      ...finalizeInput,
      now: "2026-07-21T00:00:00.000Z"
    })).toThrow(/result payload is expired or unavailable/u);
    expect(store.snapshot().encryptedPayloads.filter((payload) =>
      payload.resourceId === claimed.claim.finalReceiptId
    )).toEqual(payloads);
    expect(store.snapshot().receipts.filter((receipt) =>
      receipt.id === claimed.claim.finalReceiptId
    )).toHaveLength(1);
  });

  it("keeps credential canaries absent from descriptor, public ticket, receipts, and errors", async () => {
    const canary = "sk-FAKE_TEST_TOKEN_zzzzzzzzzzzzzzzzzzzzz";
    const { store, claimInput, issued } = hostTicketFixture();
    const claimed = await claimHostCommandExecutionTicket(claimInput);
    expect(claimed.status).toBe("claimed");
    const serialized = JSON.stringify({
      descriptor: hostDescriptor,
      publicTicket: issued.ticket,
      receipts: store.snapshot().receipts,
      errors: claimed.reason
    });
    expect(serialized).not.toContain(canary);
    expect(serialized).not.toContain("vault://github/operator");
  });
});
