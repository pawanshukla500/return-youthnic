#!/usr/bin/env bash
set -euo pipefail

APP_ROOT="/opt/return-app"
APP_DIR="/opt/return-app/Return-App"
HPANEL_LINK="/docker/return-app"

echo ">>> [1/7] Extracting source code into $APP_DIR..."
tar -xzf "${APP_ROOT}/return-app-source.tar.gz" -C "$APP_DIR"
rm -f "${APP_ROOT}/return-app-source.tar.gz"

# Merges KEY=value lines from an uploaded file into an env file on the server. A blank uploaded value never
# overwrites what the server already has. Values are copied verbatim: split on the first "=" only (a trailing "="
# such as base64 padding is kept), and replace the line with awk reading the value from the environment, never as
# a sed replacement, where "&", "|" or "\" in a secret (a password, a URL with query parameters) would corrupt it.
merge_env() {
  local uploaded="$1" target="$2" line key val
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^[[:space:]]*# ]] && continue
    [[ "$line" == *=* ]] || continue
    key="${line%%=*}"
    val="${line#*=}"
    [ -z "$key" ] && continue
    if [ -n "$val" ]; then
      if grep -q "^${key}=" "$target"; then
        KEY="$key" VAL="$val" awk 'BEGIN { k = ENVIRON["KEY"]; v = ENVIRON["VAL"] }
          index($0, k "=") == 1 { print k "=" v; next } { print }' "$target" > "$target.merge" && mv "$target.merge" "$target"
      else
        printf '%s=%s\n' "$key" "$val" >> "$target"
      fi
    fi
  done < "$uploaded"
}

echo ">>> [2/7] Configuring environment and certificates..."
cd "$APP_DIR"
if [ -f "${APP_ROOT}/uploaded.env" ]; then
  if [ -f .env ]; then
    merge_env "${APP_ROOT}/uploaded.env" .env
  else
    cp "${APP_ROOT}/uploaded.env" .env
  fi
  rm -f "${APP_ROOT}/uploaded.env"
fi
chmod 600 .env

# Model API keys for the Claim-Agent container only (docker-compose.production.yml), never for Return-App.
touch agent.env
if [ -f "${APP_ROOT}/uploaded-agent.env" ]; then
  merge_env "${APP_ROOT}/uploaded-agent.env" agent.env
  rm -f "${APP_ROOT}/uploaded-agent.env"
fi
# An older deploy wrote these keys to the shared .env. Drop each one from .env once agent.env holds a value for it,
# so Return-App stops receiving it and Claim-Agent keeps it.
for key in DEEPSEEK_API_KEY ZAI_API_KEY META_API_KEY; do
  if grep -q "^${key}=." agent.env && grep -q "^${key}=" .env; then
    grep -v "^${key}=" .env > .env.strip && mv .env.strip .env
  fi
done
chmod 600 .env agent.env
# Counts of model key names only, never values: the shared .env should report 0.
echo ">>> Model API key names: .env $(grep -cE '^(DEEPSEEK|ZAI|META)_API_KEY=' .env || true), agent.env $(grep -cE '^(DEEPSEEK|ZAI|META)_API_KEY=.' agent.env || true)"

ln -sf docker-compose.production.yml docker-compose.yml

echo ">>> [3/7] Registering Hostinger hPanel Docker Manager symlink ($HPANEL_LINK)..."
mkdir -p "$(dirname "$HPANEL_LINK")"
ln -sfn "$APP_DIR" "$HPANEL_LINK"

echo ">>> [4/7] Deploying Docker container via Docker Compose under project 'return-app'..."
docker compose -p return-app -f docker-compose.production.yml --env-file .env up -d --build --remove-orphans

echo ">>> Configuring host cron jobs (nightly payment sync + 1-min health watchdog & auto-heal alert)..."
if [ -f "${APP_DIR}/scripts/vps-watchdog.sh" ]; then
  cp "${APP_DIR}/scripts/vps-watchdog.sh" "${APP_ROOT}/watchdog.sh"
  chmod +x "${APP_ROOT}/watchdog.sh"
fi
(crontab -l 2>/dev/null | grep -v 'sync:payment' | grep -v 'watchdog.sh' || true; \
 echo '30 4 * * * docker exec Return-App npm run sync:payment >> /var/log/return-app-payment-sync.log 2>&1'; \
 echo '* * * * * /opt/return-app/watchdog.sh >> /var/log/return-app-watchdog.log 2>&1') | crontab - || true

echo ">>> [5/7] Cleaning up dangling Docker build images..."
docker image prune -f || true

echo ">>> [6/7] Verifying container status and internal health..."
docker ps --filter "name=Return-App"
healthy=0
for i in {1..20}; do
  if curl -fsS http://127.0.0.1:3001/api/health >/dev/null 2>&1; then
    echo ">>> Health check PASSED at http://127.0.0.1:3001/api/health"
    healthy=1
    break
  fi
  echo "Waiting for container service to become healthy ($i/20)..."
  sleep 3
done

if [ "$healthy" -ne 1 ]; then
  echo "❌ Container failed internal health check. Displaying logs:"
  docker logs Return-App --tail=100 || true
  exit 1
fi

# The claim agent starts after Return-App is healthy and reports healthy once its first cycle finishes.
# Its state is reported, not fatal: the web app is already live and the agent restarts on its own.
agent_health="missing"
for i in {1..40}; do
  agent_health="$(docker inspect --format '{{.State.Health.Status}}' Claim-Agent 2>/dev/null || echo missing)"
  [ "$agent_health" = "healthy" ] && break
  sleep 3
done
echo ">>> Claim-Agent health: $agent_health"
if [ "$agent_health" != "healthy" ]; then
  docker logs Claim-Agent --tail=50 || true
fi

echo ">>> [7/7] Verifying Traefik reverse proxy routing..."
for domain in "return.youthnic.shop" "return.srv1845788.hstgr.cloud"; do
  echo "Testing routing for https://$domain/api/health..."
  curl -k -fsS "https://$domain/api/health" || echo "Note: DNS or cert for $domain might take a moment."
done

echo "=========================================================================="
echo "🎉 Return APP is LIVE on Hostinger VPS!"
echo "Container: Return-App"
echo "Hostinger hPanel: $HPANEL_LINK"
echo "URLs: https://return.youthnic.shop | https://return.srv1845788.hstgr.cloud"
echo "=========================================================================="
