import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { collectLocalIoMetrics } from "../../src/system-eval/perf/collectors/local-io.js";

describe("real web artifact evidence", () => {
  it.each([
    ["legacy 841 branch", "Fraunces ThemeProvider Toaster", false],
    ["legacy 520 branch", "plain root layout", true],
    ["legacy 540 branch", "plain root layout", false]
  ])("does not turn the %s source-layout heuristic into a measured metric", (_label, rootLayout, splitLayouts) => {
    const root = mkdtempSync(join(tmpdir(), "serai-real-web-evidence-"));
    try {
      mkdirSync(join(root, "apps/web/app"), { recursive: true });
      writeFileSync(join(root, "apps/web/app/layout.tsx"), rootLayout);
      if (splitLayouts) {
        mkdirSync(join(root, "apps/web/app/app"), { recursive: true });
        mkdirSync(join(root, "apps/web/app/(marketing)"), { recursive: true });
        writeFileSync(join(root, "apps/web/app/app/layout.tsx"), "hub layout");
        writeFileSync(join(root, "apps/web/app/(marketing)/layout.tsx"), "marketing layout");
      }

      const result = collectLocalIoMetrics(root);
      expect(result.metrics).not.toHaveProperty("web.first_load_js_kb");
      expect(result.evidence).toMatchObject({
        enabled: true,
        status: "ok",
        reason: expect.stringContaining("supply measured Next.js build-budget artifact evidence")
      });
      expect(result.metrics["web.root_layout.raw_bytes"]).toBeGreaterThan(0);
      expect(result.artifactPaths).toEqual(["apps/web/app/layout.tsx"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
