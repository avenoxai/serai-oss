import { describe, expect, it } from "vitest";
import type { SkillOrigin } from "@serai/core";
import {
  DASHBOARD_CURATABLE_SKILL_ORIGINS,
  isDashboardCuratableOrigin
} from "../lib/skill-curation-origin";

// A Record keyed on SkillOrigin fails typecheck when core adds an origin, so the matrix below
// cannot silently skip one.
const CURATABLE_BY_ORIGIN: Record<SkillOrigin, boolean> = {
  human: false,
  agent: true,
  "background-review": true,
  imported: false,
  gardener: false,
  "hub-provided": false
};

describe("isDashboardCuratableOrigin", () => {
  it.each(Object.entries(CURATABLE_BY_ORIGIN) as [SkillOrigin, boolean][])(
    "%s -> curatable %s",
    (origin, curatable) => {
      expect(isDashboardCuratableOrigin(origin)).toBe(curatable);
    }
  );

  it("lists exactly the agent-authored origins the dashboard mutation endpoint accepts", () => {
    expect([...DASHBOARD_CURATABLE_SKILL_ORIGINS]).toEqual(["agent", "background-review"]);
    expect(Object.keys(CURATABLE_BY_ORIGIN).filter((origin) => CURATABLE_BY_ORIGIN[origin as SkillOrigin]))
      .toEqual([...DASHBOARD_CURATABLE_SKILL_ORIGINS]);
  });
});
