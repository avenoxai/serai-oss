import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { WarRoomExecutionLog } from "@serai/core";
import { LogRow } from "../app/app/activity/war-room-live";

function read(rel: string): string {
  return readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
}

// Behavioral guard: extracting the war-room log row into a module-level React.memo must not change
// what it renders. Render it directly and assert every log field still appears in the markup.
describe("war-room LogRow (extracted memo row)", () => {
  const log = {
    id: "log_1",
    sequence: 42,
    surface: "codex",
    message: "executed tool github.push_branch",
    lane: "write",
    level: "info",
    eventType: "tool.final"
  } as unknown as WarRoomExecutionLog;

  it("renders the log's sequence, surface, message, lane, level, and event type", () => {
    const html = renderToStaticMarkup(createElement(LogRow, { log }));
    expect(html).toContain("#42");
    expect(html).toContain("codex");
    expect(html).toContain("executed tool github.push_branch");
    expect(html).toContain("write");
    expect(html).toContain("info");
    expect(html).toContain("tool.final");
  });
});

// Source guards so the memoizations can't be silently reverted (output is unchanged, so these
// optimizations have no behavioral surface to assert beyond their presence).
describe("render memoization is in place", () => {
  it("war-room: LogRow is a module-level memo and the reverse is baked into the filtered memo", () => {
    const warRoom = read("../app/app/activity/war-room-live.tsx");
    expect(warRoom).toContain("export const LogRow = memo(");
    expect(warRoom).toContain(".slice().reverse()");
    expect(warRoom).toContain("filteredLogs.map((log) => (");
    // The per-render spread+reverse in JSX is gone.
    expect(warRoom).not.toContain("[...filteredLogs].reverse()");
  });

  it("documents: TreeNodes is memoized and the palette gets a stable memoized projection", () => {
    const docs = read("../app/app/documents/documents-browser.tsx");
    const tree = read("../app/app/documents/document-tree-view.tsx");
    expect(tree).toContain("export const DocumentTreeView = memo(DocumentTreeNodes)");
    expect(docs).toContain("<DocumentTreeView nodes={dashboard.tree}");
    expect(docs).toContain("const paletteDocuments = useMemo(");
    expect(docs).toContain("documents={paletteDocuments}");
  });
});
