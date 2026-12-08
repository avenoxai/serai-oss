# Metrics

`marlinq.ingest.replay_rejected` counts events dropped for being outside the
replay window. A spike right after a config change is the off-by-unit signature.
