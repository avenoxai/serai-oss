import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("diagnostics command", () => {
    it("generates support-safe diagnostics JSON with a receipt", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-diagnostics-"));
      const storePath = join(tempDir, "store.jsonl");
      try {
        const result = await runHub([
          "diagnostics",
          "--json",
          "--workspace",
          "ws_demo",
          "--project",
          "proj_serai",
          "--actor",
          "agent_codex",
          "--limit",
          "50"
        ], { SERAI_STORE_PATH: storePath });
        expect(result.code).toBe(0);
        const parsed = parseJson(result.stdout) as {
          bundle: { receiptId: string; redactionPolicy: string; sections: Record<string, { status: string }> };
          receipt: { id: string; toolName: string };
        };
        expect(parsed.bundle.redactionPolicy).toBe("support_safe");
        expect(parsed.bundle.receiptId).toBe(parsed.receipt.id);
        expect(parsed.receipt.toolName).toBe("hub_generate_diagnostics_bundle");
        expect(parsed.bundle.sections.doctor?.status).toBe("available");
        expect(parsed.bundle.sections.policyTimeline?.status).toBe("available");
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
describe("coach commands", () => {
    const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];

    it("lists coach suggestions as an array", async () => {
      const result = await runHub(["coach", "list", "--json", ...scope]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { suggestions: unknown[] };
      expect(Array.isArray(parsed.suggestions)).toBe(true);
    });

    it("routes coach capability card and adoption subcommands through the dispatcher", async () => {
      const cards = await runHub(["coach", "cards", "--json", ...scope]);
      expect(cards.code).toBe(0);
      const cardsPayload = parseJson(cards.stdout) as {
        cards: Array<{ slug: string; title: string; agentDo?: unknown }>;
      };
      expect(cardsPayload.cards.some((card) => card.slug === "checkpoints-versions")).toBe(true);
      expect(cardsPayload.cards[0]).not.toHaveProperty("agentDo");

      const card = await runHub(["coach", "card", "checkpoints-versions", "--json", ...scope]);
      expect(card.code).toBe(0);
      const cardPayload = parseJson(card.stdout) as { card: { slug: string; title: string; agentDo?: unknown } };
      expect(cardPayload.card.slug).toBe("checkpoints-versions");
      expect(cardPayload.card).not.toHaveProperty("agentDo");

      const adoption = await runHub(["coach", "adoption", "--json", ...scope]);
      expect(adoption.code).toBe(0);
      const adoptionPayload = parseJson(adoption.stdout) as {
        adoption: { rows: unknown[] };
        profiles: unknown[];
      };
      expect(Array.isArray(adoptionPayload.adoption.rows)).toBe(true);
      expect(Array.isArray(adoptionPayload.profiles)).toBe(true);
    });

    it("dismisses a suggestion, recording a suppression + hub_coach_dismiss receipt", async () => {
      const result = await runHub([
        "coach",
        "dismiss",
        "--suggestionId",
        "coach:checkpoint-unused:proj_serai",
        "--json",
        ...scope
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        record: { suggestionKey: string; signalClass: string; status: string; seatId?: string };
        receipt: { toolName: string; riskLevel: string };
      };
      expect(parsed.record.suggestionKey).toBe("coach:checkpoint-unused:proj_serai");
      expect(parsed.record.signalClass).toBe("checkpoint-unused");
      expect(parsed.record.status).toBe("dismissed");
      expect(parsed.record.seatId).toBe("agent_codex");
      expect(parsed.receipt.toolName).toBe("hub_coach_dismiss");
      expect(parsed.receipt.riskLevel).toBe("write");
    });

    it("classifies skill-match suggestion dismissals correctly", async () => {
      const result = await runHub([
        "coach",
        "dismiss",
        "--suggestionId",
        "coach:skill-match:skill_release_verify:abc123",
        "--json",
        ...scope
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { record: { signalClass: string; suggestionKey: string } };
      expect(parsed.record.suggestionKey).toBe("coach:skill-match:skill_release_verify:abc123");
      expect(parsed.record.signalClass).toBe("skill-match");
    });

    it("snoozes a suggestion with a TTL when --snoozeMinutes is given", async () => {
      const result = await runHub([
        "coach",
        "dismiss",
        "--suggestionId",
        "coach:skill-forge-cluster:demo-flow",
        "--snoozeMinutes",
        "60",
        "--json",
        ...scope
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { record: { status: string; ttlExpiresAt?: string } };
      expect(parsed.record.status).toBe("snoozed");
      expect(parsed.record.ttlExpiresAt).toBeTruthy();
    });

    it.each(["-5", "0"])("refuses --snoozeMinutes %s instead of silently dismissing forever", async (minutes) => {
      const result = await runHub([
        "coach",
        "dismiss",
        "--suggestionId",
        "coach:skill-forge-cluster:demo-flow",
        `--snoozeMinutes=${minutes}`,
        "--json",
        ...scope
      ]);
      expect(result.code).toBe(1);
      expect(result.stdout).toMatch(/--snoozeMinutes must be a positive number of minutes/);
    });

    it("toggles the coach kill switch off then on, persisting to the harness profile rules", async () => {
      const off = await runHub(["coach", "off", "--json", ...scope]);
      expect(off.code).toBe(0);
      expect((parseJson(off.stdout) as { coach: { enabled: boolean } }).coach.enabled).toBe(false);
      const on = await runHub(["coach", "on", "--json", ...scope]);
      expect(on.code).toBe(0);
      expect((parseJson(on.stdout) as { coach: { enabled: boolean } }).coach.enabled).toBe(true);
    });

    it("sets the skill authority mode on EVERY enabled in-scope harness profile", async () => {
      // Profiles are per-surface; skillsMode is scope-level policy. A first-match update
      // would land on one surface's row while every other surface's hook keeps resolving
      // its own unmodified profile (live repro 2026-06-12: codex took the field, the
      // claude-code hook never saw it).
      const hubOwned = await runHub(["skills-mode", "hub-owned", "--json", ...scope]);
      expect(hubOwned.code).toBe(0);
      const hubOwnedParsed = parseJson(hubOwned.stdout) as {
        skillsMode: string;
        rules: { skillsMode?: string };
        profiles: Array<{ profileId: string; surface?: string }>;
      };
      expect(hubOwnedParsed.skillsMode).toBe("hub-owned");
      expect(hubOwnedParsed.rules.skillsMode).toBe("hub-owned");
      expect(hubOwnedParsed.profiles.length).toBeGreaterThanOrEqual(1);
      const advisory = await runHub(["skills-mode", "advisory", "--json", ...scope]);
      expect(advisory.code).toBe(0);
      const advisoryParsed = parseJson(advisory.stdout) as {
        skillsMode: string;
        rules: { skillsMode?: string };
        profiles: Array<{ profileId: string }>;
      };
      expect(advisoryParsed.skillsMode).toBe("advisory");
      expect(advisoryParsed.rules.skillsMode).toBe("advisory");
      // The second call must cover at least every profile the first call touched.
      const firstIds = hubOwnedParsed.profiles.map((profile) => profile.profileId).sort();
      const secondIds = advisoryParsed.profiles.map((profile) => profile.profileId).sort();
      for (const id of firstIds) expect(secondIds).toContain(id);
    });
});
});
