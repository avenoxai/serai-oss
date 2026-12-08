import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const batteryDir = fileURLToPath(new URL("../../battery/v1/", import.meta.url));

export const batteryV2Dir = fileURLToPath(new URL("../../battery/v2/", import.meta.url));

export const batteryV3Dir = fileURLToPath(new URL("../../battery/v3/", import.meta.url));

export async function copyTaskFixture(taskId: string, dir: string = batteryDir): Promise<string> {
  const workdir = mkdtempForTask(taskId);
  cpSync(join(dir, taskId, "fixture"), workdir, { recursive: true });
  await runTaskSetup(taskId, workdir, dir);
  return workdir;
}

function mkdtempForTask(taskId: string): string {
  return mkdtempSync(join(tmpdir(), `bench-${taskId}-`));
}

export async function runTaskSetup(taskId: string, workdir: string, dir: string = batteryDir): Promise<void> {
  const setupPath = join(dir, taskId, "setup.ts");
  if (!existsSync(setupPath)) return;
  const module = (await import(pathToFileURL(setupPath).href)) as { setup?: unknown };
  if (typeof module.setup !== "function") throw new Error(`${taskId}: setup.ts must export setup(workdir)`);
  await module.setup(workdir);
}

export function removeWorkdir(workdir: string): void {
  rmSync(workdir, { recursive: true, force: true });
}

export function writeText(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content.endsWith("\n") ? content : `${content}\n`);
}

export function readAllText(dir: string): string {
  return listFilesRecursive(dir)
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");
}

export function listFilesRecursive(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .flatMap((entry) => {
      const path = join(dir, entry);
      const stat = statSync(path);
      if (stat.isDirectory()) return listFilesRecursive(path);
      return [path];
    });
}

export const batteryV4Dir = fileURLToPath(new URL("../../battery/v4/", import.meta.url));

export const batteryV5Dir = fileURLToPath(new URL("../../battery/v5/", import.meta.url));

export const batteryV6Dir = fileURLToPath(new URL("../../battery/v6/", import.meta.url));

export const batteryV10Dir = fileURLToPath(new URL("../../battery/v10/", import.meta.url));

export const batteryV10AbsDir = fileURLToPath(new URL("../../battery/v10-abs/", import.meta.url));
