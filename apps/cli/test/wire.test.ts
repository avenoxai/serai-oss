import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ALL_SKILLS, ROUTER_SKILL, createDemoDataset, createReceipt, InMemoryHubStore } from "@serai/core";

import { onboardSurfaces, skillInstallDir, type OnboardSurface } from "../src/onboard.js";
import { CLAUDE_CODE_POSTTOOL_MATCHER, CLAUDE_CODE_PRETOOL_MATCHER, ensureHermesConfig, mergeHookCommand, readHermesRuntimeAttestationKey } from "../src/connect-config.js";
import { createHermesNativeAttestation, HERMES_NATIVE_PLUGIN_PROVENANCE } from "../src/doctor-probe.js";
import { resolveHubHookInvocation, resolveHubInvocation } from "../src/hub-invocation.js";
import {
  applyHermesRuntimeObservation,
  ensureClaudeMcpServer,
  ensureFlowlyMcpServer,
  inspectWiring,
  removeFlowlyMcpServer,
  restartHint,
  SERAI_MCP_SERVER_NAME,
  seraiMcpServerEntry
} from "../src/wire.js";
import { divergeHermesHostFromReviewedCommit, installCompatibleHermesHost, makeHermesHostPinUnknown, requireReviewedHermesHistory } from "./helpers/hermes-host-fixture.js";

const EXPECTED_INSTALLED_SKILLS = ALL_SKILLS.filter((skillName) => skillName !== ROUTER_SKILL);

function makeTempHome(): string {
  return mkdtempSync(join(tmpdir(), "serai-wire-home-"));
}

function writeAgentTokenFixture(homeDir: string): string {
  const dir = join(homeDir, ".serai");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  // A legacy (pre-surface-aware) machine token: written to `agent.json` with no
  // `surface` field, so every surface's doctor check resolves it via the legacy
  // fallback in readAgentConfig. A surface-LABELED legacy token only wires its
  // own surface (see the no-bleed cases in agent-config.test.ts).
  const filePath = join(dir, "agent.json");
  writeFileSync(filePath, JSON.stringify({
    token: "sat_FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
    agentId: "agent_fake",
    enrollmentId: "enroll_fake",
    hubUrl: "https://app.serai.run",
    createdAt: new Date().toISOString(),
    machineLabel: "test"
  }), { mode: 0o600 });
  // Belt-and-suspenders: chmod separately in case the FS ignored writeFileSync's mode.
  chmodSync(filePath, 0o600);
  return filePath;
}

function installSubSkills(homeDir: string, surface: Exclude<OnboardSurface, "mcp">): void {
  const dir = skillInstallDir(homeDir, surface);
  if (!dir) throw new Error(`no skill dir for ${surface}`);
  const parent = dirname(dir);
  for (const slug of EXPECTED_INSTALLED_SKILLS) {
    writeFile(join(parent, slug, "SKILL.md"), `---\nname: ${slug}\n---\n`);
  }
}

function injectMemoryBlock(filePath: string): void {
  const name = basename(filePath);
  if (name === "CLAUDE.md" || name === "AGENTS.md" || name === "agent.md") {
    const repoRoot = dirname(filePath);
    mkdirSync(join(repoRoot, ".git"), { recursive: true });
    writeFile(
      join(repoRoot, ".serai", "config.json"),
      `${JSON.stringify({ workspace: "ws_demo", project: "proj_serai", schemaVersion: 1 })}\n`
    );
  }
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, "<!-- serai:start -->\nstub\n<!-- serai:end -->\n", "utf8");
}

function writeFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

function writeExecutable(path: string, content: string): void {
  writeFile(path, content);
  chmodSync(path, 0o755);
}

/** Install the bootstrap skill marker for a surface so the skill-installed check passes. */
function installSkill(homeDir: string, surface: Exclude<OnboardSurface, "mcp">): void {
  const dir = skillInstallDir(homeDir, surface);
  if (!dir) throw new Error(`no skill dir for ${surface}`);
  writeFile(join(dir, "SKILL.md"), "---\nname: serai-agent-bootstrap\n---\n");
}

function codexMcpServerToml(): string {
  const entry = seraiMcpServerEntry(undefined, "codex");
  return `command = ${JSON.stringify(entry.command)}\nargs = ${JSON.stringify(entry.args)}\n\n[mcp_servers.serai.env]\nSERAI_MCP_SURFACE = "codex"\n`;
}

/**
 * The `[hooks.state]` trust records Codex writes once the operator has run `/hooks`. A wired codex
 * home is not actually wired without them — Codex refuses to run a hook it has no trust record for,
 * so omitting these models a host where every hook is installed and inert.
 */
function codexHookTrustToml(homeDir: string): string {
  const hooksPath = join(homeDir, ".codex", "hooks.json");
  const tokens = [
    "session_start",
    "user_prompt_submit",
    "pre_tool_use",
    "permission_request",
    "post_tool_use",
    "stop",
    "session_end",
    "pre_compact",
    "post_compact",
    "subagent_start",
    "subagent_stop"
  ];
  return tokens
    .map((token) => `\n[hooks.state."${hooksPath}:${token}:0:0"]\ntrusted_hash = "sha256:${token}"\n`)
    .join("");
}

/** Hand-write the exact config shape `hub connect` produces for codex. */
function wireCodex(homeDir: string): void {
  installSkill(homeDir, "codex");
  installSubSkills(homeDir, "codex");
  writeFile(
    join(homeDir, ".codex", "config.toml"),
    `approval_policy = "on-request"\n\n[features]\nhooks = true\n\n[mcp_servers.serai]\n${codexMcpServerToml()}${codexHookTrustToml(homeDir)}`
  );
  writeFile(
    join(homeDir, ".codex", "hooks.json"),
    `${JSON.stringify({
      hooks: {
        SessionStart: [{ matcher: "startup|resume|clear|compact", hooks: [{ type: "command", command: "hub session-start --surface codex --harness" }] }],
        UserPromptSubmit: [{ hooks: [{ type: "command", command: "hub hook-prompt --surface codex --harness" }] }],
        PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "hub hook-pretool --surface codex --harness" }] }],
        PermissionRequest: [{ matcher: ".*", hooks: [{ type: "command", command: "hub hook-permission-request --surface codex --harness" }] }],
        PostToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "hub hook-posttool --surface codex --harness" }] }],
        Stop: [{ hooks: [{ type: "command", command: "hub hook-stop --surface codex --harness" }] }],
        SessionEnd: [{ hooks: [{ type: "command", command: "hub hook-session-end --surface codex --harness" }] }],
        PreCompact: [{ hooks: [{ type: "command", command: "hub hook-precompact --surface codex --harness" }] }],
        PostCompact: [{ hooks: [{ type: "command", command: "hub hook-postcompact --surface codex --harness" }] }],
        SubagentStart: [{ hooks: [{ type: "command", command: "hub hook-subagent-start --surface codex --harness" }] }],
        SubagentStop: [{ hooks: [{ type: "command", command: "hub hook-subagent-stop --surface codex --harness" }] }]
      }
    }, null, 2)}\n`
  );
}

/** Hand-write the exact config shape `hub connect` produces for claude-code. */
function wireClaudeCode(homeDir: string): void {
  installSkill(homeDir, "claude-code");
  installSubSkills(homeDir, "claude-code");
  writeFile(
    join(homeDir, ".claude", "settings.json"),
    `${JSON.stringify({
      hooks: {
        SessionStart: [
          { matcher: "startup|resume|clear|compact", hooks: [{ type: "command", command: "hub session-start --surface claude-code --harness" }] }
        ],
        UserPromptSubmit: [{ hooks: [{ type: "command", command: "hub hook-prompt --surface claude-code --harness" }] }],
        PreToolUse: [{ matcher: CLAUDE_CODE_PRETOOL_MATCHER, hooks: [{ type: "command", command: "hub hook-pretool --surface claude-code --harness" }] }],
        PostToolUse: [{ matcher: CLAUDE_CODE_POSTTOOL_MATCHER, hooks: [{ type: "command", command: "hub hook-posttool --surface claude-code --harness" }] }],
        Stop: [{ hooks: [{ type: "command", command: "hub hook-stop --surface claude-code --harness" }] }],
        PreCompact: [{ hooks: [{ type: "command", command: "hub hook-precompact --surface claude-code --harness" }] }],
        PostCompact: [{ hooks: [{ type: "command", command: "hub hook-postcompact --surface claude-code --harness" }] }]
      }
    }, null, 2)}\n`
  );
  ensureClaudeMcpServer(homeDir);
}

function wireHermes(homeDir: string): void {
  installCompatibleHermesHost(homeDir);
  installSkill(homeDir, "hermes");
  installSubSkills(homeDir, "hermes");
  // Use the real writer so the doctor's content checks and the installer can never drift.
  ensureHermesConfig(homeDir, { actorId: "agent_hermes" });
}

function wireFlowly(homeDir: string): void {
  installSkill(homeDir, "flowly");
  installSubSkills(homeDir, "flowly");
  ensureFlowlyMcpServer(homeDir);
}

function hermesReceiptStore(homeDir: string, nonce?: string): InMemoryHubStore {
  const store = new InMemoryHubStore(createDemoDataset());
  const sessionId = "hermes-wire-session";
  const cwd = "/repo";
  const attestationKey = readHermesRuntimeAttestationKey(homeDir);
  if (!attestationKey) throw new Error("missing Hermes runtime attestation fixture key");
  store.appendReceipt(createReceipt({
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_hermes",
    sessionId,
    toolName: "hub_hook_SessionStart",
    riskLevel: "read",
    status: "executed",
    input: { eventName: "SessionStart", surface: "hermes" },
    metadata: {
      ...(nonce ? { probeNonce: nonce } : {}),
      harness: {
        source: "serai-hermes-plugin",
        trigger: HERMES_NATIVE_PLUGIN_PROVENANCE,
        hookEventName: "SessionStart",
        cwd,
        nativeAttestation: createHermesNativeAttestation({
          eventName: "SessionStart",
          sessionId,
          cwd,
          probeNonce: nonce
        }, attestationKey)
      }
    }
  }));
  return store;
}

