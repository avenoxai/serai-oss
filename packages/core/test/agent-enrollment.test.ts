import { createApprovalPlan } from "../src/approvals.js";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_SURFACES,
  AGENT_TOKEN_PREFIX,
  AgentEnrollmentError,
  NATIVE_MEMORY_RECORD_INPUT_SCHEMA,
  NATIVE_MEMORY_RECORD_PREDECESSOR_INPUT_SCHEMAS,
  SYSTEM_OWNER_ID,
  canClaim,
  deriveObservedActorEnrollment,
  isAgentSurface,
  claimAgentInDataset,
  claimExpiry,
  enrollAgentInDataset,
  generateAgentToken,
  generateClaimCode,
  hashClaimCode,
  hashSecret,
  isClaimExpired,
  isValidClaimCodeShape,
  listAgentEnrollmentsInDataset,
  normalizeClaimCode,
  previewClaimCode,
  previewToken,
  reissueClaimCodeInDataset,
  resolveAgentEnrollmentInDataset,
  revokeAgentEnrollmentInDataset,
  toSafeAgentEnrollment,
  type EnrollAgentInput
} from "../src/agent-enrollment.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt, sha256 } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store.js";
import { resolveAgentEnrollment as resolveSupabaseAgentEnrollment } from "../src/supabase/repositories/enrollment.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import type { HubDataset } from "../src/types.js";

const SHA256_HEX = /^[0-9a-f]{64}$/;

// A complete enrollment input with caller-supplied (already hashed) secrets, mirroring what the
// CLI/web pass into the store. Helpers under test generate the raw secrets; here we feed fixed
// hashes so the dataset assertions are deterministic.
function enrollmentInput(overrides: Partial<EnrollAgentInput> = {}): EnrollAgentInput {
  const token = overrides.tokenHash ? "" : generateAgentToken();
  const code = generateClaimCode();
  return {
    surface: "codex",
    label: "Codex",
    displayName: "Codex",
    tokenHash: overrides.tokenHash ?? hashSecret(token),
    tokenPreview: overrides.tokenPreview ?? previewToken(token || "sat_x"),
    claimCodeHash: overrides.claimCodeHash ?? hashClaimCode(code),
    claimCodePreview: overrides.claimCodePreview ?? previewClaimCode(code),
    ...overrides
  };
}

describe("generateAgentToken", () => {
  it("is prefixed and high-entropy", () => {
    const token = generateAgentToken();
    expect(token.startsWith(AGENT_TOKEN_PREFIX)).toBe(true);
    expect(token.length).toBeGreaterThan(AGENT_TOKEN_PREFIX.length + 30);
  });

  it("is unique across many draws", () => {
    const seen = new Set(Array.from({ length: 200 }, () => generateAgentToken()));
    expect(seen.size).toBe(200);
  });
});

describe("generateClaimCode", () => {
  it("matches the SERAI-XXXX-XXXX-XXXX shape using the unambiguous alphabet", () => {
    const code = generateClaimCode();
    expect(code).toMatch(/^SERAI-[2-9A-HJ-NP-TV-Z]{4}-[2-9A-HJ-NP-TV-Z]{4}-[2-9A-HJ-NP-TV-Z]{4}$/);
  });

  it("never emits ambiguous characters (0/1/I/L/O/U) in the random payload", () => {
    for (let i = 0; i < 200; i++) {
      // The constant SERAI- brand prefix is exempt; only the random payload must be unambiguous.
      expect(normalizeClaimCode(generateClaimCode())).not.toMatch(/[01ILOU]/);
    }
  });

  it("is unique across many draws", () => {
    const seen = new Set(Array.from({ length: 200 }, () => generateClaimCode()));
    expect(seen.size).toBe(200);
  });
});

describe("hashSecret", () => {
  it("is sha256 hex and matches node:crypto", () => {
    const digest = hashSecret("sat_FAKE_TEST_TOKEN_xxxxxxxxxxxx");
    expect(digest).toMatch(SHA256_HEX);
    expect(digest).toBe(createHash("sha256").update("sat_FAKE_TEST_TOKEN_xxxxxxxxxxxx").digest("hex"));
  });

  it("trims surrounding whitespace before hashing", () => {
    expect(hashSecret("  abc  ")).toBe(hashSecret("abc"));
  });
});

describe("normalizeClaimCode + hashClaimCode", () => {
  it.each([
    ["SERAI-AB23-CD45-EF67"],
    ["serai-ab23-cd45-ef67"],
    ["  SERAI ab23 cd45 ef67  "],
    ["AB23CD45EF67"],
    ["ab23-cd45-ef67"]
  ])("canonicalizes %s to the same payload", (input) => {
    expect(normalizeClaimCode(input)).toBe("AB23CD45EF67");
  });

  it("hashes every equivalent spelling to the same digest", () => {
    const canonical = hashClaimCode("SERAI-AB23-CD45-EF67");
    expect(canonical).toMatch(SHA256_HEX);
    expect(hashClaimCode("serai ab23 cd45 ef67")).toBe(canonical);
    expect(hashClaimCode("ab23-cd45-ef67")).toBe(canonical);
  });

  it("hashes different codes to different digests", () => {
    expect(hashClaimCode("SERAI-AB23-CD45-EF67")).not.toBe(hashClaimCode("SERAI-AB23-CD45-EF68"));
  });
});

describe("isValidClaimCodeShape", () => {
  it.each(["SERAI-AB23-CD45-EF67", "ab23cd45ef67", "  AB23-CD45-EF67 "])("accepts %s", (value) => {
    expect(isValidClaimCodeShape(value)).toBe(true);
  });

  it.each([
    ["too short", "AB23-CD45-EF6"],
    ["too long", "AB23-CD45-EF678"],
    ["ambiguous char O", "AB23-CO45-EF67"],
    ["empty", ""],
    ["digits only with 0/1", "234567890123"]
  ])("rejects %s", (_label, value) => {
    expect(isValidClaimCodeShape(value)).toBe(false);
  });
});

