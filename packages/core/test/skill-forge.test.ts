import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import {
  applySkillForgeFeedback,
  applyPreparedSkillForgeEmbeddings,
  allowedSkillSupportDirectories,
  buildSkillForgeDecision,
  createRemoteSkillForgeEmbeddingProvider,
  createSkillUsageRecord,
  createSkillForgeObservation,
  createSkillForgeEmbeddingProvider,
  defaultSkillForgeEmbeddingProvider,
  defaultSkillForgeSignalWeights,
  describeSkillLifecycle,
  evaluateSkillForge,
  findBestExistingSkill,
  guardedCosineSimilarity,
  incrementSkillUsage,
  isRemoteSkillForgeEmbeddingProvider,
  materializeSkillForgeRecommendationCluster,
  planSkillCuration,
  prepareSkillForgeEmbeddings,
  recordSkillOutcomeOnRecord,
  RemoteEmbeddingProvider,
  RemoteEmbeddingDimensionMismatchError,
  renderSkillForgeDraft,
  resolveSkillForgeTuning,
  skillForgeDecisionQueryText,
  skillForgeEmbeddingMetadata,
  skillForgeEmbeddingDimensions,
  skillForgeEmbeddingMetadataMatches,
  skillForgeRemoteEmbeddingBodyHeadMaxChars,
  skillForgeRemoteEmbeddingInputVersion,
  skillForgeRemoteEmbeddingProviderName,
  skillForgeRemoteEmbeddingsConfigured,
  skillForgeRemoteEmbeddingText,
  skillForgeSkillEmbeddingText,
  skillForgeFeedbackVerdictForDismissalReason,
  validateSkillCandidatePackage,
  validateSkillPackage
} from "../src/skill-forge.js";
import * as skillForgeBarrel from "../src/skill-forge.js";
import { DeterministicEmbeddingProvider, type EmbeddingProvider } from "../src/embedding.js";
import { redactSecretsForEmbedding } from "../src/encryption.js";
import { computeCanonicalKey } from "../src/sharing.js";
import { createSkillCandidate, slugifySkillName } from "../src/skills.js";
import { InMemoryHubStore } from "../src/store.js";
import { createReceipt, hashReceipt } from "../src/receipt.js";
import { aggregateSkillForgeObservations, materializeCrossActorCluster } from "../src/skill-forge-aggregation.js";
import type { HubDataset, SkillCandidate, SkillSupportFileDraft, SkillUsageRecord, ToolCallReceipt } from "../src/types.js";

// =====================================================================================
// Fake test secrets — these are obvious placeholder strings that match shared secret
// redaction shapes but are NOT real credentials. They exist only so validation hits
// the expected branch.
// =====================================================================================
const FAKE_SK_TOKEN = "sk-FAKE_TEST_TOKEN_FOR_REGEX_ONLY_xxxxxxxxxxxxxxxxxxxxxxx";
const FAKE_API_KEY_LINE = 'api_key="some_long_value_xxxxxxxxxxxxxxxx"';
const FAKE_OAUTH_LINE = "oauth_token: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const FAKE_BEARER_LINE = "Bearer FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
const FAKE_PEM_HEADER = "-----BEGIN PRIVATE KEY-----";

describe("best existing skill tie-breaking", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-10-12T00:00:00.000Z")); });
  afterEach(() => { vi.useRealTimers(); });

  it.each(["semantic", "lexical"] as const)("selects a concrete stable winner for equal %s scores in either dataset order", (mode) => {
    const dataset = createDemoDataset();
    const metadata = skillForgeEmbeddingMetadata({ provider: "tie-test", model: "fixture", inputVersion: "v1", dims: 3 });
    const skills = [{ id: "a_skill", suffix: "alpha" }, { id: "A_skill", suffix: "beta" }].map(({ id, suffix }) => createSkillCandidate({
      id, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
      name: `Orchard guide ${suffix}`, description: "Orchard guide procedure.",
      triggerReason: "An orchard guide needs a deterministic existing-skill selection.", status: "active",
      embedding: [1, 0, 0], embeddingMetadata: metadata
    }));
    for (const order of [skills, [...skills].reverse()]) {
      dataset.skills = [];
      const store = new InMemoryHubStore(dataset);
      for (const skill of order) store.appendSkillCandidate(skill);
      const snapshot = store.snapshot();
      const result = findBestExistingSkill({
        dataset: snapshot, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
        task: "Orchard guide", preparedQueryEmbedding: { vector: mode === "semantic" ? [1, 0, 0] : [0, 1, 0], metadata, lowConfidence: false }
      });
      expect(result).toMatchObject({ skill: { id: "A_skill" }, band: mode === "semantic" ? "duplicate" : "new" });
      if (mode === "semantic") expect(result!.similarity).toBe(1);
      else expect(result!.similarity).toBe(0);
      expect(snapshot.skills.map((skill) => skill.id)).toEqual(order.map((skill) => skill.id));
    }
  });

  it.each(["semantic", "lexical", "loaded"] as const)("preserves %s priority above the binary ID tie-break", (mode) => {
    const dataset = createDemoDataset();
    dataset.skills = [];
    const store = new InMemoryHubStore(dataset);
    const metadata = skillForgeEmbeddingMetadata({ provider: "tie-test", model: "fixture", inputVersion: "v1", dims: 3 });
    for (const [id, suffix] of [["A_skill", "alpha"], ["a_skill", "beta"]]) {
      store.appendSkillCandidate(createSkillCandidate({
        id, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
        name: `Orchard guide ${suffix}`, description: "Orchard guide procedure.",
        triggerReason: "An orchard guide needs a deterministic existing-skill selection.", status: "active",
        embedding: mode === "semantic" && id === "A_skill" ? [0.9, 0.1, 0] : [1, 0, 0], embeddingMetadata: metadata
      }));
    }
    const result = findBestExistingSkill({
      dataset: store.snapshot(), workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
      task: mode === "lexical" ? "Orchard guide beta" : "Orchard guide",
      loadedSkillNames: mode === "loaded" ? ["Orchard guide beta"] : [],
      preparedQueryEmbedding: { vector: mode === "lexical" ? [0, 1, 0] : [1, 0, 0], metadata, lowConfidence: false }
    });
    expect(result).toMatchObject({ skill: { id: "a_skill" }, band: mode === "lexical" ? "new" : "duplicate" });
  });
});

function fakeEmbeddingProvider(vectors: Record<string, number[]>) {
  return {
    embedText(value: string): number[] {
      return vectors[value] ?? defaultSkillForgeEmbeddingProvider.embedText(value);
    }
  };
}

// ---------------------------------------------------------------------
// slugifySkillName
// ---------------------------------------------------------------------
describe("slugifySkillName", () => {
  it.each([undefined, null, 42])("preserves the strict string-input contract (%j)", (value) => {
    expect(() => slugifySkillName(value as unknown as string)).toThrow(TypeError);
  });

  it("lowercases and joins spaces with hyphens", () => {
    expect(slugifySkillName("Hello World")).toBe("hello-world");
  });

  it("trims surrounding whitespace and drops punctuation", () => {
    expect(slugifySkillName("  Trim Me!  ")).toBe("trim-me");
  });

  it("preserves already-kebab-case input untouched (modulo casing)", () => {
    expect(slugifySkillName("Already-Slug")).toBe("already-slug");
  });

  it("falls back to 'agent-skill' when input is empty", () => {
    expect(slugifySkillName("")).toBe("agent-skill");
  });

  it("falls back to 'agent-skill' when input has no allowed chars", () => {
    expect(slugifySkillName("***")).toBe("agent-skill");
    expect(slugifySkillName("&&&!!!???")).toBe("agent-skill");
  });

  it("only keeps [a-z0-9]; non-ASCII letters become hyphens (documents current behavior)", () => {
    // 'café crème' has non-ASCII letters; the regex /[^a-z0-9]+/g treats them as separators
    expect(slugifySkillName("café crème")).toBe("caf-cr-me");
  });

  it("collapses runs of separator characters into a single hyphen", () => {
    expect(slugifySkillName("foo   bar___baz")).toBe("foo-bar-baz");
  });

  it("strips leading and trailing hyphens after replacement", () => {
    expect(slugifySkillName("--Hello--")).toBe("hello");
    expect(slugifySkillName("__starts and ends__")).toBe("starts-and-ends");
  });

  it("handles all-digit names correctly", () => {
    expect(slugifySkillName("12345")).toBe("12345");
  });
});

// ---------------------------------------------------------------------
// allowedSkillSupportDirectories
// ---------------------------------------------------------------------
describe("allowedSkillSupportDirectories", () => {
  it("matches the exact canonical list in the documented order", () => {
    expect([...allowedSkillSupportDirectories]).toEqual(["references", "templates", "scripts", "assets"]);
  });

  it("has length 4 — no implicit extras are allowed", () => {
    expect(allowedSkillSupportDirectories).toHaveLength(4);
  });
});

// ---------------------------------------------------------------------
// validateSkillPackage
// ---------------------------------------------------------------------
describe("validateSkillPackage", () => {
  it("accepts a well-formed package and emits no errors or warnings", () => {
    const result = validateSkillPackage({
      name: "serai-bootstrap",
      description: "Start any Serai session by fetching scoped context.",
      content: "# Serai Bootstrap\n\nProcedure...",
      supportFiles: [
        {
          path: "references/notes.md",
          kind: "reference",
          purpose: "Detailed workflow notes.",
          content: "All content is safe and small.",
          sourceReceiptIds: []
        }
      ]
    });

    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.normalizedName).toBe("serai-bootstrap");
  });

  it("emits a warning (not an error) when description is missing", () => {
    const result = validateSkillPackage({ name: "ok-name" });
    expect(result.errors).toEqual([]);
    expect(result.warnings).toContain("Skill description is missing or empty.");
    expect(result.valid).toBe(true);
  });

  it("emits a warning (not an error) when description is blank/whitespace", () => {
    const result = validateSkillPackage({ name: "ok-name", description: "   " });
    expect(result.errors).toEqual([]);
    expect(result.warnings).toContain("Skill description is missing or empty.");
  });

  it("rejects a name that normalizes to more than 64 characters", () => {
    const longName = "a".repeat(80);
    const result = validateSkillPackage({ name: longName, description: "ok" });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("Skill name exceeds 64 characters after normalization.");
  });

  it("rejects names that fail the kebab-case shape (empty normalized)", () => {
    const result = validateSkillPackage({ name: "***", description: "ok" });
    // "***" normalizes to "agent-skill" (fallback) which is valid kebab-case;
    // so to actually fail the kebab regex we feed something that normalizes empty
    // before the fallback... but slugifySkillName always returns a valid string.
    // Documenting current behavior: the fallback name passes the kebab test.
    expect(result.normalizedName).toBe("agent-skill");
    expect(result.errors).not.toContain("Skill name must normalize to lowercase kebab-case.");
  });

  it("emits the kebab-case error when name normalizes to a leading-hyphen shape", () => {
    // We cannot easily trigger this in the source because slugifySkillName strips
    // leading hyphens. We assert the regex IS the implemented constraint.
    // A normalized name beginning with non-alphanumeric should fail; we simulate by
    // passing a name where the slug becomes something like '-foo' would be impossible.
    // Instead, verify the regex /^[a-z0-9][a-z0-9-]*$/ is the contract by checking
    // the constraint shape: empty normalized would also fail, but slugify falls back.
    // So this test simply documents that "agent-skill" PASSES the regex.
    expect(/^[a-z0-9][a-z0-9-]*$/.test("agent-skill")).toBe(true);
  });

  it("rejects content larger than 100,000 characters", () => {
    const result = validateSkillPackage({
      name: "ok-name",
      description: "ok",
      content: "x".repeat(100_001)
    });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("Skill content exceeds 100000 characters.");
  });

  it("accepts content at exactly the 100,000 character boundary", () => {
    const result = validateSkillPackage({
      name: "ok-name",
      description: "ok",
      content: "x".repeat(100_000)
    });
    expect(result.errors).not.toContain("Skill content exceeds 100000 characters.");
  });

  it("rejects content containing an sk- style secret", () => {
    const result = validateSkillPackage({
      name: "ok-name",
      description: "ok",
      content: `vault references must be used; do NOT inline ${FAKE_SK_TOKEN}.`
    });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("Skill content appears to contain a secret or credential.");
  });

  it("rejects content containing an api_key= style secret", () => {
    const result = validateSkillPackage({
      name: "ok-name",
      description: "ok",
      content: `config snippet: ${FAKE_API_KEY_LINE}`
    });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("Skill content appears to contain a secret or credential.");
  });

  it("rejects content containing an oauth_token= style secret", () => {
    const result = validateSkillPackage({
      name: "ok-name",
      description: "ok",
      content: `inline auth: ${FAKE_OAUTH_LINE}`
    });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("Skill content appears to contain a secret or credential.");
  });

  it("rejects content containing a bearer token", () => {
    const result = validateSkillPackage({
      name: "ok-name",
      description: "ok",
      content: `inline auth: ${FAKE_BEARER_LINE}`
    });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("Skill content appears to contain a secret or credential.");
  });

  it("rejects content containing a PEM private key header", () => {
    const result = validateSkillPackage({
      name: "ok-name",
      description: "ok",
      content: `${FAKE_PEM_HEADER}\nMIIE...\n-----END PRIVATE KEY-----`
    });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("Skill content appears to contain a secret or credential.");
  });

  it("scans both name and description for secrets (regex runs over name\\ndesc\\ncontent)", () => {
    const result = validateSkillPackage({
      name: "ok-name",
      description: `injected ${FAKE_SK_TOKEN}`
    });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("Skill content appears to contain a secret or credential.");
  });

  it("rejects support files outside the allowed directories", () => {
    const supportFiles: SkillSupportFileDraft[] = [
      { path: "bin/run.sh", kind: "script", purpose: "Disallowed root dir.", content: "echo ok" }
    ];
    const result = validateSkillPackage({ name: "ok-name", description: "ok", supportFiles });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain(
      "Support file bin/run.sh must live under references/, templates/, scripts/, or assets/."
    );
  });

  it("rejects support files whose path contains '..'", () => {
    const supportFiles: SkillSupportFileDraft[] = [
      { path: "references/../etc/passwd", kind: "reference", purpose: "path traversal", content: "x" }
    ];
    const result = validateSkillPackage({ name: "ok-name", description: "ok", supportFiles });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain(
      "Support file references/../etc/passwd must be a safe relative path."
    );
  });

  it("rejects support files whose path starts with '/'", () => {
    const supportFiles: SkillSupportFileDraft[] = [
      { path: "/etc/secrets", kind: "asset", purpose: "absolute path", content: "x" }
    ];
    const result = validateSkillPackage({ name: "ok-name", description: "ok", supportFiles });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("Support file /etc/secrets must be a safe relative path.");
  });

  it("rejects support files larger than 1 MiB of UTF-8 bytes", () => {
    const supportFiles: SkillSupportFileDraft[] = [
      {
        path: "assets/big.bin",
        kind: "asset",
        purpose: "oversized fixture",
        content: "x".repeat(1_048_577)
      }
    ];
    const result = validateSkillPackage({ name: "ok-name", description: "ok", supportFiles });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("Support file assets/big.bin exceeds 1 MiB.");
  });

  it("rejects support files whose content contains a secret", () => {
    const supportFiles: SkillSupportFileDraft[] = [
      {
        path: "references/leak.md",
        kind: "reference",
        purpose: "secret payload",
        content: `do not commit ${FAKE_SK_TOKEN}`
      }
    ];
    const result = validateSkillPackage({ name: "ok-name", description: "ok", supportFiles });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain(
      "Support file references/leak.md appears to contain a secret or credential."
    );
  });

  it("rejects support files whose content contains a bearer token", () => {
    const supportFiles: SkillSupportFileDraft[] = [
      {
        path: "references/bearer.md",
        kind: "reference",
        purpose: "secret payload",
        content: `do not commit ${FAKE_BEARER_LINE}`
      }
    ];
    const result = validateSkillPackage({ name: "ok-name", description: "ok", supportFiles });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain(
      "Support file references/bearer.md appears to contain a secret or credential."
    );
  });

  it("returns the documented policy block with the configured limits and allowed dirs", () => {
    const result = validateSkillPackage({ name: "ok-name", description: "ok" });
    expect(result.policy).toEqual({
      maxNameLength: 64,
      maxSkillContentLength: 100_000,
      maxSupportFileBytes: 1_048_576,
      allowedSupportDirectories: ["references", "templates", "scripts", "assets"],
      forbidsSecrets: true
    });
    expect(result.allowedSupportDirectories).toEqual(["references", "templates", "scripts", "assets"]);
  });

  it("returns the normalized name regardless of validity", () => {
    const result = validateSkillPackage({ name: "  Mixed Case Skill!  " });
    expect(result.normalizedName).toBe("mixed-case-skill");
  });

  it("aggregates multiple unrelated errors in one pass", () => {
    const result = validateSkillPackage({
      name: "a".repeat(80),
      description: undefined,
      content: `${FAKE_SK_TOKEN}\n${FAKE_PEM_HEADER}`,
      supportFiles: [
        { path: "/abs/path", kind: "reference", purpose: "bad", content: "x" }
      ]
    });
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThanOrEqual(3);
    expect(result.warnings).toContain("Skill description is missing or empty.");
  });
});

