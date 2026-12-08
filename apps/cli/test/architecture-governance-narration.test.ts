import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * JEVFIX2-FU5. `docs/ARCHITECTURE.md` is the canonical system map an agent reads before
 * cross-system work, and three governance mechanisms that decide whether a tool call runs at all
 * were absent from it: the raise-only MCP annotation risk floor, the operator risk pin that is the
 * only thing allowed to move a tool BELOW that floor, and the two independent lifetimes a
 * gate-created approval carries (a wait for a human, and a grant measured from the decision).
 *
 * An agent reading only the doc would conclude that an MCP server's `destructiveHint` is advisory,
 * that a pin is TTL-bounded like an operating mode, and that an approval has ONE expiry. All three
 * are wrong, and each wrong belief produces a different production mistake.
 *
 * This guard is deliberately two-directional. It pins that the doc NAMES each mechanism and the
 * source file that owns it (so a reader can go read the real thing), and — for the two lifetimes —
 * that the human-readable durations it narrates are exactly the ones `policy-ttl.ts` ships today.
 * Restating a tuned constant in prose rots the moment the constant moves (see the
 * `CORE_MODULE_CEILING` drift guard in `hook-import-graph.test.ts` for the same failure mode), so
 * the durations are DERIVED from the knob defaults here rather than hard-coded.
 */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const architecturePath = join(repoRoot, "docs", "ARCHITECTURE.md");
const policyTtlPath = join(repoRoot, "packages", "core", "src", "tuning", "knobs", "policy-ttl.ts");

function architecture(): string {
  return readFileSync(architecturePath, "utf8");
}

/** Read one knob's shipped default straight out of the knob table, so prose cannot drift off it. */
function knobMinutes(knob: string): number {
  const source = readFileSync(policyTtlPath, "utf8");
  const start = source.indexOf(`"${knob}": {`);
  expect(start, `${knob} must exist in packages/core/src/tuning/knobs/policy-ttl.ts`).toBeGreaterThan(-1);
  const match = /\n\s*value:\s*([0-9_]+)/.exec(source.slice(start));
  expect(match, `${knob} must declare a numeric default`).not.toBeNull();
  return Number(match![1]!.replace(/_/g, ""));
}

describe("docs/ARCHITECTURE.md governance narration", () => {
  describe("MCP annotation risk floors", () => {
    it("names both hints that produce a floor", () => {
      const doc = architecture();
      expect(doc).toContain("destructiveHint");
      expect(doc).toContain("readOnlyHint");
    });

    it("states that a server annotation may only RAISE risk, never lower it", () => {
      // The whole security property: annotations are an untrusted server's CLAIM.
      expect(architecture()).toMatch(/annotation[\s\S]{0,400}?rais\w+[\s\S]{0,200}?never lower/i);
    });

    it("cites the module that owns the floor so a reader can verify it", () => {
      expect(architecture()).toContain("packages/core/src/extensions/mcp-tool-sync.ts");
    });
  });

  describe("the operator risk pin", () => {
    it("names the verb an operator actually types", () => {
      expect(architecture()).toContain("mcp-tool-pin");
    });

    it("states that a pin outranks the server floor in BOTH directions", () => {
      expect(architecture()).toMatch(/pin[\s\S]{0,400}?both directions/i);
    });

    it("states that a pin is not TTL-bounded and is cleared explicitly", () => {
      // A pin is NOT an operating mode: nothing expires it. Readers who assume a TTL leave a
      // destructive tool pinned at `read` indefinitely.
      expect(architecture()).toMatch(/pin[\s\S]{0,600}?not TTL-bounded/i);
    });
  });

  describe("the two gate approval lifetimes", () => {
    it("names both knobs that set them", () => {
      const doc = architecture();
      expect(doc).toContain("approvals.gateRequestTtlMinutes");
      expect(doc).toContain("approvals.gateGrantTtlMinutes");
    });

    it("narrates exactly the wait the request knob ships", () => {
      const days = knobMinutes("approvals.gateRequestTtlMinutes") / 60 / 24;
      expect(Number.isInteger(days), "the request TTL default should be a whole number of days").toBe(true);
      expect(
        architecture(),
        `approvals.gateRequestTtlMinutes ships ${days} days; docs/ARCHITECTURE.md must say so in the ` +
          "same commit that moves the knob."
      ).toMatch(new RegExp(`${days}\\s*days`, "i"));
    });

    it("narrates exactly the grant the grant knob ships", () => {
      const hours = knobMinutes("approvals.gateGrantTtlMinutes") / 60;
      expect(Number.isInteger(hours), "the grant TTL default should be a whole number of hours").toBe(true);
      expect(
        architecture(),
        `approvals.gateGrantTtlMinutes ships ${hours} hours; docs/ARCHITECTURE.md must say so in the ` +
          "same commit that moves the knob."
      ).toMatch(new RegExp(`${hours}\\s*hours`, "i"));
    });

    it("states that the grant runs from the DECISION, not from the request", () => {
      expect(architecture()).toMatch(/grant[\s\S]{0,300}?from the decision/i);
    });

    it("states that the earlier of the two deadlines wins", () => {
      expect(architecture()).toMatch(/earlier[\s\S]{0,120}?wins/i);
    });

    it("cites the module that owns both lifetimes", () => {
      expect(architecture()).toContain("packages/core/src/approvals.ts");
    });
  });
});
