# Project V — Production & Staging Deployment (WCM-55)

## Architecture
- **`web` (`caddy:2-alpine`):** Serves the pre-built React static bundle from `/srv/client`, terminates TLS with automatic HTTPS (Let's Encrypt for public domains, internal CA for `localhost`), injects security headers, and reverse-proxies `/api/*` (with `flush_interval -1` for SSE streaming) to `api:3001`.
- **`api` (Node 22 Express):** Runs in `NODE_ENV=production` with strict `CLIENT_URL` CORS whitelisting, `HttpOnly; Secure` `pv_token` cookies, automatic database migrations on boot, and `/api/health` healthchecks.
- **`postgres` (`pgvector/pgvector:pg16`):** Internal-only database service (no host port exposed) with persistent volume `pgdata_prod` and `pg_isready` healthchecks.

## Staging Deploy Steps
1. Copy `.env.prod.example` to `.env.prod` and configure real values:
   - Set `APP_DOMAIN` (e.g. `staging.yourdomain.com`) and `CLIENT_URL` (`https://staging.yourdomain.com`).
   - Generate strong secrets for `POSTGRES_PASSWORD`, `JWT_SECRET`, and `LOCAL_KMS_KEY`.
2. Ensure DNS `A` record for `APP_DOMAIN` points to the staging host and inbound ports `80` and `443` are open.
3. Launch the production stack:
   ```bash
   docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --build
   ```
4. Verify all services report `healthy`:
   ```bash
   docker compose -f docker-compose.prod.yml --env-file .env.prod ps
   ```
