import { describe, expect, it } from "vitest";
import { HOOK_EVENT_NAMES, hubStoreHydrationFacetNames, resolveContextReadRequirements, type HookEventName } from "@serai/core";
import { harnessRefreshSections } from "../src/harness-sections.js";

const PRE_TOOL_CALL_EVENTS = ["PreToolUse", "PermissionRequest"] as const;
const POST_TOOL_CALL_EVENTS = ["PostToolUse"] as const;
const PER_TOOL_CALL_EVENTS = [...PRE_TOOL_CALL_EVENTS, ...POST_TOOL_CALL_EVENTS] as const;
const SUBAGENT_EVENTS = ["SubagentStart", "SubagentStop"] as const;
const USER_PROMPT_EVENTS = ["UserPromptSubmit"] as const;
const CLOSEOUT_EVENTS = ["Stop", "PreCompact"] as const;
const CONTEXT_REFRESH_EVENTS = ["SessionStart", "PostCompact"] as const;
const FULL_REFRESH_EVENTS = ["DocumentCreated", "DocumentChanged"] as const;

describe("harnessRefreshSections", () => {
  it("covers every representable hook event exactly once across the three tiers", () => {
    // Exhaustiveness pin: a new HookEventName must be deliberately assigned a
    // tier here, not silently inherit one.
    const tiers = [...PER_TOOL_CALL_EVENTS, ...SUBAGENT_EVENTS, ...USER_PROMPT_EVENTS, ...CLOSEOUT_EVENTS, ...CONTEXT_REFRESH_EVENTS, ...FULL_REFRESH_EVENTS].sort();
    expect(tiers).toEqual([...HOOK_EVENT_NAMES].sort());
  });

  it.each([...PRE_TOOL_CALL_EVENTS])("scopes %s to the pre-tool-call facet diet", (eventName) => {
    const sections = harnessRefreshSections(eventName);
    expect(sections).toBeDefined();
    expect([...sections!].sort()).toEqual(["capabilities", "governance", "host", "kernel"]);
  });

  it("scopes PostToolUse to the governance parts it reads, without the broad governance alias", () => {
    expect(harnessRefreshSections("PostToolUse")).toEqual(["kernel", "capabilities", "receipts", "policy", "resourceAudience", "host"]);
  });

  it.each([...SUBAGENT_EVENTS])("scopes %s to profile + audit facets", (eventName) => {
    const sections = harnessRefreshSections(eventName);
    expect(sections).toBeDefined();
    expect([...sections!].sort()).toEqual(["governance", "host", "kernel"]);
  });

  it.each([...USER_PROMPT_EVENTS])("scopes %s to the prompt staleness and skill-hint diet", (eventName) => {
    const sections = harnessRefreshSections(eventName);
    expect(sections).toBeDefined();
    expect([...sections!].sort()).toEqual(["execution", "governance", "host", "kernel", "knowledge"]);
    expect(sections).not.toContain("capabilities");
  });

  it.each([...CLOSEOUT_EVENTS])("keeps %s off both Forge observation hydration modes", (eventName) => {
    const sections = harnessRefreshSections(eventName);
    expect(sections).toEqual(["kernel", "skills", "skillUsage", "goals", "memory", "receipts", "host", "worklog", "execution"]);
    expect(sections).not.toContain("skillForgeObservationWindow");
    expect(sections).not.toContain("skillForgeObservations");
  });

  it.each([...FULL_REFRESH_EVENTS])("keeps the full refresh for %s", (eventName) => {
    // These events compile the full context bundle or are hub-owned audit events,
    // so scoping them would risk wrong decisions.
    expect(harnessRefreshSections(eventName)).toBeUndefined();
  });

  it.each(CONTEXT_REFRESH_EVENTS)("prepares %s with the bounded shared context read", eventName => {
    const requirements = resolveContextReadRequirements({ mode: eventName === "SessionStart" ? "bootstrap" : "frame" });
    expect(harnessRefreshSections(eventName)).toEqual(requirements.sections);
    expect(requirements.sections).toEqual(expect.arrayContaining(requirements.requiredSections));
    expect(requirements.requiredSections).toEqual(expect.arrayContaining(["kernel", "host", "resourceAudience", "workspace", "tuning"]));
    expect(requirements.hydrationBudgetMs).toBe(eventName === "SessionStart" ? 4_000 : 8_000);
  });

  it("only ever names real store facets", () => {
    for (const eventName of HOOK_EVENT_NAMES) {
      for (const section of harnessRefreshSections(eventName) ?? []) {
        expect(hubStoreHydrationFacetNames).toContain(section);
      }
    }
  });

  describe("load-bearing facets in every scoped diet", () => {
    const scopedEvents = [...PER_TOOL_CALL_EVENTS, ...SUBAGENT_EVENTS, ...USER_PROMPT_EVENTS];

    it.each(scopedEvents)("%s hydrates kernel (actor single-match needs actors/members)", (eventName) => {
      expect(harnessRefreshSections(eventName)).toContain("kernel");
    });

    it.each([...PRE_TOOL_CALL_EVENTS, ...SUBAGENT_EVENTS, ...USER_PROMPT_EVENTS])("%s hydrates governance (appendReceipt chains previousReceiptHash from hydrated receipts)", (eventName) => {
      expect(harnessRefreshSections(eventName)).toContain("governance");
    });

    it("PostToolUse hydrates receipts directly for appendReceipt hash chaining", () => {
      expect(harnessRefreshSections("PostToolUse")).toContain("receipts");
      expect(harnessRefreshSections("PostToolUse")).not.toContain("governance");
      // Tool resolution reads share grants and crew membership; failure recall reads enrichment feedback.
      expect(harnessRefreshSections("PostToolUse")).toEqual(expect.arrayContaining(["policy", "resourceAudience"]));
      for (const dropped of ["tuning", "approvals", "encryption"]) {
        expect(harnessRefreshSections("PostToolUse")).not.toContain(dropped);
      }
    });

    it.each(scopedEvents)("%s hydrates host (enforcement posture reads harnessProfiles)", (eventName) => {
      expect(harnessRefreshSections(eventName)).toContain("host");
    });

    it.each([...PER_TOOL_CALL_EVENTS, ...SUBAGENT_EVENTS])("%s skips the heavy corpus facets (knowledge/execution)", (eventName) => {
      const sections = harnessRefreshSections(eventName)!;
      expect(sections).not.toContain("knowledge");
      expect(sections).not.toContain("execution");
    });
  });

  it("returns a fresh array per call so callers cannot poison the shared diet", () => {
    const first = harnessRefreshSections("PreToolUse")!;
    first.push("knowledge" as (typeof first)[number]);
    expect(harnessRefreshSections("PreToolUse")).not.toContain("knowledge");
  });

  it("treats an unknown future event as full refresh (fail-safe default)", () => {
    expect(harnessRefreshSections("SomeFutureEvent" as HookEventName)).toBeUndefined();
  });
});
