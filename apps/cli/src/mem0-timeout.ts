// Thin compat re-export. The mem0 deadline policy + strict env parsing moved to @serai/core
// (packages/core/src/mem0-host.ts, ctx-audit-v1 P2) so the CLI and MCP share one source instead
// of two diverged copies. Kept as a module so existing import sites (and mem0-timeout.test.ts)
// keep compiling against "./mem0-timeout.js".
export {
  MEM0_CONTEXT_TIMEOUT_MS,
  MEM0_BOOT_TIMEOUT_DEFAULT_MS,
  mem0BootTimeoutMs,
  mem0DeadlineForFramePurpose
} from "@serai/core";
