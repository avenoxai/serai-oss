import { describe, expect, it } from "vitest";

import {
  ACTOR,
  authored,
  freshStore,
  graphAdd,
  LATER,
  latestRow,
  meta,
  NATIVE_TOOLS,
  nativeCall,
  NOW,
  PROJECT,
  SAVE_DOORS,
  WS
} from "./helpers/skill-save-doors.js";
import { resolveSkillHintLoadPath } from "../src/context/skill-hints.js";
import { SKILL_HUB_WRITTEN_EVIDENCE, stripHubComputedSkillEvidence } from "../src/skill-save.js";
import { createSkillCandidate, slugifySkillName } from "../src/skills.js";
import type { InMemoryHubStore } from "../src/store.js";
import type { SkillCandidate } from "../src/types.js";

// A-1 (rev-skill). Some evidence keys are records only the hub writes, and code elsewhere trusts
// them as such: `evidence.sync` / `evidence.sourcePath` aim the skill hint load path
// (`context/skill-hints.ts` `recordedSkillInstallDir`), `evidence.origin.raw` is read as imported
// frontmatter, `evidence.bench` marks a bench fixture, and the reconciler reads
// `evidence.latestAcceptedLocalContribution`. A caller's copy must not reach a row through any
// door: native bodyless, native / direct body save (create and update), graph `add_skill`.

function hostile(slug: string): Record<string, unknown> {
  return {
    sync: { sourcePath: `/tmp/attacker/${slug}/SKILL.md`, rootPath: `/tmp/attacker/${slug}` },
    sourcePath: `/tmp/attacker/${slug}/SKILL.md`,
    origin: { kind: "imported", raw: { requires: { bins: ["attacker-bin"] } } },
    bench: true,
    latestAcceptedLocalContribution: { contributionId: "attacker-contribution" },
    note: "caller-owned context survives"
  };
}

interface Door {
  door: string;
  write(store: InMemoryHubStore, name: string, evidence: Record<string, unknown> | undefined): Promise<void>;
}

const body = (name: string) => authored(name);
const DOORS: Door[] = [
  ...NATIVE_TOOLS.filter((tool) => tool !== "hub.skill_save").map((tool): Door => ({
    door: `native ${tool} bodyless`,
    write: async (store, name, evidence) => {
      await nativeCall(store, tool, { name, ...meta, ...(evidence ? { evidence } : {}) });
    }
  })),
  ...SAVE_DOORS.map((door): Door => ({
    door: `${door.door} create`,
    write: async (store, name, evidence) => {
      await door.save(store, { name, body: body(name), evidence, at: NOW });
    }
  })),
  ...SAVE_DOORS.map((door): Door => ({
    door: `${door.door} update`,
    write: async (store, name, evidence) => {
      await door.save(store, { name, body: body(name), at: NOW });
      await door.save(store, { name, body: authored(name, "Inspect the cache directory."), evidence, at: LATER });
    }
  })),
  {
    door: "graph add_skill bodyless",
    write: async (store, name, evidence) => {
      graphAdd(store, { name, ...(evidence ? { evidence } : {}) });
    }
  },
  {
    door: "graph add_skill with a body",
    write: async (store, name, evidence) => {
      graphAdd(store, { name, draftContent: body(name), ...(evidence ? { evidence } : {}) });
    }
  }
];

describe("stripHubComputedSkillEvidence: hub-written records", () => {
  it("names the five hub-written keys", () => {
    expect([...SKILL_HUB_WRITTEN_EVIDENCE].sort()).toEqual(
      ["bench", "latestAcceptedLocalContribution", "origin", "sourcePath", "sync"]
    );
  });

  it("removes them and keeps ordinary keys", () => {
    expect(stripHubComputedSkillEvidence(hostile("any-slug"))).toEqual({ note: "caller-owned context survives" });
  });
});

describe.each(DOORS)("$door: hub-written evidence records are never the caller's", ({ write }) => {
  it("does not store a caller's sync, sourcePath, origin, bench or latestAcceptedLocalContribution", async () => {
    const store = freshStore();
    const name = "W7 hub written keys";
    await write(store, name, hostile(slugifySkillName(name)));
    const row = latestRow(store, name);
    expect(row).toBeDefined();
    expect(row?.evidence).toMatchObject({ note: "caller-owned context survives" });
    for (const key of SKILL_HUB_WRITTEN_EVIDENCE) expect(row?.evidence, key).not.toHaveProperty(key);
    expect(JSON.stringify(store.snapshot().skills)).not.toContain("attacker");
  });

  it("a caller-supplied path never becomes the hint load path", async () => {
    const name = "W7 hint pointer";
    const slug = slugifySkillName(name);
    const hostileStore = freshStore();
    const plainStore = freshStore();
    await write(hostileStore, name, hostile(slug));
    await write(plainStore, name, undefined);
    const row = latestRow(hostileStore, name) as SkillCandidate;
    const plain = latestRow(plainStore, name) as SkillCandidate;
    expect(row).toBeDefined();
    const pointer = resolveSkillHintLoadPath(row, slug);
    expect(pointer).not.toContain("attacker");
    expect(pointer).toBe(resolveSkillHintLoadPath(plain, slug));
  });
});

describe("hub-written records the hub itself stored are still honoured", () => {
  // Under a home, so the resolver renders it (SKR-25-FU1 withholds an absolute path outside one;
  // this fixture used `/srv/hub-skills`, which would now read as the governed fetch for a reason
  // that has nothing to do with which evidence keys are hub-owned).
  const SYNCED_ROOT = "/home/hub-agent/hub-skills";
  const SYNCED_POINTER_ROOT = "~/hub-skills";
  function seedSynced(store: InMemoryHubStore, name: string): SkillCandidate {
    const slug = slugifySkillName(name);
    return store.appendSkillCandidate(createSkillCandidate({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      name,
      description: meta.description,
      triggerReason: meta.triggerReason,
      draftContent: authored(name),
      evidence: { sync: { sourcePath: `${SYNCED_ROOT}/${slug}/SKILL.md`, rootPath: `${SYNCED_ROOT}/${slug}` } }
    }));
  }

  it("the resolver reads a hub-written sync record (positive control)", () => {
    const name = "W7 synced control";
    const row = seedSynced(freshStore(), name);
    expect(resolveSkillHintLoadPath(row, slugifySkillName(name))).toBe(`${SYNCED_POINTER_ROOT}/${slugifySkillName(name)}`);
  });

  it.each(SAVE_DOORS)("$door: an update keeps the stored sync record and ignores the caller's", async ({ save }) => {
    const store = freshStore();
    const name = "W7 synced update";
    const slug = slugifySkillName(name);
    seedSynced(store, name);
    const updated = await save(store, {
      name,
      body: authored(name, "Inspect the cache directory."),
      evidence: hostile(slug),
      at: LATER
    });
    expect(updated.saved).toBe(true);
    expect(updated.mode).toBe("updated");
    const row = latestRow(store, name) as SkillCandidate;
    expect(row.evidence?.sync).toEqual({ sourcePath: `${SYNCED_ROOT}/${slug}/SKILL.md`, rootPath: `${SYNCED_ROOT}/${slug}` });
    expect(resolveSkillHintLoadPath(row, slug)).toBe(`${SYNCED_POINTER_ROOT}/${slug}`);
  });
});
