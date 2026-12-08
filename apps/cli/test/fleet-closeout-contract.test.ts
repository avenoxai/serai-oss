import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SESSIONLESS_CLOSEOUT_BACKENDLESS_FALLBACK } from "@serai/core";
import {
  buildFleetLocalPlan,
  buildFleetManifest,
  buildFleetPlan,
  readFleetManifest,
  shellQuote,
  spawnFleetLanes,
  writeFleetManifest,
  type FleetManifest
} from "../src/fleet-supervisor.js";

// skr-p0-0905 SKR-2: a sessionless lane reports the plumbing condition by CODE. It is never handed
// --noSkillReason, which would record a "no reusable skill" verdict it had no session scope to form.
const SESSIONLESS_CLOSEOUT = "hub hook-stop --skillCloseoutUnavailable no_session_scope --json";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function laneInput(assignedActorId = "agent_codex") {
  return {
    instructions: "Exercise the fleet closeout contract.",
    assignedActorId,
    assignedSurface: "codex",
    laneRole: "executor",
    laneClaims: ["apps/cli/src/fleet-supervisor.ts"],
    metadata: { laneId: "lane-closeout" }
  };
}

function manifestFixture(input: {
  root: string;
  sessionId?: string;
  assignedActorId?: string;
  fleetDir?: string;
  baseCommit?: string;
  spawnTemplate?: string;
}): FleetManifest {
  const manifestPath = join(input.root, "manifest.json");
  const lanes = [laneInput(input.assignedActorId)];
  const plan = buildFleetPlan({
    lanes,
    profile: "workstation",
    resources: {
      cpuCount: 8,
      freeMemoryBytes: 16 * 1024 ** 3,
      existingCodexProcesses: 0
    },
    manifestPath,
    now: "2026-07-26T12:00:00.000Z"
  });
  const localPlan = buildFleetLocalPlan({
    lanes,
    manifestPath,
    fleetDir: input.fleetDir ?? join(input.root, ".worktrees"),
    baseCommit: input.baseCommit ?? "abc123",
    spawnTemplate: input.spawnTemplate,
    staggerMs: 0,
    model: "stub",
    // A real tier from CODEX_FLEET_REASONING_EFFORTS. The fixture's contract is closeout
    // bookkeeping, not tier validation, but resolveFleetLaneSpawnTarget now checks the resolved
    // tier, so an arbitrary placeholder would fail here for an unrelated reason.
    tier: "high"
  });
  return {
    ...buildFleetManifest({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: input.sessionId,
      plan,
      lanes,
      manifestPath,
      localPlan,
      repoRoot: input.root,
      now: "2026-07-26T12:00:00.000Z"
    }),
    operatorAttestation: {
      by: "fleet-test@example.invalid",
      reason: "reviewed test spawn template"
    }
  };
}

