import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

// This suite spawns the tsx CLI per case to exercise scratchpad verbs out-of-process; a single
// child costs seconds under fleet load, so the package's 30s
// default is an arithmetic false red here, not a hang signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

// Shared per-child SIGKILL watchdog; see spawn-suite-timeouts.ts for why it is 60s.
const RUN_HUB_TIMEOUT_MS = SPAWN_CHILD_WATCHDOG_MS;

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

async function runHub(args: string[], env?: Record<string, string>, stdin = ""): Promise<RunResult> {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return await new Promise<RunResult>((resolveResult, reject) => {
    const child = spawn(process.execPath, cliNodeArgs(args, [tsxCli, cliEntry]), {
      cwd: workspaceRoot,
      env: {
        ...parentEnv,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        SERAI_CONTEXT_CACHE_PATH: "off",
        SERAI_ENFORCEMENT: "",
        SERAI_SESSION_ID: "",
        SERAI_INVOKING_SURFACE: "",
        SERAI_RUNTIME_MEDIUM: "",
        SERAI_SURFACE_SOURCE: "",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: "",
        CLAUDE_CODE_SESSION_ID: "",
        CODEX_THREAD_ID: "",
        CODEX_SESSION_ID: "",
        ...env
      }
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`runHub timed out: hub ${args.join(" ")}\n${stdout}\n${stderr}`));
    }, RUN_HUB_TIMEOUT_MS);
    timer.unref?.();
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveResult({ stdout, stderr, code });
    });
    child.stdin.end(stdin);
  });
}

function parseJson(stdout: string): Record<string, any> {
  return JSON.parse(stdout) as Record<string, any>;
}

const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex", "--json"];

function storeEnv(): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "serai-scratchpad-cli-"));
  return { SERAI_STORE_PATH: join(dir, "store.jsonl") };
}

