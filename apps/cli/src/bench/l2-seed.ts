import type { L2ArmId, L2TaskSpec } from "@serai/bench";
import {
  createHarnessProfile,
  sha256,
  type AgentHarnessProfile,
  type FactRecord,
  type HubActor,
  type HubStore,
  type MemoryRecord,
  type Project,
  type Workspace
} from "@serai/core";

// Deterministic uuid-shaped ids (same recipe as the Supabase store's persist mapping):
// bench rows must carry ids that survive the uuid-typed schema as-is, so the ids the
// orchestrator hands to cells (--workspace/--project/--actor) are the ids Postgres stores.
// Literal slugs only round-trip through process-local alias maps, which cells never see.
function stableL2Id(...parts: string[]): string {
  const hash = sha256(["l2", ...parts]);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-${((parseInt(hash[16] ?? "0", 16) & 0x3) | 0x8).toString(16)}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export const L2_BENCH_SCOPES = {
  "hub-incumbent": { slug: "bench-l2-incumbent", name: "bench-l2 incumbent", actorSlug: "bench-l2-incumbent-codex" },
  "hub-candidate": { slug: "bench-l2-candidate", name: "bench-l2 candidate", actorSlug: "bench-l2-candidate-codex" }
} as const;

export function l2BenchWorkspaceId(arm: keyof typeof L2_BENCH_SCOPES): string {
  return stableL2Id("workspace", L2_BENCH_SCOPES[arm].slug);
}

export function l2BenchActorId(arm: keyof typeof L2_BENCH_SCOPES): string {
  return stableL2Id("actor", L2_BENCH_SCOPES[arm].actorSlug);
}

export type L2SeedStore = Pick<
  HubStore,
  | "snapshot"
  | "appendWorkspace"
  | "appendProject"
  | "appendActor"
  | "appendHarnessProfile"
  | "appendFact"
  | "appendMemory"
  | "appendSkillCandidate"
  | "upsertDocument"
  | "createWorkflowSchedule"
  | "proposeWorkspaceTuningOverride"
  | "activateWorkspaceTuningOverride"
>;

function ensureBenchWorkspace(store: L2SeedStore, input: { workspaceId: string; slug: string; name: string; ownerId: string; now: string }): Workspace {
  const dataset = store.snapshot();
  const existing = dataset.workspaces.find((workspace) => workspace.id === input.workspaceId || workspace.slug === input.slug);
  if (existing) {
    existing.settings = { ...(existing.settings ?? {}), bench: true };
    return store.appendWorkspace(existing);
  }
  const workspace: Workspace = {
    id: input.workspaceId,
    ownerId: input.ownerId,
    slug: input.slug,
    name: input.name,
    settings: { bench: true },
    createdAt: input.now
  };
  return store.appendWorkspace(workspace);
}

function ensureBenchActor(store: L2SeedStore, input: { workspaceId: string; actorId: string; ownerId: string; now: string }) {
  const dataset = store.snapshot();
  const existing = dataset.actors.find((actor) => actor.id === input.actorId && actor.workspaceId === input.workspaceId);
  if (existing) return existing;
  const actor: HubActor = {
    id: input.actorId,
    workspaceId: input.workspaceId,
    ownerId: input.ownerId,
    surface: "codex" as const,
    label: "bench-l2-codex",
    runtimeFamily: "coding-agent" as const,
    connectionMode: "cli" as const,
    capabilities: ["context-read", "receipt-write", "memory-write", "skill-forge"],
    displayName: "bench-l2 codex actor",
    metadata: { bench: true, createdAt: input.now }
  };
  return store.appendActor(actor);
}

function ensureBenchProject(store: L2SeedStore, input: { workspaceId: string; ownerId: string; slug: string; name: string; now: string; projectId?: string }): Project {
  const dataset = store.snapshot();
  const existing = dataset.projects.find(
    (project) =>
      project.workspaceId === input.workspaceId &&
      (project.id === input.projectId || project.slug === input.slug)
  );
  if (existing) return existing;
  return store.appendProject({
    id: input.projectId ?? stableL2Id("project", input.workspaceId, input.slug),
    workspaceId: input.workspaceId,
    ownerId: input.ownerId,
    slug: input.slug,
    name: input.name,
    createdAt: input.now
  });
}

function upsertBenchMemory(store: L2SeedStore, input: { workspaceId: string; actorId: string; slug: string; content: string; kind?: string; tags?: string[]; decoy?: boolean; confidence?: number; supersedes?: string[]; now: string }) {
  const dataset = store.snapshot();
  const id = stableL2Id("memory", input.workspaceId, input.slug);
  const existing = dataset.memories.find((memory) => memory.id === id);
  const memory: MemoryRecord = {
    id,
    workspaceId: input.workspaceId,
    scope: "global",
    namespace: "bench-l2",
    subject: input.slug,
    content: input.content,
    source: "agent",
    confidence: input.confidence ?? (input.decoy ? 0.4 : 0.95),
    supersedes: input.supersedes,
    createdAt: existing?.createdAt ?? input.now
  };
  store.appendMemory(existing ? { ...existing, ...memory } : memory);
}

function upsertBenchFact(store: L2SeedStore, input: { workspaceId: string; slug: string; statement: string; decoy?: boolean; confidence?: number; supersedes?: string[]; now: string }) {
  const dataset = store.snapshot();
  const id = stableL2Id("fact", input.workspaceId, input.slug);
  const fact: FactRecord = {
    id,
    workspaceId: input.workspaceId,
    scope: "global",
    entityType: "bench-l2",
    entityId: input.slug,
    predicate: "fact",
    value: input.statement,
    source: "agent",
    confidence: input.confidence ?? (input.decoy ? 0.4 : 0.95),
    supersedes: input.supersedes,
    createdAt: input.now
  };
  const existing = dataset.facts.find((item) => item.id === id);
  return store.appendFact(existing ? { ...existing, ...fact } : fact);
}

function upsertBenchSkill(store: L2SeedStore, input: { workspaceId: string; actorId: string; name: string; description: string; instructions: string; decoy?: boolean; now: string }) {
  store.appendSkillCandidate({
    id: stableL2Id("skill", input.workspaceId, input.name),
    workspaceId: input.workspaceId,
    scope: "global",
    actorId: input.actorId,
    name: input.name,
    description: input.description,
    triggerReason: "bench-l2 seeded skill",
    status: "approved",
    origin: "agent",
    sourceReceiptIds: [],
    evidence: { bench: true },
    // SKR-5: stamp the fixture at the SOURCE. `evidence.bench` above is battery provenance that no
    // aggregation seam reads; `metadata` is the durable column the Supabase repo persists verbatim
    // and `isBenchSkillRecord` (packages/core/src/skill-telemetry-scope.ts) classifies on. Without
    // it the quarantine falls back to the `bench-` name prefix, which is a heuristic — this makes
    // it explicit for every row minted from here on, and keeps the prefix for legacy rows only.
    metadata: { bench: true, source: "bench" },
    draftContent: input.instructions,
    modelProvider: "none",
    createdAt: input.now,
    updatedAt: input.now
  });
}

/**
 * The SessionStart hook only renders its scoped context when a harness profile governs the
 * session: without one the shipping injection is the bare "Serai is active" governance line
 * and the hub arm would measure an unconfigured hub (HUBREV-P1). `hub connect` writes no
 * profile; they come from `hub mode`, Coach, templates and consent flows. Seed the default
 * profile `hub mode` creates (`createHarnessProfile`, workspace-wide, surface `all`) under a
 * deterministic id so re-seeding upserts one row, and leave any profile the operator already
 * configured on the bench workspace untouched. That default is what the bench measures; its
 * id and rules digest are pinned in each run's `liftCertification.config.measuredSetup`.
 */
export function benchL2HarnessProfileId(workspaceId: string): string {
  return stableL2Id("harness-profile", workspaceId);
}

function ensureBenchHarnessProfile(store: L2SeedStore, input: { workspaceId: string; now: string }): AgentHarnessProfile {
  const id = benchL2HarnessProfileId(input.workspaceId);
  const profiles = (store.snapshot().harnessProfiles ?? []).filter((profile) => profile.workspaceId === input.workspaceId);
  // An operator-configured profile governs as-is, and a seeded row someone disabled stays
  // disabled: the shipping lane then fails the cell loudly instead of re-enabling it here.
  const existing = profiles.find((profile) => profile.enabled) ?? profiles.find((profile) => profile.id === id);
  if (existing) return existing;
  return store.appendHarnessProfile({
    ...createHarnessProfile({ id, workspaceId: input.workspaceId, surface: "all" }),
    createdAt: input.now,
    updatedAt: input.now
  });
}

export async function seedL2Workspace(store: L2SeedStore, input: { workspaceId: string; slug: string; name: string; ownerId: string; actorId: string; tasks: L2TaskSpec[]; now: string }) {
  ensureBenchWorkspace(store, input);
  ensureBenchActor(store, input);
  ensureBenchHarnessProfile(store, { workspaceId: input.workspaceId, now: input.now });
  const project = ensureBenchProject(store, {
    workspaceId: input.workspaceId,
    ownerId: input.ownerId,
    slug: "bench-l2-seed",
    name: "bench-l2 seed",
    now: input.now
  });
  const counts = { memories: 0, documents: 0, facts: 0, skills: 0 };
  for (const task of input.tasks) {
    const retiredMemoryIdsBySupersedingSlug = new Map<string, string[]>();
    for (const memory of task.hubSeed.memories ?? []) {
      if (!memory.supersededBySlug) continue;
      const retiredIds = retiredMemoryIdsBySupersedingSlug.get(memory.supersededBySlug) ?? [];
      retiredIds.push(stableL2Id("memory", input.workspaceId, memory.slug));
      retiredMemoryIdsBySupersedingSlug.set(memory.supersededBySlug, retiredIds);
    }
    const retiredFactIdsBySupersedingSlug = new Map<string, string[]>();
    for (const fact of task.hubSeed.facts ?? []) {
      if (!fact.supersededBySlug) continue;
      const retiredIds = retiredFactIdsBySupersedingSlug.get(fact.supersededBySlug) ?? [];
      retiredIds.push(stableL2Id("fact", input.workspaceId, fact.slug));
      retiredFactIdsBySupersedingSlug.set(fact.supersededBySlug, retiredIds);
    }
    for (const memory of task.hubSeed.memories ?? []) {
      upsertBenchMemory(store, {
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        slug: memory.slug,
        content: memory.content,
        kind: memory.kind,
        tags: memory.tags,
        decoy: memory.decoy,
        confidence: memory.confidence,
        supersedes: retiredMemoryIdsBySupersedingSlug.get(memory.slug),
        now: input.now
      });
      counts.memories += 1;
    }
    for (const document of task.hubSeed.documents ?? []) {
      store.upsertDocument({
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        sourceUri: `bench-l2://${task.taskId}/${document.path}`,
        path: document.path,
        title: document.title,
        mimeType: "text/markdown",
        content: document.content,
        metadata: {
          bench: true,
          taskId: task.taskId,
          ...(document.authority ? { authority: document.authority } : {}),
          ...(document.supersededBySlug ? { supersededBy: document.supersededBySlug } : {})
        },
        idempotencyKey: stableL2Id("document", input.workspaceId, document.path)
      });
      counts.documents += 1;
    }
    for (const fact of task.hubSeed.facts ?? []) {
      upsertBenchFact(store, {
        workspaceId: input.workspaceId,
        slug: fact.slug,
        statement: fact.statement,
        decoy: fact.decoy,
        confidence: fact.confidence,
        supersedes: retiredFactIdsBySupersedingSlug.get(fact.slug),
        now: input.now
      });
      counts.facts += 1;
    }
    for (const skill of task.hubSeed.skills ?? []) {
      upsertBenchSkill(store, { workspaceId: input.workspaceId, actorId: input.actorId, name: skill.name, description: skill.description, instructions: skill.instructions, decoy: skill.decoy, now: input.now });
      counts.skills += 1;
    }
  }
  return { workspaceId: input.workspaceId, actorId: input.actorId, seedProjectId: project.id, counts };
}

export function l2CellProjectId(assignment: { cellId: string }): string {
  return stableL2Id("cell-project", assignment.cellId);
}

export async function ensureL2CellProjects(
  store: L2SeedStore,
  assignments: Array<{ taskId: string; arm: L2ArmId; rep: number; projectId?: string }>,
  workspaceByArm: Partial<Record<L2ArmId, string>>,
  now: string
): Promise<void> {
  // The Supabase backend hydrates only the operator-scoped workspace into the snapshot,
  // so the seeded bench workspaces are invisible to a snapshot scan there. Probe the
  // backend directly before declaring the workspace unseeded; ownerId falls back to a
  // non-uuid sentinel that the Supabase persist layer replaces with the workspace owner.
  const probe = store as Partial<{ scopeExists(input: { workspaceId: string }): Promise<boolean> }>;
  const seen = new Set<string>();
  const verified = new Map<string, { id: string; ownerId: string }>();
  for (const assignment of assignments) {
    if (assignment.arm === "hub-off" || !assignment.projectId) continue;
    if (seen.has(assignment.projectId)) continue;
    seen.add(assignment.projectId);
    const workspaceId = workspaceByArm[assignment.arm];
    if (!workspaceId) {
      throw new Error(`bench-l2 run --live has no bench workspace mapping for arm '${assignment.arm}'.`);
    }
    let workspace = verified.get(workspaceId);
    if (!workspace) {
      const local = store.snapshot().workspaces.find((item) => item.id === workspaceId || item.slug === workspaceId);
      if (local) {
        workspace = { id: local.id, ownerId: local.ownerId };
      } else if (await probe.scopeExists?.({ workspaceId })) {
        workspace = { id: workspaceId, ownerId: "bench-l2" };
      }
      if (!workspace) {
        throw new Error(`bench-l2 run --live requires seeded workspace '${workspaceId}'. Run 'hub bench-l2 seed' first.`);
      }
      verified.set(workspaceId, workspace);
    }
    ensureBenchProject(store, {
      workspaceId: workspace.id,
      ownerId: workspace.ownerId,
      slug: assignment.projectId,
      projectId: assignment.projectId,
      name: `bench-l2 ${assignment.taskId} ${assignment.arm} r${assignment.rep}`,
      now
    });
  }
}
