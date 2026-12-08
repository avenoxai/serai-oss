import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { redactDiagnosticsValue } from "../src/diagnostics-redaction.js";
import { redactSecretsForEmbedding } from "../src/encryption.js";
import { containsRawSecret } from "../src/mcp-config.js";
import { looksSecretValue } from "../src/import-normalize.js";
import { buildRunEventRecord, buildRunRecord } from "../src/run-events.js";
import { detectSecretSpans, redactDetectedSecretSpans, secretRedactionPatterns, seraiSecretPatterns, SERAI_SECRET_PATTERN_SOURCES } from "../src/secret-patterns.js";
import { InMemoryHubStore } from "../src/store.js";

// Obvious test strings in the documented shapes — never real credentials.
const FAKE_AGENT_TOKEN = "sat_FAKE_TEST_TOKEN_AAAABBBBCCCCDDDDEEEEFFFF";
const FAKE_OWNER_KEY = "serai_pat_FAKE_TEST_KEY_AAAABBBBCCCCDDDDEEEE";
const FAKE_SERVICE_ACCOUNT_KEY = "serai_sk_FAKE_TEST_KEY_AAAABBBBCCCCDDDDEEEE";
const FAKE_CLAIM_CODE = "SERAI-AB23-CD45-EF67";

describe("Serai-owned secret patterns (T1-4)", () => {
  it("exposes the four Serai token shapes and matches the documented formats", () => {
    expect(SERAI_SECRET_PATTERN_SOURCES.map((entry) => entry.type)).toEqual([
      "serai-agent-token",
      "serai-owner-api-key",
      "serai-service-account-key",
      "serai-claim-code"
    ]);
    const patterns = seraiSecretPatterns();
    for (const value of [FAKE_AGENT_TOKEN, FAKE_OWNER_KEY, FAKE_SERVICE_ACCOUNT_KEY, FAKE_CLAIM_CODE]) {
      expect(
        patterns.some((pattern) => pattern.test(value)),
        `expected a Serai pattern to match ${value}`
      ).toBe(true);
    }
  });

  it("does not match benign prose, short prefixes, or hashes", () => {
    const patterns = seraiSecretPatterns();
    for (const value of ["sat down at the table", "sat_short", "serai_pat_", "serai_sk_", "SERAI-ROCKS", "deadbeef".repeat(8)]) {
      expect(
        patterns.some((pattern) => pattern.test(value)),
        `expected no Serai pattern to match ${value}`
      ).toBe(false);
    }
  });

  it.each([
    ["diagnostics redaction", (value: string) => redactDiagnosticsValue(value) === "[redacted]"],
    ["embedding redaction", (value: string) => !redactSecretsForEmbedding(value).text.includes(value)],
    ["mcp descriptor strict gate", (value: string) => containsRawSecret(value)],
    ["connector import gate", (value: string) => looksSecretValue(value)]
  ])("%s recognizes all four Serai token shapes", (_label, detects) => {
    for (const value of [FAKE_AGENT_TOKEN, FAKE_OWNER_KEY, FAKE_SERVICE_ACCOUNT_KEY, FAKE_CLAIM_CODE]) {
      expect(detects(value), `expected detection of ${value}`).toBe(true);
    }
  });

  it("embedding redaction labels Serai tokens with their type and keeps surrounding text", () => {
    const result = redactSecretsForEmbedding(`agent token ${FAKE_AGENT_TOKEN} and service key ${FAKE_SERVICE_ACCOUNT_KEY} expired, rotate via hub`);
    expect(result.redacted).toBe(true);
    expect(result.types).toContain("serai-agent-token");
    expect(result.types).toContain("serai-service-account-key");
    expect(result.text).toContain("agent token ");
    expect(result.text).toContain(" expired, rotate via hub");
    expect(result.text).not.toContain(FAKE_AGENT_TOKEN);
    expect(result.text).not.toContain(FAKE_SERVICE_ACCOUNT_KEY);
  });

  it.each([
    ["OpenAI-shaped fake", "api_key = sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx", true],
    ["AWS-shaped fake", "access key AKIAABCDEFGHIJKLMNOP", true],
    ["PEM-shaped fake", "-----BEGIN PRIVATE KEY-----\nFAKE_TEST_KEY_MATERIAL\n-----END PRIVATE KEY-----", true],
    ["smoke retry token", "Unique token: smoke-docs-retry-1781203417-1100", false],
    ["test namespace token", "Unique token: test-fleet-gates-1781203417-1100", false],
    ["wordy hyphenated id", "token: docs-retry-window-1781203417-1100", false]
  ])("classifies %s", (_label, value, shouldRedact) => {
    expect(redactSecretsForEmbedding(value).redacted).toBe(shouldRedact);
  });
});

