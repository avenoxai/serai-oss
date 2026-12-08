import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createDemoDataset,
  createReceipt,
  createResourceMarking,
  createSkillCandidate,
  InMemoryHubStore,
  type HubDataset,
  type ImportSurface,
  type SessionSkillCloseoutFact,
  type SkillImprovementRecommendation,
  type ToolCallReceipt
} from "@serai/core";

import { handleSkillsCommand, type SkillsCommandInput } from "../src/handlers/skills.js";
import { printHuman } from "../src/dispatch/print-human.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const SESSION = "session_w2int2";
const LOAD_AT = "2026-09-12T03:00:00.000Z";
const WORK_AT = "2026-09-12T03:05:00.000Z";
const NOW = "2026-09-12T04:00:00.000Z";
const SLUG = "serai-agent-bootstrap";
const WORK_RECEIPT_ID = "00000000-0000-4000-8000-000000000001";
const NO_SESSION_LINE = "skills: no session resolved — pass --session <id>";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

type DoctorPayload = {
  findings: unknown[];
  advisories: unknown[];
  closeout: { sessionId: string | null; facts: SessionSkillCloseoutFact[]; lines: string[] };
  ratingDrought: { status: string; since: string; awaitingRepairs: number; ratingsInWindow: number; message?: string };
  receipt: ToolCallReceipt;
};

function input(overrides: Partial<SkillsCommandInput>): SkillsCommandInput {
  const { flags: overrideFlags, ...rest } = overrides;
  return {
    command: "skill-doctor",
    flags: { homeDir: makeTempDir("serai-doctor-closeout-home-"), ...(overrideFlags ?? {}) },
    runtimeStore: new InMemoryHubStore(createDemoDataset()),
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    argv: ["skill-doctor"],
    requireActorForCommand: (actorId, command) => {
      if (!actorId) throw new Error(`${command} requires an actor; pass --actor or use a bound agent token/surface.`);
      return actorId;
    },
    assertImportSurface: (value) => value as ImportSurface,
    persistSkillForgeEvaluation: (result) => result,
    flushRuntimeStore: async () => undefined,
    ...rest
  };
}

/**
 * A store whose ledger shows exactly one observed load of {@link SLUG} in {@link SESSION}.
 *
 * `scope: "global"` records the load — and its work — the way a global-scope hook event does: with
 * no `projectId` at all. That is the live shape the closeout join must be asked about, because the
 * CLI running the doctor is normally bound to a project even when the session's loads were not.
 */
function storeWithObservedLoad(
  options: { work?: boolean; sessionId?: string; scope?: "project" | "global" } = {}
): InMemoryHubStore {
  const sessionId = options.sessionId ?? SESSION;
  const global = options.scope === "global";
  const store = new InMemoryHubStore(createDemoDataset());
  store.appendHookEvent({
    id: `hook_load_${sessionId}`,
    workspaceId: WS,
    ...(global ? {} : { projectId: PROJECT }),
    scope: global ? "global" : "project",
    actorId: ACTOR,
    surface: "codex",
    sessionId,
    eventName: "SessionStart",
    decision: "record",
    reason: "fixture",
    createdAt: LOAD_AT,
    metadata: { loadedSkillNames: [SLUG] }
  });
  if (options.work !== false) {
    store.appendReceipt(createReceipt({
      // Pinned so two stores built from the same fixture are identical down to the receipt the
      // facts cite — the delegation-parity comparison must not trip over a random UUID.
      id: WORK_RECEIPT_ID,
      workspaceId: WS,
      ...(global ? {} : { projectId: PROJECT }),
      actorId: ACTOR,
      sessionId,
      toolName: "github.push_branch",
      riskLevel: "write",
      status: "executed",
      completedAt: WORK_AT,
      input: { branch: "lane/autoskill-0912-W2-INT2" }
    }));
  }
  return store;
}

/** Row counts for every array facet of the dataset, so "wrote nothing" is checkable in full. */
function rowCounts(store: InMemoryHubStore): Record<string, number> {
  const snapshot = store.snapshot() as unknown as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(snapshot)
      .filter(([, value]) => Array.isArray(value))
      .map(([key, value]) => [key, (value as unknown[]).length])
  );
}

async function runDoctor(overrides: Partial<SkillsCommandInput> = {}): Promise<DoctorPayload> {
  return await handleSkillsCommand(input(overrides)) as DoctorPayload;
}

