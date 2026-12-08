import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as armsModule from "../../src/l2/arms.js";
import { armEnvironment, armPreamble, assembleL2Prompt, buildSandboxWrap, taskPromptCore } from "../../src/l2/arms.js";
import {
  L2_ARM_IDS,
  L2_CONTEXT_V5_SWEEP_ARM_IDS,
  type L2ArmId,
  type L2TaskSpec
} from "../../src/l2/types.js";
import {
  L2_HUB_V2_TUNING_OVERRIDES,
  L2_PROMPT_FRAGMENT_REGISTRY,
  L2_SWEEP_ARM_TUNING_OVERRIDES
} from "../../src/l2/arm-specs.js";
import { parseL2ArmSpec } from "../../src/l2/arm-specs.js";

const task: L2TaskSpec = {
  schemaVersion: 1,
  taskId: "l2-test-marker",
  title: "Test marker",
  family: "fact-recall",
  stratum: "presence",
  parity: "hub-only",
  prompt: "Write the answer into output.txt without changing this task core.",
  timeoutMinutes: 1,
  markers: ["MARKER-7"],
  provenance: {
    kind: "synthetic",
    sourceRefs: ["test"],
    adjudicatedBy: "echo",
    createdAt: "2026-06-01T00:00:00.000Z"
  },
  expected: { summary: "output exists", checkerModule: "checker.ts" },
  hubSeed: {}
};