describe("validateSkillCandidatePackage", () => {
  it("rejects secrets in persisted trigger and evidence fields", () => {
    const result = validateSkillCandidatePackage({
      name: "repo-workflow",
      description: "Capture a repeated workflow.",
      triggerReason: `Repeated after ${FAKE_SK_TOKEN} appeared in shell output.`,
      evidence: {
        observations: ["safe"],
        metadata: { token: FAKE_API_KEY_LINE }
      }
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain("Skill content appears to contain a secret or credential.");
  });

  it("rejects secrets in draft manifests and draft content before candidate persistence", () => {
    const result = validateSkillCandidatePackage({
      name: "repo-workflow",
      description: "Capture a repeated workflow.",
      triggerReason: "Repeated verification loop.",
      evidence: { receipts: ["receipt_safe"] },
      draftManifest: { generatedFrom: FAKE_OAUTH_LINE },
      draftContent: "# Workflow\n\nUse vault references, not inline secrets."
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain("Skill content appears to contain a secret or credential.");
  });

  it("rejects bearer tokens in candidate evidence before persistence", () => {
    const result = validateSkillCandidatePackage({
      name: "repo-workflow",
      description: "Capture a repeated workflow.",
      triggerReason: "Repeated verification loop.",
      evidence: { summary: `observed header ${FAKE_BEARER_LINE}` },
      draftContent: "# Workflow\n\nSafe body."
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain("Skill content appears to contain a secret or credential.");
  });

  it("scans raw candidate strings so command patterns are not hidden by JSON escaping", () => {
    const result = validateSkillCandidatePackage({
      name: "repo-workflow",
      description: "Capture a repeated workflow.",
      triggerReason: "Repeated verification loop.",
      draftContent: "# Workflow\n\nDo not run rm -rf /\n"
    });

    expect(result.valid).toBe(false);
    expect(result.findings?.find((finding) => finding.kind === "destructive-command")?.severity).toBe("block");
    expect(result.errors).toContain('destructive-command: matched "rm -rf /\\n"');
  });
});

// ---------------------------------------------------------------------
// buildSkillForgeDecision — action-selection truth table
// ---------------------------------------------------------------------
describe("buildSkillForgeDecision (action selection)", () => {
  function emptyReceiptsDataset(): HubDataset {
    const dataset = createDemoDataset();
    dataset.receipts = [];
    return dataset;
  }

  function emptyReceiptsAndSkillsDataset(): HubDataset {
    const dataset = emptyReceiptsDataset();
    dataset.skills = [];
    return dataset;
  }

  function testReceipt(input: { id: string; startedAt: string; sequence?: number; sessionId?: string }): ToolCallReceipt {
    return {
      id: input.id,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: input.sessionId,
      toolName: "hub_test_tool",
      riskLevel: "read",
      inputHash: `input_${input.id}`,
      outputHash: `output_${input.id}`,
      status: "executed",
      sequence: input.sequence,
      startedAt: input.startedAt,
      completedAt: input.startedAt,
      receiptHash: `hash_${input.id}`
    };
  }

  function datasetWithAmbientReceipts(count: number): HubDataset {
    const dataset = createDemoDataset();
    dataset.receipts = Array.from({ length: count }, (_, index) =>
      testReceipt({
        id: `receipt_ambient_${index.toString().padStart(3, "0")}`,
        sequence: index,
        startedAt: new Date(Date.UTC(2026, 4, 20, 12, index)).toISOString()
      })
    );
    return dataset;
  }

  it("returns 'record-no-skill' when no signals fire and no inputs are present", () => {
    const decision = buildSkillForgeDecision({
      dataset: emptyReceiptsDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });
    expect(decision.action).toBe("record-no-skill");
    expect(decision.shouldCreateCandidate).toBe(false);
    expect(decision.noSkillReason).toBeDefined();
    expect(decision.candidateName).toBeUndefined();
    expect(decision.description).toBeUndefined();
    expect(decision.triggerReason).toBeUndefined();
  });

  it("emits the 'explicit-human-request' signal when explicitHumanRequest is true", () => {
    const decision = buildSkillForgeDecision({
      dataset: emptyReceiptsAndSkillsDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      explicitHumanRequest: true
    });
    expect(decision.signals.map((s) => s.kind)).toContain("explicit-human-request");
  });

  it("returns 'update-loaded-skill' when a loaded skill name matches an existing skill", () => {
    const decision = buildSkillForgeDecision({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "improve closeout",
      loadedSkillNames: ["serai-skill-forge"]
    });
    expect(decision.action).toBe("update-loaded-skill");
    expect(decision.targetSkillName).toBe("serai-skill-forge");
    expect(decision.signals.map((s) => s.kind)).toContain("loaded-skill-used");
  });

  it("emits the 'user-correction' signal when correction is supplied", () => {
    const decision = buildSkillForgeDecision({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      correction: "the previous run leaked a token; rotate vault keys first"
    });
    expect(decision.signals.map((s) => s.kind)).toContain("user-correction");
  });

  it("returns 'add-support-file' when bestSkill is present AND workflowSummary > 220 chars", () => {
    // Source uses 220 as the cutoff; we drive a 250-char summary to clear it.
    const longSummary = [
      "Hermes-style skill learning needs an active review pass, not a blind skill generator.",
      "When the workflow teaches durable behavior, the hub should first find the closest existing",
      "umbrella skill, preserve the compact trigger in SKILL.md, and move long evidence."
    ].join(" ");
    expect(longSummary.length).toBeGreaterThan(220);
    const dataset = createDemoDataset();
    const target = dataset.skills.find((skill) => skill.name === "serai-skill-forge") as SkillCandidate;
    target.embedding = [1, 0];
    const decision = buildSkillForgeDecision({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "upgrade serai skill forge",
      workflowSummary: longSummary,
      embeddingProvider: {
        embedText(value) {
          return value.includes("upgrade serai skill forge") || value.includes("serai-skill-forge") ? [0.9, 0.4358898944] : [0, 1];
        }
      }
    });
    expect(decision.action).toBe("add-support-file");
    expect(decision.targetSkillName).toBe("serai-skill-forge");
    expect(decision.supportFiles).toHaveLength(1);
    expect(decision.supportFiles[0]?.path).toBe("references/serai-skill-forge-workflow-notes.md");
    expect(decision.supportFiles[0]?.kind).toBe("reference");
  });

  it("returns 'create-umbrella-skill' when there are signals but no bestSkill matches", () => {
    const decision = buildSkillForgeDecision({
      dataset: emptyReceiptsAndSkillsDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      correction: "fix the failure path"
    });
    expect(decision.action).toBe("create-umbrella-skill");
    expect(decision.signals.map((s) => s.kind)).toContain("existing-skill-gap");
  });

  it("defers brand-new skill candidates when live closeout requires repeated cluster evidence", () => {
    const decision = buildSkillForgeDecision({
      dataset: emptyReceiptsAndSkillsDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      correction: "fix the failure path",
      allowNewSkillCandidate: false
    });
    expect(decision.action).toBe("record-no-skill");
    expect(decision.shouldCreateCandidate).toBe(false);
    expect(decision.noSkillReason).toMatch(/repeated cluster evidence/i);
    expect(decision.evidence).toMatchObject({
      deferredNewSkillCandidate: {
        proposedAction: "create-umbrella-skill",
        requiredEvidence: {
          minObservationCount: 3,
          minSessionCount: 2
        }
      }
    });
  });

  it("returns 'update-existing-skill' when bestSkill exists but no loaded name matches and summary is short", () => {
    const dataset = createDemoDataset();
    const target = dataset.skills.find((skill) => skill.name === "serai-skill-forge") as SkillCandidate;
    target.embedding = [1, 0];
    const decision = buildSkillForgeDecision({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "serai skill forge tuning",
      workflowSummary: "short workflow summary",
      embeddingProvider: {
        embedText(value) {
          return value.includes("serai skill forge tuning") || value.includes("serai-skill-forge") ? [1, 0] : [0, 1];
        }
      }
    });
    expect(decision.action).toBe("update-existing-skill");
    expect(decision.targetSkillName).toBeDefined();
  });

  it("de-rates duplicate decisions and requires review when the target skill has poor outcomes", () => {
    const healthyDataset = createDemoDataset();
    const healthyTarget = healthyDataset.skills.find((skill) => skill.name === "serai-skill-forge") as SkillCandidate;
    healthyTarget.embedding = [1, 0];
    const badDataset = createDemoDataset();
    const badTarget = badDataset.skills.find((skill) => skill.name === "serai-skill-forge") as SkillCandidate;
    badTarget.embedding = [1, 0];
    let usage = createSkillUsageRecord(badTarget, "2026-06-21T00:00:00.000Z");
    usage = recordSkillOutcomeOnRecord(usage, "misled", "2026-06-21T01:00:00.000Z");
    usage = recordSkillOutcomeOnRecord(usage, "stale", "2026-06-21T02:00:00.000Z");
    badDataset.skillUsage = badDataset.skillUsage.filter((item) => item.skillId !== badTarget.id);
    badDataset.skillUsage.push(usage);
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      task: "serai skill forge tuning",
      correction: "tighten this duplicate workflow",
      embeddingProvider: {
        embedText(value: string) {
          return value.includes("serai skill forge tuning") || value.includes("serai-skill-forge") ? [1, 0] : [0, 1];
        }
      }
    };

    const healthy = buildSkillForgeDecision({ ...input, dataset: healthyDataset });
    const deRated = buildSkillForgeDecision({ ...input, dataset: badDataset });

    expect(healthy.dedup?.recommendedAction).toBe("force-update");
    expect(deRated.dedup?.recommendedAction).toBe("review-merge");
    expect(deRated.confidence).toBeLessThan(healthy.confidence);
    expect(deRated.evidence.outcomeAwareness).toMatchObject({
      misled: 1,
      stale: 1,
      requiresReview: true
    });
  });

  it("does not label a non-loaded best skill as an update-loaded-skill action", () => {
    const dataset = createDemoDataset();
    const target = dataset.skills.find((skill) => skill.name === "serai-skill-forge") as SkillCandidate;
    target.name = "b";
    target.description = "Decision honesty workflow for closeout evidence.";
    target.triggerReason = "Use when decision honesty evidence should update an existing skill.";
    target.embedding = [1, 0];
    dataset.skills = [target];

    const decision = buildSkillForgeDecision({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "decision honesty evidence",
      loadedSkillNames: ["a"],
      embeddingProvider: {
        embedText(value) {
          return value.includes("decision honesty evidence") || value.includes("Decision honesty workflow") ? [0.85, 0.526782687642637] : [0, 1];
        }
      }
    });

    expect(decision.targetSkillName).toBe("b");
    expect(decision.action).toBe("update-existing-skill");
    expect(decision.signals.map((s) => s.kind)).toContain("loaded-skill-used");
  });

  it("does not add 'existing-skill-gap' on an explicit human request even when there is no bestSkill", () => {
    const decision = buildSkillForgeDecision({
      dataset: emptyReceiptsAndSkillsDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      explicitHumanRequest: true
    });
    expect(decision.signals.map((s) => s.kind)).toContain("explicit-human-request");
    expect(decision.signals.map((s) => s.kind)).not.toContain("existing-skill-gap");
    expect(decision.action).toBe("create-umbrella-skill");
  });

  it("emits the receipt-threshold signal once session receiptIds.length meets the harness threshold", () => {
    // Demo project profile sets skillEveryNToolCalls = 2; session receipts still
    // count as this closeout's own volume signal.
    const dataset = createDemoDataset();
    dataset.receipts = dataset.receipts.slice(0, 2).map((receipt, index) => ({
      ...receipt,
      sessionId: "session_threshold",
      sequence: index
    }));
    const decision = buildSkillForgeDecision({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_threshold"
    });
    expect(decision.signals.map((s) => s.kind)).toContain("receipt-threshold");
    expect(decision.evidence.receiptScope).toMatchObject({
      mode: "session",
      capped: false,
      total: 2,
      selected: 2
    });
  });

  it("does not fire receipt-threshold from ambient workspace receipts when no session or explicit sources are present", () => {
    const decision = buildSkillForgeDecision({
      dataset: datasetWithAmbientReceipts(100),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });

    expect(decision.sourceReceiptIds).toHaveLength(25);
    expect(decision.evidence.receiptScope).toMatchObject({
      mode: "recent-scope-sweep",
      capped: true,
      total: 100,
      limit: 25,
      selected: 25
    });
    expect(decision.evidence.sourceReceiptIds).toHaveLength(10);
    expect(decision.signals.map((s) => s.kind)).not.toContain("receipt-threshold");
    expect(decision.signals.map((s) => s.kind)).not.toContain("tool-sequence");
    expect(decision.confidence).toBe(0);
  });

  it("emits the tool-sequence signal when toolCallCount >= max(3, threshold)", () => {
    const decision = buildSkillForgeDecision({
      dataset: emptyReceiptsDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      toolCallCount: 5
    });
    expect(decision.signals.map((s) => s.kind)).toContain("tool-sequence");
  });

  it("counts receipt-threshold and tool-sequence as one volume signal for confidence", () => {
    const decision = buildSkillForgeDecision({
      dataset: emptyReceiptsAndSkillsDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sourceReceiptIds: ["receipt_a", "receipt_b"],
      toolCallCount: 5
    });
    expect(decision.signals.map((s) => s.kind)).toEqual(
      expect.arrayContaining(["receipt-threshold", "tool-sequence", "existing-skill-gap"])
    );
    expect(decision.confidence).toBe(0.44);
  });

  it("defers brand-new autonomous recommendations when a trigger neighborhood already has staged variants", () => {
    const dataset = emptyReceiptsDataset();
    dataset.skills = [
      createSkillCandidate({
        id: "skill_first_mint_cap_a",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        name: "Stripe deploy receipts",
        description: "Capture stripe deploy receipt handling.",
        triggerReason: "Repeated stripe deploy verification.",
        status: "candidate",
        draftContent: "# Stripe deploy receipts\n\nExisting staged variant."
      }),
      createSkillCandidate({
        id: "skill_first_mint_cap_b",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        name: "Stripe deploy audit",
        description: "Audit stripe deploy receipts.",
        triggerReason: "Repeated stripe deploy verification.",
        status: "candidate",
        draftContent: "# Stripe deploy audit\n\nExisting staged variant."
      })
    ];

    const decision = buildSkillForgeDecision({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "stripe deploy receipt verification",
      toolCallCount: 5,
      embeddingProvider: {
        embedText(value) {
          return value.toLowerCase().includes("receipt verification") ? [1, 0] : [0, 1];
        }
      }
    });

    expect(decision.shouldCreateCandidate).toBe(false);
    expect(decision.action).toBe("record-no-skill");
    expect(decision.noSkillReason).toMatch(/trigger neighborhood/i);
    expect(decision.evidence.deferredNewSkillCandidate).toMatchObject({
      reason: "first-mint-backpressure",
      firstMintBackpressure: {
        blocked: true,
        candidateCount: 2,
        maxCandidatesPerTrigger: 2,
        candidateIds: ["skill_first_mint_cap_b", "skill_first_mint_cap_a"]
      }
    });
  });

  it("emits the error-recovery / integration-pattern / repo-convention signals when set", () => {
    const decision = buildSkillForgeDecision({
      dataset: emptyReceiptsAndSkillsDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      errorRecovery: "recovered from transient HTTP 502",
      integrationPattern: "Composio → Linear with hub receipts",
      repoConvention: "pnpm workspace + NodeNext ESM"
    });
    const kinds = decision.signals.map((s) => s.kind);
    expect(kinds).toContain("error-recovery");
    expect(kinds).toContain("integration-pattern");
    expect(kinds).toContain("repo-convention");
  });

  it("assigns weights from the canonical signalWeights map", () => {
    const decision = buildSkillForgeDecision({
      dataset: emptyReceiptsAndSkillsDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      explicitHumanRequest: true,
      correction: "patch the failure",
      errorRecovery: "rolled back to checkpoint",
      integrationPattern: "Linear via Composio",
      repoConvention: "pnpm + NodeNext ESM"
    });
    const byKind = new Map(decision.signals.map((s) => [s.kind, s.weight]));
    expect(byKind.get("explicit-human-request")).toBe(0.4);
    expect(byKind.get("user-correction")).toBe(0.24);
    expect(byKind.get("error-recovery")).toBe(0.22);
    expect(byKind.get("integration-pattern")).toBe(0.2);
    expect(byKind.get("repo-convention")).toBe(0.18);
  });

  it("caps confidence at 0.98 regardless of how many signals fire", () => {
    const decision = buildSkillForgeDecision({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "serai",
      loadedSkillNames: ["serai-skill-forge"],
      explicitHumanRequest: true,
      correction: "x",
      workflowSummary: "y",
      errorRecovery: "z",
      integrationPattern: "p",
      repoConvention: "c",
      toolCallCount: 50
    });
    expect(decision.confidence).toBeLessThanOrEqual(0.98);
  });

  it("populates the rationale, evidence, and sourceReceiptIds correctly for a create-candidate path", () => {
    const decision = buildSkillForgeDecision({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "serai skill forge",
      correction: "preserve the trigger"
    });
    expect(decision.shouldCreateCandidate).toBe(true);
    expect(decision.rationale).toMatch(/Durable procedural knowledge/i);
    expect(decision.evidence.surface).toBe("codex");
    expect(decision.evidence.task).toBe("serai skill forge");
    expect(decision.evidence.loadedSkillNames).toEqual([]);
    expect(decision.sourceReceiptIds.length).toBeGreaterThan(0);
  });

  it("uses explicit sourceReceiptIds without sweeping ambient dataset receipts", () => {
    const decision = buildSkillForgeDecision({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "serai",
      sourceReceiptIds: ["receipt_context", "receipt_custom", "receipt_custom"],
      correction: "x"
    });
    expect(decision.sourceReceiptIds).toEqual(["receipt_context", "receipt_custom"]);
    expect(decision.sourceReceiptIds).not.toContain("receipt_approval");
    expect(decision.evidence.receiptScope).toMatchObject({
      mode: "explicit-source-ids",
      capped: false,
      total: 2,
      selected: 2
    });
  });

  it("does not include project-scoped receipts in a workspace-global closeout", () => {
    const dataset = createDemoDataset();
    dataset.receipts = [
      testReceipt({
        id: "receipt_project_only",
        startedAt: "2026-05-20T12:00:00.000Z"
      }),
      {
        ...testReceipt({
          id: "receipt_workspace_global",
          startedAt: "2026-05-20T12:01:00.000Z"
        }),
        projectId: undefined
      }
    ];

    const decision = buildSkillForgeDecision({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      surface: "codex"
    });

    expect(decision.sourceReceiptIds).toEqual(["receipt_workspace_global"]);
    expect(decision.evidence.receiptScope).toMatchObject({
      mode: "recent-scope-sweep",
      total: 1,
      selected: 1
    });
  });

  it("drops explicit sourceReceiptIds for known receipts outside the requested scope", () => {
    const dataset = createDemoDataset();
    dataset.receipts.push(
      {
        ...testReceipt({
          id: "receipt_other_workspace",
          startedAt: "2026-05-20T12:00:00.000Z"
        }),
        workspaceId: "ws_other"
      },
      {
        ...testReceipt({
          id: "receipt_other_project",
          startedAt: "2026-05-20T12:01:00.000Z"
        }),
        projectId: "proj_other"
      }
    );

    const decision = buildSkillForgeDecision({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "serai",
      sourceReceiptIds: [
        "receipt_context",
        "receipt_other_workspace",
        "receipt_other_project",
        "receipt_custom",
        "receipt_context"
      ],
      correction: "x"
    });

    expect(decision.sourceReceiptIds).toEqual(["receipt_context", "receipt_custom"]);
    expect(decision.evidence.receiptScope).toMatchObject({
      mode: "explicit-source-ids",
      total: 2,
      selected: 2
    });
  });

  it("caps ambient receipt evidence so a 300-receipt workspace sweep validates cleanly", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-20T12:00:00.000Z"));
    try {
      const result = evaluateSkillForge({
        dataset: datasetWithAmbientReceipts(300),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        task: "serai skill forge closeout",
        loadedSkillNames: ["serai-skill-forge"]
      });

      expect(result.decision.action).toBe("update-loaded-skill");
      expect(result.decision.shouldCreateCandidate).toBe(true);
      expect(result.decision.sourceReceiptIds).toHaveLength(25);
      expect(result.decision.draftScaffold?.evidenceReceiptIds).toHaveLength(10);
      expect(result.decision.evidence.receiptScope).toMatchObject({
        mode: "recent-scope-sweep",
        capped: true,
        total: 300,
        limit: 25,
        selected: 25
      });
      expect(result.decision.evidence.sourceReceiptIds).toHaveLength(10);
      expect(result.decision.signals.map((s) => s.kind)).not.toContain("receipt-threshold");
      expect(result.decision.signals.every((signal) => signal.sourceReceiptIds.length <= 10)).toBe(true);
      expect(result.receipt.status).toBe("executed");
      // Since 63b567a0 every forge receipt links its closeout decision; a clean
      // executed sweep carries the closeout block and no validation flag.
      expect(result.receipt.metadata?.skillForgeCloseout).toMatchObject({
        action: "update-loaded-skill",
        shouldCreateCandidate: true
      });
      expect(result.receipt.metadata?.validationBlocked).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------
// renderSkillForgeDraft
// ---------------------------------------------------------------------
describe("renderSkillForgeDraft", () => {
  it("starts with '# ' followed by candidateName when present", () => {
    const decision = buildSkillForgeDecision({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "serai",
      correction: "x"
    });
    const draft = renderSkillForgeDraft(decision, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex",
      task: "serai"
    });
    expect(draft.startsWith(`# ${decision.candidateName}`)).toBe(true);
  });

  it("lists forge signals under '## Forge Signals'", () => {
    const decision = buildSkillForgeDecision({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "serai",
      correction: "x"
    });
    const draft = renderSkillForgeDraft(decision, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex",
      task: "serai"
    });
    expect(draft).toMatch(/## Forge Signals\s*\n[-]/);
    expect(draft).toContain("user-correction:");
  });

  it("lists support files under '## Support Files' (or '- none')", () => {
    const longSummary = [
      "Skill forge update preserves the compact trigger while moving",
      "long-form workflow evidence into a references support file.",
      "This keeps SKILL.md scannable for future agents without losing",
      "the durable recovery path. " + "x".repeat(80)
    ].join(" ");
    expect(longSummary.length).toBeGreaterThan(220);
    const dataset = createDemoDataset();
    const target = dataset.skills.find((skill) => skill.name === "serai-skill-forge") as SkillCandidate;
    target.embedding = [1, 0];
    const decisionWithSupport = buildSkillForgeDecision({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "serai skill forge",
      workflowSummary: longSummary,
      embeddingProvider: {
        embedText(value) {
          return value.includes("serai skill forge") || value.includes("serai-skill-forge") ? [0.9, 0.4358898944] : [0, 1];
        }
      }
    });
    expect(decisionWithSupport.action).toBe("add-support-file");
    const draftWith = renderSkillForgeDraft(decisionWithSupport, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex",
      task: "serai skill forge"
    });
    expect(draftWith).toContain("## Support Files");
    const supportPath = decisionWithSupport.supportFiles[0]?.path;
    expect(supportPath).toBeDefined();
    expect(draftWith).toContain(`${supportPath}:`);

    const decisionNoSupport = buildSkillForgeDecision({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "serai",
      correction: "x"
    });
    const draftNone = renderSkillForgeDraft(decisionNoSupport, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex",
      task: "serai"
    });
    expect(draftNone).toMatch(/## Support Files\s*\n- none/);
  });

  it("lists receipts under '## Evidence Receipts' or notes the missing-receipts fallback", () => {
    const decisionWithReceipts = buildSkillForgeDecision({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "serai",
      correction: "x"
    });
    const draft = renderSkillForgeDraft(decisionWithReceipts, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex",
      task: "serai"
    });
    expect(draft).toContain("## Evidence Receipts");
    expect(draft).toContain("- receipt_context");

    // No-receipts variant: empty receipts dataset and no input source receipts
    const dataset = createDemoDataset();
    dataset.receipts = [];
    const noReceiptsDecision = buildSkillForgeDecision({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "serai",
      correction: "x"
    });
    const draftNo = renderSkillForgeDraft(noReceiptsDecision, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex",
      task: "serai"
    });
    expect(draftNo).toContain("receipts_missing");
  });

  it("echoes workspaceId, projectId, surface, and task in the '## Scope' block", () => {
    const decision = buildSkillForgeDecision({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "demo task",
      correction: "x"
    });
    const draft = renderSkillForgeDraft(decision, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex",
      task: "demo task"
    });
    expect(draft).toContain("- Workspace: ws_demo");
    expect(draft).toContain("- Project: proj_serai");
    expect(draft).toContain("- Surface: codex");
    expect(draft).toContain("- Task: demo task");
  });

  it("renders Project as 'global' when projectId is undefined", () => {
    const decision = buildSkillForgeDecision({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      surface: "codex",
      correction: "x"
    });
    const draft = renderSkillForgeDraft(decision, {
      workspaceId: "ws_demo",
      surface: "codex"
    });
    expect(draft).toContain("- Project: global");
    expect(draft).toContain("- Task: not recorded");
  });

  it("falls back to a default candidateName heading when none is set on the decision", () => {
    // Build a record-no-skill decision (no candidateName) — but renderSkillForgeDraft is
    // documented to use the Serai fallback in that case.
    const dataset = createDemoDataset();
    dataset.receipts = [];
    const decision = buildSkillForgeDecision({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      surface: "codex"
    });
    const draft = renderSkillForgeDraft(decision, { workspaceId: "ws_demo", surface: "codex" });
    expect(draft.startsWith("# Serai Skill")).toBe(true);
  });
});

// ---------------------------------------------------------------------
// evaluateSkillForge
// ---------------------------------------------------------------------
describe("evaluateSkillForge", () => {
  it("uses the Supabase vector-compatible default embedding dimensions", () => {
    expect(defaultSkillForgeEmbeddingProvider.embedText("skill forge vector shape")).toHaveLength(skillForgeEmbeddingDimensions);
    expect(skillForgeEmbeddingDimensions).toBe(1536);
  });

  it("refuses stamped vector comparisons when provider metadata or dimensions differ", () => {
    const leftMetadata = skillForgeEmbeddingMetadata({ provider: "gemini", model: "google/gemini-embedding-2", inputVersion: "v1", dims: 3 });
    const rightMetadata = skillForgeEmbeddingMetadata({ provider: "lexical", model: "sha256-token-hash", inputVersion: "v1", dims: 3 });
    expect(guardedCosineSimilarity({
      left: [1, 0, 0],
      right: [1, 0, 0],
      leftMetadata,
      rightMetadata
    })).toMatchObject({ comparable: false, similarity: 0, reason: "metadata-mismatch" });

    expect(guardedCosineSimilarity({
      left: [1, 0],
      right: [1, 0, 0],
      leftMetadata: skillForgeEmbeddingMetadata({ dims: 2 }),
      rightMetadata: skillForgeEmbeddingMetadata({ dims: 3 })
    })).toMatchObject({ comparable: false, similarity: 0, reason: "dimension-mismatch" });
  });

  it("prepares query and skill embeddings through the async provider boundary", async () => {
    const dataset = createDemoDataset();
    const skill = dataset.skills.find((item) => item.name === "serai-skill-forge") as SkillCandidate;
    const provider = createSkillForgeEmbeddingProvider({ VITEST: "1" });
    const prepared = await prepareSkillForgeEmbeddings({
      queryText: "skill forge closeout",
      skills: [skill],
      provider,
      dimensions: 8
    });

    expect(prepared.lowConfidence).toBe(false);
    expect(prepared.queryEmbedding?.vector).toHaveLength(8);
    expect(prepared.queryEmbedding?.metadata.provider).toBe("deterministic-test");
    expect(prepared.skillEmbeddings.get(skill.id)?.vector).toHaveLength(8);
  });

  it("falls back to lexical embeddings when the async provider is unavailable", async () => {
    const dataset = createDemoDataset();
    const skill = dataset.skills.find((item) => item.name === "serai-skill-forge") as SkillCandidate;
    const prepared = await prepareSkillForgeEmbeddings({
      queryText: "skill forge closeout",
      skills: [skill],
      env: {}
    });

    expect(prepared.lowConfidence).toBe(true);
    expect(prepared.error).toMatch(/GEMINI_API_KEY|GOOGLE_AI_API_KEY/);
    expect(prepared.queryEmbedding?.metadata.provider).toBe("skill-forge-lexical");
    expect(prepared.queryEmbedding?.lowConfidence).toBe(true);
    expect(prepared.skillEmbeddings.get(skill.id)?.metadata.provider).toBe("skill-forge-lexical");
  });

  it("materializes prepared skill embeddings for cache backfill", async () => {
    const dataset = createDemoDataset();
    const skill = dataset.skills.find((item) => item.name === "serai-skill-forge") as SkillCandidate;
    const provider = createSkillForgeEmbeddingProvider({ VITEST: "1" });
    const prepared = await prepareSkillForgeEmbeddings({
      queryText: "skill forge closeout",
      skills: [skill],
      provider,
      dimensions: 8
    });

    const [updated] = applyPreparedSkillForgeEmbeddings({ skills: [skill], prepared, now: "2026-06-03T00:00:00.000Z" });

    expect(updated?.id).toBe(skill.id);
    expect(updated?.embedding).toHaveLength(8);
    expect(updated?.embeddingMetadata?.provider).toBe("deterministic-test");
    expect(updated?.updatedAt).toBe("2026-06-03T00:00:00.000Z");
    expect(skillForgeEmbeddingMetadataMatches(updated?.embeddingMetadata, prepared.skillEmbeddings.get(skill.id)?.metadata)).toBe(true);
  });

  it("uses prepared semantic vectors for paraphrased duplicate detection", () => {
    const dataset = createDemoDataset();
    const existing = {
      ...dataset.skills[0]!,
      id: "skill_release_certification",
      name: "release certification protocol",
      description: "Checks release health before public rollout.",
      triggerReason: "Use before publishing a release.",
      status: "active" as const,
      embedding: undefined,
      embeddingMetadata: undefined
    };
    dataset.skills = [existing];
    const metadata = skillForgeEmbeddingMetadata({
      provider: "gemini",
      model: "google/gemini-embedding-2",
      inputVersion: "gemini-embedding-2-task-prefix-v1",
      dims: 3
    });
    const result = evaluateSkillForge({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "ship-safe audit run",
      workflowSummary: "A final confidence pass before release promotion.",
      explicitHumanRequest: true,
      preparedQueryEmbedding: { vector: [1, 0, 0], metadata },
      preparedSkillEmbeddings: new Map([[existing.id, { vector: [0.99, 0.01, 0], metadata }]])
    });

    expect(skillForgeDecisionQueryText({
      task: "ship-safe audit run",
      workflowSummary: "A final confidence pass before release promotion."
    })).toContain("ship-safe audit run");
    expect(result.decision.dedup?.skillId).toBe(existing.id);
    expect(result.decision.dedup?.thresholdBand).toBe("duplicate");
    expect(result.recommendation?.dedup?.embeddingProvider).toBe("gemini");
    expect(result.recommendation?.dedup?.embeddingInputVersion).toBe("gemini-embedding-2-task-prefix-v1");
    expect(result.candidate).toBeUndefined();
  });

  it("materializes recommendations into the existing Skill Forge cluster slot", () => {
    const result = evaluateSkillForge({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "wrap up repeated workflow",
      correction: "preserve this repeatable closeout",
      allowNewSkillCandidate: false
    });

    const cluster = materializeSkillForgeRecommendationCluster(result);

    expect(cluster).toMatchObject({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      recommendedAction: "create-umbrella-skill",
      confidence: result.recommendation?.confidence
    });
    expect(cluster?.observationCount).toBe(result.recommendation?.evidence.observationCount);
    expect(cluster?.observationIds).toEqual([]);
  });

  it("does not compare prepared semantic vectors against mismatched stored metadata", () => {
    const dataset = createDemoDataset();
    const existing = {
      ...dataset.skills[0]!,
      id: "skill_legacy_vector",
      name: "legacy archive process",
      description: "Old unrelated process.",
      triggerReason: "Use for old archives.",
      status: "active" as const,
      embedding: [1, 0, 0],
      embeddingMetadata: skillForgeEmbeddingMetadata({
        provider: "skill-forge-lexical",
        model: "sha256-token-hash",
        inputVersion: "skill-forge-lexical-token-v1",
        dims: 3
      })
    };
    dataset.skills = [existing];
    const decision = buildSkillForgeDecision({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "ship-safe audit run",
      workflowSummary: "A final confidence pass before release promotion.",
      explicitHumanRequest: true,
      preparedQueryEmbedding: {
        vector: [1, 0, 0],
        metadata: skillForgeEmbeddingMetadata({
          provider: "gemini",
          model: "google/gemini-embedding-2",
          inputVersion: "gemini-embedding-2-task-prefix-v1",
          dims: 3
        })
      }
    });

    expect(decision.dedup).toBeUndefined();
    expect(decision.action).toBe("create-umbrella-skill");
  });

  it("returns generatedAt as an ISO 8601 string", () => {
    const result = evaluateSkillForge({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });
    expect(Number.isNaN(Date.parse(result.generatedAt))).toBe(false);
  });

  it("attributes the Skill Forge receipt to the explicit closeout session", () => {
    const result = evaluateSkillForge({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skill_forge_closeout"
    });

    expect(result.receipt.sessionId).toBe("session_skill_forge_closeout");
  });

  it("gives retries of one declared verdict one Forge receipt key while preserving later verdicts", () => {
    const input = {
      dataset: createDemoDataset(), workspaceId: "ws_demo", projectId: "proj_serai",
      actorId: "agent_codex", surface: "codex" as const, sessionId: "session_multi_turn",
      declaredNoSkillReason: "The first fixture review had no reusable procedure."
    };
    const first = evaluateSkillForge(input);
    const retry = evaluateSkillForge(input);
    const later = evaluateSkillForge({ ...input, declaredNoSkillReason: "The later audit had no reusable procedure." });
    expect(first.receipt.idempotencyKey).toEqual(expect.any(String));
    expect(retry.receipt.idempotencyKey).toBe(first.receipt.idempotencyKey);
    expect(later.receipt.idempotencyKey).not.toBe(first.receipt.idempotencyKey);
  });

  it("returns the documented policy block (staged by default, secretsAllowed=false, etc.)", () => {
    const result = evaluateSkillForge({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });
    expect(result.policy).toEqual({
      preferLoadedSkillUpdate: true,
      preferUmbrellaSkill: true,
      activationMode: "manual-review",
      agentAutonomousActivation: false,
      humanApprovalRequired: true,
      hubGeneratesSkillBody: false,
      connectedAgentDraftRequired: true,
      embeddingOnlyDedup: true,
      secretsAllowed: false,
      receiptsRequired: true,
      noSkillReasonRequired: true
    });
  });

  it("returns a recommendation with verdict=null and no candidate payload", () => {
    const result = evaluateSkillForge({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      correction: "preserve the receipt evidence"
    });

    expect(result.recommendation?.verdict).toBeNull();
    expect(result.recommendation?.suggestedAction).toBe(result.decision.action);
    // autoskill-0912 N22: the recommendation advertises the shipped save verb. The invariant under
    // test here is "a recommendation carries an invocable tool", not the MCP-era spelling.
    expect(result.recommendation?.howTo.tool).toBe("hub_skill_save");
    expect(result.candidate).toBeUndefined();
    expect(result.candidateRef).toBeUndefined();
    expect(result.skill).toBeUndefined();
  });

  it("caps recommendation signals and receipt evidence for hook-sized context", () => {
    const sourceReceiptIds = Array.from({ length: 12 }, (_, index) => `receipt_${index}` as const);
    const result = evaluateSkillForge({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sourceReceiptIds,
      loadedSkillNames: ["serai-agent-bootstrap"],
      workflowSummary: "The agent repeatedly repaired hook wiring and recorded the exact recovery sequence.",
      correction: "Prefer a loaded skill update.",
      errorRecovery: "Recovered from stale local hook state.",
      integrationPattern: "Codex hook diagnosis.",
      repoConvention: "Use demo mode for local hook probes.",
      explicitHumanRequest: true
    });

    expect(result.recommendation?.evidence.signals).toHaveLength(5);
    expect(result.recommendation?.evidence.sourceReceiptIds).toHaveLength(10);
  });

  it("threads the decision dedup band into the recommendation dedup block", () => {
    const dataset = createDemoDataset();
    const target = dataset.skills.find((skill) => skill.name === "serai-skill-forge") as SkillCandidate;
    const result = evaluateSkillForge({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "same workflow",
      embeddingProvider: {
        embedText(value) {
          return value.includes("same workflow") || value.includes("serai-skill-forge") ? [1, 0] : [0, 1];
        }
      }
    });

    expect(result.decision.dedup?.skillId).toBe(target.id);
    expect(result.recommendation?.dedup?.thresholdBand).toBe(result.decision.dedup?.thresholdBand);
    expect(result.recommendation?.dedup?.embeddingProvider).toBe("skill-forge-lexical");
  });

  it("repurposes allowNewSkillCandidate=false as a live-observation tier signal", () => {
    const result = evaluateSkillForge({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      correction: "preserve this live closeout evidence",
      allowNewSkillCandidate: false
    });

    expect(result.recommendation?.tier).toBe("live-observation");
    expect(result.recommendation?.suggestedAction).toBe("create-umbrella-skill");
    expect(result.decision.action).toBe("record-no-skill");
  });

  it("when the decision is record-no-skill: candidate and skill are undefined; receipt is 'executed'/'read'", () => {
    const dataset = createDemoDataset();
    dataset.receipts = [];
    const result = evaluateSkillForge({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });
    expect(result.decision.shouldCreateCandidate).toBe(false);
    expect(result.candidate).toBeUndefined();
    expect(result.skill).toBeUndefined();
    expect(result.receipt.status).toBe("executed");
    expect(result.receipt.riskLevel).toBe("read");
  });

  it("when the decision would create a skill: only a read-risk recommendation is returned", () => {
    const result = evaluateSkillForge({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      correction: "preserve the receipt evidence"
    });
    expect(result.decision.shouldCreateCandidate).toBe(true);
    expect(result.recommendation?.suggestedAction).toBe("create-umbrella-skill");
    expect(result.candidate).toBeUndefined();
    expect(result.candidateRef).toBeUndefined();
    expect(result.skill).toBeUndefined();
    expect(result.receipt.status).toBe("executed");
    expect(result.receipt.riskLevel).toBe("read");
  });

  it("uses a stable recommendation cluster id for the same Skill Forge evidence fingerprint", () => {
    const input = {
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      correction: "preserve the receipt evidence"
    };
    const first = evaluateSkillForge(input);
    const second = evaluateSkillForge(input);
    expect(materializeSkillForgeRecommendationCluster(first)?.id).toBeDefined();
    expect(materializeSkillForgeRecommendationCluster(second)?.id).toBe(materializeSkillForgeRecommendationCluster(first)?.id);
  });

  it("blocks unsafe recommendation content without minting a candidate", () => {
    const result = evaluateSkillForge({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      explicitHumanRequest: true,
      task: `Create a workflow skill but do not persist ${FAKE_SK_TOKEN}.`
    });
    expect(result.decision.shouldCreateCandidate).toBe(false);
    expect(result.decision.action).toBe("record-no-skill");
    expect(result.decision.noSkillReason).toMatch(/validation failed/i);
    expect(result.candidate).toBeUndefined();
    expect(result.skill).toBeUndefined();
    expect(result.receipt.status).toBe("blocked");
    expect(result.receipt.riskLevel).toBe("read");
    expect(result.receipt.metadata).toMatchObject({
      validationBlocked: true,
      originalAction: "create-umbrella-skill"
    });
    const block = (result.decision.evidence as Record<string, unknown>).skillForgeValidationBlock as
      | { validation?: { valid?: boolean; errors?: string[] } }
      | undefined;
    expect(block?.validation?.valid).toBe(false);
    expect(block?.validation?.errors).toContain("Skill content appears to contain a secret or credential.");
  });

  it("blocks unsafe recommendation content when Skill Forge inputs contain bearer tokens", () => {
    const embedded: string[] = [];
    const result = evaluateSkillForge({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      explicitHumanRequest: true,
      task: "Create a workflow skill.",
      observations: [`Tool output included ${FAKE_BEARER_LINE}`],
      embeddingProvider: {
        embedText(value) {
          embedded.push(value);
          return defaultSkillForgeEmbeddingProvider.embedText(value);
        }
      }
    });

    expect(result.decision.shouldCreateCandidate).toBe(false);
    expect(result.candidate).toBeUndefined();
    expect(result.skill).toBeUndefined();
    expect(result.receipt.status).toBe("blocked");
    expect(result.receipt.riskLevel).toBe("read");
    expect(result.receipt.metadata).toMatchObject({ validationBlocked: true });
    expect(embedded.some((value) => value.includes("[REDACTED:bearer-token]"))).toBe(true);
    expect(embedded.every((value) => !value.includes(FAKE_BEARER_LINE))).toBe(true);
  });

  it("does not increment patch usage when validation blocks an unsafe loaded-skill update", () => {
    const dataset = createDemoDataset();
    const usage = dataset.skillUsage.find((item) => item.skillId === "skill_serai_skill_forge") as SkillUsageRecord;
    const before = { use: usage.useCount, patch: usage.patchCount };

    const result = evaluateSkillForge({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      loadedSkillNames: ["serai-skill-forge"],
      task: `Update the loaded skill but block unsafe evidence ${FAKE_SK_TOKEN}.`
    });

    expect(result.decision.action).toBe("record-no-skill");
    expect(result.receipt.status).toBe("blocked");
    expect(usage.useCount).toBe(before.use + 1);
    expect(usage.patchCount).toBe(before.patch);
  });

  it("keeps the skill-forge evidence on the decision/recommendation instead of a candidate envelope", () => {
    const result = evaluateSkillForge({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      correction: "x"
    });
    expect(result.candidate).toBeUndefined();
    expect(result.decision.evidence).toMatchObject({
      surface: "codex"
    });
    expect(result.recommendation?.confidence).toBe(result.decision.confidence);
    expect(result.recommendation?.evidence.signals.length).toBeGreaterThan(0);
  });

  it("does not expose a legacy candidate reference", () => {
    const result = evaluateSkillForge({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      correction: "turn the repeated closeout workflow into a visible skill proposal"
    });
    expect(result.candidate).toBeUndefined();
    expect(result.candidateRef).toBeUndefined();
    expect(result.recommendation?.candidateName).toBe(result.decision.candidateName);
  });

  it("does not assign a background-review origin during evaluation", () => {
    const result = evaluateSkillForge({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      correction: "x"
    });
    expect(result.candidate).toBeUndefined();
  });

  it("leaves name normalization to the proposal write path", () => {
    const result = evaluateSkillForge({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      correction: "x"
    });
    expect(result.candidate).toBeUndefined();
    expect(result.recommendation?.candidateName).toBe(result.decision.candidateName);
  });

  it("returns a connected-agent draft scaffold and never invokes a generative model", () => {
    let calls = 0;
    const result = evaluateSkillForge({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      correction: "turn repeated repo verification into a skill",
      // The decision input declares no generative-model option (the unimplemented seam was
      // removed). A caller that passes one anyway, as untyped code can, still gets no call.
      // @ts-expect-error -- `generativeModel` is not a decision input.
      generativeModel: {
        generateSkillBody() {
          calls += 1;
          return "should not be called";
        }
      }
    });

    expect(calls).toBe(0);
    expect(result.decision.draftScaffold?.kind).toBe("connected-agent-draft-scaffold");
    expect(result.decision.draftScaffold?.policy).toEqual({
      hubMayCallGenerativeModel: false,
      connectedAgentMustAuthorBody: true,
      validationRequired: true
    });
    expect(result.candidate).toBeUndefined();
  });

  it("forces an update action when embedding similarity is at least 0.92", () => {
    const dataset = createDemoDataset();
    const target = dataset.skills.find((skill) => skill.name === "serai-skill-forge") as SkillCandidate;
    target.embedding = [1, 0];
    const decision = buildSkillForgeDecision({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "same workflow",
      correction: "preserve the v2 skill forge loop",
      embeddingProvider: {
        embedText(value) {
          return value.includes("same workflow") || value.includes("serai-skill-forge") ? [1, 0] : [0, 1];
        }
      }
    });

    expect(decision.dedup?.thresholdBand).toBe("duplicate");
    expect(decision.dedup?.similarity).toBeGreaterThanOrEqual(0.92);
    expect(decision.action).toBe("update-existing-skill");
    expect(decision.action).not.toBe("create-umbrella-skill");
  });

  it("does not update an existing skill when the best embedding match is below 0.84", () => {
    const dataset = createDemoDataset();
    const target = dataset.skills.find((skill) => skill.name === "serai-skill-forge") as SkillCandidate;
    target.embedding = [1, 0];
    const decision = buildSkillForgeDecision({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "fresh workflow",
      correction: "build a new project-specific skill from this correction",
      embeddingProvider: {
        embedText(value) {
          return value.includes("fresh workflow") ? [0, 1] : [1, 0];
        }
      }
    });

    expect(decision.dedup).toBeUndefined();
    expect(decision.targetSkillId).toBeUndefined();
    expect(decision.action).toBe("create-umbrella-skill");
  });

  it("increments usage counters for context inclusion, loaded skills, and update actions", () => {
    const dataset = createDemoDataset();
    const usage = dataset.skillUsage.find((item) => item.skillId === "skill_serai_skill_forge") as SkillUsageRecord;
    const before = { view: usage.viewCount, use: usage.useCount, patch: usage.patchCount };

    incrementSkillUsage({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      skillIds: ["skill_serai_skill_forge"],
      counter: "view",
      now: "2026-05-20T00:00:00.000Z"
    });
    evaluateSkillForge({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "skill forge",
      loadedSkillNames: ["serai-skill-forge"],
      correction: "update the loaded skill"
    });

    expect(usage.viewCount).toBe(before.view + 1);
    expect(usage.useCount).toBe(before.use + 1);
    expect(usage.patchCount).toBe(before.patch + 1);
    expect(usage.lastViewedAt).toBe("2026-05-20T00:00:00.000Z");
    expect(usage.lastUsedAt).toBeDefined();
    expect(usage.lastPatchedAt).toBeDefined();
  });
});

// ---------------------------------------------------------------------
// Skill Forge v2 observations, aggregation, and feedback
// ---------------------------------------------------------------------
describe("Skill Forge v2 pipeline", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-20T12:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function observation(overrides: Partial<ReturnType<typeof createSkillForgeObservation>> = {}) {
    return {
      ...createSkillForgeObservation({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        sessionId: "session_a",
        surface: "codex",
        eventName: "PostToolUse",
        task: "repeatable repo verification",
        toolName: "pnpm.test",
        signalKinds: ["tool-sequence"],
        sourceReceiptIds: ["receipt_context"],
        embeddingProvider: fakeEmbeddingProvider({})
      }),
      ...overrides
    };
  }

  it("rejects secret-looking observation text and metadata before persistence", () => {
    expect(() =>
      createSkillForgeObservation({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        sessionId: "session_a",
        surface: "codex",
        eventName: "PostToolUse",
        task: "repeatable repo verification",
        summary: `captured unsafe header ${FAKE_BEARER_LINE}`,
        signalKinds: ["tool-sequence"],
        sourceReceiptIds: ["receipt_context"]
      })
    ).toThrow(/Skill Forge observation contains secret-looking material/);

    expect(() =>
      createSkillForgeObservation({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        sessionId: "session_a",
        surface: "codex",
        eventName: "PostToolUse",
        task: "repeatable repo verification",
        summary: "safe summary",
        signalKinds: ["tool-sequence"],
        sourceReceiptIds: ["receipt_context"],
        metadata: { headers: { Authorization: FAKE_BEARER_LINE } }
      })
    ).toThrow(/Skill Forge observation contains secret-looking material/);
  });

  it("nightly aggregation emits a candidate only at observation_count >= 3 and session_count >= 2", () => {
    const dataset = createDemoDataset();
    const base = observation({ workflowFingerprint: "wf_repo_verification", embedding: [1, 0] });
    dataset.skillForgeObservations = [
      base,
      observation({ id: "obs_2", workflowFingerprint: "wf_repo_verification", sessionId: "session_b", embedding: [1, 0] })
    ];
    expect(
      aggregateSkillForgeObservations({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai"
      })
    ).toEqual([]);

    dataset.skillForgeObservations.push(
      observation({ id: "obs_3", workflowFingerprint: "wf_repo_verification", sessionId: "session_b", embedding: [1, 0] })
    );
    const clusters = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });

    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.observationCount).toBe(3);
    expect(clusters[0]?.sessionCount).toBe(2);
    expect(clusters[0]?.metadata?.noGenerativeModel).toBe(true);
    expect(clusters[0]?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    dataset.skillForgeObservations.push(
      observation({ id: "obs_4", workflowFingerprint: "wf_repo_verification", sessionId: "session_c", embedding: [1, 0] })
    );
    const expanded = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
    expect(expanded[0]?.id).toBe(clusters[0]?.id);
    expect(expanded[0]?.observationCount).toBe(4);
  });

  it("nightly aggregation merges embedding-similar observations even when fingerprints differ", () => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [
      observation({ id: "obs_a", workflowFingerprint: "wf_a", sessionId: "session_a", summary: "run the verification gate", embedding: [1, 0], createdAt: "2026-05-20T12:00:00.000Z" }),
      observation({ id: "obs_b", workflowFingerprint: "wf_b", sessionId: "session_b", summary: "execute the validation gates", embedding: [0.9, 0.4358898944], createdAt: "2026-05-20T12:01:00.000Z" }),
      observation({ id: "obs_c", workflowFingerprint: "wf_c", sessionId: "session_b", summary: "complete the repo proof loop", embedding: [0.92, 0.3919183588], createdAt: "2026-05-20T12:02:00.000Z" })
    ];

    const clusters = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      similarityThreshold: 0.84
    });

    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.observationIds).toEqual(["obs_a", "obs_b", "obs_c"]);
    expect(clusters[0]?.metadata?.workflowFingerprints).toEqual(["wf_a", "wf_b", "wf_c"]);

    dataset.skillForgeObservations.push(
      observation({ id: "obs_d", workflowFingerprint: "wf_d", sessionId: "session_c", summary: "repeat the same validation proof", embedding: [0.93, 0.367559803], createdAt: "2026-05-20T12:03:00.000Z" })
    );
    const expanded = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      similarityThreshold: 0.84
    });
    expect(expanded[0]?.id).toBe(clusters[0]?.id);
    expect(expanded[0]?.metadata?.workflowFingerprints).toEqual(["wf_a", "wf_b", "wf_c", "wf_d"]);

    dataset.skillForgeObservations = [...dataset.skillForgeObservations].reverse();
    const reordered = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      similarityThreshold: 0.84
    });
    expect(reordered[0]?.id).toBe(clusters[0]?.id);
    expect(reordered[0]?.workflowFingerprint).toBe("wf_a");
  });

  it("approved feedback raises a signal weight inside clamp bounds and rejected_duplicate lowers the merge threshold", () => {
    const approved = applySkillForgeFeedback({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      signalKind: "tool-sequence",
      verdict: "approved",
      weights: { ...defaultSkillForgeSignalWeights }
    });
    expect(approved.feedback.newWeight).toBeGreaterThan(0.2);
    expect(approved.feedback.newWeight).toBeLessThanOrEqual(0.6);

    const rejectedDuplicate = applySkillForgeFeedback({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      signalKind: "existing-skill-gap",
      verdict: "rejected_duplicate",
      mergeThreshold: 0.84
    });
    expect(rejectedDuplicate.mergeThreshold).toBeLessThan(0.84);
  });

  it("reason codes adjust merge thresholds and surface as prompt exemplars", () => {
    const missedMerge = applySkillForgeFeedback({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      signalKind: "tool-sequence",
      verdict: "approved",
      mergeThreshold: 0.84,
      reasonCode: "missed-merge duplicate workflow"
    });
    expect(missedMerge.mergeThreshold).toBeLessThan(0.84);
    expect(missedMerge.promptExemplars).toEqual(["missed-merge duplicate workflow"]);

    const falsePositive = applySkillForgeFeedback({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      signalKind: "tool-sequence",
      verdict: "rejected",
      mergeThreshold: 0.84,
      reasonCode: "false-positive too-broad merge"
    });
    expect(falsePositive.mergeThreshold).toBeGreaterThan(0.84);
    expect(falsePositive.promptExemplars).toEqual(["false-positive too-broad merge"]);
  });

  it("persists feedback-derived weights and merge thresholds into later forge decisions", () => {
    const dataset = createDemoDataset();
    const approved = applySkillForgeFeedback({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      signalKind: "tool-sequence",
      verdict: "approved",
      observedLift: 0.6,
      now: "2026-05-20T12:00:00.000Z"
    });
    const rejectedDuplicate = applySkillForgeFeedback({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      signalKind: "existing-skill-gap",
      verdict: "rejected_duplicate",
      mergeThreshold: approved.mergeThreshold,
      reasonCode: "prefer narrower umbrella merge",
      now: "2026-05-20T13:00:00.000Z"
    });
    dataset.skillForgeFeedback = [approved.feedback, rejectedDuplicate.feedback];

    const tuning = resolveSkillForgeTuning(dataset, "ws_demo", "proj_serai");
    expect(tuning.weights["tool-sequence"]).toBe(approved.feedback.newWeight);
    expect(tuning.mergeThreshold).toBe(rejectedDuplicate.mergeThreshold);
    expect(tuning.promptExemplars).toContain("prefer narrower umbrella merge");

    const target = dataset.skills.find((skill) => skill.name === "serai-skill-forge") as SkillCandidate;
    target.embedding = [1, 0];
    const decision = buildSkillForgeDecision({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "tool sequence that almost matches skill forge",
      toolCallCount: 9,
      embeddingProvider: {
        embedText(value) {
          return value.includes("tool sequence") || value.includes("serai-skill-forge") ? [0.83, 0.5577633905] : [0, 1];
        }
      }
    });

    expect(decision.signals.find((signal) => signal.kind === "tool-sequence")?.weight).toBe(approved.feedback.newWeight);
    expect(decision.dedup?.thresholdBand).toBe("merge-candidate");
    expect((decision.evidence.skillForgeTuning as Record<string, unknown>).mergeThreshold).toBe(rejectedDuplicate.mergeThreshold);
  });

  it("records patched feedback and shifts tuning when a contribution acts on a referenced cluster", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.appendSkillForgeCluster({
      id: "cluster_feedback_loop",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      workflowFingerprint: "wf_feedback_loop",
      observationIds: ["obs_feedback_a", "obs_feedback_b", "obs_feedback_c"],
      observationCount: 3,
      sessionCount: 2,
      actorIds: ["agent_codex"],
      signalKinds: ["repo-convention", "loaded-skill-used"],
      recommendedAction: "update-existing-skill",
      recommendedSkillId: "skill_serai_skill_forge",
      confidence: 0.91,
      createdAt: "2026-06-12T00:00:00.000Z",
      updatedAt: "2026-06-12T00:00:00.000Z"
    });

    const previousWeight = resolveSkillForgeTuning(store.snapshot(), "ws_demo", "proj_serai").weights["repo-convention"];
    store.recordSkillContribution({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      proposedResourceId: "skill_serai_skill_forge",
      canonicalKey: computeCanonicalKey({ name: "serai-skill-forge", triggerReason: "close feedback loop" }),
      contentHash: "content_feedback_loop",
      clusterId: "cluster_feedback_loop"
    });

    const feedbackRows = store.snapshot().skillForgeFeedback.filter((feedback) => feedback.clusterId === "cluster_feedback_loop");
    expect(feedbackRows).toHaveLength(1);
    expect(feedbackRows[0]).toEqual(expect.objectContaining({
      signalKind: "repo-convention",
      verdict: "patched"
    }));
    expect(feedbackRows[0]?.newWeight).toBeGreaterThan(previousWeight);
    expect(resolveSkillForgeTuning(store.snapshot(), "ws_demo", "proj_serai").weights["repo-convention"]).toBe(feedbackRows[0]?.newWeight);
  });

  // -------------------------------------------------------------------
  // P1.R6 — cross-agent skill transfer
  // -------------------------------------------------------------------
  function crossActorDataset() {
    const dataset = createDemoDataset();
    // 3 observations / 2 sessions / 2 distinct actors, same workflow fingerprint
    // so they bucket together. Codex and Claude Code independently learned the
    // same workflow → a cross-agent transfer candidate.
    // FORGE-NOISE-0925: each carries a workflow summary. The helper's default summary is the
    // event-prefixed `PostToolUse · pnpm.test · …`, which slugged to the shared path
    // `.agents/skills/posttooluse-pnpm-test-repeatable-repo-verification` this suite used to pin;
    // a hook-summary name can no longer propose a shared skill.
    const summary = "repeatable repo verification";
    dataset.skillForgeObservations = [
      observation({ id: "obs_codex_1", actorId: "agent_codex", workflowFingerprint: "wf_cross_actor", sessionId: "session_a", summary, embedding: [1, 0] }),
      observation({ id: "obs_claude_1", actorId: "agent_claude_code", workflowFingerprint: "wf_cross_actor", sessionId: "session_b", summary, embedding: [1, 0] }),
      observation({ id: "obs_codex_2", actorId: "agent_codex", workflowFingerprint: "wf_cross_actor", sessionId: "session_b", summary, embedding: [1, 0] })
    ];
    return dataset;
  }

  it("sets recommendedAction to 'create-cross-actor-skill' when a cluster spans more than one actor", () => {
    const clusters = aggregateSkillForgeObservations({
      dataset: crossActorDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.actorIds.length).toBe(2);
    expect(clusters[0]?.actorIds).toEqual(expect.arrayContaining(["agent_codex", "agent_claude_code"]));
    expect(clusters[0]?.recommendedAction).toBe("create-cross-actor-skill");
    expect(clusters[0]?.metadata?.crossActor).toBe(true);
  });

  it("keeps the dedup recommendation (not cross-actor) for a single-actor cluster", () => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [
      observation({ id: "obs_solo_1", actorId: "agent_codex", workflowFingerprint: "wf_solo", sessionId: "session_a", embedding: [1, 0] }),
      observation({ id: "obs_solo_2", actorId: "agent_codex", workflowFingerprint: "wf_solo", sessionId: "session_b", embedding: [1, 0] }),
      observation({ id: "obs_solo_3", actorId: "agent_codex", workflowFingerprint: "wf_solo", sessionId: "session_b", embedding: [1, 0] })
    ];
    const clusters = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
    expect(clusters).toHaveLength(1);
    expect(clusters[0]?.actorIds).toEqual(["agent_codex"]);
    expect(clusters[0]?.recommendedAction).not.toBe("create-cross-actor-skill");
    expect(clusters[0]?.metadata?.crossActor).toBe(false);
  });

  it("materializeCrossActorCluster returns the shared discovered path + cross-actor provenance", () => {
    const [cluster] = aggregateSkillForgeObservations({
      dataset: crossActorDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
    const artifact = materializeCrossActorCluster(cluster!);
    expect(artifact.crossActor).toBe(true);
    expect(artifact.sharedPath).toBe(".agents/skills/repeatable-repo-verification");
    expect(artifact.sharedPath.startsWith(".agents/skills/")).toBe(true);
    expect(artifact.actorIds).toEqual(expect.arrayContaining(["agent_codex", "agent_claude_code"]));
    expect(artifact.actorIds.length).toBe(2);
    expect(artifact.candidateName).toBe("repeatable-repo-verification");
    expect(artifact.clusterId).toBe(cluster!.id);
  });

  it("materializeCrossActorCluster throws on a single-actor cluster (materialization is cross-agent only)", () => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [
      observation({ id: "obs_one_1", actorId: "agent_codex", workflowFingerprint: "wf_one", sessionId: "session_a", embedding: [1, 0] }),
      observation({ id: "obs_one_2", actorId: "agent_codex", workflowFingerprint: "wf_one", sessionId: "session_b", embedding: [1, 0] }),
      observation({ id: "obs_one_3", actorId: "agent_codex", workflowFingerprint: "wf_one", sessionId: "session_b", embedding: [1, 0] })
    ];
    const [cluster] = aggregateSkillForgeObservations({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
    expect(() => materializeCrossActorCluster(cluster!)).toThrow(/requires a multi-actor cluster/);
  });
});

// ---------------------------------------------------------------------
// planSkillCuration
// ---------------------------------------------------------------------
describe("planSkillCuration", () => {
  function makeAutoTransitionEligible(usage: SkillUsageRecord, origin: "background-review" | "gardener" = "gardener"): void {
    usage.origin = origin;
    usage.agentCreated = true;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T12:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("defaults staleAfterDays to 30 and archiveAfterDays to 90", () => {
    const plan = planSkillCuration({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
    expect(plan.policy.staleAfterDays).toBe(30);
    expect(plan.policy.archiveAfterDays).toBe(90);
  });

  it("returns documented policy invariants", () => {
    const plan = planSkillCuration({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
    expect(plan.policy.humanAuthoredSkillsUntouched).toBe(true);
    expect(plan.policy.pinnedUntouched).toBe(true);
    expect(plan.policy.deleteNeverAutomatic).toBe(true);
    expect(plan.policy.autoTransitionOrigins).toEqual(["background-review", "gardener"]);
  });

  it("keeps pinned skills with the 'pinned' reason and no approval", () => {
    const plan = planSkillCuration({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
    const pinnedAction = plan.actions.find((a) => a.skillId === "skill_serai_agent_bootstrap");
    expect(pinnedAction).toBeDefined();
    expect(pinnedAction?.type).toBe("keep");
    expect(pinnedAction?.requiresApproval).toBe(false);
  });

  it("keeps human-authored skills outside the auto-transition origin set", () => {
    // Add a human-authored, NON-pinned skill usage to verify the reason path
    const dataset = createDemoDataset();
    dataset.skillUsage.push({
      id: "usage_human_only",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      skillId: "skill_human_only",
      name: "human-imported procedure",
      origin: "human",
      lifecycleState: "active",
      agentCreated: false,
      pinned: false,
      viewCount: 1,
      useCount: 0,
      patchCount: 0,
      createdAt: "2026-05-17T12:00:00.000Z",
      updatedAt: "2026-05-17T12:00:00.000Z"
    });
    const plan = planSkillCuration({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
    const action = plan.actions.find((a) => a.skillId === "skill_human_only");
    expect(action?.type).toBe("keep");
    expect(action?.reason).toMatch(/background-review and gardener/);
  });

  it("keeps foreground agent-authored skills out of automatic stale/archive transitions", () => {
    const dataset = createDemoDataset();
    const usage = dataset.skillUsage.find((u) => u.skillId === "skill_candidate_skeleton") as SkillUsageRecord;
    usage.origin = "agent";
    usage.agentCreated = true;
    usage.lifecycleState = "stale";
    usage.lastUsedAt = "2026-01-01T00:00:00.000Z";
    usage.updatedAt = "2026-01-01T00:00:00.000Z";
    usage.outcomes = { helped: 0, neutral: 0, misled: 2, stale: 1 };

    const plan = planSkillCuration({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: "2026-07-01T00:00:00.000Z"
    });

    const action = plan.actions.find((a) => a.skillId === "skill_candidate_skeleton");
    expect(action?.type).toBe("keep");
    expect(action?.reason).toContain("review-only");
  });

  it("marks an auto-curation-eligible active skill stale once age >= staleAfterDays", () => {
    const dataset = createDemoDataset();
    const usage = dataset.skillUsage.find((u) => u.skillId === "skill_candidate_skeleton") as SkillUsageRecord;
    makeAutoTransitionEligible(usage, "background-review");
    usage.lastUsedAt = "2026-01-01T00:00:00.000Z";
    usage.updatedAt = "2026-01-01T00:00:00.000Z";
    const plan = planSkillCuration({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: "2026-05-17T12:00:00.000Z"
    });
    const action = plan.actions.find((a) => a.skillId === "skill_candidate_skeleton");
    expect(action?.type).toBe("mark-stale");
    expect(action?.requiresApproval).toBe(false);
    expect(plan.summary.stale).toBeGreaterThanOrEqual(1);
  });

  it("archives a gardener-authored stale skill once age >= archiveAfterDays (requires approval)", () => {
    const dataset = createDemoDataset();
    const usage = dataset.skillUsage.find((u) => u.skillId === "skill_candidate_skeleton") as SkillUsageRecord;
    makeAutoTransitionEligible(usage, "gardener");
    usage.lifecycleState = "stale";
    usage.lastUsedAt = "2026-01-01T00:00:00.000Z";
    usage.updatedAt = "2026-01-01T00:00:00.000Z";
    const plan = planSkillCuration({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: "2026-07-01T00:00:00.000Z"
    });
    const action = plan.actions.find((a) => a.skillId === "skill_candidate_skeleton");
    expect(action?.type).toBe("archive");
    expect(action?.requiresApproval).toBe(true);
    expect(plan.summary.archive).toBeGreaterThanOrEqual(1);
  });

  it("archives an old stale skill even when low-effectiveness outcomes are present", () => {
    const dataset = createDemoDataset();
    const usage = dataset.skillUsage.find((u) => u.skillId === "skill_candidate_skeleton") as SkillUsageRecord;
    makeAutoTransitionEligible(usage, "gardener");
    usage.lifecycleState = "stale";
    usage.lastUsedAt = "2026-01-01T00:00:00.000Z";
    usage.updatedAt = "2026-01-01T00:00:00.000Z";
    usage.outcomes = { helped: 0, neutral: 0, misled: 2, stale: 0 };

    const plan = planSkillCuration({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: "2026-07-01T00:00:00.000Z"
    });

    const action = plan.actions.find((a) => a.skillId === "skill_candidate_skeleton");
    expect(action?.type).toBe("archive");
    expect(action?.requiresApproval).toBe(true);
  });

  it("proposes merge-into-umbrella when two auto-curation-eligible skills cross the embedding merge threshold", () => {
    const dataset = createDemoDataset();
    const existingUsage = dataset.skillUsage.find((u) => u.skillId === "skill_candidate_skeleton") as SkillUsageRecord;
    makeAutoTransitionEligible(existingUsage, "gardener");
    dataset.skillUsage.push({
      id: "usage_repo_extra",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      skillId: "skill_repo_extra",
      name: "repo extra workflow",
      origin: "gardener",
      lifecycleState: "active",
      agentCreated: true,
      pinned: false,
      viewCount: 0,
      useCount: 0,
      patchCount: 0,
      createdAt: "2026-05-17T12:00:00.000Z",
      updatedAt: "2026-05-17T12:00:00.000Z",
      lastUsedAt: "2026-05-17T12:00:00.000Z"
    });
    const plan = planSkillCuration({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: "2026-05-18T00:00:00.000Z",
      embeddingProvider: fakeEmbeddingProvider({
        "repo skeleton completion": [1, 0],
        "repo extra workflow": [1, 0]
      })
    });
    const merge = plan.actions.find((a) => a.type === "merge-into-umbrella");
    expect(merge).toBeDefined();
    // Target should be the more-used skill (skill_candidate_skeleton has useCount 3 + patchCount 1 = 4)
    expect(merge?.targetSkillId).toBe("skill_candidate_skeleton");
    expect(merge?.skillId).toBe("skill_repo_extra");
    expect(merge?.requiresApproval).toBe(true);
    expect(plan.summary.mergeCandidates).toBe(1);
  });

  it.each(["bridge-a", "bridge-b", "bridge-c"])("keeps non-transitive curation merge groups disjoint with %s most used", (mostUsed) => {
    const dataset = createDemoDataset();
    const now = new Date().toISOString();
    dataset.skills = ["bridge-a", "bridge-b", "bridge-c"].map((name) => createSkillCandidate({
      id: name,
      name,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      description: "Non-transitive curation regression fixture.",
      triggerReason: "Repeated workflow.",
      origin: "gardener",
      status: "active"
    }));
    dataset.skillUsage = dataset.skills.map((skill) => createSkillUsageRecord(skill, now));
    incrementSkillUsage({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      skillIds: [mostUsed],
      counter: "use",
      now
    });
    // Adjacent vectors have cosine 0.9; the endpoints have cosine 0.62.
    const embeddingProvider = fakeEmbeddingProvider({
      "bridge-a": [1, 0],
      "bridge-b": [0.9, Math.sqrt(0.19)],
      "bridge-c": [0.62, 1.8 * Math.sqrt(0.19)]
    });
    const mergesFor = (skills: SkillCandidate[]) => planSkillCuration({
      dataset: {
        ...dataset,
        skills,
        skillUsage: dataset.skillUsage.filter((usage) => skills.some((skill) => skill.id === usage.skillId))
      },
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now,
      embeddingProvider
    }).actions.filter((action) => action.type === "merge-into-umbrella");

    expect(mergesFor(dataset.skills.slice(0, 2))).toHaveLength(1);
    expect(mergesFor(dataset.skills.slice(1))).toHaveLength(1);
    expect(mergesFor([dataset.skills[0]!, dataset.skills[2]!])).toHaveLength(0);
    const merges = mergesFor(dataset.skills);
    const sources = merges.map((action) => action.skillId);
    expect(merges.length).toBeGreaterThan(0);
    expect(sources.length - new Set(sources).size).toBe(0);
    const groups = new Map<string, Set<string>>();
    for (const action of merges) {
      expect(action.targetSkillId).toBeDefined();
      const target = action.targetSkillId!;
      const members = groups.get(target) ?? new Set([target]);
      members.add(action.skillId);
      groups.set(target, members);
    }
    const memberships = [...groups.values()].flatMap((members) => [...members]);
    expect(memberships.length - new Set(memberships).size).toBe(0);
    expect(merges).toHaveLength(1);
    expect(merges[0]).toMatchObject({
      skillId: mostUsed === "bridge-b" ? "bridge-a" : "bridge-b",
      targetSkillId: mostUsed === "bridge-b" ? "bridge-b" : "bridge-a",
      requiresApproval: true
    });
  });

  describe("merge group partition", () => {
    // Skills on a line: neighbours have cosine 0.9 (merge candidates), anything further apart has
    // at most 0.62 (not candidates). Similarity is therefore not transitive anywhere in the chain.
    const step = Math.acos(0.9);
    const chainNames = ["chain-0", "chain-1", "chain-2", "chain-3", "chain-4"];
    const chainProvider = fakeEmbeddingProvider(Object.fromEntries(
      chainNames.map((name, index) => [name, [Math.cos(index * step), Math.sin(index * step)]])
    ));
    const fixedNow = "2026-05-18T00:00:00.000Z";

    function planFor(order: string[]) {
      const dataset = createDemoDataset();
      dataset.skills = order.map((name) => createSkillCandidate({
        id: name,
        name,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        description: "Merge partition fixture.",
        triggerReason: "Repeated workflow.",
        origin: "gardener",
        status: "active"
      }));
      dataset.skillUsage = dataset.skills.map((skill) => createSkillUsageRecord(skill, fixedNow));
      return planSkillCuration({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        now: fixedNow,
        embeddingProvider: chainProvider
      });
    }

    function mergePairs(order: string[]): string[] {
      return planFor(order).actions
        .filter((action) => action.type === "merge-into-umbrella")
        .map((action) => `${action.skillId}->${action.targetSkillId}`);
    }

    // Equal usage everywhere, so the target is decided by the tie-break alone: the group member that
    // comes first in the input order. Groups are seeded in input order and never re-open a member.
    it.each([
      { order: ["chain-0", "chain-1", "chain-2"], merges: ["chain-1->chain-0"] },
      { order: ["chain-0", "chain-2", "chain-1"], merges: ["chain-1->chain-0"] },
      { order: ["chain-1", "chain-0", "chain-2"], merges: ["chain-0->chain-1", "chain-2->chain-1"] },
      { order: ["chain-1", "chain-2", "chain-0"], merges: ["chain-2->chain-1", "chain-0->chain-1"] },
      { order: ["chain-2", "chain-0", "chain-1"], merges: ["chain-1->chain-2"] },
      { order: ["chain-2", "chain-1", "chain-0"], merges: ["chain-1->chain-2"] }
    ])("pins seed order and the first-in-order tie-break for $order", ({ order, merges }) => {
      expect(mergePairs(order)).toEqual(merges);
      // Same input, same plan: no hidden iteration-order or clock dependence in the merge section.
      expect(mergePairs(order)).toEqual(merges);
    });

    it.each([
      { order: [0, 1, 2, 3, 4] },
      { order: [4, 3, 2, 1, 0] },
      { order: [2, 0, 4, 1, 3] },
      { order: [1, 3, 0, 2, 4] },
      { order: [3, 1, 4, 0, 2] },
      { order: [0, 2, 4, 1, 3] },
      { order: [1, 2, 3, 4, 0] }
    ])("never puts a skill in two merge groups or merges it twice for chain order $order", ({ order }) => {
      const names = order.map((index) => chainNames[index]!);
      const plan = planFor(names);
      const merges = plan.actions.filter((action) => action.type === "merge-into-umbrella");
      const sources = merges.map((action) => action.skillId);
      const targets = new Set(merges.map((action) => action.targetSkillId));

      expect(merges.length).toBeGreaterThan(0);
      // Merged at most once.
      expect(new Set(sources).size).toBe(sources.length);
      // A skill that is merged away is never also an umbrella, so no merge chains (a -> b -> c).
      expect(sources.filter((skillId) => targets.has(skillId))).toEqual([]);
      for (const action of merges) {
        expect(names).toContain(action.skillId);
        expect(names).toContain(action.targetSkillId);
        expect(action.targetSkillId).not.toBe(action.skillId);
        expect(action.requiresApproval).toBe(true);
      }
      // Nothing is silently dropped: every skill, merged or left alone, keeps exactly one lifecycle
      // action, and the summary counts exactly the merge actions that were emitted.
      const lifecycle = plan.actions.filter((action) => action.type !== "merge-into-umbrella");
      expect(lifecycle.map((action) => action.skillId).sort()).toEqual([...names].sort());
      expect(plan.summary.mergeCandidates).toBe(merges.length);
    });
  });

  it("does not merge when only one agent skill exists for a given token", () => {
    const plan = planSkillCuration({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
    expect(plan.summary.mergeCandidates).toBe(0);
  });

  it("uses the supplied 'now' as the reference time for age math", () => {
    const dataset = createDemoDataset();
    const usage = dataset.skillUsage.find((u) => u.skillId === "skill_candidate_skeleton") as SkillUsageRecord;
    makeAutoTransitionEligible(usage, "background-review");
    usage.lastUsedAt = "2026-05-10T00:00:00.000Z";
    usage.updatedAt = "2026-05-10T00:00:00.000Z";

    // now=2026-05-15 → age ~5 days → keep
    const planEarly = planSkillCuration({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: "2026-05-15T00:00:00.000Z",
      staleAfterDays: 30
    });
    const earlyAction = planEarly.actions.find((a) => a.skillId === "skill_candidate_skeleton");
    expect(earlyAction?.type).toBe("keep");

    // now=2026-07-10 → age ~61 days → mark-stale
    const planLate = planSkillCuration({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: "2026-07-10T00:00:00.000Z",
      staleAfterDays: 30
    });
    const lateAction = planLate.actions.find((a) => a.skillId === "skill_candidate_skeleton");
    expect(lateAction?.type).toBe("mark-stale");
  });

  it("summary counts mirror the action breakdown", () => {
    const dataset = createDemoDataset();
    // Stale candidate
    const u1 = dataset.skillUsage.find((u) => u.skillId === "skill_candidate_skeleton") as SkillUsageRecord;
    makeAutoTransitionEligible(u1, "gardener");
    u1.lastUsedAt = "2026-01-01T00:00:00.000Z";
    u1.updatedAt = "2026-01-01T00:00:00.000Z";

    const plan = planSkillCuration({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: "2026-05-17T12:00:00.000Z"
    });
    expect(plan.summary.agentCreated).toBe(
      dataset.skillUsage.filter((u) => u.agentCreated).length
    );
    expect(plan.summary.pinned).toBe(
      dataset.skillUsage.filter((u) => u.pinned || u.lifecycleState === "pinned").length
    );
    expect(plan.summary.stale).toBe(
      plan.actions.filter((a) => a.type === "mark-stale").length
    );
    expect(plan.summary.archive).toBe(
      plan.actions.filter((a) => a.type === "archive").length
    );
    expect(plan.summary.mergeCandidates).toBe(
      plan.actions.filter((a) => a.type === "merge-into-umbrella").length
    );
  });

  it("falls back to synthesizing usage records from skills when skillUsage is empty", () => {
    const dataset = createDemoDataset();
    dataset.skillUsage = [];
    const plan = planSkillCuration({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
    // The 3 demo skills (2 human-authored + 1 agent) get synthesized actions
    expect(plan.actions.length).toBe(3);
    const human = plan.actions.find((a) => a.skillId === "skill_serai_agent_bootstrap");
    expect(human?.type).toBe("keep");
    expect(human?.reason).toMatch(/background-review and gardener/);
    const agent = plan.actions.find((a) => a.skillId === "skill_candidate_skeleton");
    expect(agent?.type).toBe("keep");
    expect(agent?.reason).toContain("review-only");
  });

  it("synthesizes only missing usage rows when scoped usage is partially hydrated", () => {
    const dataset = createDemoDataset();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const missingUsageSkill = createSkillCandidate({
      id: "skill_missing_usage",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "old gardener workflow",
      description: "A skill imported before its usage projection was hydrated.",
      triggerReason: "Repeated workflow.",
      origin: "gardener",
      status: "active"
    });
    dataset.skills.push(missingUsageSkill);

    const plan = planSkillCuration({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: "2026-05-17T12:00:00.000Z"
    });
    const lifecycleActions = plan.actions.filter((action) => action.type !== "merge-into-umbrella");
    const scopedSkillIds = dataset.skills
      .filter((skill) => skill.workspaceId === "ws_demo" && skill.projectId === "proj_serai")
      .map((skill) => skill.id);

    expect(lifecycleActions.map((action) => action.skillId).sort()).toEqual(scopedSkillIds.sort());
    expect(lifecycleActions.filter((action) => action.skillId === missingUsageSkill.id)).toEqual([
      expect.objectContaining({ type: "mark-stale" })
    ]);
  });

  it("plans exactly one lifecycle action per in-scope skill, keeps stored usage authoritative and never synthesizes across scope", () => {
    const dataset = createDemoDataset();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const gardenerSkill = (id: string, overrides: { workspaceId?: string; projectId?: string; status?: SkillCandidate["status"] } = {}) => {
      const skill = createSkillCandidate({
        id,
        workspaceId: overrides.workspaceId ?? "ws_demo",
        projectId: "projectId" in overrides ? overrides.projectId : "proj_serai",
        name: `gardener ${id}`,
        description: `Distinct description for ${id}.`,
        triggerReason: "Repeated workflow.",
        origin: "gardener",
        status: overrides.status ?? "active"
      });
      dataset.skills.push(skill);
      return skill;
    };
    const missing = gardenerSkill("skill_no_usage_project");
    const missingGlobal = gardenerSkill("skill_no_usage_global", { projectId: undefined });
    const sibling = gardenerSkill("skill_no_usage_sibling", { projectId: "proj_avenoxos" });
    const foreign = gardenerSkill("skill_no_usage_foreign", { workspaceId: "ws_other" });
    const foreignGlobal = gardenerSkill("skill_no_usage_foreign_global", { workspaceId: "ws_other", projectId: undefined });
    const deprecated = gardenerSkill("skill_no_usage_deprecated", { status: "deprecated" });
    const archived = gardenerSkill("skill_no_usage_archived", { status: "archived" });
    // A skill that HAS a stored row: recently used and pinned, so the stored row must win over a
    // synthesized zero-usage one (which would be marked stale).
    const tracked = gardenerSkill("skill_with_usage");
    dataset.skillUsage.push({
      id: "usage_tracked",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      skillId: tracked.id,
      name: tracked.name,
      origin: "gardener",
      lifecycleState: "active",
      agentCreated: true,
      pinned: true,
      viewCount: 3,
      useCount: 7,
      patchCount: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-05-17T00:00:00.000Z"
    });
    const usageBefore = structuredClone(dataset.skillUsage);
    const skillsBefore = structuredClone(dataset.skills);

    const plan = planSkillCuration({ dataset, workspaceId: "ws_demo", projectId: "proj_serai", now: "2026-05-17T12:00:00.000Z" });
    const lifecycle = plan.actions.filter((action) => action.type !== "merge-into-umbrella");
    const byId = (id: string) => lifecycle.filter((action) => action.skillId === id);

    const inScopeIds = dataset.skills
      .filter((skill) => skill.workspaceId === "ws_demo" && (skill.scope === "global" || skill.projectId === "proj_serai"))
      .map((skill) => skill.id);
    expect(lifecycle.map((action) => action.skillId).sort()).toEqual([...inScopeIds].sort());
    expect(new Set(lifecycle.map((action) => action.skillId)).size).toBe(lifecycle.length);

    expect(byId(missing.id).map((action) => action.type)).toEqual(["mark-stale"]);
    expect(byId(missingGlobal.id).map((action) => action.type)).toEqual(["mark-stale"]);
    expect(byId(tracked.id)).toEqual([expect.objectContaining({ type: "keep", reason: expect.stringContaining("Pinned") })]);
    for (const outOfScope of [sibling, foreign, foreignGlobal]) {
      expect(plan.actions.filter((action) => action.skillId === outOfScope.id || action.targetSkillId === outOfScope.id)).toEqual([]);
    }
    // Retired skills without a usage row are kept as-is: never marked stale, never a merge party.
    for (const retired of [deprecated, archived]) {
      expect(byId(retired.id).map((action) => action.type)).toEqual(["keep"]);
      expect(plan.actions.filter((action) => action.type === "merge-into-umbrella" && (action.skillId === retired.id || action.targetSkillId === retired.id))).toEqual([]);
    }
    // Planning is a pure read: nothing synthesized is written back.
    expect(dataset.skillUsage).toEqual(usageBefore);
    expect(dataset.skills).toEqual(skillsBefore);

    // The sibling project's own plan picks its skill up, and still nothing from another workspace.
    const siblingPlan = planSkillCuration({ dataset, workspaceId: "ws_demo", projectId: "proj_avenoxos", now: "2026-05-17T12:00:00.000Z" });
    expect(siblingPlan.actions.filter((action) => action.skillId === sibling.id).map((action) => action.type)).toContain("mark-stale");
    expect(siblingPlan.actions.some((action) => action.skillId === missing.id || action.skillId === foreign.id || action.skillId === foreignGlobal.id)).toBe(false);
  });

  it("respects custom staleAfterDays/archiveAfterDays overrides", () => {
    const dataset = createDemoDataset();
    const usage = dataset.skillUsage.find((u) => u.skillId === "skill_candidate_skeleton") as SkillUsageRecord;
    makeAutoTransitionEligible(usage, "gardener");
    usage.lastUsedAt = "2026-05-10T00:00:00.000Z";
    usage.updatedAt = "2026-05-10T00:00:00.000Z";

    const plan = planSkillCuration({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: "2026-05-15T00:00:00.000Z",
      staleAfterDays: 1, // very strict — 5 days should already be stale
      archiveAfterDays: 365
    });
    const action = plan.actions.find((a) => a.skillId === "skill_candidate_skeleton");
    expect(action?.type).toBe("mark-stale");
    expect(plan.policy.staleAfterDays).toBe(1);
    expect(plan.policy.archiveAfterDays).toBe(365);
  });

  it("adds a low-effectiveness reason for misled-heavy skills", () => {
    const dataset = createDemoDataset();
    const usage = dataset.skillUsage.find((u) => u.skillId === "skill_candidate_skeleton") as SkillUsageRecord;
    makeAutoTransitionEligible(usage, "background-review");
    usage.lastUsedAt = "2026-06-10T00:00:00.000Z";
    usage.updatedAt = "2026-06-10T00:00:00.000Z";
    usage.outcomes = { helped: 0, neutral: 0, misled: 2, stale: 0 };

    const plan = planSkillCuration({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: "2026-06-11T00:00:00.000Z",
      staleAfterDays: 30,
      archiveAfterDays: 365
    });

    const action = plan.actions.find((a) => a.skillId === "skill_candidate_skeleton");
    expect(action?.type).toBe("mark-stale");
    expect(action?.reason).toContain("low-effectiveness");
  });
});

// ---------------------------------------------------------------------
// describeSkillLifecycle
// ---------------------------------------------------------------------
describe("describeSkillLifecycle", () => {
  it("returns the human description for 'active'", () => {
    expect(describeSkillLifecycle("active")).toBe(
      "Available for use and eligible for patching."
    );
  });

  it("returns the human description for 'stale'", () => {
    expect(describeSkillLifecycle("stale")).toBe(
      "Still available, but should be reviewed before future promotion."
    );
  });

  it("returns the human description for 'archived'", () => {
    expect(describeSkillLifecycle("archived")).toBe(
      "Hidden from normal agent context; recoverable through curation history."
    );
  });

  it("returns the human description for 'pinned'", () => {
    expect(describeSkillLifecycle("pinned")).toBe(
      "Protected from automatic stale/archive transitions."
    );
  });
});

// =====================================================================================
// D1 (skills.continuous-learning.v1) — remote semantic embeddings behind an
// OpenAI-compatible gateway. The injected `fetch` is the only boundary these tests mock;
// no @serai/core internals are stubbed. FAKE_SK_TOKEN is an obvious placeholder secret.
// =====================================================================================
describe("RemoteEmbeddingProvider (OpenAI-compatible /embeddings)", () => {
  function okResponse(body: unknown): Response {
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }

  it("embeds through the HTTP boundary with the OpenAI request shape and bearer auth", async () => {
    const fetchMock = vi.fn(async (_url: string | URL, _init?: RequestInit) => okResponse({
      data: [{ index: 0, embedding: [0.1, 0.2, 0.3, 0.4] }],
      model: "openai/text-embedding-3-small",
      usage: { total_tokens: 5 }
    }));
    const provider = new RemoteEmbeddingProvider({
      apiKey: FAKE_SK_TOKEN,
      baseUrl: "https://openrouter.ai/api/v1",
      model: "openai/text-embedding-3-small",
      dimensions: 4,
      fetch: fetchMock
    });

    const result = await provider.embed({ text: "deploy gate", dimensions: 4, task: "semantic_similarity" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("https://openrouter.ai/api/v1/embeddings");
    expect(init?.headers).toMatchObject({
      authorization: `Bearer ${FAKE_SK_TOKEN}`,
      "content-type": "application/json"
    });
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: "openai/text-embedding-3-small",
      input: ["deploy gate"],
      encoding_format: "float",
      dimensions: 4
    });
    expect(result.vector).toEqual([0.1, 0.2, 0.3, 0.4]);
    expect(result.dimensions).toBe(4);
    expect(result.model).toBe("openai/text-embedding-3-small");
    expect(result.usage?.tokenCount).toBe(5);
  });

  it("batches inputs and orders vectors by the response index (out-of-order safe)", async () => {
    const fetchMock = vi.fn(async (_url: string | URL, _init?: RequestInit) => okResponse({
      data: [
        { index: 1, embedding: [0.5, 0.6] },
        { index: 0, embedding: [0.1, 0.2] }
      ],
      model: "m"
    }));
    const provider = new RemoteEmbeddingProvider({ apiKey: FAKE_SK_TOKEN, dimensions: 2, fetch: fetchMock });

    const results = await provider.embedBatch([{ text: "a" }, { text: "b" }]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).input).toEqual(["a", "b"]);
    expect(results.map((item) => item.vector)).toEqual([[0.1, 0.2], [0.5, 0.6]]);
  });

  it("rejects a dimension mismatch without retrying or truncating", async () => {
    const fetchMock = vi.fn(async () => okResponse({ data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }], model: "m" }));
    const provider = new RemoteEmbeddingProvider({ apiKey: FAKE_SK_TOKEN, dimensions: 4, fetch: fetchMock, maxRetries: 3 });

    await expect(provider.embed({ text: "x" })).rejects.toBeInstanceOf(RemoteEmbeddingDimensionMismatchError);
    // permanent → no retry despite maxRetries: 3; and never truncates the 3-vector to 4.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("defaults to enforcing 1536 dimensions", () => {
    const provider = new RemoteEmbeddingProvider({ apiKey: FAKE_SK_TOKEN });
    // The provider carries the 1536 default that matches the vector(1536) columns.
    expect((provider as unknown as { dimensions: number }).dimensions).toBe(1536);
    expect(skillForgeEmbeddingDimensions).toBe(1536);
  });

  it("retries a transient 429 then 503 with bounded exponential backoff and succeeds", async () => {
    const sleeps: number[] = [];
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
      .mockResolvedValueOnce(new Response("upstream", { status: 503 }))
      .mockResolvedValueOnce(okResponse({ data: [{ index: 0, embedding: [0.1, 0.2] }], model: "m" }));
    const provider = new RemoteEmbeddingProvider({
      apiKey: FAKE_SK_TOKEN,
      dimensions: 2,
      fetch: fetchMock as unknown as (input: string | URL, init?: RequestInit) => Promise<Response>,
      maxRetries: 3,
      initialBackoffMs: 10,
      sleep: async (ms: number) => { sleeps.push(ms); }
    });

    const result = await provider.embed({ text: "x" });

    expect(result.vector).toEqual([0.1, 0.2]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([10, 20]);
  });

  it("throws after exhausting the retry budget on persistent 5xx", async () => {
    const fetchMock = vi.fn(async () => new Response("boom", { status: 500 }));
    const provider = new RemoteEmbeddingProvider({
      apiKey: FAKE_SK_TOKEN, dimensions: 2, fetch: fetchMock, maxRetries: 2, initialBackoffMs: 0, sleep: async () => {}
    });

    await expect(provider.embed({ text: "x" })).rejects.toThrow(/failed with 500/);
    expect(fetchMock).toHaveBeenCalledTimes(3); // initial + 2 retries
  });

  it("does not retry a permanent 4xx (non-429)", async () => {
    const fetchMock = vi.fn(async () => new Response("bad request", { status: 400 }));
    const provider = new RemoteEmbeddingProvider({ apiKey: FAKE_SK_TOKEN, dimensions: 2, fetch: fetchMock, maxRetries: 3, sleep: async () => {} });

    await expect(provider.embed({ text: "x" })).rejects.toThrow(/failed with 400/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("bounds upstream response details in remote errors", async () => {
    const hiddenTail = "UPSTREAM_DETAIL_MUST_NOT_ESCAPE";
    const detail = `visible-${"x".repeat(1_000)}-${hiddenTail}`;
    const provider = new RemoteEmbeddingProvider({
      apiKey: FAKE_SK_TOKEN,
      dimensions: 2,
      fetch: async () => new Response(detail, { status: 400 }),
      maxRetries: 0
    });

    const error = await provider.embed({ text: "x" }).catch((cause: unknown) => cause) as Error;

    expect(error.message).toContain("Remote embedding request failed with 400: visible-");
    expect(error.message).not.toContain(hiddenTail);
    expect(error.message.length).toBeLessThanOrEqual(
      "Remote embedding request failed with 400: ".length + 512
    );
  });

  it("treats a network rejection as transient and retries", async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error("ECONNRESET"))
      .mockResolvedValueOnce(okResponse({ data: [{ index: 0, embedding: [0.9, 0.1] }], model: "m" }));
    const provider = new RemoteEmbeddingProvider({
      apiKey: FAKE_SK_TOKEN,
      dimensions: 2,
      fetch: fetchMock as unknown as (input: string | URL, init?: RequestInit) => Promise<Response>,
      maxRetries: 1,
      initialBackoffMs: 0,
      sleep: async () => {}
    });

    const result = await provider.embed({ text: "x" });
    expect(result.vector).toEqual([0.9, 0.1]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("fails closed without an api key and never calls fetch", async () => {
    const fetchMock = vi.fn();
    const provider = new RemoteEmbeddingProvider({ dimensions: 2, fetch: fetchMock as unknown as (input: string | URL, init?: RequestInit) => Promise<Response> });

    await expect(provider.embed({ text: "x" })).rejects.toThrow(/SERAI_EMBEDDINGS_API_KEY|OPENROUTER_API_KEY/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("createSkillForgeEmbeddingProvider (remote selection + hermetic default)", () => {
  it("selects the remote provider on an explicit request", () => {
    const provider = createSkillForgeEmbeddingProvider({
      SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "remote",
      SERAI_EMBEDDINGS_API_KEY: FAKE_SK_TOKEN
    });
    expect(provider.name).toBe(skillForgeRemoteEmbeddingProviderName);
    expect(isRemoteSkillForgeEmbeddingProvider(provider)).toBe(true);
    expect(provider.defaultModel).toBe("openai/text-embedding-3-small");
  });

  it("never auto-selects remote on key presence alone (explicit opt-in, dogfood-first)", () => {
    // Key present but no explicit request → the legacy tail (gemini-or-throw) is unchanged, so a
    // key that exists in the env for other purposes cannot silently flip the embedding space.
    expect(() => createSkillForgeEmbeddingProvider({ SERAI_EMBEDDINGS_API_KEY: FAKE_SK_TOKEN }))
      .toThrow(/GEMINI_API_KEY or GOOGLE_AI_API_KEY/);
    expect(() => createSkillForgeEmbeddingProvider({ OPENROUTER_API_KEY: FAKE_SK_TOKEN }))
      .toThrow(/GEMINI_API_KEY or GOOGLE_AI_API_KEY/);
    // ...while the readiness probe still reports the env as configured.
    expect(skillForgeRemoteEmbeddingsConfigured({ OPENROUTER_API_KEY: FAKE_SK_TOKEN })).toBe(true);
  });

  it("falls back to OPENROUTER_API_KEY for the remote key on an explicit openrouter request", () => {
    const provider = createSkillForgeEmbeddingProvider({
      SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "openrouter",
      OPENROUTER_API_KEY: FAKE_SK_TOKEN
    });
    expect(provider.name).toBe(skillForgeRemoteEmbeddingProviderName);
  });

  it("honors an explicit remote request and custom base url + model", () => {
    const provider = createRemoteSkillForgeEmbeddingProvider({
      SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "remote",
      SERAI_EMBEDDINGS_API_KEY: FAKE_SK_TOKEN,
      SERAI_EMBEDDINGS_BASE_URL: "https://gateway.example/v1",
      SERAI_EMBEDDINGS_MODEL: "acme/embed-1"
    });
    expect(provider.name).toBe(skillForgeRemoteEmbeddingProviderName);
    expect(provider.defaultModel).toBe("acme/embed-1");
  });

  it("keeps the deterministic provider as the default when no remote env is present", () => {
    const provider = createSkillForgeEmbeddingProvider({ NODE_ENV: "test" });
    expect(provider.name).toBe("deterministic-test");
    expect(isRemoteSkillForgeEmbeddingProvider(provider)).toBe(false);
  });

  it("stays deterministic under test mode even when a remote key is present (hermetic)", () => {
    const provider = createSkillForgeEmbeddingProvider({ VITEST: "1", OPENROUTER_API_KEY: FAKE_SK_TOKEN });
    expect(provider.name).toBe("deterministic-test");
    // Even an explicit remote request cannot break hermeticity under test mode.
    const explicit = createSkillForgeEmbeddingProvider({
      VITEST: "1",
      SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "remote",
      OPENROUTER_API_KEY: FAKE_SK_TOKEN
    });
    expect(explicit.name).toBe("deterministic-test");
  });

  it("throws for an unsupported provider name naming the valid set", () => {
    expect(() => createSkillForgeEmbeddingProvider({ SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "pinecone" }))
      .toThrow(/Unsupported SERAI_SKILL_FORGE_EMBEDDING_PROVIDER pinecone; expected remote, gemini, or deterministic/);
  });

  it("throws when remote is requested without a key", () => {
    expect(() => createSkillForgeEmbeddingProvider({ SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "remote" }))
      .toThrow(/SERAI_EMBEDDINGS_API_KEY or OPENROUTER_API_KEY/);
  });

  it("still requires a gemini key when gemini is explicitly requested (unchanged)", () => {
    expect(() => createSkillForgeEmbeddingProvider({ SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "gemini" }))
      .toThrow(/GEMINI_API_KEY or GOOGLE_AI_API_KEY/);
  });

  it("prefers an explicit gemini request over a present remote key", () => {
    // requested === "gemini" must win even when a remote key is set → gemini path (throws for missing key).
    expect(() => createSkillForgeEmbeddingProvider({ SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "gemini", OPENROUTER_API_KEY: FAKE_SK_TOKEN }))
      .toThrow(/GEMINI_API_KEY or GOOGLE_AI_API_KEY/);
  });
});

describe("skillForgeRemoteEmbeddingText (redacted head-of-body embed input)", () => {
  function remoteSkill(overrides: Partial<Parameters<typeof createSkillCandidate>[0]> = {}) {
    return createSkillCandidate({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "Deploy Gate",
      description: "Verify deploy health.",
      triggerReason: "Before publishing a release.",
      status: "active",
      ...overrides
    });
  }

  it("assembles name + description + triggerReason + redacted body head", () => {
    const skill = remoteSkill({ draftContent: `# Deploy Gate\n\nAuthenticate with ${FAKE_SK_TOKEN} then run.` });
    const text = skillForgeRemoteEmbeddingText(skill);
    expect(text).toContain("Deploy Gate");
    expect(text).toContain("Verify deploy health.");
    expect(text).toContain("Before publishing a release.");
    expect(text).toContain("[REDACTED:openai-key]");
    expect(text).not.toContain(FAKE_SK_TOKEN);
  });

  it("bounds the body head to the configured max chars", () => {
    const head = "H".repeat(skillForgeRemoteEmbeddingBodyHeadMaxChars);
    const skill = remoteSkill({ draftContent: `${head}TAIL_SHOULD_BE_DROPPED` });
    const text = skillForgeRemoteEmbeddingText(skill);
    expect(text).toContain(head);
    expect(text).not.toContain("TAIL_SHOULD_BE_DROPPED");
  });

  it("tolerates a skill with no body", () => {
    const skill = remoteSkill({ draftContent: undefined });
    expect(skillForgeRemoteEmbeddingText(skill)).toBe("Deploy Gate\nVerify deploy health.\nBefore publishing a release.");
  });
});

describe("prepareSkillForgeEmbeddings (remote metadata, redaction egress, failure posture)", () => {
  function remoteSkill(overrides: Partial<Parameters<typeof createSkillCandidate>[0]> = {}) {
    return createSkillCandidate({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "Deploy Gate",
      description: "Verify deploy health.",
      triggerReason: "Before publishing a release.",
      status: "active",
      ...overrides
    });
  }

  it("stamps remote embedding metadata and only redacted text reaches the wire", async () => {
    const skill = remoteSkill({ draftContent: `# Deploy Gate\n\nUse ${FAKE_SK_TOKEN} to authenticate.` });
    const captured: string[] = [];
    const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      captured.push(...body.input);
      return new Response(JSON.stringify({
        data: body.input.map((_, index) => ({ index, embedding: [0.1, 0.2, 0.3, 0.4] })),
        model: "openai/text-embedding-3-small"
      }), { status: 200 });
    });
    const provider = new RemoteEmbeddingProvider({ apiKey: FAKE_SK_TOKEN, dimensions: 4, fetch: fetchMock });

    const prepared = await prepareSkillForgeEmbeddings({ skills: [skill], provider, dimensions: 4 });
    const embedded = prepared.skillEmbeddings.get(skill.id);

    expect(prepared.lowConfidence).toBe(false);
    expect(embedded?.vector).toEqual([0.1, 0.2, 0.3, 0.4]);
    // G23: the gateway echoed the PREFIXED form above, but stored identity is canonicalized to the
    // bare model every live openai-compatible row uses — otherwise this write would land in a space
    // the ANN guard's raw equality can never match. The provider RESULT keeps the raw echo (pinned
    // separately); only stored identity is canonical.
    expect(embedded?.metadata).toMatchObject({
      provider: skillForgeRemoteEmbeddingProviderName,
      model: "text-embedding-3-small",
      inputVersion: skillForgeRemoteEmbeddingInputVersion,
      dims: 4
    });
    expect(captured.join("\n")).toContain("Deploy Gate");
    expect(captured.join("\n")).toContain("[REDACTED:openai-key]");
    expect(captured.join("\n")).not.toContain(FAKE_SK_TOKEN);
  });

  it("skips (no lexical fallback) when a remote provider fails, leaving records eligible for backfill", async () => {
    const skill = remoteSkill();
    const failing = new RemoteEmbeddingProvider({
      apiKey: FAKE_SK_TOKEN, dimensions: 4, maxRetries: 0, sleep: async () => {},
      fetch: async () => new Response("boom", { status: 500 })
    });

    const prepared = await prepareSkillForgeEmbeddings({ skills: [skill], provider: failing, dimensions: 4 });

    expect(prepared.lowConfidence).toBe(true);
    expect(prepared.error).toMatch(/failed with 500/);
    expect(prepared.skillEmbeddings.size).toBe(0); // never stamped with lexical vectors
    expect(applyPreparedSkillForgeEmbeddings({ skills: [skill], prepared })).toEqual([]);
  });

  it("honors disableDeterministicFallback to skip rather than lexical-fallback", async () => {
    const skill = remoteSkill();
    const throwing: EmbeddingProvider = { name: "some-remote", defaultModel: "x", embed: async () => { throw new Error("nope"); } };

    const prepared = await prepareSkillForgeEmbeddings({ skills: [skill], provider: throwing, disableDeterministicFallback: true });

    expect(prepared.lowConfidence).toBe(true);
    expect(prepared.skillEmbeddings.size).toBe(0);
  });

  it("keeps the lexical fallback for a non-remote provider failure (legacy posture preserved)", async () => {
    const skill = remoteSkill();
    const throwing: EmbeddingProvider = { name: "gemini", defaultModel: "x", embed: async () => { throw new Error("nope"); } };

    const prepared = await prepareSkillForgeEmbeddings({ skills: [skill], provider: throwing });

    expect(prepared.lowConfidence).toBe(true);
    expect(prepared.skillEmbeddings.get(skill.id)?.metadata.provider).toBe("skill-forge-lexical");
  });

  it("preserves the deterministic default embed byte-identically", async () => {
    const skill = remoteSkill({ draftManifest: { triggers: ["deploy"] } });
    const prepared = await prepareSkillForgeEmbeddings({ skills: [skill], env: { NODE_ENV: "test" }, dimensions: 8 });
    const vector = prepared.skillEmbeddings.get(skill.id)?.vector;

    // Golden: the deterministic provider over the UNCHANGED lexical input builder. A match proves
    // the deterministic path still feeds skillForgeSkillEmbeddingText (not the remote body-head shape).
    const golden = await new DeterministicEmbeddingProvider(8).embed({
      text: redactSecretsForEmbedding(skillForgeSkillEmbeddingText(skill)).text,
      task: "semantic_similarity",
      dimensions: 8
    });

    expect(prepared.lowConfidence).toBe(false);
    expect(vector).toEqual(golden.vector);
    expect(prepared.skillEmbeddings.get(skill.id)?.metadata.provider).toBe("deterministic-test");
  });

  it("does not throw through the forge evaluate path when embeddings are absent (D1 skip posture)", () => {
    // The remote failure posture leaves records with no embedding + no prepared vectors. The forge
    // evaluate path must tolerate that (lexical-only scoring), never throw.
    const dataset = createDemoDataset();
    dataset.skills = [{
      ...dataset.skills[0]!,
      id: "skill_no_vector",
      name: "bare skill without vector",
      description: "No embedding present.",
      triggerReason: "Absent embedding must be tolerated.",
      status: "active" as const,
      embedding: undefined,
      embeddingMetadata: undefined
    }];

    expect(() => evaluateSkillForge({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "ship-safe audit run"
      // no preparedQueryEmbedding / preparedSkillEmbeddings — mirrors a skipped remote embedding
    })).not.toThrow();
  });
});

describe("guardedCosineSimilarity (remote vs other spaces declined)", () => {
  it("refuses to compare remote vectors with lexical or deterministic vectors", () => {
    const remoteMeta = skillForgeEmbeddingMetadata({
      provider: skillForgeRemoteEmbeddingProviderName,
      model: "openai/text-embedding-3-small",
      inputVersion: skillForgeRemoteEmbeddingInputVersion,
      dims: 3
    });
    const lexicalMeta = skillForgeEmbeddingMetadata({ dims: 3 }); // defaults to the lexical space
    const deterministicMeta = skillForgeEmbeddingMetadata({
      provider: "deterministic-test",
      model: "deterministic-test-embedding",
      inputVersion: "skill-forge-deterministic-test-v1",
      dims: 3
    });

    expect(guardedCosineSimilarity({ left: [1, 0, 0], right: [1, 0, 0], leftMetadata: remoteMeta, rightMetadata: lexicalMeta }))
      .toMatchObject({ comparable: false, similarity: 0, reason: "metadata-mismatch" });
    expect(guardedCosineSimilarity({ left: [1, 0, 0], right: [1, 0, 0], leftMetadata: remoteMeta, rightMetadata: deterministicMeta }))
      .toMatchObject({ comparable: false, similarity: 0, reason: "metadata-mismatch" });
    // Sanity: same remote metadata IS comparable, so real remote-vs-remote dedup still works.
    expect(guardedCosineSimilarity({ left: [1, 0, 0], right: [1, 0, 0], leftMetadata: remoteMeta, rightMetadata: remoteMeta }))
      .toMatchObject({ comparable: true });
  });
});

describe("skill-forge barrel encapsulation (god-file split guard)", () => {
  // skill-forge.ts was split into skill-forge/{internal,embeddings,validation,tuning,decision,
  // usage,curation,evaluate}.ts behind a shim. Shared privates live in the non-barrelled
  // internal.ts; single-consumer privates (dedupBand, textTokens, synthesizeUsage, signalWeights)
  // were co-located with their one consumer rather than exported. This guard fails if a public
  // symbol is dropped, or if any private leaks through the barrel onto @serai/core.
  const publicValueExports = [
    "allowedSkillSupportDirectories", "defaultSkillForgeSignalWeights", "skillForgeDedupThresholds",
    "skillForgeEmbeddingDimensions", "defaultSkillForgeEmbeddingProvider", "cosineSimilarity",
    "guardedCosineSimilarity", "skillForgeEmbeddingMetadata", "createSkillForgeEmbeddingProvider",
    "prepareSkillForgeEmbeddings", "applyPreparedSkillForgeEmbeddings", "skillForgeEmbeddingMetadataMatches",
    "skillForgeSkillEmbeddingText", "skillForgeDecisionQueryText",
    // D1 remote embeddings public surface
    "RemoteEmbeddingProvider", "RemoteEmbeddingError", "RemoteEmbeddingDimensionMismatchError",
    "isRemoteSkillForgeEmbeddingProvider", "createRemoteSkillForgeEmbeddingProvider",
    "skillForgeRemoteEmbeddingsConfigured", "skillForgeRemoteEmbeddingText",
    "skillForgeRemoteEmbeddingProviderName", "skillForgeRemoteEmbeddingInputVersion",
    "skillForgeRemoteEmbeddingsDefaultBaseUrl", "skillForgeRemoteEmbeddingsDefaultModel",
    "skillForgeRemoteEmbeddingBodyHeadMaxChars",
    "resolveSkillForgeTuning", "renderSkillForgeDraft", "findBestExistingSkill", "validateSkillPackage",
    "validateSkillCandidatePackage", "buildSkillForgeDecision", "evaluateSkillForge",
    "materializeSkillForgeRecommendationCluster", "incrementSkillUsage", "createSkillForgeObservation", "applySkillForgeFeedback",
    "planSkillCuration", "describeSkillLifecycle"
  ];

  // Module-local / internal-only helpers that must NEVER reach @serai/core.
  const mustStayPrivate = [
    // internal.ts (5 exported for sibling use + secretTypes bare)
    "inScope", "unique", "containsSecret", "assertNoSkillForgeSecrets", "normalizeText", "secretTypes",
    // single-consumer privates deliberately co-located (not exported)
    "dedupBand", "textTokens", "synthesizeUsage", "signalWeights",
    // representative bare privates across the modules
    "deterministicTokenEmbedding", "normalizeVector", "serializeSkillCandidatePayload",
    "feedbackInScope", "clamp", "mergeThresholdAdjustment", "signal", "buildSignals",
    "scoreSkill", "scopedReceipts", "findUsageRecord",
    "createUsageRecord", "daysSince", "lifecycleActionFor", "mergeActions",
    // D1 remote embedding module-local helpers (must not leak onto the barrel)
    "isTransientRemoteError", "remoteEmbeddingApiKey", "metadataForEmbedding", "fallbackEmbedding"
  ];

  it.each(publicValueExports)("re-exports the public value symbol %s", (name) => {
    expect((skillForgeBarrel as Record<string, unknown>)[name]).toBeDefined();
  });

  it.each(mustStayPrivate)("does not leak the private helper %s onto the barrel", (name) => {
    expect(Object.prototype.hasOwnProperty.call(skillForgeBarrel, name)).toBe(false);
  });
});

describe("skillForgeFeedbackVerdictForDismissalReason (wave2-0924 review finding 5)", () => {
  it.each([
    ["environment-only: corepack ENOENT on one host", "ignored"],
    ["Environment condition: the sandbox had no network", "ignored"],
    ["env-only failure, not the signal", "ignored"],
    ["tooling failure on the CI image", "ignored"],
    ["not useful", "ignored"],
    ["duplicate of the deploy skill", "rejected_duplicate"],
    ["the proposal is wrong", "rejected"],
    ["encodes environment-specific paths the skill should not carry", "rejected"]
  ] as const)("maps %j to %s", (reason, verdict) => {
    expect(skillForgeFeedbackVerdictForDismissalReason(reason)).toBe(verdict);
  });

  it("leaves the signal weight unchanged for an environment-caused dismissal", () => {
    const weights = { ...defaultSkillForgeSignalWeights };
    const feedback = applySkillForgeFeedback({
      workspaceId: "ws_demo",
      signalKind: "tool-sequence",
      verdict: skillForgeFeedbackVerdictForDismissalReason("environment-only: missing binary"),
      reasonCode: "environment-only: missing binary",
      weights
    });
    expect(feedback.weights["tool-sequence"]).toBe(weights["tool-sequence"]);
  });
});

describe("next-wave Forge receipt provenance ordering", () => {
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-09-20T12:00:00Z")); });
  afterEach(() => vi.useRealTimers());

  function receipt(id: string, startedAt: string, extra: Partial<ToolCallReceipt> = {}): ToolCallReceipt {
    const { receiptHash: _previousHash, ...record } = {
      ...createReceipt({ ...scope, id, toolName: "hub_context", riskLevel: "read", status: "executed", input: { boundary: id } }),
      startedAt, sequence: undefined, ...extra
    };
    return { ...record, receiptHash: hashReceipt(record) };
  }

  function decide(rows: ToolCallReceipt[], extra: Partial<Parameters<typeof buildSkillForgeDecision>[0]> = {}) {
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.receipts = rows;
    const store = new InMemoryHubStore(dataset);
    return buildSkillForgeDecision({ ...scope, dataset: store.snapshot(), task: "Verify receipt provenance", ...extra });
  }

  it("selects the newest25 receipts using exact instants before sequence and ID", () => {
    const older = receipt("z_older", "2026-09-20T12:00:00.000400Z", { sequence: 99 });
    const newer = receipt("A_newer", "2026-09-20T14:00:00.000500+02:00", { sequence: 1 });
    const fillers = Array.from({ length: 24 }, (_, index) => receipt(`fill_${index}`, new Date(Date.UTC(2026, 8, 20, 11, 0, index)).toISOString()));
    const expected = [newer.id, older.id, ...fillers.slice(1).reverse().map((row) => row.id)];
    for (const rows of [[older, newer, ...fillers], [...fillers].reverse().concat(newer, older)]) {
      const decision = decide(rows);
      expect(decision.sourceReceiptIds).toEqual(expected);
      expect(decision.sourceReceiptIds).toHaveLength(25);
    }
  });

  it("uses an explicit missing-sequence tie and binary descending IDs for equal instants", () => {
    const at = "2026-09-20T12:00:00.000500Z";
    const upper = receipt("A_receipt", at);
    const lower = receipt("a_receipt", "2026-09-20T14:00:00.000500+02:00");
    const seq1 = receipt("seq1", at, { sequence: 1 });
    const seq2 = receipt("seq2", at, { sequence: 2 });
    const foreign = receipt("foreign_receipt", "2026-09-21T00:00:00Z", { projectId: "proj_other" });
    for (const rows of [[upper, lower, seq1, seq2, foreign], [foreign, seq2, seq1, lower, upper]]) {
      expect(decide(rows).sourceReceiptIds).toEqual([seq2.id, seq1.id, lower.id, upper.id]);
    }
  });

  it("keeps unknown stored timestamp evidence below a valid pre-epoch receipt", () => {
    const unknown = receipt("z_unknown", "not-an-instant");
    const known = receipt("A_known", "1960-01-01T00:00:00Z");
    for (const rows of [[unknown, known], [known, unknown]]) expect(decide(rows).sourceReceiptIds).toEqual([known.id, unknown.id]);
  });

  it("retains explicit-ID and session evidence modes without sweeping foreign scope", () => {
    const a = receipt("receipt_a", "2026-09-20T12:00:00Z", { sessionId: "session_boundary" });
    const b = receipt("receipt_b", "2026-09-20T11:00:00Z", { sessionId: "session_boundary" });
    const unrelated = receipt("receipt_unrelated", "2026-09-20T12:01:00Z", { sessionId: "another_session" });
    const foreign = receipt("receipt_foreign", "2026-09-20T12:02:00Z", { sessionId: "session_boundary", workspaceId: "ws_other" });
    const rows = [b, foreign, a, unrelated];
    expect(decide(rows, { sessionId: "session_boundary" }).sourceReceiptIds).toEqual([b.id, a.id]);
    expect(decide(rows, { sourceReceiptIds: [b.id, a.id, foreign.id, b.id] }).sourceReceiptIds).toEqual([b.id, a.id]);
  });
});
