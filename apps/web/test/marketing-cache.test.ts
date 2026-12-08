import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const landingPageSource = () => readFileSync(new URL("../app/(marketing)/page.tsx", import.meta.url), "utf8");
const nextConfigSource = () => readFileSync(new URL("../next.config.mjs", import.meta.url), "utf8");
const middlewareSource = () => readFileSync(new URL("../middleware.ts", import.meta.url), "utf8");

describe("marketing cache policy", () => {
  // Hub CTAs deploy with the current release via two mechanisms, both pinned:
  // 1. the middleware serves marketing HTML with a short deployment-tagged edge cache,
  // 2. the page is statically prerendered at BUILD time — every deploy rebuilds the image,
  //    so the HTML (with its build-inlined NEXT_PUBLIC_* hub links) cannot outlive a release.
  //    Per-request rendering (force-dynamic) bought no extra freshness — the links are inlined
  //    at build either way — and cost a server render per visit.
  it("keeps the landing page statically prerendered with no ISR window", () => {
    const source = landingPageSource();

    expect(source).not.toContain("force-dynamic");
    // No `export const revalidate = <seconds>` — an ISR window would let stale HTML
    // survive within a deployment's lifetime instead of being fixed at build.
    expect(source).not.toMatch(/export const revalidate/);
  });

  it("caches only apex HTML with a deployment-tagged short edge policy", () => {
    const source = middlewareSource();

    expect(source).toContain("s-maxage=300");
    expect(source).toContain("stale-while-revalidate=3600");
    expect(source).toContain("Cache-Tag");
    expect(source).toContain("X-Serai-Marketing-Deployment");
    expect(source).not.toContain("private, no-store, max-age=0, must-revalidate");
  });

  it("does not configure immutable cache headers for HTML", () => {
    const source = nextConfigSource();

    expect(source).toContain("Deliberately NOT applied to HTML");
    expect(source).not.toContain("marketing-HTML edge caching");
  });

  it("keeps stable public media URLs bounded while build fingerprints remain immutable", () => {
    // Without mp4|webm in the matcher exclusion, the middleware stamped the marketing
    // HTML cache policy (s-maxage=300) onto a 1.1MB video that never changes.
    const source = middlewareSource();
    const matcher = source.slice(source.indexOf("matcher:"));
    expect(matcher).toContain("mp4|webm");
    const config = nextConfigSource();
    expect(config).toContain("mp4|webm");
    expect(config).toContain('source: "/_next/static/:path*"');
    expect(config).toContain('value: "public, max-age=31536000, immutable"');
    const publicMedia = config.slice(config.indexOf('source: "/:all*(svg|jpg'));
    expect(publicMedia).toContain('max-age=3600, stale-while-revalidate=86400');
    expect(publicMedia).not.toContain("immutable");
  });

  it("pins HTTPS with a Strict-Transport-Security header scoped to the exact host", () => {
    const source = nextConfigSource();
    expect(source).toContain("Strict-Transport-Security");
    // www has no valid cert; the apex must not force-upgrade subdomains, so the header
    // VALUE is a bare max-age (prose may mention the directive; the value must not).
    expect(source).toMatch(/Strict-Transport-Security", value: "max-age=\d+" \}/);
  });
});
