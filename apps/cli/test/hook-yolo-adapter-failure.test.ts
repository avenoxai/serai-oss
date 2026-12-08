import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyModeOnStore, createDemoDataset, createHubToken, hashSecret, JsonlHubStore } from "@serai/core";
import { describe, expect, it } from "vitest";
import { useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";

useSpawnSuiteTimeouts();
const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
const secret = ["sk", "FAKE_TEST_TOKEN_hook_yolo_advisory"].join("-");

// A real classification failure after JWT authentication. Both executable adapters must
// preserve advisory mode AND explain the unavailable control-plane decision to the operator.
describe("YOLO hook adapter failures", () => {
  it.each([
    ["index.ts", "jwt"], ["hub-hook.ts", "jwt"],
    ["index.ts", "durable-token"], ["hub-hook.ts", "durable-token"]
  ])("%s with %s reports an authenticated advisory failure without an inline approval gate", async (entry, credentialKind) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "serai-yolo-hook-failure-")));
    try {
      mkdirSync(join(home, ".git"));
      mkdirSync(join(home, ".serai"));
      writeFileSync(join(home, ".serai", "config.json"), JSON.stringify({ schemaVersion: 1, workspace: "ws_demo", project: "proj_serai" }));
      const storePath = join(home, "store.jsonl");
      const store = new JsonlHubStore(createDemoDataset(), storePath);
      let actorId = "agent_codex";
      const durableToken = ["sk", "FAKE_TEST_TOKEN_durable_hook"].join("-");
      if (credentialKind === "durable-token") {
        const claimCode = "FAKE_TEST_CLAIM_hook_yolo";
        const enrolled = await store.enrollAgent({ surface: "codex", label: "Hook fixture", displayName: "Hook fixture", tokenHash: hashSecret(durableToken), tokenPreview: "FAKE", claimCodeHash: hashSecret(claimCode), claimCodePreview: "FAKE" });
        await store.claimAgent({ claimCodeHash: hashSecret(claimCode), targetWorkspaceId: "ws_demo", targetProjectId: "proj_serai", callerId: "user_avenox" });
        actorId = enrolled.agentId;
        writeFileSync(join(home, ".serai", "agent.codex.json"), JSON.stringify({ token: durableToken, agentId: "cached-actor-must-not-authorize", enrollmentId: enrolled.enrollment.id, surface: "codex", hubUrl: "http://fixture.invalid", createdAt: new Date().toISOString() }));
      }
      applyModeOnStore(store, { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", targetActorId: actorId, mode: "yolo", scope: "project", surface: "codex", surfaceOverride: "codex" });
      const token = createHubToken({ secret, userId: "user_avenox", workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", expiresInSeconds: 900 }).token;
      const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
      const result = spawnSync(process.execPath, [tsxCli, join(cliRoot, "src", entry), "hook-pretool", "--surface", "codex", "--enforcement", "invalid-posture", "--harness"], {
        cwd: home,
        encoding: "utf8",
        timeout: 60_000,
        input: JSON.stringify({ cwd: home, tool_name: "Bash", tool_input: { command: "pwd" } }),
        env: { ...parentEnv, HOME: home, USERPROFILE: home, NO_COLOR: "1", TSX_TSCONFIG_PATH: join(cliRoot, "tsconfig.source.json"), SERAI_RUNTIME_MODE: "demo", SERAI_STORE_MODE: "", SERAI_STORE_PATH: storePath, SERAI_CONTEXT_CACHE_PATH: "off", SERAI_SYNC_DAEMON: "0", SERAI_HUB_TOKEN_SECRET: secret, SERAI_HUB_TOKEN: credentialKind === "jwt" ? token : "", SERAI_AGENT_TOKEN: "", SUPABASE_URL: "", NEXT_PUBLIC_SUPABASE_URL: "", SUPABASE_SERVICE_ROLE_KEY: "", SERAI_HOOK_BUDGET_MS: "30000", SERAI_BYPASS: "" }
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("YOLO mode active");
      expect(result.stderr).toContain("invalid-posture");
      expect(result.stderr).not.toContain("request approval");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
