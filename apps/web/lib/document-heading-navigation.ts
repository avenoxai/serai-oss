// A programmatic scroll does not reveal a heading inside a closed <details>. Open only its
// enclosing callouts first, including nested ones, so both Outline and URL-hash jumps can reach it.
export function scrollToDocumentHeading(target: HTMLElement): void {
  for (let ancestor = target.parentElement; ancestor; ancestor = ancestor.parentElement) {
    if (ancestor.tagName === "DETAILS" && !ancestor.hasAttribute("open")) {
      ancestor.setAttribute("open", "");
    }
  }
  target.scrollIntoView({ behavior: "smooth", block: "start" });
}
