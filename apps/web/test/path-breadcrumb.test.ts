import { describe, expect, it, vi } from "vitest";
import { isValidElement, type ReactElement } from "react";
import { PathBreadcrumb, splitPathCrumbs } from "../components/ui-bits/path-breadcrumb";

// Recursively collect every React element in a tree (depth-first), so we can
// inspect structure/handlers without a DOM. The component is hookless, so calling
// it as a function and walking the returned tree is safe in the node environment.
function collectElements(node: unknown, acc: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, acc);
    return acc;
  }
  if (!isValidElement(node)) return acc;
  acc.push(node);
  const kids = (node.props as { children?: unknown }).children;
  if (kids !== undefined) collectElements(kids, acc);
  return acc;
}

// Pull the directly-rendered text out of an element (string children, joined).
function textOf(el: ReactElement): string {
  const kids = (el.props as { children?: unknown }).children;
  const list = Array.isArray(kids) ? kids : [kids];
  return list.filter((k): k is string => typeof k === "string").join("");
}

describe("splitPathCrumbs", () => {
  it("splits a deep path into folder crumbs with cumulative prefixes and a stripped leaf", () => {
    const crumbs = splitPathCrumbs("project/serai/launch/Playbook.md");
    expect(crumbs).toEqual([
      { name: "project", prefix: "project", isLeaf: false },
      { name: "serai", prefix: "project/serai", isLeaf: false },
      { name: "launch", prefix: "project/serai/launch", isLeaf: false },
      { name: "Playbook", prefix: "project/serai/launch/Playbook.md", isLeaf: true }
    ]);
  });

  it("keeps the real .md extension in the leaf prefix while stripping it from the display name", () => {
    const crumbs = splitPathCrumbs("notes/Today.md");
    const leaf = crumbs.at(-1)!;
    expect(leaf.isLeaf).toBe(true);
    expect(leaf.name).toBe("Today");
    expect(leaf.prefix).toBe("notes/Today.md");
  });

  it("returns a single leaf crumb for a root-level doc", () => {
    expect(splitPathCrumbs("Playbook.md")).toEqual([{ name: "Playbook", prefix: "Playbook.md", isLeaf: true }]);
  });

  it("treats a root-level doc with no extension as a single leaf and leaves the name intact", () => {
    expect(splitPathCrumbs("README")).toEqual([{ name: "README", prefix: "README", isLeaf: true }]);
  });

  it("marks exactly one crumb as the leaf", () => {
    const crumbs = splitPathCrumbs("a/b/c/d.md");
    expect(crumbs.filter((c) => c.isLeaf)).toHaveLength(1);
    expect(crumbs.at(-1)!.isLeaf).toBe(true);
    expect(crumbs.slice(0, -1).every((c) => !c.isLeaf)).toBe(true);
  });

  describe("edge cases", () => {
    it("returns [] for an empty string", () => {
      expect(splitPathCrumbs("")).toEqual([]);
    });

    it("returns [] for a whitespace-only path", () => {
      expect(splitPathCrumbs("   ")).toEqual([]);
    });

    it("returns [] for a path that is only slashes", () => {
      expect(splitPathCrumbs("///")).toEqual([]);
    });

    it("ignores a leading slash", () => {
      const crumbs = splitPathCrumbs("/project/Playbook.md");
      expect(crumbs.map((c) => c.prefix)).toEqual(["project", "project/Playbook.md"]);
    });

    it("ignores a trailing slash (last real segment is still the leaf)", () => {
      const crumbs = splitPathCrumbs("project/serai/");
      expect(crumbs).toEqual([
        { name: "project", prefix: "project", isLeaf: false },
        { name: "serai", prefix: "project/serai", isLeaf: true }
      ]);
    });

    it("collapses doubled slashes into no empty segments", () => {
      const crumbs = splitPathCrumbs("project//serai///Playbook.md");
      expect(crumbs.map((c) => c.prefix)).toEqual(["project", "project/serai", "project/serai/Playbook.md"]);
    });

    it("strips a trailing .md case-insensitively for the leaf display name", () => {
      expect(splitPathCrumbs("notes/Capital.MD").at(-1)!.name).toBe("Capital");
    });

    it("only strips a trailing .md (an embedded .md token is left alone)", () => {
      const leaf = splitPathCrumbs("notes/readme.md.txt").at(-1)!;
      expect(leaf.name).toBe("readme.md.txt");
      expect(leaf.prefix).toBe("notes/readme.md.txt");
    });
  });
});

