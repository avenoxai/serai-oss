import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// globals.css previously had only the *no-preference* smooth-scroll query and no reduce block,
// so the decorative infinite CSS animations ran unconditionally for users who opted out of motion.
// Guard the kill-switch so it cannot be silently dropped or narrowed.
const css = readFileSync(fileURLToPath(new URL("../app/globals.css", import.meta.url)), "utf8");

describe("prefers-reduced-motion kill-switch", () => {
  const reduceIdx = css.indexOf("@media (prefers-reduced-motion: reduce)");
  const block = reduceIdx >= 0 ? css.slice(reduceIdx, reduceIdx + 400) : "";

  it("defines a reduce media query", () => {
    expect(reduceIdx, "no prefers-reduced-motion: reduce block in globals.css").toBeGreaterThanOrEqual(0);
  });

  it.each(["animate-ember-flicker", "animate-marquee", "animate-ping", "animate-pulse-dot"])(
    "freezes the decorative infinite animation %s",
    (cls) => {
      expect(block, `reduce block does not cover ${cls}`).toContain(cls);
    }
  );

  it("turns the covered animations off", () => {
    expect(block).toMatch(/animation:\s*none\s*!important/);
  });

  it("leaves skeleton animate-pulse running so a reduced-motion page does not look stalled", () => {
    // Tailwind's animate-pulse (the shimmer skeleton) must not be in the kill list;
    // the lookahead lets animate-pulse-dot through but rejects a bare animate-pulse.
    expect(block).not.toMatch(/animate-pulse(?!-dot)/);
  });
});
