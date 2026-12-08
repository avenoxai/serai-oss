import type { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryHubStore,
  createDemoDataset,
  type SkillImprovementRecommendation,
  type SkillImprovementRecommendationSource
} from "@serai/core";

// A staleness-sourced improvement can only be resolved with caller-supplied doctor findings that
// carry probe context (a filesystem / CLI-verb probe the hub cannot run for the caller). The web
// decision route has no way to supply them, so resolving such a row through it must end in the
// typed refusal: a fixed status, a fixed code and a static message, with the row left open and the
// failed verification on the audit trail. The same refusal is proven in core; this pins the web
// path, which is the only one a dashboard user can reach.

const mocks = vi.hoisted(() => ({
  getRequestDbClient: vi.fn(),
  loadRuntimeStore: vi.fn(),
  flushRuntimeStore: vi.fn()
}));

vi.mock("../lib/request-context", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/request-context")>(),
  getRequestDbClient: mocks.getRequestDbClient
}));

vi.mock("../lib/runtime-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/runtime-store")>(),
  loadRuntimeStore: mocks.loadRuntimeStore,
  flushRuntimeStore: mocks.flushRuntimeStore
}));

import { POST } from "../app/api/skills/improvements/[id]/decision/route";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const NOW = "2026-10-07T04:00:00.000Z";
const IMPROVEMENT_ID = "skill_improvement_staleness_web";
// Quote-free markers: a check over the serialized response cannot pass vacuously.
const DETAIL_MARKER = "missing-path:scripts/stale_probe_marker.sh";
const EVIDENCE_MARKER = "doctor_evidence_marker_web";
const PROBE_REFUSAL = {
  status: 409,
  body: {
    kind: "error",
    message: "Resolving a staleness skill improvement requires caller-supplied doctor findings with probe context.",
    status: 409,
    errorOrigin: "intentional",
    code: "probe_context_required"
  }
} as const;

const STALENESS: SkillImprovementRecommendationSource = {
  kind: "staleness",
  detail: DETAIL_MARKER,
  evidence: EVIDENCE_MARKER
};

function storeWith(sources: SkillImprovementRecommendationSource[]): { store: InMemoryHubStore; skillId: string } {
  const dataset = createDemoDataset();
  const skill = dataset.skills.find((candidate) => candidate.workspaceId === WS && candidate.projectId === PROJECT)
    ?? dataset.skills.find((candidate) => candidate.workspaceId === WS);
  if (!skill) throw new Error("demo dataset carries no skill in the demo workspace");
  // The acting seat has a recorded contribution to the skill, so the contribution guard passes and
  // the staleness guard is the one that answers.
  dataset.resourceContributors = [
    ...(dataset.resourceContributors ?? []),
    {
      id: "contributor_staleness_web",
      workspaceId: WS,
      resourceKind: "skill",
      resourceId: skill.id,
      canonicalKey: `skill:${skill.id}`,
      contributorOwnerId: "user_avenox",
      contributorActorId: ACTOR,
      contentHash: "0".repeat(64),
      contributionKind: "author",
      sourceReceiptIds: [],
      createdAt: NOW
    }
  ];
  const improvement: SkillImprovementRecommendation = {
    id: IMPROVEMENT_ID,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    skillId: skill.id,
    skillName: skill.name,
    sources,
    verdict: null,
    status: "open",
    createdAt: NOW,
    updatedAt: NOW
  };
  dataset.skillImprovements = [improvement];
  return { store: new InMemoryHubStore(dataset), skillId: skill.id };
}

function decisionRequest(body: unknown): NextRequest {
  return new Request(`http://localhost/api/skills/improvements/${IMPROVEMENT_ID}/decision`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: `serai_workspace_id=${WS}; serai_project_id=${PROJECT}`
    },
    body: JSON.stringify(body)
  }) as NextRequest;
}

async function decide(body: unknown, id = IMPROVEMENT_ID) {
  const response = await POST(decisionRequest(body), { params: Promise.resolve({ id }) });
  return { status: response.status, body: await response.json() };
}

