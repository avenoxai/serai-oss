import type { HookEventRecord, ToolCallReceipt } from "@serai/core";

export interface DoctorNotice {
  code: "mirror_cache_unresolved" | "harness_config_write" | "claude_native_asks_bypassed";
  detail: string;
  remediation: string;
}

const MIRROR_CACHE_DETAIL = "SERAI_STORE_MODE=mirror is set, but no project cache directory resolves here, so hooks cannot use the local mirror and run against another store.";
const MIRROR_CACHE_REMEDIATION = "Run `hub connect` in this repository, enable the context cache, or unset SERAI_STORE_MODE.";
const HARNESS_CONFIG_DETAIL = "A Claude Code Stop event in the last 7 days recorded a harness configuration write.";

/** How far back a stamped Stop event still counts; the same 7-day window as the hook-latency table. */
const DOCTOR_HARNESS_CONFIG_NOTICE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const HARNESS_CONFIG_REMEDIATION = "Review the surface wiring and the originating session before changing harness configuration.";

/** Read-only, operator-facing diagnostics that must never be emitted by a hook. */
export function buildDoctorNotices(input: {
  env: NodeJS.ProcessEnv;
  cacheDir: string | undefined;
  hookEvents: readonly HookEventRecord[];
  receipts?: readonly ToolCallReceipt[];
  workspaceId: string;
  projectId?: string;
  actorId?: string;
  surfaces: readonly string[];
  nowMs?: number;
}): DoctorNotice[] {
  const nowMs = input.nowMs ?? Date.now();
  const notices: DoctorNotice[] = [];
  if (input.actorId && input.surfaces.includes("claude-code") && input.receipts?.some((receipt) => {
    const hook = receipt.metadata?.hook;
    const harness = receipt.metadata?.harness;
    return receipt.workspaceId === input.workspaceId && receipt.actorId === input.actorId
      && (!receipt.projectId || receipt.projectId === input.projectId)
      && withinNoticeWindow(receipt.startedAt, nowMs)
      && hook !== null && typeof hook === "object" && !Array.isArray(hook)
      && (hook as Record<string, unknown>).surface === "claude-code"
      && (hook as Record<string, unknown>).eventName === "PreToolUse"
      && harness !== null && typeof harness === "object" && !Array.isArray(harness)
      && (harness as Record<string, unknown>).permissionMode === "bypassPermissions";
  })) {
    notices.push({
      code: "claude_native_asks_bypassed",
      detail: "A Claude Code PreToolUse receipt in the last 7 days reported bypassPermissions. Native tool asks may be bypassed by that permission mode.",
      remediation: "Review Claude Code permission mode before relying on native approval prompts; use governed hub calls for policy and approval enforcement."
    });
  }
  if (input.env.SERAI_STORE_MODE === "mirror" && input.cacheDir === undefined) {
    notices.push({
      code: "mirror_cache_unresolved",
      detail: MIRROR_CACHE_DETAIL,
      remediation: MIRROR_CACHE_REMEDIATION
    });
  }

  if (input.actorId && input.hookEvents.some((event) =>
    event.workspaceId === input.workspaceId
    && event.actorId === input.actorId
    && event.eventName === "Stop"
    && withinNoticeWindow(event.createdAt, nowMs)
    && input.surfaces.includes(event.surface)
    && (!event.projectId || event.projectId === input.projectId)
    && typeof event.metadata?.harnessConfigWriteNotice === "string"
    && event.metadata.harnessConfigWriteNotice.trim().length > 0
  )) {
    notices.push({
      code: "harness_config_write",
      detail: HARNESS_CONFIG_DETAIL,
      remediation: HARNESS_CONFIG_REMEDIATION
    });
  }
  return notices;
}

function withinNoticeWindow(createdAt: string, nowMs: number): boolean {
  const atMs = Date.parse(createdAt);
  return Number.isFinite(atMs) && atMs <= nowMs && nowMs - atMs <= DOCTOR_HARNESS_CONFIG_NOTICE_WINDOW_MS;
}
