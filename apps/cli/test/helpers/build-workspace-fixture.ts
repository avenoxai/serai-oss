import { execFile } from "node:child_process";
import {
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  writeFileSync
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { resolveTsxLoaderUrl } from "../tsx-loader-url.js";
import { linkDirectory } from "./fixture-links.js";

const packages = ["packages/core", "packages/bench", "apps/mcp-server", "apps/cli"] as const;

function inside(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix === "" || (!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`));
}

/**
 * Copy the real build inputs and outputs into an owned workspace. Bundle tests must rebuild and
 * tamper with their own files: a concurrent CLI file can be executing any published dist file.
 * Sources and existing incremental outputs keep their mtimes and get distinct inodes. Reflinks
 * reduce the cost where supported; COPYFILE_FICLONE falls back to a normal physical copy.
 *
 * Dependencies also live physically inside the fixture. The bundle builder attests esbuild's
 * exact realpaths and refuses inputs outside its workspace, so linking back to the checkout would
 * invalidate the provenance test. pnpm's directory links are recreated against the copied store,
 * including when a worktree itself links to a shared node_modules or .pnpm directory.
 *
 * This walk is synchronous and blocks its thread for the whole copy. Suites call
 * {@link copyBuildWorkspace}, which runs it in a child process; call this directly only for a
 * small fixture.
 */
export function copyBuildWorkspaceSync(sourceRoot: string, fixtureRoot: string): void {
  const source = realpathSync(sourceRoot);
  const fixture = realpathSync(fixtureRoot);
  if (inside(source, fixture) || inside(fixture, source)) {
    throw new Error("A build fixture must be separate from the source checkout");
  }
  const options = { recursive: true, preserveTimestamps: true, mode: constants.COPYFILE_FICLONE };
  const excluded = (path: string) => {
    const name = basename(path);
    return name === ".git" || name === ".compile-cache" || name.startsWith(".env");
  };
  const copySource = (path: string, optional = false) => {
    const from = join(source, path);
    if (optional && !existsSync(from)) return;
    cpSync(from, join(fixture, path), {
      ...options,
      filter: (entry) => {
        if (excluded(entry)) return false;
        // Never read through a source link into an operator directory or another checkout.
        if (lstatSync(entry).isSymbolicLink()) throw new Error(`Linked build input is not an owned fixture source: ${entry}`);
        return true;
      }
    });
  };
  for (const path of [
    "package.json",
    "pnpm-workspace.yaml",
    "tsconfig.base.json",
    "scripts/finalize-package-dist.mjs",
    "scripts/bench-host-command.mjs"
  ]) copySource(path);
  for (const path of packages) {
    for (const input of ["package.json", "tsconfig.json", "src"]) copySource(`${path}/${input}`);
    copySource(`${path}/dist`, true);
  }
  for (const path of ["apps/cli/scripts", "apps/cli/bin", "apps/cli/startup-color-env.mjs", "apps/cli/tsconfig.source.json"]) copySource(path);
  for (const path of [".agents/skills", "integrations/hermes"]) copySource(path, true);

  const nodeModules = ["node_modules", ...packages.map((path) => `${path}/node_modules`)];
  const store = "node_modules/.pnpm";
  const roots = nodeModules.map((path) => ({ from: realpathSync(join(source, path)), to: join(fixture, path) }));
  roots.push({ from: realpathSync(join(source, store)), to: join(fixture, store) });
  const mappings = [
    ...roots,
    { from: source, to: fixture },
    // Workspace links in a shared installation still name that installation's checkout.
    { from: dirname(roots[0]!.from), to: fixture }
  ].sort((left, right) => right.from.length - left.from.length);
  const links: { from: string; to: string }[] = [];
  for (const root of roots) {
    cpSync(root.from, root.to, {
      ...options,
      filter: (entry, destination) => {
        if (excluded(entry)) return false;
        // Copy a possibly shared virtual store once, through its real directory below.
        if (root.to === join(fixture, "node_modules") && relative(root.from, entry) === ".pnpm") return false;
        if (lstatSync(entry).isSymbolicLink()) {
          links.push({ from: entry, to: destination });
          return false;
        }
        return true;
      }
    });
  }
  for (const link of links) {
    // Match canonical roots against canonical targets too: macOS's /var alias and
    // /private/var name the same directory, including for an absolute symlink target.
    const target = realpathSync(resolve(dirname(link.from), readlinkSync(link.from)));
    const mapping = mappings.find((item) => inside(item.from, target));
    if (!mapping) throw new Error(`Dependency link escapes the copied workspace and pnpm store: ${link.from}`);
    const ownedTarget = join(mapping.to, relative(mapping.from, target));
    mkdirSync(dirname(link.to), { recursive: true });
    if (statSync(link.from).isDirectory()) linkDirectory(ownedTarget, link.to);
    else {
      // A file alias needs no symlink capability on Windows; retain the actual dependency bytes.
      cpSync(link.from, link.to, { ...options, dereference: true });
    }
  }
  writeFileSync(join(fixture, ".gitignore"), "node_modules/\ndist/\n");
}

const execFileAsync = promisify(execFile);
const copyChild = fileURLToPath(new URL("./build-workspace-copy-child.ts", import.meta.url));

/**
 * {@link copyBuildWorkspaceSync} in a child process, awaited, so the Vitest worker keeps turning its
 * event loop while the copy runs. Run in the worker it held the loop for 69 s on a loaded CI runner
 * (cli-bundle setup 101.9 s, its awaited builds 33 s): Vitest 3.2.7 gives an onTaskUpdate reply 60 s,
 * so FULL 10000000087 failed CLI 1/4 and 3/4 with "Timeout calling onTaskUpdate" and every test green.
 * An fs.promises copy also frees the loop, but with 80 extra busy processes it took 30-34 s where
 * cpSync took 12-19 s, which the bundle setup budget cannot absorb. The child keeps the cpSync cost
 * (13-14 s in the same runs, with no event-loop stall over 54 ms in the worker).
 * A refusal or copy failure rejects with the child's own error message; a timeout names itself.
 */
export async function copyBuildWorkspace(sourceRoot: string, fixtureRoot: string, options: { timeoutMs?: number } = {}): Promise<void> {
  try {
    await execFileAsync(process.execPath, ["--import", resolveTsxLoaderUrl(), copyChild, sourceRoot, fixtureRoot], {
      encoding: "utf8",
      timeout: options.timeoutMs ?? 0
    });
  } catch (error) {
    const failure = error as Error & { stderr?: string; killed?: boolean; signal?: string | null };
    if (failure.killed) throw new Error(`copyBuildWorkspace: the copy child was killed (${failure.signal}) after ${options.timeoutMs} ms`);
    throw new Error(failure.stderr?.trim() || failure.message);
  }
}
