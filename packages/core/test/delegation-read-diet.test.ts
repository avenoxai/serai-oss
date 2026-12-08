import { describe, expect, it } from "vitest";

import { DELEGATION_NARROW_READ_SDK_IMPACT } from "../src/sdk-evolution.js";
import {
  CLI_TASK_KEYED_WATCH_POLL_SECTIONS,
  cliDispatchHydrationOptions,
  hydrationSectionsForCliCommand,
  type HubStoreHydrationFacetName
} from "../src/store/hydration.js";
import {
  SUPABASE_REFRESH_SECTIONS_BY_TABLE,
  normalizeRefreshSections,
  shouldRefreshSection
} from "../src/supabase/refresh-config.js";

/** Would a refresh carrying this diet actually read the facet (alias expansion included)? */
function reads(diet: HubStoreHydrationFacetName[] | undefined, facet: HubStoreHydrationFacetName): boolean {
  return shouldRefreshSection(normalizeRefreshSections(diet), facet);
}

function diet(command: string, input: Parameters<typeof hydrationSectionsForCliCommand>[1] = {}) {
  const sections = hydrationSectionsForCliCommand(command, input);
  return sections ? [...sections] : undefined;
}

describe("SP-8 · task-keyed delegation reads hydrate the kernel, not the workspace window", () => {
  it("collapses `task:messages --taskId` to the identity kernel", () => {
    expect(diet("task:messages", { taskScoped: true })).toEqual(["kernel"]);
  });

  it.each([
    "execution",
    "executionControl",
    "executionEvents",
    "receipts",
    "documents",
    "skills",
    "scratchpad"
  ] as const)("does not read the %s facet for a task-keyed message read", (facet) => {
    expect(reads(diet("task:messages", { taskScoped: true }), facet)).toBe(false);
  });

  it("keeps the workspace window for `task:messages` WITHOUT a taskId (there is no key to read by)", () => {
    const sections = diet("task:messages");
    expect(reads(sections, "executionControl")).toBe(true);
    // Narrowed already (G-series): the wide `execution` alias also pulled run_events and
    // war_room_events, tables this verb never consumes.
    expect(reads(sections, "executionEvents")).toBe(false);
    expect(reads(sections, "receipts")).toBe(false);
  });

  it("leaves every other verb's diet untouched when a taskId happens to be present", () => {
    // task:watch is deliberately absent: SP-8-b gives it its own task-keyed diet below.
    for (const command of ["task:brief", "task:ask", "tasks-list", "task-status", "task:claims-widen"]) {
      expect(diet(command, { taskScoped: true }), command).toEqual(diet(command));
    }
  });

  it("drops the executionControl window from a task-keyed `task:watch` but keeps the run-event one", () => {
    const keyed = diet("task:watch", { taskScoped: true });
    expect(keyed).toEqual(["kernel", "executionEvents"]);
    expect(reads(keyed, "executionControl")).toBe(false);
    // Progress notes, the sequence/runBounds cursor and the delegate-silence liveness
    // projection are all run_events derived — the keyed task read cannot serve them.
    expect(reads(keyed, "executionEvents")).toBe(true);
    // Named narrowly, not through the wide `execution` alias that drags the control window back in.
    expect(reads(keyed, "execution")).toBe(false);
  });

  it("keeps the wide execution alias for an all-tasks `task:watch`", () => {
    const wide = diet("task:watch");
    expect(reads(wide, "executionControl")).toBe(true);
    expect(reads(wide, "executionEvents")).toBe(true);
    // The all-tasks watch genuinely needs the workspace window: there is no single key to read by.
    expect(wide).not.toEqual(diet("task:watch", { taskScoped: true }));
  });

  it("narrows a task-keyed watch TICK to the run-event window alone", () => {
    expect([...CLI_TASK_KEYED_WATCH_POLL_SECTIONS]).toEqual(["executionEvents"]);
    expect(reads([...CLI_TASK_KEYED_WATCH_POLL_SECTIONS], "executionControl")).toBe(false);
    // kernel is exempt from every diet (refresh always re-reads it), so a tick that refreshes
    // at all still pays that residue — which is why `task ask --wait`, whose keyed read needs
    // no facet at all, skips the refresh outright instead of narrowing it.
    expect(reads([...CLI_TASK_KEYED_WATCH_POLL_SECTIONS], "kernel")).toBe(true);
  });

  it("keeps `task:ask` off the receipt ledger and the run-event window", () => {
    const sections = diet("task:ask");
    expect(reads(sections, "executionControl")).toBe(false);
    expect(reads(sections, "receipts")).toBe(false);
    expect(reads(sections, "executionEvents")).toBe(false);
    expect(reads(sections, "documents")).toBe(false);
  });

  it("carries the narrowed diet through the dispatch options the CLI actually passes", () => {
    const options = cliDispatchHydrationOptions("task:messages", { taskScoped: true, machineOutput: true });
    expect(options.sections).toEqual(["kernel"]);
    expect(options.degradeOnError).toBe(true);
  });
});

describe("SP-8 · the residual kernel read a diet cannot narrow", () => {
  it("documents that the workspace `sessions` window belongs to the kernel facet", () => {
    // The 1000-row `sessions` read (supabase/refresh.ts, `select *` windowed by updated_at) is
    // tagged `kernel`, and shouldRefreshSection() answers TRUE for kernel no matter what diet a
    // caller names — so no diet entry can drop it. That is why the SP-8 fix removes REPEATED
    // hydration from the wait loop rather than trying to diet the sessions read away.
    expect(SUPABASE_REFRESH_SECTIONS_BY_TABLE.sessions).toEqual(["kernel"]);
    expect(reads(["executionControl"], "kernel")).toBe(true);
    expect(reads([], "kernel")).toBe(true);
  });

  it("still reaches delegation rows only through the execution family, which the keyed read replaces", () => {
    expect(SUPABASE_REFRESH_SECTIONS_BY_TABLE.delegation_messages).toEqual(["execution"]);
    expect(SUPABASE_REFRESH_SECTIONS_BY_TABLE.workflow_tasks).toEqual(["execution"]);
    expect(reads(["kernel"], "executionControl")).toBe(false);
  });
});

describe("SP-8 · SDK-impact decision travels with the change", () => {
  it("classifies every piece of the narrowing as runtime-only, owned by existing capabilities", () => {
    expect(DELEGATION_NARROW_READ_SDK_IMPACT.ownerCapabilities).toEqual(["delegationReadModel", "kernel"]);
    for (const piece of [
      DELEGATION_NARROW_READ_SDK_IMPACT.keyedPollReads,
      DELEGATION_NARROW_READ_SDK_IMPACT.taskScopedHydrationDiet,
      DELEGATION_NARROW_READ_SDK_IMPACT.degradedDelegationReadEnvelope,
      DELEGATION_NARROW_READ_SDK_IMPACT.taskKeyedWatchScope
    ]) {
      expect(piece.disposition).toBe("runtime-only");
      expect(piece.reason.length).toBeGreaterThan(80);
    }
  });
});
