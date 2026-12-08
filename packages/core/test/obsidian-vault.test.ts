import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import {
  buildObsidianLinkIndex,
  obsidianFrontmatterMetadata,
  parseObsidianLinks,
  planVaultSync,
  resolveObsidianLink,
  splitObsidianFrontmatter,
  updateObsidianFrontmatter
} from "../src/index.js";
import { InMemoryHubStore } from "../src/store.js";
import type { CurrentVaultManifestEntry, VaultSyncManifestEntry } from "../src/index.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex"
};

function stored(documentId: string, hash: string, extra: Partial<VaultSyncManifestEntry> = {}): VaultSyncManifestEntry {
  return {
    documentId,
    contentHash: hash,
    bodyHash: hash,
    byteLength: 100,
    title: documentId,
    ...extra
  };
}

function current(hash: string, extra: Partial<CurrentVaultManifestEntry> = {}): CurrentVaultManifestEntry {
  return {
    contentHash: hash,
    bodyHash: hash,
    byteLength: 100,
    title: "current",
    ...extra
  };
}

describe("updateObsidianFrontmatter", () => {
  it("adds a frontmatter block to a note that has none", () => {
    const out = updateObsidianFrontmatter("# Title\n\nbody", { set: { tags: ["runbook"] } });
    const parsed = splitObsidianFrontmatter(out);
    expect(parsed.body).toBe("# Title\n\nbody");
    expect(parsed.normalized.tags).toEqual(["runbook"]);
  });

  it("upserts a key while preserving the body and every OTHER frontmatter key", () => {
    const out = updateObsidianFrontmatter("---\ntags: [a]\nstatus: draft\nowner: avenox\n---\n# B\n\ntext", {
      set: { tags: ["a", "b"] }
    });
    const parsed = splitObsidianFrontmatter(out);
    expect(parsed.normalized.tags).toEqual(["a", "b"]);
    expect(parsed.data).toMatchObject({ status: "draft", owner: "avenox" });
    expect(parsed.body).toBe("# B\n\ntext");
  });

  it("removes a key and drops cleared (empty-array) values", () => {
    const out = updateObsidianFrontmatter("---\ntags: [a]\naliases: [Al]\nstatus: draft\n---\n# B\n\ntext", {
      set: { tags: [], summary: "", reviewer: "   " },
      remove: ["status"]
    });
    const parsed = splitObsidianFrontmatter(out);
    expect(parsed.normalized.tags).toEqual([]);
    expect(parsed.data).not.toHaveProperty("status");
    expect(parsed.data).not.toHaveProperty("summary");
    expect(parsed.data).not.toHaveProperty("reviewer");
    expect(parsed.data).toMatchObject({ aliases: ["Al"] });
  });

  it("removes the entire frontmatter block when no keys remain", () => {
    const out = updateObsidianFrontmatter("---\ntags: [only]\n---\n# B\n\ntext", { set: { tags: [] } });
    expect(out).toBe("# B\n\ntext");
    expect(splitObsidianFrontmatter(out).raw).toBeNull();
  });

  it("round-trips through splitObsidianFrontmatter without corrupting nested structures", () => {
    const out = updateObsidianFrontmatter("---\nnested:\n  child: value\n---\n# B\n\ntext", {
      set: { aliases: ["Op"] }
    });
    const parsed = splitObsidianFrontmatter(out);
    expect(parsed.normalized.aliases).toEqual(["Op"]);
    expect(parsed.data).toMatchObject({ nested: { child: "value" } });
  });

  it("refuses to structurally edit malformed frontmatter (so the caller can fall back)", () => {
    expect(() => updateObsidianFrontmatter("---\ntags: [unterminated\n---\nbody", { set: { x: 1 } })).toThrow(/malformed frontmatter/i);
  });

  it("refuses to structurally edit non-object frontmatter instead of discarding it", () => {
    expect(() => updateObsidianFrontmatter("---\n- loose\n- yaml\n---\nbody", { set: { tags: ["safe"] } })).toThrow(
      /non-object frontmatter/i
    );
  });

  it("handles prototype-like keys without mutating object prototypes", () => {
    const set = Object.create(null) as Record<string, unknown>;
    set.__proto__ = { polluted: true };
    const out = updateObsidianFrontmatter("# B", { set });
    expect(out).toContain("__proto__:");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("splitObsidianFrontmatter", () => {
  it("strips leading YAML properties and normalizes Obsidian aliases, tags, and cssclasses", () => {
    const parsed = splitObsidianFrontmatter(`---\naliases:\n  - Operator\ntag: "#ai/agents #ops"\ncssclass: daily-note\nnested:\n  child: value\n---\n# Body\n\nText.`);

    expect(parsed.body).toBe("# Body\n\nText.");
    expect(parsed.raw).toContain("aliases:");
    expect(parsed.normalized.aliases).toEqual(["Operator"]);
    expect(parsed.normalized.tags).toEqual(["ai/agents", "ops"]);
    expect(parsed.normalized.cssclasses).toEqual(["daily-note"]);
    expect(parsed.normalized.properties.nested).toEqual({ child: "value" });
    expect(obsidianFrontmatterMetadata(parsed)).toMatchObject({
      obsidian: {
        aliases: ["Operator"],
        tags: ["ai/agents", "ops"],
        cssclasses: ["daily-note"]
      }
    });
  });

  it("degrades malformed frontmatter to body-only import metadata without throwing", () => {
    const parsed = splitObsidianFrontmatter("---\ntags: [unterminated\n---\nBody survives");

    expect(parsed.body).toBe("Body survives");
    expect(parsed.data).toBeNull();
    expect(parsed.normalized.aliases).toEqual([]);
    expect(parsed.parseError).toMatch(/end of the flow sequence|flow sequence/i);
  });

  it("recognizes a truly empty property block (---\\n---) instead of leaking it into the body", () => {
    const parsed = splitObsidianFrontmatter("---\n---\nBody after empty block");
    expect(parsed.body).toBe("Body after empty block");
    expect(parsed.raw).toBe("");
    expect(parsed.data).toBeNull();
    expect(parsed.normalized.aliases).toEqual([]);
  });

  it("tolerates duplicate YAML keys (last wins) instead of discarding all metadata", () => {
    const parsed = splitObsidianFrontmatter("---\ntag: first\ntag: second\naliases: [Keep]\n---\nBody");
    expect(parsed.parseError).toBeUndefined();
    expect(parsed.normalized.aliases).toEqual(["Keep"]);
    expect(parsed.normalized.tags).toEqual(["second"]);
  });

  it("strips a leading BOM from the body when there is no frontmatter", () => {
    const parsed = splitObsidianFrontmatter("﻿# Just a body");
    expect(parsed.body.charCodeAt(0)).not.toBe(0xfeff);
    expect(parsed.body).toBe("# Just a body");
  });
});

describe("Obsidian link resolver", () => {
  it("parses aliases, heading anchors, relative Markdown links, and skipped attachment embeds", () => {
    const index = buildObsidianLinkIndex([
      { documentId: "doc_operator", path: "People/Avenox.md", aliases: ["Operator"] },
      { documentId: "doc_note", path: "Research/Note.md", title: "Note" }
    ]);
    const links = parseObsidianLinks("See [[Operator#Bio|boss]] and [note](../Research/Note.md#Plan). Embed ![[assets/chart.png]].");

    const wiki = resolveObsidianLink(index, "Daily/Today.md", links[0]!);
    expect(wiki).toMatchObject({
      status: "resolved",
      documentId: "doc_operator",
      path: "People/Avenox.md",
      anchor: "Bio",
      anchorKind: "heading"
    });

    const markdown = resolveObsidianLink(index, "Daily/Today.md", links[1]!);
    expect(markdown).toMatchObject({
      status: "resolved",
      documentId: "doc_note",
      path: "Research/Note.md",
      anchor: "Plan"
    });

    const attachment = resolveObsidianLink(index, "Daily/Today.md", links[2]!);
    expect(attachment).toMatchObject({
      status: "skipped",
      path: "Daily/assets/chart.png",
      reason: "Target is not a Markdown note."
    });
  });

  it("surfaces ambiguous aliases instead of guessing", () => {
    const index = buildObsidianLinkIndex([
      { documentId: "doc_one", path: "Areas/One.md", aliases: ["Dup"] },
      { documentId: "doc_two", path: "Areas/Two.md", aliases: ["Dup"] }
    ]);
    const [link] = parseObsidianLinks("[[Dup]]");

    expect(resolveObsidianLink(index, "Daily/Today.md", link!)).toMatchObject({
      status: "ambiguous",
      candidates: ["Areas/One.md", "Areas/Two.md"]
    });
  });

  it("normalizes root-relative markdown link targets before resolution", () => {
    const index = buildObsidianLinkIndex([
      { documentId: "doc_one", path: "Areas/One.md", title: "One" }
    ]);
    const [link] = parseObsidianLinks("[x](/./Areas/One.md)");

    expect(resolveObsidianLink(index, "Daily/Today.md", link!)).toMatchObject({
      status: "resolved",
      documentId: "doc_one",
      path: "Areas/One.md"
    });
  });

  it("uses the shared resolver for document inventory interlinks", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const targetFrontmatter = splitObsidianFrontmatter("---\naliases: [Operator]\n---\n# Avenox\n");
    const target = store.upsertDocument({
      ...scope,
      path: "People/Avenox.md",
      title: "Avenox",
      content: targetFrontmatter.body,
      metadata: obsidianFrontmatterMetadata(targetFrontmatter)
    });
    const source = store.upsertDocument({
      ...scope,
      path: "Daily/Today.md",
      title: "Today",
      content: "Talk to [[Operator#Bio|the operator]]."
    });

    const inventory = store.listDocuments({ ...scope, surface: "codex" });
    expect(inventory.interlinks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        fromDocumentId: source.document.id,
        toDocumentId: target.document.id,
        toPath: "People/Avenox.md",
        label: "the operator",
        anchor: "Bio",
        resolved: true
      })
    ]));
  });

  it("emits the resolved vault path for a bare name link from a subfolder (not a fabricated sibling)", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const target = store.upsertDocument({
      ...scope,
      path: "Research/ZzAuditNote.md",
      title: "ZzAuditNote",
      content: "Body"
    });
    const source = store.upsertDocument({
      ...scope,
      path: "Daily/Today.md",
      title: "Today",
      content: "See [[ZzAuditNote]]."
    });

    const inventory = store.listDocuments({ ...scope, surface: "codex" });
    const link = inventory.interlinks.find((item) => item.fromDocumentId === source.document.id);
    expect(link).toBeDefined();
    expect(link?.resolved).toBe(true);
    expect(link?.toDocumentId).toBe(target.document.id);
    // toPath must agree with the resolved document's real path, not "Daily/ZzAuditNote".
    expect(link?.toPath).toBe("Research/ZzAuditNote.md");
  });

  it("rejects a pathological bracket run without producing false links", () => {
    const payload = "[".repeat(200_000);
    const links = parseObsidianLinks(payload);
    expect(links).toEqual([]);
  });
});

