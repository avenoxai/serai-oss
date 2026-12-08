import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { localCliCommandSpecs } from "../src/cli-required-flags.js";

/**
 * Onboarding commands must satisfy the CLI's own required-flag contract.
 *
 * `cli-reference-ratchet.test.ts` proves every verb an onboarding document names exists, but not
 * that the documented invocation is accepted. 7ae93180e made `memory record` require
 * `--idempotencyKey` and `--sourceReceipt`; QUICKSTART step 6 kept the old form, so a newcomer's
 * first governed write failed with `invalid_arguments` while `first-run-clean-home.test.ts`
 * (which passes both flags) stayed green.
 *
 * Nothing here is a literal: the rules come from `localCliCommandSpecs`. Only unconditional rules
 * (no `when`) are enforced, because a conditional rule depends on values a document may elide.
 */

const workspaceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const SKILLS_DIR = ".agents/skills";
/** Every skill document shipped in the repository: agents copy their commands as readily as a newcomer copies the quickstart's. */
const SHIPPED_SKILL_DOCS = readdirSync(resolve(workspaceRoot, SKILLS_DIR))
  .sort()
  .map((name) => `${SKILLS_DIR}/${name}/SKILL.md`)
  .filter((doc) => existsSync(resolve(workspaceRoot, doc)));
const ONBOARDING_DOCS = ["README.md", "docs/QUICKSTART.md", "docs/ONBOARDING.md", ...SHIPPED_SKILL_DOCS];

interface DocumentedInvocation {
  doc: string;
  line: number;
  spec: string;
  text: string;
}

/** `hub <verb> [<sub>] ...` lines inside fenced code blocks, resolved to a spec key when one exists. */
export function documentedInvocations(doc: string, text: string): DocumentedInvocation[] {
  const found: DocumentedInvocation[] = [];
  let fence: { marker: string; length: number } | undefined;
  let continued: { line: number; text: string } | undefined;
  text.split("\n").forEach((raw, index) => {
    const delimiter = raw.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (delimiter) {
      // A continuation never crosses a fence: a dangling backslash ends with its block.
      continued = undefined;
      if (!fence) fence = { marker: delimiter[0]!, length: delimiter.length };
      else if (delimiter[0] === fence.marker && delimiter.length >= fence.length) fence = undefined;
      return;
    }
    if (!fence) return;
    const logical = continued ? `${continued.text} ${raw.trimStart()}` : raw;
    const line = continued?.line ?? index + 1;
    if (logical.trimEnd().endsWith("\\")) {
      continued = { line, text: logical.trimEnd().slice(0, -1) };
      return;
    }
    continued = undefined;
    const match = logical.match(/(?:^|[\s(;&|])hub[ \t]+([a-z][a-z0-9-]*)(?:[ \t]+([a-z][a-z0-9-]*))?/);
    if (!match?.[1]) return;
    const pair = match[2] ? `${match[1]}:${match[2]}` : undefined;
    const spec = pair && pair in localCliCommandSpecs ? pair : match[1] in localCliCommandSpecs ? match[1] : undefined;
    if (spec) found.push({ doc, line, spec, text: logical });
  });
  return found;
}

/** Unconditional required-flag rules the invocation text does not satisfy. */
export function unmetRules(invocation: DocumentedInvocation): string[] {
  const rules = localCliCommandSpecs[invocation.spec]?.required ?? [];
  const has = (name: string): boolean => new RegExp(`(?:^|\\s)--${name}(?:[=\\s]|$)`).test(invocation.text);
  return rules
    .filter((rule) => !rule.when)
    .filter((rule) => (rule.mode === "all" ? !rule.flags.every((flag) => has(flag.name)) : !rule.flags.some((flag) => has(flag.name))))
    .map((rule) => rule.message);
}

describe("onboarding documents satisfy the CLI required-flag contract", () => {
  const invocations = ONBOARDING_DOCS.flatMap((doc) => documentedInvocations(doc, readFileSync(resolve(workspaceRoot, doc), "utf8")));

  it("finds the governed memory write the quickstart walks a newcomer through", () => {
    expect(invocations.some((invocation) => invocation.doc === "docs/QUICKSTART.md" && invocation.spec === "memory:record")).toBe(true);
  });

  it("scans the shipped skill documents, including a command continued over several lines", () => {
    expect(SHIPPED_SKILL_DOCS.length).toBeGreaterThan(0);
    const scannedSkills = new Set(invocations.filter((invocation) => invocation.doc.startsWith(SKILLS_DIR)).map((invocation) => invocation.doc));
    expect(scannedSkills.size).toBeGreaterThan(1);
    expect(invocations).toContainEqual(expect.objectContaining({
      doc: `${SKILLS_DIR}/serai-skill-forge/SKILL.md`,
      spec: "add-skill"
    }));
  });

  it("documents every unconditional required flag on each invocation", () => {
    const violations = invocations
      .map((invocation) => ({ at: `${invocation.doc}:${invocation.line}`, spec: invocation.spec, unmet: unmetRules(invocation) }))
      .filter((entry) => entry.unmet.length > 0);
    expect(violations).toEqual([]);
  });

  it("reads a backslash-continued command as one invocation at its first line", () => {
    const found = documentedInvocations("fixture.md", [
      "```bash",
      "hub memory record --namespace n \\",
      "  --subject s --content c \\  ",
      "  --idempotencyKey k --sourceReceipt r",
      "hub memory record --namespace later",
      "```"
    ].join("\n"));
    expect(found.map(({ line, spec }) => ({ line, spec }))).toEqual([
      { line: 2, spec: "memory:record" },
      { line: 5, spec: "memory:record" }
    ]);
    expect(found[0] && unmetRules(found[0])).toEqual([]);
    expect(found[1] && unmetRules(found[1])).toEqual([
      "memory mutation requires --idempotencyKey.",
      "memory mutation requires --sourceReceipt evidence."
    ]);
  });

  it("does not carry a dangling continuation out of its fence", () => {
    const found = documentedInvocations("fixture.md", [
      "```bash",
      "echo unfinished \\",
      "```",
      "prose --idempotencyKey k --sourceReceipt r",
      "```bash",
      "hub memory record --namespace n",
      "```"
    ].join("\n"));
    expect(found.map(({ line, text }) => ({ line, text }))).toEqual([{ line: 6, text: "hub memory record --namespace n" }]);
  });

  it("flags a memory write that omits the required evidence and idempotency key", () => {
    const [stale] = documentedInvocations("fixture.md", [
      "```bash",
      'hub memory record --surface codex --namespace quickstart --subject "s" --content "c" --json',
      "```"
    ].join("\n"));
    expect(stale && unmetRules(stale)).toEqual([
      "memory mutation requires --idempotencyKey.",
      "memory mutation requires --sourceReceipt evidence."
    ]);
  });
});
