import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLI_DISPATCH_REQUIRED_REFRESH_SECTIONS,
  StoreHydrationError,
  InMemoryHubStore,
  cliDispatchHydrationOptions,
  hubStoreHydrationFacetNames,
  retryTransientHydration,
  hydrationErrorPayload,
  hydrationSectionsForCliCommand,
  hydrationSectionsForContextRead,
  hydrationSectionsForHookEvent,
  hydrationSectionsForMcpTool,
  tableFromSelectError,
  transientHydrationRetryDelayMs,
  transientHydrationRetryOptionsForOperation,
  type HubStoreHydrationFacetName,
  type RefreshableHydrationStore
} from "../src/store.js";
import { SKILL_CANDIDATE_HYDRATION_COLUMNS } from "../src/supabase/refresh.js";
import { contextCollectionForHydrationTable } from "../src/store/hydration.js";
import { createDemoDataset } from "../src/fixtures.js";
import { resolveToolAccessForActor } from "../src/context/tools.js";
import { validateApprovalForTool } from "../src/approvals.js";
import { resolveShareTarget } from "../src/sharing.js";
import { sha256 } from "../src/receipt.js";
import { computeDelegationWatchSignal } from "../src/delegation-watch.js";
import { delegateTaskOnStore } from "../src/delegation.js";
import type { ApprovalRequest, DocumentRecord, HubDataset, ShareableResourceKind } from "../src/types.js";

