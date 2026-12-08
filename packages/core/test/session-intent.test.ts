import { describe, expect, it } from "vitest";
import {
  buildIntentAwareQuery,
  normalizeSessionIntent,
  readBoundSessionIntent,
  resolveSessionIntent,
  storedSessionIntentFromValue
} from "../src/session-intent.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import {
  assertDurableSessionBinding,
  persistSessionIntentState,
  setSessionIntentState as setSupabaseSessionIntentState
} from "../src/supabase/repositories/misc-leaves-2.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import type { AgentSession, ToolCallReceipt } from "../src/types.js";

// Obvious fake secret (never a real credential) that matches the openai-key redaction pattern.
const FAKE_SECRET = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";

describe("normalizeSessionIntent", () => {
  it("is deterministic: identical input yields identical hash and tokens", () => {
    const a = normalizeSessionIntent({ value: "Security Review of the auth module", source: "argument" });
    const b = normalizeSessionIntent({ value: "Security Review of the auth module", source: "argument" });
    expect(a).toEqual(b);
    expect(a.hash).toBe(b.hash);
    expect(a.tokens).toEqual(b.tokens);
  });

  it("produces a stable, prefixed sha256 hash", () => {
    const intent = normalizeSessionIntent({ value: "security review", source: "argument" });
    expect(intent.hash).toMatch(/^intent_[0-9a-f]{64}$/);
  });

  it("yields different hashes for different intent text", () => {
    const a = normalizeSessionIntent({ value: "security review", source: "argument" });
    const b = normalizeSessionIntent({ value: "docs only", source: "argument" });
    expect(a.hash).not.toBe(b.hash);
  });

  describe("inactive inputs", () => {
    it.each([
      ["undefined", undefined],
      ["null", null],
      ["empty", ""],
      ["spaces", "   "],
      ["whitespace", "\n\t  "]
    ])("is inactive for %s", (_label, value) => {
      const intent = normalizeSessionIntent({ value: value as string | null | undefined, source: "argument" });
      expect(intent.active).toBe(false);
      expect(intent.tokens).toEqual([]);
      expect(intent.tokensPreview).toEqual([]);
      expect(intent.hash).toBeUndefined();
      expect(intent.text).toBeUndefined();
      expect(intent.redacted).toBe(false);
    });
  });

  describe("redaction (D1)", () => {
    it("redacts a secret-looking value and keeps it out of text, tokens, and preview", () => {
      const intent = normalizeSessionIntent({ value: `audit the leak ${FAKE_SECRET} now`, source: "argument" });
      expect(intent.active).toBe(true);
      expect(intent.redacted).toBe(true);
      expect(intent.warning).toEqual({ severity: "warn", reason: "intent_redacted" });
      expect(intent.text).not.toContain(FAKE_SECRET);
      expect(intent.text).toContain("[REDACTED:openai-key]");
      expect(intent.tokens.some((token) => token.includes("sk-"))).toBe(false);
      expect(intent.tokens).not.toContain("redacted");
      expect(intent.tokens).toContain("audit");
    });

    it("is inactive when the value is entirely a secret (all-redacted)", () => {
      const intent = normalizeSessionIntent({ value: FAKE_SECRET, source: "argument" });
      expect(intent.active).toBe(false);
      expect(intent.redacted).toBe(true);
      expect(intent.warning?.reason).toBe("intent_redacted");
      expect(intent.tokens).toEqual([]);
      expect(intent.hash).toBeUndefined();
    });
  });

  describe("tokenization", () => {
    it("lowercases and de-duplicates tokens", () => {
      const intent = normalizeSessionIntent({ value: "Security SECURITY security review", source: "argument" });
      expect(intent.tokens.filter((token) => token === "security")).toHaveLength(1);
      expect(intent.tokens).toEqual(["security", "review"]);
    });

    it("drops tokens shorter than 3 characters but keeps the intent active", () => {
      const intent = normalizeSessionIntent({ value: "go ci review", source: "argument" });
      expect(intent.active).toBe(true);
      expect(intent.tokens).toEqual(["review"]);
      expect(intent.text).toBe("go ci review");
    });

    it("preserves path-like, ADR-like, and UUID-like anchors as whole tokens", () => {
      const uuid = "3f1a2b3c-4d5e-1f2a-8b3c-4d5e6f7a8b9c";
      const intent = normalizeSessionIntent({
        value: `debug src/context/frame.ts and ADR-014 ${uuid}`,
        source: "argument"
      });
      expect(intent.tokens).toContain("src/context/frame.ts");
      expect(intent.tokens).toContain("adr-014");
      expect(intent.tokens).toContain(uuid);
    });
  });

  describe("caps", () => {
    it("caps sanitized text at 240 characters", () => {
      const intent = normalizeSessionIntent({ value: "review ".repeat(80), source: "argument" });
      expect(intent.text!.length).toBeLessThanOrEqual(240);
    });

    it("caps tokens at 32 and preview at 8", () => {
      const many = Array.from({ length: 60 }, (_, index) => `tok${index}`).join(" ");
      const intent = normalizeSessionIntent({ value: many, source: "argument" });
      expect(intent.tokens.length).toBeLessThanOrEqual(32);
      expect(intent.tokensPreview).toHaveLength(8);
      expect(intent.tokensPreview).toEqual(intent.tokens.slice(0, 8));
    });
  });

  it("records the activation source", () => {
    expect(normalizeSessionIntent({ value: "x", source: "argument" }).activeBy).toBe("argument");
    expect(normalizeSessionIntent({ value: "x", source: "session-state" }).activeBy).toBe("session-state");
  });
});

