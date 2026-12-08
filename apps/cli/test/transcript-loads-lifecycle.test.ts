import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDemoDataset, createRuntimeStore } from "@serai/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseHarnessHookPayload } from "../src/harness-hook.js";
import { resolveAuthenticatedScope, resolveHarnessHookOutput } from "../src/harness-hook-core.js";

/**
 * Lifecycle wiring for transcript-derived skill loads + run identity (skills adoption run,
 * 2026-07-11). The Stop hook derives loads from the transcript the payload already carries
 * (the native Skill tool does fire PostToolUse, but the transcript is what makes the loaded
 * set complete at a UserPromptSubmit/Stop boundary and covers a missed fire) — and the
 * lifecycle input must thread runId so closeout-minted outcome/attribution events stop
 * persisting with run_id NULL.
 */

// Force the in-memory demo backend (mirrors hook-core.test.ts): with service-role env
// present, createRuntimeStore() would ignore the seeded demo dataset and hit live Supabase.
const RUNTIME_BACKEND_ENV = [
  "SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SERAI_STORE_PATH"
] as const;
const savedRuntimeBackendEnv: Record<string, string | undefined> = {};
let home: string;
let workDir: string;
beforeAll(() => {
  for (const key of RUNTIME_BACKEND_ENV) {
    savedRuntimeBackendEnv[key] = process.env[key];
    delete process.env[key];
  }
  home = mkdtempSync(join(tmpdir(), "serai-transcript-lifecycle-home-"));
  // A temp repo with its OWN ws_demo binding: the repo-local config is the sole
  // project authority, so an unbound (or real-repo) cwd would either degrade the
  // hook or hijack the real workspace scope. Offsets land in the temp .serai/cache,
  // never the real repo's.
  workDir = mkdtempSync(join(tmpdir(), "serai-transcript-lifecycle-cwd-"));
  mkdirSync(join(workDir, ".git"), { recursive: true });
  mkdirSync(join(workDir, ".serai"), { recursive: true });
  writeFileSync(
    join(workDir, ".serai", "config.json"),
    `${JSON.stringify({ workspace: "ws_demo", project: "proj_serai", schemaVersion: 1 })}\n`,
    "utf8"
  );
});
afterAll(() => {
  for (const key of RUNTIME_BACKEND_ENV) {
    const value = savedRuntimeBackendEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
  rmSync(workDir, { recursive: true, force: true });
});

const skillUseLine = (id: string, skill: string): string =>
  JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Skill", input: { skill } }] } });

const baseFlags = () => ({
  surface: "claude-code",
  workspace: "ws_demo",
  project: "proj_serai",
  actor: "agent_codex",
  projectRoot: workDir,
  homeDir: home
});

async function fireStop(store: ReturnType<typeof createRuntimeStore>, payloadJson: Record<string, unknown>) {
  const flags = baseFlags();
  const scope = await resolveAuthenticatedScope(store, "hook-stop", flags, { bestEffort: true });
  return resolveHarnessHookOutput(store, {
    command: "hook-stop",
    surface: "claude-code",
    scope,
    payload: parseHarnessHookPayload(JSON.stringify(payloadJson)),
    flags
  });
}

describe("Stop lifecycle derives skill loads from the transcript and threads runId", () => {
  it("unions transcript Skill loads into the persisted event and carries runId", async () => {
    const store = createRuntimeStore(createDemoDataset());
    const transcript = join(workDir, "session-a.jsonl");
    writeFileSync(transcript, `${skillUseLine("toolu_t1", "serai-delegation")}\n`);
    const out = await fireStop(store, {
      session_id: "sess_transcript_a",
      run_id: "run_transcript_a",
      transcript_path: transcript,
      cwd: workDir
    });
    expect(out.exitCode).toBe(0);
    const event = store
      .snapshot()
      .hookEvents.find((item) => item.eventName === "Stop" && item.sessionId === "sess_transcript_a");
    expect(event).toBeDefined();
    expect(event?.metadata?.loadedSkillNames).toEqual(["serai-delegation"]);
    expect(event?.runId).toBe("run_transcript_a");
  });

  it("reports an explicit empty load-set for a readable transcript with no Skill calls", async () => {
    const store = createRuntimeStore(createDemoDataset());
    const transcript = join(workDir, "session-b.jsonl");
    writeFileSync(transcript, `${JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "hi" }] } })}\n`);
    const out = await fireStop(store, {
      session_id: "sess_transcript_b",
      transcript_path: transcript,
      cwd: workDir
    });
    expect(out.exitCode).toBe(0);
    const event = store
      .snapshot()
      .hookEvents.find((item) => item.eventName === "Stop" && item.sessionId === "sess_transcript_b");
    // Presence of the (empty) array is load-bearing: it licenses closeout ignore-scoring
    // (F-SKILL-HINT-EMPTY-LOADED-REPORT-DROPPED-001).
    expect(event?.metadata?.loadedSkillNames).toEqual([]);
  });

  it("leaves loadedSkillNames undefined when the transcript is absent (unobservable session)", async () => {
    const store = createRuntimeStore(createDemoDataset());
    const out = await fireStop(store, {
      session_id: "sess_transcript_c",
      transcript_path: join(workDir, "missing.jsonl"),
      cwd: workDir
    });
    expect(out.exitCode).toBe(0);
    const event = store
      .snapshot()
      .hookEvents.find((item) => item.eventName === "Stop" && item.sessionId === "sess_transcript_c");
    expect(event).toBeDefined();
    expect(event?.metadata?.loadedSkillNames).toBeUndefined();
  });

  it("unions an explicit harness report with transcript-derived loads", async () => {
    const store = createRuntimeStore(createDemoDataset());
    const transcript = join(workDir, "session-d.jsonl");
    writeFileSync(transcript, `${skillUseLine("toolu_t2", "serai-codex-fleet")}\n`);
    const out = await fireStop(store, {
      session_id: "sess_transcript_d",
      transcript_path: transcript,
      cwd: workDir,
      loaded_skill_names: ["serai-approvals"]
    });
    expect(out.exitCode).toBe(0);
    const event = store
      .snapshot()
      .hookEvents.find((item) => item.eventName === "Stop" && item.sessionId === "sess_transcript_d");
    expect(new Set(event?.metadata?.loadedSkillNames as string[])).toEqual(new Set(["serai-approvals", "serai-codex-fleet"]));
  });
});

/**
 * LOAD-REGRESSION-0925, driven through the real hook core (`resolveHarnessHookOutput`) on the demo
 * store. Live session 5e6770a2: `Edit` calls on a lane worktree's SKILL.md files (2026-09-24 15:43Z)
 * were captured as skill loads, the native-load ledger minted phantom load rows, and the session's
 * genuine `Skill`-tool load of the same skill (2026-09-25 03:12Z) was then `alreadyRecorded`.
 */
describe("native skill loads through the real hook path (LOAD-REGRESSION-0925)", () => {
  const FORGE = "serai-skill-forge";
  const skillToolResultLine = (id: string): string =>
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "Launching skill" }] } });

  async function fire(
    store: ReturnType<typeof createRuntimeStore>,
    command: "hook-prompt" | "hook-posttool" | "hook-stop",
    payloadJson: Record<string, unknown>
  ) {
    const flags = baseFlags();
    const scope = await resolveAuthenticatedScope(store, command, flags, { bestEffort: true });
    return resolveHarnessHookOutput(store, {
      command,
      surface: "claude-code",
      scope,
      payload: parseHarnessHookPayload(JSON.stringify({ cwd: workDir, ...payloadJson })),
      flags
    });
  }

  function forgeRows(store: ReturnType<typeof createRuntimeStore>, sessionId: string, eventKind: string) {
    const snapshot = store.snapshot();
    const forge = snapshot.skills.find((skill) => skill.name === FORGE);
    expect(forge).toBeDefined();
    return snapshot.skillAttributionEvents.filter((event) =>
      event.skillId === forge?.id && event.sessionId === sessionId && event.eventKind === eventKind
    );
  }

  function sessionEvent(store: ReturnType<typeof createRuntimeStore>, sessionId: string, eventName: string, nth = 0) {
    return store.snapshot().hookEvents.filter((event) => event.sessionId === sessionId && event.eventName === eventName)[nth];
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-24T15:43:30.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not mint a load for an Edit of a SKILL.md, and records the later Skill-tool load at its own boundary", async () => {
    const store = createRuntimeStore(createDemoDataset());
    const sessionId = "sess_edit_then_load";
    const transcript = join(workDir, "session-edit-then-load.jsonl");
    writeFileSync(transcript, `${JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "tidy the docs" }] } })}\n`);

    const edit = await fire(store, "hook-posttool", {
      session_id: sessionId,
      hook_event_name: "PostToolUse",
      tool_name: "Edit",
      tool_input: { file_path: join(workDir, ".agents", "skills", FORGE, "SKILL.md"), old_string: "a", new_string: "b" },
      tool_response: { filePath: join(workDir, ".agents", "skills", FORGE, "SKILL.md") }
    });
    expect(edit.exitCode).toBe(0);
    expect(sessionEvent(store, sessionId, "PostToolUse")?.metadata?.loadedSkillNames).toBeUndefined();

    vi.setSystemTime(new Date("2026-09-24T17:25:59.000Z"));
    const firstStop = await fire(store, "hook-stop", { session_id: sessionId, hook_event_name: "Stop", transcript_path: transcript });
    expect(firstStop.exitCode).toBe(0);
    expect(forgeRows(store, sessionId, "load")).toEqual([]);

    vi.setSystemTime(new Date("2026-09-25T03:16:17.000Z"));
    writeFileSync(transcript, [
      JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "tidy the docs" }] } }),
      skillUseLine("toolu_forge", FORGE),
      skillToolResultLine("toolu_forge"),
      ""
    ].join("\n"));
    const secondStop = await fire(store, "hook-stop", { session_id: sessionId, hook_event_name: "Stop", transcript_path: transcript });
    expect(secondStop.exitCode).toBe(0);

    const loads = forgeRows(store, sessionId, "load");
    expect(loads).toHaveLength(1);
    expect(loads[0]?.occurredAt).toBe(sessionEvent(store, sessionId, "Stop", 1)?.createdAt);
    expect(loads[0]?.metadata).toMatchObject({ nativeLoad: true, slug: FORGE, surface: "claude-code" });
  });

  it("records the load and the observed closeout evidence for a Skill-tool load followed by work", async () => {
    const store = createRuntimeStore(createDemoDataset());
    const sessionId = "sess_load_work_stop";
    const transcript = join(workDir, "session-load-work-stop.jsonl");
    writeFileSync(transcript, [skillUseLine("toolu_forge_2", FORGE), skillToolResultLine("toolu_forge_2"), ""].join("\n"));

    const prompt = await fire(store, "hook-prompt", {
      session_id: sessionId,
      hook_event_name: "UserPromptSubmit",
      prompt: "close the session out",
      transcript_path: transcript
    });
    expect(prompt.exitCode).toBe(0);
    expect(forgeRows(store, sessionId, "load")).toHaveLength(1);

    vi.setSystemTime(new Date("2026-09-24T15:44:00.000Z"));
    const work = await fire(store, "hook-posttool", {
      session_id: sessionId,
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_input: { command: "pnpm test" },
      tool_response: { stdout: "ok" }
    });
    expect(work.exitCode).toBe(0);

    vi.setSystemTime(new Date("2026-09-24T15:45:00.000Z"));
    const stop = await fire(store, "hook-stop", { session_id: sessionId, hook_event_name: "Stop", transcript_path: transcript });
    expect(stop.exitCode).toBe(0);

    // One load row for the session — the Stop's re-report is idempotent on (session, actor, skill).
    expect(forgeRows(store, sessionId, "load")).toHaveLength(1);
    for (const eventKind of ["application", "verified_outcome"]) {
      const rows = forgeRows(store, sessionId, eventKind);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.metadata).toMatchObject({ evidenceKind: "observed", actorId: "agent_codex" });
    }
  });

  // The same turn on the local warm mirror, where each hook fire is a fresh process and the Stop can
  // fire before the daemon drains or re-pulls, is pinned in closeout-overlay-lagging-mirror.test.ts.
});
