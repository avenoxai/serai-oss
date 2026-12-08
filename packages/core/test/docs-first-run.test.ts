import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { planRuntimeStore, type RuntimeStoreFacts } from "../src/decisions/runtime-store.js";

/**
 * First-run doc gate (gptpro-0916 W-41-5).
 *
 * `docs/QUICKSTART.md` and `README.md` are the two documents a newcomer reads before any
 * code. Both described the durable-store selector wrongly: QUICKSTART led with JSONL
 * although PLAN §3 D3 demoted it to import/export-only, and README compressed a six-step
 * precedence chain into three tiers, omitting the warm mirror and explicit SQLite branches
 * entirely.
 *
 * The documented chain comes from `packages/core/src/store/runtime.ts`, is cross-checked
 * against `StoreBackendKind`, and is tested through the shared runtime planner with
 * competing candidates. The constructor composition can move without changing this contract.
 */

const runtimeSource = readFileSync(
  fileURLToPath(new URL("../src/store/runtime.ts", import.meta.url)),
  "utf8"
);
const backendCapabilitiesSource = readFileSync(
  fileURLToPath(new URL("../src/contracts/backend-capabilities.ts", import.meta.url)),
  "utf8"
);
const quickstart = readFileSync(
  fileURLToPath(new URL("../../../docs/QUICKSTART.md", import.meta.url)),
  "utf8"
);
const readme = readFileSync(fileURLToPath(new URL("../../../README.md", import.meta.url)), "utf8");
const licensePath = fileURLToPath(new URL("../../../LICENSE", import.meta.url));
const license = existsSync(licensePath) ? readFileSync(licensePath, "utf8") : undefined;

/** The store selections `createRuntimeStore` can make, in precedence order. */
export type StoreStep = "demo" | "mirror" | "sqlite" | "supabase" | "jsonl" | "in-memory";

const STEP_KEYWORDS: ReadonlyArray<readonly [StoreStep, RegExp]> = [
  ["demo", /\bdemo\b/i],
  ["mirror", /\bmirror\b/i],
  ["sqlite", /\bsqlite\b/i],
  ["supabase", /\bsupabase\b/i],
  ["jsonl", /\bjsonl\b/i],
  ["in-memory", /\bin-memory\b/i]
];

/** Classify one free-text fragment as exactly one precedence step, or fail closed. */
export function classifyStep(fragment: string): StoreStep {
  const hits = STEP_KEYWORDS.filter(([, pattern]) => pattern.test(fragment)).map(([step]) => step);
  if (hits.length !== 1) {
    throw new Error(
      `cannot classify store precedence fragment ${JSON.stringify(fragment)}: matched ${JSON.stringify(hits)}`
    );
  }
  return hits[0] as StoreStep;
}

/**
 * The precedence chain as `createRuntimeStore`'s own contract states it.
 *
 * The doc comment is the single sentence the function is written to satisfy; the branch
 * order below is asserted to agree with it, so neither half can drift alone.
 */
export function precedenceFromRuntimeContract(source: string): StoreStep[] {
  const marker = "strict persistence precedence:";
  const start = source.indexOf(marker);
  if (start < 0) throw new Error("packages/core/src/store/runtime.ts no longer states a strict persistence precedence.");
  const end = source.indexOf(".", start + marker.length);
  if (end < 0) throw new Error("the persistence-precedence sentence in runtime.ts is unterminated.");
  return source
    .slice(start + marker.length, end)
    .replace(/^\s*\*/gm, " ")
    .split(">")
    .map((fragment) => classifyStep(fragment));
}

/** Exercise actual precedence with lower-priority candidates present, without doing backend I/O. */
export function selectionsFromRuntimePlanner(): StoreStep[] {
  const defaults: RuntimeStoreFacts = {
    demoMode: false, productionMode: false, hasSupabaseRuntime: false, sqliteCreateIfMissing: false
  };
  const candidates: Partial<RuntimeStoreFacts>[] = [
    { storeMode: "mirror", mirrorDir: "/tmp/doc-mirror", storePath: "/tmp/doc-hub", hasSupabaseRuntime: true },
    { storeMode: "sqlite", storePath: "/tmp/doc-hub", hasSupabaseRuntime: true },
    { storePath: "/tmp/doc-hub", hasSupabaseRuntime: true },
    { storePath: "/tmp/doc-hub" },
    {}
  ];
  return candidates.map((facts) => planRuntimeStore({ ...defaults, ...facts }).backend);
}

