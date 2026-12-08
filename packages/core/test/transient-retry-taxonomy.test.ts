import { describe, expect, it } from "vitest";

import { isTransientRemoteError } from "../src/skill-forge/embeddings.js";
import { isTransientStoreError } from "../src/store/transient-retry.js";
import { isTransientReceiptInsertError } from "../src/supabase/repositories/receipts.js";
import { isTransientRunEventAppendError } from "../src/supabase/run-event-retries.js";
import { isTransientHydrationError } from "../src/supabase/runtime-config.js";

const predicates = {
  store: isTransientStoreError,
  hydration: isTransientHydrationError,
  runEventAppend: isTransientRunEventAppendError,
  receiptInsert: isTransientReceiptInsertError,
  remote: isTransientRemoteError
};

const representativeErrors: Array<[name: string, error: unknown, retryable: boolean]> = [
  ["timeout", new Error("TimeoutError: The operation was aborted due to timeout"), true],
  ["connection reset", { code: "ECONNRESET", message: "PostgREST request failed" }, true],
  ["PostgREST 503", { status: 503, message: "PostgREST request failed" }, true],
  ["genuine not-found", { status: 404, message: "Workflow task was not found in scope." }, false],
  ["genuine auth failure", { status: 401, message: "Invalid JWT: authentication failed" }, false]
];

describe("authoritative transient retry taxonomy", () => {
  it.each(representativeErrors)("%s has one verdict through every domain predicate", (_name, error, retryable) => {
    for (const [predicateName, predicate] of Object.entries(predicates)) {
      expect(predicate(error), predicateName).toBe(retryable);
    }
  });

  it("keeps the same verdict when an infrastructure failure is caught from a throw path", () => {
    let caught: unknown;
    try {
      throw Object.assign(new Error("request failed"), { code: "ETIMEDOUT" });
    } catch (error) {
      caught = error;
    }

    for (const [predicateName, predicate] of Object.entries(predicates)) {
      expect(predicate(caught), predicateName).toBe(true);
    }
  });
});
