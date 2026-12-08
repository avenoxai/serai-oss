import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { buildCommandHelpPayload, commandHelpDetails, commands, renderCommandHelp } from "../src/cli-help.js";

describe("known command help coverage", () => {
  it("bounds every known command's help when passed the global catalog", () => {
    const flags = Array.from({ length: 400 }, (_unused, index) => ({ name: `unrelated${index}`, description: "global flag" }));
    for (const command of commands) {
      const rendered = renderCommandHelp(buildCommandHelpPayload(command, flags));
      expect(rendered.length, command).toBeLessThan(12_000);
      expect(rendered, command).not.toContain("--unrelated399");
    }
  });
});

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const referencePath = resolve(workspaceRoot, "docs/CLI_REFERENCE.md");
const baselinePath = resolve(cliRoot, "test/fixtures/cli-blank-descriptions.txt");

/**
 * W-41-10 (GPT Pro issue 41 §6.3). `docs/CLI_REFERENCE.md:7` self-declares "N description-less
 * verbs" and nothing else pinned it. A count is not a ratchet: "no more than 341" lets a regression
 * hide behind an improvement — author help for one verb, delete it from another, and the number is
 * unchanged. This gate pins the explicit SET of blank verb identities instead, so each half of that
 * trade is visible on its own.
 *
 * Rows are read from the generated reference rather than re-parsed out of `cli-help.ts`, because
 * the reference is exactly what the generator can see and `cli-contract-drift.test.ts` already
 * fails when it drifts from source (`node scripts/gen-cli-reference.mjs --check`). Reading it here
 * avoids maintaining a second copy of the generator's parser, which would itself be able to drift.
 */

/** Verb -> description exactly as the generated reference renders it. */
function referenceRows(markdown: string): Map<string, string> {
  const rows = new Map<string, string>();
  for (const line of markdown.split(/\r?\n/u)) {
    const match = line.match(/^\| `([^`]+)` \| `[^`]*` \|(.*)\|$/);
    if (!match?.[1]) continue;
    rows.set(match[1], (match[2] ?? "").trim());
  }
  return rows;
}

function readBaseline(text: string): string[] {
  return text.split(/\r?\n/u).filter((line) => line.length > 0);
}

describe("referenceRows", () => {
  it.each(["\n", "\r\n"])("reads the same reference rows with %j line endings", (eol) => {
    const text = ["| `acp` | `hub acp` | |", "| `status` | `hub status` | Show status. |", ""].join(eol);
    expect([...referenceRows(text)]).toEqual([["acp", ""], ["status", "Show status."]]);
  });
});

describe("readBaseline", () => {
  it.each(["\n", "\r\n"])("preserves verb identities and ignores empty lines with %j endings", (eol) => {
    expect(readBaseline(["acp", "", "memory:record", ""].join(eol))).toEqual(["acp", "memory:record"]);
  });
  it("accepts an empty baseline", () => {
    expect(readBaseline("")).toEqual([]);
  });
});

type ViolationKind = "undescribed" | "described-in-baseline" | "unregistered-baseline";

interface RatchetViolation {
  kind: ViolationKind;
  verb: string;
  message: string;
}

/**
 * The whole gate, as a pure function so the failure modes can be exercised without mutating the
 * tree. Three rules, each one direction the count could not see:
 *
 *  - a verb outside the baseline must carry a description (new blank verb, or described -> blank);
 *  - a baseline verb that gained a description must leave the baseline in the same change;
 *  - a baseline verb that is no longer registered must leave the baseline in the same change.
 *
 * A rename is two of these at once (the old identity stops being registered, the new identity is
 * blank and unlisted), which is precisely why the debt cannot be carried across a rename silently.
 */
