import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

describe("UX affordance guards", () => {
  it("does not render dead topbar utility clicks", () => {
    const source = read("../components/app-shell/topbar.tsx");

    expect(source).toContain('aria-label="Notifications unavailable"');
    expect(source).toContain('title="Notifications are not available yet."');
    expect(source).toContain("disabled");
    expect(source).toContain("<Link");
    expect(source).toContain('href="/documents"');
    expect(source).toContain('aria-label="Open documents"');
  });

  it("marks unimplemented agent header actions as unavailable instead of active placeholders", () => {
    const source = read("../components/panels/agents-page-actions.tsx");

    expect(source).not.toContain("DropdownMenu");
    expect(source).not.toContain("showToast");
    expect(source).toContain('title="Time filtering is not available for this dashboard yet."');
    expect(source).toContain('title="Starting a new agent session from the web UI is not available yet."');
    expect(source.match(/disabled/g)?.length).toBe(2);
  });

  it("marks Soul and Crew mutation affordances unavailable until their flows exist", () => {
    const soul = read("../app/app/soul/page-client.tsx");
    const crew = read("../app/app/crew/page-client.tsx");

    // Soul mutation flows are CLI-only by design: the page renders a copyable CLI
    // command instead of dead disabled buttons, so no unavailable-affordance
    // placeholders may remain and no mutation buttons may be reintroduced without flows.
    expect(soul).toContain("CLI only");
    expect(soul).toContain("hub soul");
    expect(soul).not.toContain("not available yet.");
    expect(soul).not.toMatch(/<Button[^>]*disabled/);

    // Crew mutation flows are CLI-only by design, same contract as Soul above.
    expect(crew).toContain("CLI setup");
    expect(crew).toContain("hub seat-profile");
    expect(crew).not.toContain("not available yet.");
    expect(crew).not.toMatch(/<Button[^>]*disabled/);
  });

  it("surfaces document property edit failures instead of swallowing them", () => {
    const source = read("../app/app/documents/documents-browser.tsx");
    const controller = read("../app/app/documents/document-write-controller.ts");

    expect(source).toContain("showErrorToast");
    expect(controller).toContain('}, "Property update failed");');
    expect(controller).toContain('throw new Error(body.error ?? `${failureLabel} (${response.status}).`)');
    expect(source).toContain('description: error instanceof Error ? error.message : "Could not save the frontmatter change."');
  });

  it("keeps graph header copy aligned with governed editing controls", () => {
    const source = read("../app/app/graph/page-client.tsx");

    expect(source).not.toContain("Read-only for now");
    expect(source).toContain("edits go through governed graph mutations");
  });

  it("does not render an inert Skill Forge detail control", () => {
    const source = read("../components/panels/panel-skill-forge.tsx");

    expect(source).not.toContain("View Details");
    expect(source).not.toContain("<Button");
    expect(source).toContain('viewAllHref={`${APP_BASE}/skills`}');
  });
});
