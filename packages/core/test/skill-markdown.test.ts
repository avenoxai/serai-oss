import { readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { describe, expect, it } from "vitest";
import { parseSkillMarkdown } from "../src/skill-markdown.js";
import { createSkillCandidate, renderSkillMarkdown } from "../src/skills.js";
import { requireExportedPath } from "./helpers/public-export-absent.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const canonicalSkillsRoot = join(repoRoot, ".agents", "skills");

function canonicalSkillPaths(): string[] {
  return readdirSync(canonicalSkillsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(canonicalSkillsRoot, entry.name, "SKILL.md"))
    .sort();
}

function frontmatterBlock(markdown: string): string | undefined {
  return /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(markdown)?.[1];
}

describe("parseSkillMarkdown", () => {
  it("parses YAML frontmatter and preserves the full rawBody verbatim", () => {
    const md = `---\nname: my-skill\ndescription: does X\n---\n# Heading\n\nBody text.`;
    const parsed = parseSkillMarkdown(md);
    expect(parsed.name).toBe("my-skill");
    expect(parsed.description).toBe("does X");
    expect(parsed.frontmatter).toMatchObject({ name: "my-skill", description: "does X" });
    expect(parsed.rawBody).toBe(md);
  });

  it.each([
    ["related_skills", "related_skills: [alpha, beta]"],
    ["relatedSkills", "relatedSkills: [alpha, beta]"]
  ])("parses canonical superset fields with %s spelling", (_label, relatedLine) => {
    const md = `---\nname: rich-skill\ndescription: does X\nversion: 3\ntriggers: deploy\ntags: [ops, release]\n${relatedLine}\ncategory: operations\n---\n# Heading\n\nBody text.`;
    const parsed = parseSkillMarkdown(md);
    expect(parsed.triggers).toEqual(["deploy"]);
    expect(parsed.tags).toEqual(["ops", "release"]);
    expect(parsed.relatedSkills).toEqual(["alpha", "beta"]);
    expect(parsed.version).toBe(3);
    expect(parsed.category).toBe("operations");
    expect(parsed.rawBody).toBe(md);
  });

  it("coerces scalar trigger/tag frontmatter values to string arrays", () => {
    const md = `---\nname: scalar-skill\ndescription: scalar fields\ntriggers: 123\ntags: solo\nrelated_skills: cousin\n---\nbody`;
    const parsed = parseSkillMarkdown(md);
    expect(parsed.triggers).toEqual(["123"]);
    expect(parsed.tags).toEqual(["solo"]);
    expect(parsed.relatedSkills).toEqual(["cousin"]);
  });

  it("tolerates a leading BOM and CRLF in the frontmatter fence", () => {
    const md = `﻿---\r\nname: bom-skill\r\ndescription: handles bom\r\n---\r\nbody`;
    const parsed = parseSkillMarkdown(md);
    expect(parsed.name).toBe("bom-skill");
    expect(parsed.description).toBe("handles bom");
    expect(parsed.rawBody).toBe(md);
  });

  it.each(["---not-a-fence", "----", "--- trailing text"])(
    "does not accept %s as a closing frontmatter fence",
    (closingLine) => {
      const md = `---\nname: incorrect-metadata\n${closingLine}\n# Actual heading\n\n## Purpose\nActual description.`;
      const parsed = parseSkillMarkdown(md);
      expect(parsed.frontmatter).toBeNull();
      expect(parsed.name).toBe("Actual heading");
      expect(parsed.description).toBe("Actual description.");
      expect(parsed.rawBody).toBe(md);
    }
  );

  it("keeps fence-prefixed YAML keys inside the frontmatter block", () => {
    const md = "---\nname: real-skill\n---custom: ordinary value\ndescription: Complete metadata\n---\n# Body";
    const parsed = parseSkillMarkdown(md);
    expect(parsed.frontmatter).toMatchObject({ "---custom": "ordinary value" });
    expect(parsed.description).toBe("Complete metadata");
    expect(parsed.rawBody).toBe(md);
  });

  it.each(["\n", "\r\n"])("accepts whitespace-padded fence lines with %j line endings", (eol) => {
    const md = ["--- \t", "name: valid-skill", "--- \t", "---body text", "# Heading"].join(eol);
    const parsed = parseSkillMarkdown(md);
    expect(parsed.name).toBe("valid-skill");
    expect(parsed.frontmatter).toEqual({ name: "valid-skill" });
    expect(parsed.rawBody).toBe(md);
  });

  it("accepts a closing fence at end of input", () => {
    expect(parseSkillMarkdown("---\nname: valid-skill\n--- \t").name).toBe("valid-skill");
  });

  it("leaves unclosed frontmatter unparsed", () => {
    const md = "---\nname: incomplete\n# Actual heading";
    const parsed = parseSkillMarkdown(md);
    expect(parsed.frontmatter).toBeNull();
    expect(parsed.name).toBe("Actual heading");
    expect(parsed.rawBody).toBe(md);
  });

  it("inverts the renderSkillMarkdown heading template (H1/## Purpose/## Trigger)", () => {
    const candidate = createSkillCandidate({
      workspaceId: "ws_demo",
      name: "Heading Skill",
      description: "Explains the purpose clearly.",
      triggerReason: "Fires when the agent sees a repeated workflow."
    });
    // No draftContent -> renderSkillMarkdown emits its heading-based fallback.
    const rendered = renderSkillMarkdown(candidate);
    const parsed = parseSkillMarkdown(rendered);
    expect(parsed.frontmatter).toBeNull();
    expect(parsed.name).toBe("Heading Skill");
    expect(parsed.description).toBe("Explains the purpose clearly.");
    expect(parsed.triggerReason).toBe("Fires when the agent sees a repeated workflow.");
    expect(parsed.rawBody).toBe(rendered);
  });

  it("keeps an arbitrary body byte-identical and best-efforts the name from H1", () => {
    const md = `# Just A Title\n\nSome freeform prose with no frontmatter and no Purpose section.`;
    const parsed = parseSkillMarkdown(md);
    expect(parsed.rawBody).toBe(md);
    expect(parsed.name).toBe("Just A Title");
    expect(parsed.description).toBeUndefined();
    expect(parsed.triggerReason).toBeUndefined();
  });

  it("degrades malformed frontmatter to frontmatter:null without throwing, preserving rawBody", () => {
    const md = `---\nname: [unclosed\n---\nbody after broken yaml`;
    const parsed = parseSkillMarkdown(md);
    expect(parsed.frontmatter).toBeNull();
    expect(parsed.rawBody).toBe(md);
  });

  it("malformed YAML does not throw while canonical superset fields stay absent", () => {
    const parsed = parseSkillMarkdown(`---\ntriggers: [oops\n---\n# Broken`);
    expect(parsed.frontmatter).toBeNull();
    expect(parsed.triggers).toBeUndefined();
    expect(parsed.tags).toBeUndefined();
    expect(parsed.relatedSkills).toBeUndefined();
  });

  it("does not throw on an empty/whitespace body", () => {
    const md = "   \n\n";
    const parsed = parseSkillMarkdown(md);
    expect(parsed.rawBody).toBe(md);
    expect(parsed.name).toBeUndefined();
  });
});

describe("canonical Serai skill frontmatter", () => {
  it("parses every checked-in SKILL.md frontmatter block as YAML", (context) => {
    requireExportedPath(context, ".agents/skills");
    const failures: string[] = [];
    const paths = canonicalSkillPaths();
    expect(paths.length).toBeGreaterThan(0);

    for (const path of paths) {
      const markdown = readFileSync(path, "utf8");
      const raw = frontmatterBlock(markdown);
      if (raw === undefined) {
        failures.push(`${path}: missing YAML frontmatter`);
        continue;
      }

      let parsed: unknown;
      try {
        parsed = parseYaml(raw);
      } catch (error) {
        failures.push(`${path}: ${(error as Error).message}`);
        continue;
      }

      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        failures.push(`${path}: frontmatter must be a YAML object`);
        continue;
      }

      const record = parsed as Record<string, unknown>;
      const folderName = basename(dirname(path));
      if (record.name !== folderName) failures.push(`${path}: name must match folder ${folderName}`);
      if (typeof record.description !== "string" || record.description.trim().length === 0) {
        failures.push(`${path}: description must be a non-empty string`);
      }

      const skill = parseSkillMarkdown(markdown);
      if (skill.frontmatter === null) failures.push(`${path}: parseSkillMarkdown could not parse frontmatter`);
    }

    expect(failures).toEqual([]);
  });
});

