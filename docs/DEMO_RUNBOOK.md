# Project V — End-to-End Demo Runbook (`http://localhost:5174`)

## 1. Startup & Health Verification
1. Start the full stack:
   ```bash
   docker compose up -d --build
   ```
2. Verify all 3 services (`project_v_db`, `project_v_api`, `project_v_web`) are `Up` via `docker compose ps`.
3. Open `http://localhost:5174` in a desktop browser (`1280px+` width recommended so `ProgressionPane` is visible).

## 2. Verified Live E2E Walkthrough
1. **Landing & Persistent Auth (`HttpOnly` Cookie):**
   - Confirm clean empty landing state before login (initial `401` on `/api/auth/me` prior to session creation is expected).
   - Click **1-Click Demo User** (`demo.user@wcmih.local`) to enter `WorkspaceShell`, then refresh (`F5`) to confirm persistent cookie authentication with zero post-auth console errors.
2. **Real-Time SSE & Draggable `ProgressionPane`:**
   - Send a prompt (e.g., `"Explain AWS S3 in 2 sentences"`).
   - Confirm `text/event-stream` (`200 OK`) emits live `model_span` events inside `ProgressionPane` and drag the divider handle to resize the pane.
3. **Trace Style Switching (`Logs` / `Office`):**
   - Toggle between **Logs** and **Office** modes in the progression header and verify active chat history remains intact.
4. **Manual Provider Routing:**
   - Ensure the target provider key (e.g., Gemini, Groq, or OpenRouter) is configured in `server/.env` or saved in the **Vault / Key Ring** (if an unconfigured provider is selected, the system safely falls back to an available configured provider).
   - Switch routing mode to **Manual**, select a configured provider (e.g., `Gemini` -> `gemini-3.5-flash-lite` on Free tier or `gemini-3-flash-preview` on Premium tier), send a message, and confirm `Dispatching (MANUAL - <PROVIDER>)` in `ProgressionPane`.
5. **Human-in-the-Loop (HITL) Checkpoint:**
   - Send a planning/deployment prompt (e.g., `"Create a deployment plan for a production PostgreSQL cluster on AWS"`).
   - Confirm the Checkpoint Card pauses execution; click **Approve** or **Downgrade** to resume and render the specialist response.
6. **BYOK Top-Bar Refresh & Monitoring Dashboard:**
   - Open **APIs Keys** (Vault / Key Ring), save a test API key, and verify the top bar (`ProviderUsageBar`) immediately reflects the `BYOK` badge without reloading; delete the test key afterward.
   - Open **Monitoring** to inspect KPI cards, quota pressure bars, and per-provider latency/token performance tables.
7. **PostgreSQL Telemetry Verification:**
   - Confirm real `latency_ms` and `ttft_ms` metrics are persisted in `telemetry_logs`:
     ```bash
     docker compose exec postgres psql -U postgres -d project_v -c "SELECT provider, model_name, latency_ms, ttft_ms, total_tokens, created_at FROM telemetry_logs ORDER BY created_at DESC LIMIT 5;"
     ```
