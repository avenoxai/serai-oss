import { describe, expect, it } from "vitest";
import {
  CANVAS_DESIGN_WIDTH,
  CANVAS_MAX_WIDTH,
  CANVAS_MIN_VIEWPORT,
  DRAWER_GUTTER,
  DRAWER_WIDTH,
  SIDE_DRAWER_MIN_VIEWPORT,
  fitCanvas
} from "../lib/architecture/fit";

describe("fitCanvas", () => {
  it.each([
    // wide: grows up to the max width, centred
    [1920, 0, { layoutWidth: CANVAS_MAX_WIDTH, scale: 1, offsetLeft: (1920 - CANVAS_MAX_WIDTH) / 2 }],
    // mid: lays out at the room, unscaled
    [1440, 0, { layoutWidth: 1440, scale: 1, offsetLeft: 0 }],
    [CANVAS_DESIGN_WIDTH, 0, { layoutWidth: CANVAS_DESIGN_WIDTH, scale: 1, offsetLeft: 0 }],
    // narrow: keeps the design width and scales the whole canvas down
    [1180, 0, { layoutWidth: CANVAS_DESIGN_WIDTH, scale: 1180 / CANVAS_DESIGN_WIDTH, offsetLeft: 0 }]
  ])("fits %spx (reserved %s)", (available, reserved, expected) => {
    const fit = fitCanvas({ available, reserved });
    expect(fit.layoutWidth).toBe(expected.layoutWidth);
    expect(fit.scale).toBeCloseTo(expected.scale, 6);
    expect(fit.offsetLeft).toBeCloseTo(expected.offsetLeft, 6);
  });

  it("never lets the scaled canvas exceed the room", () => {
    for (let available = 200; available <= 2600; available += 37) {
      for (const reserved of [0, DRAWER_WIDTH + DRAWER_GUTTER]) {
        const fit = fitCanvas({ available, reserved });
        const room = Math.max(0, available - reserved);
        expect(fit.layoutWidth * fit.scale + fit.offsetLeft).toBeLessThanOrEqual(room + 1e-6);
        // Any room at all yields a visible canvas; zero room (drawer wider than the frame) is
        // pinned separately in "degrades safely".
        if (room > 0) expect(fit.scale).toBeGreaterThan(0);
        expect(fit.scale).toBeLessThanOrEqual(1);
      }
    }
  });

  it("makes room for the side drawer instead of letting it cover the right columns", () => {
    const fit = fitCanvas({ available: 1920, reserved: DRAWER_WIDTH + DRAWER_GUTTER });
    const right = fit.offsetLeft + fit.layoutWidth * fit.scale;
    expect(right).toBeLessThanOrEqual(1920 - DRAWER_WIDTH - DRAWER_GUTTER);
  });

  it("keeps the canvas at about 0.85 or larger wherever the canvas layout is used", () => {
    expect(fitCanvas({ available: CANVAS_MIN_VIEWPORT }).scale).toBeGreaterThanOrEqual(0.84);
  });

  it("keeps the map legible beside the side drawer at the narrowest side-drawer width", () => {
    expect(fitCanvas({ available: SIDE_DRAWER_MIN_VIEWPORT, reserved: DRAWER_WIDTH + DRAWER_GUTTER }).scale).toBeGreaterThanOrEqual(0.7);
  });

  it.each([
    ["negative room", { available: -50 }],
    ["zero room", { available: 0 }],
    ["NaN", { available: Number.NaN }],
    ["reserve larger than the room", { available: 500, reserved: 900 }]
  ])("degrades safely for %s", (_label, input) => {
    const fit = fitCanvas(input);
    expect(Number.isFinite(fit.scale)).toBe(true);
    expect(fit.scale).toBeGreaterThanOrEqual(0);
    expect(fit.offsetLeft).toBe(0);
    expect(fit.layoutWidth).toBe(CANVAS_DESIGN_WIDTH);
  });

  it("honours custom bounds", () => {
    expect(fitCanvas({ available: 900, min: 600, max: 800 })).toEqual({ layoutWidth: 800, scale: 1, offsetLeft: 50 });
  });
});