describe("hub skill doctor — read-time closeout facts", () => {
  it("reports the session's load→work join for the session the harness last recorded", async () => {
    const runtimeStore = storeWithObservedLoad();

    const result = await runDoctor({
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-doctor-home-"), repoRoot: makeTempDir("serai-doctor-repo-"), surface: "codex" }
    });

    expect(result.closeout.sessionId).toBe(SESSION);
    expect(result.closeout.facts).toHaveLength(1);
    expect(result.closeout.facts[0]).toMatchObject({
      slug: SLUG,
      source: "observed",
      loadedCount: 1,
      firstLoadAt: LOAD_AT,
      workAfterLoadCount: 1
    });
    expect(result.closeout.lines).toEqual([
      `${SLUG}: loaded 1× · governed work followed 1× · contradicted 0×`
    ]);
  });

  it("counts no governed work when nothing followed the load", async () => {
    const result = await runDoctor({
      runtimeStore: storeWithObservedLoad({ work: false }),
      flags: { homeDir: makeTempDir("serai-doctor-nowork-home-"), repoRoot: makeTempDir("serai-doctor-nowork-repo-"), surface: "codex" }
    });

    expect(result.closeout.facts[0]).toMatchObject({ slug: SLUG, workAfterLoadCount: 0 });
    expect(result.closeout.lines[0]).toContain("governed work followed 0×");
  });

  it("joins on the scope the LEDGER recorded, so a global-scope load still reports its work", async () => {
    // The regression: the resolver ignores projectId (a session spans global and project calls) but
    // the join matches on it, so a project-bound doctor resolved this session and then claimed
    // "none loaded in this session" — a confident wrong answer about a session it had found.
    const result = await runDoctor({
      runtimeStore: storeWithObservedLoad({ scope: "global" }),
      flags: { homeDir: makeTempDir("serai-doctor-global-home-"), repoRoot: makeTempDir("serai-doctor-global-repo-"), surface: "codex" },
      projectId: PROJECT
    });

    expect(result.closeout.sessionId).toBe(SESSION);
    expect(result.closeout.lines).toEqual([
      `${SLUG}: loaded 1× · governed work followed 1× · contradicted 0×`
    ]);
  });

  it.each([
    ["global then project", "global", "project"],
    ["project then global", "project", "global"]
  ] as const)("reports loads across a mixed-scope session: %s", async (_label, firstScope, secondScope) => {
    const runtimeStore = storeWithObservedLoad({ work: false, scope: firstScope });
    runtimeStore.appendHookEvent({
      id: `hook_mixed_${secondScope}`,
      workspaceId: WS,
      ...(secondScope === "project" ? { projectId: PROJECT } : {}),
      scope: secondScope,
      actorId: ACTOR,
      surface: "codex",
      sessionId: SESSION,
      eventName: "PostToolUse",
      decision: "record",
      reason: "fixture",
      createdAt: WORK_AT,
      toolName: "github.push_branch",
      metadata: {}
    });

    const result = await runDoctor({
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-doctor-mixed-home-"), repoRoot: makeTempDir("serai-doctor-mixed-repo-"), surface: "codex" },
      projectId: PROJECT
    });

    expect(result.closeout.sessionId).toBe(SESSION);
    expect(result.closeout.facts[0]).toMatchObject({ slug: SLUG, workAfterLoadCount: 1 });
    expect(result.closeout.lines).toEqual([
      `${SLUG}: loaded 1× · governed work followed 1× · contradicted 0×`
    ]);
  });

  describe("mixed-scope projection never folds another project's rows", () => {
    const OTHER_PROJECT = "proj_other_fixture";
    const OTHER_SLUG = "other-project-only-skill";

    function appendOtherProjectRows(store: InMemoryHubStore, workspaceId: string = WS): void {
      store.appendHookEvent({
        id: `hook_other_load_${workspaceId}`,
        workspaceId,
        projectId: OTHER_PROJECT,
        scope: "project",
        actorId: ACTOR,
        surface: "codex",
        sessionId: SESSION,
        eventName: "UserPromptSubmit",
        decision: "record",
        reason: "fixture",
        createdAt: "2026-09-12T03:01:00.000Z",
        metadata: { loadedSkillNames: [OTHER_SLUG] }
      });
      store.appendHookEvent({
        id: `hook_other_work_${workspaceId}`,
        workspaceId,
        projectId: OTHER_PROJECT,
        scope: "project",
        actorId: ACTOR,
        surface: "codex",
        sessionId: SESSION,
        eventName: "PostToolUse",
        decision: "record",
        reason: "fixture",
        createdAt: WORK_AT,
        toolName: "github.push_branch",
        metadata: {}
      });
      store.appendReceipt(createReceipt({
        id: "00000000-0000-4000-8000-0000000000a1",
        workspaceId,
        projectId: OTHER_PROJECT,
        actorId: ACTOR,
        sessionId: SESSION,
        toolName: "github.push_branch",
        riskLevel: "write",
        status: "executed",
        completedAt: WORK_AT,
        input: { branch: "fixture/other-project" }
      }));
    }

    it.each([
      ["global load", "global"],
      ["project load", "project"]
    ] as const)("keeps another project's load and work out of a %s session", async (_label, scope) => {
      const runtimeStore = storeWithObservedLoad({ work: false, scope });
      appendOtherProjectRows(runtimeStore);

      const result = await runDoctor({
        runtimeStore,
        flags: {
          homeDir: makeTempDir("serai-doctor-xproj-home-"),
          repoRoot: makeTempDir("serai-doctor-xproj-repo-"),
          surface: "codex",
          session: SESSION
        },
        projectId: PROJECT
      });

      expect(result.closeout.facts.map((fact) => fact.slug)).toEqual([SLUG]);
      expect(result.closeout.facts[0]).toMatchObject({ slug: SLUG, workAfterLoadCount: 0 });
      expect(JSON.stringify(result.closeout)).not.toContain(OTHER_SLUG);
    });

    it("keeps another workspace's rows for the same session id out", async () => {
      const runtimeStore = storeWithObservedLoad({ work: false, scope: "global" });
      appendOtherProjectRows(runtimeStore, "ws_other_fixture");
      runtimeStore.appendHookEvent({
        id: "hook_other_ws_global_work",
        workspaceId: "ws_other_fixture",
        scope: "global",
        actorId: ACTOR,
        surface: "codex",
        sessionId: SESSION,
        eventName: "PostToolUse",
        decision: "record",
        reason: "fixture",
        createdAt: WORK_AT,
        toolName: "github.push_branch",
        metadata: { loadedSkillNames: [OTHER_SLUG] }
      });

      const result = await runDoctor({
        runtimeStore,
        flags: {
          homeDir: makeTempDir("serai-doctor-xws-home-"),
          repoRoot: makeTempDir("serai-doctor-xws-repo-"),
          surface: "codex",
          session: SESSION
        },
        projectId: PROJECT
      });

      expect(result.closeout.facts.map((fact) => fact.slug)).toEqual([SLUG]);
      expect(result.closeout.facts[0]).toMatchObject({ workAfterLoadCount: 0 });
    });

    it("does not mutate the store's own rows while projecting", async () => {
      const runtimeStore = storeWithObservedLoad({ scope: "global" });
      const before = JSON.stringify({
        hookEvents: runtimeStore.snapshot().hookEvents,
        receipts: runtimeStore.snapshot().receipts.filter((receipt) => receipt.toolName !== "hub_skill_doctor")
      });

      await runDoctor({
        runtimeStore,
        flags: { homeDir: makeTempDir("serai-doctor-pure-home-"), repoRoot: makeTempDir("serai-doctor-pure-repo-"), surface: "codex" },
        projectId: PROJECT
      });

      expect(JSON.stringify({
        hookEvents: runtimeStore.snapshot().hookEvents,
        receipts: runtimeStore.snapshot().receipts.filter((receipt) => receipt.toolName !== "hub_skill_doctor")
      })).toBe(before);
    });
  });

  /**
   * SKR-42-FU1. The default session used to be the actor's newest hook event in ANY project, so a
   * doctor bound to this project reported on a session the same actor ran in another repo.
   */
  describe("default session is scoped to the bound project", () => {
    const OTHER_PROJECT = "proj_other_fixture";
    const OTHER_SESSION = "session_other_project";
    const OTHER_SLUG = "other-project-only-skill";
    const OTHER_GLOBAL_SLUG = "other-session-global-skill";
    const NEWER_AT = "2026-09-12T03:30:00.000Z";
    const NEWEST_AT = "2026-09-12T03:40:00.000Z";
    const EXPECTED_LINES = [`${SLUG}: loaded 1× · governed work followed 1× · contradicted 0×`];

    function appendLoad(
      store: InMemoryHubStore,
      row: { id: string; sessionId: string; projectId?: string; createdAt: string; slug: string; workspaceId?: string; actorId?: string; surface?: "codex" | "claude-code" }
    ): void {
      store.appendHookEvent({
        id: row.id,
        workspaceId: row.workspaceId ?? WS,
        ...(row.projectId ? { projectId: row.projectId } : {}),
        scope: row.projectId ? "project" : "global",
        actorId: row.actorId ?? ACTOR,
        surface: row.surface ?? "codex",
        sessionId: row.sessionId,
        eventName: "UserPromptSubmit",
        decision: "record",
        reason: "fixture",
        createdAt: row.createdAt,
        metadata: { loadedSkillNames: [row.slug] }
      });
    }
    const flags = (label: string) => ({
      homeDir: makeTempDir(`serai-doctor-${label}-home-`),
      repoRoot: makeTempDir(`serai-doctor-${label}-repo-`),
      surface: "codex"
    });

    it("reports this project's session when the actor's newest session is in another project", async () => {
      const runtimeStore = storeWithObservedLoad();
      appendLoad(runtimeStore, { id: "hook_other_newer", sessionId: OTHER_SESSION, projectId: OTHER_PROJECT, createdAt: NEWER_AT, slug: OTHER_SLUG });

      const result = await runDoctor({ runtimeStore, flags: flags("fu1-newer"), projectId: PROJECT });

      expect(result.closeout.sessionId).toBe(SESSION);
      expect(result.closeout.lines).toEqual(EXPECTED_LINES);
      expect(JSON.stringify(result.closeout)).not.toContain(OTHER_SLUG);
    });

    it("does not adopt another project's session through its global half", async () => {
      const runtimeStore = storeWithObservedLoad();
      appendLoad(runtimeStore, { id: "hook_other_project_half", sessionId: OTHER_SESSION, projectId: OTHER_PROJECT, createdAt: NEWER_AT, slug: OTHER_SLUG });
      // The other repo's session also made a global-scope call, and it is the newest event of all.
      appendLoad(runtimeStore, { id: "hook_other_global_half", sessionId: OTHER_SESSION, createdAt: NEWEST_AT, slug: OTHER_GLOBAL_SLUG });

      const result = await runDoctor({ runtimeStore, flags: flags("fu1-global-half"), projectId: PROJECT });

      expect(result.closeout.sessionId).toBe(SESSION);
      expect(result.closeout.lines).toEqual(EXPECTED_LINES);
      expect(JSON.stringify(result.closeout)).not.toContain(OTHER_SLUG);
      expect(JSON.stringify(result.closeout)).not.toContain(OTHER_GLOBAL_SLUG);
    });

    it("resolves no session, and names --session, when every session is another project's", async () => {
      const runtimeStore = new InMemoryHubStore({ ...createDemoDataset(), hookEvents: [] } as HubDataset);
      appendLoad(runtimeStore, { id: "hook_only_other", sessionId: OTHER_SESSION, projectId: OTHER_PROJECT, createdAt: NEWER_AT, slug: OTHER_SLUG });
      appendLoad(runtimeStore, { id: "hook_only_other_global", sessionId: OTHER_SESSION, createdAt: NEWEST_AT, slug: OTHER_GLOBAL_SLUG });

      const result = await runDoctor({ runtimeStore, flags: flags("fu1-none"), projectId: PROJECT });

      expect(result.closeout).toEqual({ sessionId: null, facts: [], lines: [NO_SESSION_LINE] });
    });

    it("still takes a newer global-only session, whose rows fold into the bound project", async () => {
      const runtimeStore = storeWithObservedLoad();
      appendLoad(runtimeStore, { id: "hook_global_only_newer", sessionId: "session_global_only", createdAt: NEWER_AT, slug: "serai-codex-fleet" });

      const result = await runDoctor({ runtimeStore, flags: flags("fu1-global-only"), projectId: PROJECT });

      expect(result.closeout.sessionId).toBe("session_global_only");
      expect(result.closeout.facts.map((fact) => fact.slug)).toEqual(["serai-codex-fleet"]);
    });

    it("keeps a session that ran under both projects, ranked by its newest row visible here", async () => {
      // SESSION loaded SLUG under this project at LOAD_AT, then moved to the other project.
      const runtimeStore = storeWithObservedLoad();
      appendLoad(runtimeStore, { id: "hook_same_session_other_project", sessionId: SESSION, projectId: OTHER_PROJECT, createdAt: NEWEST_AT, slug: OTHER_SLUG });
      // A second session of this project, newer than SESSION's rows HERE but older than its row there.
      appendLoad(runtimeStore, { id: "hook_second_in_project", sessionId: "session_second", projectId: PROJECT, createdAt: NEWER_AT, slug: "serai-codex-fleet" });

      const result = await runDoctor({ runtimeStore, flags: flags("fu1-both"), projectId: PROJECT });

      // The other project's row must not lend its timestamp to SESSION's ranking in this project.
      expect(result.closeout.sessionId).toBe("session_second");
      expect(JSON.stringify(result.closeout)).not.toContain(OTHER_SLUG);
    });

    it.each([
      ["another actor", { actorId: "agent_claude_code" }],
      ["another workspace", { workspaceId: "ws_other_fixture" }],
      ["another surface", { surface: "claude-code" as const }]
    ])("ignores a newer in-project session of %s", async (_label, foreign) => {
      const runtimeStore = storeWithObservedLoad();
      appendLoad(runtimeStore, { id: "hook_foreign_newer", sessionId: "session_foreign", projectId: PROJECT, createdAt: NEWER_AT, slug: OTHER_SLUG, ...foreign });

      const result = await runDoctor({ runtimeStore, flags: flags("fu1-foreign"), projectId: PROJECT });

      expect(result.closeout.sessionId).toBe(SESSION);
      expect(JSON.stringify(result.closeout)).not.toContain(OTHER_SLUG);
    });

    it("leaves --session able to name a session the default would not pick", async () => {
      const runtimeStore = storeWithObservedLoad();
      appendLoad(runtimeStore, { id: "hook_other_named", sessionId: OTHER_SESSION, projectId: OTHER_PROJECT, createdAt: NEWER_AT, slug: OTHER_SLUG });

      const result = await runDoctor({
        runtimeStore,
        flags: { ...flags("fu1-named"), session: OTHER_SESSION },
        projectId: PROJECT
      });

      // Named explicitly, the session is honoured, and the exact-scope join still keeps the other
      // project's load out of this project's report.
      expect(result.closeout.sessionId).toBe(OTHER_SESSION);
      expect(result.closeout.facts).toEqual([]);
      expect(JSON.stringify(result.closeout)).not.toContain(OTHER_SLUG);
    });
  });

  /**
   * SKR-42-FU2, pinned rather than fixed. An unbound doctor (no project) reads a session through
   * the scope of its NEWEST event. When that event is global, the session's project-scoped half
   * stays out. Folding it in would show a project's rows to a caller that is not bound to that
   * project, so the behaviour is kept and the gap is reported for an operator decision.
   */
  describe("unbound doctor on a mixed-scope session (SKR-42-FU2, pinned)", () => {
    const PROJECT_HALF_SLUG = "serai-codex-fleet";

    function mixedSession(newest: "global" | "project"): InMemoryHubStore {
      const store = new InMemoryHubStore({ ...createDemoDataset(), hookEvents: [] } as HubDataset);
      const row = (id: string, scope: "global" | "project", createdAt: string, slug: string) => store.appendHookEvent({
        id,
        workspaceId: WS,
        ...(scope === "project" ? { projectId: PROJECT } : {}),
        scope,
        actorId: ACTOR,
        surface: "codex",
        sessionId: SESSION,
        eventName: "UserPromptSubmit",
        decision: "record",
        reason: "fixture",
        createdAt,
        metadata: { loadedSkillNames: [slug] }
      });
      row("hook_unbound_first", newest === "global" ? "project" : "global", LOAD_AT, newest === "global" ? PROJECT_HALF_SLUG : SLUG);
      row("hook_unbound_newest", newest, WORK_AT, newest === "global" ? SLUG : PROJECT_HALF_SLUG);
      return store;
    }
    const unboundFlags = () => ({
      homeDir: makeTempDir("serai-doctor-unbound-home-"),
      repoRoot: makeTempDir("serai-doctor-unbound-repo-"),
      surface: "codex"
    });

    it("reports only the global half when the session's newest event is global", async () => {
      const result = await runDoctor({ runtimeStore: mixedSession("global"), flags: unboundFlags(), projectId: undefined });

      expect(result.closeout.sessionId).toBe(SESSION);
      expect(result.closeout.facts.map((fact) => fact.slug)).toEqual([SLUG]);
      expect(JSON.stringify(result.closeout)).not.toContain(PROJECT_HALF_SLUG);
    });

    it("keeps the unscoped default: the actor's newest event picks the session", async () => {
      const runtimeStore = mixedSession("global");
      runtimeStore.appendHookEvent({
        id: "hook_unbound_other_session",
        workspaceId: WS,
        projectId: "proj_other_fixture",
        scope: "project",
        actorId: ACTOR,
        surface: "codex",
        sessionId: "session_unbound_newer",
        eventName: "UserPromptSubmit",
        decision: "record",
        reason: "fixture",
        createdAt: "2026-09-12T03:30:00.000Z",
        metadata: { loadedSkillNames: [PROJECT_HALF_SLUG] }
      });

      const result = await runDoctor({ runtimeStore, flags: unboundFlags(), projectId: undefined });

      expect(result.closeout.sessionId).toBe("session_unbound_newer");
    });

    it.todo("reports both halves of the session to an unbound doctor once an operator decides it may see project rows");
  });

  it("does not count its own earlier read receipt as governed work", async () => {
    const runtimeStore = storeWithObservedLoad({ work: false });
    runtimeStore.appendReceipt(createReceipt({
      id: "00000000-0000-4000-8000-000000000002",
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      sessionId: SESSION,
      toolName: "hub_skill_doctor",
      riskLevel: "read",
      status: "executed",
      completedAt: WORK_AT,
      input: { repoRoot: "/tmp/whatever", activeSkillCount: 1 }
    }));

    const result = await runDoctor({
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-doctor-self-home-"), repoRoot: makeTempDir("serai-doctor-self-repo-"), surface: "codex" }
    });

    // Running the doctor twice in one session must not make the first run look like the work that
    // followed the load.
    expect(result.closeout.facts[0]).toMatchObject({ slug: SLUG, workAfterLoadCount: 0 });
    expect(result.closeout.lines[0]).toContain("governed work followed 0×");
  });

  it("lets --session override the harness default", async () => {
    const runtimeStore = storeWithObservedLoad();
    // A newer session for the same actor/surface: the ledger default would pick THIS one.
    runtimeStore.appendHookEvent({
      id: "hook_load_session_newer",
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      actorId: ACTOR,
      surface: "codex",
      sessionId: "session_newer",
      eventName: "SessionStart",
      decision: "record",
      reason: "fixture",
      createdAt: "2026-09-12T03:30:00.000Z",
      metadata: { loadedSkillNames: ["serai-codex-fleet"] }
    });

    const defaulted = await runDoctor({
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-doctor-default-home-"), repoRoot: makeTempDir("serai-doctor-default-repo-"), surface: "codex" }
    });
    expect(defaulted.closeout.sessionId).toBe("session_newer");

    const pinned = await runDoctor({
      runtimeStore,
      flags: {
        homeDir: makeTempDir("serai-doctor-pinned-home-"),
        repoRoot: makeTempDir("serai-doctor-pinned-repo-"),
        surface: "codex",
        session: SESSION
      }
    });
    expect(pinned.closeout.sessionId).toBe(SESSION);
    expect(pinned.closeout.facts.map((fact) => fact.slug)).toEqual([SLUG]);
  });

  it("names --session when the ledger resolves no session for this actor", async () => {
    const runtimeStore = new InMemoryHubStore({ ...createDemoDataset(), hookEvents: [] } as HubDataset);

    const result = await runDoctor({
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-doctor-none-home-"), repoRoot: makeTempDir("serai-doctor-none-repo-"), surface: "codex" }
    });

    expect(result.closeout).toEqual({ sessionId: null, facts: [], lines: [NO_SESSION_LINE] });
  });

  it("reports an explicitly named session the ledger has never seen as carrying no loads", async () => {
    const result = await runDoctor({
      runtimeStore: new InMemoryHubStore({ ...createDemoDataset(), hookEvents: [] } as HubDataset),
      flags: {
        homeDir: makeTempDir("serai-doctor-unknown-home-"),
        repoRoot: makeTempDir("serai-doctor-unknown-repo-"),
        session: "session_never_recorded"
      }
    });

    // A session with no hook event has no load boundary, so the honest answer is "none loaded" —
    // never the "no session resolved" sentinel, which would hide that --session WAS honoured.
    expect(result.closeout.sessionId).toBe("session_never_recorded");
    expect(result.closeout.facts).toEqual([]);
    expect(result.closeout.lines).toEqual(["skills: none loaded in this session"]);
  });

  it("rejects a surface that is not a real agent surface", async () => {
    await expect(runDoctor({
      runtimeStore: storeWithObservedLoad(),
      flags: {
        homeDir: makeTempDir("serai-doctor-badsurface-home-"),
        repoRoot: makeTempDir("serai-doctor-badsurface-repo-"),
        surface: "not-a-surface"
      }
    })).rejects.toThrow(/Unknown surface "not-a-surface"/);
  });
});

