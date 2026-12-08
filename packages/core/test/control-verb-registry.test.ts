import { describe, expect, it } from "vitest";
import {
  CONTROL_VERB_BOOTSTRAP_TOOLS,
  CONTROL_VERB_CLI_METADATA,
  CONTROL_VERB_HYDRATION_BY_MCP_TOOL,
  CONTROL_VERB_MCP_DOMAIN_MAP,
  CONTROL_VERBS,
  TOOL_ENRICHMENT_REQUEST_JSON_SCHEMA,
  deriveBootstrapToolNames,
  deriveCliControlVerbMetadata,
  deriveHydrationByMcpTool,
  deriveMcpToolDomainMap
} from "../src/registry/index.js";
import { hubStoreHydrationFacetNames } from "../src/store/hydration.js";
import { toolEnrichmentRequestFields } from "../src/enrichment-request-validation.js";
import { versionedResourceKinds } from "../src/versioning.js";

describe("control verb registry", () => {
  it("defines the smallest hub verb slice without duplicate names", () => {
    expect(CONTROL_VERBS.map((verb) => verb.name)).toEqual([
      "hub_session_start",
      "hub_invoke_tool",
      "hub_record_enrichment_feedback"
    ]);
    expect(new Set(CONTROL_VERBS.map((verb) => verb.name)).size).toBe(CONTROL_VERBS.length);
  });

  it("derives CLI metadata from the registry", () => {
    expect(CONTROL_VERB_CLI_METADATA).toEqual(deriveCliControlVerbMetadata(CONTROL_VERBS));
    expect(CONTROL_VERB_CLI_METADATA.map((entry) => entry.command)).toEqual([
      "session-start",
      "invoke-tool",
      "enrichment-feedback"
    ]);

    const cliNames = CONTROL_VERB_CLI_METADATA.flatMap((entry) => [entry.command, ...entry.aliases]);
    expect(new Set(cliNames).size).toBe(cliNames.length);
    expect(CONTROL_VERB_CLI_METADATA.find((entry) => entry.command === "invoke-tool")?.flags.tool?.required).toBe(true);
  });

  it("derives MCP metadata from the registry", () => {
    expect(CONTROL_VERB_MCP_DOMAIN_MAP).toEqual(deriveMcpToolDomainMap(CONTROL_VERBS));
    expect(CONTROL_VERB_MCP_DOMAIN_MAP).toEqual({
      hub_session_start: "context",
      hub_invoke_tool: "invocations",
      hub_record_enrichment_feedback: "invocations"
    });
  });

  it("derives bootstrap tools and hydration facets from the same specs", () => {
    expect(CONTROL_VERB_BOOTSTRAP_TOOLS).toEqual(deriveBootstrapToolNames(CONTROL_VERBS));
    expect(CONTROL_VERB_BOOTSTRAP_TOOLS).toEqual(["hub_session_start", "hub_invoke_tool"]);
    expect(CONTROL_VERB_HYDRATION_BY_MCP_TOOL).toEqual(deriveHydrationByMcpTool(CONTROL_VERBS));

    const validFacets = new Set<string>(hubStoreHydrationFacetNames);
    for (const [toolName, facets] of Object.entries(CONTROL_VERB_HYDRATION_BY_MCP_TOOL)) {
      expect(facets.length, `${toolName} should declare at least one hydration facet`).toBeGreaterThan(0);
      for (const facet of facets) {
        expect(validFacets.has(facet), `${toolName} declares unknown hydration facet ${facet}`).toBe(true);
      }
    }
  });

  it("advertises the same closed enrichment request contract as the runtime", () => {
    const invoke = CONTROL_VERBS.find((verb) => verb.name === "hub_invoke_tool");
    const enrichment = invoke?.inputSchema.properties?.enrichment;

    expect(enrichment).toBe(TOOL_ENRICHMENT_REQUEST_JSON_SCHEMA);
    expect(enrichment?.additionalProperties).toBe(false);
    expect(Object.keys(enrichment?.properties ?? {}).sort()).toEqual([...toolEnrichmentRequestFields].sort());
    expect(enrichment?.properties?.mode?.enum).toEqual(["off", "lean", "standard", "deep"]);
    expect(enrichment?.properties?.executePrewarm).toEqual({ type: "boolean" });
    expect(enrichment?.properties?.checkpointResourceKinds?.items?.enum).toEqual(versionedResourceKinds);
    expect(enrichment?.properties?.contextTokenBudget).toEqual({ type: "integer", minimum: 0 });
    expect(enrichment?.properties?.maxPrewarmTools).toEqual({ type: "integer", minimum: 0 });
    expect(enrichment?.properties?.paidPrewarmBudget).toEqual({ type: "integer", minimum: 0 });
  });
});
