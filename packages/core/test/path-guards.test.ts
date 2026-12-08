import { describe, expect, it } from "vitest";
import {
  harnessConfigPathClass,
  isHarnessConfigDirectory,
  matchesHarnessConfigPath,
  matchesMemoryPath,
  matchesSecretPath,
  matchesSkillPath,
  renderHarnessConfigWriteNotice
} from "../src/path-guards.js";

describe("matchesSecretPath", () => {
  it.each([
    ".env",
    "apps/web/.ENV",
    "service\\.env.local",
    "certs/API.PEM",
    "certs/client.P12",
    "keys/id_ed25519",
    "keys\\id_rsa.backup",
    "C:\\Users\\me\\.ssh\\config",
    "/home/me/.aws/credentials",
    "infra/service-account-prod.json",
    "infra/team-credentials.json",
    "config/secret.toml"
  ])("flags secret-bearing path %s", (path) => {
    expect(matchesSecretPath(path)).toBe(true);
  });

  it.each([
    ".env.example",
    "config/.env.sample",
    "config\\.env.template",
    "docs/credentials.md",
    "src/secret-sauce.ts",
    "keys/id_rsa_notes.md"
  ])("allows non-secret path %s", (path) => {
    expect(matchesSecretPath(path)).toBe(false);
  });
});

describe("matchesMemoryPath", () => {
  it.each([
    "MEMORY.md",
    "docs\\MEMORY.md",
    "/repo/.serai/memory/session.md",
    "/repo/.serai/cache/agents/primary/memories/2026/decision.md"
  ])("flags governed memory path %s", (path) => {
    expect(matchesMemoryPath(path)).toBe(true);
  });

  it.each([
    "/Users/me/.claude/memory/MEMORY.md",
    "/Users/me/.CLAUDE/memories/session.md",
    "/Users/me/.codex/memories/memory_summary.md",
    "/Users/me/.hermes/memory/session.md",
    "/Users/me/.claude/projects/repo-scope/memory/facts/current.md",
    "C:\\Users\\me\\.codex\\projects\\repo-scope\\memory\\facts\\current.md",
    "/Users/me/.hermes/workspaces/default/state/memories/session/item.md"
  ])("allows native host-agent private recall path %s", (path) => {
    expect(matchesMemoryPath(path)).toBe(false);
  });

  it("resolves traversal before applying the native recall allow-list", () => {
    expect(matchesMemoryPath("/repo/.claude/memory/../../MEMORY.md")).toBe(true);
  });

  it.each([
    "docs/memory-design.md",
    "memory.txt",
    ".claude/not-memory/session.md",
    "/repo/projects/repo-scope/memory/facts/current.md",
    "/repo/packages/cache/memories/session/item.md",
    "/repo/.claude-projects/repo-scope/memory/facts/current.md",
    "/repo/.codex/plugins/cache/not-memory/facts/current.md",
    // The discriminating case: tracked WORKSPACE source that merely lives under a
    // `.serai` cache ancestor. An unbounded wildcard made this a host memory root and
    // blocked edits to a checked-in Next.js route.
    "/repo/.serai/cache/fleets/f_0807/worktrees/wt_1/apps/web/app/app/memory/page.tsx",
    "/repo/.claude/worktrees/agent-a07/apps/web/app/app/memory/page.tsx",
    "/repo/.hermes/cache/checkouts/serai/packages/core/src/memory/index.ts",
    // Traversal must be resolved before matching, or the anchor is only apparent.
    "/repo/.claude/projects/repo-scope/../../../apps/web/app/memory/page.tsx"
  ])("allows ordinary path %s", (path) => {
    expect(matchesMemoryPath(path)).toBe(false);
  });

  it("resolves traversal back INTO an allowed native host recall root", () => {
    expect(matchesMemoryPath("/Users/me/apps/web/../../.claude/memory/facts/current.md")).toBe(false);
  });

  it("does not exempt a host-shaped memory directory nested inside a workspace", () => {
    expect(matchesMemoryPath("/repo/.claude/memory/facts/current.md")).toBe(true);
  });

  it("does not treat the anchor's own memory FILE as a memory root", () => {
    expect(matchesMemoryPath("/repo/.claude/memory")).toBe(false);
  });
});

