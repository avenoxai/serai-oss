import { describe, expect, it } from "vitest";
import { canReadResource, isAudienceReadable } from "../src/sharing.js";
import type { ResourceMarking, ResourceShareGrant } from "../src/types.js";

const now = new Date("2026-06-15T12:00:00.000Z");

function marking(overrides: Partial<ResourceMarking> = {}): ResourceMarking {
  return {
    id: "mark_target",
    workspaceId: "ws_origin",
    projectId: "proj_origin",
    resourceKind: "memory",
    resourceId: "res_collision",
    audience: "seat-private",
    createdBy: "agent_origin",
    createdAt: "2026-06-15T00:00:00.000Z",
    updatedAt: "2026-06-15T00:00:00.000Z",
    ...overrides
  };
}

function grant(overrides: Partial<ResourceShareGrant> = {}): ResourceShareGrant {
  return {
    id: "grant_target",
    workspaceId: "ws_origin",
    resourceKind: "memory",
    resourceId: "res_collision",
    granteeWorkspaceId: "ws_viewer",
    permission: "read",
    status: "active",
    grantedBy: "agent_origin",
    grantedAt: "2026-06-15T00:00:00.000Z",
    expiresAt: "2026-06-16T00:00:00.000Z",
    sourceReceiptIds: [],
    ...overrides
  };
}

describe("sharing visibility grant overlays", () => {
  it("does not let a same-id grant from another origin workspace cover the target", () => {
    expect(canReadResource({
      marking: marking(),
      viewer: { workspaceId: "ws_viewer" },
      grants: [grant({ workspaceId: "ws_other_origin" })],
      now
    })).toBe(false);
  });

  it("allows a matching origin-workspace grant for the viewer workspace", () => {
    expect(canReadResource({
      marking: marking(),
      viewer: { workspaceId: "ws_viewer" },
      grants: [grant()],
      now
    })).toBe(true);
  });

  it("does not let a foreign explicit marking decide visibility for a colliding target id", () => {
    expect(isAudienceReadable({
      dataset: {
        resourceMarkings: [marking({ workspaceId: "ws_viewer", projectId: undefined, audience: "workspace-shared" })],
        resourceMarkingHorizons: [],
        resourceShareGrants: []
      },
      resource: { id: "res_collision", workspaceId: "ws_origin", scope: "project", projectId: "proj_origin" },
      resourceKind: "memory",
      viewer: { workspaceId: "ws_viewer" },
      now
    })).toBe(false);
  });
});

describe("sharing visibility membership boundary", () => {
  it("denies implicit workspace- and project-shared reads to a roleless same-workspace viewer", () => {
    const viewer = { workspaceId: "ws_origin", projectId: "proj_origin" };

    expect(canReadResource({
      marking: marking({ audience: "workspace-shared", projectId: undefined }),
      viewer,
      now
    })).toBe(false);
    expect(canReadResource({
      marking: marking({ audience: "project-shared" }),
      viewer,
      now
    })).toBe(false);
  });

  it("preserves an explicit grant for a roleless viewer", () => {
    expect(canReadResource({
      marking: marking(),
      viewer: { workspaceId: "ws_origin", projectId: "proj_origin" },
      grants: [grant({ granteeWorkspaceId: "ws_origin" })],
      now
    })).toBe(true);
  });

  it("preserves project sharing and intentional workspace-global sharing for active members", () => {
    const viewer = { workspaceId: "ws_origin", projectId: "proj_origin", role: "viewer" as const };

    expect(canReadResource({
      marking: marking({ audience: "project-shared" }),
      viewer,
      now
    })).toBe(true);
    expect(canReadResource({
      marking: marking({ audience: "workspace-shared", projectId: undefined }),
      viewer,
      now
    })).toBe(true);
  });
});
