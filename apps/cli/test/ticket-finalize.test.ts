import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createReceipt,
  createDemoDataset,
  issueHostCommandExecutionTicket,
  InMemoryHubStore,
  invokeToolThroughHub,
  registerMcpConnectionAdapter,
  sha256,
  type McpConnection,
  type NormalizedHostCommandDescriptorV0,
  type ToolCatalogEntry
} from "@serai/core";
import { cliDispatchHydrationOptionsForLabel } from "../src/dispatch/helpers.js";
import { handleTicketCommand } from "../src/handlers/ticket-finalize.js";
import { commandHelpDetails, commands } from "../src/cli-help.js";
import { recordHydrationReads } from "./helpers/hydration-read-recorder.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

async function fixture() {
  const dataset = createDemoDataset();
  const connection: McpConnection = {
    id: "mcp_cli_ticket",
    ...scope,
    ownerId: "user_avenox",
    scope: "project",
    name: "cli-ticket",
    transport: "http",
    endpoint: "https://mcp.example.test",
    enabled: true,
    createdAt: "2026-07-13T00:00:00.000Z"
  };
  const tool: ToolCatalogEntry = {
    id: "tool_cli_ticket",
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    connectionId: connection.id,
    provider: "mcp",
    providerToolSlug: "cli.echo",
    name: "cli.ticket",
    namespace: "cli",
    description: "CLI ticket fixture.",
    riskLevel: "read",
    requiresApproval: false,
    inputSchema: { type: "object" },
    executorBackend: "local-mcp",
    status: "active"
  };
  dataset.mcpConnections.push(connection);
  dataset.tools.push(tool);
  const store = new InMemoryHubStore(dataset);
  const issued = await invokeToolThroughHub({ store, ...scope, surface: "codex", toolName: tool.name, toolInput: {}, hostTransport: "offer", enrichment: false });
  return { store, ticket: issued.hostExecutionTicket! };
}

afterEach(() => {
  registerMcpConnectionAdapter(undefined);
  vi.useRealTimers();
});

