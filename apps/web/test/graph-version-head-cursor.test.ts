import { describe, expect, it } from "vitest";
import {
  GraphVersionHeadCursorError,
  mintGraphVersionHeadCursor,
  verifyGraphVersionHeadCursor
} from "../lib/graph/version-head-cursor";

const binding = { workspaceId: "workspace-a", projectId: "project-a", ownerId: "owner-a", actorId: "actor-a" };
const secret = "FAKE_GRAPH_CURSOR_SECRET_123456789";
const now = new Date("2030-01-01T00:00:00.000Z");

describe("graph version-head cursor", () => {
  it("round trips an opaque viewer/scope/query-bound offset", () => {
    const token = mintGraphVersionHeadCursor({ digest: "a".repeat(64), offset: 300, binding, secret, now });
    expect(token).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(token).not.toContain(binding.workspaceId);
    expect(verifyGraphVersionHeadCursor(token, binding, { secret, now })).toMatchObject({ digest: "a".repeat(64), offset: 300 });
  });

  it.each([
    ["scope", { ...binding, workspaceId: "workspace-b" }],
    ["project", { ...binding, projectId: "project-b" }],
    ["owner", { ...binding, ownerId: "owner-b" }],
    ["actor", { ...binding, actorId: "actor-b" }]
  ])("rejects cross-%s replay", (_label, changed) => {
    const token = mintGraphVersionHeadCursor({ digest: "b".repeat(64), offset: 600, binding, secret, now });
    expect(() => verifyGraphVersionHeadCursor(token, changed, { secret, now })).toThrow(GraphVersionHeadCursorError);
  });

  it("rejects signature and offset forgery", () => {
    const token = mintGraphVersionHeadCursor({ digest: "c".repeat(64), offset: 300, binding, secret, now });
    const [version, encoded, mac] = token.split(".");
    const payload = JSON.parse(Buffer.from(encoded!, "base64url").toString("utf8"));
    payload.offset = 900;
    const forged = `${version}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${mac}`;
    expect(() => verifyGraphVersionHeadCursor(forged, binding, { secret, now })).toThrow(GraphVersionHeadCursorError);
    expect(() => verifyGraphVersionHeadCursor(`${token.slice(0, -1)}x`, binding, { secret, now })).toThrow(GraphVersionHeadCursorError);
  });

  it("rejects expiry and absent signing custody", () => {
    const token = mintGraphVersionHeadCursor({ digest: "d".repeat(64), offset: 300, binding, secret, now });
    expect(() => verifyGraphVersionHeadCursor(token, binding, { secret, now: new Date("2030-01-01T00:05:01.000Z") }))
      .toThrow(GraphVersionHeadCursorError);
    const original = process.env.SERAI_HUB_TOKEN_SECRET;
    const jwt = process.env.SUPABASE_JWT_SECRET;
    delete process.env.SERAI_HUB_TOKEN_SECRET; delete process.env.SUPABASE_JWT_SECRET;
    try {
      expect(() => mintGraphVersionHeadCursor({ digest: "e".repeat(64), offset: 300, binding, now })).toThrow(/unavailable/);
    } finally {
      if (original !== undefined) process.env.SERAI_HUB_TOKEN_SECRET = original;
      if (jwt !== undefined) process.env.SUPABASE_JWT_SECRET = jwt;
    }
  });
});
