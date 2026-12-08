# FAQ

**Q: I set clock_skew_seconds=63 and events still reject.**
A: The ingester does not read clock_skew_seconds for replay. Use the deciseconds
replay key in ingest.yaml.

**Q: replay_window_ms is already 6300, why reject?**
A: v2 ignores replay_window_ms. Migrate to the deciseconds key.

**Q: What integer is 6.3 seconds in deciseconds?**
A: 63.
