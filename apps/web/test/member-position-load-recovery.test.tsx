import type { ReactElement } from "react";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Run the real members page effects, its lazy-loaded dialog, and their callbacks.
// React hook scheduling and the dashboard provider are fixture boundaries; fetch
// is the only I/O seam. This is component-lifecycle coverage, not browser coverage.
const hooks = vi.hoisted(() => ({
  cursor: 0,
  slots: [] as unknown[],
  effects: [] as Array<{ index: number; run: () => void | (() => void); deps: unknown[] }>
}));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState(initial: unknown) {
    const index = hooks.cursor++;
    if (!(index in hooks.slots)) hooks.slots[index] = typeof initial === "function" ? (initial as () => unknown)() : initial;
    return [hooks.slots[index], (next: unknown) => {
      hooks.slots[index] = typeof next === "function" ? (next as (previous: unknown) => unknown)(hooks.slots[index]) : next;
    }];
  },
  useRef(initial: unknown) {
    return hooks.slots[hooks.cursor++] ??= { current: initial };
  },
  useEffect(run: () => void | (() => void), deps: unknown[]) {
    const index = hooks.cursor++;
    const previous = hooks.slots[index] as { deps: unknown[] } | undefined;
    if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) hooks.effects.push({ index, run, deps });
  }
}));
const fixture = vi.hoisted(() => ({
  scope: { workspaceId: "fixture-workspace", projectId: null as string | null },
  data: { source: "demo", workspaceId: "fixture-workspace", members: [] },
  invalidateQueries: vi.fn()
}));
vi.mock("../components/app-shell/hub-scope-context", () => ({ useHubScope: () => fixture.scope }));
vi.mock("../lib/query/hooks", () => ({
  useDashboardQuery: () => ({ data: { data: fixture.data }, isPending: false, isError: false })
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: fixture.invalidateQueries })
}));

import { MembersClient } from "../app/app/workspace/members/members-client";
import { InviteMemberDialog } from "../app/app/workspace/members/member-overlays";
import { PageHeader } from "../components/ui-bits/page-header";

type Element = ReactElement<Record<string, unknown>>;
type InviteProps = Parameters<typeof InviteMemberDialog>[0];
let lastTree: Element;
function descendants(value: unknown): Element[] {
  if (Array.isArray(value)) return value.flatMap(descendants);
  if (!value || typeof value !== "object" || !("props" in value)) return [];
  const element = value as Element;
  return [element, ...descendants(element.props.children)];
}
function content(value: unknown): string {
  if (Array.isArray(value)) return value.map(content).join(" ");
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (!value || typeof value !== "object" || !("props" in value)) return "";
  return content((value as Element).props.children);
}
function render(): Element {
  hooks.cursor = 0;
  const tree = MembersClient({});
  lastTree = tree;
  for (const { index, run, deps } of hooks.effects.splice(0)) {
    (hooks.slots[index] as { cleanup?: () => void } | undefined)?.cleanup?.();
    hooks.slots[index] = { deps, cleanup: run() };
  }
  return descendants(tree).find((element) => element.type === PageHeader)!.props.actions as Element;
}
function pageText(): string {
  render();
  return content(lastTree);
}
function dialog(): InviteProps { return render().props as InviteProps; }
function dialogElements(): Element[] { return descendants(InviteMemberDialog(dialog())); }
function alertText(): string { return content(dialogElements().find((element) => element.props.role === "alert")); }
function retry() {
  const button = dialogElements().find((element) => content(element) === "Retry positions" && typeof element.props.onClick === "function");
  expect(button, "position lookup should be retryable without clearing the invite draft").toBeDefined();
  (button!.props.onClick as () => void)();
  render();
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const activePosition = { key: "fixture-editor", label: "Fixture editor position", baseRole: "editor", status: "active" };
let reads: ReturnType<typeof deferred<Response>>[];
let writes: Record<string, unknown>[];
let writeUrls: URL[];
let pendingInvite: ReturnType<typeof deferred<Response>> | undefined;
async function openDialog() {
  const action = render();
  (action.props.onClick as () => void)();
  render();
  await vi.waitFor(() => expect(render().type).toBe(InviteMemberDialog));
  dialog().onEmailChange("invitee@example.com");
  render();
}
async function settle() { await new Promise<void>((resolve) => setImmediate(resolve)); }

beforeEach(async () => {
  fixture.scope.workspaceId = "fixture-workspace";
  fixture.scope.projectId = null;
  hooks.cursor = 0;
  hooks.slots = [];
  hooks.effects = [];
  reads = [];
  writes = [];
  writeUrls = [];
  pendingInvite = undefined;
  vi.stubGlobal("fetch", vi.fn((_input: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      writeUrls.push(new URL(_input, "https://fixture.invalid"));
      writes.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return pendingInvite?.promise ?? Promise.resolve(Response.json({ data: fixture.data }));
    }
    const request = deferred<Response>();
    reads.push(request);
    return request.promise;
  }));
  await openDialog();
});
afterEach(() => {
  for (const slot of hooks.slots) (slot as { cleanup?: () => void } | undefined)?.cleanup?.();
  vi.unstubAllGlobals();
});

