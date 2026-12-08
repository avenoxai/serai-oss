import { describe, expect, it } from "vitest";

import { planVaultExport, type VaultExportManifest } from "../src/vault-export.js";

const doc = (path: string) => ({ documentId: "doc-note", path, title: "Important note", content: "Unique authored body." });

describe("OKF generated-file collisions", () => {
  it.each(["index.md", "log.md", "./index.md", "notes/../log.md"])("aborts before planning writes for reserved root path %s", (path) => {
    const stored: VaultExportManifest = { "custom/old.md": { documentId: "old", contentHash: "old-hash" } };
    for (const full of [false, true]) {
      const plan = planVaultExport({ profile: "okf", namespace: "custom", documents: [doc(path), doc("safe.md")], storedManifest: stored, full });
      expect(plan.aborted).toBe(true);
      expect(plan.writes).toEqual([]);
      expect(plan.deletes).toEqual([]);
      expect(plan.nextManifest).toEqual(stored);
      expect(plan.skips).toEqual([expect.objectContaining({ documentId: "doc-note", reason: "reserved-path" })]);
      expect(plan.warnings).toEqual([expect.objectContaining({ code: "reserved-path-collision" })]);
      expect(plan.summary).toEqual({ writes: 0, deletes: 0, unchanged: 0, skips: 1, warnings: 1 });
    }
  });

  // macOS and Windows vault checkouts are case-insensitive by default: serai/Index.md and the
  // generated serai/index.md are one file there, and reservedOkfFile already folds case.
  it.each(["Index.md", "LOG.md", "./INDEX.md"])("aborts on a case variant of a reserved root path: %s", (path) => {
    const plan = planVaultExport({ profile: "okf", documents: [doc(path), doc("safe.md")] });
    expect(plan.aborted).toBe(true);
    expect(plan.writes).toEqual([]);
    expect(plan.deletes).toEqual([]);
    expect(plan.skips).toEqual([expect.objectContaining({ documentId: "doc-note", reason: "reserved-path" })]);
    expect(plan.warnings).toEqual([expect.objectContaining({ code: "reserved-path-collision" })]);
  });

  it("reports both reserved paths in one aborted plan", () => {
    const plan = planVaultExport({ profile: "okf", documents: [doc("index.md"), doc("log.md")] });
    expect(plan.aborted).toBe(true);
    expect(plan.warnings.map((warning) => warning.path)).toEqual(["serai/index.md", "serai/log.md"]);
    expect(plan.writes).toEqual([]);
  });

  it("keeps root index/log documents exportable under the Obsidian profile", () => {
    const plan = planVaultExport({ profile: "obsidian", documents: [doc("index.md"), doc("log.md")] });
    expect(plan.aborted).toBe(false);
    expect(plan.writes.map((write) => write.path)).toEqual(["serai/index.md", "serai/log.md"]);
    expect(plan.writes.every((write) => write.content.includes("Unique authored body."))).toBe(true);
  });

  it("does not confuse nested documents or previously generated manifest entries with root collisions", () => {
    const documents = [doc("notes/index.md"), doc("notes/log.md")];
    const first = planVaultExport({ profile: "okf", documents });
    expect(first.aborted).toBe(false);
    expect(first.writes).toHaveLength(4);
    const currentFiles = Object.fromEntries(first.writes.map((write) => [write.path, { contentHash: write.contentHash }]));
    const again = planVaultExport({ profile: "okf", documents, storedManifest: first.nextManifest, currentFiles });
    expect(again.aborted).toBe(false);
    expect(again.writes).toEqual([]);
    expect(again.deletes).toEqual([]);
    expect(again.summary.unchanged).toBe(4);
  });
});
