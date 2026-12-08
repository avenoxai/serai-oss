import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("onboard command", () => {
    let onboardHome: string;
    beforeAll(() => {
      onboardHome = mkdtempSync(join(tmpdir(), "serai-cli-onboard-"));
    });
    afterAll(() => {
      if (onboardHome) rmSync(onboardHome, { recursive: true, force: true });
    });

    it("produces a dry-run plan for claude-code with file actions and a hooks snippet", async () => {
      const result = await runHub([
        "onboard",
        "--surface",
        "claude-code",
        "--homeDir",
        onboardHome,
        "--json"
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        mode: string;
        surface: string;
        willWrite: number;
        files: { action: string; path: string }[];
        snippets: { label: string; language: string; content: string }[];
        nextSteps: string[];
      };
      expect(parsed.mode).toBe("plan");
      expect(parsed.surface).toBe("claude-code");
      expect(parsed.willWrite).toBeGreaterThan(0);
      expect(parsed.files.every((f) => f.path.startsWith(onboardHome))).toBe(true);
      // R2/B2: the CC plan snippet's SessionStart is a binding command hook now (hub session-start
      // --surface claude-code --harness), not an mcp_tool with input:{} that wrote ws_demo receipts.
      expect(parsed.snippets.some((s) => s.content.includes("hub session-start --surface claude-code --harness"))).toBe(true);
      expect(parsed.snippets.some((s) => s.content.includes("mcp_tool"))).toBe(false);
      expect(parsed.nextSteps.join("\n")).toMatch(/hub connect --surfaces claude-code/);
    });

    it("applies the plan only when --apply is set, then becomes idempotent", async () => {
      const applyHome = mkdtempSync(join(tmpdir(), "serai-cli-onboard-apply-"));
      try {
        const first = await runHub([
          "onboard",
          "--surface",
          "claude-code",
          "--homeDir",
          applyHome,
          "--apply",
          "--json"
        ]);
        expect(first.code).toBe(0);
        const firstParsed = parseJson(first.stdout) as {
          mode: string;
          applied: { written: string[]; errors: { path: string; message: string }[] };
        };
        expect(firstParsed.mode).toBe("apply");
        expect(firstParsed.applied.errors).toEqual([]);
        expect(firstParsed.applied.written.length).toBeGreaterThan(0);

        const second = await runHub([
          "onboard",
          "--surface",
          "claude-code",
          "--homeDir",
          applyHome,
          "--json"
        ]);
        const secondParsed = parseJson(second.stdout) as { willWrite: number; willSkip: number; conflicts: number };
        expect(secondParsed.willWrite).toBe(0);
        expect(secondParsed.conflicts).toBe(0);
        expect(secondParsed.willSkip).toBeGreaterThan(0);
      } finally {
        rmSync(applyHome, { recursive: true, force: true });
      }
    });

    it("labels planned but unavailable surfaces with a clear error", async () => {
      const result = await runHub([
        "onboard",
        "--surface",
        "cursor",
        "--homeDir",
        onboardHome,
        "--json"
      ]);
      expect(result.code).not.toBe(0);
      expect(result.stderr + result.stdout).toMatch(/planned but not installable yet/);
    });

    it("emits a human-readable plan summary without --json", async () => {
      const result = await runHub([
        "onboard",
        "--surface",
        "codex",
        "--homeDir",
        onboardHome
      ]);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("Serai onboard");
      expect(result.stdout).toContain("Next steps:");
      expect(result.stdout).toContain("dry run");
      // R13: Codex auto-discovers the skill under ~/.agents/skills — no [[skills.config]] block.
      expect(result.stdout).toMatch(/auto-discover|\.agents\/skills/);
      expect(result.stdout).not.toMatch(/\[\[skills\.config\]\]/);
    });

    it("connects all detected local surfaces and registers managed context sources in one command", async () => {
      const connectHome = mkdtempSync(join(tmpdir(), "serai-cli-connect-"));
      const storePath = join(connectHome, "hub-store.jsonl");
        mkdirSync(join(connectHome, ".git"), { recursive: true });
      try {
        mkdirSync(join(connectHome, ".codex", "memories"), { recursive: true });
        mkdirSync(join(connectHome, ".claude", "memories"), { recursive: true });
        mkdirSync(join(connectHome, ".hermes", "memories"), { recursive: true });
        const result = await runHub([
          "connect",
          "--homeDir",
          connectHome,
          "--projectRoot",
          connectHome,
          "--json"
        ], { SERAI_STORE_PATH: storePath });
        expect(result.code).toBe(0);
        const parsed = parseJson(result.stdout) as {
          mode: string;
          surfaces: string[];
          workspaceId: string;
          projectId: string;
          enrollment?: { workspaceId: string; agentId: string };
          applied: {
            surfaces: { surface: string; written: string[]; errors: unknown[] }[];
            configFiles: { surface: string; path: string; action: string }[];
            cliShims: { name: string; path: string; action: string }[];
            repoBinding: { path: string; action: string; config?: { workspace?: string; project: string } };
            contextSources: {
              candidate: { alias: string; status: string };
              source?: { workspaceId: string; projectId?: string };
              skipped?: boolean;
              receipt?: { toolName: string; workspaceId: string; projectId?: string; actorId: string };
            }[];
            verification: { surface: string; hookDecision: string; actorFound: boolean; contextSources: number }[];
          };
        };
        expect(parsed.mode).toBe("apply");
        expect(parsed.surfaces).toEqual(["codex", "claude-code", "hermes"]);
        expect(parsed.applied.surfaces.map((surface) => surface.surface)).toEqual(["codex", "claude-code", "hermes"]);
        expect(parsed.applied.surfaces.every((surface) => surface.errors.length === 0)).toBe(true);
        // Invariant: codex writes config.toml + hooks.json, claude-code writes
        // settings.json (hook) + the serai MCP registration; Hermes writes its
        // plugin directory, native config, and runtime contract. Assert per-surface counts rather than a pinned literal that
        // breaks the moment a legitimate config file is added.
        const configSurfaces = parsed.applied.configFiles.map((file) => file.surface);
        expect(configSurfaces.filter((surface) => surface === "codex")).toHaveLength(2);
        expect(configSurfaces.filter((surface) => surface === "claude-code")).toHaveLength(2);
        expect(configSurfaces.filter((surface) => surface === "hermes")).toHaveLength(3);
        expect(parsed.applied.cliShims.map((shim) => [shim.name, shim.action])).toEqual([
          ["hub", "write"],
          ["hub-hook", "write"]
        ]);
        expect(existsSync(join(connectHome, ".local", "bin", "hub"))).toBe(true);
        expect(existsSync(join(connectHome, ".local", "bin", "hub-hook"))).toBe(true);
        const codexConfigToml = readFileSync(join(connectHome, ".codex", "config.toml"), "utf8");
        // R13: no [[skills.config]] block — the skill auto-discovers under ~/.agents/skills.
        // Removing the conditional block must still leave valid TOML (no orphaned section).
        expect(codexConfigToml).not.toContain("[[skills.config]]");
        expect(codexConfigToml).not.toContain("path =");
        expect(existsSync(join(connectHome, ".agents", "skills", "serai-agent-bootstrap", "SKILL.md"))).toBe(true);
        expect(codexConfigToml).toMatch(/hooks\s*=\s*true/);
        expect(codexConfigToml).toMatch(/approval_policy\s*=\s*"on-request"/);
        // Codex must be able to reach the serai MCP server, not just fire hooks
        // (dogfood-recon R8). The block carries command/args; no secret on disk.
        expect(codexConfigToml).toContain("[mcp_servers.serai]");
        expect(codexConfigToml).toContain('"mcp","serve"');
        // The hook command's binary prefix depends on install shape (`hub` if on PATH, else an
        // absolute tsx/node invocation) — assert the invariant (hook subcommand + surface flag)
        // instead of a pinned literal that breaks the moment we run tests in a different shell.
        const codexHooksJson = readFileSync(join(connectHome, ".codex", "hooks.json"), "utf8");
        expect(codexHooksJson).toContain("hook-pretool --surface codex --harness");
        // R7: PermissionRequest hook routes Codex's native approval prompt through the hub.
        expect(codexHooksJson).toContain("hook-permission-request --surface codex --harness");
        // P1-H: result receipts are captured too, not just pre-tool decisions.
        expect(codexHooksJson).toContain("hook-posttool --surface codex --harness");
        // R2/B2: the installed CC SessionStart is a binding command hook (was an mcp_tool with
        // input:{} whose receipt landed under ws_demo, never the enrolled scope — R2/R2.5).
        const claudeSettingsStr = readFileSync(join(connectHome, ".claude", "settings.json"), "utf8");
        expect(claudeSettingsStr).toContain("session-start --surface claude-code --harness");
        expect(claudeSettingsStr).toContain("hook-posttool --surface claude-code --harness");
        for (const governedNativeTool of ["Bash", "WebFetch", "WebSearch"]) {
          expect(claudeSettingsStr).toContain(governedNativeTool);
        }
        expect(claudeSettingsStr).not.toContain("hub_get_agent_first_contract");
        const claudeJson = JSON.parse(readFileSync(join(connectHome, ".claude.json"), "utf8")) as {
          mcpServers?: Record<string, { command?: string; args?: string[] }>;
        };
        expect(claudeJson.mcpServers?.serai?.command).toBeTruthy();
        expect(claudeJson.mcpServers?.serai?.args?.slice(-2)).toEqual(["mcp", "serve"]);
        const hermesContractStr = readFileSync(join(connectHome, ".hermes", "serai.json"), "utf8");
        expect(hermesContractStr).toContain("agent-heartbeat --surface hermes");
        expect(existsSync(join(connectHome, ".hermes", "plugins", "serai-hermes", "plugin.yaml"))).toBe(true);
        expect(existsSync(join(connectHome, ".hermes", "plugins", "serai-hermes", "tests"))).toBe(false);
        const hermesNativeConfig = readFileSync(join(connectHome, ".hermes", "config.yaml"), "utf8");
        expect(hermesNativeConfig).toContain("serai-hermes");
        expect(hermesNativeConfig).toContain("SERAI_MCP_SURFACE: \"hermes\"");
        const hermesContract = JSON.parse(hermesContractStr) as {
          surface?: string;
          enforcement?: string;
          authoritativeBoundary?: string;
          identityHint?: { actorId?: string };
          hooks?: Record<string, string>;
          heartbeat?: { enabled?: boolean; intervalSeconds?: number };
        };
        // Hermes rides --harness like the other surfaces (was --json: the path that bricked it).
        expect(hermesContract.hooks?.preToolUse).toContain("hook-pretool --surface hermes --harness");
        expect(hermesContract.hooks?.sessionStart).toContain("session-start --surface hermes --harness");
        expect(hermesContract.hooks?.sessionStart).toContain("--syncSkills");
        expect(hermesContract.hooks?.preToolUse).not.toContain("--json");
        // Hermes persists only a durable actor hint. Runtime cwd + the nearest
        // git-root .serai/config.json remain the sole project authority.
        expect(hermesContract.authoritativeBoundary).toBe("runtime-cwd-repo-config");
        expect(hermesContract.identityHint?.actorId).toBe(parsed.enrollment?.agentId);
        expect(hermesContract.enforcement).toBe("binding");
        expect(hermesContract.heartbeat?.intervalSeconds).toBe(60);
        expect(parsed.applied.contextSources.some((source) => source.candidate.alias === "codex-memories" && source.receipt?.toolName === "hub_connect_context_source")).toBe(true);
        expect(parsed.applied.contextSources.some((source) => source.candidate.alias === "claude-memories" && source.receipt?.toolName === "hub_connect_context_source")).toBe(true);
        expect(parsed.applied.contextSources.some((source) => source.candidate.alias === "hermes-memories" && source.receipt?.toolName === "hub_connect_context_source")).toBe(true);
        const registered = parsed.applied.contextSources.filter((source) => source.source);
        expect(registered.every((source) => source.source?.workspaceId === parsed.workspaceId)).toBe(true);
        expect(registered.every((source) => source.source?.projectId === parsed.projectId)).toBe(true);
        expect(registered.every((source) => source.receipt?.workspaceId === parsed.workspaceId)).toBe(true);
        expect(registered.every((source) => source.receipt?.actorId === parsed.enrollment?.agentId)).toBe(true);
        expect(parsed.applied.verification.map((item) => item.surface)).toEqual(["codex", "claude-code", "hermes"]);
        expect(parsed.applied.verification.every((item) => item.hookDecision !== "blocked" && item.contextSources > 0)).toBe(true);
        // connect selects a project for this git root and reports the exact
        // workspace/project written to .serai/config.json.
        expect(parsed.applied.repoBinding.action).toBe("write");
        const repoConfigPath = join(connectHome, ".serai", "config.json");
        expect(existsSync(repoConfigPath)).toBe(true);
        const repoConfig = JSON.parse(readFileSync(repoConfigPath, "utf8")) as { workspace?: string; project: string; schemaVersion: number };
        expect(repoConfig.project).toBe(parsed.projectId);
        expect(repoConfig.workspace).toBe(parsed.workspaceId);
        expect(repoConfig.schemaVersion).toBe(1);
      } finally {
        rmSync(connectHome, { recursive: true, force: true });
      }
    });

    it("prints the one-command connect summary for humans", async () => {
      const connectHome = mkdtempSync(join(tmpdir(), "serai-cli-connect-human-"));
      try {
        mkdirSync(join(connectHome, ".codex"), { recursive: true });
        const result = await runHub([
          "connect",
          "--homeDir",
          connectHome,
          "--dryRun"
        ]);
        expect(result.code).toBe(0);
        expect(result.stdout).toContain("Serai connect");
        expect(result.stdout).toContain("surfaces: codex");
        expect(result.stdout).toContain("Managed context:");
        expect(result.stdout).not.toContain("Managed config:");
        expect(result.stdout).toContain("dry run");
      } finally {
        rmSync(connectHome, { recursive: true, force: true });
      }
    });
});
});
