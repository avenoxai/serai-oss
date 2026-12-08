import { describe, expect, it } from "vitest";
import {
  registeredToolEffects,
  toolEffectFor,
  toolSettlementPolicyFor
} from "../src/tool-effects.js";
import { HUB_TOOL_DOMAIN_MAP } from "../src/tool-domains.js";

describe("MCP tool effects", () => {
  it("classifies the complete registered tool surface", () => {
    const effects = registeredToolEffects();

    expect(Object.keys(effects).sort()).toEqual(Object.keys(HUB_TOOL_DOMAIN_MAP).sort());
    expect(Object.values(effects).every((effect) => effect === "read" || effect === "mutate")).toBe(true);
  });

  it("opts only store-pure reads in and defaults unknown tools to mutate", () => {
    expect(toolEffectFor("hub_list_tools")).toBe("read");
    expect(toolEffectFor("hub_invoke_tool")).toBe("mutate");
    expect(toolEffectFor("hub_future_unregistered_tool")).toBe("mutate");
  });

  it("keeps template inspection and planning read-only while imports and installs flush", () => {
    for (const tool of [
      "hub_list_agent_templates",
      "hub_show_agent_template",
      "hub_plan_agent_template_install",
      "hub_template_status"
    ]) {
      expect(toolEffectFor(tool), tool).toBe("read");
    }
    expect(toolEffectFor("hub_import_agent_template")).toBe("mutate");
    expect(toolEffectFor("hub_install_agent_template")).toBe("mutate");
  });

  it.each([
    "hub_get_agent_first_contract",
    "hub_get_context",
    "hub_get_context_frame",
    "hub_get_memory_provider",
    "hub_skill_get",
    "hub_get_soul_context",
    "hub_resolve_crew_context"
  ])("keeps receipt- or evidence-producing read tool %s on the durable store", (toolName) => {
    expect(toolEffectFor(toolName)).toBe("mutate");
  });

  it("keeps synchronous settlement only for side-effect and receipt gates", () => {
    expect(toolSettlementPolicyFor("hub_invoke_tool")).toBe("sync");
    expect(toolSettlementPolicyFor("hub_request_approval")).toBe("sync");
    expect(toolSettlementPolicyFor("hub_record_receipt")).toBe("sync");
    expect(toolSettlementPolicyFor("hub_hook_event")).toBe("sync");
    expect(toolSettlementPolicyFor("hub_create_document")).toBe("deferred");
    expect(toolSettlementPolicyFor("hub_get_context_frame")).toBe("deferred");
  });
});
