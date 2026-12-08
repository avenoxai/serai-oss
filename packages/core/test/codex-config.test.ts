import { describe, expect, it } from "vitest";
import { parseCodexConfig } from "../src/codex-config.js";

describe("parseCodexConfig", () => {
  it("parses [[skills.config]] arrays-of-tables and exposes the enabled subset", () => {
    const toml = [
      '[[skills.config]]',
      'path = "/Users/x/.codex/skills/alpha/SKILL.md"',
      'enabled = true',
      '',
      '[[skills.config]]',
      'path = "/Users/x/.claude/skills/beta/SKILL.md"',
      'enabled = false'
    ].join("\n");
    const parsed = parseCodexConfig(toml);
    expect(parsed.skillsConfig).toEqual([
      { path: "/Users/x/.codex/skills/alpha/SKILL.md", enabled: true },
      { path: "/Users/x/.claude/skills/beta/SKILL.md", enabled: false }
    ]);
    const enabled = parsed.skillsConfig.filter((entry) => entry.enabled).map((entry) => entry.path);
    expect(enabled).toEqual(["/Users/x/.codex/skills/alpha/SKILL.md"]);
  });

  it("decodes inline args arrays as string[] (not the raw string)", () => {
    const toml = [
      '[mcp_servers.serai]',
      'command = "pnpm"',
      'args = ["--filter", "@serai/mcp-server", "dev"]'
    ].join("\n");
    const parsed = parseCodexConfig(toml);
    expect(parsed.mcpServers.serai?.command).toBe("pnpm");
    expect(parsed.mcpServers.serai?.args).toEqual(["--filter", "@serai/mcp-server", "dev"]);
  });

  it("nests a dotted [mcp_servers.x.env] subtable and exposes the env keys", () => {
    const toml = [
      '[mcp_servers.brave]',
      'command = "npx"',
      '',
      '[mcp_servers.brave.env]',
      'BRAVE_API_KEY = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"'
    ].join("\n");
    const parsed = parseCodexConfig(toml);
    expect(parsed.mcpServers.brave?.env).toBeDefined();
    expect(Object.keys(parsed.mcpServers.brave?.env ?? {})).toEqual(["BRAVE_API_KEY"]);
  });

  it("maps an inline http_headers table to headers", () => {
    const toml = [
      '[mcp_servers.examplemcp]',
      'url = "https://mcp.example.com"',
      'http_headers = { Authorization = "bearer FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" }'
    ].join("\n");
    const parsed = parseCodexConfig(toml);
    expect(parsed.mcpServers.examplemcp?.url).toBe("https://mcp.example.com");
    expect(Object.keys(parsed.mcpServers.examplemcp?.headers ?? {})).toEqual(["Authorization"]);
  });

  it("is lenient: a malformed config returns empty structured sets, never throws", () => {
    const toml = '[mcp_servers.broken\ncommand = "x"\n[[skills.config\npath = ';
    expect(() => parseCodexConfig(toml)).not.toThrow();
    const parsed = parseCodexConfig(toml);
    expect(parsed.mcpServers).toBeDefined();
    expect(parsed.skillsConfig).toEqual([]);
  });

  it("ignores comments outside quotes but keeps # inside quoted values", () => {
    const toml = [
      '[mcp_servers.x]   # trailing comment',
      'command = "node"  # run node',
      'url = "https://h.example/#frag"'
    ].join("\n");
    const parsed = parseCodexConfig(toml);
    expect(parsed.mcpServers.x?.command).toBe("node");
    expect(parsed.mcpServers.x?.url).toBe("https://h.example/#frag");
  });
});
