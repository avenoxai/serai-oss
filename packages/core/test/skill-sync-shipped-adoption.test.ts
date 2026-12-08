import { describe, expect, it } from "vitest";
import {
  applySkillSyncPlan,
  createDemoDataset,
  createShippedSkillCandidate,
  createSkillCandidate,
  isShippedSkillSlug,
  normalizeImportedSkill,
  planSkillSync,
  renderSkillMarkdown,
  shippedSkillCandidateId,
  skillContentDigest,
  type HubDataset,
  type ImportedSkillCandidate,
  type ScannedSkill,
  type SkillCandidate
} from "../src/index.js";
import { InMemoryHubStore } from "../src/store.js";

/**
 * W0-4 follow-up. A closeout that rates a DIVERGED shipped skill adopts the canonical bundle body
 * under the deterministic `shippedSkillCandidateId` and writes NO sync ledger row. The very next
 * `hub sync-skills` therefore sees `hub && !ledger` with differing bytes — the slug-collision
 * branch — and used to brand the hub's own canonical copy of that skill as a foreign skill
 * colliding on its slug, permanently, on exactly the installs the adoption exists to serve.
 *
 * These tests pin that the planner recognises the id as the same skill and says the true thing
 * instead, while still refusing to push local bytes into the hub row.
 */

const WS = "ws_demo";
const PROJ = "proj_serai";
const ACTOR = "agent_codex";
const NOW = "2026-09-12T10:00:00.000Z";
/** A real shipped bundle slug — the branch is keyed on the shipped id, not on any name pattern. */
const SHIPPED_SLUG = "serai-worklog";

const BUNDLE_BODY = [
  "---",
  `name: ${SHIPPED_SLUG}`,
  "description: Canonical bundle body",
  "---",
  "",
  `# ${SHIPPED_SLUG}`,
  "",
  "Read and write the cross-agent worklog."
].join("\n");

const DIVERGED_BODY = `${BUNDLE_BODY}\n\nLocal operator addendum: check the staging host first.\n`;

function scannedLocal(rawBody: string): ScannedSkill {
  return {
    surface: "claude-code",
    dirName: SHIPPED_SLUG,
    sourcePath: `/tmp/home/.claude/skills/${SHIPPED_SLUG}/SKILL.md`,
    realpath: `/tmp/home/.claude/skills/${SHIPPED_SLUG}/SKILL.md`,
    rawBody
  };
}

function normalizedLocal(rawBody: string): ImportedSkillCandidate {
  const result = normalizeImportedSkill({ scanned: scannedLocal(rawBody), workspaceId: WS, now: NOW });
  if (!result.ok) throw new Error(result.reason);
  return result.candidate;
}

/** The row the closeout adoption writes: canonical bundle body under the deterministic shipped id. */
function adoptedShippedRow(): SkillCandidate {
  return createShippedSkillCandidate({
    workspaceId: WS,
    projectId: PROJ,
    slug: SHIPPED_SLUG,
    name: SHIPPED_SLUG,
    description: "Canonical bundle body",
    triggerReason: "Canonical bundle body",
    body: BUNDLE_BODY,
    contentSha: skillContentDigest(BUNDLE_BODY),
    sourcePath: `/repo/.agents/skills/${SHIPPED_SLUG}/SKILL.md`,
    adoptedBy: "hub closeout (local-file-outcome-overlay)",
    adoptedAt: NOW
  });
}

/** A DIFFERENT skill that merely happens to occupy the same slug — a genuine collision. */
function foreignRowOnSameSlug(): SkillCandidate {
  return createSkillCandidate({
    id: "skill_foreign_same_slug",
    workspaceId: WS,
    projectId: PROJ,
    actorId: ACTOR,
    name: SHIPPED_SLUG,
    description: "An unrelated agent-authored skill that took the slug",
    triggerReason: "unrelated",
    status: "active",
    origin: "agent",
    draftContent: "---\nname: serai-worklog\ndescription: unrelated\n---\n\n# unrelated\n\nSomething else.\n",
    draftManifest: { version: 1 }
  });
}

function datasetWith(hub: SkillCandidate): HubDataset {
  const dataset = createDemoDataset();
  dataset.skills = [hub];
  dataset.skillSyncStates = [];
  return dataset;
}

function planFor(hub: SkillCandidate, localBody: string) {
  return planSkillSync({
    scanned: [normalizedLocal(localBody)],
    dataset: datasetWith(hub),
    workspaceId: WS,
    projectId: PROJ,
    actorId: ACTOR,
    now: NOW
  });
}

describe("planSkillSync after a divergent shipped-bundle adoption", () => {
  it("uses a real shipped slug, so the fixture exercises the shipped branch at all", () => {
    expect(isShippedSkillSlug(SHIPPED_SLUG)).toBe(true);
  });

  it("mints the deterministic shipped id for the adopted row", () => {
    expect(adoptedShippedRow().id).toBe(
      shippedSkillCandidateId({ workspaceId: WS, projectId: PROJ, slug: SHIPPED_SLUG })
    );
  });

  it("keeps the premise honest: the local bytes really do differ from the hub row", () => {
    const hub = adoptedShippedRow();
    expect(normalizedLocal(DIVERGED_BODY).contentSha)
      .not.toBe(skillContentDigest(renderSkillMarkdown(hub)));
  });

  it("does NOT call it a slug collision — the id proves it is the same skill", () => {
    const plan = planFor(adoptedShippedRow(), DIVERGED_BODY);

    expect(plan.items).toHaveLength(1);
    expect(plan.items[0]).toMatchObject({
      action: "conflict",
      slug: SHIPPED_SLUG,
      reason: "local-diverged-from-bundle",
      autoApply: false,
      hubSkillId: shippedSkillCandidateId({ workspaceId: WS, projectId: PROJ, slug: SHIPPED_SLUG })
    });
    expect(plan.items[0]?.reason).not.toBe("slug-collision");
  });

  it("still reports a real slug collision when the hub row is a DIFFERENT skill", () => {
    const plan = planFor(foreignRowOnSameSlug(), DIVERGED_BODY);

    expect(plan.items[0]).toMatchObject({
      action: "conflict",
      reason: "slug-collision",
      autoApply: false
    });
  });

  it("never writes the local bytes into the adopted hub row when the plan is applied", () => {
    const hub = adoptedShippedRow();
    const dataset = datasetWith(hub);
    const store = new InMemoryHubStore(dataset);
    const plan = planSkillSync({
      scanned: [normalizedLocal(DIVERGED_BODY)],
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJ,
      actorId: ACTOR,
      now: NOW
    });

    applySkillSyncPlan(store, plan, { actorId: ACTOR, now: NOW });

    const after = store.snapshot().skills.filter((skill) => skill.id === hub.id);
    expect(after).toHaveLength(1);
    expect(after[0]?.draftContent).toBe(BUNDLE_BODY);
    expect(after[0]?.draftContent ?? "").not.toContain("Local operator addendum");
    // One row, never a fork: the slug is not re-imported as a second skill.
    expect(store.snapshot().skills.map((skill) => skill.id)).toEqual([hub.id]);
  });

  it("leaves a byte-identical local copy out of the conflict lane entirely", () => {
    // Same id, same bytes: this is a ledger-less re-sync, not a divergence, and must not be
    // reported as a conflict of either flavour.
    const plan = planFor(adoptedShippedRow(), BUNDLE_BODY);
    expect(plan.items[0]?.reason).not.toBe("slug-collision");
    expect(plan.items[0]?.reason).not.toBe("local-diverged-from-bundle");
  });
});
