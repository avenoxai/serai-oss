import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createDemoDataset, createReceipt, createRuntimeStore, evaluateHookEvent, JsonlHubStore } from "@serai/core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { parseHarnessHookPayload } from "../src/harness-hook.js";
import { resolveAuthenticatedScope, resolveHarnessHookOutput, WORKLOG_CLOSEOUT_NUDGE } from "../src/harness-hook-core.js";
import { useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

useSpawnSuiteTimeouts();

const RUNTIME_BACKEND_ENV = [
  "SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SERAI_STORE_PATH",
  "SERAI_RUNTIME_MODE"
] as const;
const savedRuntimeBackendEnv: Record<string, string | undefined> = {};
const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxLoader = pathToFileURL(resolve(cliRoot, "node_modules/tsx/dist/loader.mjs")).href;
let homeDir: string;
let repoDir: string;

beforeAll(() => {
  for (const key of RUNTIME_BACKEND_ENV) {
    savedRuntimeBackendEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.SERAI_RUNTIME_MODE = "demo";
  homeDir = mkdtempSync(join(tmpdir(), "serai-codex-session-end-"));
  repoDir = mkdtempSync(join(tmpdir(), "serai-codex-session-end-repo-"));
  mkdirSync(join(repoDir, ".git"));
  mkdirSync(join(repoDir, ".serai"));
  writeFileSync(
    join(repoDir, ".serai", "config.json"),
    JSON.stringify({ workspace: "ws_demo", project: "proj_serai", schemaVersion: 1 }),
    "utf8"
  );
});

afterAll(() => {
  for (const key of RUNTIME_BACKEND_ENV) {
    const value = savedRuntimeBackendEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(homeDir, { recursive: true, force: true });
  rmSync(repoDir, { recursive: true, force: true });
});

function runCliSessionEnd(
  storePath: string,
  sessionId: string | undefined,
  harness = false,
  surface: "codex" | "claude-code" | "hermes" = "codex"
) {
  return runCliCloseout("hook-session-end", storePath, sessionId, harness, surface);
}

function runCliCloseout(
  command: "hook-session-end" | "hook-stop" | "hook-posttool",
  storePath: string,
  sessionId: string | undefined,
  harness = false,
  surface: "codex" | "claude-code" | "hermes" = "codex",
  extraArgs: string[] = []
) {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return spawnSync(process.execPath, cliNodeArgs([
    command,
    ...extraArgs,
    "--surface",
    surface,
    "--workspace",
    "ws_demo",
    "--project",
    "proj_serai",
    "--actor",
    "agent_codex",
    ...(sessionId ? ["--session", sessionId] : []),
    "--projectRoot",
    repoDir,
    "--homeDir",
    homeDir,
    ...(harness ? ["--harness"] : ["--json"])
  ], ["--import", tsxLoader, cliEntry]), {
    cwd: repoDir,
    encoding: "utf8",
    input: harness ? JSON.stringify({ ...(sessionId ? { session_id: sessionId } : {}), cwd: repoDir }) : undefined,
    env: {
      ...parentEnv,
      HOME: homeDir,
      NO_COLOR: "1",
      SERAI_RUNTIME_MODE: "demo",
      SERAI_STORE_MODE: "",
      SERAI_STORE_PATH: storePath,
      SERAI_CONTEXT_CACHE_PATH: "off",
      SERAI_INVOKING_SURFACE: "",
      SERAI_RUNTIME_MEDIUM: "",
      SERAI_SURFACE_SOURCE: "",
      SERAI_SESSION_ID: "",
      CODEX_THREAD_ID: "",
      CODEX_SESSION_ID: "",
      CLAUDE_CODE_SESSION_ID: "",
      CLAUDECODE: "",
      CLAUDE_CODE_ENTRYPOINT: "",
      SUPABASE_URL: "",
      NEXT_PUBLIC_SUPABASE_URL: "",
      SUPABASE_SERVICE_ROLE_KEY: ""
    }
  });
}

function persistedSnapshot(storePath: string) {
  return new JsonlHubStore(createDemoDataset(), storePath).snapshot();
}

function flags(surface: "codex" | "claude-code" | "hermes") {
  return {
    surface,
    workspace: "ws_demo",
    project: "proj_serai",
    actor: "agent_codex",
    homeDir
  };
}

async function fire(
  store: ReturnType<typeof createRuntimeStore>,
  command: "hook-stop" | "hook-session-end",
  surface: "codex" | "claude-code" | "hermes",
  sessionId: string | undefined,
  turnId: string | null | undefined = "turn-1",
  payload: Record<string, unknown> = {}
) {
  // The fleet runner exports its own trusted session scope. Pin this fixture's session explicitly
  // so the regression does not inherit the outer lane's live attribution.
  const hookFlags = { ...flags(surface), ...(sessionId ? { session: sessionId } : {}), harness: true };
  const scope = await resolveAuthenticatedScope(store, command, hookFlags, { bestEffort: true });
  return resolveHarnessHookOutput(store, {
    command,
    surface,
    scope,
    payload: parseHarnessHookPayload(JSON.stringify({
      ...(sessionId ? { session_id: sessionId } : {}),
      ...(turnId ? { turn_id: turnId } : {}),
      ...payload
    })),
    flags: hookFlags
  });
}

// The trust assertion is process-env scoped; leaking it across tests would silently decide the
// Stop demotion for every later case in this file.
afterEach(() => {
  delete process.env.SERAI_CODEX_SESSION_END_TRUSTED;
});

function closeoutReadyStore(sessionId: string) {
  const dataset = createDemoDataset();
  const workspace = dataset.workspaces.find((item) => item.id === "ws_demo");
  if (!workspace) throw new Error("demo workspace ws_demo is missing");
  workspace.settings = {
    ...(workspace.settings ?? {}),
    skillForge: {
      ...((workspace.settings?.skillForge && typeof workspace.settings.skillForge === "object" && !Array.isArray(workspace.settings.skillForge))
        ? workspace.settings.skillForge as Record<string, unknown>
        : {}),
      reflection: { enabled: true, maxReflectionsPerSeatPerDay: 1 }
    }
  };
  const store = createRuntimeStore(dataset);
  for (const content of ["first repeated closeout workflow result", "second repeated closeout workflow result"]) {
    const evaluation = evaluateHookEvent(store.snapshot(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId,
      eventName: "PostToolUse",
      toolName: "hub.get_context",
      toolOutput: { content }
    });
    if (evaluation.receipt) store.appendReceipt(evaluation.receipt);
  }
  for (let index = 0; index < 5; index += 1) {
    store.appendReceipt(createReceipt({
      id: `receipt_${sessionId}_write_${index}`,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId,
      toolName: `write.tool.${index}`,
      riskLevel: "write",
      status: "executed",
      outputHash: `hash_${index}`,
      completedAt: "2026-08-29T00:00:00.000Z",
      input: { index }
    }));
  }
  return store;
}

const CLOSEOUT_SKILL_PAYLOAD = {
  loaded_skill_names: ["serai-agent-bootstrap"],
  skill_outcomes: [{ slug: "serai-agent-bootstrap", outcome: "helped", note: "SessionEnd closed the loop" }]
};

describe("Codex SessionEnd closeout", () => {
  it.each([
    ["missing session", "codex", undefined],
    ["wrong surface", "claude-code", "session-session-end-wrong-surface"]
  ] as const)("fails open without persistence for malformed harness delivery: %s", async (_label, surface, sessionId) => {
    const store = closeoutReadyStore(sessionId ?? "session-session-end-missing");

    const out = await fire(store, "hook-session-end", surface, sessionId);

    expect(out).toMatchObject({
      stdout: "",
      stderr: expect.stringContaining("ignored malformed Codex SessionEnd"),
      exitCode: 0
    });
    const snapshot = store.snapshot();
    expect(snapshot.hookEvents.filter((event) => event.metadata?.lifecycleKind === "session.closeout")).toHaveLength(0);
    expect(snapshot.workflowTasks.filter((task) => task.metadata?.kind === "skill-reflection")).toHaveLength(0);
  });

  it.each([
    ["missing session", "codex", undefined, /requires --session/],
    ["wrong surface", "claude-code", "session-session-end-cli-wrong-surface", /Codex-only/]
  ] as const)("rejects malformed explicit hook-session-end before closeout: %s", (_label, surface, sessionId, errorPattern) => {
    const storePath = join(homeDir, `malformed-${surface}-${sessionId ?? "missing"}.jsonl`);

    const result = runCliCloseout("hook-session-end", storePath, sessionId, false, surface);

    expect(result.status).not.toBe(0);
    expect(result.stdout).toMatch(errorPattern);
    const snapshot = persistedSnapshot(storePath);
    expect(snapshot.hookEvents.filter((event) => event.metadata?.lifecycleKind === "session.closeout")).toHaveLength(0);
  });

  it("runs non-harness hook-session-end exactly once and reports the replay", () => {
    const sessionId = "session-codex-json-genuine-end";
    const storePath = join(homeDir, `${sessionId}.jsonl`);

    const first = runCliSessionEnd(storePath, sessionId);
    const second = runCliSessionEnd(storePath, sessionId);

    expect(first.status, first.stderr).toBe(0);
    expect(second.status, second.stderr).toBe(0);
    expect(JSON.parse(second.stdout)).toMatchObject({
      replayed: true,
      eventId: expect.any(String),
      lifecycleKind: "session.closeout"
    });
    const snapshot = persistedSnapshot(storePath);
    expect(snapshot.hookEvents.filter(
      (event) => event.sessionId === sessionId && event.metadata?.lifecycleKind === "session.closeout"
    )).toHaveLength(1);
    expect(snapshot.receipts.filter(
      (receipt) => receipt.sessionId === sessionId && receipt.toolName === "hub_evaluate_skill_forge"
    )).toHaveLength(1);
  });

  // CD-28. `hub hook-stop --json` is the closeout the agent contract and every fleet lane brief tell
  // an agent to run, and on codex it does a COMPLETE genuine closeout. Keying the closeout id on the
  // verb name meant the documented agent closeout and Codex's own SessionEnd both ran in full for
  // one session — two Skill Forge receipts, two reflection lanes, duplicate outcome rows — and
  // nothing linked them, because the checkpoint idempotency key is itself derived from the event id.
  it("collapses a hook-stop closeout and a later SessionEnd into one closeout for the session", () => {
    const sessionId = "session-codex-stop-then-sessionend";
    const storePath = join(homeDir, `${sessionId}.jsonl`);

    const stop = runCliCloseout("hook-stop", storePath, sessionId);
    expect(stop.status, stop.stderr).toBe(0);
    const afterStop = persistedSnapshot(storePath);
    const stopCloseouts = afterStop.hookEvents.filter(
      (event) => event.sessionId === sessionId && event.metadata?.lifecycleKind === "session.closeout"
    );
    expect(stopCloseouts).toHaveLength(1);
    // The provisional closeout is NOT labelled genuine — that label is what lets the real SessionEnd
    // tell its own row from one a mid-thread hook-stop left behind.
    expect(stopCloseouts[0]?.metadata?.genuineSessionEnd).toBeUndefined();

    // The later SessionEnd finds the slot taken and does NOT run a second closeout. What is being
    // pinned is the absence of duplicate WORK — one Skill Forge receipt, one closeout event — not
    // merely a tidy event table.
    const sessionEnd = runCliSessionEnd(storePath, sessionId);
    expect(sessionEnd.status, sessionEnd.stderr).toBe(0);
    expect(JSON.parse(sessionEnd.stdout)).toMatchObject({ replayed: true, lifecycleKind: "session.closeout" });
    const afterEnd = persistedSnapshot(storePath);
    const closeouts = afterEnd.hookEvents.filter(
      (event) => event.sessionId === sessionId && event.metadata?.lifecycleKind === "session.closeout"
    );
    expect(closeouts).toHaveLength(1);
    expect(closeouts[0]?.id).toBe(stopCloseouts[0]?.id);
    expect(afterEnd.receipts.filter(
      (receipt) => receipt.sessionId === sessionId && receipt.toolName === "hub_evaluate_skill_forge"
    )).toHaveLength(1);
  });

  // TIDY-0923-GPF-W1-A5. The closeout id is derived from the session alone, so before the Stop gate
  // ANY codex --json hook event carrying that session id was persisted under it. A PostToolUse that
  // landed first took the slot, and the real `hub hook-stop` then hit the "first closeout wins"
  // short circuit: no closeout event, no Skill Forge receipt, for a session that never closed out.
  it("keeps a mid-session codex PostToolUse out of the closeout slot so hook-stop still closes out", () => {
    const sessionId = "session-codex-posttool-before-closeout";
    const storePath = join(homeDir, `${sessionId}.jsonl`);

    const posttool = runCliCloseout("hook-posttool", storePath, sessionId, false, "codex", ["--tool", "hub.get_context"]);
    expect(posttool.status, posttool.stderr).toBe(0);
    expect(JSON.parse(posttool.stdout).replayed).toBeUndefined();

    const stop = runCliCloseout("hook-stop", storePath, sessionId);
    expect(stop.status, stop.stderr).toBe(0);
    expect(JSON.parse(stop.stdout).replayed).toBeUndefined();

    const snapshot = persistedSnapshot(storePath);
    const closeouts = snapshot.hookEvents.filter(
      (event) => event.sessionId === sessionId && event.metadata?.lifecycleKind === "session.closeout"
    );
    expect(closeouts).toHaveLength(1);
    // Only a Stop may own the slot; the PostToolUse keeps its own event, not the closeout label.
    expect(closeouts[0]?.eventName).toBe("Stop");
    expect(snapshot.hookEvents.filter(
      (event) => event.sessionId === sessionId && event.eventName === "PostToolUse"
    )).toHaveLength(1);
    expect(snapshot.receipts.filter(
      (receipt) => receipt.sessionId === sessionId && receipt.toolName === "hub_evaluate_skill_forge"
    )).toHaveLength(1);
  });

  it("still records a codex PostToolUse that arrives after the session closed out", () => {
    const sessionId = "session-codex-posttool-after-closeout";
    const storePath = join(homeDir, `${sessionId}.jsonl`);

    const stop = runCliCloseout("hook-stop", storePath, sessionId);
    expect(stop.status, stop.stderr).toBe(0);

    // A later tool event is not a closeout, so the closeout replay guard must not swallow it.
    const posttool = runCliCloseout("hook-posttool", storePath, sessionId, false, "codex", ["--tool", "hub.get_context"]);
    expect(posttool.status, posttool.stderr).toBe(0);
    expect(JSON.parse(posttool.stdout).replayed).toBeUndefined();

    const snapshot = persistedSnapshot(storePath);
    expect(snapshot.hookEvents.filter(
      (event) => event.sessionId === sessionId && event.eventName === "PostToolUse"
    )).toHaveLength(1);
    expect(snapshot.hookEvents.filter(
      (event) => event.sessionId === sessionId && event.metadata?.lifecycleKind === "session.closeout"
    )).toHaveLength(1);
  });

  it("does not close out a second time for a repeated hook-stop in the same session", () => {
    const sessionId = "session-codex-stop-twice";
    const storePath = join(homeDir, `${sessionId}.jsonl`);

    const first = runCliCloseout("hook-stop", storePath, sessionId);
    const second = runCliCloseout("hook-stop", storePath, sessionId);

    expect(first.status, first.stderr).toBe(0);
    expect(second.status, second.stderr).toBe(0);
    expect(JSON.parse(second.stdout)).toMatchObject({ replayed: true, lifecycleKind: "session.closeout" });
    const snapshot = persistedSnapshot(storePath);
    expect(snapshot.receipts.filter(
      (receipt) => receipt.sessionId === sessionId && receipt.toolName === "hub_evaluate_skill_forge"
    )).toHaveLength(1);
  });

  it("records a later explicit verdict as a separate checkpoint and replays its retry", () => {
    const sessionId = "session-codex-changing-verdict";
    const storePath = join(homeDir, `${sessionId}.jsonl`);
    const firstReason = "The first review only compared fixture metadata and yielded no reusable procedure.";
    const laterReason = "The later review completed the release audit and yielded no reusable procedure.";
    const first = runCliCloseout("hook-stop", storePath, sessionId, false, "codex", ["--noSkillReason", firstReason]);
    const later = runCliCloseout("hook-stop", storePath, sessionId, false, "codex", ["--noSkillReason", laterReason]);
    const retry = runCliCloseout("hook-stop", storePath, sessionId, false, "codex", ["--noSkillReason", laterReason]);

    expect(first.status, first.stderr).toBe(0);
    expect(later.status, later.stderr).toBe(0);
    expect(retry.status, retry.stderr).toBe(0);
    expect(JSON.parse(later.stdout).replayed).toBeUndefined();
    const firstEventId = JSON.parse(first.stdout).event?.id as string;
    const laterEventId = JSON.parse(later.stdout).event?.id as string;
    expect(laterEventId).toEqual(expect.any(String));
    expect(laterEventId).not.toBe(firstEventId);
    // The retry of the later turn replays THAT turn's checkpoint, not the first closeout.
    expect(JSON.parse(retry.stdout)).toMatchObject({ replayed: true, eventId: laterEventId });
    const snapshot = persistedSnapshot(storePath);
    const receipts = snapshot.receipts.filter((receipt) =>
      receipt.sessionId === sessionId && receipt.toolName === "hub_evaluate_skill_forge"
    );
    expect(receipts.map((receipt) => receipt.metadata?.noSkillReason)).toEqual([firstReason, laterReason]);
    expect(new Set(receipts.map((receipt) => receipt.idempotencyKey)).size).toBe(2);
    const closeouts = snapshot.hookEvents.filter((event) =>
      event.sessionId === sessionId && event.metadata?.lifecycleKind === "session.closeout"
    );
    expect(closeouts.map((event) => event.id).sort()).toEqual([firstEventId, laterEventId].sort());
    // CD-32: each checkpoint cites its own persisted Forge receipt, never a dangling one.
    expect(closeouts.map((event) => event.receiptId).sort()).toEqual(receipts.map((receipt) => receipt.id).sort());
    const laterReceipt = receipts.find((receipt) => receipt.metadata?.noSkillReason === laterReason);
    expect(closeouts.find((event) => event.id === laterEventId)?.receiptId).toBe(laterReceipt?.id);
  });

  it("resumes a later turn's checkpoint whose first attempt died before recording its event", () => {
    const sessionId = "session-codex-partial-later-verdict";
    const storePath = join(homeDir, `${sessionId}.jsonl`);
    const firstReason = "The first turn only triaged fixture metadata and yielded no reusable procedure.";
    const laterReason = "The later turn finished the migration review and yielded no reusable procedure.";
    const first = runCliCloseout("hook-stop", storePath, sessionId, false, "codex", ["--noSkillReason", firstReason]);
    const later = runCliCloseout("hook-stop", storePath, sessionId, false, "codex", ["--noSkillReason", laterReason]);
    expect(first.status, first.stderr).toBe(0);
    expect(later.status, later.stderr).toBe(0);
    const laterEventId = JSON.parse(later.stdout).event?.id as string;
    const complete = persistedSnapshot(storePath);
    const laterReceipt = complete.receipts.find((receipt) =>
      receipt.sessionId === sessionId && receipt.metadata?.noSkillReason === laterReason);
    expect(laterReceipt).toBeDefined();
    const citing = (snapshot: ReturnType<typeof persistedSnapshot>) => ({
      forgeReceipts: snapshot.receipts.filter((receipt) =>
        receipt.sessionId === sessionId && receipt.toolName === "hub_evaluate_skill_forge").length,
      forgeActions: snapshot.forgeActionEvents.filter((event) => event.sessionId === sessionId).length,
      observations: snapshot.skillForgeObservations.filter((observation) =>
        observation.sourceReceiptIds.includes(laterReceipt!.id)).length
    });
    const once = citing(complete);

    // The later turn's process dies just before its completion marker: every row it wrote before
    // the event is on disk, the event and anything after it is not.
    const lines = readFileSync(storePath, "utf8").split("\n").filter(Boolean);
    const eventLine = lines.findIndex((line) => {
      const entry = JSON.parse(line) as { type?: string; record?: { id?: string } };
      return entry.type === "hook_event" && entry.record?.id === laterEventId;
    });
    expect(eventLine).toBeGreaterThan(0);
    writeFileSync(storePath, `${lines.slice(0, eventLine).join("\n")}\n`, "utf8");
    expect(persistedSnapshot(storePath).hookEvents.some((event) => event.id === laterEventId)).toBe(false);

    const resumed = runCliCloseout("hook-stop", storePath, sessionId, false, "codex", ["--noSkillReason", laterReason]);
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(JSON.parse(resumed.stdout).replayed).toBeUndefined();
    expect(JSON.parse(resumed.stdout).event?.id).toBe(laterEventId);
    const snapshot = persistedSnapshot(storePath);
    const checkpoints = snapshot.hookEvents.filter((event) => event.id === laterEventId);
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]?.receiptId).toBe(laterReceipt!.id);
    // Nothing the dead attempt already wrote is written again.
    expect(citing(snapshot)).toEqual(once);

    // Once complete, a further retry of that turn replays it under its own id.
    const replay = runCliCloseout("hook-stop", storePath, sessionId, false, "codex", ["--noSkillReason", laterReason]);
    expect(replay.status, replay.stderr).toBe(0);
    expect(JSON.parse(replay.stdout)).toMatchObject({ replayed: true, eventId: laterEventId });
  });

  it("gives a later closeout-unavailable verdict its own checkpoint too", () => {
    const sessionId = "session-codex-later-unavailable";
    const storePath = join(homeDir, `${sessionId}.jsonl`);
    const first = runCliCloseout("hook-stop", storePath, sessionId, false, "codex", [
      "--noSkillReason", "The first turn only read fixtures and yielded no reusable procedure."
    ]);
    const later = runCliCloseout("hook-stop", storePath, sessionId, false, "codex", ["--skillCloseoutUnavailable", "harness_unsupported"]);
    const retry = runCliCloseout("hook-stop", storePath, sessionId, false, "codex", ["--skillCloseoutUnavailable", "harness_unsupported"]);
    expect(first.status, first.stderr).toBe(0);
    expect(later.status, later.stderr).toBe(0);
    expect(retry.status, retry.stderr).toBe(0);
    const firstEventId = JSON.parse(first.stdout).event?.id as string;
    const laterEventId = JSON.parse(later.stdout).event?.id as string;
    expect(JSON.parse(later.stdout).replayed).toBeUndefined();
    expect(laterEventId).not.toBe(firstEventId);
    expect(JSON.parse(retry.stdout)).toMatchObject({ replayed: true, eventId: laterEventId });
  });

  it("uses the same closeout event id for non-harness and harness SessionEnd delivery", () => {
    const sessionId = "session-codex-json-harness-id-parity";
    const storePath = join(homeDir, `${sessionId}.jsonl`);

    const nonHarness = runCliSessionEnd(storePath, sessionId);
    expect(nonHarness.status, nonHarness.stderr).toBe(0);
    const afterNonHarness = persistedSnapshot(storePath);
    const nonHarnessEvent = afterNonHarness.hookEvents.find(
      (event) => event.sessionId === sessionId && event.metadata?.lifecycleKind === "session.closeout"
    );
    expect(nonHarnessEvent?.id).toEqual(expect.any(String));

    const harness = runCliSessionEnd(storePath, sessionId, true);
    expect(harness.status, harness.stderr).toBe(0);
    const afterHarness = persistedSnapshot(storePath);
    const closeoutEvents = afterHarness.hookEvents.filter(
      (event) => event.sessionId === sessionId && event.metadata?.lifecycleKind === "session.closeout"
    );
    expect(closeoutEvents).toHaveLength(1);
    expect(closeoutEvents[0]?.id).toBe(nonHarnessEvent?.id);
  });

  // Demoting Stop is only correct when Codex will actually deliver SessionEnd. Codex trusts hooks
  // per event, so a freshly wired SessionEnd is inert until the operator restarts Codex and runs
  // /hooks — and demoting anyway means the session gets NO closeout at all. These two tests pin
  // both halves of that contract; the env flag is the explicit trust assertion, not a test-only
  // shortcut (headless fleet lanes set it too, because they spawn with hook trust bypassed).
  it("records Codex Stop as one cheap turn boundary when SessionEnd is trusted", async () => {
    const sessionId = "session-codex-turn-boundary";
    const store = closeoutReadyStore(sessionId);
    process.env.SERAI_CODEX_SESSION_END_TRUSTED = "1";

    const out = await fire(store, "hook-stop", "codex", sessionId, "turn-1", CLOSEOUT_SKILL_PAYLOAD);
    const replay = await fire(store, "hook-stop", "codex", sessionId, "turn-1", CLOSEOUT_SKILL_PAYLOAD);

    expect(out).toEqual({ stdout: "", exitCode: 0 });
    expect(replay).toEqual({ stdout: "", exitCode: 0 });
    const snapshot = store.snapshot();
    expect(snapshot.receipts.filter(
      (receipt) => receipt.sessionId === sessionId && receipt.metadata?.lifecycleKind === "turn.boundary"
    ))
      .toHaveLength(1);
    expect(snapshot.receipts.filter((receipt) => receipt.sessionId === sessionId && receipt.toolName === "hub_evaluate_skill_forge"))
      .toHaveLength(0);
    expect(snapshot.skillOutcomeEvents.filter((event) => event.sessionId === sessionId)).toHaveLength(0);
    expect(snapshot.workflowTasks.filter((task) => task.metadata?.kind === "skill-reflection")).toHaveLength(0);
    expect(snapshot.hookEvents.filter((event) => event.sessionId === sessionId)).toEqual([
      expect.objectContaining({
        eventName: "Stop",
        reason: "Codex turn boundary recorded; the session remains open.",
        metadata: expect.objectContaining({ lifecycleKind: "turn.boundary", turnId: "turn-1" })
      })
    ]);
    expect(snapshot.hookEvents.some(
      (event) => event.sessionId === sessionId && event.metadata?.worklogCloseoutReminder === WORKLOG_CLOSEOUT_NUDGE
    )).toBe(false);
  });

  // The regression this guards: CD-7 moved the codex closeout onto a brand-new SessionEnd hook that
  // Codex leaves INERT until it is trusted, while demoting Stop to a turn boundary. On every
  // machine that has not run /hooks that trades one closeout per turn for zero closeouts per
  // session. Stop must keep closing out until SessionEnd can actually deliver.
  it("keeps the full Stop closeout while the Codex SessionEnd hook is untrusted", async () => {
    const sessionId = "session-codex-untrusted-sessionend";
    const store = closeoutReadyStore(sessionId);
    process.env.SERAI_CODEX_SESSION_END_TRUSTED = "0";

    const out = await fire(store, "hook-stop", "codex", sessionId, "turn-1", CLOSEOUT_SKILL_PAYLOAD);

    expect(out.exitCode).toBe(0);
    const snapshot = store.snapshot();
    // A real closeout ran: Skill Forge evaluated, not a bare turn-boundary receipt.
    expect(snapshot.receipts.filter(
      (receipt) => receipt.sessionId === sessionId && receipt.toolName === "hub_evaluate_skill_forge"
    ).length).toBeGreaterThanOrEqual(1);
    expect(snapshot.receipts.filter(
      (receipt) => receipt.sessionId === sessionId && receipt.metadata?.lifecycleKind === "turn.boundary"
    )).toHaveLength(0);
    expect(snapshot.hookEvents.some(
      (event) => event.sessionId === sessionId && event.metadata?.lifecycleKind === "turn.boundary"
    )).toBe(false);
    expect(snapshot.hookEvents).toContainEqual(expect.objectContaining({
      sessionId,
      eventName: "Stop",
      metadata: expect.objectContaining({
        lifecycleKind: "session.closeout",
        codexStopFallbackCloseout: true,
        turnId: "turn-1"
      })
    }));
  });

  it("collapses an untrusted Stop fallback and genuine SessionEnd for the same turn", async () => {
    const sessionId = "session-codex-fallback-then-genuine";
    const store = closeoutReadyStore(sessionId);
    process.env.SERAI_CODEX_SESSION_END_TRUSTED = "0";

    const fallback = await fire(store, "hook-stop", "codex", sessionId, "turn-final", CLOSEOUT_SKILL_PAYLOAD);
    const genuine = await fire(store, "hook-session-end", "codex", sessionId, "turn-final", CLOSEOUT_SKILL_PAYLOAD);

    expect(fallback.exitCode).toBe(0);
    expect(genuine).toEqual({ stdout: "", exitCode: 0 });
    const snapshot = store.snapshot();
    expect(snapshot.receipts.filter(
      (receipt) => receipt.sessionId === sessionId && receipt.toolName === "hub_evaluate_skill_forge"
    )).toHaveLength(1);
    expect(snapshot.workflowTasks.filter((task) => task.metadata?.kind === "skill-reflection")).toHaveLength(1);
    expect(snapshot.skillOutcomeEvents.filter((event) => event.sessionId === sessionId)).toHaveLength(1);
    expect(snapshot.hookEvents.filter(
      (event) => event.sessionId === sessionId && event.metadata?.lifecycleKind === "session.closeout"
    )).toEqual([
      expect.objectContaining({
        metadata: expect.objectContaining({ codexStopFallbackCloseout: true, turnId: "turn-final" })
      })
    ]);
  });

  it("collapses the latest untrusted Stop fallback when Codex omits turn_id", async () => {
    const sessionId = "session-codex-fallback-without-turn";
    const store = closeoutReadyStore(sessionId);
    process.env.SERAI_CODEX_SESSION_END_TRUSTED = "0";

    await fire(store, "hook-stop", "codex", sessionId, null, CLOSEOUT_SKILL_PAYLOAD);
    await fire(store, "hook-session-end", "codex", sessionId, null, CLOSEOUT_SKILL_PAYLOAD);

    const snapshot = store.snapshot();
    const sessionEvents = snapshot.hookEvents.filter((event) => event.sessionId === sessionId);
    expect(sessionEvents.length).toBeGreaterThan(0);
    for (const event of sessionEvents) expect(event.metadata).not.toHaveProperty("turnId");
    expect(snapshot.receipts.filter(
      (receipt) => receipt.sessionId === sessionId && receipt.toolName === "hub_evaluate_skill_forge"
    )).toHaveLength(1);
    expect(snapshot.hookEvents.filter(
      (event) => event.sessionId === sessionId && event.metadata?.codexStopFallbackCloseout === true
    )).toHaveLength(1);
  });

  it("does not collapse a no-turn SessionEnd after later tool activity", async () => {
    const sessionId = "session-codex-no-turn-later-activity";
    const store = closeoutReadyStore(sessionId);
    process.env.SERAI_CODEX_SESSION_END_TRUSTED = "0";
    await fire(store, "hook-stop", "codex", sessionId, null, CLOSEOUT_SKILL_PAYLOAD);
    const fallback = store.snapshot().hookEvents.find((event) => event.sessionId === sessionId)!;
    expect(fallback.metadata).not.toHaveProperty("turnId");
    const activity = evaluateHookEvent(store.snapshot(), {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
      sessionId, eventName: "PostToolUse", toolName: "hub.get_context"
    });
    activity.event.createdAt = new Date(Date.parse(fallback.createdAt) + 1000).toISOString();
    store.appendHookEvent(activity.event);
    await fire(store, "hook-session-end", "codex", sessionId, null, CLOSEOUT_SKILL_PAYLOAD);
    const closeouts = store.snapshot().hookEvents.filter((event) =>
      event.sessionId === sessionId && event.metadata?.lifecycleKind === "session.closeout"
    );
    expect(closeouts).toHaveLength(2);
    expect(closeouts.some((event) => event.metadata?.genuineSessionEnd === true)).toBe(true);
    for (const event of closeouts) expect(event.metadata).not.toHaveProperty("turnId");
  });

  it("keeps untrusted Stop fallbacks independently closeout-eligible across turns", async () => {
    const sessionId = "session-codex-fallback-two-turns";
    const store = closeoutReadyStore(sessionId);
    process.env.SERAI_CODEX_SESSION_END_TRUSTED = "0";

    await fire(store, "hook-stop", "codex", sessionId, "turn-1", CLOSEOUT_SKILL_PAYLOAD);
    await fire(store, "hook-stop", "codex", sessionId, "turn-2", CLOSEOUT_SKILL_PAYLOAD);

    const snapshot = store.snapshot();
    expect(snapshot.receipts.filter(
      (receipt) => receipt.sessionId === sessionId && receipt.toolName === "hub_evaluate_skill_forge"
    )).toHaveLength(2);
    expect(snapshot.hookEvents.filter(
      (event) => event.sessionId === sessionId && event.metadata?.codexStopFallbackCloseout === true
    ).map((event) => event.metadata?.turnId)).toEqual(["turn-1", "turn-2"]);
  });

  it("does not let an older Stop fallback suppress a later genuine closeout", async () => {
    const sessionId = "session-codex-fallback-before-later-work";
    const store = closeoutReadyStore(sessionId);
    process.env.SERAI_CODEX_SESSION_END_TRUSTED = "0";
    await fire(store, "hook-stop", "codex", sessionId, "turn-1", CLOSEOUT_SKILL_PAYLOAD);

    process.env.SERAI_CODEX_SESSION_END_TRUSTED = "1";
    await fire(store, "hook-stop", "codex", sessionId, "turn-2", CLOSEOUT_SKILL_PAYLOAD);
    await fire(store, "hook-session-end", "codex", sessionId, "turn-2", CLOSEOUT_SKILL_PAYLOAD);

    const snapshot = store.snapshot();
    expect(snapshot.receipts.filter(
      (receipt) => receipt.sessionId === sessionId && receipt.toolName === "hub_evaluate_skill_forge"
    )).toHaveLength(2);
    expect(snapshot.hookEvents.filter(
      (event) => event.sessionId === sessionId && event.metadata?.lifecycleKind === "session.closeout"
    )).toEqual(expect.arrayContaining([
      expect.objectContaining({ metadata: expect.objectContaining({ codexStopFallbackCloseout: true, turnId: "turn-1" }) }),
      expect.objectContaining({ metadata: expect.objectContaining({ genuineSessionEnd: true }) })
    ]));
  });

  it("runs Codex SessionEnd closeout once and makes a replay a no-op", async () => {
    const sessionId = "session-codex-genuine-end";
    const store = closeoutReadyStore(sessionId);

    const first = await fire(store, "hook-session-end", "codex", sessionId, "turn-1", CLOSEOUT_SKILL_PAYLOAD);
    const afterFirst = store.snapshot();
    const firstCloseoutReceipts = afterFirst.receipts.filter(
      (receipt) => receipt.sessionId === sessionId && receipt.toolName === "hub_evaluate_skill_forge"
    );
    const firstCloseoutEvents = afterFirst.hookEvents.filter(
      (event) => event.sessionId === sessionId && event.metadata?.lifecycleKind === "session.closeout"
    );

    expect(first.exitCode).toBe(0);
    expect(
      firstCloseoutReceipts,
      JSON.stringify(afterFirst.receipts.map((receipt) => ({ toolName: receipt.toolName, sessionId: receipt.sessionId })))
    ).toHaveLength(1);
    expect(firstCloseoutReceipts[0]?.idempotencyKey).toMatch(/^skill-forge-closeout:/);
    expect(firstCloseoutEvents).toHaveLength(1);
    expect(firstCloseoutEvents[0]?.metadata).toMatchObject({
      genuineSessionEnd: true,
      worklogCloseoutReminder: WORKLOG_CLOSEOUT_NUDGE,
      skillReflection: { status: "delegated", enabled: true }
    });
    expect(afterFirst.workflowTasks.filter((task) => task.metadata?.kind === "skill-reflection")).toHaveLength(1);
    expect(afterFirst.skillOutcomeEvents.filter((event) => event.sessionId === sessionId)).toEqual([
      expect.objectContaining({
        outcome: "helped",
        inferred: false,
        note: "SessionEnd closed the loop"
      })
    ]);

    const second = await fire(store, "hook-session-end", "codex", sessionId, "turn-1", CLOSEOUT_SKILL_PAYLOAD);
    const afterSecond = store.snapshot();
    expect(second).toEqual({ stdout: "", exitCode: 0 });
    expect(afterSecond.receipts.filter(
      (receipt) => receipt.sessionId === sessionId && receipt.toolName === "hub_evaluate_skill_forge"
    )).toHaveLength(1);
    expect(afterSecond.hookEvents.filter(
      (event) => event.sessionId === sessionId && event.metadata?.lifecycleKind === "session.closeout"
    )).toHaveLength(1);
    expect(afterSecond.workflowTasks.filter((task) => task.metadata?.kind === "skill-reflection")).toHaveLength(1);
    expect(afterSecond.skillOutcomeEvents.filter((event) => event.sessionId === sessionId)).toHaveLength(1);
    expect(afterSecond.hookEvents.filter(
      (event) => event.sessionId === sessionId && event.metadata?.worklogCloseoutReminder === WORKLOG_CLOSEOUT_NUDGE
    )).toHaveLength(1);
  });

  it("keeps an explicit non-harness Codex hook-stop as a genuine closeout", async () => {
    const store = createRuntimeStore(createDemoDataset());
    const hookFlags = {
      ...flags("codex"),
      noSkillReason: "Skill outcomes are unavailable because this lane has no session scope."
    };
    const scope = await resolveAuthenticatedScope(store, "hook-stop", hookFlags, { bestEffort: true });

    const out = await resolveHarnessHookOutput(store, {
      command: "hook-stop",
      surface: "codex",
      scope,
      payload: parseHarnessHookPayload("{}"),
      flags: hookFlags
    });

    expect(out.exitCode).toBe(0);
    const snapshot = store.snapshot();
    expect(snapshot.receipts.filter((receipt) => receipt.metadata?.lifecycleKind === "turn.boundary")).toHaveLength(0);
    expect(snapshot.receipts.filter((receipt) => receipt.toolName === "hub_evaluate_skill_forge")).toHaveLength(1);
  });

  it.each(["claude-code", "hermes"] as const)("keeps %s Stop on the existing closeout path", async (surface) => {
    const store = createRuntimeStore(createDemoDataset());
    const sessionId = `session-${surface}-stop`;

    const out = await fire(store, "hook-stop", surface, sessionId);

    expect(out.exitCode).toBe(0);
    const snapshot = store.snapshot();
    expect(snapshot.receipts.filter(
      (receipt) => receipt.sessionId === sessionId && receipt.metadata?.lifecycleKind === "turn.boundary"
    ))
      .toHaveLength(0);
    expect(
      snapshot.receipts.filter((receipt) => receipt.sessionId === sessionId && receipt.toolName === "hub_evaluate_skill_forge"),
      JSON.stringify(snapshot.receipts.map((receipt) => ({ toolName: receipt.toolName, sessionId: receipt.sessionId })))
    ).toHaveLength(1);
  });
});
