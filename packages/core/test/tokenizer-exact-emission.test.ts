import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

import {
  EMISSION_TOKEN_UNIT,
  EMISSION_TOKEN_ESTIMATOR,
  ExactEmissionTokenizerUnavailableError,
  TOKENIZER_FAST_ESTIMATE_ENV,
  TOKENIZER_ENCODING_MODULE,
  TOKENIZER_LIBRARY,
  TOKENIZER_LIBRARY_VERSION,
  TOKENIZER_NAME,
  measureEmissionTokens,
  measureExactEmissionTokens
} from "../src/tokenizer.js";

interface FreshProcessObservation {
  diagnostic: ReturnType<typeof measureEmissionTokens>;
  errorName: string | null;
}

function observeInFreshProcess(
  preloadStatements: string[],
  text = "provider boundary probe",
  /** Moves the child's clock forward before the exact call, so no test waits on wall time. */
  clockAdvanceBeforeExactMs = 0
): FreshProcessObservation {
  const directory = mkdtempSync(join(tmpdir(), "serai-tokenizer-boundary-"));
  const preloadPath = join(directory, "tokenizer-boundary.cjs");
  writeFileSync(
    preloadPath,
    [
      'const Module = require("node:module");',
      "const originalLoad = Module._load;",
      "Module._load = function(request) {",
      ...preloadStatements.map((statement) => `  ${statement}`),
      "  return originalLoad.apply(this, arguments);",
      "};"
    ].join("\n"),
    "utf8"
  );

  try {
    const tokenizerUrl = new URL("../src/tokenizer.ts", import.meta.url).href;
    const script = [
      `const tokenizer = await import(${JSON.stringify(tokenizerUrl)});`,
      `const diagnostic = tokenizer.measureEmissionTokens(${JSON.stringify(text)});`,
      ...(clockAdvanceBeforeExactMs > 0
        ? [`const realNow = Date.now.bind(Date); Date.now = () => realNow() + ${clockAdvanceBeforeExactMs};`]
        : []),
      "let errorName = null;",
      `try { tokenizer.measureExactEmissionTokens(${JSON.stringify(text)}); } catch (error) { errorName = error.name; }`,
      "console.log(JSON.stringify({ diagnostic, errorName }));"
    ].join("\n");
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", script],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        env: {
          ...process.env,
          [TOKENIZER_FAST_ESTIMATE_ENV]: "",
          NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${preloadPath}`].filter(Boolean).join(" ")
        },
        encoding: "utf8"
      }
    );

    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout.trim()) as FreshProcessObservation;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("exact R emission measurement", () => {
  afterEach(() => {
    delete process.env[TOKENIZER_FAST_ESTIMATE_ENV];
  });

  it.each([
    ["English prose", "hello world", 2, 11],
    ["Turkish prose", "Merhaba dünya", 3, 14],
    ["code", "const x = () => 42;", 8, 19],
    ["JSON", '{"a":1}', 5, 7],
    ["emoji graphemes", "👩🏽‍💻🚀", 9, 19],
    ["empty output", "", 0, 0]
  ])("pins %s to exact o200k_base tokens and independent UTF-8 bytes", (_label, text, rawTokens, utf8Bytes) => {
    const result = measureExactEmissionTokens(text);

    expect(result).toMatchObject({
      schemaVersion: 1,
      unit: EMISSION_TOKEN_UNIT,
      encoding: TOKENIZER_NAME,
      tokenizerEncodingModule: TOKENIZER_ENCODING_MODULE,
      tokenizerLibrary: TOKENIZER_LIBRARY,
      tokenizerLibraryVersion: TOKENIZER_LIBRARY_VERSION,
      requiredTokenizerLibraryVersion: TOKENIZER_LIBRARY_VERSION,
      exactness: "exact",
      rawTokenCount: rawTokens,
      estimatedTokenCount: null,
      utf8Bytes,
      admissionReserveTokens: null,
      estimator: null,
      fallbackLibrary: null,
      reason: null
    });
  });

  it.each([
    ["bare delimiter", "<|endoftext|>", 7, 13],
    ["delimiter in ordinary prose", "literal marker: <|endoftext|>", 10, 29],
    ["delimiter in JSON", '{"text":"<|endoftext|>"}', 11, 24]
  ])("treats a tokenizer-looking %s as literal emitted text", (_label, text, rawTokens, utf8Bytes) => {
    expect(measureExactEmissionTokens(text)).toMatchObject({
      exactness: "exact",
      rawTokenCount: rawTokens,
      utf8Bytes,
      reason: null
    });
  });

  it("measures the final concatenated bytes instead of summing component token counts", () => {
    const left = measureExactEmissionTokens("a");
    const right = measureExactEmissionTokens("b");
    const final = measureExactEmissionTokens("ab");

    expect(left.rawTokenCount + right.rawTokenCount).toBe(2);
    expect(final.rawTokenCount).toBe(1);
    expect(final.utf8Bytes).toBe(2);
  });

  it("keeps fast-estimate output outside R and rejects it from exact certification", () => {
    process.env[TOKENIZER_FAST_ESTIMATE_ENV] = "1";

    const diagnostic = measureEmissionTokens("");
    expect(diagnostic).toMatchObject({
      exactness: "estimated",
      rawTokenCount: null,
      estimatedTokenCount: 1,
      utf8Bytes: 0,
      fallbackLibrary: null,
      estimator: EMISSION_TOKEN_ESTIMATOR,
      reason: "fast_estimate_enabled"
    });
    expect(() => measureExactEmissionTokens("")).toThrow(ExactEmissionTokenizerUnavailableError);
  });

  it("classifies package-manifest load failure without exposing raw errors", () => {
    const observed = observeInFreshProcess([
      `if (request.startsWith(${JSON.stringify(TOKENIZER_LIBRARY)})) throw new Error("raw manifest sentinel");`
    ]);

    expect(observed).toMatchObject({
      diagnostic: {
        exactness: "unavailable",
        rawTokenCount: null,
        estimatedTokenCount: null,
        tokenizerLibraryVersion: null,
        fallbackLibrary: null,
        reason: "tokenizer_manifest_load_failed"
      },
      errorName: "ExactEmissionTokenizerUnavailableError"
    });
    expect(JSON.stringify(observed)).not.toContain("raw manifest sentinel");
  });

  it("classifies an invalid package manifest separately", () => {
    const observed = observeInFreshProcess([
      `if (request === ${JSON.stringify(`${TOKENIZER_LIBRARY}/package.json`)}) return {};`
    ]);

    expect(observed.diagnostic).toMatchObject({
      exactness: "unavailable",
      tokenizerLibraryVersion: null,
      reason: "tokenizer_manifest_invalid"
    });
  });

  it("rejects an unpinned installed tokenizer version with its observed version", () => {
    const observed = observeInFreshProcess([
      `if (request === ${JSON.stringify(`${TOKENIZER_LIBRARY}/package.json`)}) return { version: "9.9.9" };`
    ]);

    expect(observed.diagnostic).toMatchObject({
      exactness: "unavailable",
      tokenizerLibraryVersion: "9.9.9",
      requiredTokenizerLibraryVersion: TOKENIZER_LIBRARY_VERSION,
      reason: "tokenizer_version_mismatch"
    });
  });

  it("classifies an encoding-subpath load failure after a valid manifest", () => {
    const observed = observeInFreshProcess([
      `if (request === ${JSON.stringify(TOKENIZER_ENCODING_MODULE)}) throw new Error("raw encoding sentinel");`
    ]);

    expect(observed.diagnostic).toMatchObject({
      exactness: "unavailable",
      tokenizerLibraryVersion: TOKENIZER_LIBRARY_VERSION,
      tokenizerEncodingModule: TOKENIZER_ENCODING_MODULE,
      reason: "tokenizer_encoding_load_failed"
    });
    expect(JSON.stringify(observed)).not.toContain("raw encoding sentinel");
  });

  const FAIL_ENCODING_LOAD_ONCE =
    `if (request === ${JSON.stringify(TOKENIZER_ENCODING_MODULE)} && !globalThis.__seraiTokenizerFailedOnce) { globalThis.__seraiTokenizerFailedOnce = true; throw new Error("transient encoding sentinel"); }`;

  it("retries the encoding-subpath load once the cooldown after a transient failure has passed", () => {
    const observed = observeInFreshProcess([FAIL_ENCODING_LOAD_ONCE], "provider boundary probe", 1_000);

    // The first call met the failure; the exact call after the cooldown loaded the module.
    expect(observed.diagnostic).toMatchObject({
      exactness: "unavailable",
      reason: "tokenizer_encoding_load_failed"
    });
    expect(observed.errorName).toBeNull();
    expect(JSON.stringify(observed)).not.toContain("transient encoding sentinel");
  });

  it("does not retry the encoding-subpath load inside the cooldown", () => {
    const observed = observeInFreshProcess([FAIL_ENCODING_LOAD_ONCE]);

    // The module would load now, but the failure is remembered: no reload on every call.
    expect(observed.diagnostic).toMatchObject({
      exactness: "unavailable",
      reason: "tokenizer_encoding_load_failed"
    });
    expect(observed.errorName).toBe("ExactEmissionTokenizerUnavailableError");
  });

  it("classifies tokenizer execution failure separately from module loading", () => {
    const observed = observeInFreshProcess([
      `if (request === ${JSON.stringify(TOKENIZER_ENCODING_MODULE)}) return { countTokens() { throw new Error("raw measurement sentinel"); } };`
    ]);

    expect(observed.diagnostic).toMatchObject({
      exactness: "unavailable",
      tokenizerLibraryVersion: TOKENIZER_LIBRARY_VERSION,
      reason: "tokenizer_measurement_failed"
    });
    expect(JSON.stringify(observed)).not.toContain("raw measurement sentinel");
  });

  it.each([
    ["NaN", "NaN"],
    ["positive infinity", "Infinity"],
    ["negative", "-1"],
    ["fractional", "1.5"],
    ["unsafe integer", "Number.MAX_SAFE_INTEGER + 1"],
    ["wrong runtime type", '"7"']
  ])("rejects a %s tokenizer count without clamping or coercion", (_label, returnExpression) => {
    const observed = observeInFreshProcess([
      `if (request === ${JSON.stringify(TOKENIZER_ENCODING_MODULE)}) return { countTokens() { return ${returnExpression}; } };`
    ]);

    expect(observed).toMatchObject({
      diagnostic: {
        exactness: "unavailable",
        rawTokenCount: null,
        estimatedTokenCount: null,
        tokenizerLibraryVersion: TOKENIZER_LIBRARY_VERSION,
        reason: "tokenizer_measurement_failed"
      },
      errorName: "ExactEmissionTokenizerUnavailableError"
    });
  });
});
