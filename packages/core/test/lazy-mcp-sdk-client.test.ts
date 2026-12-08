import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const source = readFileSync(new URL("../src/tool-executors/external-boundaries.ts", import.meta.url), "utf8");
const sdkFacade = readFileSync(new URL("../src/tool-executors/mcp-client-sdk.ts", import.meta.url), "utf8");
const temporaryPaths: string[] = [];

function rejectingClientLoader(): string {
  const directory = mkdtempSync(join(tmpdir(), "serai-core-lazy-mcp-sdk-"));
  temporaryPaths.push(directory);
  const path = join(directory, "reject-mcp-client.mjs");
  writeFileSync(path, `
export async function load(url, context, nextLoad) {
  if (url.includes("/@modelcontextprotocol/sdk/") && url.includes("/client/")) {
    throw new Error("MCP SDK client evaluated while importing external-boundaries: " + url);
  }
  return nextLoad(url, context);
}
`);
  return pathToFileURL(path).href;
}

afterAll(() => {
  for (const path of temporaryPaths) rmSync(path, { recursive: true, force: true });
});

const nodeMajor = Number(process.versions.node.split(".")[0]);
const childEnv = { ...process.env, TSX_TSCONFIG_PATH: "tsconfig.json" };

// Loader-independent evidence, gathered inside the child AFTER the import under
// test: V8's own list of parsed scripts. It answers two questions a module hook
// cannot answer reliably:
//   - evaluated: was the executor module really evaluated? On Node 24, tsx behind
//     a second module hook (`--loader` / `module.register`) resolves a `.ts`
//     import to an EMPTY, never-evaluated namespace, so a hook-based probe goes
//     green without running a line of the module (issue #201).
//   - sdkClient: was any `@modelcontextprotocol/sdk` client module evaluated?
const REPORT_PARSED_SCRIPTS = `
const { Session } = await import("node:inspector");
const session = new Session();
session.connect();
const urls = [];
session.on("Debugger.scriptParsed", (message) => { urls.push(message.params.url); });
session.post("Debugger.enable");
session.disconnect();
const evaluated = urls.filter((url) => url.includes("/src/tool-executors/external-boundaries")).length;
const sdkClient = urls.filter((url) => url.includes("/@modelcontextprotocol/sdk/") && url.includes("/client/")).length;
process.stdout.write("evaluated=" + (evaluated > 0) + " sdkClient=" + (sdkClient > 0) + "\\n");
`;

function runParsedScriptProbe(imports: string) {
  return spawnSync(process.execPath, [
    "--no-warnings", "--import", "tsx", "--input-type=module", "--eval", `${imports}\n${REPORT_PARSED_SCRIPTS}`
  ], { cwd: packageRoot, encoding: "utf8", env: childEnv });
}

