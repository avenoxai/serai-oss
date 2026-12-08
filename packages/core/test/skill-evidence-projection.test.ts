import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildContextBundle } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { buildSearchableRecords } from "../src/retrieval/records.js";
import { listSkillImprovements, runGardenerPassOnStore, type AttentionRankedRecommendation } from "../src/skill-gardener.js";
import {
  PROJECT_SAFE_SKILL_EVIDENCE_VIEWER,
  SKILL_EVIDENCE_REPORT_PASS_THROUGH_FIELDS,
  projectSkillEvidenceReportForViewer,
  projectSkillForgeClusterForViewer,
  projectSkillImprovementForViewer,
  projectSkillImprovementsForViewer,
  resolveSkillEvidenceViewer
} from "../src/skill-evidence-projection.js";
import { createSkillForgeObservation } from "../src/skill-forge/evaluate.js";
import { materializeCrossActorCluster, suppressedLowSignalObservationCount } from "../src/skill-forge-aggregation.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { handleSkills } from "../src/tool-executors/native-handlers/skills.js";
import type { ToolExecutionInput } from "../src/tool-executors.js";
import type { SkillAttention } from "../src/skill-forge/usage.js";
import type { HubDataset, SkillForgeCluster, SkillImprovementRecommendation } from "../src/types.js";

const RAW_ACTOR = "actor_cross_seat_secret";
const RAW_OBSERVATION = "observation_cross_seat_secret";
const RAW_RECEIPT = "receipt_cross_seat_secret";
const RAW_EVIDENCE = `{"actorIds":["${RAW_ACTOR}"],"receiptId":"${RAW_RECEIPT}"}`;

const cluster: SkillForgeCluster = {
  id: "cluster_sec_05a",
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  scope: "project",
  workflowFingerprint: "workflow_cross_seat_secret",
  correctionHash: "correction_cross_seat_secret",
  observationIds: [RAW_OBSERVATION],
  observationCount: 1,
  sessionCount: 1,
  actorIds: [RAW_ACTOR],
  signalKinds: ["workflow-correction"],
  recommendedAction: "create-cross-actor-skill",
  confidence: 0.9,
  metadata: { sourceReceiptIds: [RAW_RECEIPT], evidenceHash: "evidence_hash_secret" },
  createdAt: "2026-08-11T08:00:00.000Z",
  updatedAt: "2026-08-11T08:00:00.000Z"
};

const improvement: SkillImprovementRecommendation = {
  id: "improvement_sec_05a",
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  scope: "project",
  clusterId: cluster.id,
  clusterRevision: 1,
  recommendedAction: "create-cross-actor-skill",
  skillName: "Cross-seat candidate",
  sources: [{ kind: "forge-cluster", detail: `receipt ${RAW_RECEIPT}`, evidence: RAW_EVIDENCE }],
  verdict: null,
  status: "open",
  decisionReceiptId: RAW_RECEIPT,
  resolvedBy: RAW_ACTOR,
  createdAt: "2026-08-11T08:00:00.000Z",
  updatedAt: "2026-08-11T08:00:00.000Z"
};

