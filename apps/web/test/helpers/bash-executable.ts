import { statSync } from "node:fs";
import { win32 as win32Path } from "node:path";

// The deploy-lane suites source the real scripts/deploy.sh, so they need a real bash rather than a
// Node port of its functions.
//
// POSIX: the bare name `bash`, resolved through PATH exactly as before. scripts/deploy.sh starts
// with `#!/usr/bin/env bash`, so that is the interpreter an operator's deploy runs under, and the
// suites must prove the script against it. A fixed /bin/bash would be a different shell on macOS
// (3.2) and is absent on hosts that only ship /bin/sh.
//
// Windows: the bare name resolves to the WSL stub in System32, which fails with
// `execvpe(/bin/bash) failed` when no distro is installed and takes every sourcing case down
// (issue #296). There the interpreter comes from the fixed Git for Windows install locations and
// PATH is never consulted. Those locations are derived from the ProgramFiles / LOCALAPPDATA
// environment, so this is a way to find a working bash on a developer machine, not a trust
// boundary: whoever controls that environment already controls the test run.

export interface BashExecutableProbe {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  isFile: (candidate: string) => boolean;
}

export const NO_WIN32_BASH_MESSAGE =
  "No Git for Windows bash.exe was found in the fixed install locations; it is needed to source scripts/deploy.sh.";

function isRegularFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    // An unavailable candidate is skipped in favor of the next fixed path.
    return false;
  }
}

/** Fixed Git for Windows locations, in probe order. Unset roots contribute nothing. */
export function win32BashCandidates(env: Record<string, string | undefined>): string[] {
  const programFiles = env.ProgramFiles;
  const programFilesX86 = env["ProgramFiles(x86)"];
  const localAppData = env.LOCALAPPDATA;
  return [
    programFiles && win32Path.join(programFiles, "Git", "bin", "bash.exe"),
    programFiles && win32Path.join(programFiles, "Git", "usr", "bin", "bash.exe"),
    programFilesX86 && win32Path.join(programFilesX86, "Git", "bin", "bash.exe"),
    localAppData && win32Path.join(localAppData, "Programs", "Git", "bin", "bash.exe"),
    localAppData && win32Path.join(localAppData, "Programs", "Git", "usr", "bin", "bash.exe")
  ].filter((candidate): candidate is string => Boolean(candidate));
}

export function resolveBashExecutable(probe: BashExecutableProbe): string {
  if (probe.platform !== "win32") return "bash";
  for (const candidate of win32BashCandidates(probe.env)) {
    if (probe.isFile(candidate)) return candidate;
  }
  throw new Error(NO_WIN32_BASH_MESSAGE);
}

let resolved: string | undefined;

/** The bash to spawn for the deploy-lane suites; resolved once per test file. */
export function bashExecutable(): string {
  resolved ??= resolveBashExecutable({ platform: process.platform, env: process.env, isFile: isRegularFile });
  return resolved;
}
