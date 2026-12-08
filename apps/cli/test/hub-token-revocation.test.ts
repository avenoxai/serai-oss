import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activeYoloForInvocation, createDemoDataset, createHubToken, InMemoryHubStore } from "@serai/core";
import { renderHarnessInternalError, resolveAuthenticatedScope, resolveHarnessHookOutput } from "../src/harness-hook-core.js";
const SECRET = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
let root: string;
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime("2026-09-08T00:00:00Z");
  vi.stubEnv("SERAI_HUB_TOKEN_SECRET", SECRET);
  root = mkdtempSync(join(tmpdir(), "jwt-revocation-"));
  mkdirSync(join(root, ".git")); mkdirSync(join(root, ".serai"));
  writeFileSync(join(root, ".serai", "config.json"), JSON.stringify({ workspace: "ws_demo", project: "proj_serai", schemaVersion: 1 }));
});
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); rmSync(root, { recursive: true, force: true }); });
describe("CLI and hook claimed JWT authorization", () => {
  it("rejects the same unexpired signed JWT immediately after enrollment revocation", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { token } = createHubToken({ secret: SECRET, userId: "user_avenox", workspaceId: "ws_demo",
      projectId: "proj_serai", actorId: "agent_codex", enrollmentId: "enroll_codex_demo" });
    const flags = { workspace: "ws_demo", project: "proj_serai", actor: "agent_codex", surface: "codex",
      projectRoot: root, homeDir: root, hubToken: token };
    await expect(resolveAuthenticatedScope(store, "hook-pretool", flags)).resolves.toMatchObject({ actorId: "agent_codex" });
    await store.revokeAgentEnrollment({ enrollmentId: "enroll_codex_demo", callerId: "user_avenox" });
    await expect(resolveAuthenticatedScope(store, "hook-pretool", flags)).rejects.toThrow(/enrollment.*revoked/i);
  });
  it("rejects a claimed actor whose owner has no active workspace role", async () => {
    const dataset = createDemoDataset();
    dataset.actors.find(actor => actor.id === "agent_codex")!.ownerId = "user_roleless";
    dataset.agentEnrollments.find(enrollment => enrollment.id === "enroll_codex_demo")!.claimedBy = "user_roleless";
    const store = new InMemoryHubStore(dataset);
    const { token } = createHubToken({ secret: SECRET, userId: "user_roleless", workspaceId: "ws_demo",
      projectId: "proj_serai", actorId: "agent_codex", enrollmentId: "enroll_codex_demo" });
    await expect(resolveAuthenticatedScope(store, "hook-pretool", { workspace: "ws_demo", project: "proj_serai",
      actor: "agent_codex", surface: "codex", projectRoot: root, homeDir: root, hubToken: token }))
      .rejects.toThrow("Hub token actor has no active workspace role.");
  });
  it("rejects a valid JWT with a missing durable enrollment", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { token } = createHubToken({ secret: SECRET, userId: "user_avenox", workspaceId: "ws_demo",
      projectId: "proj_serai", actorId: "agent_codex", enrollmentId: "missing-enrollment" });
    await expect(resolveAuthenticatedScope(store, "hook-pretool", { workspace: "ws_demo", actor: "agent_codex",
      surface: "codex", projectRoot: root, homeDir: root, hubToken: token })).rejects.toThrow(/enrollment.*not found/i);
  });

  it.each([1, 2])("rejects a project binding changed by hydration pass %i before returning authority", async (changedAtPass) => {
    class RebindingStore extends InMemoryHubStore {
      readonly refreshedSections: string[][] = [];
      async refresh(_scope: unknown, options?: { sections?: string[] }): Promise<void> {
        this.refreshedSections.push(options?.sections ?? []);
        if (this.refreshedSections.length === changedAtPass) {
          this.dataset.actors.find((actor) => actor.id === "agent_codex")!.projectId = "proj_avenoxos";
        }
      }
    }
    const store = new RebindingStore(createDemoDataset());
    const { token } = createHubToken({ secret: SECRET, userId: "user_avenox", workspaceId: "ws_demo",
      projectId: "proj_serai", actorId: "agent_codex", enrollmentId: "enroll_codex_demo" });
    await expect(resolveAuthenticatedScope(store, "hook-pretool", { workspace: "ws_demo", actor: "agent_codex",
      surface: "codex", projectRoot: root, homeDir: root, hubToken: token }, { sections: ["kernel", "memory"] }))
      .rejects.toThrow(/project.*binding.*changed/i);
    expect(store.refreshedSections).toEqual(changedAtPass === 1 ? [["kernel"]] : [["kernel"], ["memory"]]);
  });

  it.each(["hook-pretool", "hook-permission-request", "hook-prompt"])(
    "rechecks verified authority when %s retries a failed facet refresh",
    async (command) => {
      class RetryingStore extends InMemoryHubStore {
        readonly refreshedSections: string[][] = [];
        async refresh(_scope: unknown, options?: { sections?: string[] }): Promise<void> {
          this.refreshedSections.push(options?.sections ?? []);
          if (this.refreshedSections.length === 2) throw new Error("Synthetic facet shape refusal");
          if (this.refreshedSections.length === 3) {
            this.dataset.actors.find((actor) => actor.id === "agent_codex")!.projectId = "proj_avenoxos";
          }
        }
      }
      const store = new RetryingStore(createDemoDataset());
      const { token } = createHubToken({ secret: SECRET, userId: "user_avenox", workspaceId: "ws_demo",
        projectId: "proj_serai", actorId: "agent_codex", enrollmentId: "enroll_codex_demo" });
      const flags = { workspace: "ws_demo", actor: "agent_codex", surface: "codex",
        projectRoot: root, homeDir: root, hubToken: token };
      const scope = await resolveAuthenticatedScope(store, command, flags, {
        sections: ["kernel", "memory"], bestEffort: true
      });
      expect(scope).toMatchObject({ actorId: "agent_codex", hydrated: false, hydrateFailedHard: false });
      const beforeReceipts = structuredClone(store.snapshot().receipts);
      const beforeEvents = structuredClone(store.snapshot().hookEvents);
      const output = await resolveHarnessHookOutput(store, {
        command, surface: "codex", scope, flags,
        payload: { toolName: "Read", toolInput: { file_path: "fixture.txt" } }
      });
      expect(store.refreshedSections).toHaveLength(3);
      // Positive binding loss follows the existing hook error posture; it never becomes a
      // hydration outage or an evaluated/audited action under the previously admitted scope.
      expect(output).toEqual(renderHarnessInternalError(command, "codex", new Error("Hub token durable project binding changed.")));
      expect(store.snapshot().receipts).toEqual(beforeReceipts);
      expect(store.snapshot().hookEvents).toEqual(beforeEvents);
    }
  );

  it.each(["hook-pretool", "hook-permission-request"].flatMap((command) =>
    ["project", "owner", "seat", "actor"].map((loss) => ({ command, loss }))
  ))("refuses observed $loss loss under active yolo when $command retries", async ({ command, loss }) => {
    class RetryingStore extends InMemoryHubStore {
      readonly refreshedSections: string[][] = [];
      async refresh(_scope: unknown, options?: { sections?: string[] }): Promise<void> {
        this.refreshedSections.push(options?.sections ?? []);
        if (this.refreshedSections.length === 2) throw new Error("Synthetic facet shape refusal");
        if (this.refreshedSections.length !== 3) return;
        const actor = this.dataset.actors.find((candidate) => candidate.id === "agent_codex")!;
        if (loss === "project") actor.projectId = "proj_avenoxos";
        if (loss === "owner") actor.ownerId = "user_other";
        if (loss === "seat") {
          this.dataset.workspaces.find((workspace) => workspace.id === "ws_demo")!.ownerId = "user_other";
          this.dataset.members = this.dataset.members.filter((member) => member.userId !== "user_avenox");
        }
        if (loss === "actor") this.dataset.actors = this.dataset.actors.filter((candidate) => candidate.id !== actor.id);
      }
    }
    const store = new RetryingStore(createDemoDataset());
    const invocationScope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };
    store.applyMode({ ...invocationScope, mode: "yolo" });
    const { token } = createHubToken({ secret: SECRET, userId: "user_avenox", ...invocationScope,
      enrollmentId: "enroll_codex_demo" });
    const flags = { workspace: "ws_demo", actor: "agent_codex", surface: "codex",
      projectRoot: root, homeDir: root, hubToken: token };
    const scope = await resolveAuthenticatedScope(store, command, flags, {
      sections: ["kernel", "memory"], bestEffort: true
    });
    expect(scope).toMatchObject({ actorId: "agent_codex", hydrated: false, hydrateFailedHard: false });
    const beforeReceipts = structuredClone(store.snapshot().receipts);
    const beforeEvents = structuredClone(store.snapshot().hookEvents);
    const output = await resolveHarnessHookOutput(store, {
      command, surface: "codex", scope, flags,
      payload: { toolName: "Read", toolInput: { file_path: "fixture.txt" } }
    });
    expect(store.refreshedSections).toHaveLength(3);
    expect(activeYoloForInvocation(store.snapshot(), invocationScope)).toBe(true);
    const message = loss === "project" ? "Hub token durable project binding changed."
      : loss === "seat" ? "Hub token actor has no active workspace role."
      : "Hub token durable enrollment binding changed.";
    expect(output).toEqual(renderHarnessInternalError(command, "codex", new Error(message)));
    expect(store.snapshot().receipts).toEqual(beforeReceipts);
    expect(store.snapshot().hookEvents).toEqual(beforeEvents);
  });

  it.each(["hook-pretool", "hook-permission-request", "hook-prompt"])(
    "retains verified authority when %s recovers from an initially empty kernel",
    async (command) => {
      class ColdKernelStore extends InMemoryHubStore {
        readonly refreshedSections: string[][] = [];
        private kernelApplied = false;
        // The durable point resolver keeps its real current dataset while the hosted-style
        // actor window starts empty. No credential result or store authorization is mocked.
        snapshot() {
          const current = super.snapshot();
          return this.kernelApplied ? current : { ...current, actors: [] };
        }
        async refresh(_scope: unknown, options?: { sections?: string[] }): Promise<void> {
          this.refreshedSections.push(options?.sections ?? []);
          if (this.refreshedSections.length === 1) throw new Error("Synthetic facet shape refusal");
          this.dataset.actors.find((actor) => actor.id === "agent_codex")!.projectId = "proj_avenoxos";
          this.kernelApplied = true;
        }
      }
      const store = new ColdKernelStore(createDemoDataset());
      const { token } = createHubToken({ secret: SECRET, userId: "user_avenox", workspaceId: "ws_demo",
        projectId: "proj_serai", actorId: "agent_codex", enrollmentId: "enroll_codex_demo" });
      const flags = { workspace: "ws_demo", actor: "agent_codex", surface: "codex",
        projectRoot: root, homeDir: root, hubToken: token };
      const scope = await resolveAuthenticatedScope(store, command, flags, {
        sections: ["kernel", "memory"], bestEffort: true
      });
      expect(scope).toMatchObject({
        actorId: "agent_codex", hydrated: false, hydrateFailedHard: false,
        identityUnbound: { reason: "no-actor" }
      });
      const beforeReceipts = structuredClone(store.snapshot().receipts);
      const beforeEvents = structuredClone(store.snapshot().hookEvents);
      const output = await resolveHarnessHookOutput(store, {
        command, surface: "codex", scope, flags,
        payload: { toolName: "Read", toolInput: { file_path: "fixture.txt" } }
      });
      expect(store.refreshedSections).toHaveLength(2);
      expect(output).toEqual(renderHarnessInternalError(command, "codex", new Error("Hub token durable project binding changed.")));
      expect(store.snapshot().receipts).toEqual(beforeReceipts);
      expect(store.snapshot().hookEvents).toEqual(beforeEvents);
    }
  );

  it.each(["hook-pretool", "hook-permission-request"])(
    "refuses a changed cold-kernel principal under active yolo when %s recovers", async (command) => {
      class ColdKernelStore extends InMemoryHubStore {
        private kernelApplied = false;
        refreshCalls = 0;
        snapshot() {
          const current = super.snapshot();
          return this.kernelApplied ? current : { ...current, actors: [] };
        }
        async refresh(): Promise<void> {
          this.refreshCalls += 1;
          if (this.refreshCalls === 1) throw new Error("Synthetic facet shape refusal");
          this.dataset.actors.find((actor) => actor.id === "agent_codex")!.projectId = "proj_avenoxos";
          this.kernelApplied = true;
        }
      }
      const invocationScope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };
      const seeded = new InMemoryHubStore(createDemoDataset());
      seeded.applyMode({ ...invocationScope, mode: "yolo" });
      const store = new ColdKernelStore(seeded.snapshot());
      const { token } = createHubToken({ secret: SECRET, userId: "user_avenox", ...invocationScope,
        enrollmentId: "enroll_codex_demo" });
      const flags = { workspace: "ws_demo", actor: "agent_codex", surface: "codex",
        projectRoot: root, homeDir: root, hubToken: token };
      const scope = await resolveAuthenticatedScope(store, command, flags, {
        sections: ["kernel", "memory"], bestEffort: true
      });
      expect(scope).toMatchObject({ hydrated: false, identityUnbound: { reason: "no-actor" } });
      const beforeReceipts = structuredClone(store.snapshot().receipts);
      const beforeEvents = structuredClone(store.snapshot().hookEvents);
      const output = await resolveHarnessHookOutput(store, {
        command, surface: "codex", scope, flags,
        payload: { toolName: "Read", toolInput: { file_path: "fixture.txt" } }
      });
      expect(store.refreshCalls).toBe(2);
      expect(activeYoloForInvocation(store.snapshot(), invocationScope)).toBe(true);
      expect(output).toEqual(renderHarnessInternalError(command, "codex", new Error("Hub token durable project binding changed.")));
      expect(store.snapshot().receipts).toEqual(beforeReceipts);
      expect(store.snapshot().hookEvents).toEqual(beforeEvents);
    }
  );
});
