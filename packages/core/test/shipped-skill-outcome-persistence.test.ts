import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALL_SKILLS,
  CLOSEOUT_SKILL,
  EXPECTED_SUBSKILLS,
  ROUTER_SKILL,
  SHIPPED_SKILL_SLUGS,
  applySkillSyncPlan,
  createDemoDataset,
  createShippedSkillCandidate,
  evaluateHookEvent,
  isShippedSkillSlug,
  normalizeImportedSkill,
  persistHookEvaluationOnHostStore,
  planSkillSync,
  renderSkillMarkdown,
  sha256,
  shippedSkillCandidateId,
  slugifySkillName,
  type HubDataset,
  type ImportedSkillCandidate,
  type ScannedSkill,
  type SkillAttributionEvent,
  type SkillCandidate,
  type SkillOutcomeEvent
} from "../src/index.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  InMemoryHubStore,
  MirrorSnapshotStore,
  OUTBOX_CAPTURE_METHODS,
  OUTBOX_WRITE_METHODS,
  createEmptyDataset,
  drainOutbox,
  readOutboxRecords,
  readSyncState
} from "../src/store.js";

/**
 * SKR-6 — outcomes on shipped `serai-*` skills must persist on a STABLE hub row.
 *
 * Before this change the router, the domain sub-skills and the closeout skill were the only skills
 * guaranteed to hold no hub row (the connect mirror excludes them by slug), so a closeout verdict
 * for one of them resolved to a synthetic per-content-hash id and was filtered out of
 * `records` / `events` / `attributionEvents` before persistence. The skills every governed session
 * loads could therefore never accumulate a single row of evidence.
 *
 * These tests pin the two halves of the fix:
 *  (a) ONE deterministic identity per (workspace, project, shipped slug), byte-identical to the id
 *      `applySkillSyncPlan`'s `adopt-local-canonical` branch mints — two producers, one row;
 *  (b) once that row exists, the ordinary closeout path persists usage / outcome / attribution
 *      against it, with a stable id across repeat closeouts.
 */

const NOW = "2026-09-05T12:00:00.000Z";
const LATER = "2026-09-05T13:30:00.000Z";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

const FORGE_BODY = [
  "---",
  `name: ${CLOSEOUT_SKILL}`,
  "description: Create or update receipt-backed Serai skills from durable agent workflows.",
  "---",
  "",
  "# Serai Skill Forge",
  "",
  "Close every session here."
].join("\n");

function scannedShippedSkill(slug: string, rawBody: string): ImportedSkillCandidate {
  const scanned: ScannedSkill = {
    surface: "codex",
    dirName: slug,
    sourcePath: `/tmp/home/.agents/skills/${slug}/SKILL.md`,
    realpath: `/tmp/home/.agents/skills/${slug}/SKILL.md`,
    rawBody
  };
  const result = normalizeImportedSkill({ scanned, workspaceId: scope.workspaceId, now: NOW });
  if (!result.ok) throw new Error(result.reason);
  return result.candidate;
}

function shippedCandidateFor(local: ImportedSkillCandidate, overrides: { projectId?: string } = {}): SkillCandidate {
  return createShippedSkillCandidate({
    workspaceId: scope.workspaceId,
    projectId: "projectId" in overrides ? overrides.projectId : scope.projectId,
    slug: local.slug,
    name: local.name,
    description: local.description,
    triggerReason: local.triggerReason,
    body: local.rawBody,
    contentSha: local.contentSha,
    sourcePath: local.sourcePath,
    surface: local.surface,
    adoptedBy: "hub closeout (test)",
    adoptedAt: NOW
  });
}

/** Demo dataset with an empty skill catalog, so nothing pre-claims a shipped slug. */
function emptySkillDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.skills = [];
  dataset.skillUsage = [];
  dataset.skillOutcomeEvents = [];
  dataset.skillAttributionEvents = [];
  dataset.skillSyncStates = [];
  return dataset;
}

