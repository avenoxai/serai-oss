import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";

import { createDemoDataset, InMemoryHubStore, type McpConnection } from "@serai/core";
import { handleExtensionsCommand } from "../src/handlers/extensions.js";
import { appliedToolCatalogFilter, filterToolCatalogEntries } from "../src/handlers/tools.js";
import { cliNodeArgs } from "./cli-launch.js";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
const hubHome = mkdtempSync(join(tmpdir(), "serai-tools-filter-home-"));

afterAll(() => {
  rmSync(hubHome, { recursive: true, force: true });
});

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

const extensionDeps = {
  invokeGovernedCliTool: async () => ({}),
  composioAdapterFromEnv: () => undefined,
  composioToolManifestItems: () => [],
  projectCliMcpConnection: (connection: McpConnection | undefined) => connection
};

type ToolsPayload = {
  total: number;
  totalMatched: number;
  filters?: Record<string, string>;
  tools: Array<{ tool: { name: string; provider: string; namespace: string } }>;
};

/**
 * `hub tools` runs through the shared oclif flag schema, where `--provider` defaults to "composio"
 * and `--namespace` to "agent.note". The handler must treat those defaults as "no filter" unless the
 * flag was actually typed, which is why every case here passes `argv` the way the CLI does.
 */
async function listTools(
  flags: Record<string, unknown>,
  argv: readonly string[] = ["tools"]
): Promise<ToolsPayload> {
  const store = new InMemoryHubStore(createDemoDataset());
  return await handleExtensionsCommand({
    command: "tools",
    argv,
    flags: { surface: "codex", provider: "composio", namespace: "agent.note", ...flags },
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    ...extensionDeps
  }) as ToolsPayload;
}

const execFileAsync = promisify(execFile);

async function runHub(args: string[]) {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return await execFileAsync(process.execPath, cliNodeArgs(args, [tsxCli, cliEntry]), {
    cwd: workspaceRoot,
    encoding: "utf8",
    env: {
      ...parentEnv,
      HOME: hubHome,
      NO_COLOR: "1",
      SERAI_RUNTIME_MODE: "demo",
      // The worktree carries a live repo binding, so an explicit demo scope needs this opt-in.
      SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO: "1",
      SUPABASE_URL: "",
      NEXT_PUBLIC_SUPABASE_URL: "",
      SUPABASE_SERVICE_ROLE_KEY: "",
      SERAI_CONTEXT_CACHE_PATH: "off",
      SERAI_ENFORCEMENT: "",
      CLAUDECODE: "",
      CLAUDE_CODE_ENTRYPOINT: ""
    }
  });
}

describe("appliedToolCatalogFilter", () => {
  it("normalizes case and whitespace and drops empty terms", () => {
    expect(appliedToolCatalogFilter({ provider: "  Composio ", namePrefix: "GitHub." }))
      .toEqual({ provider: "composio", namePrefix: "github." });
  });

  it.each([
    { name: "no fields", filter: {} },
    { name: "blank strings", filter: { provider: "", namespace: "   ", namePrefix: "", nameContains: "" } },
    { name: "undefined fields", filter: { provider: undefined, nameContains: undefined } }
  ])("reports no applied filter for $name", ({ filter }) => {
    expect(appliedToolCatalogFilter(filter)).toBeUndefined();
  });
});

describe("filterToolCatalogEntries", () => {
  const entries = [
    { name: "hub.get_context", provider: "native", namespace: "hub" },
    { name: "github.push_branch", provider: "composio", namespace: "github" },
    { name: "linear.create_issue", provider: "composio", namespace: "linear" }
  ];
  const select = (entry: (typeof entries)[number]) => entry;

  it("returns every entry when nothing is filtered", () => {
    expect(filterToolCatalogEntries(entries, {}, select)).toEqual(entries);
  });

  it.each([
    { name: "provider", filter: { provider: "COMPOSIO" }, expected: ["github.push_branch", "linear.create_issue"] },
    { name: "namespace", filter: { namespace: "GitHub" }, expected: ["github.push_branch"] },
    { name: "namePrefix", filter: { namePrefix: "LINEAR." }, expected: ["linear.create_issue"] },
    { name: "nameContains", filter: { nameContains: "_ISSUE" }, expected: ["linear.create_issue"] },
    {
      name: "AND composition",
      filter: { provider: "composio", nameContains: "push" },
      expected: ["github.push_branch"]
    },
    { name: "an unsatisfiable AND", filter: { provider: "native", namespace: "github" }, expected: [] },
    { name: "an unknown provider", filter: { provider: "nope" }, expected: [] }
  ])("filters case-insensitively by $name", ({ filter, expected }) => {
    expect(filterToolCatalogEntries(entries, filter, select).map((entry) => entry.name)).toEqual(expected);
  });

  it("never mutates the source list", () => {
    const source = [...entries];
    filterToolCatalogEntries(source, { provider: "composio" }, select);
    expect(source).toEqual(entries);
  });
});