describe.runIf(process.env.SERAI_RUN_WALL_CLOCK_BENCHMARKS === "1")(
  "parseObsidianLinks wall-clock benchmark",
  () => {
    it("parses a pathological bracket run in under two seconds", () => {
      const payload = "[".repeat(200_000);
      const start = performance.now();
      const links = parseObsidianLinks(payload);
      const elapsed = performance.now() - start;
      expect(links).toEqual([]);
      // Pre-fix this backtracked for ~17s; run explicitly on a benchmark host.
      expect(elapsed).toBeLessThan(2_000);
    });
  }
);

describe("parseObsidianLinks markdown-target edge cases (deliberate ReDoS-hardening tradeoffs)", () => {
  it("strips a normal trailing title but leaves a title containing embedded quotes attached", () => {
    // The clean case works: a simple quoted title is stripped to the bare path.
    expect(parseObsidianLinks('[x](note.md "simple title")').find((l) => l.kind === "markdown")?.target).toBe("note.md");
    // Accepted casualty: a title that itself contains quotes is not stripped (kept whole). Documents
    // the limitation so a future change to markdownTarget is a conscious decision, not a silent break.
    expect(parseObsidianLinks('[x](note.md "a \\"quoted\\" title")').find((l) => l.kind === "markdown")?.target).toBe(
      'note.md "a \\"quoted\\" title"'
    );
  });

  it("does not parse a markdown link whose path contains parentheses", () => {
    // Accepted casualty: the target class excludes parens to avoid backtracking, so a parenthesized
    // path yields NO markdown link (angle-bracketing does not recover it under the current regex).
    expect(parseObsidianLinks("[x](Note (draft).md)").filter((l) => l.kind === "markdown")).toEqual([]);
  });
});

