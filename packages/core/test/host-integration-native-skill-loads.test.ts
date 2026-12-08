import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import { persistHookEvaluationOnHostStore, persistNativeSkillLoads } from "../src/host-integration.js";
import { createReceipt } from "../src/receipt.js";
import { resolveSkillForUse } from "../src/skill-resolution.js";
import { applySkillOutcomesToDataset, recordSkillLifecycleReuseOnStore } from "../src/skill-forge.js";
import { createReceiptLinkedSkillApplicationCheckpoint } from "../src/skill-attribution.js";
import { createSkillCandidate, slugifySkillName } from "../src/skills.js";
import { InMemoryHubStore } from "../src/store.js";
import type { HookEventRecord, SkillAttributionEvent } from "../src/types.js";

// W0-4 (autoskill-0912). The hub could NAME the skills a Claude Code session loaded well enough to
// prefill a rating command and simultaneously could not admit that they were loaded: the hint
// feedback writer returns at `offeredHints.size === 0`, so a natively loaded skill minted no load
// row and `skill-apply` threw `no prior load`. These tests pin the native load ledger that closes
// that gap — and pin, just as hard, that it mints NOTHING ELSE.

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "claude-code" as const
};

const BOOTSTRAP_SLUG = "serai-agent-bootstrap";
const FORGE_SLUG = "serai-skill-forge";

/**
 * Resolve a skill by SLUG, never by fixture id. The slug is the contract the agent and the writer
 * both speak; the demo dataset's ids are fixture detail that a rename would rot.
 */
function skillIdFor(store: InMemoryHubStore, slug: string): string {
  const skill = store.snapshot().skills.find((item) => slugifySkillName(item.name) === slug);
  if (!skill) throw new Error(`dataset has no skill for slug ${slug}`);
  return skill.id;
}

function loadRowsFor(store: InMemoryHubStore, slug: string): SkillAttributionEvent[] {
  const skillId = skillIdFor(store, slug);
  return store.snapshot().skillAttributionEvents.filter(
    (event) => event.skillId === skillId && event.eventKind === "load"
  );
}

/**
 * Persist one native-load-bearing hook event. Deliberately goes through the real
 * `persistHookEvaluationOnHostStore` spine rather than calling the writer directly, so the
 * ordering against the offer path (which runs first and mints its own load row) is exercised.
 */
function persistNativeLoad(
  store: InMemoryHubStore,
  sessionId: string,
  loadedSkillNames: string[],
  eventName: "UserPromptSubmit" | "Stop" | "PreCompact" | "PostToolUse" = "UserPromptSubmit"
) {
  const evaluation = evaluateHookEvent(store.snapshot(), {
    ...scope,
    sessionId,
    eventName,
    ...(eventName === "PostToolUse" ? { toolName: "Bash", toolInput: { command: "pnpm test" } } : {}),
    loadedSkillNames
  });
  return persistHookEvaluationOnHostStore({ store, evaluation, ...scope, sessionId });
}

/** A persisted UserPromptSubmit carrying rendered skill hints — the OFFER half of the funnel. */
function offerHint(store: InMemoryHubStore, sessionId: string, hint: { skillId: string; slug: string }): void {
  const event: HookEventRecord = {
    id: `he_offer_${sessionId}_${hint.slug}`,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    actorId: scope.actorId,
    surface: scope.surface,
    sessionId,
    eventName: "UserPromptSubmit",
    decision: "allow",
    reason: "offered skill hints",
    createdAt: new Date().toISOString(),
    metadata: {
      skillHints: [{
        name: hint.slug,
        skillId: hint.skillId,
        slug: hint.slug,
        why: "trigger-match",
        loadPath: `.agents/skills/${hint.slug}`,
        score: 3,
        suggestionKey: `coach:skill-match:${hint.skillId}:intentA`
      }]
    }
  };
  store.appendHookEvent(event);
}

