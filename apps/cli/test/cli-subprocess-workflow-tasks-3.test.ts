import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CODEX_FLEET_MODEL } from "@serai/core";
import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("workflow task commands", () => {

    it("fleet supervisor plans safely, blocks unsafe launches, writes a manifest, and lets lanes use env ids", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-fleet-supervisor-"));
      const storePath = join(tempDir, "store.jsonl");
      const lanesPath = join(tempDir, "lanes.json");
      const manifestPath = join(tempDir, "manifest", "fleet.json");
      // Pin every governor input, including generic provider lanes: a host with
      // Claude lanes uses existingFleetLaneProcesses ahead of the Codex count.
      const safeHost = {
        cpuCount: 8,
        freeMemoryBytes: 64 * 1024 ** 3,
        totalMemoryBytes: 64 * 1024 ** 3,
        swapTotalBytes: 0,
        swapUsedBytes: 0,
        loadAverage1m: 0,
        existingCodexProcesses: 0,
        existingFleetLaneProcesses: 0,
        fleetLaneProcessesByProvider: {},
        batteryCharging: true,
        batteryPercent: 100,
        thermalPressure: "nominal"
      };
      const safeResources = JSON.stringify({ resources: safeHost });
      const criticalResources = JSON.stringify({ resources: { ...safeHost, thermalPressure: "critical" } });
      try {
        const env = {
          SERAI_STORE_PATH: storePath,
          NODE_OPTIONS: `--import ${new URL("./fixtures/fleet-host-under-load.mjs", import.meta.url).href}`
        };
        const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];
        writeFileSync(lanesPath, JSON.stringify([
          { content: "implement supervised fleet planning", assignedActor: "agent_codex", assignedSurface: "codex", laneClaims: ["packages/core/src/fleet-supervisor.ts"] },
          { content: "test supervised fleet planning", assignedActor: "agent_codex", assignedSurface: "codex", laneClaims: ["packages/core/test/fleet-supervisor.test.ts"] }
        ]));

        // Without an override the synthetic loaded host must still block. This
        // proves the fixture is active and that resource guards remain intact.
        const loaded = await runHub([
          "fleet", "plan", "--json", ...scope,
          "--file", lanesPath, "--laneRole", "executor", "--profile", "workstation"
        ], env);
        expect(loaded.code).toBe(0);
        expect(parseJson(loaded.stdout)).toMatchObject({
          resourceBudget: {
            recommendedMaxConcurrent: 0,
            blocked: true,
            resources: {
              cpuCount: 8,
              freeMemoryBytes: 0.5 * 1024 ** 3,
              loadAverage1m: 64,
              existingCodexProcesses: 0,
              swapTotalBytes: 16 * 1024 ** 3,
              swapUsedBytes: 16 * 1024 ** 3,
              existingFleetLaneProcesses: 8,
              fleetLaneProcessesByProvider: { claude: 8 }
            }
          }
        });

        const planned = await runHub([
          "fleet",
          "plan",
          "--json",
          ...scope,
          "--file",
          lanesPath,
          "--laneRole",
          "executor",
          "--profile",
          "workstation",
          "--maxConcurrent",
          "2",
          "--manifest",
          manifestPath,
          "--input",
          safeResources
        ], env);
        expect(planned.code).toBe(0);
        const planPayload = parseJson(planned.stdout) as {
          kind: string;
          laneCount: number;
          resourceBudget: { recommendedMaxConcurrent: number; blocked: boolean };
          waves: Array<{ laneIndices: number[] }>;
          manifestPath: string;
          localPlan: { lanes: Array<{ laneId: string; setupCommands: string[]; spawnCommand: string; staggerOffsetMs: number; providerAdapter: string; model: string; tier: string }> };
          manifest: { lanes: Array<{ laneId: string; worktreePath: string; setupCommands: string[]; spawnCommand: string; providerAdapter: string; model: string; tier: string }> };
        };
        expect(planPayload.kind).toBe("fleet-supervisor-plan.v1");
        expect(planPayload.laneCount).toBe(2);
        expect(planPayload.resourceBudget.recommendedMaxConcurrent).toBe(2);
        expect(planPayload.resourceBudget.blocked).toBe(false);
        expect(planPayload.resourceBudget).toMatchObject({ resources: safeHost });
        expect(planPayload.waves.map((wave) => wave.laneIndices)).toEqual([[0, 1]]);
        expect(planPayload.manifestPath).toBe(manifestPath);
        expect(planPayload.localPlan.lanes.map((lane) => lane.staggerOffsetMs)).toEqual([0, 3000]);
        expect(planPayload.localPlan.lanes.map((lane) => [lane.providerAdapter, lane.model, lane.tier])).toEqual([
          [`codex/${DEFAULT_CODEX_FLEET_MODEL}/high`, DEFAULT_CODEX_FLEET_MODEL, "high"],
          [`codex/${DEFAULT_CODEX_FLEET_MODEL}/high`, DEFAULT_CODEX_FLEET_MODEL, "high"]
        ]);
        expect(planPayload.manifest.lanes[0]!.setupCommands).toContain("pnpm install --prefer-offline");
        expect(planPayload.manifest.lanes[0]!.spawnCommand).toContain("codex exec --ignore-user-config --enable hooks");
        expect(planPayload.manifest.lanes[0]!.spawnCommand).toContain("--dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust");
        expect(planPayload.manifest.lanes[0]!.spawnCommand).toContain(`-m ${DEFAULT_CODEX_FLEET_MODEL}`);
        expect(planPayload.manifest.lanes[0]!.spawnCommand).toContain("-c mcp_servers={}");
        expect(existsSync(storePath) ? readFileSync(storePath, "utf8").trim() : "").toBe("");

        const blocked = await runHub([
          "fleet",
          "launch",
          "--json",
          ...scope,
          "--file",
          lanesPath,
          "--laneRole",
          "executor",
          "--profile",
          "workstation",
          "--manifest",
          manifestPath,
          "--input",
          criticalResources
        ], env);
        expect(blocked.code).toBe(1);
        expect((parseJson(blocked.stdout) as { error?: { message?: string } }).error?.message).toMatch(/resource governor/);
        expect(existsSync(manifestPath)).toBe(false);

        const launched = await runHub([
          "fleet",
          "launch",
          "--json",
          // The default launch envelope is compact (G136); this assertion block reads the
          // full manifest + delegation payload, so opt into it explicitly.
          "--full",
          ...scope,
          "--file",
          lanesPath,
          "--laneRole",
          "executor",
          "--profile",
          "workstation",
          "--maxConcurrent",
          "2",
          "--manifest",
          manifestPath,
          "--input",
          safeResources
        ], env);
        expect(launched.code).toBe(0);
        const launchPayload = parseJson(launched.stdout) as {
          manifestPath: string;
          manifest: {
            kind: string;
            fanOutGroupId: string;
            lanes: Array<{ laneId: string; taskId: string; env: Record<string, string>; status: string; providerAdapter: string; model: string; tier: string; spawnCommand: string }>;
          };
          delegation: { items: Array<{ task: { id: string; fanOutGroupId: string; providerAdapter: string } }> };
        };
        expect(launchPayload.manifestPath).toBe(manifestPath);
        expect(launchPayload.manifest.kind).toBe("serai-fleet-manifest");
        expect(launchPayload.manifest.lanes).toHaveLength(2);
        expect(launchPayload.manifest.lanes.map((lane) => lane.status)).toEqual(["delegated", "delegated"]);
        expect(launchPayload.manifest.lanes.map((lane) => [lane.providerAdapter, lane.model, lane.tier])).toEqual([
          [`codex/${DEFAULT_CODEX_FLEET_MODEL}/high`, DEFAULT_CODEX_FLEET_MODEL, "high"],
          [`codex/${DEFAULT_CODEX_FLEET_MODEL}/high`, DEFAULT_CODEX_FLEET_MODEL, "high"]
        ]);
        expect(launchPayload.delegation.items.map((item) => item.task.providerAdapter)).toEqual([
          `codex/${DEFAULT_CODEX_FLEET_MODEL}/high`,
          `codex/${DEFAULT_CODEX_FLEET_MODEL}/high`
        ]);
        expect(launchPayload.manifest.lanes[0]!.spawnCommand).toContain(`-m ${DEFAULT_CODEX_FLEET_MODEL}`);
        expect(launchPayload.manifest.lanes[0]!.env.SERAI_TASK_ID).toBe(launchPayload.delegation.items[0]!.task.id);
        expect(launchPayload.manifest.lanes[0]!.env.SERAI_FANOUT_ID).toBe(launchPayload.manifest.fanOutGroupId);
        expect(existsSync(manifestPath)).toBe(true);

        const status = await runHub(["fleet", "status", "--json", ...scope, "--manifest", manifestPath], env);
        expect(status.code).toBe(0);
        const statusPayload = parseJson(status.stdout) as {
          manifest?: unknown;
          lanes: Array<{ taskStatus?: string; liveness?: { pidAlive: boolean; dead: boolean } }>;
          statusSummary: { total: number; task: Record<string, number> };
        };
        expect(statusPayload.manifest).toBeUndefined();
        expect(statusPayload.statusSummary).toMatchObject({ total: 2, task: { waiting_agent: 2 } });
        expect(statusPayload.lanes.map((lane) => lane.taskStatus)).toEqual(["waiting_agent", "waiting_agent"]);
        expect(statusPayload.lanes.map((lane) => lane.liveness?.pidAlive)).toEqual([false, false]);

        // A negative threshold made `now - quietSince >= threshold` always true, so every
        // quiet lane was classified dead; it must be refused, not applied.
        // Zero is refused too: it would classify a lane dead the moment it stops writing.
        for (const minutes of ["-5", "0"]) {
          const badZombie = await runHub(["fleet", "status", "--json", ...scope, "--manifest", manifestPath, `--zombieMinutes=${minutes}`], env);
          expect(badZombie.code).toBe(1);
          expect(badZombie.stdout).toMatch(/--zombieMinutes must be a positive number of minutes/);
        }

        const verboseStatus = await runHub(["fleet", "status", "--json", "--verbose", ...scope, "--manifest", manifestPath], env);
        expect(verboseStatus.code).toBe(0);
        expect((parseJson(verboseStatus.stdout) as { manifest?: unknown }).manifest).toBeDefined();

        const rearmDryRun = await runHub(["fleet", "launch", "--json", ...scope, "--manifest", manifestPath, "--only", launchPayload.manifest.lanes[0]!.laneId], env);
        expect(rearmDryRun.code).toBe(0);
        expect((parseJson(rearmDryRun.stdout) as { spawned: boolean; laneId: string }).spawned).toBe(false);

        const laneEnv = await runHub(["lane", "env", "--json", ...scope, "--manifest", manifestPath, "--taskId", launchPayload.manifest.lanes[0]!.taskId], env);
        expect(laneEnv.code).toBe(0);
        const laneEnvPayload = parseJson(laneEnv.stdout) as { env: Record<string, string> };
        expect(laneEnvPayload.env.SERAI_TASK_ID).toBe(launchPayload.manifest.lanes[0]!.taskId);
        expect(laneEnvPayload.env.SERAI_FLEET_MANIFEST).toBe(manifestPath);
        expect(Object.keys(laneEnvPayload.env).some((key) => /TOKEN|KEY|SECRET/i.test(key))).toBe(false);

        const note = await runHub(["lane", "note", "--json", ...scope, "--note", "checked in through env"], {
          ...env,
          SERAI_TASK_ID: launchPayload.manifest.lanes[0]!.taskId
        });
        expect(note.code).toBe(0);
        const notePayload = parseJson(note.stdout) as { runEvent: { eventType: string } };
        expect(notePayload.runEvent.eventType).toBe("DelegationProgressNoted");
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("delegate rejects writable fleet lanes without lane claims", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-fleet-claims-"));
      const storePath = join(tempDir, "store.jsonl");
      try {
        const env = { SERAI_STORE_PATH: storePath };
        const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];

        const delegated = await runHub([
          "delegate",
          "--json",
          ...scope,
          "--content",
          "implement without claims",
          "--assignedActor",
          "agent_codex",
          "--assignedSurface",
          "codex",
          "--laneRole",
          "executor"
        ], env);

        expect(delegated.code).not.toBe(0);
        expect(`${delegated.stdout}\n${delegated.stderr}`).toContain("Writable delegation (executor) requires laneClaims");
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("runs reap dry-runs and cancels stale no-task runs when applied", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-runs-reap-"));
      const storePath = join(tempDir, "store.jsonl");
      try {
        const env = { SERAI_STORE_PATH: storePath };
        const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];
        const started = await runHub(["run-start", "--json", ...scope, "--title", "orphan run", "--task", "old no-task run"], env);
        expect(started.code).toBe(0);
        const runId = (parseJson(started.stdout) as { run: { id: string } }).run.id;

        const dry = await runHub(["runs", "reap", "--json", ...scope, "--olderThanHours", "0", "--dryRun"], env);
        expect(dry.code).toBe(0);
        const dryPayload = parseJson(dry.stdout) as { dryRun: boolean; ids: string[]; reaped: number };
        expect(dryPayload.dryRun).toBe(true);
        expect(dryPayload.ids).toContain(runId);
        expect(dryPayload.reaped).toBe(0);

        const applied = await runHub(["runs", "reap", "--json", ...scope, "--olderThanHours", "0"], env);
        expect(applied.code).toBe(0);
        const appliedPayload = parseJson(applied.stdout) as { reaped: number; settlements: Array<{ run: { id: string; status: string } }> };
        expect(appliedPayload.reaped).toBeGreaterThanOrEqual(1);
        expect(appliedPayload.settlements).toContainEqual(expect.objectContaining({ run: expect.objectContaining({ id: runId, status: "cancelled" }) }));
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it.each(["1hour", "1e2oops", "", "   "])("runs reap rejects the malformed age threshold %j", async (threshold) => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-runs-reap-invalid-"));
      const storePath = join(tempDir, "store.jsonl");
      try {
        const env = { SERAI_STORE_PATH: storePath };
        const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];
        const started = await runHub(["run-start", "--json", ...scope, "--title", "invalid threshold sentinel"], env);
        expect(started.code).toBe(0);
        const runId = (parseJson(started.stdout) as { run: { id: string } }).run.id;

        const rejected = await runHub(["runs", "reap", "--json", ...scope, "--olderThanHours", threshold], env);
        expect(rejected.code).not.toBe(0);
        expect(`${rejected.stdout}\n${rejected.stderr}`).toContain(
          "runs reap requires --olderThanHours to be a non-negative number when provided."
        );

        const listed = await runHub(["runs", "--json", ...scope], env);
        expect(listed.code).toBe(0);
        const runs = (parseJson(listed.stdout) as { runs: Array<{ id: string; status: string }> }).runs;
        expect(runs).toContainEqual(expect.objectContaining({ id: runId, status: "running" }));
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
});
});
