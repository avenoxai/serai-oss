import { describe, expect, it } from "vitest";

import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { requireFlags } from "../src/cli-required-flags.js";
import { handleDelegationCommand } from "../src/handlers/delegation.js";
import { handleDocumentsCommand } from "../src/handlers/documents.js";
import { handleWorklogCommand } from "../src/handlers/worklog.js";
import { scopeWiringReportToSurface, type WiringReport } from "../src/wire.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

function delegationInput(
  store: InMemoryHubStore,
  command: string,
  flags: Record<string, unknown>
) {
  return {
    command,
    flags,
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    argv: ["node", "hub", command],
    flushRuntimeStore: async () => {},
    refreshRuntimeStoreForPoll: async () => {}
  };
}

async function delegate(store: InMemoryHubStore, contracted = false): Promise<string> {
  const delegated = await handleDelegationCommand(delegationInput(store, "delegate", {
    content: "Exercise task completion contract drift.",
    surface: "codex",
    assignedActor: ACTOR,
    assignedSurface: "codex",
    ...(contracted
      ? {
          laneRole: "executor",
          laneClaims: "apps/cli/src/handlers/delegation.ts,apps/cli/test/contract-drift.test.ts"
        }
      : {})
  })) as { task: { id: string } };
  return delegated.task.id;
}

const diagnostics = [{
  status: "passed",
  command: "pnpm --filter @serai/cli exec vitest run test/contract-drift.test.ts",
  scope: "apps/cli/src/handlers/delegation.ts",
  evidenceRef: "apps/cli/test/contract-drift.test.ts"
}];

describe("requireFlags", () => {
  const specs = [
    { name: "kind", description: "--kind <decision|milestone|direction>" },
    { name: "title", description: "--title" },
    { name: "summary", description: "--summary" },
    { name: "content", description: "--content" }
  ];

  it("lists every missing flag in one error", () => {
    expect(() => requireFlags({}, specs, "hub log")).toThrow(
      "hub log requires: --kind <decision|milestone|direction>, --title, --summary, --content"
    );
  });

  it("lists only the remaining missing flags", () => {
    expect(() => requireFlags({ kind: "milestone", title: "Shipped" }, specs, "hub log")).toThrow(
      "hub log requires: --summary, --content"
    );
  });

  it("passes when every required flag is present", () => {
    expect(() => requireFlags({ kind: "milestone", title: "Shipped", summary: "Short", content: "Full" }, specs, "hub log")).not.toThrow();
  });
});

describe("task-complete contract teaching", () => {
  it("accepts --diagnostics and merges it into --result", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const taskId = await delegate(store);

    const completed = await handleDelegationCommand(delegationInput(store, "task-complete", {
      taskId,
      result: JSON.stringify({ summary: "done" }),
      diagnostics: JSON.stringify(diagnostics)
    })) as { task: { safeResult?: Record<string, unknown> } };

    expect(completed.task.safeResult).toMatchObject({ summary: "done", diagnostics });
  });

  it("keeps --result.diagnostics authoritative on conflict", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const taskId = await delegate(store);
    const resultDiagnostics = [{ ...diagnostics[0], command: "result wins" }];

    const completed = await handleDelegationCommand(delegationInput(store, "task-complete", {
      taskId,
      result: JSON.stringify({ summary: "done", diagnostics: resultDiagnostics }),
      diagnostics: JSON.stringify(diagnostics)
    })) as { task: { safeResult?: Record<string, unknown> } };

    expect(completed.task.safeResult?.diagnostics).toEqual(resultDiagnostics);
  });

  it("rejects malformed --diagnostics with shape and example guidance", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const taskId = await delegate(store);

    await expect(handleDelegationCommand(delegationInput(store, "task-complete", {
      taskId,
      result: JSON.stringify({ summary: "done" }),
      diagnostics: "{not-json"
    }))).rejects.toThrow(/--diagnostics must be a JSON array.*Example:/s);
  });

  it("adds a minimal --result example to fleet completion errors", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const taskId = await delegate(store, true);

    await expect(handleDelegationCommand(delegationInput(store, "task-complete", {
      taskId,
      result: JSON.stringify({ summary: "done" })
    }))).rejects.toThrow(/requires result fields:.*Example: --result '\{"summary":"done".*"verificationStatus":"passed"\}'/s);
  });

  it("tailors the minimal --result example to QA completion fields", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const delegated = await handleDelegationCommand(delegationInput(store, "delegate", {
      content: "Exercise QA completion guidance.",
      surface: "codex",
      assignedActor: ACTOR,
      assignedSurface: "codex",
      laneRole: "qa"
    })) as { task: { id: string } };

    await expect(handleDelegationCommand(delegationInput(store, "task-complete", {
      taskId: delegated.task.id,
      result: JSON.stringify({ summary: "done" })
    }))).rejects.toThrow(/Example: --result '\{"summary":"done","surfaceEvidence":\["scenario passed"\],"adversarialCases":\["invalid input rejected"\],"verificationStatus":"passed"\}'/);
  });

  it("adds the result example and task-claim recovery command to claim errors", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const taskId = await delegate(store);
    await handleDelegationCommand(delegationInput(store, "task-claim", { taskId }));

    // G225: the teaching is now VERB-SPECIFIC — the failing verb's own retry command carrying
    // --claimToken, not a bare `--result` fragment that a task-cancel caller could not use.
    // The invariant is unchanged: the error teaches both the retry shape and the re-claim path.
    await expect(handleDelegationCommand(delegationInput(store, "task-complete", {
      taskId,
      result: JSON.stringify({ summary: "done" })
    }))).rejects.toThrow(new RegExp(
      `Retry with: hub task-complete --taskId ${taskId} --claimToken <token> --result .*`
      + `re-claim with: hub task-claim --taskId ${taskId} --json \\(recovers tasks whose claim died with their process\\)`,
      "s"
    ));
  });
});