describe("hub tools catalog filters", () => {
  it("returns the full scoped catalog when no filter flag was typed", async () => {
    const payload = await listTools({});
    expect(payload.tools.length).toBeGreaterThan(0);
    expect(payload.totalMatched).toBe(payload.total);
    expect(payload.filters).toBeUndefined();
    // The schema-wide --provider/--namespace defaults must not leak in as filters.
    expect(payload.tools.some((plan) => plan.tool.provider === "native")).toBe(true);
  });

  it("narrows by an explicitly typed --provider and echoes the applied filter", async () => {
    const unfiltered = await listTools({});
    const filtered = await listTools({ provider: "composio" }, ["tools", "--provider", "composio"]);

    expect(filtered.tools.length).toBeGreaterThan(0);
    expect(filtered.tools.every((plan) => plan.tool.provider === "composio")).toBe(true);
    expect(filtered.totalMatched).toBeLessThan(unfiltered.totalMatched);
    expect(filtered.total).toBe(unfiltered.total);
    expect(filtered.filters).toEqual({ provider: "composio" });
  });

  it("narrows by namespace, prefix, and substring, composing them with AND", async () => {
    const namespaced = await listTools({ namespace: "github" }, ["tools", "--namespace=github"]);
    expect(namespaced.tools.length).toBeGreaterThan(0);
    expect(namespaced.tools.every((plan) => plan.tool.namespace === "github")).toBe(true);

    const prefixed = await listTools({ namePrefix: "GITHUB." });
    expect(prefixed.tools.map((plan) => plan.tool.name)).toEqual(namespaced.tools.map((plan) => plan.tool.name));

    const contains = await listTools({ nameContains: "push_branch" });
    expect(contains.tools.every((plan) => plan.tool.name.includes("push_branch"))).toBe(true);

    const conjunction = await listTools({ nameContains: "push_branch", namePrefix: "hub." });
    expect(conjunction.tools).toEqual([]);
    expect(conjunction.totalMatched).toBe(0);
    expect(conjunction.filters).toEqual({ nameContains: "push_branch", namePrefix: "hub." });
  });

  it("returns an empty catalog rather than throwing for an unknown provider", async () => {
    const payload = await listTools({ provider: "not-a-real-provider" }, ["tools", "--provider", "not-a-real-provider"]);
    expect(payload.tools).toEqual([]);
    expect(payload.totalMatched).toBe(0);
    expect(payload.total).toBeGreaterThan(0);
  });

  it("parses --provider and --name-prefix end to end", async () => {
    const unfiltered = await runHub(["tools", "--json", "--workspace", WS, "--project", PROJECT]);
    const all = JSON.parse(unfiltered.stdout) as ToolsPayload;
    expect(all.tools.length).toBeGreaterThan(0);
    expect(all.filters).toBeUndefined();

    const filtered = await runHub(["tools", "--json", "--workspace", WS, "--project", PROJECT, "--provider", "composio", "--name-prefix", "github."]);
    const payload = JSON.parse(filtered.stdout) as ToolsPayload;
    expect(payload.filters).toEqual({ provider: "composio", namePrefix: "github." });
    expect(payload.tools.length).toBeGreaterThan(0);
    expect(payload.tools.length).toBeLessThan(all.tools.length);
    expect(payload.tools.every((plan) => plan.tool.name.startsWith("github."))).toBe(true);
    expect(payload.totalMatched).toBe(payload.tools.length);
  }, 120_000);
});
