import { describe, expect, it } from "vitest";
import {
  planVaultSync,
  type CurrentVaultManifestEntry,
  type VaultSyncManifestEntry
} from "../src/vault-reconcile.js";

function stored(
  documentId: string,
  contentHash: string,
  extra: Partial<VaultSyncManifestEntry> = {}
): VaultSyncManifestEntry {
  return { documentId, contentHash, ...extra };
}

function current(contentHash: string, extra: Partial<CurrentVaultManifestEntry> = {}): CurrentVaultManifestEntry {
  return { contentHash, ...extra };
}

describe("planVaultSync", () => {
  it("partitions unchanged, updated, created, and archived files", () => {
    const plan = planVaultSync({
      storedManifest: {
        "Notes/Keep.md": stored("doc_keep", "hash_keep"),
        "Notes/Edit.md": stored("doc_edit", "hash_old", { frontmatterHash: "fm_old" }),
        "Notes/Delete.md": stored("doc_delete", "hash_delete")
      },
      currentManifest: {
        "Notes/Keep.md": current("hash_keep"),
        "Notes/Edit.md": current("hash_new", { frontmatterHash: "fm_new" }),
        "Notes/New.md": current("hash_new_file")
      }
    });

    expect(plan.aborted).toBe(false);
    expect(plan.skips).toEqual([expect.objectContaining({ path: "Notes/Keep.md", reason: "unchanged" })]);
    expect(plan.updates).toEqual([
      expect.objectContaining({
        path: "Notes/Edit.md",
        documentId: "doc_edit",
        bodyChanged: true,
        frontmatterChanged: true
      })
    ]);
    expect(plan.creates).toEqual([expect.objectContaining({ path: "Notes/New.md" })]);
    expect(plan.archives).toEqual([expect.objectContaining({ path: "Notes/Delete.md", documentId: "doc_delete" })]);
    expect(plan.summary).toMatchObject({ creates: 1, updates: 1, archives: 1, moves: 0, skips: 1 });
  });

  it("plans an exact rename by stable body hash", () => {
    const plan = planVaultSync({
      storedManifest: {
        "Inbox/Old Name.md": stored("doc_move", "body_hash", { frontmatterHash: "fm_old" })
      },
      currentManifest: {
        "Archive/New Name.md": current("body_hash", { frontmatterHash: "fm_new" })
      }
    });

    expect(plan.moves).toEqual([
      expect.objectContaining({
        fromPath: "Inbox/Old Name.md",
        toPath: "Archive/New Name.md",
        documentId: "doc_move",
        confidence: "exact",
        score: 1,
        bodyChanged: false,
        frontmatterChanged: true
      })
    ]);
    expect(plan.creates).toEqual([]);
    expect(plan.archives).toEqual([]);
  });

  it("plans a fuzzy rename when metadata strongly matches", () => {
    const plan = planVaultSync({
      storedManifest: {
        "Projects/Alpha.md": stored("doc_alpha", "old_body", {
          title: "Project Alpha",
          aliases: ["Alpha"],
          tags: ["project"],
          byteLength: 100
        })
      },
      currentManifest: {
        "Archive/Project Alpha.md": current("new_body", {
          title: "Project Alpha",
          aliases: ["alpha"],
          tags: ["project"],
          byteLength: 104
        })
      }
    });

    expect(plan.moves).toEqual([
      expect.objectContaining({
        fromPath: "Projects/Alpha.md",
        toPath: "Archive/Project Alpha.md",
        documentId: "doc_alpha",
        confidence: "fuzzy",
        bodyChanged: true
      })
    ]);
    expect(plan.warnings).toEqual([expect.objectContaining({ code: "fuzzy_move" })]);
  });

  it("leaves ambiguous exact renames as archive/create work", () => {
    const plan = planVaultSync({
      storedManifest: {
        "Old/Seed.md": stored("doc_seed", "same_body")
      },
      currentManifest: {
        "New/A.md": current("same_body"),
        "New/B.md": current("same_body")
      }
    });

    expect(plan.moves).toEqual([]);
    expect(plan.archives).toEqual([expect.objectContaining({ path: "Old/Seed.md", documentId: "doc_seed" })]);
    expect(plan.creates.map((item) => item.path)).toEqual(["New/A.md", "New/B.md"]);
    expect(plan.warnings).toEqual([expect.objectContaining({ code: "ambiguous_exact_move" })]);
  });

  it("guards empty checkouts unless explicitly allowed", () => {
    const storedManifest = { "Notes/A.md": stored("doc_a", "hash_a") };
    const guarded = planVaultSync({ storedManifest, currentManifest: {} });
    const allowed = planVaultSync({ storedManifest, currentManifest: {}, allowEmptyCheckout: true });

    expect(guarded.aborted).toBe(true);
    expect(guarded.archives).toEqual([]);
    expect(guarded.warnings).toEqual([expect.objectContaining({ code: "empty_checkout_abort" })]);
    expect(allowed.aborted).toBe(false);
    expect(allowed.archives).toEqual([expect.objectContaining({ path: "Notes/A.md", documentId: "doc_a" })]);
  });
});

