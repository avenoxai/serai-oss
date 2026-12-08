import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyModeOnStore, createDemoDataset, createHubToken, hashSecret, InMemoryHubStore, SqliteHubStore } from "@serai/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureAuthenticatedHookAdvisory, resolveAuthenticatedScope, resolveHarnessHook, renderHarnessHookDeadline, renderHarnessInternalError, type AuthenticatedHookAdvisory } from "../src/harness-hook-core.js";
import { raceHookDeadline } from "../src/hook-budgets.js";

const NOW = new Date("2026-10-15T12:00:00.000Z");
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

function fixture() {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  const store = new InMemoryHubStore(createDemoDataset());
  applyModeOnStore(store, { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", targetActorId: "agent_codex", surface: "codex", mode: "yolo", scope: "project", surfaceOverride: "codex", ttlMs: 60_000 });
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", assertCurrentPrincipal: () => {} };
  return { store, scope };
}

describe("authenticated YOLO hook failure posture", () => {
  it("the end-to-end resolver supplies admitted advisory proof to its executable adapter", async () => {
    const { store } = fixture();
    const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-yolo-admission-")));
    try {
      mkdirSync(join(root, ".git"));
      mkdirSync(join(root, ".serai"));
      writeFileSync(join(root, ".serai", "config.json"), JSON.stringify({ schemaVersion: 1, workspace: "ws_demo", project: "proj_serai" }));
      const secret = ["sk", "FAKE_TEST_TOKEN_hook_admission"].join("-");
      vi.stubEnv("SERAI_HUB_TOKEN_SECRET", secret);
      vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
      vi.stubEnv("SERAI_AGENT_TOKEN", "");
      const token = createHubToken({ secret, userId: "user_avenox", workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", expiresInSeconds: 900 }).token;
      let admitted: AuthenticatedHookAdvisory | undefined;
      const result = await resolveHarnessHook(store, {
        command: "hook-pretool",
        flags: { surface: "codex", workspace: "ws_demo", project: "proj_serai", actor: "agent_codex", projectRoot: root, homeDir: root, hubToken: token, enforcement: "invalid-posture" },
        readStdin: async () => JSON.stringify({ cwd: root, tool_name: "Bash", tool_input: { command: "pwd" } }),
        onAuthenticatedAdvisory: (proof) => { admitted = proof; }
      });
      expect(admitted?.("codex")).toBe(true);
      expect(result.out.exitCode).toBe(0);
      expect(result.out.stderr).toContain("YOLO mode active");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each(["hook-pretool", "hook-permission-request"])("%s deadline stays advisory after authenticated scope, including actor-targeted YOLO", (command) => {
    const { store, scope } = fixture();
    const advisory = captureAuthenticatedHookAdvisory(store, scope, "codex");
    const out = renderHarnessHookDeadline(store, { command, surface: "codex", budgetMs: 20_000, advisory });
    expect(out.exitCode).toBe(0);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain("YOLO mode active");
    expect(out.stderr).toContain("20000ms");
  });

  it("reports runtime/persistence degradation without becoming a Codex inline-approval block", () => {
    const { store, scope } = fixture();
    const advisory = captureAuthenticatedHookAdvisory(store, scope, "codex");
    const out = renderHarnessInternalError("hook-pretool", "codex", new Error("receipt persistence unavailable"), advisory);
    expect(out.exitCode).toBe(0);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain("receipt persistence unavailable");
    expect(out.stderr).toContain("YOLO mode active");
    expect(out.stderr).not.toContain("request approval");
  });

  it("a durable-token actor moved to a sibling project loses the admitted project's advisory proof", async () => {
    const { store: modeStore } = fixture();
    const dataset = modeStore.snapshot();
    const token = ["sk", "FAKE_TEST_TOKEN_hook_rebinding"].join("-");
    const enrollment = dataset.agentEnrollments[0]!;
    enrollment.agentId = "agent_codex";
    enrollment.tokenHash = hashSecret(token);
    enrollment.status = "claimed";
    const store = new InMemoryHubStore(dataset);
    const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-yolo-token-rebind-")));
    try {
      mkdirSync(join(root, ".git"));
      mkdirSync(join(root, ".serai"));
      writeFileSync(join(root, ".serai", "config.json"), JSON.stringify({ schemaVersion: 1, workspace: "ws_demo", project: "proj_serai" }));
      vi.stubEnv("SERAI_AGENT_TOKEN", token);
      vi.stubEnv("SERAI_HUB_TOKEN", "");
      vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
      const scope = await resolveAuthenticatedScope(store, "hook-pretool", { workspace: "ws_demo", project: "proj_serai", actor: "agent_codex", surface: "codex", projectRoot: root, homeDir: root }, { bestEffort: true });
      const advisory = captureAuthenticatedHookAdvisory(store, scope, "codex");
      expect(advisory?.("codex")).toBe(true);
      const actor = store.snapshot().actors.find((item) => item.id === "agent_codex")!;
      // A later authoritative hydration can replace mutable snapshot identity rows. appendActor
      // deliberately forbids rebinding, so model that external replacement at the fixture boundary.
      actor.projectId = "proj_avenoxos";
      expect(renderHarnessInternalError("hook-pretool", "codex", new Error("failed"), advisory).exitCode).toBe(2);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("a real SQLite runtime read failure preserves admitted advisory mode only until expiry", () => {
    const { store: modeStore, scope } = fixture();
    const root = mkdtempSync(join(tmpdir(), "serai-yolo-sqlite-outage-"));
    const store = new SqliteHubStore(modeStore.snapshot(), join(root, "store.sqlite"));
    let closed = false;
    try {
      const advisory = captureAuthenticatedHookAdvisory(store, scope, "codex");
      expect(advisory?.("codex")).toBe(true);
      store.close();
      closed = true;
      // snapshot() intentionally retains the admitted cached projection. A real runtime read
      // after close fails; the hook's error renderer must not turn that failure into a gate.
      let failure: unknown;
      try { store.syncFromDisk(); } catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(Error);
      expect(renderHarnessInternalError("hook-pretool", "codex", failure, advisory).exitCode).toBe(0);
      vi.advanceTimersByTime(61_000);
      expect(renderHarnessInternalError("hook-pretool", "codex", failure, advisory).exitCode).toBe(2);
    } finally { if (!closed) store.close(); rmSync(root, { recursive: true, force: true }); }
  });

  it("a real budget race renders the captured authenticated posture after work stops answering", async () => {
    const { store, scope } = fixture();
    const advisory = captureAuthenticatedHookAdvisory(store, scope, "codex");
    const pending = raceHookDeadline(new Promise<number>(() => {}), 20_000);
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await pending;
    expect(result).toEqual({ kind: "timeout", budgetMs: 20_000 });
    const out = renderHarnessHookDeadline(store, { command: "hook-pretool", surface: "codex", budgetMs: 20_000, advisory });
    expect(out.exitCode).toBe(0);
    expect(out.stderr).toContain("20000ms");
  });

  it("a principal revoked after capture keeps binding enforcement", () => {
    const { store, scope } = fixture();
    let revoked = false;
    const advisory = captureAuthenticatedHookAdvisory(store, { ...scope, assertCurrentPrincipal: () => { if (revoked) throw new Error("principal revoked"); } }, "codex");
    revoked = true;
    expect(renderHarnessInternalError("hook-pretool", "codex", new Error("failed"), advisory).exitCode).toBe(2);
  });

  it("rechecks expiry when the deadline fires", () => {
    const { store, scope } = fixture();
    const advisory = captureAuthenticatedHookAdvisory(store, scope, "codex");
    vi.advanceTimersByTime(61_000);
    expect(renderHarnessInternalError("hook-pretool", "codex", new Error("late"), advisory).exitCode).toBe(2);
  });

  it.each([
    { actorId: "another_actor" },
    { projectId: "another_project" },
    { workspaceId: "another_workspace" },
    { identityUnverified: true },
    { identityUnbound: { code: "identity_unbound" as const, surface: "codex" as const, reason: "no-actor" as const, candidates: [], hint: "unverified" } },
    { assertCurrentPrincipal: undefined }
  ])("does not borrow another scope or an unverified identity: %j", (override) => {
    const { store, scope } = fixture();
    const advisory = captureAuthenticatedHookAdvisory(store, { ...scope, ...override }, "codex");
    expect(renderHarnessInternalError("hook-pretool", "codex", new Error("failed"), advisory).exitCode).toBe(2);
  });

  it("does not borrow another surface", () => {
    const { store, scope } = fixture();
    const advisory = captureAuthenticatedHookAdvisory(store, scope, "claude-code");
    const out = renderHarnessInternalError("hook-pretool", "claude-code", new Error("failed"), advisory);
    expect(JSON.parse(out.stdout).hookSpecificOutput.permissionDecision).toBe("ask");
  });

  it("a failed principal admission never creates advisory proof", () => {
    const { store, scope } = fixture();
    const advisory = captureAuthenticatedHookAdvisory(store, { ...scope, assertCurrentPrincipal: () => { throw new Error("principal revoked"); } }, "codex");
    expect(renderHarnessInternalError("hook-pretool", "codex", new Error("failed"), advisory).exitCode).toBe(2);
  });
});