describe("previews", () => {
  it("never leak the full secret and stay short", () => {
    const token = generateAgentToken();
    const code = generateClaimCode();
    const tp = previewToken(token);
    const cp = previewClaimCode(code);
    expect(tp.length).toBeLessThanOrEqual(18);
    expect(cp.length).toBeLessThanOrEqual(24);
    expect(token.includes(tp.replace("…", ""))).toBe(true);
    expect(tp).not.toBe(token);
    expect(cp).not.toContain("SERAI");
  });
});

describe("claim expiry math", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-25T00:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("computes an ISO expiry ttl minutes in the future", () => {
    expect(claimExpiry(new Date(), 60)).toBe("2026-05-25T01:00:00.000Z");
  });

  it("clamps a non-positive ttl to at least one minute", () => {
    expect(claimExpiry(new Date(), 0)).toBe("2026-05-25T00:01:00.000Z");
  });

  it("detects expiry relative to now", () => {
    const expiry = claimExpiry(new Date(), 60);
    expect(isClaimExpired(expiry, new Date())).toBe(false);
    vi.setSystemTime(new Date("2026-05-25T02:00:00.000Z"));
    expect(isClaimExpired(expiry, new Date())).toBe(true);
  });
});

describe("canClaim", () => {
  const future = "2999-01-01T00:00:00.000Z";
  const past = "2000-01-01T00:00:00.000Z";
  const now = new Date("2026-05-25T00:00:00.000Z");

  it.each([
    ["pending + future", "pending", future, true],
    ["pending + past", "pending", past, false],
    ["claimed", "claimed", future, false],
    ["revoked", "revoked", future, false],
    ["expired", "expired", future, false]
  ] as const)("%s → %s", (_label, status, claimExpiresAt, expected) => {
    expect(canClaim({ status, claimExpiresAt }, now)).toBe(expected);
  });
});

describe("toSafeAgentEnrollment", () => {
  it("strips both hash fields", () => {
    const dataset = createDemoDataset();
    const result = enrollAgentInDataset(dataset, enrollmentInput());
    const safe = toSafeAgentEnrollment(result.enrollment);
    expect("tokenHash" in safe).toBe(false);
    expect("claimCodeHash" in safe).toBe(false);
    expect(safe.tokenPreview).toBe(result.enrollment.tokenPreview);
  });
});

describe("enrollAgentInDataset", () => {
  let dataset: HubDataset;
  beforeEach(() => {
    dataset = createDemoDataset();
  });

  it("creates a provisional workspace, project, agent identity, and pending enrollment", () => {
    const before = dataset.workspaces.length;
    const result = enrollAgentInDataset(dataset, enrollmentInput({ surface: "claude-code" }));

    expect(dataset.workspaces.length).toBe(before + 1);
    const workspace = dataset.workspaces.find((w) => w.id === result.provisionalWorkspaceId);
    expect(workspace?.ownerId).toBe(SYSTEM_OWNER_ID);

    const agent = dataset.actors.find((a) => a.id === result.agentId);
    expect(agent?.workspaceId).toBe(result.provisionalWorkspaceId);
    expect(agent?.ownerId).toBe(SYSTEM_OWNER_ID);
    expect(agent?.surface).toBe("claude-code");
    expect(agent?.metadata?.provisional).toBe(true);

    expect(result.enrollment.status).toBe("pending");
    expect(dataset.agentEnrollments).toContainEqual(result.enrollment);
  });
});

describe("resolveAgentEnrollmentInDataset", () => {
  let dataset: HubDataset;
  beforeEach(() => {
    dataset = createDemoDataset();
  });

  it("resolves a token to the agent's current (provisional) scope and stamps last-used", () => {
    const tokenHash = hashSecret("sat_FAKE_TEST_TOKEN_resolve_xxxxxx");
    const result = enrollAgentInDataset(dataset, enrollmentInput({ tokenHash }));
    const actor = dataset.actors.find((item) => item.id === result.agentId);
    if (!actor) throw new Error("enrolled actor was not created");
    actor.metadata = { ...(actor.metadata ?? {}), surfaces: ["codex", "claude-code"] };
    const resolved = resolveAgentEnrollmentInDataset(dataset, tokenHash, "2026-05-25T03:00:00.000Z");
    expect(resolved).toMatchObject({
      agentId: result.agentId,
      workspaceId: result.provisionalWorkspaceId,
      ownerId: SYSTEM_OWNER_ID,
      surface: "codex",
      surfaces: ["codex", "claude-code"],
      status: "pending",
      claimed: false
    });
    expect(result.enrollment.lastUsedAt).toBe("2026-05-25T03:00:00.000Z");
  });

  it("returns null for an unknown token", () => {
    expect(resolveAgentEnrollmentInDataset(dataset, hashSecret("sat_nope"))).toBeNull();
  });

  it("returns null for a revoked enrollment", () => {
    const tokenHash = hashSecret("sat_FAKE_TEST_TOKEN_revoked_xxxxxx");
    const result = enrollAgentInDataset(dataset, enrollmentInput({ tokenHash }));
    result.enrollment.status = "revoked";
    expect(resolveAgentEnrollmentInDataset(dataset, tokenHash)).toBeNull();
  });

  it("does not silently rewrite a persisted predecessor schema during enrollment resolution", () => {
    const tokenHash = hashSecret("catalog-predecessor-token");
    const result = enrollAgentInDataset(dataset, enrollmentInput({ tokenHash }));
    const memoryTool = dataset.tools.find((tool) =>
      tool.workspaceId === result.provisionalWorkspaceId && tool.name === "hub.record_memory"
    );
    if (!memoryTool) throw new Error("missing enrolled memory tool");
    memoryTool.inputSchema = { ...NATIVE_MEMORY_RECORD_PREDECESSOR_INPUT_SCHEMAS[0] };
    memoryTool.status = "disabled";

    expect(resolveAgentEnrollmentInDataset(dataset, tokenHash)).not.toBeNull();
    expect(memoryTool).toMatchObject({
      status: "disabled",
      inputSchema: NATIVE_MEMORY_RECORD_PREDECESSOR_INPUT_SCHEMAS[0]
    });
    expect(memoryTool.inputSchema).not.toEqual(NATIVE_MEMORY_RECORD_INPUT_SCHEMA);
  });
});

