// Resolve the shell-quoted invocation a Claude Code / Codex / Hermes hook should fire to reach
// this CLI. Three real-world install shapes need to all work without the user editing settings
// by hand:
//
//   1. `hub` is on $PATH (npm install -g, pnpm link --global, or curl|sh install)
//   2. a checkout — this module sits in `apps/cli/src` (tsx) or `apps/cli/dist` (built) and
//      `apps/cli/src/index.ts` exists beside it. Both resolve to the same freshness-checking
//      launcher (`bin/dev-hook.mjs`), so the baked command does not depend on whether the dist
//      happened to be fresh when `hub connect` ran.
//   3. built package without sources — only `dist/` ships; the compiled entry next to this
//      module is run through node (`hub-launcher.mjs` when present).
//
// Cases 2 and 3 are anchored to THIS MODULE's own location, never to `process.argv[1]`: when the
// CLI code is imported by another program (a test worker, a bench harness, any embedding host)
// argv[1] is that host's entry script, and baking it would register the host as the CLI.
//
// The error this resolver guards against is "Stop hook error: /bin/sh: hub: command not found" —
// the hooks were wired assuming case 1 but the user is in case 2 or 3. Detection runs once at
// connect time; the resulting absolute path is baked into settings.json / hooks.json and stays
// valid for that machine until the next `hub connect`.
import { existsSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";

const HUB_INVOCATION_OVERRIDE = "SERAI_HUB_INVOCATION";
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * The CLI entry script that owns `moduleDir` (the directory this module was loaded from).
 * A checkout has `src/index.ts` next to both `src/` and `dist/`, so source and built callers
 * name the same entry and therefore emit the same content-addressed hook/MCP command. A package
 * that ships only compiled output falls back to the compiled entry beside this module.
 */
export function cliEntryForModuleDir(
  moduleDir: string,
  fileExists: (path: string) => boolean = (path) => existsSync(path)
): string {
  const sourceEntry = resolve(moduleDir, "..", "src", "index.ts");
  return fileExists(sourceEntry) ? sourceEntry : resolve(moduleDir, "index.js");
}

const CLI_ARGV = [process.execPath, cliEntryForModuleDir(MODULE_DIR)] as const;

export interface ResolverEnv {
  argv: readonly string[];
  execPath: string;
  env: Readonly<Record<string, string | undefined>>;
  fileExists?: (path: string) => boolean;
  whichHub?: () => string | null;
  /** Platform the resolved command will run on. Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Regular-file probe for the `hub-hook` PATH lookup. Defaults to a real `stat`. */
  pathIsFile?: (path: string) => boolean;
}

function realEnv(): ResolverEnv {
  return {
    // Library callers may be hosted by a worker or another program; its argv is not our CLI.
    argv: CLI_ARGV,
    execPath: process.execPath,
    env: process.env,
    fileExists: (path) => existsSync(path),
    whichHub: () => whichHubFromPath(process.env.PATH, "hub", { pathExt: process.env.PATHEXT })
  };
}

export interface WhichHubOptions {
  /** Defaults to `process.platform`. Only the exact value `"win32"` enables PATHEXT lookup. */
  platform?: NodeJS.Platform;
  /** Raw `PATHEXT` value (win32 only). Defaults to `.COM;.EXE;.BAT;.CMD`. */
  pathExt?: string;
  /** Regular-file probe. Defaults to a real `stat` that swallows ENOENT / EACCES. */
  isFile?: (path: string) => boolean;
}

const DEFAULT_WINDOWS_PATHEXT = ".COM;.EXE;.BAT;.CMD";
/** The only extensions Windows starts as a process without a command interpreter. */
const WINDOWS_DIRECT_EXECUTABLE_EXTENSIONS: ReadonlySet<string> = new Set([".exe", ".com"]);

function statIsFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    // ENOENT / EACCES — skip and try the next PATH entry.
    return false;
  }
}

/**
 * PATHEXT as a list of plain, lower-cased extensions. Anything that is not `.` followed by
 * word characters is dropped: an extension is appended to `<PATH entry>\<bin>`, so a value
 * carrying a separator or `..` could otherwise name a file outside that PATH entry.
 */
function windowsPathExtensions(rawPathExt: string | undefined): string[] {
  const raw = rawPathExt && rawPathExt.trim().length > 0 ? rawPathExt : DEFAULT_WINDOWS_PATHEXT;
  const extensions: string[] = [];
  for (const part of raw.split(";")) {
    const extension = part.trim().toLowerCase();
    if (/^\.[a-z0-9_-]+$/.test(extension) && !extensions.includes(extension)) extensions.push(extension);
  }
  return extensions;
}

