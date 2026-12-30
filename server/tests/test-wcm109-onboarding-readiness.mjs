import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import jwt from "jsonwebtoken";

import { pool } from "../src/config/db.js";
import verifyToken from "../src/api/middlewares/auth.js";
import { createKeyRingRouter } from "../src/api/routes/keyRing.js";
import {
  computeKeyReadiness,
  getKeyReadiness,
  hasSystemFallbackApiKey,
  listSystemFallbackProviders
} from "../src/services/keyRingService.js";
import {
  resolveKeyReadiness,
  shouldShowColdStartGuard
} from "../../client/src/utils/keyReadiness.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(serverRoot, "..");

const TEST_JWT_SECRET = "Wcm109SuperStrongJwtSecretKey_0123456789abcdef";
const TEST_LOCAL_KMS_KEY = "0123456789abcdef".repeat(4);

const MANAGED_ENV_KEYS = [
  "NODE_ENV",
  "JWT_SECRET",
  "LOCAL_KMS_KEY",
  "AWS_KMS_KEY_ID",
  "DISABLE_RATE_LIMIT",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GEMINI",
  "GROQ_API_KEY",
  "GROQ",
  "OPENROUTER_API_KEY",
  "OPENROUTER"
];

const originalEnv = Object.fromEntries(
  MANAGED_ENV_KEYS.map((key) => [key, process.env[key]])
);

function createInMemoryKeyRingDb() {
  const users = new Map();

  function isPlainObject(value) {
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
  }

  return {
    users,
    async query(sql, params = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();

      if (normalized.startsWith("SELECT kms_encrypted_keys FROM users WHERE id = $1")) {
        const user = users.get(params[0]);
        if (!user) return { rowCount: 0, rows: [] };
        return {
          rowCount: 1,
          rows: [{ kms_encrypted_keys: structuredClone(user.kms_encrypted_keys) }]
        };
      }

      if (normalized.startsWith("UPDATE users SET kms_encrypted_keys = jsonb_set(")) {
        const [uid, provider, encryptedJson] = params;
        const user = users.get(uid);
        if (!user) return { rowCount: 0, rows: [] };
        const base = isPlainObject(user.kms_encrypted_keys)
          ? { ...user.kms_encrypted_keys }
          : {};
        base[provider] = JSON.parse(encryptedJson);
        user.kms_encrypted_keys = base;
        return { rowCount: 1, rows: [{ id: uid }] };
      }

      if (normalized.startsWith("UPDATE users SET kms_encrypted_keys =") && normalized.includes(") - $2")) {
        const [uid, provider] = params;
        const user = users.get(uid);
        if (!user) return { rowCount: 0, rows: [] };
        const base = isPlainObject(user.kms_encrypted_keys)
          ? { ...user.kms_encrypted_keys }
          : {};
        delete base[provider];
        user.kms_encrypted_keys = base;
        return { rowCount: 1, rows: [{ id: uid }] };
      }

      throw new Error(`Unhandled SQL in WCM-109 mock DB: ${normalized}`);
    }
  };
}

function signToken(sub) {
  return jwt.sign({ sub }, TEST_JWT_SECRET, {
    algorithm: "HS256",
    issuer: "project-v",
    audience: "project-v-api",
    expiresIn: "1h"
  });
}

const originalPoolQuery = pool.query.bind(pool);
const mockDb = createInMemoryKeyRingDb();
pool.query = mockDb.query.bind(mockDb);

let passed = 0;
let total = 0;

async function test(name, fn) {
  total += 1;
  await fn();
  passed += 1;
  console.log(`PASS ${passed}: ${name}`);
}

let noFallbackServer;
let withFallbackServer;