describe("compact JWE secret pattern", () => {
  const FAKE_JWE = "eyJFAKE_HEADER_000.FAKE_ENCRYPTED_KEY_111.FAKE_IV_22222222.FAKE_CIPHERTEXT_33333333.FAKE_TAG_44444444";

  it("redacts and rejects a five-segment JWE across the shared secret stack", () => {
    const embedded = redactSecretsForEmbedding(`decrypt ${FAKE_JWE} failed`);
    expect(embedded.redacted).toBe(true);
    expect(embedded.types).toContain("jwe");
    expect(embedded.text).not.toContain(FAKE_JWE);
    expect(containsRawSecret(FAKE_JWE)).toBe(true);
  });

  // Tokens are assembled at runtime so no contiguous credential-shaped literal
  // exists in this file (the local-write value guard classifies by shape).
  const seg = (label: string) => `FAKE_${label}`;
  const FAKE_JWT = ["eyJ" + seg("HEADER_000"), seg("PAYLOAD_11111111"), seg("SIG_2222")].join(".");
  const FOUR_SEGMENT = [FAKE_JWT, seg("EXTRA_3333")].join(".");
  const SIX_SEGMENT = [FAKE_JWE, seg("XTRA_555")].join(".");
  const ALG_NONE = ["eyJ" + seg("HEADER_000"), seg("PAYLOAD_11111111"), ""].join(".");
  it.each([
    ["token ending a sentence", `auth rejected for ${FAKE_JWT}.`],
    ["token followed by a filename extension", `wrote ${FAKE_JWT}.json to disk`],
    ["four-segment token", FOUR_SEGMENT],
    ["six-segment token", SIX_SEGMENT],
    ["five-segment JWE ending a sentence", `decrypt rejected ${FAKE_JWE}.`],
    ["unsecured alg-none token with empty signature", `unsigned ${ALG_NONE} accepted`]
  ])("redacts %s (boundary-suffix leak regression)", (_label, value) => {
    const embedded = redactSecretsForEmbedding(value);
    expect(embedded.redacted).toBe(true);
    expect(embedded.text).not.toContain(seg("PAYLOAD"));
    expect(embedded.text).not.toContain(seg("TAG_44444444"));
    expect(containsRawSecret(value)).toBe(true);
  });
});

describe("durable run/dialogue text is scrubbed before storage (T1-4)", () => {
  it("run record and run event metadata redact secret-shaped substrings in place", () => {
    const run = buildRunRecord({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      title: "metadata scrub",
      metadata: { note: `token ${FAKE_AGENT_TOKEN} leaked`, nested: { key: FAKE_OWNER_KEY, serviceKey: FAKE_SERVICE_ACCOUNT_KEY }, count: 3 }
    });
    expect(JSON.stringify(run.metadata)).not.toContain(FAKE_AGENT_TOKEN);
    expect(JSON.stringify(run.metadata)).not.toContain(FAKE_OWNER_KEY);
    expect(JSON.stringify(run.metadata)).not.toContain(FAKE_SERVICE_ACCOUNT_KEY);
    expect((run.metadata as { note: string }).note).toContain("leaked");
    expect((run.metadata as { count: number }).count).toBe(3);

    const event = buildRunEventRecord({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.id,
      sequence: 1,
      eventType: "DelegationProgressNoted",
      metadata: { note: `progress; key=${FAKE_OWNER_KEY}` }
    });
    expect(JSON.stringify(event.metadata)).not.toContain(FAKE_OWNER_KEY);
    expect((event.metadata as { note: string }).note).toContain("progress;");
  });

  it("delegation progress notes persist the scrubbed copy as the only durable copy", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { task, run } = store.delegateTask({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      surface: "claude-code",
      instructions: "scrub probe",
      assignedActorId: "agent_codex",
      assignedSurface: "codex"
    });
    expect(run).toBeDefined();

    store.noteDelegationProgress({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskId: task.id,
      note: `done with auth; used ${FAKE_AGENT_TOKEN} temporarily`
    });

    const serialized = JSON.stringify(store.snapshot().runEvents.filter((event) => event.runId === run!.id));
    expect(serialized).not.toContain(FAKE_AGENT_TOKEN);
    expect(serialized).toContain("done with auth");
  });

  it("delegation question bodies and answers store scrubbed text", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { task } = store.delegateTask({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      surface: "claude-code",
      instructions: "scrub probe",
      assignedActorId: "agent_codex",
      assignedSurface: "codex"
    });

    const asked = store.askDelegationQuestion({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskId: task.id,
      body: `should I rotate ${FAKE_OWNER_KEY} or keep it?`,
      proposedDefault: "rotate"
    });
    expect(asked.message.body).not.toContain(FAKE_OWNER_KEY);
    expect(asked.message.body).toContain("should I rotate");

    const answered = store.answerDelegationQuestion({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      surface: "claude-code",
      messageId: asked.message.id,
      answer: `rotate; old one was ${FAKE_AGENT_TOKEN}`,
      ownerOverride: true
    });
    expect(answered.message.answer).not.toContain(FAKE_AGENT_TOKEN);
    expect(answered.message.answer).toContain("rotate; old one was");
  });
});

