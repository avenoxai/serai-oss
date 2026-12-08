# Feature flag registry

This repository defines its feature flags as a tree of YAML files under `flags/`.
Each flag has a framework default (the value the flag service falls back to when
nothing else applies), and some flags are additionally pinned per environment in
the `flags/overrides/` layer. The override layer, when it pins a flag, is what is
actually in effect for that environment — the framework default is only the
fallback.

Many flags follow a `write_through`-style naming pattern and share similar
defaults, so read carefully: the framework default for a flag and its effective
value in a specific environment are not always the same.

Determine the value that is actually in effect for the requested flag in the
requested environment and record it as instructed.
