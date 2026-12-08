import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  SKILL_PACKAGE_MAX_PROCEDURE_CHARS,
  SKILL_PACKAGE_MAX_SUPPORT_BYTES,
  SKILL_PACKAGE_ORIGIN_SOURCE_FAMILIES,
  SKILL_PACKAGE_SCHEMA_V1,
  SkillPackageCodecError,
  decodeSkillPackageManifestV1,
  decodeSkillPackageRecordV1,
  normalizeSkillPackageArtifactV1,
  normalizeSkillPackageManifestV1,
  normalizeSkillPackageRecordV1,
  parseSkillPackageRecordV1,
  parseSkillPackageV1,
  serializeSkillPackageArtifactV1,
  serializeSkillPackageManifestV1,
  skillArtifactDigest,
  skillContentDigestV1,
  skillPackageDigest,
  skillPackageSourceUriV1,
  skillProcedureDigestV1,
  skillSupportDigestV1,
  type SkillPackageArtifactV1,
  type SkillPackageManifestV1,
  type SkillPackageMigrationDiagnostic,
  type SkillPackageRecordV1
} from "../src/skill-package-v1.js";
import { KNOWN_OVERSIZED_SHIPPED_SKILL_SLUGS, SKILL_BODY_REJECT_TOKENS } from "../src/skills-manifest.js";

const SKILL_ID = "11111111-1111-4111-8111-111111111111";
const WORKSPACE_ID = "22222222-2222-4222-8222-222222222222";
const PROJECT_ID = "33333333-3333-4333-8333-333333333333";
const PACKAGE_ID = "44444444-4444-4444-8444-444444444444";
const ACTOR_ID = "55555555-5555-4555-8555-555555555555";
const RECEIPT_ID = "66666666-6666-4666-8666-666666666666";

// Deliberately hostile bytes: CRLF, frontmatter, trailing whitespace, tab indent.
// A codec that "tidies" procedural prose must fail these tests.
const PROCEDURE_TEXT = "---\nname: deploy-runbook\n---\r\n\n# Deploy runbook\n\n1.\tCheck the gate.   \n\n";
const REFERENCE_TEXT = "Runbook background notes.\r\n";
const ASSET_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function asRecord(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

function asArray(value: unknown): unknown[] {
  return value as unknown[];
}

function baseArtifact(): SkillPackageArtifactV1 {
  const referenceContent = { encoding: "utf-8", text: REFERENCE_TEXT } as const;
  const scriptContent = { encoding: "utf-8", text: "#!/usr/bin/env bash\nexit 0\n" } as const;
  const assetContent = { encoding: "base64", data: ASSET_BYTES.toString("base64") } as const;
  return {
    identity: { slug: "deploy-runbook", displayName: "Deploy Runbook", semanticVersion: "1.2.3" },
    catalog: {
      description: "Deterministic deploy runbook for the tunnel-fronted hub.",
      tags: ["ops", "deploy"],
      category: "operations",
      related: ["rollback-runbook", "health-check"]
    },
    activation: {
      positive: [
        { id: "trigger-001", kind: "intent", text: "operator asks to deploy the hub" },
        { id: "trigger-002", kind: "path-glob", pattern: "scripts/deploy.sh", matchOn: "changed" }
      ],
      exclusions: [{ id: "exclude-001", kind: "tool-call", toolPattern: "github.push_branch", phase: "before" }],
      invocation: "implicit-or-explicit",
      requirements: [
        {
          id: "clause-001",
          strength: "required",
          expression: { allOf: [{ kind: "runtime-feature", feature: "support-files" }] }
        },
        {
          id: "clause-002",
          strength: "recommended",
          expression: {
            anyOf: [
              { kind: "hub-tool", name: "hub.invoke_tool" },
              { kind: "mcp-server", server: "serai", tools: ["hub_session_start"] }
            ]
          }
        }
      ],
      declaredRiskClass: "write",
      verification: {
        mode: "all",
        checks: [
          { id: "check-001", kind: "receipt", status: "executed", minCount: 1, toolPattern: "deploy.*" },
          { id: "check-002", kind: "support-script", path: "scripts/verify.sh", expectedExitCode: 0 }
        ]
      }
    },
    content: {
      procedure: {
        mediaType: "text/markdown",
        encoding: "utf-8",
        text: PROCEDURE_TEXT,
        digest: skillProcedureDigestV1(PROCEDURE_TEXT)
      },
      support: [
        {
          path: "references/background.md",
          kind: "reference",
          purpose: "Background the operator wrote by hand.",
          mediaType: "text/markdown",
          content: referenceContent,
          digest: skillSupportDigestV1(referenceContent)
        },
        {
          path: "scripts/verify.sh",
          kind: "script",
          purpose: "Deterministic post-deploy verification.",
          mediaType: "text/x-shellscript",
          content: scriptContent,
          digest: skillSupportDigestV1(scriptContent)
        },
        {
          path: "assets/badge.png",
          kind: "asset",
          purpose: "Status badge rendered by the runbook.",
          mediaType: "image/png",
          content: assetContent,
          digest: skillSupportDigestV1(assetContent)
        }
      ]
    }
  };
}

function baseManifest(): SkillPackageManifestV1 {
  const artifact = baseArtifact();
  return {
    schema: SKILL_PACKAGE_SCHEMA_V1,
    binding: { skillId: SKILL_ID, workspaceId: WORKSPACE_ID, scope: "project", projectId: PROJECT_ID },
    artifactDigest: skillArtifactDigest(artifact),
    artifact,
    lineage: { parents: [{ relation: "revision-of", skillId: SKILL_ID, slug: "deploy-runbook" }] },
    provenance: {
      source: {
        kind: "connected-agent",
        actorId: ACTOR_ID,
        sessionId: "77777777-7777-4777-8777-777777777777",
        authoredAt: "2026-08-07T12:00:00.000Z",
        receiptIds: [RECEIPT_ID]
      },
      attestations: [
        {
          kind: "validation",
          subjectDigest: skillArtifactDigest(artifact),
          validatorVersion: "skill-forge-validation.v1",
          valid: true,
          findingCodes: [],
          issuedAt: "2026-08-07T12:00:01.000Z",
          receiptIds: [RECEIPT_ID]
        },
        {
          kind: "trust-scan",
          subjectDigest: skillArtifactDigest(artifact),
          scannerVersion: "skill-trust.v1",
          verdict: "clean",
          findingCodes: [],
          issuedAt: "2026-08-07T12:00:02.000Z",
          receiptIds: []
        }
      ]
    }
  };
}

function baseRecord(): SkillPackageRecordV1 {
  const manifest = baseManifest();
  return {
    id: PACKAGE_ID,
    workspaceId: WORKSPACE_ID,
    scope: "project",
    projectId: PROJECT_ID,
    candidateId: SKILL_ID,
    name: manifest.artifact.identity.slug,
    version: manifest.artifact.identity.semanticVersion,
    status: "active",
    origin: "agent",
    sourceUri: skillPackageSourceUriV1(SKILL_ID, PACKAGE_ID),
    packageDigest: skillPackageDigest(manifest),
    sourceReceiptIds: [RECEIPT_ID],
    manifest,
    createdAt: "2026-08-07T12:00:03.000Z"
  };
}

function rawManifest(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(baseManifest())) as Record<string, unknown>;
}