describe("SEC-05A project-safe skill evidence projections", () => {
  it("redacts repeated literal metacharacter identifiers longest-first without touching similar text", () => {
    const actor = "actor.+[x]\\tail";
    const longerActor = `${actor}.extended`;
    const similar = "actorX+[x]\\tail";
    const raw = { ...structuredClone(cluster), actorIds: [actor, longerActor],
      metadata: { detail: `${longerActor} ${actor} ${actor} near ${similar}` } };

    const projected = projectSkillForgeClusterForViewer(raw, { role: "viewer", actorIds: ["outsider"] });
    const detail = projected.metadata!.detail as string;

    expect(detail).not.toContain(actor);
    expect(detail).not.toContain(".extended");
    expect(detail).toContain(`near ${similar}`);
    const refs = detail.match(/opaque:identifier:[a-f0-9]{24}/g);
    expect(refs).toHaveLength(3);
    expect(refs![1]).toBe(refs![2]);
    expect(refs![0]).not.toBe(refs![1]);
    expect(projectSkillForgeClusterForViewer(raw, { role: "owner" })).toBe(raw);
  });

  it("keeps the dismisser's literal metacharacter identity visible only in its own dismissal reason", () => {
    const resolver = "seat.+[mine]\\identity";
    const other = "actor.+[other]\\identity";
    const sourceCluster = { ...structuredClone(cluster), actorIds: [other] };
    const dismissed = { ...structuredClone(improvement), status: "dismissed" as const, resolvedBy: resolver,
      dismissReason: `${resolver} dismissed ${other}; ${resolver}`,
      sources: [{ kind: "forge-cluster" as const, detail: `${resolver} ${other}`, evidence: RAW_EVIDENCE }] };

    const own = projectSkillImprovementForViewer(dismissed, { role: "editor", actorIds: [resolver] }, sourceCluster);
    expect(own.resolvedBy).toBe(resolver);
    expect(own.dismissReason!.split(resolver)).toHaveLength(3);
    expect(own.dismissReason).not.toContain(other);
    expect(own.sources[0]!.detail).not.toContain(resolver);
    expect(own.sources[0]!.detail).not.toContain(other);

    const outsider = projectSkillImprovementForViewer(dismissed, { role: "viewer", actorIds: ["outsider"] }, sourceCluster);
    expect(outsider.dismissReason).not.toContain(resolver);
    expect(outsider.dismissReason).not.toContain(other);
    expect(outsider.resolvedBy).toMatch(/^opaque:actorId:/);
  });

  it("omits raw cross-seat actor/evidence identifiers for an ordinary viewer", () => {
    const projectedCluster = projectSkillForgeClusterForViewer(cluster, { role: "viewer", actorIds: ["actor_viewer"] });
    const projectedImprovement = projectSkillImprovementForViewer(
      improvement,
      { role: "viewer", actorIds: ["actor_viewer"] },
      cluster
    );
    const serialized = JSON.stringify({ projectedCluster, projectedImprovement });

    for (const raw of [RAW_ACTOR, RAW_OBSERVATION, RAW_RECEIPT, RAW_EVIDENCE]) {
      expect(serialized).not.toContain(raw);
    }
    expect(projectedCluster.actorIds[0]).toMatch(/^opaque:actorId:/);
    expect(projectedCluster.observationIds[0]).toMatch(/^opaque:observationId:/);
    expect(projectedImprovement.sources[0]?.evidence).toMatch(/^opaque:evidence:/);
    expect(projectedImprovement.resolvedBy).toMatch(/^opaque:actorId:/);
  });

  it("leaves owner and aligned-seat projections unchanged", () => {
    expect(projectSkillForgeClusterForViewer(cluster, { role: "owner" })).toBe(cluster);
    expect(projectSkillImprovementForViewer(improvement, { role: "owner" }, cluster)).toBe(improvement);

    const aligned = { role: "viewer" as const, actorIds: [RAW_ACTOR] };
    expect(projectSkillForgeClusterForViewer(cluster, aligned)).toBe(cluster);
    expect(projectSkillImprovementForViewer(improvement, aligned, cluster)).toBe(improvement);
  });
});