describe("hub skill doctor — the read receipt attests to the closeout", () => {
  it("hashes a different output when the facts change and the findings do not", async () => {
    const repoRoot = makeTempDir("serai-doctor-hash-repo-");

    const withWork = await runDoctor({
      runtimeStore: storeWithObservedLoad(),
      flags: { homeDir: makeTempDir("serai-doctor-hash-a-home-"), repoRoot, surface: "codex" }
    });
    const withoutWork = await runDoctor({
      runtimeStore: storeWithObservedLoad({ work: false }),
      flags: { homeDir: makeTempDir("serai-doctor-hash-b-home-"), repoRoot, surface: "codex" }
    });

    // Same catalog, same repo root: findings and advisories are identical by construction, and the
    // session id is the same. Only the per-slug facts differ — so only the closeout can move the hash.
    expect(JSON.stringify(withoutWork.findings)).toBe(JSON.stringify(withWork.findings));
    expect(JSON.stringify(withoutWork.advisories)).toBe(JSON.stringify(withWork.advisories));
    expect(withoutWork.closeout.sessionId).toBe(withWork.closeout.sessionId);
    expect(withoutWork.receipt.outputHash).not.toBe(withWork.receipt.outputHash);
  });

  it("writes exactly one receipt and no other row of any kind", async () => {
    const runtimeStore = storeWithObservedLoad();
    const before = rowCounts(runtimeStore);
    const beforeReceipts = before.receipts;
    expect(typeof beforeReceipts).toBe("number");

    const result = await runDoctor({
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-doctor-rows-home-"), repoRoot: makeTempDir("serai-doctor-rows-repo-"), surface: "codex" }
    });

    expect(result.receipt.toolName).toBe("hub_skill_doctor");
    expect(result.receipt.riskLevel).toBe("read");
    expect(rowCounts(runtimeStore)).toEqual({ ...before, receipts: Number(beforeReceipts) + 1 });
  });
});

