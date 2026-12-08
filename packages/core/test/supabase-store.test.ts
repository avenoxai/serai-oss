import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import {
  generateAgentToken,
  generateClaimCode,
  hashClaimCode,
  hashSecret,
  previewClaimCode,
  previewToken
} from "../src/agent-enrollment.js";
import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import { loadAgentHandoff, openAgentHandoff } from "../src/handoff.js";
import { createReceipt } from "../src/receipt.js";
import { createSkillLoadAttributionEvent } from "../src/skill-attribution.js";
import { retrieveForContext } from "../src/retrieval.js";
import { aggregateSkillForgeObservations } from "../src/skill-forge-aggregation.js";
import { createSkillCandidate, isSkillLoadableByActor } from "../src/skills.js";
import { resolveHostSkillHintAugmentation } from "../src/host-integration.js";
import { resolveSoulContext } from "../src/soul.js";
import { cliDispatchHydrationOptions, createEmptyDataset, createRuntimeStore, getRuntimeSupabaseClient, hydrationSectionsForCliCommand, InMemoryHubStore } from "../src/store.js";
import { boundedNonJsonErrorBody, buildWarRoomEventRow, createRetrievalEmbeddingProvider, createSupabaseFetchWithTimeout, NON_JSON_ERROR_BODY_SNIPPET_LENGTH, hasSupabaseRuntimeEnv, hydratePrincipalRef, parseSupabaseVector, persistCoachSuppression, persistOwnerElevationGrant, projectLookupCandidates, REFRESH_EVENT_PAGE_SIZE, REFRESH_EVENT_WINDOW, refreshEventOrderColumn, refreshEventPageSize, refreshRowOrderColumn, scopeCacheTtlMs, SupabaseHubStore, supabaseTimeoutMs, type SupabaseStoreContext } from "../src/supabase-store.js";
import { NON_JSON_ERROR_BODY_READ_LIMIT_BYTES } from "../src/supabase/runtime-config.js";
import { createResourceVersion } from "../src/versioning.js";
import { buildWarRoomEvent } from "../src/war-room.js";
import { combinedStoreSource, storeEntrySource, storeRefreshSource } from "./helpers/supabase-source-tree.js";
import {
  SKILL_FORGE_OBSERVATION_PROJECTION_VIEW,
  SKILL_FORGE_OBSERVATION_WINDOW_PROJECTION_VIEW,
  mapSkillImprovementRow,
  mapSkillRow
} from "../src/supabase/repositories/skills.js";
import { mapToolInvocationOutboxRow } from "../src/supabase/repositories/misc-leaves-2.js";
import { createSupabaseStoreContext } from "../src/supabase/context.js";
import { getDatasetHydrationDiagnostics } from "../src/store/hydration.js";
import { FacetFreshnessTracker } from "../src/supabase/facet-freshness.js";
import { RETRIEVAL_RECEIPT_HYDRATION_COLUMNS, WORKFLOW_TASK_HYDRATION_COLUMNS } from "../src/supabase/refresh.js";
import { mapRetrievalReceiptRow } from "../src/supabase/row-mappers.js";
import { buildRetrievalEmbeddingCandidates } from "../src/supabase/retrieval-runtime.js";
import type { SearchableRecord } from "../src/retrieval/records.js";
import type { CoachSuppression, ContextSource, DocumentRecord, DocumentRevision, HealthScoreSnapshot, HubActor, HubDataset, OwnerApiKeyRecord, OwnerElevationGrant, ResourceShareGrant, ResourceVersionRecord, SkillCandidate, SkillImprovementRecommendation, SkillOutcomeEvent, SkillSyncState, SkillUsageRecord, ToolCallReceipt, ToolInvocationOutboxRecord } from "../src/types.js";
import type { EmbeddingProvider } from "../src/embedding.js";
import { resourceVersionLineageKey, resourceVersionRowFromRpcArgs } from "./helpers/resource-version-rpc.js";

function hasDisposableSupabaseEnv() {
  if (!hasSupabaseRuntimeEnv()) return false;
  const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
  const local = url.includes("127.0.0.1") || url.includes("localhost");
  return local || process.env.SERAI_ALLOW_SHARED_SUPABASE_SMOKE === "1";
}

const describeSupabase = hasDisposableSupabaseEnv() ? describe : describe.skip;

function requestExtendedSurfaceApproval(store: SupabaseHubStore, input: Parameters<SupabaseHubStore["requestApproval"]>[0], decidedBy: string) {
  const requested = store.requestApproval(input);
  store.decideApproval({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    approvalId: requested.approval.id,
    decision: "approved",
    decidedBy,
    ownerOverride: true
  });
  const consumed = store.consumeApproval(requested.approval.id, requested.receipt.id);
  return { ...requested, consumed };
}

function deterministicUuidForTest(seed: string): string {
  const hash = createHash("sha256").update(seed).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-${((parseInt(hash[16] ?? "0", 16) & 0x3) | 0x8).toString(16)}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function createSupabaseTestClient(): SupabaseClient {
  const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Supabase integration test env disappeared.");
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
}

async function expectSupabaseOk(label: string, result: PromiseLike<{ error: { message: string } | null }>) {
  const { error } = await result;
  if (error) throw new Error(`${label}: ${error.message}`);
}

async function createAuthUser(client: SupabaseClient, email: string): Promise<string> {
  const { data, error } = await client.auth.admin.createUser({
    email,
    password: "FAKE_TEST_PASSWORD_1234567890!",
    email_confirm: true,
    user_metadata: { name: "Serai integration test user", seeded: true }
  });
  if (error) throw new Error(`auth user create: ${error.message}`);
  if (!data.user?.id) throw new Error("auth user create: missing user id");
  return data.user.id;
}

function restoreEnv(key: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

function createResourceVersionRpcHandler(
  onAppend?: (row: Record<string, unknown>) => void
) {
  const rows: Array<Record<string, unknown>> = [];
  const append = async (name: string, args: Record<string, unknown> = {}) => {
    if (name !== "append_resource_version_atomic") return { data: [], error: null };
    const lineage = resourceVersionLineageKey(args);
    const previous = [...rows].reverse().find((row) => resourceVersionLineageKey({
      p_workspace_id: row.workspace_id,
      p_resource_kind: row.resource_kind,
      p_resource_id: row.resource_id
    }) === lineage);
    const row = resourceVersionRowFromRpcArgs(args, previous);
    rows.push(row);
    onAppend?.(row);
    return { data: row, error: null };
  };
  return (name: string, args: Record<string, unknown> = {}) => {
    if (!["read_retrieval_receipt_window", "read_skill_attribution_event_window", "read_war_room_event_window"].includes(name)) {
      return append(name, args);
    }
    // This recorder models an installation before the optional read-RPC migration. Supabase
    // returns a chainable PostgREST builder even for an absent function, then PGRST202 on await.
    let signal: AbortSignal | undefined;
    const builder: Record<string, unknown> = {
      select: () => builder,
      order: () => builder,
      limit: () => builder,
      abortSignal: (next: AbortSignal) => { signal = next; return builder; },
      then: (fulfilled: (result: unknown) => unknown, rejected?: (reason: unknown) => unknown) => {
        const response = signal?.aborted ? Promise.reject(signal.reason) : Promise.resolve({
          data: null,
          error: { code: "PGRST202", message: `Could not find the function public.${name} in the schema cache` }
        });
        return response.then(fulfilled, rejected);
      }
    };
    return builder;
  };
}

describe("createRuntimeStore persistence precedence", () => {
  it("uses JSONL before in-memory when only SERAI_STORE_PATH is present", () => {
    const previousUrl = process.env.SUPABASE_URL;
    const previousPublicUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const previousServiceRole = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const previousStorePath = process.env.SERAI_STORE_PATH;
    try {
      delete process.env.SUPABASE_URL;
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      process.env.SERAI_STORE_PATH = "/tmp/serai-runtime-precedence.jsonl";

      const store = createRuntimeStore(createDemoDataset());
      expect(store.constructor.name).toBe("JsonlHubStore");
      expect(store.capabilities.approvalReservationAtomicity).toBe("local-file-linearizable");
    } finally {
      restoreEnv("SUPABASE_URL", previousUrl);
      restoreEnv("NEXT_PUBLIC_SUPABASE_URL", previousPublicUrl);
      restoreEnv("SUPABASE_SERVICE_ROLE_KEY", previousServiceRole);
      restoreEnv("SERAI_STORE_PATH", previousStorePath);
    }
  });

  it("rejects JSONL when deployment concurrency requires multi-instance one-time approvals", () => {
    const previousUrl = process.env.SUPABASE_URL;
    const previousPublicUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const previousServiceRole = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const previousStorePath = process.env.SERAI_STORE_PATH;
    const previousDeploymentConcurrency = process.env.SERAI_DEPLOYMENT_CONCURRENCY;
    try {
      delete process.env.SUPABASE_URL;
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      process.env.SERAI_STORE_PATH = "/tmp/serai-runtime-multi-instance.jsonl";
      process.env.SERAI_DEPLOYMENT_CONCURRENCY = "multi-instance";

      expect(() => createRuntimeStore(createDemoDataset())).toThrow(
        /multi-instance requires durable-global one-time approval reservation; jsonl provides local-file-linearizable/
      );
    } finally {
      restoreEnv("SUPABASE_URL", previousUrl);
      restoreEnv("NEXT_PUBLIC_SUPABASE_URL", previousPublicUrl);
      restoreEnv("SUPABASE_SERVICE_ROLE_KEY", previousServiceRole);
      restoreEnv("SERAI_STORE_PATH", previousStorePath);
      restoreEnv("SERAI_DEPLOYMENT_CONCURRENCY", previousDeploymentConcurrency);
    }
  });

  it("rejects in-memory when deployment concurrency requires local or multi-instance approvals", () => {
    const previousUrl = process.env.SUPABASE_URL;
    const previousPublicUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const previousServiceRole = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const previousStorePath = process.env.SERAI_STORE_PATH;
    const previousRuntimeMode = process.env.SERAI_RUNTIME_MODE;
    const previousDeploymentConcurrency = process.env.SERAI_DEPLOYMENT_CONCURRENCY;
    try {
      delete process.env.SUPABASE_URL;
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      delete process.env.SERAI_STORE_PATH;
      process.env.SERAI_RUNTIME_MODE = "demo";
      process.env.SERAI_DEPLOYMENT_CONCURRENCY = "local-multiprocess";

      expect(() => createRuntimeStore(createDemoDataset())).toThrow(
        /local-multiprocess requires file or durable CAS for one-time approvals; in-memory provides process-local/
      );
    } finally {
      restoreEnv("SUPABASE_URL", previousUrl);
      restoreEnv("NEXT_PUBLIC_SUPABASE_URL", previousPublicUrl);
      restoreEnv("SUPABASE_SERVICE_ROLE_KEY", previousServiceRole);
      restoreEnv("SERAI_STORE_PATH", previousStorePath);
      restoreEnv("SERAI_RUNTIME_MODE", previousRuntimeMode);
      restoreEnv("SERAI_DEPLOYMENT_CONCURRENCY", previousDeploymentConcurrency);
    }
  });

  it("fails closed in production when no durable store is configured", () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousUrl = process.env.SUPABASE_URL;
    const previousPublicUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const previousServiceRole = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const previousStorePath = process.env.SERAI_STORE_PATH;
    const previousRuntimeMode = process.env.SERAI_RUNTIME_MODE;
    const previousForceDemo = process.env.SERAI_FORCE_DEMO;
    const previousVegrunForceDemo = process.env.VEGRUN_FORCE_DEMO;
    try {
      process.env.NODE_ENV = "production";
      delete process.env.SUPABASE_URL;
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      delete process.env.SERAI_STORE_PATH;
      delete process.env.SERAI_RUNTIME_MODE;
      delete process.env.SERAI_FORCE_DEMO;
      delete process.env.VEGRUN_FORCE_DEMO;

      expect(() => createRuntimeStore(createDemoDataset())).toThrow(/production runtime requires Supabase service-role env or SERAI_STORE_PATH/);
    } finally {
      restoreEnv("NODE_ENV", previousNodeEnv);
      restoreEnv("SUPABASE_URL", previousUrl);
      restoreEnv("NEXT_PUBLIC_SUPABASE_URL", previousPublicUrl);
      restoreEnv("SUPABASE_SERVICE_ROLE_KEY", previousServiceRole);
      restoreEnv("SERAI_STORE_PATH", previousStorePath);
      restoreEnv("SERAI_RUNTIME_MODE", previousRuntimeMode);
      restoreEnv("SERAI_FORCE_DEMO", previousForceDemo);
      restoreEnv("VEGRUN_FORCE_DEMO", previousVegrunForceDemo);
    }
  });

  it("keeps production demo mode durable by requiring SERAI_STORE_PATH", () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousUrl = process.env.SUPABASE_URL;
    const previousPublicUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const previousServiceRole = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const previousStorePath = process.env.SERAI_STORE_PATH;
    const previousRuntimeMode = process.env.SERAI_RUNTIME_MODE;
    try {
      process.env.NODE_ENV = "production";
      delete process.env.SUPABASE_URL;
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      delete process.env.SERAI_STORE_PATH;
      process.env.SERAI_RUNTIME_MODE = "demo";

      expect(() => createRuntimeStore(createDemoDataset())).toThrow(/production demo runtime requires SERAI_STORE_PATH/);
    } finally {
      restoreEnv("NODE_ENV", previousNodeEnv);
      restoreEnv("SUPABASE_URL", previousUrl);
      restoreEnv("NEXT_PUBLIC_SUPABASE_URL", previousPublicUrl);
      restoreEnv("SUPABASE_SERVICE_ROLE_KEY", previousServiceRole);
      restoreEnv("SERAI_STORE_PATH", previousStorePath);
      restoreEnv("SERAI_RUNTIME_MODE", previousRuntimeMode);
    }
  });

  it("allows production runtime when JSONL persistence is explicitly configured", () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousUrl = process.env.SUPABASE_URL;
    const previousPublicUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const previousServiceRole = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const previousStorePath = process.env.SERAI_STORE_PATH;
    const previousRuntimeMode = process.env.SERAI_RUNTIME_MODE;
    try {
      process.env.NODE_ENV = "production";
      delete process.env.SUPABASE_URL;
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      process.env.SERAI_STORE_PATH = "/tmp/serai-runtime-production.jsonl";
      delete process.env.SERAI_RUNTIME_MODE;

      const store = createRuntimeStore(createDemoDataset());
      expect(store.constructor.name).toBe("JsonlHubStore");
    } finally {
      restoreEnv("NODE_ENV", previousNodeEnv);
      restoreEnv("SUPABASE_URL", previousUrl);
      restoreEnv("NEXT_PUBLIC_SUPABASE_URL", previousPublicUrl);
      restoreEnv("SUPABASE_SERVICE_ROLE_KEY", previousServiceRole);
      restoreEnv("SERAI_STORE_PATH", previousStorePath);
      restoreEnv("SERAI_RUNTIME_MODE", previousRuntimeMode);
    }
  });

  it("uses Supabase before JSONL when service-role Supabase env is present", () => {
    const previousUrl = process.env.SUPABASE_URL;
    const previousPublicUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const previousServiceRole = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const previousStorePath = process.env.SERAI_STORE_PATH;
    const previousRuntimeMode = process.env.SERAI_RUNTIME_MODE;
    try {
      process.env.SUPABASE_URL = "http://127.0.0.1:54321";
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      process.env.SUPABASE_SERVICE_ROLE_KEY = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
      process.env.SERAI_STORE_PATH = "/tmp/serai-runtime-precedence.jsonl";
      delete process.env.SERAI_RUNTIME_MODE;

      const store = createRuntimeStore(createDemoDataset());
      expect(store).toBeInstanceOf(SupabaseHubStore);
      expect(store.capabilities.approvalReservationAtomicity).toBe("durable-global-linearizable");
    } finally {
      restoreEnv("SUPABASE_URL", previousUrl);
      restoreEnv("NEXT_PUBLIC_SUPABASE_URL", previousPublicUrl);
      restoreEnv("SUPABASE_SERVICE_ROLE_KEY", previousServiceRole);
      restoreEnv("SERAI_STORE_PATH", previousStorePath);
      restoreEnv("SERAI_RUNTIME_MODE", previousRuntimeMode);
    }
  });

  it("lets SERAI_RUNTIME_MODE=demo ignore repo Supabase env loaded by the CLI dev script", () => {
    const previousUrl = process.env.SUPABASE_URL;
    const previousPublicUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const previousServiceRole = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const previousStorePath = process.env.SERAI_STORE_PATH;
    const previousRuntimeMode = process.env.SERAI_RUNTIME_MODE;
    try {
      process.env.SUPABASE_URL = "http://127.0.0.1:54321";
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      process.env.SUPABASE_SERVICE_ROLE_KEY = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
      delete process.env.SERAI_STORE_PATH;
      process.env.SERAI_RUNTIME_MODE = "demo";

      const store = createRuntimeStore(createDemoDataset());
      expect(store).not.toBeInstanceOf(SupabaseHubStore);
      expect(store.snapshot().workspaces.some((workspace) => workspace.id === "ws_demo")).toBe(true);
    } finally {
      restoreEnv("SUPABASE_URL", previousUrl);
      restoreEnv("NEXT_PUBLIC_SUPABASE_URL", previousPublicUrl);
      restoreEnv("SUPABASE_SERVICE_ROLE_KEY", previousServiceRole);
      restoreEnv("SERAI_STORE_PATH", previousStorePath);
      restoreEnv("SERAI_RUNTIME_MODE", previousRuntimeMode);
    }
  });

  it("does not insert unknown owner API keys through the Supabase update path", () => {
    const previousUrl = process.env.SUPABASE_URL;
    const previousPublicUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const previousServiceRole = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const previousRuntimeMode = process.env.SERAI_RUNTIME_MODE;
    try {
      process.env.SUPABASE_URL = "http://127.0.0.1:54321";
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      process.env.SUPABASE_SERVICE_ROLE_KEY = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
      delete process.env.SERAI_RUNTIME_MODE;

      const store = createRuntimeStore(createDemoDataset()) as unknown as SupabaseHubStore;
      const key: OwnerApiKeyRecord = {
        id: randomUUID(),
        ownerId: randomUUID(),
        label: "Unknown",
        keyHash: "a".repeat(64),
        keyPreview: "serai_pat_...xxxxxx",
        createdAt: "2026-06-08T12:00:00.000Z"
      };

      expect(() => store.updateOwnerApiKey(key)).toThrow(/Unknown owner API key/);
    } finally {
      restoreEnv("SUPABASE_URL", previousUrl);
      restoreEnv("NEXT_PUBLIC_SUPABASE_URL", previousPublicUrl);
      restoreEnv("SUPABASE_SERVICE_ROLE_KEY", previousServiceRole);
      restoreEnv("SERAI_RUNTIME_MODE", previousRuntimeMode);
    }
  });

  it("forces the in-memory store (not Supabase) when a demo override flag is set, even with service-role env", () => {
    const previousUrl = process.env.SUPABASE_URL;
    const previousServiceRole = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const previousStorePath = process.env.SERAI_STORE_PATH;
    const previousForceDemo = process.env.SERAI_FORCE_DEMO;
    try {
      process.env.SUPABASE_URL = "http://127.0.0.1:54321";
      process.env.SUPABASE_SERVICE_ROLE_KEY = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
      delete process.env.SERAI_STORE_PATH;
      process.env.SERAI_FORCE_DEMO = "1";
      // Demo override keeps the auth wall and the store consistent (no RLS-bypassing store while the
      // no-auth demo path is active).
      expect(hasSupabaseRuntimeEnv()).toBe(false);
      const store = createRuntimeStore(createDemoDataset());
      expect(store).not.toBeInstanceOf(SupabaseHubStore);
    } finally {
      restoreEnv("SUPABASE_URL", previousUrl);
      restoreEnv("SUPABASE_SERVICE_ROLE_KEY", previousServiceRole);
      restoreEnv("SERAI_STORE_PATH", previousStorePath);
      restoreEnv("SERAI_FORCE_DEMO", previousForceDemo);
    }
  });
});

describe("hasSupabaseRuntimeEnv", () => {
  it("is true with a service-role url + key", () => {
    expect(
      hasSupabaseRuntimeEnv({ SUPABASE_URL: "https://x.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "k" } as NodeJS.ProcessEnv)
    ).toBe(true);
  });

  it("is false without a service-role key", () => {
    expect(hasSupabaseRuntimeEnv({ SUPABASE_URL: "https://x.supabase.co" } as NodeJS.ProcessEnv)).toBe(false);
  });

  it.each(["SERAI_FORCE_DEMO", "VEGRUN_FORCE_DEMO"])(
    "is false when %s=1 even with full service-role env (keeps the auth wall + store consistent)",
    (flag) => {
      expect(
        hasSupabaseRuntimeEnv({
          SUPABASE_URL: "https://x.supabase.co",
          SUPABASE_SERVICE_ROLE_KEY: "k",
          [flag]: "1"
        } as NodeJS.ProcessEnv)
      ).toBe(false);
    }
  );

  it("is false when SERAI_RUNTIME_MODE=demo even with full service-role env", () => {
    expect(
      hasSupabaseRuntimeEnv({
        SUPABASE_URL: "https://x.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "k",
        SERAI_RUNTIME_MODE: "demo"
      } as NodeJS.ProcessEnv)
    ).toBe(false);
  });
});

describe("Supabase pgvector helpers", () => {
  it("rejects malformed numeric env overrides instead of partially parsing them", () => {
    expect(scopeCacheTtlMs({ SERAI_SCOPE_CACHE_TTL_MS: "250ms" } as NodeJS.ProcessEnv)).toBe(30_000);
    expect(supabaseTimeoutMs({ SERAI_SUPABASE_TIMEOUT_MS: "10000abc" } as NodeJS.ProcessEnv)).toBe(10_000);
  });

  it("falls back from the demo proj_serai alias to the self-serve default project slug", () => {
    expect(projectLookupCandidates("proj_serai")).toEqual(["serai", "default"]);
    expect(projectLookupCandidates("serai")).toEqual(["serai", "default"]);
    expect(projectLookupCandidates("proj_avenoxos")).toEqual(["avenoxos"]);
    expect(projectLookupCandidates("00000000-0000-0000-0000-000000000001")).toEqual(["00000000-0000-0000-0000-000000000001"]);
  });

  it("hydrates pgvector wire strings and array payloads into numeric embeddings", () => {
    expect(parseSupabaseVector("[0.1, -2, 3.5]")).toEqual([0.1, -2, 3.5]);
    expect(parseSupabaseVector([0.25, "0.5", "bad", 1])).toEqual([0.25, 0.5, 1]);
    expect(parseSupabaseVector("[]")).toBeUndefined();
  });

  it("keeps Supabase context retrieval on the live pgvector RPC path", () => {
    const source = storeEntrySource;
    const retrievalRuntimeSource = readFileSync(new URL("../src/supabase/retrieval-runtime.ts", import.meta.url), "utf8");
    const retrievalEmbeddingsSource = readFileSync(new URL("../src/supabase/retrieval-embeddings.ts", import.meta.url), "utf8");
    const retrievalProviderSource = readFileSync(new URL("../src/retrieval/embedding-provider.ts", import.meta.url), "utf8");

    expect(source).toContain("async getContextAsync");
    expect(source).toContain("retrievalSkippedByPurpose");
    expect(source).toContain("const bundle = buildContextBundle(this.dataset, normalizedInput);");
    expect(source.indexOf("retrievalSkippedByPurpose")).toBeLessThan(source.indexOf("const retrieval = await retrieveContextViaPgvector(this.ctx, normalizedInput"));
    expect(retrievalRuntimeSource).toContain('ctx.client.rpc("hybrid_retrieve_embeddings"');
    expect(retrievalRuntimeSource).toContain("retrieveForContextFromSqlRows");
    expect(retrievalRuntimeSource).toContain("markRetrievalResultDegraded");
    // Even a timer keeps the CLI alive once maintenance I/O starts. The read entrypoint
    // must not call either maintenance helper; the daemon still owns the job below.
    const readPathSource = retrievalRuntimeSource.slice(retrievalRuntimeSource.indexOf("export async function retrieveContextViaPgvector("));
    expect(readPathSource).not.toContain("noteRetrievalMaintenanceDue(");
    expect(readPathSource).not.toContain("runRetrievalEmbeddingMaintenance(");
    expect(retrievalRuntimeSource).toContain("export async function runRetrievalEmbeddingMaintenance(");
    // The provider factory itself lives in retrieval/embedding-provider.ts: it is pure env-driven
    // construction and its other caller (the local vector-cache scorer) is strictly offline, so it
    // must not sit behind the Supabase runtime graph. What this guards is that the Supabase
    // retrieval path still resolves a REAL Gemini provider through that factory — asserted here on
    // the factory's own module plus the seam, not on where the class name happens to be typed.
    expect(retrievalEmbeddingsSource).toContain("createRetrievalEmbeddingProvider");
    expect(retrievalProviderSource).toContain("GeminiEmbeddingProvider");
    expect(retrievalEmbeddingsSource).toContain("embeddingInputHash");
    // syncbloat-0923 H3: the existing-row lookup learns vector presence from a NOT NULL filter
    // instead of downloading every candidate's vector.
    expect(retrievalRuntimeSource).toContain("selectRetrievalEmbeddingRowsWithVector(");
    expect(retrievalEmbeddingsSource).toContain('.not("embedding", "is", null)');
    expect(retrievalEmbeddingsSource).not.toMatch(/\.select\("[^"]*\bembedding,/);
    // The lookups select through column constants, so pin the constants themselves: a bare
    // `embedding` column (not `embedding_model`/`embedding_dimensions`) must never come back.
    const lookupColumnLists = [...retrievalEmbeddingsSource.matchAll(/_LOOKUP_COLUMNS\s*=\s*"([^"]*)"/g)].map(
      (match) => match[1] ?? "",
    );
    expect(lookupColumnLists).toHaveLength(2);
    for (const columns of lookupColumnLists) {
      expect(columns.split(",").map((column) => column.trim())).not.toContain("embedding");
    }
    expect(retrievalRuntimeSource).toContain("classifyRetrievalEmbeddingCandidates");
    expect(retrievalEmbeddingsSource).toContain("classifyRetrievalEmbeddingCandidates");
    expect(retrievalEmbeddingsSource).toContain("retrievalEmbeddingNeedsMetadataRefresh");
    expect(retrievalRuntimeSource).toContain("gcSupersededDocumentEmbeddings");
  });

  it("passes plaintext durable tokens to the service-role enrollment revoke RPC", () => {
    const source = readFileSync(new URL("../src/supabase/repositories/enrollment.ts", import.meta.url), "utf8");

    expect(source).toContain('ctx.client.rpc("revoke_agent_enrollment_by_token"');
    expect(source).toContain("p_token: input.token");
    expect(source).toContain("requires the plaintext durable agent token");
  });

  it("does not let same-run idempotency lookup skip later run row updates", () => {
    const source = combinedStoreSource;

    expect(source).toContain("const persistedRunId = isUuid(snapshot.id) ? snapshot.id : deterministicUuid(`run:${snapshot.id}`)");
    expect(source).toContain('if (existing.data && getRowString(existing.data, "id") !== persistedRunId)');
    expect(source).toContain("id: persistedRunId");
    expect(source).toContain("context_snapshot_id: snapshot.contextSnapshotId");
    expect(source).toContain("finished_at: snapshot.finishedAt ?? null");
  });

  it("scopes receipt idempotency lookups to the receipt ledger boundary", () => {
    const source = combinedStoreSource;
    const anchor = source.indexOf("export async function persistReceipt");
    expect(anchor).toBeGreaterThan(-1);
    const body = source.slice(anchor, source.indexOf("export async function persistRetrievalUsage", anchor));
    const helperStart = body.indexOf("const findExistingIdempotentReceipt");
    const helperEnd = body.indexOf("\n  };", helperStart);
    expect(helperStart).toBeGreaterThan(-1);
    expect(helperEnd).toBeGreaterThan(helperStart);
    const helper = body.slice(helperStart, helperEnd);

    expect(helper).toContain('.eq("workspace_id", refs.workspaceId)');
    expect(helper).toContain('.eq("actor_id", refs.actorId)');
    expect(helper).toContain('.eq("idempotency_key", receipt.idempotencyKey)');
    expect(helper).toContain('query = nullableEq(query, "project_id", refs.projectId);');
    expect(helper).toContain('query = nullableEq(query, "session_id", sessionId);');
    expect(body).toContain('findExistingIdempotentReceipt("idempotency lookup")');
    expect(body).toContain('findExistingIdempotentReceipt("idempotency duplicate lookup")');
  });

  it("selects Gemini embeddings for Supabase retrieval unless demo/test fallback is explicit", () => {
    expect(createRetrievalEmbeddingProvider({
      GEMINI_API_KEY: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
      SERAI_RETRIEVAL_EMBEDDING_MODEL: "google/gemini-embedding-2"
    }).name).toBe("gemini");
    expect(createRetrievalEmbeddingProvider({
      SERAI_RETRIEVAL_EMBEDDING_PROVIDER: "deterministic"
    }).name).toBe("deterministic-test");
    expect(createRetrievalEmbeddingProvider({}).name).toBe("gemini");
  });
});

describe("hydratePrincipalRef (deleted-principal hydration)", () => {
  it("preserves a present principal id", () => {
    expect(hydratePrincipalRef("00000000-0000-4000-8000-000000000abc")).toBe("00000000-0000-4000-8000-000000000abc");
  });

  it("maps a deleted (NULL/absent) principal to null, NOT an empty string", () => {
    // The schema FK is ON DELETE SET NULL, so a missing value means the actor was
    // deleted — auth/audit must be able to tell that apart from a real id.
    expect(hydratePrincipalRef(null)).toBeNull();
    expect(hydratePrincipalRef(undefined)).toBeNull();
    // Regression: the old `?? ""` coercion conflated deleted with unknown/never-set.
    expect(hydratePrincipalRef(null)).not.toBe("");
  });
});

describe("buildWarRoomEventRow (war-room sequence authority, LG4)", () => {
  const event = buildWarRoomEvent({
    sequence: 999, // app-provisional value that must NOT be persisted
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    eventType: "tool_call_started",
    safeTitle: "Codex ran github.create_issue",
    safePayload: { toolName: "github.create_issue" }
  });

  it("omits the sequence column so the Postgres sequence default assigns it", () => {
    const row = buildWarRoomEventRow(event, (value) => value);
    expect(Object.prototype.hasOwnProperty.call(row, "sequence")).toBe(false);
  });

  it("carries the safe envelope and metadata needed to persist the row", () => {
    const row = buildWarRoomEventRow(event, (value) => value);
    expect(row.safe_title).toBe("Codex ran github.create_issue");
    expect(row.safe_payload).toEqual({ toolName: "github.create_issue" });
    expect(row.event_type).toBe("tool_call_started");
    expect(row.occurred_at).toBe(event.occurredAt);
    expect(row.idempotency_key).toBeNull();
  });

  it("applies the alias resolver to scoped foreign keys", () => {
    const resolve = (value: string) => (value === "ws_demo" ? "ws-uuid" : value === "proj_serai" ? "proj-uuid" : value);
    const row = buildWarRoomEventRow(event, resolve);
    expect(row.workspace_id).toBe("ws-uuid");
    expect(row.project_id).toBe("proj-uuid");
  });

  it("links a live item only when the live-item resolver confirms a persisted parent", () => {
    const liveItemId = "11111111-1111-4111-8111-111111111111";
    const row = buildWarRoomEventRow({ ...event, liveItemId }, (value) => value, (value) => value);
    expect(row.live_item_id).toBe(liveItemId);
  });

  it("nulls live_item_id when the live item parent has not been confirmed durable", () => {
    const liveItemId = "11111111-1111-4111-8111-111111111111";
    const row = buildWarRoomEventRow({ ...event, liveItemId }, (value) => value, () => undefined);
    expect(row.live_item_id).toBeNull();
  });
});

describe("SupabaseHubStore actor fallback resolution", () => {
  function actorResolverStore() {
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const ownerId = "22222222-2222-4222-8222-222222222222";
    const projects = new Map([
      ["serai", "33333333-3333-4333-8333-333333333333"],
      ["proj_serai", "33333333-3333-4333-8333-333333333333"],
      ["avenoxos", "44444444-4444-4444-8444-444444444444"],
      ["proj_avenoxos", "44444444-4444-4444-8444-444444444444"]
    ]);
    const rows = new Map<string, Array<Record<string, unknown>>>();
    const selectedAgentSurfaces: unknown[] = [];

    function tableRows(table: string): Array<Record<string, unknown>> {
      let value = rows.get(table);
      if (!value) {
        value = [];
        rows.set(table, value);
      }
      return value;
    }

    function makeBuilder(table: string) {
      const filters = new Map<string, unknown>();
      let selected = false;
      let single = false;
      const result = () => {
        if (table === "workspaces") return { data: { id: workspaceId, owner_id: ownerId, slug: "demo" }, error: null };
        if (table === "projects") {
          const lookup = String(filters.get("slug") ?? filters.get("id"));
          const id = projects.get(lookup);
          return { data: id ? { id, owner_id: ownerId, slug: lookup } : null, error: null };
        }
        if (table === "agent_identities" && selected) {
          selectedAgentSurfaces.push(filters.get("surface"));
          return { data: single ? null : [], error: null };
        }
        return { data: single ? null : [], error: null };
      };
      const builder: Record<string, unknown> = {
        select: () => {
          selected = true;
          return builder;
        },
        eq: (column: string, value: unknown) => {
          filters.set(column, value);
          return builder;
        },
        order: () => builder,
        limit: () => builder,
        maybeSingle: () => {
          single = true;
          return builder;
        },
        upsert: (row: Record<string, unknown>) => {
          tableRows(table).push(row);
          return Promise.resolve({ error: null });
        },
        then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve(result()).then(onFulfilled, onRejected)
      };
      return builder;
    }

    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: { from: (table: string) => makeBuilder(table) } as unknown as SupabaseClient
    });
    return { store, tableRows, selectedAgentSurfaces };
  }

  async function resolveActor(store: SupabaseHubStore, actorId: string, projectId?: string) {
    const record = { workspaceId: "ws_demo", actorId, ...(projectId ? { projectId } : {}) };
    return (store as unknown as {
      resolveActorRefs(record: { workspaceId: string; projectId?: string; actorId: string }): Promise<{ actorId: string }>;
    }).resolveActorRefs(record);
  }

  async function resolveOptionalActor(store: SupabaseHubStore, actorId: string, projectId?: string) {
    const record = { workspaceId: "ws_demo", actorId, ...(projectId ? { projectId } : {}) };
    return (store as unknown as {
      resolveOptionalActorId(record: { workspaceId: string; projectId?: string; actorId?: string }): Promise<string | null>;
    }).resolveOptionalActorId(record);
  }


  it("skips agent_identities.surface lookup for unrecognized actor references and records observed fallback", async () => {
    const { store, tableRows, selectedAgentSurfaces } = actorResolverStore();
    await expect(resolveActor(store, "agent_not-a-real-surface", "proj_serai")).resolves.toBeDefined();
    await expect(resolveActor(store, "agent_not-a-real-surface")).resolves.toBeDefined();

    expect(selectedAgentSurfaces).toEqual([]);
    const row = tableRows("agent_identities")[0];
    expect(row).toMatchObject({
      surface: "cli",
      external_subject: "agent_not-a-real-surface",
      metadata: expect.objectContaining({
        unenrolled: true,
        surfaceFallback: "cli",
        observedReference: "agent_not-a-real-surface"
      })
    });
  });

  it("scopes deterministic observed actor ids by workspace and project/global scope", async () => {
    const { store } = actorResolverStore();

    const first = await resolveActor(store, "agent_unenrolled", "proj_serai");
    const replay = await resolveActor(store, "agent_unenrolled", "proj_serai");
    const otherProject = await resolveActor(store, "agent_unenrolled", "proj_avenoxos");
    const global = await resolveActor(store, "agent_unenrolled");

    expect(replay.actorId).toBe(first.actorId);
    expect(otherProject.actorId).not.toBe(first.actorId);
    expect(global.actorId).not.toBe(first.actorId);

    await expect(resolveOptionalActor(store, "agent_unenrolled", "proj_avenoxos")).resolves.toBe(otherProject.actorId);
    await expect(resolveOptionalActor(store, "agent_unenrolled")).resolves.toBe(global.actorId);
  });
});

describe("SupabaseHubStore session binding materialization", () => {
  const ids = {
    session: "11111111-1111-4111-8111-111111111111",
    workspace: "22222222-2222-4222-8222-222222222222",
    projectA: "33333333-3333-4333-8333-333333333333",
    projectB: "44444444-4444-4444-8444-444444444444",
    actor: "55555555-5555-4555-8555-555555555555",
    owner: "66666666-6666-4666-8666-666666666666"
  } as const;

  interface SessionResolverTestSeam {
    resolveSessionId(
      scope: { workspaceId: string; projectId?: string; ownerId: string },
      actorId: string,
      sessionId?: string
    ): Promise<string | undefined>;
  }

  it("does not let a binding-scoped cache relink a hidden sibling project's durable row", async () => {
    const durableSession = {
      id: ids.session,
      workspace_id: ids.workspace,
      project_id: ids.projectA,
      owner_id: ids.owner,
      scope: "project",
      agent_id: ids.actor,
      title: "project A",
      state: { intent: { hash: "intent_a" }, unrelated: { preserve: true } },
      created_at: "2026-05-19T08:00:00.000Z",
      updated_at: "2026-05-19T09:00:00.000Z"
    };
    const durableBefore = JSON.stringify(durableSession);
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
          upsert() {
            if (table === "sessions") sessionUpserts += 1;
            return Promise.resolve({ error: null });
          },
          then(onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
            const matches = table === "sessions" && filters.get("id") === durableSession.id;
            return Promise.resolve({ data: matches ? structuredClone(durableSession) : null, error: null })
              .then(onFulfilled, onRejected);
          }
        };
        return builder;
      }
    } as unknown as SupabaseClient;
    const store = new SupabaseHubStore(createEmptyDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });
    // Private method is intentionally exposed only through this named unit-test seam.
    const resolverStore = store as unknown as SessionResolverTestSeam;

    await expect(resolverStore.resolveSessionId({
      workspaceId: ids.workspace,
      projectId: ids.projectA,
      ownerId: ids.owner
    }, ids.actor, ids.session)).resolves.toBe(ids.session);
    await expect(resolverStore.resolveSessionId({
      workspaceId: ids.workspace,
      projectId: ids.projectB,
      ownerId: ids.owner
    }, ids.actor, ids.session)).rejects.toThrow(/different workspace\/actor\/project scope/);

    expect(store.snapshot().sessions).toEqual([]);
    expect(sessionUpserts).toBe(0);
    expect(JSON.stringify(durableSession)).toBe(durableBefore);
  });
});