describe("SHIPPED_SKILL_SLUGS / isShippedSkillSlug", () => {
  it("covers exactly the router, the installed sub-skills, and the closeout skill", () => {
    expect(SHIPPED_SKILL_SLUGS).toHaveLength(ALL_SKILLS.length);
    expect(new Set(SHIPPED_SKILL_SLUGS)).toEqual(new Set(ALL_SKILLS.map((name) => slugifySkillName(name))));
    expect(SHIPPED_SKILL_SLUGS).toContain(slugifySkillName(ROUTER_SKILL));
    expect(SHIPPED_SKILL_SLUGS).toContain(slugifySkillName(CLOSEOUT_SKILL));
    for (const sub of EXPECTED_SUBSKILLS) {
      expect(SHIPPED_SKILL_SLUGS).toContain(slugifySkillName(sub));
    }
  });

  it("has no duplicate slugs", () => {
    expect(new Set(SHIPPED_SKILL_SLUGS).size).toBe(SHIPPED_SKILL_SLUGS.length);
  });

  it.each(ALL_SKILLS.map((name) => [name] as const))("recognises the shipped slug %s", (name) => {
    expect(isShippedSkillSlug(name)).toBe(true);
  });

  it.each([
    ["Serai Skill Forge", true],
    ["SERAI_SKILL_FORGE", true],
    ["  serai-skill-forge  ", true],
    ["serai-skill-forger", false],
    ["not-a-real-skill-anywhere", false],
    ["", false],
    ["serai", false]
  ])("isShippedSkillSlug(%j) === %s", (slug, expected) => {
    expect(isShippedSkillSlug(slug as string)).toBe(expected);
  });
});

describe("shippedSkillCandidateId", () => {
  it("is deterministic for the same scope and slug", () => {
    const first = shippedSkillCandidateId({ workspaceId: "ws_demo", projectId: "proj_serai", slug: CLOSEOUT_SKILL });
    const second = shippedSkillCandidateId({ workspaceId: "ws_demo", projectId: "proj_serai", slug: CLOSEOUT_SKILL });
    expect(first).toBe(second);
    expect(first).toMatch(/^skill_[0-9a-f]{24}$/);
  });

  it("normalizes the slug so a display name and its slug share one id", () => {
    expect(shippedSkillCandidateId({ workspaceId: "ws_demo", projectId: "proj_serai", slug: "Serai Skill Forge" }))
      .toBe(shippedSkillCandidateId({ workspaceId: "ws_demo", projectId: "proj_serai", slug: CLOSEOUT_SKILL }));
  });

  it.each([
    ["a different workspace", { workspaceId: "ws_other", projectId: "proj_serai", slug: CLOSEOUT_SKILL }],
    ["a different project", { workspaceId: "ws_demo", projectId: "proj_other", slug: CLOSEOUT_SKILL }],
    ["global scope", { workspaceId: "ws_demo", slug: CLOSEOUT_SKILL }],
    ["a different slug", { workspaceId: "ws_demo", projectId: "proj_serai", slug: ROUTER_SKILL }]
  ])("differs for %s", (_label, input) => {
    const base = shippedSkillCandidateId({ workspaceId: "ws_demo", projectId: "proj_serai", slug: CLOSEOUT_SKILL });
    expect(shippedSkillCandidateId(input as Parameters<typeof shippedSkillCandidateId>[0])).not.toBe(base);
  });

  it("mints one id per shipped slug — no collisions across the whole bundle", () => {
    const ids = SHIPPED_SKILL_SLUGS.map((slug) => shippedSkillCandidateId({ ...scope, slug }));
    expect(new Set(ids).size).toBe(SHIPPED_SKILL_SLUGS.length);
  });

  // THE drift guard: `skill-sync.ts` computes this id inline for `adopt-local-canonical`. If either
  // side changes its formula, an operator-run `hub sync-skills --apply` would fork a SECOND row for
  // a skill the closeout path already adopted. Pin the two producers against each other.
  it("matches the id applySkillSyncPlan mints for adopt-local-canonical", () => {
    const local = scannedShippedSkill(CLOSEOUT_SKILL, FORGE_BODY);
    const store = new InMemoryHubStore(emptySkillDataset());
    const plan = planSkillSync({
      scanned: [local],
      dataset: store.snapshot(),
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      now: NOW,
      canonicalLocalSkills: new Map([
        [local.slug, { contentSha: local.contentSha, sourcePath: `/repo/.agents/skills/${local.slug}/SKILL.md` }]
      ])
    });
    expect(plan.items[0]).toMatchObject({ action: "adopt-local-canonical", autoApply: true });

    const applied = applySkillSyncPlan(store, plan, { actorId: scope.actorId, now: NOW });
    expect(applied.adoptions[0]?.hubSkillId).toBe(
      shippedSkillCandidateId({ workspaceId: scope.workspaceId, projectId: scope.projectId, slug: local.slug })
    );
  });
});