describe("hub skill doctor — delegation parity", () => {
  it("`hub skill doctor` returns the same JSON as `hub skill-doctor` once minted ids are normalised", async () => {
    const repoRoot = makeTempDir("serai-doctor-parity-repo-");
    const homeDir = makeTempDir("serai-doctor-parity-home-");

    const viaParent = await runDoctor({
      command: "skill:doctor",
      runtimeStore: storeWithObservedLoad(),
      flags: { homeDir, repoRoot, surface: "codex" },
      argv: ["skill", "doctor"]
    });
    const viaDashed = await runDoctor({
      command: "skill-doctor",
      runtimeStore: storeWithObservedLoad(),
      flags: { homeDir, repoRoot, surface: "codex" },
      argv: ["skill-doctor"]
    });

    expect(JSON.stringify(viaParent.closeout)).toBe(JSON.stringify(viaDashed.closeout));
    expect(viaParent.receipt.outputHash).toBe(viaDashed.receipt.outputHash);
    // The receipt id is minted per call and both hashes are salted with it; everything else must
    // be byte-identical.
    const normalise = (value: unknown): string =>
      JSON.stringify(value).replaceAll(/"(id|requestHash|receiptHash)":"[^"]+"/g, '"$1":"<minted>"');
    expect(normalise(viaParent)).toBe(normalise(viaDashed));
  });
});