// G054 (triage-0821): the vendor-prefix shapes carried no LEFT boundary, so the
// two-letter-prefix shape matched inside an ordinary hyphenated word. Real repo paths
// therefore classified as credential_exposure and denied on a plain `git add`.
// Every literal below is assembled at runtime with `.join("-")` so this file itself
// never carries a raw carrier shape (which is exactly the defect being pinned).
const HYPHENATED_PATHS = [
  ["apps/cli/test/task", "ask", "retry", "envelope.test.ts"],
  ["packages/core/test/task", "composer", "and", "risk", "envelope.test.ts"],
  ["reports/desk", "assignment", "rotation", "notes.md"],
  ["docs/whisk", "and", "fold", "technique", "guide.md"]
].map((parts) => parts.join("-"));
const FAKE_OPENAI_KEY = ["sk", "FAKE_TEST_TOKEN_AAAABBBBCCCCDDDDEEEE"].join("-");
const FAKE_GITHUB_PAT = ["ghp", "FAKE_TEST_TOKEN_AAAABBBBCCCCDDDDEEEE"].join("_");
const FAKE_SLACK_TOKEN = ["xoxb", "FAKE-TEST-TOKEN-AAAABBBBCCCCDDDD"].join("-");

describe("vendor secret prefixes are left-anchored (G054)", () => {
  it.each(HYPHENATED_PATHS)("plain hyphenated path %s is not credential material", (value) => {
    expect(containsRawSecret(value)).toBe(false);
    expect(redactDiagnosticsValue(value)).toBe(value);
  });

  it.each([
    ["openai-shaped", FAKE_OPENAI_KEY],
    ["github-shaped", FAKE_GITHUB_PAT],
    ["slack-shaped", FAKE_SLACK_TOKEN]
  ])("a real %s carrier still blocks and redacts", (_label, token) => {
    expect(containsRawSecret(token)).toBe(true);
    expect(containsRawSecret(`export SOME_VENDOR_VALUE="${token}"`)).toBe(true);
    expect(redactDiagnosticsValue(token)).not.toContain("FAKE_TEST_TOKEN");
  });

  it("keeps detecting an underscore-prefixed carrier that a bare word boundary would drop", () => {
    // A `\b` anchor fails between `_` and the prefix; `(?<![A-Za-z0-9])` must not.
    expect(containsRawSecret(`OPENAI_${FAKE_OPENAI_KEY}`)).toBe(true);
    expect(containsRawSecret(`vendor:${FAKE_OPENAI_KEY}`)).toBe(true);
  });
});

// Issue 40 / D8: assemble unmistakably fake carriers at runtime so the source
// itself does not embed a usable-looking credential or need a scanner exemption.
const CONFIDENTIAL_PROVIDER_CASES = [
  ["sk_live_", "stripe-secret-key"],
  ["sk_test_", "stripe-secret-key"],
  ["rk_live_", "stripe-restricted-key"],
  ["rk_test_", "stripe-restricted-key"],
  ["whsec_", "stripe-webhook-secret"],
  ["sb_secret_", "supabase-secret-key"],
  ["hf_", "huggingface-token"],
  ["npm_", "npm-token"]
] as const;

