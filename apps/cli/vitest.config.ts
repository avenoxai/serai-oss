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
      "@serai/bench": fileURLToPath(new URL("../../packages/bench/src/index.ts", import.meta.url)),
      "@serai/core/hook": fileURLToPath(new URL("../../packages/core/src/hook.ts", import.meta.url)),
      "@serai/core/jev": fileURLToPath(new URL("../../packages/core/src/jev/host.ts", import.meta.url)),
      "@serai/core": fileURLToPath(new URL("../../packages/core/src/index.ts", import.meta.url)),
      "@serai/mcp-server": fileURLToPath(new URL("../mcp-server/src/index.ts", import.meta.url))
    }
  },
  test: {
    name: "cli",
    environment: "node",
    include: ["test/**/*.test.ts"],
    globals: false,
    // Package default, shared with apps/web, apps/mcp-server and packages/bench. Deliberately
    // NOT raised: for an in-process unit suite 30s is a hang, and moving this number would hide
    // it everywhere. The suites that spawn a real CLI child opt into a higher per-file ceiling
    // themselves via `test/spawn-suite-timeouts.ts` (CLI-TIMEOUT, backlog line 198); that file
    // carries the reasoning, and `test/spawn-suite-timeouts.test.ts` pins this default in place.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    passWithNoTests: false,
    // Each file owns HOME and tmp; build/tamper cases copy their workspace. Keep process and
    // module isolation: several suites change cwd, environment and native SQLite state.
    pool: "forks",
    isolate: true,
    fileParallelism: true,
    minWorkers: 1,
    // Four serai-ci runners share twelve cores. Two workers leave room in each slot for the
    // real CLI children; the local shard runner can still explicitly request one worker.
    maxWorkers: 2,
    setupFiles: ["test/setup-env.ts", "../../scripts/vitest-worker-yield.mjs"],
    reporters: ["default"]
  }
});
