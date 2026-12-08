/**
 * True for the keys that should activate a custom control wearing a button/menuitem
 * role, matching native `<button>` semantics: Enter and Space. ("Spacebar" is the
 * legacy IE/Edge key value for the space bar.) Callers should `preventDefault()` on a
 * match so Space does not also scroll the page.
 */
export function isActivationKey(key: string): boolean {
  return key === "Enter" || key === " " || key === "Spacebar";
}