describe("SupabaseHubStore.flush surfaces an enqueued-write failure exactly once (S1/BUG-1)", () => {
  // BUG-1 mechanism: store mutations enqueue their DB write fire-and-forget (e.g.
  // appendOwnerApiKey -> persistOwnerApiKey -> upsert). When that write rejects (a DB
  // check-constraint like workspace_members_identity_check), the failure is recorded on
  // `pendingFailure` AND the pending promise itself rejects. The CLI dispatch path drains
  // writes with flush() inside its try, catches the rejection, then runs a DEFENSIVE second
  // flush() inside the catch block (unguarded). Before the fix, the first flush threw via
  // `await Promise.all(pending)` WITHOUT clearing `pendingFailure`, so the second flush threw
  // AGAIN off the retained `pendingFailure` — escaping the catch and clobbering the structured
  // `{error}` --json envelope with a raw oclif stack on STDERR. The store contract the CLI
  // relies on: a single enqueued-write failure surfaces through flush() exactly once; a
  // subsequent flush() is a clean no-op.
  function failingWriteStore(failureMessage: string) {
    const rejectingClient = {
      from: (_table: string) => ({
        upsert: () => Promise.resolve({ error: { message: failureMessage } })
      })
    } as unknown as SupabaseClient;
    return new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: rejectingClient
    });
  }

  function enqueueFailingWrite(store: SupabaseHubStore) {
    // appendOwnerApiKey -> persistOwnerApiKey -> upsert("owner_api_keys", ...): a persist that
    // goes straight to the (rejecting) upsert, exercising the real enqueue/flush primitives.
    store.appendOwnerApiKey({
      id: "00000000-0000-4000-8000-00000000a1b2",
      ownerId: "00000000-0000-4000-8000-00000000c3d4",
      label: "loop-s1-bug1",
      keyHash: "FAKE_TEST_HASH_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      keyPreview: "sk-FAKE...0000",
      createdAt: "2026-06-19T00:00:00.000Z"
    });
  }

  function successfulWriteStore() {
    const client = {
      from: (_table: string) => ({ upsert: () => Promise.resolve({ error: null }) })
    } as unknown as SupabaseClient;
    return new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });
  }

  it("reports each written table once and drains the report on the next flush", async () => {
    const store = successfulWriteStore();
    const ctx = createSupabaseStoreContext(store);
    ctx.enqueue(() => ctx.upsert("memories", { id: "memory_flush_outcome" }));
    ctx.enqueue(() => ctx.upsert("approval_requests", { id: "approval_flush_outcome" }));
    ctx.enqueue(() => ctx.upsert("memories", { id: "memory_flush_outcome_2" }));
    await expect(store.flush()).resolves.toEqual({ writtenTables: ["memories", "approval_requests"] });
    await expect(store.flush()).resolves.toEqual({ writtenTables: [] });
  });

  it("invalidates recorded tables even when the write batch fails", async () => {
    const store = failingWriteStore("memory write failed");
    const tracker = new FacetFreshnessTracker({ ttlMs: 10_000, alwaysFresh: [] });
    tracker.stampHydrated("scope", ["documents", "contextSources", "memory"], []);
    (store as unknown as { freshness: FacetFreshnessTracker }).freshness = tracker;
    const ctx = createSupabaseStoreContext(store);
    ctx.enqueue(() => ctx.upsert("memories", { id: "memory_flush_failure" }));

    await expect(store.flush()).rejects.toThrow(/memory write failed/);
    expect(tracker.plan({ scopeKey: "scope", sections: ["documents", "memory"] })).toEqual({
      hydrate: ["kernel", "memory"],
      skippedFresh: ["documents", "contextSources"]
    });
  });

  it("rejects the FIRST flush with the underlying write failure", async () => {
    const store = failingWriteStore("workspace_members_identity_check violated");
    enqueueFailingWrite(store);
    await expect(store.flush()).rejects.toThrow(/workspace_members_identity_check/);
  });

  it("attributes a deferred MCP registration failure to the operation that queued it", async () => {
    const store = failingWriteStore("duplicate key value violates mcp_connections_project_name_idx");
    store.registerMcpConnection({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Attributed MCP",
      transport: "http",
      endpoint: "https://mcp.example.test/mcp"
    });

    await expect(store.flush()).rejects.toThrow(/Queued write from registerMcpConnection failed:/);
  });

  it("does NOT re-throw on a defensive SECOND flush after the failure is surfaced", async () => {
    const store = failingWriteStore("workspace_members_identity_check violated");
    enqueueFailingWrite(store);
    // First flush drains + surfaces the failure (the CLI try-block flush).
    await expect(store.flush()).rejects.toThrow(/workspace_members_identity_check/);
    // Second flush is the CLI catch-block's defensive drain. It MUST be a clean no-op so the
    // structured {error} envelope is what reaches the caller — not a second raw throw.
    await expect(store.flush()).resolves.toMatchObject({ writtenTables: expect.any(Array) });
  });
});

describe("SupabaseHubStore operation-cycle CAS materialization compensation", () => {
  it("abandons a reserved slot after materialization failure so the next open succeeds", async () => {
    const durable = {
      workspaceId: deterministicUuidForTest("cycle-cas-workspace"),
      projectId: deterministicUuidForTest("cycle-cas-project"),
      ownerId: deterministicUuidForTest("cycle-cas-owner"),
      actorId: deterministicUuidForTest("cycle-cas-actor")
    };
    let slotOpen = false;
    let cycleNumber = 0;
    let compensation: Record<string, unknown> | undefined;
    const client = {
      rpc: async (name: string, args: Record<string, unknown>) => {
        expect(name).toBe("operation_cycle_open_once");
        if (slotOpen) return { data: null, error: null };
        slotOpen = true;
        cycleNumber += 1;
        return { data: { id: args.p_cycle_id, cycle_number: cycleNumber, metadata: {} }, error: null };
      },
      from: (table: string) => ({
        update: (values: Record<string, unknown>) => ({
          eq: async () => {
            expect(table).toBe("operation_cycles");
            compensation = values;
            if (values.status === "abandoned") slotOpen = false;
            return { error: null };
          }
        })
      })
    } as unknown as SupabaseClient;

    const seedStore = new InMemoryHubStore(createDemoDataset());
    const operation = seedStore.createOperation({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Recoverable growth cycle",
      slug: "recoverable-growth-cycle",
      status: "active",
      kpis: []
    }).record;
    const store = new SupabaseHubStore(seedStore.snapshot(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });
    const seam = store as unknown as {
      resolveScope: () => Promise<{ workspaceId: string; projectId: string; ownerId: string }>;
      resolveOptionalActorId: () => Promise<string>;
      flush: () => Promise<{ writtenTables: string[] }>;
      appendRun: SupabaseHubStore["appendRun"];
      appendRunEvent: SupabaseHubStore["appendRunEvent"];
      appendReceipt: SupabaseHubStore["appendReceipt"];
      appendWorkflowTask: SupabaseHubStore["appendWorkflowTask"];
      appendOperationCycle: SupabaseHubStore["appendOperationCycle"];
    };
    seam.resolveScope = async () => ({ workspaceId: durable.workspaceId, projectId: durable.projectId, ownerId: durable.ownerId });
    seam.resolveOptionalActorId = async () => durable.actorId;
    seam.flush = async () => ({ writtenTables: [] });

    const upsertLocal = <T extends { id: string }>(collection: T[], record: T): T => {
      const index = collection.findIndex((item) => item.id === record.id);
      if (index >= 0) collection[index] = record;
      else collection.push(record);
      return record;
    };
    const snapshot = store.snapshot();
    seam.appendRunEvent = (record) => upsertLocal(snapshot.runEvents, record);
    seam.appendReceipt = (record) => upsertLocal(snapshot.receipts, record);
    seam.appendWorkflowTask = (record) => upsertLocal(snapshot.workflowTasks, record);
    seam.appendOperationCycle = (record) => upsertLocal(snapshot.operationCycles, record);
    seam.appendRun = () => {
      throw new Error("injected run materialization failure");
    };

    const openInput = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      operationRef: operation.slug,
      windowStart: "2026-07-06T00:00:00.000Z",
      windowEnd: "2026-07-13T00:00:00.000Z"
    };
    await expect(store.openOperationCycleAtomic(openInput)).rejects.toThrow(/retry.*materialization.*injected run materialization failure/i);
    expect(compensation).toMatchObject({
      status: "abandoned",
      metadata: { openFailure: { reason: "injected run materialization failure", timestamp: expect.any(String) } }
    });

    seam.appendRun = (record) => upsertLocal(snapshot.runs, record);
    const retried = await store.openOperationCycleAtomic(openInput);
    expect(retried.outcome).toBe("opened");
    expect(retried.cycle.cycleNumber).toBe(2);
  });
});


describe("SupabaseHubStore local version-ledger mirror", () => {
  const workspaceId = deterministicUuidForTest("resource-version-worm-workspace");
  const projectId = deterministicUuidForTest("resource-version-worm-project");
  const ownerId = deterministicUuidForTest("resource-version-worm-owner");
  const actorId = deterministicUuidForTest("resource-version-worm-actor");

  function makeResourceVersion(overrides: Partial<ResourceVersionRecord> = {}): ResourceVersionRecord {
    const { version } = createResourceVersion({
      dataset: createEmptyDataset(),
      workspaceId,
      projectId,
      actorId,
      resourceKind: "document",
      resourceId: "doc_append_only_probe",
      resourceName: "Append-only probe",
      snapshot: { body: "initial" },
      changeSummary: "Initial version."
    });
    return {
      ...version,
      id: "rv_append_only_probe",
      ...overrides
    };
  }

  function resourceVersionWriteStore() {
    const rows = new Map<string, Array<Record<string, unknown>>>();
    const tableRows = (table: string) => {
      const existing = rows.get(table);
      if (existing) return existing;
      const value: Array<Record<string, unknown>> = [];
      rows.set(table, value);
      return value;
    };
    const makeBuilder = (table: string) => {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        order: () => builder,
        limit: () => builder,
        maybeSingle: () => builder,
        upsert: (row: Record<string, unknown>) => {
          tableRows(table).push(row);
          return Promise.resolve({ error: null });
        },
        then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => {
          if (table === "workspaces") return Promise.resolve({ data: { id: workspaceId, owner_id: ownerId, slug: "demo" }, error: null }).then(onFulfilled, onRejected);
          if (table === "projects") return Promise.resolve({ data: { id: projectId, owner_id: ownerId, slug: "serai" }, error: null }).then(onFulfilled, onRejected);
          return Promise.resolve({ data: null, error: null }).then(onFulfilled, onRejected);
        }
      };
      return builder;
    };
    const client = {
      from: (table: string) => makeBuilder(table),
      rpc: async (name: string, args: Record<string, unknown>) => {
        if (name !== "append_resource_version_atomic") return { data: null, error: null };
        const lineage = resourceVersionLineageKey(args);
        const existingRows = tableRows("resource_versions");
        const previous = [...existingRows].reverse().find((row) => resourceVersionLineageKey({
          p_workspace_id: row.workspace_id,
          p_resource_kind: row.resource_kind,
          p_resource_id: row.resource_id
        }) === lineage);
        const row = resourceVersionRowFromRpcArgs(args, previous);
        existingRows.push(row);
        return { data: row, error: null };
      }
    } as unknown as SupabaseClient;
    const store = new SupabaseHubStore(createEmptyDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });
    return { store, rows };
  }

  function versionRow(version: ResourceVersionRecord): Record<string, unknown> {
    return {
      id: version.id,
      workspace_id: version.workspaceId,
      project_id: version.projectId ?? null,
      scope: version.scope,
      resource_kind: version.resourceKind,
      resource_id: version.resourceId,
      resource_name: version.resourceName,
      version: version.version,
      operation: version.operation,
      status: version.status,
      actor_id: version.actorId ?? null,
      parent_version_id: version.parentVersionId ?? null,
      source_receipt_ids: version.sourceReceiptIds,
      content_hash: version.contentHash,
      previous_content_hash: version.previousContentHash ?? null,
      snapshot: version.snapshot,
      change_summary: version.changeSummary,
      created_at: version.createdAt
    };
  }

  function resourceVersionReadStore(versions: ResourceVersionRecord[], seed = createEmptyDataset()) {
    const inChunks: string[][] = [];
    const eqFilters: Array<{ column: string; value: unknown }> = [];
    const orders: Array<{ column: string; ascending: boolean }> = [];
    const limits: number[] = [];
    let selectCount = 0;

    function makeBuilder(table: string) {
      const localEq = new Map<string, unknown>();
      let localIds: readonly unknown[] | undefined;
      let projectId: string | null | undefined;
      let limit: number | undefined;
      const result = () => {
        if (table !== "resource_versions") return { data: [], error: null };
        let rows = versions.map(versionRow);
        for (const [column, value] of localEq) rows = rows.filter((row) => row[column] === value);
        if (localIds) rows = rows.filter((row) => localIds?.includes(row.id));
        if (projectId !== undefined) rows = rows.filter((row) => row.project_id === projectId || (projectId !== null && row.project_id === null));
        rows.sort((left, right) => Number(right.version) - Number(left.version));
        if (limit !== undefined) rows = rows.slice(0, limit);
        return { data: rows, error: null };
      };
      const builder: Record<string, unknown> = {
        select: () => {
          selectCount++;
          return builder;
        },
        eq: (column: string, value: unknown) => {
          localEq.set(column, value);
          eqFilters.push({ column, value });
          return builder;
        },
        in: (column: string, values: readonly unknown[]) => {
          if (column === "id") {
            localIds = values;
            inChunks.push(values.map(String));
          }
          return builder;
        },
        is: (column: string, value: unknown) => {
          if (column === "project_id" && value === null) projectId = null;
          return builder;
        },
        or: (filter: string) => {
          const match = filter.match(/project_id\.eq\.([^,]+)/);
          if (match?.[1]) projectId = match[1];
          return builder;
        },
        order: (column: string, options?: { ascending?: boolean }) => {
          orders.push({ column, ascending: options?.ascending ?? true });
          return builder;
        },
        limit: (value: number) => {
          limit = value;
          limits.push(value);
          return builder;
        },
        then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve(result()).then(onFulfilled, onRejected)
      };
      return builder;
    }

    const store = new SupabaseHubStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: { from: (table: string) => makeBuilder(table) } as unknown as SupabaseClient
    });
    return { store, inChunks, eqFilters, orders, limits, selectCount: () => selectCount };
  }

  it("keeps resource version appends append-only before queued upserts", async () => {
    const { store, rows } = resourceVersionWriteStore();
    const version = makeResourceVersion();

    store.appendResourceVersion(version);
    store.appendResourceVersion({ ...version });

    expect(store.snapshot().resourceVersions).toEqual([version]);
    expect(() => store.appendResourceVersion({ ...version, changeSummary: "tampered replay" })).toThrow(
      /resource version .* append-only/i
    );
    expect(store.snapshot().resourceVersions).toEqual([version]);

    await store.flush();
    expect(rows.get("resource_versions")).toHaveLength(1);
  });

  it("loads missing resource versions in 200-id chunks and merges them once", async () => {
    const first = makeResourceVersion({ id: "rv_read_first", version: 1 });
    const last = makeResourceVersion({ id: "rv_read_last", version: 2 });
    const ids = Array.from({ length: 201 }, (_, index) => index === 0 ? first.id : index === 200 ? last.id : `rv_missing_${index}`);
    const { store, inChunks } = resourceVersionReadStore([first, last]);

    await expect(store.ensureResourceVersionsLoaded(ids)).resolves.toEqual([first, last]);
    expect(inChunks.map((chunk) => chunk.length)).toEqual([200, 1]);
    expect(store.snapshot().resourceVersions).toEqual([first, last]);
  });

  it("does not query for empty or already-loaded version ids", async () => {
    const loaded = makeResourceVersion({ id: "rv_already_loaded" });
    const seed = createEmptyDataset();
    seed.resourceVersions.push(loaded);
    const { store, selectCount } = resourceVersionReadStore([], seed);

    await expect(store.ensureResourceVersionsLoaded([])).resolves.toEqual([]);
    await expect(store.ensureResourceVersionsLoaded([loaded.id, loaded.id])).resolves.toEqual([loaded]);
    expect(selectCount()).toBe(0);
  });

  it("reads one scoped lineage newest-first with an optional limit", async () => {
    const older = makeResourceVersion({ id: "rv_history_old", resourceId: "doc_history", version: 1 });
    const newer = makeResourceVersion({ id: "rv_history_new", resourceId: "doc_history", version: 2 });
    const other = makeResourceVersion({ id: "rv_history_other", resourceId: "doc_other", version: 3 });
    const { store, eqFilters, orders, limits } = resourceVersionReadStore([older, newer, other]);

    await expect(store.listResourceVersionHistory({
      workspaceId,
      projectId,
      resourceKind: "document",
      resourceId: "doc_history",
      limit: 1
    })).resolves.toEqual([newer]);
    expect(eqFilters).toEqual(expect.arrayContaining([
      { column: "workspace_id", value: workspaceId },
      { column: "resource_kind", value: "document" },
      { column: "resource_id", value: "doc_history" }
    ]));
    expect(orders).toContainEqual({ column: "version", ascending: false });
    expect(limits).toEqual([1]);
  });

  it("rejects divergent database rows that collide with the local append-only mirror", async () => {
    const local = makeResourceVersion({ id: "rv_collision", changeSummary: "local" });
    const remote = { ...local, changeSummary: "remote" };
    const seed = createEmptyDataset();
    seed.resourceVersions.push(local);
    const { store } = resourceVersionReadStore([remote], seed);

    await expect(store.listResourceVersionHistory({
      workspaceId,
      projectId,
      resourceKind: local.resourceKind,
      resourceId: local.resourceId
    })).rejects.toThrow(/resource version .* append-only/i);
    expect(store.snapshot().resourceVersions).toEqual([local]);
  });
});

describe("SupabaseHubStore exact receipt loading", () => {
  function receiptRow(receipt: ToolCallReceipt): Record<string, unknown> {
    return {
      id: receipt.id,
      workspace_id: receipt.workspaceId,
      project_id: receipt.projectId ?? null,
      actor_id: receipt.actorId,
      session_id: receipt.sessionId ?? null,
      tool_name: receipt.toolName,
      risk: receipt.riskLevel,
      input_hash: receipt.inputHash,
      output_hash: receipt.outputHash ?? null,
      approval_id: receipt.approvalId ?? null,
      status: receipt.status,
      idempotency_key: receipt.idempotencyKey ?? null,
      request_hash: receipt.requestHash ?? null,
      sequence: receipt.sequence ?? null,
      started_at: receipt.startedAt,
      completed_at: receipt.completedAt ?? null,
      previous_receipt_hash: receipt.previousReceiptHash ?? null,
      receipt_hash: receipt.receiptHash ?? null,
      safe_summary: receipt.safeSummary ?? {},
      metadata: receipt.metadata ?? {}
    };
  }

  it("loads an out-of-window creation receipt by id before an idempotent schedule retry", async () => {
    const source = new InMemoryHubStore(createEmptyDataset());
    const input = {
      workspaceId: "ws_receipt_window",
      projectId: "proj_receipt_window",
      actorId: "agent_receipt_window",
      surface: "codex" as const,
      name: "Old receipt schedule",
      targetKind: "tool" as const,
      targetToolName: "hub.get_context",
      nextRunAt: "2026-07-01T00:00:00.000Z",
      idempotencyKey: "old-receipt-schedule"
    };
    const created = source.createWorkflowSchedule(input);
    const seed = createEmptyDataset();
    seed.workflowSchedules.push(created.schedule);
    const queriedIds: string[][] = [];
    const builder: Record<string, unknown> = {
      select: () => builder,
      in: (_column: string, ids: string[]) => {
        queriedIds.push(ids);
        return builder;
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve({ data: [receiptRow(created.receipt)], error: null }).then(onFulfilled, onRejected)
    };
    const store = new SupabaseHubStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: { from: () => builder } as unknown as SupabaseClient
    });

    await expect(store.ensureReceiptsLoaded([created.receipt.id])).resolves.toEqual([expect.objectContaining({ id: created.receipt.id })]);
    const retried = store.createWorkflowSchedule(input);

    expect(queriedIds).toEqual([[created.receipt.id]]);
    expect(retried).toMatchObject({ existing: true, schedule: { id: created.schedule.id }, receipt: { id: created.receipt.id } });
    expect(retried.receipt.metadata).not.toMatchObject({ creationReceiptRepair: true });
  });

  it("keeps a genuinely absent receipt absent after the exact lookup", async () => {
    const queriedIds: string[][] = [];
    const builder: Record<string, unknown> = {
      select: () => builder,
      in: (_column: string, ids: string[]) => {
        queriedIds.push(ids);
        return builder;
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve({ data: [], error: null }).then(onFulfilled, onRejected)
    };
    const store = new SupabaseHubStore(createEmptyDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: { from: () => builder } as unknown as SupabaseClient
    });

    await expect(store.ensureReceiptsLoaded(["receipt_genuinely_absent"])).resolves.toEqual([]);
    expect(queriedIds).toEqual([["receipt_genuinely_absent"]]);
    expect(store.snapshot().receipts).toEqual([]);
  });
});


describeSupabase("SupabaseHubStore integration (requires SUPABASE_URL or NEXT_PUBLIC_SUPABASE_URL plus SUPABASE_SERVICE_ROLE_KEY)", () => {
  it("revokes pre-claim enrollments through the plaintext-token RPC only", async () => {
    const store = new SupabaseHubStore(createDemoDataset());
    const token = generateAgentToken();
    const claimCode = generateClaimCode();
    const enrolled = await store.enrollAgent({
      surface: "codex",
      label: "agent-revoke-plaintext-integration",
      displayName: "Agent revoke plaintext integration",
      runtimeFamily: "coding-agent",
      connectionMode: "cli",
      tokenHash: hashSecret(token),
      tokenPreview: previewToken(token),
      claimCodeHash: hashClaimCode(claimCode),
      claimCodePreview: previewClaimCode(claimCode),
      claimTtlMinutes: 60,
      metadata: { test: "revoke-plaintext-token" }
    });

    await expect(store.revokeAgentEnrollment({
      enrollmentId: enrolled.enrollment.id,
      tokenHash: hashSecret(token)
    })).rejects.toThrow(/plaintext durable agent token/);

    const revoked = await store.revokeAgentEnrollment({
      enrollmentId: enrolled.enrollment.id,
      token,
      tokenHash: hashSecret(token)
    });
    expect(revoked.status).toBe("revoked");

    const client = createSupabaseTestClient();
    const { data: pen, error } = await client
      .from("workspaces")
      .select("id")
      .eq("id", enrolled.provisionalWorkspaceId)
      .maybeSingle() as { data: { id: string } | null; error: { message: string } | null };
    if (error) throw new Error(`holding pen lookup: ${error.message}`);
    expect(pen).toBeNull();
  }, 20_000);

  it("round-trips memory, approval, and a receipt hash-chain through a real Supabase project", async () => {
    const store = new SupabaseHubStore(createDemoDataset());
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

    const runId = randomUUID();
    const { memory, receipt: memoryReceipt } = store.recordMemory({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      namespace: "integration.supabase-store",
      subject: `SupabaseHubStore ${runId}`,
      content: "Integration smoke writes through the Supabase runtime store.",
      confidence: 0.91
    });
    const approval = store.requestApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      toolName: "hub.supabase_store_smoke",
      riskLevel: "write",
      reason: "Prove SupabaseHubStore approval persistence.",
      input: { runId, memoryId: memory.id }
    });
    const idempotent = store.appendReceipt(createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "hub.supabase_store_idempotency",
      riskLevel: "write",
      status: "planned",
      idempotencyKey: `supabase-store-${runId}`,
      input: { runId }
    }));
    const duplicate = store.appendReceipt(createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "hub.supabase_store_idempotency",
      riskLevel: "write",
      status: "planned",
      idempotencyKey: `supabase-store-${runId}`,
      input: { runId }
    }));

    expect(duplicate.id).toBe(idempotent.id);
    expect(idempotent.previousReceiptHash).toBeDefined();

    await store.flush();
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });
    const bundle = store.getContext({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: `Supabase retrieval receipt ${runId}`,
      limit: 100
    });
    await store.flush();
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

    const snapshot = store.snapshot();
    expect(bundle.memories.some((item) => item.id === memory.id && item.subject.includes(runId))).toBe(true);
    expect(snapshot.approvals.some((item) => item.id === approval.approval.id)).toBe(true);
    expect(snapshot.receipts.some((item) => item.id === memoryReceipt.id && item.receiptHash)).toBe(true);
    expect(snapshot.retrievalReceipts.some((item) => item.query === `Supabase retrieval receipt ${runId}` && item.citationIds.length > 0)).toBe(true);
    expect(snapshot.receipts.filter((item) => item.idempotencyKey === `supabase-store-${runId}`)).toHaveLength(1);
    expect(snapshot.receipts.every((item) => item.workspaceId === bundle.workspace.id)).toBe(true);
  }, 20_000);

  it("executes async hub_get_context through the pgvector hybrid retrieval RPC", async () => {
    const store = new SupabaseHubStore(createDemoDataset());
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

    const runId = randomUUID();
    const bundle = await store.getContextAsync({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: `hub_get_context ${runId}`,
      budget: { tier: "custom", maxItems: 3, maxTokens: 1_200 },
      forceRefresh: true,
      limit: 20
    });
    await store.flush();

    expect(bundle.items.length).toBeGreaterThan(0);
    expect(bundle.items.length).toBeLessThanOrEqual(3);
    expect(bundle.retrievalReceipt.metadata).toMatchObject({
      execution: "supabase_pgvector_rpc",
      sqlCtePath: "weighted_rrf_exact_match_pure_semantic_escape"
    });

    const client = createSupabaseTestClient();
    const workspaceId = store.resolveRuntimeId("ws_demo");
    const { data: receipts, error: receiptError } = await client
      .from("retrieval_receipts")
      .select("query, metadata")
      .eq("workspace_id", workspaceId)
      .eq("query", `hub_get_context ${runId}`)
      .order("created_at", { ascending: false })
      .limit(1) as { data: Array<{ query: string; metadata: Record<string, unknown> }> | null; error: { message: string } | null };
    if (receiptError) throw new Error(`retrieval receipt lookup: ${receiptError.message}`);
    expect(receipts?.[0]?.metadata?.execution).toBe("supabase_pgvector_rpc");

    const { data: embeddings, error: embeddingError } = await client
      .from("embedding_all")
      .select("id, source_metadata")
      .eq("workspace_id", workspaceId)
      .limit(1) as { data: Array<{ source_metadata: Record<string, unknown> }> | null; error: { message: string } | null };
    if (embeddingError) throw new Error(`embedding_all lookup: ${embeddingError.message}`);
    expect(embeddings?.[0]?.source_metadata?.retrievalRecordId).toEqual(expect.any(String));
  }, 20_000);

  it("hydrates createRuntimeStore before normal runtime use and maps demo semantic ids to database ids", async () => {
    const store = createRuntimeStore(createDemoDataset()) as ReturnType<typeof createRuntimeStore> & {
      refresh(input?: { workspaceId?: string; projectId?: string }): Promise<unknown>;
      flush(): Promise<void>;
      resolveRuntimeId(value: string | undefined): string | undefined;
      recordMemory(input: Parameters<SupabaseHubStore["recordMemory"]>[0]): ReturnType<SupabaseHubStore["recordMemory"]>;
    };

    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });
    const workspaceId = store.resolveRuntimeId("ws_demo");
    const projectId = store.resolveRuntimeId("proj_serai");
    const actorId = store.resolveRuntimeId("agent_codex");

    expect(workspaceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(projectId).toMatch(/^[0-9a-f-]{36}$/);
    expect(actorId).toMatch(/^[0-9a-f-]{36}$/);

    const runId = randomUUID();
    const { memory, receipt } = store.recordMemory({
      workspaceId: workspaceId!,
      projectId,
      actorId: actorId!,
      namespace: "integration.runtime-store",
      subject: `createRuntimeStore hydration ${runId}`,
      content: "createRuntimeStore hydrates Supabase state before writes.",
      confidence: 0.9
    });

    await store.flush();
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });
    const bundle = store.getContext({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      limit: 100
    });

    expect(bundle.workspace.id).toBe(workspaceId);
    expect(bundle.memories.some((item) => item.id === memory.id && item.workspaceId === workspaceId)).toBe(true);
    expect(store.snapshot().receipts.some((item) => item.id === receipt.id && item.workspaceId === workspaceId && item.receiptHash)).toBe(true);
  });

  it("deduplicates receipt idempotency and approval request hashes across store instances", async () => {
    const left = new SupabaseHubStore(createDemoDataset());
    const right = new SupabaseHubStore(createDemoDataset());
    await Promise.all([
      left.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }),
      right.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" })
    ]);

    const runId = randomUUID();
    const idempotencyKey = `supabase-cross-store-${runId}`;
    const receiptA = left.appendReceipt(createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "hub.supabase_cross_store",
      riskLevel: "write",
      status: "planned",
      idempotencyKey,
      input: { runId }
    }));
    const receiptB = right.appendReceipt(createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "hub.supabase_cross_store",
      riskLevel: "write",
      status: "planned",
      idempotencyKey,
      input: { runId }
    }));

    const approvalA = left.requestApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      toolName: "hub.supabase_cross_store_approval",
      riskLevel: "write",
      reason: "Cross-store request hash should deduplicate.",
      input: { runId }
    });
    const approvalB = right.requestApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      toolName: "hub.supabase_cross_store_approval",
      riskLevel: "write",
      reason: "Cross-store request hash should deduplicate.",
      input: { runId }
    });

    await Promise.all([left.flush(), right.flush()]);
    expect(receiptB.id).toBe(receiptA.id);
    expect(approvalB.approval.id).toBe(approvalA.approval.id);

    await left.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });
    expect(left.snapshot().receipts.filter((item) => item.idempotencyKey === idempotencyKey)).toHaveLength(1);
    expect(left.snapshot().approvals.filter((item) => item.requestHash === approvalA.approval.requestHash)).toHaveLength(1);
  });

  it("keeps same-store duplicate approval receipts linked to the persisted approval", async () => {
    const store = new SupabaseHubStore(createDemoDataset());
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

    const runId = randomUUID();
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      toolName: "hub.supabase_same_store_approval",
      riskLevel: "write" as const,
      reason: "Same-store duplicate approval should converge.",
      input: { runId }
    };
    const first = store.requestApproval(input);
    const second = store.requestApproval(input);

    expect(second.approval.id).toBe(first.approval.id);
    expect(first.receipt.approvalId).toBe(first.approval.id);
    expect(second.receipt.approvalId).toBe(first.approval.id);

    await store.flush();
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

    const persistedReceipts = store.snapshot().receipts.filter((item) => item.requestHash === first.approval.requestHash);
    expect(store.snapshot().approvals.filter((item) => item.requestHash === first.approval.requestHash)).toHaveLength(1);
    expect(persistedReceipts).toHaveLength(2);
    expect(persistedReceipts.every((item) => item.approvalId === first.approval.id)).toBe(true);
  });

  it("returns an existing idempotent receipt immediately after semantic ids are aliased by refresh", async () => {
    const store = new SupabaseHubStore(createDemoDataset());
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

    const runId = randomUUID();
    const idempotencyKey = `supabase-alias-idempotency-${runId}`;
    const first = store.appendReceipt(createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_skeleton",
      toolName: "hub.supabase_alias_idempotency",
      riskLevel: "write",
      status: "planned",
      idempotencyKey,
      input: { runId, attempt: "first" }
    }));
    await store.flush();
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

    const duplicate = store.appendReceipt(createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_skeleton",
      toolName: "hub.supabase_alias_idempotency",
      riskLevel: "write",
      status: "planned",
      idempotencyKey,
      input: { runId, attempt: "duplicate" }
    }));

    expect(duplicate.id).toBe(first.id);
    expect(duplicate.sequence).toBe(first.sequence);
    expect(duplicate.previousReceiptHash).toBe(first.previousReceiptHash);
    expect(duplicate.receiptHash).toBe(first.receiptHash);
    await store.flush();
  });

  it("keeps the same receipt idempotency key distinct across sessions", async () => {
    const left = new SupabaseHubStore(createDemoDataset());
    const right = new SupabaseHubStore(createDemoDataset());
    await Promise.all([
      left.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }),
      right.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" })
    ]);

    const runId = randomUUID();
    const idempotencyKey = `supabase-session-scoped-receipt-${runId}`;
    const receiptA = left.appendReceipt(createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: `m13-session-a-${runId}`,
      toolName: "hub.supabase_session_scoped_receipt",
      riskLevel: "write",
      status: "planned",
      idempotencyKey,
      input: { runId, session: "a" }
    }));
    const receiptB = right.appendReceipt(createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: `m13-session-b-${runId}`,
      toolName: "hub.supabase_session_scoped_receipt",
      riskLevel: "write",
      status: "planned",
      idempotencyKey,
      input: { runId, session: "b" }
    }));

    expect(receiptB.id).not.toBe(receiptA.id);
    await Promise.all([left.flush(), right.flush()]);
    await left.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

    const persisted = left.snapshot().receipts.filter((item) => item.idempotencyKey === idempotencyKey);
    expect(persisted).toHaveLength(2);
    expect(new Set(persisted.map((item) => item.sessionId)).size).toBe(2);
  });

  it("continues receipt ledger sequencing from persisted Supabase rows after refresh", async () => {
    const store = new SupabaseHubStore(createDemoDataset());
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

    const runId = randomUUID();
    const first = store.appendReceipt(createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_skeleton",
      toolName: "hub.supabase_ledger_sequence",
      riskLevel: "write",
      status: "planned",
      input: { runId, step: "first" },
      metadata: { runId, step: "first" }
    }));

    await store.flush();
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

    const second = store.appendReceipt(createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_skeleton",
      toolName: "hub.supabase_ledger_sequence",
      riskLevel: "write",
      status: "planned",
      input: { runId, step: "second" },
      metadata: { runId, step: "second" }
    }));

    await store.flush();
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

    const persisted = store.snapshot().receipts
      .filter((item) => item.metadata?.runId === runId)
      .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));

    expect(persisted).toHaveLength(2);
    expect(persisted[0]?.id).toBe(first.id);
    expect(persisted[1]?.id).toBe(second.id);
    expect(persisted[1]?.sequence).toBe((persisted[0]?.sequence ?? 0) + 1);
    expect(persisted[1]?.previousReceiptHash).toBe(persisted[0]?.receiptHash);
  });

  it("overrides explicit receipt chain fields with the persisted ledger predecessor", async () => {
    const store = new SupabaseHubStore(createDemoDataset());
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

    const runId = randomUUID();
    const sessionId = `manual_chain_${runId}`;
    const manualPreviousHash = `manual_previous_${runId}`;
    const manualSequence = 4242;
    const first = store.appendReceipt(createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId,
      toolName: "hub.supabase_manual_chain",
      riskLevel: "write",
      status: "planned",
      input: { runId, step: "first" },
      metadata: { runId, step: "first" }
    }));
    const receipt = store.appendReceipt(createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId,
      toolName: "hub.supabase_manual_chain",
      riskLevel: "write",
      status: "planned",
      previousReceiptHash: manualPreviousHash,
      sequence: manualSequence,
      input: { runId, step: "second" },
      metadata: { runId, step: "second" }
    }));

    expect(receipt.sequence).toBe((first.sequence ?? 0) + 1);
    expect(receipt.previousReceiptHash).toBe(first.receiptHash);

    await store.flush();
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

    const persisted = store.snapshot().receipts
      .filter((item) => item.metadata?.runId === runId)
      .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
    expect(persisted).toHaveLength(2);
    expect(persisted[1]?.previousReceiptHash).toBe(persisted[0]?.receiptHash);
    expect(persisted[1]?.sequence).toBe((persisted[0]?.sequence ?? 0) + 1);
    expect(persisted[1]?.previousReceiptHash).not.toBe(manualPreviousHash);
    expect(persisted[1]?.sequence).not.toBe(manualSequence);
  });

  it("hydrates checkpoint version ids from checkpoint_items after refresh", async () => {
    const store = new SupabaseHubStore(createDemoDataset());
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

    const runId = randomUUID();
    const { version } = store.createResourceVersion({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      resourceKind: "workflow-state",
      resourceName: `Supabase checkpoint target ${runId}`,
      snapshot: { runId, status: "checkpoint-target" },
      changeSummary: "Create a Supabase-backed checkpoint target."
    });
    const { checkpoint } = store.createFeatureCheckpoint({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: `Supabase checkpoint ${runId}`,
      resourceKinds: ["workflow-state"]
    });

    expect(checkpoint.versionIds).toContain(version.id);

    await store.flush();
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

    const persisted = store.snapshot().checkpoints.find((item) => item.id === checkpoint.id);
    expect(persisted?.versionIds).toContain(version.id);
    expect(persisted?.versionIds.length).toBeGreaterThan(0);
  });

  it("hydrates only the requested project rows and excludes other workspaces", async () => {
    const client = createSupabaseTestClient();
    const store = new SupabaseHubStore(createDemoDataset());
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

    const runId = randomUUID();
    const seraiMemory = store.recordMemory({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      namespace: "scope.supabase",
      subject: `Serai scoped memory ${runId}`,
      content: "This row should be visible in the Serai project context.",
      confidence: 0.9
    });
    const avenoxosMemory = store.recordMemory({
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      actorId: "agent_codex",
      namespace: "scope.supabase",
      subject: `AvenoxOS scoped memory ${runId}`,
      content: "This row should not hydrate into the Serai project context.",
      confidence: 0.9
    });
    const avenoxosApproval = store.requestApproval({
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      actorId: "agent_codex",
      surface: "codex",
      toolName: "hub.supabase_scope_foreign_project",
      riskLevel: "write",
      reason: "Foreign-project approval should not hydrate into Serai.",
      input: { runId }
    });
    const avenoxosHook = evaluateHookEvent(store.snapshot(), {
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PostToolUse",
      toolName: "hub.get_context",
      toolOutput: { runId }
    });
    if (avenoxosHook.receipt) avenoxosHook.receipt = store.appendReceipt(avenoxosHook.receipt);
    store.appendHookEvent(avenoxosHook.event);
    await store.flush();

    const foreignOwnerId = "00000000-0000-4000-8000-000000000001";
    const foreignWorkspaceId = randomUUID();
    const foreignProjectId = randomUUID();
    const foreignSubject = `Foreign workspace memory ${runId}`;
    await expectSupabaseOk("foreign workspace insert", client.from("workspaces").insert({
      id: foreignWorkspaceId,
      owner_id: foreignOwnerId,
      slug: `scope-${runId}`,
      name: "Supabase scope isolation"
    }));
    await expectSupabaseOk("foreign project insert", client.from("projects").insert({
      id: foreignProjectId,
      workspace_id: foreignWorkspaceId,
      owner_id: foreignOwnerId,
      slug: `project-${runId}`,
      name: "Foreign scope project"
    }));
    await expectSupabaseOk("foreign memory insert", client.from("memories").insert({
      workspace_id: foreignWorkspaceId,
      project_id: foreignProjectId,
      owner_id: foreignOwnerId,
      scope: "project",
      namespace: "scope.supabase",
      subject: foreignSubject,
      content: "This row belongs to another workspace.",
      source: "agent",
      confidence: 0.9
    }));

    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });
    const snapshot = store.snapshot();
    const bundle = store.getContext({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      limit: 100
    });

    expect(bundle.memories.some((item) => item.id === seraiMemory.memory.id)).toBe(true);
    expect(snapshot.receipts.some((item) => item.id === seraiMemory.receipt.id)).toBe(true);
    expect(bundle.memories.some((item) => item.id === avenoxosMemory.memory.id)).toBe(false);
    expect(bundle.approvals.some((item) => item.id === avenoxosApproval.approval.id)).toBe(false);
    expect(bundle.receipts.some((item) => item.id === avenoxosApproval.receipt.id || item.id === avenoxosHook.receipt?.id)).toBe(false);
    expect(snapshot.memories.some((item) => item.id === avenoxosMemory.memory.id || item.subject === foreignSubject)).toBe(false);
    expect(snapshot.approvals.some((item) => item.id === avenoxosApproval.approval.id)).toBe(false);
    expect(snapshot.receipts.some((item) => item.id === avenoxosApproval.receipt.id || item.id === avenoxosHook.receipt?.id)).toBe(false);
    expect(snapshot.hookEvents.some((item) => item.id === avenoxosHook.event.id)).toBe(false);
    expect(snapshot.workspaces.every((item) => item.id !== foreignWorkspaceId)).toBe(true);
  }, 20_000);

  it("hydrates global workspace scope without silently pulling the seed project", async () => {
    const store = new SupabaseHubStore(createDemoDataset());
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

    const runId = randomUUID();
    const projectScoped = store.recordMemory({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      namespace: "scope.global",
      subject: `Project scoped memory ${runId}`,
      content: "This project row must not hydrate into a global refresh.",
      confidence: 0.9
    });
    const globalScoped = store.recordMemory({
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      namespace: "scope.global",
      subject: `Global scoped memory ${runId}`,
      content: "This global row should hydrate into a workspace/global refresh.",
      confidence: 0.9
    });

    await store.flush();
    await store.refresh({ workspaceId: "ws_demo" });

    expect(store.snapshot().memories.some((item) => item.id === globalScoped.memory.id)).toBe(true);
    expect(store.snapshot().memories.some((item) => item.id === projectScoped.memory.id)).toBe(false);
    expect(store.snapshot().memories.every((item) => item.scope === "global" && !item.projectId)).toBe(true);
    expect(store.snapshot().receipts.some((item) => item.id === globalScoped.receipt.id)).toBe(true);
    expect(store.snapshot().receipts.some((item) => item.id === projectScoped.receipt.id)).toBe(false);
  });

  it("round-trips the extended Supabase write surface across refresh", async () => {
    const client = createSupabaseTestClient();
    const store = new SupabaseHubStore(createDemoDataset());
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

    const workspaceId = store.resolveRuntimeId("ws_demo");
    const projectId = store.resolveRuntimeId("proj_serai");
    const ownerMember = store.snapshot().members.find((item) => item.workspaceId === workspaceId && item.status === "active" && item.userId);
    if (!workspaceId || !projectId || !ownerMember?.userId) throw new Error("Supabase demo scope did not hydrate.");

    const runId = randomUUID();
    const actorId = randomUUID();
    const testUserId = await createAuthUser(client, `batch0-${runId}@example.invalid`);
    await expectSupabaseOk("extended-surface actor insert", client.from("agent_identities").insert({
      id: actorId,
      workspace_id: workspaceId,
      project_id: projectId,
      owner_id: ownerMember.userId,
      scope: "project",
      surface: "cli",
      label: `Batch0 Matrix ${runId}`,
      runtime_family: "coding-agent",
      connection_mode: "cli",
      capabilities: ["context-read", "tool-routing", "receipt-write", "memory-write", "approval-request"],
      display_name: "Batch 0 Matrix Agent",
      external_subject: `batch0-matrix-${runId}`,
      metadata: { runId }
    }));
    await store.refresh({ workspaceId, projectId });

    const mem0 = store.bootstrapMem0Agent({
      dataset: store.snapshot(),
      workspaceId,
      projectId,
      actorId,
      surface: "cli",
      rawOutput: JSON.stringify({ api_key: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" })
    });
    const offload = store.createMem0OffloadCandidate({
      dataset: store.snapshot(),
      workspaceId,
      projectId,
      actorId,
      namespace: "batch0.matrix",
      subject: `Extended offload ${runId}`,
      content: "Extended store matrix offload candidate.",
      confidence: 0.88,
      sourceReceiptIds: [mem0.receipt.id]
    });
    const soul = store.createSoulProfile({
      dataset: store.snapshot(),
      workspaceId,
      projectId,
      actorId,
      name: `Extended Soul ${runId}`,
      summary: "Supabase extended surface Soul.",
      body: "Persists through SupabaseHubStore.",
      status: "active",
      appliesToSurfaces: ["cli"]
    });
    const soulEvent = store.recordSoulEvolutionEvent({
      dataset: store.snapshot(),
      workspaceId,
      projectId,
      actorId,
      profileId: soul.profile.id,
      eventType: "human-note",
      summary: `Extended Soul event ${runId}`
    });
    const invited = store.inviteWorkspaceMember({
      workspaceId,
      projectId,
      actorId,
      role: "operator",
      invitedBy: ownerMember.userId,
      inviteEmail: `matrix-${runId}@example.invalid`
    });
    const activated = store.activateWorkspaceMember({
      workspaceId,
      projectId,
      actorId,
      memberId: invited.member.id,
      userId: testUserId
    });
    const roleChanged = store.changeWorkspaceMemberRole({
      workspaceId,
      projectId,
      actorId,
      memberId: activated.member.id,
      role: "editor"
    });
    const disabled = store.disableWorkspaceMember({
      workspaceId,
      projectId,
      actorId,
      memberId: roleChanged.member.id,
      reason: "extended surface matrix cleanup"
    });
    const seat = store.createSeatProfile({
      dataset: store.snapshot(),
      workspaceId,
      projectId,
      actorId,
      memberId: disabled.member.id,
      preferredName: `Matrix Seat ${runId}`,
      briefing: "Supabase extended surface test.",
      status: "active",
      appliesToSurfaces: ["cli"]
    });
    const seatEvent = store.recordSeatProfileEvent({
      dataset: store.snapshot(),
      workspaceId,
      projectId,
      actorId,
      profileId: seat.profile.id,
      eventType: "human-note",
      summary: `Extended seat event ${runId}`
    });
    const registration = store.bindAgentToSeat({
      dataset: store.snapshot(),
      workspaceId,
      projectId,
      actorId,
      seatProfileId: seat.profile.id,
      boundBy: ownerMember.userId,
      metadata: { runId }
    });
    const revoked = store.revokeAgentRegistration({
      dataset: store.snapshot(),
      workspaceId,
      actorId,
      registrationId: registration.registration.id,
      revokedBy: ownerMember.userId,
      reason: "extended matrix closes registration"
    });
    const mcp = store.registerMcpConnection({
      dataset: store.snapshot(),
      workspaceId,
      projectId,
      actorId,
      name: `Matrix MCP ${runId}`,
      transport: "stdio",
      endpoint: `node matrix-${runId}.mjs`
    });
    const connector = store.enableConnector({
      dataset: store.snapshot(),
      workspaceId,
      projectId,
      actorId,
      provider: "composio",
      appSlug: `matrix-${runId}`,
      displayName: `Matrix Connector ${runId}`,
      toolSlugs: ["pull request"]
    });
    const skill = store.addAgentSkill({
      dataset: store.snapshot(),
      workspaceId,
      projectId,
      actorId,
      name: `matrix skill ${runId}`,
      description: "Supabase extended surface skill candidate.",
      triggerReason: "Batch 0 extended surface matrix.",
      sourceReceiptIds: [connector.receipt.id]
    });
    const contextSource: ContextSource = {
      id: randomUUID(),
      workspaceId,
      projectId,
      scope: "project",
      type: "manual-upload",
      name: `Matrix context ${runId}`,
      rootUri: `memory://batch0/${runId}`,
      alias: `matrix-${runId}`,
      includeGlobs: ["**/*.md"],
      excludeGlobs: ["**/.env*"],
      indexStrategy: "manual",
      enabled: true,
      metadata: { runId },
      lastIndexedAt: new Date().toISOString()
    };
    store.appendContextSource(contextSource);
    const document = store.upsertDocument({
      workspaceId,
      projectId,
      actorId,
      contextSourceId: contextSource.id,
      sourceUri: `${contextSource.rootUri}/matrix-${runId}.md`,
      path: `matrix-${runId}.md`,
      title: `Matrix document ${runId}`,
      content: `Supabase document lifecycle ${runId}`
    });
    const approval = requestExtendedSurfaceApproval(store, {
      workspaceId,
      projectId,
      actorId,
      surface: "cli",
      toolName: `matrix.approval.${runId}`,
      riskLevel: "write",
      reason: "Extended matrix approval consumption.",
      input: { runId }
    }, ownerMember.userId);
    expect(approval.consumed).toBeDefined();
    const handoff = openAgentHandoff({
      dataset: store.snapshot(),
      workspaceId,
      projectId,
      sourceActorId: actorId,
      targetSurface: "codex",
      task: `Extended handoff ${runId}`,
      receiptIds: [approval.receipt.id],
      memoryIds: [offload.candidate.id]
    });
    store.appendHandoff(handoff.handoff);
    store.appendRetrievalReceipt(handoff.retrievalReceipt);
    store.appendReceipt(handoff.receipt);
    const loaded = loadAgentHandoff({
      dataset: store.snapshot(),
      workspaceId,
      projectId,
      actorId,
      handoffId: handoff.handoff.id,
      surface: "codex"
    });
    store.appendReceipt(loaded.receipt);
    store.markHandoffLoaded(handoff.handoff.id, actorId);

    await store.flush();
    await store.refresh({ workspaceId, projectId });
    const snapshot = store.snapshot();

    expect(snapshot.memoryProviderConnections.some((item) => item.id === mem0.connection.id && item.credentialRef)).toBe(true);
    expect(snapshot.memoryOffloadCandidates.some((item) => item.id === offload.candidate.id && item.providerConnectionId === mem0.connection.id)).toBe(true);
    expect(snapshot.soulProfiles.some((item) => item.id === soul.profile.id && item.name.includes(runId))).toBe(true);
    expect(snapshot.soulEvents.some((item) => item.id === soulEvent.event.id && item.profileId === soul.profile.id)).toBe(true);
    expect(snapshot.members.some((item) => item.id === disabled.member.id && item.status === "disabled" && item.userId === testUserId)).toBe(true);
    expect(snapshot.seatProfiles.some((item) => item.id === seat.profile.id && item.preferredName.includes(runId))).toBe(true);
    expect(snapshot.seatProfileEvents.some((item) => item.id === seatEvent.event.id && item.profileId === seat.profile.id)).toBe(true);
    expect(snapshot.agentRegistrations.some((item) => item.id === revoked.registration.id && item.status === "revoked")).toBe(true);
    expect(snapshot.mcpConnections.some((item) => item.id === mcp.resource?.id && item.name.includes(runId))).toBe(true);
    expect(snapshot.integrations.some((item) => item.id === connector.resource?.integration.id && item.appSlug.includes(runId))).toBe(true);
    expect(snapshot.tools.some((item) => item.integrationConnectionId === connector.resource?.integration.id)).toBe(true);
    expect(snapshot.skills.some((item) => item.id === skill.resource?.id && item.name.includes(runId))).toBe(true);
    expect(snapshot.contextSources.some((item) => item.id === contextSource.id && item.alias === contextSource.alias)).toBe(true);
    expect(snapshot.documents.some((item) => item.id === document.document.id && item.currentRevisionId === document.revision.id)).toBe(true);
    expect(snapshot.documentRevisions.some((item) => item.id === document.revision.id && item.content.includes(runId))).toBe(true);
    expect(snapshot.documentChunks.some((item) => item.documentId === document.document.id && item.revisionId === document.revision.id)).toBe(true);
    expect(snapshot.documentIndexJobs.some((item) => item.id === document.indexJob.id && item.status === "succeeded")).toBe(true);
    expect(snapshot.approvals.some((item) => item.id === approval.approval.id && item.consumedReceiptId === approval.receipt.id)).toBe(true);
    expect(snapshot.handoffs.some((item) => item.id === handoff.handoff.id && item.status === "loaded" && item.loadedByActorId === actorId)).toBe(true);
    expect(snapshot.retrievalReceipts.some((item) => item.id === handoff.retrievalReceipt.id)).toBe(true);
    expect(snapshot.receipts.filter((item) => item.actorId === actorId && item.receiptHash).length).toBeGreaterThanOrEqual(15);
  }, 30_000);

  it("persists hook events with receipt links across a refresh", async () => {
    const store = new SupabaseHubStore(createDemoDataset());
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

    const evaluation = evaluateHookEvent(store.snapshot(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      eventName: "PreToolUse",
      toolName: "hub.get_context"
    });
    if (evaluation.receipt) evaluation.receipt = store.appendReceipt(evaluation.receipt);
    store.appendHookEvent(evaluation.event);

    await store.flush();
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

    const persisted = store.snapshot().hookEvents.find((item) => item.id === evaluation.event.id);
    expect(persisted).toMatchObject({
      eventName: "PreToolUse",
      decision: evaluation.event.decision,
      surface: "codex",
      receiptId: evaluation.receipt?.id
    });
    expect(store.snapshot().receipts.some((item) => item.id === persisted?.receiptId && item.receiptHash)).toBe(true);
  });

  it("materializes the sessions FK parent for a real-UUID harness session before persisting a hook event", async () => {
    // Regression: the SessionStart hook fires hook_events using the harness's own session id —
    // a real UUID (Claude Code / Codex) — before `session-start` materializes a `sessions` row.
    // resolveSessionId previously early-returned the UUID untouched, so the hook_events insert
    // violated hook_events_session_id_fkey. The fix materializes the FK parent create-if-absent
    // for the UUID branch too. A brand-new UUID with no pre-existing sessions row exercises it.
    const store = new SupabaseHubStore(createDemoDataset());
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

    const harnessSessionId = randomUUID();
    expect(store.snapshot().sessions.some((item) => item.id === harnessSessionId)).toBe(false);

    const evaluation = evaluateHookEvent(store.snapshot(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: harnessSessionId,
      eventName: "SessionStart"
    });
    store.appendHookEvent(evaluation.event);

    // Before the fix this flush threw `hook_events upsert failed: ... hook_events_session_id_fkey`.
    await expect(store.flush()).resolves.not.toThrow();
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

    const persisted = store.snapshot().hookEvents.find((item) => item.id === evaluation.event.id);
    expect(persisted).toMatchObject({ eventName: "SessionStart", sessionId: harnessSessionId });
    // The FK parent now exists with the harness UUID as its primary key (no alias remapping).
    expect(store.snapshot().sessions.some((item) => item.id === harnessSessionId)).toBe(true);
  });

  it("assigns unique, DB-authoritative war-room sequences to concurrent emits (LG4)", async () => {
    // Two independent store instances each compute the same in-memory provisional
    // sequence from their own refreshed snapshot. With the DB sequence as the only
    // authority, the persisted+reconciled sequences must still be distinct.
    const left = new SupabaseHubStore(createDemoDataset());
    const right = new SupabaseHubStore(createDemoDataset());
    await Promise.all([
      left.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }),
      right.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" })
    ]);

    const runId = randomUUID();
    const a = left.emitWarRoomEvent({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventType: "workflow_state_changed",
      title: `concurrent emit A ${runId}`
    });
    const b = right.emitWarRoomEvent({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventType: "workflow_state_changed",
      title: `concurrent emit B ${runId}`
    });

    await Promise.all([left.flush(), right.flush()]);

    expect(a.event.sequence).toBeGreaterThan(0);
    expect(b.event.sequence).toBeGreaterThan(0);
    expect(a.event.sequence).not.toBe(b.event.sequence);
  }, 20_000);
});

