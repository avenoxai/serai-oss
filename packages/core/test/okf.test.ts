import { describe, expect, it } from "vitest";

import {
  appendOkfLog,
  conceptIdFromPath,
  memoryToOkfDocument,
  okfDocumentToMemoryFields,
  okfPathForMemory,
  parseOkfDocument,
  renderOkfDocument,
  renderOkfIndex,
  reservedOkfFile,
  validateOkfDocument,
  wikilinksToOkfLinks,
  OKF_MEMORY_DEFAULT_TYPE,
  SERAI_MEMORY_FRONTMATTER
} from "../src/index.js";
import type { MemoryRecord } from "../src/index.js";

const memory: MemoryRecord = {
  id: "mem_123",
  workspaceId: "ws_demo",
  scope: "project",
  projectId: "proj_serai",
  namespace: "project.fact",
  subject: "Launch default is V3",
  content: "The default launch path is V3 unless an AMM override is supplied.\n\nSee [[Launch Flow]].",
  source: "agent",
  confidence: 0.82,
  validAt: "2026-06-01T00:00:00.000Z",
  validUntil: "2026-07-01T00:00:00.000Z",
  invalidAt: "2026-06-15T00:00:00.000Z",
  supersedes: ["mem_001"],
  createdAt: "2026-06-01T00:00:00.000Z"
};

describe("okf concept identity", () => {
  it("derives concept id from path minus .md", () => {
    expect(conceptIdFromPath("tables/users.md")).toBe("tables/users");
    expect(conceptIdFromPath("/a//b/c.md")).toBe("a/b/c");
  });

  it("detects reserved filenames at any level", () => {
    expect(reservedOkfFile("a/b/index.md")).toBe("index");
    expect(reservedOkfFile("LOG.md")).toBe("log");
    expect(reservedOkfFile("a/concept.md")).toBeUndefined();
  });
});

describe("render + parse round-trip", () => {
  it("requires a non-empty type", () => {
    expect(() => renderOkfDocument({ type: "  ", body: "x" })).toThrow(/type/);
  });

  it("renders the required type first and round-trips", () => {
    const md = renderOkfDocument({
      type: "Reference",
      title: "Users Table",
      description: "Customer rows.",
      tags: ["bq", "core"],
      body: "Body text."
    });
    expect(md.startsWith("---\ntype: Reference")).toBe(true);
    const parsed = parseOkfDocument(md, { path: "tables/users.md" });
    expect(parsed.type).toBe("Reference");
    expect(parsed.title).toBe("Users Table");
    expect(parsed.tags).toEqual(["bq", "core"]);
    expect(parsed.conceptId).toBe("tables/users");
    expect(parsed.body.trim()).toBe("Body text.");
    expect(parsed.issues).toHaveLength(0);
  });

  it("is tolerant: missing type is an error issue, not a throw", () => {
    const parsed = parseOkfDocument("---\ntitle: No Type\n---\nbody");
    expect(parsed.issues.some((i) => i.code === "missing-type" && i.severity === "error")).toBe(true);
    expect(parsed.body.trim()).toBe("body");
  });

  it("preserves unknown custom keys", () => {
    const md = renderOkfDocument({ type: "Metric", custom: { owner_team: "growth" }, body: "b" });
    expect(parseOkfDocument(md).custom.owner_team).toBe("growth");
  });
});

describe("validation", () => {
  it("flags reserved files that carry frontmatter, and accepts plain ones", () => {
    expect(validateOkfDocument("---\ntype: x\n---\nhi", { path: "index.md" })[0]?.code).toBe(
      "reserved-filename-has-frontmatter"
    );
    expect(validateOkfDocument("# Index\n\n- a", { path: "index.md" })).toHaveLength(0);
  });
});

describe("wikilink -> okf link conversion", () => {
  it("rewrites wikilinks to bundle-absolute markdown links and preserves heading anchors", () => {
    const { body, unresolved, droppedBlockRefs } = wikilinksToOkfLinks(
      "See [[Launch Flow#Step One|the flow]] and [[Missing]] and [[Notes#^abc]].",
      (link) => {
        if (link.documentTarget.toLowerCase().includes("launch")) return "guides/launch flow.md";
        if (link.documentTarget.toLowerCase().includes("notes")) return "notes.md";
        return undefined;
      }
    );
    expect(body).toContain("[the flow](/guides/launch%20flow.md#Step%20One)");
    expect(body).toContain(" Missing "); // degraded to plain text label, no broken link
    expect(body).not.toContain("[[Missing]]");
    expect(unresolved).toContain("[[Missing]]");
    expect(droppedBlockRefs).toContain("[[Notes#^abc]]");
  });
});