/** `C:\dir` or `\\server\share`: independent of the current directory AND the current drive. */
function isFullyQualifiedWindowsPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || /^[\\/]{2}[^\\/]/.test(value);
}

/**
 * Resolve the `hub` binary from $PATH. Walks each PATH entry in order and returns the first
 * `<entry>/hub` that is an existing regular file, or null. Inlined rather than shelled out so
 * it stays sync.
 *
 * POSIX: `path.delimiter`, exact name only — unchanged.
 *
 * win32: entries are split on `;`. Per entry the exact name is tried first (as before), then
 * `<bin><ext>` for every PATHEXT extension, which is how `hub.cmd` / `hub.exe` are found. The
 * lookup never searches anything PATH does not already name: PATHEXT candidates are only tried
 * in fully-qualified entries (so an empty, `.` or drive-relative entry cannot make the current
 * directory win), and the current directory is never searched implicitly the way cmd.exe does.
 */
export function whichHubFromPath(
  rawPath: string | undefined,
  bin = "hub",
  options: WhichHubOptions = {}
): string | null {
  if (!rawPath) return null;
  const isFile = options.isFile ?? statIsFile;
  if ((options.platform ?? process.platform) !== "win32") {
    for (const entry of rawPath.split(delimiter)) {
      if (!entry) continue;
      const candidate = join(entry, bin);
      if (isFile(candidate)) return candidate;
    }
    return null;
  }
  const extensions = windowsPathExtensions(options.pathExt);
  for (const entry of rawPath.split(win32.delimiter)) {
    if (!entry) continue;
    const exact = win32.join(entry, bin);
    if (isFile(exact)) return exact;
    if (!isFullyQualifiedWindowsPath(entry)) continue;
    for (const extension of extensions) {
      const candidate = `${exact}${extension}`;
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Whether the bare name (`hub`, `hub-hook`) may be baked for a PATH match.
 *
 * Off win32 every match qualifies (unchanged). On win32 only a directly startable `.exe` / `.com`
 * does: the baked command is run by hosts that start it without cmd.exe — an MCP client spawning
 * argv, Git's `sh` for the vault hook — and none of those resolve a `.cmd` / `.bat` (or other
 * interpreter-run PATHEXT type) from a bare name. An extension-less match does not qualify either:
 * on Windows it is the `sh` shim `hub connect` installs, which a shell-less spawn cannot start
 * (#330). Such a match falls through to the absolute `node <launcher>` form, which works under
 * every host.
 */
function bareNameResolvesFor(match: string, platform: NodeJS.Platform): boolean {
  if (platform !== "win32") return true;
  return WINDOWS_DIRECT_EXECUTABLE_EXTENSIONS.has(win32.extname(match).toLowerCase());
}

/** win32 only: a PATH match this process can start directly, with no shell, by absolute path. */
function isWindowsDirectExecutable(match: string): boolean {
  return isFullyQualifiedWindowsPath(match)
    && WINDOWS_DIRECT_EXECUTABLE_EXTENSIONS.has(win32.extname(match).toLowerCase());
}

type PathFlavor = Pick<typeof posix, "dirname" | "isAbsolute" | "join" | "resolve">;

/**
 * Path functions matching the entry script's own flavour. A POSIX-shaped entry is handled with
 * POSIX rules even on a win32 host (fixtures, and nothing else: a real win32 argv is always
 * drive-qualified); everything else uses the host's rules. Identity on POSIX hosts.
 */
function pathFlavorFor(entry: string): PathFlavor {
  return entry.startsWith("/") && !entry.includes("\\") ? posix : { dirname, isAbsolute, join, resolve };
}

/** Shell-quote a token. Single-quote is safe for everything except literal single quotes. */
export function shellQuote(value: string): string {
  if (value.length === 0) return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Format a token for operator-facing display in remediations and doctor output.
 *
 * DISPLAY ONLY. Nothing may execute, spawn or persist this string: `shellQuote` stays the quoter
 * for everything baked into git hooks, settings.json and daemon configurations, where Windows
 * hosts run Git's `sh` (an unquoted backslash is an escape character there).
 *
 * Off win32 the result is `shellQuote(value)`, byte for byte.
 *
 * On win32 the line is pasted into cmd.exe or PowerShell, which share no quoting syntax, so only
 * renderings that mean the same thing in both are produced:
 *   - A token made of path characters only (`C:\repo\dev-hook.mjs`) is left bare. `,`, `=` and `@`
 *     are not in that set: cmd.exe splits a command name on `,` and `=`, and PowerShell reads `,`
 *     as the array operator and a leading `@` as splatting.
 *   - Anything else is double-quoted: cmd.exe takes `'` as a filename character, and inside
 *     double quotes space, `&`, `|`, `<`, `>`, `(`, `)`, `;` and `'` are literal in both shells.
 *   - A token holding `$`, a backtick, `"` or a control character has no rendering that is inert
 *     in both shells (PowerShell expands `$name`, `$(...)` and backtick escapes inside double
 *     quotes), so it keeps the single-quoted `shellQuote` form it had before this quoter existed:
 *     literal in PowerShell, not honoured by cmd.exe. Never trade that for a form PowerShell would
 *     evaluate on paste. A caller that can decline to print a command at all should ask
 *     `displayShellQuotable` first.
 *
 * Known limits, not solved here: `%NAME%` is expanded by cmd.exe quoted or not, and PowerShell
 * needs the call operator (`& "C:\Program Files\nodejs\node.exe" ...`) when the FIRST token of
 * a line is quoted, which cmd.exe in turn rejects.
 */
export function displayShellQuote(value: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return shellQuote(value);
  if (value.length === 0) return '""';
  if (/^[A-Za-z0-9_%+:./\\-]+$/.test(value)) return value;
  if (!displayShellQuotable(value, platform)) return shellQuote(value);
  return `"${value}"`;
}

/**
 * Whether `displayShellQuote` can render `value` so that it means the same thing in every shell
 * the line may be pasted into. Always true off win32 (single quotes cover everything in `sh`).
 */
export function displayShellQuotable(value: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "win32") return true;
  return !/[$`"\u0000-\u001f\u007f]/.test(value);
}

export interface HubInvocationParts {
  command: string;
  args: string[];
}

/**
 * Tokenize a SERAI_HUB_INVOCATION override into argv parts. Only the shapes this
 * module itself emits need to round-trip: bare tokens and single-quoted tokens
 * (shellQuote's output). An override needing richer shell syntax belongs in a
 * wrapper script, not this env var.
 */
function splitInvocation(value: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inQuote = false;
  let openedToken = false;
  for (const ch of value) {
    if (inQuote) {
      if (ch === "'") inQuote = false;
      else current += ch;
      continue;
    }
    if (ch === "'") {
      inQuote = true;
      openedToken = true;
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (current.length > 0 || openedToken) {
        tokens.push(current);
        current = "";
        openedToken = false;
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0 || openedToken) tokens.push(current);
  return tokens;
}

/**
 * Resolve the CLI invocation as structured command + args, for registrations
 * that take an argv shape instead of a shell string (the MCP server entry in
 * `~/.claude.json` / `~/.codex/config.toml`). Same priority order as the
 * string form below: env override, `hub` on PATH, absolute `node
 * <bin/dev-hook.mjs>` (dev launcher: dist when fresh, tsx fallback), absolute
 * `tsx <src>`, absolute `node <dist>/hub-launcher.mjs` (built package bin),
 * absolute `node <dist>`, bare `hub` as a last resort.
 */
export function resolveHubInvocationParts(input: ResolverEnv = realEnv()): HubInvocationParts {
  return resolveParts(input, "bake");
}

/**
 * Resolve the CLI invocation for a child THIS process starts itself with `spawn(command, args)`
 * and no shell (the detached sync daemon, the fleet conductor).
 *
 * Off win32 this is `resolveHubInvocationParts`, byte for byte. On win32 the bare name is never
 * returned for a PATH match, for two reasons: a shell-less spawn cannot start a `.cmd` / `.bat`
 * shim or an extension-less script at all, and a bare name makes Windows look in the child's
 * current directory before PATH. So a `hub.exe` / `hub.com` found on PATH is returned as its
 * fully-qualified path, and every other match falls through to the absolute `node <launcher>`
 * form — no shell, no command line assembled from strings.
 */
export function resolveHubSpawnParts(input: ResolverEnv = realEnv()): HubInvocationParts {
  return resolveParts(input, "spawn");
}

function resolveParts(input: ResolverEnv, purpose: "bake" | "spawn"): HubInvocationParts {
  const override = input.env[HUB_INVOCATION_OVERRIDE];
  if (typeof override === "string" && override.trim().length > 0) {
    const tokens = splitInvocation(override.trim());
    if (tokens.length > 0 && tokens[0]) return { command: tokens[0], args: tokens.slice(1) };
  }

  const platform = input.platform ?? process.platform;
  const onPath = input.whichHub ? input.whichHub() : null;
  if (onPath) {
    if (platform !== "win32") return { command: "hub", args: [] };
    if (purpose === "spawn") {
      if (isWindowsDirectExecutable(onPath)) return { command: onPath, args: [] };
    } else if (bareNameResolvesFor(onPath, platform)) {
      return { command: "hub", args: [] };
    }
  }

  const entry = input.argv[1];
  if (typeof entry === "string" && entry.length > 0) {
    // Deliberately shadows the host path functions with the entry's own flavour for this block.
    const { dirname, isAbsolute, resolve } = pathFlavorFor(entry);
    const absEntry = isAbsolute(entry) ? entry : resolve(entry);
    const fileExists = input.fileExists ?? ((path) => existsSync(path));
    if (absEntry.endsWith(".ts")) {
      // Dev mode. Prefer the freshness-checking launcher (bin/dev-hook.mjs) over baking
      // tsx directly: per invocation it runs the built dist in-process when dist is at
      // least as new as every src file (~0.2s faster per governed tool call) and falls
      // back to tsx + src otherwise, so hooks never serve stale code either way.
      const devHook = resolve(dirname(absEntry), "..", "bin", "dev-hook.mjs");
      if (fileExists(devHook)) return { command: input.execPath, args: [devHook] };
      const tsx = locateTsxBin(absEntry, fileExists);
      if (tsx) return { command: tsx, args: [absEntry] };
    }
    if (absEntry.endsWith(".js") || absEntry.endsWith(".mjs")) {
      const distHubLauncher = resolve(dirname(absEntry), "hub-launcher.mjs");
      if (fileExists(distHubLauncher)) return { command: input.execPath, args: [distHubLauncher] };
    }
    if (absEntry.endsWith(".js") && fileExists(absEntry)) {
      return { command: input.execPath, args: [absEntry] };
    }
  }
  return { command: "hub", args: [] };
}

/**
 * Resolve the prefix (everything before the `hook-pretool ...` args) we should bake into hook
 * commands. Highest priority: an explicit env override (used by tests to keep canonical literals
 * stable). Otherwise: `hub` if on PATH, else the dev launcher `node <bin/dev-hook.mjs>` when
 * running from source (it runs the built dist when fresh and falls back to tsx so hooks never
 * serve stale code), else absolute `tsx <src/index.ts>`, else absolute `node <dist/.../index.js>`
 * if running built, else `hub` as a last resort.
 */
export function resolveHubInvocation(input: ResolverEnv = realEnv()): string {
  const override = input.env[HUB_INVOCATION_OVERRIDE];
  if (typeof override === "string" && override.trim().length > 0) return override.trim();
  const parts = resolveHubInvocationParts(input);
  return [parts.command, ...parts.args].map(shellQuote).join(" ");
}

/**
 * `resolveHubInvocation` rendered for an operator to paste, not for a hook to run.
 *
 * DISPLAY ONLY, like `displayShellQuote`: doctor puts this in front of the fix commands it
 * prints. Off win32 it is `resolveHubInvocation(input)`, byte for byte. On win32 the same
 * resolved command and arguments are rendered with `displayShellQuote` instead of `sh` single
 * quotes, which cmd.exe reads as part of the file name (`'C:\repo\dev-hook.mjs'` names no file).
 * An explicit SERAI_HUB_INVOCATION override is the operator's own text and is returned as given.
 * The limits documented on `displayShellQuote` apply unchanged, including the PowerShell call
 * operator a quoted first token needs.
 */
export function resolveHubDisplayInvocation(input: ResolverEnv = realEnv()): string {
  const platform = input.platform ?? process.platform;
  if (platform !== "win32") return resolveHubInvocation(input);
  const override = input.env[HUB_INVOCATION_OVERRIDE];
  if (typeof override === "string" && override.trim().length > 0) return override.trim();
  const parts = resolveHubInvocationParts(input);
  return [parts.command, ...parts.args].map((token) => displayShellQuote(token, platform)).join(" ");
}

/**
 * Walk up from the entry script looking for a `node_modules/.bin/tsx` we can call directly.
 * Mirrors pnpm/yarn's resolution: each package may have its own `.bin`, but the workspace root
 * often hoists it. Capped depth so we never wander off the repo.
 */
function locateTsxBin(
  entry: string,
  fileExists: (path: string) => boolean,
  p: Pick<PathFlavor, "dirname" | "join"> = pathFlavorFor(entry)
): string | null {
  let dir = p.dirname(entry);
  for (let i = 0; i < 12; i++) {
    const candidate = p.join(dir, "node_modules", ".bin", "tsx");
    if (fileExists(candidate)) return candidate;
    const parent = p.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** Build the full hook command string by appending args after the resolved prefix. */
export function hubCommand(args: string, input?: ResolverEnv): string {
  const prefix = resolveHubInvocation(input ?? realEnv());
  return `${prefix} ${args}`;
}

const HUB_HOOK_INVOCATION_OVERRIDE = "SERAI_HUB_HOOK_INVOCATION";

/**
 * Resolve the invocation prefix for the SLIM `hub-hook` entrypoint, baked into the installed
 * harness hook commands. Same priority shape as resolveHubInvocation but targeting the slim bin:
 * an explicit SERAI_HUB_HOOK_INVOCATION override, then `hub-hook` on PATH, then the dev launcher
 * (`node bin/dev-hook.mjs`, which routes hook-* commands to the slim entry while keeping the full
 * CLI for everything else), then the built sibling `node <dist>/hub-hook-launcher.mjs`
 * (bundle + V8 compile cache), then `node <dist>/hub-hook.js`, then bare `hub-hook`.
 */
export function resolveHubHookInvocation(input: ResolverEnv = realEnv()): string {
  const override = input.env[HUB_HOOK_INVOCATION_OVERRIDE];
  if (typeof override === "string" && override.trim().length > 0) return override.trim();

  const platform = input.platform ?? process.platform;
  const hookOnPath = whichHubFromPath(input.env.PATH, "hub-hook", {
    platform,
    pathExt: input.env.PATHEXT,
    isFile: input.pathIsFile
  });
  if (hookOnPath && bareNameResolvesFor(hookOnPath, platform)) return "hub-hook";

  const entry = input.argv[1];
  if (typeof entry === "string" && entry.length > 0) {
    // Deliberately shadows the host path functions with the entry's own flavour for this block.
    const { dirname, isAbsolute, resolve } = pathFlavorFor(entry);
    const absEntry = isAbsolute(entry) ? entry : resolve(entry);
    const fileExists = input.fileExists ?? ((path) => existsSync(path));
    if (absEntry.endsWith(".ts")) {
      // Dev: reuse the freshness-checking launcher; it dispatches hook-* to the slim entry
      // (built dist/hub-hook.js when fresh, else tsx src/hub-hook.ts) so hooks never go stale.
      const devHook = resolve(dirname(absEntry), "..", "bin", "dev-hook.mjs");
      if (fileExists(devHook)) return [input.execPath, devHook].map(shellQuote).join(" ");
      const tsx = locateTsxBin(absEntry, fileExists);
      if (tsx) return [tsx, resolve(dirname(absEntry), "hub-hook.ts")].map(shellQuote).join(" ");
    }
    if (absEntry.endsWith(".js") || absEntry.endsWith(".mjs")) {
      const distHubHookLauncher = resolve(dirname(absEntry), "hub-hook-launcher.mjs");
      if (fileExists(distHubHookLauncher)) return [input.execPath, distHubHookLauncher].map(shellQuote).join(" ");
      const distHubHook = resolve(dirname(absEntry), "hub-hook.js");
      if (fileExists(distHubHook)) return [input.execPath, distHubHook].map(shellQuote).join(" ");
    }
  }
  return "hub-hook";
}

/** Build a slim-bin hook command string by appending args after the resolved hub-hook prefix. */
export function hubHookCommand(args: string, input?: ResolverEnv): string {
  return `${resolveHubHookInvocation(input ?? realEnv())} ${args}`;
}

/**
 * Substring the doctor and connect's idempotency check use to find an already-written hook entry
 * in JSON. We strip the leading `hub ` (it might be `tsx /path/...` or `node /path/...` instead)
 * and key off the hook subcommand + surface flag, which is stable across invocation shapes.
 */
export function hookCommandNeedle(hook: string, surfaceFlag: string): string {
  return `${hook} ${surfaceFlag}`;
}
