import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { cliRoot, runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("hook commands", () => {

    it("hook-start returns decision allow with a context-frame handle", async () => {
      const result = await runHub(["hook-start", "--json"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        decision: string;
        context?: unknown;
        contextSnapshotId?: string;
        suggestedContextCall?: { tool: string };
      };
      expect(parsed.decision).toBe("allow");
      expect(parsed.context).toBeUndefined();
      expect(parsed.contextSnapshotId).toMatch(/^[0-9a-f]{64}$/);
      expect(parsed.suggestedContextCall?.tool).toBe("hub_get_context_frame");
    });

    it("session-start bootstrap wires the governed proxy advertisement into harness injection (w1a last-mile)", () => {
      // The one-call bootstrap is the path installed hooks actually ride; the lane wired
      // only the hook-event path and the live drive caught the gap. Pin the session.ts
      // wiring structurally: the harness injection assembly must call the tested builder.
      const sessionSrc = readFileSync(resolve(cliRoot, "src", "handlers", "session.ts"), "utf8");
      const assemblyStart = sessionSrc.indexOf("const proxyAdvertisement");
      const assemblyEnd = sessionSrc.indexOf("const harnessAdditionalContext");
      expect(assemblyStart).toBeGreaterThan(-1);
      expect(assemblyEnd).toBeGreaterThan(assemblyStart);
      expect(sessionSrc.slice(assemblyStart, assemblyEnd)).toContain("buildSessionStartProxyAdvertisement(runtimeStore");
      expect(sessionSrc.slice(assemblyEnd, assemblyEnd + 400)).toContain("proxyAdvertisement");
    });

    it("Codex session-start (--harness) injects additionalContext, not a receipt blob (R9)", async () => {
      const result = await runHub(["session-start", "--surface", "codex", "--harness"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        decision?: string;
        hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
      };
      // The legacy --json path emitted a `decision` blob Codex ignores for context;
      // the --harness path emits hookSpecificOutput.additionalContext Codex injects.
      expect(parsed.decision).toBeUndefined();
      expect(parsed.hookSpecificOutput?.hookEventName).toBe("SessionStart");
      expect(parsed.hookSpecificOutput?.additionalContext).toMatch(/governed by Serai/i);
    });

    it("Hermes session-start (--harness) injects additionalContext like Codex/Claude Code", async () => {
      const result = await runHub(["session-start", "--surface", "hermes", "--harness"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        decision?: string;
        hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
      };
      // Previously a hermes lifecycle fire fell through to the empty default; now it
      // rides the shared additionalContext injection path.
      expect(parsed.decision).toBeUndefined();
      expect(parsed.hookSpecificOutput?.hookEventName).toBe("SessionStart");
      expect(parsed.hookSpecificOutput?.additionalContext).toMatch(/governed by Serai/i);
    });

    it("Hermes hook-pretool (--harness) allows a namespaced runtime write (the report's file.write scenario, fixed)", async () => {
      const result = await runHub(["hook-pretool", "--surface", "hermes", "--harness", "--tool", "file.write"]);
      // The advisory --json path returned a catalog-miss block for this exact call; the
      // --harness posture path recognises file.write as the native primitive and fails open.
      expect(result.code).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("");
    });

    it("Hermes hook-pretool (--harness) binds a governed tool with a deny (exit 2 + hermes envelope)", async () => {
      const result = await runHub(["hook-pretool", "--surface", "hermes", "--harness", "--tool", "github.push_branch"]);
      // renderHermesPreTool: a deny exits 2 (binding for a thin runner) and carries a
      // self-describing hookSpecificOutput the Hermes middleware routes on.
      expect(result.code).toBe(2);
      const parsed = parseJson(result.stdout) as { hookSpecificOutput?: { permissionDecision?: string } };
      expect(parsed.hookSpecificOutput?.permissionDecision).toBe("deny");
    });

    it("harness lifecycle hooks fail open when the runtime has no seeded workspace", async () => {
      const home = mkdtempSync(join(tmpdir(), "serai-empty-harness-home-"));
      const storePath = join(home, "hub-store.jsonl");
      try {
        const result = await runHub(
          ["hook-start", "--surface", "codex", "--harness", "--homeDir", home, "--projectRoot", home],
          { SERAI_RUNTIME_MODE: "", SERAI_STORE_PATH: storePath }
        );
        expect(result.code).toBe(0);
        expect(result.stderr).toBe("");
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it("harness pretool allows Codex meta-control tools without a seeded workspace", async () => {
      const home = mkdtempSync(join(tmpdir(), "serai-empty-pretool-home-"));
      const storePath = join(home, "hub-store.jsonl");
      try {
        const result = await runHub(
          ["hook-pretool", "--surface", "codex", "--harness", "--homeDir", home, "--projectRoot", home, "--tool", "update_goal"],
          { SERAI_RUNTIME_MODE: "", SERAI_STORE_PATH: storePath }
        );
        expect(result.code).toBe(0);
        expect(result.stdout).toBe("");
        expect(result.stderr).toBe("");
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it("hook-pretool returns needs_approval for github.push_branch", async () => {
      const result = await runHub([
        "hook-pretool",
        "--json",
        "--tool",
        "github.push_branch"
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { decision: string };
      expect(parsed.decision).toBe("needs_approval");
    });

    it("hook-pretool returns allow for hub.get_context", async () => {
      const result = await runHub([
        "hook-pretool",
        "--json",
        "--tool",
        "hub.get_context"
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { decision: string };
      expect(parsed.decision).toBe("allow");
    });

    it("hook-pretool (--json) allows a native primitive instead of catalog-miss-blocking it (--toolInput accepted)", async () => {
      const result = await runHub([
        "hook-pretool",
        "--json",
        "--tool",
        "Write",
        "--toolInput",
        '{"file_path":"/repo/src/x.ts"}'
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { decision: string; advisory?: boolean };
      // Previously evaluateHookEvent catalog-miss-blocked the agent's own Write; the --json
      // path now mirrors the posture layer and resolves a clean native primitive to allow.
      expect(parsed.decision).toBe("allow");
      expect(parsed.advisory).toBe(true);
    });

    it("hook-pretool (--json) allows a namespaced runtime primitive (file.write)", async () => {
      const result = await runHub(["hook-pretool", "--json", "--tool", "file.write", "--toolInput", '{"file_path":"/repo/src/x.ts"}']);
      expect(result.code).toBe(0);
      expect((parseJson(result.stdout) as { decision: string }).decision).toBe("allow");
    });

    it("hook-pretool (--json) STILL blocks a destructive native Bash — the posture inspectors run, not a bare allow", async () => {
      const result = await runHub([
        "hook-pretool",
        "--json",
        "--tool",
        "Bash",
        "--toolInput",
        '{"command":"rm -rf /"}'
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { decision: string; reason: string };
      expect(parsed.decision).toBe("block");
      expect(parsed.reason).toMatch(/destructive_shell/);
    });
});
});
