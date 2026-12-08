import { describe, expect, it } from "vitest";

import { authored, freshStore, LATER, latestRow, NOW, SAVE_DOORS } from "./helpers/skill-save-doors.js";
import { SKILL_LIFECYCLE_EVIDENCE, stripHubComputedSkillEvidence } from "../src/skill-save.js";

// A-2 (rev-skill), second half. `addAgentSkill` stamps lifecycle keys on a new row
// (`addedByPermissionedAgent`, `activationPolicy`, `promotionSourceSkillIds`, `dedup`,
// `autonomousPromotionGate`, `dedupDispositionProof`) AFTER the caller's evidence, so a create never
// keeps a caller's copy. The update branch spread the caller's evidence over the stored row's, so
// an update could overwrite them. They are the hub's on both branches.

const FORGED_LIFECYCLE: Record<(typeof SKILL_LIFECYCLE_EVIDENCE)[number], unknown> = {
  addedByPermissionedAgent: false,
  activationPolicy: { mode: "autonomous", source: "w7-forged-policy" },
  promotionSourceSkillIds: ["w7-forged-source"],
  dedup: { skillId: "w7-forged-skill", similarity: 0, thresholdBand: "new" },
  autonomousPromotionGate: { allowed: true, mode: "w7-forged-gate" },
  dedupDispositionProof: { disposition: "w7-forged-proof" }
};

describe("stripHubComputedSkillEvidence: lifecycle keys", () => {
  it("names exactly the keys addAgentSkill stamps", () => {
    expect([...SKILL_LIFECYCLE_EVIDENCE].sort()).toEqual(Object.keys(FORGED_LIFECYCLE).sort());
  });

  it("removes them and keeps ordinary keys", () => {
    expect(stripHubComputedSkillEvidence({ ...FORGED_LIFECYCLE, note: "kept" })).toEqual({ note: "kept" });
  });
});

describe.each(SAVE_DOORS)("$door: lifecycle evidence keys are the hub's on both branches", ({ save }) => {
  it("a create stores the hub's lifecycle state whatever the caller sent (control)", async () => {
    const forgedStore = freshStore();
    const plainStore = freshStore();
    const name = "W7 lifecycle create";
    const forged = await save(forgedStore, { name, body: authored(name), evidence: { ...FORGED_LIFECYCLE }, at: NOW });
    await save(plainStore, { name, body: authored(name), at: NOW });
    expect(forged.saved).toBe(true);
    const row = latestRow(forgedStore, name);
    const plain = latestRow(plainStore, name);
    expect(JSON.stringify(row?.evidence)).not.toContain("w7-forged");
    expect(row?.evidence?.addedByPermissionedAgent).toBe(true);
    expect(row?.evidence?.activationPolicy).toEqual(plain?.evidence?.activationPolicy);
  });

  it.each(SKILL_LIFECYCLE_EVIDENCE.map((key) => ({ key })))(
    "an update cannot overwrite evidence.$key",
    async ({ key }) => {
      const store = freshStore();
      const name = `W7 lifecycle update ${key}`;
      await save(store, { name, body: authored(name), at: NOW });
      const before = latestRow(store, name);

      const updated = await save(store, {
        name,
        body: authored(name, "Inspect the cache directory."),
        evidence: { [key]: FORGED_LIFECYCLE[key], note: "kept" },
        at: LATER
      });

      expect(updated.saved).toBe(true);
      expect(updated.mode).toBe("updated");
      const row = latestRow(store, name);
      expect(row?.evidence?.note).toBe("kept");
      expect(row?.evidence?.[key]).toEqual(before?.evidence?.[key]);
      expect(JSON.stringify([row, updated])).not.toContain("w7-forged");
    }
  );

  it("an update with all of them forged stores what an update without them stores", async () => {
    const name = "W7 lifecycle update all";
    const forgedStore = freshStore();
    const plainStore = freshStore();
    for (const [store, evidence] of [[forgedStore, { ...FORGED_LIFECYCLE, note: "kept" }], [plainStore, { note: "kept" }]] as const) {
      await save(store, { name, body: authored(name), at: NOW });
      const updated = await save(store, { name, body: authored(name, "Inspect the cache directory."), evidence, at: LATER });
      expect(updated.saved).toBe(true);
    }
    const lifecycle = (store: typeof forgedStore) => {
      const row = latestRow(store, name);
      const evidence = JSON.parse(JSON.stringify(row?.evidence ?? {}).replaceAll(row?.id ?? "<none>", "<row-id>")) as Record<string, unknown>;
      return Object.fromEntries(SKILL_LIFECYCLE_EVIDENCE.map((key) => [key, evidence[key]]));
    };
    expect(lifecycle(forgedStore)).toEqual(lifecycle(plainStore));
  });
});
