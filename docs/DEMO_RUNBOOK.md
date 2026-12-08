# Project V — 3-Minute MVP Demo Runbook

## Startup
1. `docker compose up -d db api` (keeps port 5173 free if needed)
2. `cd client && npx vite --host localhost --port 5174 --strictPort`
3. Open `http://localhost:5174`

## Live Demo Flow
1. **Auth (`HttpOnly` Cookie):** Click **1-Click Demo User** (`demo.user@wcmih.local`), refresh the page (`F5`) to show persistent cookie auth, and note the `50,000` daily token cap.
2. **Direct Fast Route (Tab 1):** Click **Direct (Fast Route)** -> **Send Prompt**. Show real-time SSE lifecycle events (`supervisor_node` -> `specialist_node` -> `token` -> `done`).
3. **Human-in-the-Loop Checkpoint (Tab 1):** Click **Escalate (HITL Pause)** -> **Send Prompt**. Show LangGraph pausing in PostgreSQL with the amber Checkpoint Card and drafted plan. Click **Approve** (or **Downgrade**) to resume and render specialist output.
4. **Knowledge Vault (Tab 2):** Upload a `.txt` or `.pdf` file, confirm `pgvector` chunk ingestion count, then delete it.
5. **Quota & Telemetry Guard (Tab 4):** Click **Run Guarded Mock** to display real token usage and `telemetryId`.
6. **Encrypted Key Ring (Tab 5):** Save a test provider key (shows provider name only, never plaintext) and remove it.