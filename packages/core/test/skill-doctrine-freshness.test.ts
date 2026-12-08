import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";

import {
  CODEX_FLEET_REASONING_EFFORTS,
  DEFAULT_CODEX_FLEET_MODEL,
  FLEET_LANE_ROLES,
  resolveFleetLanePolicy
} from "../src/fleet-lanes.js";
import { absentFromPublicExport, requireExportedPath } from "./helpers/public-export-absent.js";

// SKR-7. The mandatory-path skills are consumed as doctrine: an agent that trusts the router
// spawns lanes on whatever model the router names. When the code default moved (gpt-5.6-sol ->
// gpt-6-astra) the router kept advertising the retired one, so lanes ran on the wrong tier while
// every suite stayed green. These guards pin the agreement between the CODE default and the
// prose, and pin that a skill never names a `hub` verb the CLI does not dispatch.
//
// Paths resolve from import.meta.url, never from cwd: vitest is invoked from several roots.
const repoRootUrl = new URL("../../../", import.meta.url);

function repoFile(relativePath: string): string {
  // Throws rather than asserts: this runs at collection time, where a failed `expect` reports
  // as an unhelpful suite-level crash instead of a named failure.
  const path = fileURLToPath(new URL(relativePath, repoRootUrl));
  if (!existsSync(path)) {
    throw new Error(`${relativePath} is missing — fix the path, do not weaken the guard`);
  }
  const text = readFileSync(path, "utf8");
  if (text.trim().length === 0) throw new Error(`${relativePath} is empty`);
  return text;
}

const ROUTER_SKILL = ".agents/skills/serai-agent-bootstrap/SKILL.md";
const CODEX_FLEET_SKILL = ".agents/skills/serai-codex-fleet/SKILL.md";
const TOOLS_POLICY_SKILL = ".agents/skills/serai-tools-and-policy/SKILL.md";

/**
 * Model ids a single line states, de-duplicated in first-seen order. Only ever applied to a line
 * that states a CURRENT default; history lines ("gpt-5.5 -> gpt-5.6-sol -> gpt-6-astra") are
 * deliberately out of scope and must keep naming retired models.
 */
function modelIdsIn(line: string): string[] {
  return [...new Set([...line.matchAll(/gpt-[a-z0-9.-]+/gi)].map((match) => match[0]))];
}

/** The `hub <verb>` invocations a skill teaches, from its fenced shell examples. */
function hubVerbsIn(skillText: string): string[] {
  const verbs = [...skillText.matchAll(/^hub ([a-z][a-z0-9:_-]*)/gm)]
    .map((match) => match[1])
    .filter((verb): verb is string => Boolean(verb));
  return [...new Set(verbs)];
}

describe("modelIdsIn", () => {
  it.each([
    ["empty line", "", []],
    ["no model id", "| [`serai-memory`](../serai-memory/SKILL.md) | durable facts. |", []],
    ["single id", "| Model | `gpt-6-astra` |", ["gpt-6-astra"]],
    ["repeats collapse", "`gpt-6-astra` (`-m gpt-6-astra`)", ["gpt-6-astra"]],
    ["distinct ids are all reported", "gpt-6-astra replaced gpt-5.6-sol", ["gpt-6-astra", "gpt-5.6-sol"]],
    ["dotted mini ids survive", "explorer -> `codex/gpt-5.4-mini/low`", ["gpt-5.4-mini"]]
  ])("%s", (_label, line, expected) => {
    expect(modelIdsIn(line as string)).toEqual(expected);
  });
});

