import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  actorFlagWasProvided,
  normalizeRuntimeFlags,
  projectFlagWasProvided,
  resolveRuntimeId,
  resolveRuntimeSessionId,
  surfaceFlagWasProvided,
  workspaceFlagWasProvided
} from "../src/dispatch/helpers.js";
import { handleWorklogCommand } from "../src/handlers/worklog.js";
import { runtimeStoreExtras } from "../src/runtime-store.js";

const originalArgv = process.argv;
const originalResolver = runtimeStoreExtras.resolveRuntimeId;
const originalSessionId = process.env.SERAI_SESSION_ID;
const originalHostSessionId = process.env.CLAUDE_CODE_SESSION_ID;
const originalCodexThreadId = process.env.CODEX_THREAD_ID;
const originalCodexSessionId = process.env.CODEX_SESSION_ID;

afterEach(() => {
  process.argv = originalArgv;
  if (originalSessionId === undefined) {
    delete process.env.SERAI_SESSION_ID;
  } else {
    process.env.SERAI_SESSION_ID = originalSessionId;
  }
  if (originalHostSessionId === undefined) {
    delete process.env.CLAUDE_CODE_SESSION_ID;
  } else {
    process.env.CLAUDE_CODE_SESSION_ID = originalHostSessionId;
  }
  if (originalCodexThreadId === undefined) {
    delete process.env.CODEX_THREAD_ID;
  } else {
    process.env.CODEX_THREAD_ID = originalCodexThreadId;
  }
  if (originalCodexSessionId === undefined) {
    delete process.env.CODEX_SESSION_ID;
  } else {
    process.env.CODEX_SESSION_ID = originalCodexSessionId;
  }
  if (originalResolver) {
    runtimeStoreExtras.resolveRuntimeId = originalResolver;
  } else {
    delete runtimeStoreExtras.resolveRuntimeId;
  }
});

describe("resolveRuntimeId", () => {
  it.each([
    ["ws_demo", "workspace-uuid"],
    ["proj_serai", "project-uuid"],
    ["unknown_alias", "unknown_alias"]
  ] as const)("resolves string alias %j to %j", (value, expected) => {
    runtimeStoreExtras.resolveRuntimeId = (candidate) => ({
      ws_demo: "workspace-uuid",
      proj_serai: "project-uuid"
    })[candidate ?? ""];

    expect(resolveRuntimeId(value)).toBe(expected);
  });

  it.each([
    undefined,
    null,
    42,
    false,
    { id: "ws_demo" },
    ["proj_serai"]
  ])("leaves non-string runtime ids untouched: %j", (value) => {
    runtimeStoreExtras.resolveRuntimeId = () => "should-not-be-used";

    expect(resolveRuntimeId(value)).toBe(value);
  });

  it("falls back to the original string when the store has no resolver", () => {
    delete runtimeStoreExtras.resolveRuntimeId;

    expect(resolveRuntimeId("ws_demo")).toBe("ws_demo");
  });
});

