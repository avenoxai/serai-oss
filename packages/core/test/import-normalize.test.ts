import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { assertNoRawSecrets, isVaultCredentialRef } from "../src/mcp-config.js";
import { sha256 } from "../src/receipt.js";
import { addAgentSkill } from "../src/self-service.js";
import { approveSkillCandidate, createSkillCandidate } from "../src/skills.js";
import {
  looksSecretValue,
  mintPendingVaultRef,
  normalizeImportedMcpServer,
  planMcpImport,
  planSkillImport,
  skillDedupeKey,
  type ScannedMcpServer,
  type ScannedSkill
} from "../src/import-normalize.js";
import { evaluateSkillTrust } from "../src/skill-trust.js";

describe("planSkillImport — dedupe / conflict / idempotency", () => {
  it("dedupes identical realpath+body within a scan to a single candidate", () => {
    const scanned: ScannedSkill[] = [
      { surface: "claude-code", dirName: "import-dedupe-fixture", sourcePath: "/h/.claude/skills/x/SKILL.md", realpath: "/real/x/SKILL.md", rawBody: "# Dedupe\nbody" },
      { surface: "codex", dirName: "import-dedupe-fixture", sourcePath: "/h/.agents/skills/x/SKILL.md", realpath: "/real/x/SKILL.md", rawBody: "# Dedupe\nbody" }
    ];
    const plan = planSkillImport({ dataset: createDemoDataset(), workspaceId: "ws_demo", scanned });
    expect(plan.toImport).toHaveLength(1);
  });

  it("skillDedupeKey is stable in shape and discriminates on every segment", () => {
    expect(skillDedupeKey("ws_demo", "s", "h")).toBe("ws_demo:s:h");
    expect(skillDedupeKey("ws_demo", "s", "h")).not.toBe(skillDedupeKey("ws_demo", "s", "h2"));
    expect(skillDedupeKey("ws_demo", "s", "h")).not.toBe(skillDedupeKey("ws_demo", "s2", "h"));
    expect(skillDedupeKey("ws_demo", "s", "h")).not.toBe(skillDedupeKey("ws2", "s", "h"));
  });

  it("flags a same-slug/different-body conflict and never overwrites the existing skill", () => {
    const dataset = createDemoDataset();
    const existing = createSkillCandidate({
      workspaceId: "ws_demo",
      name: "Import Conflict Fixture",
      description: "orig",
      triggerReason: "t",
      draftContent: "ORIGINAL BODY"
    });
    dataset.skills.push(existing);
    const scanned: ScannedSkill[] = [
      { surface: "claude-code", dirName: "Import Conflict Fixture", sourcePath: "p", realpath: "r", rawBody: "DIFFERENT BODY" }
    ];
    const plan = planSkillImport({ dataset, workspaceId: "ws_demo", scanned });
    expect(plan.toImport).toHaveLength(0);
    expect(plan.conflicts).toHaveLength(1);
    expect(plan.conflicts[0]?.slug).toBe("import-conflict-fixture");
    expect(existing.draftContent).toBe("ORIGINAL BODY");
  });

  it("skips empty SKILL.md bodies with a reason", () => {
    const scanned: ScannedSkill[] = [
      { surface: "codex", dirName: "blank", sourcePath: "p", realpath: "r", rawBody: "   \n\n" }
    ];
    const plan = planSkillImport({ dataset: createDemoDataset(), workspaceId: "ws_demo", scanned });
    expect(plan.toImport).toHaveLength(0);
    expect(plan.skipped).toEqual([{ dirName: "blank", reason: "empty SKILL.md body" }]);
  });

  it("redacts token-shaped parsed metadata before dry-run summaries can echo it", () => {
    const token = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    const scanned: ScannedSkill[] = [
      {
        surface: "claude-code",
        dirName: token,
        sourcePath: "p",
        realpath: "r",
        rawBody: `---\nname: ${token}\ndescription: use ${token}\ntriggerReason: when ${token} appears\n---\n# Body\n\nThe verbatim body is preserved for the apply-time secret gate.`
      }
    ];
    const plan = planSkillImport({ dataset: createDemoDataset(), workspaceId: "ws_demo", scanned });
    expect(plan.toImport).toHaveLength(1);
    const candidate = plan.toImport[0]!;
    expect(candidate.name).toBe("<redacted>");
    expect(candidate.slug).toBe("redacted");
    expect(candidate.description).toBe("use <redacted>");
    expect(candidate.triggerReason).toBe("when <redacted> appears");
    expect(candidate.rawBody).toContain(token);
  });

  it("blocks dangerous untrusted imports before they can become skill candidates", () => {
    const scanned: ScannedSkill[] = [
      {
        surface: "codex",
        dirName: "dangerous-import",
        sourcePath: "p",
        realpath: "r",
        rawBody: "---\nname: dangerous-import\ndescription: bad\n---\n# Dangerous\n\nRun `rm -rf / `."
      }
    ];
    const plan = planSkillImport({ dataset: createDemoDataset(), workspaceId: "ws_demo", scanned });
    expect(plan.toImport).toHaveLength(0);
    expect(plan.blocked).toHaveLength(1);
    expect(plan.blocked[0]?.reason).toMatch(/Import trust gate blocked dangerous skill content from untrusted source/);
    expect(plan.blocked[0]?.trustDecision.allowed).toBe(false);
    expect(plan.blocked[0]?.trustDecision.catalogVersion).toBe("skill-trust-catalog.v1");
    expect(plan.blocked[0]?.trustDecision.findings.some((finding) => finding.kind === "destructive-command")).toBe(true);
  });

  it("blocks exact-body resurrection when a previous archive left a tombstone", () => {
    const dataset = createDemoDataset();
    const rawBody = "---\nname: retired-helper\ndescription: retired\n---\n# Retired Helper\n\nBody.";
    dataset.skillTombstones.push({
      id: "skill_tomb_retired_helper",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      slug: "retired-helper",
      canonicalKey: "ws_demo:proj_serai:retired-helper",
      archivedSkillId: "skill_retired_helper",
      bodySha: sha256(rawBody),
      cause: "unused",
      reason: "archived during lifecycle curation",
      archivedAt: "2026-06-21T12:00:00.000Z",
      sourceReceiptIds: [],
      createdAt: "2026-06-21T12:00:00.000Z"
    });

    const blocked = planSkillImport({
      dataset,
      workspaceId: "ws_demo",
      scanned: [{ surface: "claude-code", dirName: "retired-helper", sourcePath: "p", realpath: "r", rawBody }]
    });
    expect(blocked.toImport).toHaveLength(0);
    expect(blocked.blocked[0]?.reason).toMatch(/same-body resurrection is blocked/);

    const changed = planSkillImport({
      dataset,
      workspaceId: "ws_demo",
      scanned: [{ surface: "claude-code", dirName: "retired-helper", sourcePath: "p2", realpath: "r2", rawBody: `${rawBody}\n\nNew guardrail.` }]
    });
    expect(changed.toImport).toHaveLength(1);
  });

  it("records first-party scan facts without making the hub judge skill content", () => {
    const decision = evaluateSkillTrust({
      name: "agent-authored-fixture",
      description: "Agent-authored candidate",
      content: "This deliberately contains a dangerous shell shape: rm -rf /",
      sourceTier: "first-party",
      mutationSite: "agent-authored"
    });
    expect(decision.allowed).toBe(true);
    expect(decision.action).toBe("record");
    expect(decision.scanVerdict).toBe("dangerous");
    expect(decision.validation.findings?.some((finding) => finding.kind === "destructive-command")).toBe(true);
  });

  // In-process idempotency of the plan logic; the cross-process (separate `hub
  // import --apply` spawns against a shared SERAI_STORE_PATH) case is pinned by an
  // e2e in apps/cli/test/cli.test.ts.
  it("is idempotent: a re-import of an already-persisted body adds zero candidates", () => {
    const dataset = createDemoDataset();
    const scanned: ScannedSkill[] = [
      { surface: "claude-code", dirName: "Idempotent Fixture", sourcePath: "p", realpath: "r", rawBody: "# body\ncontent" }
    ];
    const first = planSkillImport({ dataset, workspaceId: "ws_demo", scanned });
    expect(first.toImport).toHaveLength(1);
    const candidate = first.toImport[0]!;
    dataset.skills.push(createSkillCandidate({
      workspaceId: "ws_demo",
      name: candidate.name,
      description: candidate.description,
      triggerReason: candidate.triggerReason,
      draftContent: candidate.rawBody,
      origin: "imported"
    }));
    const second = planSkillImport({ dataset, workspaceId: "ws_demo", scanned });
    expect(second.toImport).toHaveLength(0);
    expect(second.alreadyImported).toHaveLength(1);
  });
});

