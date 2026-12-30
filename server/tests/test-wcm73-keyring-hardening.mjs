import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import express from "express";
import jwt from "jsonwebtoken";

import { pool } from "../src/config/db.js";
import verifyToken, { AUTH_COOKIE_NAME } from "../src/api/middlewares/auth.js";
import { createRateLimiter } from "../src/api/middlewares/rateLimit.js";
import { createKeyRingRouter } from "../src/api/routes/keyRing.js";
import {
  KeyRingError,
  getDecryptedApiKey,
  listApiKeys,
  resolveApiKey
} from "../src/services/keyRingService.js";
import keyRingCrypto from "../src/services/keyRingCrypto.cjs";

const { encryptApiKey: encryptLegacyV1 } = keyRingCrypto;

const originalEnv = {
  NODE_ENV: process.env.NODE_ENV,
  JWT_SECRET: process.env.JWT_SECRET,
  LOCAL_KMS_KEY: process.env.LOCAL_KMS_KEY,
  AWS_KMS_KEY_ID: process.env.AWS_KMS_KEY_ID,
  DISABLE_RATE_LIMIT: process.env.DISABLE_RATE_LIMIT
};

const TEST_JWT_SECRET = "Wcm73SuperStrongJwtSecretKey_0123456789abcdef";
const TEST_LOCAL_KMS_KEY = "0123456789abcdef".repeat(4);

// ---------------------------------------------------------------------------
// In-memory PostgreSQL emulator for `users.kms_encrypted_keys` JSONB queries
// ---------------------------------------------------------------------------
function createInMemoryKeyRingDb() {
  const users = new Map(); // userId -> { id, kms_encrypted_keys }

  function isPlainObject(value) {
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
  }

  return {
    users,
    async query(sql, params = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();

      // SELECT kms_encrypted_keys FROM users WHERE id = $1
      if (normalized.startsWith("SELECT kms_encrypted_keys FROM users WHERE id = $1")) {
        const user = users.get(params[0]);
        if (!user) return { rowCount: 0, rows: [] };
        return {
          rowCount: 1,
          rows: [{ kms_encrypted_keys: structuredClone(user.kms_encrypted_keys) }]
        };
      }

      // SELECT kms_encrypted_keys -> $2 AS encrypted FROM users WHERE id = $1
      if (normalized.startsWith("SELECT kms_encrypted_keys -> $2 AS encrypted FROM users WHERE id = $1")) {
        const [uid, provider] = params;
        const user = users.get(uid);
        if (!user) return { rowCount: 0, rows: [] };
        const stored = user.kms_encrypted_keys;
        const encrypted =
          isPlainObject(stored) && Object.hasOwn(stored, provider)
            ? structuredClone(stored[provider])
            : null;
        return { rowCount: 1, rows: [{ encrypted }] };
      }

      // rotateApiKey UPDATE ... WHERE id = $1 AND jsonb_typeof(kms_encrypted_keys) = 'object' AND kms_encrypted_keys ? $2
      if (
        normalized.startsWith("UPDATE users SET kms_encrypted_keys = jsonb_set(") &&
        normalized.includes("AND kms_encrypted_keys ? $2")
      ) {
        const [uid, provider, encryptedJson] = params;
        const user = users.get(uid);
        if (
          !user ||
          !isPlainObject(user.kms_encrypted_keys) ||
          !Object.hasOwn(user.kms_encrypted_keys, provider)
        ) {
          return { rowCount: 0, rows: [] };
        }
        user.kms_encrypted_keys = {
          ...user.kms_encrypted_keys,
          [provider]: JSON.parse(encryptedJson)
        };
        return { rowCount: 1, rows: [{ id: uid }] };
      }

      // saveApiKey UPDATE ... jsonb_set(... true)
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

      // deleteApiKey UPDATE ... - $2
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

      throw new Error(`Unhandled SQL in WCM-73 mock DB: ${normalized}`);
    }
  };
}

