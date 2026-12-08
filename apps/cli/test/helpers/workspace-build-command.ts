export interface WorkspaceBuildCommand {
  command: string;
  args: string[];
}

export interface WorkspaceBuildCommandOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  fileExists?: (file: string) => boolean;
}

type PnpmCommand = (args: string[], options: WorkspaceBuildCommandOptions) => WorkspaceBuildCommand;

/**
 * The argv that builds one workspace package, ready for `execFile` with no shell.
 *
 * POSIX keeps `corepack pnpm --filter <workspace> build`. Windows cannot exec `corepack` without
 * a shell — it exists there only as a `corepack.cmd` shim, so the spawn fails with ENOENT — and
 * running the shim through `cmd.exe` would re-parse the arguments. The repository's portable
 * spawn helper resolves pnpm's own Node entry point instead (the running pnpm, or the one a
 * Corepack/npm install put on PATH), so the arguments stay literal argv values.
 */
export async function workspaceBuildCommand(
  workspace: string,
  options: WorkspaceBuildCommandOptions = {}
): Promise<WorkspaceBuildCommand> {
  const args = ["--filter", workspace, "build"];
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") return { command: "corepack", args: ["pnpm", ...args] };
  const { pnpmCommand } = await import(
    new URL("../../../../scripts/lib/portable-spawn.mjs", import.meta.url).href
  ) as { pnpmCommand: PnpmCommand };
  return pnpmCommand(args, { ...options, platform });
}
