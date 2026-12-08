import { describe, expect, it } from "vitest";
import { ARCHITECTURE_MAP } from "../lib/architecture/map-data";
import { foldForSearch, matchNodes, nodeSearchText, searchNodes, searchTokens } from "../lib/architecture/search";
import type { ArchNode } from "../lib/architecture/types";
import { L, makeFixtureMap } from "./architecture-fixtures";

describe("foldForSearch", () => {
  it.each([
    ["İzin", "tr", "izin"],
    ["İzin", "en", "izin"],
    ["IZIN", "tr", "izin"],
    ["IZIN", "en", "izin"],
    ["ızın", "tr", "izin"],
    ["Işık", "tr", "isik"],
    ["ŞEMA", "tr", "sema"],
    ["Güvenli Çağrı", "tr", "guvenli cagri"],
    ["Öğe", "en", "oge"],
    ["Café  Crème", "en", "cafe creme"],
    ["  spaced\tout\n", "en", "spaced out"]
  ] as const)("folds %j (%s) to %j", (input, locale, expected) => {
    expect(foldForSearch(input, locale)).toBe(expected);
  });

  it("maps the Turkish dotted and dotless i onto the same key in both locales", () => {
    for (const locale of ["en", "tr"] as const) {
      const keys = new Set(["İ", "i", "I", "ı"].map((letter) => foldForSearch(letter, locale)));
      expect(keys, locale).toEqual(new Set(["i"]));
    }
  });
});

describe("searchTokens", () => {
  it("splits a folded query on whitespace", () => {
    expect(searchTokens("  Tool   ROUTER ", "en")).toEqual(["tool", "router"]);
  });

  it.each(["", "   ", "\n\t"])("is empty for the blank query %j", (query) => {
    expect(searchTokens(query, "en")).toEqual([]);
  });
});

describe("nodeSearchText", () => {
  it("joins label, purpose and every does bullet in the requested locale", () => {
    const policy = makeFixtureMap().nodes.find((node) => node.id === "policy") as ArchNode;
    const tr = nodeSearchText(policy, "tr");
    expect(tr).toContain("İzin ve onaylar");
    expect(tr).toContain("İzin verir");
    expect(tr).toContain("Bir insana sorar");
    expect(tr).not.toContain("Asks a human");
  });

  it("falls back to English for a blank translation", () => {
    const node: ArchNode = { id: "x", layer: "core", label: { en: "Only English", tr: "  " }, purpose: L("p"), does: [] };
    expect(nodeSearchText(node, "tr")).toContain("Only English");
  });
});

describe("matchNodes", () => {
  const nodes = makeFixtureMap().nodes;

  it("returns null for a blank query so nothing dims", () => {
    expect(matchNodes(nodes, "", "en")).toBeNull();
    expect(matchNodes(nodes, "   ", "tr")).toBeNull();
  });

  it("matches label text case-insensitively", () => {
    expect(matchNodes(nodes, "TOOL router", "en")).toEqual(new Set(["router"]));
  });

  it("matches purpose text", () => {
    expect(matchNodes(nodes, "append-only", "en")).toEqual(new Set(["ledger"]));
  });

  it("matches a does bullet", () => {
    expect(matchNodes(nodes, "checks rules", "en")).toEqual(new Set(["policy"]));
  });

  it("requires every token to match (AND, not OR)", () => {
    expect(matchNodes(nodes, "router vault", "en")).toEqual(new Set());
  });

  it.each(["izin", "IZIN", "İZİN", "ızın"])("finds the Turkish node for %j in the Turkish locale", (query) => {
    expect(matchNodes(nodes, query, "tr")).toEqual(new Set(["policy"]));
  });

  it("searches both languages whatever the active one is", () => {
    expect(matchNodes(nodes, "kodlama", "tr")).toEqual(new Set(["agent"]));
    expect(matchNodes(nodes, "kodlama", "en")).toEqual(new Set(["agent"]));
    expect(matchNodes(nodes, "coding agent", "tr")).toEqual(new Set(["agent"]));
  });

  it("does not mix tokens across languages", () => {
    // "kodlama" is only in Turkish and "agent" only in English: no single language has both.
    expect(matchNodes(nodes, "kodlama agent", "en")).toEqual(new Set());
  });

  it("returns an empty set (not null) when a real query finds nothing", () => {
    expect(matchNodes(nodes, "zzzz-no-such-thing", "en")).toEqual(new Set());
  });

  it("finds every live node by its own English label", () => {
    for (const node of ARCHITECTURE_MAP.nodes) {
      expect(matchNodes(ARCHITECTURE_MAP.nodes, node.label.en, "en")?.has(node.id), node.id).toBe(true);
    }
  });
});

describe("searchNodes", () => {
  const map = makeFixtureMap();
  const nodes = map.nodes;

  it("returns null for a blank query", () => {
    expect(searchNodes(nodes, "  ", "en")).toBeNull();
  });

  it("ranks active-language matches before other-language-only matches", () => {
    const local: ArchNode[] = [
      { id: "tr-only", layer: "core", label: { en: "Ledger", tr: "Makbuz defteri" }, purpose: L("x"), does: [] },
      { id: "en-hit", layer: "core", label: { en: "Makbuz mirror", tr: "Ayna" }, purpose: L("y"), does: [] }
    ];
    // On the English page "makbuz" hits en-hit in English and tr-only only in Turkish.
    expect(searchNodes(local, "makbuz", "en")?.ranked).toEqual(["en-hit", "tr-only"]);
    // On the Turkish page the order flips.
    expect(searchNodes(local, "makbuz", "tr")?.ranked).toEqual(["tr-only", "en-hit"]);
  });

  it("orders each tier by the page's visual order, not content order", () => {
    const result = searchNodes(nodes, "cluster", "en", ["stray", "loner"]);
    expect(result?.ranked).toEqual(["stray", "loner"]);
    expect(result?.matches).toEqual(new Set(["loner", "stray"]));
  });

  it("falls back to content order for ids missing from the visual order", () => {
    expect(searchNodes(nodes, "cluster", "en", [])?.ranked).toEqual(["loner", "stray"]);
  });

  it.each([
    ["receipt", "tr"],
    ["makbuz", "en"]
  ] as const)("finds the live receipts piece for %j on the %s page", (query, locale) => {
    const hits = searchNodes(ARCHITECTURE_MAP.nodes, query, locale);
    expect(hits?.ranked.length ?? 0).toBeGreaterThan(0);
    for (const id of hits?.ranked ?? []) {
      const node = ARCHITECTURE_MAP.nodes.find((candidate) => candidate.id === id)!;
      const text = foldForSearch(`${nodeSearchText(node, "en")} ${nodeSearchText(node, "tr")}`, locale);
      expect(text, id).toContain(foldForSearch(query, locale));
    }
  });
});
