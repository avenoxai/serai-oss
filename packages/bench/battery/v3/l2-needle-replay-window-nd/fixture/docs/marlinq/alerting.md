# Alerting

We page when the replay-rejection rate climbs, which usually means the replay
window was edited to the wrong unit and is now rejecting legitimate traffic.
Check the `_ds` value first.