describe("POST /api/skills/improvements/[id]/decision on a staleness-sourced improvement", () => {
  let store: InMemoryHubStore;

  function useStore(sources: SkillImprovementRecommendationSource[]) {
    store = storeWith(sources).store;
    mocks.loadRuntimeStore.mockResolvedValue(store);
  }

  const storedRow = () => store.snapshot().skillImprovements.find((row) => row.id === IMPROVEMENT_ID);
  const verificationReceipts = () =>
    store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_verify_skill_improvement");

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    vi.clearAllMocks();
    mocks.getRequestDbClient.mockResolvedValue({ kind: "demo", reason: "explicit-demo" });
    mocks.flushRuntimeStore.mockResolvedValue(undefined);
    useStore([STALENESS]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("refuses a resolution with the typed 409 and a static message", async () => {
    const result = await decide({ resolution: "resolved", actorId: ACTOR });

    expect(result).toEqual(PROBE_REFUSAL);
  });

  it("keeps the refusal free of the row's id, source detail and evidence", async () => {
    const result = await decide({ resolution: "resolved", actorId: ACTOR });

    const serialized = JSON.stringify(result.body);
    expect(serialized).not.toContain(IMPROVEMENT_ID);
    expect(serialized).not.toContain("stale_probe_marker");
    expect(serialized).not.toContain(EVIDENCE_MARKER);
    expect(Object.keys(result.body).sort()).toEqual(["code", "errorOrigin", "kind", "message", "status"]);
  });

  it("leaves the row open, records the failed verification and still flushes it", async () => {
    await decide({ resolution: "resolved", actorId: ACTOR });

    const row = storedRow();
    expect(row?.status).toBe("open");
    expect(row?.resolvedBy).toBeUndefined();
    expect(row?.sources).toEqual([STALENESS]);
    const receipts = verificationReceipts();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ status: "failed", actorId: ACTOR, workspaceId: WS });
    expect(receipts[0]!.metadata).toMatchObject({ improvementId: IMPROVEMENT_ID, verificationStatus: "failed" });
    expect(mocks.flushRuntimeStore).toHaveBeenCalledTimes(1);
  });

  // The body is not a channel for probe context: a caller cannot hand the route findings (or claim
  // an empty list of them) to talk it past the refusal.
  it.each([
    ["an empty findings list", { doctorFindings: [] }],
    ["a findings list for another skill", { doctorFindings: [{ skillId: "skill_other", kind: "missing-path", detail: "x" }] }],
    ["a probed-kinds claim", { probedStalenessKinds: ["missing-path", "dead-command", "missing-tool"] }],
    ["a reason", { reason: "I checked by hand" }]
  ])("refuses the same way when the body carries %s", async (_label, extra) => {
    const result = await decide({ resolution: "resolved", actorId: ACTOR, ...extra });

    expect(result).toEqual(PROBE_REFUSAL);
    expect(storedRow()?.status).toBe("open");
  });

  it.each([
    ["alongside a curation source", [STALENESS, { kind: "curation", detail: "stale for 90 days" }]],
    ["behind a low-effectiveness source", [{ kind: "low-effectiveness", detail: "helped 1 of 9" }, STALENESS]],
    ["twice", [STALENESS, { kind: "staleness", detail: "dead-command:hub retired-verb" }]]
  ] as Array<[string, SkillImprovementRecommendationSource[]]>)(
    "refuses a row carrying a staleness source %s",
    async (_label, sources) => {
      useStore(sources);

      const result = await decide({ resolution: "resolved", actorId: ACTOR });

      expect(result).toEqual(PROBE_REFUSAL);
      expect(storedRow()?.status).toBe("open");
    }
  );

  // Control: the staleness source is what triggers the refusal. The same row, seat and request with
  // no staleness source resolves, so the refusals above are not an artefact of the fixture.
  it("resolves the same row when it carries no staleness source", async () => {
    useStore([{ kind: "curation", detail: "stale for 90 days" }]);

    const result = await decide({ resolution: "resolved", actorId: ACTOR });

    expect(result.status).toBe(201);
    expect(JSON.stringify(result.body)).not.toContain("probe context");
    expect(storedRow()?.status).toBe("resolved");
    expect(verificationReceipts().map((receipt) => receipt.status)).toEqual(["executed"]);
  });

  it("answers the same refusal on a repeat, without resolving on the second try", async () => {
    const first = await decide({ resolution: "resolved", actorId: ACTOR });
    const second = await decide({ resolution: "resolved", actorId: ACTOR });

    expect(first).toEqual(PROBE_REFUSAL);
    expect(second).toEqual(PROBE_REFUSAL);
    expect(storedRow()?.status).toBe("open");
    expect(verificationReceipts().every((receipt) => receipt.status === "failed")).toBe(true);
  });

  // The refusal is specific to resolving. The same row can still be dismissed with a reason.
  it("still lets the row be dismissed with a reason", async () => {
    const result = await decide({ resolution: "dismissed", actorId: ACTOR, reason: "path was moved on purpose" });

    expect(result.status).toBe(201);
    expect(result.body.kind).toBe("demo");
    expect(result.body.result.improvement).toMatchObject({ id: IMPROVEMENT_ID, status: "dismissed" });
    expect(storedRow()?.status).toBe("dismissed");
    expect(verificationReceipts()).toHaveLength(0);
  });

  it("answers an unknown improvement id with its own typed refusal, not the probe one", async () => {
    const result = await decide({ resolution: "resolved", actorId: ACTOR }, "skill_improvement_absent");

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({
      kind: "error",
      code: "improvement_not_found",
      message: "Skill improvement was not found in this scope."
    });
    expect(JSON.stringify(result.body)).not.toContain("skill_improvement_absent");
  });
});
