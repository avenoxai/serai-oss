import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDemoDataset, JsonlHubStore } from "@serai/core";

import { hermesHubSkillsRoot } from "../src/sync-skills.js";
import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("session-start (P1.B1)", () => {

    it("skips synchronous hub-owned skill sync unless requested", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-session-skills-skip-"));
      try {
        const env = { SERAI_STORE_PATH: join(tempDir, "store.jsonl") };
        const mode = await runHub([
          "skills-mode", "hub-owned", "--json", "--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"
        ], env);
        expect(mode.code).toBe(0);

        const result = await runHub([
          "session-start", "--json", "--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"
        ], env);
        expect(result.code).toBe(0);
        const parsed = parseJson(result.stdout) as { sessionStart?: { skills?: unknown } };
        expect(parsed.sessionStart?.skills).toBeUndefined();
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("runs hub-owned skill sync and returns compact counts", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-session-skills-"));
      const home = join(tempDir, "home");
      mkdirSync(home, { recursive: true });
      const env = { SERAI_STORE_PATH: join(tempDir, "store.jsonl") };
      const mode = await runHub([
        "skills-mode", "hub-owned", "--json", "--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"
      ], env);
      expect(mode.code).toBe(0);

      const result = await runHub([
        "session-start",
        "--json",
        "--workspace", "ws_demo",
        "--project", "proj_serai",
        "--actor", "agent_codex",
        "--surface", "codex",
        "--homeDir", home,
        "--syncSkills",
        "--task", "bootstrap with hub-owned skills"
      ], env);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        sessionStart?: {
          skills?: { pushed: number; pulled: number; conflicts: number; secretsExtracted: number; conflictSlugs: string[]; skillsSyncDegraded?: string };
        };
      };
      expect(parsed.sessionStart?.skills).toMatchObject({
        pushed: expect.any(Number),
        pulled: expect.any(Number),
        conflicts: expect.any(Number),
        secretsExtracted: expect.any(Number),
        conflictSlugs: expect.any(Array)
      });
      expect(parsed.sessionStart?.skills?.skillsSyncDegraded).toBeUndefined();
      expect(parsed.sessionStart?.skills?.pulled).toBeGreaterThan(0);
      expect(readdirSync(join(home, ".agents", "skills")).length).toBeGreaterThan(0);
    });

    it("runs the Hermes SessionStart global pull without exposing project-scoped skills", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-session-hermes-global-skills-"));
      const home = join(tempDir, "home");
      const storePath = join(tempDir, "store.jsonl");
      mkdirSync(home, { recursive: true });
      try {
        const store = new JsonlHubStore(createDemoDataset(), storePath);
        const base = store.snapshot().skills.find((skill) => skill.status === "active");
        if (!base) throw new Error("expected an active demo skill fixture");
        store.appendSkillCandidate({
          ...base,
          id: "skill_session_hermes_global",
          name: "session-hermes-global",
          scope: "global",
          projectId: undefined,
          canonicalKey: "ws_demo:global:session-hermes-global",
          draftContent: "---\nname: session-hermes-global\ndescription: Hermes global fixture\n---\n\n# Hermes global fixture\n"
        });
        store.appendSkillCandidate({
          ...base,
          id: "skill_session_hermes_project_control",
          name: "session-hermes-project-control",
          scope: "project",
          projectId: "proj_serai",
          canonicalKey: "ws_demo:proj_serai:session-hermes-project-control",
          draftContent: "---\nname: session-hermes-project-control\ndescription: Hermes project control\n---\n\n# Hermes project control\n"
        });

        const result = await runHub([
          "session-start",
          "--json",
          "--workspace", "ws_demo",
          "--project", "proj_serai",
          "--actor", "agent_hermes",
          "--surface", "hermes",
          "--homeDir", home,
          "--syncSkills",
          "--task", "bootstrap Hermes global skills"
        ], {
          SERAI_STORE_PATH: storePath,
          SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO: "1"
        });
        expect(result.code, result.stderr || result.stdout).toBe(0);
        const parsed = parseJson(result.stdout) as {
          sessionStart?: {
            skills?: { pushed: number; pulled: number; conflicts: number; secretsExtracted: number; conflictSlugs: string[] };
          };
        };
        expect(parsed.sessionStart?.skills).toMatchObject({ pushed: 0, pulled: 1, conflicts: 0, secretsExtracted: 0 });
        expect(existsSync(join(hermesHubSkillsRoot(home), "session-hermes-global", "SKILL.md"))).toBe(true);
        expect(existsSync(join(hermesHubSkillsRoot(home), "session-hermes-project-control", "SKILL.md"))).toBe(false);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("recovers Hermes background-review pending writes on the direct SessionStart path", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-session-hermes-pending-"));
      const home = join(tempDir, "home");
      const storePath = join(tempDir, "store.jsonl");
      const pendingDir = join(home, ".hermes", "pending", "skills");
      const pendingPath = join(pendingDir, "a1b2c3d4.json");
      mkdirSync(pendingDir, { recursive: true });
      writeFileSync(pendingPath, `${JSON.stringify({
        id: "a1b2c3d4",
        subsystem: "skills",
        action: "create",
        summary: "create 'session-hermes-pending'",
        origin: "background_review",
        created_at: 1_700_000_000,
        payload: {
          action: "create",
          name: "session-hermes-pending",
          content: "---\nname: session-hermes-pending\ndescription: Hermes pending fixture\n---\n\n# Hermes pending fixture\n",
          replace_all: false
        }
      }, null, 2)}\n`, "utf8");
      try {
        const result = await runHub([
          "session-start",
          "--json",
          "--workspace", "ws_demo",
          "--project", "proj_serai",
          "--actor", "agent_hermes",
          "--surface", "hermes",
          "--homeDir", home,
          "--task", "recover Hermes pending writes"
        ], {
          SERAI_STORE_PATH: storePath,
          SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO: "1"
        });
        expect(result.code, result.stderr || result.stdout).toBe(0);
        const parsed = parseJson(result.stdout) as {
          sessionStart?: {
            hermesSkillPending?: {
              recovery?: { scanned: number; recovered: number; failed: number };
              reconciliation?: { scanned: number; waiting: number; applied: number; rejected: number; failed: number };
            };
          };
        };
        expect(parsed.sessionStart?.hermesSkillPending?.recovery).toMatchObject({ scanned: 1, recovered: 1, failed: 0 });
        expect(parsed.sessionStart?.hermesSkillPending?.reconciliation).toMatchObject({
          scanned: 1,
          waiting: 1,
          applied: 0,
          rejected: 0,
          failed: 0
        });
        expect(existsSync(pendingPath)).toBe(true);
        const persisted = new JsonlHubStore(createDemoDataset(), storePath).snapshot();
        expect(persisted.skills.some((skill) => skill.name === "session-hermes-pending" && skill.status === "candidate")).toBe(true);
        expect(persisted.receipts.some((receipt) =>
          receipt.toolName === "hub_hermes_skill_pending_ingest"
          && receipt.metadata?.pendingId === "a1b2c3d4"
        )).toBe(true);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
});
});