describe("serai-skill-forge skillOutcomes documentation (dogfood C1)", () => {
  const skillForgeDoc = join(canonicalSkillsRoot, "serai-skill-forge", "SKILL.md");

  // The "### Skill outcome verdicts" subsection, up to the next heading.
  function outcomesSection(markdown: string): string {
    return /###\s+Skill outcome verdicts\b([\s\S]*?)(?:\n##\s|\n###\s|$)/.exec(markdown)?.[1] ?? "";
  }

  it("documents the exact slug-keyed {slug, outcome} shape, not a bare free-text verdict", (context) => {
    requireExportedPath(context, ".agents/skills/serai-skill-forge/SKILL.md");
    const section = outcomesSection(readFileSync(skillForgeDoc, "utf8"));
    expect(section).not.toBe("");
    // skillOutcomes is an ARRAY of objects keyed by slug; the doc must show that
    // shape so an agent doesn't pass loose "verdicts" keyed by skill name (the C1
    // confusion). Pin slug + outcome + all four enum values + a concrete example.
    expect(section).toMatch(/\bslug\b/);
    expect(section).toMatch(/\boutcome\b/);
    for (const value of ["helped", "neutral", "misled", "stale"]) {
      expect(section).toContain(value);
    }
    expect(section).toMatch(/\[\s*\{[^}]*"slug"\s*:[^}]*"outcome"\s*:/);
  });
});

