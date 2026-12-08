import type { SupabaseClient } from "@supabase/supabase-js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import {
  InMemoryHubStore,
  JsonlHubStore
} from "../src/store.js";
import {
  createSupabaseStoreContext,
  SupabaseHubStore
} from "../src/supabase-store.js";
import { decideApproval as decideSupabaseApproval } from "../src/supabase/repositories/approvals.js";
import type { HubActor, HubDataset } from "../src/types.js";

type DecideInput = Parameters<InMemoryHubStore["decideApproval"]>[0];
type DecideResult = ReturnType<InMemoryHubStore["decideApproval"]>;

interface ApprovalDecisionBackend {
  decide(input: DecideInput): DecideResult;
  snapshot(): HubDataset;
}

const tempDirs = new Set<string>();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-05-19T10:00:00.000Z"));
});

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});

function makeOfflineSupabaseStore(dataset: HubDataset): SupabaseHubStore {
  function makeBuilder(): Record<string, unknown> {
    let single = false;
    const base: Record<string, unknown> = {
      maybeSingle: () => {
        single = true;
        return proxy;
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve({ data: single ? null : [], error: null }).then(onFulfilled, onRejected)
    };
    const proxy: Record<string, unknown> = new Proxy(base, {
      get(target, prop, receiver) {
        if (prop in target) return Reflect.get(target, prop, receiver);
        return () => proxy;
      }
    });
    return proxy;
  }

  return new SupabaseHubStore(dataset, {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client: { from: () => makeBuilder() } as unknown as SupabaseClient
  });
}

function seedApprovalDataset(): HubDataset {
  const dataset = createDemoDataset();
  const editorActor: HubActor = {
    id: "agent_editor",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    ownerId: "user_ayse",
    surface: "cli",
    label: "Editor Agent",
    runtimeFamily: "generic-agent",
    connectionMode: "cli",
    capabilities: ["context-read", "tool-routing", "receipt-write"],
    displayName: "Editor Agent"
  };
  dataset.actors.push(editorActor);
  return dataset;
}

function makeBackend(kind: "in-memory" | "supabase-repository"): ApprovalDecisionBackend {
  const dataset = seedApprovalDataset();
  if (kind === "in-memory") {
    const store = new InMemoryHubStore(dataset);
    return {
      decide: (input) => store.decideApproval(input),
      snapshot: () => store.snapshot()
    };
  }
  const store = makeOfflineSupabaseStore(dataset);
  const ctx = createSupabaseStoreContext(store);
  return {
    decide: (input) => decideSupabaseApproval(ctx, input),
    snapshot: () => ctx.dataset
  };
}

function globalDecisionInput(overrides: Partial<DecideInput> = {}): DecideInput {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    approvalId: "approval_smartlead",
    decision: "approved",
    decidedBy: "user_avenox",
    reason: "Workspace-global approval decided from a project session.",
    ownerOverride: true,
    ...overrides
  };
}

describe.each(["in-memory", "supabase-repository"] as const)(
  "%s approval decisions",
  (kind) => {
    it("lets a project-scoped session decide a workspace-global approval", () => {
      const backend = makeBackend(kind);

      const result = backend.decide(globalDecisionInput());

      expect(result.approval).toMatchObject({
        id: "approval_smartlead",
        workspaceId: "ws_demo",
        status: "approved"
      });
      expect(result.approval.projectId).toBeUndefined();
      expect(result.receipt.projectId).toBe("proj_serai");
    });

    it("does not let a different project scope decide a project-scoped approval", () => {
      const backend = makeBackend(kind);

      expect(() => backend.decide({
        ...globalDecisionInput(),
        projectId: "proj_avenoxos",
        approvalId: "approval_github_push"
      })).toThrow("Approval decision principal does not belong to the current scope.");
      expect(backend.snapshot().approvals.find((item) => item.id === "approval_github_push")?.status)
        .toBe("pending");
    });

    it("does not let workspace-global scope decide a project-scoped approval", () => {
      const backend = makeBackend(kind);

      expect(() => backend.decide({
        ...globalDecisionInput(),
        projectId: undefined,
        approvalId: "approval_github_push"
      })).toThrow("Approval approval_github_push not found in scope.");
      expect(backend.snapshot().approvals.find((item) => item.id === "approval_github_push")?.status)
        .toBe("pending");
    });

    it("lets the owning project scope decide a project-scoped approval", () => {
      const backend = makeBackend(kind);

      const result = backend.decide({
        ...globalDecisionInput(),
        approvalId: "approval_github_push"
      });

      expect(result.approval).toMatchObject({
        id: "approval_github_push",
        projectId: "proj_serai",
        status: "approved"
      });
    });

    it.each([
      ["agent_readonly", "user_reader", "viewer"],
      ["agent_editor", "user_ayse", "editor"]
    ] as const)("still rejects %s owned by %s with the %s role", (actorId, decidedBy, role) => {
      const backend = makeBackend(kind);

      expect(() => backend.decide(globalDecisionInput({
        actorId,
        decidedBy,
        ownerOverride: undefined
      }))).toThrow(`Approval decisions require an owner or admin actor; got ${role}.`);
      expect(backend.snapshot().approvals.find((item) => item.id === "approval_smartlead")?.status)
        .toBe("pending");
    });
  }
);

it("applies the same global-scope decision semantics through the JSONL backend", () => {
  const dir = mkdtempSync(join(tmpdir(), "serai-global-approval-jsonl-"));
  tempDirs.add(dir);
  const store = new JsonlHubStore(seedApprovalDataset(), join(dir, "events.jsonl"));

  const result = store.decideApproval(globalDecisionInput());

  expect(result.approval).toMatchObject({
    id: "approval_smartlead",
    workspaceId: "ws_demo",
    status: "approved"
  });
  expect(result.approval.projectId).toBeUndefined();
});
