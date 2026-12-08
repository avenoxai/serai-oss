import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { readSyncScopeRegistry } from "@serai/core";
import { daemonPidfilePath, syncScopeRegistryPath } from "../src/agent-config.js";

import { runHub, parseJson, createStoreProbeRoot } from "./cli-subprocess-helpers.js";

// `observedMedium` is runtime EVIDENCE (a host marker), never an echo of a surface declaration
// (S5-F1). The cases below that pin an observed medium therefore run under the marker the real
// host sets next to its declaration; the declaration-only shape has its own case.
const CODEX_HOST_THREAD = "thread-session-context-fixture";

describe("hub CLI", () => {
describe("session-start (P1.B1)", () => {

    it("returns contract + identity + frame + SessionStart decision in one call", async () => {
      const result = await runHub([
        "session-start",
        "--json",
        "--workspace", "ws_demo",
        "--project", "proj_serai",
        "--surface", "codex",
        "--task", "bootstrap the session"
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        agentFirst?: { contractStatus?: string; contractHash?: string };
        session?: { id?: string | null; source?: string };
        identity?: { actor?: { id?: string }; actorAccess?: { role?: string }; contract?: { surface?: string } };
        frame?: {
          version?: string;
          contract?: { status?: string };
          retrieval?: { items?: unknown[] };
          diagnostics?: { retrievalQuality?: { degraded?: boolean } };
        };
        sessionStart?: {
          decision?: string;
          contextSnapshotId?: string;
          contractHash?: string;
          stateHash?: string;
          bootstrapDiagnostics?: {
            hydrationDegraded?: boolean;
            degradedFacets?: string[];
            droppedRelevantCount?: number;
            retrievalTruncated?: boolean;
          };
        };
      };
      // Contract (cold call ships the body).
      expect(parsed.agentFirst?.contractStatus).toBe("included");
      expect(typeof parsed.agentFirst?.contractHash).toBe("string");
      expect(parsed.session?.source).toBe("generated");
      expect(parsed.session?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
      // A caller-supplied session is preserved verbatim and reported as such: the bootstrap mint
      // is a fallback for an absent id, never a replacement for caller correlation.
      const supplied = await runHub([
        "session-start",
        "--json",
        "--workspace", "ws_demo",
        "--project", "proj_serai",
        "--surface", "codex",
        "--task", "bootstrap the session",
        "--session", "session_cli_supplied"
      ]);
      expect(supplied.code).toBe(0);
      expect((parseJson(supplied.stdout) as { session?: { id?: string | null; source?: string } }).session)
        .toEqual({ id: "session_cli_supplied", source: "flag" });
      // Identity.
      expect(typeof parsed.identity?.actor?.id).toBe("string");
      expect(typeof parsed.identity?.actorAccess?.role).toBe("string");
      // Frame.
      expect(parsed.frame?.version).toBe("context-frame.v1");
      expect(parsed.frame?.contract?.status).toBe("included");
      expect(Array.isArray(parsed.frame?.retrieval?.items)).toBe(true);
      expect(parsed.frame?.diagnostics?.retrievalQuality?.degraded).toBe(false);
      // SessionStart decision is returned, never acted on.
      expect(parsed.sessionStart?.decision).toBe("allow");
      expect(typeof parsed.sessionStart?.contextSnapshotId).toBe("string");
      expect(typeof parsed.sessionStart?.contractHash).toBe("string");
      expect(typeof parsed.sessionStart?.stateHash).toBe("string");
      expect(parsed.sessionStart?.bootstrapDiagnostics).toEqual({
        hydrationDegraded: false,
        degradedFacets: [],
        droppedRelevantCount: expect.any(Number),
        retrievalTruncated: expect.any(Boolean)
      });
      expect((parsed.sessionStart as { skills?: unknown } | undefined)?.skills).toBeUndefined();
    });

    it("P0 (ctx·A5): a warm session-start with --knownAgentFirstHash omits the agent-first body", async () => {
      // Dual-hash split: the agent-first body must suppress on its OWN known hash, not the
      // frame contract hash. Cache off so only the explicit flag drives the warm short-circuit.
      const env = { SERAI_CONTEXT_CACHE_PATH: "off" };
      const cold = await runHub([
        "session-start", "--json",
        "--workspace", "ws_demo", "--project", "proj_serai",
        "--surface", "codex", "--task", "bootstrap the session"
      ], env);
      expect(cold.code).toBe(0);
      const coldParsed = parseJson(cold.stdout) as {
        agentFirst?: { contractStatus?: string; contractHash?: string };
      };
      expect(coldParsed.agentFirst?.contractStatus).toBe("included");
      const agentFirstHash = coldParsed.agentFirst?.contractHash;
      expect(typeof agentFirstHash).toBe("string");

      const warm = await runHub([
        "session-start", "--json",
        "--workspace", "ws_demo", "--project", "proj_serai",
        "--surface", "codex", "--task", "bootstrap the session",
        "--knownAgentFirstHash", String(agentFirstHash)
      ], env);
      expect(warm.code).toBe(0);
      const warmParsed = parseJson(warm.stdout) as {
        agentFirst?: { contractStatus?: string; contractHash?: string; agentFirst?: unknown };
      };
      // Agent-first body omitted on the warm path via its dedicated known hash.
      expect(warmParsed.agentFirst?.contractStatus).toBe("known");
      expect(warmParsed.agentFirst?.contractHash).toBe(agentFirstHash);
      expect(warmParsed.agentFirst?.agentFirst).toBeUndefined();
    });

    it("honors a mismatched explicit requested surface over the trusted runtime surface", async () => {
      const result = await runHub([
        "session-start",
        "--json",
        "--workspace", "ws_demo",
        "--project", "proj_serai",
        "--surface", "claude-code",
        "--task", "bootstrap with stale surface"
      ], { SERAI_INVOKING_SURFACE: "codex", CODEX_THREAD_ID: CODEX_HOST_THREAD });
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        identity?: { actor?: { id?: string; surface?: string }; contract?: { surface?: string } };
        frame?: { scope?: { surface?: string; actorId?: string } };
        provenance?: {
          observedMedium?: string;
          requestedSurface?: string;
          effectiveSurface?: string;
          corrected?: boolean;
          surfaceSource?: string;
          warning?: string;
        };
        sessionStart?: { decision?: string };
      };
      expect(parsed.provenance).toMatchObject({
        observedMedium: "codex",
        requestedSurface: "claude-code",
        effectiveSurface: "claude-code",
        surfaceSource: "flag",
        corrected: false
      });
      expect((parsed.provenance as { observedMedia?: string[] } | undefined)?.observedMedia).toEqual(["codex"]);
      expect(parsed.provenance?.warning).toMatch(/honored explicit surface claude-code/);
      expect(parsed.identity?.actor?.surface).toBe("claude-code");
      expect(parsed.identity?.contract?.surface).toBe("claude-code");
      expect(parsed.frame?.scope?.surface).toBe("claude-code");
      expect(parsed.sessionStart?.decision).toBe("allow");
    });

    it("records no observed medium for a rival surface declaration that carries no host evidence", async () => {
      const result = await runHub([
        "session-start",
        "--json",
        "--workspace", "ws_demo",
        "--project", "proj_serai",
        "--surface", "claude-code",
        "--task", "bootstrap under a declaration only"
      ], { SERAI_INVOKING_SURFACE: "codex" });
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        identity?: { contract?: { surface?: string } };
        provenance?: Record<string, unknown> & { warning?: string };
      };
      // The declaration still decides what the explicit flag overrode (the warning names it), but
      // it is not an observation: both evidence fields stay empty and agree with each other.
      expect(parsed.provenance).toMatchObject({
        observedMedium: "unknown",
        observedMedia: [],
        requestedSurface: "claude-code",
        effectiveSurface: "claude-code",
        surfaceSource: "flag",
        corrected: false
      });
      expect(parsed.provenance?.warning).toMatch(/honored explicit surface claude-code over the observed codex runtime/);
      expect(parsed.identity?.contract?.surface).toBe("claude-code");
    });

    it("does not let strict mode override an explicit requested surface", async () => {
      const result = await runHub([
        "session-start",
        "--json",
        "--workspace", "ws_demo",
        "--project", "proj_serai",
        "--surface", "claude-code",
        "--strictSurface"
      ], { SERAI_INVOKING_SURFACE: "codex", CODEX_THREAD_ID: CODEX_HOST_THREAD });
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        provenance?: { observedMedium?: string; requestedSurface?: string; effectiveSurface?: string; corrected?: boolean; warning?: string };
      };
      expect(parsed.provenance).toMatchObject({
        observedMedium: "codex",
        requestedSurface: "claude-code",
        effectiveSurface: "claude-code",
        corrected: false
      });
      expect(parsed.provenance?.warning).toMatch(/honored explicit surface claude-code/);
    });

    it("honors an explicit --surface over the observed runtime with --forceSurface", async () => {
      const result = await runHub([
        "session-start",
        "--json",
        "--workspace", "ws_demo",
        "--project", "proj_serai",
        "--surface", "codex",
        "--forceSurface",
        "--task", "codex running under a claude-code shell"
      ], { SERAI_INVOKING_SURFACE: "claude-code", CLAUDECODE: "1" });
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        identity?: { actor?: { surface?: string }; contract?: { surface?: string } };
        provenance?: { observedMedium?: string; effectiveSurface?: string; corrected?: boolean; surfaceSource?: string; warning?: string };
        sessionStart?: { decision?: string };
      };
      expect(parsed.provenance).toMatchObject({
        observedMedium: "claude-code", // the observed runtime is still recorded
        effectiveSurface: "codex", // ...but the explicit --surface wins
        surfaceSource: "flag",
        corrected: false
      });
      expect(parsed.provenance?.warning).toMatch(/forceSurface/);
      expect(parsed.identity?.contract?.surface).toBe("codex");
      expect(parsed.sessionStart?.decision).toBe("allow");
    });

    it("keeps an explicit actor and surface pair despite contradictory env detection", async () => {
      const result = await runHub([
        "session-start",
        "--json",
        "--workspace", "ws_demo",
        "--project", "proj_serai",
        "--actor", "agent_claude_code",
        "--surface", "claude-code"
      ], { SERAI_INVOKING_SURFACE: "codex", CODEX_THREAD_ID: CODEX_HOST_THREAD });
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        identity?: { actor?: { id?: string; surface?: string } };
        provenance?: { observedMedium?: string; requestedSurface?: string; effectiveSurface?: string; corrected?: boolean; warning?: string };
      };
      expect(parsed.identity?.actor).toMatchObject({ id: "agent_claude_code", surface: "claude-code" });
      expect(parsed.provenance).toMatchObject({
        observedMedium: "codex",
        requestedSurface: "claude-code",
        effectiveSurface: "claude-code",
        corrected: false
      });
      expect(parsed.provenance?.warning).toMatch(/honored explicit surface claude-code/);
    });

    it("supports hub start as the zero-choice bootstrap wrapper", async () => {
      const result = await runHub([
        "start",
        "--json",
        "--workspace", "ws_demo",
        "--project", "proj_serai",
        "--task", "bootstrap through start"
      ], { SERAI_RUNTIME_MEDIUM: "omp" });
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        provenance?: { observedMedium?: string; effectiveSurface?: string; corrected?: boolean };
        sessionStart?: { decision?: string };
      };
      expect(parsed.provenance).toMatchObject({
        observedMedium: "omp",
        effectiveSurface: "codex",
        corrected: false
      });
      expect(parsed.sessionStart?.decision).toBe("allow");
    });

    it("returns the structured unknown_workspace degradation on an empty store", async () => {
      // An empty, explicitly bound fixture does not inherit this checkout's SQLite authority.
      const root = createStoreProbeRoot("serai-empty-session-root-");
      let result;
      try {
        result = await runHub(["session-start", "--json", "--global"], { SERAI_RUNTIME_MODE: "" }, "", root);
      } finally { rmSync(root, { recursive: true, force: true }); }
      expect(result.code).toBe(1);
      const parsed = parseJson(result.stdout) as {
        error?: { code?: string; message?: string; retryable?: boolean };
      };
      expect(parsed.error?.code).toBe("unknown_workspace");
      expect(parsed.error?.message).toBe("Unknown workspace: ws_demo");
      expect(parsed.error?.retryable).toBe(false);
    });

    it("omits recommendedToolSets — lazy tool-domain loading is an MCP-transport concept", async () => {
      const result = await runHub([
        "session-start", "--json", "--workspace", "ws_demo", "--project", "proj_serai", "--surface", "codex"
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as Record<string, unknown>;
      expect(parsed.recommendedToolSets).toBeUndefined();
    });

    it("registers the direct bootstrap scope with the sync daemon", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-session-sync-"));
      try {
        const home = join(tempDir, "home");
        const cacheDir = join(tempDir, "cache");
        const pidfile = daemonPidfilePath(home);
        mkdirSync(dirname(pidfile), { recursive: true });
        writeFileSync(
          pidfile,
          JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), heartbeatAt: "" })
        );

        const result = await runHub([
          "session-start",
          "--json",
          "--workspace", "ws_demo",
          "--project", "proj_serai",
          "--surface", "codex",
          "--homeDir", home,
          "--task", "bootstrap and register sync"
        ], { SERAI_CONTEXT_CACHE_PATH: "", SERAI_CACHE_DIR: cacheDir });
        expect(result.code).toBe(0);

        const registry = readSyncScopeRegistry(syncScopeRegistryPath(home));
        expect(registry.scopes).toEqual([
          expect.objectContaining({
            cacheDir,
            workspaceId: "ws_demo",
            projectId: "proj_serai"
          })
        ]);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it.each(["0", "1"])("registers the scope whatever the test runner's ambient SERAI_SYNC_DAEMON=%s says", async (ambient) => {
      // runHub must not leak the developer's shell toggles into the child: with SERAI_SYNC_DAEMON=0
      // inherited, session-start skipped registration and the case above failed on one machine.
      const saved = process.env.SERAI_SYNC_DAEMON;
      process.env.SERAI_SYNC_DAEMON = ambient;
      const tempDir = mkdtempSync(join(tmpdir(), "serai-session-sync-ambient-"));
      try {
        const home = join(tempDir, "home");
        const cacheDir = join(tempDir, "cache");
        const pidfile = daemonPidfilePath(home);
        mkdirSync(dirname(pidfile), { recursive: true });
        writeFileSync(
          pidfile,
          JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), heartbeatAt: "" })
        );

        const result = await runHub([
          "session-start",
          "--json",
          "--workspace", "ws_demo",
          "--project", "proj_serai",
          "--surface", "codex",
          "--homeDir", home,
          "--task", "ambient sync toggle"
        ], { SERAI_CONTEXT_CACHE_PATH: "", SERAI_CACHE_DIR: cacheDir });
        expect(result.code).toBe(0);
        expect(readSyncScopeRegistry(syncScopeRegistryPath(home)).scopes).toEqual([
          expect.objectContaining({ cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" })
        ]);
      } finally {
        if (saved === undefined) delete process.env.SERAI_SYNC_DAEMON;
        else process.env.SERAI_SYNC_DAEMON = saved;
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("still honours a SERAI_SYNC_DAEMON a test passes explicitly", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-session-sync-explicit-"));
      try {
        const home = join(tempDir, "home");
        const cacheDir = join(tempDir, "cache");
        const result = await runHub([
          "session-start",
          "--json",
          "--workspace", "ws_demo",
          "--project", "proj_serai",
          "--surface", "codex",
          "--homeDir", home,
          "--task", "explicit sync opt-out"
        ], { SERAI_CONTEXT_CACHE_PATH: "", SERAI_CACHE_DIR: cacheDir, SERAI_SYNC_DAEMON: "0" });
        expect(result.code).toBe(0);
        expect(readSyncScopeRegistry(syncScopeRegistryPath(home)).scopes).toEqual([]);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
});
});