describe("transport ticket CLI handlers", () => {
  it("shows and finalizes a ticket", async () => {
    const { store, ticket } = await fixture();
    const shown = await handleTicketCommand({ command: "ticket-show", flags: { ticket: ticket.ticketId }, runtimeStore: store, ...scope }) as { status: string };
    expect(shown.status).toBe("pending");
    const finalized = await handleTicketCommand({
      command: "ticket-finalize",
      flags: { ticket: ticket.ticketId, output: '{"ok":true}', durationMs: 9, inputHash: ticket.inputHash },
      runtimeStore: store,
      ...scope
    }) as { status: string; receipt: { status: string } };
    expect(finalized).toMatchObject({ status: "finalized", receipt: { status: "executed" } });
  });

  it("judges an expired ticket by the real clock: a back-dated --now is refused before anything is written", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-13T10:00:00.000Z"));
    const { store, ticket } = await fixture();
    const issuedAt = new Date().toISOString();
    vi.setSystemTime(new Date(Date.parse(ticket.expiresAt) + 60_000));
    const before = structuredClone(store.snapshot());

    await expect(handleTicketCommand({
      command: "ticket-finalize",
      flags: { ticket: ticket.ticketId, output: '{"ok":true}', durationMs: 9, inputHash: ticket.inputHash, now: issuedAt },
      runtimeStore: store,
      ...scope
    })).rejects.toThrow(/^ticket-finalize does not accept --now; ticket expiry and finalization use the authoritative current time\.$/);
    expect(store.snapshot().receipts).toEqual(before.receipts);
    expect(store.snapshot().approvals).toEqual(before.approvals);

    // Without the override the same ticket is what the real clock says it is: expired, not finalized.
    const late = await handleTicketCommand({
      command: "ticket-finalize",
      flags: { ticket: ticket.ticketId, output: '{"ok":true}', durationMs: 9, inputHash: ticket.inputHash },
      runtimeStore: store,
      ...scope
    }) as { status: string; receipt: { status: string; metadata?: Record<string, unknown> } };
    expect(late).toMatchObject({ status: "rejected", receipt: { metadata: { rejectionCode: "expired" } } });
    expect(late.receipt.status).not.toBe("executed");
    expect(store.snapshot().approvals.find((item) => item.id === ticket.ticketId)?.consumedReceiptId).toBeUndefined();
  });

  it("stamps the final receipt with the real clock: a live ticket cannot be finalized at a caller-chosen time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-13T10:00:00.000Z"));
    const { store, ticket } = await fixture();
    const before = structuredClone(store.snapshot());
    const flags = { ticket: ticket.ticketId, output: '{"ok":true}', durationMs: 9, inputHash: ticket.inputHash };

    await expect(handleTicketCommand({
      command: "ticket-finalize",
      flags: { ...flags, now: "2001-01-01T00:00:00.000Z" },
      runtimeStore: store,
      ...scope
    })).rejects.toThrow(/^ticket-finalize does not accept --now; ticket expiry and finalization use the authoritative current time\.$/);
    expect(store.snapshot().receipts).toEqual(before.receipts);
    expect(store.snapshot().approvals).toEqual(before.approvals);

    vi.setSystemTime(new Date("2026-07-13T10:00:05.000Z"));
    const finalized = await handleTicketCommand({ command: "ticket-finalize", flags, runtimeStore: store, ...scope }) as {
      status: string;
      receipt: { status: string; completedAt?: string };
    };
    expect(finalized).toMatchObject({ status: "finalized", receipt: { status: "executed", completedAt: "2026-07-13T10:00:05.000Z" } });
  });

  it("still lets ticket-show preview a ticket against a supplied clock, which writes nothing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-13T10:00:00.000Z"));
    const { store, ticket } = await fixture();
    const before = structuredClone(store.snapshot());
    const later = new Date(Date.parse(ticket.expiresAt) + 60_000).toISOString();
    const shown = await handleTicketCommand({ command: "ticket-show", flags: { ticket: ticket.ticketId, now: later }, runtimeStore: store, ...scope }) as { status: string };
    expect(shown.status).not.toBe("pending");
    expect(store.snapshot()).toEqual(before);
  });

  it("shows v2 safely and rejects generic public finalization with the stable internal-claim code", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const descriptor: NormalizedHostCommandDescriptorV0 = {
      version: 0,
      resolverId: "gh-v1",
      hostId: "host-ticket-cli",
      executablePath: "/opt/serai/bin/gh",
      executableSha256: "a".repeat(64),
      argv: ["repo", "view"],
      argvHash: sha256(["repo", "view"]),
      boundFiles: [],
      credentials: [],
      timeoutMs: 30_000,
      outputLimitBytes: 65_536,
      riskLevel: "read",
      inspection: { family: "gh-repo" }
    };
    const descriptorHash = sha256(descriptor);
    const approval = store.requestApproval({
      ...scope,
      surface: "codex",
      toolName: "host.command.gh-v1",
      reason: "approve v2 ticket test",
      riskLevel: "read",
      inputHash: descriptorHash
    }).approval;
    approval.status = "approved";
    const attemptReceipt = store.appendReceipt(createReceipt({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      toolName: "hub_invoke_host_command",
      riskLevel: "read",
      status: "planned",
      input: { stage: "attempt" }
    }));
    const issued = issueHostCommandExecutionTicket({
      store,
      scope: { ...scope, surface: "codex" },
      descriptor,
      descriptorHash,
      inputHash: descriptorHash,
      credentialRefs: {},
      attemptReceipt,
      finalReceiptId: "host_cli_v2_final",
      invocationId: "host_cli_v2_invocation",
      approvalId: approval.id
    });
    const shown = await handleTicketCommand({
      command: "ticket-show",
      flags: { ticket: issued.ticket.ticketId, surface: "codex" },
      runtimeStore: store,
      ...scope
    }) as Record<string, unknown>;
    expect(shown).toMatchObject({ status: "pending", ticket: { kind: "host-command-v0" } });
    expect(JSON.stringify(shown)).not.toContain(descriptor.hostId);
    expect(JSON.stringify(shown)).not.toContain(descriptor.executablePath);

    const rejected = await handleTicketCommand({
      command: "ticket-finalize",
      flags: { ticket: issued.ticket.ticketId, output: "{}", durationMs: 1 },
      runtimeStore: store,
      ...scope
    }) as { status: string; receipt: { metadata?: Record<string, unknown> } };
    expect(rejected).toMatchObject({
      status: "rejected",
      receipt: { metadata: { rejectionCode: "host_command_ticket_requires_internal_claim" } }
    });
  });

  it("validates flags, advertises both verbs, and uses the invoke-tool hydration diet", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await expect(handleTicketCommand({ command: "ticket-show", flags: {}, runtimeStore: store, ...scope })).rejects.toThrow(/requires --ticket/i);
    await expect(handleTicketCommand({ command: "ticket-finalize", flags: { ticket: "x", output: "{}", error: "bad" }, runtimeStore: store, ...scope })).rejects.toThrow(/exactly one/i);
    for (const now of ["2020-01-01T00:00:00.000Z", "not-an-instant", ""]) {
      await expect(handleTicketCommand({
        command: "ticket-finalize",
        flags: { ticket: "x", output: "{}", now },
        runtimeStore: store,
        ...scope
      })).rejects.toThrow(/^ticket-finalize does not accept --now; ticket expiry and finalization use the authoritative current time\.$/);
    }
    expect(commands).toEqual(expect.arrayContaining(["ticket-finalize", "ticket-show"]));
    expect(commandHelpDetails["ticket-finalize"]?.examples?.[0]).toContain("hub ticket-finalize");
    // The ticket verbs borrow the governed invoke diet plus `approvals`, which they read before
    // phase two (recorded proof: invocation-resume.test.ts).
    const governed = cliDispatchHydrationOptionsForLabel("invoke-tool").sections ?? [];
    for (const command of ["ticket-finalize", "ticket-show"]) {
      expect(new Set(cliDispatchHydrationOptionsForLabel(command).sections)).toEqual(new Set([...governed, "approvals"]));
    }
  });
});

