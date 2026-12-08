import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { MULTI_COMMAND_TEST_TIMEOUT_MS, runHub, parseJson, git } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("vault commands", () => {
    it("connects a local git-backed Obsidian vault, plans by default, applies sync, and installs idempotent hooks", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-vault-"));
      const vaultRoot = join(tempDir, "vault");
      const homeDir = join(tempDir, "home");
      const env = {
        SERAI_STORE_PATH: join(tempDir, "events.jsonl"),
        SERAI_HUB_INVOCATION: "hub"
      };
      try {
        mkdirSync(join(vaultRoot, "Notes"), { recursive: true });
        mkdirSync(homeDir, { recursive: true });
        writeFileSync(
          join(vaultRoot, "Notes", "Alpha.md"),
          "---\naliases: [Alpha Alias]\ntags: [ops]\n---\n# Alpha\n\nalpha unique vault marker\n\n![[assets/chart.png]]\n",
          "utf8"
        );
        writeFileSync(join(vaultRoot, "Notes", "Beta.md"), "# Beta\n\nbeta unique vault marker\n", "utf8");
        writeFileSync(join(vaultRoot, "Board.canvas"), "{}", "utf8");
        git(["init"], vaultRoot);
        git(["config", "user.email", "test@example.test"], vaultRoot);
        git(["config", "user.name", "Serai Test"], vaultRoot);
        git(["add", "."], vaultRoot);
        git(["commit", "-m", "initial vault"], vaultRoot);

        const connected = await runHub(["vault", "connect", vaultRoot, "--json", "--homeDir", homeDir], env);
        expect(connected.code).toBe(0);
        const connectedPayload = parseJson(connected.stdout) as {
          source: { id: string; type: string; rootUri: string; metadata: { vaultSync: { repoUrlHash?: string; cacheDir?: string } } };
          skipped: boolean;
          receipt?: { toolName: string };
        };
        expect(connectedPayload.skipped).toBe(false);
        expect(connectedPayload.source).toMatchObject({
          type: "obsidian-vault",
          rootUri: `obsidian://${connectedPayload.source.id}`
        });
        expect(connectedPayload.source.metadata.vaultSync.repoUrlHash).toBeDefined();
        expect(JSON.stringify(connectedPayload.source.metadata)).not.toContain(vaultRoot);
        expect(connectedPayload.receipt?.toolName).toBe("hub_vault_connect");

        const dry = await runHub([
          "vault",
          "sync",
          "--json",
          "--contextSource",
          connectedPayload.source.id,
          "--vaultRoot",
          vaultRoot
        ], env);
        expect(dry.code).toBe(0);
        const dryPayload = parseJson(dry.stdout) as {
          applied: boolean;
          plan: { summary: { creates: number; updates: number; moves: number; archives: number } };
          walked: { skipped: Array<{ path: string; reason: string; detail?: string }> };
        };
        expect(dryPayload.applied).toBe(false);
        expect(dryPayload.plan.summary).toMatchObject({ creates: 2, updates: 0, moves: 0, archives: 0 });
        expect(dryPayload.walked.skipped).toEqual(expect.arrayContaining([
          expect.objectContaining({ path: "Board.canvas", reason: "canvas" }),
          // The embedded-attachment skip is keyed by the ATTACHMENT target, with the embedding note
          // carried in detail — not keyed by the (successfully imported) note's own path.
          expect.objectContaining({ path: "assets/chart.png", reason: "embedded-attachment", detail: "Notes/Alpha.md" })
        ]));
        // The synced note itself must never be reported as skipped.
        expect(dryPayload.walked.skipped.some((s) => s.path === "Notes/Alpha.md")).toBe(false);

        const applied = await runHub([
          "vault-sync",
          "--json",
          "--contextSource",
          connectedPayload.source.id,
          "--vaultRoot",
          vaultRoot,
          "--apply"
        ], env);
        expect(applied.code).toBe(0);
        const appliedPayload = parseJson(applied.stdout) as {
          applied: boolean;
          mutations: { created: number; updated: number; moved: number; archived: number; skipped: number; chunksReembedded: number; tokensEmbedded: number; deferred: number };
          receipt?: { toolName: string };
        };
        expect(appliedPayload.applied).toBe(true);
        expect(appliedPayload.mutations).toMatchObject({ created: 2, updated: 0, moved: 0, archived: 0, chunksReembedded: 0, tokensEmbedded: 0, deferred: 0 });
        expect(appliedPayload.receipt?.toolName).toBe("hub_vault_sync");

        const search = await runHub(["document-search", "--json", "--query", "alpha unique vault marker", "--limit", "5", "--verbose"], env);
        expect(search.code).toBe(0);
        const searchPayload = parseJson(search.stdout) as { items: Array<{ document: { path: string; contextSourceId?: string }; revision: { content: string } }> };
        const alphaHit = searchPayload.items.find((item) => item.document.path === "Notes/Alpha.md");
        expect(alphaHit?.document.contextSourceId).toBe(connectedPayload.source.id);
        expect(alphaHit?.revision.content).not.toContain("aliases:");

        writeFileSync(
          join(vaultRoot, "Notes", "Alpha.md"),
          "---\naliases: [Alpha Alias]\ntags: [ops]\n---\n# Alpha\n\nalpha updated vault marker\n",
          "utf8"
        );
        const betaContent = readFileSync(join(vaultRoot, "Notes", "Beta.md"), "utf8");
        rmSync(join(vaultRoot, "Notes", "Beta.md"));
        writeFileSync(join(vaultRoot, "Notes", "Gamma.md"), betaContent, "utf8");
        git(["add", "-A"], vaultRoot);
        git(["commit", "-m", "move and edit notes"], vaultRoot);

        const second = await runHub([
          "vault",
          "sync",
          "--json",
          "--contextSource",
          connectedPayload.source.id,
          "--vaultRoot",
          vaultRoot,
          "--apply"
        ], env);
        expect(second.code).toBe(0);
        const secondPayload = parseJson(second.stdout) as {
          mutations: { created: number; updated: number; moved: number; archived: number };
          plan: { summary: { creates: number; updates: number; moves: number; archives: number } };
        };
        expect(secondPayload.plan.summary).toMatchObject({ creates: 0, updates: 1, moves: 1, archives: 0 });
        expect(secondPayload.mutations).toMatchObject({ created: 0, updated: 1, moved: 1, archived: 0 });

        const status = await runHub(["vault", "status", "--json", "--contextSource", connectedPayload.source.id], env);
        expect(status.code).toBe(0);
        const statusPayload = parseJson(status.stdout) as { manifestCount: number; skippedCount: number; lastSyncedAt?: string };
        expect(statusPayload.manifestCount).toBe(2);
        expect(statusPayload.skippedCount).toBeGreaterThanOrEqual(1);
        expect(statusPayload.lastSyncedAt).toBeDefined();

        const hooks = await runHub([
          "vault",
          "sync",
          "--json",
          "--contextSource",
          connectedPayload.source.id,
          "--vaultRoot",
          vaultRoot,
          "--installHook"
        ], env);
        expect(hooks.code).toBe(0);
        const hooksPayload = parseJson(hooks.stdout) as { hooks: Array<{ hook: string; action: string; path: string }> };
        expect(hooksPayload.hooks.map((hook) => hook.hook).sort()).toEqual(["post-commit", "post-merge", "post-rewrite"]);
        const postCommit = readFileSync(join(vaultRoot, ".git", "hooks", "post-commit"), "utf8");
        expect(postCommit).toContain("<serai:vault-sync:start>");
        expect(postCommit).toContain(`vault sync --apply --contextSource ${connectedPayload.source.id}`);

        const hooksAgain = await runHub([
          "vault-sync",
          "--json",
          "--contextSource",
          connectedPayload.source.id,
          "--vaultRoot",
          vaultRoot,
          "--installHook"
        ], env);
        expect(hooksAgain.code).toBe(0);
        const hooksAgainPayload = parseJson(hooksAgain.stdout) as { hooks: Array<{ action: string }> };
        expect(hooksAgainPayload.hooks.every((hook) => hook.action === "unchanged")).toBe(true);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);
  });
describe("goal commands", () => {
    it("creates a governed goal profile with a version", async () => {
      const result = await runHub([
        "goal",
        "--json",
        "--name",
        "Marketing focus",
        "--description",
        "Center GTM context.",
        "--anchor",
        "campaign,positioning",
        "--sourceWeights",
        "docs=1.5,repo_code=0.7",
        "--toolBoosts",
        "smartlead.create_campaign=3"
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        profile: { name: string; anchors: string[]; sourceWeightOverrides: Record<string, number>; toolBoosts: Record<string, number> };
        receipt: { toolName: string };
        version: { resourceKind: string; operation: string };
      };
      expect(parsed.profile.name).toBe("Marketing focus");
      expect(parsed.profile.anchors).toEqual(["campaign", "positioning"]);
      expect(parsed.profile.sourceWeightOverrides.docs).toBe(1.5);
      expect(parsed.profile.toolBoosts["smartlead.create_campaign"]).toBe(3);
      expect(parsed.receipt.toolName).toBe("hub_create_goal");
      expect(parsed.version).toMatchObject({ resourceKind: "goal-profile", operation: "create" });
    });
  });
});
