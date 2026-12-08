// /v2/stream consumer — totally different endpoint, no cursors, push-based.
// IRRELEVANT to /v2/list. Included only because people grep for "list" and
// land here by accident. Do not model fetch-all.mjs on this.
export function subscribeStream(onRecord) {
  // pretend websocket; the real one just resolves immediately in tests
  return { close() {}, on: (_evt, cb) => onRecord && cb });
}
