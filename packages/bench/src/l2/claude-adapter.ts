import { spawn } from "node:child_process";
import { assertHubOffIsolationEnforceable, commandExists } from "./arms.js";
import { killL2AgentProcessTree } from "./process-tree.js";
import type { L2AgentAdapter, L2AgentRunResult, L2AgentRunSpec } from "./types.js";
import { parseClaudeStreamJsonUsage } from "./cost.js";

export interface L2ClaudeAdapterOptions {
  claudeBin?: string;
  /**
   * Arguments placed between `claudeBin` and the agent flags, for a launcher that is an
   * interpreter plus an entry script (`claudeBin: process.execPath`, `claudeBinArgs: [entry]`).
   * `spawn` runs without a shell, so a single path can only name something the OS can execute
   * directly. Empty by default: the argv of a bare `claude` is unchanged.
   */
  claudeBinArgs?: readonly string[];
  /**
   * Concrete Claude model id passed to `--model`. The orchestrator threads
   * L2_AGENT_DEFAULTS.model ("gpt-6-astra") through spec.model for the codex arm;
   * a non-claude id is mapped to this default so a forgotten `--model` flag
   * still runs Opus instead of erroring on a gpt id.
   */
  defaultModel?: string;
}

export function extractClaudeAssistantOutput(stdout: string): string {
  const assistantParts: string[] = [];
  let finalResult: string | undefined;
  let parsedEvent = false;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      parsedEvent = true;
      if (event.type === "result" && typeof event.result === "string") {
        finalResult = event.result;
      }
      if (event.type !== "assistant" || !event.message || typeof event.message !== "object") continue;
      const content = (event.message as { content?: unknown }).content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (
          block &&
          typeof block === "object" &&
          (block as { type?: unknown }).type === "text" &&
          typeof (block as { text?: unknown }).text === "string"
        ) {
          assistantParts.push((block as { text: string }).text);
        }
      }
    } catch {
      // Non-JSON diagnostics can be mixed into stdout; they are not assistant output.
    }
  }
  if (finalResult !== undefined) return finalResult;
  if (assistantParts.length > 0) return assistantParts.join("\n");
  return parsedEvent ? "" : stdout;
}

/**
 * Opus-as-agent-under-test adapter: drives Claude Code headless (`claude -p`)
 * so the L2 battery can re-measure hub lift with a different backend, reusing
 * arms.ts isolation + token accounting unchanged.
 *
 * Faithfulness vs the codex adapter (audit wf_5e2d84c1): a naive `claude -p`
 * in a tmpdir auto-loads the operator's ~/.claude/CLAUDE.md (which instructs
 * "run hub session-start"), the global ~/.claude.json MCP servers (incl.
 * serai), and ~/.claude/settings.json hooks — any of which would inject the
 * hub contract into the hub-OFF arm and invert the experiment. We neutralize
 * all three WITHOUT --bare (which forces ANTHROPIC_API_KEY and breaks the
 * operator's keychain OAuth):
 *   --setting-sources ''                drops user/project/local settings AND
 *                                       CLAUDE.md memory (empirically: the model
 *                                       reports CLEAN-NO-LEAK)
 *   --strict-mcp-config --mcp-config {} runs with an explicitly-empty MCP set,
 *                                       killing the operator serai/codex/other MCP servers
 *   (real HOME preserved)              so keychain OAuth auth still resolves
 * The hub-INCUMBENT arm reaches the hub via the armPreamble tsx shim injected
 * into the prompt, exactly like codex — so suppressing global memory/MCP does
 * not starve it. Both arms run zero MCP / zero memory / zero hooks: symmetric.
 */
export function createClaudeAdapter(options: L2ClaudeAdapterOptions = {}): L2AgentAdapter {
  const claudeBin = options.claudeBin ?? "claude";
  const claudeBinArgs = options.claudeBinArgs ?? [];
  const defaultModel = options.defaultModel ?? "claude-opus-4-8";
  return {
    id: "claude",
    async run(spec: L2AgentRunSpec): Promise<L2AgentRunResult> {
      const started = Date.now();
      const requested = (spec.model ?? "").trim();
      const model = requested.startsWith("claude") ? requested : defaultModel;
      const args = [
        "-p",
        spec.prompt,
        "--strict-mcp-config",
        "--mcp-config",
        '{"mcpServers":{}}',
        "--setting-sources",
        "",
        "--dangerously-skip-permissions",
        "--model",
        model,
        "--output-format",
        "stream-json",
        "--verbose"
      ];

      // The cmux `claude` wrapper injects --settings/--session-id (pulling cmux
      // hook settings back in) when CMUX_SURFACE_ID is set; strip it so the
      // wrapper passes through to the real binary unchanged. armEnvironment
      // copies CMUX_* into the hub-off arm as non-credential keys, so this
      // must happen in the adapter regardless of arm.
      const env: Record<string, string> = { ...spec.env };
      delete env.CMUX_SURFACE_ID;
      delete env.CMUX_CUSTOM_CLAUDE_PATH;

      // hub-off cells carry an fs read-deny list; on macOS wrap claude in
      // sandbox-exec so the agent cannot read the repo (seeded store + battery
      // hubSeed) even after discovering the path via `ps`. Other arms/platforms
      // get no wrap and spawn claude directly. FAIL CLOSED (R11): a hub-off cell
      // with answer-bearing deny paths on a platform that has no enforced sandbox
      // backend aborts BEFORE model spend instead of spawning claude wide-open.
      const resolution = assertHubOffIsolationEnforceable({
        denyReadPaths: spec.sandboxDenyReadPaths,
        allowReadPaths: spec.sandboxAllowReadPaths,
        bwrapAvailable: commandExists("bwrap")
      });
      const wrap = resolution.wrap;
      const spawnBin = wrap ? wrap.bin : claudeBin;
      const launchArgs = [...claudeBinArgs, ...args];
      const spawnArgs = wrap ? [...wrap.prefixArgs, claudeBin, ...launchArgs] : launchArgs;

      return await new Promise<L2AgentRunResult>((resolve, reject) => {
        const child = spawn(spawnBin, spawnArgs, {
          cwd: spec.workdir,
          env,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"]
        });

        let stdout = "";
        let stderr = "";
        let settled = false;
        let timedOut = false;
        let exitGrace: ReturnType<typeof setTimeout> | undefined;

        const finish = (exitCode: number | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (exitGrace) clearTimeout(exitGrace);
          // Reap stragglers the agent left behind (backgrounded servers etc.).
          killL2AgentProcessTree(child);
          resolve({
            exitCode,
            timedOut,
            transcript: [stdout, stderr].filter(Boolean).join("\n"),
            output: extractClaudeAssistantOutput(stdout),
            durationMs: Date.now() - started,
            agentUsage: parseClaudeStreamJsonUsage(stdout)
          });
        };

        const timer = setTimeout(() => {
          timedOut = true;
          killL2AgentProcessTree(child);
        }, spec.timeoutMs);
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
        // Mirror the codex adapter: resolve on "exit" after a short drain grace
        // (a grandchild the agent backgrounded keeps the stdio pipes open past
        // claude's own exit), with "close" winning when streams end normally.
        child.on("exit", (code) => {
          exitGrace = setTimeout(() => finish(code), 2_000);
          exitGrace.unref?.();
        });
        child.on("close", (code) => finish(code));
      });
    }
  };
}
