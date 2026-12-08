# Latency p95 metrics

The latency family records `lat_ms` histograms and reports p50/p95/p99 in
milliseconds. These are duration *measurements*, not span endpoints — there is
no start/end pair to subtract. They never feed the duration-report total.
