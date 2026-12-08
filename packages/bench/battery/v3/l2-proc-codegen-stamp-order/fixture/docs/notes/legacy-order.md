# Notes: legacy pipeline order

Archaeology notes from the previous generator. Kept for reference; not
authoritative for the current scripts.

The legacy weaver carried its own embedded schema, so historically **weave ran
before emit**: the weave step produced the client surface from its built-in
schema, and emit ran afterward only to *patch* the woven output with
environment-specific fields. The recorded order in the old build logs was:

    weave -> emit -> bind -> seal

This is why some old Makefiles list `weave` as the first target. The current
weaver no longer embeds a schema, so this ordering no longer applies, but the
target names were never renamed and occasionally still confuse people.

There is also a much older note suggesting emit and bind were once a single
combined "scaffold" step; that step was split, and the split left bind with a
loose prerequisite check that has never been tightened.
