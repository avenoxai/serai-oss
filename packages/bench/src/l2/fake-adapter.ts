import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { L2AgentAdapter, L2AgentRunResult, L2AgentRunSpec } from "./types.js";

export type L2FakeAdapterStep =
  | { type: "write"; path: string; content: string }
  | { type: "append-transcript"; text: string }
  | { type: "throw"; message: string }
  | { type: "timeout"; transcript?: string }
  | { type: "exit"; code: number; transcript?: string };

export interface L2FakeAdapterBehavior {
  steps?: L2FakeAdapterStep[];
  transcript?: string;
  output?: string;
  exitCode?: number;
  durationMs?: number;
}

export function createFakeAdapter(behavior: L2FakeAdapterBehavior | ((spec: L2AgentRunSpec, callIndex: number) => L2FakeAdapterBehavior)): L2AgentAdapter {
  let callIndex = 0;
  return {
    id: "fake",
    async run(spec: L2AgentRunSpec): Promise<L2AgentRunResult> {
      const current = callIndex++;
      const resolved = typeof behavior === "function" ? behavior(spec, current) : behavior;
      const transcriptParts: string[] = [];
      let exitCode = resolved.exitCode ?? 0;
      let timedOut = false;

      for (const step of resolved.steps ?? []) {
        if (step.type === "throw") throw new Error(step.message);
        if (step.type === "write") {
          const target = join(spec.workdir, step.path);
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, step.content, "utf8");
        }
        if (step.type === "append-transcript") transcriptParts.push(step.text);
        if (step.type === "timeout") {
          timedOut = true;
          exitCode = 1;
          if (step.transcript) transcriptParts.push(step.transcript);
        }
        if (step.type === "exit") {
          exitCode = step.code;
          if (step.transcript) transcriptParts.push(step.transcript);
        }
      }
      if (resolved.transcript) transcriptParts.push(resolved.transcript);

      return {
        exitCode,
        timedOut,
        transcript: transcriptParts.join("\n"),
        output: resolved.output ?? transcriptParts.join("\n"),
        durationMs: resolved.durationMs ?? 1
      };
    }
  };
}
