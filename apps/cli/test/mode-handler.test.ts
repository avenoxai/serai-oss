import { realpathSync } from "node:fs";
import { grantCodebaseBypass } from "../src/bypass-marker.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { InMemoryHubStore, createDemoDataset, type ActiveModeView } from "@serai/core";
import { handleModeCommand } from "../src/handlers/mode.js";
import { parseHarnessHookPayload } from "../src/harness-hook.js";
import { resolveHarnessHookOutput } from "../src/harness-hook-core.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const SEAT = "agent_claude_code";

function freshStore(): InMemoryHubStore {
  return new InMemoryHubStore(createDemoDataset());
}

async function run(store: InMemoryHubStore, command: string, flags: Record<string, unknown>): Promise<unknown> {
  return handleModeCommand({
    command,
    flags: { surface: "codex", ...flags },
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    invokeGovernedCliTool: async (toolName, toolInput) => {
      if (toolName === "hub.set_mode") {
        return store.applyMode({
          workspaceId: WS,
          projectId: PROJECT,
          actorId: ACTOR,
          surface: String(toolInput.surface) as "codex",
          mode: String(toolInput.mode),
          scope: toolInput.scope as Parameters<InMemoryHubStore["applyMode"]>[0]["scope"],
          sessionId: typeof toolInput.sessionId === "string" ? toolInput.sessionId : undefined,
          ttlMs: typeof toolInput.ttlMs === "number" ? toolInput.ttlMs : undefined,
          targetActorId: typeof toolInput.targetActorId === "string" ? toolInput.targetActorId : undefined,
          surfaceOverride: typeof toolInput.surfaceOverride === "string"
            ? toolInput.surfaceOverride as Parameters<InMemoryHubStore["applyMode"]>[0]["surfaceOverride"]
            : undefined
        });
      }
      if (toolName === "hub.clear_mode") {
        return store.clearMode({
          workspaceId: WS,
          projectId: PROJECT,
          actorId: ACTOR,
          surface: String(toolInput.surface) as "codex",
          scope: toolInput.scope as Parameters<InMemoryHubStore["clearMode"]>[0]["scope"],
          sessionId: typeof toolInput.sessionId === "string" ? toolInput.sessionId : undefined,
          targetActorId: typeof toolInput.targetActorId === "string" ? toolInput.targetActorId : undefined,
          surfaceOverride: typeof toolInput.surfaceOverride === "string"
            ? toolInput.surfaceOverride as Parameters<InMemoryHubStore["clearMode"]>[0]["surfaceOverride"]
            : undefined
        });
      }
      throw new Error(`Unexpected governed tool ${toolName}`);
    }
  });
}

function activeOf(result: unknown): ActiveModeView {
  return (result as { active: ActiveModeView }).active;
}