describe("resolveSessionIntent", () => {
  it("activates from an explicit sessionIntent argument", () => {
    const intent = resolveSessionIntent({ sessionIntent: "docs only" });
    expect(intent.active).toBe(true);
    expect(intent.activeBy).toBe("argument");
  });

  it("is inactive for null or omitted sessionIntent", () => {
    expect(resolveSessionIntent({ sessionIntent: null }).active).toBe(false);
    expect(resolveSessionIntent({ sessionIntent: undefined }).active).toBe(false);
    expect(resolveSessionIntent({}).active).toBe(false);
  });

  it("honors an explicit activation source from the input", () => {
    expect(resolveSessionIntent({ sessionIntent: "docs only", sessionIntentSource: "session-state" }).activeBy).toBe("session-state");
  });
});

describe("buildIntentAwareQuery", () => {
  it("returns the query byte-identical when intent is inactive", () => {
    const inactive = normalizeSessionIntent({ value: "", source: "argument" });
    expect(buildIntentAwareQuery("base query", inactive)).toBe("base query");
  });

  it("appends the sanitized intent text on a new line", () => {
    const active = normalizeSessionIntent({ value: "security review", source: "argument" });
    expect(buildIntentAwareQuery("base query", active)).toBe("base query\nsecurity review");
  });

  it("strips redaction markers from the query text", () => {
    const redacted = normalizeSessionIntent({ value: `leak ${FAKE_SECRET}`, source: "argument" });
    const query = buildIntentAwareQuery("base", redacted);
    expect(query).not.toContain("REDACTED");
    expect(query).toContain("leak");
  });
});

