import { describe, expect, it } from "vitest";

import { cliDispatchHydrationOptions, hydrationSectionsForCliCommand, hydrationSectionsForHookEvent, resolveContextReadRequirements } from "@serai/core";
import { buildCliHydrationDegradedEnvelope } from "../src/dispatch/honest-reads.js";

import { harnessEventByCommand } from "../src/harness-hook.js";
import {
  activeRoleKernelHydrationOptions,
  boundDispatchHydrationOptions,
  cliDispatchHydrationOptionsForLabel,
  fallbackDispatchHydrationSections,
  FLEET_REMOTE_PREFLIGHT_COMMANDS,
  GOVERNED_INVOKE_DIET_COMMANDS
} from "../src/dispatch/helpers.js";

describe("CLI hydration diet contract", () => {
  it.each(["mem0-status", "mem0-offload-plan", "recipes", "recipes-list", "recipes-show", "recipes:list", "recipes:show"])(
    "%s selects source metadata without the documents facet", command => {
      const diet = cliDispatchHydrationOptionsForLabel(command).sections;
      expect(diet).toContain("contextSources");
      expect(diet).not.toContain("documents");
    }
  );

  it("passes a declared no-skill reason through the dispatch diet", () => {
    const declared = cliDispatchHydrationOptionsForLabel("skill-forge", {
      noSkillReason: "One-off scoped repair."
    });
    expect(declared.sections).not.toContain("skillForgeObservationWindow");
    expect(declared.sections).toContain("receipts");
    expect(cliDispatchHydrationOptionsForLabel("skill-forge").sections)
      .toContain("skillForgeObservationWindow");
  });

  it("omits Forge projections for an unavailable closeout too", () => {
    const declared = cliDispatchHydrationOptionsForLabel("skill-forge", {
      skillCloseoutUnavailable: "no_session_scope"
    });
    expect(declared.sections).not.toContain("skillForgeObservationWindow");
    expect(declared.sections).toContain("receipts");
  });

  it("filters degradation using the resolved diet for included context and governed fleet reads", () => {
    const included = cliDispatchHydrationOptionsForLabel("context", { include: "receipts" }).sections;
    expect(included).toContain("receipts");
    expect(buildCliHydrationDegradedEnvelope(
      { facets: ["receipts"], reason: "refresh_degraded" },
      [{ table: "tool_call_receipts", status: "degraded", returned: 0 }],
      included
    )).toMatchObject({ facets: ["receipts"], tables: ["tool_call_receipts"] });

    const fleet = cliDispatchHydrationOptionsForLabel("fleet:status").sections;
    expect(fleet).toContain("execution");
    expect(buildCliHydrationDegradedEnvelope(
      { facets: ["executionControl"], reason: "refresh_degraded" },
      [{ table: "workflow_tasks", status: "degraded", returned: 0 }],
      fleet
    )).toMatchObject({ facets: ["executionControl"], tables: ["workflow_tasks"] });
  });

  it("bounds cold session bootstrap without weakening its required authority", () => {
    expect(cliDispatchHydrationOptionsForLabel("session-start")).toMatchObject({
      requiredSections: resolveContextReadRequirements({ mode: "bootstrap" }).requiredSections,
      hydrationBudgetMs: 8_000,
      quietDegrade: true
    });
  });
  it.each(Object.entries(harnessEventByCommand))("preserves the declared event diet for CLI label %s", (command, eventName) => {
    expect(cliDispatchHydrationOptionsForLabel(command, { eventName }).sections)
      .toEqual(hydrationSectionsForHookEvent(eventName));
  });

  it.each(["hook-stop", "hook-session-end", "hook-precompact"])("shares the final deadline with %s retries", (command) => {
    const options = cliDispatchHydrationOptionsForLabel(command, { eventName: harnessEventByCommand[command] });
    expect(options.hydrationBudgetMs).toBe(8_000);
    expect(options.transientRetry).toEqual({ retries: 1, baseMs: 2_000, jitterMs: 3_000, budgetMs: 8_000 });
  });

  it("defensively bounds a synthetic future hook label (not dispatchable today)", () => {
    const options = cliDispatchHydrationOptionsForLabel("hook-new", { eventName: "SomethingNew" });
    expect(options.sections).toEqual(hydrationSectionsForCliCommand("context-frame"));
    expect(options.hydrationBudgetMs).toBe(8_000);
    expect(options.degradeOnError).toBe(true);
    expect(options.quietDegrade).toBeUndefined();
  });

  it("pins fleet reads and keyed task point operations to their explicit diets", () => {
    expect(hydrationSectionsForCliCommand("fleet:status")).toEqual(["kernel", "execution"]);
    expect(hydrationSectionsForCliCommand("task-complete")).toEqual(["kernel"]);
  });

  it.each(["task:ask", "task:answer", "task:advise", "task:ack"])(
    "keeps %s independent of workspace dialogue and sessions windows",
    (command) => {
      const options = cliDispatchHydrationOptions(command);
      expect(options.sections).toEqual(["kernel"]);
      expect(options.requiredSections).toEqual(["kernel"]);
      expect(options.skipSessionWindow).toBe(true);
      expect(activeRoleKernelHydrationOptions(options)).toMatchObject({
        sections: ["kernel"], requiredSections: ["kernel"], skipSessionWindow: true
      });
    }
  );

  it.each([
    "fleet:status",
    "fleet:doctor",
    "fleet:launch",
    "fleet:onboard",
    "lane:env",
    "lane:status",
    "lane:done",
    "task-status",
    "task-complete",
    "task:messages",
    "task:watch",
    "tasks-list"
  ])("keeps %s on an explicit diet instead of full-frame fallback", (command) => {
    const diet = hydrationSectionsForCliCommand(command);

    expect(diet, `${command} fell through to full-frame hydration`).toEqual(expect.any(Array));
    expect(diet).toContain("kernel");
  });
});

