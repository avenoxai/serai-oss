import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { deterministicUuid, isUuid } from "../src/ids.js";
import {
  DEFAULT_GEMINI_EMBEDDING_MODEL,
  FALLBACK_GEMINI_TEXT_EMBEDDING_MODEL
} from "../src/embedding.js";
import { createRetrievalEmbeddingProvider } from "../src/retrieval/embedding-provider.js";
import { retryTransientHydration } from "../src/store/hydration.js";
import {
  REFRESH_DOCUMENT_ROW_WINDOW,
  REFRESH_EVENT_WINDOW,
  REFRESH_ROW_WINDOW,
  refreshDocumentRowWindow,
  refreshEventWindow,
  refreshRowWindow,
  refreshRowWindowForTable
} from "../src/store/refresh-window.js";
import { isTransientInfrastructureError } from "../src/store/transient-retry.js";
import * as refreshConfig from "../src/supabase/refresh-config.js";
import * as retrievalEmbeddings from "../src/supabase/retrieval-embeddings.js";
import * as rowMappers from "../src/supabase/row-mappers.js";
import { isTransientHydrationError } from "../src/supabase/runtime-config.js";

/**
 * FW-F1 relocations.
 *
 * Four pure helpers used to live inside `packages/core/src/supabase/**`, which put the entire
 * Supabase runtime graph — and `@supabase/supabase-js` itself — on the eager import closure of the
 * slim hook entrypoint (`apps/cli/test/hook-import-graph.test.ts` now bans that). Each moved to a
 * neutral module and is re-exported from its old home so no existing caller changed.
 *
 * A relocation is only safe if BOTH halves hold: the behavior is byte-identical, and every legacy
 * import path still resolves to the SAME function object rather than a divergent copy. Both are
 * asserted here, per helper.
 */