describe("planVaultSync", () => {
  it("plans cold import creates, unchanged skips, updates, exact moves, and archives deterministically", () => {
    const plan = planVaultSync({
      storedManifest: {
        "Inbox/Keep.md": stored("doc_keep", "hash_keep"),
        "Inbox/Edit.md": stored("doc_edit", "hash_old", { frontmatterHash: "fm_old" }),
        "Inbox/Old Name.md": stored("doc_move", "hash_move"),
        "Inbox/Delete.md": stored("doc_delete", "hash_delete")
      },
      currentManifest: {
        "Inbox/Keep.md": current("hash_keep"),
        "Inbox/Edit.md": current("hash_new", { frontmatterHash: "fm_new" }),
        "Archive/New Name.md": current("hash_move"),
        "Inbox/New.md": current("hash_create")
      }
    });

    expect(plan.aborted).toBe(false);
    expect(plan.skips).toEqual(expect.arrayContaining([expect.objectContaining({ path: "Inbox/Keep.md", reason: "unchanged" })]));
    expect(plan.updates).toEqual([
      expect.objectContaining({ path: "Inbox/Edit.md", documentId: "doc_edit", bodyChanged: true, frontmatterChanged: true })
    ]);
    expect(plan.moves).toEqual([
      expect.objectContaining({ fromPath: "Inbox/Old Name.md", toPath: "Archive/New Name.md", documentId: "doc_move", confidence: "exact" })
    ]);
    expect(plan.archives).toEqual([expect.objectContaining({ path: "Inbox/Delete.md", documentId: "doc_delete" })]);
    expect(plan.creates).toEqual([expect.objectContaining({ path: "Inbox/New.md" })]);
  });

  it("plans fuzzy move+edit with a review warning", () => {
    const plan = planVaultSync({
      storedManifest: {
        "Projects/Alpha.md": stored("doc_alpha", "hash_old", {
          title: "Project Alpha",
          aliases: ["Alpha"],
          tags: ["project"],
          byteLength: 100
        })
      },
      currentManifest: {
        "Archive/Project Alpha.md": current("hash_new", {
          title: "Project Alpha",
          aliases: ["Alpha"],
          tags: ["project"],
          byteLength: 108
        })
      }
    });

    expect(plan.moves).toEqual([
      expect.objectContaining({
        fromPath: "Projects/Alpha.md",
        toPath: "Archive/Project Alpha.md",
        confidence: "fuzzy",
        bodyChanged: true
      })
    ]);
    expect(plan.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "fuzzy_move" })]));
  });

  it("does not guess ambiguous exact moves", () => {
    const plan = planVaultSync({
      storedManifest: { "Old/Seed.md": stored("doc_seed", "same_hash") },
      currentManifest: {
        "New/A.md": current("same_hash"),
        "New/B.md": current("same_hash")
      }
    });

    expect(plan.moves).toEqual([]);
    expect(plan.archives).toEqual([expect.objectContaining({ path: "Old/Seed.md" })]);
    expect(plan.creates.map((item) => item.path)).toEqual(["New/A.md", "New/B.md"]);
    expect(plan.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "ambiguous_exact_move" })]));
  });

  it("does not transplant identity via the FUZZY pass when one deletion has several identical-body survivors", () => {
    // Forward-ambiguous: one deleted doc, two identical-body survivors, where one survivor shares the
    // deleted doc's stem AND title so its fuzzy score clears 0.55. Before the fix the exact pass only
    // warned (never marked the path ambiguous), so the fuzzy pass still moved doc_note onto Note.md —
    // transplanting its id/history on a coin-flip. It must archive instead, creating both survivors.
    const plan = planVaultSync({
      storedManifest: { "Inbox/Note.md": stored("doc_note", "same_body", { title: "Note" }) },
      currentManifest: {
        "Archive/Note.md": current("same_body", { title: "Note" }),
        "Misc/Totally Different.md": current("same_body", { title: "Totally Different" })
      }
    });

    expect(plan.moves).toEqual([]);
    expect(plan.archives).toEqual([expect.objectContaining({ path: "Inbox/Note.md" })]);
    expect(plan.creates.map((item) => item.path).sort()).toEqual(["Archive/Note.md", "Misc/Totally Different.md"]);
    expect(plan.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "ambiguous_exact_move" })]));
  });

  it("aborts archive-all plans when a non-empty stored manifest walks to an empty checkout", () => {
    const plan = planVaultSync({
      storedManifest: { "Notes/A.md": stored("doc_a", "hash_a") },
      currentManifest: {}
    });

    expect(plan.aborted).toBe(true);
    expect(plan.archives).toEqual([]);
    expect(plan.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "empty_checkout_abort" })]));
  });

  it("does not transplant identity when several deleted docs share one survivor's body hash", () => {
    const plan = planVaultSync({
      storedManifest: {
        "Old/A.md": stored("doc_a", "twin_hash"),
        "Old/B.md": stored("doc_b", "twin_hash")
      },
      currentManifest: {
        "New/C.md": current("twin_hash")
      }
    });

    // Two deletions with identical bodies compete for one survivor; guessing would archive one and
    // transplant the other's id/history onto C (via exact OR fuzzy). Both must archive, C is a create.
    expect(plan.moves).toEqual([]);
    expect(plan.archives.map((item) => item.path).sort()).toEqual(["Old/A.md", "Old/B.md"]);
    expect(plan.creates.map((item) => item.path)).toEqual(["New/C.md"]);
    expect(plan.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "ambiguous_exact_move" })]));
  });
});
