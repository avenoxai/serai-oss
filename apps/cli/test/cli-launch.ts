import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveTsxLoaderUrl } from "./tsx-loader-url.js";

// How the CLI subprocess suites start `hub`. This is the one switch between the two launch forms.
//
// By default every spawn runs the TypeScript source through tsx, so whatever is under src/ is
// what the next run executes and no build is needed. FULL CI builds @serai/cli from the same
// checkout before its CLI shards and sets SERAI_TEST_BUILT_CLI=1 for them: each spawn then runs
// the compiled entry with the same argv, env, cwd, stdin and timeouts, without paying the tsx
// transform of the whole CLI in every child. Turn it on locally only right after a build; with
// the switch on, the suite tests whatever dist/index.js holds.
//
// With the switch on and no dist/index.js, every spawn throws. It never falls back to source: a
// silent fallback would report a green built-CLI run that never ran the built CLI.

export const BUILT_CLI_ENV = "SERAI_TEST_BUILT_CLI";

const cliPackageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const cliSourceEntry = resolve(cliPackageRoot, "src", "index.ts");
export const cliBuiltEntry = resolve(cliPackageRoot, "dist", "index.js");
export const hubHookSourceEntry = resolve(cliPackageRoot, "src", "hub-hook.ts");
export const hubHookBuiltEntry = resolve(cliPackageRoot, "dist", "hub-hook.js");

export interface CliLaunchOptions {
  env?: NodeJS.ProcessEnv;
  fileExists?: (path: string) => boolean;
}

/** Whether the suite was asked to run the built CLI. Only "1" turns it on; a typo fails loudly. */
export function builtCliRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[BUILT_CLI_ENV];
  if (value === undefined || value === "" || value === "0") return false;
  if (value === "1") return true;
  throw new Error(`${BUILT_CLI_ENV} must be "1" (built CLI) or unset/"0" (TypeScript source); got ${JSON.stringify(value)}`);
}

/**
 * The argv after `process.execPath` that runs `hub <args>`.
 *
 * `sourceLaunch` is the source-mode prefix the call site uses before `args` (its tsx form and the
 * `src/index.ts` entry); it is returned unchanged when the switch is off. When the switch is on
 * the whole prefix is replaced by the built entry and `args` are passed through untouched.
 */
export function cliNodeArgs(
  args: readonly string[],
  sourceLaunch: readonly string[] = ["--import", resolveTsxLoaderUrl(), cliSourceEntry],
  options: CliLaunchOptions = {}
): string[] {
  return entryNodeArgs("cliNodeArgs", cliSourceEntry, cliBuiltEntry, args, sourceLaunch, options);
}

/**
 * {@link cliNodeArgs} for the slim `hub-hook` bin: `sourceLaunch` must end with `src/hub-hook.ts`,
 * and the switch replaces it with the `dist/hub-hook.js` the same build produces. A hook suite whose
 * budget counts from the launch (SERAI_HOOK_STARTED_AT) then stops spending it on the tsx transform.
 */
export function hubHookNodeArgs(
  args: readonly string[],
  sourceLaunch: readonly string[] = ["--import", resolveTsxLoaderUrl(), hubHookSourceEntry],
  options: CliLaunchOptions = {}
): string[] {
  return entryNodeArgs("hubHookNodeArgs", hubHookSourceEntry, hubHookBuiltEntry, args, sourceLaunch, options);
}

function entryNodeArgs(
  name: string,
  sourceEntry: string,
  builtEntry: string,
  args: readonly string[],
  sourceLaunch: readonly string[],
  options: CliLaunchOptions
): string[] {
  const entry = sourceLaunch.at(-1);
  if (entry === undefined || resolve(entry) !== sourceEntry) {
    throw new Error(`${name}: the source launch must end with ${sourceEntry}; got ${JSON.stringify(sourceLaunch)}`);
  }
  if (!builtCliRequested(options.env ?? process.env)) return [...sourceLaunch, ...args];
  const fileExists = options.fileExists ?? existsSync;
  if (!fileExists(builtEntry)) {
    throw new Error(
      `${BUILT_CLI_ENV}=1 but ${builtEntry} does not exist. Build the CLI first ` +
      "(pnpm -r --filter '@serai/cli...' build) or unset the switch to run the TypeScript source."
    );
  }
  return [builtEntry, ...args];
}
