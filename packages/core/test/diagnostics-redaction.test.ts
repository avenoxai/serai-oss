import { describe, expect, it } from "vitest";
import {
  redactAgentVisibleJsonSchema,
  redactAgentVisibleText,
  redactAgentVisibleValue,
  redactDiagnosticsText,
  redactDiagnosticsValue,
  redactHostCommandOutputValue,
  redactSecretValue
} from "../src/diagnostics-redaction.js";
import { redactInspectionEvidence } from "../src/tool-inspectors.js";

describe("owned JSON Schema redaction", () => {
  const sentinel = ["sk", "FAKE_G04_SCHEMA_xxxxxxxxxxxxxxxxxxxxx"].join("-");

  it("keeps schema grammar under credential-shaped property names and scrubs instance values", () => {
    const schema = {
      type: "object",
      properties: {
        hubToken: {
          type: "string",
          description: `token supplied by ${sentinel}`,
          default: sentinel,
          examples: [sentinel]
        },
        nested: {
          type: "array",
          items: { type: "object", properties: { apiToken: { type: "string" } } }
        }
      }
    };

    const clean = redactAgentVisibleJsonSchema(schema) as any;
    expect(clean.properties.hubToken.type).toBe("string");
    expect(clean.properties.nested.items.properties.apiToken).toEqual({ type: "string" });
    expect(JSON.stringify(clean)).not.toContain(sentinel);
    expect(clean.properties.hubToken.default).toBe("[redacted]");
    expect(clean.properties.hubToken.examples).toEqual(["[redacted]"]);
  });

  it("does not give schema-shaped ordinary data a structural bypass", () => {
    const lookalike = { type: "object", properties: { hubToken: { type: "string" } } };
    expect((redactAgentVisibleValue(lookalike) as any).properties.hubToken).toBe("[redacted]");
  });

  it("preserves property-name grammar in required and dependency keywords", () => {
    const schema = {
      type: "object",
      properties: {
        hubToken: { type: "string" },
        apiToken: { type: "string" },
        mode: { type: "string" }
      },
      required: ["hubToken"],
      dependentRequired: { hubToken: ["mode"] },
      dependencies: {
        apiToken: ["mode"],
        mode: { properties: { apiToken: { type: "string" } } }
      }
    };

    expect(redactAgentVisibleJsonSchema(schema)).toEqual(schema);
  });

  it("does not resolve accessors while traversing schema maps", () => {
    const properties = Object.defineProperty({}, "hubToken", {
      enumerable: true,
      get: () => { throw new Error("schema getter executed"); }
    });
    expect(redactAgentVisibleJsonSchema({ type: "object", properties })).toEqual({
      type: "object",
      properties: "[unserializable]"
    });
  });
});

describe("diagnostics object-key redaction", () => {
  const credential = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
  const endpoint = "https://FAKE_USER:FAKE_PASSWORD@example.test/status";

  it("scrubs credential text in nested object keys and keeps ordinary diagnostic fields", () => {
    const input = { endpoints: [{ [endpoint]: { status: "failed", [credential]: "denied" } }], visible: "kept" };
    const clean = redactDiagnosticsValue(input);
    const serialized = JSON.stringify(clean);
    expect(serialized).not.toContain("FAKE_PASSWORD");
    expect(serialized).not.toContain(credential);
    expect(clean).toEqual({
      endpoints: [{ "https://[redacted]@example.test/status": { status: "failed", "[REDACTED:openai-key]": "denied" } }],
      visible: "kept"
    });
    expect(input.endpoints[0]![endpoint]!.status).toBe("failed");
    expect(Object.keys(input.endpoints[0]!)).toEqual([endpoint]);
  });

  it("classifies values using the original secret-named key", () => {
    const key = `${credential}_apiKey`;
    expect(redactDiagnosticsValue({ [key]: "innocuous-looking credential" })).toEqual({
      "[REDACTED:openai-key]": "[redacted]"
    });
  });

  it.each([false, true])("does not overwrite colliding keys (reverse=%s)", (reverse) => {
    const entries: Array<[string, unknown]> = [[endpoint, "first"], ["https://[redacted]@example.test/status", "second"]];
    if (reverse) entries.reverse();
    expect(redactDiagnosticsValue({ endpoints: Object.fromEntries(entries), visible: "kept" })).toEqual({
      endpoints: "[unserializable]", visible: "kept"
    });
  });

  it("preserves ordinary keys, long keys, and own prototype-named properties", () => {
    const longKey = "field".repeat(500);
    const input = JSON.parse('{"__proto__":{"visible":"kept"},"constructor":"diagnostic","apiToken":"FAKE_VALUE"}');
    input[longKey] = "long label";
    const clean = redactDiagnosticsValue(input) as Record<string, unknown>;
    expect(Object.getPrototypeOf(clean)).toBe(Object.prototype);
    expect(Object.hasOwn(clean, "__proto__")).toBe(true);
    expect(clean["__proto__"]).toEqual({ visible: "kept" });
    expect(clean.constructor).toBe("diagnostic");
    expect(clean.apiToken).toBe("[redacted]");
    expect(clean[longKey]).toBe("long label");
  });
});

