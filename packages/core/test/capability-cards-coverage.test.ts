import { existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CAPABILITY_MOMENT_ROWS } from "../src/capability-cards/moments.js";
import { CAPABILITY_CARD_EXCLUDED_DOMAINS, CAPABILITY_CARDS, capabilityCardBySlug } from "../src/capability-cards/registry.js";
import { HUB_TOOL_DOMAINS, HUB_TOOL_DOMAIN_MAP } from "../src/registry/control-verbs.js";
import { requireExportedPath } from "./helpers/public-export-absent.js";

const skillsRootUrl = new URL("../../../.agents/skills/", import.meta.url);
const webAppRootUrl = new URL("../../../apps/web/app/", import.meta.url);

function webRouteExists(webPath: string): boolean {
  const normalizedPath = webPath.replace(/^\/+/, "").replace(/\/+$/, "");
  const routeUrl = new URL(`${normalizedPath}/page.tsx`, webAppRootUrl);

  return existsSync(fileURLToPath(routeUrl));
}

describe("capability card domain coverage", () => {
  it("covers every hub tool domain with a card or a rationaled exclusion", () => {
    const cardDomains = new Set(CAPABILITY_CARDS.flatMap((card) => card.domains));
    const exclusions = new Map(CAPABILITY_CARD_EXCLUDED_DOMAINS.map((entry) => [entry.domain, entry.rationale] as const));

    for (const domain of HUB_TOOL_DOMAINS) {
      const rationale = exclusions.get(domain);
      expect(
        cardDomains.has(domain) || Boolean(rationale?.trim()),
        `${domain} needs a card or a written exclusion rationale`
      ).toBe(true);
    }
  });

  it("keeps the exclusion ledger valid and non-overlapping", () => {
    const canonicalDomains = new Set<string>(HUB_TOOL_DOMAINS);
    const cardDomains = new Set(CAPABILITY_CARDS.flatMap((card) => card.domains));
    const excludedDomains = CAPABILITY_CARD_EXCLUDED_DOMAINS.map((entry) => entry.domain);

    expect(new Set(excludedDomains).size).toBe(excludedDomains.length);

    for (const entry of CAPABILITY_CARD_EXCLUDED_DOMAINS) {
      expect(canonicalDomains.has(entry.domain), `${entry.domain} is not a canonical hub tool domain`).toBe(true);
      expect(entry.rationale.trim().length, `${entry.domain} exclusion needs a rationale`).toBeGreaterThan(0);
      expect(cardDomains.has(entry.domain), `${entry.domain} is both card-covered and excluded`).toBe(false);
    }
  });
});

describe("capability moment card routing", () => {
  it("maps every moment kind to a registered capability card", () => {
    for (const row of CAPABILITY_MOMENT_ROWS) {
      expect(
        capabilityCardBySlug(row.cardSlug),
        `moment ${row.momentKind} points to missing card ${row.cardSlug}`
      ).toBeDefined();
    }
  });

  it("routes the direct-bypass-observed rollup at governed-routing as its own kind", () => {
    // Forces the explicit design choice: a NEW rollup kind on the existing governed-routing card,
    // not a reuse of the per-call direct-connector-ask kind (whose suppression key it would collide).
    expect(CAPABILITY_MOMENT_ROWS.filter((row) => row.momentKind === "direct-bypass-observed")).toEqual([
      { momentKind: "direct-bypass-observed", cardSlug: "governed-routing" }
    ]);
    expect(
      CAPABILITY_MOMENT_ROWS.some((row) => row.momentKind === "direct-connector-ask" && row.cardSlug === "governed-routing")
    ).toBe(true);
  });
});

describe("capability card registry", () => {
  it("keeps card slugs unique and slug-sorted", () => {
    const slugs = CAPABILITY_CARDS.map((card) => card.slug);

    expect(new Set(slugs).size).toBe(slugs.length);
    expect(slugs).toEqual([...slugs].sort((left, right) => left.localeCompare(right)));
  });

  it("uses only canonical hub tool domains in cards", () => {
    const canonicalDomains = new Set<string>(HUB_TOOL_DOMAINS);

    for (const card of CAPABILITY_CARDS) {
      expect(card.domains.length, `${card.slug} must teach at least one domain`).toBeGreaterThan(0);
      for (const domain of card.domains) {
        expect(canonicalDomains.has(domain), `${card.slug} references unknown domain ${domain}`).toBe(true);
      }
    }
  });

  it("points depth skill slugs at real installed skill directories", (context) => {
    requireExportedPath(context, ".agents/skills");
    for (const card of CAPABILITY_CARDS) {
      const skillSlug = card.depth?.skillSlug;
      if (!skillSlug) continue;
      const skillPath = fileURLToPath(new URL(`${skillSlug}/`, skillsRootUrl));
      expect(existsSync(skillPath), `${card.slug} depth skill ${skillSlug} is missing`).toBe(true);
      expect(statSync(skillPath).isDirectory(), `${card.slug} depth skill ${skillSlug} is not a directory`).toBe(true);
    }
  });

  it("points depth web paths at real app routes", () => {
    for (const card of CAPABILITY_CARDS) {
      const webPath = card.depth?.webPath;
      if (!webPath) continue;
      expect(webRouteExists(webPath), `${card.slug} depth web path ${webPath} is missing`).toBe(true);
    }
  });

  it("passes copy and action budget lint", () => {
    for (const card of CAPABILITY_CARDS) {
      expect(card.oneLiner.length, `${card.slug} oneLiner exceeds the 140 character budget`).toBeLessThanOrEqual(140);
      expect(card.whenRelevant.tokens.length, `${card.slug} needs at least five relevance tokens`).toBeGreaterThanOrEqual(5);
      expect(card.agentDo.durablePath.trim().length, `${card.slug} agentDo durablePath must be non-empty`).toBeGreaterThan(0);
    }
  });

  it("teaches real hub tool names", () => {
    for (const card of CAPABILITY_CARDS) {
      expect(HUB_TOOL_DOMAIN_MAP[card.agentDo.tool], `${card.slug} agentDo.tool ${card.agentDo.tool} is not a known hub tool`).toBeTypeOf("string");

      for (const tool of card.tools ?? []) {
        expect(HUB_TOOL_DOMAIN_MAP[tool], `${card.slug} tools[] entry ${tool} is not a known hub tool`).toBeTypeOf("string");
      }
    }
  });

  it("provides a CLI action alongside every MCP capability path", () => {
    for (const card of CAPABILITY_CARDS) {
      expect(card.agentDo.cli, card.slug).toMatch(/^hub [a-z]/);
      expect(card.agentDo.durablePath, card.slug).toContain("hub_");
    }
    expect(capabilityCardBySlug("worklog")?.agentDo.cli).toMatch(/^hub log /);
  });
});
