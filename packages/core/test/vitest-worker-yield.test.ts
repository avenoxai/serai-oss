import { setImmediate as scheduleImmediate } from "node:timers";
import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";

// A chain of synchronous tests only awaits resolved promises in Vitest 3.2.7. That never
// reads worker IPC replies: the progress RPC can time out even though every case passes.
// The shared setup must advance the real event loop between cases, including fake-time suites.
let advanced = false;
afterAll(() => { vi.useRealTimers(); });
describe("worker IPC gets an event-loop turn between synchronous cases", () => {
  it("queues real I/O while test timers are fake", () => {
    vi.useFakeTimers();
    scheduleImmediate(() => { advanced = true; });
    expect(advanced).toBe(false);
  });

  it("observes that I/O before starting the next synchronous case", () => {
    try {
      expect(vi.isFakeTimers()).toBe(true);
      expect(advanced).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("wires every package without relaxing unhandled errors, isolation or timeouts", () => {
    for (const pkg of ["packages/core", "packages/bench", "apps/cli", "apps/mcp-server", "apps/web"]) {
      const source = readFileSync(new URL(`../../../${pkg}/vitest.config.ts`, import.meta.url), "utf8");
      expect(source, pkg).toMatch(/setupFiles:\s*\[[^\]]*"\.\.\/\.\.\/scripts\/vitest-worker-yield\.mjs"/u);
      expect(source, pkg).not.toMatch(/dangerouslyIgnoreUnhandledErrors|onUnhandledError|retry\s*:/u);
    }
  });
});
