import { describe, expect, it } from "vitest";

import { LOCAL_UNSCOPED_COMMANDS } from "../src/agent-config.js";
import { commandHelpDetails } from "../src/cli-help.js";
import { explicitFlagInArgv } from "../src/handlers/extensions.js";

/**
 * SPT-0906-F5. Three defects of one shape: `hub tools` grew catalog filters that nothing
 * documented, and the provenance scan that decides whether a filter was REQUESTED reads raw argv
 * without honouring oclif's end-of-flags marker.
 *
 * The provenance scan exists because `--provider` and `--namespace` carry schema-wide defaults
 * (`composio` / `agent.note`) that have nothing to do with this verb, and `--risk` defaults to
 * `read`. A parsed value is therefore not evidence that an operator typed the flag — only argv is.
 * But oclif stops parsing flags at a bare `--` (verified against @oclif/core: `["tools", "--",
 * "--provider", "zzz"]` parses to `flags.provider === "composio"` with `--provider zzz` left as
 * positional argv), while the scan happily matched the token anyway. Result: `hub tools --
 * --provider zzz` silently filtered the catalog by `composio` — a filter nobody asked for — and
 * `hub mcp-tool-pin -- --risk destructive` sailed past the guard whose whole job is to refuse an
 * untyped `--risk` rather than silently pin a tool at `read`.
 */
describe("explicitFlagInArgv", () => {
  it.each([
    [["tools", "--provider", "zzz"], "provider", true],
    [["tools", "--provider=zzz"], "provider", true],
    [["tools", "--provider", "zzz", "--json"], "provider", true],
    [["tools"], "provider", false],
    [["tools", "--json"], "provider", false]
  ])("%j -> %s is %s without an end-of-flags marker", (argv, flag, expected) => {
    expect(explicitFlagInArgv(argv as string[], flag as string)).toBe(expected);
  });

  it("does not count a flag oclif left as a positional argument", () => {
    // The reported case. oclif never parsed this `--provider`, so neither may the scan.
    expect(explicitFlagInArgv(["tools", "--", "--provider", "zzz"], "provider")).toBe(false);
  });

  it("does not count an untyped --risk hidden behind the marker", () => {
    // The dangerous twin: mcp-tool-pin refuses an absent --risk precisely so it cannot pin at the
    // schema default of `read`. A false positive here pins a destructive tool at read, silently.
    expect(explicitFlagInArgv(["mcp-tool-pin", "--", "--risk", "destructive"], "risk")).toBe(false);
  });

  it("still counts flags typed BEFORE the marker", () => {
    const argv = ["tools", "--provider", "zzz", "--", "--risk", "destructive"];
    expect(explicitFlagInArgv(argv, "provider")).toBe(true);
    expect(explicitFlagInArgv(argv, "risk")).toBe(false);
  });

  it("treats only the FIRST marker as the boundary", () => {
    // oclif keeps every later `--` as an ordinary positional, so nothing after the first one is a flag.
    expect(explicitFlagInArgv(["tools", "--", "--", "--provider", "zzz"], "provider")).toBe(false);
  });

  it("does not match a longer flag that merely starts with the name", () => {
    expect(explicitFlagInArgv(["tools", "--providerAccount", "x"], "provider")).toBe(false);
    expect(explicitFlagInArgv(["tools", "--namespaceFilter=x"], "namespace")).toBe(false);
  });
});

describe("hub tools scoped help", () => {
  const detail = () => {
    const entry = commandHelpDetails.tools;
    if (!entry) throw new Error("commandHelpDetails must carry a `tools` entry");
    return entry;
  };

  it("has a scoped help entry at all", () => {
    // Without one, `hub tools --help` falls through to the ~350-flag global dump (see A106).
    expect(detail(), "commandHelpDetails must carry a `tools` entry").toBeDefined();
    expect(detail().synopsis.length).toBeGreaterThan(20);
  });

  it("documents every catalog filter the verb actually applies", () => {
    // These four are exactly what `handleExtensionsCommand`'s `tools` branch reads.
    const rendered = [detail().synopsis, ...(detail().notes ?? []), ...(detail().examples ?? [])].join("\n");
    for (const flag of ["--provider", "--namespace", "--namePrefix", "--nameContains"]) {
      expect(rendered, `hub tools --help must document ${flag}`).toContain(flag);
    }
    for (const flag of ["provider", "namespace", "namePrefix", "nameContains"]) {
      expect(detail().flagNames ?? []).toContain(flag);
    }
  });

  it("warns that the two defaulted filters only apply when typed", () => {
    const rendered = [detail().synopsis, ...(detail().notes ?? [])].join("\n");
    expect(rendered).toMatch(/composio/);
    expect(rendered).toMatch(/agent\.note/);
  });

  it("carries at least one runnable example", () => {
    expect(detail().examples?.length ?? 0).toBeGreaterThan(0);
    for (const example of detail().examples ?? []) expect(example.startsWith("hub tools")).toBe(true);
  });
});

describe("LOCAL_UNSCOPED_COMMANDS", () => {
  it("includes update, whose handler reads only local files", () => {
    // `hub update` reconciles harness files from the repo into the home dir. It never touches the
    // runtime store, a workspace, a project, an actor or a receipt, so requiring scoped
    // authentication only breaks the case it is most needed in: a machine with no durable token
    // whose harness wiring is what needs repairing.
    expect(LOCAL_UNSCOPED_COMMANDS.has("update")).toBe(true);
  });

  it("stays a subset of the repo-unbound exemptions it relies on", async () => {
    const { REPO_UNBOUND_EXEMPT_COMMANDS } = await import("../src/agent-config.js");
    for (const command of LOCAL_UNSCOPED_COMMANDS) {
      expect(REPO_UNBOUND_EXEMPT_COMMANDS.has(command), `${command} must also be repo-unbound exempt`).toBe(true);
    }
  });
});
