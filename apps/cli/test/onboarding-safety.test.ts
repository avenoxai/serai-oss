import { CONNECT_VERIFICATION_TASK, createDemoDataset, evaluateHookEvent, InMemoryHubStore, type ToolCallReceipt, type ContextMicroContractLayer } from "@serai/core";
import { resolveHarnessHookOutput } from "../src/harness-hook-core.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isMutationCommand, mutationBackendProblem, mutationCommandFor } from "../src/cli-problem.js";
import { hasGovernedSessionStartReceipt, resolveConnectState, type ConnectSurface } from "../src/connect-state.js";
import { printHuman } from "../src/dispatch/print-human.js";
import { readMemoryBlockBody, removeSeraiBlock, surfaceMemoryFiles, upsertSeraiBlock } from "../src/memory-blocks.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const fixtureRoots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const root of fixtureRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "serai-onboarding-safety-"));
  fixtureRoots.push(root);
  return root;
}

const surfaces: ConnectSurface[] = ["codex", "claude-code", "hermes", "flowly", "mcp"];
const receiptScope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };
function realBoot(surface: ConnectSurface = "codex", projectId: string | undefined = receiptScope.projectId): ToolCallReceipt {
  const receipt = evaluateHookEvent(createDemoDataset(), {
    ...receiptScope, projectId, surface, eventName: "SessionStart", task: "real project work"
  }).receipt;
  expect(receipt).toBeDefined();
  return receipt!;
}

describe("onboarding durable-backend boundary", () => {
  const ephemeralEnvironments: NodeJS.ProcessEnv[] = [
    {},
    { SERAI_RUNTIME_MODE: "demo" },
    { SERAI_RUNTIME_MODE: "demo", SERAI_STORE_PATH: "   " }
  ];
  for (const [index, env] of ephemeralEnvironments.entries()) {
    it(`rejects process-local connect before persistent setup even with environment ${index}`, () => {
      const problem = mutationBackendProblem("connect", "in-memory", env);
      expect(problem?.code).toBe(index === 0 ? "no_durable_backend" : "ephemeral_backend_connect");
      expect(problem?.retryable).toBe(false);
      expect(problem?.message ?? "").toMatch(/No write was attempted/);
      if (index === 0) {
        // Preserve the existing implicit-memory envelope for older clients.
        expect(problem).toEqual({
          code: "no_durable_backend",
          message: "No durable store is configured. Configure the hub backend or SERAI_STORE_PATH. No write was attempted.",
          hint: "Check that SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are loaded in this process, or set SERAI_STORE_PATH for a file-backed local store.",
          retryable: false
        });
      } else {
        expect(problem?.hint ?? "").toMatch(/SQLite/);
        expect(problem?.hint ?? "").toMatch(/isolated HOME/);
      }
    });
  }
  for (const backend of ["sqlite", "jsonl", "supabase"]) {
    it(`allows connect when the actual backend is ${backend}`, () => {
      expect(mutationBackendProblem("connect", backend, {})).toBeUndefined();
      expect(mutationBackendProblem("connect", backend, { SERAI_RUNTIME_MODE: "demo" })).toBeUndefined();
    });
  }
  for (const flag of ["--dryRun", "--dry-run", "--never"]) {
    it(`keeps the local-only connect ${flag} path available without a backend`, () => {
      const command = mutationCommandFor("connect", ["connect", flag]);
      expect(command).toBe("connect:local-only");
      expect(mutationBackendProblem(command, "in-memory", {})).toBeUndefined();
    });
  }
  // init and disconnect pair a durable LOCAL write with a store write. Under demo the store half
  // vanishes with the process while the file half survives, so the two disagree for ever.
  it.each([
    ["init", /\.serai\/config\.json would name a project that vanishes/],
    ["disconnect", /enrollment revoke would land in a store that vanishes/]
  ] as const)("refuses demo %s on a process-local store before any write", (command, reason) => {
    const problem = mutationBackendProblem(command, "in-memory", { SERAI_RUNTIME_MODE: "demo" });
    expect(problem).toMatchObject({ code: "no_durable_backend", retryable: false });
    expect(problem?.message).toMatch(reason);
    expect(problem?.message).toMatch(/No write was attempted\.$/);
    expect(problem?.hint).toMatch(/SERAI_STORE_PATH/);
  });
  it.each(["init", "disconnect"])("allows demo %s once the store is durable", (command) => {
    for (const backend of ["sqlite", "jsonl", "supabase"]) {
      expect(mutationBackendProblem(command, backend, { SERAI_RUNTIME_MODE: "demo" })).toBeUndefined();
    }
  });
  it.each(["init", "disconnect"])("keeps the implicit-memory envelope for %s outside demo", (command) => {
    expect(mutationBackendProblem(command, "in-memory", {})).toEqual({
      code: "no_durable_backend",
      message: "No durable store is configured. Configure the hub backend or SERAI_STORE_PATH. No write was attempted.",
      hint: "Check that SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are loaded in this process, or set SERAI_STORE_PATH for a file-backed local store.",
      retryable: false
    });
  });
  // `hub update` refreshes harness files and never reads or writes the store, so the dispatcher
  // routes every update invocation to the local-only label and the durable-store guard does not
  // apply to it, with or without demo mode. This replaces the old pin that asserted the refusal.
  it.each([
    [["update"]],
    [["update", "--dryRun"]],
    [["update", "--surface", "codex", "--surfaces", "codex", "--include-local-modified"]]
  ] as const)("routes update %j to the local-only path with no durable store", (argv) => {
    const command = mutationCommandFor("update", argv);
    expect(command).toBe("update:local-only");
    expect(isMutationCommand(command)).toBe(false);
    for (const env of [{}, { SERAI_RUNTIME_MODE: "demo" }]) {
      expect(mutationBackendProblem(command, "in-memory", env)).toBeUndefined();
    }
  });
  it("keeps the guard for the store-writing verbs the update remap must not widen to", () => {
    expect(mutationCommandFor("init", ["init"])).toBe("init");
    expect(mutationCommandFor("disconnect", ["disconnect"])).toBe("disconnect");
    expect(mutationCommandFor("connect", ["connect"])).toBe("connect");
    for (const command of ["init", "disconnect", "connect"]) {
      expect(mutationBackendProblem(command, "in-memory", {})).toMatchObject({ code: "no_durable_backend" });
    }
  });
  // update refreshes harness files and never reads or writes the store, so a demo run writes
  // exactly the files a durable run would; refusing it would only break disposable demos.
  it("keeps demo update available on a process-local store", () => {
    expect(mutationBackendProblem("update", "in-memory", { SERAI_RUNTIME_MODE: "demo" })).toBeUndefined();
  });
  it("preserves disposable demo actions and read-only diagnostics", () => {
    expect(mutationBackendProblem("log", "in-memory", { SERAI_RUNTIME_MODE: "demo" })).toBeUndefined();
    expect(mutationBackendProblem("doctor", "in-memory", {})).toBeUndefined();
    expect(mutationBackendProblem("status", "in-memory", {})).toBeUndefined();
  });
});

