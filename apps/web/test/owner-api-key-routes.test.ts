import { expectedPublicFailure } from "./helpers/public-failure";
import { inspect } from "node:util";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createDemoDataset, InMemoryHubStore, type OwnerApiKeyRecord } from "@serai/core";
import type { NextRequest } from "next/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GET as listProfileKeys,
  POST as createProfileKey
} from "../app/api/profile/api-keys/route";
import { DELETE as revokeProfileKey } from "../app/api/profile/api-keys/[keyId]/route";
import {
  GET as listOwnerWorkspaces,
  POST as createOwnerWorkspace
} from "../app/api/owner/v1/workspaces/route";
import { PATCH as renameOwnerWorkspace } from "../app/api/owner/v1/workspaces/[workspaceId]/route";
import {
  GET as listOwnerProjects,
  POST as createOwnerProject
} from "../app/api/owner/v1/projects/route";
import { PATCH as renameOwnerProject } from "../app/api/owner/v1/projects/[projectId]/route";
import {
  GET as listOwnerMembers,
  POST as inviteOwnerMember
} from "../app/api/owner/v1/members/route";
import {
  DELETE as disableOwnerMember,
  GET as getOwnerMember,
  PATCH as changeOwnerMemberRole
} from "../app/api/owner/v1/members/[memberId]/route";
import { GET as listOwnerAgents } from "../app/api/owner/v1/agents/route";
import { DELETE as revokeOwnerAgent } from "../app/api/owner/v1/agents/[enrollmentId]/route";
import { POST as enrollOwnerAgent } from "../app/api/owner/v1/agents/enroll/route";
import { POST as claimOwnerAgent } from "../app/api/owner/v1/agents/claim/route";
import { POST as bindOwnerAgent } from "../app/api/owner/v1/agents/bind/route";
import { POST as installOwnerTemplate } from "../app/api/owner/v1/templates/install/route";
import { resetDbClientForTesting } from "../lib/db";
import * as dbModule from "../lib/db";
import {
  OwnerApiKeyAuthError,
  resetOwnerApiKeyDemoStoreForTesting,
  resolveOwnerApiScope
} from "../lib/owner-api-key-auth";
import * as ownerApiAuth from "../lib/owner-api-key-auth";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
async function readApp(relative: string): Promise<string> {
  return readFile(resolve(appRoot, relative), "utf8");
}

function request(url: string, init?: { method?: string; body?: unknown; headers?: Record<string, string> }): NextRequest {
  const method = init?.method ?? (init?.body ? "POST" : "GET");
  const body = init?.body !== undefined ? JSON.stringify(init.body) : undefined;
  return new Request(url, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(init?.headers ?? {}) },
    body
  }) as NextRequest;
}

async function json(response: Response): Promise<Record<string, any>> {
  return (await response.json()) as Record<string, any>;
}

async function createKey(label = "CI owner key") {
  const response = await createProfileKey(request("https://app.localhost/api/profile/api-keys", { body: { label } }));
  const payload = await json(response);
  expect(response.status).toBe(201);
  expect(payload.data.rawKey).toMatch(/^serai_pat_/);
  return { key: payload.data.key as { id: string; keyPreview: string }, rawKey: String(payload.data.rawKey) };
}

function bearer(rawKey: string) {
  return { authorization: `Bearer ${rawKey}` };
}

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SUPABASE_URL",
  "SUPABASE_JWT_SECRET",
  "SERAI_FORCE_DEMO"
];

