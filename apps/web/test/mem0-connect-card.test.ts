import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { Mem0ConnectCard } from "../components/ui-bits/mem0-connect-card";

const render = (connected: boolean) => renderToStaticMarkup(createElement(Mem0ConnectCard, { connected }));

describe("Mem0ConnectCard", () => {
  it("always shows the three onboarding steps with their commands", () => {
    const html = render(false);
    expect(html).toContain("Step 1");
    expect(html).toContain("Step 2");
    expect(html).toContain("Step 3");
    expect(html).toContain("hub mem0-detect");
    expect(html).toContain("hub mem0-import --recordsFile mem0-dump.json --apply");
  });

  it("when NOT connected, shows the connect-existing bootstrap command", () => {
    const html = render(false);
    expect(html).toContain("hub mem0-bootstrap --mem0UserId");
  });

  it("when connected, replaces the connect command with a linked-state pill", () => {
    const html = render(true);
    expect(html).toContain("connected");
    expect(html).toContain("raw key lives in the vault");
    expect(html).not.toContain("hub mem0-bootstrap --mem0UserId");
  });

  it("frames mem0 as the recall engine and the hub as the system of record (the locked design)", () => {
    const html = render(false);
    expect(html).toMatch(/semantic-recall engine/i);
    expect(html).toMatch(/custody/i);
  });

  it("is rendered on the memory page wired to the connection's presence", () => {
    const page = readFileSync(new URL("../app/app/memory/page-client.tsx", import.meta.url), "utf8");
    expect(page).toContain("import { Mem0ConnectCard }");
    expect(page).toContain("<Mem0ConnectCard connected={Boolean(connection)} />");
  });
});