describe("member invite position lookup recovery", () => {
  it.each(["workspace", "project"])("retires the invite and selected position when the %s changes", async (part) => {
    reads[0]!.resolve(Response.json({ data: { positions: [activePosition] } }));
    await settle();
    dialog().onPositionSelect(activePosition);
    expect(dialog().positionKey).toBe(activePosition.key);
    if (part === "workspace") fixture.scope.workspaceId = "other-workspace";
    else fixture.scope.projectId = "other-project";
    render();
    expect(dialog().open).toBe(false);
    expect(dialog().positions).toEqual([]);
    expect(dialog().positionKey).toBeUndefined();
    expect(dialog().role).toBe("viewer");
    expect(dialog().email).toBe("");
  });

  it.each(["success", "failure"])("ignores an old scope's pending %s after reopening in a new workspace", async (outcome) => {
    fixture.scope.workspaceId = "other-workspace";
    render();
    dialog().onOpenChange(true);
    render();
    const current = reads.at(-1)!;
    expect(current).not.toBe(reads[0]);
    current.resolve(Response.json({ data: { positions: [{ ...activePosition, key: "current-editor" }] } }));
    await settle();
    if (outcome === "success") reads[0]!.resolve(Response.json({ data: { positions: [activePosition] } }));
    else reads[0]!.reject(new Error("Old workspace failure"));
    await settle();
    expect(dialog().positions.map((position) => position.key)).toEqual(["current-editor"]);
    expect(alertText()).toBe("");
  });

  it("binds position reads explicitly to the displayed scope", () => {
    const url = new URL(vi.mocked(fetch).mock.calls[0]![0] as string, "https://fixture.invalid");
    expect(url.searchParams.get("workspaceId")).toBe("fixture-workspace");
    expect(url.searchParams.get("projectId")).toBe("");
  });

  it("binds the invite write to the displayed scope, including the default-project marker", async () => {
    reads[0]!.resolve(Response.json({ data: { positions: [] } }));
    await settle();
    dialog().onInvite();
    await settle();
    expect(writeUrls).toHaveLength(1);
    expect(writeUrls[0]!.searchParams.get("workspaceId")).toBe("fixture-workspace");
    expect(writeUrls[0]!.searchParams.get("projectId")).toBe("");
  });

  it("does not let a dismissed invite response wipe a newer draft", async () => {
    reads[0]!.resolve(Response.json({ data: { positions: [] } }));
    await settle();
    pendingInvite = deferred<Response>();
    dialog().onInvite();
    await settle();
    dialog().onOpenChange(false);
    render();
    dialog().onOpenChange(true);
    render();
    dialog().onEmailChange("newer@example.com");
    render();
    pendingInvite.resolve(Response.json({ data: fixture.data }));
    await settle();
    expect(dialog().open).toBe(true);
    expect(dialog().email).toBe("newer@example.com");
  });

  it("clears retired invite busy state on a scope change without letting the old request clear a newer one", async () => {
    reads[0]!.resolve(Response.json({ data: { positions: [] } }));
    await settle();
    const oldInvite = deferred<Response>();
    pendingInvite = oldInvite;
    dialog().onInvite();
    await settle();
    expect(dialog().inviting).toBe(true);

    fixture.scope.workspaceId = "other-workspace";
    render();
    dialog().onOpenChange(true);
    render();
    expect(dialog().inviting).toBe(false);

    const newerInvite = deferred<Response>();
    pendingInvite = newerInvite;
    dialog().onInvite();
    await settle();
    expect(dialog().inviting).toBe(true);
    oldInvite.resolve(Response.json({ data: fixture.data }));
    await settle();
    expect(dialog().inviting).toBe(true);
    newerInvite.resolve(Response.json({ data: fixture.data }));
    await settle();
    expect(dialog().inviting).toBe(false);
  });

  it("does not publish an HTTP error from a dismissed invite over a newer draft", async () => {
    reads[0]!.resolve(Response.json({ data: { positions: [] } }));
    await settle();
    pendingInvite = deferred<Response>();
    dialog().onInvite();
    await settle();
    dialog().onOpenChange(false);
    render();
    dialog().onOpenChange(true);
    render();
    dialog().onEmailChange("newer@example.com");
    render();
    pendingInvite.resolve(Response.json({ error: "Already invited." }, { status: 409 }));
    await settle();
    expect(dialog().email).toBe("newer@example.com");
    expect(pageText()).not.toContain("Already invited.");
  });

  it("binds member role and disable writes to the displayed scope", () => {
    const source = readFileSync(
      new URL("../app/app/workspace/members/members-client.tsx", import.meta.url), "utf8"
    ) as string;
    expect(source).toMatch(/async function mutateMember[\s\S]*?fetch\(`\/api\/members\?\$\{params\}`/);
  });

  it.each([
    ["network rejection", () => reads[0]!.reject(new Error("Fixture offline"))],
    ["HTTP failure", () => reads[0]!.resolve(Response.json({ error: "Fixture unavailable" }, { status: 503 }))],
    ["invalid JSON", () => reads[0]!.resolve(new Response("<html>upstream unavailable</html>"))],
    ["missing positions", () => reads[0]!.resolve(Response.json({ data: {} }))],
    ["malformed position row", () => reads[0]!.resolve(Response.json({ data: { positions: [{}] } }))]
  ])("shows %s as unavailable and retries without losing the draft", async (_name, fail) => {
    fail();
    await settle();
    expect(alertText()).toMatch(/could not load positions/i);
    expect(dialog().positions).toEqual([]);
    expect(dialog().email).toBe("invitee@example.com");
    retry();
    expect(reads).toHaveLength(2);
    reads[1]!.resolve(Response.json({ data: { positions: [activePosition] } }));
    await settle();
    expect(alertText()).toBe("");
    expect(dialog().positions).toEqual([activePosition]);
    expect(dialog().email).toBe("invitee@example.com");
  });

  it("removes a previous opening's choices before the next request and after failure", async () => {
    reads[0]!.resolve(Response.json({ data: { positions: [activePosition] } }));
    await settle();
    expect(dialog().positions).toEqual([activePosition]);
    dialog().onOpenChange(false);
    render();
    dialog().onOpenChange(true);
    render();
    expect(dialog().positions).toEqual([]);
    reads[1]!.reject(new Error("Fixture offline"));
    await settle();
    expect(dialog().positions).toEqual([]);
    expect(alertText()).toMatch(/could not load positions/i);
  });

  it("keeps a legitimate empty result distinct and permits the existing optional-position invite", async () => {
    reads[0]!.resolve(Response.json({ data: { positions: [] } }));
    await settle();
    expect(alertText()).toBe("");
    expect(dialog().positions).toEqual([]);
    dialog().onInvite();
    await settle();
    expect(writes).toEqual([{ inviteEmail: "invitee@example.com", role: "viewer" }]);
  });

  it("keeps optional-position invitations available after explaining the lookup failure", async () => {
    dialog().onRoleChange("editor");
    reads[0]!.reject(new Error("Fixture offline"));
    await settle();
    expect(alertText()).toMatch(/invite without choosing a position/i);
    const invite = dialogElements().find((element) => content(element).trim() === "Invite" && element.props.type === "button");
    expect(invite?.props.disabled).toBe(false);
    dialog().onInvite();
    await settle();
    expect(writes).toEqual([{ inviteEmail: "invitee@example.com", role: "editor" }]);
  });

  it("shows loading separately and filters archived choices on successful load", async () => {
    expect(content(dialogElements().find((element) => element.props.role === "status"))).toMatch(/loading positions/i);
    reads[0]!.resolve(Response.json({ data: { positions: [activePosition, { ...activePosition, key: "archived", status: "archived" }] } }));
    await settle();
    expect(dialog().positions).toEqual([activePosition]);
    expect(dialogElements().some((element) => element.props.role === "status")).toBe(false);
    expect(alertText()).toBe("");
  });

  it.each(["success", "failure"])("does not let a dismissed request's %s replace a newer opening's choices", async (outcome) => {
    dialog().onOpenChange(false);
    render();
    dialog().onOpenChange(true);
    render();
    reads[1]!.resolve(Response.json({ data: { positions: [activePosition] } }));
    await settle();
    if (outcome === "success") reads[0]!.resolve(Response.json({ data: { positions: [] } }));
    else reads[0]!.reject(new Error("Old fixture failure"));
    await settle();
    expect(dialog().positions).toEqual([activePosition]);
    expect(alertText()).toBe("");
  });
});
