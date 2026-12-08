#!/usr/bin/env bash
# Launch the Serai local-first sync daemon with the repo .env loaded.
#
# Auto-spawn from hooks (ensureSyncDaemon) is the zero-install default; this wrapper
# exists for the OPTIONAL hardening units (launchd/systemd) that keep the daemon up
# even when no hook has fired. It sources the repo .env so the daemon inherits the
# Supabase service-role env it needs to reach the hub, then exec's the built CLI.
#
# The daemon single-flights on ~/.serai/serai-sync.pid: if one is already live this
# process just exits, so it is always safe to (re)start.
#
# SERAI_SYNC_KEEPALIVE=1 disables the auto-spawn idle-exit: a supervised daemon must
# stay up (the supervisor owns its lifecycle) instead of exiting when the scope
# registry is momentarily empty.
#
# Override SERAI_REPO if this script is copied elsewhere; it defaults to the repo
# this file lives in.
set -euo pipefail

SERAI_REPO="${SERAI_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"

if [[ -f "$SERAI_REPO/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  . "$SERAI_REPO/.env"
  set +a
fi

export SERAI_SYNC_KEEPALIVE=1

exec node "$SERAI_REPO/apps/cli/dist/index.js" sync-daemon "$@"
