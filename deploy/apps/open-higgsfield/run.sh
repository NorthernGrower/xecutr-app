#!/usr/bin/env bash
#
# Run the OpenHiggsfield studio at https://xecutr.cloud/higgs.
#
# Its generation goes to this server's own models: HF_API_BASE_URL points at the
# gateway's adapter (deploy/gateway/higgs.cjs), which answers the studio's
# platform calls from the media service — Flux, Kling and Seedance in the
# studio's list all make a still or a clip on this box, no paid API involved.
#
#   bash deploy/apps/open-higgsfield/run.sh
#
# The studio then asks for a platform key once in its own UI: use the key from
# /root/.xecutr-higgs.env (HIGGS_ADAPTER_KEY), which the gateway checks.
#
# Optional environment:
#   APP_DIR=/srv/xecutr/apps/open-higgsfield   the clone to build
#   HF_API_BASE_URL=...                        another platform to generate with
#   STUDIO_PORT=3000                           the port the gateway proxies

set -euo pipefail

APP_DIR="${APP_DIR:-/srv/xecutr/apps/open-higgsfield}"
IMAGE="${IMAGE:-open-higgsfield}"
PORT="${STUDIO_PORT:-3000}"
ADAPTER="${HF_API_BASE_URL:-http://127.0.0.1:8080/api/higgs}"

log() { printf '\n==> %s\n' "$*"; }
fail() { printf '\n!! %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || fail "Run this as root (or with sudo)."
[ -d "$APP_DIR/.git" ] || fail "No clone at $APP_DIR."

log "Building ${IMAGE} from ${APP_DIR}"
docker build -t "$IMAGE" "$APP_DIR" || fail "The studio image would not build — paste the lines above."

log "Restarting the studio on port ${PORT}, generating through ${ADAPTER}"
docker rm -f open-higgsfield >/dev/null 2>&1 || true
docker run -d --name open-higgsfield --restart unless-stopped --network host \
  -e HF_API_BASE_URL="$ADAPTER" \
  "$IMAGE" >/dev/null

sleep 5
code="$(curl -fsS -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/higgs" 2>/dev/null || echo 'no answer')"
log "The studio answers on http://127.0.0.1:${PORT}/higgs -> ${code}"

if [ -f /root/.xecutr-higgs.env ]; then
  log "Paste this into the studio's platform-key box (it is checked by the gateway):"
  sed -n 's/^HIGGS_ADAPTER_KEY=//p' /root/.xecutr-higgs.env
else
  log "No /root/.xecutr-higgs.env yet: create it with HIGGS_ADAPTER_KEY=id:secret and restart the gateway."
fi
