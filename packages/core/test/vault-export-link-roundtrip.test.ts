import { describe, expect, it } from "vitest";

import { splitObsidianFrontmatter } from "../src/frontmatter.js";
import { wikilinksToOkfLinks } from "../src/okf.js";
import { buildObsidianLinkIndex, parseObsidianLinks, resolveObsidianLink } from "../src/obsidian-links.js";
import { planVaultExport, renderVaultExportDocument, type VaultExportDocument } from "../src/vault-export.js";

const paths = [
  "notes/100%20ready.md",
  "notes/Plan (final).md",
  "notes/C# guide.md",
  "研究/İstanbul 🧭 (v2) 100%20.md"
];

function documents(targetPath: string): VaultExportDocument[] {
  return [
    { documentId: "source", path: "daily/source.md", title: "Source", content: "Before 🧭\nSee [[target#Part #2|Target]].\nAfter İstanbul\n" },
    { documentId: "target", path: targetPath, title: "target", content: "# Part #2\n" }
  ];
}

describe("OKF exported Markdown link roundtrips", () => {
  it.each(paths)("preserves a converted wikilink's destination and anchor for %s", (targetPath) => {
    const docs = documents(targetPath);
    const index = buildObsidianLinkIndex(docs);
    const source = docs[0]!;
    const original = parseObsidianLinks(source.content)[0]!;
    expect(resolveObsidianLink(index, source.path, original)).toMatchObject({ status: "resolved", documentId: "target" });

    const rendered = renderVaultExportDocument(source, { profile: "okf", linkIndex: index });
    const body = splitObsidianFrontmatter(rendered).body;
    const links = parseObsidianLinks(body);
    expect(links).toHaveLength(1);
    expect(resolveObsidianLink(index, source.path, links[0]!)).toMatchObject({
      status: "resolved", documentId: "target", path: targetPath, anchor: "Part #2", anchorKind: "heading"
    });
    expect(body).toMatch(/^Before 🧭\nSee \[Target\]/);
    expect(body).toMatch(/\.\nAfter İstanbul\n$/);
  });

  it.each(paths)("preserves an index entry's destination for %s", (targetPath) => {
    const target = documents(targetPath)[1]!;
    const plan = planVaultExport({ profile: "okf", documents: [target] });
    const body = splitObsidianFrontmatter(plan.writes.find((write) => write.artifactKind === "index")!.content).body;
    const links = parseObsidianLinks(body);
    expect(links).toHaveLength(1);
    expect(resolveObsidianLink(buildObsidianLinkIndex([target]), "index.md", links[0]!)).toMatchObject({
      status: "resolved", documentId: "target", path: targetPath
    });
  });

  it.each(paths)("preserves a standalone OKF conversion's destination for %s", (targetPath) => {
    const target = documents(targetPath)[1]!;
    const { body } = wikilinksToOkfLinks("See [[target#Part #2|Target]].", () => targetPath);
    const links = parseObsidianLinks(body);
    expect(links).toHaveLength(1);
    expect(resolveObsidianLink(buildObsidianLinkIndex([target]), "source.md", links[0]!)).toMatchObject({
      status: "resolved", documentId: "target", path: targetPath, anchor: "Part #2", anchorKind: "heading"
    });
  });

  it("keeps parentheses in a heading link-safe in both export paths", () => {
    const docs = documents("notes/target.md");
    docs[0]!.content = "See [[target#Plan (final)|Target]].";
    const index = buildObsidianLinkIndex(docs);
    const exported = splitObsidianFrontmatter(renderVaultExportDocument(docs[0]!, { profile: "okf", linkIndex: index })).body;
    const converted = wikilinksToOkfLinks(docs[0]!.content, () => docs[1]!.path).body;
    for (const body of [exported, converted]) {
      const links = parseObsidianLinks(body);
      expect(links).toHaveLength(1);
      expect(links[0]).toMatchObject({ anchor: "Plan (final)", anchorKind: "heading" });
    }
  });

  it("decodes the path and heading separately after locating the real fragment separator", () => {
    const [link] = parseObsidianLinks("[Guide](C%23%20guide.md#Part%20%232)");
    expect(link).toMatchObject({ documentTarget: "C# guide.md", anchor: "Part #2", anchorKind: "heading" });
  });

  it("keeps literal wiki paths, encoded block anchors, and malformed URI escapes compatible", () => {
    const links = parseObsidianLinks("[[100%20ready]] [block](note.md#%5Eblock-1) [literal](100%ready.md)");
    expect(links[0]).toMatchObject({ documentTarget: "100%20ready" });
    expect(links[1]).toMatchObject({ documentTarget: "note.md", anchor: "block-1", anchorKind: "block" });
    expect(links[2]).toMatchObject({ documentTarget: "100%ready.md" });
  });

  it("keeps decodable portions of links that also contain malformed URI escapes", () => {
    expect(parseObsidianLinks("[one](note%ZZ.md#h%20one) [two](a%20b.md#bad%ZZ)")).toMatchObject([
      { documentTarget: "note%ZZ.md", anchor: "h one" },
      { documentTarget: "a b.md", anchor: "bad%ZZ" }
    ]);
  });

  it("skips a lone-surrogate document path without aborting the remaining OKF export", () => {
    const plan = planVaultExport({
      profile: "okf",
      documents: [
        { documentId: "ok", path: "ok.md", title: "OK", content: "# OK\n" },
        { documentId: "bad", path: "bad\uD800.md", title: "Bad", content: "# Bad\n" }
      ]
    });
    expect(plan.aborted).toBe(false);
    expect(plan.skips).toContainEqual(expect.objectContaining({ documentId: "bad", reason: "unsafe-path" }));
    expect(plan.writes.map((write) => write.path)).toContain("serai/ok.md");
    expect(plan.writes.find((write) => write.path === "serai/index.md")?.content).toContain("(ok.md)");
  });
});