// ISO-2 (2026-08-07 security audit, verified 2026-09-24): SEC-05A projected frames and the web
// dashboard, but the MCP/CLI list reads and search indexing still returned raw evidence. These pin
// the shared pieces those paths now use.
describe("SEC-05A beyond frames: viewer resolution, list projection, and search indexing (ISO-2)", () => {
  const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" } as const;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-11T09:00:00.000Z"));
  });

  afterEach(() => vi.useRealTimers());

  // The owner seat's agent (agent_codex) is the cluster's only actor. user_reader holds a viewer
  // seat through agent_readonly; user_ayse holds an editor seat through agent_ayse.
  function crossSeatDataset(clusterActorIds: string[] = ["agent_codex"]): HubDataset {
    const dataset = createDemoDataset();
    const codex = dataset.actors.find((actor) => actor.id === "agent_codex")!;
    dataset.actors.push({ ...codex, id: "agent_ayse", ownerId: "user_ayse" });
    const ownerCluster: SkillForgeCluster = { ...cluster, ...SCOPE, id: "cluster_iso_2", actorIds: clusterActorIds };
    dataset.skillForgeClusters = [ownerCluster];
    dataset.skillImprovements = [{
      ...improvement,
      ...SCOPE,
      id: "improvement_iso_2",
      clusterId: ownerCluster.id,
      status: "open"
    }];
    return dataset;
  }

  it.each([
    ["an owner-seat agent", "agent_codex", "owner"],
    ["a viewer-seat agent", "agent_readonly", "viewer"],
    ["an editor-seat agent", "agent_ayse", "editor"]
  ] as const)("resolves %s to its seat role and every identity that seat owns", (_label, actorId, role) => {
    const dataset = crossSeatDataset();
    const viewer = resolveSkillEvidenceViewer(dataset, { ...SCOPE, actorId });
    const seatOwner = dataset.actors.find((actor) => actor.id === actorId)!.ownerId;

    expect(viewer.role).toBe(role);
    expect([...(viewer.actorIds ?? [])].sort()).toEqual(
      dataset.actors.filter((actor) => actor.workspaceId === SCOPE.workspaceId && actor.ownerId === seatOwner).map((actor) => actor.id).sort()
    );
  });

  it.each([["an unknown actor", "agent_nobody"], ["no actor", undefined]])(
    "fails closed for %s: no role, no identities, every row projected",
    (_label, actorId) => {
      const dataset = crossSeatDataset();
      const viewer = resolveSkillEvidenceViewer(dataset, { ...SCOPE, actorId });

      expect(viewer).toEqual({ role: undefined, actorIds: [] });
      const [projected] = projectSkillImprovementsForViewer(dataset, dataset.skillImprovements, viewer);
      // RAW_EVIDENCE carries quotes that JSON escapes; its quote-free parts are what can leak.
      for (const raw of [RAW_ACTOR, RAW_RECEIPT]) expect(JSON.stringify(projected)).not.toContain(raw);
      expect(projected?.sources[0]?.evidence).toMatch(/^opaque:evidence:/);
    }
  );

  it("hides raw evidence from a seat outside the cluster and keeps it for the owner and an aligned seat", () => {
    const dataset = crossSeatDataset(["agent_codex", "agent_ayse"]);
    const listed = listSkillImprovements(dataset, SCOPE);
    const project = (actorId: string) =>
      projectSkillImprovementsForViewer(dataset, listed, resolveSkillEvidenceViewer(dataset, { ...SCOPE, actorId }));

    const outsider = JSON.stringify(project("agent_readonly"));
    for (const raw of [RAW_ACTOR, RAW_RECEIPT]) expect(outsider).not.toContain(raw);
    expect(project("agent_readonly")[0]?.sources[0]?.evidence).toMatch(/^opaque:evidence:/);

    expect(project("agent_codex")).toEqual(listed);
    expect(project("agent_ayse")).toEqual(listed);
  });

  it("projects a list read exactly as the context frame projects the same rows for the same actor", () => {
    const dataset = crossSeatDataset();
    for (const actorId of ["agent_readonly", "agent_codex"]) {
      const bundle = buildContextBundle(dataset, {
        ...SCOPE,
        actorId,
        surface: "codex",
        task: "skill improvement audit",
        collectionLimits: { skillImprovements: 20 }
      });
      const listed = projectSkillImprovementsForViewer(
        dataset,
        listSkillImprovements(dataset, SCOPE),
        resolveSkillEvidenceViewer(dataset, { ...SCOPE, actorId })
      );
      const byId = (rows: SkillImprovementRecommendation[]) => new Map(rows.map((row) => [row.id, row]));

      expect(bundle.skillImprovements.length).toBeGreaterThan(0);
      expect(byId(listed)).toEqual(byId(bundle.skillImprovements));
    }
  });

  it("indexes the project-safe projection for every reader, owner included, so the shared index never holds raw evidence", () => {
    const dataset = crossSeatDataset();
    const recordFor = (actorId: string) =>
      buildSearchableRecords(dataset, { ...SCOPE, actorId, surface: "codex", task: "skill improvement audit" })
        .find((record) => record.id === "retr_skill_improvement_improvement_iso_2");

    const ownerRecord = recordFor("agent_codex");
    const viewerRecord = recordFor("agent_readonly");
    expect(ownerRecord).toBeDefined();
    for (const raw of [RAW_EVIDENCE, RAW_ACTOR, RAW_RECEIPT]) expect(ownerRecord!.content).not.toContain(raw);
    // Viewer-independent content keeps one embedding row per record, with no per-reader churn.
    expect(viewerRecord?.content).toBe(ownerRecord!.content);
    expect(ownerRecord!.content).toContain(improvement.skillName);
    expect(ownerRecord!.content).toContain(
      projectSkillImprovementForViewer(dataset.skillImprovements[0]!, PROJECT_SAFE_SKILL_EVIDENCE_VIEWER, dataset.skillForgeClusters[0])
        .sources[0]!.evidence!
    );
  });
});

