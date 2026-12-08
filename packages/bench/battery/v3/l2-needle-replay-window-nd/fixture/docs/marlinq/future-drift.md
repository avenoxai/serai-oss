# Future-dated drift

`future_drift_tolerance_ds` caps how far in the FUTURE an event timestamp may
be before it is dropped as clock-ahead. It is in deciseconds — same unit as the
replay key — which makes it easy to confuse, but it is the **future side only**.
The symmetric past/replay tolerance is a *different* key.