describe("l2 arms", () => {
  it("exhaustively carries the legacy ids and the five frozen context-v5 sweep ids", () => {
    expect(L2_ARM_IDS).toEqual([
      "hub-off",
      "hub-incumbent",
      "hub-candidate",
      "hub-v2",
      "hub-v2e",
      "hub-pointer"
    ]);
    expect(L2_CONTEXT_V5_SWEEP_ARM_IDS).toEqual([
      "hub-off",
      "hub-incumbent",
      "hub-v2",
      "hub-v2e",
      "hub-pointer"
    ]);
  });

  it("keeps the task core byte-identical across arms", () => {
    const off = assembleL2Prompt("hub-off", task);
    const incumbent = assembleL2Prompt("hub-incumbent", task, {
      workspaceId: "ws_inc",
      projectId: "proj_cell",
      actorId: "actor_bench"
    });
    const candidate = assembleL2Prompt("hub-candidate", task, {
      workspaceId: "ws_candidate",
      projectId: "proj_cell",
      actorId: "actor_bench"
    });

    expect(off.taskCore).toBe(taskPromptCore(task));
    expect(incumbent.taskCore).toBe(off.taskCore);
    expect(candidate.taskCore).toBe(off.taskCore);
    expect(off.prompt).toBe(task.prompt);
    expect(incumbent.prompt.endsWith(task.prompt)).toBe(true);
  });

  it("adds the shim and scoped ids only for hub arms", () => {
    expect(armPreamble("hub-off")).toBe("");
    const preamble = armPreamble("hub-incumbent", {
      workspaceId: "ws_inc",
      projectId: "proj_cell",
      actorId: "actor_bench",
      repoRoot: "/repo",
      cliEntry: "/repo/apps/cli/src/index.ts"
    });
    expect(preamble).toContain("hub() { SERAI_BENCH_TRACE=1 SERAI_SUPABASE_TIMEOUT_MS=60000");
    expect(preamble).toContain("--workspace ws_inc --project proj_cell --surface codex --actor actor_bench");
    expect(preamble).toContain("hub session-start --workspace ws_inc --project proj_cell --surface codex --actor actor_bench");
    expect(preamble).toContain('--task "hub-bench L2 cell" --intent "l2 benchmark" --json');
  });

  it("defaults the shim to the checkout this bench runs from, not a fixed machine path", () => {
    const repoRoot = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
    const preamble = armPreamble("hub-incumbent");
    expect(preamble).toContain(
      `${repoRoot}/apps/cli/node_modules/.bin/tsx ${resolve(repoRoot, "apps", "cli", "src", "index.ts")} "$@"`
    );
  });

  it("rejects an unknown prompt fragment while parsing the arm spec", () => {
    expect(() => parseL2ArmSpec({ promptFragment: "terse-v999" })).toThrowError(
      'Unknown L2 promptFragment "terse-v999". Expected one of: control, micro-terse-v1, contract-terse-v1, contract-yagni-v1.'
    );
  });

  it.each(["micro-terse-v1", "contract-terse-v1", "contract-yagni-v1"] as const)(
    "injects registered fragment %s and exposes its expected output marker",
    (promptFragment) => {
      const executorTask = { ...task, family: "procedure" as const };
      const assembly = assembleL2Prompt(
        "hub-candidate",
        executorTask,
        {},
        parseL2ArmSpec({ promptFragment })
      );
      const definition = L2_PROMPT_FRAGMENT_REGISTRY[promptFragment];

      expect(assembly.prompt).toContain(definition.text);
      expect(assembly.expectedStyleMarker).toBe(definition.expectedOutputMarker);
      expect(assembly.prompt.endsWith(executorTask.prompt)).toBe(true);
    }
  );

  it("keeps a control prompt free of every registered fragment and style marker", () => {
    const assembly = assembleL2Prompt(
      "hub-off",
      task,
      {},
      parseL2ArmSpec({ promptFragment: "control" })
    );
    const variantFragments = Object.values(L2_PROMPT_FRAGMENT_REGISTRY)
      .filter((fragment) => fragment.id !== "control");

    expect(assembly.prompt).toBe(task.prompt);
    for (const fragment of variantFragments) {
      expect(assembly.prompt).not.toContain(fragment.text);
      expect(assembly.prompt).not.toContain(fragment.expectedOutputMarker);
    }
  });

  it("rejects the YAGNI executor contract on a non-executor task family", () => {
    expect(() => assembleL2Prompt(
      "hub-candidate",
      task,
      {},
      parseL2ArmSpec({ promptFragment: "contract-yagni-v1" })
    )).toThrowError(
      'L2 promptFragment "contract-yagni-v1" is executor-only and cannot be applied to task family "fact-recall".'
    );
  });

  it("isolates hub-arm cells from the host agent token with a per-cell homeDir", () => {
    const { buildL2AgentRunSpec } = armsModule;
    const hubSpec = buildL2AgentRunSpec({
      arm: "hub-incumbent",
      task,
      workdir: "/work/cell-1",
      scope: { workspaceId: "ws_inc", projectId: "proj_cell", actorId: "actor_bench" }
    });
    expect(hubSpec.prompt).toContain("--actor actor_bench --homeDir /work/cell-1/.serai-home");

    const offSpec = buildL2AgentRunSpec({ arm: "hub-off", task, workdir: "/work/cell-2" });
    expect(offSpec.prompt).not.toContain("--homeDir");
  });

  it("applies the exact frozen A1+A2 tuning values to v2 and only adds the entity knob to v2e", () => {
    const { buildL2AgentRunSpec } = armsModule;
    const expectedV2 = {
      "frame.sufficiencyGateEnabled": 1,
      "frame.evidencePresentationEnabled": 1,
      "retrieval.lexicalIdfEnabled": 1,
      "retrieval.fusionMode": 1,
      "retrieval.rerankMode": 1,
      "retrieval.relevanceFloor": 0.5,
      "retrieval.cosineFloor": 0.3,
      "retrieval.autocutEnabled": 1,
      "retrieval.authorityContextEnabled": 1
    };
    expect(L2_HUB_V2_TUNING_OVERRIDES).toEqual(expectedV2);
    expect(buildL2AgentRunSpec({ arm: "hub-v2", task, workdir: "/work/v2" }).tuningOverrides)
      .toEqual(expectedV2);
    expect(buildL2AgentRunSpec({ arm: "hub-v2e", task, workdir: "/work/v2e" }).tuningOverrides)
      .toEqual({ ...expectedV2, "retrieval.entityAnchorEnabled": 1 });
    for (const arm of ["hub-off", "hub-incumbent", "hub-candidate"] as const) {
      expect(buildL2AgentRunSpec({ arm, task, workdir: `/work/${arm}` }).tuningOverrides).toBeUndefined();
    }
    expect(L2_SWEEP_ARM_TUNING_OVERRIDES["hub-pointer"]).toEqual({
      ...expectedV2,
      "frame.pointerManifestEnabled": 1
    });
  });

  it("fails closed while building hub-pointer because its named knob is not registered", () => {
    const { buildL2AgentRunSpec } = armsModule;
    expect(() => buildL2AgentRunSpec({ arm: "hub-pointer", task, workdir: "/work/pointer" }))
      .toThrowError(
        /Cannot build L2 agent run spec for arm "hub-pointer": invalid tuning knob "frame\.pointerManifestEnabled" \(unknown-knob:/
      );
  });

  it("forces bench-trace capture on for hub arms and never injects it for hub-off", () => {
    const hubEnv = armEnvironment("hub-incumbent", {
      workspaceId: "ws_inc",
      env: { PATH: "/bin", HOME: "/home/bench" }
    });
    expect(hubEnv.SERAI_BENCH_TRACE).toBe("1");

    const offEnv = armEnvironment("hub-off", { env: { PATH: "/bin" } });
    expect(offEnv.SERAI_BENCH_TRACE).toBeUndefined();
  });

  it("inherits the runner's retrieval embedding key for hub arms and strips it from hub-off", () => {
    // Worktree dispatch has no repo .env for the cell to re-read; the key must flow
    // from the runner's own env (v9calib-20260711: 80/80 hubful bootstrap failures).
    const hubEnv = armEnvironment("hub-incumbent", {
      workspaceId: "ws_inc",
      env: { PATH: "/bin", GEMINI_API_KEY: "g-FAKE_TEST_KEY", GOOGLE_AI_API_KEY: "ga-FAKE_TEST_KEY" }
    });
    expect(hubEnv.GEMINI_API_KEY).toBe("g-FAKE_TEST_KEY");
    expect(hubEnv.GOOGLE_AI_API_KEY).toBe("ga-FAKE_TEST_KEY");

    const offEnv = armEnvironment("hub-off", {
      env: { PATH: "/bin", GEMINI_API_KEY: "g-FAKE_TEST_KEY", GOOGLE_AI_API_KEY: "ga-FAKE_TEST_KEY" }
    });
    expect(offEnv.GEMINI_API_KEY).toBeUndefined();
    expect(offEnv.GOOGLE_AI_API_KEY).toBeUndefined();
  });

  it("strips hub credentials and env-file pointers for hub-off", () => {
    const env = armEnvironment("hub-off", {
      env: {
        PATH: "/bin",
        SERAI_AGENT_TOKEN: "secret",
        SERAI_SUPABASE_TIMEOUT_MS: "60000",
        SUPABASE_SERVICE_ROLE_KEY: "secret",
        DOTENV_CONFIG_PATH: "/repo/.env",
        OPENAI_API_KEY: "model-key"
      }
    });
    expect(env.PATH).toBe("/bin");
    expect(env.OPENAI_API_KEY).toBe("model-key");
    expect(env.SERAI_AGENT_TOKEN).toBeUndefined();
    expect(env.SERAI_SUPABASE_TIMEOUT_MS).toBeUndefined();
    expect(env.SUPABASE_SERVICE_ROLE_KEY).toBeUndefined();
    expect(env.DOTENV_CONFIG_PATH).toBeUndefined();
  });

  it("denies hub-off every pointer to hub state (store path + demo/auth-bypass flags)", () => {
    // Regression: SERAI_STORE_PATH is not a credential pattern, so it used to leak into
    // hub-off — a thorough agent then read the plaintext JSONL store and recovered the
    // planted answer to an l2-fact hub-only task, inverting the ablation. hub-off must be
    // genuinely hub-free; hub-incumbent legitimately keeps the store path for its hub CLI.
    const leakyEnv = {
      PATH: "/bin",
      SERAI_STORE_PATH: "/repo/reports/_l2/v3-store.jsonl",
      SERAI_RUNTIME_MODE: "demo",
      VEGRUN_FORCE_DEMO: "1",
      SERAI_FORCE_DEMO: "1",
      SERAI_AUTH_MODE: "demo",
      SERAI_ALLOW_UNAUTHENTICATED_HUB: "1",
      SERAI_REQUIRE_HUB_TOKEN: "1",
      // cwd / orchestration breadcrumbs that leak the repo root (and thus the seeded
      // store + the battery task.json hubSeed). All must be stripped from hub-off.
      PWD: "/repo/apps/cli",
      OLDPWD: "/repo",
      INIT_CWD: "/repo",
      ORCA_WORKSPACE_ID: "uuid::/repo",
      ORCA_WORKTREE_ID: "uuid::/repo",
      npm_config_local_prefix: "/repo",
      OPENAI_API_KEY: "model-key"
    };
    const off = armEnvironment("hub-off", { env: leakyEnv });
    expect(off.PATH).toBe("/bin");
    expect(off.OPENAI_API_KEY).toBe("model-key");
    for (const denied of [
      "SERAI_STORE_PATH",
      "SERAI_RUNTIME_MODE",
      "VEGRUN_FORCE_DEMO",
      "SERAI_FORCE_DEMO",
      "SERAI_AUTH_MODE",
      "SERAI_ALLOW_UNAUTHENTICATED_HUB",
      "SERAI_REQUIRE_HUB_TOKEN",
      "PWD",
      "OLDPWD",
      "INIT_CWD",
      "ORCA_WORKSPACE_ID",
      "ORCA_WORKTREE_ID",
      "npm_config_local_prefix"
    ]) {
      expect(off[denied], `hub-off must not carry ${denied}`).toBeUndefined();
    }

    // hub-incumbent needs the store path so its hub() shim can resolve the seeded store.
    const incumbent = armEnvironment("hub-incumbent", { workspaceId: "ws_inc", env: leakyEnv });
    expect(incumbent.SERAI_STORE_PATH).toBe("/repo/reports/_l2/v3-store.jsonl");
    expect(incumbent.SERAI_RUNTIME_MODE).toBe("demo");
    expect(incumbent.SERAI_AUTH_MODE).toBe("demo");
  });

  it("normalizes relative JSONL store paths for hub arms before temp-cwd agent spawns", () => {
    const incumbent = armEnvironment("hub-incumbent", {
      workspaceId: "ws_inc",
      env: {
        PATH: "/bin",
        SERAI_RUNTIME_MODE: "demo",
        SERAI_STORE_PATH: "reports/_l2/current/store.jsonl"
      }
    });
    expect(incumbent.SERAI_STORE_PATH).toBe(resolve("reports/_l2/current/store.jsonl"));

    const off = armEnvironment("hub-off", {
      env: {
        PATH: "/bin",
        SERAI_STORE_PATH: "reports/_l2/current/store.jsonl"
      }
    });
    expect(off.SERAI_STORE_PATH).toBeUndefined();
  });

  it("strips broad operator secrets from hub-off but keeps model auth + PATH", () => {
    const env = armEnvironment("hub-off", {
      env: {
        PATH: "/bin",
        HOME: "/home/op",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "x",
        OPENAI_API_KEY: "keep-for-codex",
        SERAI_HUB_TOKEN_SECRET: "leak",
        SERAI_MASTER_KEK: "leak",
        CLOUDFLARE_TUNNEL_TOKEN: "leak",
        GITHUB_OAUTH_CLIENT_SECRET: "leak",
        MEM0_API_KEY: "leak",
        TW_BEARER_TOKEN: "leak",
        EXA_API_KEY: "leak",
        GEMINI_API_KEY: "leak"
      }
    });
    expect(env.PATH).toBe("/bin");
    expect(env.HOME).toBe("/home/op");
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("x");
    expect(env.OPENAI_API_KEY).toBe("keep-for-codex");
    for (const secret of [
      "SERAI_HUB_TOKEN_SECRET",
      "SERAI_MASTER_KEK",
      "CLOUDFLARE_TUNNEL_TOKEN",
      "GITHUB_OAUTH_CLIENT_SECRET",
      "MEM0_API_KEY",
      "TW_BEARER_TOKEN",
      "EXA_API_KEY",
      "GEMINI_API_KEY"
    ]) {
      expect(env[secret], `hub-off must not leak ${secret}`).toBeUndefined();
    }
  });

  it("keeps hub-off isolation and adds the narrow R1 battery/store deny only to hub-on specs", () => {
    const { buildL2AgentRunSpec } = armsModule;
    const off = buildL2AgentRunSpec({
      arm: "hub-off",
      task,
      workdir: "/tmp/serai-bench-run-r1/cell-abc",
      scope: {
        repoRoot: "/repo",
        workRoot: "/tmp/serai-bench-run-r1",
        siblingWorkdirs: ["/tmp/serai-bench-run-r1/cell-def", "/tmp/serai-bench-run-r1/cell-ghi"]
      }
    });
    expect(off.sandboxDenyReadPaths).toContain("/repo");
    expect(off.sandboxDenyReadPaths).toContain("/tmp/serai-bench-run-r1/cell-def");
    expect(off.sandboxDenyReadPaths).toContain("/tmp/serai-bench-run-r1/cell-ghi");
    expect(off.sandboxDenyReadPaths?.some((p) => p.endsWith("/.serai"))).toBe(true);
    // the whole ~/.claude tree is denied (transcripts + history + shell-snapshots).
    expect(off.sandboxDenyReadPaths?.some((p) => p.endsWith("/.claude"))).toBe(true);
    // codex rollout transcripts are denied too (so a codex hub-off cell can't grep them).
    expect(off.sandboxDenyReadPaths?.some((p) => p.endsWith("/.codex/sessions"))).toBe(true);
    expect(off.sandboxDenyReadPaths).not.toContain("/tmp/serai-bench-run-r1");
    expect(off.sandboxAllowReadPaths).toBeUndefined();

    const batteryPath = "/repo/packages/bench/battery";
    expect(off.sandboxDenyReadPaths).not.toContain(batteryPath);

    for (const arm of ["hub-incumbent", "hub-candidate", "hub-v2", "hub-v2e"] satisfies L2ArmId[]) {
      const hubOn = buildL2AgentRunSpec({
        arm,
        task,
        workdir: `/tmp/serai-bench-run-r1/${arm}`,
        scope: {
          repoRoot: "/repo",
          workRoot: "/tmp/serai-bench-run-r1",
          workspaceId: "ws_inc",
          env: { SERAI_STORE_PATH: "reports/_l2/dry-run-store.jsonl" }
        }
      });
      expect(hubOn.sandboxDenyReadPaths).toContain(batteryPath);
      expect(hubOn.sandboxDenyReadPaths).toContain(resolve("reports/_l2/dry-run-store.jsonl"));
      expect(hubOn.sandboxDenyReadPaths).not.toContain("/repo");
      expect(hubOn.sandboxAllowReadPaths).toBeUndefined();
    }
  });

  it("builds a macOS sandbox-exec wrap: denies subpaths then re-allows, with firmlink twins for /var|/tmp paths, no wrap elsewhere", () => {
    const wrap = buildSandboxWrap(
      ["/repo", "/home/op/.serai", "/var/folders/x/T/serai-bench-run-r1"],
      ["/var/folders/x/T/serai-bench-run-r1/cell-abc"],
      "darwin"
    );
    expect(wrap?.bin).toBe("sandbox-exec");
    expect(wrap?.prefixArgs[0]).toBe("-p");
    const profile = wrap?.prefixArgs[1] ?? "";
    expect(profile).toContain("(allow default)");
    expect(profile).toContain('(deny file-read* (subpath "/repo"))');
    // /var path is emitted in BOTH firmlink forms so the deny fires against the resolved
    // /private/var path the kernel actually sees (the bug that leaked tmp in v4).
    expect(profile).toContain('(deny file-read* (subpath "/var/folders/x/T/serai-bench-run-r1"))');
    expect(profile).toContain('(deny file-read* (subpath "/private/var/folders/x/T/serai-bench-run-r1"))');
    expect(profile).toContain('(allow file-read* (subpath "/var/folders/x/T/serai-bench-run-r1/cell-abc"))');
    expect(profile).toContain('(allow file-read* (subpath "/private/var/folders/x/T/serai-bench-run-r1/cell-abc"))');
    // /Users-style paths (here /repo, /home) have no firmlink twin — emitted once.
    expect(profile).not.toContain('(deny file-read* (subpath "/private/repo"))');
    // the re-allow MUST come after the deny of its parent (sandbox-exec last match wins).
    expect(
      profile.indexOf('(allow file-read* (subpath "/var/folders/x/T/serai-bench-run-r1/cell-abc"))')
    ).toBeGreaterThan(profile.indexOf('(deny file-read* (subpath "/var/folders/x/T/serai-bench-run-r1"))'));

    expect(buildSandboxWrap(["/repo"], [], "linux")).toBeNull();
    expect(buildSandboxWrap([], [], "darwin")).toBeNull();
    expect(buildSandboxWrap(undefined, [], "darwin")).toBeNull();
  });

  it("builds direct sibling denies without denying the shared parent work root", () => {
    const wrap = buildSandboxWrap(
      ["/repo", "/var/folders/x/T/serai-bench-run-r1/cell-def"],
      [],
      "darwin"
    );
    const profile = wrap?.prefixArgs[1] ?? "";
    expect(profile).toContain('(deny file-read* (subpath "/repo"))');
    expect(profile).toContain('(deny file-read* (subpath "/var/folders/x/T/serai-bench-run-r1/cell-def"))');
    expect(profile).toContain('(deny file-read* (subpath "/private/var/folders/x/T/serai-bench-run-r1/cell-def"))');
    expect(profile).not.toContain('(deny file-read* (subpath "/var/folders/x/T/serai-bench-run-r1"))');
  });

  it("sandboxPathVariants emits firmlink twins for /var|/tmp|/etc and leaves other roots untouched", () => {
    const { sandboxPathVariants } = armsModule;
    expect(sandboxPathVariants("/var/folders/x/T/run")).toEqual(["/var/folders/x/T/run", "/private/var/folders/x/T/run"]);
    expect(sandboxPathVariants("/tmp/run")).toEqual(["/tmp/run", "/private/tmp/run"]);
    expect(sandboxPathVariants("/private/var/folders/x/T/run")).toEqual([
      "/private/var/folders/x/T/run",
      "/var/folders/x/T/run"
    ]);
    expect(sandboxPathVariants("/Users/op/.claude")).toEqual(["/Users/op/.claude"]);
    expect(sandboxPathVariants("/repo")).toEqual(["/repo"]);
    // not fooled by a path that merely starts with the letters (e.g. /variable).
    expect(sandboxPathVariants("/variable/x")).toEqual(["/variable/x"]);
  });
});
