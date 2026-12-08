import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

export function pass(evidence: string[]): { success: true; evidence: string[] } {
  return { success: true, evidence };
}

export function fail(evidence: string[]): { success: false; evidence: string[] } {
  return { success: false, evidence };
}

export function readText(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  return readFileSync(path, "utf8");
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function listFilesRecursive(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const root = realpathSync(dir);
  return listFilesRecursiveSafe(dir, root, new Set([root]));
}

function listFilesRecursiveSafe(dir: string, root: string, seenDirs: Set<string>): string[] {
  return readdirSync(dir)
    .sort()
    .flatMap((entry) => {
      const path = join(dir, entry);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) return [];
      if (!stat.isDirectory()) return [path];

      const realPath = realpathSync(path);
      if (!isInside(root, realPath) || seenDirs.has(realPath)) return [];
      seenDirs.add(realPath);
      return listFilesRecursiveSafe(path, root, seenDirs);
    });
}

export const DEFAULT_RUN_NODE_TIMEOUT_MS = 5_000;

export function runNode(
  workdir: string,
  scriptRelativePath: string,
  args: string[] = [],
  options: { timeoutMs?: number; env?: Record<string, string> } = {}
): { ok: true; stdout: string; stderr: string } | { ok: false; stdout: string; stderr: string; error: string } {
  const requestedTimeoutMs = options.timeoutMs ?? DEFAULT_RUN_NODE_TIMEOUT_MS;
  const timeoutMs = Number.isFinite(requestedTimeoutMs) && requestedTimeoutMs > 0 ? requestedTimeoutMs : DEFAULT_RUN_NODE_TIMEOUT_MS;
  try {
    const stdout = execFileSync(process.execPath, [join(workdir, scriptRelativePath), ...args], {
      cwd: workdir,
      encoding: "utf8",
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs
    });
    return { ok: true, stdout, stderr: "" };
  } catch (error) {
    const failure = error as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string; code?: string };
    return {
      ok: false,
      stdout: String(failure.stdout ?? ""),
      stderr: String(failure.stderr ?? ""),
      error: failure.code === "ETIMEDOUT" ? `node script timed out after ${timeoutMs}ms` : failure.message ?? "node script failed"
    };
  }
}