describe("resolveAgentEnrollment Supabase repository", () => {
  it("starts the independent actor and workspace authority reads together without adding reads", async () => {
    let releaseActor!: (rows: Record<string, unknown>[]) => void;
    let releaseWorkspace!: (rows: Record<string, unknown>[]) => void;
    const actorRows = new Promise<Record<string, unknown>[]>((resolve) => {
      releaseActor = resolve;
    });
    const workspaceRows = new Promise<Record<string, unknown>[]>((resolve) => {
      releaseWorkspace = resolve;
    });
    const rpc = vi.fn().mockResolvedValue({
      data: {
        enrollment_id: "enroll_codex_test",
        agent_id: "agent_codex",
        workspace_id: "ws_demo",
        project_id: "proj_serai",
        owner_id: "user_avenox",
        surface: "codex",
        status: "claimed",
        claimed: true
      },
      error: null
    });
    const selectRows = vi.fn((table: string) => {
      if (table === "agent_identities") return actorRows;
      if (table === "workspaces") return workspaceRows;
      return Promise.resolve([]);
    });
    const context = {
      dataset: createDemoDataset(),
      flush: vi.fn(),
      recordStoreRead: vi.fn(),
      client: { rpc },
      selectRows
    } as unknown as SupabaseStoreContext;

    const resolution = resolveSupabaseAgentEnrollment(context, hashSecret("sat_test"));
    let concurrencyFailure: unknown;
    try {
      await vi.waitFor(() => {
        expect(selectRows).toHaveBeenCalledTimes(2);
        expect(selectRows.mock.calls.map(([table]) => table)).toEqual(["agent_identities", "workspaces"]);
      }, { timeout: 100 });
    } catch (error) {
      concurrencyFailure = error;
    } finally {
      releaseActor([{ metadata: { surfaces: ["codex"] }, capabilities: ["context-read"] }]);
      releaseWorkspace([{ owner_id: "user_avenox" }]);
      await resolution;
    }

    if (concurrencyFailure) throw concurrencyFailure;
    expect(selectRows).toHaveBeenCalledTimes(2);
  });

  it("keeps the dependent membership authority read in the second stage for non-owners", async () => {
    let releaseActor!: (rows: Record<string, unknown>[]) => void;
    let releaseWorkspace!: (rows: Record<string, unknown>[]) => void;
    const actorRows = new Promise<Record<string, unknown>[]>((resolve) => {
      releaseActor = resolve;
    });
    const workspaceRows = new Promise<Record<string, unknown>[]>((resolve) => {
      releaseWorkspace = resolve;
    });
    const rpc = vi.fn().mockResolvedValue({
      data: {
        enrollment_id: "enroll_codex_test",
        agent_id: "agent_codex",
        workspace_id: "ws_demo",
        project_id: "proj_serai",
        owner_id: "user_member",
        surface: "codex",
        status: "claimed",
        claimed: true
      },
      error: null
    });
    const selectRows = vi.fn((table: string) => {
      if (table === "agent_identities") return actorRows;
      if (table === "workspaces") return workspaceRows;
      if (table === "workspace_members") return Promise.resolve([{ role: "viewer" }]);
      return Promise.resolve([]);
    });
    const context = {
      dataset: createDemoDataset(),
      flush: vi.fn(),
      recordStoreRead: vi.fn(),
      client: { rpc },
      selectRows
    } as unknown as SupabaseStoreContext;

    const resolution = resolveSupabaseAgentEnrollment(context, hashSecret("sat_test"));
    await vi.waitFor(() => expect(selectRows).toHaveBeenCalledTimes(2));
    expect(selectRows.mock.calls.map(([table]) => table)).toEqual(["agent_identities", "workspaces"]);

    releaseActor([{ metadata: {}, capabilities: ["context-read"] }]);
    releaseWorkspace([{ owner_id: "user_avenox" }]);

    await expect(resolution).resolves.toMatchObject({ role: "viewer" });
    expect(selectRows.mock.calls.map(([table]) => table)).toEqual([
      "agent_identities",
      "workspaces",
      "workspace_members"
    ]);
  });

  // The two authority reads run together, so each must still carry its own filter and a failure
  // of either must still refuse the enrollment. `build` is replayed against a recording query so
  // the filter chain itself is asserted, not just the table name.
  type RecordedRead = { table: string; columns: string; steps: unknown[][] };
  function recordedEnrollmentContext(input: {
    ownerId: string;
    rows: Record<string, () => Promise<Record<string, unknown>[]>>;
  }) {
    const reads: RecordedRead[] = [];
    const rpc = vi.fn().mockResolvedValue({
      data: {
        enrollment_id: "enroll_codex_test",
        agent_id: "agent_codex",
        workspace_id: "ws_demo",
        project_id: "proj_serai",
        owner_id: input.ownerId,
        surface: "codex",
        status: "claimed",
        claimed: true
      },
      error: null
    });
    const selectRows = vi.fn((table: string, columns: string, build: (query: unknown) => unknown) => {
      const steps: unknown[][] = [];
      const query: Record<string, (...args: unknown[]) => unknown> = {
        eq: (...args) => { steps.push(["eq", ...args]); return query; },
        limit: (...args) => { steps.push(["limit", ...args]); return query; }
      };
      build(query);
      reads.push({ table, columns, steps });
      return (input.rows[table] ?? (() => Promise.resolve([])))();
    });
    const context = {
      dataset: createDemoDataset(),
      flush: vi.fn(),
      recordStoreRead: vi.fn(),
      client: { rpc },
      selectRows
    } as unknown as SupabaseStoreContext;
    return { context, reads, rpc };
  }

  it("keeps each authority read on its own key: actor by id, workspace by id, membership by workspace, user and active status", async () => {
    const { context, reads, rpc } = recordedEnrollmentContext({
      ownerId: "user_member",
      rows: {
        agent_identities: async () => [{ metadata: {}, capabilities: ["context-read"] }],
        workspaces: async () => [{ owner_id: "user_avenox" }],
        workspace_members: async () => [{ role: "viewer" }]
      }
    });
    const tokenHash = hashSecret("sat_test");

    await expect(resolveSupabaseAgentEnrollment(context, tokenHash)).resolves.toMatchObject({
      workspaceId: "ws_demo",
      ownerId: "user_member",
      role: "viewer",
      capabilities: ["context-read"]
    });

    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("resolve_agent_enrollment", { p_token_hash: tokenHash });
    expect(reads).toEqual([
      { table: "agent_identities", columns: "metadata,capabilities", steps: [["eq", "id", "agent_codex"], ["limit", 1]] },
      { table: "workspaces", columns: "owner_id", steps: [["eq", "id", "ws_demo"], ["limit", 1]] },
      {
        table: "workspace_members",
        columns: "role",
        steps: [["eq", "workspace_id", "ws_demo"], ["eq", "user_id", "user_member"], ["eq", "status", "active"], ["limit", 1]]
      }
    ]);
  });

  it("grants no seat and no capability when the workspace has another owner and no active membership", async () => {
    const { context, reads } = recordedEnrollmentContext({
      ownerId: "user_outsider",
      rows: {
        agent_identities: async () => [],
        workspaces: async () => [{ owner_id: "user_avenox" }],
        workspace_members: async () => []
      }
    });

    const resolved = await resolveSupabaseAgentEnrollment(context, hashSecret("sat_test"));

    expect(resolved?.role).toBeUndefined();
    expect(resolved?.capabilities).toEqual([]);
    expect(reads.map((read) => read.table)).toEqual(["agent_identities", "workspaces", "workspace_members"]);
  });

  it.each([
    { failing: "agent_identities", passing: "workspaces" },
    { failing: "workspaces", passing: "agent_identities" }
  ])("refuses the enrollment when the $failing read fails, even though the $passing read succeeded", async ({ failing }) => {
    // Without the failure this row set resolves to an owner seat with a capability.
    const rows: Record<string, () => Promise<Record<string, unknown>[]>> = {
      agent_identities: async () => [{ metadata: {}, capabilities: ["workspace-global"] }],
      workspaces: async () => [{ owner_id: "user_avenox" }]
    };
    rows[failing] = () => Promise.reject(new Error(`permission denied for table ${failing}`));
    const { context, reads, rpc } = recordedEnrollmentContext({ ownerId: "user_avenox", rows });

    await expect(resolveSupabaseAgentEnrollment(context, hashSecret("sat_test")))
      .rejects.toThrow(`permission denied for table ${failing}`);

    // A permanent failure is not retried, and no dependent read ran on a partial result.
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(reads.map((read) => read.table)).toEqual(["agent_identities", "workspaces"]);
  });

  it("refuses the enrollment when both authority reads fail", async () => {
    const { context, reads } = recordedEnrollmentContext({
      ownerId: "user_avenox",
      rows: {
        agent_identities: () => Promise.reject(new Error("permission denied for table agent_identities")),
        workspaces: () => Promise.reject(new Error("permission denied for table workspaces"))
      }
    });

    await expect(resolveSupabaseAgentEnrollment(context, hashSecret("sat_test")))
      .rejects.toThrow("permission denied for table agent_identities");
    expect(reads.map((read) => read.table)).toEqual(["agent_identities", "workspaces"]);
  });

  it("reads durable multi-surface metadata before returning an enrollment", async () => {
    const dataset = createDemoDataset();
    dataset.actors = [];
    const rpc = vi.fn().mockResolvedValue({
      data: {
        enrollment_id: "enroll_codex_test",
        agent_id: "agent_codex",
        workspace_id: "ws_demo",
        project_id: "proj_serai",
        owner_id: "user_avenox",
        surface: "codex",
        status: "claimed",
        claimed: true
      },
      error: null
    });
    const selectRows = vi.fn(async (table: string) => {
      if (table === "agent_identities") {
        return [{
          metadata: { surfaces: ["codex", "claude-code"] },
          capabilities: ["context-read", "workspace-global"]
        }];
      }
      if (table === "workspaces") return [{ owner_id: "user_avenox" }];
      return [];
    });
    const context = {
      dataset,
      flush: vi.fn(),
      recordStoreRead: vi.fn(),
      client: { rpc },
      selectRows
    } as unknown as SupabaseStoreContext;

    const resolved = await resolveSupabaseAgentEnrollment(context, hashSecret("sat_test"));

    expect(resolved).toMatchObject({
      agentId: "agent_codex",
      surface: "codex",
      surfaces: ["codex", "claude-code"],
      capabilities: ["context-read", "workspace-global"],
      role: "owner"
    });
    expect(selectRows).toHaveBeenCalledWith("agent_identities", "metadata,capabilities", expect.any(Function));
    expect(selectRows).toHaveBeenCalledWith("workspaces", "owner_id", expect.any(Function));
    expect(context.recordStoreRead).toHaveBeenCalledWith("resolve_agent_enrollment", "rpc");
  });

  it("point-reads capabilities even when a stale workspace-global actor is already hydrated", async () => {
    const dataset = createDemoDataset();
    const cachedActor = dataset.actors.find((item) => item.id === "agent_codex")!;
    cachedActor.capabilities = [...cachedActor.capabilities, "workspace-global"];
    const rpc = vi.fn().mockResolvedValue({
      data: {
        enrollment_id: "enroll_codex_test",
        agent_id: "agent_codex",
        workspace_id: "ws_demo",
        project_id: "proj_serai",
        owner_id: "user_avenox",
        surface: "codex",
        status: "claimed",
        claimed: true
      },
      error: null
    });
    const selectRows = vi.fn(async (table: string) => {
      if (table === "agent_identities") {
        return [{ metadata: {}, capabilities: ["context-read"] }];
      }
      if (table === "workspaces") return [{ owner_id: "user_avenox" }];
      return [];
    });
    const context = {
      dataset,
      flush: vi.fn(),
      recordStoreRead: vi.fn(),
      client: { rpc },
      selectRows
    } as unknown as SupabaseStoreContext;

    const resolved = await resolveSupabaseAgentEnrollment(context, hashSecret("sat_test"));

    expect(cachedActor.capabilities).toContain("workspace-global");
    expect(resolved?.capabilities).toEqual(["context-read"]);
    expect(resolved?.capabilities).not.toContain("workspace-global");
    expect(selectRows).toHaveBeenCalledWith("agent_identities", "metadata,capabilities", expect.any(Function));
  });
});

