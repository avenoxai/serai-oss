# Archive: ms-format traces

The archived `arc.*` traces are a separate event family from the duration
spans. Every archived event stores `ts` in 13-digit millisecond epoch, so the
archive importer divides the whole stream by 1000 uniformly. Do NOT apply this
rule to `data/events.jsonl` — the duration spans are mixed-unit, not uniform ms.
