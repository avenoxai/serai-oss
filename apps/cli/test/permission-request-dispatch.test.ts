import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createDemoDataset, JsonlHubStore } from "@serai/core";
import { cliNodeArgs } from "./cli-launch.js";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxLoader = pathToFileURL(resolve(cliRoot, "node_modules/tsx/dist/loader.mjs")).href;

function runHub(args: string[], env: Record<string, string> = {}) {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return spawnSync(process.execPath, cliNodeArgs(args, ["--import", tsxLoader, cliEntry]), {
    cwd: workspaceRoot,
    encoding: "utf8",
    env: {
      ...parentEnv,
      NO_COLOR: "1",
      SERAI_RUNTIME_MODE: "demo",
      SUPABASE_URL: "",
      NEXT_PUBLIC_SUPABASE_URL: "",
      SUPABASE_SERVICE_ROLE_KEY: "",
      SERAI_CONTEXT_CACHE_PATH: "off",
      SERAI_ENFORCEMENT: "",
      ...env
    }
  });
}

function parseJson(stdout: string) {
  return JSON.parse(stdout) as Record<string, unknown>;
}

describe("hook permission request dispatch", () => {
  it.each([
    {
      label: "governed allow",
      trustDecision: "always_allow" as const,
      expectedPreToolDecision: "allow",
      expectedDecision: "allow",
      expectedCategory: "governed-allow",
      expectedRequiredAction: undefined
    },
    {
      label: "governed needs approval",
      trustDecision: "ask_before" as const,
      expectedPreToolDecision: "needs_approval",
      expectedDecision: "block",
      expectedCategory: "governed-needs-approval",
      expectedRequiredAction: "request_approval"
    }
  ])(
    "returns the classifier's $label result without persisting a second audit",
    ({ trustDecision, expectedPreToolDecision, expectedDecision, expectedCategory, expectedRequiredAction }) => {
      const home = mkdtempSync(join(tmpdir(), "serai-cli-permission-dispatch-"));
      const storePath = join(home, "store.jsonl");
      try {
        const store = new JsonlHubStore(createDemoDataset(), storePath);
        store.upsertToolTrustPreset({
          dataset: store.snapshot(),
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          actorRole: "owner",
          surface: "codex",
          toolPattern: "github.push_branch",
          riskLevel: "write",
          decision: trustDecision,
          reason: `Dispatch regression fixture: ${expectedCategory}.`,
          ...(trustDecision === "always_allow" ? { adminOwnerConfirmation: true } : {})
        });

        const hookArgs = [
          "--surface",
          "codex",
          "--json",
          "--tool",
          "github.push_branch",
          "--toolInput",
          "{\"repo\":\"avenox/serai\",\"branch\":\"main\"}",
          "--workspace",
          "ws_demo",
          "--project",
          "proj_serai",
          "--actor",
          "agent_codex"
        ];
        const fixtureEnv = {
          HOME: home,
          USERPROFILE: home,
          SERAI_STORE_PATH: storePath,
          SERAI_ENFORCEMENT: "binding"
        };

        const preTool = runHub(["hook-pretool", ...hookArgs], fixtureEnv);
        expect(preTool.status).toBe(0);
        expect(parseJson(preTool.stdout).decision).toBe(expectedPreToolDecision);
        const persistedPreTool = new JsonlHubStore(createDemoDataset(), storePath).snapshot();
        const preToolEvents = persistedPreTool.hookEvents.filter((event) => event.toolName === "github.push_branch");
        const preToolReceiptCount = persistedPreTool.receipts.filter((receipt) => receipt.toolName === "github.push_branch").length;
        expect(preToolEvents).toHaveLength(1);
        expect(preToolEvents[0]?.eventName).toBe("PreToolUse");

        const result = runHub(["hook-permission-request", ...hookArgs], fixtureEnv);

        expect(result.status).toBe(0);
        const parsed = parseJson(result.stdout);
        expect(parsed).toMatchObject({
          decision: expectedDecision,
          category: expectedCategory,
          surface: "codex",
          toolName: "github.push_branch",
          advisory: false
        });
        if (expectedRequiredAction) {
          expect(parsed.requiredAction).toBe(expectedRequiredAction);
        } else {
          expect(parsed).not.toHaveProperty("requiredAction");
        }

        const persisted = new JsonlHubStore(createDemoDataset(), storePath).snapshot();
        const hookEvents = persisted.hookEvents.filter((event) => event.toolName === "github.push_branch");
        expect(hookEvents).toHaveLength(preToolEvents.length);
        expect(persisted.receipts.filter((receipt) => receipt.toolName === "github.push_branch")).toHaveLength(preToolReceiptCount);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
  );

  it("returns an advisory governed recommendation without persisting PermissionRequest", () => {
    const home = mkdtempSync(join(tmpdir(), "serai-cli-permission-advisory-"));
    const storePath = join(home, "store.jsonl");
    try {
      const result = runHub([
        "hook-permission-request",
        "--surface",
        "codex",
        "--json",
        "--tool",
        "github.push_branch",
        "--toolInput",
        "{\"repo\":\"avenox/serai\",\"branch\":\"main\"}",
        "--workspace",
        "ws_demo",
        "--project",
        "proj_serai",
        "--actor",
        "agent_codex"
      ], {
        HOME: home,
        USERPROFILE: home,
        SERAI_STORE_PATH: storePath,
        SERAI_ENFORCEMENT: "advisory"
      });

      expect(result.status).toBe(0);
      expect(parseJson(result.stdout)).toMatchObject({
        decision: "allow",
        category: "advisory-allow",
        surface: "codex",
        toolName: "github.push_branch",
        advisory: true
      });

      const persisted = new JsonlHubStore(createDemoDataset(), storePath).snapshot();
      expect(persisted.hookEvents.filter((event) => event.toolName === "github.push_branch")).toHaveLength(0);
      expect(persisted.receipts.filter((receipt) => receipt.toolName === "github.push_branch")).toHaveLength(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each(["hook-pretool", "hook-permission-request"] as const)(
    "%s JSON dispatch strips retry routes from a terminal never_allow decision",
    (command) => {
      const home = mkdtempSync(join(tmpdir(), "serai-cli-hard-deny-dispatch-"));
      const storePath = join(home, "store.jsonl");
      try {
        const store = new JsonlHubStore(createDemoDataset(), storePath);
        store.upsertToolTrustPreset({
          dataset: store.snapshot(),
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          actorRole: "owner",
          surface: "codex",
          toolPattern: "github.push_branch",
          riskLevel: "write",
          decision: "never_allow",
          reason: "This route is terminally forbidden by the dispatch regression."
        });

        const result = runHub([
          command,
          "--surface",
          "codex",
          "--json",
          "--tool",
          "github.push_branch",
          "--toolInput",
          "{\"repo\":\"avenox/serai\",\"branch\":\"main\"}",
          "--workspace",
          "ws_demo",
          "--project",
          "proj_serai",
          "--actor",
          "agent_codex"
        ], {
          HOME: home,
          USERPROFILE: home,
          SERAI_STORE_PATH: storePath
        });

        expect(result.status).toBe(0);
        const parsed = parseJson(result.stdout);
        expect(parsed).not.toHaveProperty("requiredAction");
        expect(parsed).not.toHaveProperty("governedRewrite");
        expect(parsed).toMatchObject({
          decision: "block",
          category: "governed-block",
          surface: "codex",
          toolName: "github.push_branch",
          advisory: false
        });

        const persisted = new JsonlHubStore(createDemoDataset(), storePath).snapshot().hookEvents.filter(
          (event) => event.toolName === "github.push_branch"
        );
        expect(persisted).toHaveLength(command === "hook-pretool" ? 1 : 0);
        if (command === "hook-pretool") {
          expect(persisted[0]?.eventName).toBe("PreToolUse");
        }
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
  );

  it("routes the advertised hook-permission-request JSON command", () => {
    const result = runHub([
      "hook-permission-request",
      "--surface",
      "codex",
      "--json",
      "--tool",
      "Bash",
      "--toolInput",
      "{\"command\":\"pwd\"}",
      "--workspace",
      "ws_demo",
      "--project",
      "proj_serai",
      "--actor",
      "agent_codex"
    ]);

    expect(result.status).toBe(0);
    const parsed = parseJson(result.stdout);
    expect(parsed.error).toBeUndefined();
    expect(parsed.surface).toBe("codex");
    expect(parsed.toolName).toBe("Bash");
  });
});