describe("createShippedSkillCandidate", () => {
  const local = scannedShippedSkill(CLOSEOUT_SKILL, FORGE_BODY);

  it("mints a hub-provided, active row under the stable id", () => {
    const candidate = shippedCandidateFor(local);
    expect(candidate).toMatchObject({
      id: shippedSkillCandidateId({ workspaceId: scope.workspaceId, projectId: scope.projectId, slug: CLOSEOUT_SKILL }),
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      scope: "project",
      name: CLOSEOUT_SKILL,
      status: "active",
      origin: "hub-provided",
      canonicalKey: `${scope.workspaceId}:${scope.projectId}:${CLOSEOUT_SKILL}`
    });
    expect(candidate.draftManifest).toMatchObject({
      version: 1,
      provenance: expect.objectContaining({
        source: "shipped-bundle-adoption",
        mode: "shipped-bundle",
        slug: CLOSEOUT_SKILL,
        contentHash: local.contentSha,
        sourcePath: local.sourcePath,
        surface: "codex",
        adoptedAt: NOW
      })
    });
  });

  it("round-trips: the rendered hub body re-hashes to the scanned contentSha", () => {
    // Load-bearing for idempotency with `hub sync-skills`: a body that did not round-trip would
    // make a later plan see a "slug-collision" conflict instead of a clean no-op.
    const candidate = shippedCandidateFor(local);
    expect(sha256(renderSkillMarkdown(candidate))).toBe(local.contentSha);
  });

  it("scopes globally when no project is supplied", () => {
    const candidate = shippedCandidateFor(local, { projectId: undefined });
    expect(candidate.scope).toBe("global");
    expect(candidate.projectId).toBeUndefined();
    expect(candidate.id).toBe(shippedSkillCandidateId({ workspaceId: scope.workspaceId, slug: CLOSEOUT_SKILL }));
  });
});

