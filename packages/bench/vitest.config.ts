import { defineConfig } from "vitest/config";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: {
    alias: {
      "@serai/core/verification": fileURLToPath(new URL("../core/src/verification/index.ts", import.meta.url)),
      "@serai/core/runtime": fileURLToPath(new URL("../core/src/store/runtime-async.ts", import.meta.url)),
      "@serai/core/runs": fileURLToPath(new URL("../core/src/run-events.ts", import.meta.url)),
      "@serai/core/decisions": fileURLToPath(new URL("../core/src/decisions/index.ts", import.meta.url)),
      "@serai/core/store/sqlite": fileURLToPath(new URL("../core/src/store/sqlite.ts", import.meta.url)),
      "@serai/core/store/jsonl": fileURLToPath(new URL("../core/src/store/jsonl.ts", import.meta.url)),
      "@serai/core": fileURLToPath(new URL("../core/src/index.ts", import.meta.url))
    }
  },
  // L2 battery tests materialize checker/setup modules beneath the OS temp
  // directory. Vite 6 denies filesystem imports outside the workspace unless
  // the test-only dev server explicitly allows that fixture root.
  server: {
    fs: {
      allow: [fileURLToPath(new URL("../..", import.meta.url)), realpathSync(tmpdir())]
    }
  },
  test: {
    name: "bench",
    environment: "node",
    include: ["test/**/*.test.ts"],
    globals: false,
    setupFiles: ["../../scripts/vitest-worker-yield.mjs"],
    reporters: ["default"],
    // The system-eval perf collectors do real structural work (bundle scans,
    // fixture hashing) — slowest case measures ~4.1s on an M-series laptop, so
    // the vitest 5s default deterministically times out on slower CI runners.
    testTimeout: 30_000
  }
});