describe("PathBreadcrumb", () => {
  it("renders nothing for an empty path", () => {
    expect(PathBreadcrumb({ path: "" })).toBeNull();
  });

  it("renders one segment wrapper per crumb", () => {
    const el = PathBreadcrumb({ path: "project/serai/Playbook.md" }) as ReactElement;
    expect(isValidElement(el)).toBe(true);
    const segments = (el.props as { children: ReactElement[] }).children;
    expect(Array.isArray(segments)).toBe(true);
    expect(segments).toHaveLength(3);
  });

  it("renders folder crumbs as buttons whose onClick calls onOpenFolder with the cumulative prefix", () => {
    const onOpenFolder = vi.fn();
    const el = PathBreadcrumb({ path: "project/serai/launch/Playbook.md", onOpenFolder }) as ReactElement;

    const buttons = collectElements(el).filter((node) => node.type === "button");
    expect(buttons).toHaveLength(3); // three folders, leaf is not a button

    // Buttons are emitted in path order, so their labels and prefixes track the folders.
    expect(buttons.map(textOf)).toEqual(["project", "serai", "launch"]);

    for (const button of buttons) {
      (button.props as { onClick: () => void }).onClick();
    }
    expect(onOpenFolder.mock.calls).toEqual([["project"], ["project/serai"], ["project/serai/launch"]]);
  });

  it("does not render the leaf as a button or wire a handler to it", () => {
    const onOpenFolder = vi.fn();
    const el = PathBreadcrumb({ path: "project/serai/Playbook.md", onOpenFolder }) as ReactElement;

    const buttons = collectElements(el).filter((node) => node.type === "button");
    // No button carries the leaf display name.
    expect(buttons.some((b) => textOf(b) === "Playbook")).toBe(false);

    // The leaf is marked as the current page and is not interactive.
    const leaf = collectElements(el).find((node) => (node.props as { ["aria-current"]?: string })["aria-current"] === "page");
    expect(leaf).toBeDefined();
    expect(textOf(leaf!)).toBe("Playbook");
    expect((leaf!.props as { onClick?: unknown }).onClick).toBeUndefined();
  });

  it("renders folder crumbs as muted non-button spans when no handler is provided", () => {
    const el = PathBreadcrumb({ path: "project/serai/Playbook.md" }) as ReactElement;
    const buttons = collectElements(el).filter((node) => node.type === "button");
    expect(buttons).toHaveLength(0);

    // Folder labels still render as text, just not clickable.
    const texts = collectElements(el).map(textOf);
    expect(texts).toContain("project");
    expect(texts).toContain("serai");
    expect(texts).toContain("Playbook");
  });

  it("renders a root-level doc as a single non-clickable leaf", () => {
    const onOpenFolder = vi.fn();
    const el = PathBreadcrumb({ path: "Playbook.md", onOpenFolder }) as ReactElement;

    const segments = (el.props as { children: ReactElement[] }).children;
    expect(segments).toHaveLength(1);

    const buttons = collectElements(el).filter((node) => node.type === "button");
    expect(buttons).toHaveLength(0);

    const leaf = collectElements(el).find((node) => (node.props as { ["aria-current"]?: string })["aria-current"] === "page");
    expect(leaf).toBeDefined();
    expect(textOf(leaf!)).toBe("Playbook");
  });

  it("does not invoke onOpenFolder during render (only on click)", () => {
    const onOpenFolder = vi.fn();
    PathBreadcrumb({ path: "a/b/c.md", onOpenFolder });
    expect(onOpenFolder).not.toHaveBeenCalled();
  });
});
