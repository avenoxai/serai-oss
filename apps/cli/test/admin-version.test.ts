import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildCliVersionInfo, handleAdminCommand } from "../src/handlers/admin.js";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
const packageVersion = (JSON.parse(readFileSync(resolve(cliRoot, "package.json"), "utf8")) as { version: string }).version;

function runHub(args: string[], env: Record<string, string> = {}, cwd = workspaceRoot) {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  // Always the TypeScript source, never cliNodeArgs: the version cases pin `launch=source`, which
  // only a source launch reports (the built entry reports `launch=dist`).
  return spawnSync(process.execPath, [tsxCli, cliEntry, ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...parentEnv,
      NO_COLOR: "1",
      SERAI_AGENT_TOKEN: "",
      SERAI_HUB_TOKEN: "",
      SERAI_HUB_TOKEN_SECRET: "",
      SUPABASE_JWT_SECRET: "",
      SERAI_REQUIRE_HUB_TOKEN: "1",
      SUPABASE_URL: "",
      NEXT_PUBLIC_SUPABASE_URL: "",
      SUPABASE_SERVICE_ROLE_KEY: "",
      SERAI_CONTEXT_CACHE_PATH: "off",
      SERAI_INVOKING_SURFACE: "codex",
      CLAUDECODE: "",
      CLAUDE_CODE_ENTRYPOINT: "",
      ...env
    }
  });
}