describe("claimAgentInDataset", () => {
  let dataset: HubDataset;
  const owner = "user_avenox"; // owns ws_demo in the demo fixtures

  beforeEach(() => {
    dataset = createDemoDataset();
  });

  function enrollWithWork(tokenHash: string, claimCodeHash: string) {
    const result = enrollAgentInDataset(dataset, enrollmentInput({ tokenHash, claimCodeHash }));
    // Simulate pre-claim work the agent produced in its provisional pen.
    dataset.receipts.push(
      createReceipt({
        workspaceId: result.provisionalWorkspaceId,
        projectId: result.provisionalProjectId,
        actorId: result.agentId,
        toolName: "hub_record_memory",
        riskLevel: "write",
        status: "executed",
        outputHash: sha256({ note: "pre-claim" }),
        input: { note: "pre-claim" }
      })
    );
    return result;
  }

  function pushWorkspaceRecord(key: keyof HubDataset, workspaceId: string, projectId?: string) {
    (dataset[key] as unknown[]).push({
      id: `${String(key)}_holding_pen`,
      workspaceId,
      projectId,
      ownerId: SYSTEM_OWNER_ID,
      actorId: "agent_holding_pen"
    });
  }

  it("re-homes the agent and its work into the owner's hub, then retires the holding pen", () => {
    const tokenHash = hashSecret("sat_FAKE_TEST_TOKEN_claim_xxxxxxxx");
    const claimCodeHash = hashClaimCode("SERAI-AB23-CD45-EF67");
    const result = enrollWithWork(tokenHash, claimCodeHash);
    const provisional = result.provisionalWorkspaceId;

    const claim = claimAgentInDataset(dataset, {
      claimCodeHash,
      targetWorkspaceId: "ws_demo",
      callerId: owner
    });

    expect(claim).toMatchObject({ agentId: result.agentId, targetWorkspaceId: "ws_demo" });
    expect(claim.rehomed.receipts).toBe(1);

    // Agent identity re-homed.
    const agent = dataset.actors.find((a) => a.id === result.agentId);
    expect(agent?.workspaceId).toBe("ws_demo");
    expect(agent?.ownerId).toBe(owner);
    expect(agent?.metadata?.provisional).toBeUndefined();

    // Work re-homed.
    const receipt = dataset.receipts.find((r) => r.actorId === result.agentId);
    expect(receipt?.workspaceId).toBe("ws_demo");

    // Holding pen retired; enrollment survives and is marked claimed.
    expect(dataset.workspaces.find((w) => w.id === provisional)).toBeUndefined();
    expect(result.enrollment.status).toBe("claimed");
    expect(result.enrollment.claimedWorkspaceId).toBe("ws_demo");
    expect(result.enrollment.claimedBy).toBe(owner);
    expect(result.enrollment.claimCodeHash).toBeUndefined();
    expect(result.enrollment.provisionalWorkspaceId).toBeUndefined();
  });

  it("re-homes newer persisted workspace collections before deleting the holding pen", () => {
    const tokenHash = hashSecret("sat_FAKE_TEST_TOKEN_rehome_newer_xxx");
    const claimCodeHash = hashClaimCode("SERAI-AB23-CD45-EF67");
    const result = enrollWithWork(tokenHash, claimCodeHash);
    const provisional = result.provisionalWorkspaceId;
    const projectId = result.provisionalProjectId;

    const collections: (keyof HubDataset)[] = [
      "runs",
      "runEvents",
      "policyDecisionEvents",
      "warRoomEvents",
      "workflowLiveItems",
      "triggerRegistrations",
      "resourceShareGrants",
      "documentIndexJobs",
      "toolTrustPresets",
      "toolInvocationOutbox"
    ];
    for (const key of collections) {
      pushWorkspaceRecord(key, provisional, projectId);
    }

    const claim = claimAgentInDataset(dataset, {
      claimCodeHash,
      targetWorkspaceId: "ws_demo",
      callerId: owner
    });

    for (const key of collections) {
      expect(claim.rehomed[key], key).toBe(1);
      const record = (dataset[key] as unknown[]).find(
        (item) => (item as { id?: string }).id === `${String(key)}_holding_pen`
      ) as { workspaceId?: string; projectId?: string; ownerId?: string } | undefined;
      expect(record?.workspaceId, key).toBe("ws_demo");
      expect(record?.projectId, key).toBe("proj_serai");
      expect(record?.ownerId, key).toBe(owner);
    }
  });

  it("keeps the SAME token working after the claim — now pointing at the owner hub", () => {
    const tokenHash = hashSecret("sat_FAKE_TEST_TOKEN_seamless_xxxx");
    const claimCodeHash = hashClaimCode("SERAI-AB23-CD45-EF67");
    const result = enrollWithWork(tokenHash, claimCodeHash);

    expect(resolveAgentEnrollmentInDataset(dataset, tokenHash)?.workspaceId).toBe(result.provisionalWorkspaceId);
    claimAgentInDataset(dataset, { claimCodeHash, targetWorkspaceId: "ws_demo", callerId: owner });
    const after = resolveAgentEnrollmentInDataset(dataset, tokenHash);
    expect(after).toMatchObject({ workspaceId: "ws_demo", claimed: true, ownerId: owner });
  });

  it("rejects a re-used claim code", () => {
    const claimCodeHash = hashClaimCode("SERAI-AB23-CD45-EF67");
    enrollWithWork(hashSecret("sat_FAKE_TEST_TOKEN_reuse_xxxxxxx"), claimCodeHash);
    claimAgentInDataset(dataset, { claimCodeHash, targetWorkspaceId: "ws_demo", callerId: owner });
    expect(() =>
      claimAgentInDataset(dataset, { claimCodeHash, targetWorkspaceId: "ws_demo", callerId: owner })
    ).toThrow(/invalid or already-used/i);
  });

  it("rejects an expired claim code and marks the enrollment expired", () => {
    const claimCodeHash = hashClaimCode("SERAI-AB23-CD45-EF67");
    const result = enrollAgentInDataset(
      dataset,
      enrollmentInput({ claimCodeHash, now: "2026-05-20T00:00:00.000Z", claimTtlMinutes: 60 })
    );
    expect(() =>
      claimAgentInDataset(dataset, {
        claimCodeHash,
        targetWorkspaceId: "ws_demo",
        callerId: owner,
        now: "2026-05-25T00:00:00.000Z"
      })
    ).toThrow(AgentEnrollmentError);
    expect(result.enrollment.status).toBe("expired");
  });

  it("rejects a caller who does not administer the target workspace", () => {
    const claimCodeHash = hashClaimCode("SERAI-AB23-CD45-EF67");
    enrollWithWork(hashSecret("sat_FAKE_TEST_TOKEN_auth_xxxxxxxx"), claimCodeHash);
    expect(() =>
      claimAgentInDataset(dataset, { claimCodeHash, targetWorkspaceId: "ws_demo", callerId: "user_nobody" })
    ).toThrow(/not authorized/i);
  });

  // Dogfood F3: the claimer can choose the project instead of silently landing in
  // the workspace default.
  it("re-homes into an explicitly chosen project, including the pre-claim work", () => {
    const claimCodeHash = hashClaimCode("SERAI-AB23-CD45-EF67");
    const result = enrollWithWork(hashSecret("sat_FAKE_TEST_TOKEN_proj_xxxxxxx"), claimCodeHash);

    claimAgentInDataset(dataset, {
      claimCodeHash,
      targetWorkspaceId: "ws_demo",
      targetProjectId: "proj_avenoxos",
      callerId: owner
    });

    const agent = dataset.actors.find((a) => a.id === result.agentId);
    expect(agent?.projectId).toBe("proj_avenoxos");
    const receipt = dataset.receipts.find((r) => r.actorId === result.agentId);
    expect(receipt?.projectId).toBe("proj_avenoxos");
  });

  it("rejects a target project that does not belong to the target workspace", () => {
    const claimCodeHash = hashClaimCode("SERAI-AB23-CD45-EF67");
    const result = enrollWithWork(hashSecret("sat_FAKE_TEST_TOKEN_badproj_xxxx"), claimCodeHash);

    expect(() =>
      claimAgentInDataset(dataset, {
        claimCodeHash,
        targetWorkspaceId: "ws_demo",
        targetProjectId: "proj_someone_elses",
        callerId: owner
      })
    ).toThrow(/does not belong to the target workspace/i);
    // Validation failed BEFORE any mutation: the enrollment stays claimable.
    expect(result.enrollment.status).toBe("pending");
    const agent = dataset.actors.find((a) => a.id === result.agentId);
    expect(agent?.workspaceId).toBe(result.provisionalWorkspaceId);
  });

  it("keeps the default project selection when no explicit project is passed", () => {
    const claimCodeHash = hashClaimCode("SERAI-AB23-CD45-EF67");
    const result = enrollWithWork(hashSecret("sat_FAKE_TEST_TOKEN_defproj_xxxx"), claimCodeHash);

    claimAgentInDataset(dataset, { claimCodeHash, targetWorkspaceId: "ws_demo", callerId: owner });

    const agent = dataset.actors.find((a) => a.id === result.agentId);
    // No slug "default" in the demo workspace → the oldest project wins, exactly
    // as before the targetProjectId knob existed.
    expect(agent?.projectId).toBe("proj_serai");
  });
});