function evaluateRatchet(
  rows: ReadonlyMap<string, string>,
  baseline: readonly string[]
): RatchetViolation[] {
  const listed = new Set(baseline);
  const violations: RatchetViolation[] = [];

  for (const [verb, description] of rows) {
    if (description.length === 0 && !listed.has(verb)) {
      violations.push({
        kind: "undescribed",
        verb,
        message: `${verb} has no description and is not in the blank-description baseline. Author its commandHelpDetails synopsis in apps/cli/src/cli-help.ts — the baseline never grows.`
      });
      continue;
    }
    if (description.length > 0 && listed.has(verb)) {
      violations.push({
        kind: "described-in-baseline",
        verb,
        message: `${verb} now has a description — remove it from the baseline (apps/cli/test/fixtures/cli-blank-descriptions.txt) in the same change.`
      });
    }
  }

  for (const verb of baseline) {
    if (!rows.has(verb)) {
      violations.push({
        kind: "unregistered-baseline",
        verb,
        message: `${verb} is in the blank-description baseline but is no longer a registered verb — remove it from the baseline in the same change.`
      });
    }
  }

  return violations.sort((left, right) => left.verb.localeCompare(right.verb) || left.kind.localeCompare(right.kind));
}

const reference = readFileSync(referencePath, "utf8");
const liveRows = referenceRows(reference);
const liveBaseline = readBaseline(readFileSync(baselinePath, "utf8"));

/** A verb the live tree describes — used to simulate a described -> blank regression. */
const DESCRIBED_SAMPLE = "bench-stage-candidate";
/** Synthetic debt keeps the ratchet adversarial even after the live baseline drains to zero. */
const BLANK_SAMPLE = "fixture-blank";
const blankBaseline = [BLANK_SAMPLE];
const blankRows = new Map([[BLANK_SAMPLE, ""]]);

function rowsWith(overrides: Record<string, string | null>, rows = liveRows): Map<string, string> {
  const next = new Map(rows);
  for (const [verb, description] of Object.entries(overrides)) {
    if (description === null) next.delete(verb);
    else next.set(verb, description);
  }
  return next;
}

describe("blank-description baseline hygiene", () => {
  it("is sorted, deduplicated, and free of stray whitespace", () => {
    expect(liveBaseline.length).toBeGreaterThanOrEqual(0);
    expect(liveBaseline).toEqual([...liveBaseline].sort());
    expect(new Set(liveBaseline).size, "the baseline contains a duplicate identity").toBe(liveBaseline.length);
    for (const verb of liveBaseline) {
      expect(verb, `"${verb}" carries leading/trailing whitespace`).toBe(verb.trim());
    }
  });

  it("lists only registered verbs", () => {
    const registry = new Set(commands);
    expect(liveBaseline.filter((verb) => !registry.has(verb))).toEqual([]);
  });

  it("covers exactly the verbs the reference reports as description-less", () => {
    // The summary line self-declares a count; the baseline is the identities behind it. Pinning
    // both together is what stops the number and the set from telling different stories.
    const declared = Number(reference.match(/\*\*(\d+) description-less verbs\*\*/)?.[1]);
    expect(declared, "could not read the description-less count from the reference summary").toBeGreaterThanOrEqual(0);
    expect(liveBaseline.length).toBe(declared);
  });

  it("sees the same verb inventory the CLI registers (a stale reference cannot hide a verb)", () => {
    expect([...liveRows.keys()].sort()).toEqual([...commands].sort());
  });
});

