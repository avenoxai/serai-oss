import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("war room commands", () => {
    it("rejects workspace-global scope instead of defaulting war room commands to proj_serai", async () => {
      const dir = mkdtempSync(join(tmpdir(), "serai-warroom-global-"));
      const storePath = join(dir, "store.jsonl");
      try {
        const emit = await runHub(
          [
            "war-room-emit",
            "--json",
            "--global",
            "--workspace",
            "ws_demo",
            "--warEventType",
            "workflow_state_changed",
            "--title",
            "global scope should fail",
            "--actor",
            "agent_codex"
          ],
          { SERAI_STORE_PATH: storePath }
        );
        expect(emit.code).not.toBe(0);
        expect(`${emit.stdout}${emit.stderr}`).toMatch(/war-room-emit requires project scope/i);

        const snapshot = await runHub(
          [
            "war-room-snapshot",
            "--json",
            "--global",
            "--workspace",
            "ws_demo",
            "--actor",
            "agent_codex"
          ],
          { SERAI_STORE_PATH: storePath }
        );
        expect(snapshot.code).not.toBe(0);
        expect(`${snapshot.stdout}${snapshot.stderr}`).toMatch(/war-room-snapshot requires project scope/i);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("emits a tool_call_started event whose safe payload omits raw input", async () => {
      const result = await runHub([
        "war-room-emit",
        "--json",
        "--warEventType",
        "tool_call_started",
        "--title",
        "Codex ran github.create_issue",
        "--input",
        JSON.stringify({ toolName: "github.create_issue", toolInput: { secret: "do-not-leak" } }),
        "--liveItemKind",
        "tool_call",
        "--liveItemStatus",
        "running",
        "--actor",
        "agent_codex"
      ]);
      expect(result.code).toBe(0);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.event.eventType).toBe("tool_call_started");
      expect(parsed.event.safePayload.toolName).toBe("github.create_issue");
      expect(parsed.event.safePayload).not.toHaveProperty("toolInput");
      expect(result.stdout).not.toContain("do-not-leak");
      expect(parsed.liveItem.status).toBe("running");
      expect(parsed.event.seatOwnerId).toBe("user_avenox");
      expect(parsed.event.risk).toBeUndefined();

      const explicitRisk = await runHub([
        "war-room-emit",
        "--json",
        "--warEventType",
        "tool_call_started",
        "--title",
        "External publish",
        "--risk",
        "external",
        "--actor",
        "agent_codex"
      ]);
      expect(explicitRisk.code).toBe(0);
      expect((parseJson(explicitRisk.stdout) as { event: { risk?: string } }).event.risk).toBe("external");
    });

    it("returns the emitted event in the snapshot for the owning seat (shared JSONL store)", async () => {
      const dir = mkdtempSync(join(tmpdir(), "serai-warroom-"));
      const storePath = join(dir, "store.jsonl");
      try {
        const emit = await runHub(
          ["war-room-emit", "--json", "--warEventType", "workflow_state_changed", "--title", "planning", "--actor", "agent_codex"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(emit.code).toBe(0);
        const snapshot = await runHub(["war-room-snapshot", "--json", "--actor", "agent_codex"], { SERAI_STORE_PATH: storePath });
        expect(snapshot.code).toBe(0);
        const parsed = JSON.parse(snapshot.stdout);
        expect(parsed.events.length).toBeGreaterThanOrEqual(1);
        expect(parsed.events.some((event: { safeTitle: string }) => event.safeTitle === "planning")).toBe(true);
        expect(parsed.events.every((event: { redacted: boolean }) => event.redacted === false)).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("redacts war room events for a cross-seat viewer", async () => {
      const dir = mkdtempSync(join(tmpdir(), "serai-warroom-"));
      const storePath = join(dir, "store.jsonl");
      try {
        await runHub(
          [
            "war-room-emit",
            "--json",
            "--warEventType",
            "tool_call_started",
            "--title",
            "Codex tool call",
            "--receiptId",
            "rcpt_cli",
            "--payloadRef",
            "payload_cli",
            "--actor",
            "agent_codex"
          ],
          { SERAI_STORE_PATH: storePath }
        );
        // agent_readonly is owned by user_reader — a different seat.
        const snapshot = await runHub(["war-room-snapshot", "--json", "--actor", "agent_readonly"], { SERAI_STORE_PATH: storePath });
        expect(snapshot.code).toBe(0);
        const parsed = JSON.parse(snapshot.stdout);
        expect(parsed.events.length).toBeGreaterThanOrEqual(1);
        expect(parsed.events.every((event: { redacted: boolean }) => event.redacted === true)).toBe(true);
        expect(parsed.events.every((event: Record<string, unknown>) => !("payloadRef" in event))).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
