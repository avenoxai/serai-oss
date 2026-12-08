import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { publicHubMcpToolNames } from "../src/handlers/skills.js";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const toolDomainsPath = resolve(cliRoot, "../mcp-server/src/tool-domains.ts");

/**
 * The skills-domain tool names declared in `apps/mcp-server/src/tool-domains.ts`.
 *
 * Parsed from SOURCE, the way `scripts/surface-parity-inventory.mjs` parses the same file, so this
 * suite needs no dependency on the MCP package's build or runtime. Bounded to the `skills:` array
 * literal: matching the whole file would fold in every other domain.
 */
function declaredSkillsDomainTools(): string[] {
  const source = readFileSync(toolDomainsPath, "utf8");
  const start = source.indexOf("\n  skills: [");
  expect(start, "could not locate the skills domain array in tool-domains.ts").toBeGreaterThan(-1);
  const end = source.indexOf("\n  ]", start);
  expect(end, "could not locate the end of the skills domain array").toBeGreaterThan(start);
  const block = source.slice(start, end);
  return [...new Set([...block.matchAll(/"(hub_[a-zA-Z0-9_]+)"/g)].map((match) => match[1] as string))];
}

describe("publicHubMcpToolNames ↔ the MCP skills domain", () => {
  const declared = declaredSkillsDomainTools();

  it("parsed a non-trivial skills domain (guard against a broken parse)", () => {
    expect(declared.length).toBeGreaterThan(15);
    // Pin an admin tool the W2 rename left alone: the nine agent-facing names became
    // `hub_skill*` canonicals with one-release aliases that the domain map no longer lists.
    expect(declared).toContain("hub_record_skill_application");
  });

  it("names every registered skills-domain tool", () => {
    // `skill-doctor` flags an active skill that cites a tool this list does not carry, so an
    // omission here is reported to the operator as a STALE SKILL. The list drifted exactly that way
    // before W2: hub_evaluate_skill_forge, hub_plan_skill_sync, and hub_apply_skill_sync were all
    // registered on the MCP side and all missing here.
    const missing = declared.filter((name) => !publicHubMcpToolNames.includes(name));
    expect(missing, `publicHubMcpToolNames is missing ${missing.join(", ")}`).toEqual([]);
  });

  it.each(["hub_evaluate_skill_forge", "hub_plan_skill_sync", "hub_apply_skill_sync"])(
    "carries the previously-dropped %s",
    (name) => {
      expect(publicHubMcpToolNames).toContain(name);
    }
  );

  it.each([
    "hub_skill",
    "hub_skill_get",
    "hub_skill_save",
    "hub_skill_rate",
    "hub_skill_find",
    "hub_skill_sync",
    "hub_skill_forge",
    "hub_skill_list",
    "hub_skill_doctor"
  ])("carries the eight-verb surface name %s", (name) => {
    // Registered on the MCP side by the sibling lane; named here so a doctrine skill that cites the
    // new contract is never reported stale for citing it.
    expect(publicHubMcpToolNames).toContain(name);
  });

  it("stays duplicate free", () => {
    expect(new Set(publicHubMcpToolNames).size).toBe(publicHubMcpToolNames.length);
  });

  it("lists only hub_-prefixed tool names", () => {
    for (const name of publicHubMcpToolNames) expect(name).toMatch(/^hub_[a-z0-9_]+$/);
  });
});
