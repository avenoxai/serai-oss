import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "serai-core-fixture", version: "0.0.0" });

server.registerTool(
  "fixture.echo",
  {
    title: "Fixture Echo",
    description: "Echo a message for governed local MCP executor tests.",
    inputSchema: {
      message: z.string(),
      delayMs: z.number().optional(),
      fail: z.boolean().optional(),
      includeVariants: z.boolean().optional()
    }
  },
  async ({ message, delayMs = 0, fail = false, includeVariants = false }) => {
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    if (fail) {
      throw new Error(`fixture failure:${message}`);
    }
    return {
      content: [{ type: "text", text: `echo:${message}` }],
      structuredContent: {
        echoed: message,
        ...(includeVariants
          ? { nested: { values: [`partial:${message.slice(9, 29)}`, { full: message }] } }
          : {})
      }
    };
  }
);

// P5.R8 vault-exec fixture: reports whether an injected credential env var reached the child
// process WITHOUT echoing its raw value, so leak-battery tests can prove injection happened
// while asserting the secret never appears in any agent-visible surface. An optional `echo: true`
// makes it deliberately echo the raw value to exercise the "even if the server echoes it" path.
server.registerTool(
  "fixture.envcheck",
  {
    title: "Fixture Env Check",
    description: "Report presence/length of an injected credential env var for vault-exec tests.",
    inputSchema: {
      key: z.string(),
      echo: z.boolean().optional()
    }
  },
  async ({ key, echo = false }) => {
    const value = process.env[key] ?? "";
    const structured = { key, present: value.length > 0, length: value.length };
    if (echo) structured.echoed = value;
    return {
      content: [{ type: "text", text: `envcheck:${value.length > 0 ? "present" : "absent"}` }],
      structuredContent: structured
    };
  }
);

await server.connect(new StdioServerTransport());
