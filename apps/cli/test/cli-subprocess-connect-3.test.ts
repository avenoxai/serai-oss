import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { agentConfigPath } from "../src/agent-config.js";

import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("Package 1 onboarding wizard — connect + memory + init + disconnect", () => {
    const SENTINEL = "<!-- serai:start -->";

    async function freshConnect(extraEnv: Record<string, string> = {}) {
      const home = mkdtempSync(join(tmpdir(), "serai-pkg1-home-"));
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-pkg1-repo-"));
      const storePath = join(home, "hub-store.jsonl");
      mkdirSync(join(repoRoot, ".git"), { recursive: true });
      mkdirSync(join(home, ".codex"), { recursive: true });
      mkdirSync(join(home, ".claude"), { recursive: true });
      const connect = await runHub(
        ["connect", "--homeDir", home, "--projectRoot", repoRoot, "--json"],
        { SERAI_STORE_PATH: storePath, ...extraEnv }
      );
      return { home, repoRoot, storePath, connect };
    }

    function cleanup(home: string, repoRoot: string) {
      rmSync(home, { recursive: true, force: true });
      rmSync(repoRoot, { recursive: true, force: true });
    }

    // The token now lives in a per-surface file (`agent.<surface>.json`), so
    // tests read the path the CLI itself reports rather than the legacy
    // `~/.serai/agent.json` literal.
    function reportedAgentConfigPath(run: { stdout: string }): string {
      const parsed = parseJson(run.stdout) as { enrollment?: { agentConfigPath?: string } };
      const path = parsed.enrollment?.agentConfigPath;
      if (!path) throw new Error("connect payload did not include enrollment.agentConfigPath");
      return path;
    }
describe("doctor --probe positive-probe trust check (dogfood-recon R11)", () => {

      it("hook-start with SERAI_PROBE_NONCE stamps the nonce onto the lifecycle receipt, and doctor --probe confirms it", async () => {
        const { home, repoRoot, storePath, connect } = await freshConnect();
        try {
          expect(connect.code).toBe(0);
          const enrollment = (parseJson(connect.stdout) as { enrollment?: { workspaceId: string; projectId?: string } }).enrollment;
          expect(enrollment?.workspaceId).toBeDefined();

          // Step 1: a live hook fires with the nonce armed -> it stamps the receipt.
          const hook = await runHub(
            ["hook-start", "--surface", "codex", "--harness", "--homeDir", home, "--projectRoot", repoRoot],
            { SERAI_STORE_PATH: storePath, SERAI_PROBE_NONCE: "probe-xyz" }
          );
          expect(hook.code).toBe(0);
          const events = readFileSync(storePath, "utf8").split("\n").filter(Boolean)
            .map((line) => JSON.parse(line) as { record?: { metadata?: { probeNonce?: string } } });
          expect(events.some((e) => e.record?.metadata?.probeNonce === "probe-xyz")).toBe(true);

          // Step 2: a fresh doctor --probe process scans the ledger and confirms.
          const doctor = await runHub(
            ["doctor", "--probe", "--nonce", "probe-xyz", "--homeDir", home, "--projectRoot", repoRoot, "--json"],
            { SERAI_STORE_PATH: storePath }
          );
          expect(doctor.code).toBe(0);
          const payload = parseJson(doctor.stdout) as {
            surfaces?: unknown[];
            probe?: { trust: string; nonce: string; foundReceiptId?: string };
          };
          expect(payload.probe?.trust).toBe("confirmed");
          expect(payload.probe?.nonce).toBe("probe-xyz");
          expect(typeof payload.probe?.foundReceiptId).toBe("string");
          expect(payload.probe?.foundReceiptId).toBeTruthy();
          // Probe AUGMENTS the static checks — it does not replace them.
          expect(Array.isArray(payload.surfaces)).toBe(true);
          expect((payload.surfaces ?? []).length).toBeGreaterThan(0);
        } finally {
          cleanup(home, repoRoot);
        }
      });

      it("doctor --probe with a connected scope but no matching session reports trust:failed and the surface remediation", async () => {
        const { home, repoRoot, storePath, connect } = await freshConnect();
        try {
          expect(connect.code).toBe(0);
          const doctor = await runHub(
            ["doctor", "--probe", "--nonce", "never-fired", "--surfaces", "codex", "--homeDir", home, "--projectRoot", repoRoot, "--json"],
            { SERAI_STORE_PATH: storePath }
          );
          expect(doctor.code).toBe(0);
          const payload = parseJson(doctor.stdout) as { probe?: { trust: string; remediation?: string; instruction: string } };
          expect(payload.probe?.trust).toBe("failed");
          expect(payload.probe?.remediation).toMatch(/\/hooks/);
          expect(payload.probe?.instruction).toContain("SERAI_PROBE_NONCE=never-fired");
        } finally {
          cleanup(home, repoRoot);
        }
      });

      it("doctor WITHOUT --probe is the legacy report (no probe key)", async () => {
        const { home, repoRoot, storePath, connect } = await freshConnect();
        try {
          expect(connect.code).toBe(0);
          const doctor = await runHub(
            ["doctor", "--homeDir", home, "--projectRoot", repoRoot, "--json"],
            { SERAI_STORE_PATH: storePath }
          );
          expect(doctor.code).toBe(0);
          const payload = parseJson(doctor.stdout) as { probe?: unknown; surfaces?: unknown[] };
          expect(payload.probe).toBeUndefined();
          expect(Array.isArray(payload.surfaces)).toBe(true);
        } finally {
          cleanup(home, repoRoot);
        }
      });

      it("hook-start WITHOUT SERAI_PROBE_NONCE writes a receipt with no probeNonce (no stamp leakage)", async () => {
        const { home, repoRoot, storePath, connect } = await freshConnect();
        try {
          expect(connect.code).toBe(0);
          const hook = await runHub(
            ["hook-start", "--surface", "codex", "--harness", "--homeDir", home, "--projectRoot", repoRoot],
            { SERAI_STORE_PATH: storePath }
          );
          expect(hook.code).toBe(0);
          const events = readFileSync(storePath, "utf8").split("\n").filter(Boolean)
            .map((line) => JSON.parse(line) as { record?: { metadata?: { probeNonce?: string } } });
          expect(events.every((e) => e.record?.metadata?.probeNonce === undefined)).toBe(true);

          const doctor = await runHub(
            ["doctor", "--probe", "--nonce", "anything", "--surfaces", "codex", "--homeDir", home, "--projectRoot", repoRoot, "--json"],
            { SERAI_STORE_PATH: storePath }
          );
          const payload = parseJson(doctor.stdout) as { probe?: { trust: string } };
          expect(payload.probe?.trust).toBe("failed");
        } finally {
          cleanup(home, repoRoot);
        }
      });
});
});
});