function adminInput(
  flags: Record<string, unknown>,
  invokeGovernedCliTool: (toolName: string, toolInput: Record<string, unknown>) => Promise<unknown>,
  argv: readonly string[] = []
) {
  return {
    command: "version",
    flags: { surface: "codex", ...flags },
    runtimeStore: new InMemoryHubStore(createDemoDataset()),
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    argv,
    invokeGovernedCliTool
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("admin version dispatch", () => {
  it("returns build metadata for a bare version read without invoking the governed tool", async () => {
    const invokeGovernedCliTool = vi.fn(async () => ({ unexpected: true }));

    const result = await handleAdminCommand(adminInput({}, invokeGovernedCliTool)) as Record<string, unknown>;
    expect(Object.keys(result).sort()).toEqual([
      "builtAt",
      "bundleSha256",
      "cli",
      "commit",
      "launch",
      "node"
    ]);
    expect(result).toMatchObject({ cli: packageVersion, launch: "source", node: process.version });
    expect(invokeGovernedCliTool).not.toHaveBeenCalled();
  });

  it("preserves the explicit governed resource-version write payload", async () => {
    const invokeGovernedCliTool = vi.fn(async () => ({ recorded: true }));

    await expect(handleAdminCommand(adminInput({
      operation: "create",
      resourceId: "r1",
      content: '{"a":1}'
    }, invokeGovernedCliTool))).resolves.toEqual({ recorded: true });
    expect(invokeGovernedCliTool).toHaveBeenCalledOnce();
    expect(invokeGovernedCliTool).toHaveBeenCalledWith("hub.record_resource_version", {
      resourceKind: "memory",
      resourceId: "r1",
      resourceName: "agent resource",
      operation: "create",
      snapshot: {
        subject: undefined,
        content: { a: 1 }
      },
      changeSummary: "Agent recorded a resource version.",
      sourceReceiptIds: []
    });
  });

  it("fails closed when an operation has no target and never invokes the governed tool", async () => {
    const invokeGovernedCliTool = vi.fn(async () => ({ unexpected: true }));

    await expect(handleAdminCommand(adminInput({ operation: "create" }, invokeGovernedCliTool)))
      .rejects.toThrow(/resourceId|--name/);
    expect(invokeGovernedCliTool).not.toHaveBeenCalled();
  });

  it("fails closed when a target relies on the parser's default operation", async () => {
    const invokeGovernedCliTool = vi.fn(async () => ({ unexpected: true }));

    await expect(handleAdminCommand(adminInput(
      { operation: "update", resourceId: "r1" },
      invokeGovernedCliTool,
      ["version", "--resourceId", "r1"]
    )))
      .rejects.toThrow(/--operation/);
    expect(invokeGovernedCliTool).not.toHaveBeenCalled();
  });

  it("uses the runtime deploy stamp when no embedded bundle marker is available", () => {
    expect(buildCliVersionInfo(
      workspaceRoot,
      resolve(workspaceRoot, "missing-cli-artifact-root"),
      { SERAI_COMMIT: "runtime-version-sha" }
    ).commit).toBe("runtime-version-sha");
  });

  it("returns null when neither an embedded marker nor runtime deploy stamp is available", () => {
    expect(buildCliVersionInfo(
      workspaceRoot,
      resolve(workspaceRoot, "missing-cli-artifact-root"),
      { SERAI_COMMIT: "" }
    ).commit).toBeNull();
  });

  it("rejects a malformed explicit operation before invoking the governed tool", async () => {
    const invokeGovernedCliTool = vi.fn(async () => ({ unexpected: true }));

    await expect(handleAdminCommand(adminInput({
      operation: "explode",
      resourceId: "r1"
    }, invokeGovernedCliTool))).rejects.toThrow(/Unknown version operation "explode"/);
    expect(invokeGovernedCliTool).not.toHaveBeenCalled();
  });
});

describe("global version flag", () => {
  it.each(["--version", "-V"])("%s returns the same backend-free object as bare version", (flag) => {
    const env = { SERAI_COMMIT: "global-version-sha" };
    const bare = runHub(["version", "--json"], env);
    const global = runHub([flag, "--json"], env);

    expect(bare.status, bare.stderr).toBe(0);
    expect(global.status, global.stderr).toBe(0);
    expect(JSON.parse(global.stdout)).toEqual(JSON.parse(bare.stdout));
    expect(JSON.parse(global.stdout)).toMatchObject({
      cli: packageVersion,
      launch: "source",
      node: process.version
    });
  });

  it("prints human version metadata on one line", () => {
    const result = runHub(["version"], { SERAI_COMMIT: "human-version-sha" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
    expect(result.stdout.trim()).toMatch(
      new RegExp(`^cli=${packageVersion} commit=\\S+ builtAt=\\S+ bundleSha256=\\S+ launch=source node=${process.version}$`)
    );
    expect(result.stdout).not.toContain("surface=");
  });

  it("documents the local read and explicit governed write forms in scoped help", () => {
    const result = runHub(["version", "--help"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Usage: hub version");
    expect(result.stdout).toContain("hub version --json");
    expect(result.stdout).toContain("hub --version");
    expect(result.stdout).toContain("hub version --operation create --resourceId <id>");
  });
});

describe("hub version write preflight order (real CLI dispatch)", () => {
  // Gate-reviewer finding on W0-L4: the target check lived only inside handleAdminCommand, so the
  // real dispatch reached the durable-backend guard first and a missing --resourceId/--name
  // surfaced as no_durable_backend. Usage errors must win over backend state.
  it("reports the missing target as invalid_arguments before any backend problem", () => {
    const result = runHub(["version", "--operation", "create", "--json"]);
    expect(result.status).not.toBe(0);
    const parsed = JSON.parse(result.stdout) as { error?: { code?: string; message?: string } };
    expect(parsed.error?.code).toBe("invalid_arguments");
    expect(parsed.error?.message).toMatch(/--resourceId <id>, --name <name>, or --subject <subject>/);
    expect(parsed.error?.code).not.toBe("no_durable_backend");
  });

  it("still lets a well-formed write reach the backend guard on a store-less host", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-storeless-version-"));
    try {
      const result = runHub(["version", "--operation", "create", "--name", "probe", "--json"], {}, root);
      expect(result.status).not.toBe(0);
      const parsed = JSON.parse(result.stdout) as { error?: { code?: string } };
      expect(parsed.error?.code).toBe("no_durable_backend");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps the bare read on the version-info path even though a target is absent", () => {
    const result = runHub(["version", "--json"]);
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout) as { error?: unknown; cliVersion?: unknown; version?: unknown };
    expect(parsed.error).toBeUndefined();
  });
});