describe("evaluateRatchet", () => {
  it("passes on the live tree", () => {
    expect(evaluateRatchet(liveRows, liveBaseline)).toEqual([]);
  });

  it("fails when a brand-new verb ships blank", () => {
    const violations = evaluateRatchet(rowsWith({ "brand-new-verb": "" }), liveBaseline);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ kind: "undescribed", verb: "brand-new-verb" });
    expect(violations[0]?.message).toMatch(/brand-new-verb has no description and is not in the blank-description baseline/);
  });

  it("fails when a described verb goes blank", () => {
    // The regression the count could never catch on its own: this one used to be paid for by
    // authoring help somewhere else in the same diff.
    expect(liveRows.get(DESCRIBED_SAMPLE), `${DESCRIBED_SAMPLE} must be described in the live tree`).toBeTruthy();
    const violations = evaluateRatchet(rowsWith({ [DESCRIBED_SAMPLE]: "" }), liveBaseline);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ kind: "undescribed", verb: DESCRIBED_SAMPLE });
  });

  it("fails with a remove-it message when a baseline verb gains a description", () => {
    expect(blankRows.get(BLANK_SAMPLE)).toBe("");
    const violations = evaluateRatchet(
      rowsWith({ [BLANK_SAMPLE]: "Describe the fixture." }, blankRows),
      blankBaseline
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ kind: "described-in-baseline", verb: BLANK_SAMPLE });
    expect(violations[0]?.message).toMatch(/remove it from the baseline/);
  });

  it("fails when a baseline verb is deleted from the registry but left in the baseline", () => {
    const violations = evaluateRatchet(rowsWith({ [BLANK_SAMPLE]: null }, blankRows), blankBaseline);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ kind: "unregistered-baseline", verb: BLANK_SAMPLE });
  });

  it("passes when a deleted verb also leaves the baseline", () => {
    const violations = evaluateRatchet(
      rowsWith({ [BLANK_SAMPLE]: null }, blankRows),
      blankBaseline.filter((verb) => verb !== BLANK_SAMPLE)
    );
    expect(violations).toEqual([]);
  });

  it("does not let a rename carry the debt to the new identity", () => {
    const violations = evaluateRatchet(
      rowsWith({ [BLANK_SAMPLE]: null, "whoami-v2": "" }, blankRows),
      blankBaseline
    );
    expect(violations.map((violation) => ({ kind: violation.kind, verb: violation.verb }))).toEqual([
      { kind: "unregistered-baseline", verb: BLANK_SAMPLE },
      { kind: "undescribed", verb: "whoami-v2" }
    ].sort((left, right) => left.verb.localeCompare(right.verb)));
  });

  it("reports an empty baseline honestly instead of passing vacuously", () => {
    const violations = evaluateRatchet(blankRows, []);
    expect(violations.length).toBe(blankBaseline.length);
    expect(violations.every((violation) => violation.kind === "undescribed")).toBe(true);
  });

  it("reports nothing for an empty registry with an empty baseline", () => {
    expect(evaluateRatchet(new Map(), [])).toEqual([]);
  });
});

