import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runStatuses } from "@serai/core";

import {
  buildCommandHelpPayload,
  commandHelpDetails,
  commands,
  renderCommandHelp,
  resolveCommandHelpDetail
} from "../src/cli-help.js";
import { localCliCommandSpecs } from "../src/cli-required-flags.js";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const FLAGS = [
  { name: "json", description: "Emit a machine-readable JSON payload." },
  { name: "workspace", char: "w", description: "Workspace id." }
];

/**
 * A106: `delegate`, `task-status`, `task-cancel`, `task watch`, and `fleet launch` existed only in
 * the verb-name list, so `hub <verb> --help` fell through to the ~350-flag global dump. These are
 * INVARIANTS, not a checklist of the five verbs that were reported: a new colon subverb under a
 * documented family, or a new detail entry with a rotten flag name, fails here without anyone
 * remembering to extend a literal list.
 */

/** Every flag name oclif actually defines on the shared Hub schema. */
function oclifFlagNames(): Set<string> {
  const source = readFileSync(resolve(cliRoot, "src/index.ts"), "utf8");
  const start = source.indexOf("static flags =");
  expect(start).toBeGreaterThan(-1);
  const open = source.indexOf("{", start);
  let depth = 0;
  let end = -1;
  for (let index = open; index < source.length; index += 1) {
    const character = source[index];
    if (character === "{") depth += 1;
    else if (character === "}") {
      depth -= 1;
      if (depth === 0) {
        end = index;
        break;
      }
    }
  }
  expect(end).toBeGreaterThan(open);
  const names = new Set<string>();
  for (const match of source.slice(open + 1, end).matchAll(/^ {4}["']?([A-Za-z0-9_-]+)["']?:\s*Flags\./gm)) {
    if (match[1]) names.add(match[1]);
  }
  expect(names.size).toBeGreaterThan(100);
  return names;
}

/** Alias -> canonical flag name, so an example spelling `--bench-purge` resolves to `benchPurge`. */
function oclifFlagAliases(): Array<[string, string]> {
  const source = readFileSync(resolve(cliRoot, "src/index.ts"), "utf8");
  const pairs: Array<[string, string]> = [];
  for (const match of source.matchAll(/^ {4}["']?([A-Za-z0-9_-]+)["']?:\s*Flags\.[A-Za-z]+\(\{([\s\S]{0,400}?)\}\)/gm)) {
    const canonical = match[1];
    const aliasBlock = match[2]?.match(/aliases:\s*\[([^\]]*)\]/)?.[1];
    if (!canonical || !aliasBlock) continue;
    for (const alias of aliasBlock.matchAll(/"([^"]+)"/g)) {
      if (alias[1]) pairs.push([alias[1], canonical]);
    }
  }
  return pairs;
}

/**
 * index.ts USED to push a few late verbs onto the shared registry at import time
 * (`commands.push("bench-cycle-run", "bench-cycle:run")` and friends), so a suite that imported
 * only cli-help.ts saw a SHORTER list than the running CLI. W-41-9 folded those seven names into
 * the `commands` literal, so the two views are now identical — but the source parse stays, so a
 * re-introduced push is still picked up here instead of quietly widening the runtime registry
 * behind the static one. `cli-registry-side-effects.test.ts` owns the "no pushes" invariant.
 */
function registeredVerbs(): Set<string> {
  const source = readFileSync(resolve(cliRoot, "src/index.ts"), "utf8");
  const names = new Set<string>(commands);
  for (const push of source.matchAll(/^commands\.push\(([^)]*)\);/gm)) {
    for (const literal of (push[1] ?? "").matchAll(/"([^"]+)"/g)) {
      if (literal[1]) names.add(literal[1]);
    }
  }
  return names;
}

const REGISTERED_VERBS = registeredVerbs();

/**
 * Rendering assertions run against the registry as this module sees it: `buildCommandHelpPayload`
 * resolves `known` from the same imported array. Since W-41-9 that array IS the whole registry, so
 * this set and `REGISTERED_VERBS` agree — the distinction is kept because the invariant being
 * pinned ("what the renderer can see") is not the same as ("what the CLI can route to").
 */
const IMPORT_TIME_VERBS = new Set(commands);

