import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

describe("registered Zod validator reuse", () => {
  it.each([
    { strictInput: false, input: { value: "ok", extra: true }, expected: { value: "ok" } },
    { strictInput: true, input: { value: "ok", extra: true }, expectedError: /unsupported_field/ }
  ])("constructs one validator and preserves strictInput=$strictInput behavior", async ({
    strictInput, input, expected, expectedError
  }) => {
    vi.resetModules();
    const fixture = realpathSync(mkdtempSync(join(tmpdir(), "serai-zod-validator-")));
    mkdirSync(join(fixture, ".git"));
    mkdirSync(join(fixture, ".serai"));
    writeFileSync(join(fixture, ".serai/config.json"), JSON.stringify({
      workspace: "ws_demo", project: "proj_serai", schemaVersion: 1
    }));
    vi.stubEnv("HOME", fixture);
    vi.stubEnv("SERAI_REPO_ROOT", fixture);
    vi.stubEnv("SERAI_MCP_NO_AUTOSTART", "1");
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    const context = await import("../src/server-context.js");
    const name = `test_zod_reuse_${strictInput ? "strict" : "strip"}`;
    const handler = vi.fn(async (parsed: Record<string, unknown>) => context.jsonResponse(parsed));

    context.registerTool(name, "validator reuse fixture", { value: z.string() }, handler, {
      strictInput,
      authBinding: () => ({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" })
    });
    context.toolLoader.loadTool(name);
    // Prepared lazily on the first dispatch, so registering a tool adds no startup work.
    expect(context.toolLoader.getEntry(name)?.runtimeInputSchema).toBeUndefined();

    const first = await context.dispatchActiveToolCall(name, input);
    const validator = context.toolLoader.getEntry(name)?.runtimeInputSchema;
    expect(validator).toBeDefined();
    const parse = vi.spyOn(validator!, "parseAsync");
    const second = await context.dispatchActiveToolCall(name, input);

    if (expectedError) {
      expect(first).toMatchObject({ isError: true, structuredContent: { error: "invalid_tool_input" } });
      expect(second).toMatchObject({ isError: true, structuredContent: { error: "invalid_tool_input" } });
      expect(JSON.stringify(first)).toMatch(expectedError);
      expect(handler).not.toHaveBeenCalled();
    } else {
      expect(handler).toHaveBeenNthCalledWith(1, expect.objectContaining(expected!), expect.anything());
      expect(handler).toHaveBeenNthCalledWith(2, expect.objectContaining(expected!), expect.anything());
      expect(handler.mock.calls[0]![0]).not.toHaveProperty("extra");
    }

    // The second call reuses the validator built by the first instead of rebuilding it.
    expect(context.toolLoader.getEntry(name)?.runtimeInputSchema).toBe(validator);
    expect(parse).toHaveBeenCalledTimes(1);
    vi.unstubAllEnvs();
    rmSync(fixture, { recursive: true, force: true });
  });
});

describe("registered Zod validator ownership", () => {
  let fixture: string | undefined;

  afterEach(() => {
    vi.unstubAllEnvs();
    if (fixture) rmSync(fixture, { recursive: true, force: true });
    fixture = undefined;
  });

  async function loadContext() {
    vi.resetModules();
    fixture = realpathSync(mkdtempSync(join(tmpdir(), "serai-zod-validator-")));
    mkdirSync(join(fixture, ".git"));
    mkdirSync(join(fixture, ".serai"));
    writeFileSync(join(fixture, ".serai/config.json"), JSON.stringify({
      workspace: "ws_demo", project: "proj_serai", schemaVersion: 1
    }));
    vi.stubEnv("HOME", fixture);
    vi.stubEnv("SERAI_REPO_ROOT", fixture);
    vi.stubEnv("SERAI_MCP_NO_AUTOSTART", "1");
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    return import("../src/server-context.js");
  }

  const authBinding = () => ({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" });
  const invalid = { isError: true, structuredContent: { error: "invalid_tool_input" } };

  it("gives each tool its own validator, so one tool's shape never answers for another", async () => {
    const context = await loadContext();
    const textHandler = vi.fn(async (parsed: Record<string, unknown>) => context.jsonResponse(parsed));
    const countHandler = vi.fn(async (parsed: Record<string, unknown>) => context.jsonResponse(parsed));
    context.registerTool("test_zod_owner_text", "text fixture", { value: z.string() }, textHandler, { authBinding });
    context.registerTool("test_zod_owner_count", "count fixture", { count: z.number() }, countHandler, { authBinding });
    context.toolLoader.loadTool("test_zod_owner_text");
    context.toolLoader.loadTool("test_zod_owner_count");

    // Interleaved, so a validator kept anywhere but on the entry would be the wrong one.
    await context.dispatchActiveToolCall("test_zod_owner_text", { value: "ok" });
    await context.dispatchActiveToolCall("test_zod_owner_count", { count: 3 });
    expect(await context.dispatchActiveToolCall("test_zod_owner_text", { count: 3 })).toMatchObject(invalid);
    expect(await context.dispatchActiveToolCall("test_zod_owner_count", { value: "ok" })).toMatchObject(invalid);
    await context.dispatchActiveToolCall("test_zod_owner_text", { value: "again" });

    expect(textHandler.mock.calls.map(([parsed]) => parsed.value)).toEqual(["ok", "again"]);
    expect(countHandler.mock.calls.map(([parsed]) => parsed.count)).toEqual([3]);
    const textValidator = context.toolLoader.getEntry("test_zod_owner_text")?.runtimeInputSchema;
    const countValidator = context.toolLoader.getEntry("test_zod_owner_count")?.runtimeInputSchema;
    expect(textValidator).toBeDefined();
    expect(countValidator).toBeDefined();
    expect(textValidator).not.toBe(countValidator);
  });

  it("validates against the new shape when a name is registered again", async () => {
    const context = await loadContext();
    const name = "test_zod_reregistered";
    const first = vi.fn(async (parsed: Record<string, unknown>) => context.jsonResponse(parsed));
    const second = vi.fn(async (parsed: Record<string, unknown>) => context.jsonResponse(parsed));
    context.registerTool(name, "first shape", { value: z.string() }, first, { authBinding });
    context.toolLoader.loadTool(name);
    await context.dispatchActiveToolCall(name, { value: "ok", extra: true });
    const firstValidator = context.toolLoader.getEntry(name)?.runtimeInputSchema;
    expect(firstValidator).toBeDefined();

    context.registerTool(name, "second shape", { value: z.number() }, second, { authBinding, strictInput: true });
    // The replacement entry starts without a validator: the first one is not carried over.
    expect(context.toolLoader.getEntry(name)?.runtimeInputSchema).toBeUndefined();

    expect(await context.dispatchActiveToolCall(name, { value: "ok" })).toMatchObject(invalid);
    expect(await context.dispatchActiveToolCall(name, { value: 3, extra: true })).toMatchObject(invalid);
    await context.dispatchActiveToolCall(name, { value: 3 });

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(second.mock.calls[0]![0]).toMatchObject({ value: 3 });
    expect(context.toolLoader.getEntry(name)?.runtimeInputSchema).not.toBe(firstValidator);
  });

  it("does not build a validator when a bootstrap tool is registered", async () => {
    const context = await loadContext();
    const { BOOTSTRAP_TOOLS } = await import("../src/tool-domains.js");
    // Loading the module registers nothing by itself; the tool modules do. Register one bootstrap
    // name through the same door they use and check that nothing was prepared before a call.
    const bootstrapName = [...BOOTSTRAP_TOOLS].find((candidate) => !context.toolLoader.getEntry(candidate));
    expect(bootstrapName).toBeDefined();
    context.registerTool(bootstrapName!, "bootstrap fixture", { value: z.string() }, async (parsed) => context.jsonResponse(parsed), {
      authBinding
    });

    expect(context.toolLoader.isLoaded(bootstrapName!)).toBe(true);
    expect(context.toolLoader.getEntry(bootstrapName!)?.runtimeInputSchema).toBeUndefined();
  });
});
