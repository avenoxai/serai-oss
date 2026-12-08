import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseHarnessHookPayload } from "../src/harness-hook.js";
import {
  resolveAuthenticatedScope,
  resolveHarnessHookOutput,
  type HookStore
} from "../src/harness-hook-core.js";
import { harnessRefreshSections } from "../src/harness-sections.js";

const FLAGS = {
  surface: "codex",
  workspace: "ws_demo",
  project: "proj_serai",
  actor: "agent_codex"
} as const;

const CASES = [
  {
    command: "hook-stop",
    eventName: "Stop",
    payload: { session_id: "sess_hydrate_skip" }
  },
  {
    command: "hook-pretool",
    eventName: "PreToolUse",
    payload: { tool_name: "Read", tool_input: {} }
  }
] as const;

describe("harness hook hydrate retry skip", () => {
  let homeDir: string;
  let previousRuntimeMode: string | undefined;

  beforeAll(() => {
    homeDir = mkdtempSync(join(tmpdir(), "serai-hydrate-skip-"));
    previousRuntimeMode = process.env.SERAI_RUNTIME_MODE;
    process.env.SERAI_RUNTIME_MODE = "demo";
  });

  afterAll(() => {
    if (previousRuntimeMode === undefined) delete process.env.SERAI_RUNTIME_MODE;
    else process.env.SERAI_RUNTIME_MODE = previousRuntimeMode;
    rmSync(homeDir, { recursive: true, force: true });
  });

  async function dispatch(
    store: HookStore,
    testCase: (typeof CASES)[number]
  ) {
    const flags = { ...FLAGS, homeDir };
    const scope = await resolveAuthenticatedScope(store, testCase.command, flags, {
      sections: harnessRefreshSections(testCase.eventName),
      bestEffort: true
    });
    const out = await resolveHarnessHookOutput(store, {
      command: testCase.command,
      surface: "codex",
      scope,
      payload: parseHarnessHookPayload(JSON.stringify(testCase.payload)),
      flags
    });
    return { out, scope };
  }

  it.each(CASES)(
    "does not issue a third hydrate after backend failure for $eventName",
    async (testCase) => {
      const store = new InMemoryHubStore(createDemoDataset()) as HookStore;
      let hydrateCalls = 0;
      store.refresh = async () => {
        hydrateCalls += 1;
        throw Object.assign(
          new Error("store_hydration_failed: synthetic timeout"),
          { code: "store_hydration_failed" }
        );
      };

      const { scope } = await dispatch(store, testCase);

      expect(scope.hydrated).toBe(false);
      expect(scope.hydrateFailedHard).toBe(true);
      expect(hydrateCalls).toBe(2);
    }
  );

  it.each(CASES)(
    "preserves the retry hydrate after a non-availability miss for $eventName",
    async (testCase) => {
      const store = new InMemoryHubStore(createDemoDataset()) as HookStore;
      let hydrateCalls = 0;
      store.refresh = async () => {
        hydrateCalls += 1;
        if (hydrateCalls === 2) {
          throw new Error("synthetic non-transient section miss");
        }
      };

      const { scope } = await dispatch(store, testCase);

      expect(scope.hydrated).toBe(false);
      expect(scope.hydrateFailedHard).toBe(false);
      expect(hydrateCalls).toBe(3);
    }
  );
});