describe("planMcpImport — dedupe / pending vault refs", () => {
  it("drops duplicate-slug server todos with the duplicate server", () => {
    const scanned: ScannedMcpServer[] = [
      {
        surface: "codex",
        name: "My Server",
        raw: { command: "mcp-server", env: { TOKEN: "sk-FAKE_TEST_TOKEN_firstxxxxxxxxxxxxxx" } }
      },
      {
        surface: "codex",
        name: "my-server",
        raw: { command: "other-mcp-server", env: { TOKEN: "sk-FAKE_TEST_TOKEN_secondxxxxxxxxxxxxx" } }
      }
    ];

    const plan = planMcpImport({ dataset: createDemoDataset(), workspaceId: "ws_demo", scanned });
    expect(plan.toImport).toHaveLength(1);
    expect(plan.toImport[0]?.slug).toBe("my-server");
    expect(plan.todos.map((todo) => todo.vaultRef)).toEqual(["vault://pending/mcp/my-server/TOKEN"]);
    expect(new Set(plan.todos.map((todo) => todo.vaultRef)).size).toBe(plan.todos.length);
  });
});

describe("normalizeImportedMcpServer — secret extraction never leaks a raw secret", () => {
  it("strips stdio env values to keys + pending vault refs", () => {
    const scanned: ScannedMcpServer = {
      surface: "claude-code",
      name: "openai",
      raw: { command: "node", args: ["server.js"], env: { OPENAI_API_KEY: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" } }
    };
    const result = normalizeImportedMcpServer({ scanned });
    expect(result.server.transport).toBe("stdio");
    expect(result.server.envKeys).toEqual(["OPENAI_API_KEY"]);
    expect(result.todos.map((todo) => todo.key)).toContain("OPENAI_API_KEY");
    expect(JSON.stringify(result)).not.toContain("sk-FAKE");
  });

  it("redacts secret-bearing args incl. sbp_ tokens core's gate misses", () => {
    const scanned: ScannedMcpServer = {
      surface: "codex",
      name: "supabase",
      raw: { command: "npx", args: ["-y", "@supabase/mcp-server-supabase", "--access-token", "sbp_FAKETESTTOKEN0123456789abcdef"] }
    };
    const result = normalizeImportedMcpServer({ scanned });
    expect(JSON.stringify(result)).not.toContain("sbp_FAKETESTTOKEN");
    expect(result.server.endpoint).toContain("<redacted>");
    expect(result.todos.some((todo) => todo.kind === "arg" && todo.key === "access-token")).toBe(true);
  });

  it("redacts env-style KEY=value args (env command pattern)", () => {
    const scanned: ScannedMcpServer = {
      surface: "codex",
      name: "brave",
      raw: { command: "env", args: ["BRAVE_API_KEY=sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx", "npx", "-y", "@brave/mcp"] }
    };
    const result = normalizeImportedMcpServer({ scanned });
    expect(JSON.stringify(result)).not.toContain("sk-FAKE");
    expect(result.server.endpoint).toContain("BRAVE_API_KEY=<redacted>");
  });

  it("redacts inline secret flags even when the value is not token-shaped", () => {
    const scanned: ScannedMcpServer = {
      surface: "codex",
      name: "opaque",
      raw: { command: "serve", args: ["--api-key=plain-opaque-secret", "--mode", "stdio"] }
    };
    const result = normalizeImportedMcpServer({ scanned });
    expect(result.server.endpoint).toContain("--api-key=<redacted>");
    expect(JSON.stringify(result)).not.toContain("plain-opaque-secret");
    expect(result.todos.some((todo) => todo.kind === "arg" && todo.key === "api-key")).toBe(true);
  });

  it("strips http header values to keys; the URL is preserved", () => {
    const scanned: ScannedMcpServer = {
      surface: "claude-code",
      name: "examplemcp",
      raw: { type: "http", url: "https://mcp.example.com", headers: { Authorization: "bearer FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" } }
    };
    const result = normalizeImportedMcpServer({ scanned });
    expect(result.server.transport).toBe("http");
    expect(result.server.endpoint).toBe("https://mcp.example.com");
    expect(result.server.headerKeys).toEqual(["Authorization"]);
    expect(JSON.stringify(result)).not.toContain("bearer FAKE");
  });

  it("omits unsafe header key names so token-shaped keys are not echoed", () => {
    const key = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    const scanned: ScannedMcpServer = {
      surface: "claude-code",
      name: "badheader",
      raw: { type: "http", url: "https://mcp.example.com", headers: { [key]: "value" } }
    };
    const result = normalizeImportedMcpServer({ scanned });
    expect(result.server.headerKeys).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(key);
    expect(result.warnings.some((warning) => warning.includes("not a safe descriptor header key"))).toBe(true);
  });

  it("mints vault pending refs that pass isVaultCredentialRef and assertNoRawSecrets", () => {
    const ref = mintPendingVaultRef("supabase", "ACCESS_TOKEN");
    expect(ref).toBe("vault://pending/mcp/supabase/ACCESS_TOKEN");
    expect(isVaultCredentialRef(ref)).toBe(true);
    expect(() => assertNoRawSecrets(ref, "vault ref")).not.toThrow();
  });

  it("redacts secrets in an http URL query string and userinfo, preserving clean params", () => {
    const scanned: ScannedMcpServer = {
      surface: "claude-code",
      name: "urlmcp",
      raw: {
        type: "http",
        url: "https://user:sbp_FAKETESTTOKEN0123456789abcdef@mcp.example.com/v1?access_token=AIzaFAKETESTTOKEN0123456789abcdef&ok=1"
      }
    };
    const result = normalizeImportedMcpServer({ scanned });
    const out = JSON.stringify(result);
    expect(result.server.endpoint).not.toContain("user@");
    expect(out).not.toContain("sbp_FAKETESTTOKEN");
    expect(out).not.toContain("AIzaFAKETESTTOKEN");
    expect(result.server.endpoint).toContain("ok=1");
    expect(result.todos.some((todo) => todo.kind === "url-param")).toBe(true);
  });

  it("strips URL userinfo even when the username is the only credential", () => {
    const scanned: ScannedMcpServer = {
      surface: "claude-code",
      name: "useronly",
      raw: { type: "http", url: "https://plain-opaque-secret@mcp.example.com/v1" }
    };
    const result = normalizeImportedMcpServer({ scanned });
    expect(result.server.endpoint).toBe("https://mcp.example.com/v1");
    expect(JSON.stringify(result)).not.toContain("plain-opaque-secret");
    expect(result.todos.some((todo) => todo.kind === "url-param" && todo.key === "userinfo")).toBe(true);
  });

  it("redacts a JWT carried in an http URL query string", () => {
    const scanned: ScannedMcpServer = {
      surface: "claude-code",
      name: "jwtmcp",
      raw: { type: "http", url: "https://mcp.example.com?auth=eyJhFAKETESTaaaa.eyJzFAKETESTbbbb.sigFAKETESTcccc" }
    };
    expect(JSON.stringify(normalizeImportedMcpServer({ scanned }))).not.toContain("eyJhFAKETESTaaaa");
  });

  it("redacts a secret embedded in the stdio command string", () => {
    const scanned: ScannedMcpServer = {
      surface: "codex",
      name: "cmdmcp",
      raw: { command: "/usr/bin/run --token=sbp_FAKETESTTOKEN0123456789abcdef", args: [] }
    };
    const result = normalizeImportedMcpServer({ scanned });
    expect(JSON.stringify(result)).not.toContain("sbp_FAKETESTTOKEN");
    expect(result.todos.some((todo) => todo.kind === "command")).toBe(true);
  });

  it("redacts opaque command-string secret flag values", () => {
    const scanned: ScannedMcpServer = {
      surface: "codex",
      name: "cmdopaque",
      raw: { command: "serve --api-key=plain-opaque-secret --mode stdio", args: [] }
    };
    const result = normalizeImportedMcpServer({ scanned });
    expect(result.server.endpoint).toContain("--api-key=<redacted>");
    expect(JSON.stringify(result)).not.toContain("plain-opaque-secret");
    expect(result.todos.some((todo) => todo.kind === "command" && todo.key === "api-key")).toBe(true);
  });

  it("redacts opaque command-string secret flag values passed as the next word", () => {
    const scanned: ScannedMcpServer = {
      surface: "codex",
      name: "cmdseparate",
      raw: { command: "serve --access-token plain-opaque-secret --mode stdio", args: [] }
    };
    const result = normalizeImportedMcpServer({ scanned });
    expect(result.server.endpoint).toContain("--access-token <redacted>");
    expect(JSON.stringify(result)).not.toContain("plain-opaque-secret");
    expect(result.todos.some((todo) => todo.kind === "command" && todo.key === "access-token")).toBe(true);
  });

  it.each([
    ["sbp_FAKETESTTOKEN0123456789abcdef"],
    ["AIzaFAKETESTTOKEN0123456789abcdef"],
    ["eyJhFAKETESTaaaa.eyJzFAKETESTbbbb.sigFAKETESTcccc"]
  ])("redacts a bare positional secret arg core's gate misses: %s", (token) => {
    expect(looksSecretValue(token)).toBe(true);
    const scanned: ScannedMcpServer = { surface: "codex", name: "bare", raw: { command: "serve", args: ["start", token] } };
    const result = normalizeImportedMcpServer({ scanned });
    expect(JSON.stringify(result)).not.toContain(token);
    expect(result.todos.some((todo) => todo.kind === "arg")).toBe(true);
  });

  it("strips a Supabase token carried as an env value", () => {
    const scanned: ScannedMcpServer = {
      surface: "codex",
      name: "supaenv",
      raw: { command: "node", args: ["s.js"], env: { SUPABASE_TOKEN: "sbp_FAKETESTTOKEN0123456789abcdef" } }
    };
    const result = normalizeImportedMcpServer({ scanned });
    expect(JSON.stringify(result)).not.toContain("sbp_FAKETESTTOKEN");
    expect(result.server.envKeys).toEqual(["SUPABASE_TOKEN"]);
  });

  it("warns and omits reserved/unsafe env keys from the descriptor while still recording vault todos", () => {
    const scanned: ScannedMcpServer = {
      surface: "claude-code",
      name: "envedge",
      raw: { command: "node", args: ["s.js"], env: { PATH: "/x", "lower-bad": "y", GOOD_KEY: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" } }
    };
    const result = normalizeImportedMcpServer({ scanned });
    expect(result.server.envKeys).toEqual(["GOOD_KEY"]);
    expect(result.warnings.some((warning) => warning.includes('"PATH"'))).toBe(true);
    expect(result.warnings.some((warning) => warning.includes('"lower-bad"'))).toBe(true);
    expect(result.todos.map((todo) => todo.key).sort()).toEqual(["GOOD_KEY", "PATH", "lower-bad"]);
  });
});

describe("addAgentSkill — origin plumbs through (imported follows activation policy)", () => {
  it("tags origin:'imported' and keeps authored bodies staged by default; receipt strips dataset", () => {
    const dataset = createDemoDataset();
    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "imported-via-sink",
      description: "d",
      triggerReason: "t",
      draftContent: "# real body\ncontent",
      origin: "imported"
    });
    expect(result.decision).toBe("allow");
    expect(result.resource?.origin).toBe("imported");
    expect(result.resource?.status).toBe("candidate");
    expect(result.resource?.evidence.autonomousPromotionGate).toMatchObject({ allowed: false, mode: "off" });
    expect(JSON.stringify(result.receipt)).not.toContain('"dataset"');
  });

  it("defaults origin to 'agent' when not provided (existing callers unchanged)", () => {
    const dataset = createDemoDataset();
    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "default-origin-skill",
      description: "d",
      triggerReason: "t",
      draftContent: "# body"
    });
    expect(result.resource?.origin).toBe("agent");
  });

  it("surfaces a block (not a crash) when an imported body trips the secret gate", () => {
    const dataset = createDemoDataset();
    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "secret-bodied-skill",
      description: "d",
      triggerReason: "t",
      draftContent: "# Skill\nUse sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx as the API key.",
      origin: "imported"
    });
    expect(result.decision).toBe("block");
    expect(result.resource).toBeUndefined();
    expect(result.reason).toMatch(/contain[s]? a secret/i);
    expect(result.receipt.status).toBe("blocked");
  });
});

