# Production Deployment Guide: Return App

Target Domain: `https://return.youthnic.shop`  
Organization: VB Exports  
Throughput Target: 2,000+ scanned return items / day  

---

## 1. Architecture Overview

- **Frontend**: Single Page Application built with React 19 + TypeScript + Vite, served statically from `dist/` or through Express.
- **Backend**: Express 4 server on Node.js 22+ with strict TypeScript (`tsx` runtime or compiled `dist/`).
- **Database**: PostgreSQL 15+ with enforced TLS certificate validation and connection pooling.
- **Session Layer**: Server-side opaque sessions in PostgreSQL (`user_sessions`), authenticated via `HttpOnly`, `SameSite=Lax`, `Secure` cookies with 30-day warehouse device persistence and immediate server-side revocation.
- **Reporting Layer**: Automated Resend email integration with PostgreSQL advisory locking (`pg_try_advisory_lock`) to prevent duplicate executions across replicas.

---

## 2. Domain & DNS Configuration

To configure `return.youthnic.shop`:
1. **DNS Record**:
   - For PaaS (Railway / Render): Add a `CNAME` record pointing `return` to the assigned hosting domain (e.g. `your-app.up.railway.app`).
   - For VPS / Cloud VM: Add an `A` record pointing `return` to the public IPv4 address of the reverse proxy server.
2. **TLS / HTTPS Certificate**:
   - Managed automatic TLS via Let's Encrypt or Cloudflare SSL.
   - Enforce HTTP to HTTPS redirection (301 Permanent Redirect).
   - HSTS header recommended: `Strict-Transport-Security: max-age=31536000; includeSubDomains`.

---

## 3. Reverse Proxy Configuration (Nginx Example)

When deploying behind Nginx or Cloudflare, ensure proxy headers are forwarded properly so that `app.set("trust proxy", 1)` correctly detects the secure HTTPS protocol and client IP addresses:

```nginx
server {
    listen 80;
    server_name return.youthnic.shop;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    server_name return.youthnic.shop;

    ssl_certificate /etc/letsencrypt/live/return.youthnic.shop/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/return.youthnic.shop/privkey.pem;

    client_max_body_size 30M; # Accommodates 25MB Excel return files

    location / {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_cache_bypass $http_upgrade;
    }
}
```

---

## 4. Resend Email Domain Setup (`youthnic.shop`)

