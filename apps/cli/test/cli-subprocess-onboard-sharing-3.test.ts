import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { divergeHermesHostFromReviewedCommit, installCompatibleHermesHost, requireReviewedHermesHistory } from "./helpers/hermes-host-fixture.js";
import { workspaceRoot, MULTI_COMMAND_TEST_TIMEOUT_MS, runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("onboard command", () => {
    let onboardHome: string;
    beforeAll(() => {
      onboardHome = mkdtempSync(join(tmpdir(), "serai-cli-onboard-"));
    });
    afterAll(() => {
      if (onboardHome) rmSync(onboardHome, { recursive: true, force: true });
    });

    it("connect reports installed surfaces while doctor scopes onboard runtimes and safely falls back for the rest", async (context) => {
      requireReviewedHermesHistory(context);
      const home = mkdtempSync(join(tmpdir(), "serai-cli-doctor-"));
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-cli-doctor-repo-"));
      const storePath = join(home, "hub-store.jsonl");
      const staleMcpProcessTable = JSON.stringify([
        {
          pid: 424_242,
          ppid: 1,
          pgid: 424_242,
          elapsedMs: 10 * 365 * 24 * 60 * 60 * 1_000,
          command: "node hub mcp serve"
        }
      ]);
        mkdirSync(join(repoRoot, ".git"), { recursive: true });
      try {
        mkdirSync(join(home, ".codex"), { recursive: true });
        mkdirSync(join(home, ".claude"), { recursive: true });
        mkdirSync(join(home, ".hermes"), { recursive: true });
        installCompatibleHermesHost(home);

        const connect = await runHub(["connect", "--homeDir", home, "--projectRoot", repoRoot, "--json"], { SERAI_STORE_PATH: storePath });
        expect(connect.code).toBe(0);
        const connectParsed = parseJson(connect.stdout) as {
          restart?: { required: boolean; hints: { surface: string; hint: string }[] };
        };
        expect(connectParsed.restart?.required).toBe(true);
        expect(connectParsed.restart?.hints.map((hint) => hint.surface)).toEqual(["codex", "claude-code", "hermes"]);

        // The default doctor report stays scoped to the invoking surface so its status is not
        // buried in a machine-wide census.
        const doctor = await runHub(["doctor", "--homeDir", home, "--projectRoot", repoRoot, "--json"], {
          SERAI_STORE_PATH: storePath,
          SERAI_INVOKING_SURFACE: "claude-code",
          SERAI_DOCTOR_PROCESS_TABLE: staleMcpProcessTable
        });
        expect(doctor.code).toBe(0);
        const parsed = parseJson(doctor.stdout) as {
          allWired: boolean;
          restartRequired: boolean;
          restartReasons: string[];
          identity: { verified: boolean };
          connectState: { state: string; verified: boolean };
          surfaces: { surface: string; wired: boolean; missing: string[]; checks: { name: string; ok: boolean }[] }[];
        };
        expect(parsed.allWired, JSON.stringify(parsed.surfaces)).toBe(true);
        expect(parsed.restartRequired).toBe(true);
        expect(parsed.restartReasons).toContain("mcp-process-predates-source");
        expect(parsed.identity.verified).toBe(false);
        expect(parsed.connectState).toMatchObject({ state: "unverified", verified: false });
        expect(parsed.surfaces.map((surface) => surface.surface)).toEqual(["claude-code"]);
        expect(parsed.surfaces.every((surface) => surface.wired)).toBe(true);
        for (const surface of parsed.surfaces) {
          expect(surface.checks.find((check) => check.name === "hub-round-trip-skipped")?.ok).toBe(true);
          expect(surface.checks.find((check) => check.name === "hub-reachable")).toBeUndefined();
          expect(surface.missing).not.toContain("hub-round-trip-skipped");
        }

        const doctorWithoutMcp = await runHub(["doctor", "--homeDir", home, "--projectRoot", repoRoot, "--json"], {
          SERAI_STORE_PATH: storePath,
          SERAI_INVOKING_SURFACE: "claude-code",
          SERAI_DOCTOR_PROCESS_TABLE: "[]"
        });
        expect(doctorWithoutMcp.code).toBe(0);
        const withoutMcpParsed = parseJson(doctorWithoutMcp.stdout) as {
          restartRequired: boolean;
          restartReasons: string[];
        };
        expect(withoutMcpParsed.restartReasons).not.toContain("mcp-process-predates-source");
        expect(withoutMcpParsed.restartRequired).toBe(withoutMcpParsed.restartReasons.length > 0);

        const deepDoctor = await runHub(["doctor", "--homeDir", home, "--projectRoot", repoRoot, "--deep", "--json"], {
          SERAI_STORE_PATH: storePath,
          SERAI_INVOKING_SURFACE: "claude-code"
        });
        expect(deepDoctor.code).toBe(0);
        const deepParsed = parseJson(deepDoctor.stdout) as {
          surfaces: { surface: string; missing: string[]; checks: { name: string; ok: boolean }[] }[];
        };
        expect(deepParsed.surfaces.map((surface) => surface.surface)).toEqual(["claude-code"]);
        for (const surface of deepParsed.surfaces) {
          expect(surface.checks.find((check) => check.name === "hub-reachable")?.ok).toBe(true);
          expect(surface.missing).not.toContain("hub-reachable");
        }

        // The previous machine-wide behavior remains available only by explicit opt-in.
        const census = await runHub([
          "doctor",
          "--homeDir",
          home,
          "--projectRoot",
          repoRoot,
          "--surfaces",
          "all",
          "--json"
        ], { SERAI_STORE_PATH: storePath });
        expect(census.code).toBe(0);
        const censusParsed = parseJson(census.stdout) as {
          allWired: boolean;
          restartRequired: boolean;
          restartReasons: string[];
          surfaces: {
            surface: string;
            wired: boolean;
            restartRequired: boolean;
            missing: string[];
            checks: { name: string; ok: boolean }[];
          }[];
        };
        expect(censusParsed.surfaces.map((surface) => surface.surface)).toEqual([
          "codex",
          "claude-code",
          "hermes",
          "flowly",
          "mcp"
        ]);
        expect(censusParsed.allWired).toBe(censusParsed.surfaces.every((surface) => surface.wired));
        expect(censusParsed.restartRequired).toBe(censusParsed.restartReasons.length > 0);
        expect(censusParsed.restartReasons).not.toContain("mcp-process-predates-source");
        expect(censusParsed.surfaces.every((surface) => surface.checks.length > 0)).toBe(true);
        expect(censusParsed.surfaces.filter((surface) => surface.wired).map((surface) => surface.surface)).toEqual([
          "codex",
          "claude-code",
          "hermes",
          "mcp"
        ]);
        expect(censusParsed.surfaces.filter((surface) => !surface.wired).map((surface) => surface.surface)).toEqual(["flowly"]);
        expect(censusParsed.surfaces.filter((surface) => !surface.wired).every((surface) => surface.missing.length > 0)).toBe(true);

        // These are all valid AgentSurface runtime stamps, but none is an installable
        // OnboardSurface. Bare doctor must fall back to the detected installed census
        // instead of feeding the wider runtime domain into parseConnectSurfaces().
        for (const invokingSurface of [
          "cli",
          "skill",
          "web",
          "cursor",
          "openclaw",
          "chatgpt-desktop",
          "claude-desktop",
          "claude-managed-agent"
        ]) {
          const fallback = await runHub(
            ["doctor", "--homeDir", home, "--projectRoot", repoRoot, "--json"],
            { SERAI_STORE_PATH: storePath, SERAI_INVOKING_SURFACE: invokingSurface }
          );
          expect(fallback.code, `${invokingSurface}: ${fallback.stderr}`).toBe(0);
          const fallbackParsed = parseJson(fallback.stdout) as {
            allWired: boolean;
            restartRequired: boolean;
            restartReasons: string[];
            surfaces: { surface: string; wired: boolean; checks: { name: string; ok: boolean }[] }[];
          };
          expect(fallbackParsed.allWired, invokingSurface).toBe(true);
          expect(fallbackParsed.restartRequired, invokingSurface).toBe(fallbackParsed.restartReasons.length > 0);
          expect(fallbackParsed.restartReasons, invokingSurface).not.toContain("mcp-process-predates-source");
          expect(fallbackParsed.surfaces.map((surface) => surface.surface), invokingSurface).toEqual([
            "codex",
            "claude-code",
            "hermes"
          ]);
          expect(fallbackParsed.surfaces.every((surface) => surface.wired), invokingSurface).toBe(true);
          expect(fallbackParsed.surfaces.every((surface) => surface.checks.length > 0), invokingSurface).toBe(true);
          expect(fallbackParsed.surfaces.every((surface) =>
            surface.checks.some((check) => check.name === "hub-round-trip-skipped" && check.ok)
          ), invokingSurface).toBe(true);
          expect(fallbackParsed.surfaces.every((surface) =>
            surface.checks.every((check) => check.name !== "hub-reachable")
          ), invokingSurface).toBe(true);
        }
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(repoRoot, { recursive: true, force: true });
      }
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);

    it("update exits nonzero with an honest partial envelope while later fixture-home surfaces still apply", async (context) => {
      requireReviewedHermesHistory(context);
      const home = mkdtempSync(join(tmpdir(), "serai-cli-update-partial-home-"));
      const projectRoot = mkdtempSync(join(tmpdir(), "serai-cli-update-partial-project-"));
      try {
        mkdirSync(join(projectRoot, ".git"), { recursive: true });
        mkdirSync(join(home, ".claude"), { recursive: true });
        const hostRoot = installCompatibleHermesHost(home);
        divergeHermesHostFromReviewedCommit(hostRoot, 2);

        const update = await runHub([
          "update",
          "--homeDir",
          home,
          "--repoRoot",
          workspaceRoot,
          "--projectRoot",
          projectRoot,
          "--surfaces",
          "hermes,claude-code",
          "--json"
        ], { HOME: home });

        expect(update.code).toBe(1);
        const payload = parseJson(update.stdout) as {
          outcome?: string;
          changed?: boolean;
          noop?: boolean;
          problem?: { code?: string };
          surfaceResults?: Array<{
            surface?: string;
            status?: string;
            error?: { surface?: string; step?: string; message?: string };
          }>;
        };
        expect(payload).toMatchObject({
          outcome: "partial",
          changed: true,
          noop: false,
          problem: { code: "harness_reconcile_partial" }
        });
        expect(payload.surfaceResults).toEqual(expect.arrayContaining([
          expect.objectContaining({
            surface: "hermes",
            status: "failed",
            error: expect.objectContaining({ surface: "hermes", step: "runtime" })
          }),
          expect.objectContaining({ surface: "claude-code", status: "applied" })
        ]));
        expect(payload.surfaceResults?.find((result) => result.surface === "hermes")?.error?.message)
          .not.toContain(home);
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(projectRoot, { recursive: true, force: true });
      }
    });

    it("doctor on an unwired home reports the gaps and a connect fix command", async () => {
      const home = mkdtempSync(join(tmpdir(), "serai-cli-doctor-fresh-"));
      try {
        mkdirSync(join(home, ".claude"), { recursive: true });
        const result = await runHub(["doctor", "--homeDir", home, "--surfaces", "claude-code", "--json"], { PATH: "" });
        expect(result.code).toBe(0);
        const parsed = parseJson(result.stdout) as {
          allWired: boolean;
          cliCommand?: { hub?: { resolvable?: boolean } };
          surfaces: { surface: string; wired: boolean; missing: string[]; fix?: string; restartHint?: string }[];
        };
        expect(parsed.allWired).toBe(false);
        expect(parsed.cliCommand?.hub?.resolvable).toBe(false);
        const claudeCode = parsed.surfaces.find((surface) => surface.surface === "claude-code");
        expect(claudeCode?.wired).toBe(false);
        expect(claudeCode?.missing).toContain("mcp-server-registered");
        // An unwired home has no agent token and no project binding: `hub update` cannot
        // mint one or bind the repo, so the remediation must stay `hub connect`.
        expect(claudeCode?.fix).toContain(" connect --surfaces claude-code");
        expect(claudeCode?.fix).not.toContain(" update --surface");
        expect(claudeCode?.fix).not.toBe("hub connect --surfaces claude-code");
        expect(claudeCode?.restartHint).toBeDefined();
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it("prints a human-readable doctor report", async () => {
      const home = mkdtempSync(join(tmpdir(), "serai-cli-doctor-human-"));
      try {
        mkdirSync(join(home, ".codex"), { recursive: true });
        const result = await runHub(["doctor", "--homeDir", home, "--surfaces", "codex"]);
        expect(result.code).toBe(0);
        expect(result.stdout).toContain("Serai doctor");
        expect(result.stdout).toContain("codex:");
        expect(result.stdout).toContain("fix:");
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });
});
});