describe("local-MCP SDK client loading", () => {
  // win32 only: an empty anonymous pipe has no O_NONBLOCK/EAGAIN equivalent for a
  // synchronous fd-0 read there, so the signal this case reads does not exist.
  // (Unverified on real Windows; every POSIX Node version runs the assertion.)
  it.skipIf(process.platform === "win32")("preserves nonblocking stdin initialization without loading the SDK", async () => {
    // Keep the write end OPEN and empty: EOF would hide the synchronous read hang.
    // The old eager SDK stdio import initialized node:process's stdin exports.
    // No module hook here: the stdin read comes first, the parsed-script report after.
    const child = spawn(process.execPath, [
      "--no-warnings", "--import", "tsx",
      "--input-type=module", "--eval", `
import { readFileSync } from "node:fs";
await import("./src/tool-executors/external-boundaries.ts");
process.stdout.write("ready\\n");
try {
  readFileSync(0, "utf8");
  process.stdout.write("unexpected EOF\\n");
  process.exitCode = 1;
} catch (error) {
  process.stdout.write(error.code + "\\n");
}
${REPORT_PARSED_SCRIPTS}`
    ], {
      cwd: packageRoot,
      stdio: ["pipe", "pipe", "pipe"],
      env: childEnv
    });
    let output = "";
    let errors = "";
    let readDeadline: ReturnType<typeof setTimeout> | undefined;
    let reportDeadline: ReturnType<typeof setTimeout> | undefined;
    const startupDeadline = setTimeout(() => child.kill("SIGKILL"), 4_000);
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
      if (output.includes("ready\n") && !readDeadline) {
        clearTimeout(startupDeadline);
        readDeadline = setTimeout(() => child.kill("SIGKILL"), 500);
      }
      // The 500 ms deadline judges the synchronous read only. Once the read has
      // answered, the parsed-script report gets its own allowance.
      if (/^ready\n[^\n]+\n/.test(output) && !reportDeadline) {
        clearTimeout(readDeadline);
        reportDeadline = setTimeout(() => child.kill("SIGKILL"), 4_000);
      }
    });
    child.stderr.on("data", (chunk) => { errors += chunk.toString(); });
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      expect(output, errors).toBe("ready\nEAGAIN\nevaluated=true sdkClient=false\n");
      expect(code, errors).toBe(0);
    } finally {
      clearTimeout(startupDeadline);
      clearTimeout(readDeadline);
      clearTimeout(reportDeadline);
      child.kill("SIGKILL");
      child.stdin.destroy();
    }
  }, 10_000);

  it("keeps every SDK client value import behind the memoized async loader", () => {
    expect(source).not.toMatch(/import\s+\{[^}]*\bClient\b[^}]*\}\s+from\s+["']@modelcontextprotocol\/sdk\/client\//);
    expect(source).toContain('import("./mcp-client-sdk.js")');
    expect(sdkFacade).toContain('export { Client } from "@modelcontextprotocol/sdk/client/index.js"');
    expect(sdkFacade).toContain('export { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js"');
    expect(source).toMatch(/const \{ Client, StdioClientTransport, getDefaultEnvironment \} = await loadMcpClientSdk\(\)/);
  });

  it("does not evaluate an MCP SDK client module when the executor module is imported", () => {
    const result = runParsedScriptProbe('await import("./src/tool-executors/external-boundaries.ts");');

    expect(result.stdout, result.stderr).toBe("evaluated=true sdkClient=false\n");
    expect(result.status, result.stderr).toBe(0);
  });

  it("would notice an evaluated SDK client module (probe positive control)", () => {
    const result = runParsedScriptProbe([
      'await import("./src/tool-executors/external-boundaries.ts");',
      'await import("./src/tool-executors/mcp-client-sdk.ts");'
    ].join("\n"));

    expect(result.stdout, result.stderr).toBe("evaluated=true sdkClient=true\n");
    expect(result.status, result.stderr).toBe(0);
  });

  // The original hook-based guard, kept wherever the harness can run it: a loader
  // that throws on any SDK client URL. Node 24 is excluded because there tsx behind
  // a second module hook never evaluates the imported `.ts` module at all (see
  // REPORT_PARSED_SCRIPTS), which would make this case pass vacuously. The export
  // check below turns that failure mode into a red test instead of a silent green
  // if the range ever proves wider than the two versions measured (22 ok, 24 not).
  it.skipIf(nodeMajor >= 24)("rejects an SDK client module through a module hook when the executor module is imported", () => {
    const result = spawnSync(process.execPath, [
      "--no-warnings",
      "--loader",
      rejectingClientLoader(),
      "--import",
      "tsx",
      "--input-type=module",
      "--eval",
      [
        'const executor = await import("./src/tool-executors/external-boundaries.ts");',
        'if (Object.keys(executor).length === 0) throw new Error("executor module was not evaluated");'
      ].join("\n")
    ], {
      cwd: packageRoot,
      encoding: "utf8",
      env: childEnv
    });

    expect(result.status, result.stderr).toBe(0);
  });
});
