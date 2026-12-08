import { describe, expect, it } from "vitest";
import { L2_CONTRAST_HONESTY_SDK_IMPACT } from "../src/sdk-evolution.js";

describe("L2 contrast honesty SDK impact", () => {
  it.each(["absoluteReferenceContrast", "cacheAttributionMetadata"] as const)(
    "keeps %s evaluation telemetry runtime-only", (field) => {
      expect(L2_CONTRAST_HONESTY_SDK_IMPACT[field].disposition).toBe("runtime-only");
    }
  );
});