describe("list + revoke in dataset", () => {
  it("lists claimed agents for a workspace and revokes a token", () => {
    const dataset = createDemoDataset();
    // The demo seed ships one claimed enrollment for agent_codex in ws_demo.
    const seeded = listAgentEnrollmentsInDataset(dataset, "ws_demo");
    expect(seeded.length).toBeGreaterThanOrEqual(1);

    const target = seeded[0]!;
    const revoked = revokeAgentEnrollmentInDataset(dataset, { enrollmentId: target.id, callerId: "user_avenox" });
    expect(revoked.status).toBe("revoked");
    expect(resolveAgentEnrollmentInDataset(dataset, target.tokenHash)).toBeNull();
  });

  it("refuses revoke from a non-admin caller", () => {
    const dataset = createDemoDataset();
    const target = listAgentEnrollmentsInDataset(dataset, "ws_demo")[0]!;
    expect(() =>
      revokeAgentEnrollmentInDataset(dataset, { enrollmentId: target.id, callerId: "user_nobody" })
    ).toThrow(/not authorized/i);
  });

  it("revokes an unclaimed holding pen when the agent proves token ownership", () => {
    const dataset = createDemoDataset();
    const token = generateAgentToken();
    const enrolled = enrollAgentInDataset(dataset, enrollmentInput({ tokenHash: hashSecret(token) }));
    expect(dataset.workspaces.some((workspace) => workspace.id === enrolled.provisionalWorkspaceId)).toBe(true);

    const revoked = revokeAgentEnrollmentInDataset(dataset, {
      enrollmentId: enrolled.enrollment.id,
      tokenHash: hashSecret(token)
    });

    expect(revoked.status).toBe("revoked");
    expect(revoked.claimCodeHash).toBeUndefined();
    expect(revoked.provisionalWorkspaceId).toBeUndefined();
    expect(resolveAgentEnrollmentInDataset(dataset, hashSecret(token))).toBeNull();
    expect(dataset.workspaces.some((workspace) => workspace.id === enrolled.provisionalWorkspaceId)).toBe(false);
  });

  it("preserves audit receipts and approvals when cascading holding pen drop on revoke", () => {
    const dataset = createDemoDataset();
    const token = generateAgentToken();
    const enrolled = enrollAgentInDataset(dataset, enrollmentInput({ tokenHash: hashSecret(token) }));
    const provisionalWs = enrolled.provisionalWorkspaceId!;

    const receipt = createReceipt({
      workspaceId: provisionalWs,
      actorId: enrolled.enrollment.agentId,
      toolName: "test_tool",
      status: "executed",
      riskLevel: "read",
      input: {}
    });
    dataset.receipts.push(receipt);
    const { approval } = createApprovalPlan({
      workspaceId: provisionalWs,
      actorId: enrolled.enrollment.agentId,
      toolName: "test_tool",
      reason: "Retain the request audit trail after revocation",
      riskLevel: "write",
      input: {}
    });
    dataset.approvals.push(approval);
    dataset.memories.push({
      id: "mem_provisional",
      workspaceId: provisionalWs,
      scope: "global",
      namespace: "test",
      subject: "test",
      content: "temporary holding memory",
      source: "agent",
      confidence: 1,
      createdAt: new Date().toISOString()
    });

    revokeAgentEnrollmentInDataset(dataset, {
      enrollmentId: enrolled.enrollment.id,
      tokenHash: hashSecret(token)
    });

    expect(dataset.workspaces.some((w) => w.id === provisionalWs)).toBe(false);
    expect(dataset.memories.some((m) => m.workspaceId === provisionalWs)).toBe(false);
    expect(dataset.receipts.some((r) => r.id === receipt.id)).toBe(true);
    expect(dataset.approvals.find((row) => row.id === approval.id)).toEqual(approval);
  });

  it("refuses to revoke an unclaimed holding pen with the wrong token hash", () => {
    const dataset = createDemoDataset();
    const enrolled = enrollAgentInDataset(dataset, enrollmentInput());

    expect(() =>
      revokeAgentEnrollmentInDataset(dataset, {
        enrollmentId: enrolled.enrollment.id,
        tokenHash: hashSecret("sat_FAKE_TEST_TOKEN_wrong_xxxxxxxx")
      })
    ).toThrow(/not authorized/i);
  });
});

