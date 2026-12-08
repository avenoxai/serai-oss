import { describe, expect, it } from "vitest";
import { CONTROL_VERB_MCP_DOMAIN_MAP } from "@serai/core";
import {
  HUB_TOOL_DOMAIN_MAP,
  HUB_TOOL_DOMAINS,
  REGISTRY_SOURCED_CONTROL_VERBS,
  domainForTool
} from "../src/tool-domains.js";

// R10 surface-unification slice — parity guard.
//
// The MCP tool→domain map (apps/mcp-server/src/tool-domains.ts) now SOURCES the
// domain for the three R09 control verbs from the @serai/core control-verb
// registry (CONTROL_VERB_MCP_DOMAIN_MAP) instead of repeating a literal. This
// suite pins that the live map's entries for exactly those three verbs equal the
// registry-derived values, so any future drift between the registry and the
// surface is caught here. It also pins the pre-R10 byte-identical values so a
// silent behavior change (a verb landing in a different domain) fails loudly.

// The exact pre-R10 literals these three entries had in TOOLS_BY_DOMAIN. If the
// re-source ever changes a value, this is the canary.
const PRE_R10_LITERAL_DOMAINS: Record<string, string> = {
  hub_session_start: "context",
  hub_invoke_tool: "invocations",
  hub_record_enrichment_feedback: "invocations"
};

describe("tool-domains registry parity (R10 slice)", () => {
  it("re-sources exactly the three R09 control verbs", () => {
    expect([...REGISTRY_SOURCED_CONTROL_VERBS].sort()).toEqual(
      ["hub_invoke_tool", "hub_record_enrichment_feedback", "hub_session_start"]
    );
  });

  it.each(["hub_session_start", "hub_invoke_tool", "hub_record_enrichment_feedback"])(
    "live map domain for %s equals the registry-derived domain",
    (verb) => {
      const registryDomain = CONTROL_VERB_MCP_DOMAIN_MAP[verb];
      expect(registryDomain, `registry has no entry for ${verb}`).toBeDefined();
      expect(HUB_TOOL_DOMAIN_MAP[verb]).toBe(registryDomain);
      // domainForTool() is the runtime accessor surfaces actually call.
      expect(domainForTool(verb)).toBe(registryDomain);
    }
  );

  it("re-sourced values are byte-identical to the pre-R10 literals", () => {
    for (const [verb, expected] of Object.entries(PRE_R10_LITERAL_DOMAINS)) {
      expect(HUB_TOOL_DOMAIN_MAP[verb], `${verb} drifted from its pre-R10 literal`).toBe(expected);
    }
  });

  it("the full set of re-sourced entries matches the registry one-to-one", () => {
    const live: Record<string, string | undefined> = {};
    for (const verb of REGISTRY_SOURCED_CONTROL_VERBS) {
      live[verb] = HUB_TOOL_DOMAIN_MAP[verb];
    }
    const fromRegistry: Record<string, string | undefined> = {};
    for (const verb of REGISTRY_SOURCED_CONTROL_VERBS) {
      fromRegistry[verb] = CONTROL_VERB_MCP_DOMAIN_MAP[verb];
    }
    expect(live).toEqual(fromRegistry);
  });

  it("every re-sourced domain is a canonical surface domain token", () => {
    for (const verb of REGISTRY_SOURCED_CONTROL_VERBS) {
      expect(HUB_TOOL_DOMAINS).toContain(HUB_TOOL_DOMAIN_MAP[verb]);
    }
  });
});
