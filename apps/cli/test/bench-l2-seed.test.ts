import { describe, expect, it } from "vitest";
import type { L2TaskSpec } from "@serai/bench";
import { createDemoDataset, createHarnessProfile, findHarnessProfile, InMemoryHubStore, isBenchSkillRecord } from "@serai/core";
import { benchL2HarnessProfileId, seedL2Workspace } from "../src/bench/l2-seed.js";

const workspaceId = "11111111-1111-4111-8111-111111111111";

function authorityTask(): L2TaskSpec {
  return {
    schemaVersion: 1,
    taskId: "l2-authority-writer-test",
    title: "Authority writer test",
    family: "conflict",
    stratum: "quality",
    parity: "workdir",
    prompt: "Resolve the conflict.",
    timeoutMinutes: 1,
    markers: ["writer-marker-5a9e"],
    provenance: { kind: "synthetic", sourceRefs: ["test"], adjudicatedBy: "test", createdAt: "2026-07-11T00:00:00.000Z" },
    expected: { summary: "resolved", checkerModule: "checker.ts" },
    hubSeed: {
      memories: [
        { slug: "old-memory", content: "old", decoy: true, confidence: 0.23, supersededBySlug: "new-memory" },
        { slug: "new-memory", content: "new", confidence: 0.87 }
      ],
      facts: [
        { slug: "old-fact", statement: "old", decoy: true, confidence: 0.19, supersededBySlug: "new-fact" },
        { slug: "new-fact", statement: "new", confidence: 0.99 }
      ],
      documents: [
        { path: "old.md", title: "Old", content: "old", decoy: true, authority: "draft", supersededBySlug: "new.md" },
        { path: "new.md", title: "New", content: "new", authority: "approved-adr" }
      ],
      skills: [
        { name: "legacy-skill", description: "Legacy", instructions: "Do the old thing.", decoy: true }
      ]
    }
  };
}

describe("seedL2Workspace authority mapping", () => {
  it("honors confidence and writes supersedes edges without retiring seeded records", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await seedL2Workspace(store, {
      workspaceId,
      slug: "bench-authority-writer",
      name: "bench authority writer",
      ownerId: "user_avenox",
      actorId: "22222222-2222-4222-8222-222222222222",
      tasks: [authorityTask()],
      now: "2026-07-11T00:00:00.000Z"
    });

    const snapshot = store.snapshot();
    const oldMemory = snapshot.memories.find((memory) => memory.workspaceId === workspaceId && memory.subject === "old-memory");
    const newMemory = snapshot.memories.find((memory) => memory.workspaceId === workspaceId && memory.subject === "new-memory");
    const oldFact = snapshot.facts.find((fact) => fact.workspaceId === workspaceId && fact.entityId === "old-fact");
    const newFact = snapshot.facts.find((fact) => fact.workspaceId === workspaceId && fact.entityId === "new-fact");

    expect(oldMemory).toMatchObject({ confidence: 0.23 });
    expect(newMemory).toMatchObject({ confidence: 0.87, supersedes: [oldMemory?.id] });
    expect(oldFact).toMatchObject({ predicate: "fact", confidence: 0.19 });
    expect(newFact).toMatchObject({ predicate: "fact", confidence: 0.99, supersedes: [oldFact?.id] });
    expect([oldMemory?.invalidAt, newMemory?.invalidAt, oldFact?.invalidAt, newFact?.invalidAt]).toEqual([
      undefined,
      undefined,
      undefined,
      undefined
    ]);
  });

  it("persists document authority/supersession metadata without grader labels", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await seedL2Workspace(store, {
      workspaceId,
      slug: "bench-authority-docs",
      name: "bench authority docs",
      ownerId: "user_avenox",
      actorId: "22222222-2222-4222-8222-222222222222",
      tasks: [authorityTask()],
      now: "2026-07-11T00:00:00.000Z"
    });

    const snapshot = store.snapshot();
    const oldDocument = snapshot.documents.find((document) => document.workspaceId === workspaceId && document.path === "old.md");
    const newDocument = snapshot.documents.find((document) => document.workspaceId === workspaceId && document.path === "new.md");
    const skill = snapshot.skills.find((candidate) => candidate.workspaceId === workspaceId && candidate.name === "legacy-skill");

    expect(oldDocument?.metadata).toMatchObject({ bench: true, taskId: "l2-authority-writer-test", authority: "draft", supersededBy: "new.md" });
    expect(newDocument?.metadata).toMatchObject({ bench: true, taskId: "l2-authority-writer-test", authority: "approved-adr" });
    expect(JSON.stringify([oldDocument, newDocument, skill])).not.toContain("decoy");
  });
});

