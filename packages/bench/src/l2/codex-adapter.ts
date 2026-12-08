import { spawn } from "node:child_process";
import { assertHubOffIsolationEnforceable, commandExists } from "./arms.js";
import { killL2AgentProcessTree } from "./process-tree.js";
import type { L2AgentAdapter, L2AgentRunResult, L2AgentRunSpec } from "./types.js";
import { parseCodexExecUsage } from "./cost.js";

export interface L2CodexAdapterOptions {
  codexBin?: string;
  /**
   * Arguments placed between `codexBin` and the agent flags, for a launcher that is an
   * interpreter plus an entry script (`codexBin: process.execPath`, `codexBinArgs: [entry]`).
   * `spawn` runs without a shell, so a single path can only name something the OS can execute
   * directly. Empty by default: the argv of a bare `codex` is unchanged.
   */
  codexBinArgs?: readonly string[];
}

export function extractCodexAssistantOutput(stdout: string): string {
  let parsedEvent = false;
  let finalMessage: string | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const event = JSON.parse(line) as { type?: unknown; item?: unknown };
      parsedEvent = true;
      if (event.type !== "item.completed" || !event.item || typeof event.item !== "object") continue;
      const item = event.item as { type?: unknown; text?: unknown };
      if (item.type === "agent_message" && typeof item.text === "string") finalMessage = item.text;
    } catch {
      // Non-JSON diagnostics can be mixed into stdout.
    }
  }
  return finalMessage ?? (parsedEvent ? "" : stdout);
}

const EXIT_DRAIN_GRACE_MS = 250;

export function createCodexAdapter(options: L2CodexAdapterOptions = {}): L2AgentAdapter {
  const codexBin = options.codexBin ?? "codex";
  const codexBinArgs = options.codexBinArgs ?? [];
  return {
    id: "codex",
    async run(spec: L2AgentRunSpec): Promise<L2AgentRunResult> {
      const started = Date.now();
      const args = [
        "exec",
        "--json",
        // Do not load ~/.codex/config.toml: it defines a credentialed
        // [mcp_servers.serai] + supabase server that `codex exec` would attach
        // to EVERY cell, including the hub-OFF arm (audit wf_5e2d84c1 P0). Auth
        // still resolves from CODEX_HOME/auth.json. The hub-INCUMBENT arm reaches
        // the hub via the armPreamble tsx shim, not codex MCP, so isolating user
        // config does not starve it — it only closes the off-arm leak.
        "--ignore-user-config",
        "--dangerously-bypass-approvals-and-sandbox",
        "--skip-git-repo-check",
        "-C",
        spec.workdir,
        "-m",
        spec.model,
        "-c",
        `model_reasoning_effort="${spec.reasoningEffort}"`,
        spec.prompt
      ];

      // hub-off cells carry an fs read-deny list; codex runs with its own sandbox
      // bypassed, so on macOS wrap it in sandbox-exec to deny reads of the repo
      // (seeded store + battery hubSeed) and hub home. CODEX_HOME (~/.codex auth)
      // sits outside the deny list, so isolation does not break codex auth.
      // FAIL CLOSED (R11): when a hub-off cell carries answer-bearing deny paths
      // but the platform has no enforced sandbox backend, abort BEFORE model spend
      // rather than spawning codex unsandboxed (the prior darwin-only wrap silently
      // ran wide-open on Linux/CI). Linux selects bwrap when present.
      const resolution = assertHubOffIsolationEnforceable({
        denyReadPaths: spec.sandboxDenyReadPaths,
        allowReadPaths: spec.sandboxAllowReadPaths,
        bwrapAvailable: commandExists("bwrap")
      });
      const wrap = resolution.wrap;
      const spawnBin = wrap ? wrap.bin : codexBin;
      const launchArgs = [...codexBinArgs, ...args];
      const spawnArgs = wrap ? [...wrap.prefixArgs, codexBin, ...launchArgs] : launchArgs;

      return await new Promise<L2AgentRunResult>((resolve, reject) => {
        const child = spawn(spawnBin, spawnArgs, {
          cwd: spec.workdir,
          env: spec.env,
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
          // Reap stragglers the agent left behind (backgrounded servers etc.) so they
          // do not accumulate across a 100+ cell battery.
          killL2AgentProcessTree(child);
          resolve({
            exitCode,
            timedOut,
            transcript: [stdout, stderr].filter(Boolean).join("\n"),
            output: extractCodexAssistantOutput(stdout),
            durationMs: Date.now() - started,
            agentUsage: parseCodexExecUsage([stdout, stderr].filter(Boolean).join("\n"))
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
        // "close" waits for the stdio streams, which a grandchild the agent backgrounded
        // (e.g. `node server.mjs &`) keeps open after codex itself exits — that parked
        // live-run workers until the cell timeout and recorded false timeouts. Resolve on
        // "exit" after a short drain grace; "close" still wins when streams end normally.
        child.on("exit", (code) => {
          exitGrace = setTimeout(() => finish(code), EXIT_DRAIN_GRACE_MS);
          exitGrace.unref?.();
        });
        child.on("close", (code) => finish(code));
      });
    }
  };
}
