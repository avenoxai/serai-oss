import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import ArchitecturePage, { metadata } from "../app/(marketing)/architecture/page";
import { ArchitectureExplorer } from "../components/architecture/architecture-explorer";
import { SITE_URL } from "../lib/brand";
import { computeMapStats } from "../lib/architecture/graph";
import { ARCHITECTURE_MAP } from "../lib/architecture/map-data";
import type { ArchitectureMap } from "../lib/architecture/types";
import { UI_STRINGS, formatUi } from "../lib/architecture/ui-strings";
import { L, makeFixtureMap } from "./architecture-fixtures";

// Server render of serai.run/architecture. The page is statically prerendered in English and must
// be readable (and crawlable) before any JavaScript runs, so the HTML itself has to carry every
// piece, every layer and every spine flow. Loops over the live data rather than pinning copy:
// another lane owns the words, this suite owns that they all reach the page.

const appRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

const html = renderToStaticMarkup(createElement(ArchitecturePage));

describe("architecture page server render", () => {
  it.each(ARCHITECTURE_MAP.nodes.map((node) => [node.id, node] as const))("carries node %s's English label and purpose", (_id, node) => {
    expect(html).toContain(escapeHtml(node.label.en));
    expect(html).toContain(escapeHtml(node.purpose.en));
  });

  it("renders every node as exactly one button", () => {
    const buttons = html.match(/<button[^>]*data-node-id="/g) ?? [];
    expect(buttons).toHaveLength(ARCHITECTURE_MAP.nodes.length);
    for (const node of ARCHITECTURE_MAP.nodes) {
      expect(html).toContain(`data-node-id="${escapeHtml(node.id)}"`);
    }
  });

  it("gives every node button an accessible name and description", () => {
    const buttons = html.match(/<button[^>]*data-node-id="[^"]*"[^>]*>/g) ?? [];
    for (const button of buttons) {
      expect(button).toMatch(/aria-labelledby="arch-node-[^"]+-label"/);
      expect(button).toMatch(/aria-describedby="arch-node-[^"]+-purpose"/);
      expect(button).toMatch(/aria-haspopup="dialog"/);
      expect(button).toMatch(/type="button"/);
    }
  });

  it.each(ARCHITECTURE_MAP.layers.map((layer) => [layer.id, layer] as const))("labels the %s column", (_id, layer) => {
    expect(html).toContain(`id="layer-${layer.id}"`);
    expect(html).toContain(escapeHtml(layer.name.en));
  });

  it("orders the five columns agents → surfaces → core → data → external", () => {
    const positions = ["agents", "surfaces", "core", "data", "external"].map((id) => html.indexOf(`id="layer-${id}"`));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it.each(ARCHITECTURE_MAP.clusters.map((cluster) => [cluster.id, cluster] as const))(
    "heads core cluster %s when it has members",
    (id, cluster) => {
      const populated = ARCHITECTURE_MAP.nodes.some((node) => node.layer === "core" && node.cluster === id);
      expect(html.includes(`id="arch-cluster-${id}"`)).toBe(populated);
      if (populated) expect(html).toContain(escapeHtml(cluster.name.en));
    }
  );

  it.each(ARCHITECTURE_MAP.flows.map((flow) => [flow.id, flow] as const))("lists flow %s with its name, summary and step notes", (_id, flow) => {
    expect(html).toContain(escapeHtml(flow.name.en));
    expect(html).toContain(escapeHtml(flow.summary.en));
    for (const step of flow.steps) expect(html).toContain(escapeHtml(step.note.en));
  });

  it("shows live counts computed from the data", () => {
    const stats = computeMapStats(ARCHITECTURE_MAP);
    for (const [value, label] of [
      [stats.layers, UI_STRINGS.en.statLayers],
      [stats.coreSubsystems, UI_STRINGS.en.statCore],
      [stats.connections, UI_STRINGS.en.statConnections],
      [stats.flows, UI_STRINGS.en.statFlows]
    ] as const) {
      expect(html).toMatch(new RegExp(`<dt[^>]*>${label}</dt><dd[^>]*>${value}</dd>`));
    }
  });

  it("server-renders the English chrome", () => {
    for (const text of [UI_STRINGS.en.heroTitle, UI_STRINGS.en.mapTitle, UI_STRINGS.en.flowsTitle, UI_STRINGS.en.searchLabel]) {
      expect(html).toContain(escapeHtml(text));
    }
    expect(html).not.toContain(escapeHtml(UI_STRINGS.tr.heroTitle));
  });

  it("renders the language switch with English pressed", () => {
    expect(html).toMatch(/<button[^>]*aria-pressed="true"[^>]*>en<span class="sr-only">, English<\/span><\/button>/);
    expect(html).toMatch(/<button[^>]*aria-pressed="false"[^>]*>tr<span class="sr-only">, Turkish<\/span><\/button>/);
  });

  it("renders the kind legend as pressed toggle buttons", () => {
    const toggles = html.match(/<button[^>]*aria-pressed="true"[^>]*title="[^"]*"[^>]*>/g) ?? [];
    expect(toggles.length).toBeGreaterThanOrEqual(4);
  });

  it("has one h1 and keeps the skip link first", () => {
    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(html.indexOf('href="#main-content"')).toBeLessThan(html.indexOf("<header"));
    expect(html).toContain('id="main-content"');
  });

  it("mounts the flow narration live region before any flow plays, so step 1 is announced", () => {
    expect(html).toMatch(/<p class="sr-only" aria-live="polite" aria-atomic="true"><\/p>/);
  });

  it.each(ARCHITECTURE_MAP.flows.map((flow) => [flow.id, flow] as const))("offers flow %s as a picker chip in the dock", (id, flow) => {
    expect(html).toContain(`aria-label="${escapeHtml(formatUi(UI_STRINGS.en.flowChipAria, { id, name: flow.name.en }))}"`);
  });

  it("renders no detail dialog until a piece is chosen", () => {
    expect(html).not.toContain('role="dialog"');
  });

  it("never links into the gated hub", () => {
    // Links only: the content itself may name hosts, which is the content lane's call.
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1]);
    expect(hrefs.length).toBeGreaterThan(0);
    for (const href of hrefs) expect(href).toMatch(/^(#|\/$)/);
    expect(html).not.toContain("Enter the Hub");
  });
});

describe("architecture explorer with edge-case content", () => {
  function render(map: ArchitectureMap) {
    return renderToStaticMarkup(createElement(ArchitectureExplorer, { map }));
  }

  it("renders a map with empty bullets, orphan clusters, dangling edges and unknown flow steps", () => {
    const output = render(makeFixtureMap());
    expect(output).toContain("Loose part");
    expect(output).toContain("Stray part");
    expect(output).toContain(UI_STRINGS.en.clusterOther);
    // The empty cluster gets no heading.
    expect(output).not.toContain("Empty cluster");
  });

  it("renders very long labels and purposes without dropping them", () => {
    const map = makeFixtureMap();
    const long = "Extraordinarily-long-unbroken-identifier-".repeat(8);
    map.nodes[0] = { ...map.nodes[0]!, label: L(long), purpose: L(`${long} purpose`) };
    const output = render(map);
    expect(output).toContain(long);
    expect(output).toContain(`${long} purpose`);
  });

  it("renders a map without flows and hides the flow surfaces", () => {
    const map = { ...makeFixtureMap(), flows: [] };
    const output = render(map);
    expect(output).not.toContain('id="flows"');
    expect(output).not.toContain(UI_STRINGS.en.heroPlay);
  });

  it("renders an entirely empty map without throwing", () => {
    expect(() => render({ layers: [], clusters: [], nodes: [], edges: [], flows: [] })).not.toThrow();
  });
});

describe("architecture page metadata", () => {
  it("titles and describes the page", () => {
    expect(metadata.title).toMatch(/architecture/i);
    expect(typeof metadata.description).toBe("string");
    expect(String(metadata.description).length).toBeGreaterThan(40);
  });

  it("is canonical at serai.run/architecture", () => {
    expect(metadata.alternates?.canonical).toBe(`${SITE_URL}/architecture`);
    expect(String(metadata.alternates?.canonical)).toBe("https://serai.run/architecture");
  });

  it("reuses the landing OG image with the same canonical URL", () => {
    const og = metadata.openGraph as { url?: string; images?: Array<{ url: string }> };
    expect(og.url).toBe(`${SITE_URL}/architecture`);
    expect(og.images?.map((image) => image.url)).toEqual(["/landing/og.jpg"]);
    expect(readdirSync(join(appRoot, "public", "landing"))).toContain("og.jpg");
    expect((metadata.twitter as { images?: string[] }).images).toEqual(["/landing/og.jpg"]);
  });
});

describe("architecture page stays statically prerendered", () => {
  const page = readFileSync(join(appRoot, "app", "(marketing)", "architecture", "page.tsx"), "utf8");
  const componentDir = join(appRoot, "components", "architecture");
  const components = readdirSync(componentDir)
    .filter((file) => /\.tsx?$/.test(file))
    .map((file) => ({ file, source: readFileSync(join(componentDir, file), "utf8") }));

  it("opts into no dynamic rendering or ISR window", () => {
    expect(page).not.toContain("force-dynamic");
    expect(page).not.toMatch(/export const (revalidate|dynamic)/);
    expect(page).not.toMatch(/from "next\/headers"/);
  });

  it("scans the explorer components", () => {
    expect(components.length).toBeGreaterThan(5);
  });

  it.each(components)("$file reads no request-time search params (would bail out of static)", ({ source }) => {
    expect(source).not.toMatch(/useSearchParams|next\/navigation|next\/headers/);
  });

  it("never disables the flow player's step buttons (a disabled focused button drops focus to <body>)", () => {
    const dock = components.find(({ file }) => file === "flow-dock.tsx");
    expect(dock?.source).toMatch(/aria-disabled=\{first\}/);
    expect(dock?.source).toMatch(/aria-disabled=\{last\}/);
    expect(dock?.source).not.toMatch(/\sdisabled=\{/);
  });

  it.each(components)("$file does not pull framer-motion into the route", ({ source }) => {
    expect(source).not.toMatch(/from ["']framer-motion["']/);
  });
});