// GPF A2 (re-ported 2026-09-26): a transport ticket IS an approval row, looked up in the snapshot
// before any governed invoke reaches phase two. The borrowed invoke-tool diet does not name
// `approvals`, so on the live store every ticket read as unknown. Recorded over a real issued ticket.
describe("ticket verbs hydrate the approval they read", () => {
  it("shows and finalizes a real ticket with every read inside the dispatch diet", async () => {
    const { store, ticket } = await fixture();
    const recorder = recordHydrationReads(store);
    try {
      const showDiet = cliDispatchHydrationOptionsForLabel("ticket-show");
      expect(showDiet.requiredSections).toContain("approvals");
      expect(showDiet.sections).not.toContain("encryption");
      const shown = await handleTicketCommand({ command: "ticket-show", flags: { ticket: ticket.ticketId }, runtimeStore: recorder.store, ...scope });
      expect(shown).toMatchObject({ status: "pending" });
      expect(recorder.reads).toContain("approvals");
      expect(recorder.violations(showDiet.sections)).toEqual([]);
      expect(recorder.violations(cliDispatchHydrationOptionsForLabel("invoke-tool").sections))
        .toEqual(expect.arrayContaining([expect.stringMatching(/^approvals: /)]));

      recorder.reset();
      const finalizeDiet = cliDispatchHydrationOptionsForLabel("ticket-finalize");
      const finalized = await handleTicketCommand({
        command: "ticket-finalize",
        flags: { ticket: ticket.ticketId, output: '{"ok":true}', durationMs: 9, inputHash: ticket.inputHash },
        runtimeStore: recorder.store,
        ...scope
      });
      expect(finalized).toMatchObject({ status: "finalized", receipt: { status: "executed" } });
      expect(recorder.reads).toContain("approvals");
      expect(recorder.violations(finalizeDiet.sections)).toEqual([]);
    } finally { recorder.restore(); }
  });
});
