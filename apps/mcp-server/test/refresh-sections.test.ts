import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  HOOK_EVENT_NAMES,
  createDemoDataset,
  hubStoreHydrationFacetNames,
  hydrationSectionsForMcpTool,
  listToolsForContext
} from "@serai/core";
import { mcpToolRefreshSections } from "../src/refresh-sections.js";
import { hydrateOptionsForMcpTool } from "../src/server-context.js";

const sorted = (values: readonly string[]) => [...values].sort();

describe("mcpToolRefreshSections per-tool diets", () => {
  it("loads observed growth for lifecycle status without expanding the apply diet", () => {
    expect(mcpToolRefreshSections("hub_lifecycle_status")).toEqual([
      "kernel", "approvals", "receipts", "executionControl", "metrics"
    ]);
    expect(mcpToolRefreshSections("hub_lifecycle_apply")).not.toContain("metrics");
  });
  it("bounds session bootstrap hydration and requires only identity", () => {
    const options = hydrateOptionsForMcpTool("hub_session_start", {});
    expect(options).toMatchObject({
      sections: ["kernel"],
      requiredSections: ["kernel"],
      degradeOnError: true,
      quietDegrade: true,
      hydrationBudgetMs: 4_000
    });
  });
  it.each([
    ["hub_create_hub_token"],
    ["hub_identify_agent"],
    ["hub_list_agents"],
    ["hub_load_tools"]
  ])("%s reads identity/registry state from kernel alone", (tool) => {
    expect(mcpToolRefreshSections(tool)).toEqual(["kernel"]);
  });

  it.each([
    ["hub_request_approval"],
    ["hub_list_pending_approvals"],
    ["hub_find_receipt"],
    ["hub_record_receipt"],
    ["hub_record_enrichment_feedback"],
    ["hub_get_tuning"]
  ])("%s selects governance (receipt hash chain + approval idempotency need a fresh window)", (tool) => {
    expect(sorted(mcpToolRefreshSections(tool) ?? [])).toEqual(["governance", "kernel"]);
  });

  it("hub_simulate_policy resolves the catalog + trust posture without writing anything", () => {
    expect(sorted(mcpToolRefreshSections("hub_simulate_policy") ?? [])).toEqual([
      "capabilities",
      "governance",
      "kernel"
    ]);
  });

  it("hub_agent_heartbeat hydrates the pull-inbox sources (handoffs + tasks + war-room replay)", () => {
    expect(sorted(mcpToolRefreshSections("hub_agent_heartbeat") ?? [])).toEqual([
      "execution",
      "kernel",
      "knowledge"
    ]);
  });

  it.each([
    ["hub_list_tools", ["kernel", "capabilities", "resourceAudience"]],
    ["hub_get_active_mode", ["kernel", "capabilities", "host"]],
    ["hub_list_modes", ["kernel", "capabilities", "host"]],
    ["hub_list_extension_catalog", ["kernel", "capabilities"]],
    ["hub_check_extension_readiness", ["kernel", "capabilities"]],
    ["hub_acp_descriptor", ["kernel", "capabilities"]]
  ] as const)("%s uses its audited read-only tools-domain facet diet", (tool, expected) => {
    expect(mcpToolRefreshSections(tool)).toEqual(expected);
  });

  it("keeps resourceAudience load-bearing for hub_list_tools so seat-private tools stay hidden", () => {
    const dataset = createDemoDataset();
    dataset.tools.push({
      ...dataset.tools[0]!,
      id: "tool_private_to_another_seat",
      name: "private.other_seat_only"
    });
    dataset.resourceMarkings.push({
      id: "marking_private_other_seat_tool",
      workspaceId: "ws_demo",
      resourceKind: "tool",
      resourceId: "tool_private_to_another_seat",
      audience: "seat-private",
      seatOwnerId: "user_ayse",
      createdBy: "user_ayse",
      createdAt: "2026-08-31T00:00:00.000Z",
      updatedAt: "2026-08-31T00:00:00.000Z"
    });

    const visible = listToolsForContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_readonly",
      surface: "mcp"
    });

    expect(visible.length).toBeGreaterThan(0);
    expect(visible.map((tool) => tool.name)).not.toContain("private.other_seat_only");
    expect(mcpToolRefreshSections("hub_list_tools")).toContain("resourceAudience");
  });

  it.each([
    ["hub_session_start"],
    ["hub_get_context_frame"],
    ["hub_get_context"],
    ["hub_read_context_resource"]
  ])("%s scopes the wrapper to kernel — getContextAsync full-refreshes internally, so a full wrapper hydrate would double-pay", (tool) => {
    expect(mcpToolRefreshSections(tool)).toEqual(["kernel"]);
  });

  it("hub_invoke_tool uses the canonical core GOVERNED_TOOL diet shared with the HTTP tunnel", () => {
    expect(mcpToolRefreshSections("hub_invoke_tool")).toEqual(hydrationSectionsForMcpTool("hub_invoke_tool"));
    expect(mcpToolRefreshSections("hub_invoke_tool")).not.toBeUndefined();
  });

  it("hub_intake selects the storage dependencies of its requested face", () => {
    expect(mcpToolRefreshSections("hub_intake")).toEqual(["kernel", "scratchpad"]);
    expect(mcpToolRefreshSections("hub_intake", { face: "scratchpad" })).toEqual([
      "kernel",
      "scratchpad"
    ]);
    expect(mcpToolRefreshSections("hub_intake", { face: "tool-issue" })).toEqual([
      "kernel",
      "scratchpad"
    ]);
    expect(mcpToolRefreshSections("hub_intake", { face: "harness-report" })).toEqual([
      "kernel",
      "host",
      "receipts",
      "skills",
      "skillUsage"
    ]);
  });

  it("hub_resolve_crew_context gets a bounded context-shaped diet for its sync context read", () => {
    expect(mcpToolRefreshSections("hub_resolve_crew_context")).toContain("executionControl");
  });

  it("uses core's complete template lifecycle diet instead of the June capabilities-only diet", () => {
    for (const tool of [
      "hub_plan_agent_template_install",
      "hub_install_agent_template"
    ]) {
      expect(mcpToolRefreshSections(tool), tool).toEqual(hydrationSectionsForMcpTool(tool));
      expect(mcpToolRefreshSections(tool), tool).toEqual(expect.arrayContaining([
        "workspace",
        "documents",
        "goals",
        "skills",
        "operations",
        "execution",
        "host",
        "versionLedger"
      ]));
    }
  });

  it("an unknown or future tool fails safe to a bounded context-shaped diet", () => {
    for (const name of ["hub_tool_invented_next_quarter", ""]) {
      const diet = mcpToolRefreshSections(name);
      expect(diet).toContain("kernel");
      expect(diet).toContain("executionControl");
      expect(diet?.length).toBeLessThan(hubStoreHydrationFacetNames.length);
    }
  });

  it("returns a fresh array per call so callers cannot poison the diet", () => {
    const first = mcpToolRefreshSections("hub_find_receipt");
    first?.push("knowledge" as never);
    expect(mcpToolRefreshSections("hub_find_receipt")).toEqual(["kernel", "governance"]);
  });

  it("only emits facet names the store actually understands", () => {
    const tools = [
      "hub_create_hub_token",
      "hub_identify_agent",
      "hub_list_agents",
      "hub_load_tools",
      "hub_request_approval",
      "hub_list_pending_approvals",
      "hub_find_receipt",
      "hub_record_receipt",
      "hub_record_enrichment_feedback",
      "hub_simulate_policy",
      "hub_agent_heartbeat",
      "hub_invoke_tool",
      "hub_intake"
    ];
    for (const tool of tools) {
      for (const facet of mcpToolRefreshSections(tool) ?? []) {
        expect(hubStoreHydrationFacetNames).toContain(facet);
      }
    }
    for (const eventName of HOOK_EVENT_NAMES) {
      for (const facet of mcpToolRefreshSections("hub_hook_event", { eventName }) ?? []) {
        expect(hubStoreHydrationFacetNames).toContain(facet);
      }
    }
  });
});