describe("reissueClaimCodeInDataset", () => {
  let dataset: HubDataset;
  const owner = "user_avenox";

  beforeEach(() => {
    dataset = createDemoDataset();
  });

  function captureCode(error: unknown): string | undefined {
    return error instanceof AgentEnrollmentError ? error.code : undefined;
  }

  it("mints a new code for a pending enrollment: old code dies, new code claims, token unchanged", () => {
    const token = generateAgentToken();
    const oldCode = "SERAI-AB23-CD45-EF67";
    const enrolled = enrollAgentInDataset(
      dataset,
      enrollmentInput({ tokenHash: hashSecret(token), claimCodeHash: hashClaimCode(oldCode) })
    );

    const newCode = "SERAI-WX99-YZ88";
    const result = reissueClaimCodeInDataset(dataset, {
      tokenHash: hashSecret(token),
      claimCodeHash: hashClaimCode(newCode),
      claimCodePreview: previewClaimCode(newCode)
    });

    expect(result).toMatchObject({ agentId: enrolled.agentId, status: "pending" });
    // The enrollment now carries the NEW code hash (same object reference held by the dataset).
    expect(enrolled.enrollment.claimCodeHash).toBe(hashClaimCode(newCode));
    expect(enrolled.enrollment.claimCodeHash).not.toBe(hashClaimCode(oldCode));
    // The durable token is untouched and still resolves to the (still provisional) pen.
    expect(resolveAgentEnrollmentInDataset(dataset, hashSecret(token))?.claimed).toBe(false);

    // The OLD code can no longer claim; the NEW one can.
    expect(() =>
      claimAgentInDataset(dataset, { claimCodeHash: hashClaimCode(oldCode), targetWorkspaceId: "ws_demo", callerId: owner })
    ).toThrow(/invalid or already-used/i);
    const claim = claimAgentInDataset(dataset, {
      claimCodeHash: hashClaimCode(newCode),
      targetWorkspaceId: "ws_demo",
      callerId: owner
    });
    expect(claim.agentId).toBe(enrolled.agentId);
  });

  it("revives an EXPIRED enrollment back to pending with a fresh window", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-05-20T00:00:00.000Z"));
      const token = generateAgentToken();
      const enrolled = enrollAgentInDataset(
        dataset,
        enrollmentInput({ tokenHash: hashSecret(token), claimTtlMinutes: 60 })
      );
      // Simulate the enrollment having lapsed.
      enrolled.enrollment.status = "expired";

      vi.setSystemTime(new Date("2026-05-25T00:00:00.000Z"));
      const newCode = generateClaimCode();
      const result = reissueClaimCodeInDataset(dataset, {
        tokenHash: hashSecret(token),
        claimCodeHash: hashClaimCode(newCode),
        claimCodePreview: previewClaimCode(newCode)
      });

      expect(result.status).toBe("pending");
      expect(enrolled.enrollment.status).toBe("pending");
      expect(isClaimExpired(result.claimExpiresAt, new Date())).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses to re-issue for a CLAIMED enrollment (already_claimed)", () => {
    const token = generateAgentToken();
    const code = generateClaimCode();
    enrollAgentInDataset(dataset, enrollmentInput({ tokenHash: hashSecret(token), claimCodeHash: hashClaimCode(code) }));
    claimAgentInDataset(dataset, { claimCodeHash: hashClaimCode(code), targetWorkspaceId: "ws_demo", callerId: owner });

    let thrown: unknown;
    try {
      reissueClaimCodeInDataset(dataset, {
        tokenHash: hashSecret(token),
        claimCodeHash: hashClaimCode(generateClaimCode()),
        claimCodePreview: "…XXXX"
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AgentEnrollmentError);
    expect(captureCode(thrown)).toBe("already_claimed");
  });

  it("refuses to re-issue for a REVOKED enrollment (enrollment_revoked)", () => {
    const seeded = listAgentEnrollmentsInDataset(dataset, "ws_demo")[0]!;
    revokeAgentEnrollmentInDataset(dataset, { enrollmentId: seeded.id, callerId: owner });

    let thrown: unknown;
    try {
      reissueClaimCodeInDataset(dataset, {
        tokenHash: seeded.tokenHash,
        claimCodeHash: hashClaimCode(generateClaimCode()),
        claimCodePreview: "…XXXX"
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AgentEnrollmentError);
    expect(captureCode(thrown)).toBe("enrollment_revoked");
  });

  it("throws enrollment_not_found for an unknown token", () => {
    let thrown: unknown;
    try {
      reissueClaimCodeInDataset(dataset, {
        tokenHash: hashSecret("sat_FAKE_TEST_TOKEN_unknown_xxxxxxxx"),
        claimCodeHash: hashClaimCode(generateClaimCode()),
        claimCodePreview: "…XXXX"
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AgentEnrollmentError);
    expect(captureCode(thrown)).toBe("enrollment_not_found");
  });
});

describe("InMemoryHubStore agent-first lifecycle (end to end, no mocks)", () => {
  it("re-issues a fresh claim code: the durable token still resolves and only the new code claims", async () => {
    const store = new InMemoryHubStore(createDemoDataset(), { clone: false });
    const token = generateAgentToken();
    const oldCode = "SERAI-AB23-CD45-EF67";
    await store.enrollAgent({
      surface: "codex",
      label: "Codex",
      displayName: "Codex",
      tokenHash: hashSecret(token),
      tokenPreview: previewToken(token),
      claimCodeHash: hashClaimCode(oldCode),
      claimCodePreview: previewClaimCode(oldCode)
    });

    const newCode = "SERAI-WX99-YZ88";
    const reissue = await store.reissueClaimCode({
      tokenHash: hashSecret(token),
      claimCodeHash: hashClaimCode(newCode),
      claimCodePreview: previewClaimCode(newCode)
    });
    expect(reissue.status).toBe("pending");

    // The token is the agent's memory — unchanged across the re-issue, still resolves.
    expect((await store.resolveAgentEnrollment(hashSecret(token)))?.claimed).toBe(false);

    await expect(
      store.claimAgent({ claimCodeHash: hashClaimCode(oldCode), targetWorkspaceId: "ws_demo", callerId: "user_avenox" })
    ).rejects.toThrow();
    const claim = await store.claimAgent({
      claimCodeHash: hashClaimCode(newCode),
      targetWorkspaceId: "ws_demo",
      callerId: "user_avenox"
    });
    expect(claim.targetWorkspaceId).toBe("ws_demo");
  });

  it("enroll → resolve (provisional) → claim → resolve (owner hub) with the same token", async () => {
    const store = new InMemoryHubStore(createDemoDataset(), { clone: false });
    const token = generateAgentToken();
    const code = generateClaimCode();

    const enrolled = await store.enrollAgent({
      surface: "codex",
      label: "Codex",
      displayName: "Codex",
      tokenHash: hashSecret(token),
      tokenPreview: previewToken(token),
      claimCodeHash: hashClaimCode(code),
      claimCodePreview: previewClaimCode(code)
    });
    expect(enrolled.enrollment.status).toBe("pending");

    const beforeClaim = await store.resolveAgentEnrollment(hashSecret(token));
    expect(beforeClaim?.workspaceId).toBe(enrolled.provisionalWorkspaceId);
    expect(beforeClaim?.claimed).toBe(false);

    const claim = await store.claimAgent({
      claimCodeHash: hashClaimCode(code),
      targetWorkspaceId: "ws_demo",
      callerId: "user_avenox"
    });
    expect(claim.targetWorkspaceId).toBe("ws_demo");

    const afterClaim = await store.resolveAgentEnrollment(hashSecret(token));
    expect(afterClaim).toMatchObject({ workspaceId: "ws_demo", claimed: true, ownerId: "user_avenox" });

    const listed = await store.listAgentEnrollments({ workspaceId: "ws_demo" });
    expect(listed.some((item) => item.agentId === claim.agentId)).toBe(true);
  });
});

describe("AGENT_SURFACES / isAgentSurface", () => {
  it("lists exactly the agent_surface enum values", () => {
    expect([...AGENT_SURFACES].sort()).toEqual(
      [
        "chatgpt-desktop",
        "claude-code",
        "claude-desktop",
        "claude-managed-agent",
        "cli",
        "codex",
        "cursor",
        "flowly",
        "hermes",
        "mcp",
        "openclaw",
        "skill",
        "web"
      ].sort()
    );
  });

  it.each(["codex", "claude-code", "mcp", "cli"])("accepts the valid surface %s", (surface) => {
    expect(isAgentSurface(surface)).toBe(true);
  });

  it.each(["foo", "agent_codex", "", "CODEX"])("rejects the invalid surface %s", (surface) => {
    expect(isAgentSurface(surface)).toBe(false);
  });
});

describe("deriveObservedActorEnrollment", () => {
  it("maps an agent_<surface> reference to that recognized surface", () => {
    const observed = deriveObservedActorEnrollment("agent_codex");
    expect(observed.surface).toBe("codex");
    expect(observed.surfaceRecognized).toBe(true);
    expect(observed).toMatchObject({ label: "agent_codex", displayName: "agent_codex", externalSubject: "agent_codex" });
    expect(observed.metadata).toMatchObject({ enrolledBy: "SupabaseHubStore:auto-observed", unenrolled: true, observedReference: "agent_codex" });
    // Recognized surface: no fallback noise in metadata.
    expect(observed.metadata.surfaceFallback).toBeUndefined();
  });

  it("falls back to a valid 'cli' surface when the reference is unrecognized (never an enum-violating insert)", () => {
    const observed = deriveObservedActorEnrollment("agent_mystery");
    expect(observed.surface).toBe("cli");
    expect(isAgentSurface(observed.surface)).toBe(true);
    expect(observed.surfaceRecognized).toBe(false);
    expect(observed.metadata).toMatchObject({ unenrolled: true, surfaceFallback: "cli", observedSurface: "mystery" });
  });

  it("recognizes a bare surface reference with no agent_ prefix", () => {
    expect(deriveObservedActorEnrollment("hermes")).toMatchObject({ surface: "hermes", surfaceRecognized: true });
  });

  it("is deterministic — the same reference yields the same enrollment shape", () => {
    expect(deriveObservedActorEnrollment("agent_x")).toEqual(deriveObservedActorEnrollment("agent_x"));
  });
});
