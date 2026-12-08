import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEmptyDataset,
  createReceipt,
  MirrorSnapshotStore,
  readSyncScopeRegistry,
  upsertSyncScope,
  type SyncScope
} from "@serai/core";
import { agentConfigDir, daemonPidfilePath, syncScopeRegistryPath } from "../src/agent-config.js";
import { assessSyncHealth, handleSyncStatusCommand } from "../src/handlers/sync.js";
import { linkDirectory } from "./helpers/fixture-links.js";
import {
  describeUnsupervisedOutbox,
  shouldEnsureSessionSyncDaemon,
  syncDaemonSupervisionRefusal,
  takeUnsupervisedOutboxNote,
  UNSUPERVISED_OUTBOX_NOTE_INTERVAL_MS,
  UNSUPERVISED_OUTBOX_REMEDY,
  UNSUPERVISED_OUTBOX_NOTE_STAMP_FILE
} from "../src/sync-daemon-ensure.js";

// SYNCDAEMON-0924-IDLE. Every long-lived agent session on the operator's machine carried
// SERAI_SYNC_DAEMON=0, picked up from a temporary settings.json entry the day before. Their hooks
// and session-starts therefore never registered the scope or restarted the daemon, while their
// mirror-mode writes kept queueing: 1,454 records stranded for 4.7 h with no signal anywhere.
// The opt-out stays (bench and test harnesses need it), but it must no longer be silent.

let root: string;
let home: string;
let scope: SyncScope;
const OPT_OUT = { SERAI_SYNC_DAEMON: "0" } as NodeJS.ProcessEnv;
const NOW = new Date("2026-09-24T14:05:00.000Z");

function queueReceipts(count: number): void {
  const store = new MirrorSnapshotStore(createEmptyDataset(), scope.cacheDir);
  for (let index = 0; index < count; index += 1) {
    store.appendReceipt(createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "opted-out-session",
      toolName: `hub.queued.${index}`,
      riskLevel: "read",
      status: "planned",
      input: { index }
    }));
  }
}

