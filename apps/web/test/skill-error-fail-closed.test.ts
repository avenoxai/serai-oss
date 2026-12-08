import { InMemoryHubStore, createDemoDataset, type SkillImprovementRecommendation } from "@serai/core";
import { inspect } from "node:util";
import type { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// PR #213. `decideSkillImprovement` used to answer its catch-all with the raw exception text
// at 409, and the route clamp only redacted it when a backend KEYWORD happened to appear. An
// exception carrying a credential, a filesystem path or statement text with none of those keywords
// reached the browser verbatim. The catch site now classifies by TYPE: a typed core refusal answers
// with its public copy and stable code; everything else fails closed.
//
// Seams follow `skill-decision-projection.test.ts`: the request db client and the runtime store
// loader are replaced, while the route, the DAO, the clamp and every `@serai/core` primitive are real.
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
import { SKILL_BACKEND_ERROR_MESSAGE } from "../lib/skill-dashboard-bounds";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const NOW = "2026-10-04T04:00:00.000Z";
const IMPROVEMENT_ID = "skill_improvement_fail_closed";

// Assembled at runtime: a credential-shaped literal must not sit in a tracked file.
const FAKE_SECRET = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
const PRIVATE_PATH = "/srv/serai/private/agent.codex.json";
const STATEMENT_TEXT = "insert into skill_improvements (id, sources) values ($1, $2) returning id";

// None of these contains a word the clamp's keyword fallback knows (table, column, relation,
// schema, function, permission denied, sqlstate…), so only a default-deny catch site redacts them.
const HOSTILE_FAILURES = [
  ["a credential", `upstream rejected credential ${FAKE_SECRET}`],
  ["a filesystem path", `ENOENT: no such file or directory, open '${PRIVATE_PATH}'`],
  ["statement text", `syntax error at or near "returning": ${STATEMENT_TEXT}`],
  ["all three at once", `${STATEMENT_TEXT} failed for ${PRIVATE_PATH} using ${FAKE_SECRET}`]
] as const;

function openImprovement(dataset: ReturnType<typeof createDemoDataset>): SkillImprovementRecommendation {
  const skill = dataset.skills.find((item) => item.status === "active" && item.workspaceId === WS && item.projectId === PROJECT);
  if (!skill) throw new Error("demo dataset missing an active project skill");
  return {
    id: IMPROVEMENT_ID,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    skillId: skill.id,
    skillName: skill.name,
    sources: [{ kind: "staleness", detail: "missing-path: docs/missing.md", evidence: "docs/missing.md" }],
    verdict: null,
    status: "open",
    createdAt: NOW,
    updatedAt: NOW
  };
}

function storeWithOpenImprovement(): InMemoryHubStore {
  const dataset = createDemoDataset();
  dataset.skillImprovements = [openImprovement(dataset)];
  return new InMemoryHubStore(dataset);
}

function decide(improvementId: string, body: Record<string, unknown>): Promise<Response> {
  const request = new Request(`http://localhost/api/skills/improvements/${encodeURIComponent(improvementId)}/decision`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: `serai_workspace_id=${WS}; serai_project_id=${PROJECT}`
    },
    body: JSON.stringify(body)
  }) as NextRequest;
  return POST(request, { params: Promise.resolve({ id: improvementId }) });
}

function expectNoBackendDetail(serialized: string): void {
  expect(serialized).not.toContain(FAKE_SECRET);
  expect(serialized).not.toContain("FAKE_TEST_TOKEN");
  expect(serialized).not.toContain(PRIVATE_PATH);
  expect(serialized).not.toContain("/srv/");
  expect(serialized).not.toContain("skill_improvements");
  expect(serialized).not.toMatch(/insert into|returning id|ENOENT|syntax error/i);
}

