/**
 * Visually-hidden "skip to content" anchor — the first focusable element on a page,
 * revealed on keyboard focus so keyboard / assistive-tech users can jump past the nav
 * chrome (the sidebar + topbar on the hub, the nav on the landing) straight to the main
 * region. The matching target must carry `id={targetId}` and `tabIndex={-1}` so following
 * the anchor moves focus into the content rather than just scrolling.
 *
 * Pure presentational markup — intentionally has no "use client" so it can be dropped into
 * either a server (landing) or client (hub shell) tree.
 */
export function SkipToContent({ targetId = "main-content" }: { targetId?: string }) {
  return (
    <a
      href={`#${targetId}`}
      className="sr-only rounded-md bg-background px-3 py-2 text-sm font-medium text-foreground shadow ring-1 ring-ring focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-[100]"
    >
      Skip to content
    </a>
  );
}
