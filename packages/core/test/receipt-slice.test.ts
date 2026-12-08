import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { retainedReceiptSlice } from "../src/receipt-slice.js";
import { setDatasetHydrationDiagnostics } from "../src/store.js";

describe("retained receipt coverage", () => {
  it("fails closed when Supabase diagnostics omit the receipt table entirely", () => {
    const dataset = createDemoDataset();
    setDatasetHydrationDiagnostics(dataset, {
      source: "supabase",
      generatedAt: "2026-08-23T22:00:00.000Z",
      degraded: false,
      tables: [{
        table: "hook_events",
        status: "complete",
        returned: dataset.hookEvents.length
      }]
    });

    expect(retainedReceiptSlice(dataset).coverage).toMatchObject({
      basis: "retained-records",
      complete: false
    });
  });
});