function writeLivePidfile(at: Date): void {
  mkdirSync(agentConfigDir(home), { recursive: true });
  writeFileSync(daemonPidfilePath(home), JSON.stringify({ pid: process.pid, startedAt: at.toISOString(), heartbeatAt: at.toISOString() }));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-unsupervised-"));
  home = join(root, "home");
  mkdirSync(home, { recursive: true });
  scope = {
    cacheDir: join(root, "repo", ".serai", "cache"),
    workspaceId: "5e1a0001-0000-4000-8000-000000000001",
    projectId: "5e1a0002-0000-4000-8000-000000000002"
  };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("syncDaemonSupervisionRefusal", () => {
  it.each([
    ["an ordinary process", {}, "home", undefined],
    ["SERAI_SYNC_DAEMON=0", { SERAI_SYNC_DAEMON: "0" }, "home", "env-opt-out"],
    ["SERAI_SYNC_DAEMON=0 with padding", { SERAI_SYNC_DAEMON: " 0 " }, "home", "env-opt-out"],
    ["SERAI_STORE_PATH", { SERAI_STORE_PATH: "/tmp/store.jsonl" }, "home", "store-path"],
    ["a bench HOME", {}, "serai-bench-home-abc", "bench-home"],
    ["SERAI_SYNC_DAEMON=1 over a store path", { SERAI_SYNC_DAEMON: "1", SERAI_STORE_PATH: "/tmp/store.jsonl" }, "home", undefined],
    ["SERAI_SYNC_DAEMON=1 over a bench HOME", { SERAI_SYNC_DAEMON: "1" }, "serai-bench-home-abc", undefined],
    ["SERAI_SYNC_DAEMON=0 under a bench HOME", { SERAI_SYNC_DAEMON: "0" }, "serai-bench-home-abc", "env-opt-out"]
  ] as const)("names the refusal for %s", (_label, env, homeName, expected) => {
    const input = { env: env as NodeJS.ProcessEnv, homeDir: join("/Users/x", homeName) };
    expect(syncDaemonSupervisionRefusal(input)).toBe(expected);
    // The boolean the hook and session-start gate on is exactly "no refusal".
    expect(shouldEnsureSessionSyncDaemon(input)).toBe(expected === undefined);
  });
});

describe("describeUnsupervisedOutbox", () => {
  it("names the stranded backlog when the process opted out and no daemon is running", () => {
    queueReceipts(3);

    const note = describeUnsupervisedOutbox({ scope, homeDir: home, env: OPT_OUT, now: NOW });

    expect(note).toBe(
      `Serai sync: 3 queued write(s) in ${scope.cacheDir} are not reaching the hub because no sync daemon is running, ` +
        "and SERAI_SYNC_DAEMON=0 in this process stops it from starting or registering one. " +
        `To register this repo and start the daemon in the background, run \`${UNSUPERVISED_OUTBOX_REMEDY}\` once here; ` +
        "for a lasting fix, ask the operator to restart this session without SERAI_SYNC_DAEMON."
    );
  });

  // Review F2: `hub sync-daemon` serves only registered scopes (an empty registry idles out without
  // touching the outbox) and runs in the foreground, so it must never be the advice. The remedy has
  // to register the scope and start a detached daemon; the ensure-command suite pins that it does.
  it("names a one-shot remedy that overrides the opt-out, never the foreground daemon", () => {
    expect(UNSUPERVISED_OUTBOX_REMEDY).toBe("SERAI_SYNC_DAEMON=1 hub sync-daemon --ensure --json");
    expect(syncDaemonSupervisionRefusal({ env: { SERAI_SYNC_DAEMON: "1" } as NodeJS.ProcessEnv, homeDir: home })).toBeUndefined();
    queueReceipts(1);
    const note = describeUnsupervisedOutbox({ scope, homeDir: home, env: OPT_OUT, now: NOW })!;
    // Every mention of the daemon verb in the note is the ensure form, never the bare foreground one.
    expect(note).not.toMatch(/hub sync-daemon(?! --ensure\b)/);
    expect(note).toContain(UNSUPERVISED_OUTBOX_REMEDY);
  });

  it("names a live daemon that does not have the scope registered", () => {
    queueReceipts(1);
    writeLivePidfile(NOW);

    expect(describeUnsupervisedOutbox({ scope, homeDir: home, env: OPT_OUT, now: NOW }))
      .toMatch(/^Serai sync: 1 queued write\(s\) in .* because the running sync daemon does not have this repo registered, /);
  });

  it("stays quiet while a live daemon has this exact scope registered, however old the registration", () => {
    queueReceipts(2);
    writeLivePidfile(NOW);
    upsertSyncScope(syncScopeRegistryPath(home), scope, new Date(NOW.getTime() - 5 * 3_600_000));

    expect(describeUnsupervisedOutbox({ scope, homeDir: home, env: OPT_OUT, now: NOW })).toBeUndefined();
  });

  // 2026-09-24 14:44Z: after the manual restart the daemon's cycle hung while its heartbeat stayed
  // fresh. Supervising hooks replace a push-wedged daemon; an opted-out process never will.
  it("names a live, registered daemon that has pushed nothing for over 30 minutes", () => {
    queueReceipts(2);
    const startedAt = new Date(NOW.getTime() - 2 * 3_600_000);
    mkdirSync(agentConfigDir(home), { recursive: true });
    writeFileSync(daemonPidfilePath(home), JSON.stringify({
      pid: process.pid,
      startedAt: startedAt.toISOString(),
      heartbeatAt: NOW.toISOString(),
      lastSuccessfulPushAt: new Date(NOW.getTime() - 31 * 60_000).toISOString()
    }));
    upsertSyncScope(syncScopeRegistryPath(home), scope, NOW);

    expect(describeUnsupervisedOutbox({ scope, homeDir: home, env: OPT_OUT, now: NOW }))
      .toMatch(/because the running sync daemon has pushed nothing for over 30 minutes \(wedged\), and SERAI_SYNC_DAEMON=0/);

    writeFileSync(daemonPidfilePath(home), JSON.stringify({
      pid: process.pid,
      startedAt: startedAt.toISOString(),
      heartbeatAt: NOW.toISOString(),
      lastSuccessfulPushAt: new Date(NOW.getTime() - 29 * 60_000).toISOString()
    }));
    expect(describeUnsupervisedOutbox({ scope, homeDir: home, env: OPT_OUT, now: NOW })).toBeUndefined();
  });

  it("treats a registration for another workspace on the same cache dir as unregistered", () => {
    queueReceipts(1);
    writeLivePidfile(NOW);
    upsertSyncScope(syncScopeRegistryPath(home), { ...scope, workspaceId: "11111111-0000-4000-8000-000000000000" }, NOW);

    expect(describeUnsupervisedOutbox({ scope, homeDir: home, env: OPT_OUT, now: NOW })).toMatch(/does not have this repo registered/);
  });

  it.each([
    ["supervision is on", {} as NodeJS.ProcessEnv, "home"],
    ["the refusal is a store path, not the env opt-out", { SERAI_STORE_PATH: "/tmp/store.jsonl" } as NodeJS.ProcessEnv, "home"],
    ["the opted-out process runs under a bench HOME", OPT_OUT, "serai-bench-home-note"]
  ])("says nothing when %s", (_label, env, homeName) => {
    queueReceipts(2);
    const benchHome = join(root, homeName);
    mkdirSync(benchHome, { recursive: true });

    expect(describeUnsupervisedOutbox({ scope, homeDir: benchHome, env, now: NOW })).toBeUndefined();
  });

  it("says nothing when the outbox is empty or the cache dir does not exist", () => {
    expect(describeUnsupervisedOutbox({ scope, homeDir: home, env: OPT_OUT, now: NOW })).toBeUndefined();
    mkdirSync(scope.cacheDir, { recursive: true });
    expect(describeUnsupervisedOutbox({ scope, homeDir: home, env: OPT_OUT, now: NOW })).toBeUndefined();
  });

  it("never writes anything: no registry, no pidfile, no stamp", () => {
    queueReceipts(1);
    describeUnsupervisedOutbox({ scope, homeDir: home, env: OPT_OUT, now: NOW });

    expect(existsSync(syncScopeRegistryPath(home))).toBe(false);
    expect(existsSync(daemonPidfilePath(home))).toBe(false);
    expect(existsSync(join(agentConfigDir(home), UNSUPERVISED_OUTBOX_NOTE_STAMP_FILE))).toBe(false);
  });
});

describe("takeUnsupervisedOutboxNote — the hot-hook rate limit", () => {
  const stampPath = (): string => join(agentConfigDir(home), UNSUPERVISED_OUTBOX_NOTE_STAMP_FILE);

  it("notes once per cache dir per interval, then again once the interval has passed", () => {
    queueReceipts(1);
    const at = (offsetMs: number): Date => new Date(NOW.getTime() + offsetMs);

    expect(takeUnsupervisedOutboxNote({ scope, homeDir: home, env: OPT_OUT, now: at(0) })).toMatch(/^Serai sync: 1 queued write/);
    expect(takeUnsupervisedOutboxNote({ scope, homeDir: home, env: OPT_OUT, now: at(1_000) })).toBeUndefined();
    expect(takeUnsupervisedOutboxNote({ scope, homeDir: home, env: OPT_OUT, now: at(UNSUPERVISED_OUTBOX_NOTE_INTERVAL_MS - 1) })).toBeUndefined();
    expect(takeUnsupervisedOutboxNote({ scope, homeDir: home, env: OPT_OUT, now: at(UNSUPERVISED_OUTBOX_NOTE_INTERVAL_MS) })).toMatch(/^Serai sync:/);
    expect(JSON.parse(readFileSync(stampPath(), "utf8"))).toEqual({ [scope.cacheDir]: at(UNSUPERVISED_OUTBOX_NOTE_INTERVAL_MS).toISOString() });
  });

  it("rate-limits each cache dir independently", () => {
    queueReceipts(1);
    const otherScope = { ...scope, cacheDir: join(root, "other", ".serai", "cache") };
    const other = new MirrorSnapshotStore(createEmptyDataset(), otherScope.cacheDir);
    other.appendReceipt(createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "other",
      toolName: "hub.other",
      riskLevel: "read",
      status: "planned",
      input: {}
    }));

    expect(takeUnsupervisedOutboxNote({ scope, homeDir: home, env: OPT_OUT, now: NOW })).toBeDefined();
    expect(takeUnsupervisedOutboxNote({ scope: otherScope, homeDir: home, env: OPT_OUT, now: NOW })).toBeDefined();
    expect(takeUnsupervisedOutboxNote({ scope, homeDir: home, env: OPT_OUT, now: NOW })).toBeUndefined();
  });

  it("recovers from a corrupt stamp or one dated in the future by noting again", () => {
    queueReceipts(1);
    mkdirSync(agentConfigDir(home), { recursive: true });
    writeFileSync(stampPath(), "{not json");
    expect(takeUnsupervisedOutboxNote({ scope, homeDir: home, env: OPT_OUT, now: NOW })).toBeDefined();

    writeFileSync(stampPath(), JSON.stringify({ [scope.cacheDir]: new Date(NOW.getTime() + 3_600_000).toISOString() }));
    expect(takeUnsupervisedOutboxNote({ scope, homeDir: home, env: OPT_OUT, now: NOW })).toBeDefined();
  });

  it("never writes the stamp when there is nothing to say", () => {
    queueReceipts(1);
    expect(takeUnsupervisedOutboxNote({ scope, homeDir: home, env: {} as NodeJS.ProcessEnv, now: NOW })).toBeUndefined();
    expect(existsSync(stampPath())).toBe(false);
    expect(readSyncScopeRegistry(syncScopeRegistryPath(home)).scopes).toEqual([]);
  });
});