describe("skill doctrine freshness: the fleet model default", () => {
  // The skills are private-repo doctrine. Where they are absent every test below skips with the
  // reason; wherever they exist, repoFile keeps its full collection-time force.
  beforeEach((context) => requireExportedPath(context, ROUTER_SKILL, CODEX_FLEET_SKILL));
  const skillsAbsent = absentFromPublicExport(ROUTER_SKILL, CODEX_FLEET_SKILL);
  const routerSkill = skillsAbsent ? "" : repoFile(ROUTER_SKILL);
  const codexFleetSkill = skillsAbsent ? "" : repoFile(CODEX_FLEET_SKILL);

  /** The router's one-line pointer at the codex-fleet sub-skill. */
  const routerRow = routerSkill.split("\n").find((line) => line.startsWith("| [`serai-codex-fleet`]"));
  /**
   * The declared default is the FIRST backticked value of the Operator-defaults Model row. The
   * rest of that cell is prose that legitimately names the model it replaced.
   */
  const declaredFleetModel = codexFleetSkill.match(/^\| Model \| `([^`]+)`/m)?.[1];

  it("has both anchors, so the guard cannot pass vacuously", () => {
    expect(routerRow, "router lost its serai-codex-fleet row").toBeTruthy();
    expect(declaredFleetModel, "serai-codex-fleet lost its Operator defaults Model row").toBeTruthy();
  });

  it("serai-codex-fleet declares the code default verbatim", () => {
    expect(declaredFleetModel).toBe(DEFAULT_CODEX_FLEET_MODEL);
  });

  it("the router names the code default and no other model", () => {
    expect(modelIdsIn(routerRow!)).toEqual([DEFAULT_CODEX_FLEET_MODEL]);
  });

  it("router and fleet skill agree with each other, not just with the code", () => {
    expect(modelIdsIn(routerRow!)).toEqual([declaredFleetModel]);
  });

  it("keeps the retired default out of the router entirely", () => {
    // The router carries no model history, so any retired id there is a live lie.
    expect(routerSkill).not.toMatch(/gpt-5\.6-sol/);
  });

  it("names a supported reasoning effort as the fleet default", () => {
    const reasoningRow = codexFleetSkill.split("\n").find((line) => line.startsWith("| Reasoning |"));
    expect(reasoningRow).toBeTruthy();
    const effort = reasoningRow!.match(/`([a-z]+)`/)?.[1];
    expect(CODEX_FLEET_REASONING_EFFORTS as readonly string[]).toContain(effort!);
    expect(routerRow, "router must repeat the fleet skill's reasoning default").toContain(
      `${effort} by default`
    );
  });
});

// FW-L8-a/b. The Model row guard above only pins ONE id, so the role-preset ladder sentence right
// under it kept advertising the retired quick-tier model and a metis effort the code no longer
// resolves. An agent reads that sentence and spawns from it, so it gets the same guard as the row.
describe("skill doctrine freshness: the fleet role ladder", () => {
  beforeEach((context) => requireExportedPath(context, CODEX_FLEET_SKILL));
  const codexFleetSkill = absentFromPublicExport(CODEX_FLEET_SKILL) ? "" : repoFile(CODEX_FLEET_SKILL);
  const ladderLine = codexFleetSkill
    .split("\n")
    .find((line) => line.startsWith("Prefer role presets over raw adapter strings"));

  const resolvedAdapters = [...new Set(
    FLEET_LANE_ROLES.map((role) => resolveFleetLanePolicy({ laneRole: role }).providerAdapter!)
  )].sort();

  it("has the ladder anchor, so the guard cannot pass vacuously", () => {
    expect(ladderLine, "serai-codex-fleet lost its role-preset ladder sentence").toBeTruthy();
    expect(resolvedAdapters.length, "no adapters resolved — the extraction broke").toBeGreaterThan(0);
  });

  it("names every adapter the presets resolve, and no adapter they do not", () => {
    const documented = [...new Set(
      [...ladderLine!.matchAll(/codex\/gpt-[a-z0-9.-]+\/[a-z]+/gi)].map((match) => match[0])
    )].sort();

    expect(documented).toEqual(resolvedAdapters);
  });

  it("names every lane role, so a role cannot be silently dropped from the doctrine", () => {
    for (const role of FLEET_LANE_ROLES) {
      expect(ladderLine, `the ladder sentence does not mention ${role}`).toContain(role);
    }
  });

  it("states one model id in the ladder — the code default", () => {
    // A second id here is what "the quick tier is still on mini" looked like as prose.
    expect(modelIdsIn(ladderLine!)).toEqual([DEFAULT_CODEX_FLEET_MODEL]);
  });
});

describe("skill doctrine freshness: verbs the CLI actually dispatches", () => {
  const cliHelp = repoFile("apps/cli/src/cli-help.ts");
  const commandsBlock = cliHelp.slice(
    cliHelp.indexOf("export const commands = ["),
    cliHelp.indexOf("];", cliHelp.indexOf("export const commands = ["))
  );
  const cliCommands = new Set(
    [...commandsBlock.matchAll(/"([a-z][a-z0-9:_-]*)"/g)]
      .map((match) => match[1])
      .filter((command): command is string => Boolean(command))
  );

  it("parsed a non-trivial command list (guard against a shape change silently emptying it)", () => {
    expect(cliCommands.size).toBeGreaterThan(50);
    expect(cliCommands.has("session-start")).toBe(true);
  });

  it.for([ROUTER_SKILL, TOOLS_POLICY_SKILL])("%s teaches only live verbs", (skillPath, context) => {
    requireExportedPath(context, skillPath);
    const verbs = hubVerbsIn(repoFile(skillPath));
    expect(verbs.length, "no `hub <verb>` examples found — the extraction broke").toBeGreaterThan(0);
    for (const verb of verbs) {
      expect(cliCommands.has(verb), `\`hub ${verb}\` is taught by ${skillPath} but the CLI does not dispatch it`).toBe(true);
    }
  });

  it("serai-tools-and-policy no longer teaches the retired recipes-feedback verb", (context) => {
    requireExportedPath(context, TOOLS_POLICY_SKILL);
    const skill = repoFile(TOOLS_POLICY_SKILL);
    expect(skill).not.toMatch(/hub recipes-feedback/);
    expect(skill).toMatch(/hub enrichment-feedback/);
    // The two flags the handler hard-requires must both be shown.
    expect(skill).toMatch(/hub enrichment-feedback[^\n]*--trace /);
    expect(skill).toMatch(/hub enrichment-feedback[^\n]*--verdict /);
  });
});