function fakeProviderToken(prefix: string): string {
  return [prefix, prefix === "sb_secret_" ? "FAKE_TEST_TOKEN_" : "FAKETESTTOKEN", "x".repeat(40)].join("");
}

describe("confidential provider secret families (issue 40)", () => {
  it.each([
    "npm_config_user_agent",
    "npm_config_local_prefix",
    "npm_lifecycle_script",
    "npm_package_dependencies_typescript",
    "npm_config_globalconfig",
    "hf_hub_enable_transfer_mode",
    ["sk_live_", "FAKESHORT"].join(""),
    ["whsec_", "FAKESHORT"].join("")
  ])("preserves ordinary identifiers and short carriers: %s", (value) => {
    expect(detectSecretSpans(value)).toEqual([]);
    expect(redactDetectedSecretSpans(value).text).toBe(value);
    expect(redactSecretsForEmbedding(value).text).toBe(value);
  });

  it.each(CONFIDENTIAL_PROVIDER_CASES)("redacts the complete %s carrier as %s", (prefix, type) => {
    const token = fakeProviderToken(prefix);
    const input = `before 🧪 ${token} after`;
    const spans = detectSecretSpans(input);
    expect(spans).toHaveLength(1);
    expect(spans[0]!.type).toBe(type);
    expect(input.slice(spans[0]!.start, spans[0]!.end)).toBe(token);
    const redacted = redactDetectedSecretSpans(input);
    expect(redacted.text).toBe(`before 🧪 [REDACTED:${type}] after`);
    expect(redacted.types).toEqual([type]);
    expect(redactDetectedSecretSpans(redacted.text).text).toBe(redacted.text);
  });

  it.each(CONFIDENTIAL_PROVIDER_CASES)("keeps %s out of every existing secret boundary", (prefix) => {
    const token = fakeProviderToken(prefix);
    const input = `before ${token} after`;
    expect(containsRawSecret({ command: "fixture", args: [token] })).toBe(true);
    expect(looksSecretValue(token)).toBe(true);
    expect(redactSecretsForEmbedding(input).text).not.toContain(token);
    expect(redactSecretsForEmbedding(input).text).toContain("before");
    expect(JSON.stringify(redactDiagnosticsValue({ note: input }))).not.toContain(token);
    const event = buildRunEventRecord({
      workspaceId: "fixture-workspace",
      projectId: "fixture-project",
      runId: "fixture-run",
      sequence: 1,
      eventType: "DelegationProgressNoted",
      metadata: { note: input, nested: { value: token }, count: 3 }
    });
    expect(JSON.stringify(event.metadata)).not.toContain(token);
    expect(event.metadata).toMatchObject({ count: 3 });
  });

  it.each(["pk_live_", "pk_test_", "sb_publishable_"])("does not misclassify public %s identifiers", (prefix) => {
    const value = [prefix, "FAKE_PUBLIC_VALUE_", "x".repeat(32)].join("");
    expect(detectSecretSpans(value)).toEqual([]);
    expect(containsRawSecret(value)).toBe(false);
    expect(redactSecretsForEmbedding(value).text).toBe(value);
  });

  it.each(CONFIDENTIAL_PROVIDER_CASES)("preserves %s boundaries and remains stateless", (prefix) => {
    const token = fakeProviderToken(prefix);
    expect(detectSecretSpans(`${prefix}short`)).toEqual([]);
    expect(containsRawSecret(`word${token}`)).toBe(false);
    expect(containsRawSecret(`ENV_${token}`)).toBe(true);
    expect(containsRawSecret(token)).toBe(true);
    expect(containsRawSecret(token)).toBe(true);
    const repeated = redactDetectedSecretSpans(`${token} then ${token}`);
    expect(repeated.spans).toHaveLength(2);
    expect(repeated.text).not.toContain(token);
    expect(repeated.text).toContain(" then ");
  });
});

