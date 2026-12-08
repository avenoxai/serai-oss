import { describe, expect, it } from "vitest";

// A lookup miss must not say whether the record exists somewhere the caller cannot see. For the
// dataset, agent-template and scratchpad read tools this file compares the failure for an id that
// exists nowhere with the failure for a record that lives in another project of the same
// workspace: the envelope, the text and the code must be the same. It also pins the other side of
// the classifier: a genuine internal failure never becomes a quiet scoped miss.
process.env.SERAI_RUNTIME_MODE = "demo";
process.env.SERAI_STORE_PATH = "";
process.env.SUPABASE_URL = "";
process.env.NEXT_PUBLIC_SUPABASE_URL = "";
process.env.SUPABASE_SERVICE_ROLE_KEY = "";
process.env.SERAI_HUB_TOKEN_SECRET = "";
process.env.SUPABASE_JWT_SECRET = "";

const { createDataset } = await import("@serai/core");
const { getRuntimeStore, mcpToolError, toolLoader } = await import("../src/server-context.js");
const { GENERIC_MCP_TOOL_ERROR, classifyMcpError, sanitizeMcpErrorForAgent } = await import("../src/errors.js");
const { registerOperationsTools } = await import("../src/tools/operations.js");
const { registerScratchpadTools } = await import("../src/tools/scratchpad.js");
const { registerTemplatesTools } = await import("../src/tools/templates.js");
registerOperationsTools();
registerScratchpadTools();
registerTemplatesTools();

const WS = "ws_demo";
const CALLER = { workspaceId: WS, projectId: "proj_serai", actorId: "agent_codex" };
const OTHER = { workspaceId: WS, projectId: "proj_avenoxos", actorId: "agent_codex" };

async function call(name: string, input: Record<string, unknown>): Promise<any> {
  const entry = toolLoader.getEntry(name);
  expect(entry, `tool ${name} is not registered`).toBeDefined();
  return entry!.handler(input);
}

async function ok(name: string, input: Record<string, unknown>): Promise<any> {
  return JSON.parse((await call(name, input)).content[0].text);
}

/** The agent-visible failure for a call, with the per-call random diagnostic reference removed. */
async function failure(name: string, input: Record<string, unknown>) {
  let caught: unknown;
  try {
    await call(name, input);
  } catch (error) {
    caught = error;
  }
  expect(caught, `${name} was expected to fail`).toBeInstanceOf(Error);
  const response = mcpToolError(caught, name);
  const { diagnosticRef, failure, ...legacy } = response.structuredContent as Record<string, unknown>;
  // The additive canonical slot repeats the per-call correlation ref; strip it from both places.
  const { diagnosticRef: failureRef, ...canonical } = (failure ?? {}) as Record<string, unknown>;
  expect(failureRef).toBe(diagnosticRef);
  const envelope = failure === undefined ? legacy : { ...legacy, failure: canonical };
  const text = response.content[0]!.text;
  return { text: typeof diagnosticRef === "string" ? text.split(diagnosticRef).join("<diagnosticRef>") : text, envelope };
}

/** Replace the caller's own reference, which a miss may echo, so two misses can be compared. */
function withoutRef<T>(value: T, ref: string): T {
  return JSON.parse(JSON.stringify(value).split(ref).join("<ref>")) as T;
}

async function seedForeignRecords() {
  const data = getRuntimeStore().snapshot();
  const dataset = createDataset({
    dataset: data,
    ...OTHER,
    name: "Oracle foreign dataset",
    slug: "oracle-foreign-dataset",
    rowSchema: { type: "object", properties: { value: { type: "number" } }, required: ["value"] }
  }).record;
  if (!(data.datasets ?? []).some((item) => item.id === dataset.id)) (data.datasets ??= []).push(dataset);

  const template = (await ok("hub_import_agent_template", {
    ...OTHER,
    publish: true,
    manifest: {
      version: "serai.template.v1",
      id: "oracle-foreign-template",
      templateVersion: "1.0.0",
      displayName: "Oracle foreign template",
      description: "Lives in another project.",
      targetSurfaces: ["mcp"],
      soul: { name: "Oracle soul", summary: "Foreign.", body: "Stay in scope." }
    }
  })).template as { id: string; slug: string };

  const note = (await ok("hub_scratchpad_write", {
    ...OTHER,
    surface: "codex",
    kind: "improvement",
    area: "oracle",
    body: "A note that only the other project may read."
  })).note as { id: string };

  return { dataset, template, note };
}

const seeded = await seedForeignRecords();

