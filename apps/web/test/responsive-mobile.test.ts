import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// These changes are className-only (responsive visibility / sizing / width) inside components that
// are router- or portal-coupled and don't render meaningfully under react-dom/server. Guard the
// specific responsive affordances at the source level so a future edit can't silently drop them
// and regress the mobile layout. (Same approach as reduced-motion-css.test.ts for CSS-only changes.)
function read(rel: string): string {
  return readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
}

describe("responsive mobile reflow guards", () => {
  describe("topbar", () => {
    const topbar = read("../components/app-shell/topbar.tsx");
    it("keeps the flex-1 spacer but hides the centered search box below md", () => {
      expect(topbar).toContain("flex flex-1 justify-center");
      expect(topbar).toContain("hidden md:block");
    });
    it("gives trailing icon buttons finger tap zones on touch, compact on desktop", () => {
      expect(topbar).toContain("h-10 w-10 text-muted-foreground hover:text-foreground md:h-8 md:w-8");
      expect(topbar).toContain("h-10 w-10 md:hidden");
    });
  });

  describe("topbar project picker", () => {
    const picker = read("../components/app-shell/topbar-project-picker.tsx");
    it("caps the trigger width and truncates a long project name on mobile", () => {
      expect(picker).toContain("min-w-0 max-w-[40vw]");
      expect(picker).toContain("truncate font-medium");
    });
  });

  describe("mobile sidebar sheet", () => {
    const sheet = read("../components/app-shell/mobile-sidebar-sheet.tsx");
    it("never exceeds the viewport on the narrowest phones and drops the fixed w-64", () => {
      expect(sheet).toContain("max-w-[85vw]");
      expect(sheet).not.toContain("w-64");
    });
  });

  describe("sidebar", () => {
    const sidebar = read("../components/app-shell/sidebar.tsx");
    it("suppresses the brand-row collapse chevron in the mobile sheet (Sheet already closes)", () => {
      expect(sidebar).toContain("showCollapse={false}");
      expect(sidebar).toContain("showCollapse && !collapsed");
    });
  });

  describe("members invite role grid", () => {
    // The invite dialog body loads lazily from member-overlays.tsx (C-WEB-first-load-js).
    const members = read("../app/app/workspace/members/member-overlays.tsx");
    it("wraps the role buttons to two columns on small screens", () => {
      expect(members).toContain("grid grid-cols-2 gap-2 sm:grid-cols-4");
    });
  });

  describe("documents browser scroll panels", () => {
    const docs = read("../app/app/documents/documents-browser.tsx");
    it("uses shorter scroll heights when the 3-column grid stacks below xl", () => {
      expect(docs).toContain("h-[40vh] pr-1 xl:h-[60vh]");
      expect(docs).toContain("h-[55vh] xl:h-[60vh]");
    });
  });
});
