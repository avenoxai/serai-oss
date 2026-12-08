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

      it("bare doctor --probe self-arms a nonce that the next hook can stamp without an env var", async () => {
        const { home, repoRoot, storePath, connect } = await freshConnect();
        try {
          expect(connect.code).toBe(0);
          const doctor = await runHub(
            ["doctor", "--probe", "--surfaces", "codex", "--homeDir", home, "--projectRoot", repoRoot, "--json"],
            { SERAI_STORE_PATH: storePath }
          );
          expect(doctor.code).toBe(0);
          const payload = parseJson(doctor.stdout) as { probe?: { trust: string; nonce: string; instruction: string } };
          expect(payload.probe?.trust).toBe("failed");
          expect(payload.probe?.nonce).toMatch(/^[0-9a-f-]{36}$/i);
          expect(payload.probe?.instruction).toContain(`SERAI_PROBE_NONCE=${payload.probe?.nonce}`);
          const arm = JSON.parse(readFileSync(join(home, ".serai", "probe.json"), "utf8")) as { nonce?: string };
          expect(arm.nonce).toBe(payload.probe?.nonce);

          const hook = await runHub(
            ["hook-start", "--surface", "codex", "--harness", "--homeDir", home, "--projectRoot", repoRoot],
            { SERAI_STORE_PATH: storePath }
          );
          expect(hook.code).toBe(0);

          const confirmed = await runHub(
            ["doctor", "--probe", "--nonce", payload.probe?.nonce ?? "", "--surfaces", "codex", "--homeDir", home, "--projectRoot", repoRoot, "--json"],
            { SERAI_STORE_PATH: storePath }
          );
          expect(confirmed.code).toBe(0);
          const confirmedPayload = parseJson(confirmed.stdout) as { probe?: { trust: string; foundReceiptId?: string } };
          expect(confirmedPayload.probe?.trust).toBe("confirmed");
          expect(confirmedPayload.probe?.foundReceiptId).toBeTruthy();
        } finally {
          cleanup(home, repoRoot);
        }
      });

      it("doctor --probe human output prints the probe verdict block", async () => {
        const { home, repoRoot, storePath, connect } = await freshConnect();
        try {
          expect(connect.code).toBe(0);
          const doctor = await runHub(
            ["doctor", "--probe", "--nonce", "human-nonce", "--surfaces", "codex", "--homeDir", home, "--projectRoot", repoRoot],
            { SERAI_STORE_PATH: storePath }
          );
          expect(doctor.code).toBe(0);
          expect(doctor.stdout).toContain("Serai doctor");
          expect(doctor.stdout).toContain("Probe trust:");
          expect(doctor.stdout).toContain("FAILED");
          expect(doctor.stdout).toContain("nonce: human-nonce");
          expect(doctor.stdout).toMatch(/\/hooks/);
        } finally {
          cleanup(home, repoRoot);
        }
      });

      it("doctor --probe human output prints the CONFIRMED verdict and suppresses remediation", async () => {
        const { home, repoRoot, storePath, connect } = await freshConnect();
        try {
          expect(connect.code).toBe(0);
          // Arm the nonce and fire a live hook so the lifecycle receipt is stamped.
          const hook = await runHub(
            ["hook-start", "--surface", "codex", "--harness", "--homeDir", home, "--projectRoot", repoRoot],
            { SERAI_STORE_PATH: storePath, SERAI_PROBE_NONCE: "probe-human-confirm" }
          );
          expect(hook.code).toBe(0);
          // Human (non-JSON) doctor --probe must render the CONFIRMED branch of printHuman.
          const doctor = await runHub(
            ["doctor", "--probe", "--nonce", "probe-human-confirm", "--homeDir", home, "--projectRoot", repoRoot],
            { SERAI_STORE_PATH: storePath }
          );
          expect(doctor.code).toBe(0);
          expect(doctor.stdout).toContain("Probe trust: CONFIRMED — a live hook fired");
          expect(doctor.stdout).toContain("nonce: probe-human-confirm");
          // The CONFIRMED branch never prints the FAILED string...
          expect(doctor.stdout).not.toContain("FAILED");
          // ...and confirmed trust carries no remediation, so that line must be absent.
          expect(doctor.stdout).not.toMatch(/remediation:/);
        } finally {
          cleanup(home, repoRoot);
        }
      });

      it("doctor --probe on an UNBOUND repo fails closed (no silent ws_demo confirm)", async () => {
        const home = mkdtempSync(join(tmpdir(), "serai-pkg1-unbound-home-"));
        const repoRoot = mkdtempSync(join(tmpdir(), "serai-pkg1-unbound-repo-"));
        const storePath = join(home, "hub-store.jsonl");
        mkdirSync(join(repoRoot, ".git"), { recursive: true });
        try {
          // No connect (no agent token) + demo seeding disabled -> the resolved scope is
          // the bare unauthenticated ws_demo default. The probe must REFUSE to confirm.
          const doctor = await runHub(
            ["doctor", "--probe", "--nonce", "x", "--surfaces", "codex", "--homeDir", home, "--projectRoot", repoRoot, "--json"],
            { SERAI_STORE_PATH: storePath, SERAI_RUNTIME_MODE: "" }
          );
          expect(doctor.code).toBe(0);
          const payload = parseJson(doctor.stdout) as { probe?: { trust: string; remediation?: string; foundReceiptId?: string } };
          expect(payload.probe?.trust).toBe("failed");
          expect(payload.probe?.remediation).toMatch(/hub connect/);
          expect(payload.probe?.foundReceiptId).toBeUndefined();
        } finally {
          cleanup(home, repoRoot);
        }
      });
});

    it("connect injects the Serai sentinel block into CLAUDE.md and AGENTS.md", async () => {
      const { home, repoRoot, connect } = await freshConnect();
      try {
        expect(connect.code).toBe(0);
        expect(readFileSync(join(repoRoot, "CLAUDE.md"), "utf8")).toContain(SENTINEL);
        expect(readFileSync(join(repoRoot, "AGENTS.md"), "utf8")).toContain(SENTINEL);
      } finally {
        cleanup(home, repoRoot);
      }
    });
});
});
