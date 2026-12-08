import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { platform, totalmem } from "node:os";
import { basename } from "node:path";
import type { FleetSystemResources } from "@serai/core";

type HostPlatform = NodeJS.Platform;
type ProbeExec = (command: string, args: readonly string[]) => { status: number | null; stdout: string };
type HostPressure = Pick<FleetSystemResources,
  "swapTotalBytes" | "swapUsedBytes" | "swapPressurePlatform" | "totalMemoryBytes" | "freeMemoryBytes" | "nodeProcessCount" | "mcpProcessCount" | "possibleMcpHostProcessCount">;

function defaultExec(command: string, args: readonly string[]): { status: number | null; stdout: string } {
  const result = spawnSync(command, [...args], { encoding: "utf8", timeout: 2_000, maxBuffer: 1024 * 1024 });
  return { status: result.status, stdout: typeof result.stdout === "string" ? result.stdout : "" };
}

export function parseLinuxSwapUsage(output: string): Pick<HostPressure, "swapTotalBytes" | "swapUsedBytes"> | undefined {
  const total = /^SwapTotal:\s+(\d+)\s+kB$/m.exec(output);
  const free = /^SwapFree:\s+(\d+)\s+kB$/m.exec(output);
  if (!total || !free) return undefined;
  const totalKiB = Number(total[1]);
  const freeKiB = Number(free[1]);
  if (!Number.isSafeInteger(totalKiB * 1024) || !Number.isSafeInteger(freeKiB * 1024) || freeKiB > totalKiB) return undefined;
  return { swapTotalBytes: totalKiB * 1024, swapUsedBytes: (totalKiB - freeKiB) * 1024 };
}

export function parseDarwinSwapUsage(output: string): Pick<HostPressure, "swapTotalBytes" | "swapUsedBytes"> | undefined {
  const match = /vm\.swapusage:\s+total\s*=\s*(\d+(?:\.\d+)?)([KMG])\s+used\s*=\s*(\d+(?:\.\d+)?)([KMG])/i.exec(output);
  if (!match) return undefined;
  const multiplier = (unit: string) => 1024 ** ({ K: 1, M: 2, G: 3 }[unit.toUpperCase() as "K" | "M" | "G"]);
  const swapTotalBytes = Number(match[1]) * multiplier(match[2]!);
  const swapUsedBytes = Number(match[3]) * multiplier(match[4]!);
  if (!Number.isFinite(swapTotalBytes) || !Number.isFinite(swapUsedBytes)
    || swapTotalBytes < 0 || swapUsedBytes < 0 || swapUsedBytes > swapTotalBytes) return undefined;
  return { swapTotalBytes, swapUsedBytes };
}

/** `ps comm` contains executable paths, never argv. Electron hosts are candidates, not confirmed MCP servers. */
export function processCountsFromCommandNames(output: string): Pick<HostPressure, "nodeProcessCount" | "mcpProcessCount" | "possibleMcpHostProcessCount"> {
  let nodeProcessCount = 0;
  let mcpProcessCount = 0;
  let possibleMcpHostProcessCount = 0;
  for (const line of output.split("\n")) {
    const executable = line.trim();
    if (!executable || /^node(?:js)?\s/i.test(executable)) continue;
    const command = basename(executable);
    if (/^node(?:js)?$/i.test(command)) nodeProcessCount++;
    if (/(?:^|[-_])mcp(?:[-_]|$)/i.test(command)) mcpProcessCount++;
    if (/^Claude Helper(?: \(Renderer\))?$/i.test(command)) possibleMcpHostProcessCount++;
  }
  return { nodeProcessCount, mcpProcessCount, possibleMcpHostProcessCount };
}

const DOCTOR_HOST_RESOURCES_ENV_ERROR = "SERAI_DOCTOR_HOST_RESOURCES must be a JSON object whose numeric fields are non-negative finite numbers.";
const DOCTOR_HOST_RESOURCE_NUMBERS = [
  "swapTotalBytes", "swapUsedBytes", "totalMemoryBytes", "freeMemoryBytes", "nodeProcessCount", "mcpProcessCount", "possibleMcpHostProcessCount"
] as const;

