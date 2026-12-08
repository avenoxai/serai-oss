import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { classifyHarnessPreTool, defaultHarnessEnforcementConfig, type HarnessEnforcementConfig } from "../src/harness-enforcement.js";
import { renderClaudeCodeStop } from "../src/harness-hook-output.js";
import { evaluateHookEvent } from "../src/harness.js";
import { persistHookEvaluationOnHostStore } from "../src/host-integration.js";
import {
  harnessConfigPathClass,
  matchesHarnessConfigPath,
  renderHarnessConfigWriteNotice,
  type HarnessConfigWriteNoticeEvent
} from "../src/path-guards.js";
import { InMemoryHubStore } from "../src/store.js";
import type { HookEvaluation, HookEvaluationInput } from "../src/types.js";

// HUBREV-P7 loud line (decision HUBREV-D5(b)): a session whose hook records carry
// `harnessConfigWrite` says so at its closeout, in one plain line of counts and path classes.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const SESSION = "sess-harness-config-notice";
const NOW = "2026-07-06T00:02:00.000Z";

const yoloConfig: HarnessEnforcementConfig = { ...defaultHarnessEnforcementConfig, mode: "advisory", modeName: "yolo" };
const bindingConfig: HarnessEnforcementConfig = { ...defaultHarnessEnforcementConfig, mode: "binding" };

const flaggedEvent = (overrides: Partial<HarnessConfigWriteNoticeEvent> & { path?: string } = {}): HarnessConfigWriteNoticeEvent => {
  const { path, ...rest } = overrides;
  return {
    id: "evt_1",
    workspaceId: WS,
    sessionId: SESSION,
    decision: "allow",
    metadata: { harnessConfigWrite: true, harnessConfigPath: path ?? ".claude/settings.json" },
    ...rest
  };
};
const scope = { workspaceId: WS, sessionId: SESSION };

describe("harnessConfigPathClass", () => {
  it.each([
    [".claude/settings.json", "claude-settings"],
    ["/Users/me/.claude/settings.local.json", "claude-settings"],
    ["~/.codex/config.toml", "codex-config"],
    [".serai/config.json", "serai-binding"],
    [".codex/hooks.json", "surface-hooks"],
    [".hermes/plugins/serai-hermes/hooks.json", "surface-hooks"],
    ["a/../.CLAUDE/Settings.json", "claude-settings"]
  ] as const)("%s is %s", (path, expected) => {
    expect(harnessConfigPathClass(path)).toBe(expected);
    expect(matchesHarnessConfigPath(path)).toBe(true);
  });

  it.each(["settings.json", ".claude/skills/demo/hooks.json", "apps/web/config.json", "", ".claude", ".codex/config.toml.bak"])(
    "%j has no class and is not a harness config path",
    (path) => {
      expect(harnessConfigPathClass(path)).toBeUndefined();
      expect(matchesHarnessConfigPath(path)).toBe(false);
    }
  );
});

