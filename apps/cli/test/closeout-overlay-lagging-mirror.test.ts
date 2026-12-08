import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDemoDataset,
  createEmptyDataset,
  createReceipt,
  drainOutbox,
  InMemoryHubStore,
  MirrorSnapshotStore,
  persistMirrorSnapshot,
  readOutboxRecords,
  type SkillAttributionEvent
} from "@serai/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseHarnessHookPayload } from "../src/harness-hook.js";
import { resolveAuthenticatedScope, resolveHarnessHookOutput } from "../src/harness-hook-core.js";

/**
 * LOAD-REGRESSION-0925 F2, driven through the real hook core on the local warm mirror.
 *
 * Live 2026-09-25, session 5efba965: the prompt reported a `Skill` load, a Bash call ran at
 * 02:03:42Z, and the Stop at 02:03:47Z recorded `workAfterLoadCount: 0` with `eligible: false`, so
 * the observed closeout evidence (DEC0924-C-NEW-2) was never written. Every installed hook fire is a
 * fresh process that boots from `snapshot.json`; the session's newest writes were still in the
 * outbox. Each fire below runs on a FRESH `MirrorSnapshotStore` over one cache dir, with no daemon
 * drain or snapshot re-pull between them, which is exactly that lag.
 */

const ENV_KEYS = ["SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SERAI_STORE_PATH", "SERAI_SYNC_DAEMON"] as const;
const savedEnv: Record<string, string | undefined> = {};
const MIRROR_SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" };
const FORGE = "serai-skill-forge";
let home: string;
let workDir: string;
let cacheDir: string;

beforeAll(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  // No real daemon may be spawned or registered from a test.
  process.env.SERAI_SYNC_DAEMON = "0";
  home = mkdtempSync(join(tmpdir(), "serai-lagging-mirror-home-"));
  workDir = mkdtempSync(join(tmpdir(), "serai-lagging-mirror-cwd-"));
  mkdirSync(join(workDir, ".git"), { recursive: true });
  mkdirSync(join(workDir, ".serai"), { recursive: true });
  writeFileSync(join(workDir, ".serai", "config.json"), `${JSON.stringify({ workspace: "ws_demo", project: "proj_serai", schemaVersion: 1 })}\n`);
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(home, { recursive: true, force: true });
  rmSync(workDir, { recursive: true, force: true });
});

beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "serai-lagging-mirror-cache-"));
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(cacheDir, { recursive: true, force: true });
});

/** A mirror whose daemon has cycled once: snapshot published, one drain, the refresh re-persisted. */
async function healthyMirror(): Promise<void> {
  vi.setSystemTime(new Date("2026-09-25T02:00:00.000Z"));
  persistMirrorSnapshot(cacheDir, createDemoDataset(), MIRROR_SCOPE);
  new MirrorSnapshotStore(createEmptyDataset(), cacheDir).appendReceipt(createReceipt({
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    sessionId: "sess_earlier_work",
    toolName: "Bash",
    riskLevel: "read",
    status: "executed",
    input: { command: "git status" }
  }));
  vi.setSystemTime(new Date("2026-09-25T02:00:05.000Z"));
  await drainOutbox(cacheDir, new InMemoryHubStore(createDemoDataset()));
  vi.setSystemTime(new Date("2026-09-25T02:00:10.000Z"));
  persistMirrorSnapshot(cacheDir, createDemoDataset(), MIRROR_SCOPE);
}

/** One installed-hook fire: a fresh process that boots from `snapshot.json`. */
async function fire(
  command: "hook-prompt" | "hook-posttool" | "hook-stop",
  at: string,
  payloadJson: Record<string, unknown>
): Promise<MirrorSnapshotStore> {
  vi.setSystemTime(new Date(at));
  const store = new MirrorSnapshotStore(createEmptyDataset(), cacheDir, { expectedScope: MIRROR_SCOPE, clone: false });
  const flags = { surface: "claude-code", workspace: "ws_demo", project: "proj_serai", actor: "agent_codex", projectRoot: workDir, homeDir: home };
  const scope = await resolveAuthenticatedScope(store as never, command, flags, { bestEffort: true });
  const out = await resolveHarnessHookOutput(store as never, {
    command,
    surface: "claude-code",
    scope,
    payload: parseHarnessHookPayload(JSON.stringify({ cwd: workDir, ...payloadJson })),
    flags
  });
  expect(out.exitCode).toBe(0);
  return store;
}

function writeSkillLoadTranscript(sessionId: string): string {
  const transcript = join(workDir, `${sessionId}.jsonl`);
  writeFileSync(transcript, [
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_forge", name: "Skill", input: { skill: FORGE } }] } }),
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_forge", content: "Launching skill" }] } }),
    ""
  ].join("\n"));
  return transcript;
}

/** The live 5efba965 turn: the load at the prompt, Bash five seconds before the Stop. */
async function loadThenBashThenStop(sessionId: string): Promise<MirrorSnapshotStore> {
  const transcript = writeSkillLoadTranscript(sessionId);
  await fire("hook-prompt", "2026-09-25T02:03:25.000Z", {
    session_id: sessionId,
    hook_event_name: "UserPromptSubmit",
    prompt: "ship it",
    transcript_path: transcript
  });
  await fire("hook-posttool", "2026-09-25T02:03:42.000Z", {
    session_id: sessionId,
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command: "pnpm test" },
    tool_response: { stdout: "ok" }
  });
  return fire("hook-stop", "2026-09-25T02:03:47.000Z", { session_id: sessionId, hook_event_name: "Stop", transcript_path: transcript });
}