describe("mcpToolRefreshSections hub_hook_event diets", () => {
  it.each([["PreToolUse"], ["PermissionRequest"], ["PostToolUse"]])(
    "%s scopes to the wire-classifier facets plus execution",
    (eventName) => {
      expect(sorted(mcpToolRefreshSections("hub_hook_event", { eventName }) ?? [])).toEqual([
        "capabilities",
        "execution",
        "governance",
        "host",
        "kernel"
      ]);
    }
  );

  it.each([["SubagentStart"], ["SubagentStop"]])("%s scopes to the lifecycle facets plus execution", (eventName) => {
    expect(sorted(mcpToolRefreshSections("hub_hook_event", { eventName }) ?? [])).toEqual([
      "execution",
      "governance",
      "host",
      "kernel"
    ]);
  });

  it("UserPromptSubmit scopes to prompt staleness, skill hints, and execution", () => {
    expect(sorted(mcpToolRefreshSections("hub_hook_event", { eventName: "UserPromptSubmit" }) ?? [])).toEqual([
      "execution",
      "governance",
      "host",
      "kernel",
      "knowledge"
    ]);
  });

  it.each([["SessionStart"], ["Stop"], ["PreCompact"], ["PostCompact"]])(
    "%s reuses core's bounded lifecycle diet and carries MCP execution state",
    (eventName) => {
      const diet = mcpToolRefreshSections("hub_hook_event", { eventName });
      expect(diet).toContain("kernel");
      expect(diet).toContain("execution");
      expect(diet?.length).toBeLessThan(hubStoreHydrationFacetNames.length);
    }
  );

  it.each([["Stop"], ["PreCompact"]])("%s excludes both Forge observation hydration modes", (eventName) => {
    const diet = mcpToolRefreshSections("hub_hook_event", { eventName });
    expect(diet).not.toContain("skillForgeObservationWindow");
    expect(diet).not.toContain("skillForgeObservations");
  });

  it("uses recent observations for Forge evaluation and full history for aggregation", () => {
    expect(mcpToolRefreshSections("hub_evaluate_skill_forge")).toContain("skillForgeObservationWindow");
    expect(mcpToolRefreshSections("hub_evaluate_skill_forge")).not.toContain("skillForgeObservations");
    expect(mcpToolRefreshSections("hub_run_skill_forge_aggregation")).toContain("skillForgeObservations");
    expect(mcpToolRefreshSections("hub_run_skill_forge_aggregation")).not.toContain("skillForgeObservationWindow");
  });

  it("an unrecognized or missing event name uses a bounded conservative hook diet", () => {
    for (const input of [{ eventName: "BrandNewEvent" }, {}, undefined]) {
      const diet = mcpToolRefreshSections("hub_hook_event", input);
      expect(diet).toContain("kernel");
      expect(diet).toContain("executionControl");
    }
  });

  it("covers every harness event name with a deliberate bounded tier", () => {
    const bounded: string[] = [];
    for (const eventName of HOOK_EVENT_NAMES) {
      if (mcpToolRefreshSections("hub_hook_event", { eventName })) bounded.push(eventName);
    }
    expect(sorted(bounded)).toEqual(sorted([...HOOK_EVENT_NAMES]));
  });

  it("every scoped hook diet carries execution: war-room idempotency/sequence read the in-memory window on this long-lived store", () => {
    for (const eventName of ["PreToolUse", "PermissionRequest", "PostToolUse", "SubagentStart", "SubagentStop", "UserPromptSubmit"]) {
      expect(mcpToolRefreshSections("hub_hook_event", { eventName })).toContain("execution");
    }
  });

  it("every scoped hook diet carries governance (hash-chained receipts) and host (harness posture)", () => {
    for (const eventName of ["PreToolUse", "PermissionRequest", "PostToolUse", "SubagentStart", "SubagentStop", "UserPromptSubmit"]) {
      const diet = mcpToolRefreshSections("hub_hook_event", { eventName });
      expect(diet).toContain("governance");
      expect(diet).toContain("host");
    }
  });
});

