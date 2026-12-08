# Incident 2026-03: replay rejections spike

Root cause: an operator set the deciseconds replay key to 6 (reasoning "6.3s ->
6") which is 0.6s of tolerance and rejected almost everything. Fix was to set it
to the correct deciseconds integer (6.3s = 63). Postmortem action: documented
the unit clearly in units-and-suffixes.md.
