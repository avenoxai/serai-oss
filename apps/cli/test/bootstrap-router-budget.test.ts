import { readFileSync, existsSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../.agents/skills/serai-agent-bootstrap");

describe("bootstrap router shipping contract", () => {
  it("keeps the body within 5,000 UTF-8 bytes/4 tokens and preserves all 17 domain routes", () => {
    const source = readFileSync(resolve(root, "SKILL.md"), "utf8");
    const body = source.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
    expect(Math.ceil(Buffer.byteLength(body, "utf8") / 4)).toBeLessThanOrEqual(5_000);
    const table = body.split("## Sub-skills (load on demand)")[1]?.split("## ")[0] ?? "";
    const routes = [...table.matchAll(/\]\((\.\.\/serai-[^)]*\/SKILL\.md)\)/g)];
    expect(new Set(routes.map((match) => match[1])).size).toBe(17);
    for (const [, target] of routes) expect(existsSync(resolve(root, target!)), target).toBe(true);
    expect(body).toContain("bootstrap=complete");
    expect(body).toContain("no_session_scope");
    expect(body).toContain("no_skill_reason");
    expect(body).toContain('hub hook-stop --surface <surface> --noSkillReason "..."');
  });

  it("uses resolvable links for every carved reference", () => {
    const body = readFileSync(resolve(root, "SKILL.md"), "utf8");
    const links = [...body.matchAll(/\]\((references\/[^)#]+)(?:#[^)]*)?\)/g)];
    expect(links.length).toBeGreaterThanOrEqual(4);
    for (const [, target] of links) expect(existsSync(resolve(root, target!)), target).toBe(true);
  });
});

/**
 * autoskill-0912 W2-C — the agent-facing doctrine must stop teaching the ceremony the hub no
 * longer needs. Every string below was measured, live, as a thing an agent copied and then
 * either paid for in tokens (the ~300-character outcomes array), hit an error with
 * (`skill-apply` throws `no prior load` on the native-load path), or passed redundantly
 * (scope flags a bound repository resolves itself — and the shell preamble to produce them was
 * itself a documented footgun). An id in an example is an id a future agent believes is required.
 */
describe("agent-facing doctrine carries no ceremony (L3 §5)", () => {
  const skillsRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../.agents/skills");
  const docs = {
    router: resolve(skillsRoot, "serai-agent-bootstrap/SKILL.md"),
    sessionContract: resolve(skillsRoot, "serai-agent-bootstrap/references/session-contract-details.md"),
    hubProtocol: resolve(skillsRoot, "serai-agent-bootstrap/references/hub-protocol.md"),
    forge: resolve(skillsRoot, "serai-skill-forge/SKILL.md"),
    claudeMd: resolve(dirname(fileURLToPath(import.meta.url)), "../../../CLAUDE.md")
  } as const;

  it("every doctrine file this guard names exists, so it cannot pass vacuously", () => {
    for (const [name, path] of Object.entries(docs)) {
      expect(existsSync(path), `${name} (${path})`).toBe(true);
    }
  });

  /** Anywhere in the file: these never have an honest use in agent-facing doctrine. */
  const forbiddenAnywhere = [
    ["a prefilled outcomes JSON array", /--skillOutcomes\s*'\[/],
    ["the skill-apply id ceremony", /skill-apply --skillId/],
    // `--no-skill` is not a flag; `--no-skill-import` IS one, so the typo is a hyphen-segment away
    // from a live unrelated opt-out. The real flag is `--noSkillReason`.
    ["a --no-skill flag that does not exist", /--no-skill(?![a-z-])/]
  ] as const;

  /**
   * Inside `hub …` command strings only. `scripts/create-serai-skill.mjs` is a different program
   * whose scope arguments are genuinely required, so the whole-file form would be a false positive.
   */
  const forbiddenInHubCommands = [
    ["a redundant workspace flag", /--workspace\s+<?workspaceId>?/],
    ["a redundant project flag", /--project\s+<?projectId>?/],
    ["a redundant actor flag", /--actor\s+<?actorId>?/]
  ] as const;

  /**
   * Every `hub …` command in the file, with backslash continuations folded onto one line FIRST.
   *
   * Round 1 of this lane matched the `hub ...` text up to a newline, which stops at the newline — so
   * a scope flag on a CONTINUATION line of a backslash-continued `hub skill-forge` block was
   * invisible, and that multi-line shape is the dominant form in exactly the files this guard exists
   * to protect. Proven by the poisoned-copy case below.
   */
  const hubCommandsIn = (text: string): string =>
    [...text.replace(/\\\r?\n\s*/g, " ").matchAll(/hub\s[^\n`]*/g)].map((match) => match[0]).join("\n");

  // A guard that cannot see the shape it guards certifies nothing. This is the exact poisoned copy
  // the round-1 regex passed green.
  it("sees a scope flag on a backslash continuation line", () => {
    const poisoned = `${readFileSync(docs.forge, "utf8")}\n\n\`\`\`bash\nhub skill-forge \\\n  --workspace <workspaceId> \\\n  --json\n\`\`\`\n`;
    expect(hubCommandsIn(poisoned)).toMatch(/--workspace\s+<?workspaceId>?/);
    // Control: the real file is clean, so the match above came from the poison and not the file.
    expect(hubCommandsIn(readFileSync(docs.forge, "utf8"))).not.toMatch(/--workspace\s+<?workspaceId>?/);
  });

  it("the guard's own patterns match the exact strings the doctrine used to carry", () => {
    const legacy = [
      `hub hook-stop --json --session <id> --skillOutcomes '[{"slug":"serai-agent-bootstrap","outcome":"helped"}]'`,
      "hub skill-apply --skillId <skillId> --session <sessionId> --receiptId <work receipt id> --json",
      "hub session-start --workspace <workspaceId> --project <projectId> --actor <actorId> --json",
      'hub skill forge --no-skill "one-off scoped work, nothing reusable"'
    ].join("\n");
    for (const [, pattern] of forbiddenAnywhere) expect(legacy).toMatch(pattern);
    for (const [, pattern] of forbiddenInHubCommands) expect(hubCommandsIn(legacy)).toMatch(pattern);
  });

  for (const [label, pattern] of forbiddenAnywhere) {
    it.each(Object.entries(docs))(`%s carries no ${label}`, (_name, path) => {
      expect(readFileSync(path, "utf8")).not.toMatch(pattern);
    });
  }

  for (const [label, pattern] of forbiddenInHubCommands) {
    it.each(Object.entries(docs))(`%s names no ${label} in a hub command`, (_name, path) => {
      expect(hubCommandsIn(readFileSync(path, "utf8"))).not.toMatch(pattern);
    });
  }

  /**
   * The router tells a bound agent that scope flags add nothing; a domain sub-skill that still
   * prints them in every example teaches the opposite, and the agent copies the sub-skill. Same
   * guard, over every sub-skill the router links, so a new route inherits it.
   */
  const routedSubSkills = [
    ...new Set(
      [...readFileSync(docs.router, "utf8").matchAll(/\]\(\.\.\/(serai-[a-z0-9-]+)\/SKILL\.md\)/g)].map(
        (match) => match[1]!
      )
    )
  ];

  const markdownReferencesFor = (slug: string): string[] => {
    const referencesRoot = resolve(skillsRoot, slug, "references");
    if (!existsSync(referencesRoot)) return [];
    const walk = (directory: string): string[] =>
      readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const path = resolve(directory, entry.name);
        if (entry.isDirectory()) return walk(path);
        return entry.isFile() && entry.name.endsWith(".md") ? [path] : [];
      });
    return walk(referencesRoot);
  };

  it("finds every routed sub-skill, so the sub-skill scope guard cannot pass vacuously", () => {
    expect(routedSubSkills.length).toBeGreaterThanOrEqual(17);
    for (const slug of routedSubSkills) expect(existsSync(resolve(skillsRoot, slug, "SKILL.md")), slug).toBe(true);
  });

  it("finds routed sub-skill references, so their scope guard cannot pass vacuously", () => {
    expect(routedSubSkills.flatMap(markdownReferencesFor).length).toBeGreaterThan(0);
  });

  for (const [label, pattern] of forbiddenInHubCommands) {
    it.each(routedSubSkills)(`sub-skill %s names no ${label} in a hub command`, (slug) => {
      const paths = [resolve(skillsRoot, slug, "SKILL.md"), ...markdownReferencesFor(slug)];
      for (const path of paths) expect(hubCommandsIn(readFileSync(path, "utf8")), path).not.toMatch(pattern);
    });
  }

  it("the router and CLAUDE.md drop the WORKSPACE_ID shell preamble and its gotcha", () => {
    for (const path of [docs.router, docs.claudeMd, docs.sessionContract]) {
      const text = readFileSync(path, "utf8");
      expect(text, path).not.toContain('WORKSPACE_ID=$(node -p');
      expect(text, path).not.toContain('WORKSPACE_ID="$(node -p');
      expect(text, path).not.toMatch(/prefix assignments don't affect same-line/);
    }
  });

  it("states the closeout contract as an observation the agent may correct", () => {
    for (const path of [docs.router, docs.forge, docs.sessionContract, docs.claudeMd]) {
      const text = readFileSync(path, "utf8");
      expect(text, path).toMatch(/hub skill rate <slug>/);
      expect(text, path).toMatch(/misled/);
    }
    // `helped` is never inferred, and both the router and the forge skill say so out loud.
    for (const path of [docs.router, docs.forge]) {
      expect(readFileSync(path, "utf8"), path).toMatch(/`helped` is (never inferred|not yours)/);
    }
  });

  // The rendered Stop line is doctrine the agent reads without opening a file, so it gets the same
  // treatment: every flag it names must be a real, declared CLI flag.
  it("the rendered correction line names only declared CLI flags", () => {
    const source = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../../../packages/core/src/skill-closeout-enforcement.ts"),
      "utf8"
    );
    const line = /export const SKILL_CLOSEOUT_CORRECTION_LINE =\s*\n?\s*'([^']*)'/.exec(source)?.[1];
    expect(line, "correction line constant moved or changed shape").toBeTruthy();
    const cliSource = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../src/index.ts"),
      "utf8"
    );
    const declared = new Set([...cliSource.matchAll(/\b([A-Za-z][A-Za-z0-9_]*)\s*:\s*Flags\./g)].map((match) => match[1]));
    const named = [...line!.matchAll(/--([A-Za-z][A-Za-z0-9_-]*)/g)].map((match) => match[1]!);
    expect(named.length).toBeGreaterThan(0);
    /**
     * The one flag this line names that W2-A's `skill rate` verb adds in the same wave. Listed
     * explicitly rather than waved through: the assertion below fails once it IS declared, which is
     * the prompt to delete this set — so the exception cannot outlive the dependency.
     */
    // W2-A landed `--why` on `hub skill rate` (d87d9eb6a on main), so the exception set is empty;
    // it stays as a set so the next cross-lane flag dependency has a place to be declared.
    const pendingFromW2A = new Set<string>([]);
    for (const flag of pendingFromW2A) {
      expect(declared.has(flag), `--${flag} is declared now — drop it from pendingFromW2A`).toBe(false);
    }
    expect(named.filter((flag) => !declared.has(flag) && !pendingFromW2A.has(flag))).toEqual([]);
    expect(line).not.toContain("helped");
  });

  it("documents how to save a skill body, which no doctrine file used to", () => {
    const forge = readFileSync(docs.forge, "utf8");
    expect(forge).toContain("hub skill save <slug> --contentFile -");
    expect(forge).toContain("hub_skill_save");
    expect(readFileSync(docs.hubProtocol, "utf8")).toContain("hub skill save <slug> --contentFile -");
  });
});
