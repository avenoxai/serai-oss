import { rmSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { runHub, parseJson, createStoreProbeRoot } from "./cli-subprocess-helpers.js";

async function runEmptyStoreHub(args: string[]) {
  const root = createStoreProbeRoot("serai-empty-context-");
  try { return await runHub(args, { SERAI_RUNTIME_MODE: "" }, "", root); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

describe("hub CLI", () => {
describe("enrichment-feedback (P2.A5)", () => {
    interface FeedbackPayload {
      feedback?: { verdict?: string; traceId?: string; usedItems?: Array<{ sourceKind?: string; sourceId?: string }> };
      receipt?: { toolName?: string };
      retrievalUsage?: Array<{ sourceKind?: string; sourceId?: string; useCount?: number; scope?: string }>;
      error?: { code?: string; message?: string; retryable?: boolean; transient?: boolean };
    }

    it("records useful feedback with usedItems and returns the bumped usage aggregates", async () => {
      const result = await runHub([
        "enrichment-feedback", "--json",
        "--workspace", "ws_demo", "--project", "proj_serai", "--surface", "codex",
        "--trace", "trace_cli_useful",
        "--verdict", "useful",
        "--usedItems", JSON.stringify([
          { sourceKind: "memories", sourceId: "memory_cli_a" },
          { sourceKind: "docs", sourceId: "ctx_cli_doc" }
        ])
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as FeedbackPayload;
      expect(parsed.feedback?.verdict).toBe("useful");
      expect(parsed.feedback?.usedItems).toHaveLength(2);
      expect(parsed.receipt?.toolName).toBe("hub_record_enrichment_feedback");
      expect(parsed.retrievalUsage).toHaveLength(2);
      const memoryUsage = parsed.retrievalUsage?.find((item) => item.sourceKind === "memories");
      expect(memoryUsage).toMatchObject({ sourceId: "memory_cli_a", useCount: 1, scope: "global" });
    });

    it("never bumps usage on a negative verdict, even when usedItems are passed", async () => {
      const result = await runHub([
        "enrichment-feedback", "--json",
        "--workspace", "ws_demo", "--project", "proj_serai", "--surface", "codex",
        "--trace", "trace_cli_stale",
        "--verdict", "stale",
        "--usedItems", JSON.stringify([{ sourceKind: "memories", sourceId: "memory_cli_a" }])
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as FeedbackPayload;
      expect(parsed.feedback?.verdict).toBe("stale");
      expect(parsed.retrievalUsage).toBeUndefined();
    });

    it("rejects unknown verdicts and malformed usedItems with structured errors", async () => {
      const badVerdict = await runHub([
        "enrichment-feedback", "--json", "--workspace", "ws_demo", "--surface", "codex",
        "--trace", "t", "--verdict", "amazing"
      ]);
      expect(badVerdict.code).toBe(1);
      const verdictError = parseJson(badVerdict.stdout) as FeedbackPayload;
      expect(verdictError.error).toMatchObject({ code: "UNSUPPORTED_ENUM_VALUE", retryable: false, transient: false });
      expect(verdictError.error?.message).toMatch(/Unknown enrichment-feedback verdict/);

      const badItems = await runHub([
        "enrichment-feedback", "--json", "--workspace", "ws_demo", "--surface", "codex",
        "--trace", "t", "--verdict", "useful",
        "--usedItems", JSON.stringify([{ sourceKind: "telepathy", sourceId: "x" }])
      ]);
      expect(badItems.code).toBe(1);
      const itemsError = parseJson(badItems.stdout) as FeedbackPayload;
      expect(itemsError.error?.code).toBe("command_error");
      expect(itemsError.error?.message).toMatch(/sourceKind must be one of/);
    });
  });
describe("scope degradation (P0.R2)", () => {
    it("context-frame returns a structured unknown_workspace instead of a raw throw on an empty store", async () => {
      const result = await runEmptyStoreHub(["context-frame", "--json", "--global"]);
      expect(result.code).toBe(1);
      const parsed = parseJson(result.stdout) as {
        error?: { code?: string; message?: string; retryable?: boolean };
      };
      expect(parsed.error?.code).toBe("unknown_workspace");
      expect(parsed.error?.message).toBe("Unknown workspace: ws_demo");
      expect(parsed.error?.retryable).toBe(false);
    });

    it("context returns the same structured degraded payload on an empty store", async () => {
      const result = await runEmptyStoreHub(["context", "--json", "--global"]);
      expect(result.code).toBe(1);
      const parsed = parseJson(result.stdout) as {
        error?: { code?: string; message?: string; retryable?: boolean };
      };
      expect(parsed.error?.code).toBe("unknown_workspace");
      expect(parsed.error?.message).toBe("Unknown workspace: ws_demo");
      expect(parsed.error?.retryable).toBe(false);
    });

    it("explicit missing workspace JSON errors use the same object envelope", async () => {
      const result = await runEmptyStoreHub(["context-frame", "--json", "--global", "--workspace", "missing_ws"]);
      expect(result.code).toBe(1);
      const parsed = parseJson(result.stdout) as { error?: { code?: string; message?: string; retryable?: boolean } };
      expect(parsed.error?.code).toBe("unknown_workspace");
      expect(parsed.error?.message).toMatch(/Unknown workspace: missing_ws/);
      expect(parsed.error?.retryable).toBe(false);
    });

    it("agent-first still succeeds on the same empty store (it never resolves a workspace)", async () => {
      const result = await runEmptyStoreHub(["agent-first", "--json"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { agentFirst?: { hubRunsLlm?: boolean } };
      expect(parsed.agentFirst?.hubRunsLlm).toBe(false);
    });
  });
describe("agent-heartbeat command", () => {
    // perf-storage-v1: presence is latest-state, not audit history. Ticks upsert one bounded
    // agent_heartbeats row per (workspace, actor, surface) and mint NO receipt — the WORM
    // receipt ledger must not accumulate liveness noise.
    it("returns observed timestamp, contract, and bounded heartbeat with no receipt", async () => {
      const result = await runHub(["agent-heartbeat", "--json", "--presence", "online"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        observedAt: string;
        status: string;
        contract: Record<string, unknown>;
        heartbeat: Record<string, unknown>;
        receipt?: Record<string, unknown>;
      };
      expect(typeof parsed.observedAt).toBe("string");
      expect(parsed.status).toBe("online");
      expect(parsed.contract).toBeDefined();
      expect(parsed.heartbeat).toBeDefined();
      expect(typeof parsed.heartbeat.observedAt).toBe("string");
      expect(parsed.receipt).toBeUndefined();
    });
  });
describe("versions command", () => {
    it("returns ledger and versions array", async () => {
      const result = await runHub(["versions", "--json"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        ledger: { latestVersions: unknown[]; checkpoints: unknown[]; policy: Record<string, unknown> };
        versions: unknown[];
      };
      expect(parsed.ledger).toBeDefined();
      expect(Array.isArray(parsed.ledger.latestVersions)).toBe(true);
      expect(Array.isArray(parsed.ledger.checkpoints)).toBe(true);
      expect(parsed.ledger.policy).toBeDefined();
      expect(Array.isArray(parsed.versions)).toBe(true);
    });

    it("returns full history when a resourceId selects one lineage", async () => {
      const result = await runHub(["versions", "--json", "--resourceId", "memory_surfaces", "--limit", "12"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { versions: Array<{ resourceId: string; version: number }> };
      expect(parsed.versions.every((version) => version.resourceId === "memory_surfaces")).toBe(true);
      expect(parsed.versions.length).toBeGreaterThan(1);
      expect(parsed.versions.map((version) => version.version)).toEqual(
        [...parsed.versions.map((version) => version.version)].sort((left, right) => right - left)
      );
    });
  });
});
