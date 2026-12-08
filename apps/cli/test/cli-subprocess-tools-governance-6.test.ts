import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApprovalPlan, createDemoDataset, InMemoryHubStore } from "@serai/core";
import { handleGovernanceCommand } from "../src/handlers/governance.js";
import { handleIdentityCommand } from "../src/handlers/identity.js";
import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("approval command", () => {
    it.each(["2026-02-30T00:00:00Z", "2026-01-10T00:00:00", "Sat, 10 Jan 2026 00:00:00 GMT"])(
      "rejects a non-strict deny-stale clock %j",
      async (now) => {
        await expect(handleGovernanceCommand({
          command: "approval:deny-stale",
          flags: { olderThanDays: "7", reason: "stale", dryRun: true, now },
          runtimeStore: new InMemoryHubStore(createDemoDataset()),
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex"
        })).rejects.toThrow(/Invalid approval deny-stale clock/);
      }
    );

    it("refuses an explicit empty deny-stale --now instead of using the real clock", async () => {
      await expect(handleGovernanceCommand({
        command: "approval:deny-stale",
        flags: { olderThanDays: "7", reason: "stale", dryRun: true, now: "" },
        runtimeStore: new InMemoryHubStore(createDemoDataset()),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex"
      })).rejects.toThrow(/Invalid approval deny-stale clock/);
    });

    it("keeps a stale host-execution ticket out of every CLI human projection while retaining a real approval", async () => {
      const dataset = createDemoDataset();
      dataset.approvals = [];
      dataset.receipts = [];
      const staleApproval = createApprovalPlan({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        toolName: "github.push_branch",
        reason: "stale gated push",
        riskLevel: "write"
      }).approval;
      staleApproval.requestedAt = "2026-01-01T00:00:00.000Z";
      const staleTicket = createApprovalPlan({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        toolName: "host.execute",
        reason: "machine transport handoff",
        riskLevel: "external",
        metadata: { hostExecutionTicket: { hostId: "host_test" } }
      }).approval;
      staleTicket.requestedAt = "2026-01-02T00:00:00.000Z";
      dataset.approvals.push(staleApproval, staleTicket);
      const store = new InMemoryHubStore(dataset);

      const listed = await handleGovernanceCommand({
        command: "approvals",
        flags: {},
        runtimeStore: store,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex"
      }) as { approvals: Array<{ id: string }> };
      const status = await handleIdentityCommand({
        command: "status",
        flags: { surface: "codex" },
        runtimeStore: store,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        invokeGovernedCliTool: async () => undefined,
        resolveInvitedBy: () => "user_avenox"
      }) as { pendingApprovals: number };
      const dryRun = await handleGovernanceCommand({
        command: "approval:deny-stale",
        flags: {
          olderThanDays: "7",
          reason: "stale unattended request",
          dryRun: true,
          now: "2026-01-10T00:00:00.000Z"
        },
        runtimeStore: store,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex"
      }) as { wouldDeny: Array<{ id: string }> };
      const result = await handleGovernanceCommand({
        command: "approval:deny-stale",
        flags: {
          olderThanDays: "7",
          reason: "stale unattended request",
          ownerOverride: true,
          now: "2026-01-10T00:00:00.000Z"
        },
        runtimeStore: store,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex"
      }) as { denied: Array<{ id: string }> };

      expect(listed.approvals.map((approval) => approval.id)).toEqual([staleApproval.id]);
      expect(status.pendingApprovals).toBe(1);
      expect(dryRun.wouldDeny.map((approval) => approval.id)).toEqual([staleApproval.id]);
      expect(result.denied.map((approval) => approval.id)).toEqual([staleApproval.id]);
      expect(store.snapshot().approvals.find((approval) => approval.id === staleApproval.id)?.status).toBe("rejected");
      expect(store.snapshot().approvals.find((approval) => approval.id === staleTicket.id)?.status).toBe("pending");
      expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_decide_approval")).toHaveLength(1);
    });

    it("refuses an explicit empty sweep --now instead of using the real clock", async () => {
      await expect(handleGovernanceCommand({
        command: "approval:sweep",
        flags: { dryRun: true, now: "" },
        runtimeStore: new InMemoryHubStore(createDemoDataset()),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex"
      })).rejects.toThrow(/Invalid approval expiry sweep clock/);
    });

    it("returns approval + receipt; receipt.toolName === 'hub_request_approval'", async () => {
      const result = await runHub([
        "approval",
        "--json",
        "--tool",
        "github.push_branch",
        "--risk",
        "write",
        "--reason",
        "smoke"
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        approval: Record<string, unknown>;
        receipt: Record<string, unknown>;
      };
      expect(parsed.approval).toBeDefined();
      expect(parsed.receipt).toBeDefined();
      expect(parsed.receipt.toolName).toBe("hub_request_approval");
      expect(parsed.approval.toolName).toBe("github.push_branch");
      expect(parsed.approval.status).toBe("pending");
    });

    it("returns a clean unknown-tool error before writing approval state", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-approval-unknown-"));
      const storePath = join(tempDir, "events.jsonl");
      try {
        const env = { SERAI_STORE_PATH: storePath };
        const result = await runHub([
          "approval",
          "--json",
          "--tool",
          "unknown.push_branch",
          "--risk",
          "write",
          "--input",
          "{\"dryRun\":true}"
        ], env);
        expect(result.code).toBe(1);
        expect(`${result.stdout}${result.stderr}`).toContain("Tool is not registered in this workspace/project scope.");
        expect(`${result.stdout}${result.stderr}`).not.toContain("foreign key constraint");

        const approvals = await runHub(["approvals", "--json"], env);
        expect(approvals.code).toBe(0);
        const parsed = parseJson(approvals.stdout) as { approvals: Array<{ toolName: string }> };
        expect(parsed.approvals.some((approval) => approval.toolName === "unknown.push_branch")).toBe(false);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("records document secret-risk override reasons from the CLI", async () => {
      const result = await runHub([
        "document-create",
        "--json",
        "--path",
        "docs/override.md",
        "--content",
        "api_key = sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
        "--acceptSecretRisk",
        "operator confirmed fake regression fixture"
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { receipt: { metadata?: Record<string, unknown> } };
      expect(parsed.receipt.metadata).toMatchObject({
        acceptedSecretRisk: true,
        acceptedSecretRiskReason: "operator confirmed fake regression fixture"
      });
    });

    it("decides an approval and rejects the exact repeated decision across CLI processes", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-approval-"));
      const storePath = join(tempDir, "events.jsonl");
      try {
        const env = { SERAI_STORE_PATH: storePath };
        const requested = await runHub([
          "approval",
          "--json",
          "--tool",
          "github.push_branch",
          "--risk",
          "write",
          "--reason",
          "cli decide smoke"
        ], env);
        expect(requested.code).toBe(0);
        const requestBody = parseJson(requested.stdout) as { approval: { id: string } };

        const decided = await runHub([
          "approval",
          "decide",
          "--json",
          "--approval",
          requestBody.approval.id,
          "--decision",
          "approve",
          "--reason",
          "approved from cli",
          // The CLI actor both requested and decides → self-approval, allowed via owner override.
          "--ownerOverride"
        ], env);
        expect(decided.code).toBe(0);
        const decisionBody = parseJson(decided.stdout) as { approval: { status: string; decisionReceiptId?: string }; receipt: { id: string } };
        expect(decisionBody.approval.status).toBe("approved");
        expect(decisionBody.approval.decisionReceiptId).toBe(decisionBody.receipt.id);

        const repeated = await runHub([
          "approval",
          "decide",
          "--json",
          "--approval",
          requestBody.approval.id,
          "--decision",
          "deny",
          "--reason",
          "second decision"
        ], env);
        expect(repeated.code).not.toBe(0);
        // --json failures carry the message in the stdout error envelope (finding #15).
        const repeatedError = (JSON.parse(repeated.stdout) as { error?: { message?: string } }).error;
        expect(repeatedError?.message).toContain(`Approval ${requestBody.approval.id} is already approved.`);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
describe("receipts command", () => {
    it("returns a receipts array", async () => {
      const result = await runHub(["receipts", "--json"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { receipts: unknown[] };
      expect(Array.isArray(parsed.receipts)).toBe(true);
      expect(parsed.receipts.length).toBeGreaterThanOrEqual(1);
    });

    it("marks manual receipt writes as manual attestations", async () => {
      const result = await runHub([
        "receipt",
        "--json",
        "--tool",
        "github.push_branch",
        "--risk",
        "write",
        "--status",
        "executed",
        "--subject",
        "operator note"
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { receipt: { metadata?: Record<string, unknown> } };
      expect(parsed.receipt.metadata).toMatchObject({
        origin: "manual",
        producer: "cli.receipt",
        trustedExecution: false
      });
    });

    it("rejects an invalid manual receipt status without persisting it", async () => {
      const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-cli-receipt-status-")));
      const env = { SERAI_STORE_PATH: join(tempDir, "events.jsonl") };
      try {
        const seeded = await runHub([
          "receipt",
          "--json",
          "--risk",
          "read",
          "--status",
          "planned",
          "--subject",
          "status validation control"
        ], env);
        expect(seeded.code).toBe(0);
        const seededReceipt = parseJson(seeded.stdout) as { receipt: { id: string } };
        const before = await runHub(["receipts", "--json"], env);
        expect(before.code).toBe(0);
        const beforeReceipts = (parseJson(before.stdout) as { receipts: Array<{ id: string; status: string }> }).receipts;
        expect(beforeReceipts.find((receipt) => receipt.id === seededReceipt.receipt.id)?.status).toBe("planned");

        const rejected = await runHub([
          "receipt",
          "--json",
          "--risk",
          "read",
          "--status",
          "arbitrary-status"
        ], env);
        expect(rejected.code).not.toBe(0);
        const rejectedError = parseJson(rejected.stdout) as { error: { message: string } };
        expect(rejectedError.error.message).toContain(
          'Unknown receipt status "arbitrary-status". Expected one of: planned, blocked, executed, failed'
        );

        const after = await runHub(["receipts", "--json"], env);
        expect(after.code).toBe(0);
        const afterReceipts = (parseJson(after.stdout) as { receipts: Array<{ id: string; status: string }> }).receipts;
        expect(afterReceipts).toEqual(beforeReceipts);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
