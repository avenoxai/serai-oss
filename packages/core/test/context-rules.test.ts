import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

import {
  CONTEXT_RULE_INJECTION_VERSION,
  contextRuleSourceSignature,
  renderContextRuleInjectionBlock,
  selectContextRules
} from "../src/context-rules.js";
import { createDemoDataset } from "../src/fixtures.js";
import { sha256 } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store.js";
import { countModelTokens, countTokens, sourceTokenMultipliers, TOKENIZER_FAST_ESTIMATE_ENV } from "../src/tokenizer.js";
import type { ContextSource, DocumentRecord, DocumentRevision, HubDataset } from "../src/types.js";

function addSource(dataset: HubDataset, overrides: Partial<ContextSource> = {}): ContextSource {
  const source: ContextSource = {
    id: overrides.id ?? "ctx_rules",
    workspaceId: "ws_demo",
    projectId: overrides.scope === "global" ? undefined : "proj_serai",
    scope: overrides.scope ?? "project",
    type: "markdown-folder",
    name: overrides.name ?? "Project Rules",
    rootUri: overrides.rootUri ?? "file:///repo",
    alias: overrides.alias,
    includeGlobs: ["**/*.md"],
    excludeGlobs: [],
    indexStrategy: "manual",
    enabled: overrides.enabled ?? true,
    metadata: overrides.metadata,
    lastIndexedAt: "2026-05-17T12:00:00.000Z"
  };
  dataset.contextSources.push(source);
  return source;
}

function addRuleDocument(dataset: HubDataset, input: {
  id: string;
  title?: string;
  path: string;
  content: string;
  source?: ContextSource;
  scope?: "global" | "project";
  metadata?: Record<string, unknown>;
  sourceUri?: string;
}) {
  const scope = input.scope ?? input.source?.scope ?? "project";
  const sourceUri = input.sourceUri ?? (input.source ? `${input.source.rootUri.replace(/\/$/, "")}/${input.path}` : `serai://documents/ws_demo/proj_serai/${input.path}`);
  const revisionId = `${input.id}_rev`;
  const document: DocumentRecord = {
    id: input.id,
    workspaceId: "ws_demo",
    projectId: scope === "project" ? "proj_serai" : undefined,
    scope,
    contextSourceId: input.source?.id,
    sourceUri,
    path: input.path,
    title: input.title ?? input.path,
    mimeType: "text/markdown",
    kind: "markdown",
    status: "active",
    currentRevisionId: revisionId,
    currentVersion: 1,
    contentHash: sha256(input.content),
    metadata: input.metadata,
    createdBy: "agent_codex",
    updatedBy: "agent_codex",
    createdAt: "2026-05-17T12:00:00.000Z",
    updatedAt: "2026-05-17T12:00:00.000Z"
  };
  const revision: DocumentRevision = {
    id: revisionId,
    workspaceId: "ws_demo",
    projectId: document.projectId,
    scope,
    documentId: input.id,
    version: 1,
    operation: "create",
    actorId: "agent_codex",
    sourceUri,
    path: input.path,
    title: document.title,
    mimeType: document.mimeType,
    kind: "markdown",
    extractionMode: "markdown",
    content: input.content,
    contentHash: document.contentHash,
    byteLength: Buffer.byteLength(input.content),
    createdAt: "2026-05-17T12:00:00.000Z"
  };
  dataset.documents.push(document);
  dataset.documentRevisions.push(revision);
  return { document, revision };
}

