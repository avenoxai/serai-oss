import { describe, expect, it } from "vitest";
import { redactDiagnosticsValue } from "../src/diagnostics-redaction.js";
import {
  redactSecretsForEmbedding,
  secretHighEntropyThreshold,
  secretMinTokenLength
} from "../src/encryption.js";
import { looksSecretValue } from "../src/import-normalize.js";
import { assertNoSecrets } from "../src/documents/internal.js";
import { containsRawSecret } from "../src/mcp-config.js";
import { SERAI_SECRET_PATTERN_SOURCES } from "../src/secret-patterns.js";
import {
  DEFAULT_TUNING,
  getTuningKnob,
  knobNumber,
  validateTuningOverrideValues
} from "../src/tuning/index.js";
import { fakeSecretNegatives, fakeSecretPositives, fakeSeraiOwnedSecretIds } from "./fixtures/fake-secrets.js";

const expectedSecurityKnobs = {
  "secret.highEntropyThreshold": 3.8,
  "secret.minTokenLength": 32,
  "secret.longNumericMinLength": 16,
  "secret.seraiTokenMinLength": 20,
  "secret.claimCodeGroupCount": 3,
  "secret.claimCodeGroupLength": 4
} as const;

type FakeSecretId = (typeof fakeSecretPositives)[number]["id"];

interface ConsumerContract {
  name: string;
  detects: (value: string) => boolean;
  leavesUntouched: (value: string) => boolean;
  detectedIds: readonly FakeSecretId[];
}

const allPositiveIds = fakeSecretPositives.map((fixture) => fixture.id);
const embeddingDetectedIds = allPositiveIds;
// These consumers now share the complete central span detector.
const diagnosticsDetectedIds = allPositiveIds;
const mcpDescriptorDetectedIds = [
  "openai-key",
  "serai-agent-token",
  "serai-owner-api-key",
  "serai-service-account-key",
  "serai-claim-code",
  "aws-access-key",
  "jwt",
  "supabase-token",
  "google-api-key"
] as const;
const connectorImportDetectedIds = allPositiveIds;

const consumerContracts: readonly ConsumerContract[] = [
  {
    name: "embedding/durable-storage redactor",
    detects: (value) => redactSecretsForEmbedding(value).redacted,
    leavesUntouched: (value) => {
      const redacted = redactSecretsForEmbedding(value);
      return redacted.redacted === false && redacted.text === value;
    },
    detectedIds: embeddingDetectedIds
  },
  {
    name: "diagnostics redaction",
    detects: (value) => {
      const redacted = redactDiagnosticsValue(value);
      // Labelled assignments retain their label and a classified marker. Require
      // the actual credential bytes to be absent rather than one marker spelling.
      return typeof redacted === "string"
        && /\[redacted(?::[^\]]+)?\]/i.test(redacted)
        && !redacted.includes(value.replace(/^secret:\s*/, ""));
    },
    leavesUntouched: (value) => redactDiagnosticsValue(value) === value,
    detectedIds: diagnosticsDetectedIds
  },
  {
    name: "MCP descriptor strict gate",
    detects: (value) => containsRawSecret(value),
    leavesUntouched: (value) => !containsRawSecret(value),
    detectedIds: mcpDescriptorDetectedIds
  },
  {
    name: "connector import normalization",
    detects: (value) => looksSecretValue(value),
    leavesUntouched: (value) => !looksSecretValue(value),
    detectedIds: connectorImportDetectedIds
  }
];
const fakeSeraiOwnedSecretIdSet = new Set<string>(fakeSeraiOwnedSecretIds);
const seraiSecretPatternTypes = SERAI_SECRET_PATTERN_SOURCES.map((entry) => entry.type);

describe("security tuning knobs", () => {
  it("registers every SEC knob as immutable, rationalized, and scoped to security", () => {
    for (const [knobKey, value] of Object.entries(expectedSecurityKnobs)) {
      const knob = getTuningKnob(knobKey);
      expect(knob.value, knobKey).toBe(value);
      expect(knob.class, knobKey).toBe("SEC");
      expect(knob.mutable, knobKey).toBe(false);
      expect(knob.subsystem, knobKey).toBe("security");
      expect(knob.rationale.trim().length, knobKey).toBeGreaterThan(0);
    }
  });

  it("exposes security literals through accessors used by consumers", () => {
    expect(secretHighEntropyThreshold()).toBe(knobNumber("secret.highEntropyThreshold"));
    expect(secretMinTokenLength()).toBe(knobNumber("secret.minTokenLength"));
  });

  it("rejects every SEC knob override with immutable-knob", () => {
    for (const knobKey of Object.keys(expectedSecurityKnobs)) {
      const value = expectedSecurityKnobs[knobKey as keyof typeof expectedSecurityKnobs];
      const issues = validateTuningOverrideValues({ [knobKey]: value }, DEFAULT_TUNING);
      expect(issues, knobKey).toHaveLength(1);
      expect(issues[0]).toMatchObject({ knobKey, code: "immutable-knob" });
    }
  });
});

describe("Serai-owned secret fixture coverage", () => {
  it("keeps the fake owned-token corpus in lockstep with the central registry", () => {
    expect(fakeSeraiOwnedSecretIds).toEqual(seraiSecretPatternTypes);
  });
});

describe("secret-registry consumer coverage matrix", () => {
  it.each(consumerContracts)("$name pins current positive coverage exactly", ({ detects, detectedIds }) => {
    const expected = new Set<string>(detectedIds);
    for (const fixture of fakeSecretPositives) {
      expect(detects(fixture.value), fixture.id).toBe(expected.has(fixture.id));
    }
  });

  it.each(consumerContracts)("$name recognizes every Serai-owned token shape", ({ detects }) => {
    for (const fixture of fakeSecretPositives.filter((entry) => fakeSeraiOwnedSecretIdSet.has(entry.id))) {
      expect(detects(fixture.value), fixture.id).toBe(true);
    }
  });

  it.each(consumerContracts)("$name leaves negative corpus values untouched", ({ leavesUntouched }) => {
    for (const fixture of fakeSecretNegatives) {
      expect(leavesUntouched(fixture.value), fixture.id).toBe(true);
    }
  });
});

describe("document-write secret gate", () => {
  it("blocks every positive fixture via the shared durable-storage redactor", () => {
    for (const fixture of fakeSecretPositives) {
      expect(
        () => assertNoSecrets(`docs/${fixture.id}.md`, `content ${fixture.value}`)
      ).toThrow(/secret-looking material/);
    }
  });

  it("leaves every negative fixture writable", () => {
    for (const fixture of fakeSecretNegatives) {
      expect(() => assertNoSecrets(`docs/${fixture.id}.md`, fixture.value)).not.toThrow();
    }
  });
});