try {
  process.env.NODE_ENV = "test";
  process.env.JWT_SECRET = TEST_JWT_SECRET;
  process.env.LOCAL_KMS_KEY = TEST_LOCAL_KMS_KEY;
  process.env.AWS_KMS_KEY_ID = "";
  process.env.DISABLE_RATE_LIMIT = "true";

  const userA = randomUUID();
  const missingUser = randomUUID();
  mockDb.users.set(userA, { id: userA, kms_encrypted_keys: {} });

  // -------------------------------------------------------------------------
  // 1. Unit tests for server key-readiness helpers
  // -------------------------------------------------------------------------
  await test("listSystemFallbackProviders & hasSystemFallbackApiKey detect env keys and ignore blanks", () => {
    assert.deepEqual(listSystemFallbackProviders({}), []);
    assert.equal(hasSystemFallbackApiKey({}), false);

    assert.equal(
      hasSystemFallbackApiKey({
        GEMINI_API_KEY: "   ",
        GOOGLE_API_KEY: "",
        GROQ_API_KEY: "\t\n",
        OPENROUTER_API_KEY: ""
      }),
      false
    );

    assert.deepEqual(
      listSystemFallbackProviders({ GOOGLE_API_KEY: "AIzaSyFallbackGoogle01" }),
      ["gemini"]
    );
    assert.equal(
      hasSystemFallbackApiKey({ GOOGLE_API_KEY: "AIzaSyFallbackGoogle01" }),
      true
    );

    assert.deepEqual(
      listSystemFallbackProviders({
        GROQ_API_KEY: "gsk_test_1234",
        OPENROUTER_API_KEY: "sk-or-v1-test"
      }),
      ["groq", "openrouter"]
    );
  });

  await test("computeKeyReadiness & getKeyReadiness combine BYOK and server fallback flags accurately", async () => {
    assert.deepEqual(computeKeyReadiness([], {}), {
      providers: [],
      hasUserKey: false,
      hasServerFallbackKey: false,
      hasAnyConfiguredKey: false
    });

    assert.deepEqual(computeKeyReadiness(["gemini"], {}), {
      providers: ["gemini"],
      hasUserKey: true,
      hasServerFallbackKey: false,
      hasAnyConfiguredKey: true
    });

    assert.deepEqual(computeKeyReadiness([], { GROQ_API_KEY: "gsk_server_fallback" }), {
      providers: [],
      hasUserKey: false,
      hasServerFallbackKey: true,
      hasAnyConfiguredKey: true
    });

    assert.deepEqual(
      computeKeyReadiness(["google"], { OPENROUTER_API_KEY: "sk-or-fallback" }),
      {
        providers: ["google"],
        hasUserKey: true,
        hasServerFallbackKey: true,
        hasAnyConfiguredKey: true
      }
    );

    assert.equal(await getKeyReadiness(missingUser, { env: {} }), null);
    assert.deepEqual(await getKeyReadiness(userA, { env: {} }), {
      providers: [],
      hasUserKey: false,
      hasServerFallbackKey: false,
      hasAnyConfiguredKey: false
    });
  });

  // -------------------------------------------------------------------------
  // 2. HTTP integration tests for GET /api/keys/status live transitions
  // -------------------------------------------------------------------------
  const noFallbackApp = express();
  noFallbackApp.use(express.json());
  noFallbackApp.use("/api/keys", verifyToken, createKeyRingRouter({ env: {} }));
  noFallbackServer = noFallbackApp.listen(0, "127.0.0.1");
  await once(noFallbackServer, "listening");
  const noFallbackBase = `http://127.0.0.1:${noFallbackServer.address().port}`;

  const fallbackSecret = "AIzaSyServerFallbackSecretMustNotLeak_99";
  const withFallbackApp = express();
  withFallbackApp.use(express.json());
  withFallbackApp.use(
    "/api/keys",
    verifyToken,
    createKeyRingRouter({ env: { GEMINI_API_KEY: fallbackSecret } })
  );
  withFallbackServer = withFallbackApp.listen(0, "127.0.0.1");
  await once(withFallbackServer, "listening");
  const withFallbackBase = `http://127.0.0.1:${withFallbackServer.address().port}`;

  const tokenA = signToken(userA);
  const tokenMissing = signToken(missingUser);

  await test("GET /api/keys/status requires auth (401) and handles missing user (404)", async () => {
    const unauthRes = await fetch(`${noFallbackBase}/api/keys/status`);
    assert.equal(unauthRes.status, 401);

    const missingRes = await fetch(`${noFallbackBase}/api/keys/status`, {
      headers: { Authorization: `Bearer ${tokenMissing}` }
    });
    assert.equal(missingRes.status, 404);
    assert.equal((await missingRes.json()).code, "USER_NOT_FOUND");
  });

  await test("GET /api/keys/status transitions hasAnyConfiguredKey false -> true -> false on save/delete and leaks zero secrets", async () => {
    // 1) Initial cold start: no BYOK and no server fallback
    const initialRes = await fetch(`${noFallbackBase}/api/keys/status`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(initialRes.status, 200);
    assert.equal(initialRes.headers.get("cache-control"), "no-store");
    assert.deepEqual(await initialRes.json(), {
      providers: [],
      hasUserKey: false,
      hasServerFallbackKey: false,
      hasAnyConfiguredKey: false
    });

    // 2) User saves a BYOK key -> status flips immediately without restart
    const userSecret = "AIzaSyUserSavedKeyWcm109Secret_0001";
    const saveRes = await fetch(`${noFallbackBase}/api/keys/gemini`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`
      },
      body: JSON.stringify({ apiKey: userSecret })
    });
    assert.equal(saveRes.status, 200);

    const afterSaveRes = await fetch(`${noFallbackBase}/api/keys/status`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(afterSaveRes.status, 200);
    const afterSaveText = await afterSaveRes.text();
    assert.equal(afterSaveText.includes(userSecret), false);
    assert.deepEqual(JSON.parse(afterSaveText), {
      providers: ["gemini"],
      hasUserKey: true,
      hasServerFallbackKey: false,
      hasAnyConfiguredKey: true
    });

    // 3) User deletes last BYOK key -> status flips back to false
    const delRes = await fetch(`${noFallbackBase}/api/keys/gemini`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(delRes.status, 200);

    const afterDelRes = await fetch(`${noFallbackBase}/api/keys/status`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(afterDelRes.status, 200);
    assert.deepEqual(await afterDelRes.json(), {
      providers: [],
      hasUserKey: false,
      hasServerFallbackKey: false,
      hasAnyConfiguredKey: false
    });
  });

  await test("GET /api/keys/status reports hasAnyConfiguredKey=true when server fallback key exists and never leaks it", async () => {
    const res = await fetch(`${withFallbackBase}/api/keys/status`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const raw = await res.text();
    assert.equal(raw.includes(fallbackSecret), false);
    assert.deepEqual(JSON.parse(raw), {
      providers: [],
      hasUserKey: false,
      hasServerFallbackKey: true,
      hasAnyConfiguredKey: true
    });
  });

  // -------------------------------------------------------------------------
  // 3. Client key-readiness helper & UI wiring verification
  // -------------------------------------------------------------------------
  await test("Client resolveKeyReadiness & shouldShowColdStartGuard handle loading, BYOK, fallback, and cold-start states", () => {
    // Loading state never flashes the guard
    assert.equal(
      shouldShowColdStartGuard({ keyStatusLoaded: false, hasAnyConfiguredKey: false }),
      false
    );

    // Loaded with zero keys -> show guard
    const cold = resolveKeyReadiness({
      providers: [],
      hasUserKey: false,
      hasServerFallbackKey: false,
      hasAnyConfiguredKey: false
    });
    assert.equal(cold.hasAnyConfiguredKey, false);
    assert.equal(
      shouldShowColdStartGuard({
        keyStatusLoaded: true,
        hasAnyConfiguredKey: cold.hasAnyConfiguredKey
      }),
      true
    );

    // Loaded with BYOK key -> hide guard
    const byok = resolveKeyReadiness({ providers: ["groq"] });
    assert.equal(byok.hasUserKey, true);
    assert.equal(byok.hasAnyConfiguredKey, true);
    assert.equal(
      shouldShowColdStartGuard({
        keyStatusLoaded: true,
        hasAnyConfiguredKey: byok.hasAnyConfiguredKey
      }),
      false
    );

    // Loaded with server fallback key -> hide guard
    const fallback = resolveKeyReadiness({
      providers: [],
      hasServerFallbackKey: true
    });
    assert.equal(fallback.hasUserKey, false);
    assert.equal(fallback.hasServerFallbackKey, true);
    assert.equal(fallback.hasAnyConfiguredKey, true);
    assert.equal(
      shouldShowColdStartGuard({
        keyStatusLoaded: true,
        hasAnyConfiguredKey: fallback.hasAnyConfiguredKey
      }),
      false
    );
  });

  await test("Frontend onboarding card and Composer Guard wire safe AI Studio link, 3 steps, dismiss, and live clear", () => {
    const quickStartSrc = fs.readFileSync(
      path.join(repoRoot, "client/src/components/OnboardingQuickStartCard.jsx"),
      "utf8"
    );
    const chatArenaSrc = fs.readFileSync(
      path.join(repoRoot, "client/src/pages/ChatArena.jsx"),
      "utf8"
    );
    const appSrc = fs.readFileSync(
      path.join(repoRoot, "client/src/App.jsx"),
      "utf8"
    );

    // Quick Start card requirements
    assert.match(quickStartSrc, /Quick Start/);
    assert.match(quickStartSrc, /https:\/\/aistudio\.google\.com\/apikey/);
    assert.match(quickStartSrc, /target="_blank"/);
    assert.match(quickStartSrc, /rel="noopener noreferrer"/);
    assert.match(quickStartSrc, /Open API Keys/);
    assert.match(quickStartSrc, /Open Documents/);
    assert.match(quickStartSrc, /Auto/);
    assert.match(quickStartSrc, /Manual/);
    assert.match(quickStartSrc, /Dismiss Quick Start/);

    // ChatArena renders Quick Start on empty state and inline Composer Guard
    assert.match(chatArenaSrc, /OnboardingQuickStartCard/);
    assert.match(chatArenaSrc, /shouldShowColdStartGuard/);
    assert.match(chatArenaSrc, /aria-label="API key required"/);
    assert.match(chatArenaSrc, /onOpenApiKeys/);

    // App fetches /api/keys/status on mount and after key mutations
    assert.match(appSrc, /apiRequest\(['"]\/api\/keys\/status['"]\)/);
    assert.match(appSrc, /hasAnyConfiguredKey=\{hasAnyConfiguredKey\}/);
    assert.match(appSrc, /keyStatusLoaded=\{keyStatusLoaded\}/);
  });

  console.log(`\nSUCCESS: ${passed}/${total} WCM-109 onboarding & key-readiness tests passed`);
} catch (error) {
  console.error("FAIL:", error);
  process.exitCode = 1;
} finally {
  if (noFallbackServer) {
    noFallbackServer.closeAllConnections?.();
    await new Promise((resolve) => noFallbackServer.close(resolve));
  }
  if (withFallbackServer) {
    withFallbackServer.closeAllConnections?.();
    await new Promise((resolve) => withFallbackServer.close(resolve));
  }
  pool.query = originalPoolQuery;
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