describe("closeout persistence against an adopted shipped skill", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function closeout(store: InMemoryHubStore, sessionId: string) {
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId,
      eventName: "Stop",
      loadedSkillNames: [CLOSEOUT_SKILL],
      skillOutcomes: [{ slug: CLOSEOUT_SKILL, outcome: "helped" }]
    });
    persistHookEvaluationOnHostStore({
      store,
      evaluation,
      ...scope,
      sessionId,
      transport: "cli",
      loadedSkillNames: [CLOSEOUT_SKILL]
    });
    return evaluation;
  }

  it("ignores the verdict and writes nothing while the shipped skill has no hub row", () => {
    const store = new InMemoryHubStore(emptySkillDataset());
    const evaluation = closeout(store, "sess_no_row");

    expect(evaluation.skillOutcomeSummary?.applied).toEqual([]);
    expect(evaluation.skillOutcomeSummary?.ignored.map((entry) => entry.slug)).toContain(CLOSEOUT_SKILL);
    expect(store.snapshot().skillUsage).toHaveLength(0);
    expect(store.snapshot().skillOutcomeEvents).toHaveLength(0);
  });

  it("persists usage, outcome, and attribution rows once the shipped skill is adopted", () => {
    const store = new InMemoryHubStore(emptySkillDataset());
    const local = scannedShippedSkill(CLOSEOUT_SKILL, FORGE_BODY);
    const adopted = store.appendSkillCandidate(shippedCandidateFor(local));

    const evaluation = closeout(store, "sess_first_closeout");

    expect(evaluation.skillOutcomeSummary?.applied).toEqual([
      expect.objectContaining({ slug: CLOSEOUT_SKILL, skillId: adopted.id, outcome: "helped" })
    ]);
    const usage = store.snapshot().skillUsage.filter((record) => record.skillId === adopted.id);
    expect(usage).toHaveLength(1);
    expect(usage[0]?.outcomes).toMatchObject({ helped: 1 });
    expect(store.snapshot().skillOutcomeEvents.filter((event) => event.skillId === adopted.id)).toHaveLength(1);
    expect(store.snapshot().skillAttributionEvents.filter((event) => event.skillId === adopted.id).length)
      .toBeGreaterThan(0);
  });

  it("keeps ONE id and ONE usage row across two closeouts", () => {
    const store = new InMemoryHubStore(emptySkillDataset());
    const local = scannedShippedSkill(CLOSEOUT_SKILL, FORGE_BODY);
    const adopted = store.appendSkillCandidate(shippedCandidateFor(local));

    const first = closeout(store, "sess_closeout_one");
    vi.setSystemTime(new Date(LATER));
    const second = closeout(store, "sess_closeout_two");

    expect(first.skillOutcomeSummary?.applied[0]?.skillId).toBe(adopted.id);
    expect(second.skillOutcomeSummary?.applied[0]?.skillId).toBe(adopted.id);

    const snapshot = store.snapshot();
    expect(snapshot.skills.filter((skill) => slugifySkillName(skill.name) === CLOSEOUT_SKILL)).toHaveLength(1);
    const usage = snapshot.skillUsage.filter((record) => record.skillId === adopted.id);
    expect(usage).toHaveLength(1);
    expect(usage[0]?.outcomes).toMatchObject({ helped: 2 });
    expect(snapshot.skillOutcomeEvents.filter((event) => event.skillId === adopted.id)).toHaveLength(2);
  });

  it("is idempotent: adopting twice upserts one row and touches no tombstone", () => {
    const store = new InMemoryHubStore(emptySkillDataset());
    const local = scannedShippedSkill(CLOSEOUT_SKILL, FORGE_BODY);
    const first = store.appendSkillCandidate(shippedCandidateFor(local));
    const second = store.appendSkillCandidate(shippedCandidateFor(local));

    expect(second.id).toBe(first.id);
    expect(store.snapshot().skills).toHaveLength(1);
    expect(store.snapshot().skillTombstones ?? []).toHaveLength(0);
  });

  it("scopes the adopted row to the closeout's own workspace and project only", () => {
    const store = new InMemoryHubStore(emptySkillDataset());
    const local = scannedShippedSkill(CLOSEOUT_SKILL, FORGE_BODY);
    const adopted = store.appendSkillCandidate(shippedCandidateFor(local));

    closeout(store, "sess_scoped");

    const snapshot = store.snapshot();
    expect(snapshot.skills.every((skill) => skill.workspaceId === scope.workspaceId)).toBe(true);
    expect(adopted.projectId).toBe(scope.projectId);
    expect(snapshot.skillUsage.every((record) => record.workspaceId === scope.workspaceId)).toBe(true);
    expect(snapshot.skillOutcomeEvents.every((event) => event.projectId === scope.projectId)).toBe(true);
  });

  it("does not resolve a verdict against a shipped row adopted in a different project", () => {
    const store = new InMemoryHubStore(emptySkillDataset());
    const local = scannedShippedSkill(CLOSEOUT_SKILL, FORGE_BODY);
    store.appendSkillCandidate(createShippedSkillCandidate({
      workspaceId: scope.workspaceId,
      projectId: "proj_other",
      slug: local.slug,
      name: local.name,
      description: local.description,
      triggerReason: local.triggerReason,
      body: local.rawBody,
      contentSha: local.contentSha,
      sourcePath: local.sourcePath,
      adoptedBy: "hub closeout (test)",
      adoptedAt: NOW
    }));

    const evaluation = closeout(store, "sess_other_project");

    expect(evaluation.skillOutcomeSummary?.applied).toEqual([]);
    expect(store.snapshot().skillUsage).toHaveLength(0);
  });
});

