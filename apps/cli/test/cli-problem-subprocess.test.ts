import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { StoreHydrationError } from "@serai/core";
import {
  CliProblemError,
  asCliProblem,
  backendUnavailableProblem,
  bindingProblemFromCause,
  cliBackendFromStoreKind,
  cliProblemFromPayload,
  isMutationCommand,
  localOnlyCliProblem,
  missingArgumentValueProblem,
  mutationCommandFor,
  mutationBackendProblem,
  nearestFlagSuggestion,
  nonexistentFlagFrom,
  normalizeCliProblem,
  renderCliProblem,
  staleBindingProblem,
  truncatedIdHint
} from "../src/cli-problem.js";
import { commands as registeredCliCommands } from "../src/cli-help.js";
import { commandVariantFor } from "../src/dispatch/helpers.js";
import { attachCliHydrationDegradedEnvelope } from "../src/dispatch/honest-reads.js";
import { useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

useSpawnSuiteTimeouts();

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

// Credential-free spawns must never read the operator's real `~/.serai` enrollments:
// a divergent legacy `agent.json` on the host would otherwise print a stderr warning
// and couple the empty-stderr assertions below to machine state.
let fixtureHome = "";

beforeAll(() => {
  fixtureHome = mkdtempSync(join(tmpdir(), "serai-cli-problem-home-"));
});

afterAll(() => {
  rmSync(fixtureHome, { recursive: true, force: true });
  fixtureHome = "";
});

function runHub(args: string[], env: Record<string, string> = {}) {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return spawnSync(process.execPath, cliNodeArgs(args, [tsxCli, cliEntry]), {
    cwd: fixtureHome,
    encoding: "utf8",
    env: {
      ...parentEnv,
      HOME: fixtureHome,
      USERPROFILE: fixtureHome,
      NO_COLOR: "1",
      SERAI_AGENT_TOKEN: "",
      SERAI_HUB_TOKEN: "",
      SERAI_HUB_TOKEN_SECRET: "",
      SUPABASE_JWT_SECRET: "",
      SERAI_REQUIRE_HUB_TOKEN: "",
      SUPABASE_URL: "",
      NEXT_PUBLIC_SUPABASE_URL: "",
      SUPABASE_SERVICE_ROLE_KEY: "",
      // The backend-selection assertions below (no_durable_backend / backend "memory" /
      // backend "jsonl") only hold when the child picks its store from THIS env map. Each
      // case that wants a durable or demo backend passes it through `env`, which spreads
      // last; an inherited dogfood SERAI_STORE_PATH or SERAI_RUNTIME_MODE would otherwise
      // silently upgrade the ephemeral cases.
      SERAI_RUNTIME_MODE: "",
      SERAI_STORE_PATH: "",
      SERAI_STORE_MODE: "",
      SERAI_CONTEXT_CACHE_PATH: "off",
      // No case below passes --surface, so the invocation must not inherit an ambient
      // surface carrier either: a codex lane shell declares SERAI_INVOKING_SURFACE and a
      // wired MCP client declares SERAI_MCP_SURFACE, which would scope these bare verbs
      // differently in a lane than in a plain terminal.
      SERAI_INVOKING_SURFACE: "",
      SERAI_MCP_SURFACE: "",
      CLAUDECODE: "",
      CLAUDE_CODE_ENTRYPOINT: "",
      ...env
    }
  });
}

function parseProblem(stdout: string) {
  return JSON.parse(stdout) as { error: { code: string; message: string; hint?: string; retryable: boolean } };
}

describe("nearest-flag suggestion for an unknown flag (G094)", () => {
  const FLAGS = ["workspace", "project", "actor", "surface", "taskId", "note", "content", "json"];

  it("extracts the offending flag from oclif's message, with or without the help tail", () => {
    expect(nonexistentFlagFrom("Nonexistent flag: --workspaceId")).toBe("workspaceId");
    expect(nonexistentFlagFrom("Nonexistent flag: --workspaceId\nSee more help with --help")).toBe("workspaceId");
    expect(nonexistentFlagFrom("Nonexistent flag: -w")).toBe("w");
    expect(nonexistentFlagFrom("Missing required flag workspace")).toBeUndefined();
  });

  it.each([
    ["Nonexistent flag: --workspaceId", "workspace"],
    ["Nonexistent flag: --projectId", "project"],
    ["Nonexistent flag: --actorId", "actor"],
    ["Nonexistent flag: --taskid", "taskId"]
  ])("maps %s to --%s", (message, expected) => {
    expect(nearestFlagSuggestion(message, FLAGS)).toBe(expected);
  });

  it("suggests nothing for a flag that resembles none of the real ones", () => {
    expect(nearestFlagSuggestion("Nonexistent flag: --zzzzzzzzzzzz", FLAGS)).toBeUndefined();
  });

  it("suggests nothing when the message is not a nonexistent-flag error", () => {
    expect(nearestFlagSuggestion("Unexpected argument: foo", FLAGS)).toBeUndefined();
  });

  it("prints the suggestion on stderr for a real unknown flag", () => {
    const result = runHub(["task", "note", "--taskId", "00000000-0000-4000-8000-000000000000", "--workspaceId", "abc", "--json"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Nonexistent flag: --workspaceId");
    expect(result.stderr).toContain("Did you mean --workspace?");
  });

  it("also returns the problem envelope on stdout for an unknown flag under --json", () => {
    const result = runHub(["task", "note", "--taskId", "00000000-0000-4000-8000-000000000000", "--workspaceId", "abc", "--json"]);
    expect(result.status).toBe(2);
    const parsed = JSON.parse(result.stdout) as { error: { code: string; message: string; hint?: string } };
    expect(parsed.error.code).toBe("invalid_arguments");
    expect(parsed.error.message).toMatch(/^Nonexistent flag: --workspaceId/);
    expect(parsed.error.message).not.toMatch(/See more help/);
    expect(parsed.error.hint).toBe("Did you mean --workspace?");
  });

  it("returns the problem envelope on stdout for an unparseable flag value under --json", () => {
    const result = runHub(["receipts", "--limit", "abc", "--json"]);
    expect(result.status).toBe(2);
    const parsed = JSON.parse(result.stdout) as { error: { code: string; message: string } };
    expect(parsed.error.code).toBe("invalid_arguments");
    expect(parsed.error.message).toMatch(/^Parsing --limit\b.*Expected an integer but received: abc$/);
  });

  it("keeps an unparseable flag value human-readable without --json", () => {
    const result = runHub(["receipts", "--limit", "abc"]);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Expected an integer but received: abc");
  });

  it("prints exactly one JSON line and no stack for a parse error under --json", () => {
    const result = runHub(["receipts", "--limit", "abc", "--json"]);
    expect(result.stdout.endsWith("\n")).toBe(true);
    expect(result.stdout.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse(result.stdout)).toEqual({
      error: {
        code: "invalid_arguments",
        message: "Parsing --limit Expected an integer but received: abc",
        retryable: false
      },
      failure: {
        ok: false, code: "INVALID_TOOL_INPUT", category: "validation",
        message: "Parsing --limit Expected an integer but received: abc",
        retryable: false, restartRequired: false,
        recovery: "Load this tool's schema and re-send the request with the named field corrected.",
        doNotRetrySameRoute: false
      }
    });
    expect(result.status).toBe(2);
    const human = runHub(["receipts", "--limit", "abc"]);
    expect(human.status).toBe(2);
    expect(human.stdout).toBe("");
    const stderr = " ›   Error: Parsing --limit \n ›   \tExpected an integer but received: abc\n ›   See more help with --help\n";
    expect(result.stderr).toBe(stderr);
    expect(human.stderr).toBe(stderr);
    for (const stream of [result.stdout, result.stderr]) {
      expect(stream).not.toMatch(/^\s+at .+:\d+:\d+\)?$/m);
      expect(stream).not.toContain("node_modules");
    }
  });

  it("treats --json after a bare -- terminator as a positional, not a request for the envelope", () => {
    const result = runHub(["receipts", "--limit", "abc", "--", "--json"]);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Expected an integer but received: abc");
  });

  describe("credential-shaped argv values", () => {
    // Built from parts so this file carries no contiguous credential-shaped literal.
    const fakeToken = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");

    it.each([
      ["an unparseable flag value under --json", ["receipts", "--limit", fakeToken, "--json"], true],
      ["an unparseable flag value without --json", ["receipts", "--limit", fakeToken], false],
      ["an unknown flag carrying the value under --json", ["receipts", `--bogusCredential=${fakeToken}`, "--json"], true],
      ["an unknown flag carrying the value without --json", ["receipts", `--bogusCredential=${fakeToken}`], false]
    ] as const)("never echoes the value back for %s", (_label, args, json) => {
      const result = runHub([...args]);
      expect(result.status).toBe(2);
      expect(result.stdout).not.toContain(fakeToken);
      expect(result.stderr).not.toContain(fakeToken);
      expect(result.stdout).not.toContain("FAKE_TEST_TOKEN");
      expect(result.stderr).not.toContain("FAKE_TEST_TOKEN");
      // The failure is still reported, on the same channels as for an ordinary value.
      expect(result.stderr).toMatch(/Error/);
      if (json) {
        const parsed = JSON.parse(result.stdout) as { error: { code: string; message: string; retryable: boolean } };
        expect(parsed.error.code).toBe("invalid_arguments");
        expect(parsed.error.retryable).toBe(false);
        expect(parsed.error.message.length).toBeGreaterThan(0);
      } else {
        expect(result.stdout).toBe("");
      }
    });
  });
});

describe("CLI command validation", () => {
  it.each(["find-tools", "tool-find", "find-tool"])(
    "points the discovery guess %s to the CLI tool query",
    (verb) => {
      const result = runHub([verb, "--query", "memory", "--json"]);
      expect(result.status).not.toBe(0);
      const problem = parseProblem(result.stdout).error;
      expect(problem.code).toBe("unknown_command");
      expect(problem.hint).toContain("hub tools --query <term>");
    }
  );

  it("returns a non-zero typed JSON problem and suggestion for an unknown command", () => {
    const result = runHub(["statuz", "--json"]);
    expect(result.stdout.endsWith("\n")).toBe(true);
    expect(result.stdout.trimEnd().split("\n")).toHaveLength(1);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("");
    expect(parseProblem(result.stdout)).toEqual({
      error: {
        code: "unknown_command",
        message: 'Unknown command "statuz".',
        hint: "Did you mean 'status'? Run 'hub commands' to list commands.",
        retryable: false
      },
      failure: {
        ok: false, code: "TOOL_NOT_FOUND", category: "stale_catalog",
        message: "Unknown command \"statuz\".",
        retryable: false, restartRequired: false,
        recovery: "Did you mean 'status'? Run 'hub commands' to list commands.",
        doNotRetrySameRoute: true
      }
    });
    const human = runHub(["statuz"]);
    expect(human.status).toBe(1);
    expect(human.stdout).toBe("");
    expect(human.stderr).toBe("Unknown command \"statuz\".\nfix: Did you mean 'status'? Run 'hub commands' to list commands.\n");
  });

  it("returns the same contract for an unknown subcommand of a known command", () => {
    const result = runHub(["task", "wathc", "--json"]);
    expect(result.stdout.endsWith("\n")).toBe(true);
    expect(result.stdout.trimEnd().split("\n")).toHaveLength(1);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("");
    expect(parseProblem(result.stdout)).toEqual({
      error: {
        code: "unknown_command",
        message: 'Unknown subcommand "wathc" for "task".',
        hint: "Did you mean 'hub task watch'? Run 'hub task --help' for valid subcommands.",
        retryable: false
      },
      failure: {
        ok: false, code: "TOOL_NOT_FOUND", category: "stale_catalog",
        message: "Unknown subcommand \"wathc\" for \"task\".",
        retryable: false, restartRequired: false,
        recovery: "Did you mean 'hub task watch'? Run 'hub task --help' for valid subcommands.",
        doNotRetrySameRoute: true
      }
    });
    const human = runHub(["task", "wathc"]);
    expect(human.status).toBe(1);
    expect(human.stdout).toBe("");
    expect(human.stderr).toBe("Unknown subcommand \"wathc\" for \"task\".\nfix: Did you mean 'hub task watch'? Run 'hub task --help' for valid subcommands.\n");
  });

  // A stray worklog positional used to fall through to the LIST handler with exit 0 —
  // a false success that reads as "appended". It must be a typed rejection instead.
  it("rejects a stray worklog subcommand instead of silently listing", () => {
    const result = runHub(["worklog", "appnd", "--json"]);
    expect(result.stdout.endsWith("\n")).toBe(true);
    expect(result.stdout.trimEnd().split("\n")).toHaveLength(1);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("");
    expect(parseProblem(result.stdout)).toEqual({
      error: {
        code: "unknown_command",
        message: 'Unknown subcommand "appnd" for "worklog".',
        hint: "Did you mean 'hub worklog append'? Run 'hub worklog --help' for valid subcommands.",
        retryable: false
      },
      failure: {
        ok: false, code: "TOOL_NOT_FOUND", category: "stale_catalog",
        message: "Unknown subcommand \"appnd\" for \"worklog\".",
        retryable: false, restartRequired: false,
        recovery: "Did you mean 'hub worklog append'? Run 'hub worklog --help' for valid subcommands.",
        doNotRetrySameRoute: true
      }
    });
    const human = runHub(["worklog", "appnd"]);
    expect(human.status).toBe(1);
    expect(human.stdout).toBe("");
    expect(human.stderr).toBe("Unknown subcommand \"appnd\" for \"worklog\".\nfix: Did you mean 'hub worklog append'? Run 'hub worklog --help' for valid subcommands.\n");
  });

  // G050 regression: `--workspace ""` (the one-line `VAR=$(...) cmd --flag "$VAR"` shell rake)
  // used to reach the repo-binding comparison and come back as `stale_binding` with
  // "run hub connect" — advice that cannot fix an empty flag.
  it.each(["workspace", "project"])("reports a blank --%s as a missing argument, not a stale binding", (flag) => {
    const result = runHub(["status", `--${flag}`, "", "--json"], { SERAI_RUNTIME_MODE: "demo" });
    expect(result.status).not.toBe(0);
    const problem = parseProblem(result.stdout).error;
    expect(problem).toMatchObject({
      code: "missing_or_empty_argument",
      message: `--${flag} was passed with an empty value.`,
      retryable: false
    });
    expect(problem.hint).toMatch(new RegExp(`--${flag} <id>`));
    expect(result.stdout).not.toMatch(/stale_binding/);
    expect(result.stdout).not.toMatch(/hub connect/i);
  });

  it("treats a whitespace-only scope flag as empty too", () => {
    const result = runHub(["status", "--workspace", "   ", "--json"], { SERAI_RUNTIME_MODE: "demo" });
    expect(result.status).not.toBe(0);
    expect(parseProblem(result.stdout).error.code).toBe("missing_or_empty_argument");
  });

  it("routes `worklog append` to the log mutation path, not the list", () => {
    const result = runHub([
      "worklog", "append",
      "--kind", "decision",
      "--title", "alias probe",
      "--summary", "worklog append must resolve to the hub log verb",
      "--json"
    ]);
    expect(result.status).not.toBe(0);
    // The ephemeral-backend guard only fires for MUTATION commands; the pre-fix
    // behavior (list) would have returned {"worklog":[...]} with exit 0.
    expect(parseProblem(result.stdout).error.code).toBe("no_durable_backend");
  });
});

describe("ephemeral mutation backend guard", () => {
  it("points an implicit memory backend at the missing environment configuration", () => {
    const problem = mutationBackendProblem("connect", "in-memory", {});
    expect(problem?.code).toBe("no_durable_backend");
    expect(problem?.hint).toMatch(/SUPABASE_URL.*SUPABASE_SERVICE_ROLE_KEY.*SERAI_STORE_PATH/s);
  });
  it.each([
    "delegate",
    "task-complete",
    "intake",
    "scratchpad:write",
    "scratchpad:merge",
    "scratchpad:reconcile-audits",
    "log",
    "connect",
    "mode:set",
    "bench-stage-candidate",
    "templates:import",
    "extensions:install",
    "skill-embed-backfill",
    "store-backup",
    "store-migrate",
  ])(
    "classifies %s as a mutation",
    (command) => {
      expect(isMutationCommand(command)).toBe(true);
    }
  );

  it("refuses an implicit memory mutation before a local write is attempted", () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "serai-cli-problem-"));
    try {
      const result = runHub([
        "connect",
        "--projectRoot",
        projectRoot,
        "--workspace",
        "ws_demo",
        "--project",
        "proj_serai",
        "--json"
      ], { SERAI_STORE_MODE: "jsonl" });
      // An explicit JSONL selection without a path still has no durable backend;
      // it must not be upgraded by the fresh-connect SQLite default.
      expect(result.status).not.toBe(0);
      expect(parseProblem(result.stdout).error).toEqual({
        code: "no_durable_backend",
        message: "No durable store is configured. Configure the hub backend or SERAI_STORE_PATH. No write was attempted.",
        hint: "Check that SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are loaded in this process, or set SERAI_STORE_PATH for a file-backed local store.",
        retryable: false
      });
      expect(existsSync(join(projectRoot, ".serai/config.json"))).toBe(false);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("allows demo memory and exposes memory in mutation success JSON", () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "serai-cli-problem-"));
    try {
      const result = runHub([
        "log",
        "--projectRoot",
        projectRoot,
        "--actor",
        "agent_codex",
        "--kind",
        "milestone",
        "--title",
        "test milestone",
        "--content",
        "test summary",
        "--json"
      ], { SERAI_RUNTIME_MODE: "demo" });
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).backend).toBe("memory");
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("allows an explicit JSONL store outside demo mode and exposes jsonl in mutation success JSON", () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "serai-cli-problem-"));
    const homeDir = join(projectRoot, "home");
    try {
      mkdirSync(join(projectRoot, ".git"));
      const result = runHub([
        "connect",
        "--homeDir",
        homeDir,
        "--projectRoot",
        projectRoot,
        "--surfaces",
        "codex",
        "--json"
      ], {
        SERAI_STORE_PATH: join(projectRoot, "store.jsonl")
      });
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).backend).toBe("jsonl");
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("permits explicit durable configuration in the pure guard", () => {
    expect(mutationBackendProblem("log", "jsonl", {})).toBeUndefined();
    expect(mutationBackendProblem("log", "in-memory", { SERAI_RUNTIME_MODE: "demo" })).toBeUndefined();
    // createRuntimeStore never yields an in-memory backend when SERAI_STORE_PATH is set
    // (packages/core/src/store/runtime.ts), so the path is no bypass: the guard judges the backend.
    expect(mutationBackendProblem("log", "in-memory", { SERAI_STORE_PATH: "/tmp/test-store.jsonl" }))
      .toMatchObject({ code: "no_durable_backend" });
  });

  it("classifies the scratchpad write subcommand before backend selection", () => {
    expect(mutationCommandFor("scratchpad", ["scratchpad", "write", "--content", "note"]))
      .toBe("scratchpad:write");
    expect(mutationCommandFor("scratchpad", ["scratchpad", "list"])).toBe("scratchpad:list");
    expect(mutationCommandFor("scratchpad", ["scratchpad", "merge", "duplicate", "--into", "canonical"]))
      .toBe("scratchpad:merge");
  });

  it.each([
    ["bench-l2:knob-sweep", ["bench-l2", "knob-sweep", "--live"]],
    ["bench-l2-knob-sweep", ["bench-l2-knob-sweep", "--live"]]
  ] as const)("classifies live %s as a durable mutation", (variant, argv) => {
    const command = mutationCommandFor(variant, argv);
    expect(command).toBe("bench-l2-knob-sweep:live");
    expect(isMutationCommand(command)).toBe(true);
    expect(mutationBackendProblem(command, "in-memory", {})).toMatchObject({
      code: "no_durable_backend"
    });
  });

  it.each([
    ["bench-l2:knob-sweep", ["bench-l2", "knob-sweep", "--json"]],
    ["bench-l2-knob-sweep", ["bench-l2-knob-sweep", "--json"]]
  ] as const)("keeps dry-run %s on the read-only backend path", (variant, argv) => {
    const command = mutationCommandFor(variant, argv);
    expect(command).toBe(variant);
    expect(isMutationCommand(command)).toBe(false);
    expect(mutationBackendProblem(command, "in-memory", {})).toBeUndefined();
  });

  it.each([
    ["default", ["reconcile-delegation", "--json"]],
    ["camel-case dry run", ["reconcile-delegation", "--dryRun", "--json"]],
    ["dash-case dry run", ["reconcile-delegation", "--dry-run", "--json"]]
  ] as const)("keeps reconcile-delegation %s on the read-only backend path", (_label, argv) => {
    const command = mutationCommandFor("reconcile-delegation", argv);
    expect(isMutationCommand(command)).toBe(false);
    expect(mutationBackendProblem(command, "in-memory", {})).toBeUndefined();
  });

  it("classifies reconcile-delegation --apply as a durable mutation", () => {
    const command = mutationCommandFor("reconcile-delegation", ["reconcile-delegation", "--apply", "--json"]);
    expect(command).toBe("reconcile-delegation:apply");
    expect(isMutationCommand(command)).toBe(true);
    expect(mutationBackendProblem(command, "in-memory", {})).toMatchObject({
      code: "no_durable_backend"
    });
  });

  it.each(["skills-mode", "skill-activation-mode", "external-mcp-posture", "report-tool-issue"])(
    "classifies %s as a durable mutation",
    (command) => expect(isMutationCommand(command)).toBe(true)
  );

  it.each(["--never", "--dryRun", "--dry-run"])("keeps connect %s on its intentional local-only path", (flag) => {
    expect(mutationCommandFor("connect", ["connect", flag, "--projectRoot", "/tmp/repo"]))
      .toBe("connect:local-only");
    expect(isMutationCommand("connect:local-only")).toBe(false);
  });

  it("keeps update on its intentional local-only path without requiring a durable store", () => {
    expect(mutationCommandFor("update", ["update", "--dryRun"]))
      .toBe("update:local-only");
    expect(isMutationCommand("update:local-only")).toBe(false);
    expect(mutationBackendProblem("update:local-only", "in-memory")).toBeUndefined();
  });

  it("reports SQLite provenance instead of dropping the backend field", () => {
    expect(cliBackendFromStoreKind("sqlite")).toBe("sqlite");
  });
});