describe("SupabaseHubStore in-memory behavior (no live Supabase)", () => {
  it("consumes the approved extended write-surface fixture before persistence", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-11T12:00:00.000Z"));
    try {
      const store = new SupabaseHubStore(createDemoDataset(), {
        url: "http://127.0.0.1:1",
        serviceRoleKey: ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-"),
        client: makeRefreshRecorder().client
      });
      const result = requestExtendedSurfaceApproval(store, {
        workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
        surface: "cli", toolName: "matrix.approval.offline", riskLevel: "write",
        reason: "Extended matrix approval consumption.", input: {}
      }, "user_avenox");
      expect(result.consumed).toBeDefined();
      expect(result.consumed).toMatchObject({ status: "approved", consumedReceiptId: result.receipt.id });
    } finally {
      vi.useRealTimers();
    }
  });

  // A fake config builds the client object without connecting; client-free paths
  // (fast-path dedupe, run/event append) never touch it, and the context read path
  // degrades when it does. The retrieval embedding provider defaults to
  // deterministic under vitest, so no network is required.
  function makeStore() {
    // 127.0.0.1:1 refuses instantly (no DNS), so backend calls fail fast.
    return new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx"
    });
  }

  function makePersistRecorder(options: { retrievalEmbeddingProvider?: EmbeddingProvider } = {}) {
    const rows = new Map<string, Array<Record<string, unknown>>>();
    const conflicts = new Map<string, string | undefined>();
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const ownerId = "33333333-3333-4333-8333-333333333333";
    const writeCoverageMisses: string[] = [];
    let store!: SupabaseHubStore;

    function tableRows(table: string): Array<Record<string, unknown>> {
      let value = rows.get(table);
      if (!value) {
        value = [];
        rows.set(table, value);
      }
      return value;
    }

    function makeBuilder(table: string) {
      let insertedRow: Record<string, unknown> | undefined;
      const eqFilters: Array<[string, unknown]> = [];
      const result = () => {
        if (insertedRow) return { data: insertedRow, error: null };
        if (table === "workspaces") return { data: { id: workspaceId, owner_id: ownerId, slug: "northwind" }, error: null };
        if (table === "projects") return { data: { id: projectId, owner_id: ownerId, slug: "serai" }, error: null };
        return { data: null, error: null };
      };
      const builder: Record<string, unknown> = {
        select: () => builder,
        delete: () => builder,
        eq: (column: string, value: unknown) => {
          eqFilters.push([column, value]);
          return builder;
        },
        is: () => builder,
        not: () => builder,
        in: (_column: string, values: string[]) => Promise.resolve({
          data: tableRows(table).filter((row) => values.includes(String(row.id))),
          error: null
        }),
        order: () => builder,
        limit: () => builder,
        maybeSingle: () => {
          const match = eqFilters.length
            ? tableRows(table).find((row) => eqFilters.every(([column, value]) => String(row[column]) === String(value)))
            : undefined;
          return Promise.resolve(match ? { data: match, error: null } : result());
        },
        single: () => Promise.resolve(result()),
        insert: (row: Record<string, unknown>) => {
          insertedRow = row;
          tableRows(table).push(row);
          return builder;
        },
        upsert: (row: Record<string, unknown> | Array<Record<string, unknown>>, options?: { onConflict?: string }) => {
          const inserted = Array.isArray(row) ? row : [row];
          insertedRow = inserted.at(-1);
          tableRows(table).push(...inserted);
          conflicts.set(table, options?.onConflict);
          return builder;
        },
        then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve(result()).then(onFulfilled, onRejected)
      };
      return new Proxy(builder, {
        get(target, property, receiver) {
          if (!["insert", "upsert", "update", "delete"].includes(String(property))) {
            return Reflect.get(target, property, receiver);
          }
          const operation = Reflect.get(target, property, receiver);
          return (...args: unknown[]) => {
            const pending = (store as unknown as { pendingWriteTables: Set<string> }).pendingWriteTables;
            if (!pending.has(table) && !pending.has("*")) writeCoverageMisses.push(`${table}.${String(property)}`);
            return (operation as (...values: unknown[]) => unknown)(...args);
          };
        }
      });
    }

    store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      retrievalEmbeddingProvider: options.retrievalEmbeddingProvider,
      client: {
        from: (table: string) => makeBuilder(table),
        rpc: (name: string, args: Record<string, unknown>) => {
          if (name !== "append_resource_version_atomic") return Promise.resolve({ data: [], error: null });
          const existingRows = tableRows("resource_versions");
          const lineage = resourceVersionLineageKey(args);
          const previous = [...existingRows].reverse().find((row) => resourceVersionLineageKey({
            p_workspace_id: row.workspace_id,
            p_resource_kind: row.resource_kind,
            p_resource_id: row.resource_id
          }) === lineage);
          const row = resourceVersionRowFromRpcArgs(args, previous);
          existingRows.push(row);
          return Promise.resolve({ data: row, error: null });
        }
      } as unknown as SupabaseClient
    });
    return { store, rows, conflicts, writeCoverageMisses };
  }

  it("records store writes before Proxy-observed client mutations", async () => {
    const previous = process.env.SERAI_SCHEMA_V2_WRITES;
    try {
      process.env.SERAI_SCHEMA_V2_WRITES = "1";
      const { store, writeCoverageMisses } = makePersistRecorder();
      store.appendOwnerApiKey({
        id: "00000000-0000-4000-8000-000000000101",
        ownerId: "33333333-3333-4333-8333-333333333333",
        label: "write coverage",
        keyHash: "FAKE_TEST_HASH_write_coverage_xxxxxxxxxxxxxxxxx",
        keyPreview: "sk-FAKE...0101",
        createdAt: "2026-07-12T00:00:00.000Z"
      });
      store.appendMetricSnapshot({
        id: "00000000-0000-4000-8000-000000000102",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        metricKey: "write_coverage",
        dims: {},
        value: 1,
        window: "test",
        source: "manual",
        recordedAt: "2026-07-12T00:00:00.000Z"
      });
      store.appendSkillOutcomeEvent({
        id: "00000000-0000-4000-8000-000000000103",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        skillId: "skill_serai_skill_forge",
        outcome: "helped",
        recordedAt: "2026-07-12T00:00:00.000Z",
        inferred: false,
        createdAt: "2026-07-12T00:00:00.000Z"
      });
      store.appendReceipt(createReceipt({
        id: "00000000-0000-4000-8000-000000000104",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        toolName: "write_coverage",
        riskLevel: "read",
        input: {},
        status: "executed"
      }));
      await store.flush();
      expect(writeCoverageMisses).toEqual([]);
    } finally {
      restoreEnv("SERAI_SCHEMA_V2_WRITES", previous);
    }
  });

  it("materializes durable session aliases for skill attribution and outcome rows", async () => {
    const previous = process.env.SERAI_SCHEMA_V2_WRITES;
    try {
      process.env.SERAI_SCHEMA_V2_WRITES = "1";
      const { store, rows } = makePersistRecorder();
      const skill = store.snapshot().skills.find((candidate) => candidate.id === "skill_serai_agent_bootstrap")!;
      const sessionId = "session_non_uuid_skill_evidence";
      const occurredAt = "2026-08-06T14:00:00.000Z";
      store.appendSkillAttributionEvent(createSkillLoadAttributionEvent({
        skill,
        sourceKind: "hub_use_skill",
        actorId: "agent_codex",
        sessionId,
        occurredAt
      }));
      const sourceReceipt = store.appendReceipt(createReceipt({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        sessionId,
        toolName: "skill_evidence_test",
        riskLevel: "read",
        status: "executed",
        input: {}
      }));
      store.appendSkillOutcomeEvent({
        id: "skill_outcome_non_uuid_session",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        skillId: skill.id,
        outcome: "helped",
        recordedAt: occurredAt,
        sessionId,
        receiptId: sourceReceipt.id,
        inferred: false,
        createdAt: occurredAt
      });

      await store.flush();

      const attributionSessionId = rows.get("skill_attribution_events")?.[0]?.session_id;
      const outcomeSessionId = rows.get("skill_outcome_events")?.[0]?.session_id;
      expect(attributionSessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[45][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
      expect(outcomeSessionId).toBe(attributionSessionId);
      expect(rows.get("sessions")).toContainEqual(expect.objectContaining({
        id: attributionSessionId,
        title: sessionId
      }));
    } finally {
      restoreEnv("SERAI_SCHEMA_V2_WRITES", previous);
    }
  });

  it("scopes the same non-UUID session alias by actor instead of colliding globally", async () => {
    const previous = process.env.SERAI_SCHEMA_V2_WRITES;
    try {
      process.env.SERAI_SCHEMA_V2_WRITES = "1";
      const { store, rows } = makePersistRecorder();
      const sessionId = "reused-host-session";
      store.appendReceipt(createReceipt({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        sessionId,
        toolName: "actor_a_work",
        riskLevel: "read",
        status: "executed",
        input: {}
      }));
      await store.flush();
      store.appendReceipt(createReceipt({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_claude_code",
        sessionId,
        toolName: "actor_b_work",
        riskLevel: "read",
        status: "executed",
        input: {}
      }));
      await store.flush();

      const sessionRows = rows.get("sessions") ?? [];
      const receiptRows = rows.get("tool_call_receipts") ?? [];
      expect(new Set(sessionRows.map((row) => row.id)).size).toBe(2);
      expect(new Set(sessionRows.map((row) => row.agent_id)).size).toBe(2);
      expect(new Set(receiptRows.map((row) => row.session_id)).size).toBe(2);
    } finally {
      restoreEnv("SERAI_SCHEMA_V2_WRITES", previous);
    }
  });

  it("fails closed instead of silently dropping an unresolved attribution receipt reference", async () => {
    const previous = process.env.SERAI_SCHEMA_V2_WRITES;
    try {
      process.env.SERAI_SCHEMA_V2_WRITES = "1";
      const { store } = makePersistRecorder();
      const skill = store.snapshot().skills.find((candidate) => candidate.id === "skill_serai_agent_bootstrap")!;
      store.appendSkillAttributionEvent(createSkillLoadAttributionEvent({
        skill,
        sourceKind: "hub_use_skill",
        actorId: "agent_codex",
        sessionId: "session_unresolved_receipt",
        receiptId: "receipt_missing_from_store",
        occurredAt: "2026-08-06T14:00:00.000Z"
      }));

      await expect(store.flush()).rejects.toThrow(/references unresolved receipt receipt_missing_from_store/);
    } finally {
      restoreEnv("SERAI_SCHEMA_V2_WRITES", previous);
    }
  });

  function countingEmbeddingProvider(options: { fail?: boolean } = {}) {
    let calls = 0;
    const provider: EmbeddingProvider = {
      name: "deterministic-test",
      defaultModel: "deterministic-test-model",
      async embed() {
        calls += 1;
        if (options.fail) throw new Error("embedding provider absent");
        return {
          vector: Array.from({ length: 1536 }, (_, index) => (index % 17) / 17),
          model: "deterministic-test-model",
          dimensions: 1536
        };
      },
      async embedBatch(inputs) {
        calls += inputs.length;
        if (options.fail) throw new Error("embedding provider absent");
        return inputs.map(() => ({
          vector: Array.from({ length: 1536 }, (_, index) => (index % 17) / 17),
          model: "deterministic-test-model",
          dimensions: 1536
        }));
      }
    };
    return { provider, calls: () => calls };
  }

  it("keeps v2 history rows local and skips live Supabase writes when the schema flag is unset", async () => {
    const previous = process.env.SERAI_SCHEMA_V2_WRITES;
    try {
      delete process.env.SERAI_SCHEMA_V2_WRITES;
      const { store, rows } = makePersistRecorder();
      const outcomeEvent: SkillOutcomeEvent = {
        id: "skill_outcome_event_supabase_gated",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        skillId: "skill_serai_skill_forge",
        outcome: "helped",
        recordedAt: "2026-07-02T10:00:00.000Z",
        sessionId: "session_supabase_gated",
        runId: "run_supabase_gated",
        receiptId: "receipt_supabase_gated",
        inferred: false,
        note: "local only until live schema is enabled",
        createdAt: "2026-07-02T10:00:00.000Z"
      };
      const healthSnapshot: HealthScoreSnapshot = {
        id: "health_snapshot_supabase_gated",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        axes: {
          skills: { score: 1, status: "scored" }
        },
        missingSignals: [],
        computedAt: "2026-07-02T11:00:00.000Z",
        scoreVersion: "hub-health-v1",
        createdAt: "2026-07-02T11:00:00.000Z"
      };

      store.appendSkillOutcomeEvent(outcomeEvent);
      store.appendHealthScoreSnapshot(healthSnapshot);
      await store.flush();

      expect(store.snapshot().skillOutcomeEvents.find((item) => item.id === outcomeEvent.id)).toEqual(outcomeEvent);
      expect(store.listHealthScoreSnapshots({ workspaceId: "ws_demo", projectId: "proj_serai", limit: 1 })).toEqual([healthSnapshot]);
      expect(rows.get("skill_outcome_events") ?? []).toHaveLength(0);
      expect(rows.get("health_score_snapshots") ?? []).toHaveLength(0);
    } finally {
      restoreEnv("SERAI_SCHEMA_V2_WRITES", previous);
    }
  });

  it("scopes retrieval embedding row ids across global and project records", async () => {
    const { store } = makePersistRecorder();
    const candidateCtx = createSupabaseStoreContext(store);
    const baseRecord = {
      id: "retr_collision",
      workspaceId: "ws_demo",
      sourceKind: "memories",
      sourceId: "memory_collision",
      title: "Collision",
      content: "Same retrieval id in different scopes.",
      scopePath: "memory/collision",
      semanticPath: "collision"
    } satisfies Partial<SearchableRecord>;
    const records: SearchableRecord[] = [
      { ...baseRecord, scope: "global" },
      { ...baseRecord, projectId: "proj_serai", scope: "project" }
    ];

    const candidatesByTable = await buildRetrievalEmbeddingCandidates(candidateCtx, records, {
      workspaceId: "ws_demo"
    });
    const ids = (candidatesByTable.get("embedding_memories") ?? []).map((candidate) => candidate.id);

    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it("eagerly embeds Supabase document writes and does not re-embed unchanged chunks", async () => {
    const embedder = countingEmbeddingProvider();
    const { store, rows } = makePersistRecorder({ retrievalEmbeddingProvider: embedder.provider });

    const created = store.upsertDocument({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      path: "docs/deploy.md",
      title: "Deploy",
      content: "Deploy the app through the tunnel lane."
    });
    await store.flush();

    const embeddedRows = rows.get("embedding_docs") ?? [];
    expect(embeddedRows.length).toBeGreaterThan(0);
    expect(embedder.calls()).toBe(embeddedRows.length);

    const indexJobs = rows.get("document_index_jobs") ?? [];
    const latestJob = indexJobs.at(-1);
    expect(latestJob).toMatchObject({
      reason: "chunk-only",
      metadata: expect.objectContaining({
        embeddingBackend: "supabase-retrieval",
        embeddingStatus: "succeeded",
        requestedDocuments: 1,
        embedded: embeddedRows.length,
        deferred: 0
      })
    });

    const callsAfterWrite = embedder.calls();
    const unchanged = await store.ensureDocumentEmbeddings({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      documentIds: [created.document.id],
      maxTokens: 8000
    });
    expect(unchanged.embedded).toBe(0);
    expect(embedder.calls()).toBe(callsAfterWrite);
  });

  it("persists document mutation hook events with the document receipt", async () => {
    const { store, rows } = makePersistRecorder();
    const created = store.upsertDocument({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "mcp",
      path: "docs/hook-event.md",
      title: "Hook Event",
      content: "Document hook events keep Supabase in parity with other stores."
    });

    await store.flush();

    const hookRows = rows.get("hook_events") ?? [];
    expect(hookRows.at(-1)).toMatchObject({
      event_name: "DocumentCreated",
      tool_name: "hub.document_created",
      receipt_id: created.receipt.id,
      metadata: expect.objectContaining({
        documentId: created.document.id,
        revisionId: created.revision.id,
        receiptId: created.receipt.id
      })
    });
  });

  it("disables document write embedding when the write budget is zero", async () => {
    vi.stubEnv("SERAI_DOC_WRITE_EMBED_BUDGET_TOKENS", "0");
    try {
      const embedder = countingEmbeddingProvider();
      const { store, rows } = makePersistRecorder({ retrievalEmbeddingProvider: embedder.provider });
      store.upsertDocument({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        path: "docs/no-embed.md",
        content: "Chunk only document."
      });
      await store.flush();

      expect(rows.get("embedding_docs") ?? []).toHaveLength(0);
      expect(embedder.calls()).toBe(0);
      expect((rows.get("document_index_jobs") ?? []).at(-1)?.metadata).toMatchObject({
        embeddingBackend: "supabase-retrieval",
        embeddingStatus: "disabled",
        embeddingBudgetTokens: 0
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("degrades document write embedding failures without failing the write", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const embedder = countingEmbeddingProvider({ fail: true });
      const { store, rows } = makePersistRecorder({ retrievalEmbeddingProvider: embedder.provider });
      store.upsertDocument({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        path: "docs/provider-absent.md",
        content: "Provider absent should not fail the document write."
      });
      await expect(store.flush()).resolves.toMatchObject({ writtenTables: expect.any(Array) });

      expect((rows.get("document_index_jobs") ?? []).at(-1)?.metadata).toMatchObject({
        embeddingBackend: "supabase-retrieval",
        embeddingStatus: "degraded",
        embedded: 0,
        warnings: [expect.stringMatching(/provider absent/)]
      });
      expect(warn).toHaveBeenCalledWith("[serai] document write embedding degraded:", expect.stringMatching(/provider absent/));
    } finally {
      warn.mockRestore();
    }
  });

  it("falls back to keyword search when semantic RPC returns no document hits", async () => {
    const embedder = countingEmbeddingProvider();
    const { store } = makePersistRecorder({ retrievalEmbeddingProvider: embedder.provider });
    const created = store.upsertDocument({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      path: "docs/deploy-fallback.md",
      title: "Deploy Fallback",
      content: "Literal deploy fallback marker."
    });
    await store.flush();

    const result = await store.searchDocumentsSemantic({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "cli",
      query: "deploy fallback marker",
      maxItems: 5
    });

    expect(result.items.some((item) => item.document.id === created.document.id)).toBe(true);
    expect(result.retrievalReceipt.metadata).toMatchObject({
      mode: "document-search-semantic-empty-keyword-fallback"
    });
  });

  it("retries a rate-limited semantic query embed and tags the keyword fallback", async () => {
    // Same contract as the empty-hits case above, for the other way this arm degrades: a saturated
    // provider quota. Only query embeds fail, so the queued write-path embed of the seeded document
    // cannot race the attempt count.
    const queryAttempts: number[] = [];
    const provider: EmbeddingProvider = {
      name: "deterministic-test",
      defaultModel: "deterministic-test-model",
      async embed(request) {
        if (request.task === "retrieval_query" || request.task === "code_retrieval_query") {
          queryAttempts.push(1);
          throw new Error("Gemini embedding request failed with 429: RESOURCE_EXHAUSTED");
        }
        return {
          vector: Array.from({ length: 1536 }, (_, index) => (index % 17) / 17),
          model: "deterministic-test-model",
          dimensions: 1536
        };
      }
    };
    const { store } = makePersistRecorder({ retrievalEmbeddingProvider: provider });
    const created = store.upsertDocument({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      path: "docs/deploy-quota.md",
      title: "Deploy Quota",
      content: "Literal quota fallback marker."
    });
    await store.flush();

    const result = await store.searchDocumentsSemantic({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "cli",
      query: "deploy quota fallback marker",
      maxItems: 5
    });

    expect(queryAttempts).toHaveLength(3); // 1 attempt + defaultRateLimitRetries (2)
    expect(result.items.some((item) => item.document.id === created.document.id)).toBe(true);
    expect(result.retrievalReceipt.metadata).toMatchObject({
      mode: "document-search-semantic-rate-limited-keyword-fallback"
    });
  });

  it("persists skill embeddingMetadata, usage outcomes, and sync-state natural-key upserts", async () => {
    const { store, rows, conflicts } = makePersistRecorder();
    const skill = createSkillCandidate({
      id: "44444444-4444-4444-8444-444444444444",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "Embedded Skill",
      description: "Carries embedding metadata.",
      triggerReason: "Embedding regression.",
      embedding: [0.1, 0.2, 0.3],
      embeddingMetadata: {
        provider: "deterministic-test",
        model: "test-embedding",
        inputVersion: "skill-forge-v1",
        dims: 3
      }
    });
    const usage: SkillUsageRecord = {
      id: "55555555-5555-4555-8555-555555555555",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      skillId: skill.id,
      name: "embedded-skill",
      origin: "agent",
      lifecycleState: "active",
      agentCreated: true,
      pinned: false,
      viewCount: 0,
      useCount: 1,
      patchCount: 0,
      outcomes: { helped: 1, neutral: 2, misled: 0, stale: 1 },
      lastOutcomeAt: "2026-06-11T02:00:00.000Z",
      createdAt: "2026-06-11T01:00:00.000Z",
      updatedAt: "2026-06-11T02:00:00.000Z"
    };
    const state: SkillSyncState = {
      id: "66666666-6666-4666-8666-666666666666",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      surface: "codex",
      rootPath: "/tmp/skills",
      slug: "embedded-skill",
      contentSha: "sha-sync",
      hubSkillId: skill.id,
      hubRevision: 7,
      lastSyncedAt: "2026-06-11T03:00:00.000Z",
      status: "synced",
      createdAt: "2026-06-11T03:00:00.000Z",
      updatedAt: "2026-06-11T03:00:00.000Z"
    };
    const improvement: SkillImprovementRecommendation = {
      id: "77777777-7777-4777-8777-777777777777",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      skillId: skill.id,
      skillName: skill.name,
      sources: [{
        kind: "staleness",
        detail: "missing-path: docs/missing.md",
        evidence: "docs/missing.md",
        verification: {
          checkedAt: "2026-06-11T04:30:00.000Z",
          result: "passed",
          detail: "The source signal that opened this improvement no longer fires."
        }
      }],
      verdict: null,
      status: "open",
      createdAt: "2026-06-11T04:00:00.000Z",
      updatedAt: "2026-06-11T04:00:00.000Z"
    };
    const forgeImprovement: SkillImprovementRecommendation = {
      id: "88888888-8888-4888-8888-888888888888",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      clusterId: "99999999-9999-4999-8999-999999999999",
      clusterRevision: 2,
      recommendedAction: "create-umbrella-skill",
      skillName: "discovered-release-workflow",
      sources: [{ kind: "forge-cluster", detail: "3 observations across 2 sessions" }],
      verdict: null,
      status: "open",
      createdAt: "2026-06-11T04:10:00.000Z",
      updatedAt: "2026-06-11T04:10:00.000Z"
    };

    store.appendSkillCandidate(skill);
    store.appendSkillUsage(usage);
    store.upsertSkillSyncState(state);
    store.appendSkillImprovement(improvement);
    store.appendSkillImprovement(forgeImprovement);
    await store.flush();

    expect(rows.get("skill_candidates")?.[0]?.embedding_metadata).toEqual(skill.embeddingMetadata);
    expect(rows.get("skill_usage_records")?.[0]?.outcomes).toEqual(usage.outcomes);
    expect(rows.get("skill_usage_records")?.[0]?.last_outcome_at).toBe(usage.lastOutcomeAt);
    // dogfood sig-2: usage rows MUST upsert on the (workspace_id, skill_id) business
    // key, not the default `id`. The web DAO writes the same row with a random id on
    // that unique index, so an id-keyed upsert here misses it and the INSERT violates
    // skill_usage_records_skill_idx — the order-dependent skillsSyncDegraded dup-key.
    expect(conflicts.get("skill_usage_records")).toBe("workspace_id,skill_id");
    expect(rows.get("skill_sync_state")?.[0]).toMatchObject({
      surface: "codex",
      root_path: "/tmp/skills",
      slug: "embedded-skill",
      content_sha: "sha-sync",
      hub_revision: 7
    });
    expect(conflicts.get("skill_sync_state")).toBe("workspace_id,surface,root_path,slug");
    expect(rows.get("skill_improvements")?.[0]).toMatchObject({
      skill_name: skill.name,
      sources: improvement.sources,
      verdict: null,
      status: "open"
    });
    expect(rows.get("skill_improvements")?.[1]).toMatchObject({
      skill_id: null,
      cluster_id: forgeImprovement.clusterId,
      cluster_revision: 2,
      recommended_action: "create-umbrella-skill",
      skill_name: forgeImprovement.skillName,
      sources: forgeImprovement.sources,
      status: "open"
    });
  });

  it("persists mode trust presets on the natural Supabase matrix conflict target", async () => {
    const { store, conflicts } = makePersistRecorder();

    store.applyMode({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex", mode: "safe" });
    await store.flush();

    expect(conflicts.get("tool_trust_presets")).toBe(
      "workspace_id,project_id,trust_scope,role_scope,actor_id,surface,session_id,tool_pattern,risk"
    );
  });

  it("hydrates skill embeddingMetadata from Supabase rows", () => {
    const skill = mapSkillRow({
      id: "44444444-4444-4444-8444-444444444444",
      workspace_id: "ws_demo",
      project_id: "proj_serai",
      scope: "project",
      session_id: null,
      actor_id: null,
      name: "Embedded Skill",
      description: "Carries embedding metadata.",
      trigger_reason: "Embedding regression.",
      status: "candidate",
      origin: "agent",
      source_receipt_ids: [],
      evidence: {},
      draft_manifest: {},
      draft_content: null,
      embedding: "[0.1,0.2,0.3]",
      embedding_metadata: {
        provider: "deterministic-test",
        model: "test-embedding",
        inputVersion: "skill-forge-v1",
        dims: 3
      },
      duplicate_of: null,
      model_provider: null,
      model_name: null,
      draft_prompt_hash: null,
      validation_result: {},
      created_at: "2026-06-11T01:00:00.000Z",
      updated_at: "2026-06-11T01:00:00.000Z"
    });
    expect(skill.embeddingMetadata).toEqual({
      provider: "deterministic-test",
      model: "test-embedding",
      inputVersion: "skill-forge-v1",
      dims: 3
    });
  });

  it("hydrates targetless Forge improvement provenance without inventing a skill target", () => {
    expect(mapSkillImprovementRow({
      id: "88888888-8888-4888-8888-888888888888",
      workspace_id: "ws_demo",
      project_id: "proj_serai",
      scope: "project",
      skill_id: null,
      cluster_id: "99999999-9999-4999-8999-999999999999",
      cluster_revision: 3,
      recommended_action: "create-umbrella-skill",
      skill_name: "release-verification-workflow",
      sources: [{ kind: "forge-cluster", detail: "5 observations across 3 sessions" }],
      verdict: null,
      status: "open",
      created_at: "2026-08-06T10:00:00.000Z",
      updated_at: "2026-08-06T10:00:00.000Z",
      in_progress_at: null,
      resolved_at: null,
      dismissed_at: null,
      decision_receipt_id: null,
      resolved_by: null,
      dismiss_reason: null
    })).toMatchObject({
      skillId: undefined,
      clusterId: "99999999-9999-4999-8999-999999999999",
      clusterRevision: 3,
      recommendedAction: "create-umbrella-skill",
      skillName: "release-verification-workflow",
      sources: [{ kind: "forge-cluster", detail: "5 observations across 3 sessions" }]
    });
  });

  it("scopes the same-instance receipt fast path by the full ledger key (finding #6)", () => {
    // The in-memory fast path must dedupe on workspace+project+actor+session+
    // idempotencyKey, matching the durable unique index
    // (20260529000300_receipt_idempotency_scope) and InMemoryHubStore. Reusing one
    // key across sessions/projects within ONE store must stay distinct; the old
    // narrow (workspace+actor+key) scope returned — or silently dropped — the
    // wrong receipt. Single store, so the FAST PATH is exercised (unlike the
    // two-store integration test, which never sees the other instance's receipts).
    const store = makeStore();
    const runId = randomUUID();
    const idempotencyKey = `supabase-fastpath-scope-${runId}`;
    const base = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "hub.supabase_fastpath_scope",
      riskLevel: "write" as const,
      status: "planned" as const,
      idempotencyKey
    };

    const sessionA = store.appendReceipt(createReceipt({ ...base, sessionId: `fp-a-${runId}`, input: { which: "a" } }));
    const sessionB = store.appendReceipt(createReceipt({ ...base, sessionId: `fp-b-${runId}`, input: { which: "b" } }));
    const noProject = store.appendReceipt(
      createReceipt({ ...base, projectId: undefined, sessionId: `fp-a-${runId}`, input: { which: "no-project" } })
    );

    // Distinct session, or distinct project scope -> distinct receipts, never deduped.
    expect(sessionB.id).not.toBe(sessionA.id);
    expect(noProject.id).not.toBe(sessionA.id);

    // The exact same full key still dedupes (idempotency itself is preserved).
    const repeat = store.appendReceipt(createReceipt({ ...base, sessionId: `fp-a-${runId}`, input: { which: "a-again" } }));
    expect(repeat.id).toBe(sessionA.id);

    const present = store.snapshot().receipts.filter((item) => item.idempotencyKey === idempotencyKey);
    expect(new Set(present.map((item) => item.id)).size).toBe(3);
  });

  it("snapshots run and run-event rows on append without changing observable behavior (finding #18)", () => {
    // appendRun/appendRunEvent now clone a single row instead of the whole dataset.
    // Pin that the append path still returns correct rows and advances the parent run.
    const store = makeStore();
    const { run } = store.startRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      title: "clone-row run"
    });
    expect(store.snapshot().runs.some((item) => item.id === run.id)).toBe(true);

    const event = store.recordRunEvent({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.id,
      eventType: "ToolRequested",
      status: "waiting_approval",
      title: "github.push_branch requested",
      toolName: "github.push_branch",
      risk: "write"
    });
    const events = store.snapshot().runEvents.filter((item) => item.runId === run.id);
    expect(events.some((item) => item.id === event.id)).toBe(true);
    const updatedRun = store.snapshot().runs.find((item) => item.id === run.id);
    expect(updatedRun?.lastSequence).toBeGreaterThanOrEqual(event.sequence);
  });

  it("the in-memory fallback (degrade target for finding #2) returns real context for the demo dataset", () => {
    // When the pgvector path / backend is unreachable, retrieveContextViaPgvector and
    // getContextAsync degrade to retrieveForContext instead of throwing (the hook/
    // bootstrap hot path must stay available). Verify the fallback yields a real,
    // non-empty retrieval result rather than empty/garbage.
    const result = retrieveForContext(createDemoDataset(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "review the receipts pipeline"
    });
    expect(Array.isArray(result.items)).toBe(true);
    expect(result.items.length).toBeGreaterThan(0);
    expect(result.receipt).toBeDefined();
    expect(result.summary.execution).toEqual({ arm: "in_memory_token_overlap", degraded: false });
  });

  it("resolves owner-elevation aliases before persisting UUID-backed governance columns", async () => {
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const ownerId = "22222222-2222-4222-8222-222222222222";
    const actorId = "33333333-3333-4333-8333-333333333333";
    const rows = new Map<string, Array<Record<string, unknown>>>();

    function tableRows(table: string): Array<Record<string, unknown>> {
      let value = rows.get(table);
      if (!value) {
        value = [];
        rows.set(table, value);
      }
      return value;
    }

    function makeBuilder(table: string) {
      let single = false;
      const result = () => {
        if (table === "workspaces") return { data: { id: workspaceId, owner_id: ownerId, slug: "northwind" }, error: null };
        if (table === "agent_identities") return { data: { id: actorId }, error: null };
        return { data: single ? null : [], error: null };
      };
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        order: () => builder,
        limit: () => builder,
        maybeSingle: () => {
          single = true;
          return builder;
        },
        upsert: (row: Record<string, unknown>) => {
          tableRows(table).push(row);
          return Promise.resolve({ error: null });
        },
        then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve(result()).then(onFulfilled, onRejected)
      };
      return builder;
    }

    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: { from: (table: string) => makeBuilder(table) } as unknown as SupabaseClient
    });
    const grant: OwnerElevationGrant = {
      id: "grant_alias",
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      ownerId: "user_avenox",
      tier: "root",
      status: "revoked",
      grantedBy: "user_avenox",
      grantedAt: "2026-06-07T00:00:00.000Z",
      revokedAt: "2026-06-07T00:01:00.000Z",
      revokedBy: "user_avenox",
      sourceReceiptIds: []
    };

    await persistOwnerElevationGrant((store as unknown as { ctx: SupabaseStoreContext }).ctx, grant);

    const row = tableRows("owner_elevation_grants")[0];
    expect(row).toBeDefined();
    if (row === undefined) {
      throw new Error("Expected one persisted owner elevation grant row");
    }
    expect(row.workspace_id).toBe(workspaceId);
    expect(row.actor_id).toBe(actorId);
    expect(row.owner_id).toBe(ownerId);
    expect(row.granted_by).toBe(ownerId);
    expect(row.revoked_by).toBe(ownerId);
  });

  it("resolves semantic resource share target ids before Supabase persistence", async () => {
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const granteeWorkspaceId = "22222222-2222-4222-8222-222222222222";
    const grantedBy = "33333333-3333-4333-8333-333333333333";
    const rows = new Map<string, Array<Record<string, unknown>>>();

    function tableRows(table: string): Array<Record<string, unknown>> {
      let value = rows.get(table);
      if (!value) {
        value = [];
        rows.set(table, value);
      }
      return value;
    }

    function makeBuilder(table: string) {
      const builder: Record<string, unknown> = {
        upsert: (row: Record<string, unknown>) => {
          tableRows(table).push(row);
          return Promise.resolve({ error: null });
        }
      };
      return builder;
    }

    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: { from: (table: string) => makeBuilder(table) } as unknown as SupabaseClient
    });
    const grant: ResourceShareGrant = {
      id: "grant_memory_surfaces",
      workspaceId,
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      granteeWorkspaceId,
      permission: "read",
      status: "active",
      grantedBy,
      grantedAt: "2026-06-16T00:00:00.000Z",
      expiresAt: "2026-06-23T00:00:00.000Z",
      sourceReceiptIds: []
    };

    store.appendResourceShareGrant(grant);
    await store.flush();

    const row = tableRows("resource_share_grants")[0];
    expect(row).toBeDefined();
    if (row === undefined) {
      throw new Error("Expected one persisted resource share grant row");
    }
    expect(row.id).toBe(deterministicUuidForTest("grant:grant_memory_surfaces"));
    expect(row.workspace_id).toBe(workspaceId);
    expect(row.resource_kind).toBe("memory");
    expect(row.resource_id).toBe(deterministicUuidForTest("memory:memory_surfaces"));
    expect(row.resource_id).not.toBe("memory_surfaces");
    expect(row.metadata).toMatchObject({ semanticResourceId: "memory_surfaces" });
  });

  it("resolves coach suppression actor and seat aliases before persistence", async () => {
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const ownerId = "33333333-3333-4333-8333-333333333333";
    const codexActorId = "44444444-4444-4444-8444-444444444444";
    const claudeActorId = "55555555-5555-4555-8555-555555555555";
    const rows = new Map<string, Array<Record<string, unknown>>>();

    function tableRows(table: string): Array<Record<string, unknown>> {
      let value = rows.get(table);
      if (!value) {
        value = [];
        rows.set(table, value);
      }
      return value;
    }

    function makeBuilder(table: string) {
      const filters = new Map<string, unknown>();
      let single = false;
      const result = () => {
        if (table === "workspaces") return { data: { id: workspaceId, owner_id: ownerId, slug: "northwind" }, error: null };
        if (table === "projects") return { data: { id: projectId, owner_id: ownerId, slug: "serai" }, error: null };
        if (table === "agent_identities") {
          const surface = filters.get("surface");
          return { data: { id: surface === "claude-code" ? claudeActorId : codexActorId }, error: null };
        }
        return { data: single ? null : [], error: null };
      };
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: (column: string, value: unknown) => {
          filters.set(column, value);
          return builder;
        },
        order: () => builder,
        limit: () => builder,
        maybeSingle: () => {
          single = true;
          return builder;
        },
        upsert: (row: Record<string, unknown>) => {
          tableRows(table).push(row);
          return Promise.resolve({ error: null });
        },
        then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve(result()).then(onFulfilled, onRejected)
      };
      return builder;
    }

    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: { from: (table: string) => makeBuilder(table) } as unknown as SupabaseClient
    });
    const record: CoachSuppression = {
      id: "coach_alias",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      ownerId: "user_avenox",
      actorId: "agent_codex",
      seatId: "agent_claude_code",
      suggestionKey: "coach:checkpoint-unused:proj_serai",
      signalClass: "checkpoint-unused",
      status: "dismissed",
      createdBy: "agent_codex",
      sourceReceiptIds: [],
      createdAt: "2026-06-07T00:00:00.000Z",
      updatedAt: "2026-06-07T00:00:00.000Z"
    };

    await persistCoachSuppression((store as unknown as { ctx: SupabaseStoreContext }).ctx, record);

    const row = tableRows("coach_suppressions")[0];
    expect(row).toBeDefined();
    if (row === undefined) {
      throw new Error("Expected one persisted coach suppression row");
    }
    expect(row.workspace_id).toBe(workspaceId);
    expect(row.project_id).toBe(projectId);
    expect(row.actor_id).toBe(codexActorId);
    expect(row.seat_id).toBe(claudeActorId);
    expect(row.created_by).toBe(codexActorId);
  });
});

