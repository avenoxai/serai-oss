import { createElement, type ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

// Hoisted so the next/navigation mock (also hoisted) can read it.
const nav = vi.hoisted(() => ({ pathname: "/documents" }));

vi.mock("next/navigation", () => ({
  usePathname: () => nav.pathname,
  useRouter: () => ({ prefetch: vi.fn() })
}));

// Render next/link as a plain anchor so we don't need an app-router context.
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: unknown }) =>
    createElement("a", { href, ...(rest as Record<string, unknown>) }, children as never)
}));

import { SectionTabs } from "../components/app-shell/section-tabs";
import { HubQueryProvider } from "../components/providers/hub-query-provider";
import { HubScopeProvider } from "../components/app-shell/hub-scope-context";

// The tabs now warm dashboard queries on hover, so they read the QueryClient + hub scope contexts.
// These are transparent providers (no DOM of their own), so the markup assertions are unchanged —
// including the empty-string cases (a null child still renders to "").
function withShell(node: ReactElement) {
  return createElement(HubQueryProvider, {
    children: createElement(HubScopeProvider, {
      defaultWorkspaceId: "ws_test",
      defaultProjectId: null,
      workspaceIds: ["ws_test"],
      children: node
    })
  });
}

function render(pathname: string): string {
  nav.pathname = pathname;
  return renderToString(withShell(createElement(SectionTabs)));
}

describe("SectionTabs", () => {
  afterEach(() => {
    nav.pathname = "/documents";
  });

  it("renders every facet of the active area as a tab", () => {
    const html = render("/documents");
    for (const label of ["Documents", "Memory", "Skills", "Soul", "Crew"]) {
      expect(html, `missing tab ${label}`).toContain(label);
    }
    for (const href of ["/documents", "/memory", "/skills", "/soul", "/crew"]) {
      expect(html).toContain(`href="${href}"`);
    }
  });

  it("marks exactly one tab as the current page", () => {
    const html = render("/documents");
    const active = html.match(/aria-current="page"/g) ?? [];
    expect(active).toHaveLength(1);
  });

  it("resolves the active tab from a deep sub-path", () => {
    const html = render("/documents/doc_42");
    // Knowledge facets are shown, with Documents (not Context) active.
    expect(html).toContain("Documents");
    expect((html.match(/aria-current="page"/g) ?? [])).toHaveLength(1);
    const activeIsDocuments = /<a[^>]*href="\/documents"[^>]*aria-current="page"/.test(html);
    expect(activeIsDocuments).toBe(true);
  });

  it("switches facet set when the area changes", () => {
    const html = render("/recipes");
    // Automations area: Overview (the merged initiator surface) + Recipes.
    for (const label of ["Overview", "Recipes"]) {
      expect(html).toContain(label);
    }
    expect(html).toContain('href="/automations"');
    expect(html).not.toContain("Documents");
  });

  it("renders the default facet set on canonical area routes", () => {
    const html = render("/knowledge");
    for (const label of ["Overview", "Documents", "Memory", "Skills", "Soul", "Crew"]) {
      expect(html).toContain(label);
    }
    expect((html.match(/aria-current="page"/g) ?? [])).toHaveLength(1);
    const overviewActive = /<a[^>]*href="\/knowledge"[^>]*aria-current="page"/.test(html);
    expect(overviewActive).toBe(true);
  });

  it("shows the Command Center facets on the bare hub root", () => {
    // "/" is the default landing (rewritten to /app/command-center); the strip
    // must appear with Agents active, not vanish.
    const html = render("/");
    for (const label of ["Agents", "Activity"]) {
      expect(html).toContain(label);
    }
    expect(html).toContain("Overview");
    expect((html.match(/aria-current="page"/g) ?? [])).toHaveLength(1);
    const overviewActive = /<a[^>]*href="\/command-center"[^>]*aria-current="page"/.test(html);
    expect(overviewActive).toBe(true);
  });

  it("renders the Capabilities strip for Connectors, Templates, and Operations", () => {
    const tools = render("/tools");
    expect(tools).toContain("Overview");
    expect(tools).toContain("Templates");
    expect(tools).toContain('href="/templates"');
    expect(tools).toContain("Operations");
    expect(tools).toContain('href="/operations"');
    expect(/<a[^>]*href="\/tools"[^>]*aria-current="page"/.test(tools)).toBe(true);

    const operations = render("/operations");
    expect(operations).toContain("Operations");
    expect(/<a[^>]*href="\/operations"[^>]*aria-current="page"/.test(operations)).toBe(true);

    const templates = render("/templates");
    expect(templates).toContain("Templates");
    expect(/<a[^>]*href="\/templates"[^>]*aria-current="page"/.test(templates)).toBe(true);

    // The old landing route is a redirect stub outside the nav model.
    expect(render("/capabilities")).toBe("");
  });

  it("renders nothing outside the hub nav", () => {
    expect(render("/login")).toBe("");
    expect(render("/totally-unknown")).toBe("");
  });
});
