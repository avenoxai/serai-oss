import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SITE_URL } from "../lib/brand";

// Without metadataBase, Next resolves the landing's relative openGraph image (/landing/og.jpg)
// against localhost in the prerendered HTML, breaking every social unfurl of serai.run.
describe("SITE_URL / metadataBase", () => {
  it("is an absolute https production origin, not localhost", () => {
    const url = new URL(SITE_URL); // throws if not absolute
    expect(url.protocol).toBe("https:");
    expect(url.hostname).toBe("serai.run");
  });

  it("resolves a relative OG image path to the production origin (what metadataBase does)", () => {
    expect(new URL("/landing/og.jpg", SITE_URL).href).toBe("https://serai.run/landing/og.jpg");
  });

  it("is wired into the root layout's metadataBase", () => {
    const layout = readFileSync(fileURLToPath(new URL("../app/layout.tsx", import.meta.url)), "utf8");
    expect(layout).toMatch(/metadataBase:\s*new URL\(SITE_URL\)/);
  });
});