interface RecordedTableQuery {
  selects: string[];
  /** Physical selects, excluding builders constructed but never awaited (for example RPC wrappers). */
  executedSelects?: string[];
  orders: Array<{ column: string; ascending: boolean }>;
  limits: number[];
  ranges: Array<{ from: number; to: number }>;
  eqFilters: Array<{ column: string; value: unknown }>;
  gteFilters: Array<{ column: string; value: unknown }>;
  lteFilters: Array<{ column: string; value: unknown }>;
  inFilters: Array<{ column: string; values: unknown[] }>;
  orFilters: string[];
}

// Minimal recording Supabase client: every query-builder method returns the same chainable
// stub, and the stub is awaitable. List queries resolve to []; the single workspace lookup
// (maybeSingle) resolves to one row so resolveScope succeeds. We capture order/limit/range per
// table to assert refresh()'s windowing/paging contract WITHOUT a live database. Finding #1.
function makeRefreshRecorder(options: {
  failTables?: string[];
  tableErrors?: Record<string, { code?: string; message: string }>;
  tableRows?: Record<string, Array<Record<string, unknown>>>;
  /** Opt-in: filter agent_identities rows by the `projectScopedRows` filter the query carried. */
  applyIdentityProjectScope?: boolean;
} = {}) {
  const calls = new Map<string, RecordedTableQuery>();
  const failTables = new Set(options.failTables ?? []);
  const recordFor = (table: string): RecordedTableQuery => {
    let entry = calls.get(table);
    if (!entry) {
      entry = { selects: [], orders: [], limits: [], ranges: [], eqFilters: [], gteFilters: [], lteFilters: [], inFilters: [], orFilters: [] };
      calls.set(table, entry);
    }
    return entry;
  };

  function makeBuilder(table: string) {
    const record = recordFor(table);
    let single = false;
    let selectedColumns = "*";
    let statusFilter: readonly unknown[] | undefined;
    let ascendingCursor: { column: string; at: string; id: string; idColumn: string } | undefined;
    let descendingCursor: {
      column: string;
      value: string;
      id: string;
      secondaryColumn?: string;
      secondaryValue?: string;
    } | undefined;
    let limit: number | undefined;
    let range: { from: number; to: number } | undefined;
    const equalityFilters: Array<{ column: string; value: unknown }> = [];
    const lowerBoundFilters: Array<{ column: string; value: unknown }> = [];
    const upperBoundFilters: Array<{ column: string; value: unknown }> = [];
    const membershipFilters: Array<{ column: string; values: readonly unknown[] }> = [];
    const pageOrders: Array<{ column: string; ascending: boolean }> = [];
    const versionRows = table === "resource_version_heads" || table === "resource_versions";
    // `projectScopedRows` for identities (opt-in) and version readers: `project_id IS NULL`, or
    // `project_id IS NULL OR project_id = <id>`. `undefined` means no project filter was applied.
    let identityProjectScope: { projectId?: string } | undefined;
    const rows = () => {
      let data = options.tableRows?.[table] ?? [];
      const projectScope = identityProjectScope;
      if (((options.applyIdentityProjectScope && table === "agent_identities") || versionRows) && projectScope) {
        data = data.filter((row) => row.project_id == null || row.project_id === projectScope.projectId);
      }
      for (const filter of equalityFilters) {
        if (
          (table === "skill_candidates" && filter.column === "id") ||
          table === "resource_scope_bindings" ||
          table === "resource_share_grants" ||
          table === "resource_crew_members" ||
          table === "agent_identities" || versionRows
        ) {
          data = data.filter((row) => row[filter.column] === filter.value);
        }
      }
      for (const filter of upperBoundFilters) {
        data = data.filter((row) => row[filter.column] != null && String(row[filter.column]) <= String(filter.value));
      }
      for (const filter of lowerBoundFilters) {
        data = data.filter((row) => String(row[filter.column]) >= String(filter.value));
      }
      if (
        table === "skill_candidates" ||
        table === "resource_scope_bindings" ||
        table === "resource_share_grants" ||
        table === "resource_crew_members" ||
        table === "agent_identities" || versionRows
      ) {
        for (const filter of membershipFilters) {
          data = data.filter((row) => filter.values.includes(row[filter.column]));
        }
      }
      if (statusFilter) data = data.filter((row) => statusFilter?.includes(row.status));
      const cursor = ascendingCursor;
      if (cursor) {
        data = data.filter((row) => {
          const updatedAt = String(row[cursor.column]);
          const id = String(row[cursor.idColumn]);
          return updatedAt > cursor.at ||
            (updatedAt === cursor.at && id > cursor.id);
        });
      }
      const descending = descendingCursor;
      if (descending) {
        data = data.filter((row) => {
          const value = String(row[descending.column]);
          const id = String(row.id);
          if (value < descending.value) return true;
          if (value > descending.value) return false;
          if (descending.secondaryColumn && descending.secondaryValue !== undefined) {
            const secondary = Number(row[descending.secondaryColumn]);
            const cursorSecondary = Number(descending.secondaryValue);
            if (secondary < cursorSecondary) return true;
            if (secondary > cursorSecondary) return false;
          }
          return id < descending.id;
        });
      }
      if (versionRows) {
        data = [...data].sort((left, right) => {
          for (const { column, ascending } of pageOrders) {
            const a = String(left[column]), b = String(right[column]);
            if (a !== b) return (a < b ? -1 : 1) * (ascending ? 1 : -1);
          }
          return 0;
        });
      }
      if (range) data = data.slice(range.from, range.to + 1);
      if (limit !== undefined) data = data.slice(0, limit);
      if (selectedColumns === "*") return data;
      const columns = selectedColumns.split(",").map((column) => column.trim()).filter(Boolean);
      return data.map((row) => Object.fromEntries(
        columns.filter((column) => Object.hasOwn(row, column)).map((column) => [column, row[column]])
      ));
    };
    const result = () => ({
      data: failTables.has(table) || options.tableErrors?.[table]
        ? null
        : single
          // A scope lookup names the same row the kernel read of that table returns, so a test
          // that supplies the table's rows gets its own row back from the lookup too.
          ? ((table === "workspaces" || table === "projects") ? rows()[0] : undefined)
            ?? { id: "ws_demo", owner_id: "owner_demo", slug: "northwind" }
          : rows(),
      error: options.tableErrors?.[table] ?? (failTables.has(table) ? { message: `${table} unavailable` } : null)
    });
    const builder: Record<string, unknown> = {
      select: (columns = "*") => {
        selectedColumns = columns;
        record.selects.push(columns);
        return builder;
      },
      eq: (column: string, value: unknown) => {
        equalityFilters.push({ column, value });
        record.eqFilters.push({ column, value });
        return builder;
      },
      lte: (column: string, value: unknown) => {
        upperBoundFilters.push({ column, value });
        record.lteFilters.push({ column, value });
        return builder;
      },
      is: (column?: string, value?: unknown) => {
        if ((table === "agent_identities" || versionRows) && column === "project_id" && value === null) identityProjectScope = {};
        return builder;
      },
      not: () => builder,
      or: (filters: string) => {
        record.orFilters.push(filters);
        const projectScope = filters.match(/^project_id\.is\.null,project_id\.eq\.(.+)$/);
        if ((table === "agent_identities" || versionRows) && projectScope?.[1]) identityProjectScope = { projectId: projectScope[1] };
        const cursor = filters.match(/^(created_at|updated_at|resource_kind)\.gt\.([^,]+),and\(\1\.eq\.([^,]+),(id|resource_id)\.gt\.([^)]+)\)$/);
        if (cursor?.[1] && cursor[2] && cursor[3] === cursor[2] && cursor[4] && cursor[5]) {
          const value = (raw: string): string => raw.startsWith('"') ? JSON.parse(raw) as string : raw;
          ascendingCursor = { column: cursor[1], at: value(cursor[2]), idColumn: cursor[4], id: value(cursor[5]) };
        }
        const descending = filters.match(/^([a-z_]+)\.lt\.([^,]+),and\(\1\.eq\.([^,]+),id\.lt\.([^)]+)\)$/);
        if (descending?.[1] && descending[2] && descending[3] === descending[2] && descending[4]) {
          descendingCursor = { column: descending[1], value: descending[2], id: descending[4] };
        }
        const composite = filters.match(
          /^occurred_at\.lt\.([^,]+),and\(occurred_at\.eq\.([^,]+),sequence\.lt\.([^,)]+)\),and\(occurred_at\.eq\.([^,]+),sequence\.eq\.([^,]+),id\.lt\.([^)]+)\)$/
        );
        if (
          composite?.[1] && composite[2] === composite[1] && composite[3] &&
          composite[4] === composite[1] && composite[5] === composite[3] && composite[6]
        ) {
          descendingCursor = {
            column: "occurred_at",
            value: composite[1],
            secondaryColumn: "sequence",
            secondaryValue: composite[3],
            id: composite[6]
          };
        }
        return builder;
      },
      gt: () => builder,
      gte: (column: string, value: unknown) => {
        record.gteFilters.push({ column, value });
        lowerBoundFilters.push({ column, value });
        return builder;
      },
      in: (column: string, values: readonly unknown[]) => {
        record.inFilters.push({ column, values: [...values] });
        membershipFilters.push({ column, values });
        if (column === "status") statusFilter = values;
        return builder;
      },
      order: (column: string, opts?: { ascending?: boolean }) => {
        const order = { column, ascending: opts?.ascending ?? true };
        record.orders.push(order);
        pageOrders.push(order);
        return builder;
      },
      limit: (n: number) => {
        limit = n;
        record.limits.push(n);
        return builder;
      },
      range: (from: number, to: number) => {
        range = { from, to };
        record.ranges.push({ from, to });
        return builder;
      },
      maybeSingle: () => {
        single = true;
        return builder;
      },
      single: () => builder,
      insert: () => builder,
      upsert: () => builder,
      update: () => builder,
      delete: () => builder,
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => {
        (record.executedSelects ??= []).push(selectedColumns);
        return Promise.resolve(result()).then(onFulfilled, onRejected);
      }
    };
    return builder;
  }

  const client = {
    from: (table: string) => makeBuilder(table),
    rpc: createResourceVersionRpcHandler()
  } as unknown as SupabaseClient;
  return { client, calls };
}

