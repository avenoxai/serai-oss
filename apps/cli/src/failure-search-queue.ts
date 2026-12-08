import {
  appendFailureSearchOutboxRecord,
  isFailurePostToolEvent,
  type HookEvaluationInput
} from "@serai/core/hook";
import { resolveSeraiCacheDir } from "./agent-config.js";

export interface HookMem0FailureSearchEffectiveConfig {
  mode: "local-queue" | "remote-debug";
  source: "default" | "environment";
  valid: boolean;
  remoteSearchTimeoutMs?: number;
  validation: "accepted" | "invalid-defaulted-local";
}

export function resolveHookMem0FailureSearchConfig(
  env: NodeJS.ProcessEnv = process.env
): HookMem0FailureSearchEffectiveConfig {
  const raw = env.SERAI_HOOK_MEM0_FAILURE_SEARCH;
  if (raw === undefined || raw.trim() === "") {
    return {
      mode: "local-queue",
      source: "default",
      valid: true,
      validation: "accepted"
    };
  }
  const normalized = raw.trim();
  if (normalized === "1") {
    return {
      mode: "remote-debug",
      source: "environment",
      valid: true,
      remoteSearchTimeoutMs: 1500,
      validation: "accepted"
    };
  }
  if (normalized === "0") {
    return {
      mode: "local-queue",
      source: "environment",
      valid: true,
      validation: "accepted"
    };
  }
  return {
    mode: "local-queue",
    source: "environment",
    valid: false,
    validation: "invalid-defaulted-local"
  };
}

export function hookMem0FailureSearchDebugEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveHookMem0FailureSearchConfig(env).mode === "remote-debug";
}

export function enqueueFailureSearchSignature(input: HookEvaluationInput, startDir = process.cwd()): void {
  if (!isFailurePostToolEvent(input)) return;
  if (!input.actorId || !input.toolName) return;
  const cacheDir = resolveSeraiCacheDir(startDir);
  if (!cacheDir) return;
  appendFailureSearchOutboxRecord(cacheDir, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    toolName: input.toolName,
    task: input.task
  });
}

export function enqueueFailureSearchSignatureBestEffort(input: HookEvaluationInput, startDir = process.cwd()): void {
  try {
    enqueueFailureSearchSignature(input, startDir);
  } catch {
    // The queue is an async enrichment hint. A hook must never fail because it
    // could not enqueue optional future semantic search work.
  }
}