describe("readiness requires evidence for this exact client and project", () => {
  let bootReceipt: ToolCallReceipt;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-01T12:00:00Z"));
    bootReceipt = realBoot();
  });
  for (const surface of surfaces) {
    it(`accepts a real ${surface} boot only for its stamped surface`, () => {
      const receipt = realBoot(surface);
      for (const requestedSurface of surfaces) {
        expect(hasGovernedSessionStartReceipt([receipt], { ...receiptScope, surface: requestedSurface })).toBe(requestedSurface === surface);
      }
    });
  }
  for (const surface of [undefined, null, "", 42, false, [], {}]) {
    it(`does not use an absent or malformed surface stamp (${JSON.stringify(surface)})`, () => {
      const receipt = { ...bootReceipt, metadata: { ...bootReceipt.metadata, hook: { ...bootReceipt.metadata?.hook as object, surface } } };
      expect(hasGovernedSessionStartReceipt([receipt], receiptScope)).toBe(false);
    });
  }
  it("does not treat a global request as a wildcard over project receipts", () => {
    const globalScope = { ...receiptScope, projectId: undefined };
    const globalReceipt = { ...bootReceipt, projectId: undefined };
    expect(hasGovernedSessionStartReceipt([bootReceipt], globalScope)).toBe(false);
    expect(hasGovernedSessionStartReceipt([globalReceipt], receiptScope)).toBe(false);
    expect(hasGovernedSessionStartReceipt([globalReceipt], globalScope)).toBe(true);
  });
  it("rejects another workspace, actor, project, unsuccessful boot, or connect dry verification", () => {
    const mismatches: ToolCallReceipt[] = [
      { ...bootReceipt, workspaceId: "ws_other" },
      { ...bootReceipt, actorId: "agent_other" },
      { ...bootReceipt, projectId: "proj_other" },
      { ...bootReceipt, status: "blocked" },
      { ...bootReceipt, toolName: "hub_hook_PreToolUse" },
      { ...bootReceipt, metadata: { ...bootReceipt.metadata, hook: { ...bootReceipt.metadata?.hook as object, eventName: "PreToolUse" } } },
      { ...bootReceipt, metadata: { ...bootReceipt.metadata, hook: { ...bootReceipt.metadata?.hook as object, connectVerification: true } } },
      { ...bootReceipt, metadata: { ...bootReceipt.metadata, hook: [] } }
    ];
    for (const receipt of mismatches) expect(hasGovernedSessionStartReceipt([receipt], receiptScope)).toBe(false);
    expect(hasGovernedSessionStartReceipt(mismatches, receiptScope)).toBe(false);
    expect(hasGovernedSessionStartReceipt([...mismatches, bootReceipt], receiptScope)).toBe(true);
  });
  it("requires evidence strictly newer than a valid boundary", () => {
    for (const after of [bootReceipt.startedAt, "2026-09-01T12:00:01.000Z", "invalid"]) {
      expect(hasGovernedSessionStartReceipt([bootReceipt], { ...receiptScope, after })).toBe(false);
    }
    const scope = { ...receiptScope, after: "2026-09-01T11:59:59.000Z" };
    expect(hasGovernedSessionStartReceipt([bootReceipt], scope)).toBe(true);
    expect(hasGovernedSessionStartReceipt([{ ...bootReceipt, startedAt: "invalid" }], scope)).toBe(false);
  });
  it("does not hide unclaimed ownership or missing native trust behind a successful receipt", () => {
    const input = { surface: "codex" as const, claimed: true, wiringComplete: true, restartRequired: false, hasSessionStartReceipt: true };
    expect(resolveConnectState({ ...input, claimed: false }).state).toBe("claim");
    expect(resolveConnectState({ ...input, hooksUntrusted: true }).state).toBe("trust-hooks");
    expect(resolveConnectState(input).state).toBe("ready");
  });
});

