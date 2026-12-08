import { describe, expect, it } from "vitest";

import { sha256 } from "../src/receipt.js";
import { buildObsidianLinkIndex } from "../src/obsidian-links.js";
import { splitObsidianFrontmatter } from "../src/frontmatter.js";
import {
  assertSafeExportNamespace,
  DEFAULT_VAULT_EXPORT_NAMESPACE,
  planVaultExport,
  renderVaultExportDocument,
  VAULT_EXPORT_FRONTMATTER_KEY,
  type VaultExportDocument,
  type VaultExportManifest
} from "../src/vault-export.js";

function doc(id: string, path: string, content: string): VaultExportDocument {
  return { documentId: id, path, title: path, content };
}

describe("assertSafeExportNamespace", () => {
  it("accepts a plain folder name and trims it", () => {
    expect(assertSafeExportNamespace("serai")).toBe("serai");
    expect(assertSafeExportNamespace(" hub-notes ")).toBe("hub-notes");
  });

  it.each([["nested/folder"], ["."], [".."], [".hidden"], [""], ["   "]])(
    "rejects %j",
    (bad) => {
      expect(() => assertSafeExportNamespace(bad)).toThrow(/Unsafe vault export namespace/);
    }
  );
});

describe("renderVaultExportDocument", () => {
  it("injects the hub identity key while preserving existing frontmatter and body", () => {
    const rendered = renderVaultExportDocument(doc("doc_1", "a.md", "---\ntags: [x]\n---\n# Title\n\nBody."));
    const parsed = splitObsidianFrontmatter(rendered);
    expect(parsed.data?.[VAULT_EXPORT_FRONTMATTER_KEY]).toBe("doc_1");
    expect(parsed.data?.tags).toEqual(["x"]);
    expect(parsed.body).toBe("# Title\n\nBody.");
  });

  it("creates frontmatter when the note has none, deterministically", () => {
    const first = renderVaultExportDocument(doc("doc_2", "b.md", "Plain body."));
    const second = renderVaultExportDocument(doc("doc_2", "b.md", "Plain body."));
    expect(first).toBe(second);
    expect(splitObsidianFrontmatter(first).data?.[VAULT_EXPORT_FRONTMATTER_KEY]).toBe("doc_2");
  });

  it("renders OKF frontmatter and converts resolved wikilinks to Markdown links", () => {
    const documents = [
      doc("doc_a", "notes/alpha.md", "See [[beta|Beta note]] and [[ghost]]."),
      doc("doc_b", "notes/beta.md", "# Beta")
    ];
    const linkIndex = buildObsidianLinkIndex(documents.map((item) => ({ documentId: item.documentId, path: item.path, title: item.title })));
    const rendered = renderVaultExportDocument({ ...documents[0]!, title: "Alpha", type: "Decision" }, { profile: "okf", linkIndex });
    const parsed = splitObsidianFrontmatter(rendered);
    expect(parsed.data?.type).toBe("Decision");
    expect(parsed.data?.title).toBe("Alpha");
    expect(parsed.body).toContain("[Beta note](beta.md)");
    expect(parsed.body).toContain("[[ghost]]");
  });
});