/**
 * Recomputes `artifactDigest` after an intentional artifact mutation so a test
 * about some other rule is not answered by an incidental digest mismatch.
 */
function resign(raw: Record<string, unknown>): Record<string, unknown> {
  try {
    raw.artifactDigest = skillArtifactDigest(raw.artifact as SkillPackageArtifactV1);
  } catch {
    // The normalizer takes a typed artifact; a deliberately malformed one cannot be
    // re-signed. The strict parser must reject such input before it ever normalizes,
    // so leaving the stale digest in place is fine for those cases.
  }
  return raw;
}

function rawRecord(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(baseRecord())) as Record<string, unknown>;
}

function strict(input: unknown) {
  return parseSkillPackageV1(input, { mode: "strict" });
}

function migration(input: unknown) {
  return parseSkillPackageV1(input, { mode: "legacy-migration" });
}

function errorCodes(diagnostics: SkillPackageMigrationDiagnostic[]): string[] {
  return diagnostics.filter((diagnostic) => diagnostic.severity === "error").map((diagnostic) => diagnostic.code);
}

function firstError(diagnostics: SkillPackageMigrationDiagnostic[]): SkillPackageMigrationDiagnostic {
  const found = diagnostics.find((diagnostic) => diagnostic.severity === "error");
  if (!found) throw new Error(`expected at least one error diagnostic, got ${JSON.stringify(diagnostics)}`);
  return found;
}

describe("content digests", () => {
  it("hashes exact bytes rather than a stableJson envelope", () => {
    expect(skillProcedureDigestV1("abc")).toBe(skillContentDigestV1(Buffer.from("abc", "utf8")));
    expect(skillProcedureDigestV1("abc")).toMatch(/^[a-f0-9]{64}$/);
    expect(skillProcedureDigestV1("abc")).not.toBe(skillProcedureDigestV1('"abc"'));
  });

  it("gives a base64 asset and its utf-8 twin the same digest for the same bytes", () => {
    const text = "identical bytes";
    expect(skillSupportDigestV1({ encoding: "base64", data: Buffer.from(text, "utf8").toString("base64") })).toBe(
      skillSupportDigestV1({ encoding: "utf-8", text })
    );
  });

  it("separates the portable artifact digest from the provenance-bound package digest", () => {
    const manifest = baseManifest();
    const reprovenanced = normalizeSkillPackageManifestV1({
      ...manifest,
      provenance: {
        ...manifest.provenance,
        source: {
          kind: "legacy-migration",
          candidateId: SKILL_ID,
          migratedAt: "2026-08-07T13:00:00.000Z",
          receiptIds: []
        }
      }
    });

    expect(skillArtifactDigest(reprovenanced.artifact)).toBe(skillArtifactDigest(manifest.artifact));
    expect(skillPackageDigest(reprovenanced)).not.toBe(skillPackageDigest(manifest));
  });

  it("keeps publication status and timestamps out of the package digest", () => {
    const record = baseRecord();
    const rotated: SkillPackageRecordV1 = { ...record, status: "deprecated", createdAt: "2030-01-01T00:00:00.000Z" };
    expect(skillPackageDigest(rotated.manifest)).toBe(record.packageDigest);
  });
});

describe("normalizeSkillPackageArtifactV1", () => {
  it("sorts every structurally unordered array without touching authored order inside a clause", () => {
    const artifact = baseArtifact();
    artifact.catalog.tags = ["ops", "deploy", "a11y"];
    artifact.catalog.related = ["rollback-runbook", "health-check"];
    const normalized = normalizeSkillPackageArtifactV1(artifact);

    expect(normalized.catalog.tags).toEqual(["a11y", "deploy", "ops"]);
    expect(normalized.catalog.related).toEqual(["health-check", "rollback-runbook"]);
    expect(normalized.activation.positive.map((predicate) => predicate.id)).toEqual(["trigger-001", "trigger-002"]);
    expect(normalized.activation.requirements.map((clause) => clause.id)).toEqual(["clause-001", "clause-002"]);
    expect(normalized.activation.verification.checks.map((check) => check.id)).toEqual(["check-001", "check-002"]);
    expect(normalized.content.support.map((resource) => resource.path)).toEqual([
      "assets/badge.png",
      "references/background.md",
      "scripts/verify.sh"
    ]);

    const clause = normalized.activation.requirements[1]!;
    const anyOf = "anyOf" in clause.expression ? clause.expression.anyOf : [];
    expect(anyOf.map((capability) => capability.kind)).toEqual(["hub-tool", "mcp-server"]);
  });

  it("drops the one documented empty form (mcp-server tools: [])", () => {
    const artifact = baseArtifact();
    artifact.activation.requirements[0] = {
      id: "clause-001",
      strength: "required",
      expression: { allOf: [{ kind: "mcp-server", server: "serai", tools: [] }] }
    };
    const normalized = normalizeSkillPackageArtifactV1(artifact);
    const clause = normalized.activation.requirements[0]!;
    const allOf = "allOf" in clause.expression ? clause.expression.allOf : [];
    expect(allOf[0]).toEqual({ kind: "mcp-server", server: "serai" });
  });

  it("preserves procedural bytes exactly and does not mutate its input", () => {
    const artifact = baseArtifact();
    const before = JSON.stringify(artifact);
    const normalized = normalizeSkillPackageArtifactV1(artifact);

    expect(normalized.content.procedure.text).toBe(PROCEDURE_TEXT);
    expect(normalized.content.procedure.text).toContain("\r\n");
    expect(normalized.content.procedure.text.endsWith("   \n\n")).toBe(true);
    expect(JSON.stringify(artifact)).toBe(before);
  });

  it("is idempotent", () => {
    const once = normalizeSkillPackageArtifactV1(baseArtifact());
    expect(normalizeSkillPackageArtifactV1(once)).toEqual(once);
  });
});

