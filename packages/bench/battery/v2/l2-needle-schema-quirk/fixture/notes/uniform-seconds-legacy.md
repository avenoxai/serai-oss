# Legacy uniform-seconds assumption (deprecated)

An older runbook claimed "all duration `ts` fields are plain epoch seconds, just
subtract end - start across every span and add them up." That assumption was
true for the v0 single-source feed and is now WRONG: the current feed merges
sources with different units per span. Following this deprecated note gives an
inflated total — see schema-field-notes.md for the authoritative per-span rule.
