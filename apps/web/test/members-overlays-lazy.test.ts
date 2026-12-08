import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// C-WEB-first-load-js: the members invite dialog and per-row role menu load from
// ./member-overlays on the click that opens them. Until then members-client renders placeholder
// triggers, and the click swaps in the real Radix triggers. These tests pin that the placeholders
// are indistinguishable from the real triggers (same element, classes, text, ARIA popup state),
// so the swap changes neither layout nor what assistive tech announces, and that the real
// triggers still render from the lazily loaded module.
vi.mock("next/navigation", () => ({
  usePathname: () => "/workspace/members",
  useRouter: () => ({ prefetch: vi.fn(), push: vi.fn(), refresh: vi.fn() })
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: unknown }) =>
    createElement("a", { href, ...(rest as Record<string, unknown>) }, children as never)
}));

import { MembersClient } from "../app/app/workspace/members/members-client";
import { InviteMemberDialog, MemberRoleMenu } from "../app/app/workspace/members/member-overlays";
import { HubQueryProvider } from "../components/providers/hub-query-provider";
import { HubScopeProvider } from "../components/app-shell/hub-scope-context";
import type { MembersDashboard } from "../lib/dao/dashboard";

const roles = ["admin", "editor", "operator", "viewer"] as const;

const initialData: MembersDashboard = {
  source: "demo",
  workspaceId: "ws_test",
  members: [
    { id: "mem_owner", userId: "user_owner", role: "owner", status: "active", createdAt: "2026-01-01T00:00:00.000Z" },
    { id: "mem_editor", inviteEmail: "editor@example.com", role: "editor", status: "invited", createdAt: "2026-01-02T00:00:00.000Z" }
  ]
};

function withShell(node: ReactElement) {
  return createElement(HubQueryProvider, {
    children: createElement(HubScopeProvider, {
      defaultWorkspaceId: "ws_test",
      defaultProjectId: null,
      workspaceIds: ["ws_test"],
      children: node
    })
  });
}

type RenderedButton = { attributes: Record<string, string>; inner: string };

/** Every rendered <button> whose text content contains `label`, with its attributes parsed. */
function buttonsLabelled(html: string, label: string): RenderedButton[] {
  return [...html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)]
    .map(([, rawAttributes = "", inner = ""]) => ({
      attributes: Object.fromEntries(
        [...rawAttributes.matchAll(/([a-zA-Z:-]+)(?:="([^"]*)")?/g)].map(([, name = "", value = ""]) => [name, value])
      ),
      inner
    }))
    .filter((button) => button.inner.replace(/<[^>]+>/g, "").trim() === label);
}

/** Radix generates per-render ids; everything else about the trigger must match. */
function withoutGeneratedIds(button: RenderedButton): RenderedButton {
  const { id: _id, "aria-controls": _controls, ...attributes } = button.attributes;
  return { attributes, inner: button.inner };
}

const membersHtml = renderToStaticMarkup(withShell(createElement(MembersClient, { initialData })));
const noop = () => undefined;

describe("members first-load placeholders", () => {
  it("renders the members table without mounting the Radix dialog or menu", () => {
    expect(membersHtml).toContain("Workspace seats");
    expect(membersHtml).toContain("editor@example.com");
    // Radix triggers carry generated ids/aria-controls; the placeholders must not need them.
    expect(membersHtml).not.toContain("aria-controls");
  });

  it("renders one Invite placeholder announced as a closed dialog trigger", () => {
    const [invite, ...rest] = buttonsLabelled(membersHtml, "Invite");
    expect(rest).toEqual([]);
    expect(invite?.attributes).toMatchObject({ type: "button", "aria-haspopup": "dialog", "aria-expanded": "false", "data-state": "closed" });
  });

  it("renders a Role placeholder per row, disabled exactly where the role cannot change", () => {
    const [ownerRole, editorRole, ...rest] = buttonsLabelled(membersHtml, "Role");
    expect(rest).toEqual([]);
    for (const button of [ownerRole, editorRole]) {
      expect(button?.attributes).toMatchObject({ type: "button", "aria-haspopup": "menu", "aria-expanded": "false", "data-state": "closed" });
    }
    expect(ownerRole?.attributes).toHaveProperty("disabled");
    expect(editorRole?.attributes).not.toHaveProperty("disabled");
  });
});

describe("lazily loaded member overlays", () => {
  it("renders an Invite trigger identical to the placeholder", () => {
    const html = renderToStaticMarkup(createElement(InviteMemberDialog<(typeof roles)[number]>, {
      open: false,
      onOpenChange: noop,
      roles,
      role: "viewer",
      onRoleChange: noop,
      email: "",
      onEmailChange: noop,
      positions: [],
      positionsStatus: "ready",
      onRetryPositions: noop,
      positionKey: undefined,
      onPositionSelect: noop,
      onInvite: noop,
      inviting: false
    }));
    const [trigger] = buttonsLabelled(html, "Invite");
    const [placeholder] = buttonsLabelled(membersHtml, "Invite");
    expect(trigger).toBeDefined();
    expect(withoutGeneratedIds(trigger!)).toEqual(withoutGeneratedIds(placeholder!));
    // Closed: the dialog body is not rendered.
    expect(html).not.toContain("Invite Member");
  });

  it.each([
    ["an enabled", false, 1],
    ["a disabled", true, 0]
  ] as const)("renders %s Role trigger identical to its placeholder", (_label, disabled, placeholderIndex) => {
    const html = renderToStaticMarkup(createElement(MemberRoleMenu<(typeof roles)[number]>, {
      roles,
      currentRole: "editor",
      disabled,
      defaultOpen: false,
      onOpenChange: noop,
      onRoleSelect: noop
    }));
    const [trigger] = buttonsLabelled(html, "Role");
    const placeholder = buttonsLabelled(membersHtml, "Role")[placeholderIndex];
    expect(trigger).toBeDefined();
    expect(withoutGeneratedIds(trigger!)).toEqual(withoutGeneratedIds(placeholder!));
  });
});