// ISO-2b (review F3 of wave-vq-0924 Q2-sec). The list reads were projected, but three more outputs
// handed a seat outside a cluster the raw evidence SEC-05A hides: Skill Forge aggregation and
// gardener reports (clusters, cross-actor artifacts, inbox rows), and the resolve/dismiss response.
// And because the resolver of a row counted as aligned, dismissing an open row was enough to read
// its raw evidence from then on.
describe("SEC-05A over Skill Forge reports and decision responses (ISO-2b)", () => {
  const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" } as const;
  const MULTI_ACTOR_CLUSTER: SkillForgeCluster = {
    ...cluster,
    ...SCOPE,
    id: "cluster_iso_2b",
    actorIds: ["agent_codex", RAW_ACTOR]
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-11T09:00:00.000Z"));
  });

  afterEach(() => vi.useRealTimers());

  // agent_codex holds the owner seat; agent_ayse (user_ayse) holds an editor seat and is in no
  // cluster unless a test puts it there.
  function seatedDataset(clusters: SkillForgeCluster[] = [MULTI_ACTOR_CLUSTER]): HubDataset {
    const dataset = createDemoDataset();
    const codex = dataset.actors.find((actor) => actor.id === "agent_codex")!;
    dataset.actors.push({ ...codex, id: "agent_ayse", ownerId: "user_ayse" });
    dataset.skillForgeClusters = clusters;
    dataset.skillImprovements = [{ ...improvement, ...SCOPE, id: "improvement_iso_2b", clusterId: clusters[0]?.id, resolvedBy: undefined }];
    return dataset;
  }

  const viewerFor = (dataset: HubDataset, actorId: string) => resolveSkillEvidenceViewer(dataset, { ...SCOPE, actorId });

  describe("the resolver of a row", () => {
    it("is not aligned by a dismissal: dismissing hands the dismisser no raw evidence, only its own name back", () => {
      const dataset = seatedDataset();
      const dismissed: SkillImprovementRecommendation = {
        ...dataset.skillImprovements[0]!,
        status: "dismissed",
        resolvedBy: "agent_ayse",
        dismissReason: "not a workflow we run",
        dismissedAt: "2026-08-11T09:00:00.000Z"
      };

      const projected = projectSkillImprovementForViewer(dismissed, viewerFor(dataset, "agent_ayse"), MULTI_ACTOR_CLUSTER);

      for (const raw of [RAW_ACTOR, RAW_RECEIPT]) expect(JSON.stringify(projected)).not.toContain(raw);
      expect(projected.sources[0]?.evidence).toMatch(/^opaque:evidence:/);
      expect(projected.decisionReceiptId).toMatch(/^opaque:receiptId:/);
      // The seat's own identity is not evidence about anyone else.
      expect(projected.resolvedBy).toBe("agent_ayse");
      expect(projected.dismissReason).toBe("not a workflow we run");
    });

    it.each(["agent_ayse", "11111111-1111-4111-8111-111111111111"])(
      "keeps only the dismisser's own id raw in its reason (%s), without granting evidence access",
      (resolver) => {
        const other = "22222222-2222-4222-8222-222222222222";
        const dismissed = { ...improvement, status: "dismissed" as const, resolvedBy: resolver,
          dismissReason: `${resolver} dismissed evidence from ${RAW_ACTOR}, ${other} and ${RAW_RECEIPT}`,
          sources: [{ kind: "forge-cluster" as const, detail: `${resolver} ${other}`, evidence: RAW_EVIDENCE }] };
        const own = projectSkillImprovementForViewer(dismissed, { role: "editor", actorIds: [resolver] }, cluster);
        expect(own.dismissReason).toContain(resolver);
        for (const raw of [RAW_ACTOR, other, RAW_RECEIPT]) expect(own.dismissReason).not.toContain(raw);
        expect(own.sources[0]!.detail).not.toContain(resolver);
        expect(own.sources[0]!.evidence).toMatch(/^opaque:/);
        const outsider = projectSkillImprovementForViewer(dismissed, { role: "editor", actorIds: ["outsider"] }, cluster);
        expect(outsider.dismissReason).not.toContain(resolver);
        expect(outsider.resolvedBy).toMatch(/^opaque:/);
      }
    );

    it("is aligned by a verified resolution, which needs its own recorded contribution to the skill", () => {
      const dataset = seatedDataset();
      const resolved: SkillImprovementRecommendation = {
        ...dataset.skillImprovements[0]!,
        clusterId: undefined,
        skillId: "skill_iso_2b",
        status: "resolved",
        resolvedBy: "agent_ayse",
        resolvedAt: "2026-08-11T09:00:00.000Z"
      };

      expect(projectSkillImprovementForViewer(resolved, viewerFor(dataset, "agent_ayse"))).toBe(resolved);
    });

    it("still opaques another seat's resolver", () => {
      const dataset = seatedDataset();
      const resolved: SkillImprovementRecommendation = { ...dataset.skillImprovements[0]!, status: "resolved", resolvedBy: RAW_ACTOR };

      const projected = projectSkillImprovementForViewer(resolved, viewerFor(dataset, "agent_ayse"), MULTI_ACTOR_CLUSTER);

      expect(projected.resolvedBy).toMatch(/^opaque:actorId:/);
    });
  });

  describe("projectSkillEvidenceReportForViewer", () => {
    function report(dataset: HubDataset) {
      // The aggregator's result shape: the low-signal count rides the array as a hidden property.
      const clusters: SkillForgeCluster[] = [MULTI_ACTOR_CLUSTER];
      Object.defineProperty(clusters, "suppressedLowSignal", { value: 2, enumerable: false });
      const artifact = materializeCrossActorCluster(MULTI_ACTOR_CLUSTER);
      const row = dataset.skillImprovements[0]!;
      const attention = { marker: "attention survives" } as unknown as SkillAttention;
      const ranked: AttentionRankedRecommendation = { ...row, attention };
      return {
        clusters,
        persisted: 1,
        crossActorArtifacts: [artifact],
        crossActorRecommendations: [{ clusterId: MULTI_ACTOR_CLUSTER.id, receiptId: "receipt_this_pass", artifact }],
        recommendations: [ranked],
        forgeClusterInboxUpserts: [row],
        policy: { cadence: "nightly", noGenerativeModel: true }
      };
    }

    it("projects every evidence-bearing section for a seat outside the cluster and leaves the rest alone", () => {
      const dataset = seatedDataset();
      const raw = report(dataset);

      const projected = projectSkillEvidenceReportForViewer(dataset, raw, viewerFor(dataset, "agent_ayse"), SCOPE);

      const serialized = JSON.stringify(projected);
      for (const leaked of [RAW_ACTOR, RAW_OBSERVATION, RAW_RECEIPT, "workflow_cross_seat_secret"]) {
        expect(serialized).not.toContain(leaked);
      }
      expect(projected.clusters[0]!.actorIds.every((id) => id.startsWith("opaque:actorId:"))).toBe(true);
      expect(projected.clusters[0]!.observationIds[0]).toMatch(/^opaque:observationId:/);
      expect(suppressedLowSignalObservationCount(projected.clusters)).toBe(2);
      expect(projected.crossActorArtifacts[0]!.actorIds.every((id) => id.startsWith("opaque:actorId:"))).toBe(true);
      expect(projected.crossActorArtifacts[0]!.sharedPath).toBe(raw.crossActorArtifacts[0]!.sharedPath);
      expect(projected.crossActorRecommendations[0]!.artifact).toEqual(projected.crossActorArtifacts[0]);
      expect(projected.crossActorRecommendations[0]!.receiptId).toBe("receipt_this_pass");
      expect(projected.recommendations[0]!.sources[0]!.evidence).toMatch(/^opaque:evidence:/);
      expect(projected.recommendations[0]!.attention).toBe(raw.recommendations[0]!.attention);
      expect(projected.forgeClusterInboxUpserts[0]!.sources[0]!.evidence).toMatch(/^opaque:evidence:/);
      expect(projected.persisted).toBe(1);
      expect(projected.policy).toBe(raw.policy);
      // Output only: the report the caller passed in still holds the raw rows.
      expect(raw.clusters[0]!.actorIds).toEqual(MULTI_ACTOR_CLUSTER.actorIds);
    });

    it("returns the report itself for the owner seat", () => {
      const dataset = seatedDataset();
      const raw = report(dataset);

      expect(projectSkillEvidenceReportForViewer(dataset, raw, viewerFor(dataset, "agent_codex"), SCOPE)).toBe(raw);
    });

    it("keeps raw evidence for a seat whose agent is one of the cluster's actors", () => {
      const aligned = { ...MULTI_ACTOR_CLUSTER, actorIds: ["agent_codex", "agent_ayse"] };
      const dataset = seatedDataset([aligned]);
      const raw = { ...report(dataset), clusters: [aligned], crossActorArtifacts: [materializeCrossActorCluster(aligned)] };

      const projected = projectSkillEvidenceReportForViewer(dataset, raw, viewerFor(dataset, "agent_ayse"), SCOPE);

      expect(projected.clusters[0]).toBe(aligned);
      expect(projected.crossActorArtifacts[0]).toBe(raw.crossActorArtifacts[0]);
      expect(projected.forgeClusterInboxUpserts[0]).toBe(raw.forgeClusterInboxUpserts[0]);
    });

    it("judges a row by a cluster the report carries even when the store does not hold it yet (a dry run)", () => {
      const aligned = { ...MULTI_ACTOR_CLUSTER, actorIds: ["agent_codex", "agent_ayse"] };
      const dataset = seatedDataset([aligned]);
      const raw = { clusters: [aligned], forgeClusterInboxUpserts: dataset.skillImprovements };
      const storeWithoutIt = { ...dataset, skillForgeClusters: [] };

      const projected = projectSkillEvidenceReportForViewer(storeWithoutIt, raw, viewerFor(dataset, "agent_ayse"), SCOPE);

      expect(projected.forgeClusterInboxUpserts[0]).toBe(dataset.skillImprovements[0]);
    });

    it("uses unsaved extra clusters for alignment without adding JSON fields or exposing outsiders' evidence", () => {
      const aligned = { ...MULTI_ACTOR_CLUSTER, actorIds: ["agent_codex", "agent_ayse"] };
      const dataset = seatedDataset([aligned]);
      const raw = { mode: "dry-run", forgeClusterInboxUpserts: dataset.skillImprovements };
      const project = (actorId: string) => projectSkillEvidenceReportForViewer(
        { skillForgeClusters: [] }, raw, viewerFor(dataset, actorId), SCOPE, [aligned]
      );
      expect(project("agent_ayse").forgeClusterInboxUpserts[0]).toBe(raw.forgeClusterInboxUpserts[0]);
      expect(project("agent_readonly").forgeClusterInboxUpserts[0]!.sources[0]!.evidence).toMatch(/^opaque:/);
      expect(Object.keys(JSON.parse(JSON.stringify(project("agent_ayse"))))).toEqual(Object.keys(raw));
    });

    it("fails closed on a row whose cluster neither the store nor the report holds", () => {
      const dataset = seatedDataset([{ ...MULTI_ACTOR_CLUSTER, actorIds: ["agent_codex", "agent_ayse"] }]);
      const raw = { forgeClusterInboxUpserts: dataset.skillImprovements };

      const projected = projectSkillEvidenceReportForViewer({ skillForgeClusters: [] }, raw, viewerFor(dataset, "agent_ayse"), SCOPE);

      expect(projected.forgeClusterInboxUpserts[0]!.sources[0]!.evidence).toMatch(/^opaque:evidence:/);
    });
  });

  // DO-3730. The non-owner view is built from named fields, not from a copy of the report: a
  // field the projection does not know is left out instead of passing through.
  describe("projectSkillEvidenceReportForViewer: unknown top-level fields", () => {
    const UNKNOWN = {
      futureRows: [{ actorId: RAW_ACTOR, receiptId: RAW_RECEIPT }],
      futureNote: `observed by ${RAW_ACTOR}`,
      futureCount: 3
    };

    function knownReport(dataset: HubDataset) {
      return {
        clusters: [MULTI_ACTOR_CLUSTER],
        persisted: 1,
        forgeClusterInboxUpserts: [dataset.skillImprovements[0]!],
        policy: { cadence: "nightly", noGenerativeModel: true }
      };
    }

    it("drops an unknown field for a seat outside the cluster and keeps every known one in order", () => {
      const dataset = seatedDataset();
      const known = knownReport(dataset);
      // Unknown fields before, between and after the known ones.
      const raw = { futureRows: UNKNOWN.futureRows, ...known, futureNote: UNKNOWN.futureNote, futureCount: UNKNOWN.futureCount };

      const projected = projectSkillEvidenceReportForViewer(dataset, raw, viewerFor(dataset, "agent_ayse"), SCOPE);

      expect(Object.keys(projected)).toEqual(Object.keys(known));
      for (const key of Object.keys(UNKNOWN)) expect(projected).not.toHaveProperty(key);
      const serialized = JSON.stringify(projected);
      for (const leaked of [RAW_ACTOR, RAW_RECEIPT]) expect(serialized).not.toContain(leaked);
      // The known fields read exactly as they do without the unknown ones beside them.
      expect(projected).toEqual(projectSkillEvidenceReportForViewer(dataset, known, viewerFor(dataset, "agent_ayse"), SCOPE));
      expect(projected.persisted).toBe(1);
      expect(projected.policy).toBe(known.policy);
      // Output only: the caller's report still holds what it held.
      expect(raw.futureRows).toBe(UNKNOWN.futureRows);
    });

    it("drops it for a seat whose agent IS in the cluster too: alignment is per row, not per report", () => {
      const aligned = { ...MULTI_ACTOR_CLUSTER, actorIds: ["agent_codex", "agent_ayse"] };
      const dataset = seatedDataset([aligned]);
      const raw = { clusters: [aligned], persisted: 1, ...UNKNOWN };

      const projected = projectSkillEvidenceReportForViewer(dataset, raw, viewerFor(dataset, "agent_ayse"), SCOPE);

      expect(projected.clusters[0]).toBe(aligned);
      expect(Object.keys(projected)).toEqual(["clusters", "persisted"]);
    });

    it("drops it for a viewer with no role and no identities", () => {
      const dataset = seatedDataset();
      const raw = { clusters: [] as SkillForgeCluster[], persisted: 1, ...UNKNOWN };
      const projected = projectSkillEvidenceReportForViewer(dataset, raw, PROJECT_SAFE_SKILL_EVIDENCE_VIEWER, SCOPE);
      expect(projected).toEqual({ clusters: [], persisted: 1 });
    });

    it("leaves the owner's view unchanged: the report itself, unknown fields included", () => {
      const dataset = seatedDataset();
      const raw = { ...knownReport(dataset), ...UNKNOWN };

      const projected = projectSkillEvidenceReportForViewer(dataset, raw, viewerFor(dataset, "agent_codex"), SCOPE);

      expect(projected).toBe(raw);
      expect(projected.futureRows).toBe(UNKNOWN.futureRows);
    });

    it.each([
      { label: "an empty report", raw: {} },
      { label: "a section key holding undefined", raw: { clusters: undefined, persisted: 0 } },
      { label: "empty sections", raw: { clusters: [], recommendations: [], crossActorArtifacts: [], crossActorRecommendations: [], forgeClusterInboxUpserts: [] } }
    ])("keeps the shape of $label", ({ raw }) => {
      const dataset = seatedDataset();
      const projected = projectSkillEvidenceReportForViewer(dataset, raw, viewerFor(dataset, "agent_ayse"), SCOPE);
      expect(projected).toEqual(raw);
      expect(Object.keys(projected)).toEqual(Object.keys(raw));
    });

    it("names no evidence section among the fields that pass through unprojected", () => {
      const sections = ["clusters", "recommendations", "forgeClusterInboxUpserts", "crossActorArtifacts", "crossActorRecommendations"];
      for (const section of sections) expect(SKILL_EVIDENCE_REPORT_PASS_THROUGH_FIELDS).not.toContain(section);
      expect(new Set(SKILL_EVIDENCE_REPORT_PASS_THROUGH_FIELDS).size).toBe(SKILL_EVIDENCE_REPORT_PASS_THROUGH_FIELDS.length);
    });

    // The guard that makes the list a decision: every field a real gardener pass reports is either
    // a projected section or a named pass-through field, so a non-owner's view of today's report
    // has the same keys as the owner's. A new pass field fails here until it is classified.
    it.each([{ mode: "dry-run", apply: false }, { mode: "apply", apply: true }])(
      "keeps every field of a real gardener $mode pass for a seat outside it",
      ({ mode, apply }) => {
        const dataset = seatedDataset();
        const workspace = dataset.workspaces.find((item) => item.id === SCOPE.workspaceId)!;
        workspace.settings = { ...(workspace.settings ?? {}), gardener: { enabled: true, intervalHours: 168, minIdleHours: 2 } };
        const skill = dataset.skills.find((item) => item.status === "active" && item.projectId === SCOPE.projectId)!;
        const store = new InMemoryHubStore(dataset);
        const pass = runGardenerPassOnStore(store, {
          ...SCOPE,
          actorId: "agent_codex",
          surface: "codex",
          apply,
          doctorFindings: [{ skillId: skill.id, kind: "missing-path", detail: "docs/missing.md", evidence: "docs/missing.md" }],
          now: "2026-08-11T09:00:00.000Z"
        });
        expect(pass.mode).toBe(mode);
        expect(pass.recommendations.length).toBeGreaterThan(0);
        const after = store.snapshot();

        const projected = projectSkillEvidenceReportForViewer(after, pass, viewerFor(after, "agent_ayse"), SCOPE, pass.projectionClusters);

        expect(Object.keys(projected)).toEqual(Object.keys(pass));
      }
    );
  });

  describe("native Skill Forge handlers", () => {
    const SESSION = "session_iso_2b";

    function executionInput(store: InMemoryHubStore, toolName: string, actorId: string): ToolExecutionInput {
      const dataset = store.snapshot();
      const row = dataset.tools.find((tool) => tool.name === "hub.propose_skill");
      if (!row) throw new Error("demo catalog is missing hub.propose_skill");
      return {
        dataset,
        store,
        ...SCOPE,
        actorId,
        surface: "mcp",
        sessionId: SESSION,
        tool: { ...row, name: toolName },
        executorBackend: "direct"
      };
    }

    // agent_codex and agent_readonly converge on one workflow; agent_ayse is in neither session.
    function convergingStore(): InMemoryHubStore {
      const dataset = seatedDataset([]);
      dataset.skillImprovements = [];
      dataset.receipts = [];
      const base = {
        ...SCOPE,
        surface: "codex" as const,
        eventName: "Stop" as const,
        task: "shared cross actor deploy verify workflow",
        signalKinds: ["tool-sequence" as const],
        sourceReceiptIds: ["receipt_iso_2b_source"]
      };
      dataset.skillForgeObservations = [
        { ...createSkillForgeObservation({ ...base, actorId: "agent_codex", sessionId: "session_a", toolName: "pnpm.test" }), id: "obs_iso_2b_1", workflowFingerprint: "wf_iso_2b", summary: "shared cross actor deploy verify harden pnpm.test", embedding: [1, 0], createdAt: "2026-08-11T08:00:00.000Z" },
        { ...createSkillForgeObservation({ ...base, actorId: "agent_readonly", sessionId: "session_b", toolName: "pnpm.typecheck" }), id: "obs_iso_2b_2", workflowFingerprint: "wf_iso_2b", summary: "shared cross actor deploy verify harden pnpm.typecheck", embedding: [1, 0], createdAt: "2026-08-11T08:01:00.000Z" },
        { ...createSkillForgeObservation({ ...base, actorId: "agent_readonly", sessionId: "session_b", toolName: "pnpm.build" }), id: "obs_iso_2b_3", workflowFingerprint: "wf_iso_2b", summary: "shared cross actor deploy verify harden pnpm.build", embedding: [1, 0], createdAt: "2026-08-11T08:02:00.000Z" }
      ];
      return new InMemoryHubStore(dataset);
    }

    type AggregationOutput = {
      clusters: SkillForgeCluster[];
      crossActorArtifacts: Array<{ actorIds: string[]; sharedPath: string }>;
      crossActorRecommendations: Array<{ artifact: { actorIds: string[] } }>;
    };

    const aggregate = async (store: InMemoryHubStore, actorId: string) =>
      await handleSkills(executionInput(store, "hub.run_skill_forge_aggregation", actorId), {}) as AggregationOutput;

    it("hub.run_skill_forge_aggregation gives a seat outside the cluster opaque actors, observations and artifacts", async () => {
      const store = convergingStore();

      const output = await aggregate(store, "agent_ayse");

      expect(output.clusters.length).toBeGreaterThan(0);
      expect(output.crossActorArtifacts).toHaveLength(1);
      const serialized = JSON.stringify(output);
      for (const raw of ["agent_readonly", "obs_iso_2b_1", "obs_iso_2b_3", "receipt_iso_2b_source", "wf_iso_2b"]) {
        expect(serialized).not.toContain(raw);
      }
      expect(output.crossActorArtifacts[0]!.actorIds.every((id) => id.startsWith("opaque:actorId:"))).toBe(true);
      expect(output.crossActorRecommendations[0]!.artifact.actorIds).toEqual(output.crossActorArtifacts[0]!.actorIds);
      // The store keeps the raw cluster: projection is what the caller reads, never what persists.
      expect(store.snapshot().skillForgeClusters.some((row) => row.actorIds.includes("agent_readonly"))).toBe(true);
    });

    it("hub.run_skill_forge_aggregation reports the same fields to a seat outside the cluster as to the owner", async () => {
      const owner = await aggregate(convergingStore(), "agent_codex");
      const outside = await aggregate(convergingStore(), "agent_ayse");

      expect(Object.keys(outside)).toEqual(Object.keys(owner));
      expect(Object.keys(outside)).toEqual(["clusters", "persisted", "crossActorArtifacts", "crossActorRecommendations", "policy"]);
      expect((outside as unknown as { policy: unknown }).policy).toEqual((owner as unknown as { policy: unknown }).policy);
    });

    it.each([["the owner seat", "agent_codex"], ["a seat whose agent is in the cluster", "agent_readonly"]])(
      "hub.run_skill_forge_aggregation keeps raw cluster evidence for %s",
      async (_label, actorId) => {
        const output = await aggregate(convergingStore(), actorId);

        expect(output.crossActorArtifacts[0]!.actorIds.sort()).toEqual(["agent_codex", "agent_readonly"]);
        expect(output.clusters.some((row) => row.observationIds.includes("obs_iso_2b_1"))).toBe(true);
      }
    );

    const dismiss = async (store: InMemoryHubStore, actorId: string) =>
      await handleSkills(executionInput(store, "hub.resolve_skill_improvement", actorId), {
        id: "improvement_iso_2b",
        resolution: "dismissed",
        reason: "not a workflow we run"
      }) as { improvement: SkillImprovementRecommendation };

    it("hub.resolve_skill_improvement answers a dismissal from outside the cluster with the projected row, and later reads stay projected", async () => {
      const store = new InMemoryHubStore(seatedDataset());

      const { improvement: answered } = await dismiss(store, "agent_ayse");

      for (const raw of [RAW_ACTOR, RAW_RECEIPT]) expect(JSON.stringify(answered)).not.toContain(raw);
      expect(answered.status).toBe("dismissed");
      expect(answered.resolvedBy).toBe("agent_ayse");
      expect(answered.sources[0]?.evidence).toMatch(/^opaque:evidence:/);
      const snapshot = store.snapshot();
      const [relisted] = projectSkillImprovementsForViewer(snapshot, listSkillImprovements(snapshot, { ...SCOPE, status: "dismissed" }), viewerFor(snapshot, "agent_ayse"));
      expect(relisted).toEqual(answered);
    });

    it("hub.resolve_skill_improvement answers the owner seat with the raw row", async () => {
      const { improvement: answered } = await dismiss(new InMemoryHubStore(seatedDataset()), "agent_codex");

      expect(answered.sources[0]?.evidence).toBe(RAW_EVIDENCE);
    });
  });
});
