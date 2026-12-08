import { spawnSync } from "./lib/portable-spawn.mjs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
export { pnpmCommand } from "./lib/portable-spawn.mjs";
import { pnpmCommand } from "./lib/portable-spawn.mjs";
import { fullTierForkCap } from "./gate-fork-cap.mjs";

export function repoRootFromScript(metaUrl) {
  return resolve(fileURLToPath(new URL("..", metaUrl)));
}

// Every child this module spawns gets the same vitest fork cap the verify:fast FULL tier applies.
// Without it `pnpm verify:full` — and therefore `verify:prepush`, and therefore the deploy gate —
// ran `pnpm test` at vitest's DEFAULT fork count, so the load problem the cap exists to solve was
// only fixed for the pre-push hook and not for the deploy. An explicit VITEST_MAX_FORKS/
// VITEST_MIN_FORKS in the environment still wins, and an already-capped parent (verify:fast
// spawning quality-fast.mjs) simply passes its value straight through.
// Named for what it adds. verify-fast.mjs has `gateChildEnvironment`, which does something else
// (it strips the hook-local git variables); the two used to differ by a suffix only.
export function forkCappedChildEnvironment(env = process.env, overrides = {}) {
  return { ...env, ...fullTierForkCap(env).env, ...overrides };
}

// `git diff --check` prints each offending line, prefixed `+`, under its `<path>:<line>: <problem>`
// location. That line can carry a credential (a backlog row with trailing whitespace, say), and the
// verify:fast data lane promises never to echo one, so only the locations are printed.
export function diffCheckLocations(output) {
  return String(output ?? "").split("\n").filter(line => line && !line.startsWith("+"));
}

export function runDiffCheck(options = {}) {
  console.log("\n$ git diff --check (locations only)");
  const result = spawnSync("git", ["diff", "--check", "--no-color"], {
    cwd: options.cwd,
    env: forkCappedChildEnvironment(process.env, options.env ?? {}),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024
  });
  if (result.error) throw result.error;
  for (const line of diffCheckLocations(result.stdout)) console.log(line);
  if (result.stderr?.trim()) console.error(result.stderr.trim());
  if (result.status !== 0) {
    process.exitCode = result.status ?? 1;
    throw new Error(`git diff --check failed with exit code ${result.status}`);
  }
}

export function run(command, args, options = {}) {
  const { result, label } = runStatus(command, args, options);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.exitCode = result.status ?? 1;
    throw new Error(`${label} failed with exit code ${result.status}`);
  }
}

export function runStatus(command, args, options = {}) {
  const label = options.label ?? [command, ...args].join(" ");
  console.log(`\n$ ${label}`);
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: forkCappedChildEnvironment(process.env, options.env ?? {}),
    stdio: "inherit",
    encoding: "utf8"
  });
  return { result, label };
}

export function runPnpm(args, options = {}) {
  const cmd = pnpmCommand(args);
  run(cmd.command, cmd.args, { ...options, label: ["pnpm", ...args].join(" ") });
}

export function runPnpmStatus(args, options = {}) {
  const cmd = pnpmCommand(args);
  return runStatus(cmd.command, cmd.args, {
    ...options,
    label: ["pnpm", ...args].join(" ")
  });
}

export function hasFlag(flag) {
  return process.argv.slice(2).includes(flag);
}

export function flagValue(name) {
  const args = process.argv.slice(2);
  const equals = args.find((arg) => arg.startsWith(`${name}=`));
  if (equals) return equals.slice(name.length + 1);
  const index = args.indexOf(name);
  if (index >= 0) return args[index + 1];
  return undefined;
}
