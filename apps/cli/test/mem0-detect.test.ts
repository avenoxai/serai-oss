import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectMem0Signals, type ScannedMcpServer } from "@serai/core";
import { gatherMem0Probes } from "../src/mem0-detect.js";

describe("gatherMem0Probes", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function emptyHome(): string {
    const dir = mkdtempSync(join(tmpdir(), "serai-mem0-detect-"));
    dirs.push(dir);
    return dir;
  }

  it("reports mem0 env var NAMES that are present (never their values)", () => {
    const probes = gatherMem0Probes({
      env: { MEM0_API_KEY: "m0-livesecret1234567890", MEM0_USER_ID: "user-xyz" },
      homeDir: emptyHome(),
      mcpServers: []
    });
    expect(probes.envKeys).toContain("MEM0_API_KEY");
    expect(probes.mem0UserId).toBe("user-xyz");
    // the raw key value must not appear anywhere in the gathered probes
    expect(JSON.stringify(probes)).not.toContain("m0-livesecret1234567890");
  });

  it("omits env keys that are absent or blank", () => {
    const probes = gatherMem0Probes({ env: { MEM0_API_KEY: "   " }, homeDir: emptyHome(), mcpServers: [] });
    expect(probes.envKeys).toEqual([]);
    expect(probes.mem0UserId).toBeUndefined();
  });

  it("reads ~/.mem0/config.json presence + top-level key NAMES, never values", () => {
    const home = emptyHome();
    mkdirSync(join(home, ".mem0"), { recursive: true });
    writeFileSync(
      join(home, ".mem0", "config.json"),
      JSON.stringify({ default_user_id: "user-xyz", api_key: "m0-fromconfig1234567890" }),
      "utf8"
    );
    const probes = gatherMem0Probes({ env: {}, homeDir: home, mcpServers: [] });
    const cfg = probes.configFiles?.find((f) => f.path.endsWith("config.json"));
    expect(cfg?.present).toBe(true);
    expect(cfg?.keys).toEqual(expect.arrayContaining(["default_user_id", "api_key"]));
    // KEY names only — the secret value behind api_key never enters the probe
    expect(JSON.stringify(probes)).not.toContain("m0-fromconfig1234567890");
  });

  it("reads ~/.config/mem0/env key NAMES (left of =), never values", () => {
    const home = emptyHome();
    mkdirSync(join(home, ".config", "mem0"), { recursive: true });
    writeFileSync(
      join(home, ".config", "mem0", "env"),
      "# comment\nMEM0_API_KEY=m0-dotenvsecret1234567890\nMEM0_USER_ID=user-xyz\n",
      "utf8"
    );
    const probes = gatherMem0Probes({ env: {}, homeDir: home, mcpServers: [] });
    const envFile = probes.configFiles?.find((f) => f.path.endsWith(join("mem0", "env")));
    expect(envFile?.present).toBe(true);
    expect(envFile?.keys).toEqual(["MEM0_API_KEY", "MEM0_USER_ID"]);
    expect(JSON.stringify(probes)).not.toContain("m0-dotenvsecret1234567890");
  });

  it("marks an absent config file present:false with no keys", () => {
    const probes = gatherMem0Probes({ env: {}, homeDir: emptyHome(), mcpServers: [] });
    expect(probes.configFiles?.every((f) => f.present === false)).toBe(true);
    expect(probes.configFiles?.every((f) => f.keys === undefined)).toBe(true);
  });

  it("keeps only mem0 MCP servers and surfaces the well-known token env var name", () => {
    const servers: ScannedMcpServer[] = [
      { surface: "claude-code", name: "mem0", raw: { url: "https://mcp.mem0.ai/mcp/", headers: { Authorization: "Token ${MEM0_API_KEY}" } } },
      { surface: "codex", name: "github", raw: { url: "https://api.githubcopilot.com/mcp/" } }
    ];
    const probes = gatherMem0Probes({ env: {}, homeDir: emptyHome(), mcpServers: servers });
    expect(probes.mcpServers).toHaveLength(1);
    expect(probes.mcpServers?.[0]).toMatchObject({
      client: "claude-code",
      serverName: "mem0",
      url: "https://mcp.mem0.ai/mcp/",
      tokenEnvVar: "MEM0_API_KEY"
    });
  });

  it("detects a mem0 server by URL even when its name is generic", () => {
    const servers: ScannedMcpServer[] = [
      { surface: "codex", name: "memory", raw: { url: "https://mcp.mem0.ai/mcp/" } }
    ];
    const probes = gatherMem0Probes({ env: {}, homeDir: emptyHome(), mcpServers: servers });
    expect(probes.mcpServers).toHaveLength(1);
    expect(probes.mcpServers?.[0]?.serverName).toBe("memory");
  });

  // An executable `mem0` whose only effect, if it were ever run, is to drop a marker file — so the
  // presence probe can prove it never spawns the binary it detects.
  function executableMem0(binDir: string, marker: string): void {
    const command = join(binDir, "mem0");
    writeFileSync(command, `#!/bin/sh\ntouch '${marker}'\n`, "utf8");
    chmodSync(command, 0o755);
  }

  it("detects an executable mem0 command on PATH and produces a CLI signal without running it", () => {
    const binDir = emptyHome();
    const marker = join(emptyHome(), "mem0-was-executed");
    executableMem0(binDir, marker);

    const probes = gatherMem0Probes({ env: { PATH: binDir }, homeDir: emptyHome(), mcpServers: [] });

    expect(probes.cli).toEqual({ installed: true });
    expect(detectMem0Signals(probes).signals).toContainEqual({
      kind: "cli",
      command: "mem0",
      installed: true,
      version: undefined
    });
    expect(detectMem0Signals(probes).verdict).toBe("weak");
    // Presence check only: no child process ran the probed binary (and no `--version` probe).
    expect(existsSync(marker)).toBe(false);
  });

  it("scans every PATH entry, skipping empty and missing directories before the match", () => {
    const binDir = emptyHome();
    executableMem0(binDir, join(emptyHome(), "unused-marker"));
    const missing = join(emptyHome(), "does-not-exist");

    const probes = gatherMem0Probes({ env: {}, homeDir: emptyHome(), mcpServers: [], pathEnv: ["", missing, emptyHome(), binDir].join(delimiter) });

    expect(probes.cli).toEqual({ installed: true });
  });

  type AbsentCliRow = {
    name: string;
    setup: (binDir: string, markerDir: string) => { env: NodeJS.ProcessEnv; pathEnv: string | undefined };
  };

  it.each<AbsentCliRow>([
    { name: "an empty PATH", setup: () => ({ env: {}, pathEnv: "" }) },
    { name: "an absent PATH", setup: () => ({ env: {}, pathEnv: undefined }) },
    {
      name: "a non-executable mem0 file",
      setup: (binDir: string) => {
        writeFileSync(join(binDir, "mem0"), "not executable\n", { encoding: "utf8", mode: 0o644 });
        return { env: {}, pathEnv: binDir };
      }
    },
    {
      name: "a mem0 directory (searchable, but not a file)",
      setup: (binDir: string) => {
        mkdirSync(join(binDir, "mem0"), { mode: 0o755 });
        return { env: {}, pathEnv: binDir };
      }
    },
    {
      // A relative entry resolves against the caller's cwd; the probe must not make
      // "installed" depend on where `hub` happened to run.
      name: "an executable mem0 reachable only through a relative PATH entry",
      setup: (binDir: string, markerDir: string) => {
        executableMem0(binDir, join(markerDir, "mem0-was-executed"));
        return { env: {}, pathEnv: relative(process.cwd(), binDir) };
      }
    },
    {
      // An explicit injection wins over env.PATH even when it is empty.
      name: "an injected empty PATH overriding an env.PATH that has mem0",
      setup: (binDir: string, markerDir: string) => {
        executableMem0(binDir, join(markerDir, "mem0-was-executed"));
        return { env: { PATH: binDir }, pathEnv: "" };
      }
    }
  ])("does not produce a CLI signal for $name", ({ setup }) => {
    const binDir = emptyHome();
    const markerDir = emptyHome();
    const { env, pathEnv } = setup(binDir, markerDir);

    const probes = gatherMem0Probes({ env, homeDir: emptyHome(), mcpServers: [], pathEnv });

    expect(probes.cli).toBeUndefined();
    expect(detectMem0Signals(probes).signals).not.toContainEqual(expect.objectContaining({ kind: "cli" }));
    expect(existsSync(join(markerDir, "mem0-was-executed"))).toBe(false);
  });

  it("recognizes Windows command shims when platform handling is injected", () => {
    const binDir = emptyHome();
    const command = join(binDir, "mem0.cmd");
    writeFileSync(command, "@echo off\n", "utf8");
    chmodSync(command, 0o755);

    const probes = gatherMem0Probes({
      env: {},
      homeDir: emptyHome(),
      mcpServers: [],
      pathEnv: binDir,
      platform: "win32"
    });

    expect(probes.cli).toEqual({ installed: true });
  });
});
