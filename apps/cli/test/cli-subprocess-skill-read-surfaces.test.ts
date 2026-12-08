import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDemoDataset, createSkillCandidate, JsonlHubStore } from "@serai/core";
import { parseJson, runHub } from "./cli-subprocess-helpers.js";

const roots: string[] = [];
const QUERY = "surface-contract-fixture";
const VISIBLE_ID = "skill_surface_contract_visible";

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "serai-skill-read-surfaces-"));
  roots.push(root);
  const home = join(root, "home");
  mkdirSync(home);
  const storePath = join(root, "store.jsonl");
  const store = new JsonlHubStore(createDemoDataset(), storePath);
  for (const [id, workspaceId, projectId, status] of [
    [VISIBLE_ID, "ws_demo", "proj_serai", "active"],
    ["skill_surface_contract_other_project", "ws_demo", "proj_other", "active"],
    ["skill_surface_contract_other_workspace", "ws_other", "proj_serai", "active"],
    ["skill_surface_contract_unpublished", "ws_demo", "proj_serai", "candidate"]
  ] as const) {
    store.appendSkillCandidate(createSkillCandidate({
      id, workspaceId, projectId, status,
      name: `${QUERY}-${id}`,
      description: `Read surface regression for ${QUERY}.`,
      triggerReason: QUERY,
      draftContent: `# ${QUERY}\n\n${id}`
    }));
  }
  return {
    home,
    storePath,
    env: { HOME: home, SERAI_STORE_PATH: storePath },
    flags: ["--actor", "agent_codex", "--homeDir", home, "--json"]
  };
}

describe("skill reads accept agent surfaces independently of import surfaces", () => {
  it.each([
    [["skill-list"], "cursor"],
    [["skill", "list"], "cli"],
    [["skill:list"], "chatgpt-desktop"],
    [["skill-find"], "cursor"],
    [["skill", "find"], "cli"],
    [["skill:find"], "claude-desktop"]
  ] as const)("reads %j on %s without broadening hub visibility", async (command, surface) => {
    const { storePath, env, flags } = fixture();
    const before = readFileSync(storePath, "utf8");
    const result = await runHub([...command, "--query", QUERY, "--surface", surface, ...flags], env);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    const payload = parseJson(result.stdout) as { skills: Array<{ id: string }> };
    expect(payload.skills.map((skill) => skill.id)).toEqual([VISIBLE_ID]);
    expect(readFileSync(storePath, "utf8")).toBe(before);
  });

  it.each([
    [["skill-get"], "cursor"],
    [["skill", "get"], "cli"],
    [["skill:get"], "chatgpt-desktop"]
  ] as const)("loads %j on %s", async (command, surface) => {
    const { env, flags } = fixture();
    const result = await runHub([...command, "--skillId", VISIBLE_ID, "--surface", surface, ...flags], env);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(parseJson(result.stdout)).toMatchObject({ skill: { id: VISIBLE_ID, sourceOfTruth: "hub-store" } });
  });

  it("keeps import-surface root selection and the existing all-root read fallback", async () => {
    const { home, env, flags } = fixture();
    for (const [root, name] of [[".agents", "codex-local"], [".claude", "claude-local"]]) {
      const directory = join(home, root!, "skills", name!);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "SKILL.md"), `---\nname: ${name}\ndescription: ${QUERY}\n---\n\n# ${name}\n\n${QUERY}\n`);
    }
    for (const [surface, expected] of [
      ["codex", ["codex-local"]],
      ["claude-code", ["claude-local"]],
      ["cursor", ["claude-local", "codex-local"]]
    ] as const) {
      const result = await runHub(["skill-list", "--query", QUERY, "--surface", surface, ...flags], env);
      expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
      const payload = parseJson(result.stdout) as { skills: Array<{ slug: string; sourceOfTruth: string }> };
      expect(payload.skills.filter((skill) => skill.sourceOfTruth === "local-file").map((skill) => skill.slug).sort())
        .toEqual(expected);
    }
  });

  it("still refuses an unknown agent surface and a non-import sync surface", async () => {
    const { env, flags } = fixture();
    const unknown = await runHub(["skill-list", "--surface", "not-a-surface", ...flags], env);
    expect(unknown.code).not.toBe(0);
    expect(parseJson(unknown.stdout)).toMatchObject({ error: { message: expect.stringContaining("Unknown surface") } });
    const sync = await runHub(["skill", "sync", "--surface", "cursor", ...flags], env);
    expect(sync.code).not.toBe(0);
    expect(parseJson(sync.stdout)).toMatchObject({ error: { message: expect.stringContaining("Unsupported skill sync surface") } });
  });
});
