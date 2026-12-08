import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The heavy landing stills (/landing/*.png, 2.2-3.2MB each) only ever reach the wire
// as the <picture> <img> fallback for legacy crawlers/browsers — modern traffic gets
// the .avif/.webp <source>s. This suite pins the perf fix: a small q88 jpg fallback of
// the same base name (so VideoFrame's modernVariants(...) still derives the avif/webp),
// the modern siblings still present, and the components rewired to the jpg. The heavy
// PNG originals are intentionally kept until a follow-up removes them.

const testDir = dirname(fileURLToPath(import.meta.url));
const appRoot = join(testDir, "..");

function publicPath(rel: string) {
  return join(appRoot, "public", rel.replace(/^\//, ""));
}

function landingComponent(rel: string) {
  return readFileSync(join(appRoot, "components", "landing", rel), "utf8");
}

// The six framed landing stills routed through VideoFrame.
const STILLS = ["hero", "hub", "gate", "ledger", "stores", "mission"] as const;

describe("landing still fallbacks are compressed, not multi-MB PNGs", () => {
  it.each(STILLS)("ships a small jpg fallback for %s", (name) => {
    const jpg = publicPath(`/landing/${name}.jpg`);
    expect(existsSync(jpg), `${name}.jpg exists`).toBe(true);

    const buf = readFileSync(jpg);
    // JPEG SOI marker.
    expect(buf.subarray(0, 2).toString("hex"), `${name} JPEG magic`).toBe("ffd8");

    const jpgBytes = statSync(jpg).size;
    // Anti-bloat ceiling — the whole point of the fallback is that it is light.
    expect(jpgBytes, `${name}.jpg bytes`).toBeLessThan(600 * 1024);

    // The original PNG stays put (still the crispest master) and the jpg is a
    // fraction of it. Guards against someone deleting the master or the jpg rotting
    // back toward the original weight.
    const png = publicPath(`/landing/${name}.png`);
    expect(existsSync(png), `${name}.png master retained`).toBe(true);
    expect(jpgBytes, `${name} jpg << png`).toBeLessThan(statSync(png).size / 2);
  });

  it.each(STILLS)("keeps the modern avif+webp siblings for %s", (name) => {
    expect(existsSync(publicPath(`/landing/${name}.avif`)), `${name}.avif`).toBe(true);
    expect(existsSync(publicPath(`/landing/${name}.webp`)), `${name}.webp`).toBe(true);
  });
});

describe("landing components point the still fallback at the jpg", () => {
  it("product-beats stills are jpg, never the heavy png", () => {
    const src = landingComponent("product-beats.tsx");
    for (const name of ["gate", "ledger", "stores", "hub"]) {
      expect(src, `${name} still is jpg`).toContain(`still: "/landing/${name}.jpg"`);
      expect(src, `${name} not png`).not.toContain(`still: "/landing/${name}.png"`);
    }
  });

  it("mission-section still is jpg, never the heavy png", () => {
    const src = landingComponent("mission-section.tsx");
    expect(src).toContain('still="/landing/mission.jpg"');
    expect(src).not.toContain('still="/landing/mission.png"');
  });

  it("modernVariants still derives avif/webp from a .jpg base (source contract)", () => {
    // VideoFrame keys the modern <source>s off the still's base name; changing the
    // extension from .png to .jpg must keep resolving <base>.avif / <base>.webp.
    const src = landingComponent("video-frame.tsx");
    expect(src, "regex accepts jpg").toMatch(/png\|jpe\?g/);
  });
});