describe("readBoundSessionIntent (tenant-scoped read-fallback)", () => {
  function session(overrides: Partial<AgentSession> & Pick<AgentSession, "id" | "workspaceId" | "actorId">): AgentSession {
    return {
      scope: "global",
      state: { intent: { text: "security review", hash: "sha256:abc", tokens: ["security", "review"], updatedAt: "2026-05-20T12:00:00.000Z" } },
      createdAt: "2026-05-20T12:00:00.000Z",
      updatedAt: "2026-05-20T12:00:00.000Z",
      ...overrides
    };
  }
  const sessions = [session({
    id: "sess_a",
    workspaceId: "ws_a",
    projectId: "proj_a",
    scope: "project",
    actorId: "agent_a"
  })];

  it("returns the bound intent for a matching id + workspace + project + actor", () => {
    const intent = readBoundSessionIntent(sessions, "sess_a", {
      workspaceId: "ws_a",
      projectId: "proj_a",
      actorId: "agent_a"
    });
    expect(intent?.text).toBe("security review");
    expect(intent?.tokens).toEqual(["security", "review"]);
  });

  it("returns undefined for an undefined or unknown sessionId", () => {
    const scope = { workspaceId: "ws_a", projectId: "proj_a", actorId: "agent_a" };
    expect(readBoundSessionIntent(sessions, undefined, scope)).toBeUndefined();
    expect(readBoundSessionIntent(sessions, "sess_unknown", scope)).toBeUndefined();
  });

  it("does NOT leak a session's intent to a different workspace (same id)", () => {
    expect(readBoundSessionIntent(sessions, "sess_a", {
      workspaceId: "ws_b",
      projectId: "proj_a",
      actorId: "agent_a"
    })).toBeUndefined();
  });

  it("does NOT leak a session's intent to a sibling project or global scope", () => {
    expect(readBoundSessionIntent(sessions, "sess_a", {
      workspaceId: "ws_a",
      projectId: "proj_b",
      actorId: "agent_a"
    })).toBeUndefined();
    expect(readBoundSessionIntent(sessions, "sess_a", {
      workspaceId: "ws_a",
      actorId: "agent_a"
    })).toBeUndefined();
  });

  it("does NOT leak a session's intent to a different actor in the same project", () => {
    expect(readBoundSessionIntent(sessions, "sess_a", {
      workspaceId: "ws_a",
      projectId: "proj_a",
      actorId: "agent_b"
    })).toBeUndefined();
  });

  it("does not enforce the actor when scope.actorId is omitted but still enforces project scope", () => {
    expect(readBoundSessionIntent(sessions, "sess_a", {
      workspaceId: "ws_a",
      projectId: "proj_a"
    })?.text).toBe("security review");
  });

  it("allows a global session only in normalized global scope", () => {
    const globalSessions = [session({ id: "sess_global", workspaceId: "ws_a", actorId: "agent_a" })];
    expect(readBoundSessionIntent(globalSessions, "sess_global", {
      workspaceId: "ws_a",
      actorId: "agent_a"
    })?.text).toBe("security review");
    expect(readBoundSessionIntent(globalSessions, "sess_global", {
      workspaceId: "ws_a",
      projectId: "proj_a",
      actorId: "agent_a"
    })).toBeUndefined();
  });

  it.each([
    { name: "no intent", state: {} },
    { name: "non-object intent", state: { intent: "security review" } },
    { name: "missing hash", state: { intent: { text: "x" } } }
  ])("returns undefined for a malformed state.intent ($name)", ({ state }) => {
    const malformed = [session({
      id: "sess_a",
      workspaceId: "ws_a",
      projectId: "proj_a",
      scope: "project",
      actorId: "agent_a",
      state
    })];
    expect(readBoundSessionIntent(malformed, "sess_a", {
      workspaceId: "ws_a",
      projectId: "proj_a",
      actorId: "agent_a"
    })).toBeUndefined();
  });
});