describe("SupabaseHubStore targeted hook reads", () => {
  it("marks an unbounded hook read when the recent-event window is reached", async () => {
    vi.stubEnv("SERAI_REFRESH_EVENT_WINDOW", "2");
    try {
      const hookRows = Array.from({ length: 3 }, (_unused, index) => ({
        id: deterministicUuidForTest(`bounded-hook-${index}`),
        workspace_id: "ws_demo", project_id: "proj_serai", scope: "project",
        actor_id: "agent_codex", surface: "codex", event_name: "PreToolUse",
        decision: "allow", reason: "fixture", metadata: {},
        created_at: `2026-06-01T00:00:0${index}.000Z`
      }));
      const { client } = makeRefreshRecorder({ tableRows: { hook_events: hookRows.slice().reverse() } });
      const store = new SupabaseHubStore(createDemoDataset(), {
        url: "http://127.0.0.1:1", serviceRoleKey: "test-key", client
      });
      const result = await store.readHooksTargeted({ workspaceId: "ws_demo", projectId: "proj_serai" });
      expect(result.recentEvents).toHaveLength(2);
      expect(result.windowBounded).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("pushes --since into hook_events and pages past the fixed 2000-row hydration window", async () => {
    const since = "2026-06-01T00:00:00.000Z";
    const hookRows = Array.from({ length: 2_005 }, (_unused, index) => ({
      id: deterministicUuidForTest(`targeted-hook-${index}`),
      workspace_id: "ws_demo",
      project_id: "proj_serai",
      scope: "project",
      actor_id: "agent_codex",
      surface: "codex",
      session_id: null,
      event_name: "PreToolUse",
      tool_name: null,
      decision: "allow",
      reason: "fixture",
      receipt_id: null,
      approval_id: null,
      payload_hash: null,
      metadata: {},
      created_at: `2026-06-${String(1 + Math.floor(index / 100)).padStart(2, "0")}T00:00:${String(index % 60).padStart(2, "0")}.000Z`
    }));
    const { client, calls } = makeRefreshRecorder({ tableRows: { hook_events: hookRows } });
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "test-key",
      client
    });

    const result = await store.readHooksTargeted({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      since
    });

    expect(result.recentEvents).toHaveLength(2_005);
    expect(result.windowBounded).toBe(false);
    expect(calls.get("hook_events")?.gteFilters).toEqual(Array.from(
      { length: 3 },
      () => ({ column: "created_at", value: since })
    ));
    expect(calls.get("hook_events")?.ranges).toEqual([
      { from: 0, to: 999 },
      { from: 1000, to: 1999 },
      { from: 2000, to: 2999 }
    ]);
    expect(calls.get("hook_events")?.orders).toEqual([
      { column: "created_at", ascending: true },
      { column: "id", ascending: true },
      { column: "created_at", ascending: true },
      { column: "id", ascending: true },
      { column: "created_at", ascending: true },
      { column: "id", ascending: true }
    ]);
  });
});

describe("SupabaseHubStore targeted skill reads", () => {
  it("hydrates out-of-window author and viewer identities before applying draft quarantine", async () => {
    const authorId = deterministicUuidForTest("targeted-skill-windowed-author");
    const viewerId = deterministicUuidForTest("targeted-skill-windowed-viewer");
    const ownerId = "user_avenox";
    const target = createSkillCandidate({
      id: deterministicUuidForTest("targeted-skill-windowed-author-candidate"),
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: authorId,
      name: "Windowed Author Skill", description: "Draft owned by the viewer's user.",
      triggerReason: "SEC-1.c regression fixture.", status: "candidate"
    });
    const skillRow = {
      id: target.id, workspace_id: target.workspaceId, project_id: target.projectId,
      actor_id: target.actorId, name: target.name, description: target.description,
      trigger_reason: target.triggerReason, canonical_key: target.canonicalKey, status: target.status,
      origin: target.origin, metadata: target.metadata ?? {}, draft_manifest: target.draftManifest ?? {},
      created_at: target.createdAt, updated_at: target.updatedAt
    };
    const identityRow = (id: string, label: string) => ({
      id, workspace_id: "ws_demo", project_id: "proj_serai", owner_id: ownerId,
      surface: "codex", label, runtime_family: "coding-agent", connection_mode: "cli",
      capabilities: ["context-read"], display_name: label, metadata: {}
    });
    const { client, calls } = makeRefreshRecorder({ tableRows: {
      skill_candidates: [skillRow],
      agent_identities: [identityRow(authorId, "Author"), identityRow(viewerId, "Viewer")]
    } });
    const dataset = createDemoDataset();
    dataset.actors = [];
    const store = new SupabaseHubStore(dataset, {
      url: "http://127.0.0.1:1", serviceRoleKey: "test-key", client
    });

    const summaries = await store.listSkillSummariesTargeted({
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: viewerId
    });

    expect(summaries).toEqual([expect.objectContaining({ id: target.id, status: "candidate" })]);
    expect(store.snapshot().actors.map((actor) => actor.id).sort()).toEqual([authorId, viewerId].sort());
    expect(calls.get("agent_identities")?.inFilters).toContainEqual({
      column: "id", values: [authorId, viewerId]
    });
  });

  describe("identity point read scope", () => {
    const ownerId = "user_avenox";
    const identityRow = (id: string, label: string, scope: { workspaceId?: string; projectId?: string | null } = {}) => ({
      id, workspace_id: scope.workspaceId ?? "ws_demo",
      project_id: scope.projectId === undefined ? "proj_serai" : scope.projectId, owner_id: ownerId,
      surface: "codex", label, runtime_family: "coding-agent", connection_mode: "cli",
      capabilities: ["context-read"], display_name: label, metadata: {}
    });
    const draftRow = (key: string, actorId: string, projectId: string | undefined = "proj_serai") => {
      const target = createSkillCandidate({
        id: deterministicUuidForTest(`targeted-skill-identity-scope-${key}`),
        workspaceId: "ws_demo", projectId, actorId,
        name: `Identity Scope ${key}`, description: "Draft owned by the viewer's user.",
        triggerReason: "Identity point-read scope fixture.", status: "candidate"
      });
      return {
        id: target.id, workspace_id: target.workspaceId, project_id: target.projectId ?? null,
        actor_id: target.actorId, name: target.name, description: target.description,
        trigger_reason: target.triggerReason, canonical_key: target.canonicalKey, status: target.status,
        origin: target.origin, metadata: target.metadata ?? {}, draft_manifest: target.draftManifest ?? {},
        created_at: target.createdAt, updated_at: target.updatedAt
      };
    };
    const storeOver = (tableRows: Record<string, Array<Record<string, unknown>>>, actors: HubActor[] = []) => {
      const recorder = makeRefreshRecorder({ tableRows, applyIdentityProjectScope: true });
      const dataset = createDemoDataset();
      dataset.actors = actors;
      const store = new SupabaseHubStore(dataset, {
        url: "http://127.0.0.1:1", serviceRoleKey: "test-key", client: recorder.client
      });
      return { store, calls: recorder.calls };
    };

    it("applies the refresh project scope and leaves an identity bound to another project unhydrated", async () => {
      const authorId = deterministicUuidForTest("identity-scope-other-project-author");
      const viewerId = deterministicUuidForTest("identity-scope-in-project-viewer");
      const skill = draftRow("other-project-author", authorId, undefined);
      const { store, calls } = storeOver({
        skill_candidates: [skill],
        agent_identities: [
          identityRow(authorId, "Other Project Author", { projectId: "proj_other" }),
          identityRow(viewerId, "Viewer")
        ]
      });

      const summaries = await store.listSkillSummariesTargeted({
        workspaceId: "ws_demo", projectId: "proj_serai", actorId: viewerId
      });

      expect(calls.get("agent_identities")?.orFilters).toEqual(["project_id.is.null,project_id.eq.proj_serai"]);
      expect(calls.get("agent_identities")?.eqFilters).toEqual([{ column: "workspace_id", value: "ws_demo" }]);
      expect(store.snapshot().actors.map((actor) => actor.id)).toEqual([viewerId]);
      expect(summaries).toEqual([]);
    });

    it("leaves a viewer bound to another project unresolved, so the read stays closed", async () => {
      const authorId = deterministicUuidForTest("identity-scope-in-project-author");
      const viewerId = deterministicUuidForTest("identity-scope-other-project-viewer");
      const { store } = storeOver({
        skill_candidates: [draftRow("other-project-viewer", authorId)],
        agent_identities: [
          identityRow(authorId, "Author"),
          identityRow(viewerId, "Other Project Viewer", { projectId: "proj_other" })
        ]
      });

      const summaries = await store.listSkillSummariesTargeted({
        workspaceId: "ws_demo", projectId: "proj_serai", actorId: viewerId
      });

      expect(store.snapshot().actors.map((actor) => actor.id)).toEqual([authorId]);
      expect(summaries).toEqual([]);
    });

    it("hydrates only global identities when the read carries no project", async () => {
      const globalAuthorId = deterministicUuidForTest("identity-scope-global-author");
      const viewerId = deterministicUuidForTest("identity-scope-project-bound-viewer");
      const { store } = storeOver({
        skill_candidates: [draftRow("global", globalAuthorId, undefined)],
        agent_identities: [
          identityRow(globalAuthorId, "Global Author", { projectId: null }),
          identityRow(viewerId, "Project Viewer")
        ]
      });

      const summaries = await store.listSkillSummariesTargeted({ workspaceId: "ws_demo", actorId: viewerId });

      expect(store.snapshot().actors.map((actor) => actor.id)).toEqual([globalAuthorId]);
      expect(summaries).toEqual([]);
    });

    it("never hydrates an identity that belongs to another workspace", async () => {
      const authorId = deterministicUuidForTest("identity-scope-foreign-workspace-author");
      const viewerId = deterministicUuidForTest("identity-scope-foreign-workspace-viewer");
      const { store } = storeOver({
        skill_candidates: [draftRow("foreign-workspace", authorId)],
        agent_identities: [
          identityRow(authorId, "Foreign Author", { workspaceId: "ws_other" }),
          identityRow(viewerId, "Foreign Viewer", { workspaceId: "ws_other" })
        ]
      });

      const summaries = await store.listSkillSummariesTargeted({
        workspaceId: "ws_demo", projectId: "proj_serai", actorId: viewerId
      });

      expect(store.snapshot().actors).toEqual([]);
      expect(summaries).toEqual([]);
    });

    it("keeps an in-memory identity whose row the point read did not return", async () => {
      const authorId = deterministicUuidForTest("identity-scope-unflushed-author");
      const viewerId = deterministicUuidForTest("identity-scope-unflushed-viewer");
      const skill = draftRow("unflushed", authorId);
      const unflushed = (id: string, label: string): HubActor => ({
        id, workspaceId: "ws_demo", projectId: "proj_serai", ownerId,
        surface: "codex", label, runtimeFamily: "coding-agent", connectionMode: "cli",
        capabilities: ["context-read"], displayName: label, metadata: {}
      });
      // `appendActor` puts an identity in the snapshot and only queues its insert, so the row can be
      // absent from agent_identities while the identity is already in use.
      const { store } = storeOver(
        { skill_candidates: [skill], agent_identities: [] },
        [unflushed(authorId, "Author"), unflushed(viewerId, "Viewer")]
      );

      const summaries = await store.listSkillSummariesTargeted({
        workspaceId: "ws_demo", projectId: "proj_serai", actorId: viewerId
      });

      expect(store.snapshot().actors.map((actor) => actor.id).sort()).toEqual([authorId, viewerId].sort());
      expect(summaries).toEqual([expect.objectContaining({ id: skill.id, status: "candidate" })]);
    });

    it("refreshes a stale in-memory owner from the row before applying draft quarantine", async () => {
      const authorId = deterministicUuidForTest("identity-scope-stale-owner-author");
      const viewerId = deterministicUuidForTest("identity-scope-stale-owner-viewer");
      const { store } = storeOver(
        {
          skill_candidates: [draftRow("stale-owner", authorId)],
          agent_identities: [
            { ...identityRow(authorId, "Author"), owner_id: "user_someone_else" },
            identityRow(viewerId, "Viewer")
          ]
        },
        [{
          id: authorId, workspaceId: "ws_demo", projectId: "proj_serai", ownerId,
          surface: "codex", label: "Author", runtimeFamily: "coding-agent", connectionMode: "cli",
          capabilities: ["context-read"], displayName: "Author", metadata: {}
        }]
      );

      const summaries = await store.listSkillSummariesTargeted({
        workspaceId: "ws_demo", projectId: "proj_serai", actorId: viewerId
      });

      expect(store.snapshot().actors.find((actor) => actor.id === authorId)?.ownerId).toBe("user_someone_else");
      expect(summaries).toEqual([]);
    });

    it("issues no identity read when no candidate author or viewer id is a durable uuid", async () => {
      const { store, calls } = storeOver({ skill_candidates: [], agent_identities: [] });

      await store.listSkillSummariesTargeted({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "actor_codex" });

      expect(calls.get("agent_identities")).toBeUndefined();
    });

    /**
     * SEC-1.c remainder. `searchSkillsByEmbedding` hydrated the candidates' authors but had no
     * viewer id, so a viewer outside the identity window stayed unresolved and the caller's
     * visibility check failed closed against the viewer's own drafts on the semantic path.
     */
    describe("embedding search viewer identity", () => {
      const SPACE = { provider: "openai-compatible", model: "fixture-embedding", inputVersion: "skill-forge-remote-nds-body-v1", dims: 4 };
      const SEARCH = { workspaceId: "ws_demo", projectId: "proj_serai", queryEmbedding: [1, 0, 0, 0], queryEmbeddingMetadata: SPACE };
      /**
       * A store whose ANN RPC answers with `rows` (the primary path), or fails so the store takes
       * its documented fallback, the guarded cosine scan over `localSkills`. The identity read
       * that follows is the same on both.
       */
      const searchStore = (
        rows: Array<Record<string, unknown>> | Error,
        identities: Array<Record<string, unknown>>,
        localSkills: SkillCandidate[] = []
      ) => {
        const recorder = makeRefreshRecorder({ tableRows: { agent_identities: identities }, applyIdentityProjectScope: true });
        const dataset = createDemoDataset();
        dataset.actors = [];
        dataset.skills = localSkills;
        const client = {
          from: recorder.client.from,
          rpc: async (name: string) => name === "search_skill_candidates_by_embedding" && !(rows instanceof Error)
            ? { data: rows, error: null }
            : { data: null, error: { message: rows instanceof Error ? rows.message : `unexpected rpc ${name}` } }
        } as unknown as SupabaseClient;
        const store = new SupabaseHubStore(dataset, { url: "http://127.0.0.1:1", serviceRoleKey: "test-key", client });
        return { store, calls: recorder.calls };
      };
      const visible = (store: SupabaseHubStore, skill: SkillCandidate, actorId: string) => isSkillLoadableByActor({
        dataset: store.snapshot(), workspaceId: "ws_demo", projectId: "proj_serai", actorId, skill
      });

      it("point-reads the viewer with the authors, so the viewer's own-owner draft resolves", async () => {
        const authorId = deterministicUuidForTest("embedding-viewer-author");
        const viewerId = deterministicUuidForTest("embedding-viewer-windowed-out");
        const row = draftRow("embedding-own-owner", authorId);
        const { store, calls } = searchStore([row], [identityRow(authorId, "Author"), identityRow(viewerId, "Viewer")]);

        const hits = await store.searchSkillsByEmbedding({ ...SEARCH, viewerActorId: viewerId });

        expect(hits.map((skill) => skill.id)).toEqual([row.id]);
        expect(calls.get("agent_identities")?.inFilters).toContainEqual({ column: "id", values: [authorId, viewerId] });
        expect(calls.get("agent_identities")?.orFilters).toEqual(["project_id.is.null,project_id.eq.proj_serai"]);
        expect(store.snapshot().actors.map((actor) => actor.id).sort()).toEqual([authorId, viewerId].sort());
        expect(visible(store, hits[0]!, viewerId)).toBe(true);
      });

      it("resolves the viewer on the fallback scan too, when the ANN RPC fails", async () => {
        const authorId = deterministicUuidForTest("embedding-viewer-fallback-author");
        const viewerId = deterministicUuidForTest("embedding-viewer-fallback-viewer");
        const draft: SkillCandidate = {
          ...createSkillCandidate({
            id: deterministicUuidForTest("embedding-viewer-fallback-draft"),
            workspaceId: "ws_demo", projectId: "proj_serai", actorId: authorId,
            name: "Embedding Viewer Fallback", description: "Draft owned by the viewer's user.",
            triggerReason: "Embedding search viewer fixture.", status: "candidate"
          }),
          embedding: [1, 0, 0, 0],
          embeddingMetadata: SPACE
        };
        const { store } = searchStore(
          new Error("permission denied for function search_skill_candidates_by_embedding"),
          [identityRow(authorId, "Author"), identityRow(viewerId, "Viewer")],
          [draft]
        );

        const hits = await store.searchSkillsByEmbedding({ ...SEARCH, viewerActorId: viewerId });

        expect(hits.map((skill) => skill.id)).toEqual([draft.id]);
        expect(store.snapshot().actors.map((actor) => actor.id).sort()).toEqual([authorId, viewerId].sort());
        expect(visible(store, draft, viewerId)).toBe(true);
      });

      it("delivers that draft through the hint ANN arm, which now names its viewer", async () => {
        const authorId = deterministicUuidForTest("embedding-viewer-hint-author");
        const viewerId = deterministicUuidForTest("embedding-viewer-hint-viewer");
        const row = draftRow("embedding-hint-arm", authorId);
        const { store } = searchStore([row], [identityRow(authorId, "Author"), identityRow(viewerId, "Viewer")]);

        const augmentation = await resolveHostSkillHintAugmentation({
          store, workspaceId: "ws_demo", projectId: "proj_serai", actorId: viewerId,
          task: "embedding search viewer fixture",
          embedQuery: async () => ({ queryEmbedding: [1, 0, 0, 0], queryEmbeddingMetadata: SPACE })
        });

        expect(augmentation.annStatus).toBe("ok");
        expect(augmentation.skillHintAnnCandidates.map((skill) => skill.id)).toEqual([row.id]);
      });

      it("keeps a draft owned by someone else closed once the viewer resolves", async () => {
        const authorId = deterministicUuidForTest("embedding-viewer-foreign-author");
        const viewerId = deterministicUuidForTest("embedding-viewer-foreign-viewer");
        const { store } = searchStore([draftRow("embedding-foreign-owner", authorId)], [
          { ...identityRow(authorId, "Author"), owner_id: "user_someone_else" },
          identityRow(viewerId, "Viewer")
        ]);

        const hits = await store.searchSkillsByEmbedding({ ...SEARCH, viewerActorId: viewerId });

        expect(store.snapshot().actors.map((actor) => actor.id).sort()).toEqual([authorId, viewerId].sort());
        expect(hits).toHaveLength(1);
        expect(visible(store, hits[0]!, viewerId)).toBe(false);
      });

      it.each([
        ["bound to another project", { projectId: "proj_other" }],
        ["in another workspace", { workspaceId: "ws_other" }]
      ])("leaves a viewer %s unresolved, so the draft stays closed", async (_label, scope) => {
        const authorId = deterministicUuidForTest("embedding-viewer-scoped-author");
        const viewerId = deterministicUuidForTest("embedding-viewer-out-of-scope");
        const { store } = searchStore(
          [draftRow("embedding-out-of-scope", authorId)],
          [identityRow(authorId, "Author"), identityRow(viewerId, "Viewer", scope)]
        );

        const hits = await store.searchSkillsByEmbedding({ ...SEARCH, viewerActorId: viewerId });

        expect(store.snapshot().actors.map((actor) => actor.id)).toEqual([authorId]);
        expect(hits).toHaveLength(1);
        expect(visible(store, hits[0]!, viewerId)).toBe(false);
      });

      it("reads only the authors when the caller names no viewer", async () => {
        const authorId = deterministicUuidForTest("embedding-viewer-none-author");
        const viewerId = deterministicUuidForTest("embedding-viewer-none-viewer");
        const { store, calls } = searchStore(
          [draftRow("embedding-no-viewer", authorId)],
          [identityRow(authorId, "Author"), identityRow(viewerId, "Viewer")]
        );

        await store.searchSkillsByEmbedding(SEARCH);

        expect(calls.get("agent_identities")?.inFilters).toContainEqual({ column: "id", values: [authorId] });
        expect(store.snapshot().actors.map((actor) => actor.id)).toEqual([authorId]);
      });

      it("ignores a viewer id that is not a durable uuid", async () => {
        const authorId = deterministicUuidForTest("embedding-viewer-nonuuid-author");
        const { store, calls } = searchStore([draftRow("embedding-non-uuid", authorId)], [identityRow(authorId, "Author")]);

        await store.searchSkillsByEmbedding({ ...SEARCH, viewerActorId: "agent_codex" });

        expect(calls.get("agent_identities")?.inFilters).toContainEqual({ column: "id", values: [authorId] });
      });

      it("does not let the viewer id change which skills the search returns", async () => {
        const authorId = deterministicUuidForTest("embedding-viewer-same-hits-author");
        const viewerId = deterministicUuidForTest("embedding-viewer-same-hits-viewer");
        const rows = [draftRow("embedding-same-hits-a", authorId), draftRow("embedding-same-hits-b", authorId)];
        const identities = [identityRow(authorId, "Author"), identityRow(viewerId, "Viewer")];

        const withViewer = await searchStore(rows, identities).store.searchSkillsByEmbedding({ ...SEARCH, viewerActorId: viewerId });
        const withoutViewer = await searchStore(rows, identities).store.searchSkillsByEmbedding(SEARCH);

        expect(withViewer.map((skill) => skill.id)).toEqual(withoutViewer.map((skill) => skill.id));
        expect(withViewer).toHaveLength(2);
      });
    });
  });

  it("loads an exact UUID outside the bounded summary window with one body query", async () => {
    const targetId = deterministicUuidForTest("targeted-skill-outside-summary-window");
    const target = createSkillCandidate({
      id: targetId,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Targeted Skill Outside Window",
      description: "Must remain reachable by exact session-start id.",
      triggerReason: "Exact load request.",
      draftContent: "# Targeted Skill Outside Window\n\nLoad this exact body.",
      status: "active"
    });
    const rowFor = (skill: ReturnType<typeof createSkillCandidate>) => ({
      id: skill.id,
      workspace_id: skill.workspaceId,
      project_id: skill.projectId ?? null,
      scope: skill.scope,
      session_id: skill.sessionId ?? null,
      actor_id: skill.actorId ?? null,
      name: skill.name,
      description: skill.description,
      trigger_reason: skill.triggerReason,
      canonical_key: skill.canonicalKey,
      status: skill.status,
      origin: skill.origin,
      source_receipt_ids: skill.sourceReceiptIds,
      evidence: skill.evidence,
      metadata: skill.metadata ?? {},
      draft_manifest: skill.draftManifest ?? {},
      draft_content: skill.draftContent ?? null,
      embedding: skill.embedding ?? null,
      embedding_metadata: skill.embeddingMetadata ?? null,
      duplicate_of: skill.duplicateOf ?? null,
      model_provider: skill.modelProvider ?? null,
      model_name: skill.modelName ?? null,
      draft_prompt_hash: skill.draftPromptHash ?? null,
      validation_result: skill.validationResult ?? null,
      created_at: skill.createdAt,
      updated_at: skill.updatedAt
    });
    const decoys = Array.from({ length: 200 }, (_unused, index) => rowFor(createSkillCandidate({
      id: deterministicUuidForTest(`targeted-skill-decoy-${index}`),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: `Decoy Skill ${index}`,
      description: "Summary window decoy.",
      triggerReason: "Regression fixture.",
      status: "active"
    })));
    const { client, calls } = makeRefreshRecorder({
      tableRows: { skill_candidates: [...decoys, rowFor(target)] }
    });
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "test-key",
      client
    });

    const result = await store.getSkillTargeted({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      requested: targetId
    });

    expect(result.candidate?.id).toBe(targetId);
    expect(result.skill?.body).toBe("# Targeted Skill Outside Window\n\nLoad this exact body.");
    expect(result.summaries.map((summary) => summary.id)).toEqual([targetId]);
    expect(calls.get("skill_candidates")?.eqFilters).toContainEqual({ column: "id", value: targetId });
    expect(calls.get("skill_candidates")?.limits).toEqual([1]);
  });

  it("fails an exact out-of-window read closed when its targeted marking is seat-private", async () => {
    const targetId = deterministicUuidForTest("targeted-private-skill-outside-audience-window");
    const target = createSkillCandidate({
      id: targetId,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_private_author",
      name: "Private Targeted Skill",
      description: "Must not inherit project visibility when its marking was outside hydration.",
      triggerReason: "Authorization regression fixture.",
      draftContent: "# Private\n\nOwner-only body.",
      status: "active"
    });
    const targetRow = {
      id: target.id,
      workspace_id: target.workspaceId,
      project_id: target.projectId ?? null,
      scope: target.scope,
      session_id: target.sessionId ?? null,
      actor_id: target.actorId ?? null,
      name: target.name,
      description: target.description,
      trigger_reason: target.triggerReason,
      canonical_key: target.canonicalKey,
      status: target.status,
      origin: target.origin,
      source_receipt_ids: target.sourceReceiptIds,
      evidence: target.evidence,
      metadata: target.metadata ?? {},
      draft_manifest: target.draftManifest ?? {},
      draft_content: target.draftContent ?? null,
      embedding: target.embedding ?? null,
      embedding_metadata: target.embeddingMetadata ?? null,
      duplicate_of: target.duplicateOf ?? null,
      model_provider: target.modelProvider ?? null,
      model_name: target.modelName ?? null,
      draft_prompt_hash: target.draftPromptHash ?? null,
      validation_result: target.validationResult ?? null,
      created_at: target.createdAt,
      updated_at: target.updatedAt
    };
    const markingId = deterministicUuidForTest("targeted-private-skill-marking");
    const { client, calls } = makeRefreshRecorder({
      tableRows: {
        skill_candidates: [targetRow],
        resource_scope_bindings: [{
          id: markingId,
          workspace_id: "ws_demo",
          resource_kind: "skill",
          resource_id: targetId,
          audience: "seat-private",
          max_audience: "seat-private",
          seat_owner_id: "owner_other",
          crew_id: null,
          project_id: "proj_serai",
          created_by: "agent_private_author",
          created_at: target.createdAt,
          updated_at: target.updatedAt
        }]
      }
    });
    const dataset = createDemoDataset();
    dataset.resourceMarkings = [];
    const store = new SupabaseHubStore(dataset, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "test-key",
      client
    });

    const result = await store.getSkillTargeted({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_readonly",
      requested: targetId
    });

    expect(result.candidate).toBeUndefined();
    expect(result.skill).toBeUndefined();
    expect(store.snapshot().resourceMarkings).toContainEqual(expect.objectContaining({
      id: markingId,
      resourceId: targetId,
      audience: "seat-private",
      seatOwnerId: "owner_other"
    }));
    expect(calls.get("resource_scope_bindings")?.inFilters).toContainEqual({
      column: "resource_id",
      values: [targetId]
    });
  });

  it("point-reads a cited receipt's out-of-window audience marking on request (fact evidence, F40-1)", async () => {
    const receiptId = deterministicUuidForTest("fact-evidence-receipt-outside-audience-window");
    const markingId = deterministicUuidForTest("fact-evidence-receipt-private-marking");
    const { client, calls } = makeRefreshRecorder({
      tableRows: {
        resource_scope_bindings: [{
          id: markingId,
          workspace_id: "ws_demo",
          resource_kind: "receipt",
          resource_id: receiptId,
          audience: "seat-private",
          max_audience: null,
          seat_owner_id: "owner_other",
          crew_id: null,
          project_id: "proj_serai",
          created_by: "agent_private_author",
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-01T00:00:00.000Z"
        }]
      }
    });
    const dataset = createDemoDataset();
    dataset.resourceMarkings = [];
    const store = new SupabaseHubStore(dataset, { url: "http://127.0.0.1:1", serviceRoleKey: "test-key", client });

    await store.ensureResourceAudienceLoaded({ workspaceId: "ws_demo", resourceKind: "receipt", resourceIds: [receiptId] });

    expect(store.snapshot().resourceMarkings).toContainEqual(expect.objectContaining({
      id: markingId, resourceKind: "receipt", resourceId: receiptId, audience: "seat-private", seatOwnerId: "owner_other"
    }));
    const bindings = calls.get("resource_scope_bindings");
    expect(bindings?.eqFilters).toContainEqual({ column: "workspace_id", value: "ws_demo" });
    expect(bindings?.eqFilters).toContainEqual({ column: "resource_kind", value: "receipt" });
    expect(bindings?.inFilters).toContainEqual({ column: "resource_id", values: [receiptId] });
  });

  it("resolves an exact out-of-window live candidate ahead of deprecated canonical history", async () => {
    const current = createSkillCandidate({
      id: deterministicUuidForTest("targeted-live-canonical-skill"),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "exa-research",
      description: "Current research skill.",
      triggerReason: "Exact canonical lookup.",
      draftContent: "# Exa Research\n\nCurrent candidate.",
      status: "candidate"
    });
    const deprecated = createSkillCandidate({
      id: deterministicUuidForTest("targeted-deprecated-canonical-skill"),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "exa-research",
      description: "Retained lifecycle history.",
      triggerReason: "Historical audit row.",
      draftContent: "# Exa Research\n\nDeprecated history.",
      status: "deprecated"
    });
    const rowFor = (skill: ReturnType<typeof createSkillCandidate>) => ({
      id: skill.id,
      workspace_id: skill.workspaceId,
      project_id: skill.projectId ?? null,
      scope: skill.scope,
      session_id: skill.sessionId ?? null,
      actor_id: skill.actorId ?? null,
      name: skill.name,
      description: skill.description,
      trigger_reason: skill.triggerReason,
      canonical_key: skill.canonicalKey,
      status: skill.status,
      origin: skill.origin,
      source_receipt_ids: skill.sourceReceiptIds,
      evidence: skill.evidence,
      metadata: skill.metadata ?? {},
      draft_manifest: skill.draftManifest ?? {},
      draft_content: skill.draftContent ?? null,
      embedding: skill.embedding ?? null,
      embedding_metadata: skill.embeddingMetadata ?? null,
      duplicate_of: skill.duplicateOf ?? null,
      model_provider: skill.modelProvider ?? null,
      model_name: skill.modelName ?? null,
      draft_prompt_hash: skill.draftPromptHash ?? null,
      validation_result: skill.validationResult ?? null,
      created_at: skill.createdAt,
      updated_at: skill.updatedAt
    });
    const decoys = Array.from({ length: 199 }, (_unused, index) => rowFor(createSkillCandidate({
      id: deterministicUuidForTest(`targeted-canonical-decoy-${index}`),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: `Canonical Decoy ${index}`,
      description: "Bounded summary decoy.",
      triggerReason: "Regression fixture.",
      status: "active"
    })));
    const { client, calls } = makeRefreshRecorder({
      tableRows: { skill_candidates: [rowFor(deprecated), ...decoys, rowFor(current)] }
    });
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "test-key",
      client
    });

    const summaries = await store.listSkillSummariesTargeted({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      query: "exa-research",
      limit: 10
    });
    const resolved = await store.getSkillTargeted({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      requested: "exa-research"
    });
    const bodies = await store.listSkillBodiesTargeted({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      query: "exa-research",
      limit: 10
    });

    expect(summaries).toEqual([expect.objectContaining({ id: current.id, status: "candidate" })]);
    expect(resolved.candidate?.id).toBe(current.id);
    expect(resolved.skill?.body).toBe("# Exa Research\n\nCurrent candidate.");
    expect(bodies.candidates).toEqual([expect.objectContaining({ id: current.id, actorId: "agent_codex" })]);
    expect(bodies.skills[0]?.body).toBe("# Exa Research\n\nCurrent candidate.");
    expect(calls.get("skill_candidates")?.inFilters).toContainEqual({
      column: "canonical_key",
      values: ["ws_demo:proj_serai:exa-research", "ws_demo:global:exa-research"]
    });
  });
});

function hydrationScopeRow(record: { workspaceId: string; projectId?: string; scope: string }) {
  return {
    workspace_id: record.workspaceId,
    project_id: record.projectId ?? null,
    scope: record.scope
  };
}

function hydrationRunRow(run: HubDataset["runs"][number]): Record<string, unknown> {
  return {
    ...hydrationScopeRow(run),
    id: run.id,
    session_id: run.sessionId ?? null,
    actor_id: run.actorId,
    surface: run.surface,
    status: run.status,
    title: run.title ?? null,
    task: run.task ?? null,
    idempotency_key: run.idempotencyKey ?? null,
    safe_summary: run.safeSummary ?? {},
    context_snapshot_id: run.contextSnapshotId ?? null,
    contract_hash: run.contractHash ?? null,
    state_hash: run.stateHash ?? null,
    session_budget: run.sessionBudget ?? null,
    session_budget_spend: run.sessionBudgetSpend ?? null,
    last_sequence: run.lastSequence,
    started_at: run.startedAt,
    updated_at: run.updatedAt,
    finished_at: run.finishedAt ?? null,
    cancelled_at: run.cancelledAt ?? null,
    metadata: run.metadata ?? {}
  };
}

function hydrationWorkflowTaskRow(task: HubDataset["workflowTasks"][number]): Record<string, unknown> {
  return {
    ...hydrationScopeRow(task),
    id: task.id,
    kind: task.kind,
    status: task.status,
    title: task.title,
    description: task.description ?? null,
    run_id: task.runId ?? null,
    delegation_id: task.delegationId ?? null,
    actor_id: task.actorId,
    assigned_actor_id: task.assignedActorId ?? null,
    assigned_surface: task.assignedSurface ?? null,
    provider_adapter: task.providerAdapter ?? null,
    receipt_id: task.receiptId ?? null,
    result_receipt_id: task.resultReceiptId ?? null,
    idempotency_key: task.idempotencyKey ?? null,
    safe_input: task.safeInput,
    safe_result: task.safeResult,
    source_receipt_ids: task.sourceReceiptIds,
    lane_claims: task.laneClaims ?? [],
    version: task.version ?? null,
    created_at: task.createdAt,
    updated_at: task.updatedAt,
    started_at: task.startedAt ?? null,
    completed_at: task.completedAt ?? null,
    cancelled_at: task.cancelledAt ?? null,
    cancel_reason: task.cancelReason ?? null,
    error: task.error ?? null,
    metadata: task.metadata ?? {}
  };
}

function hydrationDelegationRecordRow(record: HubDataset["delegationRecords"][number]): Record<string, unknown> {
  return {
    ...hydrationScopeRow(record),
    id: record.id,
    task_id: record.taskId,
    run_id: record.runId ?? null,
    actor_id: record.actorId,
    assigned_actor_id: record.assignedActorId ?? null,
    assigned_surface: record.assignedSurface ?? null,
    provider_adapter: record.providerAdapter ?? null,
    status: record.status,
    receipt_id: record.receiptId ?? null,
    result_receipt_id: record.resultReceiptId ?? null,
    lane_claims: record.laneClaims ?? [],
    created_at: record.createdAt,
    updated_at: record.updatedAt,
    completed_at: record.completedAt ?? null,
    metadata: record.metadata ?? {}
  };
}

function hydrationDelegationMessageRow(message: HubDataset["delegationMessages"][number]): Record<string, unknown> {
  return {
    ...hydrationScopeRow(message),
    id: message.id,
    delegation_id: message.delegationId ?? null,
    task_id: message.taskId,
    run_id: message.runId,
    kind: message.kind,
    status: message.status,
    author_actor_id: message.authorActorId ?? null,
    author_surface: message.authorSurface ?? null,
    author_user_id: message.authorUserId ?? null,
    body: message.body,
    options: message.options,
    proposed_default: message.proposedDefault ?? null,
    expires_at: message.expiresAt ?? null,
    answer: message.answer ?? null,
    resolution: message.resolution ?? null,
    resolved_by_actor_id: message.resolvedByActorId ?? null,
    resolved_by_user_id: message.resolvedByUserId ?? null,
    resolved_surface: message.resolvedSurface ?? null,
    resolved_at: message.resolvedAt ?? null,
    request_receipt_id: message.requestReceiptId ?? null,
    resolution_receipt_id: message.resolutionReceiptId ?? null,
    safe_body: message.safeBody,
    created_at: message.createdAt,
    updated_at: message.updatedAt,
    metadata: message.metadata ?? {}
  };
}

function hydrationRunEventRow(event: HubDataset["runEvents"][number]): Record<string, unknown> {
  return {
    ...hydrationScopeRow(event),
    id: event.id,
    run_id: event.runId,
    sequence: event.sequence,
    session_id: event.sessionId ?? null,
    actor_id: event.actorId ?? null,
    surface: event.surface ?? null,
    event_type: event.eventType,
    status: event.status ?? null,
    title: event.title ?? null,
    safe_payload: event.safePayload,
    payload_ref: event.payloadRef ?? null,
    risk: event.risk ?? null,
    sensitivity: event.sensitivity,
    tool_name: event.toolName ?? null,
    receipt_id: event.receiptId ?? null,
    approval_id: event.approvalId ?? null,
    policy_decision_event_id: event.policyDecisionEventId ?? null,
    hook_event_id: event.hookEventId ?? null,
    war_room_event_id: event.warRoomEventId ?? null,
    context_snapshot_id: event.contextSnapshotId ?? null,
    contract_hash: event.contractHash ?? null,
    state_hash: event.stateHash ?? null,
    idempotency_key: event.idempotencyKey ?? null,
    occurred_at: event.occurredAt,
    metadata: event.metadata ?? {}
  };
}

describe("SupabaseHubStore dialogue replay hydration", () => {
  it.each(["question", "guidance"] as const)(
    "key-loads the creation run event for a cross-process %s replay without executionEvents hydration",
    async (kind) => {
      const source = new InMemoryHubStore(createDemoDataset());
      const delegated = source.delegateTask({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_claude_code",
        surface: "claude-code",
        instructions: "Exercise dialogue replay hydration.",
        assignedActorId: "agent_codex",
        assignedSurface: "codex",
        laneClaims: ["packages/core/**"],
        now: "2026-08-05T12:00:00.000Z"
      });
      const idempotencyKey = `cross-process-${kind}`;
      const input = kind === "question"
        ? {
            workspaceId: "ws_demo",
            projectId: "proj_serai",
            actorId: "agent_codex",
            surface: "codex" as const,
            taskId: delegated.task.id,
            body: "Which invariant should the replay preserve?",
            options: ["existing", "new"],
            proposedDefault: "existing",
            ttlMinutes: 10,
            idempotencyKey,
            now: "2026-08-05T12:01:00.000Z"
          }
        : {
            workspaceId: "ws_demo",
            projectId: "proj_serai",
            actorId: "agent_claude_code",
            surface: "claude-code" as const,
            taskId: delegated.task.id,
            body: "Preserve the existing replay evidence.",
            idempotencyKey,
            now: "2026-08-05T12:01:00.000Z"
          };
      const created = kind === "question"
        ? source.askDelegationQuestion(input)
        : source.issueDelegationGuidance(input);
      const seed = createDemoDataset();
      seed.runs = [];
      seed.runEvents = [];
      seed.workflowTasks = [];
      seed.delegationRecords = [];
      seed.delegationMessages = [];
      seed.receipts = [created.receipt];
      const { client, calls } = makeRefreshRecorder({
        tableRows: {
          runs: [hydrationRunRow(delegated.run)],
          workflow_tasks: [hydrationWorkflowTaskRow(delegated.task)],
          delegation_records: [hydrationDelegationRecordRow(delegated.delegation)],
          delegation_messages: [hydrationDelegationMessageRow(created.message)],
          run_events: [hydrationRunEventRow(created.runEvent)]
        }
      });
      const store = new SupabaseHubStore(seed, {
        url: "http://127.0.0.1:1",
        serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
        client
      });

      await store.refresh(
        { workspaceId: "ws_demo", projectId: "proj_serai" },
        { sections: ["executionControl"] }
      );

      expect(calls.get("run_events")?.inFilters).toContainEqual({
        column: "idempotency_key",
        values: [created.runEvent.idempotencyKey]
      });
      expect(store.snapshot().runEvents).toContainEqual(expect.objectContaining({ id: created.runEvent.id }));
      const replay = kind === "question"
        ? store.askDelegationQuestion(input)
        : store.issueDelegationGuidance(input);
      expect(replay).toMatchObject({
        existing: true,
        message: { id: created.message.id },
        receipt: { id: created.receipt.id },
        runEvent: { id: created.runEvent.id }
      });
    }
  );
});

function makeScopeResolverRecorder() {
  const counts = new Map<string, number>();
  const bump = (table: string) => counts.set(table, (counts.get(table) ?? 0) + 1);

  function makeBuilder(table: string) {
    bump(table);
    const result = () => {
      if (table === "workspaces") return { data: { id: "ws_live", owner_id: "owner_live", slug: "northwind" }, error: null };
      if (table === "projects") return { data: { id: "proj_live", owner_id: "owner_live", slug: "serai" }, error: null };
      return { data: null, error: null };
    };
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: () => builder,
      order: () => builder,
      limit: () => builder,
      maybeSingle: () => builder,
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve(result()).then(onFulfilled, onRejected)
    };
    return builder;
  }

  const client = { from: (table: string) => makeBuilder(table) } as unknown as SupabaseClient;
  return { client, counts };
}

function makeProjectCandidateConcurrencyRecorder() {
  let activeProjectLookups = 0;
  let maxActiveProjectLookups = 0;

  function makeBuilder(table: string) {
    const filters = new Map<string, unknown>();
    const result = async () => {
      if (table === "projects") {
        activeProjectLookups++;
        maxActiveProjectLookups = Math.max(maxActiveProjectLookups, activeProjectLookups);
        await new Promise((resolve) => setTimeout(resolve, 5));
        activeProjectLookups--;
        const slug = filters.get("slug");
        return {
          data: slug === "serai"
            ? { id: "proj_primary", owner_id: "owner_primary", slug }
            : { id: "proj_fallback", owner_id: "owner_fallback", slug },
          error: null
        };
      }
      return { data: { id: "ws_live", owner_id: "owner_workspace", slug: "northwind" }, error: null };
    };
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (column: string, value: unknown) => {
        filters.set(column, value);
        return builder;
      },
      order: () => builder,
      limit: () => builder,
      maybeSingle: () => builder,
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        result().then(onFulfilled, onRejected)
    };
    return builder;
  }

  const client = { from: (table: string) => makeBuilder(table) } as unknown as SupabaseClient;
  return { client, maxActiveProjectLookups: () => maxActiveProjectLookups };
}

function makeMaybeSingleRetryRecorder(options: { failOnceTables?: string[]; failAlwaysTables?: string[] } = {}) {
  const attempts = new Map<string, number>();
  const failOnce = new Set(options.failOnceTables ?? []);
  const failAlways = new Set(options.failAlwaysTables ?? []);
  const transient = { message: "TimeoutError: The operation was aborted due to timeout" };
  const permanent = { message: "permission denied for table workspaces" };

  function makeBuilder(table: string) {
    const result = () => {
      const attempt = (attempts.get(table) ?? 0) + 1;
      attempts.set(table, attempt);
      if (failAlways.has(table)) return { data: null, error: permanent };
      if (failOnce.has(table) && attempt === 1) return { data: null, error: transient };
      if (table === "workspaces") return { data: { id: "ws_live", owner_id: "owner_live", slug: "northwind" }, error: null };
      if (table === "projects") return { data: { id: "proj_live", owner_id: "owner_live", slug: "serai" }, error: null };
      if (table === "agent_identities") return { data: { id: "agent_live" }, error: null };
      return { data: null, error: null };
    };
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: () => builder,
      order: () => builder,
      limit: () => builder,
      maybeSingle: () => builder,
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve(result()).then(onFulfilled, onRejected)
    };
    return builder;
  }

  const client = { from: (table: string) => makeBuilder(table) } as unknown as SupabaseClient;
  return { client, attempts };
}