describe("memory <-> okf mapping", () => {
  it("maps a memory to an okf doc carrying semantics as serai_* keys", () => {
    const doc = memoryToOkfDocument(memory);
    expect(doc.type).toBe(OKF_MEMORY_DEFAULT_TYPE);
    expect(doc.title).toBe("Launch default is V3");
    expect(doc.custom?.[SERAI_MEMORY_FRONTMATTER.confidence]).toBe(0.82);
    expect(doc.custom?.[SERAI_MEMORY_FRONTMATTER.validAt]).toBe("2026-06-01T00:00:00.000Z");
    expect(doc.custom?.[SERAI_MEMORY_FRONTMATTER.validUntil]).toBe("2026-07-01T00:00:00.000Z");
    expect(doc.custom?.[SERAI_MEMORY_FRONTMATTER.invalidAt]).toBe("2026-06-15T00:00:00.000Z");
    expect(doc.custom?.[SERAI_MEMORY_FRONTMATTER.supersedes]).toEqual(["mem_001"]);
    expect(doc.custom?.[SERAI_MEMORY_FRONTMATTER.projectId]).toBe("proj_serai");
  });

  it("round-trips memory semantics through render + parse + extract", () => {
    const md = renderOkfDocument(memoryToOkfDocument(memory));
    const fields = okfDocumentToMemoryFields(parseOkfDocument(md, { path: okfPathForMemory(memory) }));
    expect(fields.hubOriginated).toBe(true);
    expect(fields.id).toBe("mem_123");
    expect(fields.namespace).toBe("project.fact");
    expect(fields.confidence).toBe(0.82);
    expect(fields.scope).toBe("project");
    expect(fields.validAt).toBe("2026-06-01T00:00:00.000Z");
    expect(fields.validUntil).toBe("2026-07-01T00:00:00.000Z");
    expect(fields.invalidAt).toBe("2026-06-15T00:00:00.000Z");
    expect(fields.supersedes).toEqual(["mem_001"]);
    expect(fields.content).toContain("default launch path is V3");
  });

  it("preserves the namespaced end and unrelated custom fields through the codec", () => {
    const doc = memoryToOkfDocument(memory);
    const md = renderOkfDocument({ ...doc, custom: { ...doc.custom, owner_team: "growth" } });
    const parsed = parseOkfDocument(md);
    expect(parsed.custom.serai_valid_until).toBe(memory.validUntil);
    expect(parsed.custom.owner_team).toBe("growth");
    expect(parsed.timestamp).toBe(memory.validAt);
    expect(okfDocumentToMemoryFields(parsed)).toMatchObject({
      validAt: memory.validAt,
      validUntil: memory.validUntil,
      invalidAt: memory.invalidAt
    });
  });

  it("omits an absent end without substituting invalidAt", () => {
    const doc = memoryToOkfDocument({ ...memory, validUntil: undefined });
    expect(doc.custom).not.toHaveProperty("serai_valid_until");
    const fields = okfDocumentToMemoryFields(parseOkfDocument(renderOkfDocument(doc)));
    expect(fields.validUntil).toBeUndefined();
    expect(fields.validAt).toBe(memory.validAt);
    expect(fields.invalidAt).toBe(memory.invalidAt);
  });

  it("imports legacy Serai frontmatter without an end", () => {
    const md = renderOkfDocument({
      type: "Memory",
      custom: {
        serai_memory_id: memory.id,
        serai_valid_at: memory.validAt,
        serai_invalid_at: memory.invalidAt
      },
      body: memory.content
    });
    const fields = okfDocumentToMemoryFields(parseOkfDocument(md));
    expect(fields.hubOriginated).toBe(true);
    expect(fields.id).toBe(memory.id);
    expect(fields.validUntil).toBeUndefined();
    expect(fields.validAt).toBe(memory.validAt);
    expect(fields.invalidAt).toBe(memory.invalidAt);
  });

  it("treats a vault-native note (no serai_* keys) as not hub-originated", () => {
    const md = renderOkfDocument({ type: "Note", title: "My idea", body: "free text" });
    const fields = okfDocumentToMemoryFields(parseOkfDocument(md));
    expect(fields.hubOriginated).toBe(false);
    expect(fields.validUntil).toBeUndefined();
    expect(fields.subject).toBe("My idea");
    expect(fields.content.trim()).toBe("free text");
  });

  it("builds a folder-structured path from namespace + subject", () => {
    expect(okfPathForMemory(memory)).toBe("project/fact/launch-default-is-v3.md");
  });
});

describe("reserved file builders", () => {
  it("renders an index with sections", () => {
    const md = renderOkfIndex(
      [{ heading: "Facts", entries: [{ title: "V3 default", link: "/project/fact/v3.md", description: "launch" }] }],
      { title: "Serai" }
    );
    expect(md).toContain("# Serai");
    expect(md).toContain("## Facts");
    expect(md).toContain("- [V3 default](/project/fact/v3.md) — launch");
  });

  it("prepends log entries newest-first and groups same-date lines", () => {
    let log = "# Log\n";
    log = appendOkfLog(log, { date: "2026-06-01", text: "created", marker: "Creation" });
    log = appendOkfLog(log, { date: "2026-06-02", text: "updated", marker: "Update" });
    log = appendOkfLog(log, { date: "2026-06-02", text: "again" });
    expect(log.indexOf("## 2026-06-02")).toBeLessThan(log.indexOf("## 2026-06-01"));
    expect(log).toContain("**Creation** created");
    const block0602 = log.slice(log.indexOf("## 2026-06-02"), log.indexOf("## 2026-06-01"));
    expect(block0602).toContain("- again");
    expect(block0602).toContain("**Update** updated");
  });
});
