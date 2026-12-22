#!/usr/bin/env bash
set -euo pipefail

APP_ROOT="/opt/return-app"
APP_DIR="/opt/return-app/Return-App"
HPANEL_LINK="/docker/return-app"

echo ">>> [1/7] Extracting source code into $APP_DIR..."
# tar only adds and overwrites, so a file deleted in git would stay here and still be compiled by the image build.
# So the source folders the Dockerfile copies are removed first; .env, agent.env, certs/ and data/ (mounted) stay.
# The workflow retries this script without uploading again, and the archive is gone after the first extraction:
# then the source already in place is current, and nothing is removed. A damaged archive fails the listing below
# before anything is removed.
ARCHIVE="${APP_ROOT}/return-app-source.tar.gz"
if [ -f "$ARCHIVE" ]; then
  tar -tzf "$ARCHIVE" > /dev/null
  for dir in public src server desktop desktop-agent; do rm -rf "${APP_DIR:?}/$dir"; done
  tar -xzf "$ARCHIVE" -C "$APP_DIR"
  rm -f "$ARCHIVE"
else
  echo ">>> No new source archive (a retry after a completed extraction): building the source already in place."
fi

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

# The claim agent runs in the desktop engine, and its model keys live only on that PC (AI Center > Providers). Remove
# what earlier deploys left on this server: the Claim-Agent key file and any model key line in the shared .env.
# The Claim-Agent container itself is removed by --remove-orphans below, now that the compose file has no such service.
rm -f agent.env "${APP_ROOT}/uploaded-agent.env"
for key in DEEPSEEK_API_KEY ZAI_API_KEY META_API_KEY AGENT_ALLOW_CONTRIBUTOR_MODELS; do
  if grep -q "^${key}=" .env; then
    grep -v "^${key}=" .env > .env.strip && mv .env.strip .env
  fi
done
chmod 600 .env
# Counts of model key names only, never values: this should report 0.
echo ">>> Model API key names left on the server: $(grep -cE '^(DEEPSEEK|ZAI|META)_API_KEY=' .env || true)"

# The container runs as the unprivileged "node" user (uid 1000) and sees this folder through a bind mount, so it must
# own it. The key stays 0600: only that user and root can read it, never other local users.
chown -R 1000:1000 certs 2>/dev/null || true
chmod 755 certs 2>/dev/null || true
chmod 644 certs/*.pem 2>/dev/null || true
chmod 600 certs/*.json 2>/dev/null || true
echo ">>> certs folder on the server (owner, mode, size and name only):"
ls -ldn certs || true
ls -ln certs || true
# A missing or unreadable database CA file crash-loops the new container. Stop here, while the running one is still up.
# Same order as connectionSettingsFor (server/db.ts): an inline CA wins, then DATABASE_SSL_CA_FILE, then sslrootcert in
# DATABASE_URL. Only a relative path can be checked from the host (the container sees certs/ under /app). Never printed: the URL.
if ! grep -qE '^DATABASE_SSL_CA(_PEM)?=.' .env; then
  ca_file="$(grep -m1 '^DATABASE_SSL_CA_FILE=' .env | cut -d= -f2- || true)"
  [ -n "$ca_file" ] || ca_file="$(grep -m1 '^DATABASE_URL=' .env | grep -o 'sslrootcert=[^&]*' | head -1 | cut -d= -f2- || true)"
  case "$ca_file" in
    ""|/*) ;;
    *) if [ ! -r "$ca_file" ]; then
         echo "❌ The database CA file $ca_file is missing or unreadable on the server. Not replacing the running container."
         exit 1
       fi ;;
  esac
fi

ln -sf docker-compose.production.yml docker-compose.yml

echo ">>> [3/7] Registering Hostinger hPanel Docker Manager symlink ($HPANEL_LINK)..."
mkdir -p "$(dirname "$HPANEL_LINK")"
ln -sfn "$APP_DIR" "$HPANEL_LINK"

# Keep the image that is serving traffic now, so a build that does not start can be rolled back in step 6.
# Only a healthy container is kept: a retry of this script must never save a broken build over it.
# Tagged by the image ID the answering container runs, never by the "latest" name: a build may have moved that name already.
if curl -fsS http://127.0.0.1:3001/api/health >/dev/null 2>&1; then
  running_image="$(docker inspect --format '{{.Image}}' Return-App 2>/dev/null || true)"
  [ -z "$running_image" ] || docker tag "$running_image" return-app:previous 2>/dev/null || true
fi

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
  echo "❌ Container failed internal health check. What the container's own user sees in certs/ (names and modes only):"
  docker run --rm --entrypoint sh -v "$PWD/certs:/app/certs:ro" return-app:latest -c 'id; ls -ldn /app/certs; for f in /app/certs/*; do if [ -r "$f" ]; then echo "readable     $f"; else echo "NOT readable $f"; fi; done' 2>&1 || true
  echo "Displaying logs:"
  docker logs Return-App --tail=100 || true
  # A build that does not start must not leave the site down: put the last healthy image back (the run stays red).
  if docker image inspect return-app:previous >/dev/null 2>&1; then
    echo ">>> Rolling back to the last image that passed its health check..."
    docker tag return-app:previous return-app:latest
    docker compose -p return-app -f docker-compose.production.yml --env-file .env up -d --no-build --force-recreate || true
    for i in {1..20}; do
      curl -fsS http://127.0.0.1:3001/api/health >/dev/null 2>&1 && { echo ">>> Rollback is healthy: the previous version is serving again."; break; }
      sleep 3
    done
  else
    echo ">>> No earlier healthy image is saved on this server, so there is nothing to roll back to."
  fi
  exit 1
fi

# The compose file no longer has a claim agent service; --remove-orphans took the old container down. Say so.
agent_left="$(docker ps -a --filter 'name=^Claim-Agent$' --format '{{.Status}}' || true)"
echo ">>> Claim-Agent container: ${agent_left:-removed}"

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
