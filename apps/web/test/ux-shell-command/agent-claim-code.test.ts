import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isClaimCodeShape } from "../../components/panels/panel-connect-agent.js";

describe("manual agent claim validation", () => {
  it.each([
    "SERAI-AB23-CD45-EF67",
    "AB23CD45EF67",
    "serai-ab23-cd45-ef67"
  ])("accepts a complete code in supported display form: %s", (code) => {
    expect(isClaimCodeShape(code)).toBe(true);
  });

  it.each([
    "",
    "SERAI-AB23",
    "SERAI-AB23-CD45-EF6O",
    "SERAI-AB23-CD45-EF678"
  ])("rejects an incomplete or ambiguous code before a request: %s", (code) => {
    expect(isClaimCodeShape(code)).toBe(false);
  });

  it("uses the shape guard for both submit affordances and the defensive handler", () => {
    const source = readFileSync(
      new URL("../../components/panels/panel-connect-agent.tsx", import.meta.url),
      "utf8"
    );

    expect(source).toContain('if (!isClaimCodeShape(code))');
    expect(source.match(/disabled=\{claiming \|\| !isClaimCodeShape\(claimCode\)\}/g)).toHaveLength(2);
    expect(source).toContain('role="status"');
  });
});
