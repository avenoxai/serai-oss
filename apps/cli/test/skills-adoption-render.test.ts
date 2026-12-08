import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  computeSkillAdoption,
  type AdoptionHookEventRow,
  type SkillAdoptionInput,
  type SkillAdoptionReadout
} from "@serai/core";

import { printHuman } from "../src/dispatch/print-human.js";

/**
 * autoskill-0912 W0-3 / DESIGN D17 — what `hub skills-adoption` PRINTS.
 *
 * The projection already knew its window had been cut to a couple of days by a saturated
 * `hook_events` feeder, and already knew the snapshot was `refresh_degraded`. The human readout
 * printed the 14-day headline anyway. These tests drive the real projection through the real
 * `printHuman` seam and pin that every caveat lands ABOVE the first number and that the acceptance
 * rate is labelled with the window it actually covers.
 */

const NOW = "2026-09-12T12:00:00.000Z";
const WS = "ws_demo";
const PROJECT = "proj_serai";

let fixtureCounter = 0;

function hookRow(createdAt: string): AdoptionHookEventRow {
  fixtureCounter += 1;
  return {
    id: `hook_evt_render_${fixtureCounter}`,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: "agent_codex",
    surface: "claude-code",
    sessionId: "sess-render",
    eventName: "SessionStart",
    createdAt,
    metadata: {
      skillHints: [{
        name: "serai-delegation",
        slug: "serai-delegation",
        skillId: "skill_serai-delegation",
        why: "matched",
        suggestionKey: `key-${fixtureCounter}`
      }]
    }
  };
}

function readout(overrides: Partial<SkillAdoptionInput> = {}): SkillAdoptionReadout {
  return computeSkillAdoption(
    {
      hookEvents: [],
      usageRecords: [],
      outcomeEvents: [],
      candidates: [],
      forgeActions: [],
      noSkillCloseouts: [],
      source: "store-snapshot",
      forgeBasis: "candidate-evidence",
      caps: { hookEvents: 2000, skillOutcomeEvents: 2000, skillAttributionEvents: 1000, receipts: 2000 },
      ...overrides
    },
    { workspaceId: WS, projectId: PROJECT }
  );
}

function render(data: SkillAdoptionReadout): string[] {
  const lines: string[] = [];
  printHuman("skills-adoption", { command: "skills-adoption", ...data }, (line) => lines.push(line));
  return lines;
}

const cappedHookInput: Partial<SkillAdoptionInput> = {
  hookEvents: [hookRow("2026-09-10T12:00:00.000Z"), hookRow("2026-09-11T12:00:00.000Z")],
  caps: { hookEvents: 2, skillOutcomeEvents: 2000, skillAttributionEvents: 1000, receipts: 2000 }
};

beforeEach(() => {
  fixtureCounter = 0;
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("skills-adoption human readout — window honesty", () => {
  it("names the effective window in the header and labels the rate with it", () => {
    const lines = render(readout({ hookEvents: [hookRow("2026-09-11T12:00:00.000Z")] }));
    // The legacy prefix other suites pin stays byte-identical; the effective window is appended.
    expect(lines[0]).toContain("skills-adoption window=14d scope=ws_demo/proj_serai");
    expect(lines[0]).toContain("effective=14d from 2026-08-29T12:00:00.000Z");
    const funnelLine = lines.find((line) => line.startsWith("funnel ["));
    expect(funnelLine).toContain("over the last 14 d");
    // Requested == effective, so there is nothing to disclaim and no caveat is printed.
    expect(funnelLine).not.toContain("requested");
    expect(lines.filter((line) => line.startsWith("! caveat"))).toEqual([]);
  });

  it("prints one caveat line per capped input, above the numbers, and labels the shortened rate", () => {
    const lines = render(readout(cappedHookInput));

    expect(lines[0]).toContain("effective=2d from 2026-09-10T12:00:00.000Z");
    const caveatLines = lines.filter((line) => line.startsWith("! caveat"));
    expect(caveatLines).toHaveLength(1);
    expect(caveatLines[0]).toContain("[input-capped]");
    expect(caveatLines[0]).toContain("hook_events hit the 2-row cap");
    expect(caveatLines[0]).toContain("not the requested 14 d");

    const caveatIndex = lines.findIndex((line) => line.startsWith("! caveat"));
    const firstNumberIndex = lines.findIndex((line) => line.startsWith("funnel ["));
    expect(caveatIndex).toBeGreaterThan(-1);
    expect(caveatIndex).toBeLessThan(firstNumberIndex);
    expect(lines[firstNumberIndex]).toContain("over the last 2 d (requested 14 d)");
    // The caveat replaces the old, vaguer truncation line rather than duplicating it.
    expect(lines.filter((line) => line.startsWith("! evidence truncated"))).toEqual([]);
  });

  it("keeps the legacy truncation line for a saturated feeder that did not shorten the window", () => {
    const lines = render(readout({
      hookEvents: [hookRow("2026-07-01T12:00:00.000Z"), hookRow("2026-09-11T12:00:00.000Z")],
      caps: { hookEvents: 2, skillOutcomeEvents: 2000, skillAttributionEvents: 1000, receipts: 2000 }
    }));
    expect(lines.filter((line) => line.startsWith("! caveat"))).toEqual([]);
    expect(lines.filter((line) => line.startsWith("! evidence truncated"))).toHaveLength(1);
    expect(lines.find((line) => line.startsWith("funnel ["))).toContain("over the last 14 d");
  });
});

describe("skills-adoption human readout — degraded hydration", () => {
  it("prints the degradation caveat before any number and before any cap caveat", () => {
    const lines = render(readout({
      ...cappedHookInput,
      hydration: {
        degraded: true,
        reason: "refresh_degraded",
        tables: ["hook_events", "sessions", "skill_attribution_events", "tool_call_receipts"]
      }
    }));

    const caveatLines = lines.filter((line) => line.startsWith("! caveat"));
    expect(caveatLines).toHaveLength(2);
    expect(caveatLines[0]).toContain("[hydration-degraded]");
    expect(caveatLines[0]).toContain("refresh_degraded");
    expect(caveatLines[0]).toContain("hook_events, sessions, skill_attribution_events, tool_call_receipts");
    expect(caveatLines[0]).toContain("floor, not a measurement");
    expect(caveatLines[1]).toContain("[input-capped]");

    const degradedIndex = lines.findIndex((line) => line.includes("[hydration-degraded]"));
    const firstNumberIndex = lines.findIndex((line) => line.startsWith("funnel ["));
    expect(degradedIndex).toBe(1);
    expect(degradedIndex).toBeLessThan(firstNumberIndex);
  });

  it("prints no caveat when hydration is healthy", () => {
    const lines = render(readout({
      hookEvents: [hookRow("2026-09-11T12:00:00.000Z")],
      hydration: { degraded: false }
    }));
    expect(lines.filter((line) => line.startsWith("! caveat"))).toEqual([]);
  });
});
