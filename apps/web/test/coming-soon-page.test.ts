import { existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

// Source-level contract for the pre-launch waitlist page. A background that 404s or a source
// order that skips AVIF is invisible in unit tests but obvious to every visitor, so the
// referenced files are asserted to actually exist — same discipline as brand-assets.test.ts.

const testDir = dirname(fileURLToPath(import.meta.url));
const appRoot = join(testDir, "..");
const page = readFileSync(join(appRoot, "app", "coming-soon", "page.tsx"), "utf8");

const publicFile = (p: string) => join(appRoot, "public", p.replace(/^\//, ""));

describe("coming-soon page background", () => {
  it.each(["/coming-soon/gate.avif", "/coming-soon/gate.webp", "/coming-soon/gate.jpg"])(
    "references %s and ships the file",
    (asset) => {
      expect(page).toContain(asset);
      expect(existsSync(publicFile(asset)), `${asset} is referenced but missing from public/`).toBe(true);
    }
  );

  it("negotiates AVIF before WebP before the raster fallback", () => {
    const avif = page.indexOf("gate.avif");
    const webp = page.indexOf("gate.webp");
    const jpg = page.indexOf("gate.jpg");
    expect(avif).toBeGreaterThan(-1);
    // <source> order IS the negotiation order — a browser takes the first type it supports.
    expect(avif).toBeLessThan(webp);
    expect(webp).toBeLessThan(jpg);
  });

  it("keeps every encoding materially smaller than the 2.3MB source render", () => {
    for (const asset of ["/coming-soon/gate.avif", "/coming-soon/gate.webp", "/coming-soon/gate.jpg"]) {
      expect(statSync(publicFile(asset)).size).toBeLessThan(400 * 1024);
    }
  });

  it("orders the encodings smallest-first so the negotiation actually saves bytes", () => {
    const size = (p: string) => statSync(publicFile(p)).size;
    expect(size("/coming-soon/gate.avif")).toBeLessThan(size("/coming-soon/gate.webp"));
    expect(size("/coming-soon/gate.webp")).toBeLessThan(size("/coming-soon/gate.jpg"));
  });

  it("loads the background eagerly — it is the page's entire visual, not a below-fold image", () => {
    expect(page).toContain('loading="eager"');
    expect(page).not.toContain('loading="lazy"');
  });

  it("keeps the background decorative so screen readers skip straight to the copy", () => {
    expect(page).toMatch(/<picture[^>]*aria-hidden/);
    expect(page).toContain('alt=""');
  });

  it("paints the content above the background and scrim layers", () => {
    // Without z-10 the copy can end up under the absolutely-positioned art on some stacking paths.
    expect(page).toMatch(/relative z-10[^"]*"/);
  });
});

describe("coming-soon page copy", () => {
  it("states the private-beta posture and the single-email promise", () => {
    expect(page).toMatch(/Private beta/i);
    expect(page).toMatch(/One email when access opens/i);
  });

  it("renders the waitlist form rather than linking into the gated hub", () => {
    expect(page).toContain("WaitlistForm");
    // A CTA into the hub would bounce straight back to this page while closed.
    expect(page).not.toMatch(/HUB_HOME_URL|Enter the Hub/);
  });
});
