import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

process.env.SERAI_RUNTIME_MODE = "demo";
delete process.env.SERAI_STORE_PATH;

let createDemoDataset: typeof import("@serai/core").createDemoDataset;
let createRuntimeStore: typeof import("@serai/core").createRuntimeStore;
let parseHarnessHookPayload: typeof import("../src/harness-hook.js").parseHarnessHookPayload;
let resolveAuthenticatedScope: typeof import("../src/harness-hook-core.js").resolveAuthenticatedScope;
let resolveHarnessHookOutput: typeof import("../src/harness-hook-core.js").resolveHarnessHookOutput;
let hermesHubSkillsRoot: typeof import("../src/sync-skills.js").hermesHubSkillsRoot;
let runtimeStore: typeof import("../src/runtime-store.js").runtimeStore;

describe("Hermes SessionStart global skill materialization", () => {
  let home: string;

  beforeAll(async () => {
    ({ createDemoDataset, createRuntimeStore } = await import("@serai/core"));
    ({ parseHarnessHookPayload } = await import("../src/harness-hook.js"));
    ({ resolveAuthenticatedScope, resolveHarnessHookOutput } = await import("../src/harness-hook-core.js"));
    ({ hermesHubSkillsRoot } = await import("../src/sync-skills.js"));
    ({ runtimeStore } = await import("../src/runtime-store.js"));
    home = mkdtempSync(join(tmpdir(), "serai-hermes-session-start-"));

    const id = "skill_test_session_start_global";
    if (!runtimeStore.snapshot().skills.some((skill) => skill.id === id)) {
      const base = runtimeStore.snapshot().skills.find((skill) => skill.status === "active");
      if (!base) throw new Error("expected an active demo skill fixture");
      runtimeStore.appendSkillCandidate({
        ...base,
        id,
        name: "session-start-global-fixture",
        scope: "global",
        projectId: undefined,
        canonicalKey: "skill:session-start-global-fixture",
        draftContent: "---\nname: session-start-global-fixture\ndescription: SessionStart fixture\n---\n\n# SessionStart fixture\n",
        createdAt: "2026-07-21T00:00:00.000Z",
        updatedAt: "2026-07-21T00:00:00.000Z"
      });
    }
  });

  afterAll(() => rmSync(home, { recursive: true, force: true }));

  it("pulls workspace-global skills without materializing project-scoped skills", async () => {
    const store = createRuntimeStore(createDemoDataset());
    const flags = {
      surface: "hermes",
      workspace: "ws_demo",
      project: "proj_serai",
      actor: "agent_hermes",
      homeDir: home
    };
    const scope = await resolveAuthenticatedScope(store, "hook-start", flags, { bestEffort: true });
    const output = await resolveHarnessHookOutput(store, {
      command: "hook-start",
      surface: "hermes",
      scope,
      payload: parseHarnessHookPayload(""),
      flags
    });

    expect(output.exitCode).toBe(0);
    const body = JSON.parse(output.stdout) as { hookSpecificOutput?: { additionalContext?: string } };
    expect(body.hookSpecificOutput?.additionalContext).toMatch(/skills sync: pushed 0, pulled 1, conflicts 0/i);
    expect(existsSync(join(hermesHubSkillsRoot(home), "session-start-global-fixture", "SKILL.md"))).toBe(true);
    expect(existsSync(join(hermesHubSkillsRoot(home), "serai-agent-bootstrap", "SKILL.md"))).toBe(false);
    expect(existsSync(join(home, ".hermes", "skills", "session-start-global-fixture", "SKILL.md"))).toBe(false);
  });
});

