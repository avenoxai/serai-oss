import { appendFileSync, existsSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// Only the supervisor chooses the disposable effects directory at launch.
const effectsDir = realpathSync(process.argv[2]);
if (!statSync(effectsDir).isDirectory()) throw new Error("Fixture effects directory is required.");
const server = new McpServer({ name: "serai-effect-fixture", version: "1.0.0" });
// A killed requesting MCP process closes the pipe. Do not strand a held fixture.
process.stdin.once("end", () => process.exit(0));
server.registerTool("fixture.effect", {
  description: "Append one harmless marker for approval/replay contract tests.",
  inputSchema: {
    effectId: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    mode: z.enum(["success", "controlled-effect", "hold-before-effect", "hold-after-effect"]).default("success")
  }
}, async ({ effectId, mode }) => {
  appendFileSync(join(effectsDir, "started.jsonl"), `${JSON.stringify({ effectId, pid: process.pid })}\n`, { mode: 0o600 });
  if (mode === "hold-before-effect") await new Promise(() => {});
  if (mode === "controlled-effect") {
    while (!existsSync(join(effectsDir, `${effectId}.release`))) await new Promise(resolve => setTimeout(resolve, 20));
  }
  appendFileSync(join(effectsDir, "effects.jsonl"), `${JSON.stringify({ effectId, pid: process.pid })}\n`, { mode: 0o600 });
  if (mode === "hold-after-effect") await new Promise(() => {});
  return { content: [{ type: "text", text: "effect recorded" }], structuredContent: { effectId, recorded: true } };
});
await server.connect(new StdioServerTransport());
