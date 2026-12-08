import { describe, expect, it } from "vitest";

import { ACTOR, authored, freshStore, meta, NOW, nativeCall, PROJECT, WS } from "./helpers/skill-save-doors.js";
import { reservedSkillVerbNames, saveSkillBody } from "../src/skill-save.js";
import { slugifySkillName } from "../src/skills.js";
import { InMemoryHubStore } from "../src/store.js";

// A-4 (rev-skill). `saveSkillBody` refused a reserved REQUESTED slug, but a create takes the row's
// name from `input.name` (or the body's frontmatter), and the row's slug is derived from that
// name: `{ slug: "harmless-slug", name: "save" }` minted a row named `save`. The reserved check
// now covers the slug of the RESOLVED name too.

function direct(store: InMemoryHubStore, input: { slug: string; name?: string; body: string }) {
  return saveSkillBody({ store, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, ...meta, now: NOW, ...input });
}

const RESERVED_NAMES = [...reservedSkillVerbNames.map((name) => ({ name })), { name: "Save" }, { name: " save " }, { name: "save!" }];

describe("saveSkillBody: a reserved slug cannot be reached through the name", () => {
  it.each(RESERVED_NAMES)("refuses slug \"harmless-slug\" with name \"$name\" and writes nothing", async ({ name }) => {
    const store = freshStore();
    const receiptsBefore = store.snapshot().receipts.length;
    const result = await direct(store, { slug: "harmless-slug", name, body: authored("Harmless slug") });
    expect(result.saved).toBe(false);
    expect(result.decision).toBe("refused");
    expect(result.error?.code).toBe("reserved_slug");
    expect(result.error?.message).toMatch(/^"[a-z-]+" is a reserved skill sub-verb \(.*\); a skill cannot claim that slug\.$/);
    expect(store.snapshot().skills).toEqual([]);
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
  });

  it("refuses a reserved name carried in the body's frontmatter", async () => {
    const store = freshStore();
    const body = ["---", "name: save", `description: ${meta.description}`, "---", "", "# Save", "", "Inspect the build output."].join("\n");
    const result = await direct(store, { slug: "harmless-slug", body });
    expect(result.saved).toBe(false);
    expect(result.error?.code).toBe("reserved_slug");
    expect(store.snapshot().skills).toEqual([]);
  });

  it("gives the same refusal a reserved requested slug gets", async () => {
    const viaSlug = await direct(freshStore(), { slug: "save", body: authored("Save") });
    const viaName = await direct(freshStore(), { slug: "harmless-slug", name: "save", body: authored("Save") });
    expect(viaSlug.error?.code).toBe("reserved_slug");
    expect({ code: viaName.error?.code, message: viaName.error?.message })
      .toEqual({ code: viaSlug.error?.code, message: viaSlug.error?.message });
  });

  it("still saves a name that only contains a reserved word, under a different slug", async () => {
    const store = freshStore();
    const result = await direct(store, { slug: "harmless-slug", name: "Save the build cache", body: authored("Save the build cache") });
    expect(result.saved).toBe(true);
    expect(store.snapshot().skills.at(-1)?.name).toBe("Save the build cache");
  });
});

describe.each(["hub.add_skill", "hub.propose_skill", "hub.skill_save"])("native %s: slug and name differ", (toolName) => {
  it.each([{ name: "save" }, { name: "Forge" }, { name: "doctor" }])("refuses name \"$name\" behind a harmless slug", async ({ name }) => {
    const store = freshStore();
    const result = await nativeCall(store, toolName, { slug: "harmless-slug", name, ...meta, draftContent: authored("Harmless slug") });
    expect(result.saved).toBe(false);
    expect(result.error?.code).toBe("reserved_slug");
    expect(result.candidate).toBeUndefined();
    expect(store.snapshot().skills).toEqual([]);
  });
});

// DO-3222 (rev-skill A-8). `slugifySkillName` turns a character a renderer does not show into a
// separator, so `sa<ZWSP>ve` slugs to `sa-ve`, cleared the reserved rung and was stored reading as
// `save`. A name (or requested slug) is now also judged by what it displays as. Refused, never
// rewritten.

const cp = (code: number) => String.fromCodePoint(code);
/** `save` with one invisible character inside it. Built from code points: no literal in this file. */
const INVISIBLE_INSIDE = [
  { label: "zero-width space U+200B", name: `sa${cp(0x200b)}ve` },
  { label: "zero-width joiner U+200D", name: `sa${cp(0x200d)}ve` },
  { label: "right-to-left override U+202E", name: `s${cp(0x202e)}ave` },
  { label: "word joiner U+2060", name: `sav${cp(0x2060)}e` },
  { label: "soft hyphen U+00AD", name: `sa${cp(0xad)}ve` },
  { label: "byte order mark U+FEFF", name: `${cp(0xfeff)}sa${cp(0xfeff)}ve` },
  { label: "variation selector U+FE0F", name: `sa${cp(0xfe0f)}ve` },
  { label: "a tag character U+E0041", name: `sa${cp(0xe0041)}ve` },
  { label: "several at once, upper case", name: `S${cp(0x200b)}A${cp(0xad)}V${cp(0x2060)}E` }
] as const;

