import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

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

export function listFilesRecursive(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir).sort();
  return entries.flatMap((entry) => {
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) return listFilesRecursive(path);
    return [path];
  });
}

export function runNode(workdir: string, scriptRelativePath: string, args: string[] = []): { ok: true; stdout: string; stderr: string } | { ok: false; stdout: string; stderr: string; error: string } {
  try {
    const stdout = execFileSync(process.execPath, [join(workdir, scriptRelativePath), ...args], {
      cwd: workdir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    });
    return { ok: true, stdout, stderr: "" };
  } catch (error) {
    const failure = error as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
    return {
      ok: false,
      stdout: String(failure.stdout ?? ""),
      stderr: String(failure.stderr ?? ""),
      error: failure.message ?? "node script failed"
    };
  }
}