function pendingAttribution(sessionId: string): SkillAttributionEvent[] {
  return readOutboxRecords(cacheDir)
    .filter((record) => record.method === "appendSkillAttributionEvent")
    .map((record) => record.args?.[0] as SkillAttributionEvent)
    .filter((event) => event.sessionId === sessionId);
}

function kinds(rows: readonly SkillAttributionEvent[]): string[] {
  return rows.map((row) => (row.metadata?.evidenceKind === "observed" ? `${row.eventKind}:observed` : row.eventKind)).sort();
}

function stopCloseoutFacts(store: MirrorSnapshotStore, sessionId: string) {
  const receipt = store.snapshot().receipts.find((item) =>
    item.sessionId === sessionId && item.metadata?.skillCloseout !== undefined
  );
  return receipt?.metadata?.skillCloseout as {
    eligible: boolean;
    observedEvidenceCoverage?: string;
    facts: Array<{ slug: string; source: string; workAfterLoadCount?: number }>;
  } | undefined;
}

describe("observed closeout evidence on a lagging warm mirror (LOAD-REGRESSION-0925 F2)", () => {
  it("sees the turn's own load and work, and writes the observed rows (live 5efba965)", async () => {
    await healthyMirror();
    const sessionId = "sess_94b4158f_shape";
    const stopStore = await loadThenBashThenStop(sessionId);

    const facts = stopCloseoutFacts(stopStore, sessionId);
    const forge = facts?.facts.find((fact) => fact.slug === FORGE);
    // One summary, so a failure prints the whole live shape at once (before the fix: eligible false,
    // `declared`, workAfterLoadCount 0, coverage absent, and rows [load, load] with no observed pair).
    expect({
      eligible: facts?.eligible,
      coverage: facts?.observedEvidenceCoverage,
      source: forge?.source,
      // Stringified so a failure prints the count itself (the live Stop recorded "0").
      workAfterLoadCount: String(forge?.workAfterLoadCount),
      // One load (minted at the prompt, deduped at the Stop) and the observed pair exactly once.
      rows: kinds(pendingAttribution(sessionId))
    }).toEqual({
      eligible: true,
      coverage: "complete",
      source: "observed",
      workAfterLoadCount: expect.stringMatching(/^[1-9]\d*$/),
      rows: ["application:observed", "load", "verified_outcome:observed"]
    });
  });

  it("does not write them again from the drain-to-repull gap", async () => {
    await healthyMirror();
    const sessionId = "sess_drain_gap";
    await loadThenBashThenStop(sessionId);

    // The daemon drains and compacts, but has not re-pulled the snapshot yet.
    vi.setSystemTime(new Date("2026-09-25T02:04:00.000Z"));
    const hub = new InMemoryHubStore(createDemoDataset());
    await drainOutbox(cacheDir, hub);
    expect(readOutboxRecords(cacheDir)).toHaveLength(0);

    const transcript = join(workDir, `${sessionId}.jsonl`);
    const secondStop = await fire("hook-stop", "2026-09-25T02:05:00.000Z", { session_id: sessionId, hook_event_name: "Stop", transcript_path: transcript });
    expect(stopCloseoutFacts(secondStop, sessionId)?.observedEvidenceCoverage).toBe("complete");

    const everywhere = [
      ...hub.snapshot().skillAttributionEvents.filter((row) => row.sessionId === sessionId),
      ...pendingAttribution(sessionId)
    ];
    expect(kinds(everywhere)).toEqual(["application:observed", "load", "verified_outcome:observed"]);
  });

  it("mints one load row across prompts that each boot before the daemon drains (review F3)", async () => {
    await healthyMirror();
    const sessionId = "sess_two_prompts";
    const transcript = writeSkillLoadTranscript(sessionId);
    for (const at of ["2026-09-25T02:03:25.000Z", "2026-09-25T02:04:10.000Z", "2026-09-25T02:05:30.000Z"]) {
      await fire("hook-prompt", at, { session_id: sessionId, hook_event_name: "UserPromptSubmit", prompt: "next", transcript_path: transcript });
    }
    expect(kinds(pendingAttribution(sessionId))).toEqual(["load"]);

    // Still one after the daemon drains between prompts and before it re-pulls.
    vi.setSystemTime(new Date("2026-09-25T02:06:00.000Z"));
    const hub = new InMemoryHubStore(createDemoDataset());
    await drainOutbox(cacheDir, hub);
    await fire("hook-prompt", "2026-09-25T02:06:30.000Z", { session_id: sessionId, hook_event_name: "UserPromptSubmit", prompt: "again", transcript_path: transcript });
    expect(kinds([
      ...hub.snapshot().skillAttributionEvents.filter((row) => row.sessionId === sessionId),
      ...pendingAttribution(sessionId)
    ])).toEqual(["load"]);
  });

  it("writes no observed rows when the drain sidecar cannot be read", async () => {
    await healthyMirror();
    writeFileSync(join(cacheDir, "closeout-session-rows.json"), "{not json");
    const sessionId = "sess_unreadable_sidecar";
    const stopStore = await loadThenBashThenStop(sessionId);

    expect(stopCloseoutFacts(stopStore, sessionId)?.observedEvidenceCoverage).toBe("incomplete");
    expect(kinds(pendingAttribution(sessionId))).toEqual(["load"]);
  });
});