To deliver operational reports from `return.scan@youthnic.shop`:
1. Log into [Resend Console](https://resend.com/domains).
2. Add domain: `youthnic.shop`.
3. Configure the required DNS records in the domain's DNS provider:
   - **DKIM (CNAME)**: `resend._domainkey.youthnic.shop`
   - **SPF (MX/TXT)**: `feedback-smtp.resend.com`
   - **DMARC (TXT)**: `v=DMARC1; p=none;`
4. Once verified, copy the API key to `RESEND_API_KEY` in production environment settings.
5. In development or staging, if `RESEND_API_KEY` is omitted, the app automatically runs in dry-run mode without failing.

---

## 5. PostgreSQL Security & Invariants

1. **TLS Certificate Verification**:
   - The application strictly enforces certificate verification for remote database hosts.
   - `sslmode=no-verify` is blocked by design in `server/db.ts`.
   - Provide a CA certificate bundle via `DATABASE_SSL_CA_FILE` if connecting to private or custom-signed database clusters.
2. **Schema Invariant**:
   - Migrations are strictly additive. Never drop a table or column.
   - Do not bump `SCHEMA_VERSION`.
   - History tables (`receipt_scans`, `expected_returns`, `upload_batches`, `register_audit_log`) are protected by runtime assertion guards against destructive operations.

---

## 6. Pre-Flight Verification Checklist

Before taking the production domain live:
- [ ] `npm run typecheck` passes with zero errors.
- [ ] `npm run build` succeeds and generates `dist/` bundle.
- [ ] `npm test` runs and passes all 243+ unit and invariant tests.
- [ ] Production environment variables populated (see `.env.production.example`).
- [ ] `GET /api/health` returns HTTP 200 with `{ "ok": true, "database": "connected" }`.
- [ ] Admin user created via `npm run user:create`.
- [ ] Resend test report triggered from Admin > System tab to verify delivery.
- [ ] Warehouse barcode scanner tested on physical devices for input auto-focus and instant submission.

---

## 7. Server certificates (`certs/`) and deploy safety

Production runs one container (`Return-App`) from `/opt/return-app/Return-App` on the VPS. A deploy to `main` rebuilds and replaces it, so a build that cannot start takes the site down. This happened on 2026-12-22 for 1h20 (the container could not read `certs/db-ca.pem`).

1. **Who owns `certs/`.** The image runs as the unprivileged `node` user (uid 1000) and sees `certs/` through a read-only bind mount (`./certs:/app/certs:ro`). Every deploy runs `chown -R 1000:1000 certs`, sets the folder to 755, `*.pem` to 644 and `*.json` (the Firebase service-account key) to 600. The key is never made world-readable.
2. **What the deploy writes there.** `deploy.yml` writes `db-ca.pem` (from `DATABASE_SSL_CA`), `shopify-ca.pem`, `payment-ca.pem` and `firebase-service-account.json` (from `FIREBASE_SERVICE_ACCOUNT_JSON`), then copies them one at a time; a failed copy shows as a `::warning::` in the run. The workflow also warns when the Firebase secret is empty or is not a service account (`client_email` and `private_key`).
3. **Before the container is replaced.** `deploy-remote.sh` prints the folder listing (owner, mode, size, name; never contents) and stops with an error when the database CA file is unreadable. The check follows the order in `server/db.ts`: an inline `DATABASE_SSL_CA`, then `DATABASE_SSL_CA_FILE`, then `sslrootcert` in `DATABASE_URL`.
4. **If the new build does not become healthy.** The script runs a throwaway container as the image's user and lists which files in `/app/certs` it can read, shows the container log, puts back the last image that passed its health check (`return-app:previous`, saved by image ID from the healthy container) and leaves the run red. The rollback has never run in production.
5. **After every deploy.** Open `https://return.youthnic.shop/api/health`. It must show `"ok": true` and `"evidenceStorage": true`. `evidenceStorage: false` means the Firebase key is missing or invalid: phone photos and videos then answer 503 and stay queued on the phones.
6. **Rotating a certificate.** Replace the GitHub secret (`DATABASE_SSL_CA`, `SHOPIFY_SSL_CA`, `PAYMENT_SSL_CA` or `FIREBASE_SERVICE_ACCOUNT_JSON`) and re-run the deploy; never edit files on the server by hand, the next deploy overwrites them. The server logs a warning at start-up from 60 days before the database CA expires.
7. **Never.** `chmod a+r certs/*`; `|| true` on the cert copy; skipping the guard; a rebuild that bypasses the health check. The guard test is `server/tests/deploy-cert-guard.test.ts`; it runs from `ci.yml` and `deploy.yml`, not from `npm test`, because editing `package.json` also triggers a desktop release.

## 8. Database boot order and "404 page not found"

The production database is the **host** PostgreSQL 16 on port 5432, not the Docker `postgresql-6k6a` on 5433 that the other apps use. The container reaches it on `172.17.0.1`, which exists only once Docker is up, so `/etc/systemd/system/postgresql@16-main.service.d/after-docker.conf` must order PostgreSQL `After=docker.service`. Without it, a reboot leaves PostgreSQL on localhost only, `/api/health` answers 503, and Traefik drops the unhealthy container: every URL returns a bare `404 page not found`.

For that 404, run these on the server. `ss` must list `172.17.0.1:5432`; if it does not, restart `postgresql@16-main`.

```bash
curl -s http://127.0.0.1:3001/api/health
```

```bash
ss -ltn | grep ':5432'
```