/** Every backend kind the capability contract admits. */
export function backendKinds(source: string): string[] {
  const match = /export type StoreBackendKind =([^;]+);/.exec(source);
  if (!match) throw new Error("contracts/backend-capabilities.ts no longer exports StoreBackendKind.");
  return [...(match[1] ?? "").matchAll(/"([^"]+)"/g)].map((kind) => kind[1] as string);
}

/** Order the precedence steps a passage names, by first mention. */
export function stepsNamedIn(passage: string): StoreStep[] {
  return STEP_KEYWORDS.map(([step, pattern]) => {
    const found = pattern.exec(passage);
    return { step, at: found?.index ?? -1 };
  })
    .filter((entry) => entry.at >= 0)
    .sort((left, right) => left.at - right.at)
    .map((entry) => entry.step);
}

/** The markdown paragraph that starts at `phrase`, up to the next blank line. */
export function paragraphFrom(markdown: string, phrase: string): string {
  const start = markdown.indexOf(phrase);
  if (start < 0) throw new Error(`document does not contain ${JSON.stringify(phrase)}`);
  const end = markdown.indexOf("\n\n", start);
  return markdown.slice(start, end < 0 ? undefined : end);
}

/** Every line of every fenced code block, in document order. */
export function fencedLines(markdown: string): string[] {
  const lines: string[] = [];
  let inFence = false;
  for (const raw of markdown.split("\n")) {
    if (/^\s*```/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) lines.push(raw.trim());
  }
  return lines;
}

const contractPrecedence = precedenceFromRuntimeContract(runtimeSource);

describe("classifyStep", () => {
  it.each([
    ["demo mode (optionally file-backed)", "demo"],
    [" warm mirror ", "mirror"],
    [" explicit SQLite mode ", "sqlite"],
    [" Supabase service-role runtime ", "supabase"],
    [" JSONL dogfood store ", "jsonl"],
    [" in-memory", "in-memory"]
  ])("classifies %s", (fragment, expected) => {
    expect(classifyStep(fragment)).toBe(expected);
  });

  it.each([
    ["ambiguous fragment", "sqlite or jsonl"],
    ["empty fragment", ""],
    ["unknown backend", "redis"]
  ])("fails closed on an %s", (_label, fragment) => {
    expect(() => classifyStep(fragment)).toThrow(/cannot classify store precedence fragment/);
  });
});

describe("precedenceFromRuntimeContract", () => {
  it("reads the documented chain out of createRuntimeStore's contract", () => {
    expect(contractPrecedence).toEqual(["demo", "mirror", "sqlite", "supabase", "jsonl", "in-memory"]);
  });

  it("throws when the contract sentence is gone", () => {
    expect(() => precedenceFromRuntimeContract("export function createRuntimeStore() {}")).toThrow(
      /no longer states a strict persistence precedence/
    );
  });

  it("agrees with actual selection when lower-priority candidates are configured", () => {
    expect(selectionsFromRuntimePlanner()).toEqual(
      contractPrecedence.filter((step) => step !== "demo")
    );
  });

  it("names every backend kind the capability contract admits", () => {
    for (const kind of backendKinds(backendCapabilitiesSource)) {
      expect(contractPrecedence).toContain(kind as StoreStep);
    }
  });
});

describe("docs/QUICKSTART.md durable-store ordering (W-41-5)", () => {
  it("leads with explicit SQLite, not JSONL", () => {
    const first = fencedLines(quickstart).find((line) => /^export SERAI_STORE_MODE=/.test(line));
    // Red before W-41-5: docs/QUICKSTART.md:31 exported `jsonl` first.
    expect(first).toBe("export SERAI_STORE_MODE=sqlite");
  });

  it("names SERAI_STORE_MODE=sqlite as the thing that selects SQLite", () => {
    expect(quickstart).toMatch(/SERAI_STORE_MODE=sqlite/);
  });

  it("does not claim the selector defaults to SQLite (ledger #16)", () => {
    // A bare SERAI_STORE_PATH still selects JSONL (runtime.ts), so no doc may say
    // SQLite is the default or automatic.
    expect(quickstart).not.toMatch(/sqlite\s+(?:is|as)\s+the\s+default/i);
    expect(quickstart).not.toMatch(/defaults?\s+to\s+sqlite/i);
    expect(readme).not.toMatch(/defaults?\s+to\s+sqlite/i);
  });

  it("still keeps JSONL as a labelled alternative", () => {
    expect(quickstart).toMatch(/SERAI_STORE_MODE=jsonl/);
  });

  it.each([
    ["the first-connect unset of SERAI_SQLITE_CREATE_IF_MISSING", /unset\s+`?SERAI_SQLITE_CREATE_IF_MISSING/],
    ["the disposable external repository", /mktemp -d/],
    ["the external repository's git init", /git init -q/],
    ["the per-surface enrollment token path", /agent\.codex\.json/]
  ])("preserves %s", (_label, pattern) => {
    expect(quickstart).toMatch(pattern);
  });
});

