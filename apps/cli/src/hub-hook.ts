#!/usr/bin/env node
// Slim harness-hook entrypoint. Resolves a governed hook decision WITHOUT importing
// the ~9.5k-line oclif command graph (index.ts) and every unrelated subsystem an
// unrelated command pulls. It imports only the oclif-free decision core
// (harness-hook-core.ts), the project-binding helpers (agent-config.ts), and the
// runtime store — so a hook process (which fires on EVERY governed tool call) starts
// in a fraction of the full CLI's boot time (PRD: docs/prd/slim-hook-entrypoint.md).
//
// PARITY (load-bearing): the full `hub` CLI's hook adapter and this bin call the SAME
// core (`resolveHarnessHook`), against the SAME runtime store, after the SAME
// `applyProjectBindingDefault` -> `normalizeRuntimeFlags` flag pipeline. So the
// governed decision (policy / approval / enforcement / fail-open / fail-closed) is
// byte-identical across both entrypoints. apps/cli/test/hook-parity.test.ts asserts it.
//
// Command vocabulary is IDENTICAL to `hub`'s hook subcommands (`hook-pretool`,
// `hook-stop`, ...): the same argv tokens make `isMirrorHookCommand` (runtime-store-hook.ts)
// select the local mirror store the same way under both bins, so even the store
// backend matches. Invocation shape: `hub-hook <hook-command> [--flag value | --bool ...]`.
//
// Telemetry divergence (intentional, parity-safe): the full `hub` adapter wraps the
// dispatch in a latency tracer; this bin omits it to stay lean on the hot startup
// path the PRD optimizes. Latency spans are host telemetry, never decision bytes.
import { writeSync } from "node:fs";
import { homedir } from "node:os";
import { redactAgentVisibleText, renderHarnessContext } from "@serai/core/hook";
import { applyScopedLocalStore, applyScopeFlagDefaults, resolveRepoBinding } from "./agent-config.js";
import {
  BYPASS_REJECTION_REPORTED_ENV,
  bypassRejectedDiagnostic,
  findRejectedAncestorBypassMarker
} from "./bypass-marker.js";
import { harnessEventByCommand, isHarnessHookCommand, parseHarnessHookPayload, readHarnessStdin } from "./harness-hook.js";
import { type AuthenticatedHookAdvisory, appendHookProfileLine, finalizeHookMirror, fleetHookScope, hookDeadlineSurface, latestHookPhase, markHookPhase, normalizeRuntimeFlags, renderHarnessHookDeadline, renderHarnessInternalError, resolveHarnessHook, startHookProfile, takeHookProfile } from "./harness-hook-core.js";
import { recordHarnessContextEmission, writeContextStdoutSync } from "./harness-context-delivery.js";
import { spawnAutoInvoke } from "./harness-auto-invoke.js";
import { armHookDeadline, awaitDeferredHookWork, hookBudgetEventForCommand, hookDeadlineHoldsProcess, hookDeferredBackstopAtMs, raceHookDeadline, recordHookBudgetExceeded, remainingHookBudgetMs, resolveHookBudgetMs, settleDeferredHookWork, settleHookDeadline, takeHookProcessElapsedMs, type HookDeadlineRaceOptions } from "./hook-budgets.js";
import { createHookRuntimeStoreExtras, type RuntimeStoreExtras } from "./runtime-store-hook.js";
import { BOOLEAN_HOOK_FLAGS, HOOK_VALUE_FLAGS } from "./hook-flag-schema.js";

// Derived from HOOK_FLAG_SCHEMA in hook-flag-schema.ts so boolean hook flags stay in
// parity with index.ts Hub.flags without importing the oclif command graph.
export { BOOLEAN_HOOK_FLAGS };

/**
 * True when the argv slot carried a help REQUEST rather than a verb the caller believed in
 * (`hub-hook --help`, `hub-hook help`, `hub-hook`). A verb-shaped token is a claim about a
 * command, so an unknown one still deserves the "Unknown hook command" line and a non-zero exit.
 */
export function isHookHelpTarget(command: string | undefined): boolean {
  return command === undefined || command === "" || command === "help" || command.startsWith("-");
}

/**
 * Any PRESENCE of the help flag is a help request. `--help=x` parses to the string "x" (the
 * `--flag=value` branch runs before the boolean set is consulted), and an equals-form typo must not
 * silently fall through into a real hook decision.
 */
export function requestsHookHelp(command: string, flags: Record<string, unknown>): boolean {
  return flags.help !== undefined || isHookHelpTarget(command);
}

