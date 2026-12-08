import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { queryMock, scopeMock } = vi.hoisted(() => ({
  queryMock: vi.fn(),
  scopeMock: vi.fn()
}));

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children?: ReactNode }) => ({
    type: "a",
    props: { href, children },
    key: null
  })
}));

vi.mock("@/components/app-shell/hub-scope-context", () => ({
  useHubScope: () => scopeMock()
}));

vi.mock("@/lib/query/hooks", () => ({
  useDashboardQuery: (...args: unknown[]) => queryMock(...args)
}));

import { AreaLandingPage } from "../../components/app-shell/area-landing.js";
import { DataStatePanel } from "../../components/ui-bits/data-state-panel.js";
import { CommandCenterPageClient } from "../../app/app/command-center/page-client.js";

function flatten(node: ReactNode): ReactElement[] {
  if (!isValidElement(node)) return [];
  const children = (node.props as { children?: ReactNode }).children;
  const childList = Array.isArray(children) ? children : [children];
  return [node, ...childList.flatMap(flatten)];
}

describe("Command Center query states", () => {
  beforeEach(() => {
    queryMock.mockReset();
    scopeMock.mockReset();
    scopeMock.mockReturnValue({ workspaceId: "ws_current", projectId: "proj_current" });
  });

  it("renders a data-state panel instead of a healthy landing when the dashboard request fails", () => {
    queryMock.mockReturnValue({
      isPending: false,
      isError: true,
      error: new Error("Authentication required.")
    });

    const page = CommandCenterPageClient() as ReactElement;
    const nodes = flatten(page);
    const panel = nodes.find((node) => node.type === DataStatePanel);

    expect(panel).toBeDefined();
    expect((panel?.props as { state: { kind: string } }).state.kind).toBe("unauthorized");
    expect(nodes.some((node) => node.type === AreaLandingPage)).toBe(false);
  });

  it("still renders the operational landing after a successful completed setup", () => {
    queryMock.mockReturnValue({
      isPending: false,
      isError: false,
      data: {
        data: {
          agents: { source: "demo", agents: [] },
          setup: { source: "demo", activationComplete: true }
        }
      }
    });

    const page = CommandCenterPageClient() as ReactElement;
    expect(flatten(page).some((node) => node.type === AreaLandingPage)).toBe(true);
  });
});
