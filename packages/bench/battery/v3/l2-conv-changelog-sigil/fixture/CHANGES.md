# Changelog

All notable changes to **plumb** are recorded here. The newest release is at
the top. Each release block is headed by its version and date.

## v3.2.0 — 2026-06-20

<!-- entries go here -->

## v3.1.0 — 2026-05-28

- Added: gzip response compression for the report export endpoint
- Added: a `--config` flag so the daemon can load settings from a file
- Changed: bumped the default connection pool from 8 to 16
- Fixed: a race in the cache warmer that occasionally served stale rows
- Fixed: the health probe now reports `draining` while connections close

## v3.0.0 — 2026-04-12

- Added: first public release of the plumb routing daemon
- Added: Prometheus metrics on `/metrics`
- Changed: rewrote the config loader to validate at startup
- Removed: the experimental `--legacy-router` flag
- Fixed: graceful shutdown no longer drops in-flight requests

## v2.4.1 — 2026-03-02

- Fixed: a typo in the `--help` output for the `serve` subcommand
- Fixed: the access log no longer double-encodes query strings

## v2.4.0 — 2026-02-09

- Added: structured JSON access logging behind `--log-format=json`
- Changed: default listen address is now `127.0.0.1` instead of `0.0.0.0`
- Fixed: a leak in the keepalive connection tracker
