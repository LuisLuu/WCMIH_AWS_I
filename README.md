# Project V

Multi-agent orchestration platform with tier-aware LLM routing (Groq, OpenRouter, Gemini), Human-in-the-Loop (HITL) checkpoints, real-time SSE streaming & telemetry, Knowledge Vault (`pgvector`), and envelope-encrypted BYOK Key Ring.

## Prerequisites

- **Docker Desktop** (for PostgreSQL 16 + `pgvector`, or full containerized stack)
- **Node.js 22+** and **npm** (for local hybrid dev and verification suites)

## 2-Minute Cold Start

### Option A: Hybrid Local Dev (Recommended for Development & Testing)

1. **Configure local environment files** (skip if already present):
   ```powershell
   Copy-Item server\.env.example server\.env
   Copy-Item client\.env.example client\.env
   ```
   Optional: add one or more provider keys (`GROQ_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`) to `server/.env`, or add BYOK keys later in the UI **APIs Keys** tab. Set `MOCK_AGENTS=true` for fully offline runs without provider keys.

2. **Start PostgreSQL (`pgvector`) via Docker Compose:**
   ```powershell
   docker compose up -d postgres
   ```

3. **Install dependencies, migrate, and seed:**
   ```powershell
   npm --prefix server ci
   npm --prefix server run db:migrate
   npm --prefix server run db:seed
   npm --prefix client ci
   ```
   `db:seed` creates demo users (`demo.user@wcmih.local`, `dev.lead@wcmih.local`) and a sample HITL checkpoint without inserting fake daily token usage.

4. **Start the backend (`:3001`) and frontend (`:5174`):**
   ```powershell
   # Terminal 1 — API server
   npm --prefix server run dev

   # Terminal 2 — Vite UI
   npm --prefix client run dev
   ```
   Verify health at `http://localhost:3001/api/health` and open `http://localhost:5174`.

### Option B: Full Docker Compose Stack

```powershell
docker compose up -d --build
docker compose ps
```

- **Web UI:** `http://localhost:5174`
- **API:** `http://localhost:3001/api/health`
- **PostgreSQL (`pgvector`):** `localhost:5432` (`project_v`)

## Key Environment Variables (`server/.env`)

See [server/.env.example](server/.env.example) for the complete list and defaults:

| Variable | Default / Purpose |
| --- | --- |
| `DATABASE_URL` | `postgresql://postgres:mysecretpassword@localhost:5432/project_v` |
| `CLIENT_URL` | `http://localhost:5174` (CORS allowlist) |
| `JWT_SECRET`, `LOCAL_KMS_KEY` | Local dev secrets (must be strong unique secrets in production) |
| `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY` | Optional system-level provider keys (BYOK keys in DB take precedence) |
| `GROQ_PREMIUM_MODEL` | Optional override (default: `openai/gpt-oss-120b`; free: `openai/gpt-oss-20b`) |
| `OPENROUTER_PREMIUM_MODEL` | Optional override (default: `google/gemini-2.5-flash`; free: `google/gemma-4-31b-it:free`) |
| `GEMINI_PREMIUM_MODEL` | Optional override (default: `gemini-3-flash-preview`; free: `gemini-3.5-flash-lite`) |
| `AUTH_RATE_LIMIT_MAX` / `KEYRING_RATE_LIMIT_MAX` | Per-15-min rate limits (`30` / `60`) |
| `MOCK_AGENTS` | `false` (`true` for offline mock execution) |

## Verification & Regression Sweep

With PostgreSQL running (`docker compose up -d postgres`):

```powershell
# Frontend production build
npm --prefix client run build

# Organized 19-suite deterministic backend test & regression sweep
npm --prefix server test
npm --prefix server run test:regression
```

Individual suites in `server/tests/` can also be run directly from `server/`:
- `node tests/test-vault-http.mjs` & `node tests/test-track2-integration.mjs` (Knowledge Vault HTTP contracts, ingestion & multi-agent HITL)
- `node tests/test-wcm62-http.mjs` & `node tests/test-wcm62-provider-priority.mjs` (provider priority & routing)
- `node tests/test-wcm69-quota-gating.mjs` (tier-aware daily quota gating & HITL reconciliation)
- `node tests/test-wcm72-stream-hardening.mjs` (AbortSignal propagation & SSE resilience)
- `node tests/test-wcm73-keyring-hardening.mjs` (Key Ring auth, validation, rotation & fail-closed KMS)

## Additional Docs

- End-to-end demo walkthrough: [docs/DEMO_RUNBOOK.md](docs/DEMO_RUNBOOK.md)
- Production/staging Caddy + Docker Compose deployment: [infrastructure/README.md](infrastructure/README.md)
- Local API & encryption test notes: [server/SECURITY_TESTING.md](server/SECURITY_TESTING.md)