/** A `parent:subcommand` label whose parent family carries authored help. */
function hasDocumentedFamily(command: string): boolean {
  const colon = command.indexOf(":");
  return colon > 0 && commandHelpDetails[command.slice(0, colon)] !== undefined;
}

const documentedFamilyColonVerbs = [...REGISTERED_VERBS].filter(hasDocumentedFamily);
const renderableFamilyColonVerbs = documentedFamilyColonVerbs.filter((command) => IMPORT_TIME_VERBS.has(command));

describe("approval-resume verbs list --approvalId in scoped help", () => {
  // The scoped page must list every flag the verb's own notes or subcommand text tell the caller to
  // type, or `hub <verb> --help` reads as "this verb does not accept that flag".
  const cases: Array<[string, string[]]> = [
    ["trigger-register", ["approvalId"]],
    ["add-crew-member", ["approvalId"]],
    ["bind-agent", ["approvalId"]],
    ["create-crew", ["approvalId"]],
    ["revoke-binding", ["approvalId"]],
    ["seat-profile", ["approvalId"]],
    ["seat-profile-event", ["approvalId"]]
  ];
  it.each(cases)("%s scoped help lists the flags its own text names", (verb, expected) => {
    const catalog = [...oclifFlagNames()].map((flagName) => ({ name: flagName, description: flagName }));
    const listed = new Set(buildCommandHelpPayload(verb, catalog).flags.map((flag) => flag.name));
    for (const flagName of expected) expect(listed.has(flagName), `hub ${verb} --help omits --${flagName}`).toBe(true);
  });
});

