import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  apiSourceFromResultKind,
  bodyScopeTypeError,
  firstRpcRow,
  fromDbProjectApiRow,
  fromDbWorkspaceMemberApiRow,
  normalizeWorkspaceMemberRole,
  projectMutationStatusFromMessage,
  resolveWorkspaceProjectMutationScope,
  trimmedScopeValue,
  uniqueProjectSlug
} from "../lib/workspace-api-services";

describe("workspace API service helpers", () => {
  it("lets mutation-scope resolver callers pass raw bodies without a duplicate type guard", () => {
    const apiRoot = new URL("../app/api", import.meta.url).pathname;
    const routeFiles = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const path = join(directory, entry.name);
      return entry.isDirectory() ? routeFiles(path) : entry.name === "route.ts" ? [path] : [];
    });

    for (const path of routeFiles(apiRoot)) {
      const source = readFileSync(path, "utf8");
      if (!source.includes("resolveWorkspaceProjectMutationScope")) continue;
      expect(source, path).not.toContain("bodyScopeTypeError");
    }
  });

  it.each([
    ["admin", "admin"],
    ["editor", "editor"],
    ["operator", "operator"],
    ["viewer", "viewer"],
    ["owner", "viewer"],
    ["root", "viewer"],
    [undefined, "viewer"]
  ])("normalizes member role %s to %s", (input, expected) => {
    expect(normalizeWorkspaceMemberRole(input)).toBe(expected);
  });

  it("maps project and member database rows to the public API casing", () => {
    expect(fromDbProjectApiRow({
      id: "proj_1",
      workspace_id: "ws_1",
      owner_id: "user_1",
      slug: "project",
      name: "Project",
      created_at: "2026-06-09T12:00:00.000Z"
    })).toEqual({
      id: "proj_1",
      workspaceId: "ws_1",
      ownerId: "user_1",
      slug: "project",
      name: "Project",
      createdAt: "2026-06-09T12:00:00.000Z"
    });
    expect(fromDbWorkspaceMemberApiRow({
      id: "mem_1",
      workspace_id: "ws_1",
      user_id: null,
      invite_email: "new@example.invalid",
      role: "editor",
      status: "invited",
      invited_by: null,
      created_at: "2026-06-09T12:00:00.000Z",
      updated_at: null,
      disabled_at: null
    })).toMatchObject({
      id: "mem_1",
      workspaceId: "ws_1",
      inviteEmail: "new@example.invalid",
      role: "editor",
      status: "invited"
    });
  });

  it("selects unique slugs before falling back to a random suffix", () => {
    const slugify = (value: string) => value.toLowerCase().replaceAll(" ", "-") || "project";
    expect(uniqueProjectSlug(new Set(["alpha"]), "Alpha", slugify)).toBe("alpha-2");
    const occupied = new Set(Array.from({ length: 10 }, (_, index) => index === 0 ? "alpha" : `alpha-${index + 1}`));
    const fallback = uniqueProjectSlug(occupied, "Alpha", slugify);
    expect(fallback).toMatch(/^alpha-[0-9a-f-]{8}$/);
    expect(occupied.has(fallback)).toBe(false);
  });

  it("normalizes route helper edge cases", () => {
    expect(apiSourceFromResultKind("demo")).toBe("demo");
    expect(apiSourceFromResultKind("ok")).toBe("supabase");
    expect(projectMutationStatusFromMessage("Authentication required.")).toBe(401);
    expect(projectMutationStatusFromMessage("Project not authorized.")).toBe(403);
    expect(projectMutationStatusFromMessage("Other")).toBe(400);
    expect(firstRpcRow([{ receipt: "r1" }])).toEqual({ receipt: "r1" });
    expect(firstRpcRow({ receipt: "r2" })).toEqual({ receipt: "r2" });
    expect(trimmedScopeValue("  ws_1  ")).toBe("ws_1");
    expect(trimmedScopeValue("   ")).toBeUndefined();
  });

  it("resolves mutation scope from request scope first, then body scope", () => {
    expect(resolveWorkspaceProjectMutationScope(
      { workspaceId: " ws_body ", projectId: " proj_body " },
      { workspaceId: " ws_body ", projectId: " proj_body " }
    )).toEqual({ kind: "ok", workspaceId: "ws_body", projectId: "proj_body" });

    expect(resolveWorkspaceProjectMutationScope(
      { workspaceId: "ws_body", projectId: "proj_body" },
      { workspaceId: "ws_request" }
    )).toEqual({ kind: "error", error: "Workspace scope mismatch.", status: 409 });

    expect(resolveWorkspaceProjectMutationScope(
      { workspaceId: "ws_body", projectId: "proj_body" },
      { workspaceId: "ws_body", projectId: "proj_request" }
    )).toEqual({ kind: "error", error: "Project scope mismatch.", status: 409 });

    expect(resolveWorkspaceProjectMutationScope(
      { workspaceId: "ws_body", projectId: "proj_body" },
      {}
    )).toEqual({ kind: "ok", workspaceId: "ws_body", projectId: "proj_body" });
  });

  // A request body is untrusted JSON. A scope field that is present but not a string must be
  // refused: reading it as "no body scope" would fall back to the request scope (or a default)
  // and act on a workspace or project the caller did not name.
  it.each([
    { label: "number workspaceId", body: { workspaceId: 7 }, error: "Workspace scope must be a string." },
    { label: "array workspaceId", body: { workspaceId: ["ws_request"] }, error: "Workspace scope must be a string." },
    { label: "object workspaceId", body: { workspaceId: { id: "ws_request" } }, error: "Workspace scope must be a string." },
    { label: "boolean workspaceId", body: { workspaceId: true }, error: "Workspace scope must be a string." },
    { label: "number projectId", body: { workspaceId: "ws_request", projectId: 7 }, error: "Project scope must be a string." },
    { label: "array projectId", body: { projectId: [] }, error: "Project scope must be a string." },
    { label: "boolean projectId", body: { projectId: false }, error: "Project scope must be a string." }
  ])("refuses a $label with 400 instead of falling back to the request scope", ({ body, error }) => {
    expect(resolveWorkspaceProjectMutationScope(body, { workspaceId: "ws_request", projectId: "proj_request" }))
      .toEqual({ kind: "error", error, status: 400 });
  });

  it("still reads a null or absent body scope as absent", () => {
    expect(resolveWorkspaceProjectMutationScope(
      { workspaceId: null, projectId: undefined },
      { workspaceId: "ws_request", projectId: "proj_request" }
    )).toEqual({ kind: "ok", workspaceId: "ws_request", projectId: "proj_request" });
    expect(resolveWorkspaceProjectMutationScope({ workspaceId: "ws_body", projectId: null }, {}))
      .toEqual({ kind: "ok", workspaceId: "ws_body", projectId: undefined });
  });

  it.each([
    ["a non-object body", null, undefined],
    ["a string body", "workspaceId", undefined],
    ["an array body", [1, 2], undefined],
    ["an empty object", {}, undefined],
    ["absent scopes", { unrelated: true }, undefined],
    ["null scopes", { workspaceId: null, projectId: null }, undefined],
    ["string scopes", { workspaceId: " ws_body ", projectId: "proj_body" }, undefined],
    ["a malformed workspace", { workspaceId: 0 }, "Workspace scope must be a string."],
    ["a malformed project", { workspaceId: "ws_body", projectId: [] }, "Project scope must be a string."],
    ["two malformed scopes", { workspaceId: false, projectId: 7 }, "Workspace scope must be a string."]
  ])("answers %s exactly as the mutation resolver does", (_label, body, expected) => {
    expect(bodyScopeTypeError(body)).toBe(expected);
    if (body && typeof body === "object") {
      const resolved = resolveWorkspaceProjectMutationScope(
        body as { workspaceId?: unknown; projectId?: unknown },
        {}
      );
      expect(bodyScopeTypeError(body)).toBe(resolved.kind === "error" ? resolved.error : undefined);
    }
  });
});
