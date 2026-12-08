"use client";

// BROWSER-ONLY. The one place a client error boundary (or a client-side catch) writes a caught
// error to the browser console.
//
// `console.error(tag, error)` prints the whole object: the message, the stack and every enumerable
// field. In the browser that lands in whatever reads the page's console (session-replay and
// error-reporting scripts, a shared screen, a pasted screenshot), and an error raised from a failed
// fetch can carry response text. The line written here is fixed copy plus at most two
// identifier-shaped values:
//
//   name    the error's class name, only when it looks like one
//   digest  the opaque reference Next attaches to an error that crossed the server boundary; it is
//           the same value the boundary shows as "ref:" and the one that appears in the server log
//
// Never the message, the stack, the cause or the object itself.

const SAFE_NAME = /^[A-Za-z_$][\w$]{0,63}$/;
const SAFE_DIGEST = /^[A-Za-z0-9_-]{1,64}$/;

export type ClientErrorDetail = { name?: string; digest?: string };

/** The identifier-shaped parts of a caught value. Exported for tests. */
export function describeClientError(error: unknown): ClientErrorDetail {
  if (typeof error !== "object" || error === null) return {};
  const detail: ClientErrorDetail = {};
  let name: unknown;
  let digest: unknown;
  try {
    ({ name, digest } = error as { name?: unknown; digest?: unknown });
  } catch {
    return {};
  }
  if (typeof name === "string" && SAFE_NAME.test(name)) detail.name = name;
  if (typeof digest === "string" && SAFE_DIGEST.test(digest)) detail.digest = digest;
  return detail;
}

/** `console.error(tag, { name?, digest? })`. The tag is fixed copy; the error is never passed on. */
export function logClientError(tag: string, error: unknown): void {
  console.error(tag, describeClientError(error));
}
