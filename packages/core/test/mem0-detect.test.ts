import { describe, expect, it } from "vitest";
import { detectMem0Signals, type Mem0DetectionProbes } from "../src/mem0-detect.js";

describe("detectMem0Signals", () => {
  it("returns 'none' with a bootstrap recommendation for empty probes", () => {
    const result = detectMem0Signals({});
    expect(result.verdict).toBe("none");
    expect(result.connected).toBe(false);
    expect(result.signals).toEqual([]);
    expect(result.recommendedCommand).toBe("hub mem0-bootstrap");
    expect(result.recommendedAction).toMatch(/bootstrap a fresh/i);
  });

  it("treats an env MEM0_API_KEY as a STRONG signal → connect existing", () => {
    const result = detectMem0Signals({ envKeys: ["MEM0_API_KEY"] });
    expect(result.verdict).toBe("strong");
    expect(result.signals).toContainEqual({ kind: "env", name: "MEM0_API_KEY", present: true });
    expect(result.recommendedCommand).toBe("hub mem0-bootstrap --mem0UserId <your-mem0-user-id>");
  });

  it("treats a mem0 MCP server as a STRONG signal", () => {
    const result = detectMem0Signals({
      mcpServers: [{ client: "claude-code", serverName: "mem0", url: "https://mcp.mem0.ai/mcp/", tokenEnvVar: "MEM0_API_KEY" }]
    });
    expect(result.verdict).toBe("strong");
    expect(result.signals).toContainEqual({
      kind: "mcp-config",
      client: "claude-code",
      serverName: "mem0",
      url: "https://mcp.mem0.ai/mcp/",
      tokenEnvVar: "MEM0_API_KEY"
    });
  });

  it("treats a present config file alone as a WEAK signal", () => {
    const result = detectMem0Signals({
      configFiles: [{ path: "~/.mem0/config.json", present: true, keys: ["default_user_id", "api_version"] }]
    });
    expect(result.verdict).toBe("weak");
    expect(result.signals).toContainEqual({ kind: "config-file", path: "~/.mem0/config.json", present: true, keys: ["default_user_id", "api_version"] });
    expect(result.recommendedAction).toMatch(/unproven/i);
  });

  it("treats the CLI alone as WEAK and records its version", () => {
    const result = detectMem0Signals({ cli: { installed: true, version: "1.2.3" } });
    expect(result.verdict).toBe("weak");
    expect(result.signals).toContainEqual({ kind: "cli", command: "mem0", installed: true, version: "1.2.3" });
  });

  it("an absent config file contributes no signal", () => {
    const result = detectMem0Signals({ configFiles: [{ path: "~/.mem0/config.json", present: false }] });
    expect(result.signals).toEqual([]);
    expect(result.verdict).toBe("none");
  });

  it("alreadyConnected overrides everything to 'connected' → recommend import", () => {
    const result = detectMem0Signals({ envKeys: ["MEM0_API_KEY"] }, { alreadyConnected: true });
    expect(result.verdict).toBe("connected");
    expect(result.connected).toBe(true);
    expect(result.recommendedCommand).toMatch(/^hub mem0-import /);
    expect(result.recommendedAction).toMatch(/already has a mem0 connection/i);
  });

  it("surfaces a mem0UserId (an identifier, not a secret)", () => {
    const result = detectMem0Signals({ mem0UserId: "mem0-abc123" });
    expect(result.mem0UserId).toBe("mem0-abc123");
  });

  // Defensive redaction — the contract is "never emit a raw key", even if the host mistakenly
  // passes key-shaped material in a probe field.
  describe("redaction (never leaks a key-shaped token)", () => {
    it("redacts a key-shaped config-file key name", () => {
      const result = detectMem0Signals({
        configFiles: [{ path: "~/.config/mem0/env", present: true, keys: ["MEM0_API_KEY", "m0-livekey1234567890abcdef"] }]
      });
      const file = result.signals.find((s) => s.kind === "config-file");
      expect(file).toBeDefined();
      if (file?.kind === "config-file") {
        expect(file.keys).toContain("MEM0_API_KEY"); // a real NAME survives (not key-shaped)
        expect(file.keys).toContain("[redacted]"); // a key-shaped VALUE is scrubbed
        expect(file.keys.join(" ")).not.toContain("m0-livekey1234567890abcdef");
      }
    });

    it("redacts a key-shaped mem0UserId / mcp url", () => {
      const result = detectMem0Signals({
        mem0UserId: "m0-secrettoken1234567890",
        mcpServers: [{ client: "codex", serverName: "mem0", url: "sk-abcdef1234567890leak" }]
      });
      expect(result.mem0UserId).toBe("[redacted]");
      const mcp = result.signals.find((s) => s.kind === "mcp-config");
      if (mcp?.kind === "mcp-config") expect(mcp.url).toBe("[redacted]");
    });

    it("redacts credential material embedded in MCP URLs", () => {
      const result = detectMem0Signals({
        mcpServers: [
          {
            client: "codex",
            serverName: "mem0",
            url: "https://user:plainpassword@mcp.mem0.ai/mcp/?api_key=plainsecret123456789&ok=visible"
          }
        ]
      });
      const mcp = result.signals.find((s) => s.kind === "mcp-config");
      expect(mcp?.kind).toBe("mcp-config");
      if (mcp?.kind === "mcp-config") {
        expect(mcp.url).toBe("https://[redacted]:[redacted]@mcp.mem0.ai/mcp/?api_key=[redacted]&ok=visible");
        expect(JSON.stringify(result)).not.toContain("plainsecret123456789");
        expect(JSON.stringify(result)).not.toContain("plainpassword");
      }
    });

    it("never lets a key-shaped token appear anywhere in the serialized result", () => {
      const probes: Mem0DetectionProbes = {
        envKeys: ["MEM0_API_KEY"],
        mem0UserId: "m0-deadbeef1234567890",
        configFiles: [{ path: "~/.mem0/config.json", present: true, keys: ["api_key_is_m0-live9876543210xyz"] }]
      };
      const serialized = JSON.stringify(detectMem0Signals(probes));
      expect(serialized).not.toMatch(/m0-[A-Za-z0-9]{12,}/);
      expect(serialized).not.toMatch(/sk-[A-Za-z0-9]{12,}/);
    });
  });
});