describe("renderHarnessConfigWriteNotice", () => {
  it("is silent for a session with no flagged record", () => {
    expect(renderHarnessConfigWriteNotice([], scope)).toBeUndefined();
    expect(renderHarnessConfigWriteNotice([{ id: "a", workspaceId: WS, sessionId: SESSION, decision: "allow", metadata: {} }], scope)).toBeUndefined();
    expect(renderHarnessConfigWriteNotice([{ id: "a", workspaceId: WS, sessionId: SESSION, decision: "allow" }], scope)).toBeUndefined();
  });

  it.each([
    { label: "another session", event: flaggedEvent({ sessionId: "sess-other" }) },
    { label: "another workspace", event: flaggedEvent({ workspaceId: "ws_other" }) },
    { label: "a session-less record", event: flaggedEvent({ sessionId: undefined }) },
    { label: "a truthy but non-boolean flag", event: flaggedEvent({ metadata: { harnessConfigWrite: "true", harnessConfigPath: ".claude/settings.json" } }) }
  ])("ignores $label", ({ event }) => {
    expect(renderHarnessConfigWriteNotice([event], scope)).toBeUndefined();
  });

  it("says an allowed write was allowed and names its class", () => {
    expect(renderHarnessConfigWriteNotice([flaggedEvent()], scope)).toBe(
      "Harness config write this session: 1 allowed and recorded (Claude settings). " +
      "An agent tool call targeted hook or hub wiring config; check the wiring with `hub doctor`."
    );
  });

  it("separates allowed from stopped and lists each class once, sorted", () => {
    const line = renderHarnessConfigWriteNotice([
      flaggedEvent({ id: "a", path: ".serai/config.json" }),
      flaggedEvent({ id: "b", path: "~/.codex/config.toml", decision: "block" }),
      flaggedEvent({ id: "c", path: ".claude/settings.local.json", decision: "needs_approval" }),
      flaggedEvent({ id: "d", path: ".claude/settings.json" }),
      flaggedEvent({ id: "e", path: ".cursor/hooks.json" })
    ], scope);

    expect(line).toContain("3 allowed and recorded, 2 stopped");
    expect(line).toContain("(Claude settings, Codex config, Serai repo binding, surface hooks.json)");
  });

  it("counts one record once when two views of the session both hold it", () => {
    const line = renderHarnessConfigWriteNotice([flaggedEvent(), flaggedEvent(), flaggedEvent({ id: "evt_2" })], scope);

    expect(line).toContain("2 allowed and recorded");
  });

  it("classifies by the resolved path when the typed alias is not itself a config path", () => {
    const line = renderHarnessConfigWriteNotice([
      flaggedEvent({ metadata: { harnessConfigWrite: true, harnessConfigPath: "notes/today.md", harnessConfigResolvedPath: "/repo/.serai/config.json" } })
    ], scope);

    expect(line).toContain("(Serai repo binding)");
  });

  it("falls back to a generic class when the record carries no readable path", () => {
    const line = renderHarnessConfigWriteNotice([flaggedEvent({ metadata: { harnessConfigWrite: true, harnessConfigPath: 7 } })], scope);

    expect(line).toContain("(harness config)");
  });

  it("reads the class the record stamped when the path spelling was redacted", () => {
    // Review F6: a redacted path may no longer name a class; the stamped class still does.
    const line = renderHarnessConfigWriteNotice([
      flaggedEvent({ metadata: { harnessConfigWrite: true, harnessConfigPath: "[redacted]", harnessConfigPathClass: "codex-config" } })
    ], scope);

    expect(line).toContain("1 allowed and recorded (Codex config)");
  });

  it.each(["not-a-class", "constructor", "__proto__", 7, { toString: () => "codex-config" }])(
    "never prints a stamped class it does not know (%j): it falls back to the path, then to the generic label",
    (stamped) => {
      const fromPath = renderHarnessConfigWriteNotice([
        flaggedEvent({ metadata: { harnessConfigWrite: true, harnessConfigPath: ".serai/config.json", harnessConfigPathClass: stamped } })
      ], scope);
      const generic = renderHarnessConfigWriteNotice([
        flaggedEvent({ metadata: { harnessConfigWrite: true, harnessConfigPath: "[redacted]", harnessConfigPathClass: stamped } })
      ], scope);

      expect(fromPath).toContain("(Serai repo binding)");
      expect(generic).toContain("(harness config)");
    }
  );

  it("prints path classes only: never the path, the resolved path, or any other metadata", () => {
    const line = renderHarnessConfigWriteNotice([
      flaggedEvent({
        metadata: {
          harnessConfigWrite: true,
          harnessConfigPath: "/Users/private-person/secret-project/.claude/settings.json",
          harnessConfigResolvedPath: "/Volumes/private-disk/.claude/settings.json",
          reason: "echo PRIVATE-CONTENT > settings.json"
        }
      })
    ], scope)!;

    expect(line).not.toMatch(/private-person|secret-project|private-disk|PRIVATE-CONTENT|\.claude|settings\.json/);
    expect(line.includes("\n")).toBe(false);
  });
});