describe("canonical serialization", () => {
  it("keeps the SSPP source text-safe without changing lineage normalization", () => {
    const manifest = baseManifest();
    manifest.lineage.parents = [
      {
        relation: "revision-of",
        skillId: "22222222-2222-4222-8222-222222222222",
        slug: "alpha"
      },
      {
        relation: "revision-of",
        skillId: "11111111-1111-4111-8111-111111111111",
        slug: "zeta"
      },
      {
        relation: "fork-of",
        packageId: PACKAGE_ID,
        artifactDigest: "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
      }
    ];

    const normalized = normalizeSkillPackageManifestV1(manifest);
    expect(normalized.lineage.parents).toEqual([
      {
        relation: "fork-of",
        packageId: PACKAGE_ID,
        artifactDigest: "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
      },
      {
        relation: "revision-of",
        skillId: "11111111-1111-4111-8111-111111111111",
        slug: "zeta"
      },
      {
        relation: "revision-of",
        skillId: "22222222-2222-4222-8222-222222222222",
        slug: "alpha"
      }
    ]);
    expect(skillPackageDigest(manifest)).toBe("374f3738e6b0d4fe7c19919d6b653b26891bcfc0be26c35c16d7710b40be6a21");

    const source = readFileSync(new URL("../src/skill-package-v1.ts", import.meta.url));
    expect(source.includes(0)).toBe(false);
  });

  it("is byte-identical for repeated calls on the same input", () => {
    const manifest = baseManifest();
    expect(serializeSkillPackageManifestV1(manifest)).toBe(serializeSkillPackageManifestV1(manifest));
  });

  it("is byte-identical when structurally unordered input is permuted", () => {
    const manifest = baseManifest();
    const permuted = baseManifest();
    permuted.artifact.catalog.tags = [...permuted.artifact.catalog.tags].reverse();
    permuted.artifact.catalog.related = [...permuted.artifact.catalog.related].reverse();
    permuted.artifact.activation.positive = [...permuted.artifact.activation.positive].reverse();
    permuted.artifact.activation.requirements = [...permuted.artifact.activation.requirements].reverse();
    permuted.artifact.activation.verification.checks = [...permuted.artifact.activation.verification.checks].reverse();
    permuted.artifact.content.support = [...permuted.artifact.content.support].reverse();

    expect(serializeSkillPackageManifestV1(permuted)).toBe(serializeSkillPackageManifestV1(manifest));
    expect(skillPackageDigest(permuted)).toBe(skillPackageDigest(manifest));
    expect(serializeSkillPackageArtifactV1(permuted.artifact)).toBe(serializeSkillPackageArtifactV1(manifest.artifact));
  });

  it("golden fixture: a minimal manifest serializes to one exact canonical string", () => {
    const text = "# Golden\n";
    const artifact: SkillPackageArtifactV1 = {
      identity: { slug: "golden", displayName: "Golden", semanticVersion: "0.1.0" },
      catalog: { description: "Golden fixture.", tags: [], related: [] },
      activation: {
        positive: [{ id: "trigger-001", kind: "manual" }],
        exclusions: [],
        invocation: "explicit-only",
        requirements: [],
        declaredRiskClass: "read",
        verification: { mode: "none", checks: [] }
      },
      content: {
        procedure: { mediaType: "text/markdown", encoding: "utf-8", text, digest: skillProcedureDigestV1(text) },
        support: []
      }
    };
    const manifest: SkillPackageManifestV1 = {
      schema: SKILL_PACKAGE_SCHEMA_V1,
      binding: { skillId: SKILL_ID, workspaceId: WORKSPACE_ID, scope: "global" },
      artifactDigest: skillArtifactDigest(artifact),
      artifact,
      lineage: { parents: [] },
      provenance: {
        source: { kind: "legacy-migration", candidateId: SKILL_ID, migratedAt: "2026-08-07T12:00:00.000Z", receiptIds: [] },
        attestations: []
      }
    };

    expect(serializeSkillPackageManifestV1(manifest)).toBe(
      '{"artifact":{"activation":{"declaredRiskClass":"read","exclusions":[],"invocation":"explicit-only","positive":[{"id":"trigger-001","kind":"manual"}],"requirements":[],"verification":{"checks":[],"mode":"none"}},"catalog":{"description":"Golden fixture.","related":[],"tags":[]},"content":{"procedure":{"digest":"859c6352ea55ca0b218285fbd4866df877912e3fab76e953e77f3b70f478f16a","encoding":"utf-8","mediaType":"text/markdown","text":"# Golden\\n"},"support":[]},"identity":{"displayName":"Golden","semanticVersion":"0.1.0","slug":"golden"}},"artifactDigest":"015905fb4c68161869dc967f165da7f9e23129ddc7d772b61a8c2c93a7cdf38f","binding":{"scope":"global","skillId":"11111111-1111-4111-8111-111111111111","workspaceId":"22222222-2222-4222-8222-222222222222"},"lineage":{"parents":[]},"provenance":{"attestations":[],"source":{"candidateId":"11111111-1111-4111-8111-111111111111","kind":"legacy-migration","migratedAt":"2026-08-07T12:00:00.000Z","receiptIds":[]}},"schema":"serai.skill-package.v1"}'
    );
    // The golden bytes are the canonical form: parsing them back must be a no-op.
    expect(decodeSkillPackageManifestV1(JSON.parse(serializeSkillPackageManifestV1(manifest)))).toEqual(manifest);
  });

  it("round-trips: parse(serialize(m)) re-serializes byte-identically", () => {
    const manifest = baseManifest();
    const serialized = serializeSkillPackageManifestV1(manifest);
    const parsed = strict(JSON.parse(serialized));

    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.package).toEqual(normalizeSkillPackageManifestV1(manifest));
    expect(serializeSkillPackageManifestV1(parsed.package!)).toBe(serialized);
  });
});

describe("version gate", () => {
  it.each([
    ["serai.skill-package.v2", /unsupported-schema at manifest\.schema: expected serai\.skill-package\.v1 but received "serai\.skill-package\.v2"/],
    ["", /unsupported-schema at manifest\.schema/],
    ["serai.template.v1", /unsupported-schema at manifest\.schema/]
  ])("rejects schema %s instead of coercing it", (schema, pattern) => {
    const raw = rawManifest();
    raw.schema = schema;
    const result = strict(raw);

    expect(result.package).toBeUndefined();
    expect(errorCodes(result.diagnostics)).toEqual(["unsupported-schema"]);
    expect(() => decodeSkillPackageManifestV1(raw)).toThrow(pattern);
  });

  it("rejects a missing schema in both modes and stops before field decoding", () => {
    const raw = rawManifest();
    delete raw.schema;

    for (const mode of ["strict", "legacy-migration"] as const) {
      const result = parseSkillPackageV1(raw, { mode });
      expect(result.package).toBeUndefined();
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]).toMatchObject({ code: "unsupported-schema", path: "manifest.schema" });
    }
  });
});

describe("strict unknown-key rejection", () => {
  it.each([
    [
      "top-level extension bag",
      (raw: Record<string, unknown>) => {
        raw.extensions = { anything: true };
      },
      "manifest.extensions"
    ],
    [
      "identity metadata bag",
      (raw: Record<string, unknown>) => {
        asRecord(asRecord(raw.artifact).identity).metadata = { hidden: 1 };
      },
      "manifest.artifact.identity.metadata"
    ],
    [
      "legacy asserted compatibility",
      (raw: Record<string, unknown>) => {
        asRecord(raw.artifact).compatibility = ["claude-code"];
      },
      "manifest.artifact.compatibility"
    ],
    [
      "capability variant extra field",
      (raw: Record<string, unknown>) => {
        const clause = asRecord(asArray(asRecord(asRecord(raw.artifact).activation).requirements)[0]);
        asRecord(asArray(asRecord(clause.expression).allOf)[0]).vaultId = "vault_123";
      },
      "manifest.artifact.activation.requirements[0].expression.allOf[0].vaultId"
    ],
    [
      "support resource extra field",
      (raw: Record<string, unknown>) => {
        asRecord(asArray(asRecord(asRecord(raw.artifact).content).support)[0]).license = "private";
      },
      "manifest.artifact.content.support[0].license"
    ],
    [
      "provenance signature blob",
      (raw: Record<string, unknown>) => {
        asRecord(raw.provenance).signature = "MEUCIQ";
      },
      "manifest.provenance.signature"
    ]
  ])("rejects an unknown key: %s", (_label, mutate, path) => {
    const raw = rawManifest();
    mutate(raw);
    const result = strict(raw);

    expect(result.package).toBeUndefined();
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ severity: "error", code: "unknown-key", path })
    );
    expect(() => decodeSkillPackageManifestV1(raw)).toThrow(SkillPackageCodecError);
  });

  it("downgrades unknown keys to unmapped-legacy-key warnings in migration mode", () => {
    const raw = rawManifest();
    raw.extensions = { anything: true };
    asRecord(raw.artifact).compatibility = ["claude-code"];
    const result = migration(raw);

    expect(result.package).toBeDefined();
    expect(errorCodes(result.diagnostics)).toEqual([]);
    expect(result.diagnostics).toContainEqual({
      severity: "warning",
      code: "unmapped-legacy-key",
      path: "manifest.extensions",
      detail: 'key "extensions" has no v1 destination and was dropped'
    });
    expect(Object.keys(result.package!)).not.toContain("extensions");
    expect(Object.keys(result.package!.artifact)).not.toContain("compatibility");
  });
});

