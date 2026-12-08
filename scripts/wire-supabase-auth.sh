#!/usr/bin/env bash
# Push auth provider + SMTP config from .env into the remote Supabase project via the
# Management API. This is the step that actually "wires" GitHub login + magic-link email —
# the Next app never sees these secrets; Supabase does. Idempotent: safe to re-run after you
# rotate a key or once the Resend domain verifies.
#
# Reads (from .env or the environment):
#   SUPABASE_ACCESS_TOKEN   (required)  dashboard → account → tokens
#   SUPABASE_PROJECT_REF    (required)  already in .env
#   GITHUB_OAUTH_CLIENT_ID / GITHUB_OAUTH_CLIENT_SECRET   (optional: wires GitHub)
#   RESEND_API_KEY / RESEND_SMTP_SENDER                   (optional: wires SMTP)
#
# Usage:  ./scripts/wire-supabase-auth.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [ -f "$ROOT/.env" ]; then
  set -a; . "$ROOT/.env"; set +a
fi

: "${SUPABASE_ACCESS_TOKEN:?Set SUPABASE_ACCESS_TOKEN in .env (dashboard → account → tokens)}"
: "${SUPABASE_PROJECT_REF:?Missing SUPABASE_PROJECT_REF in .env}"

SITE_URL="${SITE_URL:-https://app.serai.run}"
URI_ALLOW_LIST="${URI_ALLOW_LIST:-https://app.serai.run/auth/callback,http://app.localhost:3000/auth/callback,http://localhost:3000/auth/callback}"

# Build the JSON payload incrementally so unset providers are simply omitted.
payload=$(SITE_URL="$SITE_URL" URI_ALLOW_LIST="$URI_ALLOW_LIST" \
  GH_ID="${GITHUB_OAUTH_CLIENT_ID:-}" GH_SECRET="${GITHUB_OAUTH_CLIENT_SECRET:-}" \
  RESEND_KEY="${RESEND_API_KEY:-}" RESEND_SENDER="${RESEND_SMTP_SENDER:-}" \
  node -e '
    const o = { site_url: process.env.SITE_URL, uri_allow_list: process.env.URI_ALLOW_LIST };
    if (process.env.GH_ID && process.env.GH_SECRET) {
      o.external_github_enabled = true;
      o.external_github_client_id = process.env.GH_ID;
      o.external_github_secret = process.env.GH_SECRET;
    }
    if (process.env.RESEND_KEY && process.env.RESEND_SENDER) {
      o.smtp_admin_email = process.env.RESEND_SENDER;
      o.smtp_host = "smtp.resend.com";
      o.smtp_port = "465";
      o.smtp_user = "resend";
      o.smtp_pass = process.env.RESEND_KEY;
      o.smtp_sender_name = "Serai";
    }
    process.stdout.write(JSON.stringify(o));
  ')

echo "→ PATCH auth config for project ${SUPABASE_PROJECT_REF}"
echo "  providers: $([ -n "${GITHUB_OAUTH_CLIENT_ID:-}" ] && echo -n github || echo -n '(none)')  | smtp: $([ -n "${RESEND_API_KEY:-}" ] && echo -n resend || echo -n '(none)')"

status=$(curl -sS -o /tmp/wire-auth-resp.json -w '%{http_code}' \
  -X PATCH "https://api.supabase.com/v1/projects/${SUPABASE_PROJECT_REF}/config/auth" \
  -H "Authorization: Bearer ${SUPABASE_ACCESS_TOKEN}" \
  -H "Content-Type: application/json" \
  -d "$payload")

if [ "$status" = "200" ]; then
  echo "✓ Supabase auth config updated (HTTP $status)."
  echo "  GitHub login is live now. Magic-link email delivers once mail.serai.run shows Verified in Resend."
else
  echo "✗ Failed (HTTP $status):" >&2
  cat /tmp/wire-auth-resp.json >&2; echo >&2
  exit 1
fi
rm -f /tmp/wire-auth-resp.json