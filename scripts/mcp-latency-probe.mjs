#!/usr/bin/env node

import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

// The workspace root deliberately does not depend on the MCP SDK. Resolve the
// package through the owning app so this probe follows its exact locked version.
const mcpRequire = createRequire(new URL("../apps/mcp-server/package.json", import.meta.url));
const importMcpSdk = (specifier) => import(pathToFileURL(mcpRequire.resolve(specifier)).href);
const [{ Client }, { StdioClientTransport }, { CallToolResultSchema }] = await Promise.all([
  importMcpSdk("@modelcontextprotocol/sdk/client/index.js"),
  importMcpSdk("@modelcontextprotocol/sdk/client/stdio.js"),
  importMcpSdk("@modelcontextprotocol/sdk/types.js")
]);

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const envFile = resolve(repoRoot, ".env");
const surface = "codex";

function elapsedMs(startedAt) {
  return Math.round((performance.now() - startedAt) * 100) / 100;
}

async function timedCall(client, name, args = {}) {
  const startedAt = performance.now();
  const response = await client.callTool({ name, arguments: args });
  return { elapsedMs: elapsedMs(startedAt), response };
}

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [
    `--env-file-if-exists=${envFile}`,
    resolve(repoRoot, "apps/cli/bin/dev-hook.mjs"),
    "mcp",
    "serve"
  ],
  cwd: repoRoot,
  env: { ...process.env, SERAI_MCP_SURFACE: surface },
  stderr: "inherit"
});
const client = new Client(
  { name: "serai-mcp-latency-probe", version: "1.0.0" },
  { capabilities: {} }
);

try {
  await client.connect(transport);

  const sessionStart = await timedCall(client, "hub_session_start", {
    surface,
    task: "Measure MCP stdio hydration latency"
  });
  await timedCall(client, "hub_load_tools", { domain: "tools" });

  const listTools = await timedCall(client, "hub_list_tools", { surface });
  const activeMode = await timedCall(client, "hub_get_active_mode", { surface });
  const contextFrame = await timedCall(client, "hub_get_context_frame", {
    surface,
    task: "Measure MCP stdio hydration latency",
    purpose: "boot"
  });

  const controller = new AbortController();
  const cancelledCall = client.callTool(
    { name: "hub_list_tools", arguments: { surface } },
    CallToolResultSchema,
    { signal: controller.signal }
  );
  // The SDK intentionally drops both response legs after cancellation. Attach a
  // rejection handler immediately, but never await this promise: awaiting it can
  // hang the probe forever on SDK/server combinations that emit no terminal frame.
  void cancelledCall.catch(() => undefined);
  controller.abort("latency-probe-cancelled");

  const cancelPenaltyStartedAt = performance.now();
  await client.callTool({ name: "hub_get_active_mode", arguments: { surface } });
  const cancelPenaltyMs = elapsedMs(cancelPenaltyStartedAt);

  process.stdout.write(`${JSON.stringify({
    kind: "serai-mcp-latency-probe.v1",
    measuredAt: new Date().toISOString(),
    target: {
      hub_session_start_ms: sessionStart.elapsedMs,
      hub_list_tools_ms: listTools.elapsedMs,
      hub_get_active_mode_ms: activeMode.elapsedMs,
      cancelPenaltyMs
    },
    nonTarget: {
      hub_get_context_frame_ms: contextFrame.elapsedMs,
      reason: "Its in-handler full context refresh is outside CD-2's hydration seam."
    }
  }, null, 2)}\n`);
} finally {
  await client.close().catch(() => undefined);
}