/**
 * SKR-6 revision 2, blocker 1 — the MIRROR path.
 *
 * The installed `hook-stop` runs on `MirrorSnapshotStore`, which journals only the methods in
 * `OUTBOX_CAPTURE_METHODS`. `appendSkillCandidate` was absent while `appendSkillOutcomeEvent` and
 * `appendSkillAttributionEvent` were captured — and both of those tables carry
 * `skill_id ... references skill_candidates(id)`. So the adopted row died with the short-lived hook
 * process while its FK children were journaled and drained, and the drain hit 23503 (not a
 * permanent error, so it burned the whole replay budget before quarantine).
 *
 * These tests pin the fix: the parent op is journaled, it is journaled BEFORE its children, and a
 * drain into a store that actually enforces the FK succeeds.
 */
describe("mirror-path adoption journals the candidate before its FK children", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "serai-skr6-mirror-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** A target that enforces what Postgres enforces: no outcome/attribution row without its skill. */
  class ForeignKeyEnforcingStore extends InMemoryHubStore {
    override appendSkillOutcomeEvent(event: SkillOutcomeEvent): SkillOutcomeEvent {
      this.assertSkillExists(event.skillId, "skill_outcome_events");
      return super.appendSkillOutcomeEvent(event);
    }

    override appendSkillAttributionEvent(event: SkillAttributionEvent): SkillAttributionEvent {
      this.assertSkillExists(event.skillId, "skill_attribution_events");
      return super.appendSkillAttributionEvent(event);
    }

    private assertSkillExists(skillId: string, table: string): void {
      if (!this.snapshot().skills.some((skill) => skill.id === skillId)) {
        // Mirrors SQLSTATE 23503 from `references skill_candidates(id)`.
        throw new Error(`23503 insert or update on table "${table}" violates foreign key constraint: skill ${skillId} is absent`);
      }
    }
  }

  function adoptAndClose(mirror: MirrorSnapshotStore, sessionId: string) {
    const local = scannedShippedSkill(CLOSEOUT_SKILL, FORGE_BODY);
    const adopted = mirror.appendSkillCandidate(shippedCandidateFor(local));
    const evaluation = evaluateHookEvent(mirror.snapshot(), {
      ...scope,
      sessionId,
      eventName: "Stop",
      loadedSkillNames: [CLOSEOUT_SKILL],
      skillOutcomes: [{ slug: CLOSEOUT_SKILL, outcome: "helped" }]
    });
    expect(evaluation.skillOutcomeSummary?.applied.map((entry) => entry.slug)).toContain(CLOSEOUT_SKILL);
    persistHookEvaluationOnHostStore({
      store: mirror,
      evaluation,
      ...scope,
      sessionId,
      loadedSkillNames: [CLOSEOUT_SKILL]
    });
    return adopted;
  }

  it("captures appendSkillCandidate in the outbox at all", () => {
    const mirror = new MirrorSnapshotStore(emptySkillDataset(), dir);
    adoptAndClose(mirror, "sess_mirror_capture");

    const methods = readOutboxRecords(dir).map((record) => record.method);
    expect(methods).toContain("appendSkillCandidate");
    expect(methods).toContain("appendSkillOutcomeEvent");
    expect(methods).toContain("appendSkillAttributionEvent");
  });

  it("orders the parent op strictly before every FK child op", () => {
    const mirror = new MirrorSnapshotStore(emptySkillDataset(), dir);
    const adopted = adoptAndClose(mirror, "sess_mirror_order");

    const records = readOutboxRecords(dir);
    const candidateSeq = records.find((record) => record.method === "appendSkillCandidate")?.seq;
    expect(candidateSeq).toBeDefined();
    const childSeqs = records
      .filter((record) => record.method === "appendSkillOutcomeEvent" || record.method === "appendSkillAttributionEvent")
      .map((record) => record.seq);
    expect(childSeqs.length).toBeGreaterThan(0);
    for (const childSeq of childSeqs) expect(candidateSeq!).toBeLessThan(childSeq);
    // The journaled parent is the row the children point at, not some other candidate.
    const journaled = records.find((record) => record.method === "appendSkillCandidate")?.args?.[0] as { id?: string } | undefined;
    expect(journaled?.id).toBe(adopted.id);
  });

  it("drains into an FK-enforcing target without violating the constraint", async () => {
    const mirror = new MirrorSnapshotStore(emptySkillDataset(), dir);
    const adopted = adoptAndClose(mirror, "sess_mirror_drain");

    const target = new ForeignKeyEnforcingStore(createEmptyDataset());
    const first = await drainOutbox(dir, target);
    expect(first.deferred).toBe(false);

    const snapshot = target.snapshot();
    expect(snapshot.skills.filter((skill) => skill.id === adopted.id)).toHaveLength(1);
    expect(snapshot.skillOutcomeEvents.filter((event) => event.skillId === adopted.id)).toHaveLength(1);
    expect(snapshot.skillAttributionEvents.filter((event) => event.skillId === adopted.id).length).toBeGreaterThan(0);
    expect(snapshot.skillUsage.filter((record) => record.skillId === adopted.id)).toHaveLength(1);
  });

  it("replays idempotently: a second drain pushes nothing and forks no second candidate", async () => {
    const mirror = new MirrorSnapshotStore(emptySkillDataset(), dir);
    const adopted = adoptAndClose(mirror, "sess_mirror_replay");

    const target = new ForeignKeyEnforcingStore(createEmptyDataset());
    const first = await drainOutbox(dir, target);
    const second = await drainOutbox(dir, target);

    expect(second.pushed).toBe(0);
    expect(readSyncState(dir).lastPushedSeq).toBe(first.lastSeq);
    expect(target.snapshot().skills.filter((skill) => skill.id === adopted.id)).toHaveLength(1);
    expect(target.snapshot().skillOutcomeEvents.filter((event) => event.skillId === adopted.id)).toHaveLength(1);
  });

  it("re-drains into a COLD target and still lands the parent first", async () => {
    // A fresh remote (or a quarantine replay) has none of the hook process's in-memory state, so
    // the FK ordering has to come from the journal alone.
    const mirror = new MirrorSnapshotStore(emptySkillDataset(), dir);
    const adopted = adoptAndClose(mirror, "sess_mirror_cold");

    const cold = new ForeignKeyEnforcingStore(createEmptyDataset());
    await expect(drainOutbox(dir, cold)).resolves.toMatchObject({ deferred: false });
    expect(cold.snapshot().skills.map((skill) => skill.id)).toContain(adopted.id);
  });

  it("declares appendSkillCandidate in BOTH the capture list and the replay superset", () => {
    // Capture without a replay handler dead-letters as "No replay handler for …".
    expect(OUTBOX_CAPTURE_METHODS).toContain("appendSkillCandidate");
    expect(OUTBOX_WRITE_METHODS).toContain("appendSkillCandidate");
  });
});