describe("matchesSkillPath", () => {
  it.each([
    "/Users/me/.claude/skills/release/SKILL.md",
    "/Users/me/.agents/skills/serai-agent-bootstrap/references/hub.md",
    "/Users/me/.hermes/skills/local/SKILL.md",
    "/Users/me/.codex/skills/imagegen/SKILL.md",
    "/Users/me/.codex/plugins/cache/openai-curated/figma/skills/figma-use/SKILL.md",
    "/Users/me/.openclaw/workspace/skills/review/SKILL.md",
    "C:\\Users\\me\\.codex\\plugins\\cache\\x\\skills\\review\\SKILL.md"
  ])("flags governed skill path %s", (path) => {
    expect(matchesSkillPath(path)).toBe(true);
  });

  it.each([
    "/Users/me/.claude/skills",
    "/Users/me/.claude/skills/",
    "/Users/me/.codex/plugins/cache/openai/skills",
    "/Users/me/.codex/plugins/cache/openai/skills/",
    "packages/foo/skills/helper.ts",
    "docs/skills.md",
    "/tmp/.claude-skills-backup/release/SKILL.md",
    "/tmp/.agents/not-skills/release/SKILL.md",
    "/tmp/.codex/plugins/cache/openai/skillset/release/SKILL.md"
  ])("requires a known skill root plus a following segment for %s", (path) => {
    expect(matchesSkillPath(path)).toBe(false);
  });
});

// Issue 40 / D1: classification only. The active mode still owns enforcement;
// this matcher is not a filesystem sandbox or a yolo-posture override.
describe("durable agent credential path coverage", () => {
  it.each([
    ".serai/agent.json",
    "/home/test/.serai/agent.codex.json",
    "/home/test/.serai/agent.claude-code.json",
    "/home/test/.serai/agent.future-surface.json",
    "C:\\Users\\test\\.serai\\agent.codex.json",
    ".SERAI/AGENT.CODEX.JSON",
    ".serai/agent.codex.json.tmp",
    ".serai/agent.json.fixture-nonce.tmp",
    ".serai/agent.codex.json.bak",
    ".serai/cache/../agent.codex.json",
    "/home/test/.serai/./agent.json"
  ])("recognizes credential files, staging files and aliases: %s", (path) => {
    expect(matchesSecretPath(path)).toBe(true);
  });

  it.each([
    "agent.json",
    "docs/agent.codex.json",
    ".serai/agents.json",
    ".serai/agent-cache.json",
    "src/agent.ts",
    "config/../.env.example"
  ])("does not classify ordinary source or templates: %s", (path) => {
    expect(matchesSecretPath(path)).toBe(false);
  });

  it("normalizes traversal without relaxing an existing secret-path block", () => {
    expect(matchesSecretPath("/home/test/tmp/../.ssh/config")).toBe(true);
    expect(matchesSecretPath("/home/test/.ssh/../README.md")).toBe(true);
  });
});

