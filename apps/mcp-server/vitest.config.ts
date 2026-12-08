import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: {
    alias: {
      "@serai/core/verification": fileURLToPath(new URL("../../packages/core/src/verification/index.ts", import.meta.url)),
      "@serai/core/runtime": fileURLToPath(new URL("../../packages/core/src/store/runtime-async.ts", import.meta.url)),
      "@serai/core/runs": fileURLToPath(new URL("../../packages/core/src/run-events.ts", import.meta.url)),
      "@serai/core/decisions": fileURLToPath(new URL("../../packages/core/src/decisions/index.ts", import.meta.url)),
      "@serai/core/store/sqlite": fileURLToPath(new URL("../../packages/core/src/store/sqlite.ts", import.meta.url)),
      "@serai/core/store/jsonl": fileURLToPath(new URL("../../packages/core/src/store/jsonl.ts", import.meta.url)),
      "@serai/core/hook": fileURLToPath(new URL("../../packages/core/src/hook.ts", import.meta.url)),
      "@serai/core/jev": fileURLToPath(new URL("../../packages/core/src/jev/host.ts", import.meta.url)),
      "@serai/core": fileURLToPath(new URL("../../packages/core/src/index.ts", import.meta.url))
    }
  },
  test: {
    name: "mcp-server",
    environment: "node",
    include: ["test/**/*.test.ts"],
    // G023: scrub ambient hub/Supabase credentials and fleet-lane attribution before any suite
    // module initializes, so no test depends on the invoking shell being clean.
    setupFiles: ["./test/setup-env.ts", "../../scripts/vitest-worker-yield.mjs"],
    globals: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    passWithNoTests: false,
    reporters: ["default"]
  }
});
