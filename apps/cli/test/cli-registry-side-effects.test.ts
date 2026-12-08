import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { commandHelpDetails, commands } from "../src/cli-help.js";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const indexSource = readFileSync(resolve(cliRoot, "src/index.ts"), "utf8");
const helpSource = readFileSync(resolve(cliRoot, "src/cli-help.ts"), "utf8");

/**
 * W-41-9 (GPT Pro issue 41 §1.2 / §6.3): seven verbs existed only because `index.ts` mutated the
 * shared registry at import time (`commands.push("bench-cycle-run", "bench-cycle:run")` and two
 * siblings). They dispatched fine, but `scripts/gen-cli-reference.mjs` statically parses
 * `export const commands = [...]` out of `cli-help.ts` and never executes `index.ts`, so those
 * seven names were structurally invisible to every generated surface: the CLI reference, its
 * `--check` drift guard, and any tooling that reads the registry as data.
 *
 * The contract these tests pin is "the registry is a static, side-effect-free literal" — not "these
 * seven names exist". A new import-time push, or a new dispatchable verb that never reaches the
 * literal, fails here without anyone remembering to extend a list.
 */

/**
 * Parse the registry the way the generator does: statically, from source text only, with no module
 * evaluation. This is deliberately a second implementation of the generator's view — if it ever
 * disagrees with the imported array, the generated docs are describing a CLI that does not exist.
 */
function staticallyParsedRegistry(): string[] {
  const marker = "export const commands = [";
  const start = helpSource.indexOf(marker);
  expect(start, "could not locate `export const commands = [` in cli-help.ts").toBeGreaterThan(-1);
  const end = helpSource.indexOf("\n];", start);
  expect(end, "could not locate the end of the commands array").toBeGreaterThan(start);
  return [...helpSource.slice(start + marker.length, end).matchAll(/"([^"]+)"/g)].map((match) => match[1] as string);
}

/** Switch labels plus early `args.command === "<verb>"` dispatches in run(). */
function dispatchCaseLabels(): Set<string> {
  const start = indexSource.indexOf("private async dispatch(");
  const end = indexSource.indexOf("private async printHuman(");
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const labels = new Set<string>();
  for (const match of indexSource.slice(start, end).matchAll(/case "([^"]+)":/g)) {
    if (match[1]) labels.add(match[1]);
  }
  for (const match of indexSource.slice(0, start).matchAll(/args\.command\s*===\s*["']([^"']+)["']/g)) {
    if (match[1]) labels.add(match[1]);
  }
  expect(labels.size, "dispatch-case parse looks broken").toBeGreaterThan(100);
  return labels;
}

/**
 * Dispatch labels that are deliberately NOT advertised: each is a long-hand alias sharing a case
 * block with a registered canonical verb. This list is existing debt, pinned at its exact size so a
 * new unadvertised verb cannot join it silently. Shrinking it is allowed; growing it is a failure.
 */
const UNADVERTISED_DISPATCH_ALIASES: ReadonlyArray<readonly [alias: string, canonical: string]> = [
  ["governance-roi", "roi"],
  ["hub-health", "health"]
];

/** The seven names W-41-9 folded out of `commands.push(...)` and into the literal. */
const FOLDED_VERBS = [
  "bench-cycle-run",
  "bench-cycle:run",
  "bench-l2-frame-report",
  "bench-l2:frame-report",
  "bench-l2-promotion-record",
  "bench-l2:promotion-record",
  "bench-stage-candidate"
] as const;

describe("CLI verb registry is side-effect-free", () => {
  it("never mutates the shared registry at import time", () => {
    const pushes = [...indexSource.matchAll(/^\s*commands\.(push|unshift|splice)\(/gm)].map((match) => match[0].trim());
    expect(
      pushes,
      "index.ts mutates the shared verb registry at import time; move the names into the `commands` literal in cli-help.ts so the reference generator can see them"
    ).toEqual([]);
  });

  it("exposes the same registry to a static parse as to a module import", () => {
    // The generator never evaluates index.ts. If the runtime array is longer than the literal, the
    // generated reference silently under-reports the CLI.
    expect(staticallyParsedRegistry()).toEqual([...commands]);
  });

  it("keeps the registry free of duplicates", () => {
    expect(commands.length, "duplicate registry entries break gen-cli-reference.mjs assertUnique")
      .toBe(new Set(commands).size);
  });

  it.each(FOLDED_VERBS)("registers %s in the static literal with authored help", (verb) => {
    expect(staticallyParsedRegistry(), `${verb} must live in the cli-help.ts literal`).toContain(verb);
    const synopsis = commandHelpDetails[verb]?.synopsis ?? "";
    expect(synopsis.trim().length, `${verb} was folded in without a description (ruling D-5)`).toBeGreaterThan(0);
  });

  it.each([
    ["bench-cycle:run", "bench-cycle-run"],
    ["bench-l2:frame-report", "bench-l2-frame-report"],
    ["bench-l2:promotion-record", "bench-l2-promotion-record"]
  ])("keeps the colon and hyphen spellings of %s identical", (colon, hyphen) => {
    // The two spellings dispatch to the same handler, so help that differs between them is a lie
    // on one of the two pages. Ruling D-5 forced a literal synopsis per key (the generator cannot
    // follow an identifier), and this is the guard that keeps the duplication honest.
    expect(commandHelpDetails[hyphen]).toEqual(commandHelpDetails[colon]);
  });

  it("renders a non-empty description for every folded verb in the generated reference", () => {
    // The whole finding: these verbs dispatched but the generated reference could not see them.
    // Reading the committed doc closes the loop through the real generator output.
    const reference = readFileSync(resolve(cliRoot, "../../docs/CLI_REFERENCE.md"), "utf8");
    for (const verb of FOLDED_VERBS) {
      const row = reference.split("\n").find((line) => line.startsWith(`| \`${verb}\` |`));
      expect(row, `${verb} has no row in docs/CLI_REFERENCE.md`).toBeDefined();
      const description = (row ?? "").split("|")[3]?.trim() ?? "";
      expect(description.length, `${verb} renders a blank description row`).toBeGreaterThan(0);
    }
  });
});

describe("every dispatchable verb is reachable from the registry", () => {
  const labels = dispatchCaseLabels();
  const registry = new Set(commands);
  const allowed = new Map(UNADVERTISED_DISPATCH_ALIASES);

  it("advertises every dispatch label except the pinned unadvertised aliases", () => {
    const invisible = [...labels].filter((label) => !registry.has(label) && !allowed.has(label)).sort();
    expect(
      invisible,
      "these verbs dispatch but are absent from the cli-help.ts registry, so no generated surface can see them"
    ).toEqual([]);
  });

  it("pins the unadvertised alias debt at its exact size", () => {
    const present = [...allowed.keys()].filter((alias) => labels.has(alias));
    expect(present.length, "an unadvertised alias disappeared — shrink the allowlist in the same change")
      .toBe(UNADVERTISED_DISPATCH_ALIASES.length);
    for (const [alias, canonical] of UNADVERTISED_DISPATCH_ALIASES) {
      expect(registry.has(alias), `${alias} is now advertised — drop it from the allowlist`).toBe(false);
      expect(registry.has(canonical), `${alias} has no advertised canonical spelling (${canonical})`).toBe(true);
      expect(labels.has(canonical), `${canonical} must share the dispatch case block with ${alias}`).toBe(true);
    }
  });
});
