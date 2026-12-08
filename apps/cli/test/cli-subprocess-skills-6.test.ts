import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createDemoDataset, JsonlHubStore } from "@serai/core";

import { MULTI_COMMAND_TEST_TIMEOUT_MS, parseJson, runHub } from "./cli-subprocess-helpers.js";

const homes: string[] = [];

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), "serai-skill-verb-e2e-"));
  homes.push(home);
  return home;
}

afterAll(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const BODY = [
  "---",
  "name: lane teardown check",
  "description: Tear down a fleet lane worktree only after the push landed.",
  "---",
  "",
  "# Lane teardown",
  "",
  "1. Confirm the push landed.",
  "2. Remove the worktree."
].join("\n");

describe("hub skill — the eight-verb agent surface end to end", () => {
  it("prints the sub-verb index for a bare invocation and proposes nothing", async () => {
    const home = makeHome();
    const result = await runHub(["skill", "--json", "--actor", "agent_codex", "--homeDir", home], { HOME: home });

    expect(result.code).toBe(0);
    const parsed = parseJson(result.stdout) as { verb: string; subcommands: Array<{ name: string }>; hint: string };
    expect(parsed.verb).toBe("skill");
    expect(parsed.subcommands.map((sub) => sub.name)).toEqual([
      "get",
      "save",
      "rate",
      "find",
      "sync",
      "forge",
      "list",
      "doctor"
    ]);
    expect(JSON.stringify(parsed)).not.toContain("agent-generated-skill");
  });

  it("routes `skill find <query>` to discovery instead of the propose path", async () => {
    const home = makeHome();
    // Discovery needs a relevant candidate; demo popularity alone is not a match.
    const skillDir = join(home, ".agents", "skills", "fixture-deploy");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), [
      "---", "name: fixture-deploy", "description: Deploy a fixture service.", "---",
      "", "# Deploy", "", "Verify the fixture service before deploying it."
    ].join("\n"));
    const found = await runHub(["skill", "find", "deploy", "--json", "--actor", "agent_codex", "--homeDir", home], { HOME: home });

    expect(found.code).toBe(0);
    const parsed = parseJson(found.stdout) as { query: string; skills: Array<{ slug: string }> };
    expect(parsed.query).toBe("deploy");
    expect(parsed.skills.length).toBeGreaterThan(0);
    expect(parsed.skills.map((skill) => skill.slug)).toContain("fixture-deploy");
    // The fingerprint of the old trap: a defaulted candidate name in the output of a READ.
    expect(found.stdout).not.toContain("agent-generated-skill");
    expect(found.stdout).not.toContain('"decision"');
  });

  it("returns an empty ranked list for an unmatched query without minting a candidate", async () => {
    const home = makeHome();
    const storePath = join(home, "store.jsonl");
    const seed = createDemoDataset();
    const before = new JsonlHubStore(seed, storePath).snapshot().skills;
    const query = "qzxvplmnonsense";
    const found = await runHub(
      ["skill", "find", query, "--json", "--actor", "agent_codex", "--homeDir", home],
      { HOME: home, SERAI_STORE_PATH: storePath }
    );

    expect(found.code).toBe(0);
    expect(parseJson(found.stdout)).toMatchObject({
      query,
      skills: [],
      semantic: { status: expect.any(String) }
    });
    expect(found.stdout).not.toContain("agent-generated-skill");
    expect(found.stdout).not.toContain('"decision"');
    expect(new JsonlHubStore(seed, storePath).snapshot().skills).toEqual(before);
  });

  it("loads an exact slug and searches a free-text positional", async () => {
    const home = makeHome();
    const loaded = await runHub(
      ["skill", "serai-agent-bootstrap", "--json", "--actor", "agent_codex", "--homeDir", home],
      { HOME: home }
    );
    const searched = await runHub(
      ["skill", "teardown-a-lane-cleanly", "--json", "--actor", "agent_codex", "--homeDir", home],
      { HOME: home }
    );

    expect(loaded.code).toBe(0);
    expect((parseJson(loaded.stdout) as { mode: string }).mode).toBe("load");
    expect(searched.code).toBe(0);
    expect((parseJson(searched.stdout) as { mode: string }).mode).toBe("search");
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it("saves a body read from stdin into the canonical personal root and stamps it", async () => {
    const home = makeHome();
    const result = await runHub(
      [
        "skill",
        "save",
        "lane-teardown-check",
        "--contentFile",
        "-",
        "--triggerReason",
        "Repeated lane teardown mistakes.",
        "--json",
        "--actor",
        "agent_codex",
        "--homeDir",
        home
      ],
      { HOME: home },
      BODY
    );

    expect(result.code).toBe(0);
    const parsed = parseJson(result.stdout) as {
      saved: boolean;
      slug: string;
      stamped: boolean;
      path: string;
      ledger?: { status: string };
    };
    expect(parsed.saved).toBe(true);
    expect(parsed.slug).toBe("lane-teardown-check");
    expect(parsed.stamped).toBe(true);
    expect(parsed.path).toBe(join(home, ".agents", "skills", "lane-teardown-check", "SKILL.md"));
    expect(parsed.ledger?.status).toBe("synced");
    const onDisk = readFileSync(parsed.path, "utf8");
    expect(onDisk).toContain("x-serai:");
    expect(onDisk).toContain('origin: "agent"');
    expect(onDisk).toContain("# Lane teardown");
  });

  it("refuses a reserved sub-verb slug and writes no file", async () => {
    const home = makeHome();
    const result = await runHub(
      [
        "skill",
        "save",
        "find",
        "--content",
        "# Find\n\nBody.",
        "--description",
        "Reserved probe.",
        "--triggerReason",
        "Reserved probe.",
        "--json",
        "--actor",
        "agent_codex",
        "--homeDir",
        home
      ],
      { HOME: home }
    );

    // A refused write is an error envelope, so the process exits non-zero like every other
    // CLI refusal — the payload still carries the machine-readable reason.
    expect(result.code).toBe(1);
    const parsed = parseJson(result.stdout) as { error: { code: string; hint: string } };
    expect(parsed.error.code).toBe("reserved_slug");
    expect(parsed.error.hint).toContain("hub skill get find");
    expect(existsSync(join(home, ".agents", "skills", "find", "SKILL.md"))).toBe(false);
  });

  it("records one outcome through `skill rate` and refuses an unknown outcome", async () => {
    const home = makeHome();
    const rated = await runHub(
      [
        "skill",
        "rate",
        "serai-agent-bootstrap",
        "misled",
        "--why",
        "Named a conductor flag that no longer exists.",
        "--session",
        "session_e2e",
        "--json",
        "--actor",
        "agent_codex",
        "--homeDir",
        home
      ],
      { HOME: home }
    );
    const bad = await runHub(
      ["skill", "rate", "serai-agent-bootstrap", "wat", "--session", "session_e2e", "--json", "--actor", "agent_codex", "--homeDir", home],
      { HOME: home }
    );

    expect(rated.code).toBe(0);
    const parsed = parseJson(rated.stdout) as { recorded: boolean; outcome: string; sessionId: string; applied: unknown[] };
    expect(parsed.recorded).toBe(true);
    expect(parsed.outcome).toBe("misled");
    expect(parsed.sessionId).toBe("session_e2e");
    expect(parsed.applied).toHaveLength(1);
    expect((parseJson(bad.stdout) as { error: { message: string } }).error.message).toMatch(/Unknown skill outcome "wat"/);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it.each([
    ["tomorrow-ish", "2026-10-10 12:00"],
    ["", ""],
    ["2026-02-30T12:00:00Z", "2026-10-10T12:00:00"]
  ])("refuses invalid --now (%j, %j) on `skill rate` and `skill save`", async (rateNow, saveNow) => {
    const home = makeHome();
    const common = ["--json", "--actor", "agent_codex", "--homeDir", home];
    const rated = await runHub(
      ["skill", "rate", "serai-agent-bootstrap", "misled", "--why", "Clock probe.", "--session", "session_e2e", "--now", rateNow, ...common],
      { HOME: home }
    );
    const saved = await runHub(
      ["skill", "save", "clock-probe", "--content", BODY, "--description", "Clock probe.", "--triggerReason", "Clock probe.", "--now", saveNow, ...common],
      { HOME: home }
    );
    const evidence = `rate=${rated.code} save=${saved.code}`;
    expect(rated.code, evidence).toBe(1);
    expect((parseJson(rated.stdout) as { error: { message: string } }).error.message).toMatch(/skill rate --now must be an ISO-8601 instant/);
    expect(saved.code, evidence).toBe(1);
    expect((parseJson(saved.stdout) as { error: { message: string } }).error.message).toMatch(/skill save --now must be an ISO-8601 instant/);
    expect(existsSync(join(home, ".agents", "skills", "clock-probe", "SKILL.md"))).toBe(false);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it("names the sync that registers a locally installed skill, and the rating succeeds after it", async () => {
    const home = makeHome();
    const env = { HOME: home, SERAI_STORE_PATH: join(home, "store.jsonl") };
    const skillDir = join(home, ".claude", "skills", "disk-only-check");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      ["---", "name: disk only check", "description: Exists on disk only.", "---", "", "# Disk only", "", "1. Nothing."].join("\n")
    );
    const rated = await runHub(
      ["skill", "rate", "disk-only-check", "stale", "--why", "Example is out of date.", "--session", "session_e2e", "--surface", "claude-code", "--json", "--actor", "agent_codex", "--homeDir", home],
      env
    );

    const parsed = parseJson(rated.stdout) as { error: { code: string; message: string; hint: string } };
    expect(parsed.error.code).toBe("skill_not_found");
    expect(parsed.error.message).toContain("installed locally");
    expect(parsed.error.message).toContain("not registered with the hub");
    expect(parsed.error.hint).toContain("hub skill sync --apply --surface");
    const synced = await runHub(
      ["skill", "sync", "--apply", "--surface", "claude-code", "--json", "--actor", "agent_codex", "--homeDir", home],
      env
    );
    expect(synced.code).toBe(0);
    const after = await runHub(
      ["skill", "rate", "disk-only-check", "misled", "--why", "x", "--session", "session_e2e", "--surface", "claude-code", "--json", "--actor", "agent_codex", "--homeDir", home],
      env
    );
    expect(after.code).toBe(0);
    expect((parseJson(after.stdout) as { recorded: boolean }).recorded).toBe(true);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  // Maintainer follow-up to #368: `skill rate` runs on every agent surface, while the disk lookup
  // is keyed by import surface. A surface skills cannot be imported from must not turn an unknown
  // slug into an "unsupported skill sync surface" failure.
  it("keeps skill_not_found for an unknown slug on a surface skills cannot be imported from", async () => {
    const home = makeHome();
    const env = { HOME: home, SERAI_STORE_PATH: join(home, "store.jsonl") };
    const skillDir = join(home, ".claude", "skills", "disk-only-check");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      ["---", "name: disk only check", "description: Exists on disk only.", "---", "", "# Disk only", "", "1. Nothing."].join("\n")
    );
    const rate = (slug: string) => runHub(
      ["skill", "rate", slug, "stale", "--why", "x", "--session", "session_e2e", "--surface", "cursor", "--json", "--actor", "agent_codex", "--homeDir", home],
      env
    );

    const unknown = await rate("no-such-skill-anywhere");
    const unknownError = (parseJson(unknown.stdout) as { error: { code: string; message: string; suggestions?: string[] } }).error;
    expect(unknownError.code).toBe("skill_not_found");
    expect(unknownError.message).toMatch(/^No skill matched "no-such-skill-anywhere"\./);
    expect(Array.isArray(unknownError.suggestions)).toBe(true);
    expect(`${unknown.stdout}${unknown.stderr}`).not.toMatch(/Unsupported skill sync surface/);

    const local = await rate("disk-only-check");
    const localError = (parseJson(local.stdout) as { error: { code: string; message: string } }).error;
    expect(localError.code).toBe("skill_not_found");
    expect(localError.message).toBe('Skill "disk-only-check" is installed locally but not registered with the hub, so it cannot be rated yet.');
    // The answer names the skill, never where it lives on this machine.
    expect(local.stdout).not.toContain(home);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  // Maintainer follow-up to #368: the "installed locally but unregistered" answer carried no
  // `suggestions`, unlike the generic not-found one. Both name the nearest rateable (registered) slugs.
  it("gives the installed-locally answer the same suggestions field as the not-found answer", async () => {
    const home = makeHome();
    const env = { HOME: home, SERAI_STORE_PATH: join(home, "store.jsonl") };
    const install = (dir: string, name: string) => {
      const skillDir = join(home, ".claude", "skills", dir);
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, "SKILL.md"), ["---", `name: ${name}`, "description: Exists on disk.", "---", "", "# Skill", "", "1. Nothing."].join("\n"));
    };
    install("registered-neighbour", "registered neighbour");
    const synced = await runHub(["skill", "sync", "--apply", "--surface", "claude-code", "--json", "--actor", "agent_codex", "--homeDir", home], env);
    expect(synced.code).toBe(0);
    install("registered-neighbur", "registered neighbur");
    const rate = (slug: string) => runHub(
      ["skill", "rate", slug, "stale", "--why", "x", "--session", "session_e2e", "--surface", "claude-code", "--json", "--actor", "agent_codex", "--homeDir", home],
      env
    );

    const local = (parseJson((await rate("registered-neighbur")).stdout) as { error: { message: string; suggestions?: string[] } }).error;
    expect(local.message).toContain("installed locally");
    expect(local.suggestions?.[0]).toBe("registered-neighbour");
    expect(local.suggestions?.length).toBeLessThanOrEqual(3);
    const unknown = (parseJson((await rate("registered-neighbor")).stdout) as { error: { message: string; suggestions?: string[] } }).error;
    expect(unknown.message).toMatch(/^No skill matched/);
    expect(unknown.suggestions?.[0]).toBe("registered-neighbour");
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it("refuses an under-specified `add-skill` before any store is touched", async () => {
    const home = makeHome();
    const result = await runHub(["add-skill", "--name", "only-name", "--json", "--actor", "agent_codex", "--homeDir", home], { HOME: home });

    expect(result.code).toBe(1);
    const parsed = parseJson(result.stdout) as { error: { code: string; message: string } };
    expect(parsed.error.code).toBe("invalid_arguments");
    expect(parsed.error.message).toMatch(/add-skill requires --name and --description/);
  });

  it("renders scoped help for the parent verb instead of the global flag dump", async () => {
    const home = makeHome();
    const result = await runHub(["skill", "--help"], { HOME: home });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Usage: hub skill [flags]");
    for (const sub of ["get", "save", "rate", "find", "sync", "forge", "list", "doctor"]) {
      expect(result.stdout).toContain(`  ${sub}  `);
    }
    expect(result.stdout).not.toContain("Flags (hub shares one global flag set");
  });
});
