import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { AGENT_BOOTSTRAP_SKILL } from "@/content/agent-bootstrap-skill";
import { GET } from "@/app/skill/route";

import { readCanonicalText } from "./helpers/canonical-text";
import { absentFromPublicExport, requireExportedPath } from "./helpers/public-export-absent";

const skillsRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../.agents/skills");
const canonicalPath = resolve(skillsRoot, "serai-agent-bootstrap/SKILL.md");
const codexFleetPath = resolve(skillsRoot, "serai-codex-fleet/SKILL.md");

// The canonical skills live under .agents/, which the public export does not carry. Tests that read
// them skip there with a stated reason; the read below only falls back to "" for a skipped test.
const BOOTSTRAP_SKILL = ".agents/skills/serai-agent-bootstrap/SKILL.md";
const CODEX_FLEET_SKILL = ".agents/skills/serai-codex-fleet/SKILL.md";
const REMOTE_CODEX_SKILL = ".agents/skills/serai-remote-codex/SKILL.md";
function readSkillIfExported(relativePath: string, path: string): string {
  return absentFromPublicExport(relativePath) ? "" : readCanonicalText(path);
}

describe("agent bootstrap skill (served at /skill)", () => {
  it("bundled copy is byte-identical to the canonical SKILL.md (drift guard)", (context) => {
    requireExportedPath(context, BOOTSTRAP_SKILL);
    const canonical = readCanonicalText(canonicalPath);
    // The runtime image does not ship the .agents tree, so /skill serves a bundled
    // constant. If this fails, the canonical skill changed: regenerate the module
    //   node -e 'const{readFileSync,writeFileSync}=require("node:fs");...'
    // (see apps/web/content/agent-bootstrap-skill.ts header) so the URL stays current.
    expect(AGENT_BOOTSTRAP_SKILL).toBe(canonical);
  });

  it("serves LF only: the mirror side of the drift guard is never normalized", () => {
    // /skill hands this constant to agents verbatim. Normalizing it inside the comparison would let
    // a mirror regenerated from a CRLF checkout pass the guard and ship carriage returns.
    expect(AGENT_BOOTSTRAP_SKILL).not.toContain("\r");
  });

  it("is the router skill, not an empty or stub doc", () => {
    expect(AGENT_BOOTSTRAP_SKILL).toContain("# Serai Agent Bootstrap (Router)");
    expect(AGENT_BOOTSTRAP_SKILL).toContain("name: serai-agent-bootstrap");
    expect(AGENT_BOOTSTRAP_SKILL.length).toBeGreaterThan(2000);
  });

  it("describes active yolo as advisory while preserving real tool failures", () => {
    expect(AGENT_BOOTSTRAP_SKILL).toMatch(/yolo` records policy blocks and approval recommendations without blocking or asking/);
    expect(AGENT_BOOTSTRAP_SKILL).toMatch(/inspector blocks, and policy-engine exceptions or unattributed blocks are advisory/);
    expect(AGENT_BOOTSTRAP_SKILL).toMatch(/an applicable active YOLO grant makes them advisory/);
    expect(AGENT_BOOTSTRAP_SKILL).toMatch(/underlying tool still validates its input and reports transport, provider, credential, and executor failures normally/);
    expect(AGENT_BOOTSTRAP_SKILL).not.toMatch(/Every policy block stays binding/);
  });

  it("GET /skill returns the skill as raw markdown", async () => {
    const res = GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/markdown");
    expect(await res.text()).toBe(AGENT_BOOTSTRAP_SKILL);
  });

  describe("Tool Ritual posture: fail-closed for unreachable governed tools (B1a)", () => {
    // The code (apps/cli/src/harness-hook-core.ts, the `needs-dataset` branch ->
    // harnessUnreachableDecision through applyEnforcementPosture) keeps an
    // unclassifiable/possibly-governed tool a BINDING fail-closed floor when the hub
    // is unreachable, even under advisory posture. The skill doc must describe that,
    // not the blanket "fail-open" framing it used to carry.
    const canonical = readSkillIfExported(BOOTSTRAP_SKILL, canonicalPath);

    it("does not frame the whole posture as blanket fail-open", (context) => {
      requireExportedPath(context, BOOTSTRAP_SKILL);
      // Pre-fix the doc said: "The posture is layered and fail-open:".
      expect(canonical).not.toMatch(/layered and fail-open/i);
      // Pre-fix it also said: "If the hub is unreachable the gate fails open".
      expect(canonical).not.toMatch(/the gate fails open/i);
    });

    it("states the unreachable governed-tool case fails closed", (context) => {
      requireExportedPath(context, BOOTSTRAP_SKILL);
      // The corrected doc must affirmatively document the binding fail-closed floor
      // for an unclassifiable / possibly-governed tool when the hub is unreachable.
      expect(canonical).toMatch(/fail-closed|fails closed/i);
      const offlineGovernedClause =
        /(possibly[- ](hub[- ])?governed|unclassifiable\/possibly-governed)[^.]*fail[- ]?(closed|s closed)/i;
      const offlineGovernedClauseAlt =
        /fail[- ]?(closed|s closed)[^.]*(possibly[- ](hub[- ])?governed|cannot be classified offline|unknown (catalog|governed) tool)/i;
      expect(offlineGovernedClause.test(canonical) || offlineGovernedClauseAlt.test(canonical)).toBe(true);
    });

    it("keeps fail-open scoped to ungoverned tools, not the unreachable governed path", (context) => {
      requireExportedPath(context, BOOTSTRAP_SKILL);
      // "fail open" wording may still appear, but only qualified to ungoverned tools.
      const failOpenMatches = canonical.match(/fail[- ]?open/gi) ?? [];
      for (const _ of failOpenMatches) {
        // every fail-open mention must co-occur with an "ungoverned" qualifier in the doc.
        expect(canonical).toMatch(/ungoverned tool[^.]*fails open|fail-open for ungoverned/i);
      }
    });

    it("the bundled mirror carries the same corrected framing", () => {
      expect(AGENT_BOOTSTRAP_SKILL).not.toMatch(/layered and fail-open/i);
      expect(AGENT_BOOTSTRAP_SKILL).not.toMatch(/the gate fails open/i);
      expect(AGENT_BOOTSTRAP_SKILL).toMatch(/fail-closed|fails closed/i);
    });
  });

  describe("router row agrees with the skill it routes to (SKR-7)", () => {
    // The router used to advertise a retired model/effort while serai-codex-fleet said
    // otherwise, so a model trusting the router spawned lanes on the wrong tier. Assert the
    // agreement, not a literal, so the pair can move together without editing this test.
    const canonical = readSkillIfExported(BOOTSTRAP_SKILL, canonicalPath);
    const codexFleet = readSkillIfExported(CODEX_FLEET_SKILL, codexFleetPath);

    /** The router's one-line pointer at ../serai-codex-fleet/SKILL.md. */
    const routerRow = canonical.split("\n").find((line) => line.startsWith("| [`serai-codex-fleet`]"));
    /**
     * The declared default in serai-codex-fleet's "Operator defaults" table is the FIRST
     * backticked value of the Model row; the rest of that cell is prose that legitimately
     * names retired models ("replaced `gpt-5.6-sol`"), which must not be read as current.
     */
    const declaredFleetModel = codexFleet.match(/^\| Model \| `([^`]+)`/m)?.[1];

    /** Every model id a row states as a CURRENT default. */
    function modelTokens(row: string): string[] {
      return [...new Set([...row.matchAll(/gpt-[a-z0-9.-]+/gi)].map((match) => match[0]))];
    }

    it("both anchors exist, so the guard cannot pass vacuously", (context) => {
      requireExportedPath(context, BOOTSTRAP_SKILL, CODEX_FLEET_SKILL);
      expect(routerRow, "router sub-skill table lost its serai-codex-fleet row").toBeTruthy();
      expect(declaredFleetModel, "serai-codex-fleet lost its Operator defaults Model row").toBeTruthy();
    });

    it("the router names exactly the model the fleet skill declares, and no other", (context) => {
      requireExportedPath(context, BOOTSTRAP_SKILL, CODEX_FLEET_SKILL);
      expect(modelTokens(routerRow!)).toEqual([declaredFleetModel]);
    });

    it("carries the same reasoning default the fleet skill locks", (context) => {
      requireExportedPath(context, BOOTSTRAP_SKILL, CODEX_FLEET_SKILL);
      const fleetReasoningRow = codexFleet.split("\n").find((line) => line.startsWith("| Reasoning |"));
      expect(fleetReasoningRow).toBeTruthy();
      const effort = fleetReasoningRow!.match(/`(low|medium|high|xhigh|max|ultra)`/)?.[1];
      expect(effort).toBeTruthy();
      expect(routerRow?.match(/\b(low|medium|high|xhigh|max|ultra) by default\b/)?.[1]).toBe(effort);
    });

    it("keeps the router's fast-tier prohibition (the fleet skill forbids fast tier)", (context) => {
      requireExportedPath(context, BOOTSTRAP_SKILL, CODEX_FLEET_SKILL);
      expect(codexFleet).toMatch(/do NOT pass `service_tier="fast"`/);
      expect(routerRow).toMatch(/no fast tier/i);
    });

    it("carries a freshness stamp naming its authority", (context) => {
      requireExportedPath(context, BOOTSTRAP_SKILL);
      expect(canonical).toMatch(/^_Verified against: \d{4}-\d{2}-\d{2}\./m);
      expect(canonical).toMatch(/Authority: /);
    });

    it("the bundled mirror carries the same row and stamp", (context) => {
      requireExportedPath(context, BOOTSTRAP_SKILL);
      expect(AGENT_BOOTSTRAP_SKILL).toContain(routerRow!);
      expect(AGENT_BOOTSTRAP_SKILL).toMatch(/_Verified against: \d{4}-\d{2}-\d{2}\./);
    });

    describe("modelTokens (extraction edge cases)", () => {
      it.each([
        ["empty row", "", []],
        ["no model id at all", "| [`x`](../x/SKILL.md) | nothing here. |", []],
        ["repeated id collapses to one", "| a gpt-6-astra and gpt-6-astra |", ["gpt-6-astra"]],
        ["two distinct ids are both reported", "| gpt-6-astra then gpt-5.6-sol |", ["gpt-6-astra", "gpt-5.6-sol"]],
        ["dotted and hyphenated ids survive intact", "| `gpt-5.4-mini` |", ["gpt-5.4-mini"]]
      ])("%s", (_label, row, expected) => {
        expect(modelTokens(row as string)).toEqual(expected);
      });
    });
  });
});

describe("remote Codex skill execution boundary", () => {
  beforeEach((context) => requireExportedPath(context, REMOTE_CODEX_SKILL));
  const remoteSkill = readSkillIfExported(REMOTE_CODEX_SKILL, resolve(skillsRoot, "serai-remote-codex/SKILL.md"));
  const spawns = [...remoteSkill.matchAll(/```bash\n([\s\S]*?)```/g)]
    .map((match) => match[1]!)
    .filter((command) => command.includes("codex exec"));

  it("isolates inherited MCP config and enables hooks on every documented spawn", () => {
    expect(spawns.length).toBeGreaterThan(0);
    for (const command of spawns) {
      expect(command).toContain("--ignore-user-config");
      expect(command).toContain("--enable hooks");
      expect(command).toContain("--dangerously-bypass-hook-trust");
      expect(command).toContain("mcp_servers={}");
    }
  });

  it("uses operator-runbook placeholders instead of machine-specific access details", () => {
    expect(remoteSkill).toContain("operator-private runbook");
    expect(remoteSkill).toContain("<approved-host>");
    expect(remoteSkill).toContain("<remote-repo>");
    expect(remoteSkill).not.toMatch(/\b(?:\d{1,3}\.){3}\d{1,3}\b/);
    expect(remoteSkill).not.toMatch(/~\/\.ssh\/[^\s`]+/);
  });
});

describe("readCanonicalText", () => {
  const dir = mkdtempSync(join(tmpdir(), "serai-canonical-text-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name: string, content: string): string => {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  };
  const crlf = write("crlf.md", "| row |\r\nnext\r\n");
  const lf = write("lf.md", "| row |\nnext\n");

  it("undoes the CRLF checkout on win32, so line splits and byte comparisons see the tree's text", () => {
    expect(readCanonicalText(crlf, "win32")).toBe("| row |\nnext\n");
    expect(readCanonicalText(crlf, "win32").split("\n")[0]).toBe("| row |");
  });

  it.each(["linux", "darwin", "freebsd"] as const)(
    "keeps every byte on %s, so a carriage return in the canonical file still reads as drift",
    (platform) => {
      expect(readCanonicalText(crlf, platform)).toBe("| row |\r\nnext\r\n");
      expect(readCanonicalText(crlf, platform)).not.toBe(readCanonicalText(lf, platform));
    }
  );

  it.each(["win32", "linux", "darwin"] as const)("leaves an LF file untouched on %s", (platform) => {
    expect(readCanonicalText(lf, platform)).toBe("| row |\nnext\n");
  });

  it("keeps a lone carriage return on win32: only the CRLF pair is a checkout artefact", () => {
    expect(readCanonicalText(write("lone.md", "a\rb\n"), "win32")).toBe("a\rb\n");
  });

  it("returns an empty file as the empty string on either platform", () => {
    const empty = write("empty.md", "");
    expect(readCanonicalText(empty, "win32")).toBe("");
    expect(readCanonicalText(empty, "linux")).toBe("");
  });

  it("defaults to the host platform", () => {
    expect(readCanonicalText(crlf)).toBe(readCanonicalText(crlf, process.platform));
  });

  it("throws for a missing file instead of comparing against nothing", () => {
    expect(() => readCanonicalText(join(dir, "absent.md"))).toThrow(/ENOENT/);
  });
});