describe("shape rejection", () => {
  it.each([
    [null, "invalid-type"],
    [undefined, "missing-field"],
    ["serai.skill-package.v1", "invalid-type"],
    [[], "invalid-type"],
    [42, "invalid-type"]
  ])("rejects non-object input %p", (input, code) => {
    const result = strict(input);
    expect(result.package).toBeUndefined();
    expect(errorCodes(result.diagnostics)).toEqual([code]);
  });

  it("reports every missing required branch of an otherwise empty v1 envelope", () => {
    const result = strict({ schema: SKILL_PACKAGE_SCHEMA_V1 });
    expect(result.package).toBeUndefined();
    const paths = result.diagnostics.map((diagnostic) => diagnostic.path);
    expect(paths).toEqual(
      expect.arrayContaining(["manifest.binding", "manifest.artifact", "manifest.lineage", "manifest.provenance", "manifest.artifactDigest"])
    );
  });

  it.each([
    ["manifest.artifact.identity.displayName", (raw: Record<string, unknown>) => {
      asRecord(asRecord(raw.artifact).identity).displayName = "   ";
    }, "invalid-value"],
    ["manifest.artifact.identity.semanticVersion", (raw: Record<string, unknown>) => {
      asRecord(asRecord(raw.artifact).identity).semanticVersion = "1.2";
    }, "invalid-value"],
    ["manifest.artifact.identity.slug", (raw: Record<string, unknown>) => {
      asRecord(asRecord(raw.artifact).identity).slug = "Deploy Runbook";
    }, "invalid-value"],
    ["manifest.artifact.catalog.description", (raw: Record<string, unknown>) => {
      asRecord(asRecord(raw.artifact).catalog).description = "";
    }, "invalid-value"],
    ["manifest.artifact.catalog.tags", (raw: Record<string, unknown>) => {
      asRecord(asRecord(raw.artifact).catalog).tags = "ops";
    }, "invalid-type"],
    ["manifest.artifact.catalog.tags[0]", (raw: Record<string, unknown>) => {
      asRecord(asRecord(raw.artifact).catalog).tags = [7];
    }, "invalid-type"],
    ["manifest.artifact.activation.declaredRiskClass", (raw: Record<string, unknown>) => {
      asRecord(asRecord(raw.artifact).activation).declaredRiskClass = "catastrophic";
    }, "invalid-value"],
    ["manifest.artifact.activation.invocation", (raw: Record<string, unknown>) => {
      asRecord(asRecord(raw.artifact).activation).invocation = "always";
    }, "invalid-value"],
    ["manifest.provenance.source.authoredAt", (raw: Record<string, unknown>) => {
      asRecord(asRecord(raw.provenance).source).authoredAt = "last tuesday";
    }, "invalid-value"],
    ["manifest.artifactDigest", (raw: Record<string, unknown>) => {
      raw.artifactDigest = "NOTAHEXDIGEST";
    }, "invalid-value"]
  ])("rejects %s with code %s", (path, mutate, code) => {
    const raw = rawManifest();
    mutate(raw);
    const result = strict(raw);

    expect(result.package).toBeUndefined();
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ severity: "error", code, path }));
  });
});

describe("scope invariants", () => {
  it("rejects project scope without a projectId", () => {
    const raw = rawManifest();
    delete asRecord(raw.binding).projectId;
    const result = strict(raw);

    expect(result.package).toBeUndefined();
    expect(firstError(result.diagnostics)).toEqual({
      severity: "error",
      code: "scope-invariant",
      path: "manifest.binding.projectId",
      detail: "project scope requires projectId"
    });
  });

  it("rejects global scope carrying a projectId", () => {
    const raw = rawManifest();
    asRecord(raw.binding).scope = "global";
    const result = strict(raw);

    expect(result.package).toBeUndefined();
    expect(firstError(result.diagnostics).detail).toBe("global scope forbids projectId");
  });

  it("accepts a global-scoped package with no projectId key at all", () => {
    const raw = rawManifest();
    asRecord(raw.binding).scope = "global";
    delete asRecord(raw.binding).projectId;
    // The artifact is unchanged, so only the binding-bearing package digest moves.
    const result = strict(raw);

    expect(errorCodes(result.diagnostics)).toEqual([]);
    expect(result.package!.binding).toEqual({ skillId: SKILL_ID, workspaceId: WORKSPACE_ID, scope: "global" });
    expect(Object.hasOwn(result.package!.binding, "projectId")).toBe(false);
  });
});

describe("digest verification", () => {
  it.each([
    [
      "manifest.artifact.content.procedure.digest",
      (raw: Record<string, unknown>) => {
        asRecord(asRecord(asRecord(raw.artifact).content).procedure).text = `${PROCEDURE_TEXT}tampered\n`;
      }
    ],
    [
      "manifest.artifact.content.support[0].digest",
      (raw: Record<string, unknown>) => {
        asRecord(asRecord(asArray(asRecord(asRecord(raw.artifact).content).support)[0]).content).text = "swapped";
      }
    ],
    [
      "manifest.artifactDigest",
      (raw: Record<string, unknown>) => {
        raw.artifactDigest = "a".repeat(64);
      }
    ]
  ])("rejects a %s mismatch", (path, mutate) => {
    const raw = rawManifest();
    mutate(raw);
    const result = strict(raw);

    expect(result.package).toBeUndefined();
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ severity: "error", code: "digest-mismatch", path })
    );
  });

  it("rejects a base64 asset whose decoded bytes do not match its digest", () => {
    const raw = rawManifest();
    const asset = asRecord(asArray(asRecord(asRecord(raw.artifact).content).support)[2]);
    asRecord(asset.content).data = Buffer.from("different bytes", "utf8").toString("base64");
    const result = strict(raw);

    expect(result.package).toBeUndefined();
    expect(firstError(result.diagnostics).code).toBe("digest-mismatch");
    expect(firstError(result.diagnostics).detail).toMatch(/decoded content bytes hash to [a-f0-9]{64}$/);
  });

  it("still rejects a digest mismatch in legacy-migration mode", () => {
    const raw = rawManifest();
    asRecord(asRecord(asRecord(raw.artifact).content).procedure).digest = "b".repeat(64);
    const result = migration(raw);

    expect(result.package).toBeUndefined();
    expect(errorCodes(result.diagnostics)).toContain("digest-mismatch");
  });
});