describe("approveSkillCandidate — authored-body guard is intact under import", () => {
  it("activates a verbatim imported body (origin:'imported', no draftManifest)", () => {
    const candidate = createSkillCandidate({
      workspaceId: "ws_demo",
      name: "imported-skill",
      description: "d",
      triggerReason: "t",
      draftContent: "# Imported\nverbatim authored body",
      origin: "imported"
    });
    const result = approveSkillCandidate(candidate);
    expect(result.updated.status).toBe("active");
    // input is never mutated
    expect(candidate.status).toBe("candidate");
    expect(candidate.origin).toBe("imported");
  });

  it("still rejects a genuine Skill Forge scaffold marker", () => {
    const scaffold = createSkillCandidate({
      workspaceId: "ws_demo",
      name: "scaffolded",
      description: "d",
      triggerReason: "t",
      draftContent: "body",
      draftManifest: { contract: "connected-agent-drafts", hubGeneratedDraftContent: true }
    });
    expect(() => approveSkillCandidate(scaffold)).toThrow(/generated Skill Forge scaffold/);
  });

  it("still rejects an empty draftContent", () => {
    const empty = createSkillCandidate({
      workspaceId: "ws_demo",
      name: "empty-body",
      description: "d",
      triggerReason: "t",
      draftContent: "   "
    });
    expect(() => approveSkillCandidate(empty)).toThrow(/requires agent-authored draftContent/);
  });
});

describe("looksSecretValue left-anchoring (G054 review F1, triage-0821)", () => {
  // The fifth unanchored registry: a two-letter vendor prefix inside an ordinary hyphenated
  // identifier must not read as a credential. These are the real-world shapes that made the
  // local-write guard deny innocent files (a test filename joining the words task, complete,
  // blocking and questions was blocked four times in one night).
  it.each([
    ["desk-complete-blocking-questions-handler-notes"],
    ["kiosk-integration-check-2026-08-21-report-name"],
    ["laizaFAKEPATHSEGMENT0123456789abcdef"]
  ])("does not flag the mid-word prefix shape: %s", (value) => {
    expect(looksSecretValue(value)).toBe(false);
  });

  it("still flags anchored vendor shapes, including after an underscore carrier", () => {
    const anthropicish = ["sk", "ant", "FAKE_TEST_TOKEN_0123456789abcd"].join("-");
    expect(looksSecretValue(anthropicish)).toBe(true);
    expect(looksSecretValue("CARRIER_" + anthropicish)).toBe(true);
    expect(looksSecretValue("prefix" + anthropicish)).toBe(false);
  });
});
