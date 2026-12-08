import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DocumentGardenerCard } from "../app/app/documents/document-gardener-card";
import { StatusPill } from "../components/ui-bits/status-pill";
import type { DocumentsDashboard } from "../lib/dao/documents";

function dashboard(
  gardener: DocumentsDashboard["gardener"]
): DocumentsDashboard {
  return {
    source: "demo",
    workspaceId: "workspace-test",
    viewerCanWrite: false,
    tree: [],
    documents: [],
    provenance: {},
    gardener
  };
}

function summary(counts: Pick<DocumentsDashboard["gardener"]["summary"], "needsReindex" | "stale" | "unresolvedLinks">) {
  return {
    total: 0,
    byState: { active: 0, stale: 0, "needs-reindex": 0, canonical: 0, compiled: 0, archived: 0 },
    coveredByCompiled: 0,
    ...counts
  };
}

function findButton(node: ReactNode, signalId: string): ReactElement<{ onClick: () => void }> | undefined {
  if (!isValidElement(node)) return undefined;
  const element = node as ReactElement<{ children?: ReactNode; onClick?: () => void }>;
  if (element.type === "button" && element.key === signalId) {
    return element as ReactElement<{ onClick: () => void }>;
  }
  const children = element.props.children;
  for (const child of Array.isArray(children) ? children : [children]) {
    const match = findButton(child, signalId);
    if (match) return match;
  }
  return undefined;
}

describe("DocumentGardenerCard", () => {
  it("renders the empty summary and maintenance state", () => {
    const html = renderToStaticMarkup(createElement(DocumentGardenerCard, {
      dashboard: dashboard({
        summary: summary({ needsReindex: 0, stale: 0, unresolvedLinks: 0 }),
        recommendations: []
      }),
      onOpenDocument: () => {}
    }));

    expect(html).toContain("Gardener");
    expect(html).toContain("No document maintenance signals.");
    expect(html).toContain('class="font-semibold text-foreground">0</div><div class="text-muted-foreground">reindex');
    for (const label of ["stale", "links"]) {
      expect(html).toContain(`class="font-semibold text-foreground">0</div><div class="text-muted-foreground">${label}`);
    }
    expect(html).toContain(renderToStaticMarkup(createElement(StatusPill, { tone: "healthy", children: 0 })));
    expect(html).not.toContain("<button");
  });

  it("renders summary counts plus every action and severity label", () => {
    const actions = [
      ["refresh-stale", "Refresh", "high"],
      ["reindex", "Reindex", "medium"],
      ["repair-links", "Repair links", "low"],
      ["suggest-related", "Related", "info"],
      ["suggest-link", "Link", "high"],
      ["prefer-compiled", "Compiled", "medium"],
      ["promote-canonical", "Canonical", "low"],
      ["archive-candidate", "Archive", "info"]
    ] as const;
    const html = renderToStaticMarkup(createElement(DocumentGardenerCard, {
      dashboard: dashboard({
        summary: summary({ needsReindex: 2, stale: 3, unresolvedLinks: 5 }),
        recommendations: actions.map(([action, _label, severity], index) => ({
          id: `signal-${index}`,
          action,
          severity,
          documentId: `document-${index}`,
          path: index === 0 ? "notes/alpha.md" : undefined,
          reason: `Reason ${index}`
        }))
      }),
      onOpenDocument: () => {}
    }));

    for (const [count, label] of [[2, "reindex"], [3, "stale"], [5, "links"]]) {
      expect(html).toContain(`>${count}</div><div class="text-muted-foreground">${label}`);
    }
    expect(html).toContain(renderToStaticMarkup(createElement(StatusPill, { tone: "pending", children: 8 })));
    expect(html.match(/<button /g)).toHaveLength(actions.length);
    const buttons = html.match(/<button[\s\S]*?<\/button>/g)!;
    const icons = ["refresh-cw", "refresh-cw", "link2", "link2", "link2", "wrench", "wrench", "archive"];
    actions.forEach(([, label, severity], index) => {
      expect(buttons[index]).toContain(`>${label}</span>`);
      expect(buttons[index]).toContain(`>${severity}</span>`);
      expect(buttons[index]).toContain(`lucide-${icons[index]}`);
      expect(buttons[index]).toContain(`Reason ${index}`);
      expect(buttons[index]).toContain(index === 0 ? "notes/alpha.md" : `document-${index}`);
    });
    for (const [, label, severity] of actions) {
      expect(html).toContain(`>${label}</span>`);
      expect(html).toContain(`>${severity}</span>`);
    }
    expect(html).toContain("notes/alpha.md");
    expect(html).toContain("document-1");
  });

  it.each([
    ["high", "destructive"],
    ["medium", "pending"],
    ["low", "neutral"],
    ["info", "idle"]
  ] as const)("preserves the %s severity tone", (severity, tone) => {
    const html = renderToStaticMarkup(createElement(DocumentGardenerCard, {
      dashboard: dashboard({
        summary: summary({ needsReindex: 0, stale: 0, unresolvedLinks: 0 }),
        recommendations: [{ id: "signal-tone", action: "refresh-stale", severity, documentId: "doc-tone", reason: "Needs attention" }]
      }),
      onOpenDocument: () => {}
    }));
    expect(html).toContain(renderToStaticMarkup(createElement(StatusPill, { tone, children: severity })));
  });

  it("preserves an empty path instead of replacing it with the document id", () => {
    const html = renderToStaticMarkup(createElement(DocumentGardenerCard, {
      dashboard: dashboard({
        summary: summary({ needsReindex: 0, stale: 0, unresolvedLinks: 0 }),
        recommendations: [{ id: "signal-empty", action: "reindex", severity: "low", documentId: "doc-empty", path: "", reason: "Index missing" }]
      }),
      onOpenDocument: () => {}
    }));
    expect(html).toContain('<div class="truncate text-xs text-muted-foreground"></div>');
    expect(html).not.toContain("doc-empty");
  });

  it("opens each recommendation's document id rather than its signal id", () => {
    const onOpenDocument = vi.fn();
    const element = DocumentGardenerCard({
      dashboard: dashboard({
        summary: summary({ needsReindex: 1, stale: 0, unresolvedLinks: 0 }),
        recommendations: [{
          id: "signal-alpha",
          action: "reindex",
          severity: "medium",
          documentId: "document-alpha",
          reason: "Index is stale"
        }, {
          id: "signal-beta",
          action: "repair-links",
          severity: "low",
          documentId: "document-beta",
          reason: "Links need repair"
        }]
      }),
      onOpenDocument
    });

    const button = findButton(element, "signal-alpha");
    expect(button).toBeDefined();
    expect(onOpenDocument).not.toHaveBeenCalled();
    button!.props.onClick();
    expect(onOpenDocument).toHaveBeenCalledExactlyOnceWith("document-alpha");
    const secondButton = findButton(element, "signal-beta");
    expect(secondButton).toBeDefined();
    secondButton!.props.onClick();
    expect(onOpenDocument.mock.calls).toEqual([["document-alpha"], ["document-beta"]]);
  });
});
