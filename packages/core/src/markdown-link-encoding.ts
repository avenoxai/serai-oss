// A URI component inside a Markdown destination must also escape parentheses: encodeURIComponent
// leaves them literal, where they can terminate the link (and our bounded link parser rejects them).
export function encodeMarkdownLinkComponent(value: string): string {
  return encodeURIComponent(value).replace(/\(/g, "%28").replace(/\)/g, "%29");
}

export function encodeMarkdownLinkPath(path: string): string {
  return path.split("/").map(encodeMarkdownLinkComponent).join("/");
}