describe("renderSkillMarkdown canonical frontmatter", () => {
  it("keeps absent frontmatter fields byte-identical to the legacy fallback render", () => {
    const candidate = createSkillCandidate({
      workspaceId: "ws_demo",
      name: "Heading Skill",
      description: "Explains the purpose clearly.",
      triggerReason: "Fires when the agent sees a repeated workflow."
    });
    expect(renderSkillMarkdown(candidate)).toBe(`# Heading Skill

## Trigger

Fires when the agent sees a repeated workflow.

## Purpose

Explains the purpose clearly.

## Procedure

1. Request a fresh Serai context bundle for the workspace and project.
2. Inspect active memories, facts, tools, approvals, and receipts before acting.
3. Use hub-routed tools only; never call provider credentials directly.
4. Open approval requests for write, external, or destructive actions.
5. Record receipts and durable memories after verified work.

## Verification

- Confirm relevant receipts exist.
- Confirm no pending approval is bypassed.
- Confirm the final output cites the workspace/project context used.

## Evidence Receipts

- none yet
`);
  });

  it("serializes canonical superset fields into frontmatter when present", () => {
    const candidate = createSkillCandidate({
      workspaceId: "ws_demo",
      name: "Rich Skill",
      description: "Has canonical metadata.",
      triggerReason: "A rich trigger.",
      draftManifest: {
        version: 3,
        triggers: ["deploy", "release"],
        tags: "ops",
        related_skills: ["alpha"],
        category: "operations"
      }
    });
    const rendered = renderSkillMarkdown(candidate);
    expect(rendered.startsWith("---\n")).toBe(true);
    expect(rendered).toContain('name: "rich-skill"');
    expect(rendered).toContain('description: "Has canonical metadata."');
    expect(rendered).toContain("version: 3");
    expect(rendered).toContain('triggers: ["deploy", "release"]');
    expect(rendered).toContain('tags: ["ops"]');
    expect(rendered).toContain('related_skills: ["alpha"]');
    expect(rendered).toContain('category: "operations"');
    expect(parseSkillMarkdown(rendered).relatedSkills).toEqual(["alpha"]);
  });
});
