import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: {
    alias: {
      "@serai/core/verification": fileURLToPath(new URL("../../packages/core/src/verification/index.ts", import.meta.url)),
      "@serai/core/runtime": fileURLToPath(new URL("../../packages/core/src/store/runtime-async.ts", import.meta.url)),
      "@serai/core/decisions": fileURLToPath(new URL("../../packages/core/src/decisions/index.ts", import.meta.url)),
      "@serai/core/runs": fileURLToPath(new URL("../../packages/core/src/run-events.ts", import.meta.url)),
      "@serai/core/store/sqlite": fileURLToPath(new URL("../../packages/core/src/store/sqlite.ts", import.meta.url)),
      "@serai/core/store/jsonl": fileURLToPath(new URL("../../packages/core/src/store/jsonl.ts", import.meta.url)),
      "@": fileURLToPath(new URL(".", import.meta.url)),
      // Subpath exports first: the bare "@serai/core" alias would otherwise prefix-match them.
      "@serai/core/approval-display": fileURLToPath(new URL("../../packages/core/src/approval-display.ts", import.meta.url)),
      "@serai/core": fileURLToPath(new URL("../../packages/core/src/index.ts", import.meta.url))
    }
  },
  // Match Next's JSX handling (automatic runtime) so test files can render server
  // components without importing React. esbuild defaults to the classic runtime otherwise.
  esbuild: {
    jsx: "automatic",
    jsxImportSource: "react"
  },
  test: {
    name: "web",
    environment: "node",
    include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
    globals: false,
    setupFiles: ["test/setup-env.ts", "../../scripts/vitest-worker-yield.mjs"],
    passWithNoTests: false,
    // Same ceiling as cli / mcp-server / bench. Several suites spawn real `node` subprocesses
    // (`build-budgets`, `deploy-script`): ~1–4 s each alone, and past vitest's 5 s default whenever
    // the full gate saturates the machine — a false red that blocked three pushes on 2026-09-18.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    reporters: ["default"]
  }
});
