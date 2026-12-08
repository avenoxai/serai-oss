import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithHubProviders } from "./helpers/render-with-hub-providers";

const { queryMock } = vi.hoisted(() => ({
  queryMock: vi.fn()
}));

vi.mock("../lib/query/hooks", () => ({
  useDashboardQuery: (...args: unknown[]) => queryMock(...args)
}));

import { CrewPageClient } from "../app/app/crew/page-client";
import { MemoryPageClient } from "../app/app/memory/page-client";
import { SoulPageClient } from "../app/app/soul/page-client";

describe("soul, memory, and crew page error states", () => {
  beforeEach(() => {
    queryMock.mockReset();
    queryMock.mockReturnValue({
      isPending: false,
      isError: true,
      error: new Error("permission denied for relation page_dashboard")
    });
  });

  it.each([
    {
      name: "soul",
      Page: SoulPageClient,
      title: "Soul",
      panelTitle: "Data unavailable"
    },
    {
      name: "memory",
      Page: MemoryPageClient,
      title: "Memory Provider",
      panelTitle: "Memory unavailable"
    },
    {
      name: "crew",
      Page: CrewPageClient,
      title: "Crew",
      panelTitle: "Data unavailable"
    }
  ])("renders the $name dashboard error branch as a DataStatePanel", ({ Page, title, panelTitle }) => {
    const html = renderWithHubProviders(createElement(Page));

    expect(html).toContain(title);
    expect(html).toContain(panelTitle);
    expect(html).toContain("Access denied.");
    expect(html).toContain("permission denied for relation page_dashboard");
    expect(html).not.toContain("data-serai-route-loading");
  });
});
