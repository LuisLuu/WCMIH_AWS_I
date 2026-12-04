
# Project V - Express API & Authentication

## Features
- Express API Server
- CORS origin validation
- JWT authentication middleware
- GET /api/health
- Mock AWS KMS encryption using AES-256-GCM

## Requirements
- Node.js 22
- npm
- Windows PowerShell

## Setup
1. Open terminal in the server folder.
2. Install dependencies:

   npm ci

3. Copy .env.example to .env.
4. Configure PORT, CLIENT_URL, JWT_SECRET and LOCAL_KMS_KEY.
5. Keep `STORAGE_MODE=local` for offline development. Local originals are stored under `server/storage` (or `LOCAL_STORAGE_DIR`).
6. For S3, set `STORAGE_MODE=s3`, `S3_BUCKET`, `AWS_REGION`, and AWS credentials through the standard AWS credential provider chain.
7. Production key-ring encryption requires either `AWS_KMS_KEY_ID` and an AWS region/credentials, or a 64-character hexadecimal `LOCAL_KMS_KEY`. The local development passphrase is not accepted in production. Existing locally encrypted provider keys are rewrapped with AWS KMS when first read; retain their original local key until migration is complete.
8. Generate random secrets locally. Do not commit `.env`.

## Start Server

   node index.js

## Run Tests

Open another terminal in the server directory:

   powershell -NoProfile -File .\test-final.ps1

## Expected Result
All 11 tests should PASS.

## Important Notes
- Local KMS uses AES-256-GCM; production can use AWS KMS envelope encryption.
- S3/KMS live operations require AWS credentials and are not exercised by local tests.
- No real OpenAI API key is required.
- No AI Agent code is changed in this PR.
- The tests cover local behavior, not production security.
