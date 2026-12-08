import type { RunResult } from "./cli-subprocess-helpers.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { DeterministicEmbeddingProvider, writeEmbeddingCache } from "@serai/core";
import { embeddingCacheHeaderForProvider } from "../src/embedding-sync.js";
import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("status command", () => {
    let result: RunResult;
    beforeAll(async () => {
      result = await runHub(["status", "--json"]);
    });

    it("exits 0 with --json", () => {
      expect(result.code).toBe(0);
    });

    it("emits parseable JSON with the expected status fields", () => {
      const parsed = parseJson(result.stdout) as Record<string, unknown>;
      expect(parsed).toHaveProperty("pendingApprovals");
      expect(parsed).toHaveProperty("tools");
      expect(parsed).toHaveProperty("mcpConnections");
      expect(parsed).toHaveProperty("contextSources");
      expect(parsed).toHaveProperty("soulProfiles");
      expect(parsed).toHaveProperty("harnessProfiles");
      expect(parsed).toHaveProperty("activeKeys");
      expect(parsed).toHaveProperty("agentFirst");
      expect(parsed).toHaveProperty("workspace");
      expect(parsed).toHaveProperty("projects");
      expect(parsed).toHaveProperty("agents");
      expect(parsed).toHaveProperty("localVectorCache");
      expect(typeof parsed.pendingApprovals).toBe("number");
      expect(typeof parsed.tools).toBe("number");
      expect((parsed.agentFirst as Record<string, unknown>).hubRunsLlm).toBe(false);
    });

    it("reports stale local-vector cache health in JSON status", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-status-vector-cache-"));
      try {
        const cacheDir = join(tempDir, "cache");
        const provider = new DeterministicEmbeddingProvider();
        writeEmbeddingCache(cacheDir, {
          ...embeddingCacheHeaderForProvider(provider),
          syncedAt: "2026-06-16T00:00:00.000Z",
          vectors: { hash_stale: [0.1, 0.2, 0.3] }
        });

        const vectorStatus = await runHub(["status", "--json"], {
          SERAI_CONTEXT_CACHE_PATH: "",
          SERAI_CACHE_DIR: cacheDir,
          SERAI_RETRIEVAL_EMBEDDING_PROVIDER: "deterministic"
        });
        expect(vectorStatus.code).toBe(0);
        const parsed = parseJson(vectorStatus.stdout) as {
          localVectorCache?: {
            enabled?: boolean;
            status?: string;
            reason?: string;
            cacheDir?: string;
            syncedAt?: string;
            vectorCount?: number;
            maxAgeMs?: number;
          };
        };
        expect(parsed.localVectorCache).toMatchObject({
          enabled: true,
          status: "degraded",
          reason: "local vector cache stale",
          cacheDir,
          syncedAt: "2026-06-16T00:00:00.000Z",
          vectorCount: 1,
          maxAgeMs: 3_600_000
        });
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("test-mode demo runs can ignore live-looking repo bindings and keep fixture scope", async () => {
      const projectRoot = mkdtempSync(join(tmpdir(), "serai-cli-live-binding-"));
      try {
        mkdirSync(join(projectRoot, ".serai"), { recursive: true });
        writeFileSync(
          join(projectRoot, ".serai", "config.json"),
          `${JSON.stringify({
            workspace: "5e1a0042-0000-4000-8000-000000000042",
            project: "5e1a0043-0000-4000-8000-000000000043",
            schemaVersion: 1
          }, null, 2)}\n`,
          "utf8"
        );
        const scoped = await runHub(["status", "--json", "--projectRoot", projectRoot]);
        expect(scoped.code).toBe(0);
        const parsed = parseJson(scoped.stdout) as { workspace?: { id?: string }; projects?: Array<{ id?: string }> };
        expect(parsed.workspace?.id).toBe("ws_demo");
        expect(parsed.projects?.some((project) => project.id === "proj_serai")).toBe(true);
      } finally {
        rmSync(projectRoot, { recursive: true, force: true });
      }
    });

    it("production demo mode refuses explicit fixture scope in a live-bound repo without opt-in", async () => {
      const projectRoot = mkdtempSync(join(tmpdir(), "serai-cli-demo-guard-"));
      try {
        mkdirSync(join(projectRoot, ".git"), { recursive: true });
        mkdirSync(join(projectRoot, ".serai"), { recursive: true });
        writeFileSync(
          join(projectRoot, ".serai", "config.json"),
          `${JSON.stringify({
            workspace: "5e1a0042-0000-4000-8000-000000000042",
            project: "5e1a0043-0000-4000-8000-000000000043",
            schemaVersion: 1
          }, null, 2)}\n`,
          "utf8"
        );

        const result = await runHub([
          "status",
          "--json",
          "--projectRoot",
          projectRoot,
          "--workspace",
          "ws_demo",
          "--project",
          "proj_serai"
        ], {
          NODE_ENV: "production",
          SERAI_AUTH_MODE: "local",
          SERAI_STORE_PATH: join(projectRoot, "store.jsonl")
        });

        expect(result.code).not.toBe(0);
        const output = `${result.stdout}\n${result.stderr}`;
        expect(output).toMatch(/Refusing demo scope[\s\S]*live Serai\s+workspace\/project/);
        expect(output).toContain("SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO=1");
      } finally {
        rmSync(projectRoot, { recursive: true, force: true });
      }
    });

    it("produces human-readable output when --json is omitted", async () => {
      const human = await runHub(["status"]);
      expect(human.code).toBe(0);
      expect(human.stdout).toContain("Serai hub status");
      expect(human.stdout).toContain("pending approvals");
      expect(human.stdout).toContain("scoped tools");
      expect(human.stdout).toContain("context sources");
      expect(human.stdout).toContain("soul profiles");
      expect(human.stdout).toContain("harness profiles");
      expect(human.stdout).toContain("active keys");
      expect(human.stdout).toContain("local vector cache:");
    });
  });
describe("extensions command", () => {
    it("defaults the bare topic to the scoped connection inventory", async () => {
      const result = await runHub(["extensions", "--json"]);
      expect(result.code, result.stderr).toBe(0);
      const parsed = parseJson(result.stdout) as Record<string, unknown>;
      expect(parsed.integrations).toBeInstanceOf(Array);
      expect(parsed.mcpConnections).toBeInstanceOf(Array);
    });
  });
});