/** The command slot holds a help token rather than a verb: `hub-hook`, `help`, `--help`, `-h`. */
export function isBareHookHelpToken(command: string): boolean {
  return command === "" || command === "help" || command === "--help" || command === "-h";
}

/**
 * Scoped help for the slim hook bin.
 *
 * Deliberately self-contained: `cli-help.ts` reaches the full `@serai/core` barrel, and this
 * entrypoint exists precisely to avoid linking that graph on a process that fires on every
 * governed tool call. The vocabulary is derived from `harnessEventByCommand` and
 * `BOOLEAN_HOOK_FLAGS`, so it cannot drift away from what the parser and dispatcher accept.
 */
export function renderHookHelp(command?: string): string {
  const known = command !== undefined && isHarnessHookCommand(command);
  const lines = [
    known
      ? `Usage: hub-hook ${command} [--flag value | --bool]`
      : "Usage: hub-hook <hook-command> [--flag value | --bool]",
    ""
  ];
  if (known) {
    lines.push(
      `Resolves the governed ${harnessEventByCommand[command as string]} hook decision for the harness event on stdin.`,
      ""
    );
  } else {
    if (!isHookHelpTarget(command)) {
      lines.push(`Unknown hook command "${command}".`, "");
    }
    lines.push(
      "Slim harness-hook entrypoint. It reads one harness event payload on stdin and resolves the",
      "governed decision without loading the full `hub` command graph.",
      ""
    );
  }
  const hookCommands = Object.entries(harnessEventByCommand);
  const width = Math.max(...hookCommands.map(([name]) => name.length));
  lines.push("Hook commands (command -> canonical hub event):");
  for (const [name, event] of hookCommands) {
    lines.push(`  ${name.padEnd(width)}  ${event}`);
  }
  lines.push(
    "",
    `Boolean flags (no value): ${[...BOOLEAN_HOOK_FLAGS].map((flag) => `--${flag}`).join(" ")}`,
    `Value flags (consume the next token): ${HOOK_VALUE_FLAGS.map((flag) => `--${flag}`).join(" ")}`,
    "",
    "Examples:",
    "  hub-hook hook-start --surface codex --harness < event.json",
    "  hub-hook hook-pretool --surface claude-code --harness < event.json",
    '  hub-hook hook-stop --surface codex --session <session-id> < event.json',
    "",
    "Serai stays silent here unless the event's repository is bound (.serai/config.json).",
    "Run `hub <command> --help` for the full command help and the shared flag set."
  );
  return lines.join("\n");
}

function canonicalHookFlagName(name: string): string {
  return name === "goalId" || name === "goal-id" ? "goal" : name;
}

/**
 * Parse `hub-hook <command> [--flag value | --flag=value | --bool]` into the command
 * id and a flag bag matching the subset of oclif shapes the hook path emits. The
 * command is the first positional; an unknown/missing command is rejected by the
 * `isHarnessHookCommand` guard in `main`. A bare `--` ends flag parsing as it does in oclif:
 * what follows is operands, never a workspace, project, actor or surface.
 */
export function parseHookArgv(argv: readonly string[]): { command: string; flags: Record<string, unknown>; error?: string } {
  const command = argv[0] ?? "";
  const flags: Record<string, unknown> = {};
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") break;
    // `-h` is the oclif char alias for --help; the slim path accepts it in any position so help is
    // never position-dependent.
    if (token === "-h") {
      flags.help = true;
      continue;
    }
    if (token === undefined || !token.startsWith("--")) continue;
    const body = token.slice(2);
    const eq = body.indexOf("=");
    if (eq !== -1) {
      flags[canonicalHookFlagName(body.slice(0, eq))] = body.slice(eq + 1);
      continue;
    }
    const name = canonicalHookFlagName(body);
    if (BOOLEAN_HOOK_FLAGS.has(name)) {
      flags[name] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[name] = next;
      i += 1;
    } else {
      return { command, flags, error: `hub-hook: missing value for --${body}` };
    }
  }
  return { command, flags };
}

let hookRuntimeStoreExtrasPromise: Promise<RuntimeStoreExtras> | undefined;
interface FullRuntimeStoreModule {
  runtimeStoreExtras: RuntimeStoreExtras;
  initializeRuntimeStoreForRoot(root: string): unknown;
}