function signToken(sub, overrides = {}) {
  const {
    secret = TEST_JWT_SECRET,
    issuer = "project-v",
    audience = "project-v-api",
    expiresIn = "1h"
  } = overrides;
  return jwt.sign({ sub }, secret, {
    algorithm: "HS256",
    issuer,
    audience,
    expiresIn
  });
}

function assertNoSecretLeakage(text, secrets = []) {
  for (const secret of secrets) {
    assert.ok(
      !text.includes(secret),
      `Response/log must never leak secret material (${secret.slice(0, 6)}...)`
    );
  }
  assert.ok(!text.includes("kms_encrypted_keys"), "Must not expose DB column name");
  assert.ok(!text.includes("encryptedDataKey"), "Must not expose encrypted data key");
  assert.ok(!text.includes(" at "), "Must not expose stack traces");
}

const originalPoolQuery = pool.query.bind(pool);
const mockDb = createInMemoryKeyRingDb();
pool.query = mockDb.query.bind(mockDb);

const userA = randomUUID();
const userB = randomUUID();
const missingUser = randomUUID();
mockDb.users.set(userA, { id: userA, kms_encrypted_keys: {} });
mockDb.users.set(userB, { id: userB, kms_encrypted_keys: {} });

let passed = 0;
async function check(name, fn) {
  await fn();
  passed++;
  console.log(`PASS ${passed}: ${name}`);
}

let mountedServer;
let standaloneServer;