describe("skill doctrine freshness: the verification stamp", () => {
  beforeEach((context) => requireExportedPath(context, ROUTER_SKILL, TOOLS_POLICY_SKILL));

  it.each([ROUTER_SKILL, TOOLS_POLICY_SKILL])("%s stamps when it was last verified", (skillPath) => {
    const skill = repoFile(skillPath);
    const stamp = skill.match(/^_Verified against: (\d{4}-\d{2}-\d{2})\.([^\n]*)$/m);
    expect(stamp, `${skillPath} lost its "Verified against:" line`).toBeTruthy();
    // A real calendar date, not just four digits and two dashes.
    expect(Number.isNaN(Date.parse(String(stamp![1])))).toBe(false);
    // The stamp is only useful if it says what rots and where the truth lives.
    expect(stamp![2]).toMatch(/Values that rot here: /);
    expect(stamp![2]).toMatch(/Authority: /);
  });

  it("puts the stamp directly under the H1, where a truncating reader still sees it", () => {
    for (const skillPath of [ROUTER_SKILL, TOOLS_POLICY_SKILL]) {
      const lines = repoFile(skillPath).split("\n");
      const h1Index = lines.findIndex((line) => line.startsWith("# "));
      expect(h1Index, `${skillPath} has no H1`).toBeGreaterThanOrEqual(0);
      const afterH1 = lines.slice(h1Index + 1, h1Index + 4).join("\n");
      expect(afterH1, `${skillPath} stamp is not under the H1`).toMatch(/_Verified against: /);
    }
  });
});