describe("registered MCP tool hydration-diet completeness", () => {
  it("gives every source-registered tool a non-full bounded diet", async () => {
    const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const sourceParts = [
      await readFile(resolve(appRoot, "src/server-context.ts"), "utf8"),
      ...await Promise.all(
        (await readdir(resolve(appRoot, "src/tools")))
          .filter((name) => name.endsWith(".ts"))
          .sort()
          .map((name) => readFile(resolve(appRoot, "src/tools", name), "utf8"))
      )
    ];
    const registered = new Set<string>();
    const matcher = /registerTool\(\s*"(hub_[a-zA-Z0-9_]+)"/g;
    // The shared public-operation adapter registers one MCP tool from a literal native name.
    const operationMatcher = /registerOperationTool\(\s*"hub\.((?:dataset|operation)_[a-z_]+)"/g;
    for (const source of sourceParts) {
      for (const match of source.matchAll(matcher)) registered.add(match[1]!);
      for (const match of source.matchAll(operationMatcher)) registered.add(`hub_${match[1]!}`);
    }
    expect(registered).toContain("hub_dataset_list");
    expect(registered.size).toBeGreaterThan(100);
    for (const toolName of registered) {
      const diet = mcpToolRefreshSections(toolName);
      expect(diet, `${toolName} fell through to a full refresh`).toBeDefined();
      expect(diet?.length, `${toolName} returned an empty diet`).toBeGreaterThan(0);
      expect(diet?.length, `${toolName} returned the canonical full-facet set`).toBeLessThan(hubStoreHydrationFacetNames.length);
      for (const facet of diet ?? []) expect(hubStoreHydrationFacetNames).toContain(facet);
    }
  });
});

describe("server-context hydration wiring (source contract)", () => {
  let serverContextSrc = "";
  beforeAll(async () => {
    const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    serverContextSrc = await readFile(resolve(appRoot, "src/server-context.ts"), "utf8");
  });

  it("passes the per-tool hydration options through the prepare path and both fallback hydrate sites", () => {
    const matches = serverContextSrc.match(/hydrateOptionsForMcpTool\(name, /g) ?? [];
    expect(matches.length).toBe(3);
  });

  it("installs core freshness while hydrateRuntimeStore preserves per-tool diets", () => {
    // W-36-20: the policy is installed inside the memoized getRuntimeStore() factory, so it is
    // applied exactly once to the one store this process builds.
    expect(serverContextSrc).toContain("store.setFreshnessPolicy(mcpFreshnessPolicyFromEnv(process.env))");
    // Keep per-tool options intact, and catch up a local primary only when a fresh
    // read was explicitly requested and the store has no refresh implementation.
    expect(serverContextSrc).toMatch(
      /const extras = getRuntimeStoreExtras\(\);\s*if \(extras\.refresh\) await extras\.refresh\(input, options\);\s*else if \(options\?\.forceFresh\) extras\.syncFromDisk\?\.\(\);/
    );
    expect(serverContextSrc).toContain("degradeOnError?: boolean");
    expect(serverContextSrc).toContain("requiredSections?: HubStoreHydrationFacetName[]");
    // Both the governed-tool path AND session-start degrade on a transient
    // non-essential facet (dogfood A1 follow-up); every other tool early-returns
    // the bare sections with no degrade.
    expect(serverContextSrc).toContain("DEGRADE_ON_TRANSIENT_REFRESH_TOOLS");
    expect(serverContextSrc).toContain('"hub_invoke_tool"');
    expect(serverContextSrc).toContain('"hub_session_start"');
    expect(serverContextSrc).toContain("if (!DEGRADE_ON_TRANSIENT_REFRESH_TOOLS.has(name)) return { sections };");
    expect(serverContextSrc).toContain("HUB_INVOKE_REQUIRED_REFRESH_SECTIONS");
  });

  it("leaves flush invalidation to the core table-accurate tracker", () => {
    // Six calls remain on the legacy/fallback lifecycle. The prepare/apply path adds
    // four deliberate sites: pre-prepare, sync settlement, mutation error, read error.
    expect(serverContextSrc.match(/flushRuntimeStore\(\)/g)).toHaveLength(10);
    expect(serverContextSrc).not.toContain("runtimeStoreWriteCursor");
    expect(serverContextSrc).not.toContain("invalidateAfterFlush(");
  });
});
