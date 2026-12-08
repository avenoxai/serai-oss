import { describe, expect, it } from "vitest";
import {
  HUB_MCP_TOOL_NAMES,
  HUB_MCP_TOOL_NAMES_OUTSIDE_DOMAIN_REGISTRY,
  HUB_TOOL_DOMAIN_MAP as CORE_HUB_TOOL_DOMAIN_MAP,
  analyzeSkillStaleness
} from "@serai/core";

// DEC0924-C-NEW-1 drift guard. The skill doctor's `missing-tool` check runs in core, where the
// scheduled gardener calls it from the web runtime, and core cannot import this app. So core keeps
// the hub_* names this server answers (HUB_MCP_TOOL_NAMES), and this suite pins that list to the
// server's LIVE registry: every domain module registered, plus the dispatch-only alias table.
// Adding, renaming or retiring an MCP tool fails here until core follows, so a new tool can never
// again read as a stale reference in a skill body, and a retired one can never hide one.

process.env.SERAI_RUNTIME_MODE = "demo";
process.env.SERAI_STORE_PATH = "";
process.env.SUPABASE_URL = "";
process.env.NEXT_PUBLIC_SUPABASE_URL = "";
process.env.SUPABASE_SERVICE_ROLE_KEY = "";

const { deprecatedToolAliasNames, toolLoader } = await import("../src/server-context.js");
const { HUB_TOOL_DOMAINS, HUB_TOOL_DOMAIN_MAP } = await import("../src/tool-domains.js");
const { ensureDomainModule } = await import("../src/domain-modules.js");

// `proxies` is hydrated from the live catalog and has no module or static hub_* name.
for (const domain of HUB_TOOL_DOMAINS) {
  if (domain === "proxies") continue;
  await ensureDomainModule(domain);
}

const registeredToolNames = [...new Set([
  ...Object.keys(HUB_TOOL_DOMAIN_MAP),
  ...toolLoader.staticNames().filter((name) => name.startsWith("hub_"))
])].sort();
const aliasNames = deprecatedToolAliasNames();
const answeredNames = [...new Set([...registeredToolNames, ...aliasNames])].sort();

function skillCiting(name: string) {
  return {
    id: "skill_mcp_contract_parity",
    draftContent: `# Parity fixture\n\nCall ${name} before editing.`,
    description: "Parity fixture.",
    triggerReason: "Parity fixture.",
    evidence: {}
  };
}

describe("HUB_MCP_TOOL_NAMES ↔ the MCP server's live registry", () => {
  it("loaded a non-trivial registry and alias table (guard against a vacuous pass)", () => {
    expect(registeredToolNames.length).toBeGreaterThan(150);
    expect(registeredToolNames).toEqual(expect.arrayContaining(["hub_invoke_tool", "hub_session_start", "hub_skill"]));
    expect(aliasNames).toEqual(expect.arrayContaining(["hub_get_skill", "hub_use_skill"]));
  });

  it("names every tool and alias the server answers, and nothing it does not", () => {
    const core = new Set<string>(HUB_MCP_TOOL_NAMES);
    const live = new Set(answeredNames);
    const missingFromCore = answeredNames.filter((name) => !core.has(name));
    const phantomInCore = [...core].filter((name) => !live.has(name)).sort();
    expect(
      missingFromCore,
      "Registered on the MCP server but unknown to core, so the skill doctor reports it as a missing tool. " +
        "Add it to HUB_TOOL_NAMES_BY_DOMAIN or HUB_MCP_TOOL_NAMES_OUTSIDE_DOMAIN_REGISTRY in packages/core/src/registry/control-verbs.ts"
    ).toEqual([]);
    expect(
      phantomInCore,
      "Known to core but no longer answered by the MCP server, so the doctor would hide a stale reference. Remove it from core"
    ).toEqual([]);
  });

  it("keeps the outside-the-domain-registry list disjoint from the domain registry", () => {
    const overlap = HUB_MCP_TOOL_NAMES_OUTSIDE_DOMAIN_REGISTRY.filter((name) => Object.hasOwn(CORE_HUB_TOOL_DOMAIN_MAP, name));
    expect(overlap, "Already modeled by HUB_TOOL_NAMES_BY_DOMAIN; drop it from the outside list").toEqual([]);
    expect(new Set(HUB_MCP_TOOL_NAMES_OUTSIDE_DOMAIN_REGISTRY).size).toBe(HUB_MCP_TOOL_NAMES_OUTSIDE_DOMAIN_REGISTRY.length);
  });

  it("assigns every live tool in a core-owned domain to that same capability-card domain", () => {
    const coreDomains = new Set<string | undefined>(Object.values(CORE_HUB_TOOL_DOMAIN_MAP));
    const drift = Object.entries(HUB_TOOL_DOMAIN_MAP)
      .filter(([, domain]) => coreDomains.has(domain))
      .filter(([name, domain]) => CORE_HUB_TOOL_DOMAIN_MAP[name] !== domain)
      .map(([name, domain]) => ({ name, expected: domain, actual: CORE_HUB_TOOL_DOMAIN_MAP[name] }));

    expect(drift).toEqual([]);
  });

  it("lets a skill cite any name the server answers without a missing-tool finding, even with an empty catalog", () => {
    const flagged = answeredNames.filter((name) =>
      analyzeSkillStaleness({ skill: skillCiting(name), toolNames: [] }).some((finding) => finding.kind === "missing-tool")
    );
    expect(flagged).toEqual([]);
  });

  it("still flags a hub_ name the server does not answer", () => {
    expect(answeredNames).not.toContain("hub_fake_tool");
    expect(analyzeSkillStaleness({ skill: skillCiting("hub_fake_tool"), toolNames: [] })).toEqual([
      { skillId: "skill_mcp_contract_parity", kind: "missing-tool", detail: "hub_fake_tool", evidence: "hub_fake_tool" }
    ]);
  });
});
