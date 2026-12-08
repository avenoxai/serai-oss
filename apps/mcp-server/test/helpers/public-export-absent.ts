import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Some tests guard files that live only in the private source repository (internal docs,
 * agent skills, CI workflows, host scripts). The public export does not carry them, so those
 * tests skip there with a stated reason and keep their full force wherever the file exists.
 */
const repoRoot = resolve(fileURLToPath(new URL("../../../..", import.meta.url)));

export function repoPath(relativePath: string): string {
  return resolve(repoRoot, relativePath);
}

/** Returns a skip reason naming the first absent path, or `false` when every path exists. */
export function absentFromPublicExport(...relativePaths: string[]): string | false {
  const missing = relativePaths.find((path) => !existsSync(repoPath(path)));
  return missing ? `${missing} is not part of the public export` : false;
}

/** Call first in a test body: skips the test, with the reason, when a required path is absent. */
export function requireExportedPath(context: { skip: (note?: string) => void }, ...relativePaths: string[]): void {
  const reason = absentFromPublicExport(...relativePaths);
  if (reason) context.skip(reason);
}