describe("vault manifest title evidence and deterministic paths", () => {
  it.each([{ text: "Project Alpha" }, ["Project Alpha"]].map((title): [unknown] => [title]))("does not award malformed persisted title evidence (%j)", (title) => {
    const storedManifest = JSON.parse(JSON.stringify({
      "Old/Alpha.md": { documentId: "doc_title_boundary", contentHash: "old", title, byteLength: 100 }
    }));
    const plan = planVaultSync({ storedManifest, currentManifest: {
      "New/Alpha.md": current("new", { title: "Project Alpha", byteLength: 100 })
    } });
    expect(plan.moves).toEqual([]);
    expect(plan.archives.map((v) => v.documentId)).toEqual(["doc_title_boundary"]);
    expect(plan.creates.map((v) => v.path)).toEqual(["New/Alpha.md"]);
  });

  it.each(["", "   "])("does not promote empty title equality into a fuzzy identity move (%j)", (title) => {
    const plan = planVaultSync({
      storedManifest: { "Old/Alpha.md": stored("doc_empty_title", "old", { title, byteLength: 100 }) },
      currentManifest: { "New/Alpha.md": current("new", { title, byteLength: 100 }) }
    });
    expect(plan.moves).toEqual([]);
    expect(plan.archives.map((v) => v.documentId)).toEqual(["doc_empty_title"]);
    expect(plan.creates.map((v) => v.path)).toEqual(["New/Alpha.md"]);
  });

  it("retains genuine nonempty title evidence for fuzzy moves", () => {
    const plan = planVaultSync({
      storedManifest: { "Old/Alpha.md": stored("doc_real_title", "old", { title: " Project Alpha ", byteLength: 100 }) },
      currentManifest: { "New/Alpha.md": current("new", { title: "project alpha", byteLength: 100 }) }
    });
    expect(plan.moves).toEqual([expect.objectContaining({ documentId: "doc_real_title", confidence: "fuzzy", score: 0.7 })]);
    expect(plan.archives).toEqual([]);
    expect(plan.creates).toEqual([]);
  });

  it("orders ambiguous exact candidates by binary path in both insertion orders", () => {
    for (const paths of [["New/a.md", "New/A.md"], ["New/A.md", "New/a.md"]]) {
      const plan = planVaultSync({
        storedManifest: { "Old/Seed.md": stored("doc_ambiguous", "same") },
        currentManifest: Object.fromEntries(paths.map((path) => [path, current("same")]))
      });
      expect(plan.moves).toEqual([]);
      expect(plan.warnings).toEqual([expect.objectContaining({ code: "ambiguous_exact_move", candidates: ["New/A.md", "New/a.md"] })]);
      expect(plan.creates.map((v) => v.path)).toEqual(["New/A.md", "New/a.md"]);
    }
  });
});

describe("root path rejection (preserved from #1323)", () => {
  it("skips a root-only manifest path before fuzzy name matching", () => {
    const plan = planVaultSync({ storedManifest: { "/": stored("root-document", "old") }, currentManifest: { "test.md": current("new") } });
    expect(plan.skips).toEqual([expect.objectContaining({ path: "/", reason: "unsafe-path" })]);
    expect(plan.creates.map((entry) => entry.path)).toEqual(["test.md"]);
    expect(plan.archives).toEqual([]);
  });
});
