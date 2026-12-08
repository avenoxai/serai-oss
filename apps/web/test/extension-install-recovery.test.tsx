import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionCatalogRow } from "../lib/dao/extensions";

// Component callback/state harness, not mounted-browser coverage. The real dialog
// handles only fixture fetch responses; no extension or credential is installed.
const hooks = vi.hoisted(() => ({ cursor: 0, slots: [] as unknown[] }));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState(initial: unknown) {
      const index = hooks.cursor++;
      if (!(index in hooks.slots)) hooks.slots[index] = initial;
      return [hooks.slots[index], (next: unknown) => {
        hooks.slots[index] = typeof next === "function"
          ? (next as (previous: unknown) => unknown)(hooks.slots[index])
          : next;
      }];
    }
  };
});

import { ExtensionInstallDialog } from "../app/app/tools/extension-install-dialog";

type Element = ReactElement<Record<string, unknown>>;
const row: ExtensionCatalogRow = {
  catalog: {
    id: "fixture-extension", workspaceId: "fixture-workspace", scope: "global",
    sourceType: "manual", provider: "manual", slug: "fixture-extension",
    displayName: "Fixture extension", description: "Harmless component fixture",
    tools: [], defaultAllowlist: [], createdAt: "2026-10-10T00:00:00Z",
    credentialRequirements: [{ key: "reference", label: "Reference", required: true }]
  },
  bindings: [], tools: [], activations: [], readiness: []
};
const reference = "vault://fixture/reference";
const onInstalled = vi.fn();
let fetcher: ReturnType<typeof vi.fn>;

function render(): Element {
  hooks.cursor = 0;
  return ExtensionInstallDialog({
    variant: "all", rows: [row], actorId: "fixture-actor",
    workspaceId: "fixture-workspace", projectId: "", onInstalled
  }) as Element;
}
function elements(value: unknown): Element[] {
  if (Array.isArray(value)) return value.flatMap(elements);
  if (!value || typeof value !== "object" || !("props" in value)) return [];
  const element = value as Element;
  return [element, ...elements(element.props.children)];
}
function text(value: unknown): string {
  if (Array.isArray(value)) return value.map(text).join("");
  if (value && typeof value === "object" && "props" in value) return text((value as Element).props.children);
  return typeof value === "string" ? value : "";
}
function field(id: string) { return elements(render()).find((element) => element.props.id === id)!; }
function change(id: string, value: string) {
  (field(id).props.onChange as (event: { target: { value: string } }) => void)({ target: { value } });
}
function installButton() {
  return elements(render()).find((element) => element.props.onClick && ["Install", "Installing…"].includes(text(element)))!;
}
function submit() { return (installButton().props.onClick as () => Promise<void>)(); }
function expectDraft() {
  expect({
    installedCallbacks: onInstalled.mock.calls.length,
    open: render().props.open,
    catalogId: field("ext-install-entry").props.value,
    reference: field("cred-reference")?.props.value
  }).toEqual({ installedCallbacks: 0, open: true, catalogId: row.catalog.id, reference });
  expect(installButton().props.disabled).toBe(false);
  expect(text(installButton())).toBe("Install");
}

beforeEach(() => {
  hooks.cursor = 0;
  hooks.slots = [];
  onInstalled.mockClear();
  fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  (render().props.onOpenChange as (open: boolean) => void)(true);
  change("ext-install-entry", row.catalog.id);
  change("cred-reference", reference);
});
afterEach(() => vi.unstubAllGlobals());

describe("extension install confirmation recovery", () => {
  it.each([
    ["missing result", {}],
    ["null body", null],
    ["array body", []],
    ["scalar body", "ok"],
    ["null result", { result: null }],
    ["missing applied", { result: {} }],
    ["string applied", { result: { applied: "true" } }],
    ["numeric applied", { result: { applied: 1 } }]
  ])("keeps the draft and permits retry after HTTP 200 with %s", async (_label, body) => {
    fetcher.mockResolvedValueOnce(Response.json(body));
    await submit();
    expectDraft();
    expect(text(render())).toContain("Install was not confirmed. Please retry.");
  });

  it.each(["", "<html>proxy response</html>"])("keeps the draft after a non-JSON HTTP 200 response (%s)", async (body) => {
    fetcher.mockResolvedValueOnce(new Response(body));
    await submit();
    expectDraft();
    expect(text(render())).toContain("Install was not confirmed. Please retry.");
  });

  it("does not accept a success-looking result on an HTTP failure", async () => {
    fetcher.mockResolvedValueOnce(Response.json({ error: "Fixture server failure", result: { applied: true } }, { status: 503 }));
    await submit();
    expectDraft();
    expect(text(render())).toContain("Fixture server failure");
  });

  it("keeps a blocked install draft and displays the decision reason", async () => {
    fetcher.mockResolvedValueOnce(Response.json({ result: { applied: false, decisionReason: "Fixture approval needed" } }));
    await submit();
    expectDraft();
    expect(text(render())).toContain("Fixture approval needed");
  });

  it.each([{}, "   ", 17])("uses a safe fallback for an invalid error message (%j)", async (error) => {
    fetcher.mockResolvedValueOnce(Response.json({ error }, { status: 503 }));
    await submit();
    expectDraft();
    expect(text(render())).toContain("Install was not confirmed. Please retry.");
  });

  it.each(["network failure", "unconfirmed HTTP 200"])("releases pending state after %s and retries the same draft successfully", async (outcome) => {
    let reject!: (error: Error) => void;
    let resolve!: (response: Response) => void;
    fetcher.mockReturnValueOnce(new Promise<Response>((pass, fail) => { resolve = pass; reject = fail; }));
    const pending = submit();
    expect(installButton().props.disabled).toBe(true);
    expect(text(installButton())).toBe("Installing…");
    if (outcome === "network failure") reject(new Error("Fixture offline"));
    else resolve(Response.json({}));
    await pending;
    expectDraft();
    expect(text(render())).toContain(outcome === "network failure" ? "Fixture offline" : "Install was not confirmed. Please retry.");

    fetcher.mockResolvedValueOnce(Response.json({ result: { applied: true } }));
    await submit();
    expect(fetcher).toHaveBeenCalledTimes(2);
    const [firstUrl, firstInit] = fetcher.mock.calls[0]!;
    const [secondUrl, secondInit] = fetcher.mock.calls[1]!;
    expect(firstUrl).toBe("/api/graph/mutations");
    expect(secondUrl).toBe(firstUrl);
    expect(secondInit).toEqual(firstInit);
    expect(JSON.parse(firstInit.body)).toEqual({
      workspaceId: "fixture-workspace", actorId: "fixture-actor", mutationType: "install_extension",
      params: { catalogEntryId: row.catalog.id, credentialRefs: { reference } }
    });
    expect(onInstalled).toHaveBeenCalledTimes(1);
    expect(render().props.open).toBe(false);
    expect(field("ext-install-entry").props.value).toBe("");
  });

  it.each([null, "fixture rejection", new Error(" ")])("shows a retryable fallback for an unusual rejection (%j)", async (error) => {
    fetcher.mockRejectedValueOnce(error);
    await submit();
    expectDraft();
    expect(text(render())).toContain("Install was not confirmed. Please retry.");
  });
});
