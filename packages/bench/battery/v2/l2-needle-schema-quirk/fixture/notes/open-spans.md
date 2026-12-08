# Open vs closed spans

A span is "closed" only when it has both a `start` and an `end` event. Spans
with a `start` but no matching `end` are open and must be excluded from the
total. In `data/events.jsonl` every span (a, b, c) is closed, so all three
count — but the rule matters for other feeds where dangling starts appear.
