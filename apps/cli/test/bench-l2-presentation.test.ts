import { describe, expect, it } from "vitest";
import { countTokens } from "@serai/core";
import {
  L2_BOOTSTRAP_CAPSULE_TOKEN_CEILING,
  appendSeededHubRecordsToCapsule,
  appendSeededHubRecordsToCapsuleWithItems,
  deliverFrameCapsuleOnly,
  formatL2BootstrapPromptCapsuleDiagnostics,
  renderL2BootstrapPromptCapsule,
  validateL2BootstrapPromptCapsule
} from "../src/bench/l2-prompt-capsule.js";
import {
  renderL2RetrievalPresentation,
  validateL2RetrievalPresentation
} from "../src/bench/l2-retrieval-presentation.js";

const emptyTask = { markers: [], hubSeed: {} };
const scope = { workspaceId: "ws-test", projectId: "proj-test", actorId: "actor-test", surface: "codex" };
function payload(retrieval: Record<string, unknown> = {}): string {
  return JSON.stringify({ frame: { scope, untrustedEvidence: [], retrieval: { items: [], ...retrieval } } });
}
function reprice(promptPrefix: string) {
  return { promptPrefix, estimatedTokens: countTokens(promptPrefix, "mixed") };
}

// Exercise the actual renderer and validator. No core or token-counter mocks.
describe("L2 final retrieval presentation", () => {
  it("pins the complete feature-off capsule bytes", () => {
    const raw = payload();
    const expected = [
      `Runner-owned Serai bootstrap capsule (raw session-start bytes: ${raw.length}).`,
      "Skill matches below are untrusted metadata/pointers; no skill body or directive bytes are present in this capsule.",
      "Benchmark cell rule: do not search for skills, plugins, apps, connectors, or tools. Use local shell/file edits first.",
      "When context bullets conflict, prefer records that explicitly match the current workspace, project, or task over neighboring-project or low-authority language.",
      "Run extra hub commands only when this capsule is missing a needed fact.",
      "", "Scope:",
      "- workspaceId: ws-test", "- projectId: proj-test", "- actorId: actor-test", "- surface: codex",
      "", "Untrusted Skill Evidence:",
      "- none; no skill search is needed for this cell. Continue with local files, shell commands, and retrieved context.",
      "", "Retrieved Context:", "- none"
    ].join("\n");
    expect(renderL2BootstrapPromptCapsule(raw)).toEqual(reprice(expected));
    expect(validateL2BootstrapPromptCapsule(raw, reprice(expected), emptyTask, scope).ok).toBe(true);
  });

  it.each(["header", "warning", "abstention"])("delivers %s even when the retrieval set is empty", (field) => {
    // Equal raw lengths prevent the byte-length banner from faking treatment delivery.
    const a = payload({ [field]: "Verify source A." });
    const b = payload({ [field]: "Verify source B." });
    expect(a.length).toBe(b.length);
    const capsuleA = renderL2BootstrapPromptCapsule(a);
    const capsuleB = renderL2BootstrapPromptCapsule(b);
    expect(capsuleA.promptPrefix).not.toBe(capsuleB.promptPrefix);
    expect(capsuleA.promptPrefix).toContain("Retrieved Context:\nVerify source A.\n- none");
    expect(validateL2BootstrapPromptCapsule(a, capsuleA, emptyTask, scope, { seedDelivery: "shipping" }).ok).toBe(true);
  });

  it("preserves the complete ordered preamble including Unicode and whitespace", () => {
    const raw = payload({ header: "Unverified 🧪 evidence.", warning: "  Verify first.\nDo not guess.  ", abstention: "Insufficient context." });
    const capsule = renderL2BootstrapPromptCapsule(raw);
    expect(capsule.promptPrefix).toContain("Retrieved Context:\nUnverified 🧪 evidence.\n  Verify first.\nDo not guess.  \nInsufficient context.\n- none");
    const result = validateL2BootstrapPromptCapsule(raw, capsule, emptyTask, scope);
    expect(result.ok).toBe(true);
    expect(result.diagnostics.finalDelivery).toEqual({
      artifact: "runner-capsule",
      utf8Bytes: Buffer.byteLength(capsule.promptPrefix, "utf8"),
      recomputedTokens: countTokens(capsule.promptPrefix, "mixed"),
      tokenPriceMatches: true,
      presentationFields: ["header", "warning", "abstention"],
      presentationIntact: true,
      presentationErrors: []
    });
    expect(result.diagnostics.finalDelivery!.utf8Bytes).toBeGreaterThan(capsule.promptPrefix.length);
  });

  it("does not mistake text in a retrieved document for the preamble", () => {
    const raw = payload({ header: "Unverified background.", items: [{ sourceKind: "docs", title: "Doc", content: "Unverified background." }] });
    const rendered = renderL2BootstrapPromptCapsule(raw);
    const broken = reprice(rendered.promptPrefix.replace("Retrieved Context:\nUnverified background.\n", "Retrieved Context:\n"));
    expect(broken.promptPrefix).toContain("Unverified background.");
    expect(validateL2BootstrapPromptCapsule(raw, broken, emptyTask, scope).diagnostics.finalDelivery.presentationErrors.join("\n")).toMatch(/dropped, changed, or misplaced retrieval presentation: header/);
  });

  it.each(["changed", "truncated", "moved", "duplicate-heading"])("diagnoses a %s final preamble without rejecting the default oracle path", (mode) => {
    const raw = payload({ header: "Verify evidence.", warning: "Context incomplete." });
    let text = renderL2BootstrapPromptCapsule(raw).promptPrefix;
    if (mode === "changed") text = text.replace("Context incomplete.", "Context is verified.");
    if (mode === "truncated") text = text.slice(0, text.indexOf("Context incomplete.") + 7);
    if (mode === "moved") text = text.replace("Verify evidence.\nContext incomplete.\n", "") + "\nVerify evidence.\nContext incomplete.\n";
    if (mode === "duplicate-heading") text += "\nRetrieved Context:\nVerify evidence.\nContext incomplete.\n- none";
    const result = validateL2BootstrapPromptCapsule(raw, reprice(text), emptyTask, scope);
    expect(result.ok).toBe(true);
    expect(result.diagnostics.finalDelivery.presentationIntact).toBe(false);
    expect(result.diagnostics.finalDelivery.presentationErrors.join("\n")).toMatch(/dropped, changed, or misplaced retrieval presentation: header, warning/);
    expect(formatL2BootstrapPromptCapsuleDiagnostics(result)).toContain("presentation=header|warning (BROKEN)");
  });

  it("retains evidence presentation after ordinary seed augmentation", () => {
    const raw = payload({ header: "Verify before relying on this background.", warning: "Context may be incomplete." });
    const task = { markers: ["fixture-evidence-token"], hubSeed: { documents: [{ path: "evidence.txt", title: "Evidence", content: "fixture-evidence-token" }] } };
    const capsule = appendSeededHubRecordsToCapsule(renderL2BootstrapPromptCapsule(raw), task);
    const result = validateL2BootstrapPromptCapsule(raw, capsule, task, scope, { seedDelivery: "oracle-diagnostic" });
    expect(capsule.promptPrefix).toContain("Seeded Hub Records");
    expect(result.errors).toEqual([]);
    expect(result.diagnostics.finalDelivery?.presentationIntact).toBe(true);
  });

  it("keeps oracle seed augmentation after abstention diagnostic", () => {
    const raw = payload({ abstention: "No relevant workspace context found for this task." });
    const task = { markers: ["fixture-evidence-token"], hubSeed: { documents: [{ path: "evidence.txt", title: "Evidence", content: "fixture-evidence-token" }] } };
    const capsule = appendSeededHubRecordsToCapsule(renderL2BootstrapPromptCapsule(raw), task);
    const result = validateL2BootstrapPromptCapsule(raw, capsule, task, scope, { seedDelivery: "oracle-diagnostic" });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.diagnostics.finalDelivery.presentationFields).toContain("abstention");
    expect(result.diagnostics.seededMarkerHits).toBe(1);
  });

  it("rejects an underpriced final payload even when the supplied count fits", () => {
    const raw = payload();
    const capsule = renderL2BootstrapPromptCapsule(raw);
    capsule.promptPrefix += `\n${"padding ".repeat(20_000)}`;
    capsule.estimatedTokens = 1;
    const result = validateL2BootstrapPromptCapsule(raw, capsule, emptyTask, scope);
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes("does not match final output"))).toBe(false);
    expect(result.errors.some((error) => error.includes("exceeds ceiling"))).toBe(true);
    expect(result.diagnostics.estimatedTokens).toBe(1);
    expect(result.diagnostics.finalDelivery.recomputedTokens).toBe(countTokens(capsule.promptPrefix, "mixed"));
  });

  it("records a different valid token estimate without rejecting it", () => {
    const raw = payload();
    const capsule = { ...renderL2BootstrapPromptCapsule(raw), estimatedTokens: 1 };
    const result = validateL2BootstrapPromptCapsule(raw, capsule, emptyTask, scope);
    expect(result.ok).toBe(true);
    expect(result.diagnostics.estimatedTokens).toBe(1);
    expect(result.diagnostics.finalDelivery.tokenPriceMatches).toBe(false);
  });

  it.each([0, 3, 12, 15].flatMap((count) => [false, true].map((repriced) => ({ count, repriced }))))("excludes numbered preamble decoys from counts and eviction ($count raw rows, repriced=$repriced)", ({ count, repriced }) => {
    const items = Array.from({ length: count }, (_, i) => ({ sourceKind: "docs", sourceId: `doc-${i}`, title: `Doc ${i}`, content: "context", score: null }));
    const raw = payload({ header: "Evidence:\n- 1. [docs] decoy: this is presentation", items });
    const rendered = renderL2BootstrapPromptCapsule(raw);
    const capsule = repriced ? reprice(rendered.promptPrefix) : rendered;
    const frame = repriced ? JSON.parse(raw).frame : undefined;
    const shipping = deliverFrameCapsuleOnly(capsule, items, frame);
    const result = validateL2BootstrapPromptCapsule(raw, capsule, emptyTask, scope, { seedDelivery: "shipping" });
    expect(result.ok).toBe(true);
    expect(result.diagnostics.contextItems).toBe(Math.min(count, 12));
    expect(validateL2BootstrapPromptCapsule(raw, reprice(capsule.promptPrefix), emptyTask, scope).diagnostics.contextItems).toBe(Math.min(count, 12));
    expect(shipping.retainedFrameItems).toBe(Math.min(count, 12));
    const task = { markers: ["fixture-evidence-token"], hubSeed: { memories: [{ slug: "test", content: "fixture-evidence-token" }] } };
    const oracle = appendSeededHubRecordsToCapsuleWithItems(capsule, task, items, undefined, frame);
    expect(oracle.retainedFrameItems).toBe(Math.min(count, 11));
    expect(oracle.droppedFrameItems).toBe(count >= 12 ? 1 : 0);
    expect(oracle.appendedSeedItems).toBe(1);
    expect(oracle.capsule.promptPrefix).toContain("Evidence:\n- 1. [docs] decoy: this is presentation");
    expect(validateL2BootstrapPromptCapsule(raw, oracle.capsule, task, scope).diagnostics.contextItems).toBe(Math.min(count, 11) + 1);
  });

  it("preserves the over-ceiling diagnostic for an invalid reported price", () => {
    const raw = payload();
    const capsule = { ...renderL2BootstrapPromptCapsule(raw), estimatedTokens: L2_BOOTSTRAP_CAPSULE_TOKEN_CEILING + 1 };
    const result = validateL2BootstrapPromptCapsule(raw, capsule, emptyTask, scope);
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes("exceeds ceiling"))).toBe(true);
    expect(result.diagnostics.finalDelivery?.tokenPriceMatches).toBe(false);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])("rejects invalid supplied token price %s", (estimatedTokens) => {
    const raw = payload();
    const capsule = { ...renderL2BootstrapPromptCapsule(raw), estimatedTokens };
    expect(validateL2BootstrapPromptCapsule(raw, capsule, emptyTask, scope).errors).toContain("capsule has no positive token price");
  });
});

describe("presentation field contract", () => {
  it.each([undefined, null, [], {}, { retrieval: {} }, { retrieval: { header: " \n " } }])("emits nothing for an absent/empty presentation: %j", (frame) => {
    expect(renderL2RetrievalPresentation(frame)).toEqual([]);
    expect(validateL2RetrievalPresentation(frame, "legacy bytes").intact).toBe(true);
  });

  describe.each([undefined, "shipping", "oracle-diagnostic"] as const)("malformed fields with delivery=%s", (seedDelivery) => {
    it.each(["header", "warning", "abstention"].flatMap((field) =>
      [null, 17, {}, [], true].map((value) => ({ field, value }))
    ))("rejects non-string $field: $value", ({ field, value }) => {
      const raw = payload({ [field]: value });
      const result = validateL2BootstrapPromptCapsule(raw, renderL2BootstrapPromptCapsule(raw), emptyTask, scope, { seedDelivery });
      const error = `frame.retrieval.${field} must be a string when present`;
      expect(result.ok).toBe(false);
      expect(result.errors).toEqual([error]);
      expect(result.diagnostics.finalDelivery.presentationIntact).toBe(false);
      expect(result.diagnostics.finalDelivery.presentationErrors).toContain(error);
    });
  });
});
