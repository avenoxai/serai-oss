type ClipboardWriter = Pick<Clipboard, "writeText">;

export type ClipboardCopyOptions = {
  clipboard?: ClipboardWriter | null;
  fallback?: (text: string) => boolean;
};

export type ClipboardCopyResult = { ok: true } | { ok: false; error: string };

function browserClipboard(): ClipboardWriter | null {
  return typeof navigator !== "undefined" ? (navigator.clipboard ?? null) : null;
}

function legacyCopy(text: string): boolean {
  if (typeof document === "undefined" || typeof document.execCommand !== "function") return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand("copy");
  } finally {
    document.body.removeChild(textarea);
  }
}

export async function copyTextToClipboard(
  text: string,
  options: ClipboardCopyOptions = {}
): Promise<ClipboardCopyResult> {
  const clipboard = options.clipboard === undefined ? browserClipboard() : options.clipboard;
  const fallback = options.fallback ?? legacyCopy;

  if (clipboard) {
    try {
      await clipboard.writeText(text);
      return { ok: true };
    } catch {
      // Browsers can expose Clipboard but deny it outside a secure/user-gesture context.
      // Try the legacy selection path before reporting failure.
    }
  }

  try {
    if (fallback(text)) return { ok: true };
  } catch {
    // Normalize fallback failures into one honest, retryable result.
  }
  return { ok: false, error: "Could not copy the key. Select it and copy manually." };
}