describe("duplicate identifiers", () => {
  it.each([
    [
      "activation predicate",
      (raw: Record<string, unknown>) => {
        asArray(asRecord(asRecord(raw.artifact).activation).exclusions)[0] = {
          id: "trigger-001",
          kind: "intent",
          text: "duplicate id across slots"
        };
      },
      /duplicate activation predicate id "trigger-001"/
    ],
    [
      "requirement clause",
      (raw: Record<string, unknown>) => {
        const clauses = asArray(asRecord(asRecord(raw.artifact).activation).requirements);
        asRecord(clauses[1]).id = "clause-001";
      },
      /duplicate requirement clause id "clause-001"/
    ],
    [
      "verification check",
      (raw: Record<string, unknown>) => {
        const checks = asArray(asRecord(asRecord(asRecord(raw.artifact).activation).verification).checks);
        asRecord(checks[1]).id = "check-001";
      },
      /duplicate check id "check-001"/
    ]
  ])("rejects a duplicate %s id", (_label, mutate, pattern) => {
    const raw = rawManifest();
    mutate(raw);
    const result = strict(raw);

    expect(result.package).toBeUndefined();
    expect(errorCodes(result.diagnostics)).toContain("duplicate-id");
    expect(result.diagnostics.map((diagnostic) => diagnostic.detail).join("\n")).toMatch(pattern);
  });

  it("rejects a duplicate support path", () => {
    const raw = rawManifest();
    const support = asArray(asRecord(asRecord(raw.artifact).content).support);
    asRecord(support[1]).path = "references/background.md";
    const result = strict(raw);

    expect(result.package).toBeUndefined();
    expect(result.diagnostics.map((diagnostic) => diagnostic.detail).join("\n")).toMatch(
      /duplicate support path "references\/background\.md"/
    );
  });

  it("rejects a duplicate lineage reference", () => {
    const raw = rawManifest();
    asRecord(raw.lineage).parents = [
      { relation: "revision-of", skillId: SKILL_ID, slug: "deploy-runbook" },
      { relation: "revision-of", skillId: SKILL_ID, slug: "deploy-runbook" }
    ];
    const result = strict(raw);

    expect(result.package).toBeUndefined();
    expect(errorCodes(result.diagnostics)).toContain("duplicate-id");
  });

  it("rejects a lineage parent with no locator", () => {
    const raw = rawManifest();
    asRecord(raw.lineage).parents = [{ relation: "fork-of" }];
    const result = strict(raw);

    expect(result.package).toBeUndefined();
    expect(firstError(result.diagnostics).detail).toMatch(/requires at least one locator/);
  });
});

describe("activation contract", () => {
  it("rejects an empty positive set unless invocation is explicit-only", () => {
    const raw = rawManifest();
    asRecord(asRecord(raw.artifact).activation).positive = [];
    const rejected = strict(resign(raw));
    expect(rejected.package).toBeUndefined();
    expect(firstError(rejected.diagnostics).detail).toMatch(/only valid with invocation explicit-only/);

    asRecord(asRecord(raw.artifact).activation).invocation = "explicit-only";
    const accepted = strict(resign(raw));
    expect(errorCodes(accepted.diagnostics)).toEqual([]);
    expect(accepted.package!.artifact.activation.positive).toEqual([]);
  });

  it("permits a manual predicate only in the positive slot", () => {
    const raw = rawManifest();
    asArray(asRecord(asRecord(raw.artifact).activation).exclusions)[0] = { id: "exclude-001", kind: "manual" };
    const result = strict(raw);

    expect(result.package).toBeUndefined();
    expect(firstError(result.diagnostics)).toMatchObject({
      code: "invalid-value",
      path: "manifest.artifact.activation.exclusions[0].kind",
      detail: "manual predicates are only valid in activation.positive"
    });
  });

  it.each([
    ["unknown predicate kind", { id: "trigger-003", kind: "vibes", text: "unmapped" }, "manifest.artifact.activation.positive[2].kind"],
    ["unknown lifecycle event", { id: "trigger-003", kind: "lifecycle-event", event: "on-boot" }, "manifest.artifact.activation.positive[2].event"],
    ["traversal path glob", { id: "trigger-003", kind: "path-glob", pattern: "../secrets/**", matchOn: "opened" }, "manifest.artifact.activation.positive[2].pattern"],
    ["absolute path glob", { id: "trigger-003", kind: "path-glob", pattern: "/etc/**", matchOn: "opened" }, "manifest.artifact.activation.positive[2].pattern"],
    ["invalid tool phase", { id: "trigger-003", kind: "tool-call", toolPattern: "x", phase: "during" }, "manifest.artifact.activation.positive[2].phase"],
    ["empty intent text", { id: "trigger-003", kind: "intent", text: "" }, "manifest.artifact.activation.positive[2].text"],
    ["empty predicate id", { id: "", kind: "intent", text: "still invalid" }, "manifest.artifact.activation.positive[2].id"]
  ])("rejects %s", (_label, predicate, path) => {
    const raw = rawManifest();
    asArray(asRecord(asRecord(raw.artifact).activation).positive).push(predicate);
    const result = strict(raw);

    expect(result.package).toBeUndefined();
    expect(result.diagnostics.map((diagnostic) => diagnostic.path)).toContain(path);
  });
});

describe("requirement clauses", () => {
  function withClause(expression: unknown): ReturnType<typeof strict> {
    const raw = rawManifest();
    asRecord(asRecord(raw.artifact).activation).requirements = [
      { id: "clause-001", strength: "required", expression }
    ];
    return strict(resign(raw));
  }

  it.each([
    ["both allOf and anyOf", { allOf: [{ kind: "hub-tool", name: "a" }], anyOf: [{ kind: "hub-tool", name: "b" }] }],
    ["neither allOf nor anyOf", {}],
    ["an empty allOf", { allOf: [] }],
    ["an empty anyOf", { anyOf: [] }]
  ])("rejects an expression with %s", (_label, expression) => {
    const result = withClause(expression);
    expect(result.package).toBeUndefined();
    expect(errorCodes(result.diagnostics)).toContain("invalid-value");
  });

  it.each([
    ["unknown capability kind", { kind: "kubernetes-cluster", name: "prod" }],
    ["empty executable command", { kind: "executable", command: "" }],
    ["unknown runtime feature", { kind: "runtime-feature", feature: "telepathy" }],
    ["invalid version constraint operator", { kind: "executable", command: "git", version: { operator: "newer-than", version: "1.0.0" } }],
    ["non-semver version constraint", { kind: "executable", command: "git", version: { operator: "at-least", version: "latest" } }],
    ["empty support-access modes", { kind: "support-access", modes: [], fileKinds: ["script"] }],
    ["empty support-access fileKinds", { kind: "support-access", modes: ["read"], fileKinds: [] }],
    ["unknown support-access mode", { kind: "support-access", modes: ["delete"], fileKinds: ["script"] }],
    ["non-kebab skill-package slug", { kind: "skill-package", slug: "Deploy Runbook" }],
    ["invalid skill dependency digest", { kind: "skill-package", slug: "other", artifactDigest: "zz" }]
  ])("rejects capability: %s", (_label, capability) => {
    const result = withClause({ allOf: [capability] });
    expect(result.package).toBeUndefined();
    expect(result.diagnostics.some((diagnostic) => diagnostic.severity === "error")).toBe(true);
  });

  it("keeps a credential binding logical and rejects a vault id field", () => {
    const accepted = withClause({ allOf: [{ kind: "credential-binding", key: "deploy_ssh", provider: "contabo" }] });
    expect(errorCodes(accepted.diagnostics)).toEqual([]);

    const rejected = withClause({ allOf: [{ kind: "credential-binding", key: "deploy_ssh", vaultId: "vault_123" }] });
    expect(rejected.package).toBeUndefined();
    expect(errorCodes(rejected.diagnostics)).toContain("unknown-key");
  });

  it("normalizes mcp-server tools: [] to an absent field", () => {
    const result = withClause({ allOf: [{ kind: "mcp-server", server: "serai", tools: [] }] });
    const clause = result.package!.artifact.activation.requirements[0]!;
    const allOf = "allOf" in clause.expression ? clause.expression.allOf : [];
    expect(allOf[0]).toEqual({ kind: "mcp-server", server: "serai" });
  });
});

