import { describe, expect, it, vi } from "vitest";

import {
  createApprovalPlan,
  createDemoDataset,
  InMemoryHubStore,
  invokeToolThroughHub,
  Mem0ProviderError,
  type ContextBundleInput,
  type ContextFrameV1,
  type MemoryMode
} from "@serai/core";
import { commandVariantFor } from "../src/dispatch/helpers.js";
import { printHumanForCommand } from "../src/dispatch/print-human.js";
import { handleMem0Command } from "../src/handlers/mem0.js";
import {
  handleMemoryCommand,
  MEMORY_EVIDENCE_HINTS,
  withMemoryEvidenceHint,
  type MemoryCommandInput
} from "../src/handlers/memory.js";
import { handleSessionCommand } from "../src/handlers/session.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

function input(overrides: Partial<MemoryCommandInput> = {}): MemoryCommandInput {
  const { flags: overrideFlags, ...rest } = overrides;
  return {
    command: "memory:list",
    argv: ["memory", "list"],
    flags: { ...(overrideFlags ?? {}) },
    runtimeStore: new InMemoryHubStore(createDemoDataset()),
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    invokeGovernedCliTool: vi.fn(async () => ({ accepted: true })),
    ...rest
  };
}

describe("handleMemoryCommand", () => {
  it("routes memory subverbs without changing the flat compatibility label", () => {
    expect(commandVariantFor("memory", ["memory", "record"])).toBe("memory:record");
    expect(commandVariantFor("memory", ["memory", "search"])).toBe("memory:search");
    expect(commandVariantFor("memory", ["memory", "list"])).toBe("memory:list");
    expect(commandVariantFor("memory", ["memory", "delete", "mem_1"])).toBe("memory:delete");
    expect(commandVariantFor("memory", ["memory", "--namespace", "dogfood"])).toBe("memory");
  });

  it("keeps flat memory as record and supports memory record", async () => {
    const invoke = vi.fn(async () => ({
      accepted: true,
      landing: "hub store; embedded: async; visibility: seat-private"
    }));

    await handleMemoryCommand(input({
      command: "memory",
      argv: ["memory"],
      flags: {
        namespace: "dogfood",
        subject: "flat",
        content: "flat record content",
        idempotencyKey: "memory-flat",
        sourceReceipt: "receipt_context",
        rationale: "Flat CLI write."
      },
      invokeGovernedCliTool: invoke
    }));
    await handleMemoryCommand(input({
      command: "memory:record",
      argv: ["memory", "record"],
      flags: {
        namespace: "dogfood",
        subject: "nested",
        content: "nested record content",
        confidence: "0.8",
        idempotencyKey: "memory-nested",
        sourceReceipt: "receipt_context",
        rationale: "Nested CLI write."
      },
      invokeGovernedCliTool: invoke
    }));

    expect(invoke).toHaveBeenNthCalledWith(1, "hub.record_memory", {
      operation: "ADD",
      candidate: expect.objectContaining({
        namespace: "dogfood",
        subject: "flat",
        content: "flat record content",
        confidence: 0.72,
        audience: { audience: "seat-private", seatOwnerId: "user_avenox" }
      }),
      priors: [],
      sourceReceiptIds: ["receipt_context"],
      rationale: "Flat CLI write."
    });
    expect(invoke).toHaveBeenNthCalledWith(2, "hub.record_memory", {
      operation: "ADD",
      candidate: expect.objectContaining({
        namespace: "dogfood",
        subject: "nested",
        content: "nested record content",
        confidence: 0.8,
        audience: { audience: "seat-private", seatOwnerId: "user_avenox" }
      }),
      priors: [],
      sourceReceiptIds: ["receipt_context"],
      rationale: "Nested CLI write."
    });
  });

  it("names --stableEntityRef when its value is not parseable JSON", async () => {
    const invoke = vi.fn();
    await expect(handleMemoryCommand(input({
      command: "memory:record",
      argv: ["memory", "record"],
      flags: {
        namespace: "dogfood",
        subject: "ref",
        content: "ref content",
        idempotencyKey: "memory-ref",
        sourceReceipt: "receipt_context",
        stableEntityRef: "not-json"
      },
      invokeGovernedCliTool: invoke
    }))).rejects.toThrow(/^--stableEntityRef must be JSON: \{"kind":"\.\.\.","id":"\.\.\."\}\.$/);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("requires explicit fields for memory record", async () => {
    await expect(handleMemoryCommand(input({
      command: "memory:record",
      argv: ["memory", "record"],
      flags: {
        namespace: "dogfood",
        idempotencyKey: "missing-candidate",
        sourceReceipt: "receipt_context"
      }
    }))).rejects.toThrow(/^memory record ADD\/UPDATE requires --subject\. memory record ADD\/UPDATE requires --content\.$/);
  });

  // A refusal names the inputs that are missing and no others.
  it.each(["namespace", "subject", "content"] as const)("names only --%s when it alone is missing or empty", async (missing) => {
    const invokeGovernedCliTool = vi.fn();
    for (const absent of [undefined, ""]) {
      await expect(handleMemoryCommand(input({
        command: "memory:record",
        argv: ["memory", "record"],
        flags: {
          namespace: "dogfood",
          subject: "subject",
          content: "content",
          [missing]: absent,
          idempotencyKey: "one-missing",
          sourceReceipt: "receipt_context"
        },
        invokeGovernedCliTool
      }))).rejects.toThrow(new RegExp(`^memory record ADD/UPDATE requires --${missing}\\.$`));
    }
    expect(invokeGovernedCliTool).not.toHaveBeenCalled();
  });

  // The handler repeats the preflight's requirements for callers that reach it directly. It must
  // name every missing input in one refusal, in the preflight's order, and never invoke the tool.
  it.each([
    {
      name: "memory record ADD with nothing",
      command: "memory:record" as const,
      argv: ["memory", "record"],
      flags: {},
      message: "memory mutation requires --idempotencyKey. memory mutation requires --sourceReceipt evidence. " +
        "memory record ADD/UPDATE requires --namespace. memory record ADD/UPDATE requires --subject. " +
        "memory record ADD/UPDATE requires --content."
    },
    {
      name: "memory record UPDATE with nothing",
      command: "memory:record" as const,
      argv: ["memory", "record", "--operation", "UPDATE"],
      flags: { operation: "UPDATE" },
      message: "memory mutation requires --idempotencyKey. memory mutation requires --sourceReceipt evidence. " +
        "memory record ADD/UPDATE requires --namespace. memory record ADD/UPDATE requires --subject. " +
        "memory record ADD/UPDATE requires --content. " +
        "memory record UPDATE/DELETE requires --memoryPriors with at least one prior."
    },
    {
      name: "memory record DELETE with only a key",
      command: "memory:record" as const,
      argv: ["memory", "record", "--operation", "DELETE"],
      flags: { operation: "DELETE", idempotencyKey: "delete-only-key" },
      message: "memory mutation requires --sourceReceipt evidence. " +
        "memory record UPDATE/DELETE requires --memoryPriors with at least one prior."
    },
    {
      name: "flat memory with nothing (candidate fields keep their defaults)",
      command: "memory" as const,
      argv: ["memory"],
      flags: {},
      message: "memory mutation requires --idempotencyKey. memory mutation requires --sourceReceipt evidence."
    },
    {
      name: "evidence that parses to no receipt ids",
      command: "memory:record" as const,
      argv: ["memory", "record"],
      flags: { sourceReceipt: " , ", subject: "s", content: "c" },
      message: "memory mutation requires --idempotencyKey. memory mutation requires --sourceReceipt evidence. " +
        "memory record ADD/UPDATE requires --namespace."
    },
    {
      name: "memory delete with nothing",
      command: "memory:delete" as const,
      argv: ["memory", "delete"],
      flags: {},
      message: "memory delete requires a memory id: `hub memory delete <id> [--reason ...]`. " +
        "memory mutation requires --idempotencyKey. memory delete requires --expectedRevision. " +
        "memory mutation requires --sourceReceipt evidence."
    },
    {
      name: "memory delete with an id but no revision or evidence",
      command: "memory:delete" as const,
      argv: ["memory", "delete", "mem_fixture"],
      flags: { idempotencyKey: "delete-partial", expectedRevision: "0" },
      message: "memory delete requires --expectedRevision. memory mutation requires --sourceReceipt evidence."
    }
  ])("reports every missing input in one refusal: $name", async ({ command, argv, flags, message }) => {
    const invoke = vi.fn(async () => ({ accepted: true }));
    const outcome = await handleMemoryCommand(input({ command, argv, flags, invokeGovernedCliTool: invoke }))
      .then(() => undefined, (error: unknown) => error);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toBe(message);
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "idempotency key",
      command: "memory:record" as const,
      argv: ["memory", "record"],
      flags: { namespace: "n", subject: "s", content: "c", sourceReceipt: "receipt_context" },
      message: "memory mutation requires --idempotencyKey."
    },
    {
      name: "evidence",
      command: "memory:record" as const,
      argv: ["memory", "record"],
      flags: { namespace: "n", subject: "s", content: "c", idempotencyKey: "one-missing" },
      message: "memory mutation requires --sourceReceipt evidence."
    },
    {
      name: "an empty priors array on UPDATE",
      command: "memory:record" as const,
      argv: ["memory", "record", "--operation", "UPDATE"],
      flags: {
        operation: "UPDATE", namespace: "n", subject: "s", content: "c", memoryPriors: "[]",
        idempotencyKey: "one-missing", sourceReceipt: "receipt_context"
      },
      message: "memory record UPDATE/DELETE requires --memoryPriors with at least one prior."
    },
    {
      name: "delete revision",
      command: "memory:delete" as const,
      argv: ["memory", "delete", "mem_fixture"],
      flags: { idempotencyKey: "one-missing", sourceReceipt: "receipt_context" },
      message: "memory delete requires --expectedRevision."
    }
  ])("keeps the single-requirement message when only the $name is missing", async ({ command, argv, flags, message }) => {
    const outcome = await handleMemoryCommand(input({ command, argv, flags }))
      .then(() => undefined, (error: unknown) => error);
    expect((outcome as Error).message).toBe(message);
  });

  it.each([
    ["NOOP", { sourceReceipt: "receipt_context", idempotencyKey: "noop" }, []],
    [
      "DELETE",
      {
        memoryPriors: '[{"id":"memory_prior","expectedRevision":1,"relation":"supersedes"}]',
        sourceReceipt: "receipt_context",
        idempotencyKey: "delete"
      },
      [{ id: "memory_prior", expectedRevision: 1, relation: "supersedes" }]
    ]
  ] as const)("forwards %s without dummy candidate content", async (operation, operationFlags, priors) => {
    const invoke = vi.fn(async () => ({ accepted: true }));
    await handleMemoryCommand(input({
      command: "memory:record",
      argv: ["memory", "record", "--operation", operation],
      flags: { operation, ...operationFlags },
      invokeGovernedCliTool: invoke
    }));

    expect(invoke).toHaveBeenCalledWith("hub.record_memory", {
      operation,
      candidate: undefined,
      priors,
      sourceReceiptIds: ["receipt_context"],
      rationale: "Explicit CLI memory reconciliation."
    });
  });

  it.each([
    ["UPDATE", { namespace: "agent", subject: "deploy", content: "new gate" }, /requires --memoryPriors/i],
    ["DELETE", {}, /requires --memoryPriors/i],
    ["UPSERT", {}, /Unknown memory operation/i]
  ] as const)("rejects invalid %s proposal input before governed invocation", async (operation, operationFlags, message) => {
    const invoke = vi.fn(async () => ({ accepted: true }));
    await expect(handleMemoryCommand(input({
      command: "memory:record",
      argv: ["memory", "record", "--operation", operation],
      flags: {
        operation,
        ...operationFlags,
        sourceReceipt: "receipt_context",
        idempotencyKey: `invalid-${operation.toLowerCase()}`
      },
      invokeGovernedCliTool: invoke
    }))).rejects.toThrow(message);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("searches fresh hub memories and returns an honest empty result", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    runtimeStore.recordMemory({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      namespace: "dogfood",
      subject: "fresh probe",
      content: "marker quorum-sampler-echo-42"
    });

    const found = await handleMemoryCommand(input({
      command: "memory:search",
      argv: ["memory", "search"],
      flags: { query: "quorum-sampler-echo-42", limit: "5" },
      runtimeStore
    })) as { store: string; memories: Array<{ subject: string }> };
    expect(found.store).toBe("hub");
    expect(found.memories).toEqual(expect.arrayContaining([
      expect.objectContaining({ subject: "fresh probe" })
    ]));

    const empty = await handleMemoryCommand(input({
      command: "memory:search",
      argv: ["memory", "search"],
      flags: { query: "definitely-absent-memory-marker" },
      runtimeStore
    }));
    expect(empty).toEqual({ store: "hub", memories: [] });
  });

  it("forwards hub context --query into retrieval so a fresh exact marker surfaces", async () => {
    const dataset = createDemoDataset();
    dataset.memories = [];
    dataset.resourceMarkings = dataset.resourceMarkings.filter((item) => item.resourceKind !== "memory");
    const runtimeStore = new InMemoryHubStore(dataset);
    const memory = runtimeStore.recordMemory({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      namespace: "dogfood",
      subject: "context query regression",
      content: "fresh recall marker is quorum-sampler-echo-42"
    }).memory;
    let receivedInput: ContextBundleInput | undefined;

    const result = await handleSessionCommand({
      command: "context",
      flags: {
        surface: "codex",
        lifecycle: "session-start",
        limit: 8,
        query: "quorum-sampler-echo-42"
      },
      runtimeStore,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      scope: {},
      getRuntimeContext: async (contextInput) => {
        receivedInput = contextInput;
        return runtimeStore.getContext(contextInput);
      },
      buildContextWithExternalMemory: async (contextInput) => runtimeStore.getContext(contextInput),
      parseKnownFacetHashes: () => undefined,
      memoryModeFromFlag: () => "mem0" as MemoryMode,
      evaluateHookWithExternalAntiPatterns: async () => {
        throw new Error("unexpected hook evaluation");
      },
      loadSkillReflectionHandler: async () => undefined,
      persistSkillForgeObservation: () => {},
      persistHarnessDecision: async () => {}
    }) as ContextFrameV1;

    expect(receivedInput?.taskHint).toBe("quorum-sampler-echo-42");
    expect(receivedInput?.framePurpose).toBe("reanchor");
    expect(result.retrieval.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceKind: "memories", sourceId: memory.id })
    ]));
  });

  it("labels mem0-search as provider-only and points hub recall to memory search", async () => {
    const result = await handleMem0Command({
      command: "mem0-search",
      flags: { surface: "codex", query: "quorum-sampler-echo-42", memoryMode: "wiki", limit: 5 },
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR
    });

    expect(result).toEqual(expect.objectContaining({
      note: "searches the mem0 provider; hub memories are searched by 'hub memory search'"
    }));
  });

  describe("mem0-search provider failures (SP-04 read projection)", () => {
    async function searchFailingWith(error: unknown) {
      // The demo connection's `vault://mem0/ws_demo/agent_codex` ref falls back to the host env
      // key; an obvious fake keeps the path credentialed without touching real custody.
      vi.stubEnv("SERAI_MEM0_API_KEY", "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx");
      try {
        return await handleMem0Command({
          command: "mem0-search",
          flags: { surface: "codex", query: "sp04 probe", memoryMode: "mem0", limit: 5 },
          runtimeStore: new InMemoryHubStore(createDemoDataset()),
          workspaceId: WS,
          projectId: PROJECT,
          actorId: ACTOR,
          fetchMem0SearchHits: async () => { throw error; }
        }) as { memories: unknown[]; diagnostic: Record<string, unknown> };
      } finally {
        vi.unstubAllEnvs();
      }
    }

    it.each([
      ["timeout", false],
      ["quota-exceeded", true],
      ["rate-limited", true],
      ["provider-error", false]
    ] as const)("reports %s as the typed reason with the MCP retry policy, never provider prose", async (reason, doNotRetry) => {
      const result = await searchFailingWith(new Mem0ProviderError(reason));
      expect(result.memories).toEqual([]);
      // A read dispatches no write, so its policy is the not-sent one on either surface.
      expect(result.diagnostic).toMatchObject({
        enabled: true,
        status: "degraded",
        reason,
        retryable: !doNotRetry,
        doNotRetrySameRoute: doNotRetry
      });
      expect(String(result.diagnostic.reason)).not.toMatch(/storage is not confirmed/);
    });

    it("does not reflect a raw thrown provider message into the reason", async () => {
      const result = await searchFailingWith(new Error("upstream said: private detail https://private.invalid"));
      expect(result.diagnostic).toMatchObject({ status: "degraded", reason: "provider-error" });
      expect(JSON.stringify(result.diagnostic)).not.toContain("private");
    });

    it("keeps a missing host transport distinct from a provider failure", async () => {
      vi.stubEnv("SERAI_MEM0_API_KEY", "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx");
      try {
        const result = await handleMem0Command({
          command: "mem0-search",
          flags: { surface: "codex", query: "sp04 probe", memoryMode: "mem0", limit: 5 },
          runtimeStore: new InMemoryHubStore(createDemoDataset()),
          workspaceId: WS,
          projectId: PROJECT,
          actorId: ACTOR
        }) as { diagnostic: Record<string, unknown> };
        expect(result.diagnostic).toEqual({ enabled: true, status: "degraded", reason: "mem0 search helper unavailable" });
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it("labels search and list when memory hydration degraded", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset()) as InMemoryHubStore & {
      lastHydrationDegrade?: { facets: string[]; reason?: string };
    };
    runtimeStore.lastHydrationDegrade = { facets: ["memory"], reason: "refresh timed out" };

    const searched = await handleMemoryCommand(input({
      command: "memory:search",
      argv: ["memory", "search"],
      flags: { query: "nothing" },
      runtimeStore
    })) as { degraded?: { store: string; facets: string[]; reason: string } };
    const listed = await handleMemoryCommand(input({
      command: "memory:list",
      argv: ["memory", "list"],
      runtimeStore
    })) as { degraded?: { store: string; facets: string[]; reason: string } };

    expect(searched.degraded).toEqual(expect.objectContaining({
      store: "hub",
      facets: ["memory"],
      reason: "refresh timed out"
    }));
    expect(listed.degraded).toEqual(expect.objectContaining({
      store: "hub",
      facets: ["memory"]
    }));
  });

  it("lists every readable namespace when the CLI namespace default was not explicitly passed", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-10T13:00:00.000Z"));
    try {
      const dataset = createDemoDataset();
      dataset.memories = [];
      dataset.resourceMarkings = dataset.resourceMarkings.filter((item) => item.resourceKind !== "memory");
      const runtimeStore = new InMemoryHubStore(dataset);
      const privateMemory = runtimeStore.recordMemory({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        namespace: "agent.note",
        subject: "private note",
        content: "private memory content"
      }).memory;
      vi.advanceTimersByTime(1_000);
      const projectMemory = runtimeStore.recordMemory({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        namespace: "repo.gotcha",
        subject: "project note",
        content: "project memory content"
      }).memory;
      runtimeStore.markResourceAudience({
        workspaceId: WS,
        projectId: PROJECT,
        resourceKind: "memory",
        resourceId: projectMemory.id,
        audience: "project-shared"
      });
      vi.advanceTimersByTime(1_000);
      const workspaceMemory = runtimeStore.recordMemory({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        namespace: "project.decision",
        subject: "workspace note",
        content: "workspace memory content"
      }).memory;
      runtimeStore.markResourceAudience({
        workspaceId: WS,
        projectId: PROJECT,
        resourceKind: "memory",
        resourceId: workspaceMemory.id,
        audience: "workspace-shared"
      });

      const listed = await handleMemoryCommand(input({
        command: "memory:list",
        argv: ["memory", "list", "--limit", "10"],
        // Oclif injects this global default even though --namespace is absent from argv.
        flags: { namespace: "agent.note", limit: 10 },
        runtimeStore
      })) as { memories: Array<{ id: string }> };

      expect(listed.memories.map((item) => item.id)).toEqual([
        workspaceMemory.id,
        projectMemory.id,
        privateMemory.id
      ]);

      for (const argv of [
        ["memory", "list", "--namespace", "repo.gotcha"],
        ["memory", "list", "--namespace=repo.gotcha"]
      ]) {
        const filtered = await handleMemoryCommand(input({
          command: "memory:list",
          argv,
          flags: { namespace: "repo.gotcha", limit: 10 },
          runtimeStore
        })) as { memories: Array<{ id: string }> };
        expect(filtered.memories.map((item) => item.id)).toEqual([projectMemory.id]);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists newest-first and forwards a revision-checked tombstone proposal", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-10T13:00:00.000Z"));
    try {
      const runtimeStore = new InMemoryHubStore(createDemoDataset());
      const first = runtimeStore.recordMemory({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        namespace: "dogfood",
        subject: "first CLI memory",
        content: "first lifecycle content"
      }).memory;
      vi.advanceTimersByTime(1_000);
      const second = runtimeStore.recordMemory({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        namespace: "dogfood",
        subject: "second CLI memory",
        content: "second lifecycle content"
      }).memory;

      const listed = await handleMemoryCommand(input({
        command: "memory:list",
        argv: ["memory", "list", "--namespace", "dogfood"],
        flags: { namespace: "dogfood", limit: "2" },
        runtimeStore
      })) as { memories: Array<{ id: string }> };
      expect(listed.memories.map((item) => item.id)).toEqual([second.id, first.id]);

      const invoke = vi.fn(async () => ({ accepted: true }));
      const deleted = await handleMemoryCommand(input({
        command: "memory:delete",
        argv: ["memory", "delete", second.id],
        flags: {
          reason: "obsolete",
          expectedRevision: 1,
          idempotencyKey: "memory-delete",
          sourceReceipt: "receipt_context"
        },
        runtimeStore,
        invokeGovernedCliTool: invoke
      }));
      expect(deleted).toEqual({ accepted: true });
      expect(invoke).toHaveBeenCalledWith("hub.record_memory", {
        operation: "DELETE",
        priors: [{ id: second.id, expectedRevision: 1, relation: "supersedes" }],
        sourceReceiptIds: ["receipt_context"],
        rationale: "obsolete"
      });
    } finally {
      vi.useRealTimers();
    }
  });

  // `hub memory:delete <id>` is the canonical colon spelling of `hub memory delete <id>`: oclif hands
  // the handler the raw argv, so the verb is ONE token there and the id sits at argv[1], not argv[2].
  // Reading argv[2] unconditionally made every colon-form delete refuse a present id.
  it.each([
    { shape: "spaced", argv: ["memory", "delete", "mem_colon_fixture", "--reason", "obsolete"] },
    { shape: "colon", argv: ["memory:delete", "mem_colon_fixture", "--reason", "obsolete"] }
  ])("reads the delete id from the $shape invocation shape", async ({ argv }) => {
    const invoke = vi.fn(async () => ({ accepted: true }));
    await handleMemoryCommand(input({
      command: "memory:delete",
      argv,
      flags: { reason: "obsolete", expectedRevision: 2, idempotencyKey: "memory-delete-shape", sourceReceipt: "receipt_context" },
      invokeGovernedCliTool: invoke
    }));
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("hub.record_memory", {
      operation: "DELETE",
      priors: [{ id: "mem_colon_fixture", expectedRevision: 2, relation: "supersedes" }],
      sourceReceiptIds: ["receipt_context"],
      rationale: "obsolete"
    });
  });

  it.each([
    { shape: "spaced", argv: ["memory", "delete", "--reason", "fixture"] },
    { shape: "colon", argv: ["memory:delete", "--reason", "fixture"] },
    { shape: "colon, verb only", argv: ["memory:delete"] }
  ])("never takes a flag or the verb itself as the delete id ($shape)", async ({ argv }) => {
    const invoke = vi.fn(async () => ({ accepted: true }));
    await expect(handleMemoryCommand(input({
      command: "memory:delete",
      argv,
      flags: { reason: "fixture", expectedRevision: 1, idempotencyKey: "memory-delete-missing", sourceReceipt: "receipt_context" },
      invokeGovernedCliTool: invoke
    }))).rejects.toThrow(/requires a memory id/);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("rejects missing queries, ids, and invalid limits", async () => {
    await expect(handleMemoryCommand(input({
      command: "memory:search",
      argv: ["memory", "search"]
    }))).rejects.toThrow(/requires --query/i);
    await expect(handleMemoryCommand(input({
      command: "memory:delete",
      argv: ["memory", "delete"]
    }))).rejects.toThrow(/requires a memory id/i);
    await expect(handleMemoryCommand(input({
      command: "memory:list",
      argv: ["memory", "list"],
      flags: { limit: "zero" }
    }))).rejects.toThrow(/--limit must be an integer/i);
  });
});

describe("memory evidence refusal hints", () => {
  const SESSION = "session_memory_evidence_hint";

  /**
   * Runs the flat write through the real governed router on a fresh demo store, the way index.ts
   * wires `invokeGovernedCliTool`, with an approval already decided for exactly this proposal so
   * the call reaches the evidence admission instead of stopping at `needs_approval`.
   */
  async function governedWrite(options: {
    sourceReceipt: string;
    projectId?: string;
    prepare?: (store: InMemoryHubStore) => void;
  }): Promise<Record<string, unknown>> {
    const store = new InMemoryHubStore(createDemoDataset());
    options.prepare?.(store);
    const scope = { workspaceId: WS, projectId: options.projectId, actorId: ACTOR, surface: "codex" as const, sessionId: SESSION };
    const flags = {
      namespace: "agent.note",
      subject: "evidence hint",
      content: "A governed write that cites unusable evidence.",
      idempotencyKey: `hint-${options.sourceReceipt}`,
      sourceReceipt: options.sourceReceipt
    };
    const result = await handleMemoryCommand({
      command: "memory",
      argv: ["memory", "--subject", "evidence hint"],
      flags,
      runtimeStore: store,
      workspaceId: WS,
      projectId: options.projectId,
      actorId: ACTOR,
      invokeGovernedCliTool: async (toolName, toolInput) => {
        const approval = createApprovalPlan({ ...scope, toolName, reason: "fixture approval", riskLevel: "write", input: toolInput });
        approval.approval.status = "approved";
        approval.approval.decidedAt = new Date().toISOString();
        store.appendApproval(approval.approval);
        return invokeToolThroughHub({
          store, ...scope, toolName, toolInput, approvalId: approval.approval.id, idempotencyKey: flags.idempotencyKey
        });
      }
    });
    return result as Record<string, unknown>;
  }

  function projectReceipt(store: InMemoryHubStore, status?: "blocked" | "failed") {
    const receipt = store.snapshot().receipts.find((item) =>
      item.workspaceId === WS && item.projectId === PROJECT && (status ? item.status === status : item.status === "executed")
    );
    if (!receipt) throw new Error(`demo dataset has no ${status ?? "executed"} project receipt`);
    return receipt;
  }

  it("is reached as a blocked invocation payload, not as a thrown error", async () => {
    const result = await governedWrite({ sourceReceipt: "receipt_that_was_never_recorded", projectId: PROJECT });
    expect(result.decision).toBe("blocked");
    expect(result.output).toMatchObject({ status: "rejected", code: "source_receipt_not_found" });
    expect(result.hint).toBe(MEMORY_EVIDENCE_HINTS.source_receipt_not_found);
  });

  it("explains which receipts a write accepts when the cited one belongs to another project", async () => {
    const result = await governedWrite({
      sourceReceipt: "receipt_other_project_fixture",
      projectId: PROJECT,
      prepare: (store) => {
        store.appendReceipt({ ...projectReceipt(store), id: "receipt_other_project_fixture", projectId: "proj_other_fixture" });
      }
    });
    expect(result.output).toMatchObject({ status: "rejected", code: "source_receipt_scope_mismatch" });
    expect(result.hint).toBe(MEMORY_EVIDENCE_HINTS.source_receipt_scope_mismatch);
  });

  it.each(["blocked", "failed"] as const)("names the %s status as the reason a receipt is not evidence", async (status) => {
    let citedId = "";
    const result = await governedWrite({
      sourceReceipt: "receipt_ineligible_fixture",
      projectId: PROJECT,
      prepare: (store) => {
        const template = projectReceipt(store);
        store.appendReceipt({ ...template, id: "receipt_ineligible_fixture", status });
        citedId = "receipt_ineligible_fixture";
      }
    });
    expect(citedId).not.toBe("");
    expect(result.output).toMatchObject({ status: "rejected", code: "source_receipt_not_eligible" });
    expect(result.hint).toBe(MEMORY_EVIDENCE_HINTS.source_receipt_not_eligible);
  });

  it("adds no hint to a write the hub accepted", async () => {
    const probe = new InMemoryHubStore(createDemoDataset());
    const cited = projectReceipt(probe);
    const result = await governedWrite({ sourceReceipt: cited.id, projectId: PROJECT });
    expect(result.decision).toBe("executed");
    expect(result).not.toHaveProperty("hint");
  });

  it.each(Object.entries(MEMORY_EVIDENCE_HINTS))("hint for %s prints no id, scope or path", async (code, hint) => {
    const citedId = "receipt_0123456789";
    const blocked = {
      decision: "blocked",
      reason: `Source receipt ${citedId} is refused.`,
      output: { status: "rejected", code, reason: `Source receipt ${citedId} is refused.` }
    };
    const result = await withMemoryEvidenceHint(async () => blocked)("hub.record_memory", {}) as Record<string, unknown>;
    expect(result).toEqual({ ...blocked, hint });
    for (const leaked of [citedId, WS, PROJECT, ACTOR, "/", "\\", "--project", "--workspace", "--global"]) {
      expect(hint).not.toContain(leaked);
    }
  });

  it.each([
    ["a refusal with another code", { decision: "blocked", output: { status: "rejected", code: "stale_revision" } }],
    ["an executed call", { decision: "executed", output: { status: "rejected", code: "source_receipt_not_found" } }],
    ["a pending approval", { decision: "needs_approval", output: { status: "rejected", code: "source_receipt_not_found" } }],
    ["a blocked call that is not a rejection", { decision: "blocked", output: { code: "source_receipt_not_found" } }],
    ["an inherited property name as the code", { decision: "blocked", output: { status: "rejected", code: "constructor" } }],
    ["a payload that already has a hint", { decision: "blocked", hint: "kept", output: { status: "rejected", code: "source_receipt_not_found" } }],
    ["a non-object result", "plain text"],
    ["an array result", [{ decision: "blocked" }]]
  ])("returns %s untouched", async (_label, payload) => {
    expect(await withMemoryEvidenceHint(async () => payload)("hub.record_memory", {})).toBe(payload);
  });

  it.each(["memory", "memory:record"])("prints the hint in the human (non --json) rendering of %s", async (command) => {
    const result = await governedWrite({ sourceReceipt: "receipt_that_was_never_recorded", projectId: PROJECT });
    const lines: string[] = [];
    printHumanForCommand(command, result, (line) => lines.push(line));

    // The verb has no dedicated human renderer, so the payload is printed as it stands: the hint
    // is there once, as the same field and text the --json form returns, next to the refusal code.
    const printed = lines.join("\n");
    const parsed = JSON.parse(printed) as { decision?: string; hint?: string; output?: { code?: string } };
    expect(parsed.decision).toBe("blocked");
    expect(parsed.output?.code).toBe("source_receipt_not_found");
    expect(parsed.hint).toBe(MEMORY_EVIDENCE_HINTS.source_receipt_not_found);
    expect(printed.split(MEMORY_EVIDENCE_HINTS.source_receipt_not_found)).toHaveLength(2);
  });

  it("covers exactly the four evidence refusal codes", () => {
    expect(Object.keys(MEMORY_EVIDENCE_HINTS).sort()).toEqual([
      "source_receipt_not_eligible",
      "source_receipt_not_found",
      "source_receipt_not_readable",
      "source_receipt_scope_mismatch"
    ]);
  });
});

describe("memory record audience membership", () => {
  const recordFlags = {
    namespace: "dogfood",
    subject: "aud",
    content: "audience content",
    idempotencyKey: "memory-aud",
    sourceReceipt: "receipt_context",
    rationale: "Audience check."
  };

  // `hub positions --audience` refuses an unknown audience; memory record used to forward it as is.
  it.each([
    { extra: { audience: "everyone" }, message: 'Unknown audience "everyone". Expected one of: seat-private, seat-crew, project-shared, workspace-shared' },
    { extra: { audience: "seat-private", maxAudience: "world" }, message: 'Unknown audience "world". Expected one of: seat-private, seat-crew, project-shared, workspace-shared' }
  ])("refuses an unknown audience before invoking the tool ($extra)", async ({ extra, message }) => {
    const invoke = vi.fn(async () => ({ accepted: true }));
    await expect(handleMemoryCommand(input({
      command: "memory:record",
      argv: ["memory", "record"],
      flags: { ...recordFlags, ...extra },
      invokeGovernedCliTool: invoke
    }))).rejects.toThrow(message);
    expect(invoke).not.toHaveBeenCalled();
  });
});
