import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { BRAND_ASSETS, BRAND_DESCRIPTION, BRAND_NAME } from "../lib/brand";

const testDir = dirname(fileURLToPath(import.meta.url));
const appRoot = join(testDir, "..");

function assetPath(publicPath: string) {
  if (publicPath === "/favicon.svg") return join(appRoot, "public", "favicon.svg");
  return join(appRoot, "public", publicPath.replace(/^\//, ""));
}

function readAsset(publicPath: string) {
  return readFileSync(assetPath(publicPath), "utf8");
}

describe("apps/web brand assets", () => {
  it("keeps the canonical Serai brand copy centralized", () => {
    expect(BRAND_NAME).toBe("Serai");
    expect(BRAND_DESCRIPTION).toMatch(/Agent-first memory/);
  });

  it.each([
    ["mark", BRAND_ASSETS.mark],
    ["wordmark", BRAND_ASSETS.wordmark],
    ["lockup", BRAND_ASSETS.lockup],
    ["favicon", BRAND_ASSETS.favicon]
  ])("ships a public %s SVG asset", (_label, publicPath) => {
    expect(publicPath).toMatch(/^\/.+\.svg$/);
    expect(existsSync(assetPath(publicPath))).toBe(true);
    expect(readAsset(publicPath)).toContain("<svg");
  });

  it("keeps the mark, wordmark, and lockup available as separate assets", () => {
    expect(BRAND_ASSETS.mark).not.toBe(BRAND_ASSETS.wordmark);
    expect(BRAND_ASSETS.lockup).not.toBe(BRAND_ASSETS.mark);
    expect(BRAND_ASSETS.lockup).not.toBe(BRAND_ASSETS.wordmark);
  });

  it.each([BRAND_ASSETS.mark, BRAND_ASSETS.wordmark, BRAND_ASSETS.lockup, BRAND_ASSETS.favicon])(
    "keeps %s vector-only",
    (publicPath) => {
      const svg = readAsset(publicPath);
      expect(svg).toContain("viewBox");
      expect(svg).not.toMatch(/<image\b/i);
      expect(svg).not.toMatch(/linearGradient|radialGradient|filter=/i);
    }
  );

  it("ships the source-traced Serai shield geometry for the icon mark", () => {
    const svg = readAsset(BRAND_ASSETS.mark);
    expect(svg).toContain("viewBox=\"0 0 1024 1024\"");
    expect(svg).toContain("M734.007446,718.950928");
    expect(svg.match(/<path /g)).toHaveLength(3);
    expect(svg).not.toContain("mask");
  });

  it("renders the exact Serai wordmark text in wordmark and lockup assets", () => {
    expect(readAsset(BRAND_ASSETS.wordmark)).toMatch(/>\s*Serai\s*<\/text>/);
    expect(readAsset(BRAND_ASSETS.lockup)).toMatch(/>\s*Serai\s*<\/text>/);
  });

  it("ships theme-adaptive favicon + App Router icon (black on light, white on dark) while the logo mark stays static black", () => {
    const appIconSvg = readFileSync(join(appRoot, "app", "icon.svg"), "utf8");

    // Browser-tab icons adapt to the OS theme: black default, white under dark mode.
    for (const svg of [readAsset(BRAND_ASSETS.favicon), appIconSvg]) {
      expect(svg).toMatch(/@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)/i);
      expect(svg).toMatch(/\.shield\s*\{\s*fill:\s*#000000\s*\}/i); // light-mode default
      expect(svg).toMatch(/prefers-color-scheme:\s*dark\s*\)\s*\{\s*\.shield\s*\{\s*fill:\s*#ffffff/i); // dark override
      // No hardcoded per-path fill should pin the icon to one color anymore.
      expect(svg).not.toMatch(/<path[^>]*fill="#/i);
    }

    // The on-brand logo mark is NOT adaptive — it stays a static black fill.
    const markSvg = readAsset(BRAND_ASSETS.mark);
    expect(markSvg).not.toMatch(/prefers-color-scheme/i);
    expect(markSvg).toMatch(/fill="#000000"/i);
    expect(markSvg).not.toMatch(/#ffffff/i);
  });

  it("keeps the two tab-icon copies byte-identical so they cannot drift apart", () => {
    // The same artwork ships twice on purpose: app/icon.svg is the App Router metadata
    // convention, public/favicon.svg answers direct /favicon.svg requests from crawlers and
    // older clients. Two copies of one image is a drift hazard — edit one, forget the other,
    // and the tab icon silently differs by entry path. The test above checks both have the
    // same *properties*; this pins them to the same *bytes*, which is the invariant that
    // actually prevents divergence. If they ever need to differ, change this deliberately.
    const favicon = readAsset(BRAND_ASSETS.favicon);
    const appIcon = readFileSync(join(appRoot, "app", "icon.svg"), "utf8");
    expect(appIcon).toBe(favicon);
  });
});