function runGit(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Serai Test",
      GIT_AUTHOR_EMAIL: "serai-test@example.invalid",
      GIT_COMMITTER_NAME: "Serai Test",
      GIT_COMMITTER_EMAIL: "serai-test@example.invalid"
    }
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${String(result.stderr)}`);
  }
  return String(result.stdout).trim();
}

function createGitFixture(root: string): { repoRoot: string; baseCommit: string } {
  const repoRoot = join(root, "repo");
  mkdirSync(repoRoot, { recursive: true });
  runGit(repoRoot, ["init", "-q"]);
  writeFileSync(join(repoRoot, ".gitignore"), ".worktrees/\n", "utf8");
  writeFileSync(join(repoRoot, "README.md"), "fleet closeout fixture\n", "utf8");
  runGit(repoRoot, ["add", ".gitignore", "README.md"]);
  runGit(repoRoot, ["commit", "-qm", "fixture"]);
  return { repoRoot, baseCommit: runGit(repoRoot, ["rev-parse", "HEAD"]) };
}

describe("buildFleetManifest closeout contract", () => {
  it.each([
    ["sessionful", "sess_fleet_contract", "sessionful"],
    ["sessionless", undefined, "sessionless"]
  ] as const)("records the %s fleet mode while keeping its lane sessionless", (_name, sessionId, expectedFleetMode) => {
    const root = mkdtempSync(join(tmpdir(), "serai-fleet-closeout-mode-"));
    try {
      const manifest = manifestFixture({ root, sessionId });
      const lane = manifest.lanes[0]!;
      expect(manifest.closeoutMode).toBe(expectedFleetMode);
      expect(manifest.sessionId).toBe(sessionId);
      expect(lane.closeoutMode).toBe("sessionless");
      expect(lane.env).not.toHaveProperty("SERAI_SESSION_ID");
      expect(lane.prompt).toContain(SESSIONLESS_CLOSEOUT);
      expect(lane.prompt).not.toContain("--session");
      expect(lane.prompt).not.toContain("--skillOutcomes");
      expect(lane.prompt).not.toContain("<sessionId>");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // 5e38e95d: the fleet lane prompt is rendered here, not by buildDelegationBrief, so the
  // backendless fallback must ride in THIS closeout section and in the command that launches it.
  it("hands every lane the backendless fallback right after its closeout command", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-fleet-closeout-fallback-"));
    try {
      const lane = manifestFixture({ root }).lanes[0]!;
      const section = lane.prompt.slice(lane.prompt.lastIndexOf("\n\n## Fleet closeout contract\n\n"));
      expect(section).toContain(`\`${SESSIONLESS_CLOSEOUT}\`. ${SESSIONLESS_CLOSEOUT_BACKENDLESS_FALLBACK}`);
      expect(section).not.toMatch(/integrator records/i);
      expect(section).not.toContain("--noSkillReason");
      // The launch command carries the same prompt, so the spawned process receives it.
      expect(lane.spawnCommand).toContain(shellQuote(lane.prompt));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    [
      "actor",
      (root: string) => ({
        root,
        sessionId: "sess_actor_mismatch",
        assignedActorId: "agent_other"
      }),
      (_root: string): string =>
        "fleet session actor mismatch for lane lane-closeout: assignedActorId agent_other does not match manifest actorId agent_codex."
    ],
    [
      "scope",
      (root: string) => ({
        root,
        sessionId: "sess_scope_mismatch",
        fleetDir: join(root, "..", "outside-scope")
      }),
      (root: string): string =>
        `fleet session scope mismatch for lane lane-closeout: worktree path ${join(root, "..", "outside-scope", "lane-closeout")} is outside manifest repo root ${root}.`
    ]
  ] as const)("rejects an exact %s mismatch instead of silently downgrading", (_name, buildInput, expectedMessage) => {
    const root = mkdtempSync(join(tmpdir(), "serai-fleet-closeout-reject-"));
    try {
      expect(() => manifestFixture(buildInput(root)))
        .toThrow(new RegExp(`^${escapeRegExp(expectedMessage(root))}$`));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("readFleetManifest closeout compatibility", () => {
  it("loads an older manifest without closeout fields as sessionless", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-fleet-closeout-legacy-"));
    try {
      const manifestPath = join(root, "manifest.json");
      const manifest = manifestFixture({ root, sessionId: "sess_legacy" });
      const legacy = structuredClone(manifest);
      delete (legacy as { closeoutMode?: unknown }).closeoutMode;
      for (const lane of legacy.lanes) {
        delete (lane as { closeoutMode?: unknown }).closeoutMode;
      }
      writeFileSync(manifestPath, JSON.stringify(legacy), "utf8");

      const loaded = readFleetManifest(manifestPath);
      expect(loaded.closeoutMode).toBe("sessionless");
      expect(loaded.lanes[0]?.closeoutMode).toBe("sessionless");
      expect(loaded.lanes[0]?.env).not.toHaveProperty("SERAI_SESSION_ID");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("upgrades a persisted sessionless closeout that predates the backendless fallback", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-fleet-closeout-prefallback-"));
    try {
      const manifestPath = join(root, "manifest.json");
      const legacy = structuredClone(manifestFixture({ root }));
      const lane = legacy.lanes[0]!;
      const currentPrompt = lane.prompt;
      const closeoutIndex = currentPrompt.lastIndexOf("\n\n## Fleet closeout contract\n\n");
      const legacyPrompt = [
        currentPrompt.slice(0, closeoutIndex),
        "",
        "## Fleet closeout contract",
        "",
        `This lane has no session scope, so skill outcomes are unavailable — a plumbing condition, not a "no reusable skill" verdict. Record it by code: \`${SESSIONLESS_CLOSEOUT}\`.`
      ].join("\n");
      lane.prompt = legacyPrompt;
      lane.spawnCommand = lane.spawnCommand.replace(shellQuote(currentPrompt), shellQuote(legacyPrompt));
      expect(lane.spawnCommand).not.toContain(SESSIONLESS_CLOSEOUT_BACKENDLESS_FALLBACK);
      writeFileSync(manifestPath, JSON.stringify(legacy), "utf8");

      const loadedLane = readFleetManifest(manifestPath).lanes[0]!;
      expect(loadedLane.prompt).toBe(currentPrompt);
      expect(loadedLane.prompt.split("## Fleet closeout contract")).toHaveLength(2);
      expect(loadedLane.spawnCommand).toContain(shellQuote(currentPrompt));
      expect(loadedLane.spawnCommand).toContain(SESSIONLESS_CLOSEOUT_BACKENDLESS_FALLBACK);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("upgrades an explicit pre-fix sessionful lane prompt, spawn command, and env", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-fleet-closeout-prefix-"));
    try {
      const manifestPath = join(root, "manifest.json");
      const legacy = structuredClone(manifestFixture({ root, sessionId: "sess_parent_legacy" }));
      const lane = legacy.lanes[0]!;
      const safePrompt = lane.prompt;
      const closeoutIndex = safePrompt.lastIndexOf("\n\n## Fleet closeout contract\n\n");
      const basePrompt = safePrompt.slice(0, closeoutIndex);
      const legacyPrompt = [
        basePrompt,
        "",
        "## Fleet closeout contract",
        "",
        "Run `hub hook-stop --session sess_parent_legacy --loadedSkill \"<slugs>\" --skillOutcomes '[{\"slug\":\"<slug>\",\"outcome\":\"helped|neutral|misled|stale\"}]' --json`."
      ].join("\n");
      legacy.closeoutMode = "sessionful";
      lane.closeoutMode = "sessionful";
      lane.env.SERAI_SESSION_ID = "sess_parent_legacy";
      lane.prompt = legacyPrompt;
      lane.spawnCommand = lane.spawnCommand.replace(shellQuote(safePrompt), shellQuote(legacyPrompt));
      writeFileSync(manifestPath, JSON.stringify(legacy), "utf8");

      const loaded = readFleetManifest(manifestPath);
      const loadedLane = loaded.lanes[0]!;
      expect(loaded.closeoutMode).toBe("sessionful");
      expect(loaded.sessionId).toBe("sess_parent_legacy");
      expect(loadedLane.closeoutMode).toBe("sessionless");
      expect(loadedLane.env).not.toHaveProperty("SERAI_SESSION_ID");
      expect(loadedLane.prompt).toContain(SESSIONLESS_CLOSEOUT);
      expect(loadedLane.prompt).not.toContain("sess_parent_legacy");
      expect(loadedLane.spawnCommand).toContain(SESSIONLESS_CLOSEOUT);
      expect(loadedLane.spawnCommand).not.toContain("sess_parent_legacy");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("spawnFleetLanes closeout continuity", () => {
  it("preserves the lane's recorded mode across persistence and a respawn round-trip", async () => {
    const root = mkdtempSync(join(tmpdir(), "serai-fleet-closeout-respawn-"));
    let spawnedPid: number | undefined;
    try {
      const { repoRoot, baseCommit } = createGitFixture(root);
      const fleetDir = join(repoRoot, ".worktrees");
      const manifestPath = join(repoRoot, "manifest.json");
      const manifest = manifestFixture({
        root: repoRoot,
        baseCommit,
        fleetDir,
        spawnTemplate:
          "node -e \"require('fs').writeFileSync(process.argv[1] + '/closeout-mode.txt', process.argv[2]); setTimeout(() => {}, 5000)\" {laneDir} {prompt}"
      });
      runGit(repoRoot, ["worktree", "add", "--detach", manifest.lanes[0]!.worktreePath, baseCommit]);
      writeFleetManifest(manifestPath, manifest);

      const loaded = readFleetManifest(manifestPath);
      expect(loaded.lanes[0]?.closeoutMode).toBe("sessionless");
      const spawned = spawnFleetLanes(loaded, {
        onlyLaneId: "lane-closeout",
        darwin: false,
        readinessMs: 500,
        now: "2026-07-26T12:00:01.000Z"
      });
      const lane = spawned.lanes[0]!;
      spawnedPid = lane.pid;
      expect(lane.status).toBe("spawned");
      expect(lane.closeoutMode).toBe("sessionless");
      expect(lane.env).not.toHaveProperty("SERAI_SESSION_ID");
      const markerPath = join(lane.worktreePath, "closeout-mode.txt");
      for (let index = 0; index < 20 && !existsSync(markerPath); index += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const delivered = readFileSync(markerPath, "utf8");
      expect(delivered).toContain(SESSIONLESS_CLOSEOUT);
      // 5e38e95d: the argv the lane process actually received carries the backendless fallback.
      expect(delivered).toContain(SESSIONLESS_CLOSEOUT_BACKENDLESS_FALLBACK);
    } finally {
      if (spawnedPid) {
        try {
          process.kill(-spawnedPid, "SIGTERM");
        } catch {
          // The stub may already have exited during cleanup.
        }
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
});
