import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  createDemoDataset,
  DEFAULT_TUNING,
  JsonlHubStore,
  loadMirrorSnapshot,
  resolvedTuningSnapshotIdentity,
  resolveWorkspaceTuning,
  type HubTuning
} from "@serai/core";
import { CANONICAL_HOOKS } from "../src/harness-canonical.js";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const launcher = resolve(cliRoot, "bin/dev-hook.mjs");
const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

function boundRepo(prefix: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, ".serai"));
  writeFileSync(
    join(root, ".serai", "config.json"),
    JSON.stringify({ workspace: scope.workspaceId, project: scope.projectId, schemaVersion: 1 })
  );
  return root;
}

async function seedStore(storePath: string, candidate: boolean): Promise<HubTuning> {
  const store = new JsonlHubStore(createDemoDataset(), storePath);
  if (candidate) {
    const proposal = await store.proposeWorkspaceTuningOverride({
      ...scope,
      surface: "codex",
      values: {
        "retrieval.lowBudgetMaxItems": 1,
        "frame.sessionStartInjectionMaxTokens": 500
      },
      reason: "installed process ownership fixture"
    });
    store.decideApproval({
      ...scope,
      approvalId: proposal.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      ownerOverride: true
    });
    await store.activateWorkspaceTuningOverride({
      ...scope,
      revisionId: proposal.override.id,
      approvalId: proposal.approval.id
    });
  }
  return resolveWorkspaceTuning(store, scope.workspaceId);
}

function childEnv(home: string, storePath: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    NO_COLOR: "1",
    NODE_NO_WARNINGS: "1",
    SERAI_AUTH_MODE: "local",
    SERAI_RUNTIME_MODE: "demo",
    SERAI_STORE_PATH: storePath,
    SERAI_BENCH_TRACE: "1",
    SERAI_SYNC_DAEMON: "0",
    SERAI_ENV_FILE: join(home, "missing.env"),
    SUPABASE_URL: "",
    NEXT_PUBLIC_SUPABASE_URL: "",
    SUPABASE_SERVICE_ROLE_KEY: ""
  };
  delete env.FORCE_COLOR;
  delete env.SERAI_CONTEXT_CACHE_PATH;
  delete env.SERAI_CACHE_DIR;
  delete env.SERAI_BYPASS;
  delete env.SERAI_SESSION_ID;
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CODEX_THREAD_ID;
  delete env.CODEX_SESSION_ID;
  return env;
}

describe("manifest-authoritative installed SessionStart tuning ownership", () => {
  it.each([
    { surface: "codex" as const, candidate: false },
    { surface: "codex" as const, candidate: true },
    { surface: "claude-code" as const, candidate: false },
    { surface: "claude-code" as const, candidate: true }
  ])("runs the real $surface launcher with candidate=$candidate", async ({ surface, candidate }) => {
    const repo = boundRepo("serai-installed-tuning-repo-");
    const home = realpathSync(mkdtempSync(join(tmpdir(), "serai-installed-tuning-home-")));
    const storePath = join(repo, ".serai", "runtime.jsonl");
    const sessionId = `sess_installed_${surface.replaceAll("-", "_")}_${candidate ? "candidate" : "default"}`;
    try {
      const expectedTuning = await seedStore(storePath, candidate);
      const expectedIdentity = resolvedTuningSnapshotIdentity(expectedTuning);
      const manifest = CANONICAL_HOOKS[surface]?.find((hook) => hook.event === "SessionStart");
      expect(manifest?.command).toBe(`session-start --surface ${surface} --harness`);
      const argv = manifest!.command.split(" ");

      const result = spawnSync(process.execPath, [launcher, ...argv], {
        cwd: repo,
        env: childEnv(home, storePath),
        input: JSON.stringify({
          session_id: sessionId,
          cwd: repo,
          source: "startup",
          task: `installed ownership ${surface} ${candidate}`
        }),
        encoding: "utf8",
        timeout: 90_000
      });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toMatchObject({
        hookSpecificOutput: { hookEventName: "SessionStart" }
      });

      const reopened = new JsonlHubStore(createDemoDataset(), storePath);
      const retrieval = [...reopened.snapshot().retrievalReceipts].reverse().find((receipt) =>
        receipt.task === `installed ownership ${surface} ${candidate}`
      );
      expect(retrieval?.metadata?.consumedTuning).toEqual(expectedIdentity);
      const traces = await reopened.listBenchTraces({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId
      });
      const retrievalTrace = traces.find((trace) =>
        trace.decisionKind === "retrieval.rank" &&
        trace.payload.kind === "retrieval.rank" &&
        trace.payload.retrievalReceiptId === retrieval?.id
      );
      expect(retrievalTrace, JSON.stringify(traces.map((trace) => ({
        kind: trace.decisionKind,
        sessionRef: trace.sessionRef,
        payload: trace.payload
      })))).toBeDefined();
      expect(retrievalTrace?.tuningVersion).toBe(expectedIdentity.tuningVersion);
      expect(retrievalTrace?.inputsRef.tuningContentHash).toBe(expectedIdentity.contentHash);
      expect(retrievalTrace?.payload.kind).toBe("retrieval.rank");
      if (retrievalTrace?.payload.kind === "retrieval.rank") {
        expect(retrievalTrace.payload.retrievalReceiptId).toBe(retrieval?.id);
      }

      const mirror = loadMirrorSnapshot(join(repo, ".serai", "cache"), {
        expectedScope: { workspaceId: scope.workspaceId, projectId: scope.projectId }
      });
      expect(mirror?.tuningVersion).toBe(expectedTuning.tuningVersion);
      expect(candidate ? mirror?.tuningVersion : DEFAULT_TUNING.tuningVersion)
        .toBe(expectedTuning.tuningVersion);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);
});