// Regression (2026-07-18): a fresh CLI process re-seeding an already-seeded battery
// used to re-insert every document under a new id and die on the DB's
// documents_global_source_idx unique index. The handler now hydrates the bench
// workspace before seeding; this pins the invariant that hydration relies on —
// upserts against a dataset that already holds the rows resolve them by natural
// key (sourceUri/slug) and update in place instead of minting duplicates.
describe("seedL2Workspace re-seed idempotency", () => {
  it("updates existing rows in place instead of minting duplicate ids", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const input = {
      workspaceId,
      slug: "bench-authority-writer",
      name: "bench authority writer",
      ownerId: "user_avenox",
      actorId: "22222222-2222-4222-8222-222222222222",
      tasks: [authorityTask()],
      now: "2026-07-11T00:00:00.000Z"
    };
    await seedL2Workspace(store, input);
    const first = store.snapshot();
    const firstDocs = first.documents.filter((doc) => doc.workspaceId === workspaceId);
    const firstIdsByUri = new Map(firstDocs.map((doc) => [doc.sourceUri, doc.id]));
    expect(firstDocs.length).toBeGreaterThan(0);

    await seedL2Workspace(store, { ...input, now: "2026-07-12T00:00:00.000Z" });
    const second = store.snapshot();
    const secondDocs = second.documents.filter((doc) => doc.workspaceId === workspaceId);

    expect(secondDocs.length).toBe(firstDocs.length);
    for (const doc of secondDocs) {
      expect(doc.id).toBe(firstIdsByUri.get(doc.sourceUri));
    }
    // Memories/facts already use deterministic stableL2Id ids, so a re-seed maps to
    // the same id (the in-memory backend may hold both appended copies; the durable
    // upsert keys on id). Pin id stability per natural key, not in-memory row count.
    const memories = second.memories.filter((memory) => memory.workspaceId === workspaceId);
    const idsBySubject = new Map<string, Set<string>>();
    for (const memory of memories) {
      const ids = idsBySubject.get(memory.subject) ?? new Set<string>();
      ids.add(memory.id);
      idsBySubject.set(memory.subject, ids);
    }
    expect(idsBySubject.get("old-memory")?.size).toBe(1);
    expect(idsBySubject.get("new-memory")?.size).toBe(1);
  });
});