describe("normalizeRuntimeFlags", () => {
  it("resolves every known runtime id field while preserving unrelated flags", () => {
    const seen: string[] = [];
    runtimeStoreExtras.resolveRuntimeId = (value) => {
      if (!value) return value;
      seen.push(value);
      return `resolved:${value}`;
    };

    const flags = normalizeRuntimeFlags({
      workspace: "ws_demo",
      project: "proj_serai",
      actor: "agent_codex",
      session: "sess_demo",
      resourceId: "res_1",
      documentId: "doc_1",
      runId: "run_1",
      scheduleId: "sched_1",
      taskId: "task_1",
      contextSource: "ctx_1",
      contextSnapshotId: "snap_1",
      parentRevision: "rev_1",
      payloadRef: "payload_1",
      triggerId: "trig_1",
      checkpointId: "chk_1",
      memberId: "member_1",
      targetActor: "agent_target",
      policyDecisionEventId: "policy_1",
      hookEventId: "hook_1",
      warRoomEventId: "war_1",
      catalogEntryId: "catalog_1",
      installId: "install_1",
      bindingId: "binding_1",
      acpSessionId: "acp_1",
      untouched: "custom_flag"
    });

    expect(flags).toMatchObject({
      workspace: "resolved:ws_demo",
      project: "resolved:proj_serai",
      actor: "resolved:agent_codex",
      session: "resolved:sess_demo",
      resourceId: "resolved:res_1",
      documentId: "resolved:doc_1",
      runId: "resolved:run_1",
      scheduleId: "resolved:sched_1",
      taskId: "resolved:task_1",
      contextSource: "resolved:ctx_1",
      contextSnapshotId: "resolved:snap_1",
      parentRevision: "resolved:rev_1",
      payloadRef: "resolved:payload_1",
      triggerId: "resolved:trig_1",
      checkpointId: "resolved:chk_1",
      memberId: "resolved:member_1",
      targetActor: "resolved:agent_target",
      policyDecisionEventId: "resolved:policy_1",
      hookEventId: "resolved:hook_1",
      warRoomEventId: "resolved:war_1",
      catalogEntryId: "resolved:catalog_1",
      installId: "resolved:install_1",
      bindingId: "resolved:binding_1",
      acpSessionId: "resolved:acp_1",
      untouched: "custom_flag"
    });
    expect(seen).toEqual([
      "ws_demo",
      "proj_serai",
      "agent_codex",
      "sess_demo",
      "res_1",
      "doc_1",
      "run_1",
      "sched_1",
      "task_1",
      "ctx_1",
      "snap_1",
      "rev_1",
      "payload_1",
      "trig_1",
      "chk_1",
      "member_1",
      "agent_target",
      "policy_1",
      "hook_1",
      "war_1",
      "catalog_1",
      "install_1",
      "binding_1",
      "acp_1"
    ]);
  });

  it("leaves non-string known runtime fields and unknown flags unchanged", () => {
    runtimeStoreExtras.resolveRuntimeId = (value) => `resolved:${value}`;

    const flags = normalizeRuntimeFlags({
      workspace: 123,
      project: null,
      actor: undefined,
      limit: 10,
      json: true
    });

    expect(flags).toMatchObject({
      workspace: 123,
      project: null,
      actor: undefined,
      limit: 10,
      json: true
    });
  });

  it.each([
    ["explicit", "sess_explicit", "sess_ambient", "sess_claude", "thread_codex", "sess_codex", "sess_explicit"],
    ["blank explicit", "   ", "sess_ambient", "sess_claude", "thread_codex", "sess_codex", "sess_ambient"],
    ["ambient", undefined, "sess_ambient", "sess_claude", "thread_codex", "sess_codex", "sess_ambient"],
    ["nested Claude", undefined, undefined, "sess_claude", "thread_codex", "sess_codex", "sess_claude"],
    ["Codex thread", undefined, undefined, undefined, "thread_codex", "sess_codex", "thread_codex"],
    ["Codex session fallback", undefined, undefined, undefined, undefined, "sess_codex", "sess_codex"],
    ["blank host-native", undefined, undefined, "   ", "  ", " ", undefined],
    ["no session", undefined, undefined, undefined, undefined, undefined, undefined]
  ] as const)(
    "resolves %s with explicit > Serai > Claude > Codex thread > Codex session > none",
    (_label, explicit, ambient, claudeSession, codexThread, codexSession, expected) => {
      const env = {
        SERAI_SESSION_ID: ambient,
        CLAUDE_CODE_SESSION_ID: claudeSession,
        CODEX_THREAD_ID: codexThread,
        CODEX_SESSION_ID: codexSession
      };

      expect(resolveRuntimeSessionId(explicit, env)).toBe(expected);
      expect(normalizeRuntimeFlags({ session: explicit }, env).session).toBe(expected);
    }
  );

  it("uses explicit task/run ids ahead of fleet carriers and falls back to ambient ids when absent", () => {
    const env = {
      SERAI_SESSION_ID: "sess_ambient",
      SERAI_TASK_ID: "task_ambient",
      SERAI_RUN_ID: "run_ambient"
    };

    expect(normalizeRuntimeFlags({
      taskId: "task_explicit",
      runId: "run_explicit"
    }, env)).toMatchObject({
      session: "sess_ambient",
      taskId: "task_explicit",
      runId: "run_explicit"
    });
    expect(normalizeRuntimeFlags({ taskId: " ", runId: "" }, env)).toMatchObject({
      session: "sess_ambient",
      taskId: "task_ambient",
      runId: "run_ambient"
    });
    expect(normalizeRuntimeFlags({}, {})).toMatchObject({
      session: undefined,
      taskId: undefined,
      runId: undefined
    });
  });

  it("attributes a handler-backed mutation receipt to the ambient session", async () => {
    process.env.SERAI_SESSION_ID = "sess_ambient_dispatch";
    const store = new InMemoryHubStore(createDemoDataset());
    const flags = normalizeRuntimeFlags({
      surface: "codex",
      kind: "decision",
      title: "Ambient session mutation",
      summary: "Ambient session attribution must survive handler dispatch."
    });

    const result = handleWorklogCommand({
      command: "log",
      flags,
      runtimeStore: store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    }) as { entry: { sessionId?: string } };

    expect(result.entry.sessionId).toBe("sess_ambient_dispatch");
    expect(store.snapshot().receipts.at(-1)?.sessionId).toBe("sess_ambient_dispatch");
  });

  it("keeps an explicit session authoritative on handler-backed mutations", async () => {
    process.env.SERAI_SESSION_ID = "sess_ambient_dispatch";
    const store = new InMemoryHubStore(createDemoDataset());
    const flags = normalizeRuntimeFlags({
      surface: "codex",
      session: "sess_explicit_dispatch",
      kind: "decision",
      title: "Explicit session mutation",
      summary: "Explicit session attribution must beat the ambient session."
    });

    const result = handleWorklogCommand({
      command: "log",
      flags,
      runtimeStore: store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    }) as { entry: { sessionId?: string } };

    expect(result.entry.sessionId).toBe("sess_explicit_dispatch");
    expect(store.snapshot().receipts.at(-1)?.sessionId).toBe("sess_explicit_dispatch");
  });
});