describe("persistNativeSkillLoads", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-12T09:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("minting", () => {
    it("mints exactly one load row for a natively loaded skill with zero persisted offers", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const persisted = persistNativeLoad(store, "sess_native_only", [BOOTSTRAP_SLUG]);

      // Guard the premise: this session offered nothing, so the offer path cannot be what minted.
      expect(store.snapshot().skillAttributionEvents.filter((event) => event.eventKind === "offer")).toEqual([]);
      expect(persisted.event.metadata?.skillHints ?? []).toEqual([]);

      const rows = loadRowsFor(store, BOOTSTRAP_SLUG);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        eventKind: "load",
        evidenceClass: "hook_observed_load",
        // `skill_attribution_source_kind` is a Postgres ENUM, so the native origin rides metadata
        // rather than a new union value that would need an `alter type` migration.
        sourceKind: "hook_event",
        polarity: "neutral",
        sessionId: "sess_native_only",
        workspaceId: scope.workspaceId,
        projectId: scope.projectId
      });
      expect(rows[0]?.metadata).toMatchObject({
        nativeLoad: true,
        offered: false,
        slug: BOOTSTRAP_SLUG,
        actorId: scope.actorId,
        surface: scope.surface
      });
      expect(rows[0]?.metadata?.loadPath).toContain(BOOTSTRAP_SLUG);
    });

    it("pins the row's occurredAt to the observing hook event, not the wall clock", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const persisted = persistNativeLoad(store, "sess_native_time", [BOOTSTRAP_SLUG]);
      expect(loadRowsFor(store, BOOTSTRAP_SLUG)[0]?.occurredAt).toBe(persisted.event.createdAt);
    });

    // LOADREG-F12 (probe 5e144c8c): the load row carried the observing Stop's time (13:03:41Z), not
    // the Skill PostToolUse that loaded the skill (13:03:32Z), so projections ordering load against
    // work could see "work before load".
    describe("load time (LOADREG-F12)", () => {
      function skillToolThenStop(store: InMemoryHubStore, sessionId: string) {
        const skillCall = evaluateHookEvent(store.snapshot(), {
          ...scope,
          sessionId,
          eventName: "PostToolUse",
          toolName: "Skill",
          toolInput: { skill: FORGE_SLUG },
          toolOutput: { content: "loaded" }
        });
        persistHookEvaluationOnHostStore({ store, evaluation: skillCall, ...scope, sessionId });
        vi.setSystemTime(new Date("2026-09-12T09:00:09.000Z"));
        const stop = evaluateHookEvent(store.snapshot(), { ...scope, sessionId, eventName: "Stop" });
        persistHookEvaluationOnHostStore({ store, evaluation: stop, ...scope, sessionId });
        return { skillCall, stop };
      }

      it("stamps the load row with the first observing tool event, not the Stop", () => {
        const store = new InMemoryHubStore(createDemoDataset());
        const { skillCall, stop } = skillToolThenStop(store, "sess_native_first_seen");

        expect(Date.parse(skillCall.event.createdAt)).toBeLessThan(Date.parse(stop.event.createdAt));
        const rows = loadRowsFor(store, FORGE_SLUG);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.occurredAt).toBe(skillCall.event.createdAt);
        expect(stop.event.metadata?.nativeSkillLoads).toEqual({ minted: [FORGE_SLUG], alreadyRecorded: 0, unresolved: 0 });
      });

      it("re-derives the same row (same id and sourceHash) when the same Stop evaluation is replayed", () => {
        const store = new InMemoryHubStore(createDemoDataset());
        const { stop } = skillToolThenStop(store, "sess_native_replay");
        const [original] = loadRowsFor(store, FORGE_SLUG);
        expect(original).toBeDefined();

        // The replay a hidden window would produce: the same evaluation against a store that cannot
        // see the row it already wrote.
        const hidden = structuredClone(store.snapshot());
        hidden.skillAttributionEvents = hidden.skillAttributionEvents.filter((event) => event.id !== original!.id);
        const replayStore = new InMemoryHubStore(hidden);
        const replay = persistNativeSkillLoads({ store: replayStore, evaluation: stop, ...scope, sessionId: "sess_native_replay" });

        expect(replay.minted.map((entry) => entry.slug)).toEqual([FORGE_SLUG]);
        const [replayed] = loadRowsFor(replayStore, FORGE_SLUG);
        expect(replayed).toMatchObject({ id: original!.id, sourceHash: original!.sourceHash, occurredAt: original!.occurredAt });

        // And against the store that holds it, the replay is a no-op.
        expect(persistNativeSkillLoads({ store, evaluation: stop, ...scope, sessionId: "sess_native_replay" }))
          .toEqual({ minted: [], alreadyRecorded: 1, unresolvedNativeLoads: 0 });
        expect(loadRowsFor(store, FORGE_SLUG)).toHaveLength(1);
      });

      it("never stamps a time later than the observing event", () => {
        const store = new InMemoryHubStore(createDemoDataset());
        const persisted = persistNativeLoad(store, "sess_native_same_event", [FORGE_SLUG], "Stop");
        expect(loadRowsFor(store, FORGE_SLUG)[0]?.occurredAt).toBe(persisted.event.createdAt);
      });

      it("ignores an earlier report of the slug by another actor or surface in the same session id", () => {
        const store = new InMemoryHubStore(createDemoDataset());
        store.appendHookEvent({
          id: "he_other_actor_load",
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
          scope: "project",
          actorId: "agent_readonly",
          surface: scope.surface,
          sessionId: "sess_native_scoped",
          eventName: "PostToolUse",
          decision: "record",
          reason: "fixture",
          createdAt: "2026-09-12T08:00:00.000Z",
          metadata: { loadedSkillNames: [FORGE_SLUG] }
        });
        const persisted = persistNativeLoad(store, "sess_native_scoped", [FORGE_SLUG], "Stop");
        expect(loadRowsFor(store, FORGE_SLUG)[0]?.occurredAt).toBe(persisted.event.createdAt);
      });
    });

    it("mints one row per distinct loaded slug", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      persistNativeLoad(store, "sess_native_two", [BOOTSTRAP_SLUG, FORGE_SLUG]);

      expect(loadRowsFor(store, BOOTSTRAP_SLUG)).toHaveLength(1);
      expect(loadRowsFor(store, FORGE_SLUG)).toHaveLength(1);
    });

    it.each(["UserPromptSubmit", "Stop", "PreCompact"] as const)("mints on the %s path", (eventName) => {
      const store = new InMemoryHubStore(createDemoDataset());
      persistNativeLoad(store, `sess_native_${eventName}`, [BOOTSTRAP_SLUG], eventName);
      expect(loadRowsFor(store, BOOTSTRAP_SLUG)).toHaveLength(1);
    });

    it("mints nothing on an event whose loaded set is not a session-level report (PostToolUse)", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      persistNativeLoad(store, "sess_native_posttool", [BOOTSTRAP_SLUG], "PostToolUse");
      expect(loadRowsFor(store, BOOTSTRAP_SLUG)).toEqual([]);
    });

    it("surfaces the counts on the evaluation instead of discarding them", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const persisted = persistNativeLoad(
        store,
        "sess_native_counts_stamped",
        [BOOTSTRAP_SLUG, "operator-private-runbook"]
      );

      expect(persisted.event.metadata?.nativeSkillLoads).toEqual({
        minted: [BOOTSTRAP_SLUG],
        alreadyRecorded: 0,
        unresolved: 1
      });
    });

    it("stamps nothing when there was nothing to say", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const persisted = persistNativeLoad(store, "sess_native_quiet", []);
      expect(persisted.event.metadata?.nativeSkillLoads).toBeUndefined();
    });
  });

  describe("idempotency", () => {
    it("does not re-mint on a second UserPromptSubmit in the same session", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      persistNativeLoad(store, "sess_native_idem", [BOOTSTRAP_SLUG]);
      vi.setSystemTime(new Date("2026-09-12T09:05:00.000Z"));
      persistNativeLoad(store, "sess_native_idem", [BOOTSTRAP_SLUG]);

      expect(loadRowsFor(store, BOOTSTRAP_SLUG)).toHaveLength(1);
    });

    it("re-mints for a DIFFERENT session, because the row is keyed on (session, actor, skill)", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      persistNativeLoad(store, "sess_native_a", [BOOTSTRAP_SLUG]);
      persistNativeLoad(store, "sess_native_b", [BOOTSTRAP_SLUG]);

      expect(loadRowsFor(store, BOOTSTRAP_SLUG).map((event) => event.sessionId).sort())
        .toEqual(["sess_native_a", "sess_native_b"]);
    });

    it("reports the skipped slug as alreadyRecorded rather than silently dropping it", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const first = persistNativeLoad(store, "sess_native_counts", [BOOTSTRAP_SLUG]);
      expect(first).toBeDefined();

      const second = evaluateHookEvent(store.snapshot(), {
        ...scope,
        sessionId: "sess_native_counts",
        eventName: "UserPromptSubmit",
        loadedSkillNames: [BOOTSTRAP_SLUG]
      });
      const result = persistNativeSkillLoads({
        store,
        evaluation: second,
        ...scope,
        sessionId: "sess_native_counts"
      });
      expect(result).toEqual({ minted: [], alreadyRecorded: 1, unresolvedNativeLoads: 0 });
    });
  });

  // LOAD-REGRESSION-0925 (live, session 5e6770a2): the orchestrator EDITED two lane SKILL.md files at
  // 2026-09-24 15:43Z. The PostToolUse capture recorded both edits as `skill_body_read` loads, so the
  // next UserPromptSubmit minted a phantom load row per slug; the session's genuine `Skill`-tool load
  // at 2026-09-25 03:12Z then counted as `alreadyRecorded` against the phantom and never got a row.
  describe("authoring a SKILL.md is not a load", () => {
    it("mints at the genuine load after Read/Edit rather than at the authoring read", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const sessionId = "sess_authoring_read_then_native";
      persistPostToolUse(store, sessionId, "Read", { file_path: `.agents/skills/${FORGE_SLUG}/SKILL.md` });
      vi.setSystemTime(new Date("2026-09-12T09:01:00.000Z"));
      persistPostToolUse(store, sessionId, "Edit", { file_path: `.agents/skills/${FORGE_SLUG}/SKILL.md`, old_string: "a", new_string: "b" });
      vi.setSystemTime(new Date("2026-09-12T09:04:00.000Z"));
      const genuine = persistPostToolUse(store, sessionId, "Skill", { skill: FORGE_SLUG });
      vi.setSystemTime(new Date("2026-09-12T09:06:00.000Z"));
      persistNativeLoad(store, sessionId, []);
      expect(loadRowsFor(store, FORGE_SLUG)).toHaveLength(1);
      expect(loadRowsFor(store, FORGE_SLUG)[0]?.occurredAt).toBe(genuine.event.createdAt);
    });

    function persistPostToolUse(
      store: InMemoryHubStore,
      sessionId: string,
      toolName: string,
      toolInput: Record<string, unknown>
    ) {
      const evaluation = evaluateHookEvent(store.snapshot(), {
        ...scope,
        sessionId,
        eventName: "PostToolUse",
        toolName,
        toolInput,
        toolOutput: { content: "ok" }
      });
      return persistHookEvaluationOnHostStore({ store, evaluation, ...scope, sessionId });
    }

    it("mints no load row for a session that only edited the skill's body", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      persistPostToolUse(store, "sess_authoring_only", "Edit", {
        file_path: `/lane/.agents/skills/${FORGE_SLUG}/SKILL.md`,
        old_string: "a",
        new_string: "b"
      });
      vi.setSystemTime(new Date("2026-09-12T09:01:00.000Z"));
      const prompt = persistNativeLoad(store, "sess_authoring_only", []);

      expect(loadRowsFor(store, FORGE_SLUG)).toEqual([]);
      expect(prompt.event.metadata?.nativeSkillLoads).toBeUndefined();
    });

    it("records the later genuine load at its own boundary instead of folding it into the edit", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      persistPostToolUse(store, "sess_authoring_then_load", "Write", {
        file_path: `/home/u/.claude/skills/${FORGE_SLUG}/SKILL.md`,
        content: "---"
      });
      vi.setSystemTime(new Date("2026-09-12T09:01:00.000Z"));
      persistNativeLoad(store, "sess_authoring_then_load", []);

      vi.setSystemTime(new Date("2026-09-12T11:30:00.000Z"));
      const genuine = persistNativeLoad(store, "sess_authoring_then_load", [FORGE_SLUG]);

      const rows = loadRowsFor(store, FORGE_SLUG);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.occurredAt).toBe(genuine.event.createdAt);
      expect(rows[0]?.metadata).toMatchObject({ nativeLoad: true, slug: FORGE_SLUG });
      expect(genuine.event.metadata?.nativeSkillLoads).toEqual({ minted: [FORGE_SLUG], alreadyRecorded: 0, unresolved: 0 });
    });

    // LOADREG-F8: the capture saw only Claude Code's tools, so a Hermes or Codex session that
    // loaded a skill minted nothing. Both now mint one native load row at the next Stop.
    it.each([
      ["hermes", "skill_view", { name: FORGE_SLUG }],
      ["hermes", "terminal", { command: `cat .agents/skills/${FORGE_SLUG}/SKILL.md` }],
      ["codex", "exec_command", { cmd: `cat ~/.codex/skills/${FORGE_SLUG}/SKILL.md` }],
      ["codex", "shell", { command: ["bash", "-lc", `sed -n 1,80p .agents/skills/${FORGE_SLUG}/SKILL.md`] }]
    ] as const)("mints one load row for a %s %s load at the next Stop", (surface, toolName, toolInput) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const surfaceScope = { ...scope, surface };
      const sessionId = `sess_${surface}_${toolName}_load`;
      const postToolUse = evaluateHookEvent(store.snapshot(), {
        ...surfaceScope,
        sessionId,
        eventName: "PostToolUse",
        toolName,
        toolInput,
        toolOutput: { content: "ok" }
      });
      persistHookEvaluationOnHostStore({ store, evaluation: postToolUse, ...surfaceScope, sessionId });
      expect(postToolUse.event.metadata?.loadedSkillNames).toEqual([FORGE_SLUG]);

      vi.setSystemTime(new Date("2026-09-12T09:01:00.000Z"));
      const stop = evaluateHookEvent(store.snapshot(), { ...surfaceScope, sessionId, eventName: "Stop" });
      const persisted = persistHookEvaluationOnHostStore({ store, evaluation: stop, ...surfaceScope, sessionId });

      const rows = loadRowsFor(store, FORGE_SLUG);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.metadata).toMatchObject({ nativeLoad: true, slug: FORGE_SLUG, surface });
      expect(persisted.event.metadata?.nativeSkillLoads).toEqual({ minted: [FORGE_SLUG], alreadyRecorded: 0, unresolved: 0 });
    });

    it("mints nothing for a codex shell command that writes the skill body", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const surfaceScope = { ...scope, surface: "codex" as const };
      const sessionId = "sess_codex_shell_authoring";
      const postToolUse = evaluateHookEvent(store.snapshot(), {
        ...surfaceScope,
        sessionId,
        eventName: "PostToolUse",
        toolName: "exec_command",
        toolInput: { cmd: `sed -i 's/a/b/' .agents/skills/${FORGE_SLUG}/SKILL.md` },
        toolOutput: { content: "ok" }
      });
      persistHookEvaluationOnHostStore({ store, evaluation: postToolUse, ...surfaceScope, sessionId });
      vi.setSystemTime(new Date("2026-09-12T09:01:00.000Z"));
      const stop = evaluateHookEvent(store.snapshot(), { ...surfaceScope, sessionId, eventName: "Stop" });
      persistHookEvaluationOnHostStore({ store, evaluation: stop, ...surfaceScope, sessionId });

      expect(loadRowsFor(store, FORGE_SLUG)).toEqual([]);
    });

    // LOADREG-F7: an agent must Read a file before it may Edit it, so every skill edit used to start
    // with a skill_body_read load and mint a phantom load row (and observed evidence) for a skill
    // the session never used.
    describe("read-before-edit (LOADREG-F7)", () => {
      it("mints no load row for a session that read the skill body and then edited it", () => {
        const store = new InMemoryHubStore(createDemoDataset());
        const path = `/repo/.agents/skills/${FORGE_SLUG}/SKILL.md`;
        persistPostToolUse(store, "sess_read_then_edit", "Read", { file_path: path });
        vi.setSystemTime(new Date("2026-09-12T09:00:30.000Z"));
        const edit = persistPostToolUse(store, "sess_read_then_edit", "Edit", { file_path: path, old_string: "a", new_string: "b" });
        expect(edit.event.metadata?.authoredSkillNames).toEqual([FORGE_SLUG]);
        vi.setSystemTime(new Date("2026-09-12T09:01:00.000Z"));
        const stop = evaluateHookEvent(store.snapshot(), { ...scope, sessionId: "sess_read_then_edit", eventName: "Stop" });
        const persisted = persistHookEvaluationOnHostStore({ store, evaluation: stop, ...scope, sessionId: "sess_read_then_edit" });

        expect(loadRowsFor(store, FORGE_SLUG)).toEqual([]);
        expect(persisted.event.metadata?.nativeSkillLoads).toBeUndefined();
      });

      it("mints nothing for a codex shell read followed by an apply_patch edit", () => {
        const store = new InMemoryHubStore(createDemoDataset());
        const codexScope = { ...scope, surface: "codex" as const };
        const sessionId = "sess_codex_read_then_patch";
        for (const [toolName, toolInput] of [
          ["exec_command", { cmd: `sed -n 1,80p .agents/skills/${FORGE_SLUG}/SKILL.md` }],
          ["apply_patch", { input: `*** Begin Patch\n*** Update File: .agents/skills/${FORGE_SLUG}/SKILL.md\n@@\n-a\n+b\n*** End Patch` }]
        ] as const) {
          const evaluation = evaluateHookEvent(store.snapshot(), { ...codexScope, sessionId, eventName: "PostToolUse", toolName, toolInput, toolOutput: { content: "ok" } });
          persistHookEvaluationOnHostStore({ store, evaluation, ...codexScope, sessionId });
          vi.setSystemTime(new Date(Date.now() + 10_000));
        }
        const stop = evaluateHookEvent(store.snapshot(), { ...codexScope, sessionId, eventName: "Stop" });
        persistHookEvaluationOnHostStore({ store, evaluation: stop, ...codexScope, sessionId });

        expect(loadRowsFor(store, FORGE_SLUG)).toEqual([]);
      });

      it("still mints the load row when the skill was loaded through the Skill tool and then edited", () => {
        const store = new InMemoryHubStore(createDemoDataset());
        const path = `/repo/.agents/skills/${FORGE_SLUG}/SKILL.md`;
        persistPostToolUse(store, "sess_native_then_edit", "Skill", { skill: FORGE_SLUG });
        vi.setSystemTime(new Date("2026-09-12T09:00:20.000Z"));
        persistPostToolUse(store, "sess_native_then_edit", "Read", { file_path: path });
        vi.setSystemTime(new Date("2026-09-12T09:00:40.000Z"));
        persistPostToolUse(store, "sess_native_then_edit", "Edit", { file_path: path, old_string: "a", new_string: "b" });
        vi.setSystemTime(new Date("2026-09-12T09:01:00.000Z"));
        persistNativeLoad(store, "sess_native_then_edit", [], "Stop");

        const rows = loadRowsFor(store, FORGE_SLUG);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.occurredAt).toBe("2026-09-12T09:00:00.000Z");
      });

      it("only discounts the edited skill: another skill's body read in the same session still mints", () => {
        const store = new InMemoryHubStore(createDemoDataset());
        persistPostToolUse(store, "sess_edit_one_read_two", "Read", { file_path: `/repo/.agents/skills/${FORGE_SLUG}/SKILL.md` });
        persistPostToolUse(store, "sess_edit_one_read_two", "Read", { file_path: `/repo/.agents/skills/${BOOTSTRAP_SLUG}/SKILL.md` });
        vi.setSystemTime(new Date("2026-09-12T09:00:30.000Z"));
        persistPostToolUse(store, "sess_edit_one_read_two", "Write", { file_path: `/repo/.agents/skills/${FORGE_SLUG}/SKILL.md`, content: "---" });
        vi.setSystemTime(new Date("2026-09-12T09:01:00.000Z"));
        persistNativeLoad(store, "sess_edit_one_read_two", [], "Stop");

        expect(loadRowsFor(store, FORGE_SLUG)).toEqual([]);
        expect(loadRowsFor(store, BOOTSTRAP_SLUG)).toHaveLength(1);
      });

      it("does not retract a row an earlier Stop minted between the read and the edit (documented bound)", () => {
        const store = new InMemoryHubStore(createDemoDataset());
        const path = `/repo/.agents/skills/${FORGE_SLUG}/SKILL.md`;
        persistPostToolUse(store, "sess_read_stop_edit", "Read", { file_path: path });
        vi.setSystemTime(new Date("2026-09-12T09:00:30.000Z"));
        persistNativeLoad(store, "sess_read_stop_edit", [], "Stop");
        expect(loadRowsFor(store, FORGE_SLUG)).toHaveLength(1);

        vi.setSystemTime(new Date("2026-09-12T09:01:00.000Z"));
        persistPostToolUse(store, "sess_read_stop_edit", "Edit", { file_path: path, old_string: "a", new_string: "b" });
        vi.setSystemTime(new Date("2026-09-12T09:01:30.000Z"));
        persistNativeLoad(store, "sess_read_stop_edit", [], "Stop");
        expect(loadRowsFor(store, FORGE_SLUG)).toHaveLength(1);
      });
    });

    it("still records a skill-body Read as a load (the documented skill_body_read path)", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      persistPostToolUse(store, "sess_body_read", "Read", {
        file_path: `/repo/.agents/skills/${FORGE_SLUG}/SKILL.md`
      });
      vi.setSystemTime(new Date("2026-09-12T09:01:00.000Z"));
      persistNativeLoad(store, "sess_body_read", []);

      expect(loadRowsFor(store, FORGE_SLUG)).toHaveLength(1);
    });
  });

  describe("the offer path is unchanged", () => {
    it("mints ONE load row for a slug that was both offered and natively loaded", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      offerHint(store, "sess_offered_loaded", { skillId: skillIdFor(store, BOOTSTRAP_SLUG), slug: BOOTSTRAP_SLUG });
      persistNativeLoad(store, "sess_offered_loaded", [BOOTSTRAP_SLUG], "Stop");

      expect(loadRowsFor(store, BOOTSTRAP_SLUG)).toHaveLength(1);
    });

    it("still scores the offered-and-loaded hint as accepted", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const useBefore = store.snapshot().skillUsage.find((record) => record.skillId === skillIdFor(store, BOOTSTRAP_SLUG))!.useCount;
      offerHint(store, "sess_offered_accept", { skillId: skillIdFor(store, BOOTSTRAP_SLUG), slug: BOOTSTRAP_SLUG });
      persistNativeLoad(store, "sess_offered_accept", [BOOTSTRAP_SLUG], "Stop");

      const after = store.snapshot();
      expect(after.skillUsage.find((record) => record.skillId === skillIdFor(store, BOOTSTRAP_SLUG))!.useCount).toBe(useBefore + 1);
      expect((after.coachSuppressions ?? []).some(
        (record) => record.reasonCode === "hint-loaded" && record.suggestionKey.includes(skillIdFor(store, BOOTSTRAP_SLUG))
      )).toBe(true);
      // The offer path owns this row, so it carries the hint lineage as well as the view marker.
      expect(loadRowsFor(store, BOOTSTRAP_SLUG)[0]?.metadata?.hintSuggestionKey).toBeDefined();
      expect(loadRowsFor(store, BOOTSTRAP_SLUG)[0]?.metadata?.nativeLoad).toBe(true);
    });

    it("leaves an offered-but-NOT-loaded hint without a load row", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      offerHint(store, "sess_offered_ignored", { skillId: skillIdFor(store, FORGE_SLUG), slug: FORGE_SLUG });
      persistNativeLoad(store, "sess_offered_ignored", [BOOTSTRAP_SLUG], "Stop");

      expect(loadRowsFor(store, FORGE_SLUG)).toEqual([]);
      expect(loadRowsFor(store, BOOTSTRAP_SLUG)).toHaveLength(1);
    });
  });

  describe("resolution boundaries", () => {
    it("mints nothing for a slug that resolves to no hub skill and counts it", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const before = store.snapshot().skillAttributionEvents.length;
      const evaluation = evaluateHookEvent(store.snapshot(), {
        ...scope,
        sessionId: "sess_native_unknown",
        eventName: "UserPromptSubmit",
        loadedSkillNames: ["operator-private-runbook"]
      });
      const result = persistNativeSkillLoads({
        store,
        evaluation,
        ...scope,
        sessionId: "sess_native_unknown"
      });

      expect(result).toEqual({ minted: [], alreadyRecorded: 0, unresolvedNativeLoads: 1 });
      expect(store.snapshot().skillAttributionEvents).toHaveLength(before);
    });

    // Scope is not authority. The offer path can only mint a load row for a skill that passed
    // `isSkillHintPublishableToActor`; a writer keyed on workspace/project alone would mint durable
    // rows against another seat's unpublished draft (a cross-seat existence oracle) and against
    // skills whose evidence accrual is supposed to be over.
    describe("actor audience and status gate", () => {
      /** Seed one skill under the slug the session will report as natively loaded. */
      type SkillSeed = Partial<Parameters<typeof createSkillCandidate>[0]> & { id: string; name: string };
      function storeWithSkill(seed: SkillSeed): InMemoryHubStore {
        const dataset = createDemoDataset();
        dataset.skills.push(createSkillCandidate({
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
          description: "gated",
          triggerReason: "gated",
          status: "active",
          origin: "hub-provided",
          ...seed
        }));
        return new InMemoryHubStore(dataset);
      }

      function mintFor(store: InMemoryHubStore, slug: string, sessionId: string) {
        const evaluation = evaluateHookEvent(store.snapshot(), {
          ...scope,
          sessionId,
          eventName: "UserPromptSubmit",
          loadedSkillNames: [slug]
        });
        return persistNativeSkillLoads({ store, evaluation, ...scope, sessionId });
      }

      it("mints no row for ANOTHER seat's unpublished draft, and does not admit it exists", () => {
        // `agent_readonly` belongs to a different owner than this session's `agent_codex`, so the
        // SEC-05A pre-publication check must hide it.
        const store = storeWithSkill({
          id: "skill_other_seat_draft",
          actorId: "agent_readonly",
          name: "secret-runbook",
          status: "draft"
        });
        const result = mintFor(store, "secret-runbook", "sess_gate_draft");

        expect(result).toEqual({ minted: [], alreadyRecorded: 0, unresolvedNativeLoads: 1 });
        expect(loadRowsFor(store, "secret-runbook")).toEqual([]);
      });

      it.each(["archived", "deprecated"] as const)("mints no row for a %s skill", (status) => {
        const store = storeWithSkill({ id: `skill_${status}_one`, name: "retired-skill", status });
        const result = mintFor(store, "retired-skill", `sess_gate_${status}`);

        expect(result).toEqual({ minted: [], alreadyRecorded: 0, unresolvedNativeLoads: 1 });
        expect(loadRowsFor(store, "retired-skill")).toEqual([]);
      });

      it("mints a row for the SAME actor's own draft, which they may load", () => {
        const store = storeWithSkill({
          id: "skill_own_draft",
          actorId: scope.actorId,
          name: "my-draft-skill",
          status: "draft"
        });
        const result = mintFor(store, "my-draft-skill", "sess_gate_own_draft");

        expect(result.minted.map((entry) => entry.slug)).toEqual(["my-draft-skill"]);
        expect(loadRowsFor(store, "my-draft-skill")).toHaveLength(1);
      });

      it("mints a row for an ordinary active skill — the gate is not a blanket refusal", () => {
        const store = storeWithSkill({ id: "skill_active_one", name: "loadable-skill", status: "active" });
        const result = mintFor(store, "loadable-skill", "sess_gate_active");

        expect(result.minted.map((entry) => entry.slug)).toEqual(["loadable-skill"]);
        expect(loadRowsFor(store, "loadable-skill")).toHaveLength(1);
      });

      it("falls through a hidden project draft to a loadable GLOBAL skill of the same slug", () => {
        const dataset = createDemoDataset();
        dataset.skills.push(createSkillCandidate({
          id: "skill_shadowing_draft",
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
          actorId: "agent_readonly",
          name: "shared-slug-skill",
          description: "hidden",
          triggerReason: "hidden",
          status: "draft",
          origin: "hub-provided"
        }));
        dataset.skills.push(createSkillCandidate({
          id: "skill_shared_global",
          workspaceId: scope.workspaceId,
          name: "shared-slug-skill",
          description: "visible",
          triggerReason: "visible",
          status: "active",
          origin: "hub-provided"
        }));
        const store = new InMemoryHubStore(dataset);
        const result = mintFor(store, "shared-slug-skill", "sess_gate_shadow");

        expect(result.minted).toEqual([{ skillId: "skill_shared_global", slug: "shared-slug-skill" }]);
        const rows = store.snapshot().skillAttributionEvents.filter((event) => event.eventKind === "load");
        expect(rows.map((event) => event.skillId)).toEqual(["skill_shared_global"]);
      });
    });

    // PRP1-3 (DO-4179). Which same-slug row a native load names is `skillScopePrecedence`, the
    // ranking lifecycle reuse and outcome attribution use. The ledger used to rank on whether a
    // row carried a project id at all, so a row MARKED global that also carried the session's
    // project id tied with a real project row and the dataset order decided.
    describe("same-slug precedence", () => {
      const SLUG = "precedence-slug-skill";
      type Seed = { id: string; scope: "global" | "project"; projectId?: string; actorId?: string; status?: "active" | "draft" };

      function seeded(seeds: Seed[]): InMemoryHubStore {
        const dataset = createDemoDataset();
        for (const seed of seeds) {
          dataset.skills.push({
            ...createSkillCandidate({
              id: seed.id,
              workspaceId: scope.workspaceId,
              projectId: seed.projectId,
              ...(seed.actorId ? { actorId: seed.actorId } : {}),
              name: SLUG,
              description: "precedence",
              triggerReason: "precedence",
              status: seed.status ?? "active",
              origin: "hub-provided"
            }),
            scope: seed.scope
          });
        }
        return new InMemoryHubStore(dataset);
      }

      function mintedSkillId(store: InMemoryHubStore, sessionId: string): string | undefined {
        const evaluation = evaluateHookEvent(store.snapshot(), { ...scope, sessionId, eventName: "UserPromptSubmit", loadedSkillNames: [SLUG] });
        const result = persistNativeSkillLoads({ store, evaluation, ...scope, sessionId });
        expect(result.minted.length).toBeLessThanOrEqual(1);
        return result.minted[0]?.skillId;
      }

      const PROJECT: Seed = { id: "skill_precedence_project", scope: "project", projectId: scope.projectId };
      const GLOBAL: Seed = { id: "skill_precedence_global", scope: "global" };
      const GLOBAL_WITH_PROJECT_ID: Seed = { id: "skill_precedence_global_bound", scope: "global", projectId: scope.projectId };
      const UNBOUND: Seed = { id: "skill_precedence_unbound", scope: "project" };

      it.each([
        { label: "project row first", seeds: [PROJECT, GLOBAL_WITH_PROJECT_ID] },
        { label: "global-marked row first", seeds: [GLOBAL_WITH_PROJECT_ID, PROJECT] }
      ])("names the project row over a row marked global that carries the project id ($label)", ({ seeds }) => {
        expect(mintedSkillId(seeded(seeds), "sess_precedence_marked")).toBe(PROJECT.id);
      });

      it.each([
        { label: "unbound row first", seeds: [UNBOUND, GLOBAL] },
        { label: "global row first", seeds: [GLOBAL, UNBOUND] }
      ])("rejects a legacy unbound row and agrees with read, reuse and outcome resolution ($label)", ({ seeds }) => {
        const store = seeded(seeds);
        const dataset = store.snapshot();
        expect(resolveSkillForUse({ dataset, ...scope, skillId: UNBOUND.id })).toBeUndefined();
        expect(resolveSkillForUse({ dataset, ...scope, query: SLUG })?.id).toBe(GLOBAL.id);
        // A legacy duplicate cannot be re-minted by canonical producers. Resolve the
        // active lifecycle row through its no-op path, without rewriting either row.
        const reuse = recordSkillLifecycleReuseOnStore(store, { ...scope, slug: SLUG });
        expect(reuse.skillId).toBe(GLOBAL.id);
        const outcome = applySkillOutcomesToDataset({ dataset, ...scope, skillOutcomes: [{ slug: SLUG, outcome: "helped" }] });
        expect(outcome?.applied.map((entry) => entry.skillId)).toEqual([GLOBAL.id]);
        expect(mintedSkillId(store, "sess_precedence_unbound")).toBe(GLOBAL.id);
        expect(dataset.skillAttributionEvents.filter((event) => event.eventKind === "load").map((event) => event.skillId)).toEqual([GLOBAL.id]);
      });

      it.each([
        { label: "in precedence order", seeds: [PROJECT, UNBOUND, GLOBAL] },
        { label: "reversed", seeds: [GLOBAL, UNBOUND, PROJECT] },
        { label: "shuffled", seeds: [UNBOUND, GLOBAL, PROJECT] }
      ])("ranks valid project then global rows and rejects unbound rows ($label)", ({ seeds }) => {
        expect(mintedSkillId(seeded(seeds), "sess_precedence_three")).toBe(PROJECT.id);
        expect(mintedSkillId(seeded(seeds.filter((seed) => seed !== PROJECT)), "sess_precedence_two")).toBe(GLOBAL.id);
        expect(mintedSkillId(seeded([GLOBAL]), "sess_precedence_one")).toBe(GLOBAL.id);
      });

      it("keeps the dataset order between two rows of the same precedence", () => {
        const second: Seed = { ...GLOBAL, id: "skill_precedence_global_second" };
        expect(mintedSkillId(seeded([GLOBAL, second]), "sess_precedence_tie_a")).toBe(GLOBAL.id);
        expect(mintedSkillId(seeded([second, GLOBAL]), "sess_precedence_tie_b")).toBe(second.id);
      });

      it("still takes the first row the actor may load: a hidden project draft falls through by precedence", () => {
        // Another seat's unpublished draft holds the best precedence and is not loadable here.
        const hidden: Seed = { ...PROJECT, id: "skill_precedence_hidden", actorId: "agent_readonly", status: "draft" };
        expect(mintedSkillId(seeded([GLOBAL, hidden, UNBOUND]), "sess_precedence_hidden")).toBe(GLOBAL.id);
        expect(mintedSkillId(seeded([GLOBAL_WITH_PROJECT_ID, hidden]), "sess_precedence_hidden_b")).toBe(GLOBAL_WITH_PROJECT_ID.id);
      });

      it("mints nothing for a legacy unbound project row alone", () => {
        const store = seeded([UNBOUND]);
        expect(mintedSkillId(store, "sess_precedence_unbound_only")).toBeUndefined();
        expect(store.snapshot().skillAttributionEvents.filter((event) => event.eventKind === "load")).toEqual([]);
      });

      it("mints nothing when every same-slug row is hidden from the actor", () => {
        const hidden: Seed = { ...PROJECT, id: "skill_precedence_only_hidden", actorId: "agent_readonly", status: "draft" };
        const store = seeded([hidden]);
        expect(mintedSkillId(store, "sess_precedence_none")).toBeUndefined();
        expect(store.snapshot().skillAttributionEvents.filter((event) => event.eventKind === "load")).toEqual([]);
      });
    });

    it("does not resolve a skill scoped to a DIFFERENT project", () => {
      const dataset = createDemoDataset();
      dataset.skills.push(createSkillCandidate({
        id: "skill_other_project_only",
        workspaceId: scope.workspaceId,
        projectId: "proj_other",
        name: "other-project-skill",
        description: "scoped elsewhere",
        triggerReason: "scoped elsewhere",
        status: "active",
        origin: "hub-provided"
      }));
      const store = new InMemoryHubStore(dataset);
      const evaluation = evaluateHookEvent(store.snapshot(), {
        ...scope,
        sessionId: "sess_native_scope",
        eventName: "UserPromptSubmit",
        loadedSkillNames: ["other-project-skill"]
      });
      const result = persistNativeSkillLoads({ store, evaluation, ...scope, sessionId: "sess_native_scope" });

      expect(result.unresolvedNativeLoads).toBe(1);
      expect(loadRowsFor(store, "other-project-skill")).toEqual([]);
    });

    it("resolves a GLOBAL skill from inside a project session", () => {
      const dataset = createDemoDataset();
      dataset.skills.push(createSkillCandidate({
        id: "skill_global_native",
        workspaceId: scope.workspaceId,
        name: "global-native-skill",
        description: "workspace-wide",
        triggerReason: "workspace-wide",
        status: "active",
        origin: "hub-provided"
      }));
      const store = new InMemoryHubStore(dataset);
      persistNativeLoad(store, "sess_native_global", ["global-native-skill"]);

      const rows = loadRowsFor(store, "global-native-skill");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.scope).toBe("global");
      expect(rows[0]?.projectId).toBeUndefined();
    });

    it("is a silent no-op on a codex session that observed no load", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const before = store.snapshot().skillAttributionEvents.length;
      const codexScope = { ...scope, surface: "codex" as const };
      const evaluation = evaluateHookEvent(store.snapshot(), {
        ...codexScope,
        sessionId: "sess_native_codex",
        eventName: "Stop"
      });
      const result = persistNativeSkillLoads({ store, evaluation, ...codexScope, sessionId: "sess_native_codex" });

      expect(result).toEqual({ minted: [], alreadyRecorded: 0, unresolvedNativeLoads: 0 });
      expect(store.snapshot().skillAttributionEvents).toHaveLength(before);
    });

    it("mints nothing for a sessionless hook, which has no idempotency key", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const evaluation = evaluateHookEvent(store.snapshot(), {
        ...scope,
        eventName: "UserPromptSubmit",
        loadedSkillNames: [BOOTSTRAP_SLUG]
      });
      const result = persistNativeSkillLoads({ store, evaluation, ...scope });

      expect(result).toEqual({ minted: [], alreadyRecorded: 0, unresolvedNativeLoads: 0 });
      expect(loadRowsFor(store, BOOTSTRAP_SLUG)).toEqual([]);
    });
  });

  describe("evidence model v2 boundary", () => {
    it("mints a LOAD only — no application, no outcome, no usage bump", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const before = store.snapshot();
      const usageBefore = before.skillUsage.find((record) => record.skillId === skillIdFor(store, BOOTSTRAP_SLUG))!.useCount;
      const outcomesBefore = before.skillOutcomeEvents.length;

      persistNativeLoad(store, "sess_native_bounded", [BOOTSTRAP_SLUG]);

      const after = store.snapshot();
      const ledger = after.skillAttributionEvents.filter((event) => event.skillId === skillIdFor(store, BOOTSTRAP_SLUG));
      expect(ledger.filter((event) => event.eventKind === "load")).toHaveLength(1);
      expect(ledger.filter((event) => event.eventKind === "application")).toHaveLength(0);
      expect(ledger.filter((event) => event.eventKind === "verified_outcome")).toHaveLength(0);
      // A native load is not an accepted offer: no use counter, no outcome row.
      expect(after.skillUsage.find((record) => record.skillId === skillIdFor(store, BOOTSTRAP_SLUG))!.useCount).toBe(usageBefore);
      expect(after.skillOutcomeEvents).toHaveLength(outcomesBefore);
    });

    it("unblocks skill-apply: the receipt-linked checkpoint resolves against the native load", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const sessionId = "sess_native_apply";
      persistNativeLoad(store, sessionId, [BOOTSTRAP_SLUG]);

      vi.setSystemTime(new Date("2026-09-12T09:30:00.000Z"));
      const workReceipt = createReceipt({
        id: "receipt_native_apply",
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        sessionId,
        toolName: "github.push_branch",
        riskLevel: "write",
        status: "executed",
        input: { branch: "main" }
      });
      store.appendReceipt(workReceipt);

      const dataset = store.snapshot();
      const skill = dataset.skills.find((item) => item.id === skillIdFor(store, BOOTSTRAP_SLUG))!;
      const checkpoint = createReceiptLinkedSkillApplicationCheckpoint({
        dataset,
        skill,
        actorId: scope.actorId,
        sessionId,
        receiptId: workReceipt.id,
        intent: "Apply the router before pushing"
      });

      expect(checkpoint.loadEvent.metadata?.nativeLoad).toBe(true);
      expect(checkpoint.applicationEvent.metadata?.loadEventId).toBe(checkpoint.loadEvent.id);
      // Still an explicit checkpoint: nothing minted it for us.
      expect(dataset.skillAttributionEvents.filter((event) => event.eventKind === "application")).toEqual([]);
    });

    it("keeps throwing `no prior load` for a skill the session never loaded", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const sessionId = "sess_native_apply_miss";
      persistNativeLoad(store, sessionId, [BOOTSTRAP_SLUG]);

      vi.setSystemTime(new Date("2026-09-12T09:30:00.000Z"));
      const workReceipt = createReceipt({
        id: "receipt_native_apply_miss",
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        sessionId,
        toolName: "github.push_branch",
        riskLevel: "write",
        status: "executed",
        input: { branch: "main" }
      });
      store.appendReceipt(workReceipt);

      const dataset = store.snapshot();
      const unloaded = dataset.skills.find((item) => item.id === skillIdFor(store, FORGE_SLUG))!;
      expect(() => createReceiptLinkedSkillApplicationCheckpoint({
        dataset,
        skill: unloaded,
        actorId: scope.actorId,
        sessionId,
        receiptId: workReceipt.id
      })).toThrow(new RegExp(`Skill ${skillIdFor(store, FORGE_SLUG)} has no prior load for actor ${scope.actorId}`));
    });
  });
});
