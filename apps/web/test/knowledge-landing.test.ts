import { createElement, type ReactNode } from "react";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { KnowledgePageClient } from "../app/app/knowledge/page-client";
import { createTestQueryClient, renderWithHubProviders, seedDashboard } from "./helpers/render-with-hub-providers";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children?: ReactNode }) =>
    createElement("a", { href, ...(rest as Record<string, unknown>) }, children)
}));

vi.mock("next/image", () => ({
  default: ({ src, alt }: { src: unknown; alt?: string }) =>
    createElement("img", { src: String(src), alt: alt ?? "" })
}));

describe("Knowledge landing (absorbed /context)", () => {
  it("renders the compiled bundle tiles above the facet cards", () => {
    const client = createTestQueryClient();
    seedDashboard(client, "knowledge", {
      source: "supabase",
      workspaceId: "ws-test",
      projectId: "proj-test",
      contextBundle: {
        scope: "ws-test · proj-test",
        tiles: [
          { id: "memories", label: "Memories", value: "12", updatedMinAgo: 3 },
          { id: "documents", label: "Documents", value: "7", updatedMinAgo: 0 }
        ]
      }
    });

    const html = renderWithHubProviders(createElement(KnowledgePageClient), { client });

    expect(html).toContain("Compiled context bundle");
    expect(html).toContain("ws-test · proj-test");
    expect(html).toContain("Memories");
    expect(html).toContain("Updated 3m ago");
    for (const href of ["/documents", "/memory", "/skills", "/soul", "/crew"]) {
      expect(html, `missing facet card ${href}`).toContain(`href="${href}"`);
    }
    expect(html.indexOf("Compiled context bundle")).toBeLessThan(html.indexOf('href="/documents"'));
  });

  it("keeps the facet cards working when the bundle read degrades", () => {
    const source = readFileSync(new URL("../app/app/knowledge/page-client.tsx", import.meta.url), "utf8");

    expect(source).toContain('<AreaLandingPage areaId="knowledge">');
    expect(source).toContain('title="Context bundle unavailable"');
    expect(source).toContain("dataStateFromThrown(query.error)");
    expect(source.indexOf('<AreaLandingPage areaId="knowledge">')).toBeLessThan(
      source.indexOf('title="Context bundle unavailable"')
    );
  });
});
