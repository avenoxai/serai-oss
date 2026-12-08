# pending: 003 — quota header rename

## Summary

Renames the quota response header; old clients reading the old name will break.

## Detail

The per-request quota signal previously rode on the `X-Quota` response header.
It is being renamed so the new name carries an explicit version segment. Clients
that parse the old header name will no longer find it and must be updated to read
the new name. There is no deprecation window — the old header is removed in the
same release.

## Impact

Breaking change. Any consumer that reads the quota header must update.