describe("planVaultExport", () => {
  it("plans namespaced creates for new documents (nested paths preserved)", () => {
    const plan = planVaultExport({
      documents: [doc("d1", "notes/alpha.md", "# Alpha"), doc("d2", "beta.md", "# Beta")]
    });
    expect(plan.namespace).toBe(DEFAULT_VAULT_EXPORT_NAMESPACE);
    expect(plan.aborted).toBe(false);
    expect(plan.writes.map((write) => write.path).sort()).toEqual(["serai/beta.md", "serai/notes/alpha.md"]);
    expect(plan.writes.every((write) => write.reason === "create")).toBe(true);
    expect(Object.keys(plan.nextManifest).sort()).toEqual(["serai/beta.md", "serai/notes/alpha.md"]);
  });

  it("emits OKF reserved index/log files and document type frontmatter when requested", () => {
    const plan = planVaultExport({
      profile: "okf",
      documents: [doc("d1", "notes/alpha.md", "# Alpha")]
    });
    expect(plan.writes.map((write) => write.path).sort()).toEqual(["serai/index.md", "serai/log.md", "serai/notes/alpha.md"]);
    expect(plan.nextManifest["serai/index.md"]?.artifactKind).toBe("index");
    expect(plan.nextManifest["serai/log.md"]?.artifactKind).toBe("log");
    expect(plan.nextManifest["serai/notes/alpha.md"]?.artifactKind).toBe("document");
    const exported = plan.writes.find((write) => write.path === "serai/notes/alpha.md")!;
    expect(splitObsidianFrontmatter(exported.content).data?.type).toBe("Document");
  });

  it("is idempotent: a converged manifest + matching on-disk files plan zero work", () => {
    const documents = [doc("d1", "alpha.md", "# Alpha")];
    const first = planVaultExport({ documents });
    const currentFiles = Object.fromEntries(first.writes.map((write) => [write.path, { contentHash: write.contentHash }]));
    const second = planVaultExport({ documents, storedManifest: first.nextManifest, currentFiles });
    expect(second.writes).toEqual([]);
    expect(second.deletes).toEqual([]);
    expect(second.summary.unchanged).toBe(1);
  });

  it("rewrites a manifest-tracked file that is missing on disk (self-heal)", () => {
    const documents = [doc("d1", "alpha.md", "# Alpha")];
    const first = planVaultExport({ documents });
    const second = planVaultExport({ documents, storedManifest: first.nextManifest, currentFiles: {} });
    expect(second.writes.map((write) => write.reason)).toEqual(["update"]);
  });

  it("plans an update when content changes and a delete when a document disappears", () => {
    const before = planVaultExport({ documents: [doc("d1", "alpha.md", "v1"), doc("d2", "beta.md", "# Beta")] });
    const currentFiles = Object.fromEntries(before.writes.map((write) => [write.path, { contentHash: write.contentHash }]));
    const after = planVaultExport({
      documents: [doc("d1", "alpha.md", "v2 — changed")],
      storedManifest: before.nextManifest,
      currentFiles
    });
    expect(after.writes.map((write) => write.path)).toEqual(["serai/alpha.md"]);
    expect(after.writes[0]!.reason).toBe("update");
    expect(after.deletes.map((del) => del.path)).toEqual(["serai/beta.md"]);
  });

  it("warns and overwrites when a namespace file was hand-edited", () => {
    const before = planVaultExport({ documents: [doc("d1", "alpha.md", "# Alpha")] });
    const plan = planVaultExport({
      documents: [doc("d1", "alpha.md", "# Alpha")],
      storedManifest: before.nextManifest,
      currentFiles: { "serai/alpha.md": { contentHash: sha256("hand-edited content") } }
    });
    expect(plan.warnings.map((warning) => warning.code)).toContain("external-edit-overwritten");
    expect(plan.writes.map((write) => write.path)).toEqual(["serai/alpha.md"]);
  });

  it("never deletes outside its namespace even when the manifest is corrupted", () => {
    const stored: VaultExportManifest = {
      "serai/old.md": { documentId: "d9", contentHash: sha256("x") },
      "journal/private.md": { documentId: "evil", contentHash: sha256("y") }
    };
    const plan = planVaultExport({ documents: [], storedManifest: stored, full: true });
    expect(plan.deletes.map((del) => del.path)).toEqual(["serai/old.md"]);
    expect(plan.warnings.map((warning) => warning.code)).toContain("manifest-foreign-path");
  });

  it("aborts on a mass delete without full, and full lifts the guard", () => {
    const documents = Array.from({ length: 12 }, (_, index) => doc(`d${index}`, `note-${index}.md`, `# ${index}`));
    const before = planVaultExport({ documents });
    const guarded = planVaultExport({ documents: [], storedManifest: before.nextManifest });
    expect(guarded.aborted).toBe(true);
    expect(guarded.warnings.map((warning) => warning.code)).toContain("mass-delete-guard");
    const lifted = planVaultExport({ documents: [], storedManifest: before.nextManifest, full: true });
    expect(lifted.aborted).toBe(false);
    expect(lifted.deletes).toHaveLength(12);
  });

  it("skips traversal paths, duplicate render targets, and unparseable frontmatter", () => {
    const plan = planVaultExport({
      documents: [
        doc("d1", "../escape.md", "# Escape"),
        doc("d2", "same.md", "# First"),
        doc("d3", "same.md", "# Second renders to the same path"),
        doc("d4", "broken.md", "---\n[not yaml\n---\nBody")
      ]
    });
    expect(plan.skips.map((skip) => skip.reason).sort()).toEqual(["duplicate-path", "render-failed", "unsafe-path"]);
    expect(plan.writes.map((write) => write.path)).toEqual(["serai/same.md"]);
  });
});
