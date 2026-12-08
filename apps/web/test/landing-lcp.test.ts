import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const page = readFileSync(fileURLToPath(new URL("../app/(marketing)/page.tsx", import.meta.url)), "utf8");
const layout = readFileSync(fileURLToPath(new URL("../app/(marketing)/layout.tsx", import.meta.url)), "utf8");

describe("landing hero LCP", () => {
  it("preloads the hero poster image (the unconditional LCP) at high priority", () => {
    expect(page).toContain('from "react-dom"');
    expect(page).toContain('preload("/landing/hero.webp"');
    expect(page).toContain('as: "image"');
    expect(page).toContain('fetchPriority: "high"');
  });

  it("does not preload the multi-MB video (the browser uses only one of webm/mp4)", () => {
    expect(page).not.toContain('preload("/landing/hero.webm"');
    expect(page).not.toContain('preload("/landing/hero.mp4"');
  });

  it("drops the unused Fraunces SOFT axis but keeps opsz (driven by font-optical-sizing)", () => {
    expect(layout).toContain('axes: ["opsz"]');
    // The "SOFT" axis literal is gone from the axes array (a comment may still mention the name).
    expect(layout).not.toContain('"SOFT"');
  });
});