describe("SupabaseHubStore.refresh() bounds high-cardinality reads (finding #1)", () => {
  it("keeps doctor on its explicit deep hydration diet with skill audience evidence", () => {
    expect(hydrationSectionsForCliCommand("doctor")).toEqual(["kernel", "host", "skills", "resourceAudience"]);
    expect(hydrationSectionsForCliCommand("status")).toContain("documents");
    expect(hydrationSectionsForCliCommand("diagnostics")).toContain("receipts");
  });

  function refreshWithRecorder(options: Parameters<typeof makeRefreshRecorder>[0] = {}) {
    const { client, calls } = makeRefreshRecorder(options);
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });
    return { store, calls };
  }

  it("keeps no-policy refresh selection byte-identical", async () => {
    const left = refreshWithRecorder();
    const right = refreshWithRecorder();
    await left.store.refresh({ workspaceId: "ws_demo" }, { sections: ["documents", "skills"] });
    await right.store.refresh({ workspaceId: "ws_demo" }, { sections: ["documents", "skills"] });
    expect([...left.calls.keys()].sort()).toEqual([...right.calls.keys()].sort());
  });

  it("gates fresh facets and accepts precise public invalidation", async () => {
    const { store, calls } = refreshWithRecorder();
    const decisions: Array<{ hydrated: string[]; skippedFresh: string[] }> = [];
    store.setFreshnessPolicy({ ttlMs: 15_000, onDecision: (decision) => decisions.push(decision) });
    const options = { sections: ["documents", "skills", "approvals"] as Array<"documents" | "skills" | "approvals"> };
    await store.refresh({ workspaceId: "ws_demo" }, options);

    calls.clear();
    await store.refresh({ workspaceId: "ws_demo" }, options);
    expect(decisions.at(-1)?.skippedFresh).toEqual(expect.arrayContaining(["documents", "skills"]));
    expect(calls.get("workspaces"), "kernel remains always fresh").toBeDefined();
    expect(calls.get("approval_requests"), "approvals remain always fresh").toBeDefined();
    expect(calls.get("documents"), "fresh documents are gated").toBeUndefined();
    expect(calls.get("skill_candidates"), "fresh skills are gated").toBeUndefined();

    store.invalidateFreshness({ tables: ["documents"] });
    calls.clear();
    await store.refresh({ workspaceId: "ws_demo" }, options);
    expect(calls.get("documents"), "invalidated documents rehydrate").toBeDefined();
    expect(calls.get("skill_candidates"), "unrelated skills remain fresh").toBeUndefined();

    store.invalidateFreshness("all");
    calls.clear();
    await store.refresh({ workspaceId: "ws_demo" }, options);
    expect(calls.get("documents")).toBeDefined();
    expect(calls.get("skill_candidates")).toBeDefined();
  });

  it("fresh getContextAsync bypasses TTL while retaining its own retrieval and skill-usage invalidations", async () => {
    const seed = createDemoDataset();
    const workspace = seed.workspaces.find((item) => item.id === "ws_demo")!;
    const project = seed.projects.find((item) => item.id === "proj_serai")!;
    const actor = seed.actors.find((item) => item.id === "agent_codex")!;
    const skill = seed.skills[0]!;
    const { client, calls } = makeRefreshRecorder({
      tableRows: {
        workspaces: [{ id: workspace.id, owner_id: workspace.ownerId, slug: workspace.slug, name: workspace.name, settings: {}, created_at: workspace.createdAt }],
        projects: [{ id: project.id, workspace_id: project.workspaceId, owner_id: project.ownerId, slug: project.slug, name: project.name, created_at: project.createdAt }],
        agent_identities: [{
          id: actor.id,
          workspace_id: actor.workspaceId,
          project_id: actor.projectId,
          owner_id: actor.ownerId,
          surface: actor.surface,
          label: actor.label,
          runtime_family: actor.runtimeFamily,
          connection_mode: actor.connectionMode,
          capabilities: actor.capabilities,
          display_name: actor.displayName,
          metadata: actor.metadata ?? {}
        }],
        skill_candidates: [{
          id: skill.id,
          workspace_id: skill.workspaceId,
          project_id: skill.projectId ?? null,
          scope: skill.projectId ? "project" : "global",
          name: skill.name,
          description: skill.description,
          trigger_reason: skill.triggerReason,
          canonical_key: skill.canonicalKey,
          status: skill.status,
          origin: skill.origin,
          metadata: skill.metadata ?? {},
          draft_manifest: skill.draftManifest ?? {},
          created_at: skill.createdAt,
          updated_at: skill.updatedAt
        }]
      }
    });
    const store = new SupabaseHubStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });
    const decisions: Array<{ hydrated: string[]; skippedFresh: string[] }> = [];
    store.setFreshnessPolicy({ ttlMs: 15_000, onDecision: (decision) => decisions.push(decision) });
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      task: "facet freshness context integration"
    };

    await store.getContextAsync(input);
    calls.clear();
    decisions.length = 0;
    await store.getContextAsync(input);

    expect(decisions).toHaveLength(1);
    // getContextAsync is a STORE-level context read: it stays on the FULL context diet even
    // though the `hub context` CLI verb now defaults to a compact one. Every surface (MCP
    // included) reaches frames through here, so the governance facets must hydrate.
    expect(decisions[0]?.hydrated).toEqual(expect.arrayContaining([
      "kernel",
      "approvals",
      "receipts",
      "policy",
      "resourceAudience",
      "retrieval",
      "skillUsage"
    ]));
    // PR #987 promises a fresh declared frame, even inside the generic refresh TTL.
    expect(decisions[0]?.skippedFresh).toEqual([]);
    expect(calls.get("documents")).toBeDefined();
    expect(calls.get("skill_candidates")).toBeDefined();
    expect(calls.get("memories")).toBeDefined();
    expect(calls.get("retrieval_receipts"), "context artifacts invalidate retrieval only").toBeDefined();
    expect(calls.get("skill_usage_records"), "context artifacts invalidate skill usage only").toBeDefined();
  });

  it("can refresh only the requested section plus kernel prerequisites", async () => {
    const { store, calls } = refreshWithRecorder();
    await store.refresh({ workspaceId: "ws_demo" }, { sections: ["execution"] });

    expect(calls.get("workspaces"), "kernel scope rows must still be read").toBeDefined();
    expect(calls.get("agent_identities"), "kernel actor rows must still be read").toBeDefined();
    expect(calls.get("runs"), "requested execution rows must be read").toBeDefined();
    expect(calls.get("workflow_tasks"), "requested execution rows must be read").toBeDefined();
    expect(calls.get("run_events"), "full execution rows must include timeline events").toBeDefined();
    expect(calls.get("documents"), "knowledge rows should be skipped").toBeUndefined();
    expect(calls.get("approval_requests"), "governance rows should be skipped").toBeUndefined();
  });

  it("can refresh delegation control state without loading run event history", async () => {
    const { store, calls } = refreshWithRecorder();
    await store.refresh({ workspaceId: "ws_demo" }, { sections: ["executionControl"] });

    expect(calls.get("workspaces"), "kernel scope rows must still be read").toBeDefined();
    expect(calls.get("runs"), "delegate launch needs parent runs").toBeDefined();
    expect(calls.get("workflow_tasks"), "delegate launch needs task idempotency state").toBeDefined();
    expect(calls.get("delegation_records"), "delegate launch needs delegation idempotency state").toBeDefined();
    expect(calls.get("run_events"), "delegate launch must not hydrate production event history").toBeUndefined();
    expect(calls.get("war_room_events"), "delegate launch must not hydrate war-room event history").toBeUndefined();
  });

  it("leaves v2 history hydration inert when the schema flag is unset", async () => {
    const previous = process.env.SERAI_SCHEMA_V2_WRITES;
    try {
      delete process.env.SERAI_SCHEMA_V2_WRITES;
      const outcomeEvent: SkillOutcomeEvent = {
        id: "skill_outcome_event_hydration_gated",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        skillId: "skill_serai_skill_forge",
        outcome: "helped",
        recordedAt: "2026-07-02T10:00:00.000Z",
        sessionId: "session_hydration_gated",
        runId: "run_hydration_gated",
        receiptId: "receipt_hydration_gated",
        inferred: false,
        note: "existing local history survives gated hydration",
        createdAt: "2026-07-02T10:00:00.000Z"
      };
      const healthSnapshot: HealthScoreSnapshot = {
        id: "health_snapshot_hydration_gated",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        axes: {
          skills: { score: 1, status: "scored" }
        },
        missingSignals: [],
        computedAt: "2026-07-02T11:00:00.000Z",
        scoreVersion: "hub-health-v1",
        createdAt: "2026-07-02T11:00:00.000Z"
      };
      const seed = createDemoDataset();
      seed.skillOutcomeEvents = [outcomeEvent];
      seed.healthScoreSnapshots = [healthSnapshot];
      const { client, calls } = makeRefreshRecorder();
      const store = new SupabaseHubStore(seed, {
        url: "http://127.0.0.1:1",
        serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
        client
      });

      await store.refresh({ workspaceId: "ws_demo" }, { sections: ["skillUsage", "executionControl"] });

      expect(calls.get("skill_outcome_events")).toBeUndefined();
      expect(calls.get("health_score_snapshots")).toBeUndefined();
      expect(store.snapshot().skillOutcomeEvents).toEqual([outcomeEvent]);
      expect(store.snapshot().healthScoreSnapshots).toEqual([healthSnapshot]);
    } finally {
      restoreEnv("SERAI_SCHEMA_V2_WRITES", previous);
    }
  });

  // B17 regression: `hub souls` resolves the profile but reports events:0 even when soul_events
  // rows exist, because the souls READ never surfaced them. The fix is that the Supabase souls
  // read fetches AND applies soul_events under the `workspace` section that the souls hydration
  // diet (sections "kernel","workspace") requests — so the dataset projection the souls read
  // counts against is populated with the live events.
  describe("souls read surfaces the live soul_events count (B17)", () => {
    // Recorder that returns the demo soul_echo profile's two soul_events when soul_events is
    // queried, so we can assert refresh applies them into dataset.soulEvents (not just queries
    // the table). Everything else resolves like makeRefreshRecorder.
    function soulEventsRecorder() {
      const calls = new Map<string, RecordedTableQuery>();
      const recordFor = (table: string): RecordedTableQuery => {
        let entry = calls.get(table);
        if (!entry) {
          entry = { selects: [], orders: [], limits: [], ranges: [], eqFilters: [], gteFilters: [], lteFilters: [], inFilters: [], orFilters: [] };
          calls.set(table, entry);
        }
        return entry;
      };
      // A DISTINCT live soul profile (not in createDemoDataset()), so the only way its events
      // appear in the dataset is via the souls read fetching+applying soul_events — disabling
      // the apply genuinely empties this profile's events (fails-before), it does not fall back
      // to demo fixtures. apply.workspace replaces soul_profiles/soul_events wholesale.
      const profileId = "b17110000-0000-4000-8000-0000000000aa";
      const soulProfileRows = [
        {
          id: profileId,
          workspace_id: "ws_demo",
          scope: "global",
          owner_id: "user_avenox",
          name: "B17 Live Soul",
          summary: "Live-store-only soul profile for the B17 events-count regression.",
          body: "Only reachable through the souls read.",
          status: "active",
          visibility: "workspace",
          injection_mode: "always",
          applies_to_surfaces: ["cli", "codex", "claude-code"],
          tone_tags: [],
          boundaries: [],
          anchors: [],
          evolve_from_memory: true,
          source_receipt_ids: [],
          metadata: {},
          created_at: "2026-06-19T09:00:00.000Z",
          updated_at: "2026-06-19T09:00:00.000Z"
        }
      ];
      const soulEventRows = [
        {
          id: "b17e0000-0000-4000-8000-000000000001",
          workspace_id: "ws_demo",
          scope: "global",
          owner_id: "user_avenox",
          profile_id: profileId,
          actor_id: "agent_codex",
          event_type: "human-note",
          summary: "First live soul event",
          body: null,
          source_receipt_ids: [],
          created_at: "2026-06-19T10:00:00.000Z"
        },
        {
          id: "b17e0000-0000-4000-8000-000000000002",
          workspace_id: "ws_demo",
          scope: "global",
          owner_id: "user_avenox",
          profile_id: profileId,
          actor_id: "agent_codex",
          event_type: "compaction",
          summary: "Second live soul event",
          body: null,
          source_receipt_ids: [],
          created_at: "2026-06-19T11:00:00.000Z"
        }
      ];

      function makeBuilder(table: string) {
        const record = recordFor(table);
        let single = false;
        const result = () => ({
          data: single
            ? { id: "ws_demo", owner_id: "owner_demo", slug: "northwind" }
            : table === "soul_events"
              // The fixture response must obey the requested created_at DESC, id DESC order.
              ? [...soulEventRows].sort((left, right) =>
                right.created_at.localeCompare(left.created_at) || right.id.localeCompare(left.id))
              : table === "soul_profiles"
                ? soulProfileRows
                : [],
          error: null
        });
        const builder: Record<string, unknown> = {
          select: () => builder,
          eq: () => builder,
          is: () => builder,
          or: () => builder,
          gt: () => builder,
          order: (column: string, opts?: { ascending?: boolean }) => {
            record.orders.push({ column, ascending: opts?.ascending ?? true });
            return builder;
          },
          limit: () => builder,
          range: () => builder,
          maybeSingle: () => {
            single = true;
            return builder;
          },
          then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
            Promise.resolve(result()).then(onFulfilled, onRejected)
        };
        return builder;
      }

      const store = new SupabaseHubStore(createDemoDataset(), {
        url: "http://127.0.0.1:1",
        serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
        client: { from: (table: string) => makeBuilder(table) } as unknown as SupabaseClient
      });
      return { store, calls, profileId };
    }

    it("queries soul_events under the souls hydration diet (kernel + workspace) and applies them", async () => {
      const { store, calls, profileId } = soulEventsRecorder();
      // The exact diet hydrationSectionsForCliCommand("souls") resolves to.
      await store.refresh({ workspaceId: "ws_demo" }, { sections: ["kernel", "workspace"] });

      // Read side: the souls read fetches soul_events (newest-first, bounded).
      const soulEventsCall = calls.get("soul_events");
      expect(soulEventsCall, "souls read must query soul_events").toBeDefined();
      expect(soulEventsCall?.orders).toContainEqual({ column: "created_at", ascending: false });

      // Apply side: the rows land in the dataset the souls read counts against — count is correct.
      const events = store.snapshot().soulEvents.filter((event) => event.profileId === profileId);
      expect(events).toHaveLength(2);
    });

    it("resolveSoulContext / souls view reports the correct non-zero event count after the souls refresh", async () => {
      const { store, profileId } = soulEventsRecorder();
      await store.refresh({ workspaceId: "ws_demo" }, { sections: ["kernel", "workspace"] });

      const soul = resolveSoulContext(store.snapshot(), {
        workspaceId: "ws_demo",
        surface: "cli"
      });
      expect(soul.profile?.id).toBe(profileId);
      // The CLI `souls` view derives events from this same dataset projection — it must be > 0.
      const events = store.snapshot().soulEvents.filter((event) => event.profileId === soul.profile?.id);
      expect(events.length).toBeGreaterThan(0);
      expect(events).toHaveLength(2);
    });

    it("does NOT surface soul_events when the diet omits workspace (proves the read is gated, not unconditional)", async () => {
      const { store, calls } = soulEventsRecorder();
      // A receipts-only diet must not read or apply soul_events.
      await store.refresh({ workspaceId: "ws_demo" }, { sections: ["kernel", "receipts"] });

      expect(calls.get("soul_events"), "soul_events must not be read outside the workspace section").toBeUndefined();
    });
  });

  // Every generic high-churn append-only audit/event table must be windowed: a deterministic
  // newest-first order plus bounded 1,000-row keyset pages, so a configured window larger than the
  // PostgREST server page cap is actually hydrated. The order column is whichever timestamp the table's
  // migration actually defines: tool_call_receipts has started_at/completed_at and NO created_at
  // (20260516000100), every other table here carries created_at. The recorder client records the
  // ordered column without checking it against a real schema — which is exactly how ordering
  // receipts by a non-existent created_at shipped undetected — so this per-table expectation is
  // the schema-awareness the fake client lacks. delegation_records is intentionally absent: its
  // relational row diet pages actionable/open-run records plus the terminal retention window and
  // is covered by delegation-row-diet.test.ts.
  const windowedTables: Array<{ table: string; orderColumn: string }> = [
    { table: "tool_call_receipts", orderColumn: "started_at" },
    { table: "hook_events", orderColumn: "created_at" },
    { table: "policy_decision_events", orderColumn: "created_at" },
    { table: "retrieval_receipts", orderColumn: "created_at" },
    { table: "skill_usage_records", orderColumn: "created_at" },
    { table: "soul_events", orderColumn: "created_at" },
    { table: "seat_profile_events", orderColumn: "created_at" },
    { table: "compaction_artifacts", orderColumn: "created_at" }
  ];

  it.each(windowedTables)("windows $table newest-first ($orderColumn desc) with a bounded limit", async ({ table, orderColumn }) => {
    const { store, calls } = refreshWithRecorder();
    await store.refresh({ workspaceId: "ws_demo" });

    const record = calls.get(table);
    expect(record, `${table} was never queried`).toBeDefined();
    // Deterministic newest-first ordering on the column that exists in this table's migration.
    expect(record?.orders).toContainEqual({ column: orderColumn, ascending: false });
    expect(record?.orders).toContainEqual({ column: "id", ascending: false });
    // The page size is the DECLARED PostgREST ceiling, not a hard-coded literal: assert against the
    // knob so a retune moves this expectation with the code instead of rotting into a false red.
    expect(record?.limits).toEqual([refreshEventPageSize()]);
    expect(record?.ranges).toEqual([]);
  });

  it("hydrates past the PostgREST 1,000-row ceiling until the event window is filled", async () => {
    const hookRows = Array.from({ length: 1_500 }, (_unused, index) => ({
      id: `hook_event_page_${String(1_500 - index).padStart(4, "0")}`,
      workspace_id: "ws_demo",
      project_id: "proj_serai",
      scope: "project",
      actor_id: "agent_codex",
      surface: "codex",
      event_name: "PreToolUse",
      decision: "allow",
      reason: "event paging fixture",
      // Every row shares the timestamp: page two is reachable only if `id` participates in the
      // descending cursor, which pins the tie-break contract instead of merely testing timestamps.
      created_at: "2026-07-01T00:00:00.000Z",
      metadata: {}
    }));
    const { client, calls } = makeRefreshRecorder({ tableRows: { hook_events: hookRows } });
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, { sections: ["host"] });

    expect(store.snapshot().hookEvents).toHaveLength(1_500);
    expect(calls.get("hook_events")?.limits).toEqual([REFRESH_EVENT_PAGE_SIZE, REFRESH_EVENT_PAGE_SIZE]);
    expect(calls.get("hook_events")?.ranges).toEqual([]);
    expect(calls.get("hook_events")?.orFilters.filter((value) => value.startsWith("created_at.lt."))).toHaveLength(1);
    expect(calls.get("hook_events")?.lteFilters).toEqual([{ column: "created_at", value: "2026-07-01T00:00:00.000Z" }]);
    expect(getDatasetHydrationDiagnostics(store.snapshot())?.tables).toContainEqual(expect.objectContaining({
      table: "hook_events",
      status: "complete",
      returned: 1_500,
      window: REFRESH_EVENT_WINDOW
    }));
  });

  it("keyset-pages run events past 1,000 rows without losing equal-time sequences", async () => {
    const runEventRows = Array.from({ length: 1_500 }, (_unused, index) => ({
      id: `run_event_page_${String(1_500 - index).padStart(4, "0")}`,
      run_id: "run_delegation_demo",
      sequence: 1_500 - index,
      workspace_id: "ws_demo",
      project_id: "proj_serai",
      scope: "project",
      event_type: "ToolRequested",
      safe_payload: {},
      sensitivity: "internal",
      occurred_at: "2026-07-01T00:00:00.000Z",
      metadata: {}
    }));
    const { client, calls } = makeRefreshRecorder({ tableRows: { run_events: runEventRows } });
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, { sections: ["execution"] });

    expect(store.snapshot().runEvents).toHaveLength(1_500);
    expect(calls.get("run_events")?.orders).toEqual([
      { column: "occurred_at", ascending: false },
      { column: "sequence", ascending: false },
      { column: "id", ascending: false },
      { column: "occurred_at", ascending: false },
      { column: "sequence", ascending: false },
      { column: "id", ascending: false }
    ]);
    expect(calls.get("run_events")?.limits).toEqual([REFRESH_EVENT_PAGE_SIZE, REFRESH_EVENT_PAGE_SIZE]);
    expect(calls.get("run_events")?.orFilters.filter((value) => value.startsWith("occurred_at.lt."))).toHaveLength(1);
    expect(calls.get("run_events")?.lteFilters).toEqual([{ column: "occurred_at", value: "2026-07-01T00:00:00.000Z" }]);
    expect(getDatasetHydrationDiagnostics(store.snapshot())?.tables).toContainEqual(expect.objectContaining({
      table: "run_events",
      status: "complete",
      returned: 1_500,
      window: REFRESH_EVENT_WINDOW
    }));
  });

  // Paging honesty (T6). The page size is a DECLARATION of the PostgREST `db-max-rows` ceiling the
  // client cannot observe; a project hardened below the default silently degraded the paging loop to
  // one request and still reported the table "complete". These pin the knob and the accounting.
  function withEventPagingEnv<T>(overrides: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
    const saved = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(overrides)) {
      saved.set(key, process.env[key]);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const restore = () => {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    };
    return run().then(
      (value) => { restore(); return value; },
      (error) => { restore(); throw error; }
    );
  }

  function hookEventPagingRows(count: number, overrides: (index: number) => Record<string, unknown> = () => ({})) {
    return Array.from({ length: count }, (_unused, index) => ({
      id: `hook_event_knob_${String(count - index).padStart(5, "0")}`,
      workspace_id: "ws_demo",
      project_id: "proj_serai",
      scope: "project",
      actor_id: "agent_codex",
      surface: "codex",
      event_name: "PreToolUse",
      decision: "allow",
      reason: "event paging fixture",
      // One shared timestamp again: only the id tiebreak can advance the cursor.
      created_at: "2026-07-01T00:00:00.000Z",
      metadata: {},
      ...overrides(index)
    }));
  }

  it("pages at the declared server page size instead of a hard-coded 1,000", async () => {
    const { calls, store } = await withEventPagingEnv(
      { SERAI_REFRESH_EVENT_PAGE_SIZE: "500" },
      async () => {
        expect(refreshEventPageSize()).toBe(500);
        const { client, calls } = makeRefreshRecorder({ tableRows: { hook_events: hookEventPagingRows(1_500) } });
        const store = new SupabaseHubStore(createDemoDataset(), {
          url: "http://127.0.0.1:1",
          serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
          client
        });
        await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, { sections: ["host"] });
        return { calls, store };
      }
    );

    // 500-row pages, not one 1,000-row page: the loop honored the declared ceiling. The fourth
    // request is the empty page that PROVES exhaustion — 1,500 rows divide evenly into 500, so the
    // third page came back full and the loop cannot assume it was the last.
    expect(calls.get("hook_events")?.limits).toEqual([500, 500, 500, 500]);
    expect(calls.get("hook_events")?.orFilters.filter((value) => value.startsWith("created_at.lt."))).toHaveLength(3);
    expect(store.snapshot().hookEvents).toHaveLength(1_500);
    expect(getDatasetHydrationDiagnostics(store.snapshot())?.tables).toContainEqual(expect.objectContaining({
      table: "hook_events",
      status: "complete",
      returned: 1_500,
      window: REFRESH_EVENT_WINDOW
    }));
    // The knob is scoped to the env override; the default survives it.
    expect(refreshEventPageSize()).toBe(REFRESH_EVENT_PAGE_SIZE);
  });

  it("keeps the event window at its tuned default now that paging actually honors it", () => {
    // WINDOW DECISION (2026-08-07, T6): REFRESH_EVENT_WINDOW stays at 2,000. Before keyset paging
    // the effective hydration was ~1,000 (one server page), so honoring the configured window is
    // itself a 2x on the largest facets (tool_call_receipts, hook_events) — both on the latency-
    // critical PreToolUse path. The decision was to ship paging WITHOUT a default change and make
    // the ceiling tunable instead: SERAI_REFRESH_EVENT_WINDOW for the window, and the new
    // SERAI_REFRESH_EVENT_PAGE_SIZE for the per-request page. Retuning either default is a
    // deliberate hydration-cost change and needs a before/after measurement of the hook path, not
    // a drive-by edit — which is exactly why this literal is pinned here.
    expect(REFRESH_EVENT_WINDOW).toBe(2_000);
    expect(REFRESH_EVENT_PAGE_SIZE).toBe(1_000);
    // A page larger than the window would make the window meaningless; a page of 0 would spin.
    expect(REFRESH_EVENT_PAGE_SIZE).toBeGreaterThan(0);
    expect(REFRESH_EVENT_PAGE_SIZE).toBeLessThanOrEqual(REFRESH_EVENT_WINDOW);
  });

  it.each([
    { label: "blank", value: "" },
    { label: "non-numeric", value: "lots" },
    { label: "zero", value: "0" },
    { label: "negative", value: "-25" }
  ])("falls back to the default page size for a $label SERAI_REFRESH_EVENT_PAGE_SIZE", async ({ value }) => {
    await withEventPagingEnv({ SERAI_REFRESH_EVENT_PAGE_SIZE: value }, async () => {
      expect(refreshEventPageSize()).toBe(REFRESH_EVENT_PAGE_SIZE);
    });
  });

  it("reports a window-truncated read as windowed rather than complete", async () => {
    const { store } = await withEventPagingEnv(
      { SERAI_REFRESH_EVENT_PAGE_SIZE: "500", SERAI_REFRESH_EVENT_WINDOW: "1000" },
      async () => {
        const { client } = makeRefreshRecorder({ tableRows: { hook_events: hookEventPagingRows(1_500) } });
        const store = new SupabaseHubStore(createDemoDataset(), {
          url: "http://127.0.0.1:1",
          serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
          client
        });
        await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, { sections: ["host"] });
        return { store };
      }
    );

    // 1,500 rows behind a 1,000-row window: the snapshot holds a WINDOW, and the diagnostic must
    // say so. Reporting "complete" here is the over-report the paging loop exists to remove.
    expect(store.snapshot().hookEvents).toHaveLength(1_000);
    expect(getDatasetHydrationDiagnostics(store.snapshot())?.tables).toContainEqual(expect.objectContaining({
      table: "hook_events",
      status: "windowed",
      returned: 1_000,
      window: 1_000
    }));
  });

  it("throws on a page that cannot produce a cursor instead of reporting the short read complete", async () => {
    await expect(withEventPagingEnv(
      { SERAI_REFRESH_EVENT_PAGE_SIZE: "500" },
      async () => {
        // The boundary row of page one carries no id, so the (created_at,id) cursor cannot be built.
        // Breaking silently there hydrated 500 of 1,500 rows and called the table "complete"; a
        // projection that drops a cursor column is a schema bug and must surface as one.
        const rows = hookEventPagingRows(1_500).map((row, index) => (index === 499 ? { ...row, id: null } : row));
        const { client } = makeRefreshRecorder({ tableRows: { hook_events: rows } });
        const store = new SupabaseHubStore(createDemoDataset(), {
          url: "http://127.0.0.1:1",
          serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
          client
        });
        await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, { sections: ["host"] });
      }
    )).rejects.toThrow(/hook_events keyset page is missing its \(created_at,id\) cursor/);
  });

  it("throws on a run-event page that cannot produce its (occurred_at,sequence,id) cursor", async () => {
    await expect(withEventPagingEnv(
      { SERAI_REFRESH_EVENT_PAGE_SIZE: "500" },
      async () => {
        const runEventRows = Array.from({ length: 1_500 }, (_unused, index) => ({
          id: index === 499 ? null : `run_event_cursor_${String(1_500 - index).padStart(5, "0")}`,
          run_id: "run_delegation_demo",
          sequence: 1_500 - index,
          workspace_id: "ws_demo",
          project_id: "proj_serai",
          scope: "project",
          event_type: "ToolRequested",
          safe_payload: {},
          sensitivity: "internal",
          occurred_at: "2026-07-01T00:00:00.000Z",
          metadata: {}
        }));
        const { client } = makeRefreshRecorder({ tableRows: { run_events: runEventRows } });
        const store = new SupabaseHubStore(createDemoDataset(), {
          url: "http://127.0.0.1:1",
          serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
          client
        });
        await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, { sections: ["execution"] });
      }
    )).rejects.toThrow(/run_events keyset page is missing its \(occurred_at,sequence,id\) cursor/);
  });

  it("uses one bounded Forge window for evaluation and one complete read for aggregation", async () => {
    const recent = refreshWithRecorder();
    await recent.store.refresh(
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      { sections: ["skillForgeObservationWindow"] }
    );
    const recentCall = recent.calls.get(SKILL_FORGE_OBSERVATION_WINDOW_PROJECTION_VIEW);
    expect(recentCall?.orders).toEqual([
      { column: "created_at", ascending: false },
      { column: "id", ascending: false }
    ]);
    expect(recentCall?.limits).toEqual([250]);
    expect(recentCall?.ranges).toEqual([]);
    expect(recentCall?.selects).toEqual(["*"]);

    const historical = refreshWithRecorder();
    await historical.store.refresh(
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      { sections: ["skillForgeObservations"] }
    );
    const historicalCall = historical.calls.get(SKILL_FORGE_OBSERVATION_PROJECTION_VIEW);
    expect(historicalCall?.orders).toEqual([
      { column: "created_at", ascending: true },
      { column: "id", ascending: true }
    ]);
    expect(historicalCall?.limits).toEqual([1000]);
    expect(historicalCall?.ranges).toHaveLength(0);
    expect(historicalCall?.selects).toEqual(["*"]);

    // An unsectioned refresh issues exactly ONE observation read — that is the invariant this
    // block has always protected, since both facets project into the same in-memory array and
    // two reads would mean the second silently overwrote the first.
    //
    // WHICH read it picks changed deliberately in cfae0f4d. It used to pick history, so this
    // block asserted equality with historicalCall. That made the `SELECT *` full-corpus walk the
    // DEFAULT for every caller that named no sections, measured at 13,871 calls / 207ms mean and
    // 48.7% of all database execution time — paid overwhelmingly by callers that never read
    // dataset.skillForgeObservations at all. Full history is now opt-in, so the unsectioned
    // refresh takes the bounded window and the assertion moves to recentCall.
    //
    // The complete corpus remains reachable, and the two commands that need it are pinned
    // separately by the "fails closed when <command> cannot hydrate complete Forge history"
    // cases below, which still exercise the `*` branch through cliDispatchHydrationOptions.
    const full = refreshWithRecorder();
    await full.store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });
    const fullCall = full.calls.get(SKILL_FORGE_OBSERVATION_WINDOW_PROJECTION_VIEW);
    expect(fullCall?.orders).toEqual(recentCall?.orders);
    expect(fullCall?.ranges).toEqual([]);
    expect(fullCall?.limits).toEqual([250]);
    expect(fullCall?.selects, "unsectioned refresh must take the bounded window, not the corpus").toEqual(["*"]);
    expect(fullCall?.selects, "and must not issue both reads").toHaveLength(1);
  });

  it("hydrates retrieval receipts with only mapper-consumed columns and preserves projected output", async () => {
    const fullRow = {
      id: "retrieval_payload_diet",
      workspace_id: "ws_demo",
      project_id: "proj_serai",
      scope: "project",
      actor_id: "agent_codex",
      surface: "codex",
      task: "inspect hydration",
      task_hint: "refresh",
      event_name: "SessionStart",
      query: "payload diet",
      budget: { maxItems: 8 },
      item_ids: ["memory_1"],
      citation_ids: ["citation_1"],
      truncated: false,
      cache_status: "miss",
      source_counts: { memory: 1 },
      created_at: "2026-09-24T00:00:00.000Z",
      metadata: { mode: "semantic", documentIds: ["document_1"] },
      discarded_blob: "must not cross the hydration boundary"
    };
    const selectedColumns = RETRIEVAL_RECEIPT_HYDRATION_COLUMNS.split(",");
    const narrowedRow = Object.fromEntries(selectedColumns.map((column) => [column, fullRow[column as keyof typeof fullRow]]));
    expect(mapRetrievalReceiptRow(narrowedRow)).toEqual(mapRetrievalReceiptRow(fullRow));

    const { store, calls } = refreshWithRecorder({ tableRows: { retrieval_receipts: [fullRow] } });
    await store.refresh(
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      { sections: ["retrieval"] }
    );

    expect(calls.get("retrieval_receipts")?.executedSelects).toEqual([RETRIEVAL_RECEIPT_HYDRATION_COLUMNS]);
    expect(store.snapshot().retrievalReceipts).toContainEqual(mapRetrievalReceiptRow(fullRow));
  });

  // B-REFRESH-payload-diet F5 guard. The parity test above only proves equality for the columns its
  // own fixture carries, so it cannot see a column the mapper starts reading later. This one traces
  // the keys the mapper actually reads off a row holding EVERY column of the table's migration, and
  // pins the select list to real columns: a mapper read outside the list, or a listed column that
  // the schema does not have (PostgREST would 400 the whole retrieval read), goes red here.
  it("selects every retrieval_receipts column the row mapper reads, and only real schema columns", () => {
    const migration = readFileSync(
      new URL("../../../supabase/migrations/20260520000400_federated_retrieval.sql", import.meta.url),
      "utf8"
    );
    const createTable = /create table retrieval_receipts \(([\s\S]*?)\n\);/.exec(migration)?.[1];
    expect(createTable, "retrieval_receipts create table moved").toBeDefined();
    const schemaColumns = createTable!.split("\n")
      .map((line) => /^\s{2}([a-z_]+)\s/.exec(line)?.[1])
      .filter((column): column is string => column !== undefined && column !== "constraint");
    const selected = RETRIEVAL_RECEIPT_HYDRATION_COLUMNS.split(",");

    expect(new Set(selected).size).toBe(selected.length);
    expect(selected.filter((column) => !schemaColumns.includes(column))).toEqual([]);
    // The only column the narrowed read leaves behind: write-back re-derives owner_id from scope.
    expect(schemaColumns.filter((column) => !selected.includes(column))).toEqual(["owner_id"]);

    const fullRow = Object.fromEntries(schemaColumns.map((column) => [column, `${column}-value`]));
    const read = new Set<string>();
    const traced = new Proxy(fullRow, {
      get(target, key, receiver) {
        if (typeof key === "string") read.add(key);
        return Reflect.get(target, key, receiver);
      }
    });
    mapRetrievalReceiptRow(traced);

    expect(read.size).toBeGreaterThan(0);
    expect([...read].filter((column) => !selected.includes(column))).toEqual([]);
  });

  // Both variants must end with a genuine bounded read, but they get there differently since
  // cfae0f4d. With ["skillForgeObservations"] the middle refresh hydrates the corpus, and the
  // bounded stamp must be INVALIDATED because the two projections are incompatible. Unsectioned no
  // longer hydrates history at all — it now takes the bounded window itself — so that variant
  // covers the weaker property that a window read still reaches the table rather than being
  // silently served from a stale stamp. Kept rather than deleted: it is the regression guard for
  // an unsectioned refresh quietly reverting to the corpus.
  it("re-reads the bounded Forge projection after explicit history and after an unsectioned refresh", async () => {
    const assertBoundedReadAfterHistory = async (historySections?: ["skillForgeObservations"]) => {
      const { store, calls } = refreshWithRecorder();
      store.setFreshnessPolicy({ ttlMs: 60_000 });

      await store.refresh(
        { workspaceId: "ws_demo", projectId: "proj_serai" },
        { sections: ["skillForgeObservationWindow"] }
      );
      calls.clear();

      await store.refresh(
        { workspaceId: "ws_demo", projectId: "proj_serai" },
        historySections ? { sections: historySections } : {}
      );
      calls.clear();

      await store.refresh(
        { workspaceId: "ws_demo", projectId: "proj_serai" },
        { sections: ["skillForgeObservationWindow"] }
      );
      const bounded = calls.get(SKILL_FORGE_OBSERVATION_WINDOW_PROJECTION_VIEW);
      expect(bounded, "history must invalidate the incompatible bounded projection stamp").toBeDefined();
      expect(bounded?.orders).toEqual([
        { column: "created_at", ascending: false },
        { column: "id", ascending: false }
      ]);
      expect(bounded?.limits).toEqual([250]);
      expect(bounded?.ranges).toEqual([]);
    };

    await assertBoundedReadAfterHistory(["skillForgeObservations"]);
    await assertBoundedReadAfterHistory();
  });

  it.each(["skill-forge-aggregate", "gardener-run"])(
    "fails closed when %s cannot hydrate complete Forge history",
    async (command) => {
      const { client } = makeRefreshRecorder({ failTables: [SKILL_FORGE_OBSERVATION_PROJECTION_VIEW] });
      const store = new SupabaseHubStore(createDemoDataset(), {
        url: "http://127.0.0.1:1",
        serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
        client
      });

      await expect(
        store.refresh(
          { workspaceId: "ws_demo", projectId: "proj_serai" },
          cliDispatchHydrationOptions(command)
        )
      ).rejects.toMatchObject({
        code: "store_hydration_failed",
        facet: "skillForgeObservations",
        table: SKILL_FORGE_OBSERVATION_PROJECTION_VIEW
      });
    }
  );

  it("pages resource_version_heads deterministically rather than windowing lineage heads", async () => {
    const heads = Array.from({ length: 1003 }, (_, index) => ({
      id: `20000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      workspace_id: "ws_demo", project_id: index % 2 ? "proj_serai" : null,
      scope: index % 2 ? "project" : "global", resource_kind: "document",
      resource_id: `10000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      resource_name: `document-${index}`, version: 4, operation: "update", status: "active",
      content_hash: `hash-${index}`, snapshot: {}, source_receipt_ids: [],
      // The current head can be old. Creation time is neither a filter nor a continuation key.
      created_at: index === 0 ? "2001-01-01T00:00:00.000Z" : "2026-06-01T00:00:00.000Z"
    }));
    const { store, calls } = refreshWithRecorder({ tableRows: {
      workspaces: [{ id: "ws_demo", owner_id: "owner_demo", slug: "northwind", name: "Fixture",
        settings: {}, created_at: "2026-06-01T00:00:00.000Z" }],
      projects: [{ id: "proj_serai", workspace_id: "ws_demo", owner_id: "owner_demo", slug: "serai",
        name: "Serai", created_at: "2026-06-01T00:00:00.000Z", updated_at: "2026-06-01T00:00:00.000Z" }],
      resource_version_heads: [
        ...heads.slice().reverse(),
        { ...heads[0], id: "outside-project", resource_id: "outside-project", project_id: "other_project" },
        { ...heads[0], id: "outside-workspace", resource_id: "outside-workspace", workspace_id: "other_workspace" }
      ]
    } });
    await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" });

    const record = calls.get("resource_version_heads");
    expect(record).toBeDefined();
    expect(store.snapshot().resourceVersions.map((version) => version.id)).toEqual(heads.map((head) => head.id));
    expect(store.snapshot().resourceVersions[0]?.createdAt).toBe("2001-01-01T00:00:00.000Z");
    expect(record?.limits).toEqual([1000, 1000]);
    expect(record?.ranges).toEqual([]);
    expect(record?.orders).toEqual([
      { column: "resource_kind", ascending: true }, { column: "resource_id", ascending: true },
      { column: "resource_kind", ascending: true }, { column: "resource_id", ascending: true }
    ]);
    expect(record?.orFilters).toContain('resource_kind.gt."document",and(resource_kind.eq."document",resource_id.gt."10000000-0000-4000-8000-000000001000")');
    expect(record?.eqFilters).toEqual(Array(2).fill({ column: "workspace_id", value: "ws_demo" }));
    expect(record?.orFilters.filter((filter) => filter.startsWith("project_id.is.null")))
      .toEqual(Array(2).fill("project_id.is.null,project_id.eq.proj_serai"));
    expect(record?.lteFilters).toEqual([]);
  });

  it("pages checkpoints and checkpoint_items deterministically rather than windowing (T1-13)", async () => {
    const { store, calls } = refreshWithRecorder();
    await store.refresh({ workspaceId: "ws_demo" });

    // Rollback planning restores PARTIAL checkpoints if a window drops old checkpoints or
    // truncates a checkpoint's versionIds — both tables page through ALL rows like
    // resource_versions, with a deterministic order so paging can't skip or duplicate.
    for (const table of ["checkpoints", "checkpoint_items"] as const) {
      const record = calls.get(table);
      expect(record, `${table} must be read`).toBeDefined();
      expect(record?.ranges.length, `${table} must be paged via range()`).toBeGreaterThan(0);
      expect(record?.orders).toContainEqual({ column: "created_at", ascending: true });
    }
  });

  // The version ledger needs every lineage head plus complete checkpoint metadata. The heads
  // projection is paged without a time window; checkpoint-referenced historical versions load
  // on demand. Hot paths that never touch versioning select governance WITHOUT versionLedger.
  it("selecting governance without versionLedger skips the version ledger tables", async () => {
    const { store, calls } = refreshWithRecorder();
    await store.refresh({ workspaceId: "ws_demo" }, { sections: ["governance"] });

    expect(calls.get("approval_requests"), "governance rows must still be read").toBeDefined();
    expect(calls.get("tool_call_receipts"), "governance rows must still be read").toBeDefined();
    expect(calls.get("resource_version_heads"), "version heads must be skipped").toBeUndefined();
    expect(calls.get("resource_versions"), "version ledger must be skipped").toBeUndefined();
    expect(calls.get("checkpoints"), "version ledger must be skipped").toBeUndefined();
    expect(calls.get("checkpoint_items"), "version ledger must be skipped").toBeUndefined();
  });

  it("selecting versionLedger pages lineage heads without dragging in governance", async () => {
    const { store, calls } = refreshWithRecorder();
    await store.refresh({ workspaceId: "ws_demo" }, { sections: ["versionLedger"] });

    const record = calls.get("resource_version_heads");
    expect(record, "requested lineage heads must be read").toBeDefined();
    expect(record?.limits, "heads stay keyset-paged for completeness").toEqual([1000]);
    expect(record?.ranges).toEqual([]);
    expect(record?.orders).toEqual([
      { column: "resource_kind", ascending: true }, { column: "resource_id", ascending: true }
    ]);
    expect(calls.get("resource_versions"), "base-table fallback stays idle when the view exists").toBeUndefined();
    expect(calls.get("checkpoints")).toBeDefined();
    expect(calls.get("checkpoint_items")).toBeDefined();
    expect(calls.get("approval_requests"), "governance not selected").toBeUndefined();
  });

  it("falls back to full resource_versions paging when the heads view is missing", async () => {
    const { client, calls } = makeRefreshRecorder({
      tableErrors: {
        resource_version_heads: {
          code: "42P01",
          message: 'relation "public.resource_version_heads" does not exist'
        }
      }
    });
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    await store.refresh({ workspaceId: "ws_demo" }, { sections: ["versionLedger"] });

    expect(calls.get("resource_version_heads")?.limits).toEqual([1000]);
    expect(calls.get("resource_version_heads")?.ranges).toEqual([]);
    expect(calls.get("resource_version_heads")?.orders).toEqual([
      { column: "resource_kind", ascending: true }, { column: "resource_id", ascending: true }
    ]);
    expect(calls.get("resource_versions")?.limits).toEqual([1000]);
    expect(calls.get("resource_versions")?.ranges).toEqual([]);
    expect(calls.get("resource_versions")?.orders).toEqual([
      { column: "created_at", ascending: true }, { column: "id", ascending: true }
    ]);
    const tables = getDatasetHydrationDiagnostics(store.snapshot())?.tables ?? [];
    expect(tables).toContainEqual(expect.objectContaining({ table: "resource_version_heads", status: "absent" }));
    expect(tables).toContainEqual(expect.objectContaining({ table: "resource_versions", status: "empty" }));
  });

  it("hydrates forge observations only through their sub-facet and preserves stored embeddings for aggregation", async () => {
    const observationRow = {
      id: "observation_hydrated",
      source_observation_id: "source_observation_hydrated",
      workspace_id: "ws_demo",
      project_id: "proj_serai",
      owner_id: "owner_demo",
      scope: "project",
      actor_id: "actor_demo",
      session_id: "session_demo",
      session_ref: "session_demo",
      session_ref_kind: "uuid",
      surface: "codex",
      event_name: "Stop",
      workflow_fingerprint: "hydrated-workflow",
      correction_hash: null,
      summary: "repeatable hydrated workflow",
      signal_kinds: ["repeated-workflow"],
      source_receipt_ids: [],
      embedding: [1, 0],
      embedding_provenance: null,
      mint_input_hash: null,
      created_at: "2026-07-11T00:00:00.000Z",
      metadata: {}
    };
    const projectionCanonical = JSON.stringify(observationRow);
    const projectionRow = {
      id: observationRow.id,
      workspace_id: observationRow.workspace_id,
      project_id: observationRow.project_id,
      created_at: observationRow.created_at,
      projection_envelope: {
        projectionCodec: "postgres-jsonb-text.v1",
        projectionCanonical,
        projectionDigest: createHash("sha256").update(projectionCanonical).digest("hex"),
        projectionOrder: { scheme: "accepted-delivery-cardinality.v1", revision: "1" }
      }
    };
    const { client, calls } = makeRefreshRecorder({
      tableRows: { [SKILL_FORGE_OBSERVATION_PROJECTION_VIEW]: [projectionRow] }
    });
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    const dataset = await store.refresh(
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      { sections: ["skillForgeObservations"] }
    );
    const clusters = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      minObservationCount: 1,
      minSessionCount: 1
    });

    expect(calls.get(SKILL_FORGE_OBSERVATION_PROJECTION_VIEW)).toBeDefined();
    expect(calls.get("skill_candidates"), "the observation sub-facet must not pull the skills fan-out").toBeUndefined();
    expect(dataset.skillForgeObservations[0]?.embedding).toEqual([1, 0]);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.observationIds).toEqual(["observation_hydrated"]);
  });

  it.each(["hook-stop", "hook-precompact"])("keeps %s off the paged forge observation corpus", async (command) => {
    const { client, calls } = makeRefreshRecorder();
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    await store.refresh(
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      { sections: hydrationSectionsForCliCommand(command) }
    );

    expect(calls.get(SKILL_FORGE_OBSERVATION_PROJECTION_VIEW), `${command} must not read historical Forge observations`).toBeUndefined();
    expect(calls.get(SKILL_FORGE_OBSERVATION_WINDOW_PROJECTION_VIEW), `${command} must not read the Forge window`).toBeUndefined();
    expect(calls.get("skill_candidates"), `${command} still needs active skills for the current closeout`).toBeDefined();
  });

  it("hydrates document chunks without their unused vector while preserving mapper fields", async () => {
    const chunkRow = {
      id: "chunk_hydration_diet",
      workspace_id: "ws_demo",
      project_id: "proj_serai",
      scope: "project",
      document_id: "document_demo",
      revision_id: "revision_demo",
      chunk_index: 2,
      content: "hydrated chunk body",
      embedding: [0.25, 0.75],
      content_hash: "chunk_hash",
      token_count: 3,
      tokenizer_name: "serai-tokenizer",
      tokenizer_library: "serai",
      tokenizer_library_version: "1.0.0",
      chunker_version: "v2",
      embedding_model: "embedding-model",
      embedding_dimensions: 2,
      scope_path: "docs",
      semantic_path: "docs/demo",
      metadata: { source: "test" },
      created_at: "2026-07-11T00:00:00.000Z"
    };
    const { client, calls } = makeRefreshRecorder({ tableRows: { document_chunks: [chunkRow] } });
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    const dataset = await store.refresh(
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      { sections: ["documents"] }
    );

    const select = calls.get("document_chunks")?.selects.at(-1);
    expect(select).toBeDefined();
    expect(select).not.toBe("*");
    expect(select?.split(/,\s*/)).not.toContain("embedding");
    expect(calls.get("document_revisions")?.selects.at(-1)).toBe("*");
    expect(dataset.documentChunks).toEqual([
      expect.objectContaining({
        id: "chunk_hydration_diet",
        documentId: "document_demo",
        revisionId: "revision_demo",
        content: "hydrated chunk body",
        tokenCount: 3,
        embeddingModel: "embedding-model",
        embeddingDimensions: 2,
        metadata: { source: "test" }
      })
    ]);
  });

  it("keeps candidate embeddings hydrated while in-memory forge consumers still require them", async () => {
    const { store, calls } = refreshWithRecorder();

    await store.refresh({ workspaceId: "ws_demo" }, { sections: ["skills"] });

    // Consumer inventory: the explicit projection must retain every mapped candidate field,
    // including vectors needed by synchronous Forge decisions and the gardener.
    expect(calls.get("skill_candidates")?.selects.at(-1)?.split(",").sort()).toEqual([
      "id", "workspace_id", "project_id", "scope", "session_id", "actor_id", "name",
      "description", "trigger_reason", "canonical_key", "status", "origin", "source_receipt_ids",
      "evidence", "metadata", "draft_manifest", "draft_content", "embedding", "embedding_metadata",
      "duplicate_of", "model_provider", "model_name", "draft_prompt_hash", "validation_result",
      "created_at", "updated_at"
    ].sort());
  });

  it("a full refresh always includes the version ledger", async () => {
    const { store, calls } = refreshWithRecorder();
    await store.refresh({ workspaceId: "ws_demo" });

    expect(calls.get("resource_version_heads")).toBeDefined();
    expect(calls.get("resource_versions")).toBeUndefined();
    expect(calls.get("checkpoints")).toBeDefined();
    expect(calls.get("checkpoint_items")).toBeDefined();
  });

  it("a ledger-skipping refresh preserves previously hydrated versions (non-destructive merge)", async () => {
    const seed = createDemoDataset();
    const { client } = makeRefreshRecorder();
    const store = new SupabaseHubStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });
    expect(seed.resourceVersions.length).toBeGreaterThan(0);

    const dataset = await store.refresh({ workspaceId: "ws_demo" }, { sections: ["governance"] });

    expect(dataset.resourceVersions).toHaveLength(seed.resourceVersions.length);
    expect(dataset.checkpoints).toHaveLength(seed.checkpoints.length);
  });

  const completeSnapshotTables: Array<{ table: string; orderColumns: string[] }> = [
    { table: "memories", orderColumns: ["created_at", "id"] },
    { table: "facts", orderColumns: ["created_at", "id"] },
    { table: "skill_candidates", orderColumns: ["created_at", "id"] },
    { table: "skill_sync_state", orderColumns: ["updated_at", "id"] },
    { table: "skill_improvements", orderColumns: ["updated_at", "id"] },
    { table: "skill_forge_clusters", orderColumns: ["updated_at", "id"] },
    { table: "skill_forge_feedback", orderColumns: ["created_at", "id"] }
  ];

  function scratchpadHydrationRows(count: number): Array<Record<string, unknown>> {
    return Array.from({ length: count }, (_unused, index) => {
      const suffix = String(index).padStart(4, "0");
      const timestamp = new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
      return {
        id: `scratchpad_${suffix}`,
        workspace_id: "ws_demo",
        project_id: "proj_serai",
        scope: "project",
        owner_id: "user_avenox",
        created_by: "agent_codex",
        surface: "codex",
        runtime_family: "coding-agent",
        kind: "friction",
        status: "open",
        title: `Scratchpad ${suffix}`,
        body: `Hydration fixture ${suffix}`,
        source_receipt_ids: [],
        labels: [],
        reporter_actor_ids: [],
        reporter_surfaces: [],
        related_note_ids: [],
        metadata: {},
        created_at: timestamp,
        updated_at: timestamp
      };
    });
  }

  it.each(completeSnapshotTables)("pages complete snapshot table $table instead of relying on the default PostgREST page", async ({ table, orderColumns }) => {
    // The corpus tables page by keyset: one bounded read per page, each continuation seeking
    // strictly past the last (order column, id), never a growing OFFSET.
    const keysetCollections = {
      skill_candidates: { section: "skills", collection: "skills" },
      skill_forge_clusters: { section: "skills", collection: "skillForgeClusters" },
      memories: { section: "memory", collection: "memories" },
      facts: { section: "memory", collection: "facts" }
    } as const;
    if (Object.hasOwn(keysetCollections, table)) {
      const keyset = keysetCollections[table as keyof typeof keysetCollections];
      const at = "2026-07-01T00:00:00.000Z";
      // 1001 rows on ONE timestamp: the page boundary falls inside a tie, so only the id
      // tiebreak in the seek keeps row 1000 from being skipped or row 999 from repeating.
      const corpus = Array.from({ length: 1001 }, (_, index) => ({
        id: `corpus_${String(index).padStart(4, "0")}`, workspace_id: "ws_demo", project_id: null,
        scope: "global", created_at: at, updated_at: at, name: `skill-${index}`, status: "candidate",
        origin: "agent", trigger_reason: "fixture", workflow_fingerprint: `workflow-${index}`,
        recommended_action: "observe", metadata: {},
        namespace: "project.fact", subject: `subject-${index}`, content: `content-${index}`,
        confidence: 1, source: "human", entity_type: "fixture", entity_id: `entity-${index}`,
        predicate: "is", value: `value-${index}`
      }));
      const { client, calls } = makeRefreshRecorder({ tableRows: { [table]: corpus } });
      const store = new SupabaseHubStore(createDemoDataset(), {
        url: "http://127.0.0.1:1", serviceRoleKey: "FAKE_TEST_SERVICE_ROLE_KEY", client
      });
      const dataset = await store.refresh({ workspaceId: "ws_demo" }, { sections: [keyset.section] });
      const hydrated: Array<{ id: string }> = dataset[keyset.collection];
      expect(hydrated.map((row) => row.id)).toEqual(corpus.map((row) => row.id));
      const record = calls.get(table);
      expect(record?.ranges).toEqual([]);
      expect(record?.limits).toEqual([1000, 1000]);
      expect(record?.orders).toEqual(Array.from({ length: 2 }, () =>
        orderColumns.map((column) => ({ column, ascending: true }))).flat());
      expect(record?.orFilters).toEqual([
        `${orderColumns[0]}.gt.${at},and(${orderColumns[0]}.eq.${at},id.gt.${corpus[999]!.id})`
      ]);
      return;
    }
    const { store, calls } = refreshWithRecorder();
    await store.refresh({ workspaceId: "ws_demo" });

    const record = calls.get(table);
    expect(record, `${table} was never queried`).toBeDefined();
    expect(record?.ranges.length).toBeGreaterThan(0);
    expect(record?.limits).toHaveLength(0);
    expect(record?.orders).toEqual(orderColumns.map((column) => ({ column, ascending: true })));
  });

  it("keyset-pages every scoped scratchpad note instead of silently dropping rows at the refresh cap", async () => {
    const scratchpadRows = scratchpadHydrationRows(1001);
    const { client, calls } = makeRefreshRecorder({ tableRows: { scratchpad_notes: scratchpadRows } });
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      await store.refresh(
        { workspaceId: "ws_demo", projectId: "proj_serai" },
        { sections: ["executionControl"] }
      );
      expect(calls.has("scratchpad_notes")).toBe(false);

      const dataset = await store.refresh(
        { workspaceId: "ws_demo", projectId: "proj_serai" },
        { sections: ["scratchpad"] }
      );

      const record = calls.get("scratchpad_notes");
      expect(dataset.scratchpadNotes).toHaveLength(scratchpadRows.length);
      expect(record?.ranges).toHaveLength(0);
      expect(record?.orders).toEqual([
        { column: "updated_at", ascending: true },
        { column: "id", ascending: true },
        { column: "updated_at", ascending: true },
        { column: "id", ascending: true }
      ]);
      expect(record?.orFilters).toContainEqual(expect.stringMatching(/^updated_at\.gt\./));
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("refresh scratchpad_notes"));
    } finally {
      warn.mockRestore();
    }
  });

  it("never asks PostgREST for a scratchpad keyset page above its 1,000-row server cap", async () => {
    const previous = process.env.SERAI_REFRESH_ROW_WINDOW;
    process.env.SERAI_REFRESH_ROW_WINDOW = "2000";
    try {
      const { client, calls } = makeRefreshRecorder({ tableRows: { scratchpad_notes: [] } });
      const store = new SupabaseHubStore(createDemoDataset(), {
        url: "http://127.0.0.1:1",
        serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
        client
      });

      await store.refresh(
        { workspaceId: "ws_demo", projectId: "proj_serai" },
        { sections: ["scratchpad"] }
      );

      expect(calls.get("scratchpad_notes")?.limits).toEqual([1000]);
    } finally {
      restoreEnv("SERAI_REFRESH_ROW_WINDOW", previous);
    }
  });

  it.each([
    { count: 0, status: "empty" },
    { count: 1, status: "complete" }
  ] as const)("emits scratchpad_notes hydration status=$status with the returned row count", async ({ count, status }) => {
    const { client } = makeRefreshRecorder({ tableRows: { scratchpad_notes: scratchpadHydrationRows(count) } });
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    await store.refresh(
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      { sections: ["scratchpad"] }
    );

    const statuses = getDatasetHydrationDiagnostics(store.snapshot())?.tables ?? [];
    expect(statuses).toContainEqual({ table: "scratchpad_notes", facet: "scratchpad", status, returned: count });
  });

  const boundedSnapshotTables: Array<{ table: string; orderColumn: string; limit: number }> = [
    { table: "documents", orderColumn: "updated_at", limit: 1000 },
    { table: "document_revisions", orderColumn: "created_at", limit: 1000 },
    { table: "document_chunks", orderColumn: "created_at", limit: 1000 },
    { table: "document_index_jobs", orderColumn: "queued_at", limit: 1000 },
    { table: "seat_templates", orderColumn: "updated_at", limit: 1000 }
  ];

  it.each(boundedSnapshotTables)("windows refresh table $table with an explicit deterministic bound", async ({ table, orderColumn, limit }) => {
    const { store, calls } = refreshWithRecorder();
    await store.refresh({ workspaceId: "ws_demo" });

    const record = calls.get(table);
    expect(record, `${table} was never queried`).toBeDefined();
    expect(record?.orders).toContainEqual({ column: orderColumn, ascending: false });
    expect(record?.limits).toContain(limit);
    expect(record?.ranges).toHaveLength(0);
  });

  function approvalRow(id: string, status: string, requestedAt: string): Record<string, unknown> {
    return {
      id,
      workspace_id: "ws_demo",
      project_id: "proj_serai",
      actor_id: "actor_demo",
      tool_name: "hub_test_tool",
      reason: "test approval",
      risk: "write",
      status,
      requested_at: requestedAt,
      metadata: {}
    };
  }

  it("always hydrates pending approvals alongside a bounded recent terminal window", async () => {
    const pending = approvalRow("approval_pending_old", "pending", "2025-01-01T00:00:00.000Z");
    const terminal = Array.from({ length: 1001 }, (_unused, index) =>
      approvalRow(`approval_terminal_${index}`, "approved", `2026-07-11T00:${String(index % 60).padStart(2, "0")}:00.000Z`)
    );
    const { client, calls } = makeRefreshRecorder({ tableRows: { approval_requests: [...terminal, pending] } });
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    const dataset = await store.refresh(
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      { sections: ["approvals"] }
    );

    const record = calls.get("approval_requests");
    expect(record?.inFilters).toEqual([
      { column: "status", values: ["pending"] },
      { column: "status", values: ["approved", "rejected", "expired"] }
    ]);
    expect(record?.ranges.length).toBeGreaterThan(0);
    expect(record?.limits).toContain(1000);
    expect(dataset.approvals.map((approval) => approval.id)).toContain("approval_pending_old");
    expect(dataset.approvals).toHaveLength(1001);
  });

  function workflowTaskRow(id: string, status: string, updatedAt: string): Record<string, unknown> {
    return {
      id,
      workspace_id: "ws_demo",
      project_id: "proj_serai",
      scope: "project",
      kind: "delegation",
      status,
      title: id,
      actor_id: "agent_codex",
      assigned_actor_id: "agent_codex",
      safe_input: {},
      source_receipt_ids: [],
      lane_claims: [],
      created_at: "2026-06-01T00:00:00.000Z",
      updated_at: updatedAt,
      metadata: {}
    };
  }

  it("hydrates workflow_tasks as all non-terminal tasks plus a bounded recent terminal window", async () => {
    const active = workflowTaskRow("task_active_old", "waiting_agent", "2026-06-01T00:00:00.000Z");
    const terminal = workflowTaskRow("task_terminal_recent", "succeeded", "2026-07-01T00:00:00.000Z");
    const { client, calls } = makeRefreshRecorder({ tableRows: { workflow_tasks: [active, terminal] } });
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    const dataset = await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, { sections: ["executionControl"] });

    const record = calls.get("workflow_tasks");
    expect(record, "workflow_tasks must be queried").toBeDefined();
    const actionableTaskFilters = record?.inFilters.filter(
      (filter) => filter.column === "status" && filter.values.join(",") === "waiting_agent,waiting_approval,running"
    );
    const settledTaskFilters = record?.inFilters.filter(
      (filter) => filter.column === "status" && filter.values.join(",") === "blocked,cancelled,succeeded,failed"
    );
    // One logical hydration pass issues the three deliberate task query shapes below. Delegation
    // reuses those projected rows instead of invoking the full pass a second time.
    expect(record?.selects).toHaveLength(3);
    expect(new Set(record?.selects)).toEqual(new Set([WORKFLOW_TASK_HYDRATION_COLUMNS]));
    expect(actionableTaskFilters).toHaveLength(1);
    expect(settledTaskFilters).toHaveLength(1);
    expect(record?.ranges.length, "non-terminal tasks are paged for completeness").toBeGreaterThan(0);
    expect(record?.limits).toContain(1000);
    expect(record?.orders).toContainEqual({ column: "updated_at", ascending: true });
    expect(record?.orders).toContainEqual({ column: "updated_at", ascending: false });
    expect(dataset.workflowTasks.map((task) => task.id).sort()).toEqual(["task_active_old", "task_terminal_recent"]);
    expect(store.lastWorkflowTaskHydrationWindow).toMatchObject({
      nonTerminalRows: 1,
      terminalRows: 1,
      terminalWindow: 1000,
      terminalTruncated: false
    });
  });

  it("sets the workflow task terminal truncation marker when the terminal window is full", async () => {
    const terminalRows = Array.from({ length: 1000 }, (_, index) =>
      workflowTaskRow(`task_terminal_${index}`, "failed", `2026-07-01T00:${String(index % 60).padStart(2, "0")}:00.000Z`)
    );
    const { client } = makeRefreshRecorder({ tableRows: { workflow_tasks: terminalRows } });
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      await store.refresh({ workspaceId: "ws_demo", projectId: "proj_serai" }, { sections: ["executionControl"] });

      expect(store.lastWorkflowTaskHydrationWindow).toMatchObject({
        nonTerminalRows: 0,
        terminalRows: 1000,
        terminalWindow: 1000,
        terminalTruncated: true
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("refresh workflow_tasks: fetched 1000 rows; results may be truncated"));
    } finally {
      warn.mockRestore();
    }
  });

  it("can degrade a non-required facet failure without wiping the previous facet snapshot", async () => {
    const seed = createDemoDataset();
    const document: DocumentRecord = {
      id: "doc_hydration_degrade",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      sourceUri: "serai://test/hydration-degrade.md",
      path: "notes/hydration-degrade.md",
      title: "Hydration Degrade",
      mimeType: "text/markdown",
      kind: "markdown",
      status: "active",
      currentRevisionId: "doc_rev_hydration_degrade",
      currentVersion: 1,
      contentHash: "hash_hydration_degrade",
      metadata: {},
      createdBy: "agent_codex",
      updatedBy: "agent_codex",
      createdAt: "2026-06-18T00:00:00.000Z",
      updatedAt: "2026-06-18T00:00:00.000Z"
    };
    const revision: DocumentRevision = {
      id: document.currentRevisionId,
      workspaceId: document.workspaceId,
      projectId: document.projectId,
      scope: document.scope,
      documentId: document.id,
      version: 1,
      operation: "create",
      actorId: "agent_codex",
      sourceUri: document.sourceUri,
      path: document.path,
      title: document.title,
      mimeType: document.mimeType,
      kind: document.kind,
      extractionMode: "plain-text",
      content: "# Hydration Degrade\n",
      contentHash: document.contentHash,
      byteLength: 20,
      metadata: {},
      createdAt: document.createdAt
    };
    seed.documents.push(document);
    seed.documentRevisions.push(revision);
    expect(seed.documents.length).toBeGreaterThan(0);
    expect(seed.documentRevisions.length).toBeGreaterThan(0);
    const { client, calls } = makeRefreshRecorder({ failTables: ["document_revisions"] });
    const store = new SupabaseHubStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      const dataset = await store.refresh({ workspaceId: "ws_demo" }, {
        degradeOnError: true,
        requiredSections: ["kernel", "governance", "execution", "capabilities", "host"]
      });

      expect(calls.get("document_revisions"), "the failing table was attempted").toBeDefined();
      expect(dataset.documents).toHaveLength(seed.documents.length);
      expect(dataset.documentRevisions).toHaveLength(seed.documentRevisions.length);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("refresh degraded for documents/document_revisions"));
    } finally {
      warn.mockRestore();
    }
  });

  it("still fails closed when a required facet fails during degraded refresh", async () => {
    const { client } = makeRefreshRecorder({ failTables: ["runs"] });
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    await expect(
      store.refresh({ workspaceId: "ws_demo" }, {
        degradeOnError: true,
        requiredSections: ["execution"]
      })
    ).rejects.toMatchObject({
      code: "store_hydration_failed",
      facet: "executionControl",
      table: "runs"
    });
  });

  it("keeps already-bounded event tables ordered and limited", async () => {
    const { store, calls } = refreshWithRecorder();
    await store.refresh({ workspaceId: "ws_demo" });

    // run_events (non-runId path) and war_room_events were the original windowed tables.
    for (const table of ["run_events", "war_room_events"]) {
      const record = calls.get(table);
      expect(record, `${table} was never queried`).toBeDefined();
      expect(record?.orders.length).toBeGreaterThan(0);
      expect(record?.limits.length).toBeGreaterThan(0);
    }
  });

  it("keeps direct selectRows calls inside refresh explicitly limited", () => {
    const source = storeRefreshSource;
    const start = source.indexOf("export async function refreshHubDataset(");
    const end = source.indexOf("ctx.dataset.workspaces =", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = source.slice(start, end);
    const unbounded: string[] = [];

    for (const match of body.matchAll(/ctx\.selectRows\("([^"]+)"/g)) {
      const statement = body.slice(match.index, body.indexOf(")),", match.index) + 3);
      if (!statement.includes(".limit(")) unbounded.push(match[1]!);
    }

    expect(unbounded).toEqual([]);
  });
});

