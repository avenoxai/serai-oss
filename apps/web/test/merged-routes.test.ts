import { describe, expect, it } from "vitest";

// Feature-consolidation contract: routes merged into a parameterized surface
// keep their old URLs alive as redirect stubs so bookmarks, deep links, and
// agent-emitted hub URLs never 404. next/navigation's redirect() throws a
// NEXT_REDIRECT error whose digest carries the target — calling the page is
// the real behavior, not a source pin.

async function redirectTargetOf(page: () => unknown): Promise<string> {
  try {
    await page();
  } catch (error) {
    const digest = (error as { digest?: string }).digest ?? "";
    expect(digest, "page must throw NEXT_REDIRECT").toContain("NEXT_REDIRECT");
    // digest shape: NEXT_REDIRECT;<type>;<url>;<status>;
    return digest.split(";")[2] ?? "";
  }
  throw new Error("page rendered instead of redirecting");
}

describe("merged routes redirect to their consolidated surface", () => {
  it("/capabilities (one-card landing) → /tools", async () => {
    const { default: CapabilitiesPage } = await import("../app/app/capabilities/page");
    expect(await redirectTargetOf(CapabilitiesPage)).toBe("/tools");
  });

  it("/context (bundle roll-up view) → /knowledge", async () => {
    const { default: ContextPage } = await import("../app/app/context/page");
    expect(await redirectTargetOf(ContextPage)).toBe("/knowledge");
  });

  it("/war-room (live view) → /activity", async () => {
    const { default: WarRoomPage } = await import("../app/app/war-room/page");
    expect(await redirectTargetOf(WarRoomPage)).toBe("/activity");
  });

  it("/runs (durable view) → /activity?view=history", async () => {
    const { default: RunsPage } = await import("../app/app/runs/page");
    expect(await redirectTargetOf(RunsPage)).toBe("/activity?view=history");
  });

  it("/triggers (initiator registrations) → /automations", async () => {
    const { default: TriggersPage } = await import("../app/app/triggers/page");
    expect(await redirectTargetOf(TriggersPage)).toBe("/automations");
  });

  it("/schedules (recurrence initiators) → /automations?kind=schedule", async () => {
    const { default: SchedulesPage } = await import("../app/app/schedules/page");
    expect(await redirectTargetOf(SchedulesPage)).toBe("/automations?kind=schedule");
  });
});
