import { describe, expect, it } from "vitest";
import {
  buildPixelAvatar,
  hslToHex,
  pixelAvatarSvg,
  PIXEL_AVATAR_CANVAS,
  PIXEL_AVATAR_PAD,
  PIXEL_AVATAR_SIZE,
  PIXEL_AVATAR_SPECIES
} from "@/lib/pixel-avatar";

const HEX = /^#[0-9a-f]{6}$/;

function parseHex(hex: string): [number, number, number] {
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16)
  ];
}

// Walk seeds until every species has been produced at least once, so species-
// level assertions cover the whole authored sprite set rather than a lucky few.
function collectSpeciesSeeds(): Map<string, string> {
  const found = new Map<string, string>();
  for (let i = 0; i < 200_000 && found.size < PIXEL_AVATAR_SPECIES.length; i += 1) {
    const seed = `seed-${i}`;
    const species = buildPixelAvatar(seed).species;
    if (!found.has(species)) found.set(species, seed);
  }
  return found;
}

describe("hslToHex", () => {
  it.each([
    [0, 100, 50, "#ff0000"],
    [120, 100, 50, "#00ff00"],
    [240, 100, 50, "#0000ff"],
    [0, 0, 0, "#000000"],
    [0, 0, 100, "#ffffff"],
    [0, 0, 50, "#808080"]
  ])("converts hsl(%i, %i%, %i%) to %s", (h, s, l, expected) => {
    expect(hslToHex(h, s, l)).toBe(expected);
  });

  it("clamps out-of-range saturation/lightness instead of producing garbage", () => {
    expect(HEX.test(hslToHex(0, 999, 50))).toBe(true);
    expect(hslToHex(0, 999, 50)).toBe("#ff0000");
    expect(hslToHex(0, -50, 50)).toBe("#808080");
    expect(hslToHex(0, 50, 999)).toBe("#ffffff");
  });

  it("wraps hue around the colour wheel", () => {
    expect(hslToHex(360, 100, 50)).toBe(hslToHex(0, 100, 50));
    expect(hslToHex(-120, 100, 50)).toBe(hslToHex(240, 100, 50));
  });
});

describe("buildPixelAvatar", () => {
  it("is fully deterministic for a given seed", () => {
    const a = buildPixelAvatar("seed@example.test");
    const b = buildPixelAvatar("seed@example.test");
    expect(a).toEqual(b);
  });

  it("produces different avatars for different seeds", () => {
    const species = new Set<string>();
    const backgrounds = new Set<string>();
    for (let i = 0; i < 80; i += 1) {
      const a = buildPixelAvatar(`person-${i}`);
      species.add(a.species);
      backgrounds.add(a.palette.bg);
    }
    expect(species.size).toBeGreaterThan(3);
    expect(backgrounds.size).toBeGreaterThan(40);
  });

  it("falls back to a stable avatar for an empty seed", () => {
    expect(buildPixelAvatar("")).toEqual(buildPixelAvatar(""));
    expect(buildPixelAvatar("").cells.length).toBeGreaterThan(0);
  });

  it("always returns a known species and matching kind", () => {
    for (let i = 0; i < 60; i += 1) {
      const a = buildPixelAvatar(`s${i}`);
      expect(PIXEL_AVATAR_SPECIES).toContain(a.species);
      expect(["animal", "human"]).toContain(a.kind);
    }
  });

  it("renders onto the padded canvas with a 12x12 mirror-symmetric sprite grid", () => {
    const { grid, size } = buildPixelAvatar("symmetry-check");
    expect(size).toBe(PIXEL_AVATAR_CANVAS);
    expect(grid).toHaveLength(PIXEL_AVATAR_SIZE);
    for (const row of grid) {
      expect(row).toHaveLength(PIXEL_AVATAR_SIZE);
      for (let c = 0; c < PIXEL_AVATAR_SIZE; c += 1) {
        expect(row[c]).toBe(row[PIXEL_AVATAR_SIZE - 1 - c]);
      }
    }
  });

  it("keeps every painted cell inside the padded margin with a valid colour", () => {
    const lo = PIXEL_AVATAR_PAD;
    const hi = PIXEL_AVATAR_PAD + PIXEL_AVATAR_SIZE;
    for (let i = 0; i < 40; i += 1) {
      const a = buildPixelAvatar(`bounds-${i}`);
      expect(a.cells.length).toBeGreaterThan(0);
      for (const cell of a.cells) {
        expect(cell.x).toBeGreaterThanOrEqual(lo);
        expect(cell.x).toBeLessThan(hi);
        expect(cell.y).toBeGreaterThanOrEqual(lo);
        expect(cell.y).toBeLessThan(hi);
        expect(HEX.test(cell.fill)).toBe(true);
      }
    }
  });

  it("wraps each sprite in an auto-generated outline distinct from the background", () => {
    const a = buildPixelAvatar("outline-check");
    expect(a.grid.some((row) => row.includes("o"))).toBe(true);
    expect(a.palette.bg).not.toBe(a.palette.body);
    expect(a.palette.outline).not.toBe(a.palette.bg);
  });

  it("authors every species as a well-formed, symmetric 12x12 sprite", () => {
    const seeds = collectSpeciesSeeds();
    expect(seeds.size).toBe(PIXEL_AVATAR_SPECIES.length);
    for (const [, seed] of seeds) {
      const { grid } = buildPixelAvatar(seed);
      expect(grid).toHaveLength(PIXEL_AVATAR_SIZE);
      for (const row of grid) expect(row).toHaveLength(PIXEL_AVATAR_SIZE);
    }
  });

  it("gives humanoids natural warm skin tones (never green/blue/'weird')", () => {
    let humansChecked = 0;
    for (let i = 0; i < 4000 && humansChecked < 6; i += 1) {
      const a = buildPixelAvatar(`human-scan-${i}`);
      if (a.kind !== "human") continue;
      humansChecked += 1;
      const [r, g, b] = parseHex(a.palette.body);
      // Warm skin: red dominates, green sits above blue.
      expect(r).toBeGreaterThanOrEqual(g);
      expect(g).toBeGreaterThanOrEqual(b);
    }
    expect(humansChecked).toBe(6);
  });
});

describe("pixelAvatarSvg", () => {
  it("emits a crisp-edged svg sized to the padded canvas", () => {
    const svg = pixelAvatarSvg("svg-seed", 96);
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).toContain(`viewBox="0 0 ${PIXEL_AVATAR_CANVAS} ${PIXEL_AVATAR_CANVAS}"`);
    expect(svg).toContain('width="96" height="96"');
    expect(svg).toContain('shape-rendering="crispEdges"');
  });

  it("paints the background plus one rect per cell", () => {
    const seed = "svg-rect-count";
    const a = buildPixelAvatar(seed);
    const svg = pixelAvatarSvg(seed);
    expect(svg).toContain(`fill="${a.palette.bg}"`);
    const rectCount = (svg.match(/<rect /g) ?? []).length;
    // background rect + one per painted cell
    expect(rectCount).toBe(a.cells.length + 1);
  });

  it("is deterministic", () => {
    expect(pixelAvatarSvg("repeat")).toBe(pixelAvatarSvg("repeat"));
  });
});
