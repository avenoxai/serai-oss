import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { cliNodeArgs } from "./cli-launch.js";

// Behavioral pin for the SHIPPED wiring, not the helper in isolation.
//
// rev-task-ask-fk.md §8.3: the first version of this change was covered only by unit tests that
// hand-passed the capture hooks into `executeWithHonestWrites`. Deleting the two fields that
// actually connect the seam at `apps/cli/src/index.ts` turned NOTHING red. This spawns the real
// CLI and asserts the auto-minted `task ask` replay key reaches the real `--json` failure
// envelope, so it goes red if any link in the chain is removed:
//   handlers/delegation.ts `declareIdempotencyKey(...)`
//   index.ts `beginIdempotencyCapture` / `consumeIdempotencyCapture`
//   dispatch/honest-writes.ts envelope echo
// No `--idempotencyKey` is passed on purpose — a caller-supplied key would reach the envelope
// through the pre-existing flag path and make the test vacuous.

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

// G195: `task ask`'s auto-minted key is DERIVED from workspace+project+actor+task+body, not a
// randomUUID — that is what lets a re-run converge on the question already pending instead of
// appending a duplicate. The envelope contract is unchanged; only the key's shape is.
const AUTO_MINTED_KEY_PATTERN = /^task-ask:[0-9a-f]{32}$/i;
const ABSENT_TASK_ID = "99999999-9999-4999-8999-999999999999";

function runHub(args: string[]) {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return spawnSync(process.execPath, cliNodeArgs(args, [tsxCli, cliEntry]), {
    cwd: cliRoot,
    encoding: "utf8",
    env: {
      ...parentEnv,
      NO_COLOR: "1",
      SERAI_RUNTIME_MODE: "demo",
      SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO: "1",
      SERAI_CONTEXT_CACHE_PATH: "off",
      SERAI_AGENT_TOKEN: "",
      SERAI_HUB_TOKEN: "",
      SUPABASE_URL: "",
      NEXT_PUBLIC_SUPABASE_URL: "",
      SUPABASE_SERVICE_ROLE_KEY: "",
      CLAUDECODE: "",
      CLAUDE_CODE_ENTRYPOINT: ""
    }
  });
}

function askProblem(extraArgs: string[] = [], question = "which option should this lane take?"): Record<string, unknown> {
  const result = runHub([
    "task", "ask",
    "--taskId", ABSENT_TASK_ID,
    "--question", question,
    "--workspace", "ws_demo",
    "--project", "proj_serai",
    "--actor", "agent_codex",
    "--surface", "codex",
    "--json",
    ...extraArgs
  ]);
  const line = result.stdout.split("\n").map((entry) => entry.trim()).filter(Boolean).at(-1);
  expect(line, `expected a JSON envelope on stdout; stderr was: ${result.stderr}`).toBeTruthy();
  const parsed = JSON.parse(String(line)) as { error?: Record<string, unknown> };
  expect(parsed.error, `expected a problem envelope, got: ${line}`).toBeTruthy();
  return parsed.error as Record<string, unknown>;
}

describe("task ask failure envelope carries a reproducible replay key (shipped wiring)", () => {
  it("echoes the handler-minted idempotency key and the flag to re-run with", () => {
    const problem = askProblem();

    expect(problem.message).toContain(ABSENT_TASK_ID);
    // The key the handler minted internally reached the envelope through the real dispatcher.
    expect(problem.idempotencyKey, "auto-minted replay key must reach the --json envelope")
      .toMatch(AUTO_MINTED_KEY_PATTERN);
    expect(problem.retryWith).toBe(`--idempotencyKey ${String(problem.idempotencyKey)}`);
    // A retry verdict the caller cannot act on is worse than no verdict, so the echo has to be
    // present on any not-fully-committed outcome.
    expect(problem.durableWrite).not.toBe("committed");
  });

  it("echoes a caller-supplied key verbatim instead of a fresh one", () => {
    const problem = askProblem(["--idempotencyKey", "operator-supplied-ask-key"]);
    expect(problem.idempotencyKey).toBe("operator-supplied-ask-key");
    expect(problem.retryWith).toBe("--idempotencyKey operator-supplied-ask-key");
  });

  // G195 FLIPS this case. It previously asserted two identical runs mint DIFFERENT keys —
  // which is exactly the defect: a fresh key per process meant askDelegationQuestion's
  // idempotency lookup could never match, so every re-run appended a SECOND pending question.
  // The guard's real intent (the echoed value is this run's live key, not a constant baked into
  // the envelope) is preserved below by varying the question instead of the clock.
  it("converges identical runs on the SAME key so a re-run cannot double-post", () => {
    const first = askProblem().idempotencyKey;
    const second = askProblem().idempotencyKey;
    expect(first).toMatch(AUTO_MINTED_KEY_PATTERN);
    expect(second).toBe(first);
  });

  it("still derives a DIFFERENT key for a different question, so the value is not baked in", () => {
    const base = askProblem().idempotencyKey;
    const other = askProblem([], "a materially different decision?").idempotencyKey;
    expect(other).toMatch(AUTO_MINTED_KEY_PATTERN);
    expect(other).not.toBe(base);
  });
});