/**
 * `SERAI_DOCTOR_HOST_RESOURCES` is a test-only hook, the host-pressure twin of
 * `SERAI_DOCTOR_PROCESS_TABLE`: a JSON object that stands in for the readings `hub doctor`
 * reports and judges its verdict on, so a doctor spawned by a test does not inherit the swap
 * state of the machine running the suite. `{}` means "no readings". Only the doctor report
 * consults it; gate and fleet admission keep reading the host.
 */
export function doctorHostResourcesFromTestEnv(env: NodeJS.ProcessEnv): HostPressure | undefined {
  const serialized = env.SERAI_DOCTOR_HOST_RESOURCES;
  if (serialized === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    throw new Error(DOCTOR_HOST_RESOURCES_ENV_ERROR);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(DOCTOR_HOST_RESOURCES_ENV_ERROR);
  const record = parsed as Record<string, unknown>;
  const readings: HostPressure = {};
  for (const key of DOCTOR_HOST_RESOURCE_NUMBERS) {
    const value = record[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error(DOCTOR_HOST_RESOURCES_ENV_ERROR);
    readings[key] = value;
  }
  const swapPlatform = record.swapPressurePlatform;
  if (swapPlatform !== undefined) {
    if (swapPlatform !== "darwin" && swapPlatform !== "linux") throw new Error(DOCTOR_HOST_RESOURCES_ENV_ERROR);
    readings.swapPressurePlatform = swapPlatform;
  }
  return readings;
}

export function collectHostResourcePressure(input: {
  hostPlatform?: HostPlatform;
  exec?: ProbeExec;
  readMeminfo?: () => string;
} = {}): HostPressure {
  const hostPlatform = input.hostPlatform ?? platform();
  const exec = input.exec ?? defaultExec;
  let swap: Pick<HostPressure, "swapTotalBytes" | "swapUsedBytes"> | undefined;
  let memory: Pick<HostPressure, "totalMemoryBytes" | "freeMemoryBytes"> = {};
  try {
    if (hostPlatform === "darwin") {
      const result = exec("sysctl", ["vm.swapusage"]);
      if (result.status === 0) swap = parseDarwinSwapUsage(result.stdout);
    } else if (hostPlatform === "linux") {
      const meminfo = (input.readMeminfo ?? (() => readFileSync("/proc/meminfo", "utf8")))();
      swap = parseLinuxSwapUsage(meminfo);
      const memoryBytes = (field: string): number | undefined => {
        const match = new RegExp(`^${field}:\\s+(\\d+)\\s+kB$`, "m").exec(meminfo);
        const bytes = match ? Number(match[1]) * 1024 : undefined;
        return bytes !== undefined && Number.isSafeInteger(bytes) ? bytes : undefined;
      };
      const totalMemoryBytes = memoryBytes("MemTotal");
      const freeMemoryBytes = memoryBytes("MemAvailable");
      if (totalMemoryBytes !== undefined && totalMemoryBytes > 0) {
        memory = { totalMemoryBytes, ...(freeMemoryBytes !== undefined && freeMemoryBytes <= totalMemoryBytes ? { freeMemoryBytes } : {}) };
      }
    }
  } catch { /* Missing host probe is reported as unavailable, never fabricated as zero. */ }

  let counts: Pick<HostPressure, "nodeProcessCount" | "mcpProcessCount" | "possibleMcpHostProcessCount"> | undefined;
  try {
    const result = exec("ps", ["-axo", "comm="]);
    if (result.status === 0) counts = processCountsFromCommandNames(result.stdout);
  } catch { /* The process table may be unavailable in restricted runtimes. */ }
  return { ...swap, ...memory,
    ...(swap && hostPlatform === "darwin" ? { swapPressurePlatform: "darwin" as const, totalMemoryBytes: totalmem() } : {}),
    ...(swap && hostPlatform === "linux" ? { swapPressurePlatform: "linux" as const } : {}), ...counts };
}
