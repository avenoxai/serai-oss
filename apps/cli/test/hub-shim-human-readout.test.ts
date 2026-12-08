import { describe, expect, it } from "vitest";

import { printHuman } from "../src/dispatch/print-human.js";

/**
 * The CLI-command block of `hub doctor`'s human readout. Reachability alone is not health:
 * a shim that resolves fine can still exec a transient or torn-down checkout, and the
 * readout is where an operator actually reads that. Driven through the public printHuman
 * seam rather than the unexported formatter, so the assertions pin what is printed.
 */
function renderDoctor(cliCommand: unknown): string {
  const lines: string[] = [];
  printHuman("doctor", { cliCommand }, (line) => lines.push(line));
  return lines.join("\n");
}

const MANAGED_PATH = "/home/tester/.local/bin/hub";
const HOOK_PATH = "/home/tester/.local/bin/hub-hook";

function entry(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    path: MANAGED_PATH,
    installed: true,
    resolvable: true,
    resolvedPath: MANAGED_PATH,
    shim: { managed: true, repoRootClass: "persistent", drifted: false },
    ...overrides
  };
}

const HEALTHY_HOOK = {
  path: HOOK_PATH,
  installed: true,
  resolvable: true,
  resolvedPath: HOOK_PATH,
  shim: { managed: true, repoRootClass: "persistent", drifted: false }
};

describe("doctor CLI-command readout", () => {
  it("makes drift the verdict rather than a suffix on ok", () => {
    const output = renderDoctor({
      hub: entry({ shim: { managed: true, repoRootClass: "fleet-cache", drifted: true } }),
      hubHook: HEALTHY_HOOK
    });

    expect(output).toContain(`hub: drifted (${MANAGED_PATH}) — points at fleet-cache`);
    // The healthy sibling still reads ok, so the verdict word is per command, not per report.
    expect(output).toContain(`hub-hook: ok (${HOOK_PATH})`);
    expect(output).not.toContain(`hub: ok (`);
  });

  it("keeps the not-on-PATH verdict while naming the drift", () => {
    const output = renderDoctor({
      hub: entry({
        resolvable: false,
        resolvedPath: undefined,
        shim: { managed: true, repoRootClass: "missing", drifted: true }
      }),
      hubHook: HEALTHY_HOOK
    });

    expect(output).toContain(`hub: installed but not on PATH (${MANAGED_PATH}) — points at missing`);
  });

  it("names a drifted managed shim that a healthy binary shadows", () => {
    // What runs is fine, so the verdict stays ok — but the managed file is still wrong, and
    // reporting only the binary that runs is how this state stayed invisible.
    const foreign = "/opt/homebrew/bin/hub";
    const output = renderDoctor({
      hub: entry({
        resolvedPath: foreign,
        shim: { managed: true, repoRootClass: "fleet-cache", drifted: true },
        resolvedShim: { managed: false, drifted: false }
      }),
      hubHook: HEALTHY_HOOK
    });

    expect(output).toContain(
      `hub: ok (${foreign}) — shadowed managed shim at ${MANAGED_PATH} points at fleet-cache`
    );
  });

  it("reports the drift of the binary PATH actually runs", () => {
    const stale = "/home/tester/legacy/bin/hub";
    const output = renderDoctor({
      hub: entry({
        resolvedPath: stale,
        resolvedShim: { managed: true, repoRootClass: "agent-worktree", drifted: true }
      }),
      hubHook: HEALTHY_HOOK
    });

    expect(output).toContain(`hub: drifted (${stale}) — points at agent-worktree`);
  });

  it("says nothing about drift for a healthy install", () => {
    const output = renderDoctor({
      hub: entry({}),
      hubHook: HEALTHY_HOOK,
      remediation: []
    });

    expect(output).toContain(`hub: ok (${MANAGED_PATH})`);
    expect(output).not.toContain("drifted");
    expect(output).not.toContain("points at");
  });

  it("prints every remediation line under the CLI command block", () => {
    const output = renderDoctor({
      hub: entry({ shim: { managed: true, repoRootClass: "fleet-cache", drifted: true } }),
      hubHook: HEALTHY_HOOK,
      remediation: ["Managed hub shim points at a fleet lane worktree under .serai/cache/fleets; repair it."]
    });

    expect(output).toContain("fix: Managed hub shim points at a fleet lane worktree");
  });
});