describe("README.md store precedence (W-41-5)", () => {
  const passage = paragraphFrom(readme, "store precedence is");

  it("states the full precedence chain from runtime.ts, in order", () => {
    // Red before W-41-5: README.md:229 named only Supabase -> JSONL -> in-memory,
    // dropping demo, the warm mirror and the explicit SQLite branch.
    expect(stepsNamedIn(passage)).toEqual(contractPrecedence);
  });

  it("names sqlite and mirror wherever it names JSONL", () => {
    const named = stepsNamedIn(passage);
    expect(named).toContain("jsonl");
    expect(named).toContain("sqlite");
    expect(named).toContain("mirror");
  });

  it("points at the selector that owns the order", () => {
    expect(readme).toMatch(/packages\/core\/src\/store\/runtime\.ts/);
  });

  it("offers SQLite before JSONL in the connect-a-real-agent block", () => {
    const connectBlock = readme.slice(readme.indexOf("### Connect a real agent"));
    const sqliteAt = connectBlock.indexOf("SERAI_STORE_MODE=sqlite");
    const jsonlAt = connectBlock.indexOf("store.jsonl");
    expect(sqliteAt).toBeGreaterThan(-1);
    expect(jsonlAt).toBeGreaterThan(-1);
    expect(sqliteAt).toBeLessThan(jsonlAt);
  });
});

/**
 * Bypassed-tree `hub status`.
 *
 * In a bypassed tree the CLI answers `hub status` locally (it prints what is bypassed and exits
 * 0), while every other scoped verb refuses with `repo_unbound`. README once listed status among
 * the refusing verbs, in the one place an operator looks to find out why Serai went quiet. The
 * behaviour itself is pinned in `apps/cli/test/repo-binding.test.ts`; this keeps the two README
 * passages that describe it from drifting back.
 */