// skillSyncSurface gates whether a SessionStart even probes for skill drift. Flowly
// installs managed skills on disk, so returning undefined here made every Flowly
// session skip the probe regardless of what the scanners could see.
describe("skillSyncSurface", () => {
  let skillSyncSurface: typeof import("../src/harness-session-start.js").skillSyncSurface;

  beforeAll(async () => {
    ({ skillSyncSurface } = await import("../src/harness-session-start.js"));
  });

  it.each(["claude-code", "codex", "hermes", "flowly", "openclaw"] as const)(
    "maps the on-disk skill surface %s to itself",
    (surface) => {
      expect(skillSyncSurface(surface)).toBe(surface);
    }
  );

  it.each(["mcp", "cli", "skill", "web", "cursor", "chatgpt-desktop", "claude-desktop", "claude-managed-agent"] as const)(
    "returns undefined for %s, which has no on-disk skills root to diff",
    (surface) => {
      expect(skillSyncSurface(surface)).toBeUndefined();
    }
  );
});

describe("Hermes pending outbox SessionStart summary", () => {
  let hermesPendingOutboxSummary: typeof import("../src/harness-session-start.js").hermesPendingOutboxSummary;
  let hermesSkillPendingRoot: typeof import("../src/hermes-skill-loop.js").hermesSkillPendingRoot;
  let MAX_PENDING_DIRECTORY_SCAN: number;
  let home: string;

  beforeAll(async () => {
    ({ hermesPendingOutboxSummary } = await import("../src/harness-session-start.js"));
    ({ hermesSkillPendingRoot, MAX_PENDING_DIRECTORY_SCAN } = await import("../src/hermes-skill-loop.js"));
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-13T12:00:00.000Z"));
    home = mkdtempSync(join(tmpdir(), "serai-hermes-pending-depth-"));
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(home, { recursive: true, force: true });
  });

  function writePending(name: string, ageDays: number): void {
    const root = hermesSkillPendingRoot(home);
    mkdirSync(root, { recursive: true });
    const path = join(root, `${name}.json`);
    writeFileSync(path, "{}\n", "utf8");
    const changedAt = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000);
    utimesSync(path, changedAt, changedAt);
  }

  /** A pending record named the way the drainer names them: exactly 8 lowercase hex characters. */
  function stagePending(index: number, ageDays: number): void {
    writePending(index.toString(16).padStart(8, "0"), ageDays);
  }

  it("surfaces queue depth above ten staged files", () => {
    for (let index = 0; index < 11; index += 1) stagePending(index, 1);

    expect(hermesPendingOutboxSummary(home)).toBe(
      "hermes pending outbox: 11 staged, oldest 1d — nothing drains it; review the bridge"
    );
  });

  it("surfaces an oldest staged file above seven days", () => {
    stagePending(0, 8);

    expect(hermesPendingOutboxSummary(home)).toBe(
      "hermes pending outbox: 1 staged, oldest 8d — nothing drains it; review the bridge"
    );
  });

  it("stays silent at both thresholds and for an absent pending directory", () => {
    mkdirSync(join(home, ".hermes"), { recursive: true });
    expect(hermesPendingOutboxSummary(home)).toBeUndefined();

    for (let index = 0; index < 10; index += 1) stagePending(index, index === 0 ? 7 : 1);
    expect(hermesPendingOutboxSummary(home)).toBeUndefined();
  });

  it("ignores entries the drainer would never pick up", () => {
    // The drainer only reads `[0-9a-f]{8}.json`; counting anything else reports a depth nothing
    // will ever drain — and `.serai-quarantine/` records are deliberately parked, not pending.
    for (let index = 0; index < 11; index += 1) writePending(`not-a-pending-id-${index}`, 30);

    expect(hermesPendingOutboxSummary(home)).toBeUndefined();
  });

  it("bounds the age probe to the drainer's own directory-scan window", () => {
    // Depth comes from the single readdir, so it stays exact; the per-file stat must not.
    for (let index = 0; index < MAX_PENDING_DIRECTORY_SCAN; index += 1) stagePending(index, 1);
    // Sorts past the scan window, so its age must not be reported — otherwise a 5,000-file outbox
    // costs 5,000 stats on every SessionStart.
    stagePending(MAX_PENDING_DIRECTORY_SCAN, 400);

    expect(hermesPendingOutboxSummary(home)).toBe(
      `hermes pending outbox: ${MAX_PENDING_DIRECTORY_SCAN + 1} staged, oldest 1d — nothing drains it; review the bridge`
    );
  });
});
