import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("session-start hydration cache (P2.B4, lazy)", () => {
    interface SessionStartPayload {
      sessionStart?: {
        contextSnapshotId?: string;
        cachedHydration?: { contextSnapshotId?: string; sections?: string[]; call?: string };
      };
    }

    async function bootstrapWithCache(cachePath: string): Promise<SessionStartPayload> {
      const result = await runHub([
        "session-start", "--json",
        "--workspace", "ws_demo", "--project", "proj_serai", "--surface", "codex",
        "--task", "warm the hydration cache"
      ], { SERAI_CONTEXT_CACHE_PATH: cachePath });
      expect(result.code).toBe(0);
      return parseJson(result.stdout) as SessionStartPayload;
    }

    it("advertises the hydration snapshot id without eagerly persisting a twin", async () => {
      const dir = mkdtempSync(join(tmpdir(), "serai-hydration-"));
      try {
        const cachePath = join(dir, "context-frame-cache.json");
        const parsed = await bootstrapWithCache(cachePath);
        const snapshotId = parsed.sessionStart?.contextSnapshotId;
        expect(typeof snapshotId).toBe("string");
        // The advertised id IS the teaser frame's own (bundle-derived) snapshot id.
        expect(parsed.sessionStart?.cachedHydration?.contextSnapshotId).toBe(snapshotId);
        // Every frame section is offered for on-demand hydration.
        expect(parsed.sessionStart?.cachedHydration?.sections).toContain("memories");
        expect(parsed.sessionStart?.cachedHydration?.sections).toContain("contractBody");
        // Lazy: bootstrap does NOT pre-build/persist a full-section twin. A sessionless
        // bootstrap writes no cache file at all; a sessioned one writes only the contract-hash
        // `entries` index — never a `frames` entry for this snapshot. Either way: no twin.
        const frames = existsSync(cachePath)
          ? (JSON.parse(readFileSync(cachePath, "utf8")) as { frames?: Record<string, unknown> }).frames
          : undefined;
        expect(frames?.[snapshotId!]).toBeUndefined();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("hydrates requested sections via an honest live build (lazy: nothing pre-warmed)", async () => {
      const dir = mkdtempSync(join(tmpdir(), "serai-hydration-"));
      try {
        const cachePath = join(dir, "context-frame-cache.json");
        const parsed = await bootstrapWithCache(cachePath);
        const snapshotId = parsed.sessionStart?.contextSnapshotId;
        const hydration = await runHub([
          "context-frame", "--json",
          "--workspace", "ws_demo", "--project", "proj_serai", "--surface", "codex",
          "--contextSnapshotId", snapshotId!,
          "--include", "memories,receipts"
        ], { SERAI_CONTEXT_CACHE_PATH: cachePath });
        expect(hydration.code).toBe(0);
        const frame = parseJson(hydration.stdout) as {
          included?: Record<string, unknown>;
          served?: { from?: string; requestedContextSnapshotId?: string };
        };
        // Not pre-warmed ⇒ served by a labeled live build, not the cache, against the same id.
        expect(frame.served?.from).toBe("live");
        expect(frame.served?.requestedContextSnapshotId).toBe(snapshotId);
        // Only the requested sections are returned.
        expect(frame.included?.memories).toBeDefined();
        expect(frame.included?.receipts).toBeDefined();
        expect(frame.included?.skills).toBeUndefined();
        expect(frame.included?.contractBody).toBeUndefined();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("does not serve a cached hydration across actor or surface scope", async () => {
      const dir = mkdtempSync(join(tmpdir(), "serai-hydration-"));
      try {
        const cachePath = join(dir, "context-frame-cache.json");
        const parsed = await bootstrapWithCache(cachePath);
        const snapshotId = parsed.sessionStart?.contextSnapshotId;
        const hydration = await runHub([
          "context-frame", "--json",
          "--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_claude_code", "--surface", "claude-code",
          "--contextSnapshotId", snapshotId!,
          "--include", "memories"
        ], { SERAI_CONTEXT_CACHE_PATH: cachePath });
        expect(hydration.code).toBe(0);
        const frame = parseJson(hydration.stdout) as {
          served?: { from?: string; requestedContextSnapshotId?: string; snapshotChanged?: boolean };
        };
        expect(frame.served?.from).toBe("live");
        expect(frame.served?.requestedContextSnapshotId).toBe(snapshotId);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("bypasses cached hydration when request-time frame caps or facet hashes are present", async () => {
      const dir = mkdtempSync(join(tmpdir(), "serai-hydration-"));
      try {
        const cachePath = join(dir, "context-frame-cache.json");
        const parsed = await bootstrapWithCache(cachePath);
        const snapshotId = parsed.sessionStart?.contextSnapshotId;
        const capped = await runHub([
          "context-frame", "--json",
          "--workspace", "ws_demo", "--project", "proj_serai", "--surface", "codex",
          "--contextSnapshotId", snapshotId!,
          "--include", "memories,contractBody",
          "--maxFrameTokens", "500"
        ], { SERAI_CONTEXT_CACHE_PATH: cachePath });
        expect(capped.code).toBe(0);
        const cappedFrame = parseJson(capped.stdout) as {
          served?: { from?: string; requestedContextSnapshotId?: string };
          diagnostics?: { budget?: { maxTokens?: number } };
        };
        expect(cappedFrame.served?.from).toBe("live");
        expect(cappedFrame.served?.requestedContextSnapshotId).toBe(snapshotId);
        expect(cappedFrame.diagnostics?.budget?.maxTokens).toBe(500);

        const warmFacet = await runHub([
          "context-frame", "--json",
          "--workspace", "ws_demo", "--project", "proj_serai", "--surface", "codex",
          "--contextSnapshotId", snapshotId!,
          "--include", "memories",
          "--knownFacetHashes", JSON.stringify({ contract: "hash_from_agent" })
        ], { SERAI_CONTEXT_CACHE_PATH: cachePath });
        expect(warmFacet.code).toBe(0);
        const warmFacetFrame = parseJson(warmFacet.stdout) as { served?: { from?: string } };
        expect(warmFacetFrame.served?.from).toBe("live");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("degrades honestly to a labeled live build when the snapshot is not cached", async () => {
      const dir = mkdtempSync(join(tmpdir(), "serai-hydration-"));
      try {
        const cachePath = join(dir, "context-frame-cache.json");
        const result = await runHub([
          "context-frame", "--json",
          "--workspace", "ws_demo", "--project", "proj_serai", "--surface", "codex",
          "--contextSnapshotId", "snap_never_cached",
          "--include", "memories"
        ], { SERAI_CONTEXT_CACHE_PATH: cachePath });
        expect(result.code).toBe(0);
        const frame = parseJson(result.stdout) as {
          served?: { from?: string; requestedContextSnapshotId?: string; snapshotChanged?: boolean };
          included?: Record<string, unknown>;
        };
        expect(frame.served?.from).toBe("live");
        expect(frame.served?.requestedContextSnapshotId).toBe("snap_never_cached");
        // State moved on from the requested snapshot — the mismatch is surfaced, not hidden.
        expect(frame.served?.snapshotChanged).toBe(true);
        expect(frame.included?.memories).toBeDefined();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("rejects --contextSnapshotId without --include — hydration is section-targeted by definition", async () => {
      const result = await runHub([
        "context-frame", "--json",
        "--workspace", "ws_demo", "--project", "proj_serai", "--surface", "codex",
        "--contextSnapshotId", "snap_whatever"
      ]);
      const parsed = parseJson(result.stdout) as { error?: { code?: string; message?: string } };
      expect(parsed.error?.code).toBe("command_error");
      expect(parsed.error?.message).toMatch(/requires --include/);
    });

    it("does not advertise cachedHydration when caching is disabled", async () => {
      const result = await runHub([
        "session-start", "--json", "--workspace", "ws_demo", "--project", "proj_serai", "--surface", "codex"
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as SessionStartPayload;
      expect(parsed.sessionStart?.cachedHydration).toBeUndefined();
    });
  });
describe("context-frame --maxFrameTokens (P2.A6)", () => {
    describe.each(["context-frame", "session-start"])("%s frame budget validation", (command) => {
      it.each([
        ["zero", "0"],
        ["negative", "-1"],
        ["unsafe integer", "9007199254740993"],
        ["overflowing integer", "9".repeat(400)]
      ])("rejects the %s cap before building context", async (_label, maxFrameTokens) => {
        const root = mkdtempSync(join(tmpdir(), "serai-frame-cap-"));
        try {
          const result = await runHub([
            command, "--json",
            "--workspace", "ws_demo", "--project", "proj_serai", "--surface", "codex",
            "--noExternalMemory", "--maxFrameTokens", maxFrameTokens
          ], undefined, "", root);
          expect(result.code).toBe(2);
          const parsed = parseJson(result.stdout) as { error: { code: string; message: string } };
          expect(parsed.error.code).toBe("invalid_arguments");
          expect(parsed.error.message).toContain("--maxFrameTokens");
          expect(parsed.error.message).toContain("Expected an integer");
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      });
    });

    it("drops included sections to fit the cap and reports the result in diagnostics.budget", async () => {
      const result = await runHub([
        "context-frame", "--json",
        "--workspace", "ws_demo", "--project", "proj_serai", "--surface", "codex",
        "--task", "frame budget probe",
        "--include", "contractBody,tools,versionLedger,receipts,checkpoints,agentDirectory,mcpConnections,skillForgeClusters,goals,documents,memories,facts,skills",
        "--maxFrameTokens", "1200"
      ]);
      expect(result.code).toBe(0);
      const frame = parseJson(result.stdout) as {
        diagnostics?: { budget?: { maxTokens?: number; bodyTokens?: number; droppedSections?: string[]; overBudget?: boolean } };
        hydrationHints?: string[];
      };
      const budget = frame.diagnostics?.budget;
      expect(budget?.maxTokens).toBe(1200);
      expect(Array.isArray(budget?.droppedSections)).toBe(true);
      expect(budget!.droppedSections!.length).toBeGreaterThan(0);
      expect(frame.hydrationHints?.some((hint) => hint.includes("maxFrameTokens"))).toBe(true);
    });

    it("omits budget diagnostics entirely when the flag is not passed", async () => {
      const result = await runHub([
        "context-frame", "--json",
        "--workspace", "ws_demo", "--project", "proj_serai", "--surface", "codex"
      ]);
      expect(result.code).toBe(0);
      const frame = parseJson(result.stdout) as { diagnostics?: { budget?: unknown } };
      expect(frame.diagnostics?.budget).toBeUndefined();
    });
  });
describe("context-frame --compact (P1)", () => {
    interface CompactPayload {
      version?: string;
      purpose?: string;
      text?: string;
      contextSnapshotId?: string;
      contractHash?: string;
      stateHash?: string;
      bodyTokens?: number;
      diagnostics?: {
        budget?: {
          maxTokens?: number;
          bodyTokens?: number;
          overBudget?: boolean;
        };
      };
    }

    it("renders the gate-purpose compact card under the 300-token budget with dereferenceable hashes", async () => {
      const result = await runHub([
        "context-frame", "--json",
        "--workspace", "ws_demo", "--project", "proj_serai", "--surface", "codex",
        "--purpose", "gate", "--compact"
      ], { SERAI_CONTEXT_CACHE_PATH: "off" });
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as CompactPayload;
      expect(parsed.version).toBe("context-frame.compact.v1");
      expect(parsed.purpose).toBe("gate");
      expect(parsed.diagnostics?.budget).toEqual({
        maxTokens: 300,
        bodyTokens: parsed.bodyTokens,
        overBudget: false
      });
      expect(parsed.bodyTokens).toBeLessThanOrEqual(parsed.diagnostics?.budget?.maxTokens ?? 0);
      expect(typeof parsed.contextSnapshotId).toBe("string");
      expect(parsed.text).not.toContain("snapshot=");
      expect(parsed.text).toContain(`contract=${parsed.contractHash}`);
      expect(parsed.text).toContain(`state=${parsed.stateHash}`);
      expect(parsed.text).toContain("hub invoke-tool");
    });

    it("keeps the full JSON frame as the default — no flag, no compact card", async () => {
      const result = await runHub([
        "context-frame", "--json",
        "--workspace", "ws_demo", "--project", "proj_serai", "--surface", "codex",
        "--purpose", "gate"
      ], { SERAI_CONTEXT_CACHE_PATH: "off" });
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { version?: string; text?: string };
      expect(parsed.version).toBe("context-frame.v1");
      expect(parsed.text).toBeUndefined();
    });
  });
});
