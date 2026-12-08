#!/usr/bin/env bash
#
# Host-owned scheduler wake tick for Serai.
#
# This script intentionally lives outside packages/core: core exposes passive
# schedule evaluators, while the host decides the cadence.
set -euo pipefail

die() {
  printf '[serai-scheduler-wake:FAIL] %s\n' "$*" >&2
  exit 1
}

: "${SERAI_SCHEDULER_WORKSPACE_ID:?Set SERAI_SCHEDULER_WORKSPACE_ID to the workspace whose due schedules should wake.}"
: "${SERAI_SCHEDULER_ACTOR_ID:?Set SERAI_SCHEDULER_ACTOR_ID to the host actor used for schedule wake receipts.}"

# The wake tick runs the CLI from source on the HOST (the serai-web container is a stripped
# Next standalone bundle with no CLI). A Docker-only host provisioning builds only in Docker,
# so fail loudly with the missing prerequisite instead of letting the timer die every 5
# minutes with an inscrutable "pnpm: not found".
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
command -v pnpm >/dev/null 2>&1 \
  || die "pnpm is not on PATH. The scheduler wake timer needs host Node + pnpm and a 'pnpm install' at ${repo_root} (see docs/DEPLOY.md, Scheduler wake loop)."
[ -d "${repo_root}/node_modules" ] \
  || die "${repo_root}/node_modules is missing. Run 'pnpm install' at ${repo_root} — the Docker image's deps are not visible to the host (see docs/DEPLOY.md, Scheduler wake loop)."

if [ -z "${SERAI_STORE_PATH:-}" ]; then
  if [ -z "${SUPABASE_SERVICE_ROLE_KEY:-}" ]; then
    die "set SERAI_STORE_PATH or SUPABASE_SERVICE_ROLE_KEY so the wake loop sees durable schedules across processes."
  fi
  if [ -z "${SUPABASE_URL:-}" ] && [ -z "${NEXT_PUBLIC_SUPABASE_URL:-}" ]; then
    die "set SUPABASE_URL or NEXT_PUBLIC_SUPABASE_URL with SUPABASE_SERVICE_ROLE_KEY."
  fi
fi

args=(
  "--workspace" "$SERAI_SCHEDULER_WORKSPACE_ID"
  "--actor" "$SERAI_SCHEDULER_ACTOR_ID"
  "--surface" "${SERAI_SCHEDULER_SURFACE:-cli}"
  "--json"
)

if [ -n "${SERAI_SCHEDULER_PROJECT_ID:-}" ]; then
  args+=("--project" "$SERAI_SCHEDULER_PROJECT_ID")
fi

if [ -n "${SERAI_SCHEDULER_NOW:-}" ]; then
  args+=("--nextRunAt" "$SERAI_SCHEDULER_NOW")
fi

exec pnpm --filter @serai/cli dev schedules-due "${args[@]}"
