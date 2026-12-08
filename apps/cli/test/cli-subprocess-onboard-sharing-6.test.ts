import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { approveGeneratedApproval, runHub } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("trigger and harness report commands", () => {
    it("registers triggers and records inbound events through the shared JSONL store", async () => {
      const dir = mkdtempSync(join(tmpdir(), "serai-cli-triggers-"));
      const storePath = join(dir, "store.jsonl");
      try {
        // trigger-register is one governed hub.register_trigger call: request, approve, re-run.
        const registerArgs = [
          "trigger-register",
          "--json",
          "--sourceProvider",
          "hermes",
          "--sourceEvent",
          "heartbeat",
          "--name",
          "hermes-heartbeat",
          "--surface",
          "hermes",
          "--actor",
          "agent_hermes"
        ];
        const requested = await runHub(registerArgs, { SERAI_STORE_PATH: storePath });
        expect(requested.code).toBe(1);
        const approvalId = JSON.parse(requested.stdout).approval.id as string;
        await approveGeneratedApproval(approvalId, { SERAI_STORE_PATH: storePath });
        const registered = await runHub([...registerArgs, "--approvalId", approvalId], { SERAI_STORE_PATH: storePath });
        expect(registered.code).toBe(0);
        const trigger = JSON.parse(registered.stdout).registration;

        const inbound = await runHub(
          [
            "agent-event",
            "--json",
            "--surface",
            "hermes",
            "--actor",
            "agent_hermes",
            "--triggerId",
            trigger.id,
            "--sourceEvent",
            "heartbeat",
            "--externalEventId",
            "evt_heartbeat",
            "--input",
            JSON.stringify({ presence: "online" })
          ],
          { SERAI_STORE_PATH: storePath }
        );
        expect(inbound.code).toBe(0);
        expect(JSON.parse(inbound.stdout).event.safePayload).toEqual({ presence: "online" });

        const listed = await runHub(["triggers", "--json", "--sourceProvider", "hermes"], { SERAI_STORE_PATH: storePath });
        expect(listed.code).toBe(0);
        expect(JSON.parse(listed.stdout).triggers).toHaveLength(1);

        const events = await runHub(["inbound-events", "--json", "--sourceProvider", "hermes"], { SERAI_STORE_PATH: storePath });
        expect(events.code).toBe(0);
        expect(JSON.parse(events.stdout).inboundEvents).toHaveLength(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("ingests harness-run-report.v1 as a receipt and War Room event", async () => {
      const dir = mkdtempSync(join(tmpdir(), "serai-cli-report-"));
      const storePath = join(dir, "store.jsonl");
      const reportPath = join(dir, "report.json");
      writeFileSync(reportPath, JSON.stringify({
        schemaVersion: "harness-run-report.v1",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        sessionId: "session_cli_report",
        status: "succeeded",
        summary: "CLI report ingested.",
        receiptIds: [],
        changedFiles: [],
        checks: [{ command: "pnpm test", status: "passed" }],
        warnings: [],
        nextActions: [],
        safeOutput: { gate: "green" },
        createdAt: "2026-05-22T12:00:00.000Z"
      }));
      try {
        const result = await runHub(["harness-report", "--json", "--reportPath", reportPath], { SERAI_STORE_PATH: storePath });
        expect(result.code).toBe(0);
        const parsed = JSON.parse(result.stdout);
        expect(parsed.receipt.toolName).toBe("hub_ingest_harness_run_report");
        expect(parsed.warRoomEvent.eventType).toBe("receipt_committed");

        const snapshot = await runHub(["war-room-snapshot", "--json", "--actor", "agent_codex"], { SERAI_STORE_PATH: storePath });
        expect(snapshot.code).toBe(0);
        expect(JSON.parse(snapshot.stdout).events.some((event: { receiptId?: string }) => event.receiptId === parsed.receipt.id)).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("P1.R5 — forwards --loadedSkill so a passing run tunes the loaded-skill weight", async () => {
      const dir = mkdtempSync(join(tmpdir(), "serai-cli-report-lift-"));
      const storePath = join(dir, "store.jsonl");
      const reportPath = join(dir, "report.json");
      writeFileSync(reportPath, JSON.stringify({
        schemaVersion: "harness-run-report.v1",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        sessionId: "session_cli_lift",
        status: "succeeded",
        summary: "CLI report with loaded skills.",
        receiptIds: [],
        changedFiles: [],
        checks: [{ command: "pnpm test", status: "passed" }],
        warnings: [],
        nextActions: [],
        safeOutput: { gate: "green" },
        createdAt: "2026-05-29T12:00:00.000Z"
      }));
      try {
        const result = await runHub(
          ["harness-report", "--json", "--reportPath", reportPath, "--loadedSkill", "serai-skill-forge"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(result.code).toBe(0);
        const parsed = JSON.parse(result.stdout);
        expect(parsed.skillForgeFeedback).toBeDefined();
        expect(parsed.skillForgeFeedback.signalKind).toBe("loaded-skill-used");
        expect(parsed.skillForgeFeedback.verdict).toBe("approved");
        expect(parsed.skillForgeFeedback.newWeight).toBeGreaterThan(parsed.skillForgeFeedback.oldWeight);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
