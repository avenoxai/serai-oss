import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FALLBACK_TOKENIZER_LIBRARY,
  TOKENIZER_ENCODING_MODULE,
  TOKENIZER_FAST_ESTIMATE_ENV,
  TOKENIZER_LIBRARY,
  TOKENIZER_LIBRARY_VERSION,
  TOKENIZER_NAME,
  countModelTokens,
  countTokens,
  measureEmissionTokens,
  measureExactEmissionTokens,
  sourceTokenMultipliers,
  splitTextByTokenWindow
} from "../src/tokenizer.js";

describe("tokenizer", () => {
  afterEach(() => {
    delete process.env[TOKENIZER_FAST_ESTIMATE_ENV];
  });

  it("counts with the locked o200k_base gpt-tokenizer wrapper and source multiplier metadata", () => {
    const result = countModelTokens({ text: "hello world", sourceKind: "markdown" });

    expect(result.count).toBeGreaterThanOrEqual(result.rawCount);
    expect(result.multiplier).toBe(sourceTokenMultipliers.markdown);
    expect(result.tokenizerName).toBe(TOKENIZER_NAME);
    expect(result.tokenizerLibrary).toBe(TOKENIZER_LIBRARY);
    expect(result.tokenizerLibraryVersion).toBe(TOKENIZER_LIBRARY_VERSION);
    expect(result.fallbackLibrary).toBeUndefined();
  });

  it("uses higher multipliers for code and mixed source text", () => {
    const prose = countTokens("function alpha() { return 1; }", "prose");
    const code = countTokens("function alpha() { return 1; }", "code");
    const mixed = countTokens("function alpha() { return 1; }", "mixed");

    expect(code).toBeGreaterThanOrEqual(prose);
    expect(mixed).toBeGreaterThanOrEqual(code);
  });

  it.each(["prose", "markdown", "code", "mixed"] as const)("preserves Unicode text within every %s token window", (sourceKind) => {
    const text = "𠮷🦄🧑🏽‍💻".repeat(240);
    const pieces = splitTextByTokenWindow(text, 900, sourceKind);

    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.join("")).toBe(text);
    expect(pieces.every((piece) => piece.length > 0)).toBe(true);
    expect(pieces.every((piece) => countTokens(piece, sourceKind) <= 900)).toBe(true);
  });

  it.each(["𠮷", "🦄", "🧑🏽‍💻", "\uFFFD🙂"])("keeps repeated %s text intact in small Unicode windows", (scalarText) => {
    const text = scalarText.repeat(60);
    const pieces = splitTextByTokenWindow(text, 8, "mixed");

    expect(pieces.join("")).toBe(text);
    expect(pieces.every((piece) => piece.length > 0)).toBe(true);
    expect(pieces.every((piece) => countTokens(piece, "mixed") <= 8)).toBe(true);
  });

  it("preserves an indivisible scalar when its own token cost exceeds the budget", () => {
    expect(splitTextByTokenWindow("𠮷𠮷", 1, "prose")).toEqual(["𠮷", "𠮷"]);
  });

  it("preserves source multipliers as legacy admission accounting outside exact R", () => {
    const text = "const x = () => 42;";
    const exact = measureExactEmissionTokens(text);

    for (const sourceKind of ["prose", "markdown", "code", "mixed"] as const) {
      const legacy = countModelTokens({ text, sourceKind });
      expect(legacy.rawCount).toBe(exact.rawTokenCount);
      expect(legacy.count).toBe(Math.max(1, Math.ceil(exact.rawTokenCount * sourceTokenMultipliers[sourceKind])));
    }
    expect(measureExactEmissionTokens("").rawTokenCount).toBe(0);
    expect(countTokens("")).toBe(1);
  });

  it("uses the fallback estimator only when the hook fast-estimate env is enabled", () => {
    process.env[TOKENIZER_FAST_ESTIMATE_ENV] = "1";

    const result = countModelTokens({ text: "alpha beta gamma delta", sourceKind: "prose" });

    expect(result.rawCount).toBe(6);
    expect(result.count).toBe(7);
    expect(result.fallbackLibrary).toBe(FALLBACK_TOKENIZER_LIBRARY);
    expect(result.tokenizerLibrary).toBe(TOKENIZER_LIBRARY);
  });

  it("uses character windows in hook fast-estimate mode", () => {
    process.env[TOKENIZER_FAST_ESTIMATE_ENV] = "1";

    const pieces = splitTextByTokenWindow("abcdefghijkl", 1, "prose");

    expect(pieces).toEqual(["abcd", "efgh", "ijkl"]);
  });

  it("attempts to load an unavailable exact tokenizer only once across count and split operations", () => {
    const packageRoot = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
    const directory = realpathSync(mkdtempSync(join(packageRoot, ".tokenizer-load-test-")));
    const preloadPath = join(directory, "reject-tokenizer.cjs");
    writeFileSync(
      preloadPath,
      [
        'const Module = require("node:module");',
        "const originalLoad = Module._load;",
        "let failedLoads = 0;",
        "Module._load = function(request) {",
        `  if (request === ${JSON.stringify(TOKENIZER_ENCODING_MODULE)}) { failedLoads += 1; throw new Error("missing tokenizer"); }`,
        "  return originalLoad.apply(this, arguments);",
        "};",
        "process.on('exit', () => console.log(JSON.stringify({ failedLoads })));"
      ].join("\n"),
      "utf8"
    );

    try {
      const tokenizerUrl = new URL("../src/tokenizer.ts", import.meta.url).href;
      const iterations = 20;
      const script = [
        `const tokenizer = await import(${JSON.stringify(tokenizerUrl)});`,
        `for (let i = 0; i < ${iterations}; i += 1) {`,
        '  const counted = tokenizer.countModelTokens({ text: "alpha beta" });',
        '  if (counted.fallbackLibrary !== tokenizer.FALLBACK_TOKENIZER_LIBRARY) process.exit(2);',
        '  const pieces = tokenizer.splitTextByTokenWindow("abcdefghijkl", 1);',
        "  if (pieces.length < 2) process.exit(3);",
        "}"
      ].join("\n");
      const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
        cwd: packageRoot,
        env: {
          ...process.env,
          [TOKENIZER_FAST_ESTIMATE_ENV]: "",
          NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${preloadPath}`].filter(Boolean).join(" ")
        },
        encoding: "utf8"
      });

      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout.trim())).toEqual({ failedLoads: 1 });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 120_000);

  it("returns the same fallback results on every call once the tokenizer is known to be unavailable, and only for that process", () => {
    // The remembered outcome must change nothing a caller can see: the first call (which pays
    // the failed load) and every later call (which does not) answer identically, with the same
    // diagnostics the per-call reload produced. A process where the module does load is
    // unaffected, so nothing is carried between processes.
    const packageRoot = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
    const directory = realpathSync(mkdtempSync(join(packageRoot, ".tokenizer-load-test-")));
    const preloadPath = join(directory, "reject-tokenizer.cjs");
    writeFileSync(
      preloadPath,
      [
        'const Module = require("node:module");',
        "const originalLoad = Module._load;",
        "Module._load = function(request) {",
        `  if (request === ${JSON.stringify(TOKENIZER_ENCODING_MODULE)}) throw new Error("missing tokenizer");`,
        "  return originalLoad.apply(this, arguments);",
        "};"
      ].join("\n"),
      "utf8"
    );
    const tokenizerUrl = new URL("../src/tokenizer.ts", import.meta.url).href;
    const script = [
      `const tokenizer = await import(${JSON.stringify(tokenizerUrl)});`,
      "const observe = () => ({",
      '  counted: tokenizer.countModelTokens({ text: "alpha beta gamma delta", sourceKind: "prose" }),',
      '  pieces: tokenizer.splitTextByTokenWindow("abcdefghijkl", 1, "prose"),',
      '  whole: tokenizer.splitTextByTokenWindow("", 4, "prose"),',
      '  emission: tokenizer.measureEmissionTokens("alpha beta"),',
      "  exactThrows: (() => { try { tokenizer.measureExactEmissionTokens(\"alpha\"); return null; } catch (error) { return error.name + \": \" + error.message; } })()",
      "});",
      "const calls = [observe(), observe(), observe()];",
      "console.log(JSON.stringify(calls));"
    ].join("\n");
    const run = (preload: boolean) => spawnSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", script],
      {
        cwd: packageRoot,
        env: {
          ...process.env,
          [TOKENIZER_FAST_ESTIMATE_ENV]: "",
          NODE_OPTIONS: [process.env.NODE_OPTIONS, preload ? `--require=${preloadPath}` : ""].filter(Boolean).join(" ")
        },
        encoding: "utf8"
      }
    );

    try {
      const unavailable = run(true);
      expect(unavailable.status, unavailable.stderr).toBe(0);
      const calls = JSON.parse(unavailable.stdout.trim()) as Array<Record<string, any>>;
      expect(calls).toHaveLength(3);
      expect(calls[1]).toEqual(calls[0]);
      expect(calls[2]).toEqual(calls[0]);
      expect(calls[0]!.counted).toEqual({
        count: 7,
        rawCount: 6,
        multiplier: sourceTokenMultipliers.prose,
        tokenizerName: TOKENIZER_NAME,
        tokenizerLibrary: TOKENIZER_LIBRARY,
        tokenizerLibraryVersion: TOKENIZER_LIBRARY_VERSION,
        fallbackLibrary: FALLBACK_TOKENIZER_LIBRARY
      });
      expect(calls[0]!.pieces).toEqual(["abcd", "efgh", "ijkl"]);
      expect(calls[0]!.whole).toEqual([""]);
      expect(calls[0]!.emission).toMatchObject({
        exactness: "unavailable",
        rawTokenCount: null,
        estimatedTokenCount: null,
        fallbackLibrary: null,
        estimator: null,
        reason: "tokenizer_encoding_load_failed",
        tokenizerLibraryVersion: TOKENIZER_LIBRARY_VERSION
      });
      expect(calls[0]!.exactThrows).toBe(
        "ExactEmissionTokenizerUnavailableError: Exact R measurement unavailable: tokenizer_encoding_load_failed"
      );

      const available = run(false);
      expect(available.status, available.stderr).toBe(0);
      const exactCalls = JSON.parse(available.stdout.trim()) as Array<Record<string, any>>;
      expect(exactCalls[1]).toEqual(exactCalls[0]);
      expect(exactCalls[0]!.counted.fallbackLibrary).toBeUndefined();
      expect(exactCalls[0]!.counted.rawCount).toBe(countModelTokens({ text: "alpha beta gamma delta" }).rawCount);
      expect(exactCalls[0]!.emission).toMatchObject({ exactness: "exact", reason: null });
      expect(exactCalls[0]!.exactThrows).toBeNull();
      expect(exactCalls[0]!.pieces.join("")).toBe("abcdefghijkl");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("batch6 tokenizer boundary truth and progress", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(["exact", "fast"] as const)("preserves bounded legacy zero/nonfinite windows and text in %s mode", (mode) => {
    vi.stubEnv(TOKENIZER_FAST_ESTIMATE_ENV, mode === "fast" ? "1" : "");
    const text = "alpha beta gamma delta ".repeat(8);
    const minimumWindow = splitTextByTokenWindow(text, 1, "prose");
    expect(minimumWindow.length).toBeGreaterThan(1);
    for (const budget of [0, -4, 0.5, NaN, Infinity, -Infinity]) {
      const pieces = splitTextByTokenWindow(text, budget, "prose");
      expect(pieces, `budget ${budget}`).toEqual(minimumWindow);
      expect(pieces.join("")).toBe(text);
      expect(pieces.every((piece) => piece.length > 0)).toBe(true);
    }
    expect(splitTextByTokenWindow("", 0, "prose")).toEqual([""]);
  });

  it.each(["exact", "fast"] as const)("reports an effective finite multiplier after exported configuration corruption in an isolated %s process", (mode) => {
    const packageRoot = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
    const tokenizerUrl = new URL("../src/tokenizer.ts", import.meta.url).href;
    const script = [
      `const tokenizer = await import(${JSON.stringify(tokenizerUrl)});`,
      'const text = Array.from({ length: 120 }, (_, index) => "word" + index).join(" ");',
      'const cases = [["NaN", NaN], ["Infinity", Infinity], ["zero", 0], ["negative", -1]];',
      "const observations = cases.map(([label, multiplier]) => {",
      "  tokenizer.sourceTokenMultipliers.prose = multiplier;",
      "  const input = Object.freeze({ text, sourceKind: 'prose' });",
      "  const counted = tokenizer.countModelTokens(input);",
      "  const pieces = tokenizer.splitTextByTokenWindow(text, 24, 'prose');",
      "  return { label, counted, joined: pieces.join(''), pieces, pieceCounts: pieces.map(piece => tokenizer.countModelTokens({ text: piece, sourceKind: 'prose' }).count) };",
      "});",
      "console.log(JSON.stringify({ text, observations }));"
    ].join("\n");
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd: packageRoot, encoding: "utf8",
      env: { ...process.env, [TOKENIZER_FAST_ESTIMATE_ENV]: mode === "fast" ? "1" : "" }
    });
    expect(result.status, result.stderr).toBe(0);
    const observed = JSON.parse(result.stdout.trim()) as {
      text: string;
      observations: Array<{ label: string; counted: { count: number; rawCount: number; multiplier: number }; joined: string; pieces: string[]; pieceCounts: number[] }>;
    };
    expect(observed.observations).toHaveLength(4);
    for (const { label, counted, joined, pieces, pieceCounts } of observed.observations) {
      expect(Number.isFinite(counted.multiplier), label).toBe(true);
      expect(counted.multiplier, label).toBeGreaterThan(0);
      expect(counted.count, label).toBe(Math.max(1, Math.ceil(counted.rawCount * counted.multiplier)));
      expect(joined, label).toBe(observed.text);
      expect(pieces.length, label).toBeGreaterThan(1);
      expect(pieces.every((piece) => piece.length > 0), label).toBe(true);
      expect(pieceCounts.every((count) => Number.isFinite(count) && count > 0 && count <= 24), label).toBe(true);
    }
  });

  it.each([undefined, null])("does not certify malformed exported measurement input %s as exact empty text", (value) => {
    vi.stubEnv(TOKENIZER_FAST_ESTIMATE_ENV, "");
    // Explicit JavaScript boundary probe: this is not an admitted typed text producer.
    expect(() => measureEmissionTokens(value as unknown as string)).toThrow(TypeError);
    expect(() => measureExactEmissionTokens(value as unknown as string)).toThrow(TypeError);
  });
});
