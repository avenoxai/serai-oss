import { applyRepositoryStoreAuthority } from "./local-authority.js";
import { createEmptyDataset } from "./empty-dataset.js";
import { planRuntimeStore, runtimeStoreFactsFromEnv, type RuntimeStorePlan } from "../decisions/runtime-store.js";
import type { HubDataset } from "../types.js";
import type { HubStore } from "./contract.js";
import type { RuntimeStoreExtras, RuntimeStoreOptions } from "./runtime-types.js";

export type DeploymentConcurrency = "single-process" | "local-multiprocess" | "multi-instance";

// Accept captured environment facts without requiring host augmentations such as Next.js NODE_ENV.
type DeploymentConcurrencyEnvironment = Readonly<Record<string, string | undefined>>;

export function resolveDeploymentConcurrency(store: HubStore, env: DeploymentConcurrencyEnvironment = process.env): DeploymentConcurrency {
  const explicit = env.SERAI_DEPLOYMENT_CONCURRENCY?.trim();
  if (explicit) {
    if (explicit === "single-process" || explicit === "local-multiprocess" || explicit === "multi-instance") return explicit;
    throw new Error(`Invalid SERAI_DEPLOYMENT_CONCURRENCY=${explicit}; expected single-process, local-multiprocess, or multi-instance.`);
  }
  if (store.capabilities.approvalReservationAtomicity === "durable-global-linearizable") return "multi-instance";
  if (store.capabilities.approvalReservationAtomicity === "local-file-linearizable") return "local-multiprocess";
  return "single-process";
}

export function assertApprovalReservationCapability(store: HubStore, mode: DeploymentConcurrency): void {
  const level = store.capabilities.approvalReservationAtomicity;
  if (mode === "multi-instance" && level !== "durable-global-linearizable") {
    throw new Error(`Serai ${mode} requires durable-global one-time approval reservation; ${store.capabilities.backendKind} provides ${level}.`);
  }
  if (mode === "local-multiprocess" && level === "process-local") {
    throw new Error(`Serai ${mode} requires file or durable CAS for one-time approvals; ${store.capabilities.backendKind} provides ${level}.`);
  }
}

export interface PreparedRuntimeStore {
  dataset: HubDataset;
  plan: RuntimeStorePlan;
  options: RuntimeStoreOptions;
  concurrencyEnv: DeploymentConcurrencyEnvironment;
}

/** Resolve authority before any provider import, then take the invocation's selection facts. */
export function prepareRuntimeStore(seed: HubDataset | undefined, options: RuntimeStoreOptions): PreparedRuntimeStore {
  if (typeof process !== "undefined" && options.repositoryRoot) applyRepositoryStoreAuthority(options.repositoryRoot);
  const dataset = seed ?? createEmptyDataset();
  const env = typeof process === "undefined" ? undefined : process.env;
  const plan = planRuntimeStore(runtimeStoreFactsFromEnv(env, { mirrorDir: options.mirrorDir }));
  // Read only the chosen backend's options. An unselected provider may expose lazy getters.
  const constructionOptions: RuntimeStoreOptions = {};
  if (plan.backend === "supabase") constructionOptions.supabaseClient = options.supabaseClient;
  if (plan.backend === "mirror") constructionOptions.mirrorSnapshot = { ...options.mirrorSnapshot };
  return {
    dataset,
    plan,
    options: constructionOptions,
    concurrencyEnv: { SERAI_DEPLOYMENT_CONCURRENCY: env?.SERAI_DEPLOYMENT_CONCURRENCY }
  };
}

/** Preserve the established order: construct the selected backend, then check concurrency. */
function finishRuntimeStore(store: HubStore, env: DeploymentConcurrencyEnvironment): RuntimeStoreExtras {
  assertApprovalReservationCapability(store, resolveDeploymentConcurrency(store, env));
  return store;
}

type RuntimeBackendModule =
  | Pick<typeof import("./in-memory.js"), "InMemoryHubStore">
  | Pick<typeof import("./jsonl.js"), "JsonlHubStore">
  | Pick<typeof import("./sqlite.js"), "SqliteHubStore">
  | Pick<typeof import("./mirror.js"), "MirrorSnapshotStore">
  | Pick<typeof import("./runtime-supabase.js"), "createSupabaseRuntimeStore">;

/** One constructor/options contract, used by both synchronous and lazy module loading. */
export function constructPreparedRuntimeStore(prepared: PreparedRuntimeStore, backend: RuntimeBackendModule): RuntimeStoreExtras {
  const { dataset, plan, options, concurrencyEnv } = prepared;
  let store: HubStore;
  if (plan.backend === "in-memory" && "InMemoryHubStore" in backend) {
    store = new backend.InMemoryHubStore(dataset, { clone: false });
  } else if (plan.backend === "jsonl" && "JsonlHubStore" in backend) {
    store = new backend.JsonlHubStore(dataset, plan.path, { clone: false });
  } else if (plan.backend === "sqlite" && "SqliteHubStore" in backend) {
    store = new backend.SqliteHubStore(dataset, plan.path, { clone: false, createIfMissing: plan.createIfMissing });
  } else if (plan.backend === "mirror" && "MirrorSnapshotStore" in backend) {
    store = new backend.MirrorSnapshotStore(dataset, plan.directory, { ...options.mirrorSnapshot, clone: false });
  } else if (plan.backend === "supabase" && "createSupabaseRuntimeStore" in backend) {
    store = backend.createSupabaseRuntimeStore(dataset, options);
  } else {
    throw new Error(`Loaded runtime backend does not match ${plan.backend} plan.`);
  }
  return finishRuntimeStore(store, concurrencyEnv);
}
