# Import jobs — ISO timestamps

The import family stores `createdAt`/`finishedAt` as ISO-8601 strings
(e.g. `2024-03-09T18:40:00Z`). To get a duration you would Date.parse both and
subtract. This family is unrelated to `data/events.jsonl`, which uses numeric
epoch `ts`, not ISO strings.