describe("hub scratchpad CLI", () => {
  it("rejects a negative explicit list limit instead of returning a false empty page", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "serai-scratchpad-negative-limit-")));
    try {
      const env = { SERAI_STORE_PATH: join(dir, "store.jsonl") };
      const write = await runHub(
        ["scratchpad", "write", "--content", "A note that a negative limit must not hide.", ...scope],
        env
      );
      expect(write.code).toBe(0);

      const list = await runHub(["scratchpad", "list", "--limit=-1", ...scope], env);

      expect(list.code).not.toBe(0);
      expect(parseJson(list.stdout).error.message).toMatch(/--limit must be a non-negative integer/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("writes a friction note stamped with surface + runtime family, then lists it", async () => {
    const env = storeEnv();

    const write = await runHub(
      ["scratchpad", "write", "--content", "Approval gate latency makes the loop painful.", ...scope],
      env
    );
    expect(write.code).toBe(0);
    const note = parseJson(write.stdout).note;
    expect(note).toMatchObject({
      kind: "friction",
      status: "open",
      surface: "codex",
      runtimeFamily: "coding-agent",
      body: "Approval gate latency makes the loop painful.",
      metadata: {
        surfaceProvenance: {
          requested: "codex",
          source: "flag-explicit",
          observedMedium: null
        }
      }
    });
    expect(note.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(parseJson(write.stdout).receipt.toolName).toBe("hub_scratchpad_write");
    const storePath = env.SERAI_STORE_PATH;
    if (!storePath) throw new Error("storeEnv must provide SERAI_STORE_PATH");
    const sessionEvent = readFileSync(storePath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; record?: { id?: string } })
      .find((event) => event.type === "session_state" && event.record?.id === note.sessionId);
    expect(sessionEvent?.record?.id).toBe(note.sessionId);

    const list = await runHub(["scratchpad", "list", ...scope], env);
    expect(list.code).toBe(0);
    const notes = parseJson(list.stdout).scratchpad as Array<Record<string, unknown>>;
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ surface: "codex", kind: "friction" });
  });

  it("rejects non-object metadata without writing a note and preserves object metadata", async () => {
    const env = storeEnv();
    const accepted = await runHub(
      ["scratchpad", "write", "--content", "Object metadata survives.", "--metadata", '{"source":"regression"}', ...scope],
      env
    );
    expect(accepted.code).toBe(0);

    for (const metadata of ["42", '["array"]']) {
      const rejected = await runHub(
        ["scratchpad", "write", "--content", `Rejected metadata ${metadata}`, "--metadata", metadata, ...scope],
        env
      );
      expect(rejected.code).toBe(1);
      expect(parseJson(rejected.stdout).error.message).toBe("--metadata must be a JSON object.");
    }

    const listed = await runHub(["scratchpad", "list", ...scope], env);
    expect(listed.code).toBe(0);
    const notes = parseJson(listed.stdout).scratchpad as Array<{
      body?: unknown;
      metadata?: Record<string, unknown>;
    }>;
    expect(notes).toHaveLength(1);
    expect(notes[0]?.body).toBe("Object metadata survives.");
    expect(notes[0]?.metadata?.source).toBe("regression");
  }, 120_000);

  it("records a detected default separately from the observed runtime medium", async () => {
    const env = {
      ...storeEnv(),
      SERAI_INVOKING_SURFACE: "claude-code"
    };
    const write = await runHub(
      [
        "scratchpad", "write", "--content", "Detected surface provenance.",
        "--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--json"
      ],
      env
    );

    expect(write.code).toBe(0);
    // SKR-14: `observedMedium` is runtime EVIDENCE, and a bare SERAI_INVOKING_SURFACE declaration is
    // not evidence of anything — it is the claim being checked. The declared surface is still fully
    // recorded, in `requested`, so this row loses nothing; it stops asserting a second time that the
    // declaration agrees with itself. Set a host marker (see the CLAUDECODE case below) and the field
    // populates.
    expect(parseJson(write.stdout).note.metadata?.surfaceProvenance).toEqual({
      requested: "claude-code",
      source: "runtime-detected",
      observedMedium: null,
      observedMedia: []
    });
    expect(parseJson(write.stdout).warning).toMatch(/surface adjusted to codex/);
  });

  it("keeps an explicit surface authoritative while recording the contradictory observed medium", async () => {
    const env = {
      ...storeEnv(),
      CLAUDECODE: "1"
    };
    const write = await runHub(
      ["scratchpad", "write", "--content", "Explicit surface wins.", ...scope],
      env
    );

    expect(write.code).toBe(0);
    expect(parseJson(write.stdout).note).toMatchObject({
      surface: "codex",
      metadata: {
        surfaceProvenance: {
          requested: "codex",
          source: "flag-explicit",
          observedMedium: "claude-code"
        }
      }
    });
  });

  it("attributes a write from only the host-native Claude Code session id", async () => {
    const env = {
      ...storeEnv(),
      CLAUDE_CODE_SESSION_ID: "5e1a004a-0000-4000-8000-00000000004a"
    };

    const write = await runHub(
      ["scratchpad", "write", "--content", "Host-native session attribution.", ...scope],
      env
    );

    expect(write.code).toBe(0);
    expect(parseJson(write.stdout).note.sessionId).toBe("5e1a004a-0000-4000-8000-00000000004a");
  });

  it("attributes a direct Codex write to its stable host-native thread id", async () => {
    const env = {
      ...storeEnv(),
      CODEX_THREAD_ID: "5e1a004b-0000-7000-8000-00000000004b",
      CODEX_SESSION_ID: "019fd7b0-a362-7651-9014-b38e17c8fa11"
    };

    const write = await runHub(
      ["scratchpad", "write", "--content", "Codex host-native session attribution.", ...scope],
      env
    );

    expect(write.code).toBe(0);
    expect(parseJson(write.stdout).note.sessionId).toBe("5e1a004b-0000-7000-8000-00000000004b");
  });

  it("carries ambient session/task/run ids and the observed surface through the real CLI intake", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-scratchpad-attribution-"));
    try {
      const storePath = join(dir, "store.jsonl");
      const env = {
        SERAI_STORE_PATH: storePath,
        SERAI_INVOKING_SURFACE: "claude-code",
        SERAI_SESSION_ID: "session_ambient_attribution",
        SERAI_TASK_ID: "11111111-2222-3333-4444-555555555555",
        SERAI_RUN_ID: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
      };

      const write = await runHub([
        "scratchpad", "write", "--content", "Ambient CLI attribution.",
        "--workspace", "ws_demo", "--project", "proj_serai",
        "--actor", "agent_claude_code", "--json"
      ], env);

      expect(write.code).toBe(0);
      expect(parseJson(write.stdout).note).toMatchObject({
        surface: "claude-code",
        sessionId: "session_ambient_attribution",
        metadata: {
          surfaceProvenance: {
            requested: "claude-code",
            source: "runtime-detected",
            // As above: the declaration is recorded in `requested`; no host marker is set here, so
            // there is no independent runtime evidence to record.
            observedMedium: null
          }
        }
      });
      const intake = readFileSync(storePath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as {
          type: string;
          occurrence?: { surface?: string; sessionId?: string; taskId?: string; runId?: string };
        })
        .find((event) => event.type === "scratchpad_intake");
      expect(intake?.occurrence).toMatchObject({
        surface: "claude-code",
        sessionId: "session_ambient_attribution",
        taskId: "11111111-2222-3333-4444-555555555555",
        runId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("honors explicit kind, area, severity, status, and subject and filters list by kind", async () => {
    const env = storeEnv();

    await runHub(
      ["scratchpad", "write", "--content", "Let agents batch-approve low-risk gates.",
        "--kind", "improvement", "--area", "approvals", "--severity", "high",
        "--status", "triaged", "--subject", "Batch approvals", ...scope],
      env
    );
    await runHub(["scratchpad", "write", "--content", "Memory recall returned stale facts.", "--kind", "bug", ...scope], env);

    const improvements = await runHub(["scratchpad", "list", "--kind", "improvement", ...scope], env);
    const notes = parseJson(improvements.stdout).scratchpad as Array<Record<string, unknown>>;
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      kind: "improvement",
      area: "approvals",
      severity: "high",
      status: "triaged",
      title: "Batch approvals"
    });
  });

  it("defaults an omitted severity after the CLI handler forwards undefined", async () => {
    const env = storeEnv();

    const written = await runHub(
      ["scratchpad", "write", "--content", "A bug without declared severity.", "--kind", "bug", ...scope],
      env
    );

    expect(written.code).toBe(0);
    expect(parseJson(written.stdout).note).toMatchObject({
      kind: "bug",
      severity: "medium",
      metadata: { severityDefaulted: true }
    });
  });

  it("reopens a terminal note through --noteId with JSON and human status output", async () => {
    const env = storeEnv();
    const written = await runHub(
      ["scratchpad", "write", "--content", "Reopen this note after reproduction.", ...scope],
      env
    );
    expect(written.code).toBe(0);
    const noteId = String(parseJson(written.stdout).note.id);

    const resolved = await runHub(
      ["scratchpad", "resolve", noteId, "--status", "resolved", "--reason", "thought fixed", ...scope],
      env
    );
    expect(resolved.code).toBe(0);

    const reopenedJson = await runHub(
      [
        "scratchpad", "reopen",
        "--noteId", noteId,
        "--reason", "production reproduction still fails",
        ...scope
      ],
      env
    );
    expect(reopenedJson.code).toBe(0);
    expect(parseJson(reopenedJson.stdout).note).toMatchObject({
      id: noteId,
      status: "open",
      metadata: {
        reopened: {
          from: "resolved",
          reason: "production reproduction still fails"
        }
      }
    });

    const resolvedAgain = await runHub(
      ["scratchpad", "resolve", noteId, "--status", "resolved", ...scope],
      env
    );
    expect(resolvedAgain.code).toBe(0);
    const humanScope = scope.filter((flag) => flag !== "--json");
    const reopenedHuman = await runHub(
      [
        "scratchpad", "reopen",
        "--noteId", noteId,
        "--reason", "second reproduction",
        ...humanScope
      ],
      env
    );
    expect(reopenedHuman.code).toBe(0);
    expect(reopenedHuman.stdout).toContain(`scratchpad reopened note=${noteId} status=open`);
  });

  it("parses the --ids alias and resolves a batch through one CLI invocation", async () => {
    const env = storeEnv();
    const first = await runHub(
      ["scratchpad", "write", "--content", "First CLI batch note.", ...scope],
      env
    );
    const second = await runHub(
      ["scratchpad", "write", "--content", "Second CLI batch note.", ...scope],
      env
    );
    const firstId = String(parseJson(first.stdout).note.id);
    const secondId = String(parseJson(second.stdout).note.id);

    const resolved = await runHub(
      [
        "scratchpad", "resolve",
        "--ids", `${firstId},${secondId}`,
        "--reason", "verified by CLI batch test",
        ...scope
      ],
      env
    );

    expect(resolved.code).toBe(0);
    const payload = parseJson(resolved.stdout);
    expect(payload.notes.map((note: { id: string }) => note.id)).toEqual([firstId, secondId]);
    expect(payload.notes.every((note: { status: string }) => note.status === "resolved")).toBe(true);
    expect(payload.receipts).toHaveLength(2);
  });

  it("reports an MCP-qualified tool identifier through the dedicated command", async () => {
    const env = storeEnv();
    const reported = await runHub(
      [
        "report-tool-issue",
        "--tool", "mcp__serai_hub_session_start",
        "--content", "SERAI_HUB_TOKEN was missing during MCP bootstrap.",
        ...scope
      ],
      env
    );

    expect(reported.code).toBe(0);
    const payload = parseJson(reported.stdout);
    expect(payload.issue).toMatchObject({
      kind: "bug",
      area: "tool:mcp__serai_hub_session_start",
      severity: "medium",
      metadata: {
        reportKind: "tool-issue",
        toolName: "mcp__serai_hub_session_start",
        surfaceProvenance: {
          requested: "codex",
          source: "flag-explicit",
          observedMedium: null
        }
      }
    });
    expect(payload.receipt.toolName).toBe("hub_report_tool_issue");

    const listed = await runHub(
      ["scratchpad", "list", "--area", "tool:mcp__serai_hub_session_start", ...scope],
      env
    );
    expect(parseJson(listed.stdout).scratchpad).toHaveLength(1);
  });

  it("refuses to write when the feature is disabled via env", async () => {
    const env = { ...storeEnv(), SERAI_SCRATCHPAD_ENABLED: "0" };
    const write = await runHub(["scratchpad", "write", "--content", "should not persist", ...scope], env);
    expect(write.code).toBe(1);
    expect(parseJson(write.stdout).error.message).toContain("disabled");
  });

  it("errors when neither --content nor --contentFile is provided", async () => {
    const env = storeEnv();
    const write = await runHub(["scratchpad", "write", ...scope], env);
    expect(write.code).toBe(1);
    expect(parseJson(write.stdout).error.message).toContain("requires exactly one of --content or --contentFile");
  });
});