describe("hub skill doctor — starved-repair alarm", () => {
  const SUPABASE_ENV = ["SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SERAI_SCHEMA_V2_WRITES", "SERAI_RUNTIME_MODE"] as const;
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  /** A credential-free local runtime: outcome events are always in its snapshot. */
  function localRuntimeEnv(): void {
    for (const name of SUPABASE_ENV) vi.stubEnv(name, "");
  }

  /** A demo store with no ratings and one repair of the bootstrap skill, repaired ten days ago. */
  function storeWithAwaitingRepair(): { store: InMemoryHubStore; skillId: string } {
    const dataset = createDemoDataset();
    dataset.skillOutcomeEvents = [];
    const skill = dataset.skills.find((item) => item.name === SLUG);
    if (!skill) throw new Error("the demo catalog carries the bootstrap skill");
    const repairedAt = new Date(Date.parse(NOW) - 10 * 24 * 60 * 60 * 1000).toISOString();
    dataset.skillImprovements = [{
      id: "skill_improve_doctor_drought",
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      skillId: skill.id,
      skillName: skill.name,
      sources: [{
        kind: "low-effectiveness",
        detail: "recorded outcomes indicate review is needed (misled 3, stale 1)",
        verification: { checkedAt: repairedAt, result: "pending-outcome-window", detail: "awaiting ratings", pendingUntil: NOW }
      }],
      verdict: null,
      status: "resolved",
      resolvedAt: repairedAt,
      createdAt: repairedAt,
      updatedAt: repairedAt
    }];
    return { store: new InMemoryHubStore(dataset), skillId: skill.id };
  }

  it("warns when a repair awaiting confirmation got no rating in seven days, and the receipt attests to it", async () => {
    localRuntimeEnv();
    const repoRoot = makeTempDir("serai-doctor-drought-repo-");
    const dry = await runDoctor({
      runtimeStore: storeWithAwaitingRepair().store,
      flags: { homeDir: makeTempDir("serai-doctor-drought-home-"), repoRoot, surface: "codex" }
    });

    expect(dry.ratingDrought).toMatchObject({ status: "drought", awaitingRepairs: 1, ratingsInWindow: 0 });
    expect(dry.ratingDrought.message).toMatch(new RegExp(`^skill ratings: 1 repaired skill\\(s\\) await confirmation with no rating in 7 days — ${SLUG} \\(repaired `));

    const { store: rated, skillId } = storeWithAwaitingRepair();
    rated.appendSkillOutcomeEvent({
      id: "skill_outcome_doctor_drought",
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      skillId,
      outcome: "neutral",
      recordedAt: WORK_AT,
      sessionId: SESSION,
      inferred: false,
      createdAt: WORK_AT
    });
    const healthy = await runDoctor({
      runtimeStore: rated,
      flags: { homeDir: makeTempDir("serai-doctor-drought-rated-home-"), repoRoot, surface: "codex" }
    });

    expect(healthy.ratingDrought).toMatchObject({ status: "ok", ratingsInWindow: 1 });
    expect(healthy.ratingDrought.message).toBeUndefined();
    // Same findings and closeout section: only the alarm's verdict can move the attested hash.
    expect(JSON.stringify(healthy.findings)).toBe(JSON.stringify(dry.findings));
    expect(JSON.stringify(healthy.closeout)).toBe(JSON.stringify(dry.closeout));
    expect(healthy.receipt.outputHash).not.toBe(dry.receipt.outputHash);
  });

  it("attests the same output for the same state a minute later: the window start is not hashed (review D7)", async () => {
    localRuntimeEnv();
    const { store } = storeWithAwaitingRepair();
    const flags = () => ({ homeDir: makeTempDir("serai-doctor-d7-home-"), repoRoot: makeTempDir("serai-doctor-d7-repo-"), surface: "codex" });
    const repoRoot = makeTempDir("serai-doctor-d7-shared-repo-");

    const first = await runDoctor({ runtimeStore: store, flags: { ...flags(), repoRoot } });
    vi.setSystemTime(new Date(Date.parse(NOW) + 60_000));
    const second = await runDoctor({ runtimeStore: store, flags: { ...flags(), repoRoot } });

    expect(second.ratingDrought.since).not.toBe(first.ratingDrought.since);
    expect(second.receipt.outputHash).toBe(first.receipt.outputHash);
  });

  it("answers unknown on a Supabase runtime that does not load outcome events", async () => {
    localRuntimeEnv();
    vi.stubEnv("SUPABASE_URL", "https://fixture.supabase.test");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx");

    const result = await runDoctor({
      runtimeStore: storeWithAwaitingRepair().store,
      flags: { homeDir: makeTempDir("serai-doctor-v2off-home-"), repoRoot: makeTempDir("serai-doctor-v2off-repo-"), surface: "codex" }
    });

    expect(result.ratingDrought.status).toBe("unknown");
    expect(result.ratingDrought.message).toMatch(/SERAI_SCHEMA_V2_WRITES is off/);
  });

  it("stays idle on the demo hub, where no repair awaits confirmation", async () => {
    localRuntimeEnv();
    const result = await runDoctor({
      runtimeStore: storeWithObservedLoad(),
      flags: { homeDir: makeTempDir("serai-doctor-idle-home-"), repoRoot: makeTempDir("serai-doctor-idle-repo-"), surface: "codex" }
    });

    expect(result.ratingDrought.status).toBe("idle");
    expect(result.ratingDrought.message).toBeUndefined();
  });
});

