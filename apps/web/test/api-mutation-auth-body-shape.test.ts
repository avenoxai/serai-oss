import { expectedPublicFailure } from "./helpers/public-failure";
import type { NextRequest } from "next/server";
import type { DbClient } from "../lib/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ getRequestDbClient: vi.fn() }));
vi.mock("../lib/request-context", async () => ({
  ...await vi.importActual<typeof import("../lib/request-context")>("../lib/request-context"),
  getRequestDbClient: mocks.getRequestDbClient
}));

import { POST as decideApproval } from "../app/api/approvals/[id]/decision/route";
import { POST as answerDelegation } from "../app/api/delegation-messages/[id]/answer/route";
import { POST as emitWarRoomEvent } from "../app/api/war-room/events/route";
import { POST as grantOwnerElevation, DELETE as revokeOwnerElevation } from "../app/api/owner-elevation/route";
import { POST as grantShare, DELETE as revokeShare } from "../app/api/resources/[kind]/[id]/shares/route";
import { POST as promoteResource } from "../app/api/resources/[kind]/[id]/promotions/route";
import { GET as warRoomSnapshot } from "../app/api/war-room/snapshot/route";
import { POST as skillAction } from "../app/api/skills/actions/route";
import { POST as curateSkills } from "../app/api/skills/curation/route";
import { POST as dismissSkill } from "../app/api/skills/dismiss/route";
import { POST as reviewSkills } from "../app/api/skills/reviews/route";
import { POST as decideImprovement } from "../app/api/skills/improvements/[id]/decision/route";

function supabaseDb(userId: string | null): DbClient {
  return {
    kind: "supabase",
    url: "https://example.supabase.co",
    client: { auth: { getUser: async () => userId
      ? { data: { user: { id: userId } }, error: null }
      : { data: { user: null }, error: { message: "no session" } } } }
  } as unknown as DbClient;
}

function request(path: string, raw: string | undefined): NextRequest {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: raw
  }) as NextRequest;
}

const routes = [
  ["approval decision", "/api/approvals/a/decision", (req: NextRequest) => decideApproval(req, { params: Promise.resolve({ id: "a" }) })],
  ["delegation answer", "/api/delegation-messages/q/answer", (req: NextRequest) => answerDelegation(req, { params: Promise.resolve({ id: "q" }) })],
  ["war-room event", "/api/war-room/events", emitWarRoomEvent],
  ["owner elevation grant", "/api/owner-elevation", grantOwnerElevation],
  ["owner elevation revoke", "/api/owner-elevation", revokeOwnerElevation],
  ["share grant", "/api/resources/document/r/shares", (req: NextRequest) => grantShare(req, { params: Promise.resolve({ kind: "document", id: "r" }) })],
  ["share revoke", "/api/resources/document/r/shares", (req: NextRequest) => revokeShare(req, { params: Promise.resolve({ kind: "document", id: "r" }) })],
  ["resource promotion", "/api/resources/document/r/promotions", (req: NextRequest) => promoteResource(req, { params: Promise.resolve({ kind: "document", id: "r" }) })],
  ["skill action", "/api/skills/actions", skillAction],
  ["skill curation", "/api/skills/curation", curateSkills],
  ["skill dismissal", "/api/skills/dismiss", dismissSkill],
  ["skill review", "/api/skills/reviews", reviewSkills],
  ["skill improvement decision", "/api/skills/improvements/i/decision", (req: NextRequest) => decideImprovement(req, { params: Promise.resolve({ id: "i" }) })]
] as const;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("SERAI_ACCESS_MODE", "open");
  mocks.getRequestDbClient.mockResolvedValue(supabaseDb("user_test"));
});
afterEach(() => vi.unstubAllEnvs());

describe("mutation route authentication precedes body validation", () => {
  it("war-room snapshot authenticates before query validation", async () => {
    mocks.getRequestDbClient.mockResolvedValue(supabaseDb(null));
    const response = await warRoomSnapshot(request("/api/war-room/snapshot?sinceSequence=bad", undefined));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Authentication required.", failure: expectedPublicFailure("ACTOR_REQUIRED", "Authentication required.", "Sign in to the hub, then repeat the request.") });
  });
  it.each(routes)("%s returns 401 for an anonymous malformed body", async (_label, path, call) => {
    mocks.getRequestDbClient.mockResolvedValue(supabaseDb(null));
    const response = await call(request(path, "{not json"));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual(
      String(_label).startsWith("skill ")
        ? { kind: "error", message: "Authentication required.", status: 401, failure: expectedPublicFailure("ACTOR_REQUIRED", "Authentication required.", "Sign in to the hub, then repeat the request.") }
        : { error: "Authentication required.", failure: expectedPublicFailure("ACTOR_REQUIRED", "Authentication required.", "Sign in to the hub, then repeat the request.") }
    );
  });

  it.each(routes)("%s keeps malformed JSON distinct after authentication", async (_label, path, call) => {
    const response = await call(request(path, "{not json"));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_json", failure: expectedPublicFailure("MALFORMED_REQUEST_BODY", "The request body is not valid JSON.") });
  });
});