try {
  process.env.NODE_ENV = "test";
  process.env.JWT_SECRET = TEST_JWT_SECRET;
  process.env.LOCAL_KMS_KEY = TEST_LOCAL_KMS_KEY;
  process.env.AWS_KMS_KEY_ID = "";
  process.env.DISABLE_RATE_LIMIT = "true";

  // App 1: Mirrors server/index.js mount with verifyToken + global JSON parse error handler
  const mountedApp = express();
  mountedApp.use(express.json({ limit: "100kb" }));
  mountedApp.use("/api/keys", verifyToken, createKeyRingRouter());
  mountedApp.use((err, req, res, next) => {
    if (err?.type === "entity.parse.failed") {
      return res.status(400).json({ error: "Invalid JSON payload" });
    }
    return res.status(500).json({ error: "Internal server error" });
  });
  mountedServer = mountedApp.listen(0, "127.0.0.1");
  await once(mountedServer, "listening");
  const baseUrl = `http://127.0.0.1:${mountedServer.address().port}`;

  // App 2: Standalone mount WITHOUT parent verifyToken (verifies router-level defense-in-depth)
  const standaloneApp = express();
  standaloneApp.use(express.json({ limit: "100kb" }));
  standaloneApp.use("/api/keys", createKeyRingRouter());
  standaloneServer = standaloneApp.listen(0, "127.0.0.1");
  await once(standaloneServer, "listening");
  const standaloneBaseUrl = `http://127.0.0.1:${standaloneServer.address().port}`;

  const tokenA = signToken(userA);
  const tokenB = signToken(userB);
  const tokenMissing = signToken(missingUser);

  // -------------------------------------------------------------------------
  // 1. Mount audit & unauthenticated rejection (401)
  // -------------------------------------------------------------------------
  await check("server/index.js enforces verifyToken on /api/keys mount without Batch 2 TODO", () => {
    const indexSrc = fs.readFileSync(
      new URL("../index.js", import.meta.url),
      "utf8"
    );
    assert.ok(
      /app\.use\(\s*['"]\/api\/keys['"]\s*,\s*verifyToken\s*,\s*keyRingRouter\s*\)/.test(indexSrc),
      "server/index.js must mount /api/keys with verifyToken"
    );
    assert.ok(
      !indexSrc.includes("verify internal auth in Batch 2"),
      "Batch 2 auth audit TODO should be resolved"
    );
    assert.ok(
      /app\.use\(\s*['"]\/api\/vault['"]\s*,\s*verifyToken\s*,\s*vaultRouter\s*\)/.test(indexSrc),
      "server/index.js must continue mounting /api/vault with verifyToken"
    );
  });

  await check("Unauthenticated requests to all /api/keys endpoints are rejected with 401", async () => {
    const targets = [
      { method: "GET", path: "/api/keys" },
      { method: "GET", path: "/api/keys/gemini" },
      { method: "PUT", path: "/api/keys/gemini", body: { apiKey: "AIzaSyUnauthKeyTest00001" } },
      { method: "POST", path: "/api/keys/gemini/rotate", body: { apiKey: "AIzaSyUnauthKeyTest00002" } },
      { method: "DELETE", path: "/api/keys/gemini" }
    ];

    for (const url of [baseUrl, standaloneBaseUrl]) {
      for (const reqSpec of targets) {
        const resp = await fetch(`${url}${reqSpec.path}`, {
          method: reqSpec.method,
          headers: reqSpec.body ? { "Content-Type": "application/json" } : {},
          body: reqSpec.body ? JSON.stringify(reqSpec.body) : undefined
        });
        assert.equal(resp.status, 401, `${reqSpec.method} ${reqSpec.path} at ${url} must return 401`);
      }
    }
  });

  await check("Tampered, expired, wrong-audience, and non-UUID JWT tokens are rejected with 401", async () => {
    const badTokens = [
      signToken(userA, { secret: "WrongSecretKeyThatDoesNotMatchServer_123456" }),
      signToken(userA, { expiresIn: "-10s" }),
      signToken(userA, { audience: "wrong-audience" }),
      signToken(userA, { issuer: "wrong-issuer" }),
      signToken("not-a-valid-uuid"),
      "malformed.jwt.token"
    ];

    for (const badToken of badTokens) {
      const resp = await fetch(`${baseUrl}/api/keys`, {
        headers: { Authorization: `Bearer ${badToken}` }
      });
      assert.equal(resp.status, 401);
    }
  });

  // -------------------------------------------------------------------------
  // 2. Strict input validation on providers, key payloads, and rotation/revocation
  // -------------------------------------------------------------------------
  await check("Unsupported and prototype-pollution provider names are rejected with 400", async () => {
    const badProviders = [
      "openai",
      "anthropic",
      "__proto__",
      "constructor",
      "prototype",
      "toString",
      "a",
      "provider_name_that_exceeds_allowed_list",
      "gemini;drop"
    ];

    for (const provider of badProviders) {
      const encoded = encodeURIComponent(provider);
      const putResp = await fetch(`${baseUrl}/api/keys/${encoded}`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokenA}`
        },
        body: JSON.stringify({ apiKey: "AIzaSyValidFormatKeyTest001" })
      });
      assert.equal(putResp.status, 400, `PUT ${provider} must be 400`);
      const putBody = await putResp.json();
      assert.equal(putBody.code, "INVALID_PROVIDER");

      const rotateResp = await fetch(`${baseUrl}/api/keys/${encoded}/rotate`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokenA}`
        },
        body: JSON.stringify({ apiKey: "AIzaSyValidFormatKeyTest002" })
      });
      assert.equal(rotateResp.status, 400, `POST rotate ${provider} must be 400`);

      const delResp = await fetch(`${baseUrl}/api/keys/${encoded}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${tokenA}` }
      });
      assert.equal(delResp.status, 400, `DELETE ${provider} must be 400`);
    }
  });

  await check("Malformed, oversized, whitespace, control-char, and extra-field key payloads fail closed with 400", async () => {
    const badRawPayloads = [
      "{}",
      "[]",
      JSON.stringify({ apiKey: 1234567890 }),
      JSON.stringify({ apiKey: null }),
      JSON.stringify({ apiKey: "   " }),
      JSON.stringify({ apiKey: "short7" }),
      JSON.stringify({ apiKey: "a".repeat(513) }),
      JSON.stringify({ apiKey: "sk-valid key with space" }),
      JSON.stringify({ apiKey: "sk-valid\r\nheader-inject" }),
      JSON.stringify({ apiKey: "sk-valid\u0000nullbyte" }),
      JSON.stringify({ apiKey: "sk-valid-nonascii-é1234" }),
      JSON.stringify({ apiKey: "AIzaSyValidFormatKeyTest003", userId: userB }),
      '{"apiKey":"AIzaSyValidFormatKeyTest004","__proto__":{"polluted":true}}'
    ];

    for (const rawBody of badRawPayloads) {
      for (const target of [
        { method: "PUT", path: "/api/keys/gemini" },
        { method: "POST", path: "/api/keys/gemini/rotate" }
      ]) {
        const resp = await fetch(`${baseUrl}${target.path}`, {
          method: target.method,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${tokenA}`
          },
          body: rawBody
        });
        assert.equal(
          resp.status,
          400,
          `${target.method} ${target.path} should reject payload: ${rawBody.slice(0, 60)}`
        );
      }
    }
  });

  await check("POST /api/keys/:provider/rotate fails closed with 404 when no existing key is present", async () => {
    const resp = await fetch(`${baseUrl}/api/keys/gemini/rotate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`
      },
      body: JSON.stringify({ apiKey: "AIzaSyCannotRotateMissingKey01" })
    });
    const body = await resp.json();
    assert.equal(resp.status, 404);
    assert.equal(body.code, "KEY_NOT_FOUND");
    assert.equal(await getDecryptedApiKey(userA, "gemini"), null);
  });

  // -------------------------------------------------------------------------
  // 3. Authenticated CRUD, rotation, sanitized responses, and BYOK compatibility
  // -------------------------------------------------------------------------
  const secretGeminiV1 = "AIzaSyWcm73SecretGeminiKey_Version1";
  const secretGeminiV2 = "AIzaSyWcm73SecretGeminiKey_Version2";
  const secretGroq = "gsk_Wcm73SecretGroqKey_000000000001";
  const secretGoogleAlias = "AIzaSyWcm73SecretGoogleAliasKey_001";
  const allSecrets = [
    secretGeminiV1,
    secretGeminiV2,
    secretGroq,
    secretGoogleAlias,
    TEST_LOCAL_KMS_KEY
  ];

  await check("Authenticated CRUD, cookie auth, rotation, and no-store/sanitized responses work end-to-end", async () => {
    // Save via Bearer token
    const putGemini = await fetch(`${baseUrl}/api/keys/Gemini`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`
      },
      body: JSON.stringify({ apiKey: `  ${secretGeminiV1}  ` })
    });
    assert.equal(putGemini.status, 200);
    assert.equal(putGemini.headers.get("cache-control"), "no-store");
    const putGeminiText = await putGemini.text();
    assertNoSecretLeakage(putGeminiText, allSecrets);
    assert.deepEqual(JSON.parse(putGeminiText), { success: true, provider: "gemini" });

    // Save via HttpOnly cookie auth (browser flow)
    const putGroq = await fetch(`${baseUrl}/api/keys/groq`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${AUTH_COOKIE_NAME}=${encodeURIComponent(tokenA)}`
      },
      body: JSON.stringify({ apiKey: secretGroq })
    });
    assert.equal(putGroq.status, 200);
    assertNoSecretLeakage(await putGroq.text(), allSecrets);

    // Save legacy alias 'google' for BYOK compatibility with models.js / ProviderUsageBar.jsx
    const putGoogle = await fetch(`${baseUrl}/api/keys/google`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`
      },
      body: JSON.stringify({ apiKey: secretGoogleAlias })
    });
    assert.equal(putGoogle.status, 200);

    // List returns provider names only
    const listResp = await fetch(`${baseUrl}/api/keys`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(listResp.status, 200);
    assert.equal(listResp.headers.get("cache-control"), "no-store");
    const listText = await listResp.text();
    assertNoSecretLeakage(listText, allSecrets);
    assert.deepEqual(JSON.parse(listText), {
      providers: ["gemini", "google", "groq"]
    });

    // GET /api/keys/:provider is never exposed
    const getSingleResp = await fetch(`${baseUrl}/api/keys/gemini`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(getSingleResp.status, 404);
    assertNoSecretLeakage(await getSingleResp.text(), allSecrets);

    // Internal BYOK decryption works
    assert.equal(await getDecryptedApiKey(userA, "gemini"), secretGeminiV1);
    const beforeEnvelope = structuredClone(mockDb.users.get(userA).kms_encrypted_keys.gemini);
    assert.ok(beforeEnvelope.iv && beforeEnvelope.data && beforeEnvelope.tag);
    assert.ok(!JSON.stringify(beforeEnvelope).includes(secretGeminiV1));

    // Rotate existing key
    const rotateResp = await fetch(`${baseUrl}/api/keys/gemini/rotate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`
      },
      body: JSON.stringify({ apiKey: secretGeminiV2 })
    });
    assert.equal(rotateResp.status, 200);
    assert.equal(rotateResp.headers.get("cache-control"), "no-store");
    const rotateText = await rotateResp.text();
    assertNoSecretLeakage(rotateText, allSecrets);
    assert.deepEqual(JSON.parse(rotateText), {
      success: true,
      provider: "gemini",
      rotated: true
    });

    const afterEnvelope = mockDb.users.get(userA).kms_encrypted_keys.gemini;
    assert.notEqual(afterEnvelope.iv, beforeEnvelope.iv, "Rotation must generate a fresh IV");
    assert.notEqual(afterEnvelope.data, beforeEnvelope.data, "Rotation must replace ciphertext");
    assert.equal(await getDecryptedApiKey(userA, "gemini"), secretGeminiV2);

    // Revoke gemini -> resolveApiKey still resolves alias 'google', then system fallback after revoking alias
    const delGemini = await fetch(`${baseUrl}/api/keys/gemini`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(delGemini.status, 200);
    assertNoSecretLeakage(await delGemini.text(), allSecrets);
    assert.equal(
      await resolveApiKey(userA, "gemini", "sys-fallback-key", ["google"]),
      secretGoogleAlias
    );

    const delGoogle = await fetch(`${baseUrl}/api/keys/google`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(delGoogle.status, 200);
    assert.equal(
      await resolveApiKey(userA, "gemini", "sys-fallback-key", ["google"]),
      "sys-fallback-key"
    );

    // Missing user returns 404
    const missingResp = await fetch(`${baseUrl}/api/keys`, {
      headers: { Authorization: `Bearer ${tokenMissing}` }
    });
    assert.equal(missingResp.status, 404);
  });

  // -------------------------------------------------------------------------
  // 4. Cross-user isolation (HTTP + DB ciphertext transplant AAD check)
  // -------------------------------------------------------------------------
  await check("Cross-user isolation blocks listing, rotating, deleting, or decrypting another user's keys", async () => {
    // Re-seed User A gemini key
    const putA = await fetch(`${baseUrl}/api/keys/gemini`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenA}`
      },
      body: JSON.stringify({ apiKey: secretGeminiV1 })
    });
    assert.equal(putA.status, 200);

    // User B sees empty key ring
    const listB = await fetch(`${baseUrl}/api/keys?userId=${userA}`, {
      headers: { Authorization: `Bearer ${tokenB}` }
    });
    assert.equal(listB.status, 200);
    assert.deepEqual(await listB.json(), { providers: [] });

    // User B cannot rotate User A's key
    const rotateB = await fetch(`${baseUrl}/api/keys/gemini/rotate?userId=${userA}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenB}`
      },
      body: JSON.stringify({ apiKey: "AIzaSyAttackerKeyAttempt000001" })
    });
    assert.equal(rotateB.status, 404);

    // User B cannot delete User A's key
    const deleteB = await fetch(`${baseUrl}/api/keys/gemini?userId=${userA}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${tokenB}` }
    });
    assert.equal(deleteB.status, 200);
    assert.equal(await getDecryptedApiKey(userA, "gemini"), secretGeminiV1);

    // User B PUT scopes strictly to User B even with ?userId=userA query param
    const secretUserB = "AIzaSyUserBOwnSecretKey_000000001";
    const putB = await fetch(`${baseUrl}/api/keys/gemini?userId=${userA}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenB}`
      },
      body: JSON.stringify({ apiKey: secretUserB })
    });
    assert.equal(putB.status, 200);
    assert.equal(await getDecryptedApiKey(userA, "gemini"), secretGeminiV1);
    assert.equal(await getDecryptedApiKey(userB, "gemini"), secretUserB);

    // Ciphertext transplant attack: copying User A's encrypted blob into User B's row must fail closed
    const copiedEnvelope = structuredClone(mockDb.users.get(userA).kms_encrypted_keys.gemini);
    mockDb.users.get(userB).kms_encrypted_keys.openrouter = copiedEnvelope;
    await assert.rejects(
      getDecryptedApiKey(userB, "openrouter"),
      (err) => err instanceof KeyRingError && err.code === "KEY_DECRYPTION_FAILED"
    );
    delete mockDb.users.get(userB).kms_encrypted_keys.openrouter;
  });

  // -------------------------------------------------------------------------
  // 5. Fail-closed encryption/decryption & sanitized logs/responses
  // -------------------------------------------------------------------------
  await check("Missing/invalid KMS key fails closed with 503 and leaks zero secrets in HTTP response or logs", async () => {
    const capturedLogs = [];
    const origConsoleError = console.error;
    console.error = (...args) => {
      capturedLogs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    };

    const sensitiveAttempt = "sk-or-v1-SuperSensitiveSecretMustNeverLeak1234";
    const prevKey = process.env.LOCAL_KMS_KEY;
    try {
      process.env.LOCAL_KMS_KEY = "too-short";

      const resp = await fetch(`${baseUrl}/api/keys/openrouter`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokenA}`
        },
        body: JSON.stringify({ apiKey: sensitiveAttempt })
      });
      const text = await resp.text();
      assert.equal(resp.status, 503);
      const parsed = JSON.parse(text);
      assert.equal(parsed.code, "KEY_ENCRYPTION_FAILED");
      assertNoSecretLeakage(text, [sensitiveAttempt, "too-short", TEST_LOCAL_KMS_KEY]);

      const joinedLogs = capturedLogs.join("\n");
      assert.ok(joinedLogs.includes("KEY_ENCRYPTION_FAILED"), "Safe code should be logged");
      assertNoSecretLeakage(joinedLogs, [sensitiveAttempt, "too-short", TEST_LOCAL_KMS_KEY]);
    } finally {
      process.env.LOCAL_KMS_KEY = prevKey;
      console.error = origConsoleError;
    }
  });

  await check("Corrupted envelopes, truncated GCM tags, and legacy v1 tampering fail closed with KEY_DECRYPTION_FAILED", async () => {
    const validEnvelope = structuredClone(mockDb.users.get(userA).kms_encrypted_keys.gemini);

    // 1) Truncated auth tag (8 bytes instead of 16 bytes)
    mockDb.users.get(userA).kms_encrypted_keys.openrouter = {
      ...validEnvelope,
      tag: Buffer.alloc(8, 1).toString("base64")
    };
    await assert.rejects(
      getDecryptedApiKey(userA, "openrouter"),
      (err) => err instanceof KeyRingError && err.code === "KEY_DECRYPTION_FAILED"
    );

    // 2) Invalid base64 IV
    mockDb.users.get(userA).kms_encrypted_keys.openrouter = {
      ...validEnvelope,
      iv: "not!valid!base64"
    };
    await assert.rejects(
      getDecryptedApiKey(userA, "openrouter"),
      (err) => err instanceof KeyRingError && err.code === "KEY_DECRYPTION_FAILED"
    );

    // 3) Non-object corrupted value in JSONB
    mockDb.users.get(userA).kms_encrypted_keys.openrouter = "corrupted-raw-string";
    await assert.rejects(
      getDecryptedApiKey(userA, "openrouter"),
      (err) => err instanceof KeyRingError && err.code === "KEY_DECRYPTION_FAILED"
    );

    // 4) Legacy v1 envelope: valid decrypts, tampered tag or wrong user fails closed
    const legacySecret = "sk-or-v1-LegacyV1BackwardCompatSecret9999";
    const legacyV1 = encryptLegacyV1(legacySecret, userA, "openrouter");
    mockDb.users.get(userA).kms_encrypted_keys.openrouter = legacyV1;
    assert.equal(await getDecryptedApiKey(userA, "openrouter"), legacySecret);

    mockDb.users.get(userA).kms_encrypted_keys.openrouter = {
      ...legacyV1,
      tag: Buffer.alloc(8, 2).toString("base64")
    };
    await assert.rejects(
      getDecryptedApiKey(userA, "openrouter"),
      (err) => err instanceof KeyRingError && err.code === "KEY_DECRYPTION_FAILED"
    );
    delete mockDb.users.get(userA).kms_encrypted_keys.openrouter;
  });

  await check("listApiKeys safely handles corrupted non-object JSONB and strips unapproved keys", async () => {
    const tempUser = randomUUID();
    mockDb.users.set(tempUser, { id: tempUser, kms_encrypted_keys: "corrupt-string" });
    assert.deepEqual(await listApiKeys(tempUser), []);

    mockDb.users.set(tempUser, {
      id: tempUser,
      kms_encrypted_keys: {
        gemini: mockDb.users.get(userA).kms_encrypted_keys.gemini,
        injected_unknown: { iv: "x" },
        constructor: { iv: "y" }
      }
    });
    assert.deepEqual(await listApiKeys(tempUser), ["gemini"]);
  });

  await check("Key ring mutation rate limiter enforces 429 on excessive bursts", async () => {
    const prevDisable = process.env.DISABLE_RATE_LIMIT;
    process.env.DISABLE_RATE_LIMIT = "false";

    const rateApp = express();
    rateApp.use(express.json());
    rateApp.use(
      "/api/keys",
      verifyToken,
      createKeyRingRouter({
        mutationRateLimiter: createRateLimiter({
          windowMs: 60_000,
          max: 2,
          message: "Too many key management requests."
        })
      })
    );
    const rateServer = rateApp.listen(0, "127.0.0.1");
    await once(rateServer, "listening");
    const rateBase = `http://127.0.0.1:${rateServer.address().port}`;

    try {
      const r1 = await fetch(`${rateBase}/api/keys/groq`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({ apiKey: secretGroq })
      });
      const r2 = await fetch(`${rateBase}/api/keys/groq`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({ apiKey: secretGroq })
      });
      const r3 = await fetch(`${rateBase}/api/keys/groq`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({ apiKey: secretGroq })
      });
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r3.status, 429);
      assert.ok(r3.headers.get("retry-after"));
    } finally {
      process.env.DISABLE_RATE_LIMIT = prevDisable;
      rateServer.closeAllConnections?.();
      await new Promise((resolve) => rateServer.close(resolve));
    }
  });

  console.log(`\nSUCCESS: ${passed}/12 WCM-73 key ring security tests PASSED`);
} catch (error) {
  console.error("FAIL:", error);
  process.exitCode = 1;
} finally {
  if (mountedServer) {
    mountedServer.closeAllConnections?.();
    await new Promise((resolve) => mountedServer.close(resolve));
  }
  if (standaloneServer) {
    standaloneServer.closeAllConnections?.();
    await new Promise((resolve) => standaloneServer.close(resolve));
  }
  pool.query = originalPoolQuery;
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
