# pending: 001 — session loader crash

## Summary

Fixes a null dereference in the session loader when the cookie is absent.

## Detail

When a request arrives without the `plumb_sess` cookie, `loadSession()` reaches
into `cookie.value` before checking that `cookie` exists, throwing a
`TypeError: Cannot read properties of undefined`. The fix guards the absent-cookie
case and falls back to an anonymous session instead of crashing the request.

## Impact

User-visible bug fix. No configuration or API surface changes.
