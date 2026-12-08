import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentConfigPath, applyScopedLocalStore } from "../src/agent-config.js";
import { handleJoinCommand, type JoinEnrollment } from "../src/handlers/join.js";

// T30-P2 (#235 follow-up): `hub join` binds a repository to the invitation's workspace but never
// recorded the local store the joining process runs on, so a joined local repo's hooks (started by
// a harness with no inherited env) found no backend. Join now records it with the same call
// connect uses, under the same rules: the record lives on the surface's own identity file, names
// the workspace the invitation bound, is written only for sqlite/jsonl, and a hosted join drops
// any earlier record.

const workspaceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const CODE = "JOIN-FAKE-STORE-9XYZ";
const JOINED_WORKSPACE = "ws_joined_local";
const JOINED_PROJECT = "proj_joined_local";
const AGENT_ID = "agent_join_store";
const ENROLLMENT_ID = "enrollment_join_store";

describe("hub join records the scoped local store", () => {
  let root: string;
  let home: string;
  let repo: string;
  let storePath: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "serai-join-local-store-"));
    home = join(root, "home");
    repo = join(root, "repo");
    storePath = join(root, "store", "hub.sqlite");
    mkdirSync(join(home, ".serai"), { recursive: true });
    mkdirSync(join(repo, ".git"), { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function writeIdentity(surface: string, extra: Record<string, unknown> = {}): void {
    writeFileSync(agentConfigPath(home, surface), `${JSON.stringify({
      token: ["sat", "FAKE_TEST_TOKEN_join_store_xxxxxxxx"].join("_"),
      agentId: AGENT_ID,
      enrollmentId: ENROLLMENT_ID,
      surface,
      hubUrl: "https://app.serai.run",
      createdAt: "2026-10-04T00:00:00.000Z",
      ...extra
    })}\n`);
  }

  function readIdentity(surface: string): Record<string, unknown> {
    return JSON.parse(readFileSync(agentConfigPath(home, surface), "utf8")) as Record<string, unknown>;
  }

  function enrollment(extra: Partial<JoinEnrollment> = {}): JoinEnrollment {
    return {
      status: "enrolled",
      agentId: AGENT_ID,
      enrollmentId: ENROLLMENT_ID,
      surface: "codex",
      hubUrl: "https://app.serai.run",
      // The enrollment's own (pending) workspace is deliberately NOT the invitation's.
      workspaceId: "ws_pending_enrollment",
      claimCode: "SERAI-AB23-CD45-EF67",
      claimed: false,
      enrollmentStatus: "pending",
      ...extra
    };
  }

  async function runJoin(input: {
    enrollment: JoinEnrollment;
    invitedSurface?: string;
    emailBound?: boolean;
  }): Promise<Awaited<ReturnType<typeof handleJoinCommand>>> {
    return await handleJoinCommand({
      codeOrUrl: CODE,
      homeDir: home,
      projectRoot: repo,
      repoRoot: workspaceRoot,
      requestedSurface: "codex",
      allowTransientPaths: true,
      ensureEnrollment: async () => input.enrollment,
      probeInvitation: async () => ({
        kind: "probe",
        probe: { inviteEmailPresent: input.emailBound === true, workspaceName: "Joined Workspace" }
      }),
      consumeInvitation: async () => ({
        invitation: {
          id: "invite_join_store",
          workspaceId: JOINED_WORKSPACE,
          projectId: JOINED_PROJECT,
          seatRole: "operator",
          surface: input.invitedSurface ?? "codex",
          status: "claimed",
          expiresAt: "2030-01-01T00:00:00.000Z",
          createdByActorId: "agent_inviter",
          claimedByActorId: AGENT_ID,
          claimedAt: "2026-10-04T00:00:00.000Z"
        },
        workspaceId: JOINED_WORKSPACE,
        projectId: JOINED_PROJECT,
        actorId: AGENT_ID,
        ownedBy: "inviter"
      }),
      hasSessionStartReceipt: async () => false
    });
  }

  it("records the sqlite store for the joined workspace, and a bare-env hook then selects it", async () => {
    writeIdentity("codex");
    const result = await runJoin({ enrollment: enrollment({ backend: "sqlite", storePath }) });
    expect(result).toMatchObject({ browserRequired: false, binding: { config: { workspace: JOINED_WORKSPACE, project: JOINED_PROJECT } } });
    expect(readIdentity("codex").localStore).toEqual({ mode: "sqlite", path: storePath, workspaceId: JOINED_WORKSPACE });
    expect(statSync(agentConfigPath(home, "codex")).mode & 0o777).toBe(0o600);

    const hook: NodeJS.ProcessEnv = {};
    expect(applyScopedLocalStore(hook, home, "codex", JOINED_WORKSPACE)).toBe(true);
    expect(hook).toEqual({ SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: storePath });
  });

  it("the recorded store is a match key only: another workspace, the enrollment's own workspace and a backend in the env select nothing", async () => {
    writeIdentity("codex");
    await runJoin({ enrollment: enrollment({ backend: "sqlite", storePath }) });
    for (const bindingWorkspace of ["ws_other", "ws_pending_enrollment", undefined]) {
      const env: NodeJS.ProcessEnv = {};
      expect(applyScopedLocalStore(env, home, "codex", bindingWorkspace)).toBe(false);
      expect(env).toEqual({});
    }
    for (const configured of [
      { SERAI_STORE_MODE: "sqlite" },
      { SERAI_STORE_PATH: "/tmp/exported.jsonl" },
      { SUPABASE_URL: "https://x.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "k" },
      { SERAI_RUNTIME_MODE: "demo" }
    ]) {
      const env: NodeJS.ProcessEnv = { ...configured };
      expect(applyScopedLocalStore(env, home, "codex", JOINED_WORKSPACE)).toBe(false);
      expect(env).toEqual(configured);
    }
  });

  it("records a jsonl journal as the absolute, normalized path, like connect does", async () => {
    writeIdentity("codex");
    await runJoin({ enrollment: enrollment({ backend: "jsonl", storePath: "relative/dir/../store.jsonl" }) });
    expect(readIdentity("codex").localStore).toEqual({
      mode: "jsonl",
      path: resolve("relative/store.jsonl"),
      workspaceId: JOINED_WORKSPACE
    });
    const hook: NodeJS.ProcessEnv = {};
    expect(applyScopedLocalStore(hook, home, "codex", JOINED_WORKSPACE)).toBe(true);
    expect(hook).toEqual({ SERAI_STORE_PATH: resolve("relative/store.jsonl") });
  });

  it("records on the invited surface and on the surface that enrolled, both for the joined workspace", async () => {
    writeIdentity("codex");
    await runJoin({ enrollment: enrollment({ backend: "sqlite", storePath }), invitedSurface: "claude-code" });
    for (const surface of ["codex", "claude-code"]) {
      expect(readIdentity(surface)).toMatchObject({
        surface,
        agentId: AGENT_ID,
        localStore: { mode: "sqlite", path: storePath, workspaceId: JOINED_WORKSPACE }
      });
    }
  });

  it.each([
    ["a hosted backend", { backend: "supabase" }],
    ["a hosted backend that also exported a store path", { backend: "supabase", storePath: "/tmp/stale.sqlite" }],
    ["a mirror backend", { backend: "mirror", storePath: "/tmp/mirror.jsonl" }],
    ["an in-memory backend", { backend: "memory" }],
    ["a local backend with no store path", { backend: "sqlite" }],
    ["a local backend with a blank store path", { backend: "jsonl", storePath: "" }],
    ["a local backend with a NUL in its store path", { backend: "sqlite", storePath: "/tmp/store.sqlite\0.jsonl" }],
    ["an enrollment that does not say which backend it used", {}]
  ])("drops an earlier record on every joined surface for %s", async (_label, backend) => {
    const earlier = { mode: "sqlite", path: "/tmp/earlier-local.sqlite", workspaceId: "ws_earlier_local" };
    writeIdentity("codex", { localStore: earlier });
    writeIdentity("claude-code", { localStore: earlier });
    await runJoin({ enrollment: enrollment(backend), invitedSurface: "claude-code" });
    for (const surface of ["codex", "claude-code"]) {
      expect("localStore" in readIdentity(surface)).toBe(false);
      for (const bindingWorkspace of [JOINED_WORKSPACE, "ws_earlier_local"]) {
        const env: NodeJS.ProcessEnv = {};
        expect(applyScopedLocalStore(env, home, surface, bindingWorkspace)).toBe(false);
        expect(env).toEqual({});
      }
    }
  });

  it("replaces a record for another workspace rather than keeping both", async () => {
    writeIdentity("codex", { localStore: { mode: "jsonl", path: "/tmp/earlier.jsonl", workspaceId: "ws_earlier_local" } });
    await runJoin({ enrollment: enrollment({ backend: "sqlite", storePath }) });
    expect(readIdentity("codex").localStore).toEqual({ mode: "sqlite", path: storePath, workspaceId: JOINED_WORKSPACE });
    const env: NodeJS.ProcessEnv = {};
    expect(applyScopedLocalStore(env, home, "codex", "ws_earlier_local")).toBe(false);
    expect(env).toEqual({});
  });

  it("writes no record when the join refuses to rebind a repository bound elsewhere", async () => {
    const earlier = { mode: "jsonl", path: "/tmp/earlier.jsonl", workspaceId: "ws_earlier_local" };
    writeIdentity("codex", { localStore: earlier });
    mkdirSync(join(repo, ".serai"), { recursive: true });
    writeFileSync(join(repo, ".serai", "config.json"), `${JSON.stringify({ schemaVersion: 1, workspace: "ws_already", project: "proj_already" })}\n`);
    await expect(runJoin({ enrollment: enrollment({ backend: "sqlite", storePath }) }))
      .rejects.toThrow(/already bound to ws_already\/proj_already; refusing to replace it during join\.$/);
    expect(readIdentity("codex").localStore).toEqual(earlier);
    const env: NodeJS.ProcessEnv = {};
    expect(applyScopedLocalStore(env, home, "codex", JOINED_WORKSPACE)).toBe(false);
  });

  it("does not copy the enrolling surface's record before a failed invited-surface join", async () => {
    const earlier = { mode: "jsonl", path: "/tmp/earlier.jsonl", workspaceId: "ws_earlier_local" };
    writeIdentity("codex", { localStore: earlier });
    mkdirSync(join(repo, ".serai"), { recursive: true });
    writeFileSync(join(repo, ".serai", "config.json"), `${JSON.stringify({ schemaVersion: 1, workspace: "ws_already", project: "proj_already" })}\n`);

    await expect(runJoin({
      enrollment: enrollment({ backend: "sqlite", storePath }),
      invitedSurface: "claude-code"
    })).rejects.toThrow(/already bound to ws_already\/proj_already; refusing to replace it during join\.$/);

    expect(readIdentity("codex").localStore).toEqual(earlier);
    expect(readIdentity("claude-code")).toMatchObject({ surface: "claude-code", agentId: AGENT_ID });
    expect("localStore" in readIdentity("claude-code")).toBe(false);
  });

  it("leaves the invited surface's own record in place when the join fails after the token copy", async () => {
    const enrolling = { mode: "jsonl", path: "/tmp/enrolling.jsonl", workspaceId: "ws_enrolling_local" };
    const invited = { mode: "sqlite", path: "/tmp/invited.sqlite", workspaceId: "ws_invited_local" };
    writeIdentity("codex", { localStore: enrolling });
    writeIdentity("claude-code", { localStore: invited });
    mkdirSync(join(repo, ".serai"), { recursive: true });
    writeFileSync(join(repo, ".serai", "config.json"), `${JSON.stringify({ schemaVersion: 1, workspace: "ws_already", project: "proj_already" })}\n`);

    await expect(runJoin({
      enrollment: enrollment({ backend: "sqlite", storePath }),
      invitedSurface: "claude-code"
    })).rejects.toThrow(/already bound to ws_already\/proj_already; refusing to replace it during join\.$/);

    expect(readIdentity("codex").localStore).toEqual(enrolling);
    expect(readIdentity("claude-code").localStore).toEqual(invited);
  });

  it("writes no record while an email-bound join is still waiting on the browser", async () => {
    writeIdentity("codex");
    const result = await runJoin({ enrollment: enrollment({ backend: "sqlite", storePath }), emailBound: true });
    expect(result).toMatchObject({ browserRequired: true });
    expect("localStore" in readIdentity("codex")).toBe(false);
  });

  it("never creates an identity file for a surface that has none", async () => {
    // No identity on disk: the token comes from the process env, as in a headless join.
    const previous = process.env.SERAI_AGENT_TOKEN;
    process.env.SERAI_AGENT_TOKEN = ["sat", "FAKE_TEST_TOKEN_join_env_xxxxxxxxxx"].join("_");
    try {
      await runJoin({ enrollment: enrollment({ backend: "sqlite", storePath }) });
    } finally {
      if (previous === undefined) delete process.env.SERAI_AGENT_TOKEN;
      else process.env.SERAI_AGENT_TOKEN = previous;
    }
    expect(() => readFileSync(agentConfigPath(home, "codex"), "utf8")).toThrow(/ENOENT/);
  });

  it("stays recorded when the same join is resumed", async () => {
    writeIdentity("codex");
    await runJoin({ enrollment: enrollment({ backend: "sqlite", storePath }) });
    const resumed = await runJoin({ enrollment: enrollment({ backend: "sqlite", storePath, status: "reused", claimed: true, enrollmentStatus: "claimed", claimCode: undefined }) });
    expect(resumed).toMatchObject({ resumed: true, browserRequired: false });
    expect(readIdentity("codex").localStore).toEqual({ mode: "sqlite", path: storePath, workspaceId: JOINED_WORKSPACE });
  });
});
