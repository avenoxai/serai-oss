import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: unknown }) =>
    createElement("a", { href, ...(rest as Record<string, unknown>) }, children as never)
}));

import { LandingFooter } from "../components/landing/landing-footer";

function read(rel: string): string {
  return readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
}

// These two routes/components were "use client" with no interactivity; dropping the directive makes
// them server components (smaller client bundle) while their interactive children (ApiKeysPanel,
// EmberField is CSS-only) are unaffected. Output must be unchanged.
describe("RSC boundary push-down", () => {
  it("LandingFooter renders as a server component, producing its static columns", () => {
    const html = renderToStaticMarkup(createElement(LandingFooter));
    expect(html).toContain("Product");
    expect(html).toContain("The Gate");
    expect(html).toMatch(/<a[^>]+href="\/architecture"[^>]*>Architecture<\/a>/);
  });

  it("neither the landing footer nor the settings page declares 'use client'", () => {
    expect(read("../components/landing/landing-footer.tsx")).not.toContain('"use client"');
    expect(read("../app/app/settings/page.tsx")).not.toContain('"use client"');
  });

  it("neither file imports a client-only React hook (which would force the boundary back)", () => {
    for (const rel of ["../components/landing/landing-footer.tsx", "../app/app/settings/page.tsx"]) {
      const src = read(rel);
      expect(src, `${rel} uses a client hook`).not.toMatch(/\buseState\b|\buseEffect\b|\buseRef\b|\buseId\b/);
    }
  });
});