function render(command: string, payload: unknown): string[] {
  const lines: string[] = [];
  printHuman(command, payload, (line) => lines.push(line), []);
  return lines;
}

describe("human bootstrap scope", () => {
  for (const command of ["session-start", "start"]) {
    it(`${command} renders the canonical frame scope`, () => {
      const lines = render(command, { frame: { scope: { workspaceId: "ws_test", projectId: "proj_test" } } });
      expect(lines).toContain("Workspace    ws_test");
      expect(lines).toContain("Project      proj_test");
      expect(lines).not.toContain("Workspace    unknown");
      expect(lines).not.toContain("Project      global");
    });
  }
  it("does not let stale legacy labels override the canonical scope", () => {
    const frame = {
      scope: { workspaceId: "ws_test", projectId: "proj_test" },
      workspace: { id: "ws_other", name: "Wrong workspace" },
      project: { id: "proj_other", name: "Wrong project" }
    };
    const lines = render("session-start", { frame });
    expect(lines).toContain("Workspace    ws_test");
    expect(lines).toContain("Project      proj_test");
    const globalLines = render("session-start", { frame: { ...frame, scope: { workspaceId: "ws_test" } } });
    expect(globalLines).toContain("Project      global");
  });
  it("uses unknown when neither contract names nor scope ids are present", () => {
    const missing = render("session-start", {});
    expect(missing).toContain("Workspace    unknown");
    expect(missing).toContain("Project      unknown");
    const legacy = render("session-start", { frame: { workspace: { name: "Legacy workspace" }, project: { id: "proj_legacy" } } });
    expect(legacy).toContain("Workspace    unknown");
    expect(legacy).toContain("Project      unknown");
  });
  it.each(["session-start", "start"])("%s prefers contract names over scope ids", (command) => {
    const frame = {
      scope: { workspaceId: "ws_test", projectId: "proj_test" },
      contract: { body: { workspace: { name: "Demo workspace" }, project: { name: "Demo project" } } }
    };
    const lines = render(command, { frame });
    expect(lines).toContain("Workspace    Demo workspace");
    expect(lines).toContain("Project      Demo project");
  });
  it.each([
    ["micro contract", {
      version: "context-contract-micro.v1", text: "Micro contract", contractHash: "fixture-hash",
      fullBody: { rel: "contractBody", uri: "serai://fixture/contract" }
    } satisfies ContextMicroContractLayer, "ws_test", "proj_test"],
    ["workspace name only", { workspace: { name: "Named workspace" } }, "Named workspace", "proj_test"],
    ["project name only", { project: { name: "Named project" } }, "ws_test", "Named project"]
  ])("falls back independently with %s", (_name, body, workspace, project) => {
    const lines = render("session-start", {
      frame: { scope: { workspaceId: "ws_test", projectId: "proj_test" }, contract: { body } }
    });
    expect(lines).toContain(`Workspace    ${workspace}`);
    expect(lines).toContain(`Project      ${project}`);
  });
  it("preserves runtime correction and the governance-bypass warning", () => {
    const lines = render("start", {
      frame: { scope: { workspaceId: "ws_test", projectId: "proj_test" } },
      provenance: { corrected: true, requestedSurface: "codex", effectiveSurface: "claude-code" },
      bypass: { active: true, source: "env" }
    });
    expect(lines).toContain("Serai bootstrap corrected");
    expect(lines.some((line) => line.includes("GOVERNANCE BYPASSED"))).toBeTruthy();
    expect(lines).toContain("Recorded     claude-code");
  });
});