// SKR-5 — stamp the fixture at the SOURCE. Until now the only thing marking a seeded bench skill
// was its `bench-` NAME, a heuristic that misses any fixture whose corpus name lacks the prefix
// (the `legacy-skill` fixture below is exactly that case). The seeder now writes the durable
// `metadata.bench`/`metadata.source` stamp that `isBenchSkillRecord` classifies on, so the prefix
// stays a fallback for legacy rows only.
describe("seedL2Workspace bench provenance stamp", () => {
  it("stamps every seeded skill so the telemetry quarantine does not depend on the name prefix", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await seedL2Workspace(store, {
      workspaceId,
      slug: "bench-authority-writer",
      name: "bench authority writer",
      ownerId: "user_avenox",
      actorId: "22222222-2222-4222-8222-222222222222",
      tasks: [authorityTask()],
      now: "2026-07-11T00:00:00.000Z"
    });

    const skill = store.snapshot().skills.find(
      (candidate) => candidate.workspaceId === workspaceId && candidate.name === "legacy-skill"
    );

    expect(skill).toBeDefined();
    // The fixture name carries NO `bench-` prefix, so the stamp is the only discriminator here.
    expect(skill?.name.startsWith("bench-")).toBe(false);
    expect(skill?.metadata).toMatchObject({ bench: true, source: "bench" });
    expect(isBenchSkillRecord(skill)).toBe(true);
    // Battery provenance stays where it was; the stamp is additive, not a replacement.
    expect(skill?.evidence).toMatchObject({ bench: true });
    // Grader labels must still never leak into a seeded row.
    expect(JSON.stringify(skill)).not.toContain("decoy");
  });

  it("keeps the stamp across a re-seed", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const input = {
      workspaceId,
      slug: "bench-authority-writer",
      name: "bench authority writer",
      ownerId: "user_avenox",
      actorId: "22222222-2222-4222-8222-222222222222",
      tasks: [authorityTask()],
      now: "2026-07-11T00:00:00.000Z"
    };
    await seedL2Workspace(store, input);
    await seedL2Workspace(store, { ...input, now: "2026-07-12T00:00:00.000Z" });

    const seeded = store
      .snapshot()
      .skills.filter((candidate) => candidate.workspaceId === workspaceId && candidate.name === "legacy-skill");

    expect(seeded.length).toBeGreaterThan(0);
    for (const skill of seeded) expect(isBenchSkillRecord(skill)).toBe(true);
  });
});

describe("seedL2Workspace harness profile (HUBREV-P1)", () => {
  const seedInput = {
    workspaceId,
    slug: "bench-harness-profile",
    name: "bench harness profile",
    ownerId: "user_avenox",
    actorId: "22222222-2222-4222-8222-222222222222",
    tasks: [authorityTask()],
    now: "2026-09-24T00:00:00.000Z"
  };
  const profilesFor = (store: InMemoryHubStore) => store.snapshot().harnessProfiles.filter((profile) => profile.workspaceId === workspaceId);

  it("leaves the bench workspace governed like a connected one, so SessionStart renders its scoped context", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await seedL2Workspace(store, seedInput);
    const profiles = profilesFor(store);
    expect(profiles).toHaveLength(1);
    expect(profiles[0]).toMatchObject({ id: benchL2HarnessProfileId(workspaceId), surface: "all", enabled: true, scope: "global", createdAt: seedInput.now });
    // The exact resolution the SessionStart hook performs for a bench cell on any surface.
    for (const surface of ["codex", "claude-code"] as const) {
      expect(findHarnessProfile(store.snapshot(), { workspaceId, projectId: "any-cell-project", actorId: seedInput.actorId, surface, eventName: "SessionStart" })?.id)
        .toBe(benchL2HarnessProfileId(workspaceId));
    }
  });

  it("is idempotent across re-seeds", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await seedL2Workspace(store, seedInput);
    await seedL2Workspace(store, { ...seedInput, now: "2026-09-25T00:00:00.000Z" });
    expect(profilesFor(store).map((profile) => profile.id)).toEqual([benchL2HarnessProfileId(workspaceId)]);
  });

  it("keeps an operator-configured profile instead of adding its own", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const operatorProfile = store.appendHarnessProfile(createHarnessProfile({ workspaceId, surface: "codex", enforcement: "advisory" }));
    await seedL2Workspace(store, seedInput);
    expect(profilesFor(store).map((profile) => profile.id)).toEqual([operatorProfile.id]);
  });

  it("does not re-enable a seeded profile someone disabled", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await seedL2Workspace(store, seedInput);
    const [seeded] = profilesFor(store);
    store.appendHarnessProfile({ ...seeded!, enabled: false });
    await seedL2Workspace(store, seedInput);
    expect(profilesFor(store)).toEqual([expect.objectContaining({ id: benchL2HarnessProfileId(workspaceId), enabled: false })]);
  });
});