// HUBREV-P7 / P0-16 (decision HUBREV-D5(b)): hook and hub wiring config files.
describe("matchesHarnessConfigPath", () => {
  it.each([
    ".claude/settings.json",
    ".claude/settings.local.json",
    ".claude/settings.team.json",
    "/repo/.claude/settings.json",
    "/Users/me/.claude/settings.json",
    "/home/me/.claude/settings.local.json",
    "~/.claude/settings.json",
    "C:\\Users\\me\\.claude\\settings.json",
    "/Users/me/.codex/config.toml",
    "~/.codex/config.toml",
    ".codex/config.toml",
    "/Users/me/.codex/hooks.json",
    ".codex/hooks.json",
    ".cursor/hooks.json",
    ".hermes/hooks.json",
    ".hermes/plugins/serai-hermes/hooks.json",
    ".flowly/hooks.json",
    ".openclaw/hooks.json",
    ".serai/config.json",
    "/repo/.serai/config.json",
    "/Users/me/.serai/config.json",
    ".claude/worktrees/lane-a/.claude/settings.json",
    ".serai/cache/fleets/f1/worktrees/w1/.serai/config.json"
  ])("flags harness config path %s", (path) => {
    expect(matchesHarnessConfigPath(path)).toBe(true);
  });

  it.each([
    ["upper case", ".CLAUDE/SETTINGS.JSON"],
    ["mixed case", ".Claude/Settings.Local.Json"],
    ["mixed-case codex", "/Users/me/.Codex/Config.TOML"],
    ["mixed-case binding", ".Serai/Config.json"],
    ["mixed-case hooks", ".CODEX/Hooks.Json"]
  ])("is case-insensitive (%s)", (_label, path) => {
    expect(matchesHarnessConfigPath(path)).toBe(true);
  });

  it.each([
    ["a hop into the directory", "src/../.claude/settings.json"],
    ["a hop inside the directory", ".claude/commands/../settings.json"],
    ["a hop out of a foreign interior", ".claude/skills/demo/../../settings.json"],
    ["a dot segment", ".codex/./config.toml"],
    ["leading parent hops", "../../.serai/config.json"],
    ["a hop inside a hooks layout", ".codex/a/b/c/../../../hooks.json"],
    ["a hop out of a worktree interior", ".claude/worktrees/../hooks.json"],
    ["backslash traversal", ".claude\\x\\..\\settings.json"],
    ["a doubled separator", ".claude//settings.json"],
    ["a trailing separator", ".serai/config.json/"]
  ])("resolves traversal before matching (%s)", (_label, path) => {
    expect(matchesHarnessConfigPath(path)).toBe(true);
  });

  it.each([
    "settings.json",
    "apps/web/settings.json",
    "config/settings.local.json",
    ".vscode/settings.json",
    ".claude/settings.json.bak",
    ".claude/settings",
    ".claude/settingsXjson",
    ".claude/keybindings.json",
    ".claude/commands/commit.md",
    ".claude/commands/settings.json",
    ".claude/agents/reviewer.md",
    ".claude/skills/demo/SKILL.md",
    ".claude/skills/demo/hooks.json",
    ".claude/worktrees/lane-a/hooks.json",
    ".claude/worktrees/lane-a/docs/hooks.json",
    "config.toml",
    "apps/x/config.toml",
    "supabase/config.toml",
    ".codex/config.toml.bak",
    ".codex/profiles/config.toml",
    ".codex/memories/note.md",
    ".codex/memories/hooks.json",
    ".codex/a/b/c/hooks.json",
    "hooks.json",
    "docs/hooks.json",
    "apps/web/hooks.json",
    "config.json",
    ".serai/cache/config.json",
    ".serai/cache/hook-state.json",
    ".serai/config.json.example",
    ".serai/config.jsonc",
    ".serai/agent.json",
    ".claude/../docs/settings.json",
    ".claude/settings.json/../notes.md",
    ".codex/../hooks.json",
    ".serai/../config.json",
    ""
  ])("leaves %s alone", (path) => {
    expect(matchesHarnessConfigPath(path)).toBe(false);
  });

  // Host files that carry MCP and hook wiring outside the first table: Claude Code's user-level
  // `~/.claude.json` (a file beside `.claude/`, not in it) and the Hermes and Flowly host configs.
  it.each([
    ["~/.claude.json", "claude-user-config"],
    ["/Users/me/.claude.json", "claude-user-config"],
    ["/home/me/.claude.json", "claude-user-config"],
    ["C:\\Users\\me\\.claude.json", "claude-user-config"],
    [".claude.json", "claude-user-config"],
    ["$HOME/.claude.json", "claude-user-config"],
    ["~/.hermes/config.yaml", "hermes-config"],
    ["/Users/me/.hermes/config.yaml", "hermes-config"],
    [".hermes/config.yaml", "hermes-config"],
    ["C:\\Users\\me\\.hermes\\config.yaml", "hermes-config"],
    ["~/.flowly/config.json", "flowly-config"],
    ["/Users/me/.flowly/config.json", "flowly-config"],
    [".flowly/config.json", "flowly-config"],
    // Case and traversal are handled like every other entry.
    ["/Users/me/.Claude.JSON", "claude-user-config"],
    ["~/.HERMES/Config.YAML", "hermes-config"],
    ["~/.Flowly/CONFIG.json", "flowly-config"],
    ["/Users/me/tmp/../.claude.json", "claude-user-config"],
    ["~/.claude/../.claude.json", "claude-user-config"],
    ["~/.hermes/plugins/../config.yaml", "hermes-config"],
    ["~/.flowly/./config.json", "flowly-config"],
    ["~/.flowly//config.json", "flowly-config"],
    ["~/.claude.json/", "claude-user-config"]
  ])("flags host wiring file %s as %s", (path, pathClass) => {
    expect(matchesHarnessConfigPath(path)).toBe(true);
    expect(harnessConfigPathClass(path)).toBe(pathClass);
  });

  it.each([
    // Not the file itself.
    "~/.claude.json.bak",
    "~/.claude.json.backup",
    "~/.claude.jsonc",
    "~/claude.json",
    "~/x.claude.json",
    "~/.claude.json/notes.md",
    "~/.claude.json/../notes.md",
    "~/.claudeXjson",
    // Other files in the Hermes and Flowly homes.
    "~/.hermes/config.yml",
    "~/.hermes/config.yaml.bak",
    "~/.hermes/config.json",
    "~/.hermes/SOUL.md",
    "~/.hermes/plugins/demo/config.yaml",
    "~/.hermes/profiles/work/config.yaml",
    "~/.hermes/../config.yaml",
    "~/.flowly/config.yaml",
    "~/.flowly/config.json.bak",
    "~/.flowly/active_profile",
    "~/.flowly/profiles/work/config.json",
    "~/.flowly/../config.json",
    // A relocated or profile home is not recognised by name.
    "/opt/hermes-home/config.yaml",
    "/srv/flowly/config.json",
    "/Users/me/hermes/config.yaml",
    "/Users/me/.config/flowly/config.json",
    // The same file names under unrelated directories.
    "config.yaml",
    "apps/web/config.yaml",
    ".cursor/config.json",
    ".openclaw/config.yaml",
    ".claude/config.json"
  ])("leaves %s alone", (path) => {
    expect(matchesHarnessConfigPath(path)).toBe(false);
    expect(harnessConfigPathClass(path)).toBeUndefined();
  });

  it("keeps every earlier class for the paths it already named", () => {
    expect(harnessConfigPathClass("~/.claude/settings.json")).toBe("claude-settings");
    expect(harnessConfigPathClass("~/.codex/config.toml")).toBe("codex-config");
    expect(harnessConfigPathClass(".serai/config.json")).toBe("serai-binding");
    expect(harnessConfigPathClass("~/.hermes/hooks.json")).toBe("surface-hooks");
    expect(harnessConfigPathClass("~/.flowly/hooks.json")).toBe("surface-hooks");
    expect(harnessConfigPathClass("~/.hermes/plugins/serai-hermes/hooks.json")).toBe("surface-hooks");
  });

  it("treats the Hermes and Flowly homes as wiring directories, and a file as no directory", () => {
    for (const directory of ["~/.hermes", "/Users/me/.flowly", ".HERMES", "~/.flowly/"]) {
      expect(isHarnessConfigDirectory(directory)).toBe(true);
    }
    // `~/.claude.json` is a file: the directory predicate has nothing to say about it, and the
    // directory above it (the home) is never reported.
    for (const directory of ["~/.claude.json", "~", "/Users/me", "/opt/hermes-home", "~/.hermes/profiles/work"]) {
      expect(isHarnessConfigDirectory(directory)).toBe(false);
    }
  });

  it("names the new classes in the closeout notice without printing a path", () => {
    const notice = renderHarnessConfigWriteNotice(
      [
        { id: "e1", workspaceId: "ws", sessionId: "s", decision: "allow", metadata: { harnessConfigWrite: true, harnessConfigPath: "~/.claude.json" } },
        { id: "e2", workspaceId: "ws", sessionId: "s", decision: "block", metadata: { harnessConfigWrite: true, harnessConfigPath: "[redacted]", harnessConfigPathClass: "hermes-config" } },
        { id: "e3", workspaceId: "ws", sessionId: "s", decision: "block", metadata: { harnessConfigWrite: true, harnessConfigPath: "~/.flowly/config.json" } }
      ],
      { workspaceId: "ws", sessionId: "s" }
    );
    expect(notice).toContain("Claude user config");
    expect(notice).toContain("Hermes config");
    expect(notice).toContain("Flowly config");
    expect(notice).not.toContain(".claude.json");
    expect(notice).not.toContain("config.yaml");
  });

  it("does not overlap the skill guard's territory", () => {
    for (const path of [".claude/skills/demo/SKILL.md", ".claude/skills/demo/hooks.json", ".codex/skills/demo/hooks.json"]) {
      expect(matchesSkillPath(path)).toBe(true);
      expect(matchesHarnessConfigPath(path)).toBe(false);
    }
  });
});