describe("canonical doctrine in a foreign project", () => {
  for (const surface of ["codex", "claude-code", "hermes", "cursor"]) {
    it(`installs and refreshes ${surface} doctrine without replacing user prose`, () => {
      const root = fixtureRoot();
      const target = surfaceMemoryFiles(join(root, "home"), root, surface)[0]!;
      expect(target).toBeTruthy();
      // Cursor's nested target is created by upsert, never against the real HOME.
      const body = readMemoryBlockBody(repoRoot);
      expect(upsertSeraiBlock(target.path, body, target.format).action).toBe("create");
      const before = "User-authored project instructions.\n\n";
      writeFileSync(target.path, before + readFileSync(target.path, "utf8"));
      expect(upsertSeraiBlock(target.path, body, target.format).action).toBe("skip-unchanged");
      const installed = readFileSync(target.path, "utf8");
      expect(installed.startsWith(before)).toBeTruthy();
      expect(installed.match(/<!-- serai:start -->/g)?.length).toBe(1);
      expect(installed.match(/<!-- serai:end -->/g)?.length).toBe(1);
      expect(removeSeraiBlock(target.path).action).toBe("removed");
      expect(readFileSync(target.path, "utf8")).toMatch(/User-authored project instructions/);
    });
  }
  it("fails closed when the canonical template is not shipped", () => {
    expect(() => readMemoryBlockBody(fixtureRoot())).toThrow(/Serai memory-block template not found/);
  });
});


describe("CLI hook receipt writers", () => {
  it.each([false, true])("stamps failed hydration with verification=%s and retains degradation metadata", async (verification) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-01T12:00:00Z"));
    const root = fixtureRoot();
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await resolveHarnessHookOutput(store, {
      command: "hook-start", surface: "codex",
      scope: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", hydrateFailedHard: true },
      payload: { cwd: root, task: verification ? CONNECT_VERIFICATION_TASK : "ordinary task" }, flags: {}
    });
    expect(result.exitCode).toBe(0);
    const receipt = store.snapshot().receipts.find((row) => row.toolName === "hub_hook_SessionStart" && row.status === "failed");
    expect(receipt?.metadata).toMatchObject({ degraded: true, reason: "hydration-failure" });
    expect(receipt?.metadata?.hook).toEqual({ eventName: "SessionStart", surface: "codex", ...(verification ? { connectVerification: true } : {}) });
  });

  it("stamps the Codex turn boundary without losing harness telemetry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-01T12:00:00Z"));
    vi.stubEnv("SERAI_CODEX_SESSION_END_TRUSTED", "1");
    const root = fixtureRoot();
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await resolveHarnessHookOutput(store, {
      command: "hook-stop", surface: "codex",
      scope: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", hydrated: true },
      payload: { cwd: root, sessionId: "session_provenance", turnId: "turn_provenance" }, flags: { harness: true }
    });
    expect(result.exitCode).toBe(0);
    const receipt = store.snapshot().receipts.find((row) => row.toolName === "hub_hook_Stop" && row.sessionId === "session_provenance");
    expect(receipt?.metadata?.hook).toEqual({ eventName: "Stop", surface: "codex" });
    expect(receipt?.metadata).toMatchObject({ lifecycleKind: "turn.boundary", turnId: "turn_provenance" });
    expect(receipt?.metadata?.harness).toMatchObject({ cwd: root, turnId: "turn_provenance" });
  });
});