describe("flagWasProvided wrappers", () => {
  it.each([
    [["node", "hub", "--surface", "codex"], true, false, false, false],
    [["node", "hub", "--project=proj_serai", "--workspace", "ws_demo"], false, true, true, false],
    [["node", "hub", "--actor=agent_codex"], false, false, false, true],
    [["node", "hub", "--surface-mode", "codex", "--workspace-mode=demo"], false, false, false, false]
  ] as const)(
    "detects explicit scope flags in argv %j",
    (argv, expectedSurface, expectedProject, expectedWorkspace, expectedActor) => {
      process.argv = [...argv];

      expect(surfaceFlagWasProvided()).toBe(expectedSurface);
      expect(projectFlagWasProvided()).toBe(expectedProject);
      expect(workspaceFlagWasProvided()).toBe(expectedWorkspace);
      expect(actorFlagWasProvided()).toBe(expectedActor);
    }
  );

  it.each([
    ["surface", surfaceFlagWasProvided],
    ["project", projectFlagWasProvided],
    ["workspace", workspaceFlagWasProvided],
    ["actor", actorFlagWasProvided]
  ] as const)("treats --%s as explicit only before the argv terminator", (name, wasProvided) => {
    for (const spelling of [`--${name}`, `--${name}=value`]) {
      process.argv = ["node", "hub", "status", spelling];
      expect(wasProvided()).toBe(true);

      process.argv = ["node", "hub", "status", "--", spelling];
      expect(wasProvided()).toBe(false);
    }
  });
});
