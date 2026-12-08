import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { Mem0DetectionProbes, ScannedMcpServer } from "@serai/core";
import { scanImportableMcpServers } from "./import-scan.js";

// Local mem0 detection: gather REDACTED probes from the machine for @serai/core's pure
// detectMem0Signals. We read env presence, config-file presence + key NAMES, and MCP server
// entries — never a raw key VALUE. The fs reads live here (the CLI has filesystem access);
// the classification rules live in core. homeDir/env/mcpServers are injectable for tests.

// mem0 env vars we treat as a credential signal (presence only, never the value).
const MEM0_ENV_KEYS = ["MEM0_API_KEY", "MEM0_TOKEN"] as const;

// Top-level key NAMES of a JSON config (e.g. ~/.mem0/config.json) — never the values.
function jsonKeyNames(path: string): string[] {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? Object.keys(parsed) : [];
  } catch {
    return [];
  }
}

// Key NAMES of a dotenv-style file (e.g. ~/.config/mem0/env) — the text LEFT of `=`, never the value.
function dotenvKeyNames(path: string): string[] {
  try {
    return readFileSync(path, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#") && line.includes("="))
      .map((line) => line.slice(0, line.indexOf("=")).trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function isMem0McpServer(server: ScannedMcpServer): boolean {
  if (/mem0/i.test(server.name)) return true;
  if (/mem0\.ai/i.test(server.raw.url ?? "")) return true;
  return /mem0\.ai|MEM0_API_KEY/i.test(JSON.stringify({ env: server.raw.env, headers: server.raw.headers }));
}

// Surface only the well-known env var NAME that supplies the token — never a literal value.
function mem0TokenEnvVar(server: ScannedMcpServer): string | undefined {
  return /MEM0_API_KEY/i.test(JSON.stringify({ env: server.raw.env, headers: server.raw.headers })) ? "MEM0_API_KEY" : undefined;
}

// `mem0` CLI presence on PATH. A stat/access check only: the binary is never spawned and no
// `--version` runs, so `version` stays undefined. Empty and relative PATH entries are skipped —
// both resolve against the caller's cwd, which would make "installed" depend on where `hub` ran.
function hasMem0Cli(pathEnv: string | undefined, platform: NodeJS.Platform): boolean {
  if (!pathEnv) return false;
  const candidates = platform === "win32" ? ["mem0", "mem0.cmd", "mem0.exe"] : ["mem0"];
  const delimiter = platform === "win32" ? ";" : ":";

  return pathEnv.split(delimiter).some((directory) => {
    if (!isAbsolute(directory)) return false;
    return candidates.some((candidate) => {
      const path = join(directory, candidate);
      try {
        accessSync(path, constants.X_OK);
        return statSync(path).isFile();
      } catch {
        return false;
      }
    });
  });
}

export function gatherMem0Probes(input: {
  env: NodeJS.ProcessEnv;
  homeDir: string;
  mcpServers?: ScannedMcpServer[];
  pathEnv?: string;
  platform?: NodeJS.Platform;
}): Mem0DetectionProbes {
  const envKeys = MEM0_ENV_KEYS.filter((name) => Boolean(input.env[name]?.trim()));
  const mem0UserId = input.env.MEM0_USER_ID?.trim() || undefined;

  const configFiles = [
    { path: join(input.homeDir, ".mem0", "config.json"), read: jsonKeyNames },
    { path: join(input.homeDir, ".config", "mem0", "env"), read: dotenvKeyNames }
  ].map(({ path, read }) => {
    const present = existsSync(path);
    return { path, present, keys: present ? read(path) : undefined };
  });

  const mcpServers = (input.mcpServers ?? scanImportableMcpServers(input.homeDir))
    .filter(isMem0McpServer)
    .map((server) => ({
      client: server.surface,
      serverName: server.name,
      url: server.raw.url,
      tokenEnvVar: mem0TokenEnvVar(server)
    }));

  const cli = hasMem0Cli(input.pathEnv ?? input.env.PATH, input.platform ?? process.platform) ? { installed: true as const } : undefined;

  return { envKeys, mem0UserId, configFiles, mcpServers, cli };
}