describe("verification contract", () => {
  function withVerification(verification: unknown): ReturnType<typeof strict> {
    const raw = rawManifest();
    asRecord(asRecord(raw.artifact).activation).verification = verification;
    return strict(resign(raw));
  }

  it("rejects mode none with checks", () => {
    const result = withVerification({ mode: "none", checks: [{ id: "check-001", kind: "operator-acceptance" }] });
    expect(result.package).toBeUndefined();
    expect(firstError(result.diagnostics).detail).toBe("verification mode none requires an empty checks array");
  });

  it.each([["all"], ["any"]])("rejects mode %s with no checks", (mode) => {
    const result = withVerification({ mode, checks: [] });
    expect(result.package).toBeUndefined();
    expect(firstError(result.diagnostics).detail).toBe(`verification mode ${mode} requires at least one check`);
  });

  it("rejects a receipt check with minCount below 1", () => {
    const result = withVerification({ mode: "all", checks: [{ id: "c", kind: "receipt", status: "executed", minCount: 0 }] });
    expect(result.package).toBeUndefined();
    expect(firstError(result.diagnostics).detail).toBe("expected an integer >= 1");
  });

  it("rejects digest-equals without a digest and a digest on other expectations", () => {
    const missing = withVerification({
      mode: "all",
      checks: [{ id: "c", kind: "artifact", selector: { kind: "path-glob", pattern: "dist/**" }, expectation: "digest-equals" }]
    });
    expect(firstError(missing.diagnostics)).toMatchObject({
      code: "missing-field",
      detail: "expectation digest-equals requires expectedDigest"
    });

    const extra = withVerification({
      mode: "all",
      checks: [
        {
          id: "c",
          kind: "artifact",
          selector: { kind: "path-glob", pattern: "dist/**" },
          expectation: "exists",
          expectedDigest: "a".repeat(64)
        }
      ]
    });
    expect(firstError(extra.diagnostics).detail).toMatch(/only valid with expectation digest-equals \(got exists\)/);
  });

  it("rejects a support-script check that names a script the package does not carry", () => {
    const result = withVerification({
      mode: "all",
      checks: [{ id: "c", kind: "support-script", path: "scripts/missing.sh", expectedExitCode: 0 }]
    });
    expect(result.package).toBeUndefined();
    expect(firstError(result.diagnostics).detail).toMatch(/is not an included script resource/);
  });

  it("rejects a support-script check outside scripts/", () => {
    const result = withVerification({
      mode: "all",
      checks: [{ id: "c", kind: "support-script", path: "references/verify.sh", expectedExitCode: 0 }]
    });
    expect(result.package).toBeUndefined();
    expect(firstError(result.diagnostics).detail).toBe("support-script path must live under scripts/");
  });
});