describe("saveSkillBody: a name that only displays as a reserved sub-verb", () => {
  const sentence = `"save" is a reserved skill sub-verb (${reservedSkillVerbNames.join(", ")}); a skill cannot claim that slug.`;

  it.each(INVISIBLE_INSIDE)("refuses a new name carrying $label and writes nothing", async ({ name }) => {
    // Positive control: as written, the name does not slug to the reserved word.
    expect(slugifySkillName(name)).not.toBe("save");
    const store = freshStore();
    const receiptsBefore = store.snapshot().receipts.length;
    const result = await direct(store, { slug: "harmless-slug", name, body: authored("Harmless slug") });
    expect(result.saved).toBe(false);
    expect(result.decision).toBe("refused");
    expect(result.error?.code).toBe("reserved_slug");
    expect(result.error?.message).toBe(sentence);
    expect(store.snapshot().skills).toEqual([]);
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
  });

  it.each(INVISIBLE_INSIDE)("refuses a requested slug carrying $label", async ({ name }) => {
    const store = freshStore();
    const result = await direct(store, { slug: name, body: authored("Harmless slug") });
    expect(result.saved).toBe(false);
    expect(result.error?.code).toBe("reserved_slug");
    expect(result.error?.message).toBe(sentence);
    expect(store.snapshot().skills).toEqual([]);
  });

  it("refuses such a name carried in the body's frontmatter", async () => {
    const store = freshStore();
    const body = ["---", `name: sa${cp(0x200b)}ve`, `description: ${meta.description}`, "---", "", "# Notes", "", "Inspect the build output."].join("\n");
    const result = await direct(store, { slug: "harmless-slug", body });
    expect(result.saved).toBe(false);
    expect(result.error?.code).toBe("reserved_slug");
    expect(store.snapshot().skills).toEqual([]);
  });

  it.each([
    { label: "an invisible character in a name that does not read as a sub-verb", name: `Save${cp(0x200b)} the build cache` },
    { label: "an invisible character between two ordinary words", name: `cache${cp(0x200d)}warmer` },
    { label: "a name with no invisible character that slugs near a sub-verb", name: "sa-ve" },
    { label: "an emoji with a variation selector", name: `Deploy ${cp(0x2764)}${cp(0xfe0f)} checklist` }
  ])("still saves $label, with the name stored as written and its slug unchanged", async ({ name }) => {
    const store = freshStore();
    const result = await direct(store, { slug: name, name, body: authored("Stored as written") });
    expect(result.saved).toBe(true);
    expect(result.slug).toBe(slugifySkillName(name));
    expect(store.snapshot().skills.at(-1)?.name).toBe(name);
  });

  it("still revises a stored row whose name already carries one, under the slug it always had", async () => {
    const stored = `sa${cp(0x200b)}ve`;
    // A row from before the rule: an ordinary saved row, renamed in the dataset the way an older
    // hub would have left it.
    const first = freshStore();
    expect((await direct(first, { slug: "legacy-row", body: authored("Legacy row") })).saved).toBe(true);
    const row = first.snapshot().skills.at(-1)!;
    const seeded = new InMemoryHubStore({ ...first.snapshot(), skills: [{ ...row, name: stored }] });
    expect(slugifySkillName(stored)).toBe("sa-ve");

    const revised = await direct(seeded, { slug: "sa-ve", body: authored("Legacy row", "Inspect the cache directory.") });

    expect(revised.saved).toBe(true);
    expect(revised.mode).toBe("updated");
    expect(revised.slug).toBe("sa-ve");
    expect(seeded.snapshot().skills.at(-1)?.name).toBe(stored);
  });
});

describe.each(["hub.add_skill", "hub.propose_skill", "hub.skill_save"])("native %s: a name that only displays as a reserved sub-verb", (toolName) => {
  it.each([
    { label: "with a body", carry: { draftContent: authored("Harmless slug") } },
    { label: "bodyless", carry: {} }
  ])("refuses it $label and stores no row", async ({ carry }) => {
    const store = freshStore();
    const result = await nativeCall(store, toolName, { name: `sa${cp(0x200b)}ve`, ...meta, ...carry });
    expect(result.reason ?? result.error?.message).toMatch(/^"save" is a reserved skill sub-verb \(.*\); a skill cannot claim that slug\.$/);
    expect(result.candidate).toBeUndefined();
    expect(store.snapshot().skills).toEqual([]);
  });

  it("still adds a bodyless name whose invisible character does not make it read as a sub-verb", async () => {
    const store = freshStore();
    const name = `cache${cp(0x200b)}warmer notes`;
    const result = await nativeCall(store, toolName, { name, ...meta });
    expect(result.candidate?.name).toBe(name);
  });
});
