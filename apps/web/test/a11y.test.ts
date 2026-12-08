import { describe, expect, it } from "vitest";
import { isActivationKey } from "../lib/a11y";

// Covers the keyboard-activation predicate behind the documents tag-chip fix (a clickable
// role="button" Badge that previously had no onKeyDown), so Enter/Space activate it like a
// native button.
describe("isActivationKey", () => {
  it.each(["Enter", " ", "Spacebar"])("activates on %j (button/menuitem semantics)", (key) => {
    expect(isActivationKey(key)).toBe(true);
  });

  it.each(["a", "Tab", "Escape", "ArrowDown", "Shift", "", "enter", "space"])(
    "does not activate on %j",
    (key) => {
      expect(isActivationKey(key)).toBe(false);
    }
  );
});