describe("the closeout spine stamps the notice on the Stop record", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const preToolInput = (toolName: string, toolInput: unknown, sessionId = SESSION): HookEvaluationInput => ({
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    surface: "claude-code",
    sessionId,
    eventName: "PreToolUse",
    cwd: "/repo",
    toolName,
    toolInput
  });

  /** The real PreToolUse classifier's own record, appended the way the hook persists it. */
  function recordPreTool(store: InMemoryHubStore, input: HookEvaluationInput, config: HarnessEnforcementConfig): void {
    const decision = classifyHarnessPreTool(store.snapshot(), input, config);
    if (!decision.event) throw new Error("expected the classifier to produce a hook record");
    store.appendHookEvent(decision.event);
  }

  function runStop(store: InMemoryHubStore, sessionId = SESSION): HookEvaluation {
    const evaluation = evaluateHookEvent(store.snapshot(), {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, sessionId, surface: "claude-code", eventName: "Stop", task: "closeout"
    });
    return persistHookEvaluationOnHostStore({
      store, evaluation, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, sessionId, surface: "claude-code", transport: "cli"
    });
  }

  it("a yolo session that wrote a config file through a native tool and through the shell says so at Stop", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    recordPreTool(store, preToolInput("Write", { file_path: ".claude/settings.json", content: "{}" }), yoloConfig);
    recordPreTool(store, preToolInput("Bash", { command: "echo '{}' > .serai/config.json" }), yoloConfig);

    const notice = runStop(store).event.metadata?.harnessConfigWriteNotice;

    expect(notice).toBe(
      "Harness config write this session: 2 allowed and recorded (Claude settings, Serai repo binding). " +
      "An agent tool call targeted hook or hub wiring config; check the wiring with `hub doctor`."
    );
    const persisted = store.snapshot().hookEvents.filter((event) => event.eventName === "Stop" && event.sessionId === SESSION);
    expect(persisted.at(-1)?.metadata?.harnessConfigWriteNotice).toBe(notice);
  });

  it("a binding session whose write was blocked reports it as stopped", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    recordPreTool(store, preToolInput("Bash", { command: "sed -i 's/a/b/' ~/.codex/config.toml" }), bindingConfig);

    expect(runStop(store).event.metadata?.harnessConfigWriteNotice).toContain("1 stopped (Codex config)");
  });

  it("a session with only ordinary tool calls carries no notice", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    recordPreTool(store, preToolInput("Write", { file_path: ".claude/settings.json", content: "{}" }, "sess-someone-else"), yoloConfig);

    const evaluation = runStop(store);

    expect(evaluation.event.metadata?.harnessConfigWriteNotice).toBeUndefined();
    expect(Object.keys(evaluation.event.metadata ?? {})).not.toContain("harnessConfigWriteNotice");
  });

  it("the Claude Code Stop host output is byte-identical with and without the notice", () => {
    // Review F7 / STOP-REM-1: anything the Stop host hook prints buys a model turn. The notice
    // lives on the Stop RECORD; the renderer must not read it.
    const flaggedStore = new InMemoryHubStore(createDemoDataset());
    recordPreTool(flaggedStore, preToolInput("Write", { file_path: ".claude/settings.json", content: "{}" }), yoloConfig);
    recordPreTool(flaggedStore, preToolInput("Bash", { command: "echo '{}' > .serai/config.json" }), yoloConfig);
    const cleanStore = new InMemoryHubStore(createDemoDataset());
    recordPreTool(cleanStore, preToolInput("Bash", { command: "echo x > notes.md; rm -rf ~/" }), yoloConfig);

    const flagged = runStop(flaggedStore);
    const clean = runStop(cleanStore);
    const { harnessConfigWriteNotice: notice, ...metadataWithoutNotice } = flagged.event.metadata ?? {};
    const stripped: HookEvaluation = { ...flagged, event: { ...flagged.event, metadata: metadataWithoutNotice } };

    expect(typeof notice).toBe("string");
    expect(clean.event.metadata?.harnessConfigWriteNotice).toBeUndefined();
    for (const stopHookActive of [false, true]) {
      for (const block of [false, true]) {
        const render = (evaluation: HookEvaluation) =>
          renderClaudeCodeStop(block, block ? "closeout owed" : evaluation.reason, evaluation, { stopHookActive });
        const withNotice = render(flagged);

        // Same evaluation, notice removed: the bytes do not move.
        expect(withNotice).toEqual(render(stripped));
        expect(Buffer.from(withNotice.stdout).equals(Buffer.from(render(stripped).stdout))).toBe(true);
        expect(withNotice.stdout).not.toContain("Harness config write");
        // A session that never wrote harness config renders the same bytes for the same closeout state.
        if (flagged.reason === clean.reason &&
            JSON.stringify(flagged.skillOutcomesReminder) === JSON.stringify(clean.skillOutcomesReminder) &&
            JSON.stringify(flagged.opportunisticSkillForgeAggregation) === JSON.stringify(clean.opportunisticSkillForgeAggregation)) {
          expect(withNotice).toEqual(render(clean));
        }
      }
    }
  });

  it("a rendered reminder is the same with and without the notice on the record", () => {
    // The non-empty branch of the renderer: a closeout reminder is owed. The notice must not ride on it.
    const store = new InMemoryHubStore(createDemoDataset());
    recordPreTool(store, preToolInput("Write", { file_path: ".claude/settings.json", content: "{}" }), yoloConfig);
    const flagged = runStop(store);
    const withReminder: HookEvaluation = {
      ...flagged,
      skillOutcomesReminder: {
        loadedSkills: ["demo"],
        howTo: "hub skill rate demo misled",
        lines: ["Skill closeout: demo loaded.", "Correct with: hub skill rate demo misled"]
      }
    };
    const { harnessConfigWriteNotice: _notice, ...metadataWithoutNotice } = withReminder.event.metadata ?? {};
    const stripped: HookEvaluation = { ...withReminder, event: { ...withReminder.event, metadata: metadataWithoutNotice } };

    const rendered = renderClaudeCodeStop(false, withReminder.reason, withReminder);

    expect(rendered.stdout.length).toBeGreaterThan(0);
    expect(rendered).toEqual(renderClaudeCodeStop(false, stripped.reason, stripped));
    expect(rendered.stdout).not.toContain("Harness config write");
  });

  it("only a Stop carries it", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    recordPreTool(store, preToolInput("Write", { file_path: ".claude/settings.json", content: "{}" }), yoloConfig);
    const evaluation = evaluateHookEvent(store.snapshot(), {
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, sessionId: SESSION, surface: "claude-code", eventName: "UserPromptSubmit", task: "next prompt"
    });
    const persisted = persistHookEvaluationOnHostStore({
      store, evaluation, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, sessionId: SESSION, surface: "claude-code", transport: "cli"
    });

    expect(persisted.event.metadata?.harnessConfigWriteNotice).toBeUndefined();
  });
});
