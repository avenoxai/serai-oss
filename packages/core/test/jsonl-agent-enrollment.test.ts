import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { hashClaimCode, hashSecret } from "../src/agent-enrollment.js";
import { createDemoDataset } from "../src/fixtures.js";
import { JsonlHubStore } from "../src/store.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("JSONL enrollment resolution persistence", () => {
  it("replays lastUsedAt without copying the durable token hash into the action event", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-jsonl-enrollment-resolve-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-07-13T02:00:00.000Z"));

      const tokenHash = hashSecret("sat_test_jsonl_resolution");
      const writer = new JsonlHubStore(createDemoDataset(), filePath);
      const enrolled = await writer.enrollAgent({
        surface: "codex",
        label: "Codex",
        displayName: "Codex",
        tokenHash,
        tokenPreview: "sat_…tion",
        claimCodeHash: hashClaimCode("SERAI-AB23-CD45-EF67"),
        claimCodePreview: "…EF67",
        now: "2026-07-13T01:00:00.000Z"
      });

      const resolvedAt = "2026-07-13T02:00:00.000Z";
      const resolved = await writer.resolveAgentEnrollment(tokenHash);
      expect(resolved?.enrollmentId).toBe(enrolled.enrollment.id);

      const replayed = new JsonlHubStore(createDemoDataset(), filePath);
      expect(
        replayed.snapshot().agentEnrollments.find((item) => item.id === enrolled.enrollment.id)
          ?.lastUsedAt
      ).toBe(resolvedAt);

      const resolveEvent = readFileSync(filePath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((event) => event.type === "agent_enrollment_resolved");
      expect(resolveEvent).toEqual({
        type: "agent_enrollment_resolved",
        enrollmentId: enrolled.enrollment.id,
        lastUsedAt: resolvedAt
      });
      expect(resolveEvent).not.toHaveProperty("tokenHash");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("returns journal parse failures as rejected promises", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-jsonl-enrollment-rejection-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const tokenHash = hashSecret("sat_test_jsonl_rejection");
      const writer = new JsonlHubStore(createDemoDataset(), filePath);
      await writer.enrollAgent({
        surface: "codex",
        label: "Codex",
        displayName: "Codex",
        tokenHash,
        tokenPreview: "sat_…tion",
        claimCodeHash: hashClaimCode("SERAI-CD45-EF67-AB23"),
        claimCodePreview: "…AB23",
        now: "2026-07-13T01:00:00.000Z"
      });
      (writer as unknown as { journal(event: unknown): void }).journal = () => {
        throw new SyntaxError("simulated journal failure");
      };

      const resolution = writer.resolveAgentEnrollment(tokenHash);
      expect(resolution).toBeInstanceOf(Promise);
      await expect(resolution).rejects.toBeInstanceOf(SyntaxError);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