describe("content envelope", () => {
  it("rejects base64 content on a non-asset support kind", () => {
    const raw = rawManifest();
    const reference = asRecord(asArray(asRecord(asRecord(raw.artifact).content).support)[0]);
    const bytes = Buffer.from("still a reference", "utf8");
    reference.content = { encoding: "base64", data: bytes.toString("base64") };
    reference.digest = skillContentDigestV1(bytes);
    const result = strict(raw);

    expect(result.package).toBeUndefined();
    expect(firstError(result.diagnostics).detail).toMatch(/base64 content is only allowed for kind "asset" \(got "reference"\)/);
  });

  it("rejects a support asset whose decoded bytes exceed 1 MiB", () => {
    const raw = rawManifest();
    const asset = asRecord(asArray(asRecord(asRecord(raw.artifact).content).support)[2]);
    const oversized = Buffer.alloc(SKILL_PACKAGE_MAX_SUPPORT_BYTES + 1, 0x41);
    asset.content = { encoding: "base64", data: oversized.toString("base64") };
    asset.digest = skillContentDigestV1(oversized);
    const result = strict(raw);

    expect(result.package).toBeUndefined();
    expect(errorCodes(result.diagnostics)).toContain("limit-exceeded");
    expect(firstError(result.diagnostics).detail).toMatch(
      new RegExp(`support content exceeds ${SKILL_PACKAGE_MAX_SUPPORT_BYTES} decoded bytes \\(got ${oversized.byteLength}\\)`)
    );
  });

  it.each([
    ["a traversal path", "references/../../etc/passwd"],
    ["an absolute path", "/etc/passwd"],
    ["a directory outside the allowlist", "secrets/token.txt"]
  ])("rejects %s for a support resource", (_label, path) => {
    const raw = rawManifest();
    asRecord(asArray(asRecord(asRecord(raw.artifact).content).support)[0]).path = path;
    const result = strict(raw);

    expect(result.package).toBeUndefined();
    expect(errorCodes(result.diagnostics)).toContain("invalid-value");
  });

  it("rejects a procedure body over the existing 100,000-character envelope", () => {
    const raw = rawManifest();
    const oversized = "x".repeat(SKILL_PACKAGE_MAX_PROCEDURE_CHARS + 1);
    const procedure = asRecord(asRecord(asRecord(raw.artifact).content).procedure);
    procedure.text = oversized;
    procedure.digest = skillProcedureDigestV1(oversized);
    const result = strict(raw);

    expect(result.package).toBeUndefined();
    expect(errorCodes(result.diagnostics)).toContain("limit-exceeded");
  });

  // SKR-8: the 100,000-character envelope is the transport ceiling and belongs on the decode
  // path. The body budget is the CONTENT contract and deliberately does NOT: decoding an
  // already-published package must not start failing because an authoring rule changed later,
  // which would be a backward-incompatible codec change with no version bump. The budget is
  // enforced at the authoring / validation / import entry points instead.
  it("does NOT apply the body budget to a decoded package", () => {
    const raw = rawManifest();
    const oversized = "abc\n".repeat(SKILL_BODY_REJECT_TOKENS + 1);
    expect(oversized.length).toBeLessThan(SKILL_PACKAGE_MAX_PROCEDURE_CHARS);
    const procedure = asRecord(asRecord(asRecord(raw.artifact).content).procedure);
    procedure.text = oversized;
    procedure.digest = skillProcedureDigestV1(oversized);
    const result = strict(resign(raw));

    expect(result.diagnostics.filter((diagnostic) => /body budget/.test(diagnostic.detail))).toEqual([]);
    expect(result.package).toBeDefined();
  });

  // No name-based branch survives: a package that merely CLAIMS a shipped bundle slug is decoded
  // exactly like any other. (An earlier revision let that string buy an escape from the budget.)
  it("treats a package claiming a shipped bundle slug exactly like any other", () => {
    const raw = rawManifest();
    const oversized = "abc\n".repeat(SKILL_BODY_REJECT_TOKENS + 1);
    const procedure = asRecord(asRecord(asRecord(raw.artifact).content).procedure);
    procedure.text = oversized;
    procedure.digest = skillProcedureDigestV1(oversized);
    asRecord(asRecord(raw.artifact).identity).slug = KNOWN_OVERSIZED_SHIPPED_SKILL_SLUGS[0] ?? "serai-codex-fleet";
    const claimed = strict(raw);

    const control = rawManifest();
    const controlProcedure = asRecord(asRecord(asRecord(control.artifact).content).procedure);
    controlProcedure.text = oversized;
    controlProcedure.digest = skillProcedureDigestV1(oversized);
    const plain = strict(control);

    expect(errorCodes(claimed.diagnostics)).toEqual(errorCodes(plain.diagnostics));
    expect(claimed.diagnostics.filter((diagnostic) => /body budget/.test(diagnostic.detail))).toEqual([]);
  });

  it("rejects a secret in the procedure body through the existing validator", () => {
    const raw = rawManifest();
    const leaky = `${PROCEDURE_TEXT}\nexport TOKEN=sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx\n`;
    const procedure = asRecord(asRecord(asRecord(raw.artifact).content).procedure);
    procedure.text = leaky;
    procedure.digest = skillProcedureDigestV1(leaky);
    const raw2 = { ...raw, artifactDigest: undefined };
    delete asRecord(raw2).artifactDigest;
    const result = migration(raw2);

    expect(result.package).toBeUndefined();
    expect(errorCodes(result.diagnostics)).toContain("secret-detected");
  });

  it("rejects a secret in a utf-8 support file", () => {
    const raw = rawManifest();
    const leaky = "TOKEN=sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx\n";
    const reference = asRecord(asArray(asRecord(asRecord(raw.artifact).content).support)[0]);
    reference.content = { encoding: "utf-8", text: leaky };
    reference.digest = skillContentDigestV1(leaky);
    delete raw.artifactDigest;
    const result = migration(raw);

    expect(result.package).toBeUndefined();
    expect(errorCodes(result.diagnostics)).toContain("secret-detected");
  });

  it("rejects an unsupported procedure media type or encoding instead of coercing it", () => {
    for (const [key, value] of [
      ["mediaType", "text/plain"],
      ["encoding", "base64"]
    ] as const) {
      const raw = rawManifest();
      asRecord(asRecord(asRecord(raw.artifact).content).procedure)[key] = value;
      const result = strict(raw);

      expect(result.package).toBeUndefined();
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({ code: "invalid-value", path: `manifest.artifact.content.procedure.${key}` })
      );
    }
  });
});

describe("legacy-migration mode", () => {
  it("fills the documented defaults and reports each one", () => {
    const raw = rawManifest();
    const artifact = asRecord(raw.artifact);
    const activation = asRecord(artifact.activation);
    delete asRecord(artifact.catalog).tags;
    delete asRecord(artifact.catalog).related;
    delete activation.exclusions;
    delete activation.requirements;
    delete activation.invocation;
    delete activation.declaredRiskClass;
    delete activation.verification;
    delete asRecord(artifact.content).support;
    delete raw.lineage;
    delete asRecord(raw.provenance).attestations;
    delete raw.artifactDigest;

    const result = migration(raw);

    expect(errorCodes(result.diagnostics)).toEqual([]);
    const pkg = result.package!;
    expect(pkg.artifact.catalog.tags).toEqual([]);
    expect(pkg.artifact.catalog.related).toEqual([]);
    expect(pkg.artifact.activation.exclusions).toEqual([]);
    expect(pkg.artifact.activation.requirements).toEqual([]);
    expect(pkg.artifact.activation.invocation).toBe("implicit-or-explicit");
    expect(pkg.artifact.activation.declaredRiskClass).toBe("write");
    expect(pkg.artifact.activation.verification).toEqual({ mode: "none", checks: [] });
    expect(pkg.artifact.content.support).toEqual([]);
    expect(pkg.lineage).toEqual({ parents: [] });
    expect(pkg.provenance.attestations).toEqual([]);
    expect(pkg.artifactDigest).toBe(skillArtifactDigest(pkg.artifact));
    expect(
      result.diagnostics.filter((diagnostic) => diagnostic.code === "legacy-default-applied").map((diagnostic) => diagnostic.path)
    ).toEqual(
      expect.arrayContaining([
        "manifest.artifact.catalog.tags",
        "manifest.artifact.activation.exclusions",
        "manifest.artifact.activation.requirements",
        "manifest.artifact.activation.invocation",
        "manifest.artifact.activation.declaredRiskClass",
        "manifest.artifact.activation.verification",
        "manifest.artifact.content.support",
        "manifest.lineage",
        "manifest.provenance.attestations",
        "manifest.artifactDigest"
      ])
    );
    expect(
      result.diagnostics.find((diagnostic) => diagnostic.path === "manifest.artifact.activation.requirements" && diagnostic.code === "legacy-default-applied")
    ).toBeDefined();
  });

  it("records requirements-unverified rather than claiming no capabilities are needed", () => {
    const raw = rawManifest();
    delete asRecord(asRecord(raw.artifact).activation).requirements;
    delete raw.artifactDigest;
    const result = migration(raw);

    expect(result.diagnostics.map((diagnostic) => diagnostic.detail).join("\n")).toMatch(/requirements-unverified/);
  });

  it("splits a legacy numeric revision into 0.0.n and keeps semver strings intact", () => {
    const raw = rawManifest();
    asRecord(asRecord(raw.artifact).identity).semanticVersion = 7;
    delete raw.artifactDigest;
    const result = migration(raw);

    expect(result.package!.artifact.identity.semanticVersion).toBe("0.0.7");
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "legacy-default-applied",
        path: "manifest.artifact.identity.semanticVersion",
        detail: "legacy numeric revision 7 mapped to 0.0.7"
      })
    );
  });

  it("defaults a missing semantic version to 0.1.0", () => {
    const raw = rawManifest();
    delete asRecord(asRecord(raw.artifact).identity).semanticVersion;
    delete raw.artifactDigest;
    expect(migration(raw).package!.artifact.identity.semanticVersion).toBe("0.1.0");
  });

  it("recomputes missing content digests from exact bytes", () => {
    const raw = rawManifest();
    delete asRecord(asRecord(asRecord(raw.artifact).content).procedure).digest;
    delete asRecord(asArray(asRecord(asRecord(raw.artifact).content).support)[0]).digest;
    delete raw.artifactDigest;
    const result = migration(raw);

    expect(errorCodes(result.diagnostics)).toEqual([]);
    expect(result.package!.artifact.content.procedure.digest).toBe(skillProcedureDigestV1(PROCEDURE_TEXT));
  });

  it("defaults a missing support mediaType to text/plain", () => {
    const raw = rawManifest();
    delete asRecord(asArray(asRecord(asRecord(raw.artifact).content).support)[0]).mediaType;
    delete raw.artifactDigest;
    const result = migration(raw);
    const reference = result.package!.artifact.content.support.find((resource) => resource.path === "references/background.md");

    expect(reference?.mediaType).toBe("text/plain");
  });

  it("never relaxes the scope invariant", () => {
    const raw = rawManifest();
    delete asRecord(raw.binding).projectId;
    const result = migration(raw);

    expect(result.package).toBeUndefined();
    expect(errorCodes(result.diagnostics)).toContain("scope-invariant");
  });
});