describe("the opt-out keeps its hands off the daemon", () => {
  it("leaves the registry and pidfile untouched while it notes", () => {
    queueReceipts(2);
    expect(takeUnsupervisedOutboxNote({ scope, homeDir: home, env: OPT_OUT, now: NOW })).toBeDefined();

    expect(existsSync(syncScopeRegistryPath(home))).toBe(false);
    expect(existsSync(daemonPidfilePath(home))).toBe(false);
  });
});

describe("sync-status: queued writes with nothing draining them", () => {
  let repo: string;
  let savedCacheDirOverride: string | undefined;

  beforeEach(() => {
    // A throwaway bound repository: resolveSeraiCacheDir needs a git root and .serai/config.json.
    repo = join(root, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, ".serai"), { recursive: true });
    writeFileSync(join(repo, ".serai", "config.json"), "{}\n");
    savedCacheDirOverride = process.env.SERAI_CACHE_DIR;
    delete process.env.SERAI_CACHE_DIR;
  });

  afterEach(() => {
    if (savedCacheDirOverride === undefined) delete process.env.SERAI_CACHE_DIR;
    else process.env.SERAI_CACHE_DIR = savedCacheDirOverride;
  });

  const notRunning = /^sync daemon is not running while \d+ outbox operation\(s\) are queued/;
  const reasonsOf = (input: Parameters<typeof assessSyncHealth>[0]): string[] => assessSyncHealth(input).health.reasons;

  it("is critical when no daemon runs while a registered scope has queued writes", () => {
    queueReceipts(2);
    upsertSyncScope(syncScopeRegistryPath(home), scope, NOW);

    const reasons = reasonsOf({ flags: { homeDir: home }, now: NOW, env: {} });

    expect(reasons).toContain("sync daemon is not running while 2 outbox operation(s) are queued");
    expect(assessSyncHealth({ flags: { homeDir: home }, now: NOW, env: {} }).health.verdict).toBe("crit");
  });

  it("says nothing about the daemon when nothing is queued, or when the daemon is live", () => {
    upsertSyncScope(syncScopeRegistryPath(home), scope, NOW);
    mkdirSync(scope.cacheDir, { recursive: true });
    expect(reasonsOf({ flags: { homeDir: home }, now: NOW, env: {} }).filter((reason) => notRunning.test(reason))).toEqual([]);

    queueReceipts(2);
    writeLivePidfile(NOW);
    expect(reasonsOf({ flags: { homeDir: home }, now: NOW, env: {} }).filter((reason) => notRunning.test(reason))).toEqual([]);
  });

  it("finds an outbox under the caller's repo that no registration covers (the incident shape)", () => {
    queueReceipts(4); // the registry is empty, as it was from 09:33Z to 14:17Z
    const input = { flags: { homeDir: home }, now: NOW, env: OPT_OUT, probeCaller: true, cwd: repo };

    const assessment = assessSyncHealth(input);

    expect(assessment.health.verdict).toBe("crit");
    expect(assessment.health.reasons).toEqual(expect.arrayContaining([
      `outbox ${scope.cacheDir} has 4 queued operation(s) but its scope is not registered with the sync daemon, so nothing drains it`,
      "sync daemon is not running while 4 outbox operation(s) are queued; SERAI_SYNC_DAEMON=0 in this process stops its hooks and session-start from restarting it"
    ]));
  });

  it("only warns about this process's opt-out while a live daemon drains the registered scope", () => {
    queueReceipts(2);
    upsertSyncScope(syncScopeRegistryPath(home), scope, NOW);
    writeLivePidfile(NOW);

    const reasons = reasonsOf({ flags: { homeDir: home }, now: NOW, env: OPT_OUT, probeCaller: true, cwd: repo });

    expect(reasons).toContain(
      "daemon supervision is disabled in this process by SERAI_SYNC_DAEMON=0 while 2 outbox operation(s) are queued; " +
        "they drain only while a daemon started elsewhere keeps this scope registered"
    );
    expect(reasons.filter((reason) => notRunning.test(reason) || reason.startsWith("outbox "))).toEqual([]);
  });

  // Review N4: /tmp vs /private/tmp. A hook that registered one spelling must not make doctor,
  // run under the other, report the same outbox as unregistered.
  it("matches the caller's repo against registrations by real path, not spelling", () => {
    queueReceipts(2);
    const link = join(root, "repo-link");
    linkDirectory(repo, link);
    upsertSyncScope(syncScopeRegistryPath(home), { ...scope, cacheDir: join(link, ".serai", "cache") }, NOW);

    const reasons = reasonsOf({ flags: { homeDir: home }, now: NOW, env: {}, probeCaller: true, cwd: repo });

    expect(reasons.filter((reason) => reason.startsWith("outbox "))).toEqual([]);
  });

  it("never judges the caller unless asked, so the daemon's own verdict and handler callers stay hermetic", () => {
    queueReceipts(4);

    const reasons = reasonsOf({ flags: { homeDir: home }, now: NOW, env: OPT_OUT, cwd: repo });

    expect(reasons.some((reason) => reason.includes("SERAI_SYNC_DAEMON=0") || reason.startsWith("outbox "))).toBe(false);
  });

  it("carries the caller probe through handleSyncStatusCommand, the `hub sync-status` path", () => {
    queueReceipts(1);

    const payload = handleSyncStatusCommand({
      flags: { homeDir: home },
      now: NOW,
      env: OPT_OUT,
      probeCaller: true,
      cwd: repo
    }) as { health: { verdict: string; reasons: string[] } };

    expect(payload.health.verdict).toBe("crit");
    expect(payload.health.reasons[0]).toMatch(/^outbox .* has 1 queued operation\(s\) but its scope is not registered|^sync daemon is not running while 1 /);
  });
});