describe("SupabaseHubStore.persistDocumentMutation repairable write order (atomicity invariant)", () => {
  // A document write is multi-row (document + revision + chunks + index job + receipt) and the
  // Supabase JS client can't span a Postgres transaction, so atomicity is replaced by a repairable
  // forward-roll: write the document with a PENDING completeness marker first, persist the immutable
  // side-state, then rewrite the document with the COMPLETE marker LAST. A mid-sequence crash then
  // leaves an incomplete document still marked pending; if the revision persisted, repair can roll
  // chunks/index side-state forward, and if it did not, readers still hide the pending document until
  // source import reruns. The load-bearing guarantee is NEVER a complete document missing its
  // revision/chunk/index side-state, so this pins the call order structurally.
  // B5: the pending write MUST go through appendDocumentWithNullRevisionPointer so its durable
  // current_revision_id is NULL until the revision lands (the live FK pair is circular + immediate).
  // B6: the success receipt persists FIRST (the revision's source_receipt_id FK requires it) and a
  // void-on-failure compensation is enqueued LAST. See docs/adr-document-persistence-atomicity-v1.md.
  // (Source-structure assertion, matching the sibling "direct selectRows" scan above — the enqueue
  // order can't be observed offline without the full resolveActorRefs/resolveScope DB stack, so we
  // pin the call order at the source; the behavioral B5/B6 invariants are exercised end-to-end in
  // the "write-order + receipt integrity (S3 B5/B6)" suite via the ordered-write recorder.)
  it("persists the receipt first, the null-pointer document next, side-state, complete marker, then the void-on-failure compensation", () => {
    const source = storeEntrySource;
    const start = source.indexOf("private persistDocumentMutation(");
    expect(start, "persistDocumentMutation must exist").toBeGreaterThan(-1);
    const end = source.indexOf("private appendVersionForDocumentMutation(", start);
    expect(end).toBeGreaterThan(start);
    const body = source.slice(start, end);

    const offsets = {
      appendReceipt: body.indexOf("result.receipt = this.appendReceipt(result.receipt)"),
      pendingMarker: body.indexOf('documentRecordWithWriteCompleteness(result.document, "pending"'),
      appendPending: body.indexOf("this.appendDocumentWithNullRevisionPointer(pendingDocument)"),
      appendRevision: body.indexOf("this.appendDocumentRevision(result.revision)"),
      appendChunk: body.indexOf("this.appendDocumentChunk(chunk)"),
      appendIndexJob: body.indexOf("this.appendDocumentIndexJob(result.indexJob)"),
      appendComplete: body.indexOf("this.appendDocument(result.document)"),
      voidCompensation: body.indexOf("this.enqueueDocumentMutationVoidOnFailure(result)"),
      appendHookEvent: body.indexOf("this.appendHookEvent(documentMutationHookEvent({ result, ...lifecycle }))")
    };
    for (const [name, offset] of Object.entries(offsets)) {
      expect(offset, `${name} must be present in persistDocumentMutation`).toBeGreaterThan(-1);
    }

    // receipt FIRST (the revision.source_receipt_id FK requires the receipt row to exist)...
    expect(offsets.appendReceipt).toBeLessThan(offsets.appendPending);
    // pending document (NULL current_revision_id) next...
    expect(offsets.pendingMarker).toBeLessThan(offsets.appendPending);
    expect(offsets.appendPending).toBeLessThan(offsets.appendRevision);
    // ...immutable side-state next (revision → chunks → index job)...
    expect(offsets.appendRevision).toBeLessThan(offsets.appendChunk);
    expect(offsets.appendChunk).toBeLessThan(offsets.appendIndexJob);
    // ...complete marker (real current_revision_id) before the void compensation...
    expect(offsets.appendIndexJob).toBeLessThan(offsets.appendComplete);
    // ...the void-on-failure compensation is enqueued after the writes it guards...
    expect(offsets.appendComplete).toBeLessThan(offsets.voidCompensation);
    // ...and before the hook event that references the final receipt/document state.
    expect(offsets.voidCompensation).toBeLessThan(offsets.appendHookEvent);
  });
});

describe("SupabaseHubStore.refresh() partial refresh merges instead of wiping", () => {
  // The recorder client resolves every list query to [], so any facet that refresh()
  // re-assigns ends up empty while a preserved facet keeps its seeded rows. That contrast
  // is what these tests pin: sectioned refresh must replace ONLY the selected facets.
  // Long-lived stores (the MCP server) interleave scoped refreshes across tool calls —
  // wiping unselected facets to [] would silently destroy hydrated state between calls.
  function seededStore() {
    const seed = createDemoDataset();
    const { client } = makeRefreshRecorder();
    const store = new SupabaseHubStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });
    return { seed, store };
  }

  it("replaces selected facets from live reads and preserves unselected facets' rows", async () => {
    const { seed, store } = seededStore();
    // Preconditions: the contrast below is only meaningful if the seed has rows on both sides.
    expect(seed.runs.length).toBeGreaterThan(0);
    expect(seed.memories.length).toBeGreaterThan(0);
    expect(seed.facts.length).toBeGreaterThan(0);
    expect(seed.receipts.length).toBeGreaterThan(0);
    expect(seed.tools.length).toBeGreaterThan(0);

    const dataset = await store.refresh({ workspaceId: "ws_demo" }, { sections: ["execution"] });

    // Selected facet: replaced by the (empty) live read.
    expect(dataset.runs).toEqual([]);
    expect(dataset.workflowTasks).toEqual([]);
    // Unselected facets: seeded rows survive untouched.
    expect(dataset.memories).toHaveLength(seed.memories.length);
    expect(dataset.facts).toHaveLength(seed.facts.length);
    expect(dataset.receipts).toHaveLength(seed.receipts.length);
    expect(dataset.tools).toHaveLength(seed.tools.length);
  });

  it("always re-assigns kernel rows on a sectioned refresh (scope must never go stale)", async () => {
    const { seed, store } = seededStore();
    expect(seed.workspaces.length).toBeGreaterThan(0);
    expect(seed.actors.length).toBeGreaterThan(0);

    const dataset = await store.refresh({ workspaceId: "ws_demo" }, { sections: ["execution"] });

    // The workspace row is the one scope resolution just read for this refresh (the fixture's
    // single-row answer), not the seeded row; every other kernel table is the empty live read.
    const seededWorkspace = seed.workspaces.find((workspace) => workspace.id === "ws_demo");
    expect(seededWorkspace?.ownerId).not.toBe("owner_demo");
    expect(dataset.workspaces.map((workspace) => [workspace.id, workspace.ownerId, workspace.slug]))
      .toEqual([["ws_demo", "owner_demo", "northwind"]]);
    expect(dataset.projects).toEqual([]);
    expect(dataset.members).toEqual([]);
    expect(dataset.actors).toEqual([]);
  });

  it("still replaces every facet on a full (unsectioned) refresh", async () => {
    const { seed, store } = seededStore();
    expect(seed.memories.length).toBeGreaterThan(0);
    expect(seed.receipts.length).toBeGreaterThan(0);
    expect(seed.runs.length).toBeGreaterThan(0);

    const dataset = await store.refresh({ workspaceId: "ws_demo" });

    expect(dataset.memories).toEqual([]);
    expect(dataset.facts).toEqual([]);
    expect(dataset.receipts).toEqual([]);
    expect(dataset.runs).toEqual([]);
  });

  it("a later sectioned refresh does not disturb a previously refreshed facet", async () => {
    const { seed, store } = seededStore();
    expect(seed.approvals.length).toBeGreaterThan(0);

    await store.refresh({ workspaceId: "ws_demo" }, { sections: ["governance"] });
    const afterGovernance = store.snapshot();
    expect(afterGovernance.approvals).toEqual([]);
    expect(afterGovernance.memories).toHaveLength(seed.memories.length);

    const dataset = await store.refresh({ workspaceId: "ws_demo" }, { sections: ["knowledge"] });
    // knowledge replaced now; governance keeps its live (empty) state, not re-seeded rows.
    expect(dataset.memories).toEqual([]);
    expect(dataset.approvals).toEqual([]);
  });
});

describe("SupabaseHubStore resolveScope cache", () => {
  const resolveScope = (store: SupabaseHubStore, workspaceId: string, projectId?: string) =>
    (store as unknown as { resolveScope(workspaceId: string, projectId?: string): Promise<unknown> }).resolveScope(workspaceId, projectId);
  const resolveActorRefs = (store: SupabaseHubStore, actorId: string) =>
    (store as unknown as {
      resolveActorRefs(record: { workspaceId: string; projectId?: string; actorId: string }): Promise<{ actorId: string }>;
    }).resolveActorRefs({ workspaceId: "ws_demo", projectId: "proj_serai", actorId });

  it("resolves project candidates concurrently while preserving primary-candidate priority", async () => {
    const { client, maxActiveProjectLookups } = makeProjectCandidateConcurrencyRecorder();
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    await expect(resolveScope(store, "ws_demo", "proj_serai")).resolves.toMatchObject({
      workspaceId: "ws_live",
      projectId: "proj_primary",
      ownerId: "owner_primary"
    });
    expect(maxActiveProjectLookups()).toBe(2);
  });

  it("memoizes workspace/project resolution within the TTL and refreshes after expiry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-09T00:00:00.000Z"));
    vi.stubEnv("SERAI_SCOPE_CACHE_TTL_MS", "30000");
    try {
      const { client, counts } = makeScopeResolverRecorder();
      const store = new SupabaseHubStore(createDemoDataset(), {
        url: "http://127.0.0.1:1",
        serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
        client
      });

      await resolveScope(store, "ws_demo", "proj_serai");
      await resolveScope(store, "ws_demo", "proj_serai");
      expect(counts.get("workspaces")).toBe(1);
      expect(counts.get("projects")).toBe(2);

      await vi.advanceTimersByTimeAsync(30_001);
      await resolveScope(store, "ws_demo", "proj_serai");
      expect(counts.get("workspaces")).toBe(2);
      expect(counts.get("projects")).toBe(4);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it("disables memoization when SERAI_SCOPE_CACHE_TTL_MS is zero", async () => {
    vi.stubEnv("SERAI_SCOPE_CACHE_TTL_MS", "0");
    try {
      const { client, counts } = makeScopeResolverRecorder();
      const store = new SupabaseHubStore(createDemoDataset(), {
        url: "http://127.0.0.1:1",
        serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
        client
      });

      await resolveScope(store, "ws_demo", "proj_serai");
      await resolveScope(store, "ws_demo", "proj_serai");
      expect(counts.get("workspaces")).toBe(2);
      expect(counts.get("projects")).toBe(4);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("retries transient workspace and project lookup failures once", async () => {
    const { client, attempts } = makeMaybeSingleRetryRecorder({ failOnceTables: ["workspaces", "projects"] });
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    await expect(resolveScope(store, "ws_demo", "proj_serai")).resolves.toMatchObject({
      workspaceId: "ws_live",
      projectId: "proj_live",
      ownerId: "owner_live"
    });
    expect(attempts.get("workspaces")).toBe(2);
    expect(attempts.get("projects")).toBe(3);
  });

  it("retries transient actor identity lookup failures once", async () => {
    const { client, attempts } = makeMaybeSingleRetryRecorder({ failOnceTables: ["agent_identities"] });
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    await expect(resolveActorRefs(store, "agent_codex")).resolves.toMatchObject({ actorId: "agent_live" });
    expect(attempts.get("workspaces")).toBe(1);
    expect(attempts.get("projects")).toBe(2);
    expect(attempts.get("agent_identities")).toBe(2);
  });

  it("does not retry permanent scope lookup failures", async () => {
    const { client, attempts } = makeMaybeSingleRetryRecorder({ failAlwaysTables: ["workspaces"] });
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });

    await expect(resolveScope(store, "ws_demo", "proj_serai")).rejects.toThrow(
      "workspace resolve failed: permission denied for table workspaces"
    );
    expect(attempts.get("workspaces")).toBe(1);
    expect(attempts.get("projects")).toBeUndefined();
  });

  // The cache is keyed per CLIENT, not per store instance: the web app builds a fresh
  // SupabaseHubStore per request over one process-shared client, so an instance-level cache
  // was always cold there and every page render re-paid the resolve queries. Two stores on the
  // same client must share entries; stores on different clients (test fakes, other processes'
  // wiring) must stay isolated.
  it("shares the scope cache across store instances on the same client, never across clients", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-09T00:00:00.000Z"));
    vi.stubEnv("SERAI_SCOPE_CACHE_TTL_MS", "30000");
    try {
      const shared = makeScopeResolverRecorder();
      const storeOptions = {
        url: "http://127.0.0.1:1",
        serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx"
      };
      const first = new SupabaseHubStore(createDemoDataset(), { ...storeOptions, client: shared.client });
      const second = new SupabaseHubStore(createDemoDataset(), { ...storeOptions, client: shared.client });

      await resolveScope(first, "ws_demo", "proj_serai");
      await resolveScope(second, "ws_demo", "proj_serai");
      expect(shared.counts.get("workspaces"), "second store must reuse the first store's resolution").toBe(1);
      expect(shared.counts.get("projects")).toBe(2);

      const isolated = makeScopeResolverRecorder();
      const third = new SupabaseHubStore(createDemoDataset(), { ...storeOptions, client: isolated.client });
      await resolveScope(third, "ws_demo", "proj_serai");
      expect(isolated.counts.get("workspaces"), "a different client must not see the shared cache").toBe(1);
      expect(isolated.counts.get("projects")).toBe(2);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });
});

describe("Supabase runtime helpers", () => {
  it("reuses one runtime Supabase client per process", () => {
    vi.stubEnv("SUPABASE_URL", "http://127.0.0.1:1");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx");
    try {
      delete (globalThis as Record<symbol, unknown>)[Symbol.for("serai.runtime.supabase-client")];
      const first = getRuntimeSupabaseClient();
      const second = getRuntimeSupabaseClient();
      expect(second).toBe(first);
    } finally {
      delete (globalThis as Record<symbol, unknown>)[Symbol.for("serai.runtime.supabase-client")];
      vi.unstubAllEnvs();
    }
  });

  it("aborts Supabase fetches after the configured timeout", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      })
    );
    try {
      const wrapped = createSupabaseFetchWithTimeout(fetchImpl as typeof fetch, 25);
      const result = wrapped("https://example.test/query");
      await vi.advanceTimersByTimeAsync(25);
      await expect(result).rejects.toMatchObject({ name: "TimeoutError" });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // G224: an edge fault answers with an HTML interstitial, postgrest-js falls back to
  // `{ message: <whole body> }`, and the entire page ends up inside a CLI error envelope.
  describe("non-JSON error body bounding (G224)", () => {
    const CLOUDFLARE_521 = `<!DOCTYPE html><html><head><title>app.serai.run | 521: Web server is down</title></head><body>${"<div>filler</div>".repeat(400)}</body></html>`;

    function wrapWith(response: Response): typeof fetch {
      return createSupabaseFetchWithTimeout(((() => Promise.resolve(response)) as unknown) as typeof fetch, 10_000);
    }

    it("replaces a Cloudflare HTML interstitial with a bounded structured error", async () => {
      const wrapped = wrapWith(new Response(CLOUDFLARE_521, {
        status: 521,
        statusText: "Web server is down",
        headers: { "content-type": "text/html; charset=UTF-8" }
      }));

      const result = await wrapped("https://abcdefghijklmnopqrst.supabase.co/rest/v1/workflow_tasks");
      expect(result.status).toBe(521);
      expect(result.headers.get("content-type")).toBe("application/json");

      const text = await result.text();
      // The whole ~7KB page must not survive: the envelope is bounded to the snippet
      // plus a fixed prose frame, regardless of how large the interstitial was.
      expect(CLOUDFLARE_521.length).toBeGreaterThan(5_000);
      expect(text.length).toBeLessThan(NON_JSON_ERROR_BODY_SNIPPET_LENGTH + 500);

      const parsed = JSON.parse(text) as { message: string; code: string; details: string; hint: string };
      expect(parsed.code).toBe("521");
      expect(parsed.message).toContain("Supabase HTTP 521");
      expect(parsed.message).toContain("abcdefghijklmnopqrst.supabase.co");
      expect(parsed.message).toContain("text/html");
      expect(parsed.details).toContain("non-json-error-body");
      expect(parsed.hint).toMatch(/edge\/proxy fault/);
    });

    it("bounds a multi-kilobyte HTML body even when the proxy claims application/json", async () => {
      const wrapped = wrapWith(new Response(CLOUDFLARE_521, {
        status: 521,
        statusText: "Web server is down",
        headers: { "content-type": "application/json; charset=UTF-8" }
      }));

      const result = await wrapped("https://lying-edge.test/rest/v1/workflow_tasks");
      const text = await result.text();
      expect(CLOUDFLARE_521.length).toBeGreaterThan(5_000);
      expect(text.length).toBeLessThan(NON_JSON_ERROR_BODY_SNIPPET_LENGTH + 500);
      expect(text).not.toContain(CLOUDFLARE_521);
      expect(JSON.parse(text)).toMatchObject({
        code: "521",
        details: "non-json-error-body:lying-edge.test"
      });
    });

    it("caps the echoed body at the snippet length", async () => {
      const wrapped = wrapWith(new Response("x".repeat(5_000), {
        status: 502,
        headers: { "content-type": "text/plain" }
      }));

      const parsed = JSON.parse(await (await wrapped("https://edge.test/rest/v1/x")).text()) as { message: string };
      expect(parsed.message).toContain("x".repeat(NON_JSON_ERROR_BODY_SNIPPET_LENGTH));
      expect(parsed.message).not.toContain("x".repeat(NON_JSON_ERROR_BODY_SNIPPET_LENGTH + 1));
    });

    it("stops reading and cancels an oversized streamed non-JSON body near the byte cap", async () => {
      const chunk = new Uint8Array(1_024).fill("x".charCodeAt(0));
      const totalBytes = 1_048_576;
      let producedBytes = 0;
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (producedBytes >= totalBytes) {
            controller.close();
            return;
          }
          producedBytes += chunk.byteLength;
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        }
      });
      const wrapped = wrapWith(new Response(body, {
        status: 502,
        statusText: "Bad Gateway",
        headers: { "content-type": "text/html" }
      }));

      const result = await wrapped("https://streaming-edge.test/rest/v1/x");
      const parsed = JSON.parse(await result.text()) as { code: string; details: string };
      expect(parsed).toMatchObject({ code: "502", details: "non-json-error-body:streaming-edge.test" });
      expect(cancelled).toBe(true);
      expect(producedBytes).toBeLessThan(totalBytes);
      expect(producedBytes).toBeLessThanOrEqual(NON_JSON_ERROR_BODY_READ_LIMIT_BYTES + chunk.byteLength * 2);
    });

    it("passes a real PostgREST JSON error through untouched", async () => {
      const postgrestError = JSON.stringify({ message: "permission denied for table workflow_tasks", code: "42501" });
      const wrapped = wrapWith(new Response(postgrestError, {
        status: 403,
        headers: { "content-type": "application/json; charset=utf-8" }
      }));

      const result = await wrapped("https://edge.test/rest/v1/workflow_tasks");
      expect(await result.text()).toBe(postgrestError);
    });

    it("passes a JSON error body through even when the content-type header lies", async () => {
      // An upstream that mislabels (or omits) content-type must not cost the caller a real
      // PostgREST code/details/hint — bounding is for bodies that genuinely are not JSON.
      const postgrestError = JSON.stringify({ message: "row level security violation", code: "42501", details: null, hint: null });
      const headerVariants: HeadersInit[] = [{ "content-type": "text/html" }, {}];
      for (const headers of headerVariants) {
        const wrapped = wrapWith(new Response(postgrestError, { status: 403, headers }));
        expect(await (await wrapped("https://edge.test/rest/v1/x")).text()).toBe(postgrestError);
      }
    });

    it("passes successful responses through untouched", async () => {
      const wrapped = wrapWith(new Response("[]", { status: 200, headers: { "content-type": "application/json" } }));
      const result = await wrapped("https://edge.test/rest/v1/workflow_tasks");
      expect(result.status).toBe(200);
      expect(await result.text()).toBe("[]");
    });

    it("leaves an empty error body and null-body statuses alone", async () => {
      const empty = await (wrapWith(new Response("", { status: 500 })))("https://edge.test/rest/v1/x");
      expect(empty.status).toBe(500);
      expect(await empty.text()).toBe("");

      const notModified = await (wrapWith(new Response(null, { status: 304 })))("https://edge.test/rest/v1/x");
      expect(notModified.status).toBe(304);
    });

    it("builds a bounded message even when the host cannot be parsed", () => {
      const bounded = boundedNonJsonErrorBody({
        status: 521,
        host: "unknown-host",
        contentType: undefined,
        body: "<html>down</html>"
      });
      expect(bounded.message).toContain("unknown-host");
      expect(bounded.message).toContain("non-JSON unknown body");
    });
  });
});