describe("handleModeCommand — all-surface default, seat targeting, bypass visibility", () => {
  it("a default mode:set is visible from a surface that did NOT run the activation", () => {
    const store = freshStore();
    return (async () => {
    await run(store, "mode:set", { name: "safe" });
    // The activation ran with --surface codex; claude-code must see it too (B3 fix:
    // all-surface default — presets are written surface-wildcard, profiles fanned out).
    const fromOtherSurface = await run(store, "mode:show", { surface: "claude-code" });
    expect(activeOf(fromOtherSurface).mode).toBe("safe");
    })();
  });

  it("--onlySurface restricts the activation to that single surface", () => {
    const store = freshStore();
    return (async () => {
    await run(store, "mode:set", { name: "safe", onlySurface: "codex" });
    expect(activeOf(await run(store, "mode:show", { surface: "codex" })).mode).toBe("safe");
    expect(activeOf(await run(store, "mode:show", { surface: "claude-code" })).mode ?? null).toBeNull();
    })();
  });

  it("--targetActor scopes the mode to one seat and mode:show addresses it explicitly", () => {
    const store = freshStore();
    return (async () => {
    await run(store, "mode:set", { name: "read-only", targetActor: SEAT });
    // Seat slot is distinct from the scope-wide slot: without --targetActor there is no mode.
    expect(activeOf(await run(store, "mode:show", {})).mode ?? null).toBeNull();
    const seatView = activeOf(await run(store, "mode:show", { targetActor: SEAT }));
    expect(seatView.mode).toBe("read-only");
    expect(seatView.targetActorId).toBe(SEAT);
    })();
  });

  it("--targetActor on mode:clear expires only that seat's rows", () => {
    const store = freshStore();
    return (async () => {
    await run(store, "mode:set", { name: "read-only", targetActor: SEAT });
    await run(store, "mode:set", { name: "safe" });
    await run(store, "mode:clear", { targetActor: SEAT });
    // Seat modes are derived from their preset rows (no profile marker), so a cleared seat
    // reports the name with expiredOut and zero live presets — same contract as a TTL lapse.
    const seatAfter = activeOf(await run(store, "mode:show", { targetActor: SEAT }));
    expect(seatAfter.expiredOut).toBe(true);
    expect(seatAfter.presets.every((preset) => preset.expired)).toBe(true);
    // The scope-wide mode survives a seat-scoped clear, live.
    const scopeAfter = activeOf(await run(store, "mode:show", {}));
    expect(scopeAfter.mode).toBe("safe");
    expect(scopeAfter.expiredOut).toBe(false);
    })();
  });

  it("routes mode:set and mode:clear through governed native tool calls", async () => {
    const calls: Array<{ toolName: string; toolInput: Record<string, unknown> }> = [];
    const store = freshStore();
    await handleModeCommand({
      command: "mode:set",
      flags: { surface: "codex", name: "yolo", ttlHours: "2", targetActor: SEAT, onlySurface: "codex" },
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      invokeGovernedCliTool: async (toolName, toolInput) => {
        calls.push({ toolName, toolInput });
        return { decision: "executed" };
      }
    });
    await handleModeCommand({
      command: "mode:clear",
      flags: { surface: "codex", targetActor: SEAT, onlySurface: "codex" },
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      invokeGovernedCliTool: async (toolName, toolInput) => {
        calls.push({ toolName, toolInput });
        return { decision: "executed" };
      }
    });
    expect(calls).toEqual([
      {
        toolName: "hub.set_mode",
        toolInput: {
          surface: "codex",
          mode: "yolo",
          scope: "project",
          sessionId: undefined,
          ttlMs: 7_200_000,
          targetActorId: SEAT,
          surfaceOverride: "codex"
        }
      },
      {
        toolName: "hub.clear_mode",
        toolInput: {
          surface: "codex",
          scope: "project",
          sessionId: undefined,
          targetActorId: SEAT,
          surfaceOverride: "codex"
        }
      }
    ]);
  });

  describe("mode:show codebase-bypass visibility", () => {
    it("does NOT report an ungranted .serai-bypass marker", async () => {
      const root = mkdtempSync(join(tmpdir(), "serai-mode-ungranted-"));
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
      try {
        writeFileSync(join(root, ".serai-bypass"), "");
        vi.stubEnv("HOME", root);
        vi.stubEnv("SERAI_BYPASS", "");
        vi.stubEnv("SERAI_OWNER_BYPASS_REJECTION_REPORTED", "");
        vi.stubEnv("SERAI_BYPASS_REJECTION_REPORTED", "");
        const result = await run(freshStore(), "mode:show", { projectRoot: root }) as Record<string, unknown>;
        expect("codebaseBypass" in result).toBe(false);
      } finally {
        vi.unstubAllEnvs();
        vi.useRealTimers();
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("reports the .serai-bypass marker for a bypassed tree", async () => {
      const root = mkdtempSync(join(tmpdir(), "serai-mode-bypass-"));
      const prevHome = process.env.HOME;
      try {
        writeFileSync(join(root, ".serai-bypass"), "");
      grantCodebaseBypass(root, root);
        // The tmp fixture is outside the real home, where markers are no longer honored
        // (F-CLI-BYPASS-MARKER-TRUST-BOUNDARY-001). POSIX os.homedir() reads $HOME per call,
        // so pinning HOME=root makes the fixture the boundary for the in-process handler call.
        process.env.HOME = root;
        const result = await run(freshStore(), "mode:show", { projectRoot: root }) as {
          codebaseBypass?: { active: boolean; source: string };
        };
        expect(result.codebaseBypass?.active).toBe(true);
        expect(result.codebaseBypass?.source).toBe(join(realpathSync(root), ".serai-bypass"));
      } finally {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("does NOT report a marker outside the home boundary (mode:show mirrors the hook contract)", async () => {
      // Marker at the tmp root, fake home in a child dir, projectRoot inside the fake home:
      // the marker sits ABOVE the boundary, so hooks ignore it — mode:show must agree and stay
      // silent rather than claim a bypass that is not actually in force.
      const outer = mkdtempSync(join(tmpdir(), "serai-mode-boundary-"));
      const prevHome = process.env.HOME;
      try {
        writeFileSync(join(outer, ".serai-bypass"), "");
        const home = join(outer, "home");
        const repo = join(home, "repo");
        mkdirSync(repo, { recursive: true });
        process.env.HOME = home;
        const result = await run(freshStore(), "mode:show", { projectRoot: repo }) as Record<string, unknown>;
        expect("codebaseBypass" in result).toBe(false);
      } finally {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
        rmSync(outer, { recursive: true, force: true });
      }
    });

    it("omits the field entirely when no marker governs the tree", async () => {
      const root = mkdtempSync(join(tmpdir(), "serai-mode-nobypass-"));
      try {
        const result = await run(freshStore(), "mode:show", { projectRoot: root }) as Record<string, unknown>;
        expect("codebaseBypass" in result).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
});

describe("hook-core expired-mode rebind wiring (behavior contract)", () => {
  it("classifyHarnessPreToolDecision applies effectiveModeEnforcement's expiredOut rebind", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-12T12:00:00.000Z"));
    try {
      const store = freshStore();
      await store.applyMode({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: "codex",
        mode: "yolo",
        scope: "project",
        ttlMs: 1_000
      });
      const payload = parseHarnessHookPayload(JSON.stringify({ tool_name: "github.push_branch" }));
      const dispatch = (flags: Record<string, unknown> = {}) => resolveHarnessHookOutput(store, {
        command: "hook-pretool",
        surface: "codex",
        scope: { workspaceId: WS, projectId: PROJECT, actorId: ACTOR, hydrated: true },
        payload,
        flags: { surface: "codex", ...flags }
      });

      // Live yolo carries the profile's advisory posture, so the governed denial is a recommendation.
      expect((await dispatch()).exitCode).toBe(0);

      // Once the time-box lapses, the same hydrated profile must rebind to the binding floor.
      vi.setSystemTime(new Date("2026-09-12T12:00:02.000Z"));
      const expired = await dispatch();
      expect(expired.exitCode).toBe(2);
      expect(JSON.parse(expired.stdout)).toMatchObject({ decision: "block" });

      // The explicit per-invocation override is deliberately highest precedence.
      expect((await dispatch({ enforcement: "advisory" })).exitCode).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