describe("POST /api/skills/improvements/[id]/decision — fail closed on unclassified errors", () => {
  let store: InMemoryHubStore;
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    store = storeWithOpenImprovement();
    mocks.getRequestDbClient.mockResolvedValue({ kind: "demo", reason: "explicit-demo" });
    mocks.loadRuntimeStore.mockResolvedValue(store);
    mocks.flushRuntimeStore.mockResolvedValue(undefined);
    consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(HOSTILE_FAILURES)("never returns a store failure carrying %s", async (_label, hostile) => {
    store.appendSkillImprovement = () => {
      throw new Error(hostile);
    };

    const response = await decide(IMPROVEMENT_ID, { resolution: "dismissed", reason: "No longer needed" });
    const raw = await response.text();

    expect(response.status).toBe(503);
    expect(JSON.parse(raw)).toEqual({
      kind: "error",
      message: SKILL_BACKEND_ERROR_MESSAGE,
      status: 503,
      errorOrigin: "backend"
    });
    expectNoBackendDetail(raw);
    // The detail is kept for the operator, server-side only.
    // w9-web-log-redaction: this used to pin `message: hostile`, credential included. The log keeps
    // the path and the statement text and loses only the secret-shaped span.
    expect(consoleError).toHaveBeenCalledWith(
      "[skills.improvement-decision] unclassified failure",
      { name: "Error", message: hostile.split(FAKE_SECRET).join("[REDACTED:openai-key]") }
    );
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain("FAKE_TEST_TOKEN");
    expect(store.snapshot().skillImprovements.find((row) => row.id === IMPROVEMENT_ID)?.status).toBe("open");
  });

  it("keeps the credential out of the process log while the rest of the detail stays (w9-web-log-redaction)", async () => {
    const hostile = `${STATEMENT_TEXT} failed for ${PRIVATE_PATH} using ${FAKE_SECRET}`;
    store.appendSkillImprovement = () => {
      throw Object.assign(new Error(hostile), { request: { headers: { authorization: `Bearer ${FAKE_SECRET}` } } });
    };

    const response = await decide(IMPROVEMENT_ID, { resolution: "dismissed", reason: "No longer needed" });

    expect(response.status).toBe(503);
    expect(await response.text()).toBe(JSON.stringify({
      kind: "error",
      message: SKILL_BACKEND_ERROR_MESSAGE,
      status: 503,
      errorOrigin: "backend"
    }));
    const unclassified = consoleError.mock.calls.filter((call) => call[0] === "[skills.improvement-decision] unclassified failure");
    expect(unclassified).toHaveLength(1);
    expect(unclassified[0]![1]).toMatchObject({ name: "Error" });
    const text = inspect(consoleError.mock.calls, { depth: 10, breakLength: Infinity, maxStringLength: Infinity });
    expect(text).toContain(PRIVATE_PATH);
    expect(text).not.toContain("FAKE_TEST_TOKEN");
  });

  it("fails closed on a thrown non-Error value instead of stringifying it into the response", async () => {
    const hostile = `${FAKE_SECRET} ${PRIVATE_PATH}`;
    store.appendSkillImprovement = () => {
      throw hostile;
    };

    const response = await decide(IMPROVEMENT_ID, { resolution: "dismissed", reason: "No longer needed" });
    const raw = await response.text();

    expect(response.status).toBe(503);
    expect(JSON.parse(raw)).toMatchObject({ kind: "error", message: SKILL_BACKEND_ERROR_MESSAGE, errorOrigin: "backend" });
    expect(JSON.parse(raw)).not.toHaveProperty("code");
    expectNoBackendDetail(raw);
  });

  it("does not let an untyped error impersonate a refusal by copying its name, code and publicMessage", async () => {
    // Classification is `instanceof`, not duck typing: a backend error object shaped like a refusal
    // is still a backend error.
    const forged = Object.assign(new Error(`not verified ${FAKE_SECRET}`), {
      name: "SkillImprovementRefusalError",
      code: "improvement_not_found",
      publicMessage: `forged public copy ${PRIVATE_PATH}`
    });
    store.appendSkillImprovement = () => {
      throw forged;
    };

    const response = await decide(IMPROVEMENT_ID, { resolution: "dismissed", reason: "No longer needed" });
    const raw = await response.text();

    expect(response.status).toBe(503);
    expect(JSON.parse(raw)).toEqual({
      kind: "error",
      message: SKILL_BACKEND_ERROR_MESSAGE,
      status: 503,
      errorOrigin: "backend"
    });
    expectNoBackendDetail(raw);
    expect(raw).not.toContain("forged public copy");
  });
});

describe("POST /api/skills/improvements/[id]/decision — typed refusals keep a stable code", () => {
  let store: InMemoryHubStore;
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    store = storeWithOpenImprovement();
    mocks.getRequestDbClient.mockResolvedValue({ kind: "demo", reason: "explicit-demo" });
    mocks.loadRuntimeStore.mockResolvedValue(store);
    mocks.flushRuntimeStore.mockResolvedValue(undefined);
    consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("maps an unknown improvement to improvement_not_found without echoing the submitted id", async () => {
    // The id is caller-supplied; a credential pasted into the path must not come back.
    const response = await decide(FAKE_SECRET, { resolution: "dismissed", reason: "No longer needed" });
    const raw = await response.text();

    expect(response.status).toBe(409);
    expect(JSON.parse(raw)).toEqual({
      kind: "error",
      message: "Skill improvement was not found in this scope.",
      status: 409,
      errorOrigin: "intentional",
      code: "improvement_not_found"
    });
    expect(raw).not.toContain(FAKE_SECRET);
    // A deliberate refusal is not a backend failure: nothing is logged as one.
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("maps a resolve without a recorded contribution to contribution_required", async () => {
    const response = await decide(IMPROVEMENT_ID, { resolution: "resolved" });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      kind: "error",
      message: "Resolving a skill improvement requires a recorded skill contribution by the acting agent.",
      status: 409,
      errorOrigin: "intentional",
      code: "contribution_required"
    });
    expect(consoleError).not.toHaveBeenCalled();
    expect(store.snapshot().skillImprovements.find((row) => row.id === IMPROVEMENT_ID)?.status).toBe("open");
  });

  it("maps a resolve of a Forge cluster row to cluster_requires_skill", async () => {
    const dataset = createDemoDataset();
    dataset.skillImprovements = [{ ...openImprovement(dataset), skillId: undefined, clusterId: "cluster_fail_closed" }];
    mocks.loadRuntimeStore.mockResolvedValue(new InMemoryHubStore(dataset));

    const response = await decide(IMPROVEMENT_ID, { resolution: "resolved" });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      kind: "error",
      message: expect.stringMatching(/^Resolving a Forge cluster improvement requires an authored or linked skill/),
      errorOrigin: "intentional",
      code: "cluster_requires_skill"
    });
  });
});
