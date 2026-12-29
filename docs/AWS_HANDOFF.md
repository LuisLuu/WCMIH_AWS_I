# AWS Handoff & Cloud Architecture Boundary (WCM-91)

This document summarizes the swappable infrastructure boundaries, required EC2 IAM permissions, and pre-cutover blockers identified during the WCM-91 read-only cloud-readiness audit.

---

## 1. Architecture Boundary

| Service | Exact File Path(s) | Required Env Vars | Local Behavior | AWS / Production Behavior |
|---|---|---|---|---|
| **Database (RDS / pgvector)** | `server/src/config/db.js`<br>`server/src/db/migrate.js`<br>`server/src/agents/postgresCheckpointer.js` | `DATABASE_URL` | Connects to local Docker `pgvector/pgvector:pg16` without SSL. `migrate.js` tracks applied SQL in `schema_migrations` under an advisory lock. | Connects to Amazon RDS for PostgreSQL (pgvector) via `DATABASE_URL` for both the `pg` Pool and LangGraph `PostgresSaver`. Requires TLS/SSL wiring and `pgvector` extension enablement (see WCM-92). |
| **Document Storage (S3)** | `server/src/services/s3.js`<br>`server/src/db/vector/ingestionPipeline.js`<br>`server/src/api/routes/vault.js` | `STORAGE_MODE` (`local` \| `s3`)<br>`S3_BUCKET` (when `s3`)<br>`AWS_REGION` (or `AWS_DEFAULT_REGION`)<br>`LOCAL_STORAGE_DIR` (when `local`) | `STORAGE_MODE=local` writes uploaded `.pdf`/`.txt`/`.md` originals to `LOCAL_STORAGE_DIR` (default `./storage`). | `STORAGE_MODE=s3` (required explicitly when `NODE_ENV=production`) stores and deletes originals in `S3_BUCKET` via `@aws-sdk/client-s3` (`PutObject` / `DeleteObject`). Objects are currently write/delete-only; relies on bucket default encryption. |
| **Key Encryption (KMS)** | `server/src/services/kms.js`<br>`server/src/services/keyRingService.js`<br>`server/src/services/keyRingCrypto.cjs` | `AWS_KMS_KEY_ID` (AWS mode)<br>`AWS_REGION` (or `AWS_DEFAULT_REGION`)<br>`LOCAL_KMS_KEY` (local / legacy v1 fallback) | Uses AES-256-GCM with `LOCAL_KMS_KEY` (derived via `scryptSync` if non-hex in dev) to encrypt user BYOK keys stored in `users.kms_encrypted_keys`. | When `AWS_KMS_KEY_ID` is set, uses envelope encryption via `@aws-sdk/client-kms` (`GenerateDataKey` + `Decrypt`) with `{ userId, provider }` encryption context. Legacy v1/local keys are lazily re-wrapped under KMS on read. |
| **OAuth Providers** | `server/src/api/routes/auth.js`<br>`server/src/api/middlewares/auth.js` | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`<br>`GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`<br>`OAUTH_CALLBACK_BASE_URL`<br>`CLIENT_URL`, `JWT_SECRET` | Providers are enabled only when both ID and secret are set. Uses non-secure cookies over local HTTP and derives callback origin from request host. | Sets `HttpOnly`, `Secure`, `SameSite=lax` on `pv_token` and `oauth_state` cookies under `NODE_ENV=production`. Set `OAUTH_CALLBACK_BASE_URL` explicitly to the public HTTPS origin so callback URLs do not rely on raw `X-Forwarded-Proto`. |
| **LLM Providers** | `server/src/config/models.js`<br>`server/src/services/keyRingService.js`<br>`server/src/api/routes/stream.js` | `GEMINI_API_KEY` / `GOOGLE_API_KEY`<br>`GROQ_API_KEY`<br>`OPENROUTER_API_KEY`<br>`MOCK_AGENTS` (`false` in prod)<br>Optional: `*_PREMIUM_MODEL` | Resolves per-user BYOK key first via `resolveApiKey`, falling back to system env keys. Supports `MOCK_AGENTS=true` and `WCM39_MOCK_GRAPH=true` for local testing. | Same provider resolution against live upstream APIs (`MOCK_AGENTS=false`, `WCM39_MOCK_GRAPH=false`). User BYOK keys are decrypted on demand via KMS. |
| **Reverse Proxy (Caddy)** | `server/index.js`<br>`server/src/api/middlewares/rateLimit.js`<br>`server/src/api/routes/stream.js`<br>`client/src/services/api.js` | `APP_DOMAIN`<br>`CLIENT_URL`<br>`VITE_API_URL` (client build-time)<br>`PORT` (default `3001`) | Direct HTTP between Vite (`:5174`) and Express (`:3001`); localhost origins allowlisted in CORS. | Terminates HTTPS and proxies `/api/*` to Express. `stream.js` already emits `X-Accel-Buffering: no`, `Cache-Control: no-cache, no-transform`, `flushHeaders()`, and 15s heartbeats for unbuffered SSE. |

---

## 2. IAM Instance Profile Permissions

Both `S3Client({ region })` in `server/src/services/s3.js` and `KMSClient({ region })` in `server/src/services/kms.js` rely on the AWS SDK v3 default credential provider chain. **Static `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` credentials are NOT required on EC2** — attach an IAM Instance Profile to the EC2 instance and set `AWS_REGION` in the container environment.

### Least-Privilege Policy Actions

| Service | Required Actions | Resource Scope |
|---|---|---|
| **Amazon S3** | `s3:PutObject`<br>`s3:DeleteObject` | `arn:aws:s3:::<S3_BUCKET>/*` |
| **AWS KMS** | `kms:GenerateDataKey`<br>`kms:Decrypt` | `arn:aws:kms:<AWS_REGION>:<ACCOUNT_ID>:key/<AWS_KMS_KEY_ID>` |

*(Note: If S3 bucket default encryption uses a customer-managed KMS key, grant `kms:GenerateDataKey` and `kms:Decrypt` on that bucket key as well, or use SSE-S3.)*

---

## 3. Known Pre-Cutover Blockers (Tracked in WCM-92)

These 5 must-fix items will break or misbehave on AWS and are scoped for WCM-92:

- [ ] **1. Express `trust proxy` & production CORS (`server/index.js`):** Add `app.set('trust proxy', 1)` so `req.ip` and `req.protocol` reflect Caddy's forwarded headers instead of collapsing all users into a single rate-limit bucket (`rateLimit.js`). Strip `http://localhost:5173` / `:5174` from `allowedOrigins` in production and normalize trailing slashes on `CLIENT_URL`.
- [ ] **2. Amazon RDS TLS/SSL & `pgvector` readiness (`server/src/config/db.js`, `server/src/agents/postgresCheckpointer.js`):** Add explicit SSL/TLS configuration (e.g. `DATABASE_SSL` + RDS CA bundle / `NODE_EXTRA_CA_CERTS`) without breaking local non-SSL Postgres, and verify `CREATE EXTENSION vector` runs cleanly with the RDS database user's privileges.
- [ ] **3. Disable `db:seed` on production boot (`server/Dockerfile`, `server/src/db/seed.js`):** `Dockerfile` `CMD` currently runs `npm run db:migrate && npm run db:seed && npm start`, which upserts demo users (`dev.lead@wcmih.local`, `demo.user@wcmih.local`), inserts a sample `PENDING` action, and runs `DELETE`s on usage/telemetry rows on every restart. Gate seeding out of production boots.
- [ ] **4. Production env template parity (`.env.prod.example`):** Add missing required production variables (`NODE_ENV=production`, `DATABASE_URL`, `PORT`, `COOKIE_SAMESITE`, `COOKIE_SECURE`, `ALLOW_BEARER_TOKEN_RESPONSE`, `ENABLE_DEMO_AUTH`, `DISABLE_RATE_LIMIT`, OAuth credentials, `OAUTH_CALLBACK_BASE_URL`, `WCM39_MOCK_GRAPH=false`) and fix the `LOCAL_KMS_KEY` comment to specify a 64-character hex string.
- [ ] **5. Frontend API origin & production serving (`client/src/services/api.js`, `client/vite.config.js`):** `VITE_API_URL` falls back to `http://localhost:3001` at build time. Pass the public HTTPS API origin (or same-origin Caddy `/api` routing) into the client build, and ensure production does not serve through the Vite dev server (or configure `allowedHosts` if staging uses Vite).

---

## 4. Live Production State (No Secrets)

| Component | Production Configuration |
|---|---|
| **AWS Region** | `ap-southeast-1` (Singapore) |
| **EC2 / Domain** | [https://18-142-106-122.sslip.io](https://18-142-106-122.sslip.io) (Caddy auto-TLS reverse proxy, Docker Compose `api` + `web`) |
| **RDS (PostgreSQL)** | Instance `project-v-db` — database `postgres`, `pgvector` extension enabled, migrations `001`–`010` applied |
| **S3 Bucket** | `project-v-vault-2026` — private bucket, keyless access via IAM role `ProjectV-EC2-Role` |
| **Authentication** | Email/Password + Google OAuth + GitHub OAuth active |

### Known Operational Notes

- `GEMINI_PREMIUM_MODEL` is overridden in `.env.prod` on the EC2 host to avoid `PROVIDER_MODEL_UNAVAILABLE` errors.
- Ingesting large PDFs can hit Gemini free-tier embedding rate limits (`429 Too Many Requests`).

---

## 5. Terraform Infrastructure-as-Code (`infra/`)

The 5-service AWS production stack (`ap-southeast-1`: Security Groups, Private S3, Keyless `ProjectV-EC2-Role` + Instance Profile, Private RDS PostgreSQL, and Ubuntu 24.04 EC2 bootstrapped with Docker + `docker-compose.release.yml`) is codified in [`infra/`](../infra/).

```bash
cd infra
cp terraform.tfvars.example terraform.tfvars   # set ssh_allowed_cidr, s3_bucket_name, db_password (or export TF_VAR_db_password)

terraform init
terraform plan
terraform apply
```

After `terraform apply`, SSH into the printed `ec2_public_ip`, copy `/opt/project-v/.env.prod.example` to `/opt/project-v/.env.prod`, fill in the RDS endpoint / S3 bucket / secrets, and start the stack:

```bash
cd /opt/project-v
docker compose -f docker-compose.release.yml --env-file .env.prod up -d
```

To tear down all Terraform-managed resources cleanly (set `s3_force_destroy = true` and `db_skip_final_snapshot = true` in `terraform.tfvars` if you want non-empty bucket deletion without a retained final snapshot):

```bash
cd infra
terraform destroy
```

---

## 6. AWS Teardown Runbook (Manual Console Checklist)

Follow this checklist in order in region **`ap-southeast-1`** to tear down the production environment cleanly and eliminate ongoing charges.

- [ ] **1. Snapshot & Delete RDS (`project-v-db`)**
  - Open **RDS → Databases → `project-v-db`**.
  - Choose **Actions → Delete** (**do NOT choose Stop** — AWS automatically restarts stopped RDS instances after 7 days, resuming compute charges).
  - Check **Create final snapshot** (e.g., `project-v-db-final-snapshot`) if you want a restorable backup, or uncheck it to avoid snapshot storage fees.
  - Uncheck **Retain automated backups**, confirm deletion, and wait for the instance status to disappear.
- [ ] **2. Terminate EC2 Instance & Verify EBS Deletion**
  - Open **EC2 → Instances**, select the Project V instance (`18.142.106.122`), and choose **Instance state → Terminate (delete) instance**.
  - Open **EC2 → Elastic Block Store → Volumes** and verify the root/data EBS volumes were deleted with the instance; delete any remaining `available` volumes.
  - Check **EC2 → Network & Security → Elastic IPs** and release any allocated Elastic IP if one was attached.
- [ ] **3. Empty & Delete S3 Bucket (`project-v-vault-2026`)**
  - Open **S3 → Buckets → `project-v-vault-2026`**.
  - Click **Empty**, type `permanently delete`, and confirm (if versioning was enabled, ensure all object versions and delete markers are removed).
  - Return to the bucket list, select `project-v-vault-2026`, click **Delete**, and confirm.
- [ ] **4. Clean Up Security Groups & IAM Role**
  - Once EC2 and RDS are fully terminated/deleted, open **EC2 → Security Groups** and delete the custom EC2 and RDS security groups created for Project V (leave the `default` VPC security group intact).
  - Open **IAM → Roles → `ProjectV-EC2-Role`**, detach/delete its inline or custom policies, and delete the role (and any associated instance profile if created separately via CLI).
- [ ] **5. Verify `$0.00` Ongoing Spend in AWS Cost Explorer**
  - Wait 24–48 hours after teardown for billing data to settle.
  - Open **AWS Billing and Cost Management → Cost Explorer** (set granularity to **Daily**) and confirm daily unblended cost drops to **`$0.00`**.
  - Check **Bills** for any residual storage charges (e.g., retained RDS snapshots or CloudWatch log groups) and remove them if no longer needed.

