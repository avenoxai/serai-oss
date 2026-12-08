import { describe, expect, it } from "vitest";

// F-MCP-LAZY-DEFERRED-NOTFOUND regression. A deferred (non-bootstrap) tool has no
// registered loader entry until its domain module is imported via
// hub_load_tools(domain), so the stable tools/call dispatcher's getEntry(name)
// returns undefined pre-load. It used to throw a dead-end "Tool X not found",
// stranding a caller who was told (by ListTools / recommendedToolSets) that the
// tool exists. unavailableToolMessage now consults HUB_TOOL_DOMAIN_MAP on the
// missing-entry path too, so a known deferred tool always points at hub_load_tools.
describe("unavailableToolMessage (F-MCP-LAZY-DEFERRED-NOTFOUND)", () => {
  it("points a known deferred tool at hub_load_tools even when its entry is not registered yet", async () => {
    const { unavailableToolMessage } = await import("../src/server-context.js");
    const { HUB_TOOL_DOMAIN_MAP, BOOTSTRAP_TOOLS } = await import("../src/tool-domains.js");
    const name = "hub_get_memory_provider";
    const domain = HUB_TOOL_DOMAIN_MAP[name];
    // Guards: the fixture tool is a real deferred tool (mapped to a domain, not eager).
    expect(domain).toBeTruthy();
    expect(BOOTSTRAP_TOOLS.has(name)).toBe(false);

    // entryPresent=false is the reported bug scenario: the domain module is not loaded yet.
    const message = unavailableToolMessage(name, false);
    expect(message).toBe(`Tool ${name} is not loaded; call hub_load_tools with domain "${domain}" first.`);
    expect(message).not.toMatch(/not found/);
  });

  it("gives the same load hint for a registered-but-unloaded deferred tool", async () => {
    const { unavailableToolMessage } = await import("../src/server-context.js");
    const { HUB_TOOL_DOMAIN_MAP } = await import("../src/tool-domains.js");
    const name = "hub_get_memory_provider";
    const domain = HUB_TOOL_DOMAIN_MAP[name];
    expect(unavailableToolMessage(name, true)).toBe(
      `Tool ${name} is not loaded; call hub_load_tools with domain "${domain}" first.`
    );
  });

  it("still reports a genuinely unknown tool (absent from the domain map) as not found", async () => {
    const { unavailableToolMessage } = await import("../src/server-context.js");
    const { HUB_TOOL_DOMAIN_MAP } = await import("../src/tool-domains.js");
    const unknown = "hub_this_tool_does_not_exist";
    expect(HUB_TOOL_DOMAIN_MAP[unknown]).toBeUndefined();
    expect(unavailableToolMessage(unknown, false)).toBe(`Tool ${unknown} not found`);
  });
});