describe("verbs the onboarding documents tell a reader to run", () => {
  const ONBOARDING_DOCS = ["README.md", "docs/QUICKSTART.md", "docs/ONBOARDING.md"] as const;

  /**
   * Registry verbs shown as commands in inline code, fenced code, or at the start of a line
   * (optionally after `$ `). Prose is not an invocation. A two-word command resolves to its colon
   * label first (`hub memory record` -> `memory:record`), falling back to the bare verb.
   */
  function documentedVerbs(documents = ONBOARDING_DOCS.map((doc) => readFileSync(resolve(workspaceRoot, doc), "utf8"))): Set<string> {
    const registry = new Set(commands);
    const named = new Set<string>();
    const addCommands = (source: string): void => {
      for (const match of source.matchAll(/(?:^|[\s(])hub[ \t]+([a-z][a-z0-9:-]*)(?:[ \t]+([a-z][a-z0-9:-]*))?/g)) {
        const head = match[1];
        if (!head) continue;
        const colon = match[2] ? `${head}:${match[2]}` : undefined;
        if (colon && registry.has(colon)) named.add(colon);
        else if (registry.has(head)) named.add(head);
      }
    };
    for (const text of documents) {
      let fence: { marker: string; length: number } | undefined;
      for (const line of text.split(/\r?\n/u)) {
        const delimiter = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
        if (delimiter) {
          if (!fence) fence = { marker: delimiter[0]!, length: delimiter.length };
          else if (delimiter[0] === fence.marker && delimiter.length >= fence.length) fence = undefined;
          continue;
        }
        if (fence) {
          addCommands(line);
          continue;
        }
        if (/^(?:\$[ \t]+)?hub[ \t]+/.test(line)) addCommands(line);
        for (const span of line.matchAll(/(`+)(.*?)\1/g)) addCommands(span[2] ?? "");
      }
    }
    return named;
  }

  /**
   * The first-run verbs a reader is told to type and the reference still renders blank. This is
   * EXACT, not a floor: a new undescribed onboarding verb fails, and describing one of these
   * without deleting the row fails too. `approval:decide` and `memory:record` left this list with
   * A106-c (always documented, only invisible to the generator); the remaining six left it with
   * A106-d, which authored their help. The list is empty and must stay that way: a verb the
   * onboarding documents tell a reader to type may not ship without a description.
   *
   * D-10: the explicit 25 CORE verb list the OSS-readiness plan's D5 refers to is not written down
   * anywhere in the tree, so the CORE half of this gate is deliberately deferred (see the it.todo).
   */
  const UNDESCRIBED_ONBOARDING_VERBS: readonly string[] = [];

  /**
   * A106-d's nine, by name. Two were generator blindness (A106-c); the other seven were authored
   * here. `status` is in this list but never was in the pin above: the onboarding docs do not show
   * `hub status` as a command, so the exact pin cannot see it. Naming it here keeps it covered.
   */
  const FIRST_RUN_VERBS = [
    "approval:decide",
    "coach:card",
    "coach:cards",
    "connect",
    "memory:record",
    "memory:search",
    "receipts",
    "status",
    "update"
  ] as const;

  it("ignores prose that happens to name a registered verb", () => {
    expect(documentedVerbs(["the hub runs no timer", "manual hub mcp serve"])).toEqual(new Set());
  });

  it.each(["\n", "\r\n"])("finds commands in inline code, fenced code, and line-leading prompts with %j endings", (eol) => {
    const text = [
      "Use `hub runs` to inspect runs.",
      "```bash",
      "hub mcp serve",
      "```",
      "hub status",
      "$ hub connect --surfaces codex"
    ].join(eol);
    expect(documentedVerbs([text])).toEqual(new Set(["runs", "mcp:serve", "status", "connect"]));
  });

  it.each([
    { opener: "```bash", closer: "```" },
    { opener: "```bash", closer: "````" },
    { opener: "~~~console", closer: "~~~" },
    { opener: "~~~console", closer: "~~~~" }
  ])("stops scanning $opener fences after $closer", ({ opener, closer }) => {
    const text = [
      opener,
      // A line-leading command would also pass if this fence were never opened.
      "wrapper hub connect --surfaces codex",
      closer,
      "manual hub mcp serve"
    ].join("\n");
    expect(documentedVerbs([text])).toEqual(new Set(["connect"]));
  });

  it.todo("defines whether hard-wrapped prose and four-space code blocks count as commands");

  it("names a non-trivial number of registry verbs (guard against a broken scan)", () => {
    expect(documentedVerbs().size).toBeGreaterThanOrEqual(10);
  });

  it("pins the undescribed onboarding verbs exactly, so the debt can only shrink", () => {
    const blank = [...documentedVerbs()].filter((verb) => (liveRows.get(verb) ?? "") === "").sort();
    expect(blank).toEqual([...UNDESCRIBED_ONBOARDING_VERBS]);
  });

  it("gives every first-run verb a description and a runnable example", () => {
    // The reference row proves a reader browsing the docs sees something; the example proves
    // `hub <verb> --help` is a scoped page rather than the global flag dump (cli-help-coverage).
    for (const verb of FIRST_RUN_VERBS) {
      expect((liveRows.get(verb) ?? "").length, `${verb} renders blank in the CLI reference`)
        .toBeGreaterThan(0);
      expect(commandHelpDetails[verb]?.examples?.length ?? 0, `${verb} has no example`)
        .toBeGreaterThanOrEqual(1);
      expect(liveBaseline, `${verb} is described but still listed as blank`).not.toContain(verb);
    }
  });

  it("documents the real bypass status envelope instead of implying a governed hub", () => {
    const status = liveRows.get("status") ?? "";
    for (const field of ["governed", "repository", "bypass", "identity"] as const) {
      expect(status, `hub status reference omits the bypass-only ${field} field`).toContain(`\`${field}\``);
    }
    expect(status).toContain("no project context, policy, approvals, or receipts were loaded");
    expect(status).toContain("only non-secret local agent metadata");
  });

  it("keeps every other documented verb described", () => {
    const pinned = new Set<string>(UNDESCRIBED_ONBOARDING_VERBS);
    for (const verb of documentedVerbs()) {
      if (pinned.has(verb)) continue;
      expect((liveRows.get(verb) ?? "").length, `${verb} is named in onboarding docs but has no description`)
        .toBeGreaterThan(0);
    }
  });

  it.todo(
    "D-10: pin that all 25 CORE verbs are described once the explicit CORE list exists in the tree"
  );
});

describe("generator blindness", () => {
  /**
   * A106-c. `scripts/gen-cli-reference.mjs` used to resolve a synopsis only when it was a string
   * LITERAL inside an object LITERAL, so an entry whose value is an identifier
   * (`"bench-cycle": benchCycleHelpDetail`) or a helper call
   * (`"add-skill": localValidationHelp("add-skill")`) rendered as a blank row even though
   * `hub <verb> --help` printed real help — six documented verbs inflating the description-less
   * baseline. The generator now follows a single-identifier reference to a `const` in the same
   * file and a `localValidationHelp("x")` call into `localCliCommandSpecs`, including through a
   * spread with no own `synopsis` (`{ ...localValidationHelp("skill:save"), notes: [...] }`).
   *
   * The pin below is EXACT and now empty: a verb that has authored help must render it. A new
   * unresolvable spelling reappears here rather than quietly padding the baseline.
   */
  const GENERATOR_BLIND_SPOTS: readonly string[] = [];

  /** The six A106-c blind spots, kept by name so a regression is legible rather than a count. */
  const FORMERLY_BLIND = [
    "add-skill",
    "approval:decide",
    "bench-cycle",
    "memory:record",
    "skill:save",
    "task:note"
  ] as const;

  /** Undo `escapeCell` from the generator so the row can be compared with the authored string. */
  function unescapeCell(cell: string): string {
    return cell
      .replaceAll("<br>", "\n")
      .replaceAll("\\|", "|")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&amp;", "&");
  }

  it("pins the verbs whose authored help the generated reference cannot see", () => {
    const blind = commands
      .filter((verb) => (commandHelpDetails[verb]?.synopsis ?? "").trim().length > 0)
      .filter((verb) => (liveRows.get(verb) ?? "") === "")
      .sort();
    expect(blind).toEqual([...GENERATOR_BLIND_SPOTS]);
  });

  it("renders the authored synopsis for an entry that is not an object literal", () => {
    for (const verb of FORMERLY_BLIND) {
      const authored = (commandHelpDetails[verb]?.synopsis ?? "").trim();
      expect(authored.length, `${verb} lost its authored help`).toBeGreaterThan(0);
      expect(unescapeCell(liveRows.get(verb) ?? ""), `${verb} does not render its authored synopsis`)
        .toBe(authored);
    }
  });

  it("keeps every blind spot inside the blank-description baseline", () => {
    // A blind spot renders blank, so the ratchet must account for it; it is not a separate escape
    // hatch. Vacuous while the list is empty, and that is the point — it re-arms the moment a new
    // blind spot is pinned above.
    for (const verb of GENERATOR_BLIND_SPOTS) {
      expect(liveBaseline, `${verb} renders blank but is missing from the baseline`).toContain(verb);
    }
  });

  it("keeps the six A106-c verbs out of the blank-description baseline", () => {
    // The other direction of the same fix: they are described now, so carrying them in the
    // baseline would re-open the hole the ratchet exists to close.
    for (const verb of FORMERLY_BLIND) {
      expect(liveBaseline, `${verb} is described but still listed as blank`).not.toContain(verb);
    }
  });
});