describe("operation-scoped store hydration", () => {
  const supabaseRefreshSource = readFileSync(new URL("../src/supabase/refresh.ts", import.meta.url), "utf8");
  const supabaseStoreSource = readFileSync(new URL("../src/supabase-store.ts", import.meta.url), "utf8");
  const delegationAtomicMigrationSource = readFileSync(
    new URL("../../../supabase/migrations/20260618000300_delegation_dispatch_atomic_rpc.sql", import.meta.url),
    "utf8"
  );

  it("maps document-create to document write facets without unrelated hot collections", () => {
    const facets = hydrationSectionsForCliCommand("document-create");

    expect(facets).toEqual(["kernel", "documents", "receipts", "versionLedger", "resourceAudience", "workspace"]);
    expect(facets).not.toContain("execution");
    expect(facets).not.toContain("skillUsage");
    expect(facets).not.toContain("approvals");
  });

  it("maps approval operations away from document collections", () => {
    const facets = hydrationSectionsForCliCommand("approval");

    expect(facets).toEqual(["kernel", "approvals", "receipts", "capabilities", "policy"]);
    expect(facets).not.toContain("documents");
    expect(facets).not.toContain("knowledge");
  });

  it.each([
    // executionControl, not the wide `execution` alias: brief reads the task, its delegation
    // record and its skill pointers, never run_events/war_room_events.
    ["task:brief", ["kernel", "executionControl", "skills"]],
    ["task:messages", ["kernel", "executionControl"]],
    ["task:claims-widen", ["kernel", "executionControl", "receipts"]],
    ["fleet:plan", ["kernel"]],
    // Regression 2026-07-25: these three carried `receipts`, so every delegation write
    // hydrated tool_call_receipts (71,945 rows / 129 MB) inside the 1500ms default
    // SERAI_SUPABASE_TIMEOUT_MS and `fleet launch` failed deterministically as
    // backend_unavailable. They mint receipts but never scan the ledger — the chain head is a
    // keyed read and the snapshot reads are point lookups refresh.ts keyed-preloads.
    ["delegate", ["kernel", "executionControl", "approvals", "capabilities", "tuning"]],
    ["delegate-batch", ["kernel", "executionControl", "approvals", "capabilities", "tuning"]],
    ["fleet:launch", ["kernel", "executionControl", "approvals", "capabilities", "tuning"]],
    ["fleet:status", ["kernel", "execution"]],
    ["task:watch", ["kernel", "execution"]],
    ["task:note", ["kernel"]],
    ["bench-l2:promotion-record", ["kernel"]],
    ["bench-l2-promotion-record", ["kernel"]],
    ["lane:env", ["kernel", "execution"]],
    ["lane:note", ["kernel", "execution", "receipts"]],
    // Regression 2026-07-03: reap had NO diet entry, so the CLI fell back to full-workspace
    // hydration and timed out live before the governed abandon lane could even dry-run.
    ["runs:reap", ["kernel", "execution", "receipts"]],
    ["hook-stop", ["kernel", "skills", "skillUsage", "goals", "memory", "receipts", "host", "worklog", "execution"]],
    ["hook-precompact", ["kernel", "skills", "skillUsage", "goals", "memory", "receipts", "host", "worklog", "execution"]],
    // Regression 2026-07-07: `worklog` shipped on EXECUTION_READ (kernel+execution), which never
    // hydrates the worklog collection — reads listed 0 entries against a populated live table.
    ["worklog", ["kernel", "worklog"]],
    ["log", ["kernel", "worklog"]],
    ["skill-forge", ["kernel", "skills", "skillForgeObservationWindow", "skillUsage", "goals", "memory", "receipts"]],
    ["skill-forge-aggregate", ["kernel", "skills", "skillForgeObservations", "skillUsage", "goals", "memory", "receipts"]],
    ["gardener-run", ["kernel", "skills", "skillForgeObservations", "skillUsage", "goals", "memory", "receipts"]],
    ["vault-sync", ["kernel", "documents", "receipts", "versionLedger", "resourceAudience", "workspace"]],
    ["secret", ["kernel", "receipts", "encryption"]],
    ["sync-skills", ["kernel", "skills", "skillUsage", "receipts", "encryption"]]
  ] as const)("maps %s to its declared facet diet", (command, expected) => {
    expect(hydrationSectionsForCliCommand(command)).toEqual([...expected]);
  });

  it.each([
    ["schedules:list", "schedules-list"],
    ["schedules:create", "schedules-create"],
    ["schedules:pause", "schedules-pause"],
    ["schedules:run-now", "schedules-run-now"],
    ["schedules:due", "schedules-due"]
  ] as const)("maps colon CLI variant %s to the dash-form diet %s", (colonCommand, dashCommand) => {
    expect(hydrationSectionsForCliCommand(colonCommand)).toEqual(hydrationSectionsForCliCommand(dashCommand));
  });

  it("maps tool:register to the capability write diet", () => {
    expect(hydrationSectionsForCliCommand("tool:register")).toEqual([
      "kernel",
      "capabilities",
      "receipts",
      "approvals",
      "policy",
      "tuning"
    ]);
  });

  it.each([
    ["context-stats", ["kernel", "documents", "retrieval", "receipts", "host", "skillUsage"]],
    ["document-gardener", ["kernel", "documents", "retrieval", "resourceAudience"]],
    ["sync-daemon", ["kernel"]],
    ["skill-activation-mode", ["kernel", "host"]],
    ["skill-embed-backfill", ["kernel", "skills"]],
    ["skill-merge", ["kernel", "skills", "skillUsage", "receipts", "versionLedger"]],
    ["roi", ["kernel", "receipts"]],
    ["governance-roi", ["kernel", "receipts"]]
  ] as const)("maps durable dash command %s to its required facet diet", (command, expected) => {
    expect(hydrationSectionsForCliCommand(command)).toEqual([...expected]);
  });

  it("maps sync-tick to the explicit full mirror refresh diet", () => {
    const facets = hydrationSectionsForCliCommand("sync-tick");

    expect(facets).toEqual([...hubStoreHydrationFacetNames]);
    expect(facets).toContain("documents");
    expect(facets).toContain("skills");
    expect(facets).toContain("retrieval");
    expect(facets).toContain("host");
  });

  it.each([["mode:set"], ["mode:clear"]] as const)(
    "gives %s the facets that back tool trust presets and harness profiles",
    (command) => {
      const facets = hydrationSectionsForCliCommand(command);

      // Regression: mode mutations operate on tool_trust_presets ("capabilities") and
      // agent_harness_profiles ("host"). Without these facets the command sees an empty
      // preset slate and silently no-ops while still emitting an executed receipt.
      expect(facets).toContain("capabilities");
      expect(facets).toContain("host");
      expect(facets).toContain("receipts");
    }
  );

  it("gives approval requests the facets that back the tool catalog and policy", () => {
    const facets = hydrationSectionsForCliCommand("approval");

    // Regression (live repro 2026-06-12): requesting an approval validates the named
    // tool against tool_catalog_entries ("capabilities") and evaluates the policy
    // bundle ("policy"). Without these facets every approval request failed
    // "Tool is not registered in this workspace/project scope" even for tools
    // freshly registered via tool register.
    expect(facets).toContain("capabilities");
    expect(facets).toContain("policy");
    expect(facets).toContain("approvals");
    expect(facets).toContain("receipts");
  });

  it("gives diagnostics every facet the diagnostics bundle reads", () => {
    const facets = hydrationSectionsForCliCommand("diagnostics");

    // Regression (R1.3): buildDiagnosticsBundle (+ buildPolicyTimeline, compactAgentWiring,
    // compactConnectorReadiness in diagnostics.ts) reads dataset collections the diet MUST
    // hydrate — on the Supabase backend an unrequested section is skipped (read() returns []
    // at supabase-store.ts:1862) so the bundle silently reports empty sections. The old diet
    // was only ("kernel","governance"), which left runEvents/runs/warRoom, versions,
    // approvals, receipts, policyDecisions, hookEvents and connector/agent-wiring empty.
    // Each facet below backs a real read:
    //   execution    -> runs / run_events / war_room_events (supabase-store.ts:2003,2005,2163)
    //   versionLedger -> resource_versions / checkpoints     (2136,2143)
    //   approvals    -> approval_requests                    (2048)
    //   receipts     -> tool_call_receipts                   (2053)
    //   policy       -> policy_decision_events               (2125)
    //   host         -> hook_events / agent_harness_profiles (2123,2124)
    //   capabilities -> tool_catalog_entries / mcp_connections / integration_connections (2044,2018,2019)
    for (const facet of [
      "kernel",
      "execution",
      "versionLedger",
      "approvals",
      "receipts",
      "policy",
      "host",
      "capabilities"
    ] as const) {
      expect(facets).toContain(facet);
    }
  });

  it("hydrates every facet consumed by the policy timeline", () => {
    expect(hydrationSectionsForCliCommand("policy-timeline")).toEqual([
      "kernel",
      "executionEvents",
      "approvals",
      "receipts",
      "policy",
      "host"
    ]);
    expect(hydrationSectionsForCliCommand("policy-timeline")).not.toContain("executionControl");
  });

  it("uses a boot-only diet for session bootstrap while preserving full explicit context reads", () => {
    const expectedBootDiet = [
      "kernel",
      "documents",
      "memory",
      "skills",
      "skillUsage",
      "worklog",
      "goals",
      "handoffs",
      "approvals",
      "receipts",
      "resourceAudience",
      "capabilities",
      "workspace",
      "execution",
      "host",
      "tuning"
    ] satisfies HubStoreHydrationFacetName[];

    for (const command of ["start", "session-start", "hook-start"]) {
      const facets = hydrationSectionsForCliCommand(command);
      expect(facets).toEqual(expectedBootDiet);
      expect(facets).not.toContain("retrieval");
      expect(facets).not.toContain("policy");
      expect(facets).not.toContain("versionLedger");
      expect(facets).not.toContain("encryption");
      expect(cliDispatchHydrationOptions(command).requiredSections).toContain("tuning");
    }

    expect(hydrationSectionsForCliCommand("hook-any", { eventName: "SessionStart" })).toEqual(expectedBootDiet);

    for (const command of ["context-frame", "hook-postcompact"]) {
      const facets = hydrationSectionsForCliCommand(command);
      expect(facets).toContain("retrieval");
      expect(facets).toContain("policy");
      expect(facets).not.toContain("skillForgeObservations");
    }
    const compactContext = hydrationSectionsForCliCommand("context");
    expect(compactContext).toContain("retrieval");
    expect(compactContext).not.toContain("policy");
    expect(hydrationSectionsForCliCommand("context", { verbose: true })).toContain("policy");
    // The compact diet is CLI-COMMAND-SCOPED. Store-level context reads keep the full diet.
    expect(hydrationSectionsForContextRead()).toEqual(
      hydrationSectionsForCliCommand("context", { verbose: true })
    );

    expect(hydrationSectionsForCliCommand("invoke-tool")).not.toContain("skillForgeObservations");
    expect(hydrationSectionsForCliCommand("skill-forge")).toContain("skillForgeObservationWindow");
    expect(hydrationSectionsForCliCommand("skill-forge")).not.toContain("skillForgeObservations");
    expect(hydrationSectionsForCliCommand("skill-forge-aggregate")).toContain("skillForgeObservations");
    expect(hydrationSectionsForCliCommand("skill-forge-aggregate")).not.toContain("skillForgeObservationWindow");
    expect(hydrationSectionsForCliCommand("gardener-run")).toContain("skillForgeObservations");
    for (const command of ["hook-stop", "hook-precompact"]) {
      expect(hydrationSectionsForCliCommand(command)).not.toContain("skillForgeObservationWindow");
      expect(hydrationSectionsForCliCommand(command)).not.toContain("skillForgeObservations");
    }
  });

  it.each(["Stop", "PreCompact"] as const)("keeps the %s hook event on the lean closeout diet", (eventName) => {
    const sections = hydrationSectionsForHookEvent(eventName);

    expect(sections).toEqual(["kernel", "skills", "skillUsage", "goals", "memory", "receipts", "host", "worklog", "execution"]);
    expect(sections).not.toContain("skillForgeObservationWindow");
    expect(sections).not.toContain("skillForgeObservations");
  });

  it("hydrates every linkable resource facet for MCP goal-linking", () => {
    // linkedResourceForAccess resolves memory/fact from `memory`, skill from `skills`,
    // and tool/integration/mcp-connection from `capabilities`. A diet missing any of
    // them makes a COLD MCP process reject goal-links for those kinds ("Cannot link
    // unknown resource to goal") while warm processes mask the gap (G142 regression).
    const sections = hydrationSectionsForMcpTool("hub_link_resource_to_goal");
    for (const facet of ["goals", "documents", "memory", "skills", "capabilities"]) {
      expect(sections, `goal-link diet must hydrate ${facet}`).toContain(facet);
    }
  });

  it("splits MCP Forge evaluation from full-history aggregation", () => {
    expect(hydrationSectionsForMcpTool("hub_evaluate_skill_forge")).toContain("skillForgeObservationWindow");
    expect(hydrationSectionsForMcpTool("hub_evaluate_skill_forge")).not.toContain("skillForgeObservations");
    expect(hydrationSectionsForMcpTool("hub_run_skill_forge_aggregation")).toContain("skillForgeObservations");
    expect(hydrationSectionsForMcpTool("hub_run_skill_forge_aggregation")).not.toContain("skillForgeObservationWindow");
  });

  it("gives join an explicit bounded hydration diet", () => {
    expect(hydrationSectionsForCliCommand("join")).toEqual([
      "kernel",
      "agentLifecycle",
      "workspace",
      "receipts",
      "host"
    ]);
  });

  it("gives connect an explicit bounded hydration diet including contextSources", () => {
    expect(hydrationSectionsForCliCommand("connect")).toEqual([
      "kernel",
      "agentLifecycle",
      "workspace",
      "receipts",
      "contextSources"
    ]);
  });

  it("maps MCP document tools through the same document-only diet", () => {
    const facets = hydrationSectionsForMcpTool("hub_create_document");

    expect(facets).toEqual(["kernel", "documents", "receipts", "versionLedger", "resourceAudience", "workspace"]);
    expect(facets).not.toContain("execution");
    expect(facets).not.toContain("approvals");
  });

  it("maps MCP delegate-batch through the lean delegation launch diet", () => {
    const facets = hydrationSectionsForMcpTool("hub_delegate_batch");

    expect(facets).toEqual(["kernel", "executionControl", "approvals", "capabilities", "tuning", "receipts"]);
    expect(facets).not.toContain("execution");
    expect(facets).not.toContain("executionEvents");
    // MCP KEEPS the ledger, unlike its CLI twin. The governed tool router resolves its own
    // replay and post-side-effect-recovery receipts by the BARE caller idempotency key, which
    // refresh.ts's id-keyed preload cannot cover — a cold retry that misses them fails closed
    // on the durable attempt reservation instead of replaying the prior result.
    expect(facets).toContain("receipts");
  });

  it("hydrates every dependency facet before template lifecycle planning and writes", () => {
    const expected = [
      "kernel",
      "workspace",
      "capabilities",
      "documents",
      "goals",
      "skills",
      "operations",
      "execution",
      "host",
      "approvals",
      "policy",
      "resourceAudience",
      "receipts",
      "versionLedger"
    ];
    for (const command of ["templates-plan-install", "templates-install", "templates-upgrade", "templates-uninstall"]) {
      expect(hydrationSectionsForCliCommand(command), command).toEqual(expected);
    }
    for (const tool of [
      "hub_plan_agent_template_install",
      "hub_install_agent_template"
    ]) {
      expect(hydrationSectionsForMcpTool(tool), tool).toEqual(expected);
    }
  });

  it("hydrates version lineage for template import and audience state for install reads", () => {
    expect(hydrationSectionsForCliCommand("templates-import")).toEqual([
      "kernel",
      "capabilities",
      "receipts",
      "versionLedger"
    ]);
    expect(hydrationSectionsForMcpTool("hub_import_agent_template")).toEqual([
      "kernel",
      "capabilities",
      "receipts",
      "versionLedger"
    ]);
    expect(hydrationSectionsForMcpTool("hub_template_status")).toEqual([
      "kernel",
      "capabilities",
      "documents",
      "resourceAudience"
    ]);
  });

  it("keeps refresh facet reads bounded, windowed, or paged", () => {
    const start = supabaseRefreshSource.indexOf("export async function refreshHubDataset(");
    const endMarker = supabaseRefreshSource.indexOf("\nexport ", start + 1);
    const end = endMarker === -1 ? supabaseRefreshSource.length : endMarker;
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const refreshHydration = supabaseRefreshSource.slice(start, end);

    const unboundedDirectReads: string[] = [];
    for (const match of refreshHydration.matchAll(/ctx\.selectRows\("([^"]+)"/g)) {
      const statementEnd = refreshHydration.indexOf(")),", match.index);
      const statement = refreshHydration.slice(match.index, statementEnd === -1 ? undefined : statementEnd + 3);
      if (!statement.includes(".limit(") && !statement.includes(".range(")) {
        unboundedDirectReads.push(match[1]!);
      }
    }

    expect(unboundedDirectReads).toEqual([]);
    for (const table of ["checkpoints", "checkpoint_items"]) {
      expect(refreshHydration).toContain(`ctx.selectRowsPaged("${table}"`);
    }
    expect(refreshHydration).toContain("selectResourceVersionHeads(ctx, workspaceId, projectId)");
    const headsSource = readFileSync(new URL("../src/supabase/version-heads.ts", import.meta.url), "utf8");
    expect(headsSource).toContain('return await read("resource_version_heads")');
    expect(headsSource).toContain('return read("resource_versions")');
    expect(headsSource).toContain('if (!missingHeadsRelation(error)) throw error');
    expect(headsSource).toContain('for (;;)');
    expect(headsSource).toContain('query.limit(pageSize)');
    expect(headsSource).toContain('if (page.length < pageSize)');
    expect(headsSource).toContain('cursor = page.at(-1)');
    expect(headsSource).toContain('projectScopedRows(base.eq("workspace_id", workspaceId), projectId)');
    expect(headsSource).toContain('query.order("resource_kind", { ascending: true }).order("resource_id", { ascending: true })');
    expect(headsSource).toContain('query.order("created_at", { ascending: true }).order("id", { ascending: true })');
    // memories and facts are complete reads too, paged by keyset through the corpus reader
    // rather than by OFFSET; neither may fall back to a single unpaged select.
    for (const table of ["memories", "facts"]) {
      expect(refreshHydration).toContain(`selectCreatedCorpusRowsKeyset(ctx, "${table}", workspaceId, projectId)`);
      expect(refreshHydration).not.toContain(`ctx.selectRows("${table}"`);
      expect(refreshHydration).not.toContain(`ctx.selectRowsPaged("${table}"`);
    }
    expect(supabaseRefreshSource).toMatch(
      /export function selectCreatedCorpusRowsKeyset\([^)]*\): Promise<DbRecord\[\]> \{\s*return selectCorpusRowsKeyset\(ctx, table, "\*", workspaceId, projectId, \{ pageSize \}\);\s*\}/
    );
    expect(refreshHydration).toMatch(
      /selectCorpusRowsKeyset\(ctx,\s*"skill_candidates",\s*SKILL_CANDIDATE_HYDRATION_COLUMNS,\s*workspaceId,\s*projectId\)/
    );
    expect(SKILL_CANDIDATE_HYDRATION_COLUMNS.split(",").sort()).toEqual([
      "id", "workspace_id", "project_id", "scope", "session_id", "actor_id", "name",
      "description", "trigger_reason", "canonical_key", "status", "origin", "source_receipt_ids",
      "evidence", "metadata", "draft_manifest", "draft_content", "embedding", "embedding_metadata",
      "duplicate_of", "model_provider", "model_name", "draft_prompt_hash", "validation_result",
      "created_at", "updated_at"
    ].sort());
  });

  it("maps the heads projection to the latestVersions hydration collection", () => {
    expect(contextCollectionForHydrationTable("resource_version_heads")).toBe("latestVersions");
    expect(contextCollectionForHydrationTable("resource_versions")).toBe("latestVersions");
  });

  describe("delegation/watch transient hydration retry", () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    function transientWorkflowTasksError() {
      return new StoreHydrationError({
        facet: "executionControl",
        table: "workflow_tasks",
        message: "workflow_tasks select failed: TimeoutError: The operation was aborted due to timeout"
      });
    }

    it("retries a transient delegation hydrate once and then succeeds", async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0);
      let calls = 0;
      const fakeStore: RefreshableHydrationStore = {
        async refresh() {
          calls++;
          if (calls === 1) throw transientWorkflowTasksError();
          return "hydrated";
        }
      };

      const hydrated = retryTransientHydration(
        () => fakeStore.refresh!(),
        cliDispatchHydrationOptions("task:watch").transientRetry
      );

      await Promise.resolve();
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(hydrated).resolves.toBe("hydrated");
      expect(calls).toBe(2);
    });

    it("rethrows the original transient hydration error after the retry is exhausted", async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0);
      let calls = 0;
      const fakeStore: RefreshableHydrationStore = {
        async refresh() {
          calls++;
          throw transientWorkflowTasksError();
        }
      };

      const hydrated = retryTransientHydration(
        () => fakeStore.refresh!(),
        cliDispatchHydrationOptions("delegate").transientRetry
      );

      await Promise.resolve();
      const rejection = expect(hydrated).rejects.toThrow(/workflow_tasks select failed: TimeoutError/);
      await vi.advanceTimersByTimeAsync(2_000);
      await rejection;
      expect(calls).toBe(2);
    });

    it("does not retry non-transient delegation hydration failures", async () => {
      let calls = 0;
      const fakeStore: RefreshableHydrationStore = {
        async refresh() {
          calls++;
          throw new StoreHydrationError({
            facet: "executionControl",
            table: "workflow_tasks",
            message: "workflow_tasks select failed: permission denied for table workflow_tasks"
          });
        }
      };

      await expect(
        retryTransientHydration(
          () => fakeStore.refresh!(),
          cliDispatchHydrationOptions("task:answer").transientRetry
        )
      ).rejects.toThrow(/permission denied/);
      expect(calls).toBe(1);
    });

    it("marks CLI and MCP delegation/watch operations for one jittered retry", () => {
      // W-36-16: a READ-SHAPED verb's retry now carries the operation's budget, so the retry
      // continues inside the caller's 8s deadline instead of starting a fresh one. The retry
      // SHAPE (one jittered attempt) is unchanged; `budgetMs` is the shared-deadline contract and
      // is asserted here rather than omitted, because omitting it is what let a retried hydration
      // spend 8s + backoff + another full 8s.
      expect(cliDispatchHydrationOptions("task:watch").transientRetry).toEqual({
        retries: 1,
        baseMs: 2_000,
        jitterMs: 3_000,
        budgetMs: 8_000
      });
      expect(hydrationSectionsForMcpTool("hub_task_watch")).toEqual(["kernel", "execution"]);
      expect(transientHydrationRetryOptionsForOperation({ toolName: "hub_task_watch" })).toEqual({
        retries: 1,
        baseMs: 2_000,
        jitterMs: 3_000
      });
      expect(transientHydrationRetryDelayMs({ retries: 1, baseMs: 2_000, jitterMs: 3_000 }, 1, () => 0.5)).toBe(3_500);
      // brief/messages/claims-widen now carry the same one-jittered-retry budget as the other
      // delegation verbs: they are what a lane leans on hardest exactly when the hub is
      // struggling, and the retry wraps only the refresh, never the command body.
      for (const command of ["task:brief", "task:messages"]) {
        expect(cliDispatchHydrationOptions(command).transientRetry, command).toEqual({
          retries: 1,
          baseMs: 2_000,
          jitterMs: 3_000,
          budgetMs: 8_000
        });
      }
      // claims-widen WIDENS a claim, so it is not read-shaped and carries no operation deadline;
      // its retry therefore stays budget-free. Same retry shape, different deadline posture.
      expect(cliDispatchHydrationOptions("task:claims-widen").transientRetry).toEqual({
        retries: 1,
        baseMs: 2_000,
        jitterMs: 3_000
      });
      // Use production event names. Core supplies the retry shape; the CLI resolver
      // applies the final closeout deadline (covered in hydration-diet-contract.test.ts).
      for (const [command, eventName] of [["hook-stop", "Stop"], ["hook-session-end", "Stop"], ["hook-precompact", "PreCompact"]]) {
        expect(cliDispatchHydrationOptions(command!, { eventName }).transientRetry).toEqual({
          retries: 1,
          baseMs: 2_000,
          jitterMs: 3_000
        });
      }
      // A non-closeout hook verb must NOT acquire the retry budget — this pins that the set is
      // scoped to closeouts rather than to every hook-* command.
      expect(cliDispatchHydrationOptions("hook-prompt").transientRetry).toBeUndefined();
    });
  });

  describe("executionControl diet consumer invariants", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("retains the natural-key fields delegate dedupe consumes", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const input = {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex" as const,
        assignedActorId: "agent_claude",
        assignedSurface: "codex" as const,
        instructions: "Verify that hydrated delegation keys remain reusable.",
        idempotencyKey: "execution-control-diet-dedupe",
        now: "2026-07-31T12:00:00.000Z"
      };

      const first = store.delegateTask(input);
      const reused = store.delegateTask(input);

      expect(reused.deduplicated).toBe(true);
      expect(reused.task.id).toBe(first.task.id);
      expect(reused.task).toMatchObject({
        actorId: input.actorId,
        assignedActorId: input.assignedActorId,
        idempotencyKey: first.task.idempotencyKey,
        status: first.task.status,
        createdAt: first.task.createdAt
      });
      expect(reused.delegation.taskId).toBe(first.task.id);
    });

    it("keeps Supabase delegation convergence authoritative with an empty hydrated task snapshot", () => {
      const input = {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex" as const,
        assignedActorId: "agent_claude",
        assignedSurface: "codex" as const,
        instructions: "Prove that the durable generation allocation owns dedupe.",
        idempotencyKey: "empty-hydration-dedupe",
        now: "2026-07-31T12:00:00.000Z"
      };
      const planAgainstEmptySnapshot = () => delegateTaskOnStore(
        new InMemoryHubStore({
          ...createDemoDataset(),
          workflowTasks: [],
          delegationRecords: []
        }),
        input,
        { allocatedGeneration: { baseKey: input.idempotencyKey, generation: 2 } }
      );

      const first = planAgainstEmptySnapshot();
      const retry = planAgainstEmptySnapshot();
      expect(first.task.idempotencyKey).toBe("empty-hydration-dedupe#g2:workflow-task");
      expect(retry.task.idempotencyKey).toBe(first.task.idempotencyKey);
      // Candidate ids may differ across empty client snapshots; Postgres converges them by the
      // natural key and returns the durable winner from create_delegation_task_once.
      expect(retry.task.id).not.toBe(first.task.id);

      const atomicStart = supabaseStoreSource.indexOf("async delegateTaskAtomic(");
      const atomicEnd = supabaseStoreSource.indexOf("protected autoMarkSeatPrivate", atomicStart);
      const atomicBody = supabaseStoreSource.slice(atomicStart, atomicEnd);
      expect(atomicBody).toContain('this.client.rpc("allocate_delegation_generation"');
      expect(atomicBody).toContain('this.client.rpc("create_delegation_task_once"');
      expect(atomicBody.indexOf('this.client.rpc("allocate_delegation_generation"')).toBeLessThan(
        atomicBody.indexOf('this.client.rpc("create_delegation_task_once"')
      );
      expect(delegationAtomicMigrationSource).toContain("exception when unique_violation then");
      expect(delegationAtomicMigrationSource).toContain("and idempotency_key = p_task_idempotency_key");
    });

    it("retains conductor liveness and task-watch completion fields", () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-07-31T12:10:00.000Z"));
      const store = new InMemoryHubStore(createDemoDataset());
      const delegated = store.delegateTask({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        assignedActorId: "agent_claude",
        assignedSurface: "codex",
        instructions: "Exercise the watch projection.",
        idempotencyKey: "execution-control-diet-watch",
        now: "2026-07-31T12:00:00.000Z"
      });

      const stalled = computeDelegationWatchSignal(store.snapshot(), {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        sinceTime: "2026-07-31T12:04:59.000Z",
        checkinTimeoutMinutes: 5,
        now: new Date().toISOString()
      });
      expect(stalled.stalledTasks).toContainEqual(expect.objectContaining({
        taskId: delegated.task.id,
        runId: delegated.task.runId,
        assignedActorId: "agent_claude",
        title: delegated.task.title,
        kind: "never-checked-in"
      }));

      const task = store.snapshot().workflowTasks.find((item) => item.id === delegated.task.id)!;
      task.status = "succeeded";
      task.completedAt = "2026-07-31T12:09:00.000Z";
      task.updatedAt = task.completedAt;
      task.safeResult = { summary: "hydrated completion remains visible" };
      const completed = computeDelegationWatchSignal(store.snapshot(), {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        sinceTime: "2026-07-31T12:08:59.000Z",
        now: new Date().toISOString()
      });

      expect(completed.completions).toContainEqual(expect.objectContaining({
        id: task.id,
        status: "succeeded",
        title: task.title,
        runId: task.runId,
        assignedActorId: task.assignedActorId,
        completedAt: task.completedAt,
        safeResult: task.safeResult
      }));
    });
  });

  // claims-widen is the documented remedy for a blocked lane, so it must survive the
  // conditions that block lanes. It previously had no diet entry at all and inherited the
  // full dispatch fallback, which hard-required executionEvents — a facet it never reads.
  it("requires exactly the facets claims-widen reads, so an unrelated event blip cannot block it", () => {
    const options = cliDispatchHydrationOptions("task:claims-widen");

    expect(options.sections).toEqual(["kernel", "executionControl", "receipts"]);
    // Required must not exceed what is hydrated, or the verb demands a facet it never fetches.
    expect(options.requiredSections).toEqual(["kernel", "executionControl", "receipts"]);
    expect(options.requiredSections).not.toContain("executionEvents");
    // ...and executionControl stays REQUIRED, not optional: the sibling-overlap scan is only
    // correct against a complete workflowTasks projection.
    expect(options.requiredSections).toContain("executionControl");
  });

  it.each(["task:brief", "task:messages"])(
    "keeps %s off run/war-room event hydration so a degrade there cannot fail the read",
    (command) => {
      const facets = hydrationSectionsForCliCommand(command);

      expect(facets).toContain("executionControl");
      expect(facets).not.toContain("execution");
      expect(facets).not.toContain("executionEvents");
    }
  );

  it("keeps delegate-batch on control-plane execution state instead of full event hydration", () => {
    const facets = hydrationSectionsForCliCommand("delegate-batch");

    expect(facets).toContain("executionControl");
    expect(facets).not.toContain("execution");
    expect(facets).not.toContain("executionEvents");
    expect(cliDispatchHydrationOptions("delegate-batch").requiredSections).toEqual(
      expect.arrayContaining(["kernel", "execution"])
    );
  });

  it("keeps facet load failures structured and facet-named", async () => {
    const fakeStore: RefreshableHydrationStore = {
      async refresh() {
        throw new StoreHydrationError({
          facet: "documents",
          table: "document_chunks",
          message: "Timed out acquiring connection from connection pool"
        });
      }
    };

    await expect(
      retryTransientHydration(
        () => fakeStore.refresh!(),
        cliDispatchHydrationOptions("document-create").transientRetry
      )
    ).rejects.toMatchObject({
      code: "store_hydration_failed",
      facet: "documents",
      table: "document_chunks"
    });

    const error = new StoreHydrationError({
      facet: "documents",
      table: tableFromSelectError(new Error("document_chunks select failed: TypeError: fetch failed")),
      message: "TypeError: fetch failed",
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
    expect(hydrationErrorPayload(error)).toEqual({
      code: "store_hydration_failed",
      facet: "documents",
      table: "document_chunks",
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
    expect(error.message).toMatch(/facet documents table document_chunks/);
  });
});

describe("CLI dispatch hydration options (dogfood A1 degrade-gap)", () => {
  it("requests a transient-degrade refresh for every command", () => {
    // Before the fix the dispatch path passed only `{ sections }`, so a transient
    // timeout on a non-essential facet hard-failed the command (most visibly
    // session-start). The contract now is: always degrade-on-error.
    for (const command of ["session-start", "hook-start", "approval", "context", "skill-forge", "unknown-command"]) {
      expect(cliDispatchHydrationOptions(command).degradeOnError).toBe(true);
    }
  });

  it("requires exactly the identity/policy facets — nothing enrichment-shaped", () => {
    // "approvals" + "policy" are named as FACETS, never the "governance" alias:
    // shouldRefreshSection expands aliases inside requiredSections too, so "governance"
    // silently hard-required receipts/resourceAudience/encryption for every command —
    // tool_call_receipts then bricked append-only verbs under pool saturation
    // (2026-07-10 fleet-load burst; see dispatch-hydration-lean.test.ts).
    expect([...CLI_DISPATCH_REQUIRED_REFRESH_SECTIONS].sort()).toEqual([
      "approvals",
      "capabilities",
      "execution",
      "executionControl",
      "executionEvents",
      "host",
      "kernel",
      "policy"
    ]);
  });

  it("never marks an enrichment facet required (they must stay free to degrade)", () => {
    // These are precisely the facets whose transient timeout used to brick
    // session-start; if any were required, the degrade contract would be a no-op
    // for it and the original hard-fail would survive.
    const enrichment: HubStoreHydrationFacetName[] = [
      "documents",
      "memory",
      "skills",
      "skillUsage",
      "goals",
      "retrieval",
      "handoffs"
    ];
    for (const facet of enrichment) {
      expect(CLI_DISPATCH_REQUIRED_REFRESH_SECTIONS).not.toContain(facet);
    }
  });

  it.each(["skill-forge-aggregate", "gardener-run"])(
    "requires complete Forge history before %s may mutate aggregate state",
    (command) => {
      const options = cliDispatchHydrationOptions(command);

      expect(options.degradeOnError).toBe(true);
      expect(options.sections).toContain("skillForgeObservations");
      expect(options.requiredSections).toEqual(expect.arrayContaining([
        ...CLI_DISPATCH_REQUIRED_REFRESH_SECTIONS,
        "skillForgeObservations"
      ]));
    }
  );

  it("threads the per-command facet diet through unchanged", () => {
    // The degrade wrapper must never narrow or widen what a command actually
    // hydrates — sections must equal the bare hydrationSectionsForCliCommand output.
    for (const command of ["approval", "document-create", "skill-forge", "context", "sync-skills"]) {
      expect(cliDispatchHydrationOptions(command).sections).toEqual(hydrationSectionsForCliCommand(command));
    }
  });

  it("adds an env-tunable quiet hydration budget only to read-path diet commands", () => {
    vi.stubEnv("SERAI_READ_HYDRATION_BUDGET_MS", "1234");
    try {
      for (const command of ["context-frame", "invoke-tool", "skill-get", "skill-list"]) {
        expect(cliDispatchHydrationOptions(command)).toMatchObject({
          hydrationBudgetMs: 1234,
          quietDegrade: true,
          sections: hydrationSectionsForCliCommand(command)
        });
      }
      expect(cliDispatchHydrationOptions("document-create").hydrationBudgetMs).toBeUndefined();
      expect(cliDispatchHydrationOptions("document-create").quietDegrade).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("forwards the hook eventName so hook-scoped commands keep their facet diet", () => {
    expect(cliDispatchHydrationOptions("hook-stop", { eventName: "Stop" }).sections).toEqual(
      hydrationSectionsForCliCommand("hook-stop", { eventName: "Stop" })
    );
  });

  it("lets execution degrade for pure-read commands but keeps it required for execution-mutating commands (A1 regression)", () => {
    // A1 regression (2026-06-25): runs/workflow_tasks reads time out on a workspace with a large
    // run/task backlog; with execution universally required, EVERY read bricked. Pure-read
    // commands now let execution degrade instead of hard-failing.
    for (const readCommand of ["context", "context-stats", "context-frame", "doctor", "agents", "runs", "run-timeline", "fleet:plan", "fleet:status", "fleet:doctor", "lane:env", "lane:status", "task:watch"]) {
      expect(cliDispatchHydrationOptions(readCommand).requiredSections).not.toContain("execution");
    }
    // ...but execution-MUTATING commands keep it required so they never act on stale state
    // (fail-safe: anything not explicitly read-optional keeps execution required).
    for (const writeCommand of ["run-finish", "delegate", "fleet:launch", "lane:note", "lane:artifact", "lane:done", "runs:reap", "version", "receipt", "goal"]) {
      expect(cliDispatchHydrationOptions(writeCommand).requiredSections).toContain("execution");
    }
    // Authority is required only when selected. The preview selects audience and tuning;
    // the full frame also selects approval/policy. None uses a broad governance alias.
    expect(cliDispatchHydrationOptions("context").requiredSections).toEqual(["kernel", "resourceAudience", "tuning", "workspace", "host", "capabilities"]);
    for (const command of ["context-frame", "delegate"]) {
      expect(cliDispatchHydrationOptions(command).requiredSections).toEqual(expect.arrayContaining(["kernel", "approvals", "policy"]));
    }
    expect(cliDispatchHydrationOptions("task:answer").requiredSections).toEqual(["kernel"]);
  });

  it("keeps the append-only scratchpad write lean: kernel-only required, no hot windowed tables in the diet (F3, hardened 2026-07-10)", () => {
    // F3 (dogfood 2026-06-25) let execution degrade for scratchpad; the 2026-07-10 fleet-load
    // burst showed that was not enough — the EXECUTION_WRITE diet still pulled run_events
    // (executionEvents) and tool_call_receipts (receipts), and receipts was hard-required via
    // the governance alias, so the friction-logging verb died exactly when the hub was
    // saturated. The bare command lists notes and must hydrate scratchpad history;
    // the explicit write variant avoids that read before append-only intake.
    const scratch = cliDispatchHydrationOptions("scratchpad");
    expect(hydrationSectionsForCliCommand("scratchpad")).toEqual(["kernel", "scratchpad"]);
    expect(hydrationSectionsForCliCommand("scratchpad:write")).toEqual(["kernel"]);
    expect(scratch.requiredSections).toEqual(["kernel"]);
    // The durable receipt chain stays safe without the receipts facet: persistReceipt
    // re-derives previousReceiptHash/sequence from the live tool_call_receipts ledger,
    // never from the hydrated snapshot (receipts.ts ledger lookup).
    // Contrast: an execution-MUTATING verb on the EXECUTION_WRITE diet keeps execution required (fail-safe).
    expect(hydrationSectionsForCliCommand("run-finish")).toContain("execution");
    expect(cliDispatchHydrationOptions("run-finish").requiredSections).toContain("execution");
  });

  it("keeps MCP feedback writes off the full scratchpad scan", () => {
    for (const tool of ["hub_scratchpad_write", "hub_report_tool_issue"]) {
      expect(hydrationSectionsForMcpTool(tool)).toEqual(["kernel"]);
    }
    expect(hydrationSectionsForMcpTool("hub_scratchpad_list")).toContain("scratchpad");
  });
});

describe("governed-CLI verbs hydrate the tool catalog (dogfood B7)", () => {
  // Every verb here resolves a native tool from the hydrated tool catalog
  // (`tool_catalog_entries` → the "capabilities" facet → dataset.tools) before it can
  // invoke it through invokeGovernedCliTool. On the live Supabase store an unselected
  // facet read is skipped entirely (supabase-store.ts: `if (!shouldRefreshSection(...)) return []`),
  // so dataset.tools is left empty and the catalogued tool false-blocks with
  // not_found / "Tool is not registered in this workspace/project scope." The diet for
  // each of these verbs MUST therefore include "capabilities".
  const GOVERNED_CLI_VERBS = [
    { command: "version", tool: "hub.record_resource_version" },
    { command: "memory", tool: "hub.record_memory" },
    { command: "soul", tool: "hub.create_soul_profile" },
    { command: "soul-event", tool: "hub.record_soul_event" },
    { command: "decrypt", tool: "hub.decrypt_payload" }
  ] as const;

  it.each(GOVERNED_CLI_VERBS)(
    "$command's hydration diet includes capabilities so $tool can resolve",
    ({ command }) => {
      const facets = hydrationSectionsForCliCommand(command);
      expect(facets).toBeDefined();
      // Regression: pre-B7 these diets omitted "capabilities", so dataset.tools came back
      // empty on the live store and the catalogued native tool false-blocked with not_found.
      expect(facets).toContain("capabilities");
      // The diet must still carry kernel (identity/scope) — capabilities alone is insufficient.
      expect(facets).toContain("kernel");
    }
  );

  // Stronger oracle (mirrors the S4 live node-probe deterministically, no live store):
  // model the live Supabase facet-gating exactly — dataset.tools is populated ONLY when the
  // verb's diet selects "capabilities" (supabase-store.ts applies tool_catalog_entries under
  // `if (apply.capabilities)`). Then resolve the native tool the verb routes to. With the
  // B7 fix the diet selects capabilities → tools hydrate → access is allowed and the tool is
  // found. Pre-fix the diet omits capabilities → tools dropped → not_found
  // ("Tool is not registered in this workspace/project scope.").
  function hydrateUnderDiet(base: HubDataset, command: string): HubDataset {
    const diet = hydrationSectionsForCliCommand(command) ?? [];
    // Supabase store only assigns dataset.tools when the capabilities facet is selected.
    const tools = diet.includes("capabilities") ? base.tools : [];
    return { ...base, tools };
  }

  it.each(GOVERNED_CLI_VERBS)(
    "$command resolves $tool (decision=allowed) against a dataset hydrated with its own diet",
    ({ command, tool }) => {
      const base = createDemoDataset();
      // Sanity: the native tool exists in the catalog the live store would hydrate.
      expect(base.tools.some((entry) => entry.name === tool)).toBe(true);

      const dataset = hydrateUnderDiet(base, command);
      const access = resolveToolAccessForActor(dataset, {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        toolName: tool
      });

      // The exact symptom B7 fixes: a catalogued, in-scope native tool must NOT be reported
      // as not_found just because the hydration diet starved the catalog.
      expect(access.decision).not.toBe("not_found");
      expect(access.reason).not.toBe("Tool is not registered in this workspace/project scope.");
      expect(access.decision).toBe("allowed");
      expect(access.tool?.name).toBe(tool);
    }
  );

  it("proves the gating is real: dropping capabilities from the diet reproduces the not_found block", () => {
    // Guard against the test silently passing for the wrong reason. If we strip capabilities
    // from the modelled diet, the SAME resolver must regress to the B7 symptom — confirming
    // the assertion above is load-bearing on the facet, not on incidental dataset shape.
    const base = createDemoDataset();
    const starved: HubDataset = { ...base, tools: [] };
    const access = resolveToolAccessForActor(starved, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      toolName: "hub.record_resource_version"
    });
    expect(access.decision).toBe("not_found");
    expect(access.reason).toBe("Tool is not registered in this workspace/project scope.");
  });
});

describe("governed-CLI verbs hydrate the approvals facet (dogfood B13)", () => {
  // Same class of bug as B7, one facet over: every verb here routes a requiresApproval native
  // tool through invokeGovernedCliTool. On an approved `--approvalId` re-invoke the orchestrator
  // resolves the approval via validateApprovalForTool against dataset.approvals (the "approvals"
  // facet → approval_requests). On the live Supabase store an unselected facet read is skipped
  // entirely (supabase-store.ts: `if (!shouldRefreshSection(...)) return []`), so dataset.approvals
  // is left empty and a valid, approved, input-hash-bound approval false-rejects with
  // "Unknown approval id …". The CLI-dispatch diet for each verb MUST therefore include "approvals".
  //
  // Why diet "approvals" — not the required-refresh list — is the fix: CLI_DISPATCH_REQUIRED_REFRESH_SECTIONS
  // only governs FATALITY of an ALREADY-SELECTED facet (supabase-store.ts read() short-circuits any
  // unselected facet to [] BEFORE the required check). Marking a facet required without selecting it
  // never populates it. The GOVERNED_TOOL (invoke-tool / MCP) diet — the reference for a correct
  // governed-write diet — selects "approvals" directly, which is exactly why the same tool consumes
  // correctly over invoke-tool but dead-ends over CLI-dispatch pre-fix.
  const GOVERNED_CLI_APPROVAL_VERBS = [
    { command: "version", tool: "hub.record_resource_version" },
    { command: "checkpoint", tool: "hub.record_resource_version" },
    { command: "rollback-plan", tool: "hub.record_resource_version" },
    { command: "memory", tool: "hub.record_memory" },
    { command: "soul", tool: "hub.create_soul_profile" },
    { command: "soul-event", tool: "hub.record_soul_event" },
    { command: "decrypt", tool: "hub.decrypt_payload" }
  ] as const;

  it.each(GOVERNED_CLI_APPROVAL_VERBS)(
    "$command's hydration diet selects approvals so an approved $tool re-invoke can consume",
    ({ command }) => {
      const facets = hydrationSectionsForCliCommand(command);
      expect(facets).toBeDefined();
      // Direct "approvals" selection OR a parent alias ("governance") that expands to include it
      // both populate dataset.approvals on the live store; assert the facet is reachable either way.
      const selectsApprovals = facets!.includes("approvals") || facets!.includes("governance");
      expect(selectsApprovals).toBe(true);
      // B7 invariant still holds — these are governed invokes that also resolve the tool catalog.
      expect(facets).toContain("capabilities");
      expect(facets).toContain("kernel");
    }
  );

  // Deterministic mirror of the live consume probe, no live store: model the Supabase facet-gating
  // exactly — dataset.approvals is populated ONLY when the verb's diet reaches the "approvals" facet
  // (supabase-store.ts assigns approval_requests under `if (apply.approvals)`, and shouldRefreshSection
  // treats a selected "governance" as covering "approvals"). Seed one approved, input-hash-bound
  // approval and resolve it the way invokeToolThroughHubCore does. With the B13 fix the diet reaches
  // approvals → dataset.approvals hydrates → validateApprovalForTool resolves (valid). Pre-fix the diet
  // omits approvals → list dropped → "Unknown approval id …".
  function approvalsReachable(command: string): boolean {
    const diet = hydrationSectionsForCliCommand(command) ?? [];
    return diet.includes("approvals") || diet.includes("governance");
  }

  function hydrateApprovalsUnderDiet(base: HubDataset, command: string): HubDataset {
    const approvals = approvalsReachable(command) ? base.approvals : [];
    return { ...base, approvals };
  }

  function seedApprovedVersionApproval(base: HubDataset): { dataset: HubDataset; approvalId: string; inputHash: string } {
    const toolInput = { resourceKind: "workflow-state", resourceId: "loop-test-b13", operation: "create" };
    const inputHash = sha256(toolInput);
    const tool = base.tools.find((entry) => entry.name === "hub.record_resource_version")!;
    const approval: ApprovalRequest = {
      id: "approval_b13_version",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      toolName: tool.name,
      reason: "B13 regression — approved version re-invoke.",
      riskLevel: tool.riskLevel,
      status: "approved",
      requestHash: "b13_request_hash",
      inputHash,
      reusable: false,
      requestedAt: base.approvals[0]?.requestedAt ?? new Date(0).toISOString()
    };
    const dataset: HubDataset = { ...base, approvals: [...base.approvals, approval] };
    return { dataset, approvalId: approval.id, inputHash };
  }

  it("version's diet hydrates approvals so a valid approved re-invoke resolves (consume, not 'Unknown approval id')", () => {
    const base = createDemoDataset();
    const { dataset: seeded, approvalId, inputHash } = seedApprovedVersionApproval(base);
    const tool = seeded.tools.find((entry) => entry.name === "hub.record_resource_version")!;

    // Hydrate under the *version* CLI-dispatch diet (post-fix it reaches the approvals facet).
    const dataset = hydrateApprovalsUnderDiet(seeded, "version");
    const validation = validateApprovalForTool({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      approvalId,
      tool,
      inputHash,
      now: new Date(0)
    });

    // The exact symptom B13 fixes: an approved, input-hash-bound approval must resolve, not
    // false-reject as unknown just because the hydration diet starved dataset.approvals.
    expect(validation.reason).not.toMatch(/Unknown approval id/);
    expect(validation.valid).toBe(true);
    expect(validation.approval?.id).toBe(approvalId);
  });

  it("proves the gating is real: an approvals-less diet reproduces the 'Unknown approval id' dead end", () => {
    // Load-bearing guard (mirrors the B7 proof below it): strip the approvals facet from the
    // modelled diet and the SAME resolver must regress to the B13 symptom — confirming the
    // assertion above hangs on the facet, not on incidental dataset shape. "secret" is a
    // governed-write verb whose diet legitimately never carries approvals, so it models the
    // pre-fix starved state precisely.
    const base = createDemoDataset();
    const { dataset: seeded, approvalId, inputHash } = seedApprovedVersionApproval(base);
    const tool = seeded.tools.find((entry) => entry.name === "hub.record_resource_version")!;
    expect(approvalsReachable("secret")).toBe(false);

    const starved = hydrateApprovalsUnderDiet(seeded, "secret");
    const validation = validateApprovalForTool({
      dataset: starved,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      approvalId,
      tool,
      inputHash,
      now: new Date(0)
    });
    expect(validation.valid).toBe(false);
    expect(validation.reason).toBe(`Unknown approval id: ${approvalId}`);
  });
});

describe("resource-audience-write verbs hydrate every shareable resource facet (dogfood B15)", () => {
  // Same class as B7/B13, broadened across the shareable-resource facets. grant-share /
  // revoke-share / promote-resource / approve-promotion resolve the share target via
  // resolveShareTarget (sharing/targets.ts), which looks each resource up in ITS OWN facet by
  // kind: receipt→receipts, document/context-source→dataset.documents+contextSources
  // ("documents"), memory/fact→dataset.memories+facts ("memory"), skill→dataset.skills
  // ("skills"), tool/integration/mcp-connection→dataset.tools+integrations+mcpConnections
  // ("capabilities"). On the live Supabase store an unselected facet read is skipped entirely
  // (supabase-store.ts: `if (!shouldRefreshSection(...)) return []`), so any kind whose facet
  // the diet did not select reads back as [] and resolveShareTarget throws
  // "Unknown share target <kind>:<id>" for a resource that demonstrably exists. Pre-fix the
  // RESOURCE_AUDIENCE_WRITE diet selected only "receipts" (+resourceAudience markings), so
  // sharing/promoting EVERY kind except receipt false-failed. The diet MUST select every facet
  // recordsForKind reads.
  const RESOURCE_AUDIENCE_VERBS = [
    "grant-share",
    "revoke-share",
    "promote-resource",
    "approve-promotion",
    "record-contribution"
  ] as const;

  // resourceKind → the hydration facet whose absence would starve resolveShareTarget for it.
  // (receipt is intentionally omitted here — it already resolved pre-fix and proves the diet.)
  const SHAREABLE_KIND_FACETS: Array<{ kind: ShareableResourceKind; facet: HubStoreHydrationFacetName }> = [
    { kind: "document", facet: "documents" },
    { kind: "context-source", facet: "documents" },
    { kind: "memory", facet: "memory" },
    { kind: "fact", facet: "memory" },
    { kind: "skill", facet: "skills" },
    { kind: "tool", facet: "capabilities" },
    { kind: "integration", facet: "capabilities" },
    { kind: "mcp-connection", facet: "capabilities" }
  ];

  const SEEDED_DOCUMENT_ID = "doc_b15_share_target";

  // The demo dataset seeds 0 documents, yet "document" sharing is the headline B15 repro
  // ("sharing a document/skill/memory all FAIL"). Seed one in-scope active document so the
  // document case exercises a real DocumentRecord in the documents facet (gated by "documents").
  function withSeededDocument(base: HubDataset): HubDataset {
    const document: DocumentRecord = {
      id: SEEDED_DOCUMENT_ID,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      sourceUri: "serai://docs/b15-share-target",
      path: "docs/b15-share-target.md",
      title: "B15 share target",
      mimeType: "text/markdown",
      kind: "markdown",
      status: "active",
      currentRevisionId: "rev_b15_share_target",
      currentVersion: 1,
      contentHash: sha256("b15 share target body"),
      createdBy: "agent_codex",
      updatedBy: "agent_codex",
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString()
    };
    return { ...base, documents: [...base.documents, document] };
  }

  it.each(RESOURCE_AUDIENCE_VERBS)(
    "%s's hydration diet selects every facet resolveShareTarget reads (so all shareable kinds resolve)",
    (command) => {
      const facets = hydrationSectionsForCliCommand(command);
      expect(facets).toBeDefined();
      // The facets that back the share-target lookup per kind. Receipts/resourceAudience were
      // always present; the B15 gap was the resource-owning facets below.
      for (const facet of ["documents", "memory", "skills", "capabilities"] as const) {
        expect(facets).toContain(facet);
      }
      // resourceAudience (markings) + receipts must remain — the marking resolution and the
      // receipt-kind target both depend on them.
      expect(facets).toContain("resourceAudience");
      expect(facets).toContain("receipts");
      expect(facets).toContain("kernel");
    }
  );

  // Deterministic mirror of the live grant-share probe, no live store: model the Supabase
  // facet-gating exactly. Each resource facet is populated ONLY when the verb's diet selects
  // it (supabase-store.ts assigns documents under `if (apply.documents)`, memories/facts under
  // `if (apply.memory)`, skills under `if (apply.skills)`, tools/integrations/mcpConnections
  // under `if (apply.capabilities)`). resourceAudience (markings) is always selected by the
  // diet, so leave it intact. Then resolve a real demo resource the way the orchestrators do.
  // With the B15 fix the diet selects every facet → the resource hydrates → resolveShareTarget
  // resolves. Pre-fix the diet omits documents/memory/skills/capabilities → the resource's facet
  // reads [] → "Unknown share target <kind>:<id>".
  function hydrateShareFacetsUnderDiet(base: HubDataset, command: string): HubDataset {
    const diet = hydrationSectionsForCliCommand(command) ?? [];
    return {
      ...base,
      documents: diet.includes("documents") ? base.documents : [],
      contextSources: diet.includes("documents") ? base.contextSources : [],
      memories: diet.includes("memory") ? base.memories : [],
      facts: diet.includes("memory") ? base.facts : [],
      skills: diet.includes("skills") ? base.skills : [],
      tools: diet.includes("capabilities") ? base.tools : [],
      integrations: diet.includes("capabilities") ? base.integrations : [],
      mcpConnections: diet.includes("capabilities") ? base.mcpConnections : []
    };
  }

  function firstResourceIdForKind(dataset: HubDataset, kind: ShareableResourceKind): string {
    const collection: Record<ShareableResourceKind, Array<{ id: string }>> = {
      memory: dataset.memories,
      skill: dataset.skills,
      receipt: dataset.receipts,
      tool: dataset.tools,
      "context-source": dataset.contextSources,
      document: dataset.documents,
      fact: dataset.facts,
      integration: dataset.integrations,
      "mcp-connection": dataset.mcpConnections
    };
    const record = collection[kind][0];
    if (!record) {
      throw new Error(`demo dataset must seed at least one ${kind}`);
    }
    return record.id;
  }

  it.each(SHAREABLE_KIND_FACETS)(
    "grant-share's diet hydrates $facet so a $kind share target resolves (not 'Unknown share target')",
    ({ kind }) => {
      const base = withSeededDocument(createDemoDataset());
      const resourceId = firstResourceIdForKind(base, kind);

      const dataset = hydrateShareFacetsUnderDiet(base, "grant-share");
      const target = resolveShareTarget(dataset, {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        resourceKind: kind,
        resourceId
      });

      // The exact symptom B15 fixes: a real, in-scope shareable resource must resolve, not
      // false-fail as unknown just because the hydration diet starved its facet.
      expect(target.resourceKind).toBe(kind);
      expect(target.resourceId).toBe(resourceId);
      expect(target.workspaceId).toBe("ws_demo");
    }
  );

  it("receipt-kind targets resolved both before and after the fix (proves the gap was the missing facets)", () => {
    // Pre-fix the diet already carried "receipts", so receipt sharing worked while every other
    // kind broke. This pins that asymmetry: under the grant-share diet a receipt resolves.
    const base = createDemoDataset();
    const dataset = hydrateShareFacetsUnderDiet(base, "grant-share");
    const receiptId = firstResourceIdForKind(base, "receipt");
    const target = resolveShareTarget(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      resourceKind: "receipt",
      resourceId: receiptId
    });
    expect(target.resourceKind).toBe("receipt");
    expect(target.resourceId).toBe(receiptId);
  });

  it("proves the gating is real: dropping the resource facets reproduces the 'Unknown share target' dead end", () => {
    // Load-bearing guard (mirrors the B7/B13 proofs): strip the resource-owning facets from the
    // modelled diet and the SAME resolver must regress to the B15 symptom for every non-receipt
    // kind — confirming the assertions above hang on the facets, not on incidental dataset shape.
    const base = withSeededDocument(createDemoDataset());
    const starved: HubDataset = {
      ...base,
      documents: [],
      contextSources: [],
      memories: [],
      facts: [],
      skills: [],
      tools: [],
      integrations: [],
      mcpConnections: []
    };
    for (const { kind } of SHAREABLE_KIND_FACETS) {
      const resourceId = firstResourceIdForKind(base, kind);
      expect(() =>
        resolveShareTarget(starved, {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          resourceKind: kind,
          resourceId
        })
      ).toThrow(`Unknown share target ${kind}:${resourceId}.`);
    }
  });
});