describe("wire module", () => {
  let homeDir: string;
  let previousPath: string | undefined;
  let previousHubInvocation: string | undefined;

  beforeEach(() => {
    homeDir = makeTempHome();
    previousPath = process.env.PATH;
    previousHubInvocation = process.env.SERAI_HUB_INVOCATION;
    process.env.SERAI_HUB_INVOCATION = "hub";
    writeExecutable(join(homeDir, "bin", "hub"), "#!/bin/sh\nexit 0\n");
    process.env.PATH = `${join(homeDir, "bin")}${delimiter}${previousPath ?? ""}`;
  });

  afterEach(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousHubInvocation === undefined) delete process.env.SERAI_HUB_INVOCATION;
    else process.env.SERAI_HUB_INVOCATION = previousHubInvocation;
    rmSync(homeDir, { recursive: true, force: true });
  });

  describe("seraiMcpServerEntry", () => {
    it("registers the CLI-hosted MCP server command", () => {
      expect(
        seraiMcpServerEntry({
          argv: ["node", "/repo/apps/cli/src/index.ts"],
          execPath: "/usr/bin/node",
          env: {},
          whichHub: () => "/usr/local/bin/hub"
        })
      ).toEqual({ command: "hub", args: ["mcp", "serve"] });
    });
  });

  describe("mergeHookCommand", () => {
    it("replaces stale same-surface hook commands instead of treating the needle as already wired", () => {
      const next = {
        matcher: "startup|resume|clear|compact",
        hooks: [{ type: "command", command: "hub session-start --surface codex --harness" }]
      };

      expect(
        mergeHookCommand(
          [{ matcher: "startup|resume", hooks: [{ type: "command", command: "hub hook-start --surface codex --json" }] }],
          next,
          ["hook-start --surface codex", "session-start --surface codex"]
        )
      ).toEqual([next]);
    });

    it("collapses a stale duplicate that sits BESIDE the canonical entry (no early-return on mere presence)", () => {
      // Regression: the old `some(item === nextJson)` short-circuit returned the list
      // untouched the moment a canonical entry existed, so a stale `--json` duplicate
      // beside it survived even `hub update`. The merge must dedup it away.
      const next = {
        matcher: "startup|resume|clear|compact",
        hooks: [{ type: "command", command: "hub session-start --surface codex --harness" }]
      };
      const result = mergeHookCommand(
        [next, { matcher: "startup|resume", hooks: [{ type: "command", command: "hub hook-start --surface codex --json" }] }],
        next,
        ["hook-start --surface codex", "session-start --surface codex"]
      );
      expect(result).toEqual([next]); // exactly one canonical entry, the dup is gone
    });

    it("is a no-op (same reference) when the only entry is already canonical", () => {
      const next = { hooks: [{ type: "command", command: "hub hook-stop --surface claude-code --harness" }] };
      const list = [next];
      // Byte-stability matters: writeIfChanged must see no change, so the list is returned as-is.
      expect(mergeHookCommand(list, next, "hook-stop --surface claude-code")).toBe(list);
    });

    it("keeps an unrelated same-event hook while collapsing the serai duplicates", () => {
      const next = { hooks: [{ type: "command", command: "hub hook-stop --surface claude-code --harness" }] };
      const other = { hooks: [{ type: "command", command: "my-own-stop-hook.sh" }] };
      const result = mergeHookCommand(
        [other, next, { hooks: [{ type: "command", command: "hub hook-stop --surface claude-code --json" }] }],
        next,
        "hook-stop --surface claude-code"
      );
      expect(result).toEqual([other, next]); // user's hook preserved, serai dup collapsed to one
    });
  });

  describe("restartHint", () => {
    it.each(onboardSurfaces)("returns a non-empty restart instruction for %s", (surface) => {
      expect(restartHint(surface).length).toBeGreaterThan(0);
    });

    it("tells Claude Code users to quit fully so the MCP server loads", () => {
      expect(restartHint("claude-code")).toMatch(/Claude Code/);
      expect(restartHint("claude-code")).toMatch(/MCP server/);
    });
  });

  describe("ensureClaudeMcpServer", () => {
    it("registers the serai server in a fresh ~/.claude.json", () => {
      const result = ensureClaudeMcpServer(homeDir);
      expect(result.action).toBe("write");
      expect(result.surface).toBe("claude-code");
      const claudeJson = JSON.parse(readFileSync(join(homeDir, ".claude.json"), "utf8")) as {
        mcpServers?: Record<string, { command?: string; args?: string[] }>;
      };
      expect(claudeJson.mcpServers?.[SERAI_MCP_SERVER_NAME]).toEqual(seraiMcpServerEntry(undefined, "claude-code"));
    });

    it("is idempotent — a second call leaves the file untouched", () => {
      ensureClaudeMcpServer(homeDir);
      const before = readFileSync(join(homeDir, ".claude.json"), "utf8");
      const second = ensureClaudeMcpServer(homeDir);
      expect(second.action).toBe("skip-unchanged");
      expect(readFileSync(join(homeDir, ".claude.json"), "utf8")).toBe(before);
    });

    it("preserves other MCP servers and unrelated top-level keys", () => {
      const path = join(homeDir, ".claude.json");
      writeFile(
        path,
        `${JSON.stringify({ numStartups: 7, mcpServers: { other: { command: "node", args: ["other.js"] } } }, null, 2)}\n`
      );
      ensureClaudeMcpServer(homeDir);
      const claudeJson = JSON.parse(readFileSync(path, "utf8")) as {
        numStartups?: number;
        mcpServers?: Record<string, { command?: string }>;
      };
      expect(claudeJson.numStartups).toBe(7);
      expect(claudeJson.mcpServers?.other?.command).toBe("node");
      expect(claudeJson.mcpServers?.serai).toEqual(seraiMcpServerEntry(undefined, "claude-code"));
    });

    it("does not clobber a user's customized serai entry", () => {
      const path = join(homeDir, ".claude.json");
      writeFile(path, `${JSON.stringify({ mcpServers: { serai: { command: "custom-serai" } } }, null, 2)}\n`);
      const result = ensureClaudeMcpServer(homeDir);
      expect(result.action).toBe("skip-unchanged");
      const claudeJson = JSON.parse(readFileSync(path, "utf8")) as { mcpServers?: Record<string, { command?: string }> };
      expect(claudeJson.mcpServers?.serai?.command).toBe("custom-serai");
    });

    it("force-refreshes a stale serai entry when explicit update owns the repair", () => {
      const path = join(homeDir, ".claude.json");
      writeFile(path, `${JSON.stringify({ mcpServers: { serai: { command: "custom-serai", args: ["old"] } } }, null, 2)}\n`);
      const result = ensureClaudeMcpServer(homeDir, { force: true });
      expect(result.action).toBe("write");
      const claudeJson = JSON.parse(readFileSync(path, "utf8")) as { mcpServers?: Record<string, { command?: string; args?: string[] }> };
      expect(claudeJson.mcpServers?.serai).toEqual(seraiMcpServerEntry(undefined, "claude-code"));
    });

    it("self-heals a missing SERAI_MCP_SURFACE env on a canonical entry without --force", () => {
      const path = join(homeDir, ".claude.json");
      // An entry written by an older connect: canonical command/args, but NO env stamp.
      // Without SERAI_MCP_SURFACE, a machine with multiple ~/.serai/agent.<surface>.json
      // tokens cannot bootstrap the MCP server. A plain (non-force) connect must stamp it.
      const envless = seraiMcpServerEntry(undefined); // no surface => no env
      writeFile(path, `${JSON.stringify({ mcpServers: { serai: envless } }, null, 2)}\n`);
      const result = ensureClaudeMcpServer(homeDir);
      expect(result.action).toBe("write");
      expect(result.reason).toMatch(/SERAI_MCP_SURFACE/);
      const claudeJson = JSON.parse(readFileSync(path, "utf8")) as {
        mcpServers?: Record<string, { command?: string; args?: string[]; env?: Record<string, string> }>;
      };
      expect(claudeJson.mcpServers?.serai?.env?.SERAI_MCP_SURFACE).toBe("claude-code");
      expect(claudeJson.mcpServers?.serai).toEqual(seraiMcpServerEntry(undefined, "claude-code"));
    });

    it("preserves extra env keys when stamping the surface disambiguator without --force", () => {
      const path = join(homeDir, ".claude.json");
      const base = { ...seraiMcpServerEntry(undefined), env: { SERAI_MODE: "local-test" } };
      writeFile(path, `${JSON.stringify({ mcpServers: { serai: base } }, null, 2)}\n`);
      const result = ensureClaudeMcpServer(homeDir);
      expect(result.action).toBe("write");
      const claudeJson = JSON.parse(readFileSync(path, "utf8")) as {
        mcpServers?: Record<string, { env?: Record<string, string> }>;
      };
      expect(claudeJson.mcpServers?.serai?.env).toMatchObject({ SERAI_MODE: "local-test", SERAI_MCP_SURFACE: "claude-code" });
    });

    // Issue #425: the stamp self-heal rewrote an entry that already had the stamp, on every
    // connect, because the entry can never become canonical while it keeps a key of its own.
    describe("an entry with canonical command/args, the stamp, and a key of its own", () => {
      const OLD = new Date("2026-01-02T03:04:05.000Z");

      function plant(entry: Record<string, unknown>, indent = 2): string {
        const path = join(homeDir, ".claude.json");
        writeFile(path, `${JSON.stringify({ numStartups: 3, mcpServers: { serai: entry } }, null, indent)}\n`);
        utimesSync(path, OLD, OLD);
        return path;
      }

      it.each([
        ["a host-written type", { type: "stdio" }],
        ["several keys", { type: "stdio", cwd: "/somewhere", disabled: false }],
        ["an extra env key next to the stamp", { env: { SERAI_MCP_SURFACE: "claude-code", SERAI_MODE: "local-test" }, type: "stdio" }]
      ])("is left byte-for-byte alone on every connect: %s", (_name, extra) => {
        const path = plant({ ...seraiMcpServerEntry(undefined, "claude-code"), ...extra }, 4);
        const before = readFileSync(path, "utf8");

        for (let run = 0; run < 3; run += 1) {
          const result = ensureClaudeMcpServer(homeDir);
          expect(result.action).toBe("skip-unchanged");
          // It is not vouched for as current, and no repair is claimed.
          expect(result.reason).not.toMatch(/already current|stamped SERAI_MCP_SURFACE/);
          expect(result.reason).toMatch(/keys the canonical entry does not have/);
        }

        expect(readFileSync(path, "utf8")).toBe(before);
        expect(statSync(path).mtimeMs).toBe(OLD.getTime());
      });

      it("stamps a stale surface once, then stops writing", () => {
        const path = plant({ ...seraiMcpServerEntry(undefined, "claude-code"), env: { SERAI_MCP_SURFACE: "codex" }, type: "stdio" });

        const first = ensureClaudeMcpServer(homeDir);
        expect(first.action).toBe("write");
        expect(first.reason).toMatch(/stamped SERAI_MCP_SURFACE/);
        const stamped = readFileSync(path, "utf8");
        expect((JSON.parse(stamped) as { mcpServers: { serai: Record<string, unknown> } }).mcpServers.serai).toEqual({
          ...seraiMcpServerEntry(undefined, "claude-code"),
          type: "stdio"
        });
        utimesSync(path, OLD, OLD);

        expect(ensureClaudeMcpServer(homeDir).action).toBe("skip-unchanged");
        expect(readFileSync(path, "utf8")).toBe(stamped);
        expect(statSync(path).mtimeMs).toBe(OLD.getTime());
      });

      it("is replaced by exactly the canonical entry when an explicit repair forces it", () => {
        const path = plant({ ...seraiMcpServerEntry(undefined, "claude-code"), type: "stdio", headers: { "X-Other": "kept-nowhere" } });

        expect(ensureClaudeMcpServer(homeDir, { force: true }).action).toBe("write");

        const root = JSON.parse(readFileSync(path, "utf8")) as { numStartups: number; mcpServers: { serai: Record<string, unknown> } };
        expect(root.mcpServers.serai).toEqual(seraiMcpServerEntry(undefined, "claude-code"));
        expect(root.numStartups).toBe(3);
        expect(ensureClaudeMcpServer(homeDir)).toMatchObject({ action: "skip-unchanged", reason: "serai MCP server already current" });
      });

      function currentCheck(): { ok: boolean; detail: string } {
        const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
        try {
          const surface = inspectWiring(homeDir, ["claude-code"], { cwd: repoRoot, repoRoot }).surfaces[0];
          const check = surface?.checks.find((item) => item.name === "mcp-server-current");
          return { ok: check?.ok === true, detail: check?.detail ?? "" };
        } finally {
          rmSync(repoRoot, { recursive: true, force: true });
        }
      }

      it("still fails the inspector, which now names the keys and never a value", () => {
        const fakeSecret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
        plant({
          ...seraiMcpServerEntry(undefined, "claude-code"),
          env: { SERAI_MCP_SURFACE: "claude-code", OTHER_API_KEY: fakeSecret },
          type: "stdio",
          headers: { Authorization: `Bearer ${fakeSecret}` }
        });

        const check = currentCheck();

        expect(check.ok).toBe(false);
        expect(check.detail).toContain('is not canonical (extra keys "headers", "type")');
        expect(check.detail).toContain("and no other keys.");
        expect(check.detail).not.toContain(fakeSecret);
        expect(check.detail).not.toContain("OTHER_API_KEY");
        expect(check.detail).not.toContain("Bearer");
        expect(check.detail).not.toContain("stdio");
      });

      it("describes a customized entry by field, without printing its command line", () => {
        const fakeSecret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
        plant({ command: "/opt/other/serai", args: ["serve", "--token", fakeSecret], url: `https://example.invalid/?key=${fakeSecret}` });

        const check = currentCheck();

        expect(check.ok).toBe(false);
        expect(check.detail).toContain('is not canonical (command differs; args differ; env lacks the canonical SERAI_MCP_SURFACE; extra keys "url")');
        expect(check.detail).not.toContain(fakeSecret);
        expect(check.detail).not.toContain("/opt/other/serai");
      });

      it("bounds and escapes hostile key names", () => {
        const extras: Record<string, unknown> = {};
        for (let index = 0; index < 12; index += 1) extras[`k${String(index).padStart(2, "0")}`] = index;
        extras[`z\u001b[31m${"x".repeat(80)}`] = true;
        plant({ ...seraiMcpServerEntry(undefined, "claude-code"), ...extras });

        const { detail } = currentCheck();

        expect(detail).toContain('extra keys "k00", "k01", "k02", "k03", "k04", "k05", "k06", "k07" and 5 more');
        expect(detail).not.toContain("\u001b[31m");
        expect(detail).not.toContain("x".repeat(41));
      });

      it.each([
        ["a missing entry", undefined, "no entry is registered"],
        ["an entry that is not an object", "node serai", "the entry is not a JSON object"]
      ])("says so for %s instead of throwing", (_name, entry, expected) => {
        writeFile(join(homeDir, ".claude.json"), `${JSON.stringify({ mcpServers: entry === undefined ? {} : { serai: entry } })}\n`);
        const check = currentCheck();
        expect(check.ok).toBe(false);
        expect(check.detail).toContain(`is not canonical (${expected})`);
      });

      it("keeps the plain canonical wording for the canonical entry", () => {
        ensureClaudeMcpServer(homeDir);
        const check = currentCheck();
        expect(check.ok).toBe(true);
        expect(check.detail).toMatch(/mcpServers\.serai matches canonical /);
        expect(check.detail).not.toContain("is not canonical");
      });
    });

    it("refuses to overwrite a ~/.claude.json it cannot parse", () => {
      writeFile(join(homeDir, ".claude.json"), "{ not valid json ");
      expect(() => ensureClaudeMcpServer(homeDir)).toThrowError(/cannot parse/);
    });
  });

  describe("ensureFlowlyMcpServer", () => {
    it("preserves Flowly settings and other MCP servers while registering Serai", () => {
      const path = join(homeDir, ".flowly", "config.json");
      writeFile(path, `${JSON.stringify({
        backgroundMode: true,
        mcpServers: { other: { command: "other-mcp", args: [] } }
      }, null, 2)}\n`);

      expect(ensureFlowlyMcpServer(homeDir).action).toBe("write");
      const parsed = JSON.parse(readFileSync(path, "utf8")) as {
        backgroundMode?: boolean;
        mcpServers?: Record<string, unknown>;
      };
      expect(parsed.backgroundMode).toBe(true);
      expect(parsed.mcpServers?.other).toEqual({ command: "other-mcp", args: [] });
      expect(parsed.mcpServers?.serai).toEqual(seraiMcpServerEntry(undefined, "flowly"));
      expect(ensureFlowlyMcpServer(homeDir).action).toBe("skip-unchanged");
    });

    it("preserves a custom Serai launcher while adding the Flowly surface stamp", () => {
      const path = join(homeDir, ".flowly", "config.json");
      writeFile(path, `${JSON.stringify({
        mcpServers: {
          serai: {
            command: "/opt/serai/bin/hub-wrapper",
            args: ["mcp", "serve", "--custom"],
            env: { KEEP_ME: "yes" },
            timeout: 240
          }
        }
      }, null, 2)}\n`);

      expect(ensureFlowlyMcpServer(homeDir).action).toBe("write");
      const entry = (JSON.parse(readFileSync(path, "utf8")) as {
        mcpServers: Record<string, Record<string, unknown>>;
      }).mcpServers.serai;
      expect(entry).toMatchObject({
        command: "/opt/serai/bin/hub-wrapper",
        args: ["mcp", "serve", "--custom"],
        env: { KEEP_ME: "yes", SERAI_MCP_SURFACE: "flowly" },
        timeout: 240
      });
      expect(ensureFlowlyMcpServer(homeDir).action).toBe("skip-unchanged");
    });

    it("writes the active Flowly profile instead of the default profile", () => {
      const profileHome = join(homeDir, ".flowly", "profiles", "coder");
      mkdirSync(profileHome, { recursive: true });
      writeFile(join(homeDir, ".flowly", "active_profile"), "coder\n");

      const result = ensureFlowlyMcpServer(homeDir);
      expect(result.path).toBe(join(profileHome, "config.json"));
      expect(existsSync(result.path)).toBe(true);
      expect(existsSync(join(homeDir, ".flowly", "config.json"))).toBe(false);
    });

    it("removes only Serai's Flowly MCP entry on purge", () => {
      const path = join(homeDir, ".flowly", "config.json");
      writeFile(path, `${JSON.stringify({
        providers: { openai: { model: "test" } },
        mcpServers: {
          other: { command: "other-mcp", args: [] },
          serai: seraiMcpServerEntry(undefined, "flowly")
        }
      }, null, 2)}\n`);
      expect(removeFlowlyMcpServer(homeDir).action).toBe("write");
      const parsed = JSON.parse(readFileSync(path, "utf8")) as {
        providers?: unknown;
        mcpServers?: Record<string, unknown>;
      };
      expect(parsed.providers).toEqual({ openai: { model: "test" } });
      expect(parsed.mcpServers?.other).toEqual({ command: "other-mcp", args: [] });
      expect(parsed.mcpServers?.serai).toBeUndefined();
    });

    it("refuses to overwrite an unparseable Flowly config", () => {
      writeFile(join(homeDir, ".flowly", "config.json"), "{ not valid json ");
      expect(() => ensureFlowlyMcpServer(homeDir)).toThrowError(/cannot parse/);
    });
  });

  describe("inspectWiring — unwired home", () => {
    it("reports every filesystem surface as not wired with a fix and restart hint", () => {
      const report = inspectWiring(homeDir, ["codex", "claude-code", "hermes"]);
      expect(report.allWired).toBe(false);
      expect(report.restartRequired).toBe(true);
      for (const surface of report.surfaces) {
        expect(surface.wired).toBe(false);
        expect(surface.missing.length).toBeGreaterThan(0);
        if (surface.surface === "hermes") {
          expect(surface.fix).toMatch(/cannot auto-clear.*install Hermes Agent/i);
          expect(surface.fix).not.toContain("hub update");
        } else {
          expect(surface.fix).toBe(`hub connect --surfaces ${surface.surface}`);
        }
        expect(surface.restartHint).toBe(restartHint(surface.surface));
      }
    });

    it("renders non-descendant Hermes state with an operator action instead of a throwing update suggestion", (context) => {
      requireReviewedHermesHistory(context);
      wireHermes(homeDir);
      const hostRoot = join(homeDir, ".hermes", "hermes-agent");
      divergeHermesHostFromReviewedCommit(hostRoot, 2);

      expect(() => inspectWiring(homeDir, ["hermes"])).not.toThrow();
      const hermes = inspectWiring(homeDir, ["hermes"]).surfaces[0]!;
      expect(hermes.hostCapabilities).toMatchObject({
        state: "known-but-not-ancestor",
        trusted: false,
        compatible: false
      });
      expect(hermes.fix).toMatch(/cannot auto-clear.*operator action/i);
      expect(hermes.fix).toMatch(/check out reviewed commit|re-review/i);
      expect(hermes.fix).not.toContain("hub update");
    });

    it("renders a shallow pin-unknown Hermes state with a fetch/deepen operator action", (context) => {
      requireReviewedHermesHistory(context);
      wireHermes(homeDir);
      const hostRoot = join(homeDir, ".hermes", "hermes-agent");
      makeHermesHostPinUnknown(hostRoot);

      const hermes = inspectWiring(homeDir, ["hermes"]).surfaces[0]!;

      expect(hermes.hostCapabilities).toMatchObject({
        state: "pin-unknown",
        trusted: false,
        compatible: false
      });
      expect(hermes.fix).toMatch(/cannot auto-clear.*fetch or deepen/i);
      expect(hermes.fix).not.toContain("hub update");
    });

    it("treats the mcp surface as wired once the global agent token is present", () => {
      // mcp has no surface-specific disk artifacts, but the global
      // `agent-token-present` check applies to every surface.
      writeAgentTokenFixture(homeDir);
      const report = inspectWiring(homeDir, ["mcp"]);
      expect(report.allWired).toBe(true);
      const mcp = report.surfaces[0];
      expect(mcp?.wired).toBe(true);
      expect(mcp?.missing).toEqual([]);
      // The only required check on mcp is the global agent token; the
      // informational checks (project-binding) are observed but never gate
      // `wired`, so this surface should report exactly one required check.
      const checkNames = (mcp?.checks ?? []).map((check) => check.name);
      expect(checkNames).toContain("agent-token-present");
      expect(checkNames).not.toContain("skill-installed");
      expect(checkNames).not.toContain("memory-block-injected");
      expect(mcp?.restartRequired).toBe(false);
    });

    it("fails the agent token check when the token directory is not private", () => {
      writeAgentTokenFixture(homeDir);
      chmodSync(join(homeDir, ".serai"), 0o755);
      const surface = inspectWiring(homeDir, ["mcp"]).surfaces[0];
      expect(surface?.wired).toBe(false);
      expect(surface?.missing).toContain("agent-token-present");
      expect(surface?.checks.find((check) => check.name === "agent-token-present")?.detail).toMatch(/expected 0700/);
    });

    describe("agent token permission check per platform", () => {
      const tokenCheck = (platform?: NodeJS.Platform) => inspectWiring(homeDir, ["mcp"], platform ? { platform } : {})
        .surfaces[0]?.checks.find((check) => check.name === "agent-token-present");
      // chmod is a no-op on NTFS, so the POSIX rows can only be staged off Windows.
      const posixHost = process.platform !== "win32";

      it.runIf(posixHost).each(["linux", "darwin"] as const)("still fails a group/world-readable token file on %s", (platform) => {
        const filePath = writeAgentTokenFixture(homeDir);
        chmodSync(filePath, 0o644);
        const check = tokenCheck(platform);
        expect(check?.ok).toBe(false);
        expect(check?.detail).toContain(`${filePath} (mode 644) — expected 0600`);
        expect(check?.detail).not.toMatch(/Windows/);
      });

      it.runIf(posixHost)("keeps the POSIX ok wording byte-for-byte when both modes are private", () => {
        const filePath = writeAgentTokenFixture(homeDir);
        const check = tokenCheck("linux");
        expect(check).toEqual({
          name: "agent-token-present",
          ok: true,
          detail: `${filePath} (mode 600); parent ${join(homeDir, ".serai")} (mode 700)`
        });
        expect(tokenCheck()).toEqual(check);
      });

      it("reports the mode as not applicable on win32 instead of an ok check beside a POSIX mode", () => {
        const filePath = writeAgentTokenFixture(homeDir);
        // What NTFS reports through stat: a synthetic 666 file in a 777 directory.
        chmodSync(filePath, 0o666);
        chmodSync(join(homeDir, ".serai"), 0o777);
        const check = tokenCheck("win32");
        expect(check?.ok).toBe(true);
        expect(check?.detail).toMatch(/POSIX mode not applicable on Windows/);
        expect(check?.detail).toMatch(/NTFS ACLs, not checked/);
        expect(check?.detail).not.toMatch(/mode \d{3}/);
        expect(check?.detail).not.toMatch(/expected 0[67]00/);
        expect(check?.detail?.split("; ")).toHaveLength(2);
      });

      it("still reports a missing token on win32", () => {
        const check = tokenCheck("win32");
        expect(check?.ok).toBe(false);
        expect(check?.detail).toMatch(/missing — run `hub connect`/);
      });
    });
  });

  describe("inspectWiring — fully wired surfaces", () => {
    it("reports Flowly wired once managed skills, MCP config, token, and repo binding are present", () => {
      wireFlowly(homeDir);
      writeAgentTokenFixture(homeDir);
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-flowly-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "AGENTS.md"));
        const report = inspectWiring(homeDir, ["flowly"], { cwd: repoRoot, repoRoot });
        expect(report.allWired).toBe(true);
        const surface = report.surfaces[0];
        expect(surface?.wired).toBe(true);
        expect(surface?.missing).toEqual([]);
        expect((surface?.checks ?? []).map((check) => check.name)).toEqual(expect.arrayContaining([
          "skill-installed",
          "sub-skills-present",
          "mcp-server-registered",
          "mcp-server-current",
          "mcp-server-command-resolvable",
          "agent-token-present",
          "project-binding"
        ]));
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("reports claude-code wired once skill, hook, MCP server, token, and memory block are present", () => {
      wireClaudeCode(homeDir);
      writeAgentTokenFixture(homeDir);
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "CLAUDE.md"));
        const report = inspectWiring(homeDir, ["claude-code"], { cwd: repoRoot, repoRoot });
        expect(report.allWired).toBe(true);
        const surface = report.surfaces[0];
        expect(surface?.wired).toBe(true);
        expect(surface?.missing).toEqual([]);
        expect(surface?.restartRequired).toBe(false);
        const names = (surface?.checks ?? []).map((check) => check.name);
        // Invariant: pre-existing surface checks are still produced AND
        // the new global/per-surface checks land alongside them.
        for (const expected of [
          "skill-installed",
          "session-start-hook",
          "user-prompt-submit-hook",
          "pre-tool-hook",
          "post-tool-hook",
          "stop-hook",
          "precompact-hook",
          "postcompact-hook",
          "mcp-server-registered",
          "mcp-server-current",
          "mcp-server-command-resolvable",
          "agent-token-present",
          "memory-block-injected"
        ]) {
          expect(names).toContain(expected);
        }
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("does NOT report claude-code wired when the UserPromptSubmit hook is absent (falsifiability)", () => {
      wireClaudeCode(homeDir);
      writeAgentTokenFixture(homeDir);
      // Strip only the UserPromptSubmit hook the installer plants; every other hook stays wired.
      const settingsPath = join(homeDir, ".claude", "settings.json");
      const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as { hooks: Record<string, unknown> };
      delete settings.hooks.UserPromptSubmit;
      writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "CLAUDE.md"));
        const surface = inspectWiring(homeDir, ["claude-code"], { cwd: repoRoot, repoRoot }).surfaces[0];
        expect(surface?.wired).toBe(false);
        expect(surface?.missing).toContain("user-prompt-submit-hook");
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it.each([
      ["command", { command: "pnpm", args: ["mcp", "serve"] }],
      ["args", { command: "hub", args: ["legacy", "serve"] }],
      ["env", { command: "hub", args: ["mcp", "serve"], env: { SERAI_MODE: "local-test" } }]
    ])("does NOT report claude-code wired when the MCP %s is stale", (_field, staleEntry) => {
      wireClaudeCode(homeDir);
      writeAgentTokenFixture(homeDir);
      const claudeJsonPath = join(homeDir, ".claude.json");
      const claudeJson = JSON.parse(readFileSync(claudeJsonPath, "utf8")) as { mcpServers: Record<string, unknown> };
      claudeJson.mcpServers[SERAI_MCP_SERVER_NAME] = staleEntry;
      writeFile(claudeJsonPath, `${JSON.stringify(claudeJson, null, 2)}\n`);
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "CLAUDE.md"));
        const surface = inspectWiring(homeDir, ["claude-code"], { cwd: repoRoot, repoRoot }).surfaces[0];
        expect(surface?.wired).toBe(false);
        expect(surface?.missing).toContain("mcp-server-current");
        expect(surface?.checks.find((check) => check.name === "mcp-server-registered")?.ok).toBe(true);
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("recognizes a project-committed .claude/settings.json so doctor reports the repo wired (P0.R3)", () => {
      // The dev box wires ~/.claude/settings.json via `hub connect`; a repo can
      // ALSO ship .claude/settings.json (Claude Code merges it) so a fresh clone
      // is wired without per-contributor connect. Doctor must count the project
      // file: here homeDir carries NO hooks — only the project file does.
      installSkill(homeDir, "claude-code");
      installSubSkills(homeDir, "claude-code");
      ensureClaudeMcpServer(homeDir);
      writeAgentTokenFixture(homeDir);
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "CLAUDE.md"));
        writeFile(
          join(repoRoot, ".claude", "settings.json"),
          `${JSON.stringify({
            hooks: {
              SessionStart: [{ matcher: "startup|resume|clear|compact", hooks: [{ type: "command", command: "hub session-start --surface claude-code --harness" }] }],
              UserPromptSubmit: [{ hooks: [{ type: "command", command: "hub hook-prompt --surface claude-code --harness" }] }],
              PreToolUse: [{ matcher: CLAUDE_CODE_PRETOOL_MATCHER, hooks: [{ type: "command", command: "hub hook-pretool --surface claude-code --harness" }] }],
              PostToolUse: [{ matcher: CLAUDE_CODE_POSTTOOL_MATCHER, hooks: [{ type: "command", command: "hub hook-posttool --surface claude-code --harness" }] }],
              Stop: [{ hooks: [{ type: "command", command: "hub hook-stop --surface claude-code --harness" }] }],
              PreCompact: [{ hooks: [{ type: "command", command: "hub hook-precompact --surface claude-code --harness" }] }],
              PostCompact: [{ hooks: [{ type: "command", command: "hub hook-postcompact --surface claude-code --harness" }] }]
            }
          }, null, 2)}\n`
        );
        const surface = inspectWiring(homeDir, ["claude-code"], { cwd: repoRoot, repoRoot }).surfaces[0];
        expect(surface?.wired).toBe(true);
        expect(surface?.missing).toEqual([]);
        for (const needle of ["session-start-hook", "user-prompt-submit-hook", "pre-tool-hook", "post-tool-hook", "stop-hook", "precompact-hook", "postcompact-hook"]) {
          expect(surface?.checks.find((check) => check.name === needle)?.ok).toBe(true);
        }
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("does NOT report claude-code hooks wired when neither home nor project settings carry them (falsifiability)", () => {
      installSkill(homeDir, "claude-code");
      installSubSkills(homeDir, "claude-code");
      ensureClaudeMcpServer(homeDir);
      writeAgentTokenFixture(homeDir);
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "CLAUDE.md"));
        const surface = inspectWiring(homeDir, ["claude-code"], { cwd: repoRoot, repoRoot }).surfaces[0];
        expect(surface?.wired).toBe(false);
        expect(surface?.missing).toContain("session-start-hook");
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("does NOT report claude-code hooks wired from unrelated JSON strings", () => {
      installSkill(homeDir, "claude-code");
      installSubSkills(homeDir, "claude-code");
      ensureClaudeMcpServer(homeDir);
      writeAgentTokenFixture(homeDir);
      writeFile(
        join(homeDir, ".claude", "settings.json"),
        `${JSON.stringify({
          note: "hub session-start --surface claude-code --harness",
          hooks: {
            SessionStart: [{ matcher: "startup|resume", note: "hub session-start --surface claude-code --harness" }]
          }
        }, null, 2)}\n`
      );
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "CLAUDE.md"));
        const surface = inspectWiring(homeDir, ["claude-code"], { cwd: repoRoot, repoRoot }).surfaces[0];
        expect(surface?.wired).toBe(false);
        expect(surface?.missing).toContain("session-start-hook");
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("reports codex wired once config.toml, hooks.json, skill, token, and memory block are present", () => {
      wireCodex(homeDir);
      writeAgentTokenFixture(homeDir);
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "AGENTS.md"));
        const report = inspectWiring(homeDir, ["codex"], { cwd: repoRoot, repoRoot });
        expect(report.surfaces[0]?.wired).toBe(true);
        expect(report.surfaces[0]?.missing).toEqual([]);
        // Codex must also verify it can actually reach the serai MCP server (R8).
        const names = (report.surfaces[0]?.checks ?? []).map((check) => check.name);
        expect(names).toContain("mcp-server-registered");
        expect(names).toContain("mcp-server-current");
        expect(names).toContain("mcp-server-surface-env");
        expect(names).toContain("mcp-server-command-resolvable");
        expect(names).toContain("user-prompt-submit-hook");
        expect(names).toContain("post-tool-hook");
        expect(names).toContain("postcompact-hook");
        expect(names).toContain("subagent-start-hook");
        expect(names).toContain("subagent-stop-hook");
        // R13: skill-installed (at the migrated ~/.agents/skills root) + sub-skills-present carry
        // the real invariant; the old config-reading skill-registered check is gone (no tautology).
        expect(names).toContain("skill-installed");
        expect(names).toContain("sub-skills-present");
        expect(names).not.toContain("skill-registered");
        expect(names).not.toContain("skill-auto-discoverable");
        const skillInstalled = report.surfaces[0]?.checks.find((check) => check.name === "skill-installed");
        expect(skillInstalled?.detail).toContain(join(homeDir, ".agents", "skills", "serai-agent-bootstrap", "SKILL.md"));
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it.each([
      ["command", `command = "pnpm"\nargs = ["mcp", "serve"]\n`],
      ["args", `command = "hub"\nargs = ["legacy", "serve"]\n`],
      ["env", `command = "hub"\nargs = ["mcp", "serve"]\nenv = { SERAI_MODE = "local-test" }\n`]
    ])("does NOT report codex wired when the MCP %s is stale", (_field, staleToml) => {
      wireCodex(homeDir);
      writeAgentTokenFixture(homeDir);
      const configPath = join(homeDir, ".codex", "config.toml");
      writeFile(
        configPath,
        `approval_policy = "on-request"\n\n[features]\nhooks = true\n\n[mcp_servers.serai]\n${staleToml}`
      );
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "AGENTS.md"));
        const surface = inspectWiring(homeDir, ["codex"], { cwd: repoRoot, repoRoot }).surfaces[0];
        expect(surface?.wired).toBe(false);
        expect(surface?.missing).toContain("mcp-server-current");
        expect(surface?.checks.find((check) => check.name === "mcp-server-registered")?.ok).toBe(true);
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("does NOT report codex wired when the canonical MCP command cannot resolve", () => {
      wireCodex(homeDir);
      writeAgentTokenFixture(homeDir);
      process.env.PATH = "";
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "AGENTS.md"));
        const surface = inspectWiring(homeDir, ["codex"], { cwd: repoRoot, repoRoot }).surfaces[0];
        expect(surface?.wired).toBe(false);
        expect(surface?.missing).toContain("mcp-server-command-resolvable");
        expect(surface?.missing).toContain("dead_path");
        expect(surface?.checks.find((check) => check.name === "mcp-server-current")?.ok).toBe(true);
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("does NOT report codex wired when a canonical hook command points at a dead checkout path", () => {
      wireCodex(homeDir);
      writeAgentTokenFixture(homeDir);
      const hooksPath = join(homeDir, ".codex", "hooks.json");
      const config = JSON.parse(readFileSync(hooksPath, "utf8")) as {
        hooks?: Record<string, Array<{ hooks?: Array<{ type?: string; command?: string }> }>>;
      };
      const deadScript = "/tmp/serai-deleted-worktree/apps/cli/bin/dev-hook.mjs";
      config.hooks!.SessionStart![0]!.hooks![0]!.command = `node ${deadScript} session-start --surface codex --harness`;
      writeFile(hooksPath, `${JSON.stringify(config, null, 2)}\n`);
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "AGENTS.md"));
        const surface = inspectWiring(homeDir, ["codex"], { cwd: repoRoot, repoRoot }).surfaces[0];
        expect(surface?.checks.find((check) => check.name === "session-start-hook")?.ok).toBe(true);
        const deadPath = surface?.checks.find((check) => check.name === "dead_path" && check.detail.includes(hooksPath));
        expect(deadPath?.ok).toBe(false);
        expect(deadPath?.detail).toContain(deadScript);
        expect(surface?.wired).toBe(false);
        expect(surface?.missing).toContain("dead_path");
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });


    it("accepts a readable non-executable hook script invoked through Node", () => {
      wireCodex(homeDir);
      writeAgentTokenFixture(homeDir);
      const hooksPath = join(homeDir, ".codex", "hooks.json");
      const config = JSON.parse(readFileSync(hooksPath, "utf8")) as {
        hooks?: Record<string, Array<{ hooks?: Array<{ type?: string; command?: string }> }>>;
      };
      const scriptPath = join(homeDir, "checkout", "apps", "cli", "bin", "dev-hook.mjs");
      writeFile(scriptPath, "export {};\n");
      chmodSync(scriptPath, 0o644);
      config.hooks!.SessionStart![0]!.hooks![0]!.command = `node ${scriptPath} session-start --surface codex --harness`;
      writeFile(hooksPath, `${JSON.stringify(config, null, 2)}\n`);
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "AGENTS.md"));
        const surface = inspectWiring(homeDir, ["codex"], { cwd: repoRoot, repoRoot }).surfaces[0];
        const deadPath = surface?.checks.find((check) => check.name === "dead_path" && check.detail.includes(hooksPath));
        expect(deadPath?.ok).toBe(true);
        expect(surface?.missing).not.toContain("dead_path");
        expect(surface?.wired).toBe(true);
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });
    describe("built-mode launcher hook commands", () => {
      beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-10-03T00:00:00.000Z"));
      });
      afterEach(() => vi.useRealTimers());

      // `hub connect` bakes whatever prefix the invocation resolver returns. Run from a built
      // checkout with neither `hub` nor `hub-hook` on PATH (the QUICKSTART path), that is
      // `node <dist>/hub-launcher.mjs` for SessionStart and `node <dist>/hub-hook-launcher.mjs`
      // for the slim hooks. The doctor must recognize every shape the resolver can emit, or a
      // fresh install reads as eleven missing hooks. The prefixes come from the resolver itself
      // so the two cannot drift apart again.
      function wireCodexWithBuiltLaunchers(home: string, checkout = "checkout"): { hooksPath: string; distDir: string } {
        wireCodex(home);
        writeAgentTokenFixture(home);
        const distDir = join(home, checkout, "apps", "cli", "dist");
        for (const name of ["index.js", "hub-launcher.mjs", "hub-hook-launcher.mjs"]) {
          writeFile(join(distDir, name), "export {};\n");
        }
        const builtEnv = {
          argv: [process.execPath, join(distDir, "index.js")],
          execPath: process.execPath,
          env: {},
          whichHub: () => null
        };
        const fullPrefix = resolveHubInvocation(builtEnv);
        const slimPrefix = resolveHubHookInvocation(builtEnv);
        // Guard the premise: with no PATH launcher the resolver bakes absolute built scripts.
        expect(fullPrefix).not.toBe("hub");
        expect(slimPrefix).not.toBe("hub-hook");

        const hooksPath = join(home, ".codex", "hooks.json");
        const config = JSON.parse(readFileSync(hooksPath, "utf8")) as {
          hooks: Record<string, Array<{ hooks: Array<{ type: string; command: string }> }>>;
        };
        for (const [event, entries] of Object.entries(config.hooks)) {
          for (const entry of entries) {
            for (const hook of entry.hooks) {
              hook.command = hook.command.replace(/^hub /, `${event === "SessionStart" ? fullPrefix : slimPrefix} `);
            }
          }
        }
        writeFile(hooksPath, `${JSON.stringify(config, null, 2)}\n`);
        return { hooksPath, distDir };
      }

      it.each([
        ["plain", "checkout"],
        ["spaces", "checkout with spaces"],
        ["apostrophe", "checkout's path"]
      ])("reports codex wired with resolver-built hooks in a %s path", (_kind, checkout) => {
        const { hooksPath } = wireCodexWithBuiltLaunchers(homeDir, checkout);
        const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
        try {
          injectMemoryBlock(join(repoRoot, "AGENTS.md"));
          const surface = inspectWiring(homeDir, ["codex"], { cwd: repoRoot, repoRoot }).surfaces[0];
          const hookChecks = surface?.checks.filter((check) => check.name.endsWith("-hook")) ?? [];
          expect(hookChecks).toHaveLength(11);
          expect(hookChecks.filter((check) => !check.ok).map((check) => check.name)).toEqual([]);
          const deadPath = surface?.checks.find((check) => check.name === "dead_path" && check.detail.includes(hooksPath));
          expect(deadPath?.ok).toBe(true);
          expect(surface?.missing).toEqual([]);
          expect(surface?.wired).toBe(true);
        } finally {
          rmSync(repoRoot, { recursive: true, force: true });
        }
      });

      it.each(["hub-launcher.mjs", "hub-hook-launcher.mjs"])("flags a deleted %s as a dead hook path", (launcher) => {
        const { hooksPath, distDir } = wireCodexWithBuiltLaunchers(homeDir);
        rmSync(join(distDir, launcher));
        const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
        try {
          injectMemoryBlock(join(repoRoot, "AGENTS.md"));
          const surface = inspectWiring(homeDir, ["codex"], { cwd: repoRoot, repoRoot }).surfaces[0];
          const deadPath = surface?.checks.find((check) => check.name === "dead_path" && check.detail.includes(hooksPath));
          expect(deadPath?.ok).toBe(false);
          expect(deadPath?.detail).toContain(join(distDir, launcher));
          expect(surface?.wired).toBe(false);
        } finally {
          rmSync(repoRoot, { recursive: true, force: true });
        }
      });

      it("still rejects an unrelated script that only carries the hook arguments", () => {
        const { hooksPath, distDir } = wireCodexWithBuiltLaunchers(homeDir);
        const impostor = join(distDir, "not-a-launcher.mjs");
        writeFile(impostor, "export {};\n");
        const config = JSON.parse(readFileSync(hooksPath, "utf8")) as {
          hooks: Record<string, Array<{ hooks: Array<{ type: string; command: string }> }>>;
        };
        config.hooks.Stop![0]!.hooks[0]!.command = `${process.execPath} ${impostor} hook-stop --surface codex --harness`;
        writeFile(hooksPath, `${JSON.stringify(config, null, 2)}\n`);
        const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
        try {
          injectMemoryBlock(join(repoRoot, "AGENTS.md"));
          const surface = inspectWiring(homeDir, ["codex"], { cwd: repoRoot, repoRoot }).surfaces[0];
          expect(surface?.checks.find((check) => check.name === "stop-hook")?.ok).toBe(false);
          expect(surface?.wired).toBe(false);
        } finally {
          rmSync(repoRoot, { recursive: true, force: true });
        }
      });
    });

    it("honors allowTransientPaths for Codex hook command inspection in demo homes", () => {
      wireCodex(homeDir);
      writeAgentTokenFixture(homeDir);
      const hooksPath = join(homeDir, ".codex", "hooks.json");
      const config = JSON.parse(readFileSync(hooksPath, "utf8")) as {
        hooks?: Record<string, Array<{ hooks?: Array<{ type?: string; command?: string }> }>>;
      };
      const transientScript = "/tmp/serai-demo-worktree/apps/cli/bin/dev-hook.mjs";
      config.hooks!.SessionStart![0]!.hooks![0]!.command = `node ${transientScript} session-start --surface codex --harness`;
      writeFile(hooksPath, `${JSON.stringify(config, null, 2)}\n`);
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "AGENTS.md"));
        const surface = inspectWiring(homeDir, ["codex"], { cwd: repoRoot, repoRoot, allowTransientPaths: true }).surfaces[0];
        const deadPath = surface?.checks.find((check) => check.name === "dead_path" && check.detail.includes(hooksPath));
        expect(deadPath?.ok).toBe(true);
        expect(surface?.wired).toBe(true);
        expect(surface?.missing).not.toContain("dead_path");
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("does NOT report codex wired when approval_policy is not \"on-request\" (e.g. \"never\" — falsifiability)", () => {
      // The presence-only predecessor passed for ANY approval_policy value, including
      // "never" — which suppresses the PermissionRequest hook entirely, silently killing
      // the hub approval gate while the surface still read as wired. Verify the exact value.
      wireCodex(homeDir);
      writeAgentTokenFixture(homeDir);
      const configPath = join(homeDir, ".codex", "config.toml");
      writeFile(configPath, readFileSync(configPath, "utf8").replace('approval_policy = "on-request"', 'approval_policy = "never"'));
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "AGENTS.md"));
        const surface = inspectWiring(homeDir, ["codex"], { cwd: repoRoot, repoRoot }).surfaces[0];
        expect(surface?.wired).toBe(false);
        expect(surface?.missing).toContain("approval-policy");
        expect(surface?.missing).toContain("hooks_untrusted");
        expect(surface?.checks.find((check) => check.name === "approval-policy")?.ok).toBe(false);
        expect(surface?.fix).toBe("hub update --surface codex --surfaces codex");
        // Everything else is still correctly wired — only the policy value is wrong.
        expect(surface?.checks.find((check) => check.name === "hooks-feature")?.ok).toBe(true);
        expect(surface?.checks.find((check) => check.name === "mcp-server-registered")?.ok).toBe(true);
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("reports codex hooks_untrusted when hooks are disabled or a trust table disables them", () => {
      wireCodex(homeDir);
      writeAgentTokenFixture(homeDir);
      const configPath = join(homeDir, ".codex", "config.toml");
      writeFile(
        configPath,
        `${readFileSync(configPath, "utf8").replace("hooks = true", "hooks = false")}\n[hooks.trust]\ntrusted = false\n`
      );
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "AGENTS.md"));
        const surface = inspectWiring(homeDir, ["codex"], { cwd: repoRoot, repoRoot }).surfaces[0];
        const untrusted = surface?.checks.find((check) => check.name === "hooks_untrusted");
        expect(untrusted?.ok).toBe(false);
        expect(untrusted?.detail).toContain("hub update --surfaces codex");
        expect(untrusted?.detail).toContain("/hooks");
        expect(surface?.missing).toContain("hooks-feature");
        expect(surface?.missing).toContain("hooks_untrusted");
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("does NOT report codex hooks wired from unrelated JSON strings", () => {
      installSkill(homeDir, "codex");
      installSubSkills(homeDir, "codex");
      writeAgentTokenFixture(homeDir);
      writeFile(
        join(homeDir, ".codex", "config.toml"),
        `approval_policy = "on-request"\n\n[features]\nhooks = true\n\n[mcp_servers.serai]\n${codexMcpServerToml()}`
      );
      writeFile(
        join(homeDir, ".codex", "hooks.json"),
        `${JSON.stringify({
          note: "hub session-start --surface codex --harness",
          hooks: {
            SessionStart: [{ matcher: "startup|resume", note: "hub session-start --surface codex --harness" }]
          }
        }, null, 2)}\n`
      );
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "AGENTS.md"));
        const surface = inspectWiring(homeDir, ["codex"], { cwd: repoRoot, repoRoot }).surfaces[0];
        expect(surface?.wired).toBe(false);
        expect(surface?.missing).toContain("session-start-hook");
        expect(surface?.checks.find((check) => check.name === "hooks-feature")?.ok).toBe(true);
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("does NOT report codex hooks wired when commands only echo the Serai hook text", () => {
      installSkill(homeDir, "codex");
      installSubSkills(homeDir, "codex");
      writeAgentTokenFixture(homeDir);
      writeFile(
        join(homeDir, ".codex", "config.toml"),
        `approval_policy = "on-request"\n\n[features]\nhooks = true\n\n[mcp_servers.serai]\n${codexMcpServerToml()}`
      );
      writeFile(
        join(homeDir, ".codex", "hooks.json"),
        `${JSON.stringify({
          hooks: {
            SessionStart: [{ matcher: "startup|resume|clear|compact", hooks: [{ type: "command", command: "echo hub session-start --surface codex --harness" }] }],
            UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo hub hook-prompt --surface codex --harness" }] }],
            PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "echo hub hook-pretool --surface codex --harness" }] }],
            PermissionRequest: [{ matcher: ".*", hooks: [{ type: "command", command: "echo hub hook-permission-request --surface codex --harness" }] }],
            PostToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "echo hub hook-posttool --surface codex --harness" }] }],
            Stop: [{ hooks: [{ type: "command", command: "echo hub hook-stop --surface codex --harness" }] }],
            PreCompact: [{ hooks: [{ type: "command", command: "echo hub hook-precompact --surface codex --harness" }] }],
            PostCompact: [{ hooks: [{ type: "command", command: "echo hub hook-postcompact --surface codex --harness" }] }],
            SubagentStart: [{ hooks: [{ type: "command", command: "echo hub hook-subagent-start --surface codex --harness" }] }],
            SubagentStop: [{ hooks: [{ type: "command", command: "echo hub hook-subagent-stop --surface codex --harness" }] }]
          }
        }, null, 2)}\n`
      );
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "AGENTS.md"));
        const surface = inspectWiring(homeDir, ["codex"], { cwd: repoRoot, repoRoot }).surfaces[0];
        expect(surface?.wired).toBe(false);
        expect(surface?.missing).toEqual(
          expect.arrayContaining([
            "session-start-hook",
            "user-prompt-submit-hook",
            "pre-tool-hook",
            "permission-request-hook",
            "post-tool-hook",
            "stop-hook"
          ])
        );

        writeFile(
          join(homeDir, ".codex", "hooks.json"),
          `${JSON.stringify({
            hooks: {
              SessionStart: [{ matcher: "startup|resume|clear|compact", hooks: [{ type: "command", command: "echo session-start --surface codex --harness" }] }],
              UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo hook-prompt --surface codex --harness" }] }],
              PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "echo hook-pretool --surface codex --harness" }] }],
              PermissionRequest: [{ matcher: ".*", hooks: [{ type: "command", command: "echo hook-permission-request --surface codex --harness" }] }],
              PostToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "echo hook-posttool --surface codex --harness" }] }],
              Stop: [{ hooks: [{ type: "command", command: "echo hook-stop --surface codex --harness" }] }],
              PreCompact: [{ hooks: [{ type: "command", command: "echo hook-precompact --surface codex --harness" }] }],
              PostCompact: [{ hooks: [{ type: "command", command: "echo hook-postcompact --surface codex --harness" }] }],
              SubagentStart: [{ hooks: [{ type: "command", command: "echo hook-subagent-start --surface codex --harness" }] }],
              SubagentStop: [{ hooks: [{ type: "command", command: "echo hook-subagent-stop --surface codex --harness" }] }]
            }
          }, null, 2)}\n`
        );
        const directEchoSurface = inspectWiring(homeDir, ["codex"], { cwd: repoRoot, repoRoot }).surfaces[0];
        expect(directEchoSurface?.wired).toBe(false);
        expect(directEchoSurface?.missing).toEqual(
          expect.arrayContaining([
            "session-start-hook",
            "user-prompt-submit-hook",
            "pre-tool-hook",
            "permission-request-hook",
            "post-tool-hook",
            "stop-hook"
          ])
        );
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("parses codex config structurally instead of accepting comments or quoted TOML text", () => {
      installSkill(homeDir, "codex");
      installSubSkills(homeDir, "codex");
      writeAgentTokenFixture(homeDir);
      writeFile(
        join(homeDir, ".codex", "config.toml"),
        `approval_policy = "on-request"\n\n[features]\nnote = "hooks = true"\n# hooks = true\n\n[mcp_servers.serai]\n${codexMcpServerToml()}`
      );
      writeFile(
        join(homeDir, ".codex", "hooks.json"),
        `${JSON.stringify({ hooks: {
          SessionStart: [{ matcher: "startup|resume|clear|compact", hooks: [{ type: "command", command: "hub session-start --surface codex --harness" }] }],
          UserPromptSubmit: [{ hooks: [{ type: "command", command: "hub hook-prompt --surface codex --harness" }] }],
          PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "hub hook-pretool --surface codex --harness" }] }],
          PermissionRequest: [{ matcher: ".*", hooks: [{ type: "command", command: "hub hook-permission-request --surface codex --harness" }] }],
          PostToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "hub hook-posttool --surface codex --harness" }] }],
          Stop: [{ hooks: [{ type: "command", command: "hub hook-stop --surface codex --harness" }] }],
          PreCompact: [{ hooks: [{ type: "command", command: "hub hook-precompact --surface codex --harness" }] }],
          PostCompact: [{ hooks: [{ type: "command", command: "hub hook-postcompact --surface codex --harness" }] }],
          SubagentStart: [{ hooks: [{ type: "command", command: "hub hook-subagent-start --surface codex --harness" }] }],
          SubagentStop: [{ hooks: [{ type: "command", command: "hub hook-subagent-stop --surface codex --harness" }] }]
        } }, null, 2)}\n`
      );
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "AGENTS.md"));
        const surface = inspectWiring(homeDir, ["codex"], { cwd: repoRoot, repoRoot }).surfaces[0];
        expect(surface?.wired).toBe(false);
        expect(surface?.missing).toContain("hooks-feature");
        expect(surface?.checks.find((check) => check.name === "mcp-server-registered")?.ok).toBe(true);
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("skill-installed fails when SKILL.md is only at the legacy ~/.serai/skills path (R13)", () => {
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        // Wire codex config + hooks + token + memory, but plant SKILL.md ONLY at the legacy
        // ~/.serai/skills location. The migrated skill-installed check reads ~/.agents/skills,
        // so it must MISS the stale legacy copy — a real, falsifiable invariant (replaces the
        // coverage the deleted skill-registered check used to give).
        writeFile(
          join(homeDir, ".codex", "config.toml"),
          `approval_policy = "on-request"\n\n[features]\nhooks = true\n\n[mcp_servers.serai]\n${codexMcpServerToml()}`
        );
        writeFile(
          join(homeDir, ".codex", "hooks.json"),
          `${JSON.stringify({ hooks: {
            SessionStart: [{ matcher: "startup|resume|clear|compact", hooks: [{ type: "command", command: "hub session-start --surface codex --harness" }] }],
            PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "hub hook-pretool --surface codex --harness" }] }],
            Stop: [{ hooks: [{ type: "command", command: "hub hook-stop --surface codex --harness" }] }],
            PreCompact: [{ hooks: [{ type: "command", command: "hub hook-precompact --surface codex --harness" }] }]
          } }, null, 2)}\n`
        );
        writeFile(join(homeDir, ".serai", "skills", "serai-agent-bootstrap", "SKILL.md"), "---\nname: serai-agent-bootstrap\n---\n");
        writeAgentTokenFixture(homeDir);
        injectMemoryBlock(join(repoRoot, "AGENTS.md"));
        const surface = inspectWiring(homeDir, ["codex"], { cwd: repoRoot, repoRoot }).surfaces[0];
        expect(surface?.missing).toContain("skill-installed");
        expect(surface?.wired).toBe(false);
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("requires every manifest sub-skill before a filesystem surface is wired", () => {
      wireCodex(homeDir);
      const dir = skillInstallDir(homeDir, "codex");
      if (!dir) throw new Error("missing codex skill dir");
      const missingSkill = EXPECTED_INSTALLED_SKILLS[0];
      if (!missingSkill) throw new Error("expected at least one installed sub-skill");
      rmSync(join(dirname(dir), missingSkill, "SKILL.md"));
      writeAgentTokenFixture(homeDir);
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "AGENTS.md"));
        const surface = inspectWiring(homeDir, ["codex"], { cwd: repoRoot, repoRoot }).surfaces[0];
        expect(surface?.wired).toBe(false);
        expect(surface?.missing).toContain("sub-skills-present");
        expect(surface?.checks.find((check) => check.name === "sub-skills-present")?.detail).toContain(missingSkill);
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("reports contractInstalled true but runtimeObserved false when only Hermes files exist", (context) => {
      requireReviewedHermesHistory(context);
      wireHermes(homeDir);
      writeAgentTokenFixture(homeDir);
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "agent.md"));
        const report = inspectWiring(homeDir, ["hermes"], { cwd: repoRoot, repoRoot });
        expect(report.surfaces[0]).toMatchObject({
          surface: "hermes",
          // wired = contractInstalled; runtime-observed is the separate honesty facet
          // (a freshly connected runtime that has not run yet is wired, not broken).
          wired: true,
          contractInstalled: true,
          runtimeObserved: false,
          hostCapabilities: {
            state: "pin-is-ancestor",
            trusted: true,
            compatible: true
          },
          restartRequired: false,
          fix: undefined
        });
        // Structural truth includes Lane C's plugin hashes, native enablement, and MCP entry.
        const checkNames = report.surfaces[0]?.checks.map((check) => check.name) ?? [];
        expect(checkNames).toEqual(
          expect.arrayContaining([
            "user-prompt-submit-hook",
            "pre-tool-hook",
            "post-tool-hook",
            "stop-hook",
            "precompact-hook",
            "postcompact-hook",
            "heartbeat-hook",
            "actor-bound",
            "hermes-host-capabilities",
            "hermes-plugin-current",
            "hermes-plugin-enabled",
            "mcp-server-registered",
            "mcp-server-current",
            "contract-installed",
            "runtime-observed"
          ])
        );
        // runtime-observed is not a wiring defect: it reports through the facet, not missing[].
        expect(report.surfaces[0]?.missing).toEqual([]);
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("flips runtimeObserved only for a recent synthetic native-Hermes hook receipt", (context) => {
      requireReviewedHermesHistory(context);
      wireHermes(homeDir);
      writeAgentTokenFixture(homeDir);
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "agent.md"));
        const store = hermesReceiptStore(homeDir);
        const beforeHydration = inspectWiring(homeDir, ["hermes"], {
          cwd: repoRoot,
          repoRoot
        });
        const surface = applyHermesRuntimeObservation(beforeHydration, store.snapshot().receipts, {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_hermes"
        }).surfaces[0];

        expect(JSON.parse(JSON.stringify({
          surface: surface?.surface,
          wired: surface?.wired,
          contractInstalled: surface?.contractInstalled,
          runtimeObserved: surface?.runtimeObserved,
          hasRuntimeReceiptId: Boolean(surface?.runtimeReceiptId),
          missing: surface?.missing
        }))).toMatchInlineSnapshot(`
          {
            "contractInstalled": true,
            "hasRuntimeReceiptId": true,
            "missing": [],
            "runtimeObserved": true,
            "surface": "hermes",
            "wired": true,
          }
        `);
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("does not treat a Hermes-labelled receipt without native-plugin provenance as runtime proof", (context) => {
      requireReviewedHermesHistory(context);
      wireHermes(homeDir);
      writeAgentTokenFixture(homeDir);
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "agent.md"));
        const store = new InMemoryHubStore(createDemoDataset());
        store.appendReceipt(createReceipt({
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_hermes",
          toolName: "hub_hook_SessionStart",
          riskLevel: "read",
          status: "executed",
          input: { eventName: "SessionStart", surface: "hermes" },
          metadata: { surface: "hermes", harness: { source: "serai-hermes-plugin", hookEventName: "SessionStart" } }
        }));

        const surface = inspectWiring(homeDir, ["hermes"], {
          cwd: repoRoot,
          repoRoot,
          receipts: store.snapshot().receipts,
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_hermes"
        }).surfaces[0];

        expect(surface).toMatchObject({ contractInstalled: true, runtimeObserved: false, wired: true });
        expect(surface?.checks.find((check) => check.name === "runtime-observed")?.detail).toMatch(/valid adapter HMAC attestation/i);
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("names the exact plugin hash check when an installed Hermes plugin file is tampered", (context) => {
      requireReviewedHermesHistory(context);
      wireHermes(homeDir);
      writeAgentTokenFixture(homeDir);
      writeFile(join(homeDir, ".hermes", "plugins", "serai-hermes", "serai_bridge.py"), "# tampered\n");
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "agent.md"));
        const surface = inspectWiring(homeDir, ["hermes"], {
          cwd: repoRoot,
          repoRoot,
          receipts: hermesReceiptStore(homeDir).snapshot().receipts,
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_hermes"
        }).surfaces[0];
        expect(surface).toMatchObject({ contractInstalled: false, runtimeObserved: true, wired: false });
        expect(surface?.missing).toContain("hermes-plugin-current");
        expect(surface?.checks.find((check) => check.name === "hermes-plugin-current")).toMatchObject({
          ok: false,
          detail: expect.stringMatching(/file hashes differ/)
        });
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("does NOT report hermes wired from a content-blind {surface:'hermes'} contract (falsifiability)", () => {
      installSkill(homeDir, "hermes");
      installSubSkills(homeDir, "hermes");
      // A half-written contract that merely names the surface: it has no hooks and no bound
      // actor, so the foreign Hermes runtime has nothing real to load. Existence alone is not wired.
      writeFile(join(homeDir, ".hermes", "serai.json"), `${JSON.stringify({ surface: "hermes" }, null, 2)}\n`);
      writeAgentTokenFixture(homeDir);
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "agent.md"));
        const surface = inspectWiring(homeDir, ["hermes"], { cwd: repoRoot, repoRoot }).surfaces[0];
        expect(surface?.wired).toBe(false);
        expect(surface?.missing).toEqual(
          expect.arrayContaining([
            "session-start-hook",
            "user-prompt-submit-hook",
            "pre-tool-hook",
            "post-tool-hook",
            "stop-hook",
            "precompact-hook",
            "postcompact-hook",
            "heartbeat-hook",
            "actor-bound"
          ])
        );
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it.each([
      ["UserPromptSubmit", "user-prompt-submit-hook"],
      ["PostCompact", "postcompact-hook"],
      ["SubagentStart", "subagent-start-hook"],
      ["SubagentStop", "subagent-stop-hook"],
      ["SessionEnd", "session-end-hook"]
    ])("reports codex as needing repair when %s is missing", (eventName, checkName) => {
      wireCodex(homeDir);
      writeAgentTokenFixture(homeDir);
      const hooksPath = join(homeDir, ".codex", "hooks.json");
      const config = JSON.parse(readFileSync(hooksPath, "utf8")) as { hooks?: Record<string, unknown> };
      delete config.hooks?.[eventName];
      writeFile(hooksPath, `${JSON.stringify(config, null, 2)}\n`);
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "AGENTS.md"));
        const surface = inspectWiring(homeDir, ["codex"], { cwd: repoRoot, repoRoot }).surfaces[0];
        expect(surface?.wired).toBe(false);
        expect(surface?.missing).toContain(checkName);
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    // `it.for` (not `it.each`) so the test context reaches the callback for the skip guard.
    it.for([
      ["stop", "stop-hook"],
      ["userPromptSubmit", "user-prompt-submit-hook"],
      ["preCompact", "precompact-hook"],
      ["postCompact", "postcompact-hook"]
    ] as const)("reports hermes as needing repair when hooks.%s is missing", ([hookKey, checkName], context) => {
      requireReviewedHermesHistory(context);
      wireHermes(homeDir);
      writeAgentTokenFixture(homeDir);
      const contractPath = join(homeDir, ".hermes", "serai.json");
      const contract = JSON.parse(readFileSync(contractPath, "utf8")) as { hooks?: Record<string, unknown> };
      delete contract.hooks?.[hookKey];
      writeFile(contractPath, `${JSON.stringify(contract, null, 2)}\n`);
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "agent.md"));
        const surface = inspectWiring(homeDir, ["hermes"], { cwd: repoRoot, repoRoot }).surfaces[0];
        expect(surface?.wired).toBe(false);
        expect(surface?.missing).toContain(checkName);
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });
  });

  describe("inspectWiring — partial wiring", () => {
    it("flips mcp-server-registered from missing to ok exactly when ensureClaudeMcpServer runs", () => {
      installSkill(homeDir, "claude-code");
      writeFile(
        join(homeDir, ".claude", "settings.json"),
        `${JSON.stringify({
          hooks: {
            SessionStart: [{ hooks: [{ type: "command", command: "hub session-start --surface claude-code --harness" }] }],
            PreToolUse: [{ hooks: [{ type: "command", command: "hub hook-pretool --surface claude-code --harness" }] }],
            Stop: [{ hooks: [{ type: "command", command: "hub hook-stop --surface claude-code --harness" }] }],
            PreCompact: [{ hooks: [{ type: "command", command: "hub hook-precompact --surface claude-code --harness" }] }]
          }
        })}\n`
      );
      const before = inspectWiring(homeDir, ["claude-code"]).surfaces[0];
      expect(before?.wired).toBe(false);
      // mcp-server-registered must remain missing in this scenario; the test
      // intentionally does not set up the global checks (agent token / memory
      // block), so they may also appear in `missing`. Pin the invariant.
      expect(before?.missing).toContain("mcp-server-registered");

      ensureClaudeMcpServer(homeDir);
      const after = inspectWiring(homeDir, ["claude-code"]).surfaces[0];
      expect(after?.missing).not.toContain("mcp-server-registered");
    });

    it("treats stale Codex SessionStart --json as not wired", () => {
      installSkill(homeDir, "codex");
      installSubSkills(homeDir, "codex");
      writeAgentTokenFixture(homeDir);
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "AGENTS.md"));
        writeFile(
          join(homeDir, ".codex", "config.toml"),
          `approval_policy = "on-request"

[features]
hooks = true

[mcp_servers.serai]
${codexMcpServerToml().trimEnd()}
`
        );
        writeFile(
          join(homeDir, ".codex", "hooks.json"),
          `${JSON.stringify({ hooks: {
            SessionStart: [{ matcher: "startup|resume", hooks: [{ type: "command", command: "hub hook-start --surface codex --json" }] }],
            PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "hub hook-pretool --surface codex --harness" }] }],
            PermissionRequest: [{ matcher: ".*", hooks: [{ type: "command", command: "hub hook-permission-request --surface codex --harness" }] }],
            Stop: [{ hooks: [{ type: "command", command: "hub hook-stop --surface codex --harness" }] }],
            PreCompact: [{ hooks: [{ type: "command", command: "hub hook-precompact --surface codex --harness" }] }]
          } }, null, 2)}
`
        );
        const surface = inspectWiring(homeDir, ["codex"], { cwd: repoRoot, repoRoot }).surfaces[0];
        expect(surface?.wired).toBe(false);
        expect(surface?.missing).toContain("session-start-hook");
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("treats codex with config.toml but no hooks.json as not wired", () => {
      installSkill(homeDir, "codex");
      writeFile(
        join(homeDir, ".codex", "config.toml"),
        `approval_policy = "on-request"\n\n[features]\nhooks = true\n`
      );
      const surface = inspectWiring(homeDir, ["codex"]).surfaces[0];
      expect(surface?.wired).toBe(false);
      expect(surface?.missing).toContain("session-start-hook");
      expect(surface?.missing).toContain("user-prompt-submit-hook");
      expect(surface?.missing).toContain("pre-tool-hook");
      expect(surface?.missing).toContain("permission-request-hook");
      expect(surface?.missing).toContain("post-tool-hook");
      expect(surface?.missing).toContain("stop-hook");
      expect(surface?.missing).toContain("precompact-hook");
      expect(surface?.missing).toContain("postcompact-hook");
      expect(surface?.missing).toContain("subagent-start-hook");
      expect(surface?.missing).toContain("subagent-stop-hook");
      expect(surface?.missing).not.toContain("approval-policy");
    });

    it("accepts current Codex TOML syntax while checking Serai config keys", () => {
      installSkill(homeDir, "codex");
      writeAgentTokenFixture(homeDir);
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-wire-repo-"));
      try {
        injectMemoryBlock(join(repoRoot, "AGENTS.md"));
        writeFile(
          join(homeDir, ".codex", "config.toml"),
          `approval_policy = "on-request"

[mcp_servers.Firecrawl]
command = "env"
args = ["FIRECRAWL_API_KEY=sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx", "npx", "-y", "firecrawl-mcp"]

[mcp_servers.examplemcp]
url = "https://mcp.example.test"
http_headers = { Authorization = "Bearer sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" }

[mcp_servers.serai]
${codexMcpServerToml().trimEnd()}

[notice]
"hide_gpt-5.1-codex-max_migration_prompt" = true

[features]
hooks = true

[[skills.config]]
path = "/tmp/example/SKILL.md"
enabled = false
`
        );
        const surface = inspectWiring(homeDir, ["codex"], { cwd: repoRoot, repoRoot }).surfaces[0];
        expect(surface?.missing).not.toContain("approval-policy");
        expect(surface?.missing).not.toContain("hooks-feature");
        expect(surface?.missing).not.toContain("mcp-server-registered");
        expect(surface?.missing).not.toContain("mcp-server-current");
        expect(surface?.missing).not.toContain("mcp-server-surface-env");
        expect(surface?.missing).not.toContain("mcp-server-command-resolvable");
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("does not crash when a config file is malformed JSON — it reports not wired", () => {
      installSkill(homeDir, "claude-code");
      writeFile(join(homeDir, ".claude", "settings.json"), "{ broken json");
      const surface = inspectWiring(homeDir, ["claude-code"]).surfaces[0];
      expect(surface?.wired).toBe(false);
      expect(surface?.missing).toContain("session-start-hook");
      expect(existsSync(join(homeDir, ".claude", "settings.json"))).toBe(true);
    });
  });
});
