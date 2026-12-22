#!/bin/sh
set -e
esc() { printf '%s' "$1" | sed "s/\\\\/\\\\\\\\/g; s/'/\\\\'/g"; }
API_URL="$(esc "${API_URL:-http://localhost:4000}")"
WHEP_URL="$(esc "${WHEP_URL:-http://localhost:8889}")"
ORG_ID="$(esc "${ORG_ID:-flytbase}")"
MAP_TILES="$(esc "${MAP_TILES:-google}")"
MAP_TERRAIN="$(esc "${MAP_TERRAIN:-world}")"
CESIUM_ION_TOKEN="$(esc "${CESIUM_ION_TOKEN:-}")"
cat > /usr/share/nginx/html/config.js <<CFG
window.__config = { apiUrl: '${API_URL}', whepUrl: '${WHEP_URL}', orgId: '${ORG_ID}', mapTiles: '${MAP_TILES}', mapTerrain: '${MAP_TERRAIN}', ionToken: '${CESIUM_ION_TOKEN}' };
CFG