describe("deterministicUuid / isUuid relocated to src/ids.ts", () => {
  it("stays the same binding through the legacy supabase/row-mappers path", () => {
    expect(rowMappers.deterministicUuid).toBe(deterministicUuid);
    expect(rowMappers.isUuid).toBe(isUuid);
  });

  it("derives the SAME uuid for a seed as before the move (compatibility surface)", () => {
    // These ids are already persisted as primary keys for natural-keyed rows (harness profiles,
    // context sources, tool enrichment, war-room events). The derivation is frozen: a change here
    // silently orphans every existing row, so the expectations are exact literals on purpose.
    expect(deterministicUuid("run:run_demo")).toBe("0533dc45-f9f9-4ee5-841f-acec6d51f641");
    expect(deterministicUuid("war-room-event:evt_1")).toBe("30a62e66-77a2-49ef-bf15-e97073e68d56");
    expect(deterministicUuid("")).toBe("e3b0c442-98fc-4c14-9afb-f4c8996fb924");
  });

  it("is deterministic and seed-sensitive", () => {
    expect(deterministicUuid("seed-a")).toBe(deterministicUuid("seed-a"));
    expect(deterministicUuid("seed-a")).not.toBe(deterministicUuid("seed-b"));
    // A one-character difference must not collide, and the fold must survive unicode seeds.
    expect(deterministicUuid("seed-a")).not.toBe(deterministicUuid("seed-A"));
    expect(deterministicUuid("proje-ünïcode")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("always emits a value its own validator accepts", () => {
    for (const seed of ["", "a", "run:x", "🙂", "x".repeat(4096)]) {
      const id = deterministicUuid(seed);
      expect(isUuid(id), `deterministicUuid(${JSON.stringify(seed.slice(0, 16))}) must be a valid uuid`).toBe(true);
    }
  });

  it.each([
    ["canonical v4", "2988e15e-1c2b-4dd4-b7a4-42edda49b0dd", true],
    ["uppercase v4", "2988E15E-1C2B-4DD4-B7A4-42EDDA49B0DD", true],
    ["v1 timestamp uuid", "2988e15e-1c2b-1dd4-b7a4-42edda49b0dd", true],
    ["nil uuid (version 0)", "00000000-0000-0000-0000-000000000000", false],
    ["version 6 (out of the 1-5 range)", "2988e15e-1c2b-6dd4-b7a4-42edda49b0dd", false],
    ["bad variant nibble", "2988e15e-1c2b-4dd4-27a4-42edda49b0dd", false],
    ["braced form", "{2988e15e-1c2b-4dd4-b7a4-42edda49b0dd}", false],
    ["unhyphenated", "2988e15e1c2b4dd4b7a442edda49b0dd", false],
    ["truncated", "2988e15e-1c2b-4dd4-b7a4-42edda49b0d", false],
    ["slug", "proj_serai", false],
    ["empty string", "", false]
  ])("isUuid(%s) === %s", (_label, value, expected) => {
    expect(isUuid(value)).toBe(expected);
  });

  it("rejects undefined without throwing (callers pass optional ids straight in)", () => {
    expect(isUuid(undefined)).toBe(false);
  });
});

describe("refresh window knobs relocated to src/store/refresh-window.ts", () => {
  it("stays the same binding through the legacy supabase/refresh-config path", () => {
    expect(refreshConfig.refreshEventWindow).toBe(refreshEventWindow);
    expect(refreshConfig.refreshRowWindow).toBe(refreshRowWindow);
    expect(refreshConfig.refreshRowWindowForTable).toBe(refreshRowWindowForTable);
    expect(refreshConfig.refreshDocumentRowWindow).toBe(refreshDocumentRowWindow);
    expect(refreshConfig.REFRESH_EVENT_WINDOW).toBe(REFRESH_EVENT_WINDOW);
    expect(refreshConfig.REFRESH_ROW_WINDOW).toBe(REFRESH_ROW_WINDOW);
    expect(refreshConfig.REFRESH_DOCUMENT_ROW_WINDOW).toBe(REFRESH_DOCUMENT_ROW_WINDOW);
  });

  it("keeps the shipped defaults", () => {
    expect(REFRESH_EVENT_WINDOW).toBe(2000);
    expect(REFRESH_ROW_WINDOW).toBe(1000);
    expect(REFRESH_DOCUMENT_ROW_WINDOW).toBe(1000);
    expect(refreshEventWindow({})).toBe(REFRESH_EVENT_WINDOW);
    expect(refreshRowWindow({})).toBe(REFRESH_ROW_WINDOW);
    expect(refreshDocumentRowWindow({})).toBe(REFRESH_DOCUMENT_ROW_WINDOW);
  });

  it("honours a valid env override on each knob", () => {
    expect(refreshEventWindow({ SERAI_REFRESH_EVENT_WINDOW: "50" })).toBe(50);
    expect(refreshRowWindow({ SERAI_REFRESH_ROW_WINDOW: "7" })).toBe(7);
    expect(refreshDocumentRowWindow({ SERAI_REFRESH_DOCUMENT_ROW_WINDOW: "13" })).toBe(13);
  });

  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["whitespace", "   "],
    ["non-numeric", "lots"],
    ["partially numeric", "500rows"],
    ["zero", "0"],
    ["negative", "-5"],
    ["below one after flooring", "0.9"],
    ["infinite", "Infinity"]
  ])("falls back to the default when the override is %s", (_label, raw) => {
    const env = (raw === undefined ? {} : { SERAI_REFRESH_EVENT_WINDOW: raw }) as NodeJS.ProcessEnv;
    expect(refreshEventWindow(env)).toBe(REFRESH_EVENT_WINDOW);
  });

  it("floors a fractional override rather than rejecting it", () => {
    expect(refreshEventWindow({ SERAI_REFRESH_EVENT_WINDOW: "12.9" })).toBe(12);
  });

  it("resolves the per-table row window through a sanitized env key", () => {
    const env = {
      SERAI_REFRESH_ROW_WINDOW: "40",
      SERAI_REFRESH_ROW_WINDOW_TOOL_CALL_RECEIPTS: "5"
    } as NodeJS.ProcessEnv;
    expect(refreshRowWindowForTable("tool_call_receipts", env)).toBe(5);
    // Runs of non-alphanumerics collapse to ONE underscore and the name upper-cases, so a
    // hyphen/space-spelled table lands on the same env key as its underscored form. Note the
    // sanitizer is literal about the whole string: a schema qualifier stays part of the key
    // (`public.tool_call_receipts` -> SERAI_REFRESH_ROW_WINDOW_PUBLIC_TOOL_CALL_RECEIPTS), so
    // callers must pass the bare table name they configured.
    expect(refreshRowWindowForTable("tool-call receipts", env)).toBe(5);
    expect(refreshRowWindowForTable("  tool_call_receipts  ", env)).toBe(5);
    expect(refreshRowWindowForTable("public.tool_call_receipts", env)).toBe(40);
    // No per-table key ⇒ the global window, not the built-in default.
    expect(refreshRowWindowForTable("receipts", env)).toBe(40);
    // A name that sanitizes to nothing cannot form a key at all.
    expect(refreshRowWindowForTable("   ", env)).toBe(40);
    expect(refreshRowWindowForTable("", env)).toBe(40);
  });
});

const FAKE_EMBEDDING_KEY = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");

describe("createRetrievalEmbeddingProvider relocated to src/retrieval/embedding-provider.ts", () => {
  it("stays the same binding through the legacy supabase/retrieval-embeddings path", () => {
    expect(retrievalEmbeddings.createRetrievalEmbeddingProvider).toBe(createRetrievalEmbeddingProvider);
  });

  it.each([
    ["explicit deterministic request", { SERAI_RETRIEVAL_EMBEDDING_PROVIDER: "deterministic" }],
    ["case/space-insensitive request", { SERAI_RETRIEVAL_EMBEDDING_PROVIDER: "  Deterministic " }],
    ["canonical demo runtime", { SERAI_RUNTIME_MODE: "demo" }],
    ["SERAI_FORCE_DEMO", { SERAI_FORCE_DEMO: "1" }],
    ["VEGRUN_FORCE_DEMO", { VEGRUN_FORCE_DEMO: "1" }],
    ["NODE_ENV=test", { NODE_ENV: "test" }],
    ["VITEST", { VITEST: "true" }]
  ])("returns the deterministic provider for %s", (_label, env) => {
    expect(createRetrievalEmbeddingProvider(env as NodeJS.ProcessEnv).name).toBe("deterministic-test");
  });

  it.each(["DEMO", " demo ", "production"])("keeps noncanonical runtime mode %s consistent with the real store", (runtimeMode) => {
    expect(createRetrievalEmbeddingProvider({
      SERAI_RUNTIME_MODE: runtimeMode,
      GEMINI_API_KEY: FAKE_EMBEDDING_KEY,
      SERAI_QUERY_EMBED_CACHE: "0"
    }).name).toBe("gemini");
  });

  it("returns the gemini provider when a key is present", () => {
    // A keyed provider with the query cache left on is the one branch that builds a disk-backed
    // cache. Name the directory here so the cache never points at the operator's own
    // ~/.serai/cache; nothing embeds, so the scratch path is never created either.
    const cacheDir = join(tmpdir(), "serai-hook-graph-relocations-query-cache");
    expect(
      createRetrievalEmbeddingProvider({
        GEMINI_API_KEY: FAKE_EMBEDDING_KEY,
        SERAI_QUERY_EMBED_CACHE_DIR: cacheDir
      } as NodeJS.ProcessEnv).name
    ).toBe("gemini");
    // The Google-branded alias is accepted as the same credential.
    expect(
      createRetrievalEmbeddingProvider({
        GOOGLE_AI_API_KEY: FAKE_EMBEDDING_KEY,
        SERAI_QUERY_EMBED_CACHE_DIR: cacheDir
      } as NodeJS.ProcessEnv).name
    ).toBe("gemini");
    expect(existsSync(cacheDir)).toBe(false);
  });

  // Fixture hygiene, checked against this file's own text: a credential-shaped value written out
  // in one piece trips secret scanners on the test file itself, and a keyed factory call that
  // leaves the query cache on without naming a directory aims the cache at the real home.
  describe("fixture hygiene", () => {
    const source = readFileSync(fileURLToPath(import.meta.url), "utf8");

    it("carries no contiguous credential-shaped literal", () => {
      // The scan below is only meaningful while the joined value is itself what it looks for.
      const credentialShaped = new RegExp(["sk", "[A-Za-z0-9_]{16,}"].join("-"));
      expect(FAKE_EMBEDDING_KEY).toMatch(credentialShaped);
      expect(source.split(FAKE_EMBEDDING_KEY)).toHaveLength(1);
      expect(source).not.toMatch(credentialShaped);
    });

    it("never builds a keyed provider against the default query cache directory", () => {
      // Each call's own argument text: everything up to the parenthesis that closes the call.
      const argumentsOf = (rest: string): string => {
        let depth = 1;
        for (let index = 0; index < rest.length; index += 1) {
          if (rest[index] === "(") depth += 1;
          else if (rest[index] === ")" && --depth === 0) return rest.slice(0, index);
        }
        return rest;
      };
      const calls = source.split("createRetrievalEmbeddingProvider(").slice(1).map(argumentsOf);
      const keyed = calls.filter((call) => /_API_KEY:/.test(call));
      expect(keyed.length).toBeGreaterThanOrEqual(6);
      // Merely mentioning the cache switch is not enough: only its off value keeps the cache from
      // being built, so a call that turns it on must still name the directory.
      const safe = /SERAI_QUERY_EMBED_CACHE: "0"|SERAI_QUERY_EMBED_CACHE_DIR:/;
      expect(safe.test('GEMINI_API_KEY: key, SERAI_QUERY_EMBED_CACHE: "1"')).toBe(false);
      expect(keyed.filter((call) => !safe.test(call))).toEqual([]);
    });
  });

  it("rejects an unsupported provider name with the operator-facing message", () => {
    expect(() =>
      createRetrievalEmbeddingProvider({ SERAI_RETRIEVAL_EMBEDDING_PROVIDER: "openai" } as NodeJS.ProcessEnv)
    ).toThrow(/^Unsupported SERAI_RETRIEVAL_EMBEDDING_PROVIDER openai; expected gemini or deterministic\.$/);
  });

  // #511: this env read is the only one on the factory that neither trims nor treats a blank as
  // unset, so a copied value with a trailing space became the provider's defaultModel and then the
  // embedding-cache header verbatim. A header mismatch drops and re-pulls the whole cache, so the
  // padding was a permanent cache miss on an otherwise identical configuration.
  it.each([
    ["a padded canonical model", " google/gemini-embedding-2 "],
    ["an empty value", ""],
    ["a whitespace-only value", "   "]
  ])("normalizes %s to the default model", (_label, value) => {
    expect(createRetrievalEmbeddingProvider({
      GEMINI_API_KEY: FAKE_EMBEDDING_KEY,
      SERAI_QUERY_EMBED_CACHE: "0",
      SERAI_RETRIEVAL_EMBEDDING_MODEL: value
    } as NodeJS.ProcessEnv).defaultModel).toBe(DEFAULT_GEMINI_EMBEDDING_MODEL);
  });

  it("keeps a padded non-default model name in one spelling so the cache header is stable", () => {
    expect(createRetrievalEmbeddingProvider({
      GEMINI_API_KEY: FAKE_EMBEDDING_KEY,
      SERAI_QUERY_EMBED_CACHE: "0",
      SERAI_RETRIEVAL_EMBEDDING_MODEL: "  google/gemini-embedding-001  "
    } as NodeJS.ProcessEnv).defaultModel).toBe(FALLBACK_GEMINI_TEXT_EMBEDDING_MODEL);
  });

  // Trimming is the whole normalization: a value that is already clean must arrive untouched,
  // including its case and any interior characters, and an unset variable still means the default.
  it.each([
    ["the canonical default", DEFAULT_GEMINI_EMBEDDING_MODEL, DEFAULT_GEMINI_EMBEDDING_MODEL],
    ["the fallback model", FALLBACK_GEMINI_TEXT_EMBEDDING_MODEL, FALLBACK_GEMINI_TEXT_EMBEDDING_MODEL],
    ["a mixed-case custom model", "Vendor/Custom-Embedding_v3.1", "Vendor/Custom-Embedding_v3.1"],
    ["a model with an interior space", "vendor/custom embedding", "vendor/custom embedding"],
    ["a padded model with an interior space", "\tvendor/custom embedding\n", "vendor/custom embedding"],
    ["an unset variable", undefined, DEFAULT_GEMINI_EMBEDDING_MODEL]
  ])("passes %s through as the provider's model", (_label, value, expected) => {
    for (const keyed of [true, false]) {
      const provider = createRetrievalEmbeddingProvider({
        ...(keyed ? { GEMINI_API_KEY: FAKE_EMBEDDING_KEY } : {}),
        SERAI_QUERY_EMBED_CACHE: "0",
        ...(value === undefined ? {} : { SERAI_RETRIEVAL_EMBEDDING_MODEL: value })
      } as NodeJS.ProcessEnv);
      expect(provider.name).toBe("gemini");
      expect(provider.defaultModel).toBe(expected);
    }
  });

  it("constructs a keyless real provider and defers credential failure to embedding", async () => {
    const provider = createRetrievalEmbeddingProvider({ SERAI_QUERY_EMBED_CACHE: "0" });
    expect(provider.name).toBe("gemini");
    await expect(provider.embed({ text: "first run", task: "retrieval_query" })).rejects.toThrow(/GEMINI_API_KEY/);
  });
});

describe("the transient-error predicate the hydration retry now imports directly", () => {
  it.each([
    ["an AbortError", Object.assign(new Error("aborted"), { name: "AbortError" })],
    ["a TimeoutError", Object.assign(new Error("slow"), { name: "TimeoutError" })],
    ["a 503", Object.assign(new Error("upstream"), { status: 503 })],
    ["a 429", Object.assign(new Error("slow down"), { status: 429 })],
    ["a transient cause chain", Object.assign(new Error("wrapper"), {
      cause: Object.assign(new Error("inner"), { name: "TimeoutError" })
    })],
    ["a 404", Object.assign(new Error("missing"), { status: 404 })],
    ["a plain error", new Error("column does not exist")],
    ["a string", "boom"],
    ["undefined", undefined],
    ["null", null]
  ])("agrees with supabase/runtime-config's re-export for %s", (_label, error) => {
    // The hydration retry and the local vector scorer stopped importing the predicate through
    // `supabase/runtime-config` (which drags `@supabase/supabase-js` onto the hook graph) and call
    // `isTransientInfrastructureError` directly. That is only a no-op refactor while the two agree
    // on every input; this is the assertion that keeps it one.
    expect(isTransientInfrastructureError(error)).toBe(isTransientHydrationError(error));
  });

  it("still retries a transient hydration failure and then succeeds", async () => {
    let attempts = 0;
    const result = await retryTransientHydration(async () => {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error("pool blip"), { name: "TimeoutError" });
      return "hydrated";
    }, { retries: 1, baseMs: 0, jitterMs: 0 });
    expect(result).toBe("hydrated");
    expect(attempts).toBe(2);
  });

  it("does not retry a non-transient failure", async () => {
    let attempts = 0;
    await expect(
      retryTransientHydration(async () => {
        attempts += 1;
        throw Object.assign(new Error("permission denied"), { status: 403 });
      }, { retries: 3, baseMs: 0, jitterMs: 0 })
    ).rejects.toThrow(/permission denied/);
    expect(attempts).toBe(1);
  });

  it("gives up once the retry budget is spent", async () => {
    let attempts = 0;
    await expect(
      retryTransientHydration(async () => {
        attempts += 1;
        throw Object.assign(new Error("pool blip"), { name: "TimeoutError" });
      }, { retries: 2, baseMs: 0, jitterMs: 0 })
    ).rejects.toThrow(/pool blip/);
    expect(attempts).toBe(3);
  });

  it("never retries when the caller passes no retry options", async () => {
    let attempts = 0;
    await expect(
      retryTransientHydration(async () => {
        attempts += 1;
        throw Object.assign(new Error("pool blip"), { name: "TimeoutError" });
      }, undefined)
    ).rejects.toThrow(/pool blip/);
    expect(attempts).toBe(1);
  });
});
