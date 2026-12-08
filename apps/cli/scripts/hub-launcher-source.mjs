export function launcherSource(target, options = {}) {
  const imports = options.loadRepoEnv
    ? `import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";`
    : `import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";`;
  // Inline the startup color scrub (apps/cli/startup-color-env.mjs) instead of a
  // relative import: emitted launchers must stay location-independent.
  const colorEnvScrub = `// Node gives FORCE_COLOR precedence over NO_COLOR and warns when both are set;
// resolve the conflict before the CLI loader or any formatter sees it.
if (process.env.NO_COLOR !== undefined && process.env.FORCE_COLOR !== undefined) {
  delete process.env.FORCE_COLOR;
}
`;
  const tokenizerFastEstimate = options.tokenizerFastEstimate
    ? 'process.env.SERAI_TOKENIZER_FAST_ESTIMATE ??= "1";\n'
    : "";
  const repoEnvBootstrap = options.loadRepoEnv
    ? `
// The directory holding the binding of the repo around startDir, or undefined. Same walk as
// findGitRoot and findProjectConfigPath in src/agent-config.ts (the hook's finder; one table in
// test/hub-launcher-source.test.ts runs both): never above the nearest git root, and nothing
// outside a git checkout. A .serai/config.json in a parent directory (a planted file, or the
// one hub init --global leaves in the home directory) is not this repo's binding, so it must
// not load an env file, select a store or refuse the hook here.
function findGitRoot(startDir) {
  let current = startDir;
  for (let i = 0; i < 64; i += 1) {
    if (existsSync(join(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

function findBoundRepoRoot(startDir) {
  const gitRoot = findGitRoot(resolve(startDir));
  if (!gitRoot) return undefined;
  let current = resolve(startDir);
  for (let i = 0; i < 64; i += 1) {
    if (existsSync(join(current, ".serai", "config.json"))) return current;
    if (current === gitRoot) return undefined;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

function hasWorkspaceBackend(env) {
  if (env.SERAI_RUNTIME_MODE === "demo") return true;
  if (env.SERAI_STORE_PATH?.trim()) return true;
  if (env.SERAI_STORE_MODE?.trim() === "mirror") return true;
  const supabaseUrl = env.SUPABASE_URL?.trim() || env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  return Boolean(supabaseUrl && env.SUPABASE_SERVICE_ROLE_KEY?.trim());
}

// The bound repo's env file is repo-controlled content executing in the caller's
// process: only backend/credential keys the hub actually reads may cross, never
// process-shaping keys like NODE_OPTIONS or PATH.
const ENV_KEY_PREFIX_ALLOWLIST = ["SERAI_", "SUPABASE_", "NEXT_PUBLIC_"];
const ENV_KEY_EXACT_ALLOWLIST = new Set([
  "COMPOSIO_API_KEY",
  "MEM0_API_KEY",
  "GOOGLE_AI_API_KEY",
  "GEMINI_API_KEY",
  "EXA_API_KEY"
]);

function isAllowedEnvKey(key) {
  if (key === "SERAI_ENV_FILE") return false;
  return ENV_KEY_PREFIX_ALLOWLIST.some((prefix) => key.startsWith(prefix)) || ENV_KEY_EXACT_ALLOWLIST.has(key);
}

function isHarnessHook(args) {
  const command = args[0];
  return args.includes("--harness") && (command === "session-start" || command?.startsWith("hook-"));
}

// Argv the built CLI answers from its static metadata alone, decided before any repository
// lookup. Deliberately narrower than the CLI parser: a shape this cannot prove keeps the repository
// env bootstrap, because skipping it for a call that then opens a store would run that call
// against no backend at all.
//   - a harness hook never qualifies, so the fail-closed refusal below is untouched;
//   - a bare "--" ends flag parsing in the CLI (everything after it is positional), so a later
//     "--help" is data, not a help request;
//   - "--help" / "-h" counts only while every token before it is a plain positional: after a flag
//     it may be that flag's VALUE;
//   - the version shapes are absent on purpose: the version line can fall back to SERAI_COMMIT,
//     which the repository env file may be the one to supply.
function isMetadataOnlyInvocation(args) {
  if (args.includes("--") || isHarnessHook(args)) return false;
  if (args[0] === "help") return true;
  if (args[0] === "commands") return args.slice(1).every((arg) => arg === "--json");
  const helpIndex = args.findIndex((arg) => arg === "--help" || arg === "-h");
  return helpIndex >= 0 && args.slice(0, helpIndex).every((arg) => !arg.startsWith("-"));
}

// Issue #235: a harness launched from the Dock inherits no store env. Connect records the local
// store on the surface's own identity file (~/.serai/agent.<surface>.json); use it only when this
// process has no backend and the repo binding names the recorded workspace. Mirrors
// applyScopedLocalStore in src/agent-config.ts, inlined because launchers stay import-free.
function readJsonObject(path) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

// Only flags before a bare "--" count: the CLI parses everything after it as positional, so a
// "--surface" there names no surface and must not pick whose recorded store this hook opens.
function surfaceArg(allArgs) {
  const terminator = allArgs.indexOf("--");
  const args = terminator >= 0 ? allArgs.slice(0, terminator) : allArgs;
  const index = args.indexOf("--surface");
  const raw = index >= 0 ? args[index + 1] : args.find((arg) => arg.startsWith("--surface="))?.slice("--surface=".length);
  const slug = raw?.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || undefined;
}

// The record of one surface, or undefined. Same rules as readAgentConfigFile and
// parseScopedLocalStore in src/agent-config.ts (test/hub-launcher-source.test.ts runs one table
// through both): the file must be a valid identity (non-empty string token, agentId and
// enrollmentId), the mode sqlite or jsonl, the path the absolute, normalized shape connect writes
// (it is used verbatim, never expanded), and the workspace id a non-blank string, trimmed.
function readScopedLocalStore(path) {
  const identity = readJsonObject(path);
  if (!identity) return undefined;
  for (const field of ["token", "agentId", "enrollmentId"]) {
    if (typeof identity[field] !== "string" || !identity[field]) return undefined;
  }
  const store = identity.localStore;
  if (!store || typeof store !== "object" || Array.isArray(store)) return undefined;
  if (store.mode !== "sqlite" && store.mode !== "jsonl") return undefined;
  if (typeof store.path !== "string" || store.path.includes("\\0") || !isAbsolute(store.path) || resolve(store.path) !== store.path) return undefined;
  if (typeof store.workspaceId !== "string" || !store.workspaceId.trim()) return undefined;
  return { mode: store.mode, path: store.path, workspaceId: store.workspaceId.trim() };
}

// The workspace of a repo binding, or undefined. Same rules as readHubInitConfig in
// src/agent-config.ts (the hook's reader; one table in test/hub-launcher-source.test.ts runs
// both): a file without a non-blank string project is no binding at all, so its workspace must
// never select a store the hook would then call unbound.
function readBindingWorkspace(path) {
  const binding = readJsonObject(path);
  if (!binding) return undefined;
  if (typeof binding.project !== "string" || !binding.project.trim()) return undefined;
  if (typeof binding.workspace !== "string") return undefined;
  return binding.workspace.trim() || undefined;
}

function applyScopedLocalStore(env, args, root) {
  // An explicit store mode is the process's own choice; never pair it with a recorded path.
  if (env.SERAI_STORE_MODE?.trim()) return;
  const surface = surfaceArg(args);
  if (!surface) return;
  const workspace = readBindingWorkspace(join(root, ".serai", "config.json"));
  if (!workspace) return;
  const store = readScopedLocalStore(join(homedir(), ".serai", \`agent.\${surface}.json\`));
  if (!store || store.workspaceId !== workspace) return;
  if (store.mode === "sqlite") env.SERAI_STORE_MODE = "sqlite";
  env.SERAI_STORE_PATH = store.path;
  // The hook re-checks this against the binding of its payload cwd and withdraws the store env
  // when they differ (SCOPED_STORE_WORKSPACE_ENV in src/agent-config.ts). It honours the marker
  // only next to exactly this env, so the mode and path above are the whole signature.
  env.SERAI_SCOPED_STORE_WORKSPACE = store.workspaceId;
}

const launcherArgs = process.argv.slice(2);

// DB31-9, cwd half. A fleet keeps a lane's worktree at
// <checkout>/.serai/cache/fleets/<group>/worktrees/<lane>; a lane that starts a fleet of its own
// from there is refused here, before the CLI loads. The CLI's own guard (assertFleetLaunchNotNested
// in src/fleet-lanes.ts) judges where the new fleet's state would land and so cannot see this
// case: a lane bound like its primary checkout resolves the default fleet cache to that checkout.
// Only the plain "fleet launch ..." argv shape is matched; a help request is answered as usual.
function isFleetLaneWorktree(path) {
  const normalized = path.replaceAll("\\\\", "/");
  return /\\/\\.serai\\/cache\\/fleets\\/[^/]+\\/worktrees\\/[^/]+(?:\\/|$)/.test(normalized);
}

// Only a "--yes" before a bare "--" is a flag; after it the CLI reads every token as positional.
function hasExplicitYes(args) {
  const terminator = args.indexOf("--");
  return (terminator >= 0 ? args.slice(0, terminator) : args).includes("--yes");
}

// The physical directory, so a symlinked path into a lane counts. A directory that cannot be
// resolved decides nothing here; the lookup below reports it the way it always has.
function physicalCwd() {
  try {
    return realpathSync(process.cwd());
  } catch {
    return undefined;
  }
}

if (
  launcherArgs[0] === "fleet" &&
  launcherArgs[1] === "launch" &&
  !isMetadataOnlyInvocation(launcherArgs) &&
  !hasExplicitYes(launcherArgs) &&
  isFleetLaneWorktree(physicalCwd() ?? "")
) {
  process.stderr.write("[serai] hub launcher: fleet launch from a fleet lane worktree is refused; pass --yes to override.\\n");
  process.exit(2);
}
const repoRoot = isMetadataOnlyInvocation(launcherArgs) ? undefined : findBoundRepoRoot(process.cwd());
if (repoRoot) {
  const envPath = process.env.SERAI_ENV_FILE ?? join(repoRoot, ".env");
  const envSource = process.env.SERAI_ENV_FILE === undefined ? "the repo env file" : "SERAI_ENV_FILE";
  let envLoaded = false;
  try {
    const parsed = parseEnv(readFileSync(envPath, "utf8"));
    for (const [key, value] of Object.entries(parsed)) {
      if (isAllowedEnvKey(key)) process.env[key] = value;
    }
    envLoaded = true;
  } catch {
    // A caller-exported durable backend remains valid when the repo env file is absent.
  }
  if (isHarnessHook(launcherArgs) && !hasWorkspaceBackend(process.env)) {
    applyScopedLocalStore(process.env, launcherArgs, repoRoot);
  }
  if (isHarnessHook(launcherArgs) && !hasWorkspaceBackend(process.env)) {
    const detail = envLoaded
      ? \`\${envSource} did not configure a durable workspace backend\`
      : \`\${envSource} could not be loaded and no workspace backend is configured in this process (SERAI_STORE_PATH, SERAI_STORE_MODE=mirror, or SUPABASE_URL with SUPABASE_SERVICE_ROLE_KEY)\`;
    process.stderr.write(
      \`[serai] hub launcher: \${detail} at \${envPath}; the hook would run with Unknown workspace, refusing ungoverned execution.\\n\`
    );
    process.exit(2);
  }
}
`
    : "";

  return `#!/usr/bin/env node
${imports}

const here = dirname(fileURLToPath(import.meta.url));

${colorEnvScrub}${repoEnvBootstrap}${tokenizerFastEstimate}
try {
  const nodeModule = await import("node:module");
  if (typeof nodeModule.enableCompileCache === "function") {
    nodeModule.enableCompileCache(join(here, ".compile-cache"));
  }
} catch {
  // Compile cache is a pure optimization; older Node runtimes can run the bundle directly.
}


try {
  // Normalize conflicting color env (NO_COLOR vs FORCE_COLOR) after env load and
  // before any color-capable import; missing scrub module must never block the CLI.
  await import(new URL("../startup-color-env.mjs", import.meta.url).href);
} catch {
  // dist layouts without the scrub (fixtures, partial installs) run un-normalized.
}
const targetUrl = new URL(${JSON.stringify(target)}, import.meta.url);
process.argv = [process.argv[0], fileURLToPath(targetUrl), ...process.argv.slice(2)];
await import(targetUrl.href);
`;
}