describe("printHuman — skill doctor", () => {
  it.each(["skill-doctor", "skill:doctor"])("prints the closeout lines after the findings for %s", (label) => {
    const lines: string[] = [];
    printHuman(label, {
      findings: [{ skillId: "skill_1", kind: "missing-path", detail: "names docs/gone.md", evidence: "docs/gone.md" }],
      advisories: [{ kind: "description-budget", detail: "3 descriptions over budget" }],
      closeout: {
        sessionId: SESSION,
        facts: [],
        lines: [`${SLUG}: loaded 1× · governed work followed 1× · contradicted 0×`]
      },
      receipt: { id: "rcpt_doctor" }
    }, (line) => lines.push(line));

    expect(lines[0]).toBe("skill doctor: 1 staleness finding");
    expect(lines[1]).toContain("skill_1 [missing-path] names docs/gone.md — docs/gone.md");
    const advisoryIndex = lines.findIndex((line) => line.startsWith("! advisory"));
    const closeoutIndex = lines.findIndex((line) => line.startsWith(SLUG));
    expect(advisoryIndex).toBeGreaterThan(0);
    expect(closeoutIndex).toBeGreaterThan(advisoryIndex);
    expect(lines.at(-1)).toBe("receipt: rcpt_doctor");
  });

  it("prints the rating-drought warning after the closeout lines, and nothing for a healthy hub", () => {
    const warned: string[] = [];
    printHuman("skill-doctor", {
      findings: [],
      advisories: [],
      closeout: { sessionId: SESSION, facts: [], lines: [`${SLUG}: loaded 1× · governed work followed 1× · contradicted 0×`] },
      ratingDrought: { status: "drought", message: "skill ratings: none in 7 days (fixture)" },
      receipt: { id: "rcpt_doctor" }
    }, (line) => warned.push(line));
    expect(warned.slice(-2)).toEqual(["! skill ratings: none in 7 days (fixture)", "receipt: rcpt_doctor"]);

    const healthy: string[] = [];
    printHuman("skill-doctor", {
      findings: [],
      advisories: [],
      closeout: { sessionId: SESSION, facts: [], lines: [] },
      ratingDrought: { status: "ok" }
    }, (line) => healthy.push(line));
    expect(healthy).toEqual(["skill doctor: 0 staleness findings"]);
  });

  it("prints the no-session sentinel rather than nothing when no session resolved", () => {
    const lines: string[] = [];
    printHuman("skill-doctor", {
      findings: [],
      advisories: [],
      closeout: { sessionId: null, facts: [], lines: [NO_SESSION_LINE] }
    }, (line) => lines.push(line));

    expect(lines).toEqual(["skill doctor: 0 staleness findings", NO_SESSION_LINE]);
  });
});