async function runtimeStoreForCommand(command: string, root: string, onModeSelected?: (mode: "mirror" | "network") => void): Promise<RuntimeStoreExtras> {
  if (command !== "hook-start") {
    hookRuntimeStoreExtrasPromise ??= createHookRuntimeStoreExtras(onModeSelected);
    return hookRuntimeStoreExtrasPromise;
  }
  // hook-start is the mirror seed: it must use the full durable runtime so it can
  // hydrate from Supabase/JSONL before persisting the project-local snapshot.
  // This runtime-selected import is deliberate: a static edge would make every
  // constant-fire slim hook parse/link the full Supabase runtime graph.
  onModeSelected?.("network");
  const moduleName = "./" + "runtime-store.js";
  const runtimeModule: FullRuntimeStoreModule = await import(moduleName);
  runtimeModule.initializeRuntimeStoreForRoot(root);
  return runtimeModule.runtimeStoreExtras;
}

async function main(): Promise<void> {
  // The environment opt-out is authoritative without consulting process cwd or
  // stdin. Filesystem markers are resolved later from the event's cwd.
  if (process.env.SERAI_BYPASS === "1") process.exit(0);

  const { command, flags, error } = parseHookArgv(process.argv.slice(2));
  if (error) {
    writeSync(2, `${redactAgentVisibleText(error)}\n`);
    process.exit(2);
  }
  // Help resolves BEFORE stdin, repo binding, and store construction: an operator asking what this
  // bin accepts must not have to feed it a harness payload. `--help` as argv[0] never reaches the
  // flag bag (parsing starts at argv[1]), so match the bare forms explicitly too.
  if (requestsHookHelp(command, flags)) {
    writeSync(1, `${renderHookHelp(command)}\n`);
    // Help offered in place of a usage error (an unknown verb, or a flag sitting in the command
    // slot) is still a usage error: only a real hook command or a bare help token exits 0.
    process.exit(isBareHookHelpToken(command) || isHarnessHookCommand(command) ? 0 : 1);
  }
  if (!isHarnessHookCommand(command)) {
    writeSync(2, `${redactAgentVisibleText(`hub-hook: not a harness hook command: ${JSON.stringify(command)}`)}\n`);
    process.exit(2);
  }

  // HUBREV-P4: the whole fire — stdin, binding, store, decision, mirror finalize — races the
  // event's in-process budget (hook-budgets.ts). The installed host `timeout` is the hard
  // backstop behind it; this deadline is what lets a slow hook degrade by its own contract.
  const state: HookFireState = { bindingHome: flags.homeDir ? String(flags.homeDir) : homedir() };
  currentFire = { command, flags, state };
  // SERAI_HOOK_PROFILE=1 only; counted from process start, so module load is the `startup` phase.
  startHookProfile();
  const budgetEvent = hookBudgetEventForCommand(command);
  if (!budgetEvent) process.exit(await runHookFire(command, flags, state));
  // The budget counts from process start (the host's clock), and is armed before the fire
  // starts so a governed wait inside it can cap itself below the deadline.
  const budgetMs = resolveHookBudgetMs(budgetEvent);
  // Read once and scrubbed: the launcher's start time must not leak into auto-invoke or the daemon.
  const elapsedMs = takeHookProcessElapsedMs();
  const deadlineMs = remainingHookBudgetMs(budgetMs, elapsedMs);
  armHookDeadline(deadlineMs);
  // A deferred fire (governed side effect in flight) waits at most until just before the host kill.
  let deferred = false;
  const raceOptions: HookDeadlineRaceOptions = {
    holdProcess: hookDeadlineHoldsProcess(budgetEvent),
    backstopAtMs: hookDeferredBackstopAtMs(budgetEvent, elapsedMs),
    emitted: () => state.emittedExitCode !== undefined,
    onDefer: () => { deferred = true; }
  };
  const work = runHookFire(command, flags, state);
  const raced = await raceHookDeadline(work, deadlineMs, raceOptions);
  // A decision already delivered is final (only mirror maintenance was still running): keep
  // that answer, never a second one on the same stream.
  let settled = settleHookDeadline(raced, state);
  if (settled.kind === "await-work") {
    deferred = true;
    settled = settleDeferredHookWork(await awaitDeferredHookWork(work, deadlineMs, raceOptions), state);
  }
  const surface = hookDeadlineSurface(flags);
  const overrunMetadata = () => {
    const lastPhase = latestHookPhase();
    return {
      ...(state.storeMode ? { storeMode: state.storeMode } : {}),
      ...(lastPhase ? { lastPhase } : {})
    };
  };
  const overrun = { at: new Date().toISOString(), event: budgetEvent, command, surface, budgetMs };
  if (settled.kind !== "render-deadline") {
    // A deferred fire overran its budget even when its own answer won: doctor counts it.
    if (deferred) recordHookBudgetExceeded(state.bindingHome, { ...overrun, ...overrunMetadata(), deferred: true });
    process.exit(settled.exitCode);
  }
  const out = renderHarnessHookDeadline(state.store, {
    command,
    surface,
    budgetMs,
    advisory: state.advisory
  });
  if (out.stdout) writeSync(1, redactAgentVisibleText(out.stdout));
  if (out.stderr) writeSync(2, `${redactAgentVisibleText(out.stderr)}\n`);
  recordHookBudgetExceeded(state.bindingHome, { ...overrun, ...overrunMetadata(), ...(deferred ? { deferred: true as const } : {}) });
  process.exit(out.exitCode);
}