describe("commandHelpDetails registry invariants", () => {
  it("keys only verbs the CLI can actually route to", () => {
    // A key that is neither a registered verb nor a subcommand of one is dead help: no invocation
    // can ever reach it. `scratchpad:write` is the legitimate second shape — the scratchpad handler
    // routes its sub-verbs locally, so the label is reachable through its registered family.
    // W-41-9: the runtime registry and the static literal are the same set. A push that widens one
    // behind the other reappears here as an inequality.
    expect(REGISTERED_VERBS.size).toBe(commands.length);
    for (const key of Object.keys(commandHelpDetails)) {
      const colon = key.indexOf(":");
      const reachable = REGISTERED_VERBS.has(key) || (colon > 0 && REGISTERED_VERBS.has(key.slice(0, colon)));
      expect(reachable, `commandHelpDetails key "${key}" is not a routable verb`).toBe(true);
    }
  });

  it("gives every documented verb a non-empty synopsis and at least one runnable example", () => {
    for (const [key, detail] of Object.entries(commandHelpDetails)) {
      expect(detail.synopsis.trim().length, `${key} synopsis`).toBeGreaterThan(0);
      expect(detail.examples?.length ?? 0, `${key} examples`).toBeGreaterThanOrEqual(1);
      for (const example of detail.examples ?? []) {
        expect(example, `${key} example must be a hub invocation`).toMatch(/(^|\s)hub /);
      }
    }
  });

  it("scopes every declared flag name to a flag oclif really defines", () => {
    const known = oclifFlagNames();
    for (const [key, detail] of Object.entries(commandHelpDetails)) {
      for (const flag of detail.flagNames ?? []) {
        expect(known.has(flag), `${key} help lists --${flag}, which is not on the Hub flag schema`).toBe(true);
      }
    }
  });

  describe("flag descriptions cover the values the local validators accept", () => {
    /** Flag name -> its oclif description literal, read from the Hub flag schema source. */
    function oclifFlagDescriptions(): Map<string, string> {
      const source = readFileSync(resolve(cliRoot, "src/index.ts"), "utf8");
      const descriptions = new Map<string, string>();
      for (const match of source.matchAll(/^ {4}["']?([A-Za-z0-9_-]+)["']?:\s*Flags\.[A-Za-z]+\(\{([\s\S]*?)\}\),?\r?\n/gm)) {
        const description = match[2]?.match(/description:\s*("(?:[^"\\]|\\.)*"|`[^`]*`)/)?.[1];
        if (match[1] && description) descriptions.set(match[1], description);
      }
      return descriptions;
    }

    it("names every enum value the verb spec enforces in the oclif flag description", () => {
      // The spec's enum is the authority for what the verb accepts; a flag description that lists
      // fewer values (`--decision` omitted denied/reject, `--runStatus` named no task-complete
      // value, `--status` said "Receipt status." for scratchpad too) hides accepted spellings.
      const descriptions = oclifFlagDescriptions();
      let checked = 0;
      for (const [command, spec] of Object.entries(localCliCommandSpecs)) {
        for (const rule of spec.enums ?? []) {
          const description = descriptions.get(rule.name);
          expect(description, `${command}: --${rule.name} has no oclif description`).toBeDefined();
          for (const value of rule.values) {
            expect(description, `${command}: --${rule.name} description omits accepted value "${value}"`).toContain(value);
          }
          checked += 1;
        }
      }
      expect(checked).toBeGreaterThan(3);
    });

    it("describes --runStatus for the list filter and the event status, not only for task-complete", () => {
      // Three verbs read this one flag. `hub runs` filters the list by it and `hub run-event`
      // records it on the event; both validate against core's runStatuses (assertRunStatus), and
      // neither has a local verb spec, so the enum check above cannot see them. Their scoped pages
      // render this same description, which had been narrowed to task-complete alone.
      const handlersRoot = resolve(cliRoot, "src/handlers");
      const readers = (readdirSync(handlersRoot, { recursive: true }) as string[])
        .filter((file) => file.endsWith(".ts") && /\bflags\.runStatus\b/.test(readFileSync(resolve(handlersRoot, file), "utf8")))
        .sort();
      // A new reader has to be described too: extend the description, then this list.
      expect(readers).toEqual(["delegation.ts", "runs.ts"]);
      for (const verb of ["runs", "run-event"]) {
        expect(commandHelpDetails[verb]?.flagNames, `hub ${verb} help no longer lists --runStatus`).toContain("runStatus");
      }

      const description = oclifFlagDescriptions().get("runStatus") ?? "";
      for (const verb of ["runs:", "run-event:", "task-complete and lane done:"]) {
        expect(description, `--runStatus description does not say what ${verb} reads`).toContain(verb);
      }
      for (const value of runStatuses) {
        expect(description, `--runStatus description omits the run status "${value}"`).toContain(value);
      }
    });
  });

  it("never leaves a declared flag name unmatched by the rendered flag catalog", () => {
    // A flagNames entry that matches nothing in the catalog renders an empty "Flags:" block, which
    // reads as "this verb takes no flags" — worse than the global dump it replaced.
    const known = oclifFlagNames();
    const catalog = [...known].map((name) => ({ name, description: `${name} flag.` }));
    for (const [key, detail] of Object.entries(commandHelpDetails)) {
      if (!detail.flagNames?.length || !IMPORT_TIME_VERBS.has(key)) continue;
      const rendered = renderCommandHelp(buildCommandHelpPayload(key, catalog));
      expect(rendered, `${key} rendered no Flags block`).toContain("Flags:");
      for (const flag of detail.flagNames) {
        expect(rendered, `${key} help declares --${flag} but does not render it`).toContain(`--${flag}`);
      }
    }
  });
});

describe("dataset and operation scoped help lists their subcommand flags", () => {
  // The scoped page must list every flag the verb's own notes or subcommand text tell the caller to
  // type, or `hub <verb> --help` reads as "this verb does not accept that flag".
  const cases: Array<[string, string[]]> = [
    ["dataset", ["dataset", "dims", "file", "ingestId", "query"]],
    ["operation", ["operation", "objective", "kpis", "playbookSkill", "scheduleId", "status", "dataset", "role", "cycleId", "summary", "reportedKpis", "nextCycleNotes", "reason"]]
  ];
  it.each(cases)("%s scoped help lists the flags its own text names", (verb, expected) => {
    const catalog = [...oclifFlagNames()].map((flagName) => ({ name: flagName, description: flagName }));
    const listed = new Set(buildCommandHelpPayload(verb, catalog).flags.map((flag) => flag.name));
    for (const flagName of expected) expect(listed.has(flagName), `hub ${verb} --help omits --${flagName}`).toBe(true);
  });
});

describe("scoped help coverage for subcommand verbs", () => {
  it("has documented families to inherit from", () => {
    expect(documentedFamilyColonVerbs.length).toBeGreaterThan(10);
    expect(renderableFamilyColonVerbs.length).toBeGreaterThan(10);
  });

  it("resolves scoped help for every registered subverb of a documented family", () => {
    // Covers the seven formerly-pushed bench labels too (bench-cycle:run and friends), which
    // buildCommandHelpPayload could not report as known before W-41-9 folded them into the literal.
    for (const command of documentedFamilyColonVerbs) {
      expect(resolveCommandHelpDetail(command), `${command} has no scoped help`).toBeDefined();
    }
  });

  it.each(renderableFamilyColonVerbs)(
    "renders scoped help for %s instead of the global flag dump",
    (command) => {
      const payload = buildCommandHelpPayload(command, FLAGS);
      const rendered = renderCommandHelp(payload);

      expect(payload.known, `${command} is not a known verb`).toBe(true);
      expect(payload.detail, `${command} has no scoped help`).toBeDefined();
      expect(rendered).not.toContain("Flags (hub shares one global flag set");
      expect(rendered).toContain(`Usage: hub ${command.replaceAll(":", " ")} [flags]`);
    }
  );

  it("never narrows an inherited label's flag list below the parent page", () => {
    // The inheritance regression: filtering by the parent's DECLARED flagNames dropped
    // --catalogEntryId from every extensions:* page even though the entry's own example requires
    // it, and those labels used to fall through to the full catalog. An inherited page must render
    // exactly what the parent page renders — never less.
    const catalog = [...oclifFlagNames()].map((name) => ({ name, description: `${name} flag.` }));
    for (const command of documentedFamilyColonVerbs.filter((label) => !commandHelpDetails[label])) {
      const parent = command.slice(0, command.indexOf(":"));
      const child = buildCommandHelpPayload(command, catalog);
      const parentPayload = buildCommandHelpPayload(parent, catalog);
      expect(child.flags.map((flag) => flag.name), `${command} vs ${parent}`)
        .toEqual(parentPayload.flags.map((flag) => flag.name));
    }
  });

  it("renders every flag its own examples type out", () => {
    // real -> complete, the direction the declared-flag check cannot see: a page that prints
    // `--catalogEntryId` in an example and omits it from the flag list reads as "not accepted".
    const known = oclifFlagNames();
    const catalog = [...known].map((name) => ({ name, description: `${name} flag.` }));
    const aliasTargets = new Map<string, string>();
    for (const [alias, canonical] of oclifFlagAliases()) aliasTargets.set(alias, canonical);

    for (const command of [...IMPORT_TIME_VERBS].filter((verb) => resolveCommandHelpDetail(verb))) {
      const payload = buildCommandHelpPayload(command, catalog);
      if (!payload.detail || payload.flags.length === 0) continue;
      const rendered = renderCommandHelp(payload);
      for (const example of payload.detail.examples ?? []) {
        for (const token of example.matchAll(/--([A-Za-z][A-Za-z0-9-]*)/g)) {
          const flag = token[1] as string;
          const canonical = aliasTargets.get(flag) ?? flag;
          // Only real catalog flags: an example may spell a value that merely looks like a flag.
          if (!known.has(canonical)) continue;
          expect(rendered, `${command} example uses --${flag} but its help omits it`)
            .toContain(`--${flag === canonical ? canonical : flag}`);
        }
      }
    }
  });

  it("renders every flag the local dispatcher requires for the verb", () => {
    const catalog = [...oclifFlagNames()].map((name) => ({ name, description: `${name} flag.` }));
    const specs = Object.entries(localCliCommandSpecs);
    expect(specs.length).toBeGreaterThan(0);
    for (const [command, spec] of specs) {
      if (!resolveCommandHelpDetail(command)) continue;
      const rendered = renderCommandHelp(buildCommandHelpPayload(command, catalog));
      for (const rule of spec.required ?? []) {
        for (const flag of rule.flags) {
          expect(rendered, `${command} requires --${flag.name} but its help omits it`)
            .toContain(`--${flag.name}`);
        }
      }
    }
  });

  it("names every inherited subverb in its parent's subcommands block", () => {
    // An inherited page shows the PARENT's synopsis, so a sub-verb the parent never mentions reads
    // as help for something else entirely (approval:sweep under "Request a governed approval…").
    for (const command of documentedFamilyColonVerbs.filter((label) => !commandHelpDetails[label])) {
      const parent = command.slice(0, command.indexOf(":"));
      const listed = commandHelpDetails[parent]?.subcommands?.map((item) => item.name) ?? [];
      expect(listed, `${parent} help does not name the inherited subverb "${command}"`)
        .toContain(command.slice(command.indexOf(":") + 1));
    }
  });

  describe("janitor help names every subverb the dispatcher routes", () => {
    it("lists the handler's verb allow-list and the dispatcher-intercepted cost-snapshot", () => {
      // `hub janitor cost-snapshot` is intercepted in index.ts BEFORE handleJanitorCommand, so it is in
      // neither the handler's allow-list nor the colon registry; the dispatcher's own
      // `this.argv?.[1] === "..."` branches are the authority for those.
      const handler = readFileSync(resolve(cliRoot, "src/handlers/janitor.ts"), "utf8");
      const index = readFileSync(resolve(cliRoot, "src/index.ts"), "utf8");
      const allowList = handler.match(/!\[((?:"[a-z-]+",?\s*)+)\]\.includes\(nestedVerb\)/)?.[1];
      expect(allowList, "could not read the janitor verb allow-list").toBeDefined();
      const routed = new Set([...(allowList ?? "").matchAll(/"([a-z-]+)"/g)].map((match) => match[1] as string));
      const janitorCase = index.slice(index.indexOf('case "janitor":'), index.indexOf('case "cache:lifecycle-inspect":'));
      for (const match of janitorCase.matchAll(/this\.argv\?\.\[1\] === "([a-z-]+)"/g)) routed.add(match[1] as string);
      expect(routed.has("cost-snapshot")).toBe(true);
      expect(routed.size).toBeGreaterThan(10);

      const detail = commandHelpDetails.janitor;
      const listed = new Set(detail?.subcommands?.map((item) => item.name) ?? []);
      for (const name of routed) expect(listed.has(name), `hub janitor help omits the routed subverb "${name}"`).toBe(true);
      expect((detail?.examples ?? []).some((example) => example.includes("hub janitor cost-snapshot"))).toBe(true);
    });

    it("describes cost-snapshot by what its handler enforces", () => {
      // handlers/lifecycle-cost-snapshot.ts: --surface has a default, so the caller need not type
      // one; without an enabled db-cost-snapshot-v1 host-command profile the verb answers
      // unavailable; and a resume must carry one handle per issued page, a shorter set being
      // refused as lifecycle_cost_snapshot_handle_mismatch before any page runs
      // (lifecycle-cost-snapshot-handler.test.ts pins both).
      const description = commandHelpDetails.janitor?.subcommands?.find((item) => item.name === "cost-snapshot")?.description ?? "";
      expect(description).not.toMatch(/needs a surface/i);
      expect(description).toContain("db-cost-snapshot-v1");
      expect(description).toContain("unavailable");
      expect(description).toMatch(/--handle <a,b,c> takes every one of those handles/);
      expect(description).toMatch(/partial set is refused before anything runs/);
    });

    it("describes the shared --handle flag for every verb that reads it", () => {
      // One oclif description renders on the seat-profile, invocation-resume, invocation-status and
      // janitor pages. It said "Short handle for a crew member", which is what only seat-profile
      // reads; the other three read resume handles, and cost-snapshot reads a comma-separated list.
      const handlersRoot = resolve(cliRoot, "src/handlers");
      const readers = (readdirSync(handlersRoot, { recursive: true }) as string[])
        .filter((file) => file.endsWith(".ts") && /\bflags\.handle\b/.test(readFileSync(resolve(handlersRoot, file), "utf8")))
        .sort();
      // A new reader has to be described too: extend the description, then this list.
      expect(readers).toEqual(["crew.ts", "invocation-resume.ts", "lifecycle-cost-snapshot.ts"]);

      const index = readFileSync(resolve(cliRoot, "src/index.ts"), "utf8");
      const description = index.match(/^ {4}handle: Flags\.string\(\{ description: "([^"]*)" \}\)/m)?.[1];
      expect(description, "could not read the --handle description").toBeDefined();
      for (const verb of ["invocation-resume", "invocation-status", "janitor cost-snapshot", "seat-profile"]) {
        expect(description, `--handle description does not say what ${verb} reads`).toContain(verb);
      }
      expect(description).toContain("resumeHandle");
      expect(description).toContain("comma-separated");
    });
  });

  it("keeps lifecycle flags on the family page and scopes authored extension pages to their handlers", () => {
    const catalog = [...oclifFlagNames()].map((name) => ({ name, description: `${name} flag.` }));
    const parent = renderCommandHelp(buildCommandHelpPayload("extensions", catalog));
    for (const flag of ["catalogEntryId", "installId", "toolSlug", "bindingId"]) {
      expect(parent).toContain(`--${flag}`);
    }
    for (const [command, required, unrelated] of [
      ["extensions:install", ["catalogEntryId"], "bindingId"],
      ["extensions:disable", ["installId"], "catalogEntryId"],
      ["extensions:bind", ["installId", "toolSlug"], "bindingId"],
      ["extensions:activate", ["bindingId"], "catalogEntryId"]
    ] as const) {
      const rendered = renderCommandHelp(buildCommandHelpPayload(command, catalog));
      for (const flag of required) expect(rendered).toContain(`--${flag}`);
      expect(rendered).not.toContain(`--${unrelated}`);
    }
  });

  it("inherits the parent family entry only across a colon boundary", () => {
    // Unknown colon labels inherit family help; authored children keep their own scoped page.
    expect(resolveCommandHelpDetail("fleet:unknown-help-probe")).toBe(commandHelpDetails.fleet);
    expect(resolveCommandHelpDetail("fleet:collect")).toBe(commandHelpDetails["fleet:collect"]);
    // A hyphen verb is its OWN verb, never a subcommand: context-stats must not borrow `context`.
    expect(commandHelpDetails["context-stats"]).toBeDefined();
    expect(resolveCommandHelpDetail("context-stats")).toBe(commandHelpDetails["context-stats"]);
    expect(resolveCommandHelpDetail("document-create")).toBe(commandHelpDetails["document-create"]);
    // An exact entry always beats the family fallback.
    expect(resolveCommandHelpDetail("task:expire-question")).toBe(commandHelpDetails["task:expire-question"]);
    expect(resolveCommandHelpDetail("cache:triage-outbox")).toBe(commandHelpDetails["cache:triage-outbox"]);
    // Unknown or family-less labels stay undefined rather than inventing help.
    expect(resolveCommandHelpDetail("no-such-verb")).toBeUndefined();
    expect(resolveCommandHelpDetail("templates:install")).toBe(commandHelpDetails["templates:install"]);
    expect(resolveCommandHelpDetail(":orphan")).toBeUndefined();
  });
});

describe("lane, scratchpad and sibling verbs list the flags their text names", () => {
  // The scoped page must list every flag the verb's own notes or subcommand text tell the caller to
  // type, or `hub <verb> --help` reads as "this verb does not accept that flag".
  const cases: Array<[string, string[]]> = [
    ["lane", ["taskId", "content", "input", "strict"]],
    ["scratchpad", ["contentFile", "title", "updatedSince", "noteIds"]],
    ["report-tool-issue", ["contentFile"]],
    ["log", ["content"]],
    ["skill-list", ["name"]],
    ["cache:redrive-dlq", ["force", "archiveRetained", "discardRecoverable"]],
    ["fleet", ["provision", "includeUnsettled"]],
    ["task", ["sweep"]]
  ];
  it.each(cases)("%s scoped help lists the flags its own text names", (verb, expected) => {
    const catalog = [...oclifFlagNames()].map((flagName) => ({ name: flagName, description: flagName }));
    const listed = new Set(buildCommandHelpPayload(verb, catalog).flags.map((flag) => flag.name));
    for (const flagName of expected) expect(listed.has(flagName), `hub ${verb} --help omits --${flagName}`).toBe(true);
  });
});

describe("A106 reported verbs land on scoped help", () => {
  const REPORTED = [
    ["delegate", "hub delegate", "--content"],
    ["task-status", "hub task-status", "--taskId"],
    ["task-cancel", "hub task-cancel", "--reason"],
    ["task:watch", "hub task watch", "--ttlMinutes"],
    ["fleet:launch", "hub fleet launch", "--file"]
  ] as const;

  it.each(REPORTED)("renders its own entry for %s", (command, usageNeedle, flagNeedle) => {
    // Each of these must own its entry: inheriting a parent family page would lose the flags.
    expect(commandHelpDetails[command], `${command} must have its OWN detail entry`).toBeDefined();

    const detail = commandHelpDetails[command];
    expect(detail?.examples?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(detail?.flagNames?.length ?? 0).toBeGreaterThan(0);

    const rendered = renderCommandHelp(buildCommandHelpPayload(command, [
      ...FLAGS,
      ...(detail?.flagNames ?? []).map((name) => ({ name, description: `${name} flag.` }))
    ]));
    expect(rendered).toContain(`Usage: ${usageNeedle} [flags]`);
    expect(rendered).toContain("Examples:");
    expect(rendered).toContain(flagNeedle);
    expect(rendered).toContain("hub --help");
    expect(rendered).not.toContain("Flags (hub shares one global flag set");
    expect(rendered).not.toContain("Commands:");
  });

  it("documents the delegate instruction-body alternatives and the lane-claim guard", () => {
    const detail = commandHelpDetails.delegate;
    expect(detail?.notes).toEqual(expect.arrayContaining([
      expect.stringContaining("--content, --task, or --summary"),
      expect.stringContaining("laneClaims")
    ]));
    expect(detail?.flagNames).toEqual(expect.arrayContaining(["assignedActor", "assignedSurface", "laneClaims"]));
  });

  it("documents fleet launch as the step that spawns real load, with the conductor conflict", () => {
    const detail = commandHelpDetails["fleet:launch"];
    expect(detail?.notes).toEqual(expect.arrayContaining([
      expect.stringContaining("--only"),
      expect.stringContaining("conductor"),
      expect.stringContaining("operatorAttestation")
    ]));
    expect(detail?.flagNames).toEqual(expect.arrayContaining(["file", "manifest", "only", "provision", "spawn", "policy"]));
  });

  it("documents task watch's actor requirement and its resume cursor", () => {
    const detail = commandHelpDetails["task:watch"];
    expect(detail?.notes).toEqual(expect.arrayContaining([
      expect.stringContaining("authenticated actor"),
      expect.stringContaining("positive number of minutes"),
      expect.stringContaining("sinceSequence")
    ]));
  });

  it("keeps task-status read-only and task-cancel terminal in the words operators read", () => {
    expect(commandHelpDetails["task-status"]?.synopsis).toMatch(/never claims, completes, or cancels/);
    expect(commandHelpDetails["task-cancel"]?.notes).toEqual(expect.arrayContaining([
      expect.stringContaining("terminal, not a pause")
    ]));
  });

  it("names every hub task subcommand the dispatcher accepts", () => {
    // The bare `hub task` error string is the authority for what the family routes.
    const source = readFileSync(resolve(cliRoot, "src/index.ts"), "utf8");
    const message = source.match(/hub task requires a subcommand: ([^."]+)\./)?.[1];
    expect(message, "could not read the bare `hub task` error string").toBeDefined();
    const routed = (message ?? "")
      .replace(/,? or /, ", ")
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean);
    expect(routed.length).toBeGreaterThan(5);

    const documented = new Set(commandHelpDetails.task?.subcommands?.map((item) => item.name) ?? []);
    for (const name of routed) {
      expect(documented.has(name), `hub task help omits the routed subcommand "${name}"`).toBe(true);
    }
  });
});

describe("help examples only type flags the CLI defines", () => {
  // Each `--flag` an example types must exist on the Hub flag schema (or be an alias), so copying
  // an example cannot pass a flag the CLI never reads.
  it("never types a flag the Hub flag schema lacks", () => {
    const known = oclifFlagNames();
    for (const [alias, canonical] of oclifFlagAliases()) if (known.has(canonical)) known.add(alias);
    for (const [key, detail] of Object.entries(commandHelpDetails)) {
      for (const example of detail.examples ?? []) {
        for (const token of example.matchAll(/(?:^|\s)--([A-Za-z][A-Za-z0-9-]*)/g)) {
          const flag = token[1] as string;
          expect(known.has(flag), `${key} example "${example}" types --${flag}, which is not a Hub flag`).toBe(true);
        }
      }
    }
  });
});
