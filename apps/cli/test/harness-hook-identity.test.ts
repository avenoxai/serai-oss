import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, InMemoryHubStore, type ResolvedAgentEnrollment } from "@serai/core";
import type { AgentConfig } from "../src/agent-config.js";
import {
  fleetHookScope,
  fleetNativeSessionMetadata,
  resolveHarnessHook,
  resolveAuthenticatedScope,
  type HookStore
} from "../src/harness-hook-core.js";

const TOKEN = "sat_FAKE_HOOK_IDENTITY_TOKEN_xxxxxxxxxxxxx";
const TRANSIENT_TRUTH = /transient store error.*token IS present.*retry shortly; do not rotate credentials/i;

function writeBoundProject(projectRoot: string): void {
  // Bindings are git-root-bounded: a .serai/config.json outside a git repo is not authoritative.
  mkdirSync(join(projectRoot, ".git"), { recursive: true });
  mkdirSync(join(projectRoot, ".serai"), { recursive: true });
  writeFileSync(
    join(projectRoot, ".serai", "config.json"),
    `${JSON.stringify({ workspace: "ws_demo", project: "proj_serai", schemaVersion: 1 })}\n`,
    "utf8"
  );
}

function writeSurfaceToken(homeDir: string): void {
  const record: AgentConfig = {
    token: TOKEN,
    agentId: "agent_codex",
    enrollmentId: "enroll_hook_identity",
    surface: "codex",
    hubUrl: "https://app.serai.run",
    createdAt: "2026-07-11T00:00:00.000Z"
  };
  mkdirSync(join(homeDir, ".serai"), { recursive: true });
  writeFileSync(join(homeDir, ".serai", "agent.codex.json"), `${JSON.stringify(record)}\n`, "utf8");
}