describe("refreshEventOrderColumn (windowed refresh order column per table)", () => {
  // Source of truth derived from the migrations, NOT from the store's internal map — so this
  // fails if the resolver ever drifts away from a column the table actually has.
  const expected: Record<string, string> = {
    tool_call_receipts: "started_at",
    hook_events: "created_at",
    policy_decision_events: "created_at",
    retrieval_receipts: "created_at",
    skill_usage_records: "created_at",
    soul_events: "created_at",
    seat_profile_events: "created_at",
    delegation_records: "created_at",
    compaction_artifacts: "created_at"
  };

  it.each(Object.entries(expected))("orders %s by %s", (table, column) => {
    expect(refreshEventOrderColumn(table)).toBe(column);
  });

  it("orders tool_call_receipts by started_at, never the non-existent created_at", () => {
    // Regression for `column tool_call_receipts.created_at does not exist`: receipts carry
    // started_at + completed_at only (migration 20260516000100), so ordering them by created_at
    // emptied the receipt window on the resilient web path and hard-failed the CLI.
    expect(refreshEventOrderColumn("tool_call_receipts")).toBe("started_at");
    expect(refreshEventOrderColumn("tool_call_receipts")).not.toBe("created_at");
  });

  it("defaults unlisted tables to created_at", () => {
    expect(refreshEventOrderColumn("some_future_audit_table")).toBe("created_at");
  });
});

describe("refreshRowOrderColumn (row-windowed refresh order column per table)", () => {
  // Source of truth derived from the migrations, NOT from the store's internal map. Eleven
  // row-windowed tables have NO created_at column at all; ordering them by it raised 42703 on
  // every live refresh that read them — silently degrading the CLI hook fail-open path and
  // hard-failing MCP/web hydration. Each entry names the creation/recency column the table's
  // migration actually defines.
  const expected: Record<string, string> = {
    // updated_at recency windows (rows that mutate in place).
    workspace_members: "updated_at",
    sessions: "updated_at",
    actor_scope_intents: "updated_at",
    context_sources: "updated_at",
    documents: "updated_at",
    goal_profiles: "updated_at",
    goal_resource_links: "updated_at",
    bench_latency_spans: "at", // 20260617000300_bench_latency_spans
    coach_suppressions: "updated_at",
    soul_profiles: "updated_at",
    seat_profiles: "updated_at",
    resource_crews: "updated_at",
    // tables whose creation timestamp is not called created_at (per migration).
    acp_sessions: "started_at", // 20260525001000_acp_bridge
    agent_registrations: "bound_at", // 20260519000100_seat_profiles_agent_registrations
    document_index_jobs: "queued_at", // 20260523000100_document_context_lifecycle
    inbound_events: "received_at", // 20260522000100_trigger_ingestion
    owner_elevation_grants: "granted_at", // 20260607000100_owner_elevation_grants
    project_tool_bindings: "bound_at", // 20260525000600_extensions_catalog
    resource_share_grants: "granted_at", // 20260521000100_multiseat_sharing
    session_extension_activations: "activated_at", // 20260525000600_extensions_catalog
    workspace_extension_installs: "installed_at", // 20260525000600_extensions_catalog
    // recent-activity windows: both started_at and updated_at exist; a bounded window must
    // keep the recently-ACTIVE rows, so order by updated_at.
    runs: "updated_at", // 20260525000300_run_events
    workflow_tasks: "updated_at",
    workflow_live_items: "updated_at" // 20260521000200_war_room
  };

  it.each(Object.entries(expected))("orders %s by %s", (table, column) => {
    expect(refreshRowOrderColumn(table)).toBe(column);
  });

  it.each([
    ["acp_sessions"],
    ["agent_registrations"],
    ["document_index_jobs"],
    ["inbound_events"],
    ["owner_elevation_grants"],
    ["project_tool_bindings"],
    ["resource_share_grants"],
    ["runs"],
    ["session_extension_activations"],
    ["workflow_live_items"],
    ["workspace_extension_installs"]
  ])("never orders %s by the non-existent created_at", (table) => {
    expect(refreshRowOrderColumn(table)).not.toBe("created_at");
  });

  it("defaults unlisted tables to created_at", () => {
    expect(refreshRowOrderColumn("some_future_row_table")).toBe("created_at");
  });
});

describe("SupabaseHubStore.persistDocumentMutation write-order + receipt integrity (S3 B5/B6)", () => {
  // The live DB carries a circular FK pair on the document/revision tables:
  //   documents.current_revision_id      -> document_revisions(id)   [immediate, nullable]
  //   document_revisions.document_id     -> documents(id)            [immediate, NOT NULL]
  // Both constraints are non-deferrable, so a write must thread the needle:
  //   1. INSERT the document with current_revision_id = NULL (the revision-FK is satisfiable
  //      because it is nullable),
  //   2. INSERT the revision (its document_id FK is now satisfied),
  //   3. UPDATE the document's current_revision_id to point at the now-present revision.
  // The in-memory store has no FK engine, so this only manifests on live Postgres — these tests
  // pin the WRITE ORDER the store enqueues so the invariant is enforced deterministically.

  // Ordered, cross-table log of every durable write the store enqueues, plus optional
  // per-table failure injection. Records both `upsert` (most tables) and `insert`
  // (tool_call_receipts) because persistReceipt inserts.
  function makeOrderedWriteRecorder(options: { failTable?: string } = {}) {
    const writes: Array<{ table: string; op: "upsert" | "insert" | "update"; rows: Array<Record<string, unknown>> }> = [];
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const ownerId = "33333333-3333-4333-8333-333333333333";

    function makeBuilder(table: string) {
      const fail = options.failTable === table;
      let insertedRow: Record<string, unknown> | undefined;
      let writeError: { message: string } | null = null;
      // Scope/actor resolution reads workspaces/projects; everything else reads empty so the
      // receipt ledger lookup starts the durable chain fresh.
      const result = () => {
        if (writeError) return { data: null, error: writeError };
        if (insertedRow) return { data: insertedRow, error: null };
        if (table === "workspaces") return { data: { id: workspaceId, owner_id: ownerId, slug: "northwind" }, error: null };
        if (table === "projects") return { data: { id: projectId, owner_id: ownerId, slug: "serai" }, error: null };
        return { data: null, error: null };
      };
      const builder: Record<string, unknown> = {
        select: () => builder,
        delete: () => builder,
        eq: () => builder,
        is: () => builder,
        not: () => builder,
        in: () => Promise.resolve({ data: [], error: null }),
        order: () => builder,
        limit: () => builder,
        maybeSingle: () => Promise.resolve(result()),
        single: () => Promise.resolve(result()),
        insert: (row: Record<string, unknown> | Array<Record<string, unknown>>) => {
          const rows = Array.isArray(row) ? row : [row];
          insertedRow = rows.at(-1);
          writes.push({ table, op: "insert", rows });
          if (fail) writeError = { message: `${table} insert rejected (injected)` };
          return builder;
        },
        update: (row: Record<string, unknown>) => {
          writes.push({ table, op: "update", rows: [row] });
          if (fail) writeError = { message: `${table} update rejected (injected)` };
          return builder;
        },
        upsert: (row: Record<string, unknown> | Array<Record<string, unknown>>) => {
          const rows = Array.isArray(row) ? row : [row];
          insertedRow = rows.at(-1);
          writes.push({ table, op: "upsert", rows });
          if (fail) writeError = { message: `${table} upsert rejected (injected)` };
          return builder;
        },
        then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve(result()).then(onFulfilled, onRejected)
      };
      return builder;
    }

    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: {
        from: (table: string) => makeBuilder(table),
        rpc: createResourceVersionRpcHandler()
      } as unknown as SupabaseClient
    });
    return { store, writes };
  }

  describe("A84: worklog receipts settle to executed, voided when the durable row fails", () => {
    const appendWorklog = (store: SupabaseHubStore) => store.createWorklogEntry({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      kind: "decision",
      title: "Settle worklog receipts after commit",
      summary: "An executed audit marker must never race ahead of its durable worklog row.",
      now: "2026-08-11T21:00:00.000Z",
      recordedAt: "2026-08-11T21:00:00.000Z"
    });

    const worklogReceiptRows = (
      writes: Array<{ table: string; rows: Array<Record<string, unknown>> }>
    ) => writes
      .filter((write) => write.table === "tool_call_receipts")
      .flatMap((write) => write.rows)
      .filter((row) => row.tool_name === "hub_append_worklog");

    it("returns and persists an executed receipt after a successful worklog append", async () => {
      const { store, writes } = makeOrderedWriteRecorder();
      const result = appendWorklog(store);

      await store.flush();

      expect(result.receipt).toMatchObject({
        toolName: "hub_append_worklog",
        status: "executed",
        completedAt: expect.any(String)
      });
      expect(worklogReceiptRows(writes)).toEqual([
        expect.objectContaining({ id: result.receipt.id, status: "executed" })
      ]);
    });

    // The settled receipt is appended eagerly, so deferred honesty comes from the canonical
    // enqueueReceiptVoidOnFailure seam: a failed worklog insert must leave the WORM ledger
    // self-attesting via a chained status="failed" void receipt, not a silent success claim.
    it("voids the settled receipt and surfaces the exact error when the durable append fails", async () => {
      const { store, writes } = makeOrderedWriteRecorder({ failTable: "worklog_entries" });
      const result = appendWorklog(store);

      await expect(store.flush()).rejects.toThrow(
        /worklog_entries insert failed: worklog_entries insert rejected \(injected\)/
      );

      const rows = worklogReceiptRows(writes);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ id: result.receipt.id, status: "executed" });
      // The void lands AFTER the orphan it voids, carries a distinct id, and names both the
      // voided receipt and the reason — so the ledger cannot read as an unqualified success.
      expect(rows[1]).toMatchObject({ status: "failed" });
      expect(rows[1]?.id).not.toBe(result.receipt.id);
      expect(rows[1]?.metadata).toMatchObject({
        voids: result.receipt.id,
        voidReason: "worklog-append-durable-write-failed"
      });
      const voided = store.snapshot().receipts.filter(
        (receipt) => receipt.metadata?.voids === result.receipt.id
      );
      expect(voided).toHaveLength(1);
      expect(voided[0]?.status).toBe("failed");
    });

    it("settles the returned receipt synchronously and still persists the row before it", async () => {
      const { store, writes } = makeOrderedWriteRecorder();
      const result = appendWorklog(store);

      // A84 fix #3: CLI (`hub log --json`) and the MCP worklog tool serialize this object as-is,
      // so it must already read `executed` at return time — identical to InMemoryHubStore.
      expect(result.receipt).toMatchObject({ status: "executed", completedAt: expect.any(String) });
      expect(store.snapshot().receipts.some((receipt) => receipt.id === result.receipt.id)).toBe(true);
      // Settling synchronously must not pull the durable writes forward: nothing has hit the
      // wire yet, so the row-before-receipt order below is still decided by the flush queue.
      expect(writes).toHaveLength(0);

      await store.flush();

      const rowIndex = writes.findIndex((write) => write.table === "worklog_entries");
      const receiptIndex = writes.findIndex((write) =>
        write.table === "tool_call_receipts"
        && write.rows.some((row) => row.id === result.receipt.id && row.status === "executed")
      );
      expect(rowIndex).toBeGreaterThanOrEqual(0);
      expect(receiptIndex).toBeGreaterThan(rowIndex);
    });
  });

  function documentWrites(writes: Array<{ table: string; rows: Array<Record<string, unknown>> }>) {
    return writes.filter((w) => w.table === "documents");
  }
  function firstRevisionWriteIndex(writes: Array<{ table: string }>) {
    return writes.findIndex((w) => w.table === "document_revisions");
  }

  describe("B5: the document is never durably written with a current_revision_id the revision row lacks", () => {
    it("writes the document with current_revision_id = NULL before any revision exists", async () => {
      const { store, writes } = makeOrderedWriteRecorder();
      store.upsertDocument({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        path: "docs/b5-create.md",
        title: "B5 create",
        content: "FK-ordering regression."
      });
      await store.flush();

      const docWrites = documentWrites(writes);
      expect(docWrites.length).toBeGreaterThanOrEqual(2);
      // FIRST documents write must carry a null current_revision_id (no revision exists yet).
      expect(docWrites[0]!.rows[0]!.current_revision_id ?? null).toBeNull();
    });

    it("durably writes the revision row before any document write that references it", async () => {
      const { store, writes } = makeOrderedWriteRecorder();
      store.upsertDocument({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        path: "docs/b5-order.md",
        title: "B5 order",
        content: "Revision must land before the pointer is set."
      });
      await store.flush();

      const revIndex = firstRevisionWriteIndex(writes);
      expect(revIndex).toBeGreaterThanOrEqual(0);
      // Every documents write that carries a NON-NULL current_revision_id must come AFTER the
      // revision row was written. On the buggy main this fails: the first documents write (with
      // the new revisionId already set) lands at index 0, before the revision at a later index.
      writes.forEach((write, index) => {
        if (write.table !== "documents") return;
        const pointer = write.rows[0]!.current_revision_id ?? null;
        if (pointer !== null) {
          expect(index).toBeGreaterThan(revIndex);
        }
      });
    });

    it("applies the same null-then-set ordering to every new-revision write verb", async () => {
      // create -> update -> edit-lines -> move -> restore -> archive all route through
      // persistDocumentMutation; each must satisfy the FK-safe ordering invariant.
      const { store, writes } = makeOrderedWriteRecorder();
      const created = store.upsertDocument({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        path: "docs/b5-verbs.md",
        title: "B5 verbs",
        content: "line one\nline two\nline three\n"
      });
      const documentId = created.document.id;
      store.upsertDocument({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        documentId,
        path: "docs/b5-verbs.md",
        title: "B5 verbs",
        content: "line one updated\nline two\nline three\n"
      });
      store.patchDocumentLines({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        documentId,
        startLine: 2,
        endLine: 2,
        replacementContent: "line two patched"
      });
      store.moveDocument({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        documentId,
        path: "docs/b5-verbs-moved.md"
      });
      store.restoreDocumentRevision({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        documentId,
        targetRevisionId: created.revision.id
      });
      store.archiveDocument({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        documentId
      });
      await store.flush();

      // For every non-null current_revision_id pointer ever written, the referenced revision id
      // must have been written by an EARLIER durable write.
      const revisionIdsByIndex = new Map<string, number>();
      writes.forEach((write, index) => {
        if (write.table !== "document_revisions") return;
        for (const row of write.rows) {
          const id = row.id as string | undefined;
          if (id && !revisionIdsByIndex.has(id)) revisionIdsByIndex.set(id, index);
        }
      });
      writes.forEach((write, index) => {
        if (write.table !== "documents") return;
        const pointer = (write.rows[0]!.current_revision_id ?? null) as string | null;
        if (pointer === null) return;
        const revWrittenAt = revisionIdsByIndex.get(pointer);
        expect(revWrittenAt, `revision ${pointer} must be written before documents write #${index}`).toBeDefined();
        expect(revWrittenAt!).toBeLessThan(index);
      });
    });
  });

  describe("B6: a failed durable document write is compensated by a chained void receipt", () => {
    // The success receipt persists FIRST because document_revisions.source_receipt_id is an
    // immediate FK onto tool_call_receipts(id) — the revision cannot land without it. So "no
    // orphan" is enforced by COMPENSATION: when a later durable write fails, the store appends a
    // chained status="failed" void receipt for the same tool, voiding the orphan in the WORM ledger.
    function createReceiptInserts(writes: Array<{ table: string; rows: Array<Record<string, unknown>> }>) {
      return writes
        .filter((w) => w.table === "tool_call_receipts")
        .flatMap((w) => w.rows)
        .filter((row) => String(row.tool_name ?? "") === "hub_create_document");
    }

    it("appends a status=failed void receipt voiding the orphan when the document write rejects", async () => {
      const { store, writes } = makeOrderedWriteRecorder({ failTable: "documents" });
      const created = store.upsertDocument({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        path: "docs/b6-orphan.md",
        title: "B6 orphan",
        content: "The orphan receipt must be voided on a failed write."
      });

      // The document write rejects; flush surfaces the underlying failure exactly once.
      await expect(store.flush()).rejects.toThrow(/documents (upsert|insert) rejected/);

      const createReceipts = createReceiptInserts(writes);
      // The orphan success receipt (executed) is present — the revision FK forced it to persist.
      const orphan = createReceipts.find((row) => row.status === "executed");
      expect(orphan, "the executed success receipt persisted before the failing write").toBeDefined();
      expect(String(orphan!.id)).toBe(created.receipt.id);
      // ...AND a chained void receipt voids it, so the ledger never silently asserts a non-existent doc.
      const voidReceipt = createReceipts.find((row) => row.status === "failed");
      expect(voidReceipt, "a status=failed void receipt must compensate the orphan").toBeDefined();
      expect((voidReceipt!.metadata as Record<string, unknown> | undefined)?.voids).toBe(created.receipt.id);
    });

    it("does NOT append a void receipt when the document write commits", async () => {
      const { store, writes } = makeOrderedWriteRecorder();
      store.upsertDocument({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        path: "docs/b6-ok.md",
        title: "B6 ok",
        content: "Happy path persists exactly one executed receipt and no void."
      });
      await store.flush();

      const createReceipts = createReceiptInserts(writes);
      expect(createReceipts.some((row) => row.status === "executed")).toBe(true);
      expect(createReceipts.some((row) => row.status === "failed")).toBe(false);
    });
  });
});

describe("SupabaseHubStore.importRecipe write-order (S5 B9 — circular recipe/version FK)", () => {
  // The live DB carries a circular FK pair on the recipe/version tables, identical in shape to B5:
  //   capability_recipes.current_version_id    -> capability_recipe_versions(id)  [immediate, nullable, set null]
  //   capability_recipe_versions.recipe_id     -> capability_recipes(id)          [immediate, NOT NULL, cascade]
  // Both constraints are non-deferrable. The shared importRecipeOnStore() appends the VERSION first
  // (recipe_id -> a recipe that doesn't exist yet) and the recipe already points at that version,
  // so on the live store BOTH immediate FKs fail and the workspace's recipe tables stay empty (the
  // B-S5-1 / B9 bug). The fix threads the needle the same way B5 does:
  //   1. UPSERT the recipe with current_version_id = NULL (its only pending FK is satisfiable),
  //   2. INSERT the version (its recipe_id FK target now exists),
  //   3. UPDATE the recipe's current_version_id to the now-present version.
  // The in-memory store has no FK engine, so this only manifests on live Postgres — this suite pins
  // the durable WRITE ORDER the store enqueues so the invariant is enforced deterministically.

  function manifest() {
    return {
      version: "serai.recipe.v1",
      title: "Loop Test S5 Recipe",
      description: "Round-trips a governed recipe import on the live store.",
      purpose: "Prove the circular recipe/version FK is threaded null-pointer-first.",
      params: [{ name: "branch", type: "string", required: true }],
      requiredTools: [{ name: "hub.get_context", required: true }],
      approvalPolicy: { mode: "inherit" },
      receiptPolicy: { mode: "standard", required: true },
      retryPolicy: { maxAttempts: 1 },
      targetSurfaces: ["codex", "cli"],
      steps: [{ id: "load", title: "Load context", type: "context" }]
    };
  }

  // Ordered, cross-table log of every durable write the store enqueues. Mirrors the B5 recorder so
  // we can assert the relative order of the capability_recipes / capability_recipe_versions writes.
  function makeOrderedWriteRecorder() {
    const writes: Array<{ table: string; op: "upsert" | "insert" | "update"; rows: Array<Record<string, unknown>> }> = [];
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const ownerId = "33333333-3333-4333-8333-333333333333";

    function makeBuilder(table: string) {
      let insertedRow: Record<string, unknown> | undefined;
      const result = () => {
        if (insertedRow) return { data: insertedRow, error: null };
        if (table === "workspaces") return { data: { id: workspaceId, owner_id: ownerId, slug: "northwind" }, error: null };
        if (table === "projects") return { data: { id: projectId, owner_id: ownerId, slug: "serai" }, error: null };
        return { data: null, error: null };
      };
      const builder: Record<string, unknown> = {
        select: () => builder,
        delete: () => builder,
        eq: () => builder,
        is: () => builder,
        not: () => builder,
        in: () => Promise.resolve({ data: [], error: null }),
        order: () => builder,
        limit: () => builder,
        maybeSingle: () => Promise.resolve(result()),
        single: () => Promise.resolve(result()),
        insert: (row: Record<string, unknown> | Array<Record<string, unknown>>) => {
          const rows = Array.isArray(row) ? row : [row];
          insertedRow = rows.at(-1);
          writes.push({ table, op: "insert", rows });
          return builder;
        },
        update: (row: Record<string, unknown>) => {
          writes.push({ table, op: "update", rows: [row] });
          return builder;
        },
        upsert: (row: Record<string, unknown> | Array<Record<string, unknown>>) => {
          const rows = Array.isArray(row) ? row : [row];
          insertedRow = rows.at(-1);
          writes.push({ table, op: "upsert", rows });
          return builder;
        },
        then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve(result()).then(onFulfilled, onRejected)
      };
      return builder;
    }

    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: {
        from: (table: string) => makeBuilder(table),
        rpc: createResourceVersionRpcHandler()
      } as unknown as SupabaseClient
    });
    return { store, writes };
  }

  function recipeWrites(writes: Array<{ table: string; rows: Array<Record<string, unknown>> }>) {
    return writes.filter((w) => w.table === "capability_recipes");
  }
  function firstVersionWriteIndex(writes: Array<{ table: string }>) {
    return writes.findIndex((w) => w.table === "capability_recipe_versions");
  }

  it("writes the recipe with current_version_id = NULL before any version row exists", async () => {
    const { store, writes } = makeOrderedWriteRecorder();
    store.importRecipe({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", manifest: manifest() });
    await store.flush();

    const recipeRows = recipeWrites(writes);
    // The threaded write is a 2-write recipe path (null pointer, then real pointer).
    expect(recipeRows.length).toBeGreaterThanOrEqual(2);
    // FIRST capability_recipes write must carry a null current_version_id (no version exists yet).
    // On buggy main this FAILS: the first (and only) recipe write already points at the version.
    expect(recipeRows[0]!.rows[0]!.current_version_id ?? null).toBeNull();
  });

  it("durably writes the version row before any recipe write that references it", async () => {
    const { store, writes } = makeOrderedWriteRecorder();
    store.importRecipe({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", manifest: manifest() });
    await store.flush();

    const versionIndex = firstVersionWriteIndex(writes);
    expect(versionIndex).toBeGreaterThanOrEqual(0);
    // Every capability_recipes write that carries a NON-NULL current_version_id must come AFTER the
    // version row was written. On buggy main this FAILS: the recipe (with the new versionId already
    // set) lands BEFORE the version, so its immediate current_version_id FK violates.
    writes.forEach((write, index) => {
      if (write.table !== "capability_recipes") return;
      const pointer = write.rows[0]!.current_version_id ?? null;
      if (pointer !== null) {
        expect(index).toBeGreaterThan(versionIndex);
      }
    });
  });

  it("resolves the final pointer: the last recipe write points at the version that was actually written", async () => {
    const { store, writes } = makeOrderedWriteRecorder();
    const result = store.importRecipe({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", manifest: manifest() });
    await store.flush();

    const versionIds = new Set(
      writes
        .filter((w) => w.table === "capability_recipe_versions")
        .flatMap((w) => w.rows)
        .map((row) => String(row.id))
    );
    const recipeRows = recipeWrites(writes);
    const finalPointer = recipeRows.at(-1)!.rows[0]!.current_version_id;
    // The recipe ends up pointing at the version that genuinely landed (and matches the import result).
    expect(finalPointer).toBeTruthy();
    expect(versionIds.has(String(finalPointer))).toBe(true);
    expect(String(finalPointer)).toBe(result.version.id);
    // And the in-memory dataset stays fully consistent (real pointer, not null).
    expect(store.snapshot().recipes.some((r) => r.id === result.recipe.id && r.currentVersionId === result.version.id)).toBe(true);
  });

  // Source-structure assertion (matching the sibling persistDocumentMutation scan): the enqueue
  // order can't be fully observed without the live DB stack, so we also pin the FK-safe ordering at
  // the source — recipe(null pointer) → version → recipe(real pointer) inside the importRecipe override.
  it("structurally pins the null-then-set ordering in the importRecipe override", () => {
    const source = storeEntrySource;
    const start = source.indexOf("importRecipe(input: RecipeImportInput): RecipeImportResult {");
    expect(start, "importRecipe override must exist").toBeGreaterThan(-1);
    const end = source.indexOf("planRecipeRun(input: RecipePlanRunInput)", start);
    expect(end).toBeGreaterThan(start);
    const body = source.slice(start, end);

    const nullPointer = body.indexOf("this.persistRecipe(recipe, { currentVersionId: null })");
    const version = body.indexOf("this.persistRecipeVersion(version)");
    const realPointer = body.indexOf("this.persistRecipe(recipe, { currentVersionId: version.id })");
    expect(nullPointer, "recipe-null-pointer persist must be present").toBeGreaterThan(-1);
    expect(version, "version persist must be present").toBeGreaterThan(-1);
    expect(realPointer, "recipe-real-pointer persist must be present").toBeGreaterThan(-1);
    // recipe(null) → version → recipe(real pointer).
    expect(nullPointer).toBeLessThan(version);
    expect(version).toBeLessThan(realPointer);
  });
});

describe("SupabaseHubStore.importAgentTemplate write-order (S? B12 — circular template/version FK)", () => {
  // The live DB carries a circular FK pair on the agent_template/version tables, identical in shape
  // to B5/B9:
  //   agent_templates.current_version_id    -> agent_template_versions(id)  [immediate, nullable, set null]
  //   agent_template_versions.template_id   -> agent_templates(id)          [immediate, NOT NULL, cascade]
  // Both constraints are non-deferrable. The shared importAgentTemplateOnStore() appends the VERSION
  // first (template_id -> a template that doesn't exist yet) and the template already points at that
  // version, so on the live store BOTH immediate FKs fail and the workspace's agent_template tables
  // stay empty (the B12 bug). The fix threads the needle the same way B5/B9 does:
  //   1. UPSERT the template with current_version_id = NULL (its only pending FK is satisfiable),
  //   2. INSERT the version (its template_id FK target now exists),
  //   3. UPDATE the template's current_version_id to the now-present version.
  // The in-memory store has no FK engine, so this only manifests on live Postgres — this suite pins
  // the durable WRITE ORDER the store enqueues so the invariant is enforced deterministically.

  function manifest() {
    return {
      version: "serai.template.v1",
      id: "loop-test-b12-template",
      templateVersion: "1.0.0",
      displayName: "Loop Test B12 Template",
      description: "Round-trips a governed agent-template import on the live store.",
      targetSurfaces: ["codex", "cli"]
    };
  }

  // Ordered, cross-table log of every durable write the store enqueues. Mirrors the B5/B9 recorder
  // so we can assert the relative order of the agent_templates / agent_template_versions writes.
  function makeOrderedWriteRecorder() {
    const writes: Array<{ table: string; op: "upsert" | "insert" | "update"; rows: Array<Record<string, unknown>> }> = [];
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const projectId = "22222222-2222-4222-8222-222222222222";
    const ownerId = "33333333-3333-4333-8333-333333333333";

    function makeBuilder(table: string) {
      let insertedRow: Record<string, unknown> | undefined;
      const result = () => {
        if (insertedRow) return { data: insertedRow, error: null };
        if (table === "workspaces") return { data: { id: workspaceId, owner_id: ownerId, slug: "northwind" }, error: null };
        if (table === "projects") return { data: { id: projectId, owner_id: ownerId, slug: "serai" }, error: null };
        return { data: null, error: null };
      };
      const builder: Record<string, unknown> = {
        select: () => builder,
        delete: () => builder,
        eq: () => builder,
        is: () => builder,
        not: () => builder,
        in: () => Promise.resolve({ data: [], error: null }),
        order: () => builder,
        limit: () => builder,
        maybeSingle: () => Promise.resolve(result()),
        single: () => Promise.resolve(result()),
        insert: (row: Record<string, unknown> | Array<Record<string, unknown>>) => {
          const rows = Array.isArray(row) ? row : [row];
          insertedRow = rows.at(-1);
          writes.push({ table, op: "insert", rows });
          return builder;
        },
        update: (row: Record<string, unknown>) => {
          writes.push({ table, op: "update", rows: [row] });
          return builder;
        },
        upsert: (row: Record<string, unknown> | Array<Record<string, unknown>>) => {
          const rows = Array.isArray(row) ? row : [row];
          insertedRow = rows.at(-1);
          writes.push({ table, op: "upsert", rows });
          return builder;
        },
        then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve(result()).then(onFulfilled, onRejected)
      };
      return builder;
    }

    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: {
        from: (table: string) => makeBuilder(table),
        rpc: createResourceVersionRpcHandler()
      } as unknown as SupabaseClient
    });
    return { store, writes };
  }

  function templateWrites(writes: Array<{ table: string; rows: Array<Record<string, unknown>> }>) {
    return writes.filter((w) => w.table === "agent_templates");
  }
  function firstVersionWriteIndex(writes: Array<{ table: string }>) {
    return writes.findIndex((w) => w.table === "agent_template_versions");
  }

  it("writes the template with current_version_id = NULL before any version row exists", async () => {
    const { store, writes } = makeOrderedWriteRecorder();
    store.importAgentTemplate({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", manifest: manifest() });
    await store.flush();

    const templateRows = templateWrites(writes);
    // The threaded write is a 2-write template path (null pointer, then real pointer).
    expect(templateRows.length).toBeGreaterThanOrEqual(2);
    // FIRST agent_templates write must carry a null current_version_id (no version exists yet).
    // On buggy main this FAILS: the first (and only) template write already points at the version.
    expect(templateRows[0]!.rows[0]!.current_version_id ?? null).toBeNull();
  });

  it("durably writes the version row before any template write that references it", async () => {
    const { store, writes } = makeOrderedWriteRecorder();
    store.importAgentTemplate({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", manifest: manifest() });
    await store.flush();

    const versionIndex = firstVersionWriteIndex(writes);
    expect(versionIndex).toBeGreaterThanOrEqual(0);
    // Every agent_templates write that carries a NON-NULL current_version_id must come AFTER the
    // version row was written. On buggy main this FAILS: the template (with the new versionId already
    // set) lands BEFORE the version, so its immediate current_version_id FK violates.
    writes.forEach((write, index) => {
      if (write.table !== "agent_templates") return;
      const pointer = write.rows[0]!.current_version_id ?? null;
      if (pointer !== null) {
        expect(index).toBeGreaterThan(versionIndex);
      }
    });
  });

  it("resolves the final pointer: the last template write points at the version that was actually written", async () => {
    const { store, writes } = makeOrderedWriteRecorder();
    const result = store.importAgentTemplate({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", manifest: manifest() });
    await store.flush();

    const versionIds = new Set(
      writes
        .filter((w) => w.table === "agent_template_versions")
        .flatMap((w) => w.rows)
        .map((row) => String(row.id))
    );
    const templateRows = templateWrites(writes);
    const finalPointer = templateRows.at(-1)!.rows[0]!.current_version_id;
    // The template ends up pointing at the version that genuinely landed (and matches the import result).
    expect(finalPointer).toBeTruthy();
    expect(versionIds.has(String(finalPointer))).toBe(true);
    expect(String(finalPointer)).toBe(result.version.id);
    // And the in-memory dataset stays fully consistent (real pointer, not null).
    expect(store.snapshot().agentTemplates.some((t) => t.id === result.template.id && t.currentVersionId === result.version.id)).toBe(true);
  });

  // Source-structure assertion (matching the sibling persistDocumentMutation / importRecipe scans):
  // the enqueue order can't be fully observed without the live DB stack, so we also pin the FK-safe
  // ordering at the source — template(null pointer) → version → template(real pointer) inside the
  // importAgentTemplate override.
  it("structurally pins the null-then-set ordering in the importAgentTemplate override", () => {
    const source = storeEntrySource;
    const start = source.indexOf("importAgentTemplate(input: AgentTemplateImportInput): AgentTemplateImportResult {");
    expect(start, "importAgentTemplate override must exist").toBeGreaterThan(-1);
    const end = source.indexOf("planAgentTemplateInstall(input: AgentTemplatePlanInstallInput)", start);
    expect(end).toBeGreaterThan(start);
    const body = source.slice(start, end);

    const nullPointer = body.indexOf("this.persistAgentTemplate(template, { currentVersionId: null })");
    const version = body.indexOf("this.persistAgentTemplateVersion(version)");
    const realPointer = body.indexOf("this.persistAgentTemplate(template, { currentVersionId: version.id })");
    expect(nullPointer, "template-null-pointer persist must be present").toBeGreaterThan(-1);
    expect(version, "version persist must be present").toBeGreaterThan(-1);
    expect(realPointer, "template-real-pointer persist must be present").toBeGreaterThan(-1);
    // template(null) → version → template(real pointer).
    expect(nullPointer).toBeLessThan(version);
    expect(version).toBeLessThan(realPointer);
  });
});

describe("SupabaseHubStore tool_invocation_sagas final receipt id durability (R01-wire recovery)", () => {
  // Regression: the saga's finalReceiptId is PRE-ALLOCATED before the side effect (and thus before
  // the tool_call_receipts row exists). It must persist durably so recoverOutbox() can finalize and
  // consume the approval on the SAME id after a crash. Modelled as an FK to tool_call_receipts(id),
  // persist had to null it pre-finalize (FK would reject), and hydration masked the null with the
  // saga id — so recovery consumed the approval under the wrong id while marking the saga finalized.
  // The FK was dropped (20260620000200) and persist now stores the pre-allocated id as-is.
  function capturingStore() {
    const rows = new Map<string, Array<Record<string, unknown>>>();
    const tableRows = (table: string) => {
      let value = rows.get(table);
      if (!value) {
        value = [];
        rows.set(table, value);
      }
      return value;
    };
    function makeBuilder(table: string) {
      let single = false;
      const result = () => {
        if (table === "workspaces") {
          return { data: { id: "ws_demo", owner_id: "00000000-0000-4000-8000-0000000000ff", slug: "demo" }, error: null };
        }
        return { data: single ? null : [], error: null };
      };
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        order: () => builder,
        limit: () => builder,
        maybeSingle: () => {
          single = true;
          return builder;
        },
        upsert: (row: Record<string, unknown>) => {
          tableRows(table).push(row);
          return Promise.resolve({ error: null });
        },
        then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve(result()).then(onFulfilled, onRejected)
      };
      return builder;
    }
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: { from: (table: string) => makeBuilder(table) } as unknown as SupabaseClient
    });
    return { store, tableRows };
  }

  function pendingRecord(): ToolInvocationOutboxRecord {
    return {
      id: "11111111-1111-4111-8111-111111111111",
      workspaceId: "ws_demo",
      scope: "global",
      actorId: "agent_echo",
      toolName: "github.create_issue",
      provider: "composio",
      inputHash: "deadbeefdeadbeefdeadbeefdeadbeef",
      idempotent: false,
      // pre-allocated final receipt id — NO tool_call_receipts row exists for it yet
      finalReceiptId: "22222222-2222-4222-8222-222222222222",
      approvalId: "33333333-3333-4333-8333-333333333333",
      state: "pending_effect",
      attemptCount: 1,
      createdAt: "2026-06-20T00:00:00.000Z",
      updatedAt: "2026-06-20T00:00:00.000Z"
    };
  }

  it("persists the pre-allocated finalReceiptId durably before its receipt exists", async () => {
    const { store, tableRows } = capturingStore();
    const record = pendingRecord();
    store.appendToolInvocationOutboxRecord(record);
    await store.flush();

    const row = tableRows("tool_invocation_sagas").at(-1);
    expect(row, "saga row must be upserted").toBeDefined();
    // The bug stored null here (FK to a not-yet-existent receipt), losing the id recovery needs.
    expect(row!.final_receipt_id).toBe(record.finalReceiptId);
    expect(row!.final_receipt_id).not.toBeNull();
    // And it must NOT collapse to the saga's own id (the old hydration fallback's wrong value).
    expect(row!.final_receipt_id).not.toBe(row!.id);
  });

  it("round-trips finalReceiptId through hydration without masking it as the saga id", () => {
    const row: Record<string, unknown> = {
      id: "11111111-1111-4111-8111-111111111111",
      workspace_id: "ws_demo",
      owner_id: "00000000-0000-4000-8000-0000000000ff",
      scope: "global",
      project_id: null,
      actor_id: "00000000-0000-4000-8000-0000000000a1",
      session_id: null,
      tool_name: "github.create_issue",
      provider: "composio",
      input_hash: "deadbeefdeadbeefdeadbeefdeadbeef",
      idempotent: false,
      final_receipt_id: "22222222-2222-4222-8222-222222222222",
      approval_id: null,
      provider_idempotency_key: null,
      provider_trace_id: null,
      output_hash: null,
      state: "effect_observed",
      attempt_count: 1,
      last_error: null,
      created_at: "2026-06-20T00:00:00.000Z",
      updated_at: "2026-06-20T00:00:00.000Z"
    };
    const mapped = mapToolInvocationOutboxRow(row);
    expect(mapped.finalReceiptId).toBe("22222222-2222-4222-8222-222222222222");
    expect(mapped.finalReceiptId).not.toBe(mapped.id);
  });

  it("maps legacy missing finalReceiptId saga rows to manual recovery instead of aliasing silently", () => {
    const row: Record<string, unknown> = {
      id: "11111111-1111-4111-8111-111111111111",
      workspace_id: "ws_demo",
      owner_id: "00000000-0000-4000-8000-0000000000ff",
      scope: "global",
      project_id: null,
      actor_id: "00000000-0000-4000-8000-0000000000a1",
      session_id: null,
      tool_name: "github.create_issue",
      provider: "composio",
      input_hash: "deadbeefdeadbeefdeadbeefdeadbeef",
      idempotent: false,
      final_receipt_id: null,
      approval_id: null,
      provider_idempotency_key: null,
      provider_trace_id: null,
      output_hash: null,
      state: "effect_observed",
      attempt_count: 1,
      last_error: null,
      created_at: "2026-06-20T00:00:00.000Z",
      updated_at: "2026-06-20T00:00:00.000Z"
    };
    const mapped = mapToolInvocationOutboxRow(row);
    expect(mapped.finalReceiptId).toBe("11111111-1111-4111-8111-111111111111");
    expect(mapped.state).toBe("needs_manual");
    expect(mapped.lastError).toMatch(/missing final_receipt_id/);
  });
});