describe("README.md bypassed-tree status", () => {
  const sentences = (passage: string): string[] => passage.split(/(?<=[.;])\s+/);
  // One bullet each: `paragraphFrom` runs to the next blank line, which for a list is the whole list.
  const bulletFrom = (phrase: string): string => paragraphFrom(readme, phrase).split("\n")[0]!;
  const bypassBullet = bulletFrom("- A bypassed tree gets");
  const scopeBullet = bulletFrom("- **Scope** comes from");

  it("finds both passages, so the checks below are not vacuous", () => {
    expect(bypassBullet).toContain("`hub status`");
    expect(scopeBullet).toContain("`repo_unbound`");
    expect(scopeBullet).toContain("`hub status`");
  });

  it.each([
    ["the bypass bullet", bypassBullet],
    ["the scope bullet", scopeBullet]
  ])("never has %s say that status refuses", (_label, passage) => {
    const naming = sentences(passage).filter((sentence) => sentence.includes("`hub status`"));
    expect(naming.length).toBeGreaterThan(0);
    for (const sentence of naming) {
      expect(sentence).not.toMatch(/\brefuses?\b/i);
      expect(sentence).not.toContain("`repo_unbound`");
    }
  });

  it("says status reports the bypass, ungoverned, with exit 0", () => {
    const naming = sentences(bypassBullet).filter((sentence) => sentence.includes("`hub status`")).join(" ");
    expect(naming).toMatch(/\breport/);
    expect(naming).toMatch(/exits 0/);
    expect(naming).toMatch(/`governed` is false/);
    expect(naming).toMatch(/`bypassed` binding/);
  });

  it("still says the other scoped verbs, mode included, refuse with repo_unbound", () => {
    const refusing = sentences(bypassBullet).filter((sentence) => /\brefuses?\b/.test(sentence));
    expect(refusing).toHaveLength(1);
    expect(refusing[0]).toContain("`repo_unbound`");
    expect(refusing[0]).toContain("`mode`");
  });
});

/**
 * Legal-surface coherence (gptpro-0916 W-41-6, issue-41 ledger #18).
 *
 * `LICENSE` (Apache-2.0) has been committed since `e5a514d0f`, while `README.md:381`
 * still told every reader the project was "all rights reserved ... pending a license
 * decision". A committed grant beside a committed denial of that grant is the one
 * contradiction a downstream reader cannot resolve for themselves.
 */
describe("legal surface coherence (W-41-6)", () => {
  it("ships a LICENSE file", () => {
    expect(license).toBeTypeOf("string");
  });

  it("LICENSE is the Apache License, Version 2.0", () => {
    expect(license).toMatch(/Apache License/);
    expect(license).toMatch(/Version 2\.0/);
  });

  it("README does not claim all rights reserved while LICENSE grants them", () => {
    // Red before W-41-6: README.md:381.
    expect(license).toBeTypeOf("string");
    expect(readme).not.toMatch(/all rights reserved/i);
  });

  it("README names the licence and links the file", () => {
    const status = paragraphFrom(readme, "## Status & license");
    const tail = readme.slice(readme.indexOf("## Status & license"));
    expect(status.length).toBeGreaterThan(0);
    expect(tail).toMatch(/Apache[- ]2\.0|Apache License, Version 2\.0/);
    expect(tail).toMatch(/\(LICENSE\)/);
  });

  it("README no longer defers the licence decision", () => {
    expect(readme).not.toMatch(/pending a licen[sc]e decision/i);
    expect(readme).not.toMatch(/no open-source licen[sc]e has been published/i);
  });

  it("LICENSE carries the instructional APPENDIX from the official text", () => {
    // Red before W-41-6: `grep -c APPENDIX LICENSE` was 0. The appendix is the public,
    // rightsholder-free half of the canonical file; restoring it does not touch D-1.
    expect(license).toMatch(/APPENDIX: How to apply the Apache License to your work\./);
    expect(license).toMatch(/boilerplate notice/);
    expect(license).toMatch(/http:\/\/www\.apache\.org\/licenses\/LICENSE-2\.0/);
  });

  it("the APPENDIX keeps the official bracketed placeholders, not an invented holder", () => {
    // docs/PUBLIC_EXPORT.md:7 — rightsholder identities come from approved project
    // information and are never inferred. The appendix template must stay a template.
    expect(license).toMatch(/Copyright \[yyyy\] \[name of copyright owner\]/);
  });

  // BLOCKED on decision D-1 (verify-41.md §5): the named rightsholder and the NOTICE
  // body are operator-owned and must never be inferred from the operator profile. Once
  // D-1 lands, this asserts a real `Copyright <year> <holder>` grant line at the TOP of
  // LICENSE — distinct from the appendix template placeholder above — plus a NOTICE file.
  it.todo("LICENSE declares a real copyright holder and a NOTICE ships beside it (D-1)");
});