describe("session intent writers enforce normalized project scope", () => {
  const at = "2026-05-20T12:00:00.000Z";
  const transitions: Array<{ name: string; storedProjectId?: string; requestedProjectId?: string }> = [
    { name: "P1 to P2", storedProjectId: "proj_serai", requestedProjectId: "proj_avenoxos" },
    { name: "P2 to P1", storedProjectId: "proj_avenoxos", requestedProjectId: "proj_serai" },
    { name: "project to global", storedProjectId: "proj_serai" },
    { name: "global to project", requestedProjectId: "proj_serai" }
  ];

  function datasetWithScopedSession(projectId?: string) {
    const dataset = createDemoDataset();
    const bound = dataset.sessions.find((item) => item.id === "session_skeleton");
    if (!bound) throw new Error("Missing session fixture.");
    bound.projectId = projectId;
    bound.scope = projectId ? "project" : "global";
    bound.state = {
      ...bound.state,
      intent: storedSessionIntentFromValue("security review", at)
    };
    return dataset;
  }

  const durableIds = {
    session: "11111111-1111-4111-8111-111111111111",
    workspace: "22222222-2222-4222-8222-222222222222",
    projectA: "33333333-3333-4333-8333-333333333333",
    projectB: "44444444-4444-4444-8444-444444444444",
    actor: "55555555-5555-4555-8555-555555555555",
    owner: "66666666-6666-4666-8666-666666666666"
  } as const;

  function durableSessionHarness(projectId: string = durableIds.projectA) {
    const dataset = createDemoDataset();
    // Production refresh for project B omits project A's row entirely.
    dataset.sessions = [];
    let durableSession: Record<string, unknown> = {
      id: durableIds.session,
      workspace_id: durableIds.workspace,
      project_id: projectId,
      owner_id: durableIds.owner,
      scope: "project",
      agent_id: durableIds.actor,
      title: "project A durable session",
      state: {
        intent: storedSessionIntentFromValue("project A intent", at),
        unrelated: { checkpoint: 7, nested: ["keep", "byte-for-byte"] }
      },
      created_at: "2026-05-19T08:00:00.000Z",
      updated_at: "2026-05-19T09:00:00.000Z"
    };
    let sessionUpserts = 0;
    const client = {
      from(table: string) {
        const filters = new Map<string, unknown>();
        const builder = {
          select() {
            return builder;
          },
          eq(column: string, value: unknown) {
            filters.set(column, value);
            return builder;
          },
          maybeSingle() {
            return builder;
          },
          then(onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
            const matches = table === "sessions" && filters.get("id") === durableSession.id;
            return Promise.resolve({ data: matches ? structuredClone(durableSession) : null, error: null })
              .then(onFulfilled, onRejected);
          }
        };
        return builder;
      }
    };
    const context = {
      dataset,
      client,
      async resolveActorRefs(input: { workspaceId: string; projectId?: string; actorId: string }) {
        return { ...input, ownerId: durableIds.owner };
      },
      async upsert(table: string, row: Record<string, unknown>) {
        if (table !== "sessions") throw new Error(`Unexpected upsert table: ${table}`);
        sessionUpserts += 1;
        if (
          durableSession.workspace_id !== row.workspace_id ||
          durableSession.project_id !== row.project_id ||
          durableSession.agent_id !== row.agent_id
        ) {
          throw new Error("session workspace/project/agent ownership is immutable");
        }
        durableSession = { ...durableSession, ...structuredClone(row) };
      }
    } as unknown as SupabaseStoreContext;
    return {
      context,
      durable: () => structuredClone(durableSession),
      sessionUpserts: () => sessionUpserts
    };
  }

  it.each(transitions)("InMemoryHubStore rejects $name reuse without clobbering", ({ storedProjectId, requestedProjectId }) => {
    const store = new InMemoryHubStore(datasetWithScopedSession(storedProjectId));
    const before = structuredClone(store.snapshot().sessions.find((item) => item.id === "session_skeleton"));

    expect(() => store.setSessionIntentState({
      workspaceId: "ws_demo",
      projectId: requestedProjectId,
      actorId: "agent_codex",
      sessionId: "session_skeleton",
      intent: storedSessionIntentFromValue("replacement intent", at)
    })).toThrow(/different workspace\/actor\/project scope/);

    expect(store.snapshot().sessions.find((item) => item.id === "session_skeleton")).toEqual(before);
  });

  it.each(transitions)("Supabase writer rejects $name reuse without clobbering", ({ storedProjectId, requestedProjectId }) => {
    const dataset = datasetWithScopedSession(storedProjectId);
    const before = structuredClone(dataset.sessions.find((item) => item.id === "session_skeleton"));
    // The mismatch throws before the repository needs any persistence methods from its context.
    const context = { dataset } as unknown as SupabaseStoreContext;

    expect(() => setSupabaseSessionIntentState(context, {
      workspaceId: "ws_demo",
      projectId: requestedProjectId,
      actorId: "agent_codex",
      sessionId: "session_skeleton",
      intent: storedSessionIntentFromValue("replacement intent", at)
    })).toThrow(/different workspace\/actor\/project scope/);

    expect(dataset.sessions.find((item) => item.id === "session_skeleton")).toEqual(before);
  });

  it("rejects a hidden durable sibling before persistence and never records a false executed receipt", async () => {
    const harness = durableSessionHarness();
    const before = JSON.stringify(harness.durable());
    const queued: Array<() => Promise<void>> = [];
    const durableReceipts: ToolCallReceipt[] = [];
    const context = harness.context as SupabaseStoreContext;
    context.enqueue = (action) => {
      queued.push(action);
      return queued.length;
    };
    context.appendReceipt = (receipt) => {
      context.enqueue(async () => {
        await assertDurableSessionBinding(context, {
          sessionId: durableIds.session,
          workspaceId: durableIds.workspace,
          projectId: durableIds.projectB,
          actorId: durableIds.actor
        });
        durableReceipts.push(receipt);
      });
      return receipt;
    };

    setSupabaseSessionIntentState(context, {
      workspaceId: durableIds.workspace,
      projectId: durableIds.projectB,
      actorId: durableIds.actor,
      sessionId: durableIds.session,
      intent: storedSessionIntentFromValue("project B replacement", at)
    });

    expect(context.dataset.sessions).toHaveLength(1);
    expect(queued).toHaveLength(2);
    const failures: unknown[] = [];
    for (const action of queued) {
      try {
        await action();
      } catch (error) {
        failures.push(error);
      }
    }
    expect(failures).toHaveLength(2);
    expect(failures.every((error) => /different workspace\/actor\/project scope/.test(String(error)))).toBe(true);
    expect(harness.sessionUpserts()).toBe(0);
    expect(durableReceipts).toEqual([]);
    expect(JSON.stringify(harness.durable())).toBe(before);
  });

  it("updates and clears same-scope durable intent without touching unrelated session state", async () => {
    const harness = durableSessionHarness(durableIds.projectB);
    const original = harness.durable();
    const originalState = original.state;
    if (!originalState || typeof originalState !== "object" || Array.isArray(originalState) || !("unrelated" in originalState)) {
      throw new Error("Expected durable session state with unrelated fixture data.");
    }
    const unrelatedState = originalState.unrelated;
    const nextIntent = storedSessionIntentFromValue("same-scope replacement", at);
    if (!nextIntent) throw new Error("Expected active intent fixture.");
    const session = {
      id: durableIds.session,
      workspaceId: durableIds.workspace,
      projectId: durableIds.projectB,
      scope: "project" as const,
      actorId: durableIds.actor,
      state: { intent: nextIntent },
      createdAt: String(original.created_at),
      updatedAt: at
    };

    await persistSessionIntentState(harness.context, session);
    expect(harness.durable()).toMatchObject({
      title: original.title,
      created_at: original.created_at,
      state: { intent: nextIntent, unrelated: unrelatedState }
    });

    await persistSessionIntentState(harness.context, { ...session, state: {} });
    expect(harness.durable()).toMatchObject({
      title: original.title,
      created_at: original.created_at,
      state: { unrelated: unrelatedState }
    });
    const clearedState = harness.durable().state;
    if (!clearedState || typeof clearedState !== "object" || Array.isArray(clearedState)) {
      throw new Error("Expected durable session state after clearing intent.");
    }
    expect("intent" in clearedState ? clearedState.intent : undefined).toBeUndefined();
    expect(harness.sessionUpserts()).toBe(2);
  });

  it("preserves same-project writes in both repository implementations", () => {
    const intent = storedSessionIntentFromValue("same project intent", at);
    if (!intent) throw new Error("Expected an active stored intent fixture.");

    const memoryStore = new InMemoryHubStore(datasetWithScopedSession("proj_serai"));
    const memoryResult = memoryStore.setSessionIntentState({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_skeleton",
      intent
    });
    expect(memoryResult.session.state.intent).toEqual(intent);

    const supabaseDataset = datasetWithScopedSession("proj_serai");
    // Named in-process test double: persistence is deliberately queued, not executed.
    const supabaseContext = {
      dataset: supabaseDataset,
      appendReceipt(receipt: ToolCallReceipt) {
        return receipt;
      },
      enqueue(_action: () => Promise<void>) {
        return 0;
      }
    } as unknown as SupabaseStoreContext;
    const supabaseResult = setSupabaseSessionIntentState(supabaseContext, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_skeleton",
      intent
    });
    expect(supabaseResult.session.state.intent).toEqual(intent);
  });
});