describe("skill-doctor skill readership", () => {
  const PRIVATE_SKILL_ID = "skill_cli_private_doctor";
  const MISSING_TOOL = "hub_private_runbook_missing_tool";

  function storeWithPrivateSkill(): InMemoryHubStore {
    const dataset = createDemoDataset();
    dataset.skills.push(createSkillCandidate({
      id: PRIVATE_SKILL_ID,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      name: "Private Doctor Runbook",
      description: "Owner-only procedure whose findings must not be shown to another seat.",
      triggerReason: "Private doctor task.",
      draftContent: `# Private Doctor Runbook\n\nCall ${MISSING_TOOL} before anything else.`,
      status: "active",
      origin: "agent"
    }));
    dataset.resourceMarkings.push(createResourceMarking({
      workspaceId: WS,
      projectId: PROJECT,
      resourceKind: "skill",
      resourceId: PRIVATE_SKILL_ID,
      audience: "seat-private",
      seatOwnerId: "user_avenox",
      createdBy: ACTOR
    }));
    return new InMemoryHubStore(dataset);
  }

  const doctorFor = async (runtimeStore: InMemoryHubStore, actorId: string) =>
    await handleSkillsCommand(input({ runtimeStore, actorId })) as DoctorPayload;

  it("reports no findings for another seat's private skill and still reports them to its owner", async () => {
    const runtimeStore = storeWithPrivateSkill();
    const ownerFindings = (await doctorFor(runtimeStore, ACTOR)).findings as Array<{ skillId: string }>;
    expect(ownerFindings.some((finding) => finding.skillId === PRIVATE_SKILL_ID)).toBe(true);

    const readerReport = await doctorFor(runtimeStore, "agent_readonly");
    expect((readerReport.findings as Array<{ skillId: string }>).some((finding) => finding.skillId === PRIVATE_SKILL_ID)).toBe(false);
    expect(JSON.stringify(readerReport.findings)).not.toContain(MISSING_TOOL);
  });

  const SHARED_SKILL_ID = "skill_cli_shared_doctor";
  const SHARED_MISSING_TOOL = "hub_shared_runbook_missing_tool";

  function storeWithPrivateAndSharedRepairs(): InMemoryHubStore {
    const runtimeStore = storeWithPrivateSkill();
    const dataset = runtimeStore.snapshot();
    dataset.skills.push(createSkillCandidate({
      id: SHARED_SKILL_ID,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      name: "Shared Doctor Runbook",
      description: "Workspace-shared procedure every seat may read.",
      triggerReason: "Shared doctor task.",
      draftContent: `# Shared Doctor Runbook\n\nCall ${SHARED_MISSING_TOOL} before anything else.`,
      status: "active",
      origin: "agent"
    }));
    dataset.resourceMarkings.push(createResourceMarking({
      workspaceId: WS,
      projectId: PROJECT,
      resourceKind: "skill",
      resourceId: SHARED_SKILL_ID,
      audience: "workspace-shared",
      seatOwnerId: "user_avenox",
      createdBy: ACTOR
    }));
    // A repair awaiting confirmation on each skill, older than the rating window, with no rating.
    const repairedAt = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
    const awaitingRepair = (skillId: string, skillName: string): SkillImprovementRecommendation => ({
      id: `skill_improve_${skillId}`,
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      skillId,
      skillName,
      sources: [{
        kind: "low-effectiveness",
        detail: "recorded outcomes indicate review is needed",
        verification: { checkedAt: repairedAt, result: "pending-outcome-window", detail: "Awaiting outcomes." }
      }],
      verdict: null,
      status: "resolved",
      resolvedAt: repairedAt,
      createdAt: repairedAt,
      updatedAt: repairedAt
    } as SkillImprovementRecommendation);
    dataset.skillOutcomeEvents = [];
    dataset.skillImprovements = [
      awaitingRepair(PRIVATE_SKILL_ID, "Private Doctor Runbook"),
      awaitingRepair(SHARED_SKILL_ID, "Shared Doctor Runbook")
    ];
    return runtimeStore;
  }

  type DroughtPayload = DoctorPayload & { ratingDrought: { starvedRepairs: Array<{ skillId: string }> } };

  it("still reports a readable skill's findings to another seat", async () => {
    const readerReport = await doctorFor(storeWithPrivateAndSharedRepairs(), "agent_readonly");
    const readerFindings = readerReport.findings as Array<{ skillId: string }>;
    expect(readerFindings.some((finding) => finding.skillId === SHARED_SKILL_ID)).toBe(true);
    expect(readerFindings.some((finding) => finding.skillId === PRIVATE_SKILL_ID)).toBe(false);
  });

  it("names a starved repair on another seat's private skill to its owner only", async () => {
    const runtimeStore = storeWithPrivateAndSharedRepairs();
    const owner = await doctorFor(runtimeStore, ACTOR) as DroughtPayload;
    expect(owner.ratingDrought.status).toBe("drought");
    expect(owner.ratingDrought.awaitingRepairs).toBe(2);
    expect(owner.ratingDrought.starvedRepairs.map((repair) => repair.skillId).sort()).toEqual([PRIVATE_SKILL_ID, SHARED_SKILL_ID]);

    const reader = await doctorFor(runtimeStore, "agent_readonly") as DroughtPayload;
    expect(reader.ratingDrought.status).toBe("drought");
    expect(reader.ratingDrought.awaitingRepairs).toBe(1);
    expect(reader.ratingDrought.starvedRepairs.map((repair) => repair.skillId)).toEqual([SHARED_SKILL_ID]);
    expect(reader.ratingDrought.message).toContain("Shared Doctor Runbook");
    expect(JSON.stringify(reader.ratingDrought)).not.toContain("Private Doctor Runbook");
    expect(JSON.stringify(reader.ratingDrought)).not.toContain(PRIVATE_SKILL_ID);
  });

  it("attests the count of skills it analysed for this actor, not every stored skill", async () => {
    // The receipt input is the repo root plus a skill count. Removing a skill the actor cannot
    // load must leave that input unchanged; removing one it can load must change it.
    const withPrivate = storeWithPrivateAndSharedRepairs();
    const withoutPrivate = storeWithPrivateAndSharedRepairs();
    const stored = withoutPrivate.snapshot();
    stored.skills = stored.skills.filter((skill) => skill.id !== PRIVATE_SKILL_ID);
    const inputHash = async (runtimeStore: InMemoryHubStore, actorId: string) =>
      (await doctorFor(runtimeStore, actorId)).receipt.inputHash;

    expect(await inputHash(withPrivate, "agent_readonly")).toBe(await inputHash(withoutPrivate, "agent_readonly"));
    expect(await inputHash(withPrivate, ACTOR)).not.toBe(await inputHash(withoutPrivate, ACTOR));
  });
});
