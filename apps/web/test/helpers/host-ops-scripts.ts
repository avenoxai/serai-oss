import { existsSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Host-operations scripts (deploy, host pull, deploy metadata, ...) run only on the private
 * deployment host and are excluded from the public export (public-export.json). Suites that
 * read or source them skip, with this reason, in a tree that does not carry them, and run
 * normally wherever the scripts are present.
 */
export interface HostOpsScript {
  readonly relativePath: string;
  readonly path: string;
  readonly present: boolean;
}

export function hostOpsScript(repoRoot: string, relativePath: string): HostOpsScript {
  const path = resolve(repoRoot, relativePath);
  return { relativePath, path, present: existsSync(path) };
}

export function hostOpsSkipReason(script: HostOpsScript): string {
  return `${script.relativePath} is a private host-operations script excluded from the public export`;
}

/** Skip the current test (callable from a test body or a beforeEach hook) when a script is absent. */
export function requireHostOpsScripts(
  context: { skip: (condition: boolean, note?: string) => void },
  ...scripts: HostOpsScript[]
): void {
  for (const script of scripts) context.skip(!script.present, hostOpsSkipReason(script));
}