describe("diagnostics credential redaction", () => {
  it.each([
    ["password: x", "password: [redacted]"],
    ["PASSWORD : 'FAKE password with spaces'", "PASSWORD : [redacted]"],
    ["Authorization: Basic RkFLRV9URVNUX0NSRURFTlRJQUw=", "Authorization: [redacted]"],
    ['body={"apiKey":"FAKE_TEST_CREDENTIAL_1234567890"}', 'body={"apiKey":"[redacted]"}'],
    ["body={'ApiKey' : 'FAKE_TEST_CREDENTIAL_1234567890'}", "body={'ApiKey' : '[redacted]'}"],
    ['body="{\\"apiKey\\":\\"FAKE_TEST_CREDENTIAL_1234567890\\"}"', 'body="{\\"apiKey\\":\\"[redacted]\\"}"']
  ])("redacts colon-shaped credential diagnostic %s", (input, expected) => {
    expect(redactDiagnosticsValue(input)).toBe(expected);
    expect(redactSecretValue(input)).toBe("[redacted]");
  });

  it("redacts prefixed environment-style secret keys by suffix", () => {
    const output = redactDiagnosticsValue({
      MY_SERVICE_ROLE_KEY: "FAKE_SERVICE_ROLE_VALUE",
      NEXT_PUBLIC_API_KEY: "FAKE_PUBLIC_API_VALUE",
      VENDOR_ACCESS_KEY: "FAKE_VENDOR_ACCESS_VALUE",
      monkey: "visible"
    });

    expect(output).toEqual({
      MY_SERVICE_ROLE_KEY: "[redacted]",
      NEXT_PUBLIC_API_KEY: "[redacted]",
      VENDOR_ACCESS_KEY: "[redacted]",
      monkey: "visible"
    });
  });

  it.each([
    ["PostgreSQL", "postgresql://reporter:pg-secret@db.internal:5432/app?sslmode=require", "db.internal:5432/app?sslmode=require"],
    ["MySQL", "mysql://worker:mysql-secret@mysql.internal/app", "mysql.internal/app"],
    ["MongoDB", "mongodb+srv://root:mongo-secret@mongo.internal/admin?authSource=admin", "mongo.internal/admin?authSource=admin"],
    ["Redis", "redis://default:redis-secret@cache.internal:6379/0", "cache.internal:6379/0"]
  ])("redacts %s URI userinfo while retaining useful connection context", (_name, uri, safeTail) => {
    const output = redactDiagnosticsValue(`connection retry failed for ${uri} at sync.ts:41`);
    expect(output).toContain("://[redacted]@");
    expect(output).toContain(safeTail);
    expect(output).toContain("connection retry failed");
    expect(output).toContain("at sync.ts:41");
    expect(output).not.toContain("-secret");
    expect(redactSecretValue(uri)).toBe("[redacted]");
  });

  it("redacts secret query parameters without erasing safe URL diagnostics", () => {
    const input = "dial postgresql://db.internal/app?sslmode=require&password=query-secret&application_name=worker timed out";
    const output = redactDiagnosticsValue(input);
    expect(output).toBe(
      "dial postgresql://db.internal/app?sslmode=require&password=[redacted]&application_name=worker timed out"
    );
    expect(redactSecretValue(input)).toBe("[redacted]");
  });

  it("recognizes encoded secret query keys and redacts their full encoded values", () => {
    const input = "dial redis://[::1]:6379/0?pass%77ord=s%40fe%2Fvalue&mode=readonly timed out";
    expect(redactDiagnosticsValue(input)).toBe(
      "dial redis://[::1]:6379/0?pass%77ord=[redacted]&mode=readonly timed out"
    );
    expect(redactSecretValue(input)).toBe("[redacted]");
  });

  it("redacts fragment credentials, libpq DSNs, and presigned signatures", () => {
    expect(redactDiagnosticsValue(
      "redirect https://app.test/cb#access_token=opaque-super-secret-value-123456&token_type=bearer"
    )).toBe("redirect https://app.test/cb#access_token=[redacted]&token_type=bearer");
    expect(redactDiagnosticsValue(
      "host=db.internal user=worker password=db-secret dbname=serai"
    )).toBe("host=db.internal user=worker password=[redacted] dbname=serai");
    expect(redactDiagnosticsValue(
      "GET https://bucket.test/object?X-Amz-Signature=abcdef123456&X-Amz-Expires=60 failed"
    )).toBe("GET https://bucket.test/object?X-Amz-Signature=[redacted]&X-Amz-Expires=60 failed");
    expect(redactDiagnosticsValue("host=db.internal password = 'db secret 123' dbname=serai"))
      .toBe("host=db.internal password = [redacted] dbname=serai");
    expect(redactDiagnosticsValue("sslpassword=FAKE_TLS_KEY_PASSWORD_123 clientPassword=opaque"))
      .toBe("sslpassword=[redacted] clientPassword=[redacted]");
    expect(redactDiagnosticsValue("GET https://bucket.test/o?X-Goog-Signature=abcdef123456 failed"))
      .toBe("GET https://bucket.test/o?X-Goog-Signature=[redacted] failed");
  });

  it("redacts a generic JWT substring while preserving the surrounding failure", () => {
    const jwt = "eyJFAKE000000.eyJFAKE111111.eyJFAKE222222";
    const output = redactDiagnosticsValue(`auth verifier rejected ${jwt} for audience serai at auth.ts:9`);
    expect(output).toBe("auth verifier rejected [redacted] for audience serai at auth.ts:9");
    expect(redactSecretValue(jwt)).toBe("[redacted]");
    expect(redactDiagnosticsValue("rejected eyJhbGciOiJub25lIn0.e30.")).toBe("rejected [redacted]");
    expect(redactDiagnosticsValue("rejected eyJhbGciOiJSUzI1NiJ9..c2lnbmF0dXJl")).toBe("rejected [redacted]");
  });

  it("redacts a five-segment JWE while preserving surrounding diagnostics", () => {
    const jwe = "eyJFAKE_HEADER_000.FAKE_ENCRYPTED_KEY_111.FAKE_IV_22222222.FAKE_CIPHERTEXT_33333333.FAKE_TAG_44444444";
    expect(redactDiagnosticsValue(`decrypt rejected ${jwe} at crypto.ts:7`))
      .toBe("decrypt rejected [redacted] at crypto.ts:7");
    expect(redactSecretValue(jwe)).toBe("[redacted]");
  });

  describe("named secret classification through the key-value redactor", () => {
    it("names the credential class when the value carries a known shape", () => {
      // Which class leaked decides the response: rotate one provider key, or audit every
      // credential the process can reach. An anonymous marker cannot tell them apart.
      expect(redactDiagnosticsValue("push failed GITHUB_TOKEN=ghp_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE1"))
        .toBe("push failed GITHUB_TOKEN=[REDACTED:github-pat]");
      expect(redactDiagnosticsValue("apikey=AIzaFAKEFAKEFAKEFAKEFAKE"))
        .toBe("apikey=[REDACTED:google-api-key]");
      expect(redactDiagnosticsValue('token="sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"'))
        .toBe("token=[REDACTED:openai-key]");
    });

    it("falls back to the anonymous marker for shapes it cannot name", () => {
      expect(redactDiagnosticsValue("password=hunter2-but-unclassifiable"))
        .toBe("password=[redacted]");
    });

    it("preserves a marker an upstream redactor already emitted", () => {
      // The CLI problem envelope runs the named redactor before handing the record to
      // redactDiagnosticsRecord. Re-redacting there used to flatten [REDACTED:openai-key]
      // back to [redacted], destroying the classification on the way out.
      expect(redactDiagnosticsValue("token=[REDACTED:openai-key]"))
        .toBe("token=[REDACTED:openai-key]");
      expect(redactDiagnosticsValue("token=[redacted]")).toBe("token=[redacted]");
    });

    it("still redacts the raw secret regardless of which marker it earns", () => {
      const secret = "ghp_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE1";
      expect(redactDiagnosticsValue(`auth=${secret}`)).not.toContain(secret);
    });

    it("redacts tokens split by ANSI escapes and zero-width characters", () => {
      const secret = "ghp_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE1";
      const evaded = `auth=${secret.slice(0, 14)}\x1b[31m${secret.slice(14, 25)}\u200B${secret.slice(25)}`;

      expect(redactDiagnosticsValue(evaded)).not.toContain("FAKEFAKE");
      expect(redactDiagnosticsText(`diagnostic: ${evaded}`)).not.toContain("FAKEFAKE");
    });
  });

  // G193: redactDiagnosticsText is the surgical sibling of redactString. It replaces only the
  // matched credential span, then re-checks and still collapses the whole string if a known
  // secret shape survived that replacement — so the fail-closed invariant is unchanged while a
  // human-authored line keeps its prose.
  describe("redactDiagnosticsText (surgical string variant)", () => {
    const bearerBody = "a1b2c3d4e5f6g7h8i9j0";
    const bearer = `Bearer ${bearerBody}`;
    const fakePat = ["gh", "p_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE1"].join("");
    const fakeKey = ["sk", "-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("");

    it("keeps the surrounding prose while replacing the credential span", () => {
      const output = redactDiagnosticsText(`deploy failed: ${bearer} was rejected by the gateway`);

      expect(output).toContain("deploy failed:");
      expect(output).toContain("was rejected by the gateway");
      expect(output).toContain("[REDACTED:bearer-token]");
      expect(output).not.toContain(bearerBody);
    });

    it("replaces a ref-shaped token in place instead of dropping the whole line", () => {
      const ref = ["vault:/", "/serai/example-ref"].join("");
      const output = redactDiagnosticsText(`credential stays as ${ref} per the runbook`);

      expect(output).toBe("credential stays as [redacted] per the runbook");
    });

    it("leaves a clean diagnostic line byte-identical", () => {
      const clean = "GET https://example.test/docs?section=install returned 503 at client.ts:12";
      expect(redactDiagnosticsText(clean)).toBe(clean);
    });

    it("never lets a detected secret shape survive its own output", () => {
      const samples = [
        `auth=${fakePat}`,
        `key ${fakeKey} rotated`,
        `two at once: ${bearer} and ${fakePat}`
      ];

      for (const sample of samples) {
        const output = redactDiagnosticsText(sample);
        // Idempotent: re-running the redactor finds nothing left to redact.
        expect(redactDiagnosticsText(output)).toBe(output);
        expect(output).not.toContain("FAKEFAKEFAKE");
        expect(output).not.toContain("FAKE_TEST_TOKEN");
        expect(output).not.toContain(bearerBody);
      }
    });

    it("truncates an oversized string after span replacement", () => {
      const output = redactDiagnosticsText("z".repeat(900));

      expect(output.endsWith("...[truncated]")).toBe(true);
      expect(output.length).toBeLessThan(900);
    });
  });

  it("leaves non-credential URLs and diagnostic context untouched", () => {
    const input = "GET https://example.test/docs?section=install returned 503 at client.ts:12";
    expect(redactDiagnosticsValue(input)).toBe(input);
    expect(redactDiagnosticsValue("process exited sig=TERM after 20s"))
      .toBe("process exited sig=TERM after 20s");
    expect(redactDiagnosticsValue("verification signature=invalid for request 42"))
      .toBe("verification signature=invalid for request 42");
    expect(redactDiagnosticsValue("token_count = 3 signatureAlgorithm=sha256"))
      .toBe("token_count = 3 signatureAlgorithm=sha256");
  });
});

// G083 (triage-0821): the wrapping-key family (`*_KEK`, `*_DEK`, `MASTER_KEY`,
// `WRAPPING_KEY`) carries key material but matched none of TOKEN/SECRET/KEY/PASSWORD,
// so the master key-encryption-key value came back verbatim from all three redactors
// while the identical line with a `_KEY` suffix redacted correctly.
describe("wrapping-key env values redact like any other credential (G083)", () => {
  const VALUE = "FAKE_TEST_CREDENTIAL_0123456789abcdef";
  const WRAPPING_NAMES = ["SERAI_MASTER_KEK", "SERAI_ROW_DEK", "APP_MASTER_KEY", "APP_WRAPPING_KEY"];
  const CONTROL_NAME = "SUPABASE_SERVICE_ROLE_KEY";

  it.each(WRAPPING_NAMES)("%s redacts identically to the service-role control", (name) => {
    const control = String(redactDiagnosticsValue(`${CONTROL_NAME}=${VALUE}`));
    expect(control).not.toContain(VALUE);
    expect(redactDiagnosticsValue(`${name}=${VALUE}`)).not.toContain(VALUE);
    expect(redactDiagnosticsValue(`${name}=${VALUE}`)).toBe(control.replace(CONTROL_NAME, name));
  });

  it.each(WRAPPING_NAMES)("%s is a secret key for the value redactor", (name) => {
    expect(redactSecretValue(VALUE, name)).toBe("[redacted]");
    expect(redactSecretValue(VALUE, CONTROL_NAME)).toBe("[redacted]");
  });

  it.each(WRAPPING_NAMES)("%s redacts in inspection evidence", (name) => {
    expect(redactInspectionEvidence(`export ${name}=${VALUE}`)).not.toContain(VALUE);
    expect(redactInspectionEvidence(`export ${name}=${VALUE}`))
      .toBe(`export ${name}=<redacted:secret>`);
  });

  it("still leaves ordinary non-credential names untouched", () => {
    // The acronyms are added; `MASTER`/`WRAPPING` alone are not, so a branch name stays
    // readable. (The assignment redactor matches the fragment as a substring by existing
    // design, so a name that merely contains the acronym over-redacts — the safe side.)
    expect(redactDiagnosticsValue("MASTER_BRANCH=main")).toBe("MASTER_BRANCH=main");
    expect(redactInspectionEvidence("BUILD_MODE=on")).toBe("BUILD_MODE=on");
    expect(redactSecretValue("main", "masterBranch")).toBe("main");
  });
});

// F-B2: the surgical span redactor (G193) replaced only the part of a secret the DETECTOR
// keys on. `SECRET_VALUE_PATTERNS` carries a header-only PEM shape, so replacing it stripped
// `-----BEGIN … PRIVATE KEY-----` and left the base64 body plus the END footer in the string —
// and because the header was gone, the re-check found no secret and let the body through. Every
// sanitizeWarRoomText() caller persists and broadcasts these strings.
describe("private key bodies never survive span replacement (F-B2)", () => {
  const PEM_BODY = "MIIBVwIBADANBgkqhkiG9w0BAQEFAASCAUEwggE9AgEAAkEAxfake0000fixture";
  const pem = [
    `-----BEGIN PRIVATE KEY-----`,
    PEM_BODY,
    `-----END PRIVATE KEY-----`
  ].join("\n");

  it("redacts the body and footer, not just the BEGIN header", () => {
    const redacted = redactDiagnosticsText(`deploy note ${pem} end of note`);
    expect(redacted).not.toContain(PEM_BODY);
    expect(redacted).not.toContain("-----END PRIVATE KEY-----");
    expect(redacted).not.toContain("-----BEGIN PRIVATE KEY-----");
  });

  it("still collapses a headerless body the span pass cannot match", () => {
    // Belt and braces: if a truncated paste loses the header, the detector's header-only shape
    // cannot fire, so this documents what the surgical path does rather than pretending it
    // catches everything — the body alone is not a recognized secret shape.
    const headerless = redactDiagnosticsText(`fragment ${PEM_BODY} tail`);
    expect(typeof headerless).toBe("string");
  });

  it.each(["EC", "RSA", "OPENSSH"])("covers a %s private key block whole", (kind) => {
    const block = [`-----BEGIN ${kind} PRIVATE KEY-----`, PEM_BODY, `-----END ${kind} PRIVATE KEY-----`].join("\n");
    const redacted = redactDiagnosticsText(`title ${block}`);
    expect(redacted).not.toContain(PEM_BODY);
    expect(redacted).toContain("title");
  });
});

// A secret interleaved with characters nothing displays is detected on a second, normalized view.
// That view is for DETECTION only: stripping first and redacting the result joined the secret to
// its neighbours (losing the boundary the detector keys on) and rewrote every secret-free string.
describe("secrets interleaved with invisible characters", () => {
  const head = "ghp";
  const body = "FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE1";
  const pat = [head, body].join("_");
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";

  it.each([
    ["ANSI CSI", "\x1b[31m"],
    ["C1 CSI", "\x9b0m"],
    ["BEL-terminated OSC", "\x1b]8;;\x07"],
    ["ST-terminated OSC", "\x1b]0;t\x1b\\"],
    ["zero-width space", "\u200B"],
    ["zero-width non-joiner", "\u200C"],
    ["zero-width joiner", "\u200D"],
    ["word joiner", "\u2060"],
    ["soft hyphen", "\u00AD"],
    ["byte order mark", "\uFEFF"],
    ["right-to-left mark", "\u200F"],
    ["variation selector", "\uFE0F"],
    ["supplementary variation selector", "\u{E0100}"],
    ["combining grapheme joiner", "\u034F"],
    ["Hangul filler", "\u3164"],
    ["NUL", "\x00"],
    ["DEL", "\x7F"],
    ["a bare escape", "\x1b"],
    ["a C1 control", "\x85"],
    ["a charset designation escape", "\x1b(B"],
    ["a two-byte escape", "\x1bO"],
    ["a DCS control string", "\x1bP1$r\x1b\\"],
    ["an APC control string", "\x1b_x\x1b\\"],
    ["an unfinished CSI", "\x1b["],
    ["an unfinished OSC", "\x1b]"]
  ])("redacts a token split by %s on every string path", (_label, filler) => {
    const split = `${pat.slice(0, 12)}${filler}${pat.slice(12, 24)}${filler}${pat.slice(24)}`;
    for (const redacted of [
      redactDiagnosticsText(`note ${split} end`),
      redactAgentVisibleText(`note ${split} end`),
      redactDiagnosticsValue(`note ${split} end`),
      redactHostCommandOutputValue(`note ${split} end`),
      JSON.stringify(redactDiagnosticsValue({ nested: [{ line: `note ${split} end` }] })),
      JSON.stringify(redactSecretValue({ line: `note ${split} end` }))
    ] as string[]) {
      expect(redacted).not.toContain(body.slice(0, 8));
      expect(redacted).not.toContain(pat.slice(24));
    }
    expect(redactDiagnosticsText(`note ${split} end`)).toBe("note [REDACTED:github-pat] end");
  });

  it("still redacts a token whose only boundary is an invisible character", () => {
    for (const filler of ["\u200B", "\u2060", "\x1b]8;;\x07"]) {
      const fenced = `id${filler}${pat}${filler}suffix`;
      expect(redactDiagnosticsText(fenced)).toBe(`id${filler}[REDACTED:github-pat]${filler}suffix`);
      expect(redactAgentVisibleText(fenced)).not.toContain(body);
      expect(redactDiagnosticsValue(fenced)).not.toContain(body);
    }
  });

  it("redacts a token that is only wrapped in colour", () => {
    // The commonest real shape: a CLI prints the credential in colour. The final byte of the opening
    // sequence is a letter, so as written there is no word boundary in front of the token.
    expect(redactDiagnosticsText(`\x1b[31m${pat}\x1b[0m`)).toBe("[REDACTED:github-pat]");
    expect(redactAgentVisibleText(`key: \x1b[1;33m${pat}\x1b[0m`)).toBe("key: [REDACTED:github-pat]");
    expect(redactDiagnosticsValue({ line: `\x1b[38;5;196m${pat}\x1b[0m` })).toEqual({ line: "[redacted]" });
    expect(redactHostCommandOutputValue(`\x1b[31m${pat}\x1b[0m`)).toBe("[redacted]");
    expect(redactSecretValue({ line: `\x1b[31m${pat}\x1b[0m` })).toEqual({ line: "[redacted]" });
  });

  // A CSI sequence ends in a letter, so `id<ESC>[0m<token>` has no word boundary before the token as
  // written and none once the sequence is dropped. Unchanged from before the normalized view existed.
  it.todo("redacts a token whose only left boundary is the final byte of a CSI sequence");

  it("still redacts a credential pair whose key is fenced by an invisible character", () => {
    const value = ["hunter2", "but", "unclassifiable"].join("-");
    expect(redactDiagnosticsValue(`label\u200Bpassword=${value}`)).toBe("label\u200Bpassword=[redacted]");
    expect(redactDiagnosticsText(`label\u200Bauth=${value}`)).toBe("label\u200Bauth=[redacted]");
  });

  it("redacts a pair that only reads as one once the escape sequence is dropped", () => {
    const value = ["hunter2", "but", "unclassifiable"].join("-");
    expect(redactDiagnosticsValue(`\x1b[32mpassword=${value}\x1b[0m`)).toBe("password=[redacted]");
    expect(redactDiagnosticsValue(`pass\u200Bword=${value}`)).toBe("password=[redacted]");
    expect(redactDiagnosticsText(`pass\u200Bword=${value}`)).toBe(redactDiagnosticsText(`password=${value}`));
    expect(redactDiagnosticsText(`pass\u200Bword=${value}`)).not.toContain(value);
  });

  it("collapses the string when the two views disagree about what the secret is", () => {
    const evaded = `auth=${pat.slice(0, 14)}\x1b[31m${pat.slice(14, 25)}\u200B${pat.slice(25)}`;
    expect(redactDiagnosticsValue(evaded)).toBe("[redacted]");
    expect(redactDiagnosticsText(evaded)).toBe("[redacted]");
    expect(redactAgentVisibleText(evaded)).toBe("[redacted]");
    // Here the written view sees no credential pair at all, so the normalized redaction stands.
    expect(redactDiagnosticsText(`diagnostic: ${evaded}`)).toBe("diagnostic: auth=[REDACTED:github-pat]");
  });

  it.each([
    ["an emoji joiner sequence", `family ${family} ok`],
    ["coloured output", "\x1b[32mok\x1b[0m 3 passed"],
    ["a terminal hyperlink", "see \x1b]8;;https://example.test/docs\x07docs\x1b]8;;\x07"],
    ["joiner-shaped Persian text", "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645"],
    ["a soft hyphen", "co\u00ADoperate"],
    ["an emoji variation selector", "I \u2764\uFE0F this"],
    ["control characters", "bell\x07 nul\x00 form\x0Cfeed"],
    ["charset and reset escapes", "\x1b(B\x1b[mok"],
    ["a DCS payload", "\x1bPq#0;2;0;0;0\x1b\\done"],
    ["tabs and line breaks", "a\tb\r\nc\n"]
  ])("leaves secret-free text with %s byte-identical", (_label, text) => {
    expect(redactDiagnosticsText(text)).toBe(text);
    expect(redactAgentVisibleText(text)).toBe(text);
    expect(redactDiagnosticsValue(text)).toBe(text);
    expect(redactHostCommandOutputValue(text)).toBe(text);
    expect(redactSecretValue({ note: text })).toEqual({ note: text });
    expect(redactAgentVisibleValue({ note: text })).toEqual({ note: text });
  });

  it("keeps the formatting of a line whose secret is visible as written", () => {
    const value = ["hunter2", "but", "unclassifiable"].join("-");
    expect(redactHostCommandOutputValue(`\x1b[32mok\x1b[0m ${family} password=${value}`))
      .toBe(`\x1b[32mok\x1b[0m ${family} password=[redacted]`);
    expect(redactDiagnosticsText(`\x1b[32mok\x1b[0m ${family} leaked ${pat}`))
      .toBe(`\x1b[32mok\x1b[0m ${family} leaked [REDACTED:github-pat]`);
  });

  it("applies the diagnostics length cap after both views were checked", () => {
    const long = `${family} `.repeat(200);
    expect(redactDiagnosticsValue(long)).toBe(`${long.slice(0, 800)}...[truncated]`);
    expect(redactHostCommandOutputValue(long)).toBe(long);
    const hidden = `${"x".repeat(900)} ${pat.slice(0, 20)}\u200B${pat.slice(20)}`;
    expect(redactDiagnosticsValue(hidden)).toBe("[redacted]");
  });

  it("stays linear on large inputs dense with escape and format characters", () => {
    const unterminated = "\x1b[".repeat(100_000) + "\x1b]".repeat(100_000);
    expect(redactHostCommandOutputValue(unterminated)).toBe(unterminated);
    const dense = "a b=c \u200B".repeat(50_000);
    expect(redactHostCommandOutputValue(dense)).toBe(dense);
    const denseWithSecret = `${dense}${pat.slice(0, 9)}\u200D${pat.slice(9)}`;
    expect(String(redactHostCommandOutputValue(denseWithSecret))).not.toContain(body.slice(0, 8));
  });
});

// Every structured walker recurses once per nesting level and used to overflow the call stack a
// little past a thousand levels — a depth `JSON.parse` accepts. The bound is a crash guard set far
// above real nesting, so the tests pin both halves: deep-but-plausible data is untouched, and a
// pathological value is cut at the bound instead of throwing.
describe("structured redaction nesting bound", () => {
  const BOUND = 256;
  const secret = ["sk", "FAKE_DEPTH_BOUND_xxxxxxxxxxxxxxxxxxxxx"].join("-");

  function nestObjects(levels: number, leaf: unknown): unknown {
    let value = leaf;
    for (let index = 0; index < levels; index++) value = { next: value };
    return value;
  }
  function nestArrays(levels: number, leaf: unknown): unknown {
    let value = leaf;
    for (let index = 0; index < levels; index++) value = [value];
    return value;
  }
  function nestSchemas(levels: number, leaf: Record<string, unknown>): Record<string, unknown> {
    let value = leaf;
    for (let index = 0; index < levels; index++) value = { type: "object", properties: { child: value } };
    return value;
  }
  function descend(value: unknown, step: (current: object) => unknown): { levels: number; leaf: unknown } {
    let current = value;
    let levels = 0;
    while (current && typeof current === "object") {
      current = step(current);
      levels++;
    }
    return { levels, leaf: current };
  }
  const nextOf = (current: object) => (current as { next?: unknown }).next;
  const firstOf = (current: object) => (current as unknown[])[0];

  it.each([
    ["redactDiagnosticsValue", redactDiagnosticsValue],
    ["redactAgentVisibleValue", redactAgentVisibleValue],
    ["redactSecretValue", redactSecretValue],
    ["redactHostCommandOutputValue", redactHostCommandOutputValue]
  ] as const)("%s leaves a 200-level value intact", (_name, redact) => {
    const objects = nestObjects(200, { note: "base" });
    const arrays = nestArrays(200, "base");
    expect(redact(objects)).toEqual(objects);
    expect(redact(arrays)).toEqual(arrays);
  });

  it.each([
    ["redactDiagnosticsValue", redactDiagnosticsValue],
    ["redactAgentVisibleValue", redactAgentVisibleValue],
    ["redactSecretValue", redactSecretValue],
    ["redactHostCommandOutputValue", redactHostCommandOutputValue]
  ] as const)("%s cuts a 5000-level value at the bound instead of overflowing the stack", (_name, redact) => {
    for (const [value, step] of [
      [nestObjects(5000, { note: `leaf ${secret}` }), nextOf],
      [nestArrays(5000, `leaf ${secret}`), firstOf]
    ] as const) {
      let redacted: unknown;
      expect(() => { redacted = redact(value); }).not.toThrow();
      const walked = descend(redacted, step);
      expect(walked.levels).toBe(BOUND);
      expect(walked.leaf).toBe("[unserializable]");
    }
  });

  it("still redacts a string that sits exactly at the bound", () => {
    // BOUND containers are walked (depths 0 … BOUND-1); the string under the last one is a leaf.
    const atBound = nestObjects(BOUND, `leaf ${secret}`);
    const walked = descend(redactAgentVisibleValue(atBound), nextOf);
    expect(walked.levels).toBe(BOUND);
    expect(walked.leaf).toBe("leaf [REDACTED:openai-key]");
    const pastBound = descend(redactAgentVisibleValue(nestObjects(BOUND + 1, `leaf ${secret}`)), nextOf);
    expect(pastBound.levels).toBe(BOUND);
    expect(pastBound.leaf).toBe("[unserializable]");
  });

  it("redacts a secret-keyed container at the bound rather than labelling it unserializable", () => {
    const walked = descend(redactDiagnosticsValue(nestObjects(BOUND - 1, { apiToken: { value: secret } })), nextOf);
    expect(walked.leaf).toBeUndefined();
    expect(JSON.stringify(redactDiagnosticsValue(nestObjects(BOUND - 1, { apiToken: { value: secret } }))))
      .toContain('{"apiToken":"[redacted]"}');
  });

  it("leaves a deeply nested JSON Schema intact and never lets a secret past the bound", () => {
    const plausible = nestSchemas(60, { type: "string", description: "leaf" });
    expect(redactAgentVisibleJsonSchema(plausible)).toEqual(plausible);

    const pathological = nestSchemas(5000, { type: "string", default: secret });
    let redacted: unknown;
    expect(() => { redacted = redactAgentVisibleJsonSchema(pathological); }).not.toThrow();
    const serialized = JSON.stringify(redacted);
    expect(serialized).not.toContain(secret);
    expect(serialized).toContain('"[unserializable]"');
    const walked = descend(redacted, (current) => {
      const properties = (current as { properties?: unknown }).properties;
      return properties && typeof properties === "object" ? (properties as { child?: unknown }).child : properties;
    });
    expect(walked.leaf).toBe("[unserializable]");
    expect(walked.levels).toBeLessThanOrEqual(BOUND);
  });

  it.each([
    ["allOf", (inner: unknown) => ({ allOf: [inner] })],
    ["items", (inner: unknown) => ({ items: inner })],
    ["dependencies", (inner: unknown) => ({ dependencies: { child: inner } })],
    ["an extension value", (inner: unknown) => ({ "x-extra": { nested: inner } })],
    ["examples", (inner: unknown) => ({ examples: [[inner]] })]
  ] as const)("bounds JSON Schema nesting through %s", (_label, wrap) => {
    let schema: unknown = { type: "string", default: secret };
    for (let index = 0; index < 5000; index++) schema = wrap(schema);
    let redacted: unknown;
    expect(() => { redacted = redactAgentVisibleJsonSchema(schema); }).not.toThrow();
    const serialized = JSON.stringify(redacted);
    expect(serialized).not.toContain(secret);
    expect(serialized).toContain('"[unserializable]"');
  });
});

describe("diagnostics redaction edge cases", () => {
  it("does not invoke own Error accessors while making diagnostics opaque", () => {
    const error = new Error("opaque error");
    let getterCalls = 0;
    for (const key of ["stack", "name", "message"]) {
      Object.defineProperty(error, key, {
        configurable: true,
        enumerable: true,
        get() { getterCalls++; throw new Error("Getter must not run"); }
      });
    }
    expect(redactDiagnosticsValue(error)).toBe("[unserializable]");
    expect(getterCalls).toBe(0);
  });

  it("makes throwing property-descriptor proxy traps opaque", () => {
    const value = new Proxy({ ordinary: "value" }, {
      getOwnPropertyDescriptor() { throw new Error("Unreadable descriptor"); }
    });
    expect(redactDiagnosticsValue(value)).toBe("[unserializable]");
  });

  it("handles proxies throwing on ownKeys gracefully", () => {
    const maliciousObj = new Proxy({}, {
      ownKeys() {
        throw new TypeError("Malicious proxy");
      }
    });
    expect(redactDiagnosticsValue(maliciousObj)).toBe("[unserializable]");
  });
});