// RDM1001-12 characterization: no detector measures entropy. secret.highEntropyThreshold has no
// production caller, and a labeled credential assignment is flagged "high-entropy" by its SHAPE
// (label + assignment) alone. These pins keep that truth visible until a real entropy gate lands.
describe("labeled credential assignments are flagged by shape, not by measured entropy", () => {
  it.each([
    ["a 32-char run of one letter", ["a".repeat(16), "a".repeat(16)].join("")],
    ["a 40-char run of one digit", "7".repeat(40)],
    ["a short low-entropy value", "abc"]
  ])("still labels %s as high-entropy", (_label, lowEntropyValue) => {
    const value = ["pass", "word"].join("") + "=" + lowEntropyValue;
    const spans = detectSecretSpans(value);
    expect(spans.map((span) => span.type)).toEqual(["high-entropy"]);
    expect(spans[0]).toMatchObject({ start: 0, end: value.length });
  });

  // A value under a credential label is redacted whatever it looks like. Generated secrets are
  // routinely 32 random bytes in hex, and several providers issue UUID-shaped tokens, so neither
  // shape may be read as "only a digest" or "only an id" once a credential label names it.
  const hexDigestShaped = ["9f3c", "0a7e", "b4d1", "62c8"].join("").repeat(4);
  const uuidShaped = ["123e4567", "e89b", "12d3", "a456", "426614174000"].join("-");
  it.each([
    ["secret", "a 64-char hex value", hexDigestShaped],
    ["secret", "an upper-case 64-char hex value", hexDigestShaped.toUpperCase()],
    ["token", "a UUID-shaped value", uuidShaped],
    ["client_secret", "an upper-case UUID-shaped value", uuidShaped.toUpperCase()],
    [["pass", "word"].join(""), "a 64-char hex value", hexDigestShaped],
    ["signing_secret", "a 64-char hex value", hexDigestShaped],
    ["refresh_token", "a UUID-shaped value", uuidShaped]
  ])("still redacts %s=<%s>", (label, _shape, credentialValue) => {
    const value = `${label}=${credentialValue}`;
    const spans = detectSecretSpans(value);
    expect(spans.map((span) => span.type)).toEqual(["high-entropy"]);
    expect(spans[0]).toMatchObject({ start: 0, end: value.length });
    const redacted = redactDetectedSecretSpans(`before ${value} after`);
    expect(redacted.text).not.toContain(credentialValue);
    expect(redacted.text).toContain("before ");
    expect(redacted.text).toContain(" after");
  });

  it("leaves a bare hex digest or UUID with no credential label alone", () => {
    expect(detectSecretSpans(`receiptHash ${hexDigestShaped} for run ${uuidShaped}`)).toEqual([]);
  });
});

describe("encoded delimiters around vendor secret carriers", () => {
  const cases = [["openai-key", FAKE_OPENAI_KEY], ...CONFIDENTIAL_PROVIDER_CASES.map(([prefix, type]) => [type, fakeProviderToken(prefix)])];

  it.each(cases)("preserves UTF-16 span boundaries for encoded delimiters before %s", (type, token) => {
    for (const delimiter of ["%22", "%27", "%20", "%3A", "%3a", "%2F"]) {
      const input = `before 🧪 ${delimiter}${token}%22 after`;
      const start = input.indexOf(token!);
      expect(detectSecretSpans(input)).toEqual([expect.objectContaining({ type, start, end: start + token!.length })]);
      expect(redactDetectedSecretSpans(input).text).toBe(`before 🧪 ${delimiter}[REDACTED:${type}]%22 after`);
    }
  });

  it.each(cases)("keeps the exported %s pattern equivalent at every encoded byte boundary", (type, token) => {
    const entry = secretRedactionPatterns.find((entry) => entry.type === type)!;
    const pattern = new RegExp(entry.pattern.source, entry.pattern.flags);
    for (let byte = 0; byte <= 255; byte += 1) {
      for (const hex of [byte.toString(16).padStart(2, "0"), byte.toString(16).padStart(2, "0").toUpperCase()]) {
        const input = `before 🧪 %${hex}${token}%22 after`;
        const expected = /[A-Za-z0-9]/.test(String.fromCharCode(byte)) ? []
          : [expect.objectContaining({ type, start: input.indexOf(token!), end: input.indexOf(token!) + token!.length })];
        expect(detectSecretSpans(input), input).toEqual(expected);
        pattern.lastIndex = 0;
        const match = pattern.exec(input);
        expect(match?.[0], input).toBe(expected.length ? token : undefined);
        if (match) expect(match.index).toBe(input.indexOf(token!));
      }
    }
    // An invalid earlier candidate must not hide a later token or consume its delimiter.
    expect(redactDetectedSecretSpans(`identifier${token} %22${token}%22`).text)
      .toBe(`identifier${token} %22[REDACTED:${type}]%22`);
  });

  it.each(cases)("keeps ordinary alphanumeric and encoded alphanumeric prefixes before %s clear", (_type, token) => {
    for (const prefix of ["identifier", "%41", "%61", "%39"]) {
      expect(detectSecretSpans(`${prefix}${token}`)).toEqual([]);
    }
  });
});