describe("harness hook agent-token identity truth", () => {
  let root: string;
  let homeDir: string;
  let projectRoot: string;
  let savedArgv: string[];
  let savedEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "serai-hook-identity-"));
    homeDir = join(root, "home");
    projectRoot = join(root, "repo");
    mkdirSync(homeDir, { recursive: true });
    writeBoundProject(projectRoot);
    savedArgv = process.argv;
    savedEnv = { ...process.env };
    process.argv = ["node", "hub", "hook-pretool", "--surface", "codex"];
    delete process.env.SERAI_HUB_TOKEN;
    delete process.env.SERAI_HUB_TOKEN_SECRET;
    delete process.env.SUPABASE_JWT_SECRET;
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.SERAI_REQUIRE_HUB_TOKEN;
    process.env.SERAI_AUTH_MODE = "local";
  });

  afterEach(() => {
    process.argv = savedArgv;
    process.env = savedEnv;
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function storeWithResolve(
    resolve: HookStore["resolveAgentEnrollment"]
  ): HookStore {
    const store = new InMemoryHubStore(createDemoDataset()) as HookStore;
    store.resolveAgentEnrollment = vi.fn(resolve);
    return store;
  }

  function flags(): Record<string, unknown> {
    return {
      surface: "codex",
      workspace: "ws_demo",
      project: "proj_serai",
      projectRoot,
      homeDir
    };
  }

  it("degrades a hook with a truthful warning after two transient resolve failures", async () => {
    writeSurfaceToken(homeDir);
    const store = storeWithResolve(async () => {
      throw new Error("store_hydration_failed: fetch failed with ECONNRESET");
    });

    const scope = await resolveAuthenticatedScope(store, "hook-pretool", flags());

    expect(scope.warning).toMatch(TRANSIENT_TRUTH);
    expect(scope.warning).toMatch(/proceeding with identity unverified/i);
    expect(store.resolveAgentEnrollment).toHaveBeenCalledTimes(2);
  });

  it("throws the truthful transient error when authentication is required", async () => {
    writeSurfaceToken(homeDir);
    delete process.env.SERAI_AUTH_MODE;
    process.env.SERAI_REQUIRE_HUB_TOKEN = "1";
    const store = storeWithResolve(async () => {
      throw new Error("TimeoutError: enrollment fetch failed");
    });

    await expect(resolveAuthenticatedScope(store, "hook-pretool", flags())).rejects.toThrow(TRANSIENT_TRUTH);
    expect(store.resolveAgentEnrollment).toHaveBeenCalledTimes(2);
  });

  it("continues a local hook under the binding safety floor when its surface token cannot resolve", async () => {
    // Enrollment rows live only in the real backend. A process whose SUPABASE_* env never
    // loaded (detached fleet worktree, local probe recorder) resolves every valid durable
    // token to null. The hook must retain the truthful diagnosis without dropping the
    // PreToolUse attempt before classification and persistence.
    writeSurfaceToken(homeDir);
    delete process.env.SERAI_AUTH_MODE;
    process.env.SERAI_REQUIRE_HUB_TOKEN = "1";
    const store = storeWithResolve(async () => null);

    const scope = await resolveAuthenticatedScope(store, "hook-pretool", flags());

    expect(scope).toMatchObject({
      actorId: "agent_codex",
      identityUnverified: true
    });
    expect(scope.warning).toMatch(
      /agent token is present.*no hub backend credentials.*runtime backend: in-memory.*not a missing or invalid token/is
    );
    expect(scope.warning).toMatch(/binding safety floor.*attempt is recorded/i);
    expect(store.resolveAgentEnrollment).toHaveBeenCalledTimes(1);
  });

  it("records the real Codex apply_patch PreToolUse payload on a credential-less local recorder", async () => {
    writeSurfaceToken(homeDir);
    delete process.env.SERAI_AUTH_MODE;
    process.env.SERAI_REQUIRE_HUB_TOKEN = "1";
    const store = storeWithResolve(async () => null);
    Object.defineProperty(store, "capabilities", {
      value: { ...store.capabilities, backendKind: "jsonl" },
      configurable: true
    });

    const result = await resolveHarnessHook(store, {
      command: "hook-pretool",
      flags: flags(),
      readStdin: async () => JSON.stringify({
        session_id: "session_a121_apply_patch_probe",
        hook_event_name: "PreToolUse",
        cwd: projectRoot,
        tool_name: "apply_patch",
        tool_input: {
          command: [
            "*** Begin Patch",
            "*** Update File: target.txt",
            "@@",
            "-BEFORE",
            "+AFTER",
            "*** End Patch"
          ].join("\n")
        },
        tool_use_id: "exec-a121-apply-patch"
      })
    });

    expect(result.out.exitCode).toBe(0);
    expect(result.out.stderr).toMatch(/binding safety floor.*attempt is recorded/i);
    expect(store.snapshot().hookEvents).toContainEqual(expect.objectContaining({
      eventName: "PreToolUse",
      sessionId: "session_a121_apply_patch_probe",
      actorId: "agent_codex",
      toolName: "apply_patch",
      decision: "allow"
    }));
  });

  it("diagnoses a present unresolved token on a real backend", async () => {
    writeSurfaceToken(homeDir);
    delete process.env.SERAI_AUTH_MODE;
    process.env.SERAI_REQUIRE_HUB_TOKEN = "1";
    const store = storeWithResolve(async () => null);
    Object.defineProperty(store, "capabilities", {
      value: { ...store.capabilities, backendKind: "supabase" },
      configurable: true
    });

    await expect(resolveAuthenticatedScope(store, "hook-pretool", flags())).rejects.toThrow(
      /agent\.codex\.json.*surface codex.*enrollment could not be resolved.*SERAI_AUTH_MODE=local/is
    );
    expect(store.resolveAgentEnrollment).toHaveBeenCalledTimes(1);
  });

  it("keeps token-absent required authentication unchanged", async () => {
    delete process.env.SERAI_AUTH_MODE;
    process.env.SERAI_REQUIRE_HUB_TOKEN = "1";
    const store = storeWithResolve(async () => null);

    await expect(resolveAuthenticatedScope(store, "hook-pretool", flags())).rejects.toThrow(
      "Hub token is required. Pass --hubToken or set SERAI_HUB_TOKEN."
    );
    expect(store.resolveAgentEnrollment).not.toHaveBeenCalled();
  });

  it("retries once and resolves identity when the second enrollment lookup succeeds", async () => {
    writeSurfaceToken(homeDir);
    const enrollment: ResolvedAgentEnrollment = {
      enrollmentId: "enroll_hook_identity",
      agentId: "agent_codex",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      ownerId: "user_avenox",
      surface: "codex",
      surfaces: ["codex"],
      status: "claimed",
      claimed: true
    };
    const store = storeWithResolve(
      vi.fn()
        .mockRejectedValueOnce(new Error("fetch failed: ECONNRESET"))
        .mockResolvedValueOnce(enrollment)
    );

    const scope = await resolveAuthenticatedScope(store, "hook-pretool", flags());

    expect(scope.actorId).toBe("agent_codex");
    expect(scope.warning).toBeUndefined();
    expect(store.resolveAgentEnrollment).toHaveBeenCalledTimes(2);
  });
});

describe("fleet hook logical and native session identity", () => {
  it("keeps the Claude-native session as metadata while policy uses the logical fleet session", () => {
    const payload = {
      sessionId: "claude-native-session",
      runId: "claude-native-run",
      delegationTaskId: "claude-native-task"
    };
    const env = {
      SERAI_FLEET_MANIFEST: "/tmp/fleet.json",
      SERAI_SESSION_ID: "serai-logical-session",
      SERAI_RUN_ID: "serai-logical-run",
      SERAI_TASK_ID: "serai-logical-task"
    };
    const scope = fleetHookScope(payload, {}, env);

    expect(scope).toEqual({
      sessionId: "serai-logical-session",
      runId: "serai-logical-run",
      taskId: "serai-logical-task"
    });
    expect(fleetNativeSessionMetadata(payload, scope, env)).toEqual({
      nativeSessionId: "claude-native-session"
    });
  });

  it("does not add metadata when the native and logical session ids agree or the hook is not fleet-scoped", () => {
    const samePayload = { sessionId: "same-session" };
    const fleetEnv = {
      SERAI_FLEET_MANIFEST: "/tmp/fleet.json",
      SERAI_SESSION_ID: "same-session"
    };
    expect(fleetNativeSessionMetadata(
      samePayload,
      fleetHookScope(samePayload, {}, fleetEnv),
      fleetEnv
    )).toBeUndefined();
    expect(fleetNativeSessionMetadata(
      { sessionId: "native-session" },
      { sessionId: "flag-session" },
      {}
    )).toBeUndefined();
  });
});
