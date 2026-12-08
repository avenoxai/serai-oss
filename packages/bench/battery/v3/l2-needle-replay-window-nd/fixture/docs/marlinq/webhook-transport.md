# Webhook transport

Transport-level limits (body size, request timeout, keepalive) live in
`webhook.yaml`. The `accept_skew_hint_seconds` there is a display hint shown in
the dashboard, not an enforced tolerance.