/** What one hook fire has resolved so far, so a deadline can degrade with the best facts it has. */
interface HookFireState {
  bindingHome: string;
  store?: RuntimeStoreExtras;
  storeMode?: "mirror" | "network";
  flagsForHook?: Record<string, unknown>;
  sessionId?: string;
  advisory?: AuthenticatedHookAdvisory;
  /** Set once the decision reached stdout/stderr. */
  emittedExitCode?: number;
}

/**
 * One hook fire under the internal-error contract the full CLI's harness adapter renders
 * (`renderHarnessInternalError`): a failure before the decision, such as a store that cannot open,
 * still answers. PreToolUse asks (Codex, which has no binding ask, blocks), PermissionRequest
 * denies, and any other event exits 1 with one reason line. The surface is the deadline's
 * (`hookDeadlineSurface`), so a Codex fire gets Codex's shape. Unhandled, the rejection would exit 1
 * with a stack trace, which a host reads as a non-blocking hook error and then runs the tool with
 * no Serai decision at all.
 */
async function runHookFire(command: string, flags: Record<string, unknown>, state: HookFireState): Promise<number> {
  try {
    return await runHookFireUnguarded(command, flags, state);
  } catch (error) {
    // A decision already delivered is final: never a second answer on the same stream.
    if (state.emittedExitCode !== undefined) throw error;
    const out = renderHarnessInternalError(command, hookDeadlineSurface(flags), error, state.advisory);
    if (out.stdout) writeSync(1, redactAgentVisibleText(out.stdout));
    if (out.stderr) writeSync(2, `${redactAgentVisibleText(out.stderr)}\n`);
    state.emittedExitCode = out.exitCode;
    return out.exitCode;
  }
}

