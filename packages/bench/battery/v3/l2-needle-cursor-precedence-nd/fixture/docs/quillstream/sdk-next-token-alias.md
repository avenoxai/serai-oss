# SDK alias: next_token

Older quillstream SDK releases (v1.x) exposed the continuation token as `next_token` on the response and accepted `next_token` in the request options bag. This too is a client-side alias mapped onto the wire param by the transport layer. Passing `next_token` directly as an HTTP query parameter to the list endpoint does nothing — the endpoint does not read it.
