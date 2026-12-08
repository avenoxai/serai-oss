import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { currentMcpConnectionAdapter, serializeLocalMcpStdioAllowlist, type McpConnection } from "@serai/core";
import { cliMcpConnectionAdapter, createMcpClientAdapter } from "../src/mcp-client-adapter.js";

const cliRoot = new URL("..", import.meta.url);
const source = readFileSync(new URL("../src/mcp-client-adapter.ts", import.meta.url), "utf8");
const sdkFacade = readFileSync(new URL("../src/mcp-client-sdk.ts", import.meta.url), "utf8");
const temporaryPaths: string[] = [];
const nodeMajor = Number(process.versions.node.split(".")[0]);

// Loader-independent evidence (issue #201, ported from packages/core/test/lazy-mcp-sdk-client.test.ts):
// V8's own list of parsed scripts, recorded by a preload from process start until exit. A module
// hook cannot be the only witness: on Node 24 a rejecting `--loader` next to tsx never finishes
// `hub --help` at all, and a hook that is bypassed would pass without having seen a single URL.
// The report says whether the CLI entry and the adapter really ran, and whether any MCP SDK client
// module was parsed on the way.
const PARSED_SCRIPT_PRELOAD = `
import { Session } from "node:inspector";
import { writeFileSync } from "node:fs";
const session = new Session();
session.connect();
const urls = [];
session.on("Debugger.scriptParsed", (message) => { urls.push(message.params.url); });
session.post("Debugger.enable");
process.on("exit", () => {
  const seen = (fragment) => urls.some((url) => url.includes(fragment));
  const sdkClient = urls.some((url) => url.includes("/@modelcontextprotocol/sdk/") && url.includes("/client/"));
  writeFileSync(process.env.SERAI_PARSED_SCRIPT_REPORT, "entry=" + seen("/src/index.ts") + " adapter=" + seen("/src/mcp-client-adapter") + " sdkClient=" + sdkClient + "\\n");
});
`;

function runHelpWithParsedScriptProbe(extraImports: string[] = []) {
  const directory = mkdtempSync(join(tmpdir(), "serai-cli-lazy-mcp-probe-"));
  temporaryPaths.push(directory);
  const preload = join(directory, "parsed-scripts.mjs");
  const report = join(directory, "report.txt");
  writeFileSync(preload, PARSED_SCRIPT_PRELOAD);
  const result = spawnSync(process.execPath, [
    "--no-warnings", "--import", "tsx", "--import", pathToFileURL(preload).href,
    ...extraImports.flatMap((specifier) => ["--import", specifier]),
    "src/index.ts", "--help"
  ], {
    cwd: cliRoot,
    encoding: "utf8",
    env: { ...process.env, TSX_TSCONFIG_PATH: "tsconfig.source.json", SERAI_PARSED_SCRIPT_REPORT: report }
  });
  return { ...result, report: existsSync(report) ? readFileSync(report, "utf8") : "<no report>" };
}

function rejectingClientLoader(): string {
  const directory = mkdtempSync(join(tmpdir(), "serai-cli-lazy-mcp-sdk-"));
  temporaryPaths.push(directory);
  const path = join(directory, "reject-mcp-client.mjs");
  writeFileSync(path, `
export async function load(url, context, nextLoad) {
  if (url.includes("/@modelcontextprotocol/sdk/") && url.includes("/client/")) {
    throw new Error("MCP SDK client evaluated during CLI startup: " + url);
  }
  return nextLoad(url, context);
}
`);
  return path;
}

afterAll(() => {
  for (const path of temporaryPaths) rmSync(path, { recursive: true, force: true });
});

describe("CLI MCP SDK client loading", () => {
  it("registers the host adapter when the module is imported", () => {
    expect(currentMcpConnectionAdapter()).toBe(cliMcpConnectionAdapter);
  });

  it("opens real SDK sessions for the first tools/list and tools/call", async () => {
    const args = [fileURLToPath(new URL("../../../packages/core/test/fixtures/local-mcp-stdio-fixture.mjs", import.meta.url))];
    vi.stubEnv("SERAI_LOCAL_MCP_STDIO_ALLOWLIST", serializeLocalMcpStdioAllowlist([{ command: process.execPath, args }]));
    const connection: McpConnection = {
      id: "mcp_lazy_fixture", workspaceId: "ws_demo", projectId: "proj_serai", scope: "project",
      ownerId: "user_avenox", name: "Lazy SDK fixture", transport: "stdio",
      endpoint: JSON.stringify({ command: process.execPath, args }), enabled: true,
      createdAt: "2026-10-03T00:00:00.000Z"
    };
    const adapter = createMcpClientAdapter();
    try {
      const listed = await adapter.listTools({ connection, timeoutMs: 10_000 });
      expect(listed.tools).toEqual(expect.arrayContaining([expect.objectContaining({ name: "fixture.echo" })]));
      const called = await adapter.callTool({ connection, toolName: "fixture.echo", arguments: { message: "lazy-first-call" }, timeoutMs: 10_000 });
      expect(called).toMatchObject({ content: [{ type: "text", text: "echo:lazy-first-call" }], structuredContent: { echoed: "lazy-first-call" } });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps SDK client values behind the memoized async loader", () => {
    expect(source).not.toMatch(/import\s+\{[^}]*\}\s+from\s+["']@modelcontextprotocol\/sdk\/client\//);
    expect(source).toContain('import("./mcp-client-sdk.js")');
    expect(sdkFacade).toContain('export { Client } from "@modelcontextprotocol/sdk/client/index.js"');
    expect(sdkFacade).toContain('export { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js"');
    expect(sdkFacade).toContain('export { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"');
    expect(source).toMatch(/await loadMcpClientSdk\(\)/);
  });

  it("runs hub --help through the CLI entry and adapter without parsing any MCP SDK client module", () => {
    const result = runHelpWithParsedScriptProbe();

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Usage: hub <command> [flags]");
    expect(result.report, result.stderr).toBe("entry=true adapter=true sdkClient=false\n");
  }, 30_000);

  it("would notice a parsed MCP SDK client module during hub --help (probe positive control)", () => {
    const result = runHelpWithParsedScriptProbe(["@modelcontextprotocol/sdk/client/index.js"]);

    expect(result.status, result.stderr).toBe(0);
    expect(result.report, result.stderr).toBe("entry=true adapter=true sdkClient=true\n");
  }, 30_000);

  // The original hook-based guard, kept where it runs: on Node 24 a second module hook next to tsx
  // never completes `src/index.ts --help` (measured 2026-10-08 on 24.12.0), so the probe above is the
  // guard there.
  it.skipIf(nodeMajor >= 24)("runs hub --help without evaluating any MCP SDK client module", () => {
    const result = spawnSync(process.execPath, [
      "--no-warnings",
      "--loader",
      rejectingClientLoader(),
      "--import",
      "tsx",
      "src/index.ts",
      "--help"
    ], {
      cwd: cliRoot,
      encoding: "utf8",
      env: { ...process.env, TSX_TSCONFIG_PATH: "tsconfig.source.json" }
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Usage: hub <command> [flags]");
  }, 30_000);
});
