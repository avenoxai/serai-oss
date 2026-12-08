import { existsSync, readFileSync } from "node:fs";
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

interface PublicExportPolicy {
  include: string[];
  exclude: string[];
}

function readPublicExportPolicy(): PublicExportPolicy {
  return JSON.parse(readFileSync(repoPath("public-export.json"), "utf8")) as PublicExportPolicy;
}

const selects = (path: string, selector: string): boolean =>
  selector.endsWith("/") ? path.startsWith(selector) : path === selector;

/**
 * Whether the committed public-export policy ships this repository-relative path (included and
 * not excluded). The policy file ships in both trees, so a test can tell a file the export
 * deliberately leaves out from one that went missing.
 */
export function exportedByPublicPolicy(relativePath: string): boolean {
  const policy = readPublicExportPolicy();
  return policy.include.some((selector) => selects(relativePath, selector)) &&
    !policy.exclude.some((selector) => selects(relativePath, selector));
}

/** A path must exist unless the public export deliberately leaves it out. */
export function presentOrUnexported(relativePath: string): boolean {
  return existsSync(repoPath(relativePath)) || !exportedByPublicPolicy(relativePath);
}