async function runHookFireUnguarded(command: string, flags: Record<string, unknown>, state: HookFireState): Promise<number> {
  // Read stdin before repository resolution, authentication, or store creation.
  // Harness payload cwd is the authoritative filesystem scope.
  const rawStdin = await readHarnessStdin();
  markHookPhase("stdin");
  const payload = parseHarnessHookPayload(rawStdin);
  // Same session identity the normal catch path proves YOLO with (fleet lanes own theirs).
  state.sessionId = fleetHookScope(payload, flags, process.env).sessionId;
  const projectRoot = payload.cwd ?? (flags.projectRoot ? String(flags.projectRoot) : process.cwd());
  const bindingHome = state.bindingHome;

  if (process.env[BYPASS_REJECTION_REPORTED_ENV] !== "1") {
    const rejectedMarker = findRejectedAncestorBypassMarker(projectRoot);
    if (rejectedMarker !== undefined) {
      process.env[BYPASS_REJECTION_REPORTED_ENV] = "1";
      writeSync(2, redactAgentVisibleText(bypassRejectedDiagnostic(rejectedMarker)));
    }
  }

  const binding = resolveRepoBinding(projectRoot, bindingHome);
  markHookPhase("binding");
  if (binding.state !== "bound") {
    if (binding.state === "unbound" && command === "hook-start") {
      // Lazy on purpose: ./offered-repos.js reaches connect-config -> wire/onboard/
      // doctor-probe and the FULL @serai/core barrel, none of which a hook decision
      // touches. Only the rare unbound `hook-start` offer needs it, and this branch
      // is already async, so the slim hook graph keeps no static edge to that subtree.
      const { sessionStartOfferForUnboundRepo } = await import("./offered-repos.js");
      const offerLine = sessionStartOfferForUnboundRepo(binding.root, bindingHome);
      if (offerLine) {
        const offer = renderHarnessContext("SessionStart", offerLine);
        if (offer.stdout) writeSync(1, redactAgentVisibleText(offer.stdout));
      }
    }
    state.emittedExitCode = 0;
    return 0;
  }

  // Store/cache discovery also follows the event repo. This process is dedicated
  // to one hook fire, so changing cwd cannot leak across requests.
  try { process.chdir(projectRoot); } catch { /* binding resolution already validated the root */ }
  // #235: a harness launched outside the operator's shell inherits no store env. Fall back to the
  // local store recorded for this surface, only when it belongs to the bound workspace.
  applyScopedLocalStore(process.env, bindingHome, typeof flags.surface === "string" ? flags.surface : undefined, binding.config?.workspace);
  const runtimeStoreExtras = await runtimeStoreForCommand(command, projectRoot, (mode) => { state.storeMode = mode; });
  markHookPhase("store");
  state.store = runtimeStoreExtras;
  const flagsForHook = normalizeRuntimeFlags(
    runtimeStoreExtras,
    applyScopeFlagDefaults({ ...flags, projectRoot })
  );
  state.flagsForHook = flagsForHook;
  const { out, surface, mirrorScope, projectRoot: resolvedProjectRoot, executionContext } = await resolveHarnessHook(runtimeStoreExtras, {
    command,
    flags: flagsForHook,
    readStdin: async () => rawStdin,
    autoInvokeExecutor: spawnAutoInvoke,
    onAuthenticatedAdvisory: (advisory) => { state.advisory = advisory; }
  });
  const emittedStdout = redactAgentVisibleText(out.stdout);
  if (emittedStdout) writeContextStdoutSync(emittedStdout);
  if (out.stderr) writeSync(2, `${redactAgentVisibleText(out.stderr)}\n`);
  state.emittedExitCode = out.exitCode;
  markHookPhase("emit");
  if (mirrorScope) await recordHarnessContextEmission(runtimeStoreExtras, out, {
    command, surface, ...mirrorScope, sessionRef: state.sessionId,
    serialized: emittedStdout, executionContext
  });
  if (mirrorScope) {
    await finalizeHookMirror(
      runtimeStoreExtras,
      command,
      surface,
      mirrorScope,
      resolvedProjectRoot ?? projectRoot,
      executionContext
    );
    markHookPhase("finalize");
  }
  // B-HOOK-prompt-profile: one line per profiled fire (SERAI_HOOK_PROFILE=1), after the decision.
  const profile = takeHookProfile({ command, surface, exitCode: out.exitCode });
  if (profile) appendHookProfileLine(bindingHome, profile);
  return out.exitCode;
}

/** The fire `main` is running, kept so a failure that escapes it can still be answered. */
let currentFire: { command: string; flags: Record<string, unknown>; state: HookFireState } | undefined;

/**
 * The exit code for a failure that escaped `main`: the last line of defence behind `runHookFire`.
 * It covers what that guard cannot, such as a decision that could not be written because the
 * host closed the hook's stdout, or a failure after the decision was delivered. Left unhandled, a
 * rejection ends the process with exit 1 and a raw stack trace: a host reads that as a
 * non-blocking hook error and runs the tool, and the trace is printed unredacted.
 *
 * A decision that was already delivered is final, so its exit code is kept and nothing more is
 * written. Otherwise the answer is the internal-error contract the deadline and `runHookFire` use
 * (`renderHarnessInternalError`), so a blocking event keeps its blocking exit code, plus exactly
 * one redacted line on stderr. Every write is best-effort: the stream that failed may be the one
 * being written to.
 */
function settleEscapedHookFailure(error: unknown): number {
  const fire = currentFire;
  if (fire?.state.emittedExitCode !== undefined) return fire.state.emittedExitCode;
  let exitCode = 1;
  let stdout = "";
  let reason = "Serai harness internal error; retry or route this action through the hub.";
  try {
    const surface = hookDeadlineSurface(fire?.flags ?? {});
    // An event with no binding shape renders as exit 1 with the reason on stderr; that reason
    // line is the one every event reports here.
    reason = renderHarnessInternalError("", surface, error).stderr || reason;
    if (fire) {
      const out = renderHarnessInternalError(fire.command, surface, error, fire.state.advisory);
      exitCode = out.exitCode;
      stdout = out.stdout;
      if (out.stderr) reason = out.stderr;
    }
  } catch { /* keep the generic reason and the non-zero exit */ }
  if (stdout) {
    try { writeSync(1, redactAgentVisibleText(stdout)); } catch { /* stdout may be what failed */ }
  }
  try {
    writeSync(2, `${redactAgentVisibleText(reason).replace(/\s*[\r\n]+\s*/g, " ")}\n`);
  } catch { /* nothing left to report on */ }
  return exitCode;
}

main().catch((error: unknown) => {
  process.exit(settleEscapedHookFailure(error));
});
