// Keep the Node process/stdin initialization previously supplied by SDK stdio
// eager, while the SDK clients themselves remain behind the async facade.
import "node:process";
import type { StdioServerParameters } from "./mcp-client-sdk.js";
import {
  registerMcpConnectionAdapter,
  McpStdioHostAllowlistError,
  scrubExecutorEgressError,
  scrubExecutorEgressValue,
  validateMcpRuntimeDescriptor,
  type McpConnection,
  type McpConnectionAdapter,
  type McpConnectionAdapterInput,
  type McpDiscoveredTool
} from "@serai/core";

let mcpClientSdkPromise: Promise<typeof import("./mcp-client-sdk.js")> | undefined;

function loadMcpClientSdk() {
  return mcpClientSdkPromise ??= import("./mcp-client-sdk.js");
}

export interface McpSdkClientSession {
  listTools(): Promise<{ tools: McpDiscoveredTool[] }>;
  callTool(toolName: string, args: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}

export interface McpClientAdapterOptions {
  openClient?: (connection: McpConnection, resolvedCredential?: string) => Promise<McpSdkClientSession>;
}

interface StdioConnectionEndpoint {
  command: string;
  args: string[];
  envKeys: string[];
}

function parseStdioConnection(connection: McpConnection): StdioConnectionEndpoint {
  if (!connection.endpoint) throw new Error(`MCP stdio connection ${connection.id} has no endpoint descriptor.`);
  let value: unknown;
  try {
    value = JSON.parse(connection.endpoint);
  } catch {
    throw new Error(`MCP stdio connection ${connection.id} endpoint must be a JSON descriptor.`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`MCP stdio connection ${connection.id} endpoint must be a JSON object.`);
  }
  const record = value as Record<string, unknown>;
  if ("cwd" in record || "env" in record || "envs" in record || "headers" in record || "credentialRef" in record) {
    throw new Error(`MCP stdio connection ${connection.id} contains forbidden persisted process configuration.`);
  }
  const command = typeof record.command === "string" ? record.command.trim() : "";
  if (!command) throw new Error(`MCP stdio connection ${connection.id} requires a command.`);
  const args = record.args === undefined
    ? []
    : Array.isArray(record.args) && record.args.every((item): item is string => typeof item === "string")
      ? record.args
      : undefined;
  if (!args) throw new Error(`MCP stdio connection ${connection.id} args must be strings.`);
  const envKeys = record.envKeys === undefined
    ? []
    : Array.isArray(record.envKeys) && record.envKeys.every((item): item is string => typeof item === "string")
      ? record.envKeys
      : undefined;
  if (!envKeys) throw new Error(`MCP stdio connection ${connection.id} envKeys must be strings.`);
  const validated = validateMcpRuntimeDescriptor({
    transport: "stdio",
    command,
    args,
    envKeys
  });
  if (validated.transport !== "stdio") throw new Error(`MCP stdio connection ${connection.id} descriptor is invalid.`);
  return {
    command: validated.command,
    args: validated.args ?? [],
    envKeys: validated.envKeys ?? []
  };
}

function credentialIsPending(connection: McpConnection): boolean {
  return Boolean(connection.credentialRef?.startsWith("vault://pending/"));
}

async function resolveConnectionCredential(input: McpConnectionAdapterInput): Promise<string | undefined> {
  const ref = input.connection.credentialRef;
  if (!ref || credentialIsPending(input.connection)) return undefined;
  if (!input.resolveCredential) {
    throw new Error(`Unable to resolve MCP credential ref ${ref}: no host vault resolver is configured.`);
  }
  try {
    const value = await input.resolveCredential(ref);
    if (!value) throw new Error("empty credential");
    return value;
  } catch {
    throw new Error(`Unable to resolve MCP credential ref ${ref}.`);
  }
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  onLateResolve?: (value: T) => Promise<void> | void
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      reject(new Error(`${label} timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) {
          if (onLateResolve) {
            void Promise.resolve().then(() => onLateResolve(value)).catch(() => undefined);
          }
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

async function openSdkClient(connection: McpConnection, resolvedCredential?: string): Promise<McpSdkClientSession> {
  const { Client, StdioClientTransport, getDefaultEnvironment, StreamableHTTPClientTransport } = await loadMcpClientSdk();
  const client = new Client({ name: "serai-cli-mcp-bridge", version: "0.0.0" });
  let transport;
  if (connection.transport === "stdio") {
    const endpoint = parseStdioConnection(connection);
    if (resolvedCredential && endpoint.envKeys.length !== 1) {
      throw new Error(
        `MCP stdio connection ${connection.id} must declare exactly one envKeys entry when credentialRef is present.`
      );
    }
    const env = resolvedCredential
      ? { ...getDefaultEnvironment(), [endpoint.envKeys[0]!]: resolvedCredential }
      : undefined;
    transport = new StdioClientTransport({
      command: endpoint.command,
      args: endpoint.args,
      env,
      stderr: "pipe"
    } satisfies StdioServerParameters);
  } else if (connection.transport === "http") {
    if (!connection.endpoint) throw new Error(`MCP HTTP connection ${connection.id} has no endpoint URL.`);
    const descriptor = validateMcpRuntimeDescriptor({
      transport: "streamable-http",
      url: connection.endpoint,
      headerKeys: resolvedCredential ? ["Authorization"] : []
    });
    if (descriptor.transport !== "streamable-http") throw new Error(`MCP HTTP connection ${connection.id} descriptor is invalid.`);
    const headers = resolvedCredential
      ? { Authorization: resolvedCredential.startsWith("Bearer ") ? resolvedCredential : `Bearer ${resolvedCredential}` }
      : undefined;
    transport = new StreamableHTTPClientTransport(new URL(descriptor.url), {
      requestInit: headers ? { headers } : undefined
    });
  } else {
    throw new Error(`MCP transport ${connection.transport} is not supported by the CLI bridge; use stdio or http.`);
  }
  try {
    await client.connect(transport);
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
  return {
    listTools: async () => {
      const result = await client.listTools();
      return {
        tools: result.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema as Record<string, unknown>
        }))
      };
    },
    callTool: async (toolName, args) => await client.callTool({ name: toolName, arguments: args }),
    close: async () => await client.close()
  };
}

export function createMcpClientAdapter(options: McpClientAdapterOptions = {}): McpConnectionAdapter {
  const openClient = options.openClient ?? openSdkClient;
  const run = async <T>(
    input: McpConnectionAdapterInput,
    label: string,
    operation: (session: McpSdkClientSession) => Promise<T>
  ): Promise<T> => {
    const timeoutMs = input.timeoutMs ?? 30_000;
    const egressTaints = new Set(input.egressTaints ?? []);
    let resolvedCredential: string | undefined;
    let session: McpSdkClientSession | undefined;
    try {
      resolvedCredential = await resolveConnectionCredential(input);
      if (resolvedCredential) egressTaints.add(resolvedCredential);
      session = await withTimeout(
        openClient(input.connection, resolvedCredential),
        timeoutMs,
        `${label} initialize`,
        async (lateSession) => await lateSession.close()
      );
      const rawOutput = await withTimeout(operation(session), timeoutMs, label);
      return scrubExecutorEgressValue(rawOutput, egressTaints, input.egressContainment).value as T;
    } catch (error) {
      const scrubbed = scrubExecutorEgressError(error, egressTaints, input.egressContainment);
      if (error instanceof McpStdioHostAllowlistError) {
        throw new McpStdioHostAllowlistError(scrubbed.message);
      }
      throw scrubbed;
    } finally {
      await session?.close().catch(() => undefined);
      resolvedCredential = undefined;
    }
  };
  return {
    listTools: async (input) => await run(input, "MCP tools/list", async (session) => await session.listTools()),
    callTool: async (input) => await run(input, "MCP tools/call", async (session) =>
      await session.callTool(input.toolName, input.arguments))
  };
}

// Importing the CLI host adapter installs the process-local execution seam. The core package and
// MCP-server app do not import this module, so server-side parity remains an explicit follow-up.
export const cliMcpConnectionAdapter = createMcpClientAdapter();
registerMcpConnectionAdapter(cliMcpConnectionAdapter);
