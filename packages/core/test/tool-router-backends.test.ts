import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deriveExecutorBackendStatuses,
  isManagedSandboxBackend,
  notImplementedBackends,
  resolveExecutorBackend,
  toolExecutorBackends
} from "../src/tool-router/backends.js";
import type { ToolExecutorBackend } from "../src/types.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("tool-router backend status derivation", () => {
  it("keeps managed sandboxes not implemented and defaults local/composio execution off", () => {
    vi.stubEnv("SERAI_LOCAL_MCP_ENABLED", "");
    vi.stubEnv("SERAI_COMPOSIO_EXECUTION_ENABLED", "");
    vi.stubEnv("SERAI_COMPOSIO_API_KEY", "");
    vi.stubEnv("COMPOSIO_API_KEY", "");

    const statuses = deriveExecutorBackendStatuses();

    expect(toolExecutorBackends).toEqual([
      "direct",
      "local-mcp",
      "host-command",
      "composio",
      "cloudflare-sandbox",
      "daytona",
      "modal",
      "vercel"
    ]);
    expect(statuses.direct).toEqual({ status: "live" });
    expect(statuses["local-mcp"]).toEqual({ status: "flagged_off", featureFlag: "SERAI_LOCAL_MCP_ENABLED" });
    expect(statuses["host-command"]).toEqual({ status: "flagged_off", featureFlag: "SERAI_HOST_COMMAND_ENABLED" });
    expect(statuses.composio).toEqual({ status: "flagged_off", featureFlag: "SERAI_COMPOSIO_EXECUTION_ENABLED" });
    for (const backend of notImplementedBackends) {
      expect(statuses[backend]).toEqual({ status: "not_implemented" });
      expect(isManagedSandboxBackend(backend)).toBe(true);
    }
    expect(isManagedSandboxBackend("direct")).toBe(false);
  });

  it.each([
    "MCP tool catalog",
    "MCP HTTP context frame",
    "MCP HTTP session start",
    "MCP stdio context frame",
    "MCP stdio session start",
    "web extensions dashboard"
  ])("marks host-command live for the %s production shape only with the process gate, workspace grant, and runtime adapter", () => {
    vi.stubEnv("SERAI_HOST_COMMAND_ENABLED", "1");
    const adapter = {
      hostId: async () => "host-test",
      normalize: async () => { throw new Error("unused"); },
      executeClaimed: async () => { throw new Error("must never run in status derivation"); }
    };
    expect(deriveExecutorBackendStatuses({ hostCommandAdapter: adapter, allowHostExecution: true })["host-command"])
      .toEqual({ status: "live" });
    expect(deriveExecutorBackendStatuses({ hostCommandAdapter: adapter, allowHostExecution: false })["host-command"]?.status)
      .toBe("flagged_off");
    expect(deriveExecutorBackendStatuses({ allowHostExecution: true })["host-command"]?.status)
      .toBe("flagged_off");
    vi.stubEnv("SERAI_HOST_COMMAND_ENABLED", "0");
    expect(deriveExecutorBackendStatuses({ hostCommandAdapter: adapter, allowHostExecution: true })["host-command"]?.status)
      .toBe("flagged_off");
  });

  it("marks local MCP live only when its host execution signal allows it", () => {
    vi.stubEnv("SERAI_LOCAL_MCP_ENABLED", "1");
    expect(deriveExecutorBackendStatuses()["local-mcp"]).toEqual({ status: "live" });
  });

  // RDM1001-34: Composio is live only where an adapter can actually execute. No host builds a
  // Composio adapter without an API key, so SERAI_COMPOSIO_EXECUTION_ENABLED=1 alone used to report
  // a backend that could not run. composioAdapterAvailable lets a host state the truth directly
  // (the stdio MCP host knows whether it built one; the HTTP tunnel and the web process never do).
  const fakeKey = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
  const LIVE = { status: "live" };
  const OFF = { status: "flagged_off", featureFlag: "SERAI_COMPOSIO_EXECUTION_ENABLED" };
  it.each<[string, string, string, string, boolean | undefined, typeof LIVE | typeof OFF]>([
    // enabled flag, SERAI_COMPOSIO_API_KEY, COMPOSIO_API_KEY, composioAdapterAvailable, expected
    ["nothing configured", "", "", "", undefined, OFF],
    ["the enable flag alone (no key, so no adapter)", "1", "", "", undefined, OFF],
    ["a SERAI_ key with no host statement", "", fakeKey, "", undefined, LIVE],
    ["a COMPOSIO_ key with no host statement", "", "", fakeKey, undefined, LIVE],
    ["the enable flag and a key", "1", fakeKey, "", undefined, LIVE],
    ["a key the host says it has no adapter for", "", fakeKey, "", false, OFF],
    ["the enable flag, a key, and no adapter", "1", fakeKey, "", false, OFF],
    ["a host-reported adapter with no key in this env", "", "", "", true, LIVE],
    ["the disable flag beats a key", "0", fakeKey, fakeKey, undefined, OFF],
    ["the disable flag beats a host-reported adapter", "0", fakeKey, "", true, OFF]
  ])("composio with %s", (_label, enabled, seraiKey, composioKey, composioAdapterAvailable, expected) => {
    vi.stubEnv("SERAI_COMPOSIO_EXECUTION_ENABLED", enabled);
    vi.stubEnv("SERAI_COMPOSIO_API_KEY", seraiKey);
    vi.stubEnv("COMPOSIO_API_KEY", composioKey);
    const options = composioAdapterAvailable === undefined ? {} : { composioAdapterAvailable };
    expect(deriveExecutorBackendStatuses(options).composio).toEqual(expected);
  });
});

describe("resolveExecutorBackend", () => {
  it.each<[string, Parameters<typeof resolveExecutorBackend>[0], ToolExecutorBackend | undefined, ToolExecutorBackend]>([
    ["explicit override wins", { provider: "mcp", executorBackend: "composio" }, "daytona", "daytona"],
    ["catalog executor wins over provider default", { provider: "mcp", executorBackend: "cloudflare-sandbox" }, undefined, "cloudflare-sandbox"],
    ["composio provider defaults to composio", { provider: "composio" }, undefined, "composio"],
    ["mcp provider defaults to local MCP", { provider: "mcp" }, undefined, "local-mcp"],
    ["unknown provider falls back to direct", { provider: "native" }, undefined, "direct"],
    ["missing tool falls back to direct", undefined, undefined, "direct"]
  ])("%s", (_name, tool, override, expected) => {
    expect(resolveExecutorBackend(tool, override)).toBe(expected);
  });
});