describe("hub log aggregate validation", () => {
  it("reports every absent authoring flag at once", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    expect(() => handleWorklogCommand({
      command: "log",
      flags: { surface: "codex" },
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR
    })).toThrow("hub log requires: --kind <decision|milestone|direction>, --title, --summary, --content");
  });
});

describe("doctor invoking-surface verdict", () => {
  it("proceeds with info when codex is healthy and only claude-code is broken", () => {
    const report: WiringReport = {
      homeDir: "/tmp/serai-home",
      surfaces: [
        { surface: "codex", wired: true, checks: [], missing: [], restartRequired: false },
        {
          surface: "claude-code",
          wired: false,
          checks: [{ name: "stop-hook", ok: false, detail: "missing" }],
          missing: ["stop-hook"],
          restartRequired: true,
          fix: "hub update --surfaces claude-code"
        }
      ],
      allWired: false,
      restartRequired: true,
      verdict: "stop"
    };

    const scoped = scopeWiringReportToSurface(report, "codex");

    expect(scoped.verdict).toBe("proceed-with-info");
    expect(scoped.allWired).toBe(false);
    expect(scoped.restartRequired).toBe(true);
    expect(scoped.informationalSurfaces).toEqual(["claude-code"]);
    expect(scoped.surfaces).toEqual(report.surfaces);
  });
});

describe("document line-read EOF overshoot", () => {
  async function createDocument(store: InMemoryHubStore): Promise<string> {
    const created = await handleDocumentsCommand({
      command: "document-create",
      flags: { surface: "codex", title: "Line fixture", content: "alpha\nbeta\ngamma" },
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR
    }) as { document: { id: string } };
    return created.document.id;
  }

  it("returns available lines and a note when endLine exceeds EOF", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const documentId = await createDocument(store);

    const result = await handleDocumentsCommand({
      command: "document-lines",
      flags: { surface: "codex", documentId, startLine: 2, endLine: 99 },
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR
    }) as { endLine: number; lines: Array<{ lineNumber: number; content: string }>; note?: string };

    expect(result.endLine).toBe(3);
    expect(result.lines).toEqual([
      { lineNumber: 2, content: "beta" },
      { lineNumber: 3, content: "gamma" }
    ]);
    expect(result.note).toMatch(/requested end line 99 exceeds EOF at line 3/i);
  });

  it("still rejects a startLine beyond EOF", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const documentId = await createDocument(store);

    await expect(handleDocumentsCommand({
      command: "document-lines",
      flags: { surface: "codex", documentId, startLine: 4, endLine: 99 },
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR
    })).rejects.toThrow(/positive 1-based start\/end lines|has 3 lines/i);
  });
});
