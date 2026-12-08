import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Inbox } from "lucide-react";
import { NAV_AREA_IDS } from "../lib/nav";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: unknown }) =>
    createElement("a", { href, ...(rest as Record<string, unknown>) }, children as never)
}));

import { AreaHero } from "../components/ui-bits/area-hero";
import { EmptyState } from "../components/ui-bits/empty-state";
import { AreaLandingPage } from "../components/app-shell/area-landing";

function readSource(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");
}

function hasUseClientDirective(source: string): boolean {
  return source
    .split("\n")
    .map((line) => line.trim())
    .some((line) => /^(["'])use client\1;?$/.test(line));
}

describe("illustration assets", () => {
  // Every nav area must have its hero asset on disk — a typo in the
  // areaIllustrations map or a deleted file would otherwise 404 silently.
  it.each(NAV_AREA_IDS.map((id) => [id] as const))(
    "ships a hero illustration for area %s",
    (areaId) => {
      const asset = fileURLToPath(
        new URL(`../public/illustrations/${areaId}.png`, import.meta.url)
      );
      expect(existsSync(asset)).toBe(true);
    }
  );

  it("ships the empty-state lantern asset referenced by EmptyState", () => {
    const asset = fileURLToPath(
      new URL("../public/illustrations/empty-lantern.png", import.meta.url)
    );
    expect(existsSync(asset)).toBe(true);
  });

  it("renders every area landing with its illustration wired in", () => {
    for (const areaId of NAV_AREA_IDS) {
      const html = renderToString(createElement(AreaLandingPage, { areaId }));
      // next/image URL-encodes the src into /_next/image?url=..., so assert on
      // the filename, which survives encoding.
      expect(html).toContain(`${areaId}.png`);
    }
  });
});

describe("AreaHero", () => {
  it("stays a Server Component (no use client directive)", () => {
    expect(hasUseClientDirective(readSource("../components/ui-bits/area-hero.tsx"))).toBe(false);
  });

  it("renders title, tagline, eyebrow, and the screen-blend illustration", () => {
    const html = renderToString(
      createElement(AreaHero, {
        title: "Governance",
        tagline: "Approvals and receipts.",
        eyebrow: "Serai hub",
        illustration: "/illustrations/governance.png"
      })
    );
    expect(html).toContain("Governance");
    expect(html).toContain("Approvals and receipts.");
    expect(html).toContain("Serai hub");
    expect(html).toContain("mix-blend-screen");
    expect(html).toContain("governance.png");
  });

  it("omits tagline and eyebrow blocks when not provided", () => {
    const html = renderToString(
      createElement(AreaHero, { title: "Bare", illustration: "/illustrations/workspace.png" })
    );
    expect(html).toContain("Bare");
    expect(html).not.toContain("Serai hub");
  });
});

describe("EmptyState", () => {
  it("stays a Server Component (no use client directive)", () => {
    expect(hasUseClientDirective(readSource("../components/ui-bits/empty-state.tsx"))).toBe(false);
  });

  it("defaults to the lantern illustration medallion", () => {
    const html = renderToString(
      createElement(EmptyState, { title: "Nothing yet", description: "Soon." })
    );
    expect(html).toContain("Nothing yet");
    expect(html).toContain("Soon.");
    expect(html).toContain("empty-lantern.png");
  });

  it("uses the icon variant instead of the lantern when an icon is passed", () => {
    const html = renderToString(
      createElement(EmptyState, { title: "No rows", icon: Inbox })
    );
    expect(html).toContain("No rows");
    expect(html).not.toContain("empty-lantern.png");
  });

  it("renders an action slot when provided", () => {
    const html = renderToString(
      createElement(EmptyState, {
        title: "Empty",
        action: createElement("button", null, "Create one")
      })
    );
    expect(html).toContain("Create one");
  });
});