describe("scoped lookup misses carry no existence oracle", () => {
  it("seeds records that really exist in the other project and are project-scoped", async () => {
    expect(seeded.dataset).toMatchObject({ projectId: OTHER.projectId, scope: "project" });
    expect((await ok("hub_dataset_describe", { ...OTHER, datasetRef: seeded.dataset.slug })).dataset).toBeDefined();
    expect((await ok("hub_show_agent_template", { ...OTHER, slug: seeded.template.slug })).template)
      .toMatchObject({ id: seeded.template.id });
    expect((await ok("hub_scratchpad_get", { ...OTHER, noteId: seeded.note.id })).note).toMatchObject({ id: seeded.note.id });
  });

  it.each([
    ["dataset by slug", "hub_dataset_describe", "datasetRef", () => seeded.dataset.slug, "oracle-absent-dataset"],
    ["dataset by id", "hub_dataset_describe", "datasetRef", () => seeded.dataset.id, "dataset_absent_everywhere"],
    ["agent template by slug", "hub_show_agent_template", "slug", () => seeded.template.slug, "oracle-absent-template"],
    ["agent template by id", "hub_show_agent_template", "templateId", () => seeded.template.id, "template_absent_everywhere"],
    ["scratchpad note by id", "hub_scratchpad_get", "noteId", () => seeded.note.id, "note_absent_everywhere"]
  ] as const)("%s: a record in another project fails exactly like one that exists nowhere", async (_label, tool, field, foreignRef, absentRef) => {
    const foreign = await failure(tool, { ...CALLER, [field]: foreignRef() });
    const absent = await failure(tool, { ...CALLER, [field]: absentRef });

    expect(absent.envelope).toMatchObject({
      ok: false,
      code: "RESOURCE_NOT_IN_SCOPE",
      category: "stale_catalog",
      retryable: false,
      doNotRetrySameRoute: true
    });
    expect(withoutRef(foreign, foreignRef())).toEqual(withoutRef(absent, absentRef));
  });

  it("never echoes a scratchpad note id or a template reference in the miss text", async () => {
    const note = await failure("hub_scratchpad_get", { ...CALLER, noteId: seeded.note.id });
    expect(note.envelope.message).toBe(GENERIC_MCP_TOOL_ERROR);
    expect(note.text).not.toContain(seeded.note.id);
    const template = await failure("hub_show_agent_template", { ...CALLER, slug: seeded.template.slug });
    expect(template.text).toBe("Agent template not found in this workspace/project scope.");
  });
});

describe("the dataset miss text reflects only a bounded single-line reference", () => {
  const fakeSecret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");

  it.each([
    ["a multi-line reference", "first line\nsecond line"],
    ["a reference longer than the bound", "d".repeat(257)],
    ["a credential-shaped reference", `token=${fakeSecret}`],
    ["a connection-string reference", "postgres://reader@db.internal/reports"]
  ])("keeps the scoped code and withholds the text for %s", (_label, ref) => {
    const error = new Error(`Unknown dataset: ${ref}`);
    expect(classifyMcpError(error)).toBe("RESOURCE_NOT_IN_SCOPE");
    expect(sanitizeMcpErrorForAgent(error)).toBe(GENERIC_MCP_TOOL_ERROR);
  });

  it("returns the caller's own short reference so it can be corrected", () => {
    const ref = "d".repeat(256);
    expect(sanitizeMcpErrorForAgent(new Error(`Unknown dataset: ${ref}`))).toBe(`Unknown dataset: ${ref}`);
  });
});

describe("an internal failure is never downgraded to a scoped miss", () => {
  it.each([
    "Cannot read properties of undefined (reading 'datasets')",
    "dataset store read failed while resolving the reference",
    "Failed to describe Unknown dataset: sales",
    "Agent template lookup failed before the scope check",
    "Agent template not found in this workspace/project scope. Underlying cause: relation missing",
    "Scratchpad note read failed in the requested scope",
    "requested scope could not be loaded"
  ])("%s stays an internal, generic failure", (message) => {
    const error = new Error(message);
    expect(classifyMcpError(error)).toBe("INTERNAL_ERROR");
    const response = mcpToolError(error, "hub_dataset_describe");
    expect(response.structuredContent).toMatchObject({ ok: false, code: "INTERNAL_ERROR", category: "internal" });
    expect((response.structuredContent as { message: string }).message).toBe(GENERIC_MCP_TOOL_ERROR);
    expect(response.content[0]!.text).not.toContain(message);
  });
});
