#!/usr/bin/env bash
# Run on the server. Creates (or updates) the certificate and proxy host in Nginx Proxy Manager.
set -euo pipefail
DOMAIN="${1:-ocpp.aymane.xyz}"; API=http://127.0.0.1:81/api
set -a; . "$HOME/npm/.env"; set +a
TOKEN=$(jq -n '{identity:env.INITIAL_ADMIN_EMAIL,secret:env.INITIAL_ADMIN_PASSWORD}' | curl -sf "$API/tokens" -H 'content-type: application/json' -d @- | jq -r .token)
api() { curl -sS --fail-with-body -m 180 -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' "$@"; }
CERT=$(api "$API/nginx/certificates" | jq -r --arg d "$DOMAIN" '[.[]|select(.domain_names|index($d))][0].id // empty')
if [ -z "$CERT" ]; then
  CERT=$(jq -n --arg d "$DOMAIN" '{provider:"letsencrypt",domain_names:[$d],meta:{dns_challenge:false}}' | api "$API/nginx/certificates" -d @- | jq -r .id)
fi
echo "certificate id: $CERT"
read -r -d '' ADV <<'N' || true
# HTTPS is forced everywhere except /ws/, so chargers without TLS can connect.
set $force_https 0;
if ($scheme = http) { set $force_https 1; }
if ($request_uri ~ "^/(ws/|\.well-known/acme-challenge/)") { set $force_https 0; }
if ($force_https) { return 301 https://$host$request_uri; }
location /ws/ {
  set $ocpp_app ocpp-app;
  proxy_pass http://$ocpp_app:3000;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_set_header Host $host;
  proxy_set_header X-Real-IP $remote_addr;
  proxy_set_header X-Forwarded-For $remote_addr;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_read_timeout 1h;
  proxy_send_timeout 1h;
  proxy_buffering off;
}
N
BODY=$(jq -n --arg d "$DOMAIN" --argjson c "$CERT" --arg a "$ADV" '{domain_names:[$d],forward_scheme:"http",forward_host:"ocpp-app",forward_port:3000,access_list_id:0,certificate_id:$c,ssl_forced:false,http2_support:true,hsts_enabled:false,hsts_subdomains:false,block_exploits:false,caching_enabled:false,allow_websocket_upgrade:true,advanced_config:$a,locations:[],meta:{}}')
HOST=$(api "$API/nginx/proxy-hosts" | jq -r --arg d "$DOMAIN" '[.[]|select(.domain_names|index($d))][0].id // empty')
if [ -z "$HOST" ]; then api "$API/nginx/proxy-hosts" -d "$BODY"; else api -X PUT "$API/nginx/proxy-hosts/$HOST" -d "$BODY"; fi | jq -c '{id,enabled,meta}'
