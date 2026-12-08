import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  InMemoryHubStore,
  createDemoDataset,
  loadMirrorSnapshot,
  persistMirrorSnapshot,
  resolveActiveMode,
  resolveHarnessProfiles
} from "@serai/core";
import { afterEach, describe, expect, it } from "vitest";
import { resolveSeraiCacheDir } from "../src/agent-config.js";
import { handleHarnessProfileModeCommand } from "../src/handlers/harness-profile-mode.js";
import { handleModeCommand } from "../src/handlers/mode.js";
import { invalidateSessionStartMirrorForHarnessProfileChange, shouldUseWarmMirrorForSessionStart } from "../src/runtime-store.js";

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" } as const;
// CLI arguments as the classifier now receives them (process.argv after node and the script).
const SESSION_START_ARGV = ["session-start", "--surface", "codex", "--json"] as const;
const roots: string[] = [];

function boundRepo(): { root: string; mirrorDir: string } {
  const root = mkdtempSync(join(tmpdir(), "serai-rules-mirror-"));
  roots.push(root);
  mkdirSync(join(root, ".git"), { recursive: true });
  mkdirSync(join(root, ".serai"), { recursive: true });
  writeFileSync(
    join(root, ".serai", "config.json"),
    `${JSON.stringify({ workspace: SCOPE.workspaceId, project: SCOPE.projectId, schemaVersion: 1 })}\n`
  );
  const mirrorDir = resolveSeraiCacheDir(root);
  if (!mirrorDir) throw new Error("expected bound mirror directory");
  return { root, mirrorDir };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("rules write -> session-start snapshot freshness", () => {
  it("invalidates the pre-write mirror after mode:set so the next boot sees the durable mode", async () => {
    const { root, mirrorDir } = boundRepo();
    const live = new InMemoryHubStore(createDemoDataset());
    persistMirrorSnapshot(mirrorDir, live.snapshot(), SCOPE);
    expect(shouldUseWarmMirrorForSessionStart(SESSION_START_ARGV, root)).toBe(true);

    await handleModeCommand({
      command: "mode:set",
      flags: { name: "safe", surface: "codex", projectRoot: root },
      runtimeStore: live,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: "agent_codex",
      invokeGovernedCliTool: async (_toolName, toolInput) => {
        live.applyMode({
          workspaceId: SCOPE.workspaceId,
          projectId: SCOPE.projectId,
          actorId: "agent_codex",
          surface: "codex",
          mode: String(toolInput.mode),
          scope: "project"
        });
        return { decision: "executed" };
      }
    });

    expect(loadMirrorSnapshot(mirrorDir)).toBeUndefined();
    expect(shouldUseWarmMirrorForSessionStart(SESSION_START_ARGV, root)).toBe(false);
    persistMirrorSnapshot(mirrorDir, live.snapshot(), SCOPE);
    expect(resolveActiveMode(loadMirrorSnapshot(mirrorDir)!.dataset, {
      ...SCOPE,
      surface: "codex",
      scope: "project"
    }).mode).toBe("safe");
  });

  it.each([
    ["skills-mode", ["skills-mode", "hub-owned"]],
    ["testing-stage", ["testing-stage", "on"]]
  ] as const)("invalidates the pre-write mirror after %s", (command, argv) => {
    const { root, mirrorDir } = boundRepo();
    const live = new InMemoryHubStore(createDemoDataset());
    persistMirrorSnapshot(mirrorDir, live.snapshot(), SCOPE);

    handleHarnessProfileModeCommand({
      command,
      argv,
      projectRoot: root,
      runtimeStore: live,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: "agent_codex",
      invalidateSessionStartMirror: invalidateSessionStartMirrorForHarnessProfileChange
    });

    expect(loadMirrorSnapshot(mirrorDir)).toBeUndefined();
    persistMirrorSnapshot(mirrorDir, live.snapshot(), SCOPE);
    const refreshed = resolveHarnessProfiles(loadMirrorSnapshot(mirrorDir)!.dataset, SCOPE)[0];
    if (command === "skills-mode") expect(refreshed?.rules.skillsMode).toBe("hub-owned");
    else expect(refreshed?.rules.testingStage?.enabled).toBe(true);
  });
});