describe("context rule selection", () => {
  it("indexes hydrated sources and revisions once for a large rule corpus", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });
    for (let index = 0; index < 1_000; index += 1) {
      store.upsertDocument({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        contextSourceId: "ctx_prd",
        path: `.serai/rules/scale-${index}.md`,
        title: `Scale rule ${index}`,
        content: `Rule body ${index}.`
      });
    }

    // Put the owning source last so a per-document Array.find cannot pass accidentally.
    const sourceIndex = dataset.contextSources.findIndex((source) => source.id === "ctx_prd");
    const [source] = dataset.contextSources.splice(sourceIndex, 1);
    dataset.contextSources.push(source!);
    let sourceReads = 0;
    let revisionReads = 0;
    const countReads = <T>(items: T[], increment: () => void): T[] => new Proxy(items, {
      get(target, property, receiver) {
        if (typeof property === "string" && /^\d+$/.test(property)) increment();
        return Reflect.get(target, property, receiver);
      }
    });
    dataset.contextSources = countReads(dataset.contextSources, () => { sourceReads += 1; });
    dataset.documentRevisions = countReads(dataset.documentRevisions, () => { revisionReads += 1; });

    const selected = selectContextRules({ dataset, workspaceId: "ws_demo", projectId: "proj_serai", maxRules: 1_100 });

    expect(selected.rules).toHaveLength(1_000);
    expect(sourceReads).toBeLessThan(dataset.contextSources.length * 3);
    expect(revisionReads).toBeLessThan(dataset.documentRevisions.length * 2);
  });

  // Maintainer follow-up: the indexed lookups must answer exactly what the per-document
  // Array.find / filter + sort answered, including for malformed hydrated data.
  describe("indexed revision and source lookup keeps the scan's answers", () => {
    function ruleContent(dataset: HubDataset, documentId: string): string | undefined {
      return selectContextRules({ dataset, workspaceId: "ws_demo", projectId: "proj_serai", maxRules: 50 })
        .rules.find((rule) => rule.documentId === documentId)?.content;
    }

    function ruleWithRevisions(revisions: Array<{ id: string; version: number; content: string; documentId?: string }>, currentRevisionId: string) {
      const dataset = createDemoDataset();
      const source = addSource(dataset);
      const { document, revision } = addRuleDocument(dataset, { id: "doc_rev_rule", source, path: ".serai/rules/rev.md", content: "seed" });
      dataset.documentRevisions.splice(dataset.documentRevisions.indexOf(revision), 1);
      for (const item of revisions) {
        dataset.documentRevisions.push({ ...revision, id: item.id, version: item.version, content: item.content, documentId: item.documentId ?? document.id });
      }
      document.currentRevisionId = currentRevisionId;
      return dataset;
    }

    it.each([
      {
        label: "the current revision wins over a higher version",
        revisions: [{ id: "rev_b", version: 9, content: "newer" }, { id: "rev_a", version: 1, content: "current" }],
        current: "rev_a",
        expected: "current"
      },
      {
        label: "a missing current revision falls back to the highest version",
        revisions: [{ id: "rev_z", version: 2, content: "second" }, { id: "rev_a", version: 3, content: "third" }, { id: "rev_m", version: 1, content: "first" }],
        current: "rev_gone",
        expected: "third"
      },
      {
        label: "a version tie breaks on the greater id, whatever the array order",
        revisions: [{ id: "rev_b", version: 4, content: "greater id" }, { id: "rev_a", version: 4, content: "lesser id" }, { id: "rev_c", version: 3, content: "older" }],
        current: "rev_gone",
        expected: "greater id"
      },
      {
        label: "a version tie breaks on the greater id when it comes last",
        revisions: [{ id: "rev_a", version: 4, content: "lesser id" }, { id: "rev_b", version: 4, content: "greater id" }],
        current: "rev_gone",
        expected: "greater id"
      },
      {
        label: "a repeated current revision id resolves to the first row",
        revisions: [{ id: "rev_a", version: 1, content: "first row" }, { id: "rev_a", version: 7, content: "second row" }],
        current: "rev_a",
        expected: "first row"
      },
      {
        label: "a fully identical fallback tie resolves to the first row",
        revisions: [{ id: "rev_a", version: 4, content: "first row" }, { id: "rev_a", version: 4, content: "second row" }],
        current: "rev_gone",
        expected: "first row"
      },
      {
        label: "another document's revision with the current id is not borrowed",
        revisions: [{ id: "rev_a", version: 9, content: "foreign", documentId: "doc_other" }, { id: "rev_own", version: 1, content: "own" }],
        current: "rev_a",
        expected: "own"
      }
    ])("$label", ({ revisions, current, expected }) => {
      expect(ruleContent(ruleWithRevisions(revisions, current), "doc_rev_rule")).toBe(expected);
    });

    it("drops a rule document that has no revision of its own", () => {
      const dataset = ruleWithRevisions([{ id: "rev_a", version: 1, content: "foreign", documentId: "doc_other" }], "rev_a");
      expect(ruleContent(dataset, "doc_rev_rule")).toBeUndefined();
    });

    it.each([
      { label: "enabled first", firstEnabled: true, selected: true },
      { label: "disabled first", firstEnabled: false, selected: false }
    ])("resolves a repeated source id to the first source ($label)", ({ firstEnabled, selected }) => {
      const dataset = createDemoDataset();
      const source = addSource(dataset, { id: "ctx_repeated", enabled: firstEnabled });
      addSource(dataset, { id: "ctx_repeated", enabled: !firstEnabled });
      addRuleDocument(dataset, { id: "doc_repeated_source", source, path: ".serai/rules/repeated.md", content: "repeated source rule" });

      expect(ruleContent(dataset, "doc_repeated_source")).toBe(selected ? "repeated source rule" : undefined);
    });
  });

  it("renders .serai/rules documents as bounded project context and redacts secrets", () => {
    const dataset = createDemoDataset();
    const source = addSource(dataset);
    addRuleDocument(dataset, {
      id: "doc_serai_rule",
      source,
      path: ".serai/rules/typescript.md",
      title: "TypeScript Rule",
      content: "Use NodeNext .js import specifiers. Never expose sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx."
    });

    const block = renderContextRuleInjectionBlock({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      task: "work on packages/core/src/harness.ts"
    });

    expect(block?.text).toContain("Project context rules:");
    expect(block?.text).toContain("TypeScript Rule");
    expect(block?.text).toContain("Use NodeNext .js import specifiers");
    expect(block?.text).not.toContain("sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx");
    expect(block?.telemetry).toMatchObject({
      version: CONTEXT_RULE_INJECTION_VERSION,
      candidateCount: expect.any(Number),
      selectedCount: 1,
      rules: [expect.objectContaining({ documentId: "doc_serai_rule", sourceKind: "serai-project-rules", matchReason: "alwaysApply" })]
    });
  });

  it("honors positive and negative glob rules against prompt path hints", () => {
    const dataset = createDemoDataset();
    addRuleDocument(dataset, {
      id: "doc_core_rule",
      path: "rules/core-typescript.md",
      content: "Core source files need direct regression tests.",
      metadata: { contextRule: { globs: ["packages/core/**/*.ts", "!packages/core/test/**"] } }
    });

    const sourceMatch = selectContextRules({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      task: "edit packages/core/src/harness.ts"
    });
    const testMatch = selectContextRules({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      task: "edit packages/core/test/harness.test.ts"
    });

    expect(sourceMatch.rules.map((rule) => rule.documentId)).toContain("doc_core_rule");
    expect(sourceMatch.rules.find((rule) => rule.documentId === "doc_core_rule")?.matchReason).toBe("glob: packages/core/**/*.ts");
    expect(testMatch.rules.map((rule) => rule.documentId)).not.toContain("doc_core_rule");
  });

  it.each([
    ["packages/core/**/*.ts", "packages/core/src/nested/file.ts", true],
    ["packages/core/**/*.ts", "packages/core/file.ts", true],
    ["packages/core/*.ts", "packages/core/src/file.ts", false],
    ["*.ts", "packages/core/src/file.ts", true],
    ["*", "packages/core/src/file.md", true],
    ["**", "packages/core/src/file.md", true],
    ["packages/core/**", "packages/core", true],
    ["packages/core/**", "packages/core-other/file.ts", false],
    ["./packages//core/**/*.ts", "packages\\core\\src\\file.ts", true],
    ["packages/core/**/*.ts", "/packages/core/src/file.ts", true],
    ["packages/core/**/*.ts", "packages/core/src/../file.ts", true],
    ["**/.env*", "packages/core/.env.local", true],
    ["packages/**/file.md", "packages/line\nbreak/file.md", false],
    ["rules/file?.md", "rules/file1.md", true],
    ["rules/file?.md", "rules/file12.md", false],
    ["rules/[draft].md", "rules/[draft].md", true],
    ["rules/[draft].md", "rules/d.md", false],
    // An empty rule glob list keeps the existing metadata default: alwaysApply.
    ["", "packages/core/file.ts", true],
    ["**", "", false]
  ])("preserves rule glob %s against path hint %s (%s)", (pattern, pathHint, expected) => {
    const dataset = createDemoDataset();
    addRuleDocument(dataset, {
      id: "doc_glob_contract", path: "rules/glob-contract.md", content: "Pinned rule matching.",
      metadata: { contextRule: { globs: [pattern] } }
    });
    const selected = selectContextRules({ dataset, workspaceId: "ws_demo", projectId: "proj_serai", pathHints: [pathHint] });
    expect(selected.rules.some((rule) => rule.documentId === "doc_glob_contract")).toBe(expected);
  });

  it("orders project-scoped rules before global rules, then by priority and path", () => {
    const dataset = createDemoDataset();
    addRuleDocument(dataset, {
      id: "doc_global_rule",
      scope: "global",
      path: ".serai/rules/a-global.md",
      content: "Global rule.",
      metadata: { contextRule: { priority: 0 } }
    });
    addRuleDocument(dataset, {
      id: "doc_project_b",
      path: ".serai/rules/b.md",
      content: "Project B rule.",
      metadata: { contextRule: { priority: 20 } }
    });
    addRuleDocument(dataset, {
      id: "doc_project_a",
      path: ".serai/rules/a.md",
      content: "Project A rule.",
      metadata: { contextRule: { priority: 20 } }
    });

    const selected = selectContextRules({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      task: "packages/core/src/harness.ts"
    });

    expect(selected.rules.map((rule) => rule.documentId).slice(0, 3)).toEqual([
      "doc_project_a",
      "doc_project_b",
      "doc_global_rule"
    ]);
  });

  it("skips documents whose URI or indexed real path escapes the owning context source", () => {
    const dataset = createDemoDataset();
    const source = addSource(dataset, {
      metadata: { contextRules: true, rootRealPath: "/repo" },
      rootUri: "file:///repo"
    });
    addRuleDocument(dataset, {
      id: "doc_uri_escape",
      source,
      path: ".serai/rules/leak.md",
      sourceUri: "file:///outside/leak.md",
      content: "Do not inject escaped URI."
    });
    addRuleDocument(dataset, {
      id: "doc_realpath_escape",
      source,
      path: ".serai/rules/realpath.md",
      content: "Do not inject escaped realpath.",
      metadata: { realPath: "/secret/realpath.md" }
    });

    const selected = selectContextRules({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      task: "packages/core/src/harness.ts"
    });

    expect(selected.rules.map((rule) => rule.documentId)).not.toContain("doc_uri_escape");
    expect(selected.rules.map((rule) => rule.documentId)).not.toContain("doc_realpath_escape");
    expect(selected.candidateCount).toBe(0);
  });

  it("changes the source signature when rule content changes", () => {
    const dataset = createDemoDataset();
    const { document } = addRuleDocument(dataset, {
      id: "doc_cache_rule",
      path: ".serai/rules/cache.md",
      content: "Cache v1."
    });
    const first = contextRuleSourceSignature({ dataset, workspaceId: "ws_demo", projectId: "proj_serai" });
    document.contentHash = sha256("Cache v2.");
    document.updatedAt = "2026-05-17T12:01:00.000Z";
    const second = contextRuleSourceSignature({ dataset, workspaceId: "ws_demo", projectId: "proj_serai" });

    expect(second).not.toBe(first);
  });

  it("tokenizes each rendered rule block without re-tokenizing accumulated prefixes", () => {
    const dataset = createDemoDataset();
    for (let index = 0; index < 40; index += 1) {
      addRuleDocument(dataset, {
        id: `doc_incremental_${String(index).padStart(2, "0")}`,
        path: `.serai/rules/incremental-${String(index).padStart(2, "0")}.md`,
        content: `Rule ${index}: ${"bounded context ".repeat(8)}`
      });
    }

    const tokenizer = createRequire(import.meta.url)("gpt-tokenizer/encoding/o200k_base") as {
      countTokens(text: string, options?: { disallowedSpecial?: Set<string> }): number;
    };
    const originalCountTokens = tokenizer.countTokens;
    let tokenizedCharacters = 0;
    const countSpy = vi.spyOn(tokenizer, "countTokens").mockImplementation((text, options) => {
      tokenizedCharacters += text.length;
      return originalCountTokens(text, options);
    });
    let block: ReturnType<typeof renderContextRuleInjectionBlock>;
    let tokenizerCalls = 0;
    try {
      block = renderContextRuleInjectionBlock({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        maxRules: 40,
        tokenCap: 100_000
      });
    } finally {
      tokenizerCalls = countSpy.mock.calls.length;
      countSpy.mockRestore();
    }

    expect(block?.telemetry.selectedCount).toBe(40);
    // One count for the heading, then two per block: the block alone for the decision, and the
    // block with its trailing newline for the running prefix (see the seam note in the renderer).
    expect(tokenizerCalls).toBe(1 + 2 * 40);
    expect(tokenizedCharacters).toBeLessThan((block?.text.length ?? 0) * 2);
  });

  it("preserves byte-identical output at the exact token cap boundary", () => {
    const dataset = createDemoDataset();
    for (let index = 0; index < 8; index += 1) {
      addRuleDocument(dataset, {
        id: `doc_boundary_${index}`,
        path: `.serai/rules/boundary-${index}.md`,
        content: `Boundary rule ${index} with stable content.`
      });
    }
    const full = renderContextRuleInjectionBlock({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      maxRules: 8,
      tokenCap: 100_000
    });
    expect(full).toBeDefined();
    const exactCap = countTokens(full!.text, "mixed");

    const atCap = renderContextRuleInjectionBlock({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      maxRules: 8,
      tokenCap: exactCap
    });
    const belowCap = renderContextRuleInjectionBlock({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      maxRules: 8,
      tokenCap: exactCap - 1
    });

    expect(atCap?.text).toBe(full!.text);
    expect(Buffer.from(atCap!.text)).toEqual(Buffer.from(full!.text));
    expect(belowCap?.text).toBe(full!.text.split("\n-").slice(0, -1).join("\n-"));
  });
  // The incremental count is only an optimization if it can never change what is emitted. This
  // holds the renderer to the definition it replaced — accept a block iff the JOINED text with
  // that block still fits — at every cap that sits on or beside an accept/reject boundary, for
  // rule text chosen to make a block boundary fall inside one tokenizer piece (punctuation runs,
  // trailing whitespace, an empty body, symbols, a body cut at the 500-character limit).
  describe("incremental counting is equivalent to recounting the joined text", () => {
    const HOSTILE_TAILS = [
      "", " ", ".", "...", "!", "!!!", "?!", ":", "::", ";", ",", "-", "--", "---", "=", "==", "===",
      "`", "```", "~~~", ")", "))", ")));", "]", "}]", "});", "\"", "'", "*/", "**", "__", "#", "###",
      "/", "//", "\\", "|", "||", "->", "=>", "<!--", "-->", "%", "$", "&&", "@", "^", "+", "<", ">",
      "…", "—", "•", "→", "✓", "。", "！", "」", "😀", "🔥🔥",
      " .", " -", ". ", ") ", "x\n", "x\t", "x\r\n", "café", "漢字", "1", "42", "3.14", "v1.2.3",
      // Tails whose last tokenizer piece re-merges once a newline follows it: the joined text is
      // one token LONGER than the block and the separator counted apart.
      "\"=>", ";?#", ";]/", "`${", "}^{", "\")->", "\",@\"", "\":{\"", "x`${", "y\"=>", "z;?#", "w}^{"
    ];

    function hostileDataset(): HubDataset {
      const dataset = createDemoDataset();
      HOSTILE_TAILS.forEach((tail, index) => {
        const id = String(index).padStart(3, "0");
        addRuleDocument(dataset, {
          id: `doc_equivalence_${id}`,
          path: `.serai/rules/equivalence-${id}.md`,
          content: index % 9 === 4 ? tail : `Rule ${index} keeps the boundary honest${tail}`
        });
      });
      addRuleDocument(dataset, {
        id: "doc_equivalence_long",
        path: ".serai/rules/equivalence-long.md",
        content: `${"token boundary ".repeat(33)}😀 tail that the 500 character cut removes`
      });
      return dataset;
    }

    function render(dataset: HubDataset, tokenCap: number) {
      return renderContextRuleInjectionBlock({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        maxRules: 500,
        tokenCap
      });
    }

    function assertEquivalentAtEveryBoundary(): { boundaries: number; rules: number } {
      const dataset = hostileDataset();
      const full = render(dataset, Number.MAX_SAFE_INTEGER);
      expect(full).toBeDefined();
      const rules = full!.telemetry.selectedCount;
      expect(rules).toBeGreaterThanOrEqual(HOSTILE_TAILS.length + 1);
      const [heading, ...rest] = full!.text.split("\n- ");
      const blocks = rest.map((block) => `- ${block}`);
      expect(blocks).toHaveLength(rules);
      expect([heading, ...blocks].join("\n")).toBe(full!.text);

      // prefixTokens[k] is the count of the heading plus the first k blocks, joined.
      const prefixTokens = blocks.map((_block, index) =>
        countTokens([heading, ...blocks.slice(0, index + 1)].join("\n"), "mixed")
      );
      const reference = (tokenCap: number): string | undefined => {
        let accepted = 0;
        while (accepted < blocks.length && prefixTokens[accepted]! <= tokenCap) accepted += 1;
        return accepted === 0 ? undefined : [heading, ...blocks.slice(0, accepted)].join("\n");
      };

      const caps = new Set<number>([0, 1, prefixTokens.at(-1)! + 1]);
      for (const tokens of prefixTokens) for (const cap of [tokens - 1, tokens, tokens + 1]) caps.add(cap);
      for (const tokenCap of [...caps].sort((left, right) => left - right)) {
        const rendered = render(dataset, tokenCap);
        const expected = reference(tokenCap);
        expect(rendered?.text, `tokenCap ${tokenCap}`).toBe(expected);
        expect(rendered?.telemetry.selectedCount ?? 0, `tokenCap ${tokenCap}`).toBe(
          expected === undefined ? 0 : expected.split("\n- ").length - 1
        );
      }
      return { boundaries: caps.size, rules };
    }

    it.each([
      ["the default mixed multiplier", undefined],
      ["a multiplier of exactly 1, which leaves no rounding slack", 1],
      ["the largest allowed multiplier", 1.5]
    ])("with the exact tokenizer and %s", (_label, multiplier) => {
      const original = sourceTokenMultipliers.mixed;
      if (multiplier !== undefined) sourceTokenMultipliers.mixed = multiplier;
      try {
        const { boundaries, rules } = assertEquivalentAtEveryBoundary();
        expect(boundaries).toBeGreaterThan(rules);
      } finally {
        sourceTokenMultipliers.mixed = original;
      }
    });

    it("rests on a seam the tokenizer keeps: after the newline, never before it", () => {
      // The renderer adds raw counts across the position right after a block's newline. Pin
      // that this is exact for every hostile tail, and that the tempting split BEFORE the
      // newline is not — so a tokenizer upgrade that moves either fact fails here, by name.
      const raw = (text: string) => countModelTokens({ text, sourceKind: "mixed" }).rawCount;
      const next = "- .serai/rules/next.md | path: .serai/rules/next.md | reason: always | source: document";
      const underCounted: string[] = [];
      for (const tail of HOSTILE_TAILS) {
        for (const lead of ["", "Rule body ", "x"]) {
          // The body is whitespace-collapsed exactly as the renderer does it.
          const block = `- title | path: p | reason: always | source: document\n  ${`${lead}${tail}`.replace(/\s+/g, " ")}`;
          expect(raw(`${block}\n${next}`), JSON.stringify(block)).toBe(raw(`${block}\n`) + raw(next));
          if (raw(`${block}\n${next}`) > raw(block) + raw(`\n${next}`)) underCounted.push(tail);
        }
      }
      expect(underCounted.length).toBeGreaterThan(0);
      expect(new Set(underCounted)).toContain("`${");
    });

    it("with the fallback estimator", () => {
      const original = process.env[TOKENIZER_FAST_ESTIMATE_ENV];
      process.env[TOKENIZER_FAST_ESTIMATE_ENV] = "1";
      try {
        assertEquivalentAtEveryBoundary();
      } finally {
        if (original === undefined) delete process.env[TOKENIZER_FAST_ESTIMATE_ENV];
        else process.env[TOKENIZER_FAST_ESTIMATE_ENV] = original;
      }
    });
  });
});
