#!/usr/bin/env bash
#
# Run the OpenHiggsfield studio at https://xecutr.cloud/higgs.
#
# The studio sends its generation to this server's own models: HF_API_BASE_URL
# points at the gateway's adapter (deploy/gateway/higgs.cjs), which answers the
# studio's platform calls from the media service — Flux, Kling and Seedance in the
# studio's list all make a still or a clip on this box, no paid API involved.
#
# It asks for nothing. Upstream, the studio refuses to generate until a "platform
# key" is saved and opens a key dialog on load; this build removes that wall
# (patch-credentials.mjs), and the adapter lets requests from this machine
# through without a key anyway. A key is only needed for calls that arrive from
# the internet through https://xecutr.cloud/api/higgs.
#
#   bash deploy/apps/open-higgsfield/run.sh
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
HERE="$(cd "$(dirname "$0")" && pwd)"

log() { printf '\n==> %s\n' "$*"; }
fail() { printf '\n!! %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || fail "Run this as root (or with sudo)."
[ -d "$APP_DIR/.git" ] || fail "No clone at $APP_DIR."
[ -f "${HERE}/patch-credentials.mjs" ] || fail "patch-credentials.mjs is missing beside this script."

# The build context is the clone, so the patch has to sit inside it.
cp "${HERE}/patch-credentials.mjs" "${APP_DIR}/patch-credentials.mjs"

log "Building ${IMAGE} from ${APP_DIR}"
# The Dockerfile lives with this script, not in the clone, so it is named; the
# context is the clone, because everything the image copies comes from there.
docker build -f "${HERE}/Dockerfile" -t "$IMAGE" "$APP_DIR" \
  || fail "The studio image would not build — paste the lines above."

log "Restarting the studio on port ${PORT}, generating through ${ADAPTER}"
docker rm -f open-higgsfield >/dev/null 2>&1 || true
docker run -d --name open-higgsfield --restart unless-stopped --network host \
  -e HF_API_BASE_URL="$ADAPTER" \
  "$IMAGE" >/dev/null

sleep 5
code="$(curl -fsS -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/higgs" 2>/dev/null || echo 'no answer')"
log "The studio answers on http://127.0.0.1:${PORT}/higgs -> ${code}"

log "It needs no key: its generations go to this server's models."
log "A call from the internet, https://xecutr.cloud/api/higgs, still needs the gateway's HIGGS_ADAPTER_KEY — that is in /root/.xecutr-higgs.env."