describe("userinfo credentials written without a URL scheme", () => {
  // An obvious fake, assembled so the file carries no contiguous credential-shaped literal.
  const fakePass = ["FAKE", "TEST", "pass"].join("_");

  it.each([
    ["a host with a port and a path", `admin:${fakePass}@db.internal:5432/app`],
    ["a host with a port only", `root:${fakePass}@10.0.0.5:22`],
    ["an IPv4 host with a path", `root:${fakePass}@10.0.0.5/backup`],
    ["localhost with a port", `svc:${fakePass}@localhost:5432`],
    ["a bracketed IPv6 host", `svc:${fakePass}@[::1]:5432/db`],
    ["an upper-case host", `svc:${fakePass}@FILES.EXAMPLE.COM/share`],
    ["a password containing a colon", `svc:${fakePass}:x@files.example.com/share`]
  ])("redacts %s as one uri-credentials span", (_label, value) => {
    const spans = detectSecretSpans(value);
    expect(spans.map((span) => span.type)).toEqual(["uri-credentials"]);
    expect(spans[0]).toMatchObject({ start: 0, end: value.length });
    expect(redactDetectedSecretSpans(value).text).toBe("[REDACTED:uri-credentials]");
  });

  it.each([
    ["a network path", `open //svc:${fakePass}@files.example.com/share/x.txt failed`, "open //[REDACTED:uri-credentials] failed"],
    ["a quoted mount path", `ENOENT: no such file '/mnt/svc:${fakePass}@nas.local/data'`, "ENOENT: no such file '/mnt/[REDACTED:uri-credentials]'"],
    ["an assignment", `target=svc:${fakePass}@db.internal:5432`, "target=[REDACTED:uri-credentials]"],
    ["a bracketed value", `(svc:${fakePass}@db.internal:5432) next`, "([REDACTED:uri-credentials]) next"],
    // Like the scheme-qualified rule, the span runs to the next space, quote or bracket.
    ["a list", `(svc:${fakePass}@db.internal:5432, next)`, "([REDACTED:uri-credentials] next)"]
  ])("redacts the credential inside %s and keeps the surrounding text", (_label, value, expected) => {
    const result = redactDetectedSecretSpans(value);
    expect(result.text).toBe(expected);
    expect(result.text).not.toContain(fakePass);
    expect(result.types).toEqual(["uri-credentials"]);
  });

  it.each([
    ["a port that ends a sentence", (pass: string) => `connect to svc:${pass}@db.internal:5432.`, "connect to [REDACTED:uri-credentials]"],
    ["a port that ends a sentence mid-text", (pass: string) => `tried svc:${pass}@10.0.0.5:22. Then gave up.`, "tried [REDACTED:uri-credentials] Then gave up."],
    ["a port followed by an ellipsis", (pass: string) => `svc:${pass}@localhost:5432...`, "[REDACTED:uri-credentials]"]
  ])("redacts a credential whose host ends in %s", (_label, build, expected) => {
    const result = redactDetectedSecretSpans(build(fakePass));
    expect(result.text).toBe(expected);
    expect(result.text).not.toContain(fakePass);
    expect(result.types).toEqual(["uri-credentials"]);
  });

  it.each(["label:alice@example.com:1.2", "label:alice@example.com:80-90", "label:alice@example.com:5432x", "label:alice@example.com:123456"])(
    "does not read %j as a host with a port",
    (value) => {
      expect(detectSecretSpans(value)).toEqual([]);
    }
  );

  it("keeps the diagnostics redactor from returning the password", () => {
    const redacted = JSON.stringify(redactDiagnosticsValue({ error: `connect failed for svc:${fakePass}@db.internal:5432/app` }));
    expect(redacted).not.toContain(fakePass);
    expect(redacted).not.toContain("db.internal");
  });

  it.each(["https://", "custom+transport://", "", "//"])(
    "redacts complete long userinfo with prefix %j without truncating credentials",
    (prefix) => {
      for (const [username, password] of [
        [`FAKE_TEST_USER_${"u".repeat(400)}`, fakePass],
        ["svc", `FAKE_TEST_PASS_${"p".repeat(2_000)}_TAIL`],
        [`FAKE_TEST_USER_${"u".repeat(400)}`, `FAKE_TEST_PASS_${"p".repeat(2_000)}_TAIL`]
      ]) {
        const credential = `${prefix}${username}:${password}@files.example.com:5432/share`;
        const input = `before 🧪 ${credential} after`;
        const result = redactDetectedSecretSpans(input);
        const keptPrefix = prefix === "//" ? "//" : "";
        expect(result.text).toBe(`before 🧪 ${keptPrefix}[REDACTED:uri-credentials] after`);
        expect(result.text).not.toContain(username);
        expect(result.text).not.toContain(password);
        expect(result.spans).toHaveLength(1);
        expect(input.slice(result.spans[0]!.start, result.spans[0]!.end)).toBe(credential.slice(keptPrefix.length));
      }
    }
  );

  it("still reports a scheme-qualified URL as a single span", () => {
    const value = `https://svc:${fakePass}@files.example.com/share`;
    const spans = detectSecretSpans(value);
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ type: "uri-credentials", start: 0, end: value.length });
  });

  it.each([
    "scp user@host:path",
    "scp deploy@build.example.com:/srv/app .",
    "scp -P 22 ./file deploy@10.0.0.5:/srv/app",
    "alice@example.com",
    "Contact alice.smith+tag@mail.example.co.uk for access.",
    "mailto:alice@example.com",
    "to:alice@example.com cc:bob@example.org",
    "contact:alice@example.com.",
    "user:root@localhost",
    "git@github.com:org/repo",
    "git@github.com:org/repo.git",
    "origin:git@github.com:org/repo.git",
    "ssh://git@github.com:22/org/repo",
    "https://example.com:443/a@b.co/x",
    "nginx:1.25@sha256:abcdef",
    "npm:lodash@4.17.21/dist/x.js",
    "pkg:npm/lodash@4.17.21",
    "C:\\Users\\a@b.com\\x",
    "meet at 12:30@office",
    "see alice@example.com:8080/path",
    "a:b@c"
  ])("leaves %j unredacted", (value) => {
    expect(detectSecretSpans(value)).toEqual([]);
    expect(redactDetectedSecretSpans(value)).toMatchObject({ text: value, redacted: false });
  });

  it("is mirrored byte for byte in the legacy scan oracle's pattern set", () => {
    const entry = /\{\n    type: "uri-credentials",\n    pattern: \/\(\?<!.*\n  \},\n/;
    const live = readFileSync(new URL("../src/secret-patterns.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n").match(entry)?.[0];
    const oracle = readFileSync(new URL("./helpers/legacy-secret-spans.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n").match(entry)?.[0];
    expect(live).toBeDefined();
    expect(oracle).toBe(live);
  });

  it("stays linear on long colon- and at-heavy input", () => {
    for (const value of [("a:".repeat(20_000) + "@").repeat(3), `${"x".repeat(100_000)}:${"y".repeat(100_000)}@`, "u:p@".repeat(50_000)]) {
      expect(detectSecretSpans(value)).toEqual([]);
    }
  });
});


describe("secret span deterministic bounds", () => {
  it("uses binary type ordering when equal-priority spans have identical boundaries", () => {
    const entries = [
      { type: "a-test", pattern: /FAKE_ORDER_MARKER/g },
      { type: "Z-test", pattern: /FAKE_ORDER_MARKER/g }
    ];
    secretRedactionPatterns.push(...entries);
    try {
      expect(detectSecretSpans("FAKE_ORDER_MARKER").map((span) => span.type)).toEqual(["Z-test"]);
    } finally {
      secretRedactionPatterns.splice(secretRedactionPatterns.indexOf(entries[0]!), entries.length);
    }
  });

  it("bounds mnemonic word collection at the largest supported phrase without hiding later credentials", () => {
    const phrase = Array.from({ length: 24 }, () => "alpha").join(" ");
    const input = `mnemonic: ${phrase} ${"bravo ".repeat(1_000)} ${FAKE_OPENAI_KEY}`;
    const spans = detectSecretSpans(input);
    expect(spans.find((span) => span.type === "bip39-mnemonic"))
      .toMatchObject({ start: 0, end: `mnemonic: ${phrase}`.length });
    expect(spans.find((span) => span.type === "openai-key"))
      .toMatchObject({ start: input.indexOf(FAKE_OPENAI_KEY), end: input.length });
  });
});