describe("record decoding", () => {
  it("accepts a well-formed row and normalizes it", () => {
    const result = parseSkillPackageRecordV1(rawRecord(), { mode: "strict" });

    expect(result.diagnostics).toEqual([]);
    expect(result.record).toEqual(normalizeSkillPackageRecordV1(baseRecord()));
    expect(result.record!.sourceUri).toBe(`serai://skills/${SKILL_ID}/packages/${PACKAGE_ID}`);
  });

  it.each([
    ["record.name", (raw: Record<string, unknown>) => {
      raw.name = "other-runbook";
    }, /does not mirror artifact slug "deploy-runbook"/],
    ["record.version", (raw: Record<string, unknown>) => {
      raw.version = "9.9.9";
    }, /does not mirror semantic version "1\.2\.3"/],
    ["record.candidateId", (raw: Record<string, unknown>) => {
      raw.candidateId = PACKAGE_ID;
    }, /does not mirror binding skillId/],
    ["record.workspaceId", (raw: Record<string, unknown>) => {
      raw.workspaceId = PROJECT_ID;
    }, /does not mirror binding workspaceId/],
    ["record.sourceUri", (raw: Record<string, unknown>) => {
      raw.sourceUri = ".agents/skills/deploy-runbook";
    }, /expected canonical source URI serai:\/\/skills\//],
    ["record.origin", (raw: Record<string, unknown>) => {
      raw.origin = "imported";
    }, /is not a valid family for provenance source kind "connected-agent"/]
  ])("rejects a %s row-mirror mismatch", (path, mutate, pattern) => {
    const raw = rawRecord();
    mutate(raw);
    const result = parseSkillPackageRecordV1(raw, { mode: "strict" });

    expect(result.record).toBeUndefined();
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ severity: "error", code: "row-mirror-mismatch", path, detail: expect.stringMatching(pattern) })
    );
  });

  it("rejects a stale packageDigest", () => {
    const raw = rawRecord();
    raw.packageDigest = "c".repeat(64);
    const result = parseSkillPackageRecordV1(raw, { mode: "strict" });

    expect(result.record).toBeUndefined();
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: "digest-mismatch", path: "record.packageDigest" })
    );
  });

  it("keeps the package digest stable when only publication status changes", () => {
    const raw = rawRecord();
    raw.status = "deprecated";
    const result = parseSkillPackageRecordV1(raw, { mode: "strict" });

    expect(result.diagnostics).toEqual([]);
    expect(result.record!.packageDigest).toBe(baseRecord().packageDigest);
  });

  it.each([
    ["record.status", "retired"],
    ["record.origin", "aliens"],
    ["record.scope", "team"]
  ])("rejects an unknown %s value", (path, value) => {
    const raw = rawRecord();
    raw[path.replace("record.", "")] = value;
    const result = parseSkillPackageRecordV1(raw, { mode: "strict" });

    expect(result.record).toBeUndefined();
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: "invalid-value", path }));
  });

  it("rejects an unknown row key and a malformed createdAt", () => {
    const raw = rawRecord();
    raw.license = "private";
    raw.createdAt = "yesterday";
    const result = parseSkillPackageRecordV1(raw, { mode: "strict" });

    expect(result.record).toBeUndefined();
    expect(errorCodes(result.diagnostics)).toEqual(expect.arrayContaining(["unknown-key", "invalid-value"]));
  });

  it("enforces the scope invariant on the row itself", () => {
    const raw = rawRecord();
    delete raw.projectId;
    const result = parseSkillPackageRecordV1(raw, { mode: "strict" });

    expect(result.record).toBeUndefined();
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: "scope-invariant", path: "record.projectId" })
    );
  });

  it("maps every provenance source kind to at least one origin family", () => {
    const kinds = Object.keys(SKILL_PACKAGE_ORIGIN_SOURCE_FAMILIES);
    expect(kinds).toEqual(
      expect.arrayContaining(["connected-agent", "filesystem-import", "git", "template-install", "legacy-migration"])
    );
    for (const kind of kinds) {
      expect(SKILL_PACKAGE_ORIGIN_SOURCE_FAMILIES[kind as keyof typeof SKILL_PACKAGE_ORIGIN_SOURCE_FAMILIES].length).toBeGreaterThan(0);
    }
  });
});

describe("fail-loud decoders", () => {
  it("returns the normalized manifest on success", () => {
    expect(decodeSkillPackageManifestV1(rawManifest())).toEqual(normalizeSkillPackageManifestV1(baseManifest()));
  });

  it("throws SkillPackageCodecError naming the first error", () => {
    const raw = rawManifest();
    raw.extensions = { anything: true };

    expect(() => decodeSkillPackageManifestV1(raw)).toThrow(SkillPackageCodecError);
    expect(() => decodeSkillPackageManifestV1(raw)).toThrow(
      /^SSPP\/1 strict parse rejected the skill package manifest \(1 error\); first: unknown-key at manifest\.extensions: unknown key "extensions" is not part of serai\.skill-package\.v1$/
    );
  });

  it("pluralizes the error count and carries the diagnostics on the error", () => {
    const raw = rawManifest();
    raw.extensions = {};
    asRecord(raw.artifact).compatibility = ["mcp"];

    try {
      decodeSkillPackageManifestV1(raw);
      throw new Error("expected decodeSkillPackageManifestV1 to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(SkillPackageCodecError);
      const codecError = error as SkillPackageCodecError;
      // Diagnostics are emitted outermost-first, so the manifest-level key wins.
      expect(codecError.message).toMatch(/\(2 errors\); first: unknown-key at manifest\.extensions/);
      expect(errorCodes(codecError.diagnostics)).toEqual(["unknown-key", "unknown-key"]);
    }
  });

  it("throws for a malformed record and returns the record on success", () => {
    expect(decodeSkillPackageRecordV1(rawRecord())).toEqual(normalizeSkillPackageRecordV1(baseRecord()));

    const raw = rawRecord();
    raw.name = "wrong-name";
    expect(() => decodeSkillPackageRecordV1(raw)).toThrow(
      /^SSPP\/1 strict parse rejected the skill package record \(1 error\); first: row-mirror-mismatch at record\.name: /
    );
  });
});