describe("bounded-fallback ordering (CD-37)", () => {
  const preflightLabels = ["fleet:hosts", "fleet:sync", "fleet:onboard", "fleet:remote", "fleet:collect"] as const;

  it("bounds an undieted fleet-preflight command before layering approvals and encryption on top", () => {
    // A fleet-preflight verb that core's diet map does not cover: `sections` is undefined, which
    // means full-workspace hydration unless the bounded-fallback net runs first. No registered
    // label reaches this today (all five preflight verbs borrow invoke-tool's diet), so the
    // ordering is asserted on the resolution seam with an explicitly undieted base.
    const undieted = { ...cliDispatchHydrationOptions("invoke-tool", {}), sections: undefined };
    const fallback = fallbackDispatchHydrationSections("fleet:remote", {});
    expect(fallback.length).toBeGreaterThan(0);

    const resolved = boundDispatchHydrationOptions("fleet:remote", "fleet:remote", undieted, {});

    expect(resolved.sections, "the preflight branch replaced the diet instead of extending it")
      .toEqual(expect.arrayContaining([...fallback, "approvals", "encryption"]));
    expect(resolved.sections).toContain("kernel");
    expect(resolved.requiredSections).toEqual(expect.arrayContaining(["approvals", "encryption"]));
  });

  it("pins the precondition that makes the preflight override additive rather than a whole diet", () => {
    // The override only layers approvals/encryption on top of a real diet because every preflight
    // verb ALSO borrows invoke-tool's diet. Nothing enforces that today, and the day a preflight
    // verb is added without a diet-map entry it silently falls back instead — the exact undieted
    // case the test above has to construct by hand. Make the precondition visible when it breaks.
    const outside = [...FLEET_REMOTE_PREFLIGHT_COMMANDS].filter(
      (command) => !GOVERNED_INVOKE_DIET_COMMANDS.has(command)
    );

    expect(outside, "a fleet-preflight verb no longer borrows the governed invoke diet").toEqual([]);
    expect([...FLEET_REMOTE_PREFLIGHT_COMMANDS]).toEqual([...preflightLabels]);
  });

  it.each(preflightLabels)("keeps %s on the governed invoke diet plus approvals and encryption", (label) => {
    const governed = cliDispatchHydrationOptions("invoke-tool", {}).sections ?? [];
    expect(governed.length).toBeGreaterThan(0);

    const sections = cliDispatchHydrationOptionsForLabel(label, {}).sections ?? [];

    expect(sections).toEqual(expect.arrayContaining([...governed, "approvals", "encryption"]));
  });
});

// `seat-profile-event`, `bind-agent`, `revoke-binding`, `seat-profile`, `create-crew` and
// `add-crew-member` are one governed tool call each. The
// router decides against the tool catalog and the policy bundle, and the seat rules read the
// workspace rows: a diet missing any of them would decide against an empty collection on a cold
// live store.
describe("governed crew verbs resolve the catalog and policy sections", () => {
  it.each(["seat-profile-event", "bind-agent", "revoke-binding", "seat-profile", "create-crew", "add-crew-member"])("%s", (command) => {
    expect(GOVERNED_INVOKE_DIET_COMMANDS.has(command)).toBe(true);

    const options = cliDispatchHydrationOptionsForLabel(command, {});

    expect(options.sections).toEqual(expect.arrayContaining(["kernel", "workspace", "capabilities", "policy", "receipts"]));
    expect(options.requiredSections).toEqual(expect.arrayContaining(["capabilities", "policy"]));
    expect(options.sections).toEqual(cliDispatchHydrationOptions("invoke-tool", {}).sections);
  });
});