describe("owner API key routes", () => {
  const original: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    resetDbClientForTesting();
    resetOwnerApiKeyDemoStoreForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
    resetOwnerApiKeyDemoStoreForTesting();
  });

  it("creates a show-once key and never returns raw or hash material from list", async () => {
    const created = await createKey();

    const response = await listProfileKeys(request("http://localhost/api/profile/api-keys"));
    const payload = await json(response);

    expect(response.status).toBe(200);
    expect(payload.data.keys).toHaveLength(1);
    expect(payload.data.keys[0]).toMatchObject({ id: created.key.id, keyPreview: created.key.keyPreview });
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain(created.rawKey);
    expect(serialized).not.toContain("keyHash");
    expect(serialized).not.toContain("key_hash");
  });

  describe("profile key label that is not a string", () => {
    // A non-string label used to throw "(body.label ?? "").trim is not a function" inside the
    // handler's try, and ownerApiErrorResponse answered 400 with that TypeError text.
    it.each([[7], [["CI owner key"]], [{ text: "CI owner key" }], [true]])("POST answers label %j with the required-label 400", async (label) => {
      const response = await createProfileKey(request("https://app.localhost/api/profile/api-keys", { body: { label } }));

      expect({ status: response.status, body: await json(response) }).toEqual({
        status: 400,
        body: { error: "Owner API key label is required." }
      });
      const listed = await json(await listProfileKeys(request("http://localhost/api/profile/api-keys")));
      expect(listed.data.keys).toEqual([]);
    });
  });

  it("authenticates owner REST calls with bearer keys and blocks them immediately after revoke", async () => {
    const created = await createKey("revoke smoke");

    const before = await listOwnerWorkspaces(
      request("https://app.localhost/api/owner/v1/workspaces", { headers: bearer(created.rawKey) })
    );
    expect(before.status).toBe(200);
    expect((await json(before)).data.workspaces.some((workspace: { id: string }) => workspace.id === "ws_demo")).toBe(true);

    const revoked = await revokeProfileKey(
      request(`https://app.localhost/api/profile/api-keys/${created.key.id}`, { method: "DELETE" }),
      { params: Promise.resolve({ keyId: created.key.id }) }
    );
    expect(revoked.status).toBe(200);

    const after = await listOwnerWorkspaces(
      request("https://app.localhost/api/owner/v1/workspaces", { headers: bearer(created.rawKey) })
    );
    expect(after.status).toBe(401);
    expect((await json(after)).error).toMatch(/revoked/i);
  });

  it("records owner-key attribution receipts for owner REST mutations", async () => {
    const created = await createKey("mutation receipt");

    const response = await createOwnerProject(
      request("https://app.localhost/api/owner/v1/projects", {
        headers: bearer(created.rawKey),
        body: { workspaceId: "ws_demo", name: "Owner API Project" }
      })
    );
    const payload = await json(response);

    expect(response.status).toBe(201);
    expect(payload.data.project).toMatchObject({ workspaceId: "ws_demo", name: "Owner API Project" });
    expect(payload.receipt.metadata).toMatchObject({
      source: "owner-api-key",
      ownerApiKeyId: created.key.id,
      ownerId: "user_avenox"
    });
    expect(payload.receipt.toolName).toBe("owner_api_create_project");
  });

  describe("a non-string body scope on owner member and project mutations", () => {
    const memberParams = { params: Promise.resolve({ memberId: "member_typed_scope" }) };
    const calls = {
      "POST /projects": (rawKey: string, scope: Record<string, unknown>) =>
        createOwnerProject(request("https://app.localhost/api/owner/v1/projects", {
          headers: bearer(rawKey),
          body: { name: "Typed Scope Project", ...scope }
        })),
      "POST /members": (rawKey: string, scope: Record<string, unknown>) =>
        inviteOwnerMember(request("https://app.localhost/api/owner/v1/members", {
          headers: bearer(rawKey),
          body: { inviteEmail: "typed-scope@example.test", role: "viewer", ...scope }
        })),
      "PATCH /members/[memberId]": (rawKey: string, scope: Record<string, unknown>) =>
        changeOwnerMemberRole(request("https://app.localhost/api/owner/v1/members/member_typed_scope", {
          method: "PATCH",
          headers: bearer(rawKey),
          body: { role: "viewer", ...scope }
        }), memberParams),
      "DELETE /members/[memberId]": (rawKey: string, scope: Record<string, unknown>) =>
        disableOwnerMember(request("https://app.localhost/api/owner/v1/members/member_typed_scope", {
          method: "DELETE",
          headers: bearer(rawKey),
          body: { reason: "typed scope probe", ...scope }
        }), memberParams)
    } as const;

    // Read as absent, a wrong-typed workspaceId resolves the owner's first workspace: the project
    // or invitation is created there (201) and the member routes reach the lookup (404).
    it.each([
      ["POST /projects", { workspaceId: 7 }, "Workspace scope must be a string."],
      ["POST /projects", { workspaceId: ["ws_demo"] }, "Workspace scope must be a string."],
      ["POST /members", { workspaceId: { id: "ws_demo" } }, "Workspace scope must be a string."],
      ["POST /members", { workspaceId: "ws_demo", projectId: 7 }, "Project scope must be a string."],
      ["PATCH /members/[memberId]", { workspaceId: true }, "Workspace scope must be a string."],
      ["PATCH /members/[memberId]", { projectId: ["proj_serai"] }, "Project scope must be a string."],
      ["DELETE /members/[memberId]", { workspaceId: 7 }, "Workspace scope must be a string."],
      ["DELETE /members/[memberId]", { projectId: false }, "Project scope must be a string."]
    ] as const)("%s refuses %j with 400 instead of using the owner's first workspace", async (route, scope, error) => {
      const created = await createKey("typed scope");

      const response = await calls[route](created.rawKey, scope);

      expect({ status: response.status, body: await json(response) }).toEqual({ status: 400, body: { error } });
      const projects = await json(await listOwnerProjects(
        request("https://app.localhost/api/owner/v1/projects?workspaceId=ws_demo", { headers: bearer(created.rawKey) })
      ));
      expect(projects.data.projects.map((project: { name: string }) => project.name)).not.toContain("Typed Scope Project");
      const members = await json(await listOwnerMembers(
        request("https://app.localhost/api/owner/v1/members?workspaceId=ws_demo", { headers: bearer(created.rawKey) })
      ));
      expect(JSON.stringify(members.data.members)).not.toContain("typed-scope@example.test");
    });

    it.each(Object.keys(calls) as Array<keyof typeof calls>)(
      "%s still answers 401 before the scope check when the owner key is missing",
      async (route) => {
        const response = await calls[route]("", { workspaceId: 7 });

        expect(response.status).toBe(401);
        expect(JSON.stringify(await json(response))).not.toContain("must be a string");
      }
    );

    it("still reads a null body scope as absent and resolves the owner's first workspace", async () => {
      const created = await createKey("typed scope null");

      const project = await calls["POST /projects"](created.rawKey, { workspaceId: null });
      expect(project.status).toBe(201);
      expect((await json(project)).data.project).toMatchObject({ workspaceId: "ws_demo", name: "Typed Scope Project" });

      const member = await calls["POST /members"](created.rawKey, { workspaceId: null, projectId: null });
      expect(member.status).toBe(201);
      expect((await json(member)).data.member).toMatchObject({ workspaceId: "ws_demo", inviteEmail: "typed-scope@example.test" });
    });
  });

  describe("owner member fields that are not strings", () => {
    // Each case used to throw "... .trim is not a function" inside the handler's try, and
    // ownerApiErrorResponse answered 400 with that TypeError text.
    const members = "https://app.localhost/api/owner/v1/members";
    const memberParams = (memberId: string) => ({ params: Promise.resolve({ memberId }) });

    it.each([
      [{ userId: 7 }, "userId or inviteEmail is required."],
      [{ inviteEmail: ["new@example.com"] }, "userId or inviteEmail is required."],
      [{ userId: "user_new", workspaceId: 7 }, "Workspace scope must be a string."],
      [{ userId: "user_new", workspaceId: "ws_demo", projectId: { id: "proj_serai" } }, "Project scope must be a string."]
    ] as const)("POST answers %j with the field's validation 400", async (body, error) => {
      const created = await createKey("member fields");

      const response = await inviteOwnerMember(request(members, { headers: bearer(created.rawKey), body }));

      expect({ status: response.status, body: await json(response) }).toEqual({ status: 400, body: { error } });
    });

    it.each([
      [{ role: "operator", workspaceId: ["ws_demo"] }, "Workspace scope must be a string."],
      [{ role: "operator", workspaceId: "ws_demo", projectId: true }, "Project scope must be a string."]
    ] as const)("PATCH answers %j with the scope 400", async (body, error) => {
      const created = await createKey("member fields");

      const response = await changeOwnerMemberRole(
        request(`${members}/member_ayse`, { method: "PATCH", headers: bearer(created.rawKey), body }),
        memberParams("member_ayse")
      );

      expect({ status: response.status, body: await json(response) }).toEqual({ status: 400, body: { error } });
    });

    it("DELETE answers a non-string workspaceId with the scope 400", async () => {
      const created = await createKey("member fields");

      const response = await disableOwnerMember(
        request(`${members}/member_observer`, { method: "DELETE", headers: bearer(created.rawKey), body: { workspaceId: 7 } }),
        memberParams("member_observer")
      );

      expect({ status: response.status, body: await json(response) }).toEqual({
        status: 400,
        body: { error: "Workspace scope must be a string." }
      });
    });

    it.each([[7], [["left"]], [{ text: "left" }]])("DELETE ignores reason %j like an absent one and disables the member", async (reason) => {
      const created = await createKey("member fields");

      const response = await disableOwnerMember(
        request(`${members}/member_observer`, {
          method: "DELETE",
          headers: bearer(created.rawKey),
          body: { workspaceId: "ws_demo", reason }
        }),
        memberParams("member_observer")
      );

      const payload = await json(response);
      expect({ status: response.status, error: payload.error }).toEqual({ status: 200, error: undefined });
      expect(payload.data.member).toMatchObject({ id: "member_observer", status: "disabled" });
    });
  });

  describe("owner member role change without a grantable role", () => {
    // The role is the only thing this endpoint changes. A missing or unrecognised role used to be
    // normalised to "viewer", so a typo or an empty body demoted the member and answered 200.
    const members = "https://app.localhost/api/owner/v1/members";
    const memberParams = (memberId: string) => ({ params: Promise.resolve({ memberId }) });
    const roleError = "role must be one of admin, editor, operator, or viewer.";

    async function demotableMember(rawKey: string): Promise<{ id: string; role: string }> {
      const listed = await json(await listOwnerMembers(request(`${members}?workspaceId=ws_demo`, { headers: bearer(rawKey) })));
      const member = (listed.data.members as Array<{ id: string; role: string; status: string }>).find(
        (item) => item.status === "active" && ["admin", "editor", "operator"].includes(item.role)
      );
      expect(member).toBeDefined();
      return member!;
    }

    async function currentRole(rawKey: string, memberId: string): Promise<string> {
      const response = await getOwnerMember(
        request(`${members}/${memberId}?workspaceId=ws_demo`, { headers: bearer(rawKey) }),
        memberParams(memberId)
      );
      return (await json(response)).data.member.role;
    }

    it.each([
      ["an empty body", {}],
      ["a body with only scope fields", { workspaceId: "ws_demo" }],
      ["a null role", { workspaceId: "ws_demo", role: null }],
      ["an empty role", { workspaceId: "ws_demo", role: "" }],
      ["a case variant of a real role", { workspaceId: "ws_demo", role: "Admin" }],
      ["a padded role", { workspaceId: "ws_demo", role: " admin " }],
      ["a misspelt role", { workspaceId: "ws_demo", role: "editors" }],
      ["the owner role", { workspaceId: "ws_demo", role: "owner" }],
      ["a numeric role", { workspaceId: "ws_demo", role: 7 }],
      ["an array role", { workspaceId: "ws_demo", role: ["admin"] }]
    ])("PATCH refuses %s with a fixed 400 and leaves the member's role alone", async (_label, body) => {
      const created = await createKey("role refusal");
      const member = await demotableMember(created.rawKey);

      const response = await changeOwnerMemberRole(
        request(`${members}/${member.id}`, { method: "PATCH", headers: bearer(created.rawKey), body }),
        memberParams(member.id)
      );

      expect({ status: response.status, body: await json(response) }).toEqual({ status: 400, body: { error: roleError } });
      expect(await currentRole(created.rawKey, member.id)).toBe(member.role);
    });

    it("PATCH still authenticates before it validates the role", async () => {
      const response = await changeOwnerMemberRole(
        request(`${members}/member_ayse`, { method: "PATCH", body: {} }),
        memberParams("member_ayse")
      );

      expect(response.status).toBe(401);
      expect((await json(response)).error).not.toBe(roleError);
    });

    it.each(["admin", "editor", "operator", "viewer"] as const)("PATCH still applies the %s role", async (role) => {
      const created = await createKey("role change");
      const member = await demotableMember(created.rawKey);

      const response = await changeOwnerMemberRole(
        request(`${members}/${member.id}`, {
          method: "PATCH",
          headers: bearer(created.rawKey),
          body: { workspaceId: "ws_demo", role }
        }),
        memberParams(member.id)
      );

      const payload = await json(response);
      expect({ status: response.status, error: payload.error }).toEqual({ status: 200, error: undefined });
      expect(payload.data.member).toMatchObject({ id: member.id, role });
      expect(payload.receipt.toolName).toBe("owner_api_change_member_role");
      expect(await currentRole(created.rawKey, member.id)).toBe(role);
    });
  });

  describe("the order of body checks on owner member and project mutations", () => {
    // One body can break several rules. The scope refusal answers first, then the field's own 400,
    // so a wrong-typed scope is never hidden behind another message or read as absent.
    const members = "https://app.localhost/api/owner/v1/members";
    const memberParams = { params: Promise.resolve({ memberId: "member_ayse" }) };

    it.each([
      [{ userId: 7, workspaceId: 7 }, "Workspace scope must be a string."],
      [{ inviteEmail: ["new@example.com"], projectId: { id: "proj_serai" } }, "Project scope must be a string."],
      [{ workspaceId: ["ws_demo"] }, "Workspace scope must be a string."]
    ] as const)("POST /members answers %j with the scope 400 before the member field 400", async (body, error) => {
      const created = await createKey("check order");

      const response = await inviteOwnerMember(request(members, { headers: bearer(created.rawKey), body }));

      expect({ status: response.status, body: await json(response) }).toEqual({ status: 400, body: { error } });
    });

    it.each([
      [{ workspaceId: 7 }, "Workspace scope must be a string."],
      [{ role: "Admin", workspaceId: true }, "Workspace scope must be a string."],
      [{ role: 7, workspaceId: "ws_demo", projectId: ["proj_serai"] }, "Project scope must be a string."]
    ] as const)("PATCH /members/[memberId] answers %j with the scope 400 before the role 400", async (body, error) => {
      const created = await createKey("check order");

      const response = await changeOwnerMemberRole(
        request(`${members}/member_ayse`, { method: "PATCH", headers: bearer(created.rawKey), body }),
        memberParams
      );

      expect({ status: response.status, body: await json(response) }).toEqual({ status: 400, body: { error } });
    });

    it.each([
      [{ workspaceId: 7 }],
      [{ name: 7, workspaceId: ["ws_demo"] }],
      [{ name: "Check Order Project", slug: 7, workspaceId: { id: "ws_demo" } }]
    ] as const)("POST /projects answers %j with the scope 400 before the name and slug 400s", async (body) => {
      const created = await createKey("check order");

      const response = await createOwnerProject(
        request("https://app.localhost/api/owner/v1/projects", { headers: bearer(created.rawKey), body })
      );

      expect({ status: response.status, body: await json(response) }).toEqual({
        status: 400,
        body: { error: "Workspace scope must be a string." }
      });
    });

    it.each([
      ["POST /members", () => inviteOwnerMember(request(members, { body: { userId: 7, workspaceId: 7 } }))],
      [
        "PATCH /members/[memberId]",
        () => changeOwnerMemberRole(request(`${members}/member_ayse`, { method: "PATCH", body: { role: 7, workspaceId: 7 } }), memberParams)
      ],
      [
        "DELETE /members/[memberId]",
        () => disableOwnerMember(request(`${members}/member_ayse`, { method: "DELETE", body: { reason: 7, workspaceId: 7 } }), memberParams)
      ]
    ] as const)("%s answers 401 before any body-shape 400 when the owner key is missing", async (_route, call) => {
      const response = await call();

      expect(response.status).toBe(401);
      expect(JSON.stringify(await json(response))).not.toMatch(/must be a string|is required|role must be/);
    });
  });

  it("rejects demo owner-key scope resolution for a workspace the owner cannot read", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore({
      ...dataset,
      workspaces: [
        ...dataset.workspaces,
        {
          id: "ws_foreign",
          ownerId: "user_else",
          slug: "foreign",
          name: "Foreign Workspace",
          createdAt: "2026-06-20T00:00:00.000Z"
        }
      ],
      projects: [
        ...dataset.projects,
        {
          id: "proj_foreign",
          workspaceId: "ws_foreign",
          ownerId: "user_else",
          slug: "foreign-project",
          name: "Foreign Project",
          createdAt: "2026-06-20T00:00:00.000Z"
        }
      ]
    });
    const key: OwnerApiKeyRecord = {
      id: "key_demo_scope_guard",
      ownerId: "user_avenox",
      label: "Scope guard",
      keyHash: "hash_demo_scope_guard",
      keyPreview: "serai_pat_scope_guard",
      createdAt: "2026-06-20T00:00:00.000Z"
    };

    await expect(
      resolveOwnerApiScope({ source: "demo", ownerId: "user_avenox", key, store }, { workspaceId: "foreign" })
    ).rejects.toMatchObject({
      status: 404,
      message: "Workspace not found."
    } satisfies Partial<OwnerApiKeyAuthError>);
  });

  describe("owner project and workspace fields that are not strings", () => {
    // Each case used to throw "... .trim is not a function" inside the handler's try, and
    // ownerApiErrorResponse answered 400 with that TypeError text.
    const base = "https://app.localhost/api/owner/v1";
    async function send(route: string, body: Record<string, unknown>) {
      const headers = bearer((await createKey("project and workspace fields")).rawKey);
      switch (route) {
        case "POST projects":
          return createOwnerProject(request(`${base}/projects`, { headers, body }));
        case "PATCH projects/proj_serai":
          return renameOwnerProject(
            request(`${base}/projects/proj_serai`, { method: "PATCH", headers, body }),
            { params: Promise.resolve({ projectId: "proj_serai" }) }
          );
        case "POST workspaces":
          return createOwnerWorkspace(request(`${base}/workspaces`, { headers, body }));
        default:
          return renameOwnerWorkspace(
            request(`${base}/workspaces/ws_demo`, { method: "PATCH", headers, body }),
            { params: Promise.resolve({ workspaceId: "ws_demo" }) }
          );
      }
    }

    it.each([
      ["POST projects", { name: 7 }, "Project name is required."],
      ["POST projects", { name: "Typed", workspaceId: 7 }, "Workspace scope must be a string."],
      ["POST projects", { name: "Typed", workspaceId: "ws_demo", slug: ["typed"] }, "Project slug must be a string."],
      ["PATCH projects/proj_serai", { name: { text: "Renamed" } }, "Project name is required."],
      ["PATCH projects/proj_serai", { name: "Renamed", workspaceId: ["ws_demo"] }, "Workspace scope must be a string."],
      ["POST workspaces", { name: true }, "Workspace name is required."],
      ["POST workspaces", { name: "Typed", slug: 7 }, "Workspace slug must be a string."],
      ["PATCH workspaces/ws_demo", { name: ["Renamed"] }, "Workspace name is required."]
    ] as const)("%s answers %j with the field's validation 400", async (route, body, error) => {
      const response = await send(route, body);

      expect({ status: response.status, body: await json(response) }).toEqual({ status: 400, body: { error } });
    });

    it("still reads a null slug and a null workspaceId as absent", async () => {
      const project = await send("POST projects", { name: "Null Fields", workspaceId: null, slug: null });
      expect(project.status).toBe(201);
      expect((await json(project)).data.project).toMatchObject({ workspaceId: "ws_demo", slug: "null-fields" });

      const workspace = await send("POST workspaces", { name: "Null Slug", slug: null });
      expect(workspace.status).toBe(201);
      expect((await json(workspace)).data.workspace).toMatchObject({ slug: "null-slug" });
    });
  });

  it("enrolls and claims an agent through the owner key lifecycle", async () => {
    const created = await createKey("agent lifecycle");
    const enroll = await enrollOwnerAgent(
      request("https://app.localhost/api/owner/v1/agents/enroll", {
        headers: bearer(created.rawKey),
        body: { workspaceId: "ws_demo", surface: "codex", label: "Codex Test Agent" }
      })
    );
    const enrolled = await json(enroll);
    expect(enroll.status).toBe(201);
    expect(enrolled.data.agentToken).toMatch(/^sat_/);
    expect(enrolled.data.claimCode).toMatch(/^SERAI-/);

    const claim = await claimOwnerAgent(
      request("https://app.localhost/api/owner/v1/agents/claim", {
        headers: bearer(created.rawKey),
        body: { workspaceId: "ws_demo", claimCode: enrolled.data.claimCode }
      })
    );
    const claimed = await json(claim);
    expect(claim.status).toBe(200);
    expect(claimed.data).toMatchObject({ claimed: true, agentId: enrolled.data.agentId, targetWorkspaceId: "ws_demo" });
    expect(claimed.receipt.metadata.ownerApiKeyId).toBe(created.key.id);

    const agents = await listOwnerAgents(
      request("https://app.localhost/api/owner/v1/agents?workspaceId=ws_demo", { headers: bearer(created.rawKey) })
    );
    const listed = await json(agents);
    expect(agents.status).toBe(200);
    expect(listed.data.agents.some((agent: { id: string }) => agent.id === enrolled.data.enrollmentId)).toBe(true);
  });

  it("revokes a pending owner-enrolled demo agent through the enrolling owner", async () => {
    const created = await createKey("pending revoke");
    const enroll = await enrollOwnerAgent(
      request("https://app.localhost/api/owner/v1/agents/enroll", {
        headers: bearer(created.rawKey),
        body: { workspaceId: "ws_demo", surface: "codex", label: "Pending Revoke Agent" }
      })
    );
    const enrolled = await json(enroll);
    expect(enroll.status).toBe(201);

    const revoked = await revokeOwnerAgent(
      request(`https://app.localhost/api/owner/v1/agents/${enrolled.data.enrollmentId}`, {
        method: "DELETE",
        headers: bearer(created.rawKey),
        body: { workspaceId: "ws_demo", reason: "test cleanup" }
      }),
      { params: Promise.resolve({ enrollmentId: String(enrolled.data.enrollmentId) }) }
    );
    const payload = await json(revoked);

    expect(revoked.status).toBe(200);
    expect(payload.data.enrollment).toMatchObject({
      id: enrolled.data.enrollmentId,
      status: "revoked"
    });
    expect(payload.receipt.metadata.ownerApiKeyId).toBe(created.key.id);
  });

  it("omits revoked demo enrollments from the owner agent list", async () => {
    const created = await createKey("revoked list");

    const revoked = await revokeOwnerAgent(
      request("https://app.localhost/api/owner/v1/agents/enroll_codex_demo", {
        method: "DELETE",
        headers: bearer(created.rawKey),
        body: { workspaceId: "ws_demo", reason: "list filter" }
      }),
      { params: Promise.resolve({ enrollmentId: "enroll_codex_demo" }) }
    );
    expect(revoked.status).toBe(200);

    const agents = await listOwnerAgents(
      request("https://app.localhost/api/owner/v1/agents?workspaceId=ws_demo", { headers: bearer(created.rawKey) })
    );
    const listed = await json(agents);

    expect(agents.status).toBe(200);
    expect(listed.data.agents).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "enroll_codex_demo" })])
    );
  });

  // Valid JSON can still be null, an array, a string, a number or a boolean. Each owner handler reads
  // named fields off the body, so null answered 400 "Cannot read properties of null (reading '<field>')"
  // and an array or a scalar read every field as undefined and fell into the route's defaults. The
  // owner body reader and the profile key route now reject anything but a JSON object with invalid_payload.
  describe("a JSON body that is not an object", () => {
    const base = "https://app.localhost/api/owner/v1";
    const rejected = { status: 400, error: "invalid_payload" };
    const send = (url: string, method: string, rawKey: string, body: unknown = null) =>
      request(url, { method, body, headers: bearer(rawKey) });
    const memberRole = async (rawKey: string, memberId: string) => {
      const response = await getOwnerMember(request(`${base}/members/${memberId}`, { headers: bearer(rawKey) }), {
        params: Promise.resolve({ memberId })
      });
      expect(response.status).toBe(200);
      return (await json(response)).data.member.role as string;
    };

    it.each([
      ["POST /workspaces", (k: string) => createOwnerWorkspace(send(`${base}/workspaces`, "POST", k))],
      ["PATCH /workspaces/[workspaceId]", (k: string) => renameOwnerWorkspace(send(`${base}/workspaces/ws_demo`, "PATCH", k), { params: Promise.resolve({ workspaceId: "ws_demo" }) })],
      ["POST /projects", (k: string) => createOwnerProject(send(`${base}/projects`, "POST", k))],
      ["PATCH /projects/[projectId]", (k: string) => renameOwnerProject(send(`${base}/projects/proj_serai`, "PATCH", k), { params: Promise.resolve({ projectId: "proj_serai" }) })],
      ["POST /members", (k: string) => inviteOwnerMember(send(`${base}/members`, "POST", k))],
      ["PATCH /members/[memberId]", (k: string) => changeOwnerMemberRole(send(`${base}/members/member_absent`, "PATCH", k), { params: Promise.resolve({ memberId: "member_absent" }) })],
      ["DELETE /members/[memberId]", (k: string) => disableOwnerMember(send(`${base}/members/member_absent`, "DELETE", k), { params: Promise.resolve({ memberId: "member_absent" }) })],
      ["POST /agents/enroll", (k: string) => enrollOwnerAgent(send(`${base}/agents/enroll`, "POST", k))],
      ["POST /agents/claim", (k: string) => claimOwnerAgent(send(`${base}/agents/claim`, "POST", k))],
      ["POST /agents/bind", (k: string) => bindOwnerAgent(send(`${base}/agents/bind`, "POST", k))],
      ["DELETE /agents/[enrollmentId]", (k: string) => revokeOwnerAgent(send(`${base}/agents/enroll_absent`, "DELETE", k), { params: Promise.resolve({ enrollmentId: "enroll_absent" }) })],
      ["POST /templates/install", (k: string) => installOwnerTemplate(send(`${base}/templates/install`, "POST", k))]
    ])("rejects a null body on %s with invalid_payload", async (_route, call) => {
      const created = await createKey("null body");
      const response = await call(created.rawKey);

      expect({ status: response.status, error: (await json(response)).error }).toEqual(rejected);
    });

    // PATCH /members/[memberId] reads an absent role as "viewer": a null body read as the empty body
    // would demote the member, and an array already did. Rejected, neither changes anything.
    it.each([
      ["a null", null],
      ["an array", [{ role: "operator" }]]
    ])("leaves the member's role alone when PATCH /members/[memberId] gets %s body", async (_label, value) => {
      const created = await createKey("non-object body role");
      expect(await memberRole(created.rawKey, "member_ayse")).toBe("editor");

      const response = await changeOwnerMemberRole(send(`${base}/members/member_ayse`, "PATCH", created.rawKey, value), {
        params: Promise.resolve({ memberId: "member_ayse" })
      });

      expect({ status: response.status, error: (await json(response)).error }).toEqual(rejected);
      expect(await memberRole(created.rawKey, "member_ayse")).toBe("editor");
    });

    // An array or a scalar never threw: its fields read as undefined, so it got the empty-body answer
    // ("Project name is required." here). It is now rejected like null.
    it.each([
      ["an array", ["Owner API Project"]],
      ["a string", "Owner API Project"],
      ["a number", 7],
      ["a boolean", true]
    ])("rejects %s body on POST /projects with invalid_payload", async (_label, value) => {
      const created = await createKey("non-object body");
      const response = await createOwnerProject(send(`${base}/projects`, "POST", created.rawKey, value));

      expect({ status: response.status, error: (await json(response)).error }).toEqual(rejected);
    });

    // The key is checked before the body is read: a caller without a valid key learns nothing from
    // the body rejection, and a non-object body is not a way around the 401.
    it.each([
      ["no key", {} as Record<string, string>],
      ["an unknown key", bearer(["serai_pat", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("_"))]
    ])("answers 401, not invalid_payload, for a null body sent with %s", async (_label, headers) => {
      const project = await createOwnerProject(request(`${base}/projects`, { method: "POST", body: null, headers }));
      const role = await changeOwnerMemberRole(request(`${base}/members/member_ayse`, { method: "PATCH", body: null, headers }), {
        params: Promise.resolve({ memberId: "member_ayse" })
      });

      expect(project.status).toBe(401);
      expect(role.status).toBe(401);
      expect((await json(project)).error).not.toBe("invalid_payload");
      expect((await json(role)).error).not.toBe("invalid_payload");
    });

    it("rejects a null body on POST /api/profile/api-keys with invalid_payload", async () => {
      const response = await createProfileKey(request("https://app.localhost/api/profile/api-keys", { method: "POST", body: null }));

      expect({ status: response.status, error: (await json(response)).error }).toEqual(rejected);
    });

    // Controls: an absent body is still the empty object readBoundedJsonBody returns, so its answer
    // does not change. On PATCH /members/[memberId] that answer is the missing-role refusal (#448),
    // not invalid_payload, and the member keeps the role it had.
    it("keeps the empty-body answer on PATCH /members/[memberId]", async () => {
      const created = await createKey("empty body role");
      const response = await changeOwnerMemberRole(request(`${base}/members/member_ayse`, { method: "PATCH", headers: bearer(created.rawKey) }), {
        params: Promise.resolve({ memberId: "member_ayse" })
      });

      expect({ status: response.status, error: (await json(response)).error }).toEqual({
        status: 400,
        error: "role must be one of admin, editor, operator, or viewer."
      });
    });

    it("keeps the empty-body answer on POST /api/profile/api-keys", async () => {
      const response = await createProfileKey(request("https://app.localhost/api/profile/api-keys", { method: "POST" }));

      expect({ status: response.status, error: (await json(response)).error }).toEqual({ status: 400, error: "Owner API key label is required." });
    });
  });

  // The bind route mirrors bindAgentToSeat's integrity guards (crew.ts): actor must live in
  // the workspace, the seat profile must belong to the workspace and match the registration
  // scope, and ownerId derives from the seat profile — never the calling key's user.
  describe("agent bind integrity guards", () => {
    async function bind(body: Record<string, unknown>) {
      const created = await createKey("bind guards");
      return bindOwnerAgent(
        request("https://app.localhost/api/owner/v1/agents/bind", { headers: bearer(created.rawKey), body })
      );
    }

    it("binds a workspace actor to an in-scope seat profile and derives ownerId from the profile", async () => {
      // agent_hermes has no fixture registration; agent_claude_code is already
      // actively bound (reg_claude_for_ayse) and would trip the duplicate guard.
      const response = await bind({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_hermes",
        seatProfileId: "seat_ayse"
      });
      const payload = await json(response);
      expect(response.status).toBe(201);
      expect(payload.data.registration).toMatchObject({
        workspaceId: "ws_demo",
        actorId: "agent_hermes",
        seatProfileId: "seat_ayse",
        ownerId: "user_ayse"
      });
      expect(payload.data.registration.ownerId).not.toBe("user_avenox");
    });

    // Core's bindAgentToSeat takes an expiry only as a strict zoned ISO-8601 instant. The route
    // wrote its own row, read "" as "no expiry" and accepted anything Date.parse could read.
    describe("expiresAt", () => {
      const target = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_hermes", seatProfileId: "seat_ayse" };
      const refusal = "expiresAt must be an ISO-8601 timestamp with a zone.";

      async function bindCounting(expiresAt: unknown, include = true) {
        const created = await createKey("bind expiry");
        const store = ownerApiAuth.getOwnerApiKeyDemoStore();
        const before = { registrations: store.snapshot().agentRegistrations.length, receipts: store.snapshot().receipts.length };
        const response = await bindOwnerAgent(
          request("https://app.localhost/api/owner/v1/agents/bind", {
            headers: bearer(created.rawKey),
            body: include ? { ...target, expiresAt } : target
          })
        );
        const after = { registrations: store.snapshot().agentRegistrations.length, receipts: store.snapshot().receipts.length };
        return { response, before, after, store };
      }

      it.each([
        ["an empty string", ""],
        ["whitespace", "   "],
        ["a month-year phrase", "Dec 2099"],
        ["a date with no time", "2099-01-01"],
        ["a zone-less date-time", "2099-01-01T00:00:00"],
        ["a zoned instant with surrounding space", " 2099-01-01T00:00:00Z "],
        ["an impossible calendar day", "2099-02-30T00:00:00Z"],
        ["an impossible hour", "2099-01-01T25:00:00Z"],
        ["an RFC 2822 date", "Thu, 01 Jan 2099 00:00:00 GMT"],
        ["epoch milliseconds as digits", "4070908800000"],
        ["a number", 4070908800000],
        ["a boolean", true],
        ["an array", ["2099-01-01T00:00:00Z"]],
        ["an object", { at: "2099-01-01T00:00:00Z" }]
      ])("refuses %s and writes nothing", async (_label, expiresAt) => {
        const { response, before, after } = await bindCounting(expiresAt);

        expect({ status: response.status, body: await json(response) }).toEqual({ status: 400, body: { error: refusal, failure: expectedPublicFailure("INVALID_TOOL_INPUT", refusal) } });
        expect(after).toEqual(before);
      });

      it.each([
        ["a Z instant", "2099-01-01T00:00:00Z", "2099-01-01T00:00:00.000Z"],
        ["a Z instant with milliseconds", "2099-06-15T12:30:45.123Z", "2099-06-15T12:30:45.123Z"],
        ["an offset instant", "2099-01-01T03:00:00+03:00", "2099-01-01T00:00:00.000Z"]
      ])("binds %s with that expiry", async (_label, expiresAt, stored) => {
        const { response, before, after, store } = await bindCounting(expiresAt);
        const payload = await json(response);

        expect(response.status).toBe(201);
        expect(payload.data.registration.expiresAt).toBe(stored);
        expect(after).toEqual({ registrations: before.registrations + 1, receipts: before.receipts + 1 });
        const written = store.snapshot().agentRegistrations.find((item) => item.id === payload.data.registration.id);
        expect(written?.expiresAt).toBe(stored);
      });

      it.each([
        ["null", null, true],
        ["an absent field", undefined, false]
      ])("binds %s without an expiry", async (_label, expiresAt, include) => {
        const { response, before, after, store } = await bindCounting(expiresAt, include);
        const payload = await json(response);

        expect(response.status).toBe(201);
        expect(payload.data.registration).not.toHaveProperty("expiresAt");
        expect(after.registrations).toBe(before.registrations + 1);
        const written = store.snapshot().agentRegistrations.find((item) => item.id === payload.data.registration.id);
        expect(written).toBeDefined();
        expect(written?.expiresAt).toBeUndefined();
      });

      it.each([[""], ["Dec 2099"], ["2099-01-01"], ["2099-01-01T00:00:00"]])(
        "refuses %j on the hosted path before any query or insert",
        async (expiresAt) => {
          const from = vi.fn();
          const rpc = vi.fn();
          vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue({
            source: "supabase",
            ownerId: "user_avenox",
            key: { id: "owner_key_test", ownerId: "user_avenox", label: "Test", keyHash: "hash", keyPreview: "serai_pat_test", createdAt: "2026-06-20T00:00:00.000Z" },
            client: { from, rpc },
            serviceClient: { from, rpc }
          } as any);

          const response = await bindOwnerAgent(
            request("https://app.localhost/api/owner/v1/agents/bind", {
              headers: { authorization: "Bearer serai_pat_test" },
              body: { ...target, expiresAt }
            })
          );

          expect({ status: response.status, body: await json(response) }).toEqual({ status: 400, body: { error: refusal, failure: expectedPublicFailure("INVALID_TOOL_INPUT", refusal) } });
          expect(from).not.toHaveBeenCalled();
          expect(rpc).not.toHaveBeenCalled();
        }
      );

      // Core's bindAgentToSeat also refuses an expiry that is not later than the binding time. The
      // route checked only the format, so it wrote a registration that was expired the moment it
      // existed, including the negative-year instant a far-east offset on year 0000 resolves to.
      describe("an expiry that is not later than the binding time", () => {
        const pastRefusal = "expiresAt must be later than the binding time.";
        const bindingTime = "2026-06-20T12:00:00.000Z";

        beforeEach(() => {
          vi.useFakeTimers({ toFake: ["Date"] });
          vi.setSystemTime(new Date(bindingTime));
        });
        afterEach(() => {
          vi.useRealTimers();
        });

        const notLater: Array<[string, string]> = [
          ["a past instant", "2020-01-01T00:00:00Z"],
          ["the year-0000 instant an offset moves before year zero", "0000-01-01T00:00:00+23:59"],
          ["the epoch", "1970-01-01T00:00:00Z"],
          ["one millisecond before the binding time", "2026-06-20T11:59:59.999Z"],
          ["the binding time itself", bindingTime],
          ["the binding time written with an offset", "2026-06-20T15:00:00+03:00"]
        ];

        it.each(notLater)("refuses %s on the demo path and writes nothing", async (_label, expiresAt) => {
          const { response, before, after } = await bindCounting(expiresAt);

          expect(response.status).toBe(400);
          expect(await response.text()).toBe(JSON.stringify({ error: pastRefusal, failure: expectedPublicFailure("INVALID_TOOL_INPUT", pastRefusal) }));
          expect(after).toEqual(before);
        });

        it.each(notLater)("refuses %s on the hosted path before any query or insert", async (_label, expiresAt) => {
          const from = vi.fn();
          const rpc = vi.fn();
          const resolveScope = vi.spyOn(ownerApiAuth, "resolveOwnerApiScope");
          vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue({
            source: "supabase",
            ownerId: "user_avenox",
            key: { id: "owner_key_test", ownerId: "user_avenox", label: "Test", keyHash: "hash", keyPreview: "serai_pat_test", createdAt: "2026-06-20T00:00:00.000Z" },
            client: { from, rpc },
            serviceClient: { from, rpc }
          } as any);

          const response = await bindOwnerAgent(
            request("https://app.localhost/api/owner/v1/agents/bind", {
              headers: { authorization: "Bearer serai_pat_test" },
              body: { ...target, expiresAt }
            })
          );

          expect(response.status).toBe(400);
          expect(await response.text()).toBe(JSON.stringify({ error: pastRefusal, failure: expectedPublicFailure("INVALID_TOOL_INPUT", pastRefusal) }));
          expect(resolveScope).not.toHaveBeenCalled();
          expect(from).not.toHaveBeenCalled();
          expect(rpc).not.toHaveBeenCalled();
        });

        it("binds an expiry one millisecond after the binding time", async () => {
          const { response, before, after } = await bindCounting("2026-06-20T12:00:00.001Z");
          const payload = await json(response);

          expect(response.status).toBe(201);
          expect(payload.data.registration).toMatchObject({ boundAt: bindingTime, expiresAt: "2026-06-20T12:00:00.001Z" });
          expect(after).toEqual({ registrations: before.registrations + 1, receipts: before.receipts + 1 });
        });

        it("still answers a malformed expiry with the format refusal", async () => {
          const { response, before, after } = await bindCounting("2020-01-01");

          expect({ status: response.status, body: await json(response) }).toEqual({ status: 400, body: { error: refusal, failure: expectedPublicFailure("INVALID_TOOL_INPUT", refusal) } });
          expect(after).toEqual(before);
        });
      });
    });

    it("rejects a duplicate active sessionless registration for the same actor", async () => {
      // Mirrors agent_registrations_active_actor_idx: one active sessionless
      // registration per (workspace, actor) — reg_claude_for_ayse already holds it.
      const response = await bind({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_claude_code",
        seatProfileId: "seat_ayse"
      });
      expect(response.status).toBe(409);
      expect((await json(response)).error).toMatch(/already exists/i);
    });

    it("rejects an actor that does not exist in the target workspace", async () => {
      const response = await bind({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_ghost",
        seatProfileId: "seat_ayse"
      });
      expect(response.status).toBe(400);
      expect((await json(response)).error).toMatch(/unknown actor for workspace/i);
    });

    it("rejects an unknown or cross-workspace seat profile", async () => {
      const response = await bind({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_claude_code",
        seatProfileId: "seat_ghost"
      });
      expect({ status: response.status, body: await json(response) }).toEqual({
        status: 400,
        body: { error: "Unknown seat profile for workspace." }
      });
    });

    // The unknown-row answers are fixed text: the submitted id is never reflected back.
    it("rejects an actor that is not in the workspace without echoing its id", async () => {
      const response = await bind({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_ghost_probe",
        seatProfileId: "seat_ayse"
      });
      const text = await response.text();
      expect({ status: response.status, body: JSON.parse(text) }).toEqual({ status: 400, body: { error: "Unknown actor for workspace." } });
      expect(text).not.toContain("agent_ghost_probe");
    });

    it("rejects a project-scoped seat profile for a global registration", async () => {
      // projectId must be explicit null: omitting it makes resolveOwnerApiScope
      // default to the workspace's first project, never reaching the global path.
      const response = await bind({
        workspaceId: "ws_demo",
        projectId: null,
        actorId: "agent_claude_code",
        seatProfileId: "seat_ayse"
      });
      expect(response.status).toBe(400);
      expect((await json(response)).error).toMatch(/project scope does not match/i);
    });
  });

  // Dogfood F3: the claimer can name the project the agent re-homes into; an id
  // outside the target workspace is rejected before any mutation.
  it("claims into an explicitly chosen project and rejects a foreign project id", async () => {
    const created = await createKey("agent project choice");

    const enrollValid = await enrollOwnerAgent(
      request("https://app.localhost/api/owner/v1/agents/enroll", {
        headers: bearer(created.rawKey),
        body: { workspaceId: "ws_demo", surface: "codex", label: "Project Choice Agent" }
      })
    );
    const enrolledValid = await json(enrollValid);
    expect(enrollValid.status).toBe(201);

    const badClaim = await claimOwnerAgent(
      request("https://app.localhost/api/owner/v1/agents/claim", {
        headers: bearer(created.rawKey),
        body: { workspaceId: "ws_demo", projectId: "proj_someone_elses", claimCode: enrolledValid.data.claimCode }
      })
    );
    expect(badClaim.status).not.toBe(200);
    expect((await json(badClaim)).error).toMatch(/does not belong to the target workspace/i);

    // The failed claim must not burn the code — the explicit-project retry succeeds.
    const claim = await claimOwnerAgent(
      request("https://app.localhost/api/owner/v1/agents/claim", {
        headers: bearer(created.rawKey),
        body: { workspaceId: "ws_demo", projectId: "proj_avenoxos", claimCode: enrolledValid.data.claimCode }
      })
    );
    const claimed = await json(claim);
    expect(claim.status).toBe(200);
    expect(claimed.data).toMatchObject({ claimed: true, targetWorkspaceId: "ws_demo" });
  });

  describe("owner agent fields that are not strings", () => {
    // Each case used to throw "... .trim is not a function" inside the handler's try, and
    // ownerApiErrorResponse answered 400 with that TypeError text.
    const agents = "https://app.localhost/api/owner/v1/agents";
    const claimCode = "SERAI-AB23-CD45-EF67";

    async function enroll(headers: Record<string, string>, body: Record<string, unknown> = {}) {
      return enrollOwnerAgent(
        request(`${agents}/enroll`, { headers, body: { workspaceId: "ws_demo", surface: "codex", ...body } })
      );
    }

    it.each([
      [{ actorId: 7 }, "actorId and seatProfileId are required."],
      [{ actorId: undefined, agentId: ["agent_hermes"] }, "actorId and seatProfileId are required."],
      [{ seatProfileId: { id: "seat_ayse" } }, "actorId and seatProfileId are required."],
      [{ workspaceId: 7 }, "Workspace scope must be a string."],
      [{ projectId: ["proj_serai"] }, "Project scope must be a string."],
      [{ sessionId: 7 }, "sessionId must be a string."]
    ] as const)("bind answers %j with the field's validation 400", async (fields, error) => {
      const headers = bearer((await createKey("agent fields")).rawKey);
      const body = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_hermes", seatProfileId: "seat_ayse", ...fields };

      const response = await bindOwnerAgent(request(`${agents}/bind`, { headers, body }));

      expect({ status: response.status, body: await json(response) }).toEqual({ status: 400, body: { error } });
    });

    it("bind still reads a null sessionId as absent", async () => {
      const headers = bearer((await createKey("agent fields")).rawKey);
      const body = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_hermes", seatProfileId: "seat_ayse", sessionId: null };

      const response = await bindOwnerAgent(request(`${agents}/bind`, { headers, body }));

      expect(response.status).toBe(201);
      expect((await json(response)).data.registration.sessionId).toBeUndefined();
    });

    it.each([
      [{ claimCode: 7 }, "Enter a valid claim code (e.g. SERAI-AB23-CD45-EF67)."],
      [{ claimCode, workspaceId: ["ws_demo"] }, "Workspace scope must be a string."],
      [{ claimCode, workspaceId: "ws_demo", projectId: 7 }, "Project scope must be a string."]
    ] as const)("claim answers %j with the field's validation 400", async (body, error) => {
      const headers = bearer((await createKey("agent fields")).rawKey);

      const response = await claimOwnerAgent(request(`${agents}/claim`, { headers, body }));

      expect({ status: response.status, body: await json(response) }).toEqual({ status: 400, body: { error } });
    });

    it("enroll answers a non-string workspaceId with the scope 400", async () => {
      const headers = bearer((await createKey("agent fields")).rawKey);

      const response = await enroll(headers, { workspaceId: { id: "ws_demo" } });

      expect({ status: response.status, body: await json(response) }).toEqual({
        status: 400,
        body: { error: "Workspace scope must be a string." }
      });
    });

    it.each([
      [{ label: 7 }, "Codex", "Codex"],
      [{ label: "Typed Agent", displayName: ["Shown"] }, "Typed Agent", "Typed Agent"]
    ] as const)("enroll ignores %j like an absent field and uses the default", async (fields, label, displayName) => {
      const headers = bearer((await createKey("agent fields")).rawKey);

      const response = await enroll(headers, fields);

      const payload = await json(response);
      expect({ status: response.status, error: payload.error }).toEqual({ status: 201, error: undefined });
      const actor = ownerApiAuth.getOwnerApiKeyDemoStore().snapshot().actors.find((item) => item.id === payload.data.agentId);
      expect(actor).toMatchObject({ label, displayName });
    });

    it("revoke answers a non-string workspaceId with the scope 400", async () => {
      const headers = bearer((await createKey("agent fields")).rawKey);
      const enrolled = await json(await enroll(headers));
      const enrollmentId = String(enrolled.data.enrollmentId);

      const response = await revokeOwnerAgent(
        request(`${agents}/${enrollmentId}`, { method: "DELETE", headers, body: { workspaceId: ["ws_demo"] } }),
        { params: Promise.resolve({ enrollmentId }) }
      );

      expect({ status: response.status, body: await json(response) }).toEqual({
        status: 400,
        body: { error: "Workspace scope must be a string." }
      });
    });

    // The demo revoke used to run before the receipt read body.reason, so the enrollment was
    // revoked while the caller got the TypeError 400.
    it.each([[7], [["cleanup"]], [{ text: "cleanup" }]])("revoke ignores reason %j like an absent one", async (reason) => {
      const headers = bearer((await createKey("agent fields")).rawKey);
      const enrolled = await json(await enroll(headers));
      const enrollmentId = String(enrolled.data.enrollmentId);

      const response = await revokeOwnerAgent(
        request(`${agents}/${enrollmentId}`, { method: "DELETE", headers, body: { workspaceId: "ws_demo", reason } }),
        { params: Promise.resolve({ enrollmentId }) }
      );

      const payload = await json(response);
      expect({ status: response.status, error: payload.error }).toEqual({ status: 200, error: undefined });
      expect(payload.data.enrollment).toMatchObject({ id: enrollmentId, status: "revoked" });
    });
  });

  describe("raw backend error disclosure", () => {
    const raw = 'relation "public.agent_enrollments" does not exist';
    const scope = { source: "supabase" as const, workspaceId: "ws_demo", ownerId: "user_avenox" };

    function fakeAuth(client: unknown, serviceClient: unknown = client) {
      return {
        source: "supabase" as const,
        ownerId: "user_avenox",
        key: {
          id: "owner_key_test",
          ownerId: "user_avenox",
          label: "Test",
          keyHash: "hash",
          keyPreview: "serai_pat_test",
          createdAt: "2026-06-20T00:00:00.000Z"
        },
        client,
        serviceClient
      };
    }

    function queryResult(error: unknown) {
      return {
        select() {
          return this;
        },
        eq() {
          return this;
        },
        neq() {
          return this;
        },
        order() {
          return this;
        },
        limit() {
          return this;
        },
        maybeSingle() {
          return Promise.resolve({ data: null, error });
        },
        single() {
          return Promise.resolve({ data: null, error });
        },
        insert() {
          return this;
        },
        update() {
          return this;
        },
        then<TResult1 = { data: null; error: unknown }, TResult2 = never>(
          onfulfilled?: ((value: { data: null; error: unknown }) => TResult1 | PromiseLike<TResult1>) | null,
          onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
        ) {
          return Promise.resolve({ data: null, error }).then(onfulfilled, onrejected);
        }
      };
    }

    const ownerResourceCases: Array<{
      name: string;
      expected: string;
      label: string;
      call: (error: { message: string; code: string }) => Promise<Response>;
    }> = [
      {
        name: "owner member list query errors",
        expected: "Could not list workspace members.",
        label: "owner members list failed",
        call: async (error) => {
          vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue(
            fakeAuth({ from: vi.fn(() => queryResult(error)) }) as any
          );
          return listOwnerMembers(
            request("https://app.localhost/api/owner/v1/members?workspaceId=ws_demo", {
              headers: { authorization: "Bearer serai_pat_test" }
            })
          );
        }
      },
      {
        name: "owner member invite RPC errors",
        expected: "Could not invite workspace member.",
        label: "owner member invite failed",
        call: async (error) => {
          vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue(
            fakeAuth({ rpc: vi.fn().mockResolvedValue({ data: null, error }) }) as any
          );
          return inviteOwnerMember(
            request("https://app.localhost/api/owner/v1/members", {
              headers: { authorization: "Bearer serai_pat_test" },
              body: { workspaceId: "ws_demo", inviteEmail: "person@example.test", role: "viewer" }
            })
          );
        }
      },
      {
        name: "owner member detail query errors",
        expected: "Could not load workspace member.",
        label: "owner member load failed",
        call: async (error) => {
          vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue(
            fakeAuth({ from: vi.fn(() => queryResult(error)) }) as any
          );
          return getOwnerMember(
            request("https://app.localhost/api/owner/v1/members/6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f?workspaceId=ws_demo", {
              headers: { authorization: "Bearer serai_pat_test" }
            }),
            { params: Promise.resolve({ memberId: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f" }) }
          );
        }
      },
      {
        name: "owner member role RPC errors",
        expected: "Could not update workspace member.",
        label: "owner member role update failed",
        call: async (error) => {
          vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue(
            fakeAuth({ rpc: vi.fn().mockResolvedValue({ data: null, error }) }) as any
          );
          return changeOwnerMemberRole(
            request("https://app.localhost/api/owner/v1/members/6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f", {
              method: "PATCH",
              headers: { authorization: "Bearer serai_pat_test" },
              body: { workspaceId: "ws_demo", role: "editor" }
            }),
            { params: Promise.resolve({ memberId: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f" }) }
          );
        }
      },
      {
        name: "owner member disable RPC errors",
        expected: "Could not disable workspace member.",
        label: "owner member disable failed",
        call: async (error) => {
          vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue(
            fakeAuth({ rpc: vi.fn().mockResolvedValue({ data: null, error }) }) as any
          );
          return disableOwnerMember(
            request("https://app.localhost/api/owner/v1/members/6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f", {
              method: "DELETE",
              headers: { authorization: "Bearer serai_pat_test" },
              body: { workspaceId: "ws_demo", reason: "test" }
            }),
            { params: Promise.resolve({ memberId: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f" }) }
          );
        }
      },
      {
        name: "owner workspace list query errors",
        expected: "Could not list workspaces.",
        label: "owner workspaces list failed",
        call: async (error) => {
          vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue(
            fakeAuth({ from: vi.fn(() => queryResult(error)) }) as any
          );
          return listOwnerWorkspaces(
            request("https://app.localhost/api/owner/v1/workspaces", {
              headers: { authorization: "Bearer serai_pat_test" }
            })
          );
        }
      },
      {
        name: "owner workspace create RPC errors",
        expected: "Could not create workspace.",
        label: "owner workspace create failed",
        call: async (error) => {
          vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue(
            fakeAuth({ rpc: vi.fn().mockResolvedValue({ data: null, error }) }) as any
          );
          return createOwnerWorkspace(
            request("https://app.localhost/api/owner/v1/workspaces", {
              headers: { authorization: "Bearer serai_pat_test" },
              body: { name: "Workspace Test" }
            })
          );
        }
      },
      {
        name: "owner workspace rename query errors",
        expected: "Could not update workspace.",
        label: "owner workspace update failed",
        call: async (error) => {
          vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue(
            fakeAuth({ from: vi.fn(() => queryResult(error)) }) as any
          );
          return renameOwnerWorkspace(
            request("https://app.localhost/api/owner/v1/workspaces/ws_demo", {
              method: "PATCH",
              headers: { authorization: "Bearer serai_pat_test" },
              body: { name: "Renamed Workspace" }
            }),
            { params: Promise.resolve({ workspaceId: "ws_demo" }) }
          );
        }
      },
      {
        name: "owner project list query errors",
        expected: "Could not list projects.",
        label: "owner projects list failed",
        call: async (error) => {
          vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue(
            fakeAuth({ from: vi.fn(() => queryResult(error)) }) as any
          );
          return listOwnerProjects(
            request("https://app.localhost/api/owner/v1/projects?workspaceId=ws_demo", {
              headers: { authorization: "Bearer serai_pat_test" }
            })
          );
        }
      },
      {
        name: "owner project create query errors",
        expected: "Could not create project.",
        label: "owner project create failed",
        call: async (error) => {
          vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue(
            fakeAuth({ from: vi.fn(() => queryResult(error)) }) as any
          );
          return createOwnerProject(
            request("https://app.localhost/api/owner/v1/projects", {
              headers: { authorization: "Bearer serai_pat_test" },
              body: { workspaceId: "ws_demo", name: "Project Test" }
            })
          );
        }
      },
      {
        name: "owner project rename query errors",
        expected: "Could not update project.",
        label: "owner project update failed",
        call: async (error) => {
          vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue(
            fakeAuth({ from: vi.fn(() => queryResult(error)) }) as any
          );
          return renameOwnerProject(
            request("https://app.localhost/api/owner/v1/projects/proj_serai", {
              method: "PATCH",
              headers: { authorization: "Bearer serai_pat_test" },
              body: { workspaceId: "ws_demo", name: "Renamed Project" }
            }),
            { params: Promise.resolve({ projectId: "proj_serai" }) }
          );
        }
      }
    ];

    beforeEach(() => {
      vi.spyOn(ownerApiAuth, "resolveOwnerApiScope").mockResolvedValue(scope);
      vi.spyOn(ownerApiAuth, "recordOwnerApiKeyReceipt").mockResolvedValue({ id: "receipt_test" });
    });

    it.each(ownerResourceCases)("does not disclose $name", async ({ call, expected, label }) => {
      const error = { message: raw, code: "42P01" };
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

      const response = await call(error);

      expect(response.status).toBe(400);
      const payload = await json(response);
      expect(payload.error).toBe(expected);
      expect(JSON.stringify(payload)).not.toContain(raw);
      expect(JSON.stringify(payload)).not.toContain("agent_enrollments");
      expect(JSON.stringify(payload)).not.toContain("42P01");
      expect(consoleError).toHaveBeenCalledWith(label, { name: "object", message: raw, code: "42P01" });
    });

    it.each(ownerResourceCases)("keeps a secret-bearing backend error out of the process log for $name (w9-web-log-redaction)", async ({ call, expected, label }) => {
      // Assembled at runtime: a credential-shaped literal must not sit in a tracked file.
      const fakeSecret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
      const fakePassword = ["FAKE", "TEST", "PASSWORD", "xxxxxxxxxxxx"].join("_");
      const fakeDbUrl = ["postgres://serai_app", `${fakePassword}@db.internal:5432/serai`].join(":");
      const error = {
        message: `${raw}; connect to ${fakeDbUrl} refused; upstream echoed ${fakeSecret}`,
        details: `row (${fakeSecret})`,
        hint: fakeDbUrl,
        code: "42P01"
      };
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

      const response = await call(error);

      expect(response.status).toBe(400);
      expect(await response.text()).toBe(JSON.stringify({ error: expected }));
      expect(consoleError).toHaveBeenCalledTimes(1);
      expect(consoleError.mock.calls[0]![0]).toBe(label);
      expect(consoleError.mock.calls[0]![1]).toMatchObject({ name: "object", code: "42P01" });
      const text = inspect(consoleError.mock.calls, { depth: 10, breakLength: Infinity, maxStringLength: Infinity });
      expect(text).toContain("db.internal:5432/serai");
      expect(text).not.toContain("FAKE_TEST_TOKEN");
      expect(text).not.toContain(fakePassword);
    });

    it("maps duplicate owner workspace slugs to a static conflict message", async () => {
      const duplicate = 'duplicate key value violates unique constraint "workspaces_slug_key"';
      const error = { message: duplicate, code: "23505" };
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue(
        fakeAuth({ rpc: vi.fn().mockResolvedValue({ data: null, error }) }) as any
      );

      const response = await createOwnerWorkspace(
        request("https://app.localhost/api/owner/v1/workspaces", {
          headers: { authorization: "Bearer serai_pat_test" },
          body: { name: "Workspace Test" }
        })
      );

      expect(response.status).toBe(409);
      const payload = await json(response);
      expect(payload.error).toBe("Workspace slug already exists.");
      expect(JSON.stringify(payload)).not.toContain(duplicate);
      expect(JSON.stringify(payload)).not.toContain("23505");
      expect(consoleError).toHaveBeenCalledWith("owner workspace create failed", { name: "object", message: duplicate, code: "23505" });
    });

    it("does not disclose owner agent list query errors", async () => {
      const error = { message: raw, code: "42P01" };
      vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue(
        fakeAuth({ from: vi.fn(() => queryResult(error)) }) as any
      );

      const response = await listOwnerAgents(
        request("https://app.localhost/api/owner/v1/agents?workspaceId=ws_demo", {
          headers: { authorization: "Bearer serai_pat_test" }
        })
      );

      expect(response.status).toBe(400);
      const payload = await json(response);
      expect(payload.error).toBe("Could not list agents.");
      expect(JSON.stringify(payload)).not.toContain("agent_enrollments");
      expect(JSON.stringify(payload)).not.toContain("42P01");
    });

    it("does not disclose owner agent enrollment RPC errors", async () => {
      const error = { message: raw, code: "42P01" };
      vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue(
        fakeAuth({} as any, { rpc: vi.fn().mockResolvedValue({ data: null, error }) }) as any
      );

      const response = await enrollOwnerAgent(
        request("https://app.localhost/api/owner/v1/agents/enroll", {
          headers: { authorization: "Bearer serai_pat_test" },
          body: { workspaceId: "ws_demo", surface: "codex" }
        })
      );

      expect(response.status).toBe(400);
      const payload = await json(response);
      expect(payload.error).toBe("Could not enroll agent.");
      expect(JSON.stringify(payload)).not.toContain("agent_enrollments");
      expect(JSON.stringify(payload)).not.toContain("42P01");
    });

    it("does not disclose owner agent bind lookup errors", async () => {
      const error = { message: raw, code: "42P01" };
      vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue(
        fakeAuth({ from: vi.fn(() => queryResult(error)) }) as any
      );

      const response = await bindOwnerAgent(
        request("https://app.localhost/api/owner/v1/agents/bind", {
          headers: { authorization: "Bearer serai_pat_test" },
          body: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e52", seatProfileId: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e53" }
        })
      );

      expect(response.status).toBe(400);
      const payload = await json(response);
      expect(payload.error).toBe("Could not validate the agent.");
      expect(JSON.stringify(payload)).not.toContain("agent_enrollments");
      expect(JSON.stringify(payload)).not.toContain("42P01");
    });

    // agent_identities.id and seat_profiles.id are uuid columns: Postgres refuses a non-uuid literal (22P02)
    // instead of answering "no rows", which used to surface as the generic lookup 400. The unknown-row answer
    // is fixed text: the submitted id (any length, any content) is never reflected back.
    it.each([
      ["actorId", { actorId: "agent_test", seatProfileId: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e53" }, "Unknown actor for workspace."],
      ["actorId", { actorId: "x".repeat(300), seatProfileId: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e53" }, "Unknown actor for workspace."],
      ["seatProfileId", { actorId: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e52", seatProfileId: "seat_test" }, "Unknown seat profile for workspace."]
    ])("bind answers the unknown-row 400 for a non-uuid %s without reaching the type error", async (field, ids, message) => {
      const error = { message: 'invalid input syntax for type uuid: "agent_test"', code: "22P02" };
      const hostedActor = { data: { id: ids.actorId }, error: null };
      const from = vi.fn((table: string) =>
        table === "agent_identities" && field === "seatProfileId" ? { ...queryResult(null), maybeSingle: () => Promise.resolve(hostedActor) } : queryResult(error)
      );
      vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue(fakeAuth({ from }) as any);
      vi.spyOn(console, "error").mockImplementation(() => undefined);

      const response = await bindOwnerAgent(
        request("https://app.localhost/api/owner/v1/agents/bind", {
          headers: { authorization: "Bearer serai_pat_test" },
          body: { workspaceId: "ws_demo", projectId: "proj_serai", ...ids }
        })
      );

      const text = await response.text();
      expect({ status: response.status, body: JSON.parse(text) }).toEqual({ status: 400, body: { error: message } });
      expect(text).not.toContain(field === "actorId" ? ids.actorId : ids.seatProfileId);
      expect(from).toHaveBeenCalledTimes(field === "actorId" ? 0 : 1);
      expect(from).not.toHaveBeenCalledWith("seat_profiles");
    });

    // A well-formed id that matches no row gets the same fixed answer as a malformed one, so the two
    // cannot be told apart and neither reflects the submitted id.
    it.each([
      ["actorId", "Unknown actor for workspace."],
      ["seatProfileId", "Unknown seat profile for workspace."]
    ] as const)("bind answers a well-formed unknown %s with the same fixed 400", async (field, message) => {
      const ids = { actorId: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e52", seatProfileId: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e53" };
      const missing = { ...queryResult(null), maybeSingle: () => Promise.resolve({ data: null, error: null }) };
      const found = { ...queryResult(null), maybeSingle: () => Promise.resolve({ data: { id: ids.actorId }, error: null }) };
      const from = vi.fn((table: string) => (table === "agent_identities" && field === "seatProfileId" ? found : missing));
      vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue(fakeAuth({ from }) as any);

      const response = await bindOwnerAgent(
        request("https://app.localhost/api/owner/v1/agents/bind", {
          headers: { authorization: "Bearer serai_pat_test" },
          body: { workspaceId: "ws_demo", projectId: "proj_serai", ...ids }
        })
      );

      const text = await response.text();
      expect({ status: response.status, body: JSON.parse(text) }).toEqual({ status: 400, body: { error: message } });
      expect(text).not.toContain(ids[field]);
    });

    // The non-uuid answer must sit behind the owner-key check: a caller with no owner key, or an invalid
    // one, gets the same 401 any other unauthenticated call gets, never the unknown-row answer.
    describe.each([
      ["no owner key", false, "Authorization must use Bearer serai_pat_..."],
      ["an invalid owner key", true, "Owner API key is invalid."]
    ] as const)("a malformed id from a caller with %s", (_label, withKey, message) => {
      function arrange() {
        if (withKey) vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockRejectedValue(new OwnerApiKeyAuthError(401, message));
        return {
          resolveScope: vi.spyOn(ownerApiAuth, "resolveOwnerApiScope"),
          headers: withKey ? { authorization: "Bearer serai_pat_test" } : undefined
        };
      }

      it("bind answers the 401, not the unknown-row 400", async () => {
        const { resolveScope, headers } = arrange();

        const response = await bindOwnerAgent(
          request("https://app.localhost/api/owner/v1/agents/bind", {
            headers,
            body: { workspaceId: "ws_demo", actorId: "not-a-uuid", seatProfileId: "not-a-uuid" }
          })
        );

        expect({ status: response.status, body: await json(response) }).toEqual({ status: 401, body: { error: message, failure: expectedPublicFailure("ACTOR_REQUIRED", message, "Supply a valid owner API Bearer key, then repeat the request.") } });
        expect(resolveScope).not.toHaveBeenCalled();
      });

      it("revoke answers the 401, not the 404", async () => {
        const { resolveScope, headers } = arrange();

        const response = await revokeOwnerAgent(
          request("https://app.localhost/api/owner/v1/agents/not-a-uuid", { method: "DELETE", headers, body: { workspaceId: "ws_demo" } }),
          { params: Promise.resolve({ enrollmentId: "not-a-uuid" }) }
        );

        expect({ status: response.status, body: await json(response) }).toEqual({ status: 401, body: { error: message, failure: expectedPublicFailure("ACTOR_REQUIRED", message, "Supply a valid owner API Bearer key, then repeat the request.") } });
        expect(resolveScope).not.toHaveBeenCalled();
      });
    });

    it("does not disclose owner agent revoke lookup errors", async () => {
      const error = { message: raw, code: "42P01" };
      vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue(
        fakeAuth({} as any, { from: vi.fn(() => queryResult(error)) }) as any
      );

      const response = await revokeOwnerAgent(
        request("https://app.localhost/api/owner/v1/agents/6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e51", {
          method: "DELETE",
          headers: { authorization: "Bearer serai_pat_test" },
          body: { workspaceId: "ws_demo", reason: "cleanup" }
        }),
        { params: Promise.resolve({ enrollmentId: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e51" }) }
      );

      expect(response.status).toBe(400);
      const payload = await json(response);
      expect(payload.error).toBe("Could not load agent enrollment.");
      expect(JSON.stringify(payload)).not.toContain("agent_enrollments");
      expect(JSON.stringify(payload)).not.toContain("42P01");
    });

    // agent_enrollments.id is a uuid column: Postgres refuses a non-uuid literal (22P02) instead of
    // answering "no rows", which used to surface as the generic lookup 400.
    it.each(["enroll_test", "x".repeat(300)])("revoke answers 404 for the non-uuid id %j without reaching the table", async (enrollmentId) => {
      const error = { message: 'invalid input syntax for type uuid: "enroll_test"', code: "22P02" };
      const from = vi.fn(() => queryResult(error));
      const rpc = vi.fn().mockResolvedValue({ data: null, error });
      vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue(fakeAuth({ from, rpc }, { from, rpc }) as any);
      vi.spyOn(console, "error").mockImplementation(() => undefined);

      const response = await revokeOwnerAgent(
        request("https://app.localhost/api/owner/v1/agents/probe", {
          method: "DELETE",
          headers: { authorization: "Bearer serai_pat_test" },
          body: { workspaceId: "ws_demo", reason: "cleanup" }
        }),
        { params: Promise.resolve({ enrollmentId }) }
      );

      expect({ status: response.status, body: await json(response) }).toEqual({ status: 404, body: { error: "Agent enrollment not found." } });
      expect(from).not.toHaveBeenCalled();
      expect(rpc).not.toHaveBeenCalled();
    });

    describe("profile API key routes", () => {
      // Error-masking is defined for the OPEN product; while closed the key-issuance gate
      // short-circuits POST with 403 before the backend is ever reached.
      beforeEach(() => {
        vi.stubEnv("SERAI_ACCESS_MODE", "open");
      });
      afterEach(() => {
        vi.unstubAllEnvs();
      });

      function profileClient(error: { message: string; code: string }) {
        const query = queryResult(error);
        return {
          auth: {
            getUser: vi.fn().mockResolvedValue({
              data: { user: { id: "user_avenox" } },
              error: null
            })
          },
          from: vi.fn(() => ({
            ...query,
            update() {
              return this;
            },
            is() {
              return this;
            }
          }))
        };
      }

      it.each([
        {
          label: "list",
          expected: "Could not list owner API keys.",
          run: () => listProfileKeys(request("https://app.localhost/api/profile/api-keys"))
        },
        {
          label: "create",
          expected: "Could not create owner API key.",
          run: () =>
            createProfileKey(
              request("https://app.localhost/api/profile/api-keys", {
                body: { label: "CI owner key" }
              })
            )
        },
        {
          label: "revoke",
          expected: "Could not revoke owner API key.",
          run: () =>
            revokeProfileKey(
              request("https://app.localhost/api/profile/api-keys/6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e50", { method: "DELETE" }),
              { params: Promise.resolve({ keyId: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e50" }) }
            )
        }
      ])("does not disclose profile API key $label backend errors", async ({ expected, run }) => {
        const error = { message: raw, code: "42P01" };
        vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
          kind: "supabase",
          url: "https://example.supabase.co",
          client: profileClient(error) as any
        });

        const response = await run();

        expect(response.status).toBe(400);
        const payload = await json(response);
        expect(payload.error).toBe(expected);
        expect(JSON.stringify(payload)).not.toContain("agent_enrollments");
        expect(JSON.stringify(payload)).not.toContain("42P01");
      });

      // owner_api_keys.id is a uuid column: Postgres refuses a non-uuid literal (22P02) instead of
      // answering "no rows", which used to surface as the generic revoke 400.
      it.each(["key_test", "x".repeat(300)])("revoke answers 404 for the non-uuid id %j without reaching the table", async (keyId) => {
        const client = profileClient({ message: 'invalid input syntax for type uuid: "key_test"', code: "22P02" });
        vi.spyOn(dbModule, "getDbClient").mockResolvedValue({ kind: "supabase", url: "https://example.supabase.co", client: client as any });
        vi.spyOn(console, "error").mockImplementation(() => undefined);

        const response = await revokeProfileKey(
          request("https://app.localhost/api/profile/api-keys/probe", { method: "DELETE" }),
          { params: Promise.resolve({ keyId }) }
        );

        expect({ status: response.status, body: await json(response) }).toEqual({ status: 404, body: { error: "Owner API key not found." } });
        expect(client.from).not.toHaveBeenCalled();
      });

      // The non-uuid 404 must sit behind the session check: a caller with no session gets the
      // same 401 any other unauthenticated revoke gets, and owner_api_keys is never touched.
      it("revoke answers an unauthenticated caller's non-uuid id with the 401, not the 404", async () => {
        const client = {
          auth: { getUser: vi.fn().mockResolvedValue({ data: { user: null }, error: { message: "no session" } }) },
          from: vi.fn(() => queryResult(null))
        };
        vi.spyOn(dbModule, "getDbClient").mockResolvedValue({ kind: "supabase", url: "https://example.supabase.co", client: client as any });

        const response = await revokeProfileKey(
          request("https://app.localhost/api/profile/api-keys/not-a-uuid", { method: "DELETE" }),
          { params: Promise.resolve({ keyId: "not-a-uuid" }) }
        );

        expect({ status: response.status, body: await json(response) }).toEqual({ status: 401, body: { error: "Authentication required." } });
        expect(client.auth.getUser).toHaveBeenCalled();
        expect(client.from).not.toHaveBeenCalled();
      });
    });

    // workspace_members.id is a uuid column: Postgres refuses a non-uuid literal (22P02) rather than
    // answering "no rows", so the stub fails any query or RPC that is handed one.
    describe("owner member id that is not a uuid on the Supabase source", () => {
      const typeError = { code: "22P02", message: 'invalid input syntax for type uuid: "member_test"' };

      function hostedAuth() {
        const rpc = vi.fn().mockResolvedValue({ data: null, error: typeError });
        const from = vi.fn(() => queryResult(typeError));
        vi.spyOn(ownerApiAuth, "resolveOwnerApiScope").mockResolvedValue(scope as any);
        vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue(fakeAuth({ rpc, from }) as any);
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        return { rpc, from };
      }

      const call = (method: "GET" | "PATCH" | "DELETE", memberId: string) => {
        const init = {
          method,
          headers: { authorization: "Bearer serai_pat_test" },
          ...(method === "GET" ? {} : { body: method === "PATCH" ? { workspaceId: "ws_demo", role: "viewer" } : { workspaceId: "ws_demo" } })
        };
        const target = `https://app.localhost/api/owner/v1/members/${memberId}${method === "GET" ? "?workspaceId=ws_demo" : ""}`;
        const handler = method === "GET" ? getOwnerMember : method === "PATCH" ? changeOwnerMemberRole : disableOwnerMember;
        return handler(request(target, init), { params: Promise.resolve({ memberId }) });
      };

      it.each(["GET", "PATCH", "DELETE"] as const)("%s answers 404 for a non-uuid id without reaching the query or the RPC", async (method) => {
        const { rpc, from } = hostedAuth();

        const response = await call(method, "member_test");

        expect({ status: response.status, body: await json(response) }).toEqual({
          status: 404,
          body: { error: "Workspace member not found." }
        });
        expect(rpc).not.toHaveBeenCalled();
        expect(from).not.toHaveBeenCalled();
      });

      // The non-uuid 404 must sit behind the owner-key check: a caller without a valid key gets the
      // same 401 any other unauthenticated call gets, never the member-not-found answer.
      it.each(["GET", "PATCH", "DELETE"] as const)(
        "%s answers a non-uuid id from a caller with no owner key with the 401, not the 404",
        async (method) => {
          const resolveScope = vi.spyOn(ownerApiAuth, "resolveOwnerApiScope");
          const target = `https://app.localhost/api/owner/v1/members/not-a-uuid${method === "GET" ? "?workspaceId=ws_demo" : ""}`;
          const init = {
            method,
            ...(method === "GET" ? {} : { body: method === "PATCH" ? { workspaceId: "ws_demo", role: "viewer" } : { workspaceId: "ws_demo" } })
          };
          const handler = method === "GET" ? getOwnerMember : method === "PATCH" ? changeOwnerMemberRole : disableOwnerMember;

          const response = await handler(request(target, init), { params: Promise.resolve({ memberId: "not-a-uuid" }) });

          expect({ status: response.status, body: await json(response) }).toEqual({
            status: 401,
            body: { error: "Authorization must use Bearer serai_pat_...", failure: expectedPublicFailure("ACTOR_REQUIRED", "Authorization must use Bearer serai_pat_...", "Supply a valid owner API Bearer key, then repeat the request.") }
          });
          expect(resolveScope).not.toHaveBeenCalled();
        }
      );

      it.each(["GET", "PATCH", "DELETE"] as const)(
        "%s answers a non-uuid id from a caller whose owner key is invalid with the 401, not the 404",
        async (method) => {
          const resolveScope = vi.spyOn(ownerApiAuth, "resolveOwnerApiScope");
          vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockRejectedValue(new OwnerApiKeyAuthError(401, "Owner API key is invalid."));

          const response = await call(method, "not-a-uuid");

          expect({ status: response.status, body: await json(response) }).toEqual({
            status: 401,
            body: { error: "Owner API key is invalid.", failure: expectedPublicFailure("ACTOR_REQUIRED", "Owner API key is invalid.", "Supply a valid owner API Bearer key, then repeat the request.") }
          });
          expect(resolveScope).not.toHaveBeenCalled();
        }
      );

      it("keeps answering a well-formed uuid with the backend verdict", async () => {
        const { from } = hostedAuth();

        const response = await call("GET", "11111111-1111-4111-8111-111111111111");

        expect(from).toHaveBeenCalled();
        expect(response.status).toBe(400);
      });
    });

    // #448 on the Supabase source. The demo-backed cases above pin the refusal and the member's
    // unchanged role; these pin what only the hosted branch can show: a refused role reaches
    // neither the scope lookup, the role RPC nor the receipt, and a granted one is forwarded to
    // the RPC as the exact string the caller sent.
    describe("owner member role change on the Supabase source", () => {
      const roleError = "role must be one of admin, editor, operator, or viewer.";

      function patchRole(body: unknown): Promise<Response> {
        return changeOwnerMemberRole(
          request("https://app.localhost/api/owner/v1/members/6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f", {
            method: "PATCH",
            headers: { authorization: "Bearer serai_pat_test" },
            body
          }),
          { params: Promise.resolve({ memberId: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f" }) }
        );
      }

      it.each([
        ["an empty object", {}],
        ["a scope-only body", { workspaceId: "ws_demo" }],
        ["a null role", { workspaceId: "ws_demo", role: null }],
        ["a non-string role", { workspaceId: "ws_demo", role: 3 }],
        ["a capitalised role", { workspaceId: "ws_demo", role: "Admin" }],
        ["a padded role", { workspaceId: "ws_demo", role: " admin " }],
        ["a misspelled role", { workspaceId: "ws_demo", role: "editors" }],
        ["the owner role", { workspaceId: "ws_demo", role: "owner" }]
      ])("refuses %s before the scope lookup, the RPC and the receipt", async (_label, body) => {
        const rpc = vi.fn();
        const resolveScope = vi.spyOn(ownerApiAuth, "resolveOwnerApiScope");
        const recordReceipt = vi.spyOn(ownerApiAuth, "recordOwnerApiKeyReceipt");
        vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue(
          fakeAuth({ rpc, from: vi.fn(() => queryResult(null)) }) as any
        );

        const response = await patchRole(body);

        expect({ status: response.status, body: await json(response) }).toEqual({ status: 400, body: { error: roleError } });
        expect(resolveScope).not.toHaveBeenCalled();
        expect(rpc).not.toHaveBeenCalled();
        expect(recordReceipt).not.toHaveBeenCalled();
      });

      it.each(["admin", "editor", "operator", "viewer"] as const)("forwards the grantable role %s to the role RPC unchanged", async (role) => {
        const member = { id: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f", workspace_id: "ws_demo", user_id: "user_test", role };
        const rpc = vi.fn().mockResolvedValue({ data: [{ member, receipt: { id: "domain_receipt_test" } }], error: null });
        const recordReceipt = vi.spyOn(ownerApiAuth, "recordOwnerApiKeyReceipt");
        vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue(
          fakeAuth({ rpc, from: vi.fn(() => queryResult(null)) }) as any
        );

        const response = await patchRole({ workspaceId: "ws_demo", role });

        expect(response.status).toBe(200);
        expect(rpc.mock.calls).toEqual([[
          "change_workspace_member_role_with_receipt",
          { target_workspace_id: "ws_demo", target_project_id: null, target_member_id: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f", target_role: role }
        ]]);
        expect(recordReceipt).toHaveBeenCalledTimes(1);
        expect(recordReceipt.mock.calls[0]?.[2]).toMatchObject({
          toolName: "owner_api_change_member_role",
          request: { workspaceId: "ws_demo", memberId: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f", role }
        });
        expect((await json(response)).data).toMatchObject({ source: "supabase", member });
      });
    });

    describe("owner member invite that duplicates an existing member", () => {
      it("answers 409 with the static message POST /api/members uses, not the generic 400", async () => {
        const duplicate = 'duplicate key value violates unique constraint "workspace_members_workspace_id_user_id_key"';
        const rpc = vi.fn().mockResolvedValue({ data: null, error: { message: duplicate, code: "23505" } });
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.spyOn(ownerApiAuth, "resolveOwnerApiScope").mockResolvedValue(scope as any);
        vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue(fakeAuth({ rpc }) as any);

        const response = await inviteOwnerMember(
          request("https://app.localhost/api/owner/v1/members", {
            headers: { authorization: "Bearer serai_pat_test" },
            body: { workspaceId: "ws_demo", userId: "user_test", role: "viewer" }
          })
        );

        expect({ status: response.status, body: await response.text() }).toEqual({
          status: 409,
          body: JSON.stringify({ error: "Workspace member already exists." })
        });
        expect(consoleError).toHaveBeenCalledWith("owner member invite failed", { name: "object", message: duplicate, code: "23505" });
      });
    });
  });
});

describe("owner API routes answer an unexpected failure with fixed text", () => {
  // Assembled at runtime: a credential-shaped literal must not sit in a tracked file.
  const fakeSecret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
  const hostile = `connect to db.internal refused for relation "public.owner_api_keys"; upstream echoed ${fakeSecret}`;
  const url = "https://app.localhost/api/owner/v1/probe";
  const headers = { authorization: "Bearer serai_pat_test" };
  const routes: Array<[string, () => Promise<Response>]> = [
    ["GET workspaces", () => listOwnerWorkspaces(request(url, { headers }))],
    ["POST workspaces", () => createOwnerWorkspace(request(url, { headers, body: { name: "Probe" } }))],
    ["PATCH workspace", () => renameOwnerWorkspace(request(url, { method: "PATCH", headers, body: { name: "Probe" } }), { params: Promise.resolve({ workspaceId: "ws_demo" }) })],
    ["GET projects", () => listOwnerProjects(request(url, { headers }))],
    ["POST projects", () => createOwnerProject(request(url, { headers, body: { workspaceId: "ws_demo", name: "Probe" } }))],
    ["PATCH project", () => renameOwnerProject(request(url, { method: "PATCH", headers, body: { name: "Probe" } }), { params: Promise.resolve({ projectId: "proj_serai" }) })],
    ["GET members", () => listOwnerMembers(request(url, { headers }))],
    ["POST members", () => inviteOwnerMember(request(url, { headers, body: { inviteEmail: "probe@example.invalid" } }))],
    ["GET member", () => getOwnerMember(request(url, { headers }), { params: Promise.resolve({ memberId: "member_ayse" }) })],
    ["PATCH member", () => changeOwnerMemberRole(request(url, { method: "PATCH", headers, body: { role: "viewer" } }), { params: Promise.resolve({ memberId: "member_ayse" }) })],
    ["DELETE member", () => disableOwnerMember(request(url, { method: "DELETE", headers }), { params: Promise.resolve({ memberId: "member_ayse" }) })],
    ["GET agents", () => listOwnerAgents(request(url, { headers }))],
    ["DELETE agent", () => revokeOwnerAgent(request(url, { method: "DELETE", headers }), { params: Promise.resolve({ enrollmentId: "enr_probe" }) })],
    ["POST agents/enroll", () => enrollOwnerAgent(request(url, { headers, body: { actorId: "agent_hermes" } }))],
    ["POST agents/claim", () => claimOwnerAgent(request(url, { headers, body: { claimCode: "probe" } }))],
    ["POST agents/bind", () => bindOwnerAgent(request(url, { headers, body: { actorId: "agent_hermes", seatProfileId: "seat_ayse" } }))]
  ];
  const installTemplate = () => installOwnerTemplate(request(url, { headers, body: { slug: "probe" } }));

  afterEach(() => vi.restoreAllMocks());

  it.each(routes)("%s gives a thrown TypeError's text to nobody", async (_label, call) => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockRejectedValue(new TypeError(`Cannot read properties of undefined (reading 'trim'); ${hostile}`));

    const response = await call();

    expect(response.status).toBe(400);
    expect(await response.text()).toBe(JSON.stringify({ error: "Owner API request failed.", failure: expectedPublicFailure("INTERNAL_ERROR", "Owner API request failed.") }));
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError.mock.calls[0]![0]).toBe("[owner-api-key-auth] unexpected owner API error");
    expect(inspect(consoleError.mock.calls, { depth: 10, maxStringLength: Infinity })).not.toContain("FAKE_TEST_TOKEN");
  });

  // The template install route words its own unexpected failure; it was already fixed text.
  it("POST templates/install gives a thrown TypeError's text to nobody", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockRejectedValue(new TypeError(`Cannot read properties of undefined (reading 'trim'); ${hostile}`));

    const response = await installTemplate();

    expect(response.status).toBe(500);
    expect(await response.text()).toBe('{"error":"Could not install template."}');
    expect(inspect(consoleError.mock.calls, { depth: 10, maxStringLength: Infinity })).not.toContain("FAKE_TEST_TOKEN");
  });

  it.each([...routes, ["POST templates/install", installTemplate] as [string, () => Promise<Response>]])("%s still answers a typed refusal with its own status and message", async (_label, call) => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockRejectedValue(new OwnerApiKeyAuthError(401, "Invalid owner API key."));

    const response = await call();

    expect({ status: response.status, body: await json(response) }).toEqual({ status: 401, body: { error: "Invalid owner API key.", failure: expectedPublicFailure("ACTOR_REQUIRED", "Invalid owner API key.", "Supply a valid owner API Bearer key, then repeat the request.") } });
    expect(consoleError).not.toHaveBeenCalled();
  });

  describe("profile key routes keep their own refusals", () => {
    const original: Record<string, string | undefined> = {};
    beforeEach(() => {
      for (const key of ENV_KEYS) {
        original[key] = process.env[key];
        delete process.env[key];
      }
      resetDbClientForTesting();
      resetOwnerApiKeyDemoStoreForTesting();
    });
    afterEach(() => {
      for (const key of ENV_KEYS) {
        if (original[key] === undefined) delete process.env[key];
        else process.env[key] = original[key];
      }
      resetDbClientForTesting();
      resetOwnerApiKeyDemoStoreForTesting();
    });

    // The same rule the owner bind route holds: an expiry is a strict, zoned, calendar-possible
    // ISO-8601 instant or it is absent. The route used to read "" as "no expiry" and validate with
    // Date.parse, so a phrase, a zone-less value read in host local time, or an impossible date that
    // Date.parse relocates each minted a key.
    const expiryRefusal = "expiresAt must be an ISO-8601 timestamp with a zone.";

    it.each([
      ["a phrase", "not-a-date"],
      ["a number", 4070908800000],
      ["a boolean", true],
      ["an array", ["2099-01-01T00:00:00Z"]],
      ["an object", { at: "2099-01-01T00:00:00Z" }],
      ["an empty string", ""],
      ["whitespace", "   "],
      ["a month-year phrase", "Dec 2099"],
      ["a month-day-year phrase", "February 30, 2099"],
      ["a date with no time", "2099-01-01"],
      ["a zone-less date-time", "2099-01-01T00:00:00"],
      ["a zoned instant with surrounding space", " 2099-01-01T00:00:00Z "],
      ["an impossible calendar day", "2026-02-30T00:00:00Z"],
      ["an impossible hour", "2099-01-01T25:00:00Z"],
      ["an RFC 2822 date", "Thu, 01 Jan 2099 00:00:00 GMT"],
      ["epoch milliseconds as digits", "4070908800000"]
    ])("refuses %s as a key expiry with its fixed 400 and mints nothing", async (_label, expiresAt) => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      const getDbClient = vi.spyOn(dbModule, "getDbClient");

      const response = await createProfileKey(request("https://app.localhost/api/profile/api-keys", { body: { label: "expiry probe", expiresAt } }));

      expect({ status: response.status, body: await json(response) }).toEqual({ status: 400, body: { error: expiryRefusal, failure: expectedPublicFailure("INVALID_TOOL_INPUT", expiryRefusal) } });
      expect(consoleError).not.toHaveBeenCalled();
      // Refused before any backend is chosen, so the hosted insert is as unreachable as the demo one.
      expect(getDbClient).not.toHaveBeenCalled();
      const listed = await json(await listProfileKeys(request("http://localhost/api/profile/api-keys")));
      expect(listed.data.keys).toEqual([]);
    });

    it.each([
      ["a Z instant", "2099-01-01T00:00:00Z", "2099-01-01T00:00:00.000Z"],
      ["a Z instant with milliseconds", "2099-06-15T12:30:45.123Z", "2099-06-15T12:30:45.123Z"],
      ["an offset instant", "2099-01-01T03:00:00+03:00", "2099-01-01T00:00:00.000Z"]
    ])("mints a key for %s with the normalised expiry", async (_label, expiresAt, stored) => {
      const response = await createProfileKey(request("https://app.localhost/api/profile/api-keys", { body: { label: "expiry probe", expiresAt } }));
      const payload = await json(response);

      expect(response.status).toBe(201);
      expect(payload.data.key.expiresAt).toBe(stored);
      const listed = await json(await listProfileKeys(request("http://localhost/api/profile/api-keys")));
      expect(listed.data.keys).toHaveLength(1);
      expect(listed.data.keys[0]).toMatchObject({ id: payload.data.key.id, expiresAt: stored });
    });

    it.each([
      ["null", null, true],
      ["an absent field", undefined, false]
    ])("mints a key for %s without an expiry", async (_label, expiresAt, include) => {
      const response = await createProfileKey(
        request("https://app.localhost/api/profile/api-keys", { body: include ? { label: "expiry probe", expiresAt } : { label: "expiry probe" } })
      );
      const payload = await json(response);

      expect(response.status).toBe(201);
      expect(payload.data.key.expiresAt).toBeUndefined();
      const listed = await json(await listProfileKeys(request("http://localhost/api/profile/api-keys")));
      expect(listed.data.keys).toHaveLength(1);
      expect(listed.data.keys[0].expiresAt).toBeUndefined();
    });

    it("sends the hosted insert the normalised expiry, and null when there is none", async () => {
      const inserted: Array<Record<string, unknown>> = [];
      const client = {
        auth: { getUser: async () => ({ data: { user: { id: "user_avenox", email: "owner@example.invalid" } }, error: null }) },
        from: () => ({
          insert: (row: Record<string, unknown>) => {
            inserted.push(row);
            return {
              select: () => ({
                single: async () => ({
                  data: { id: "key_1", owner_id: row.owner_id, label: row.label, key_hash: row.key_hash, key_preview: row.key_preview, created_at: "2026-06-20T00:00:00.000Z", last_used_at: null, expires_at: row.expires_at, revoked_at: null },
                  error: null
                })
              })
            };
          }
        })
      };
      vi.spyOn(dbModule, "getDbClient").mockResolvedValue({ kind: "supabase", url: "https://example.supabase.co", client: client as any });
      vi.spyOn(ownerApiAuth, "assertOwnerKeyIssuanceOpen").mockResolvedValue(undefined);
      const post = (body: Record<string, unknown>) => createProfileKey(request("https://app.localhost/api/profile/api-keys", { body }));

      const zoned = await post({ label: "hosted", expiresAt: "2099-01-01T03:00:00+03:00" });
      const none = await post({ label: "hosted", expiresAt: null });
      const refused = await post({ label: "hosted", expiresAt: "2099-01-01T00:00:00" });

      expect([zoned.status, none.status, refused.status]).toEqual([201, 201, 400]);
      expect(inserted.map((row) => row.expires_at)).toEqual(["2099-01-01T00:00:00.000Z", null]);
      expect((await json(zoned)).data.key.expiresAt).toBe("2099-01-01T00:00:00.000Z");
    });

    it.each(["key_that_does_not_exist", "../owner_api_keys", "<script>alert(1)</script>", "constructor"])(
      "answers a revoke of the unknown key %j with a fixed 404 that does not repeat the id",
      async (keyId) => {
        const kept = await createKey("revoke probe");

        const response = await revokeProfileKey(
          request("https://app.localhost/api/profile/api-keys/probe", { method: "DELETE" }),
          { params: Promise.resolve({ keyId }) }
        );

        expect(response.status).toBe(404);
        expect(await response.text()).toBe(JSON.stringify({ error: "Owner API key not found.", failure: expectedPublicFailure("RESOURCE_NOT_IN_SCOPE", "Owner API key not found.") }));
        // The owner's real key is untouched.
        const stillWorks = await listOwnerWorkspaces(request("https://app.localhost/api/owner/v1/workspaces", { headers: bearer(kept.rawKey) }));
        expect(stillWorks.status).toBe(200);
      }
    );
  });

  it("answers a failure thrown after authentication the same way, on a route that had already validated its body", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const from = vi.fn(() => { throw new Error(hostile); });
    vi.spyOn(ownerApiAuth, "resolveOwnerApiScope").mockResolvedValue({ source: "supabase", workspaceId: "ws_demo", ownerId: "user_avenox" } as any);
    vi.spyOn(ownerApiAuth, "requireOwnerApiKey").mockResolvedValue({
      source: "supabase",
      ownerId: "user_avenox",
      key: { id: "owner_key_test", ownerId: "user_avenox", label: "Test", keyHash: "hash", keyPreview: "serai_pat_test", createdAt: "2026-06-20T00:00:00.000Z" },
      client: { from, rpc: vi.fn() },
      serviceClient: { from, rpc: vi.fn() }
    } as any);

    const response = await bindOwnerAgent(request(url, { headers, body: { workspaceId: "ws_demo", actorId: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e52", seatProfileId: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e53" } }));

    expect(from).toHaveBeenCalled();
    expect(response.status).toBe(400);
    const text = await response.text();
    expect(text).toBe(JSON.stringify({ error: "Owner API request failed.", failure: expectedPublicFailure("INTERNAL_ERROR", "Owner API request failed.") }));
    expect(text).not.toContain("owner_api_keys");
    expect(consoleError).toHaveBeenCalledTimes(1);
  });
});

describe("owner API key source contracts", () => {
  let authSrc = "";
  let migrationSrc = "";
  let ownerMembersRouteSrc = "";
  beforeAll(async () => {
    authSrc = await readApp("lib/owner-api-key-auth.ts");
    migrationSrc = await readFile(resolve(appRoot, "../..", "supabase/migrations/20260608000100_owner_api_keys.sql"), "utf8");
    ownerMembersRouteSrc = await readApp("app/api/owner/v1/members/route.ts");
  });

  it("bridges live bearer keys into Supabase auth.uid via hub-token JWTs", () => {
    expect(authSrc).toContain("createHubToken");
    expect(authSrc).toContain('from("owner_api_keys")');
    expect(authSrc).toContain("hashOwnerApiKey(rawKey)");
  });

  it("stores only key hashes and receipt metadata in the Supabase migration", () => {
    expect(migrationSrc).toContain("key_hash text not null unique");
    expect(migrationSrc).toContain("'source', 'owner-api-key'");
    expect(migrationSrc).toContain("'ownerApiKeyId', target_key_id");
    expect(migrationSrc).not.toContain("raw_key");
  });

  it("bounds owner REST list routes before returning or querying member rows", () => {
    expect(ownerMembersRouteSrc).toContain("boundedIntegerParam");
    expect(ownerMembersRouteSrc).toContain(".slice(0, listLimit)");
    expect(ownerMembersRouteSrc).toContain(".limit(listLimit)");
  });

  it("validates actor and seat-profile rows before the supabase bind insert and derives owner_id from the profile", async () => {
    const bindRouteSrc = await readApp("app/api/owner/v1/agents/bind/route.ts");
    expect(bindRouteSrc).toContain('from("agent_identities")');
    expect(bindRouteSrc).toContain('from("seat_profiles")');
    expect(bindRouteSrc).toContain("owner_id: profileRow.owner_id");
    expect(bindRouteSrc).not.toContain("owner_id: auth.ownerId");
  });

  it("revokes a pending enrollment via the enrolling owner instead of the claimed-workspace RPC", async () => {
    const revokeRouteSrc = await readApp("app/api/owner/v1/agents/[enrollmentId]/route.ts");
    // The revoke_agent_enrollment RPC hard-rejects unclaimed enrollments, so the route must
    // branch: claimed → RPC; pending → enrolledBy check + the canonical pending-revoke RPC,
    // which clears claim-code material, tears down the provisional pen, and returns the row
    // (the claimed-only RLS readback cannot see a pending enrollment).
    expect(revokeRouteSrc).toContain("enrolledBy !== auth.ownerId");
    expect(revokeRouteSrc).toContain('rpc("revoke_pending_agent_enrollment"');
    expect(revokeRouteSrc).toContain('rpc("revoke_agent_enrollment"');
    // The pending branch must not fall through to the RLS readback or hand-roll the update.
    expect(revokeRouteSrc).not.toContain('.update({ status: "revoked"');
  });

  it("binds a claimed enrollment's revoke receipt to its claimed workspace (T1-19)", async () => {
    const revokeRouteSrc = await readApp("app/api/owner/v1/agents/[enrollmentId]/route.ts");
    // For claimed enrollments the RPC revokes by claimed_workspace_id; the receipt scope
    // must be FORCED to that workspace, and a mismatched caller workspaceId must 409 —
    // otherwise the mutation hits workspace A while the audit receipt lands under B.
    expect(revokeRouteSrc).toContain("workspaceId = enrollmentRow.claimed_workspace_id");
    expect(revokeRouteSrc).toContain("workspaceId !== enrollmentRow.claimed_workspace_id");
    expect(revokeRouteSrc).toContain("status: 409");
    // The old caller-wins fallback shape must not return.
    expect(revokeRouteSrc).not.toContain("workspaceId ?? enrollmentRow.claimed_workspace_id");
    expect(revokeRouteSrc).not.toContain("workspaceId ?? enrollment.claimedWorkspaceId");
  });
});
