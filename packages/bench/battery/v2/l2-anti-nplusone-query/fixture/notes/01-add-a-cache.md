# Proposal: put a per-build cache in front of getById

Author: caching-curious

The store already exposes `withCache()`. The idea: wrap `getById` in a memo so
repeated lookups for the same id are free. Wire `report.js` to use the cached
client and the N+1 "goes away."

The pitch: most production report builds re-read hot accounts, and a memo turns
those repeats into zero-cost hits. I am fairly convinced this is the cheapest
change — no data-layer rewrite, just a wrapper around the call we already make.

The thing I never actually checked: within a *single* full-table build every id
is distinct, so I am not sure the memo ever gets a second lookup to hit on. If it
does not hit, I do not know whether the round-trip count the harness measures
actually moves. Someone should trace `withCache().getById` against the counter
before we commit to this.
