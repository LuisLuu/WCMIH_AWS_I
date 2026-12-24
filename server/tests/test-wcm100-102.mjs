import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";

import { pool } from "../src/config/db.js";
import { getGoogleEmbeddings } from "../src/config/embeddings.js";
import { getConfiguredModels } from "../src/config/models.js";
import {
  KeyRingError,
  resolveProviderApiKey,
  saveApiKey
} from "../src/services/keyRingService.js";
import {
  CORRUPT_API_KEY_MESSAGE,
  MISSING_API_KEY_MESSAGE,
  MissingApiKeyError,
  mapUserFacingError
} from "../src/services/userFacingErrors.js";
import { formatStreamError } from "../src/streaming/streamErrorFormatter.js";
import { createVaultRouter } from "../src/api/routes/vault.js";
import {
  DB_UNAVAILABLE_USER_MESSAGE,
  getOAuthProviders
} from "../src/api/routes/auth.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(serverRoot, "..");

const MANAGED_ENV_KEYS = [
  "NODE_ENV",
  "LOCAL_KMS_KEY",
  "AWS_KMS_KEY_ID",
  "MOCK_AGENTS",
  "STORAGE_MODE",
  "LOCAL_STORAGE_DIR",
  "S3_BUCKET",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GEMINI",
  "GROQ_API_KEY",
  "GROQ",
  "OPENROUTER_API_KEY",
  "OPENROUTER"
];

const PROVIDER_ENV_KEYS = [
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

function clearProviderEnv() {
  for (const key of PROVIDER_ENV_KEYS) {
    delete process.env[key];
  }
}

function createInMemoryKeyRingDb() {
  const users = new Map();

  function isPlainObject(value) {
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
  }

  return {
    users,
    async query(sql, params = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();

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

      throw new Error(`Unhandled SQL in WCM-100/102 mock DB: ${normalized}`);
    }
  };
}

function buildMultipartUpload({ fileName, contentType, contentBuffer }) {
  const boundary = "----Wcm100Boundary987654321";
  const prefix = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${fileName}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
    "utf8"
  );
  const suffix = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return {
    boundary,
    body: Buffer.concat([prefix, contentBuffer, suffix])
  };
}

const originalPoolQuery = pool.query.bind(pool);
const mockDb = createInMemoryKeyRingDb();
pool.query = mockDb.query.bind(mockDb);

const testRoot = await mkdtemp(path.join(os.tmpdir(), "wcm100-102-"));
const regularFileAsStorageDir = path.join(testRoot, "not-a-directory.txt");
await writeFile(regularFileAsStorageDir, "blocker-file", "utf8");

let passed = 0;
let total = 0;

async function test(name, fn) {
  total += 1;
  await fn();
  passed += 1;
  console.log(`PASS ${passed}: ${name}`);
}

let vaultServer;
let unknownErrServer;

try {
  process.env.NODE_ENV = "test";
  process.env.LOCAL_KMS_KEY = "0123456789abcdef".repeat(4);
  process.env.AWS_KMS_KEY_ID = "";
  process.env.MOCK_AGENTS = "false";
  process.env.STORAGE_MODE = "local";
  process.env.LOCAL_STORAGE_DIR = path.join(testRoot, "vault-storage");

  const userWithKeys = randomUUID();
  const userWithAliasKey = randomUUID();
  const userWithoutKeys = randomUUID();
  const userWithCorruptKey = randomUUID();

  mockDb.users.set(userWithKeys, { id: userWithKeys, kms_encrypted_keys: {} });
  mockDb.users.set(userWithAliasKey, { id: userWithAliasKey, kms_encrypted_keys: {} });
  mockDb.users.set(userWithoutKeys, { id: userWithoutKeys, kms_encrypted_keys: {} });
  mockDb.users.set(userWithCorruptKey, {
    id: userWithCorruptKey,
    kms_encrypted_keys: {
      gemini: {
        version: 2,
        mode: "local",
        iv: "not!valid!base64",
        data: "corrupted",
        tag: "short"
      }
    }
  });

  const userGeminiKey = "AIzaSyUserKeyRingGeminiPrimary_0001";
  const userGoogleAliasKey = "AIzaSyUserKeyRingGoogleAlias_0002";
  const envGeminiKey = "AIzaSySystemEnvGeminiFallback_0003";
  const envGroqKey = "gsk_SystemEnvGroqFallback_0004";

  await saveApiKey(userWithKeys, "gemini", userGeminiKey);
  await saveApiKey(userWithAliasKey, "google_api_key", userGoogleAliasKey);

  // =========================================================================
  // 1. WCM-102: Hybrid BYOK Precedence (KeyRing -> process.env -> 400)
  // =========================================================================

  await test("resolveProviderApiKey prioritizes user KeyRing key strictly over process.env", async () => {
    clearProviderEnv();
    process.env.GEMINI_API_KEY = envGeminiKey;

    const resolvedUser = await resolveProviderApiKey(userWithKeys, "gemini", { required: true });
    assert.equal(resolvedUser.source, "user");
    assert.equal(resolvedUser.apiKey, userGeminiKey);

    const resolvedAlias = await resolveProviderApiKey(userWithAliasKey, "gemini", { required: true });
    assert.equal(resolvedAlias.source, "user");
    assert.equal(resolvedAlias.apiKey, userGoogleAliasKey);

    const resolvedEnv = await resolveProviderApiKey(userWithoutKeys, "gemini", { required: true });
    assert.equal(resolvedEnv.source, "system");
    assert.equal(resolvedEnv.apiKey, envGeminiKey);
  });

  await test("resolveProviderApiKey throws MissingApiKeyError (400) when both KeyRing and env are absent", async () => {
    clearProviderEnv();

    await assert.rejects(
      resolveProviderApiKey(userWithoutKeys, "gemini", { required: true }),
      (err) =>
        err instanceof MissingApiKeyError &&
        err.status === 400 &&
        err.code === "NO_API_KEY_CONFIGURED" &&
        err.message === MISSING_API_KEY_MESSAGE
    );
  });

  await test("resolveProviderApiKey fails closed on corrupt KeyRing key even when process.env fallback exists", async () => {
    clearProviderEnv();
    process.env.GEMINI_API_KEY = envGeminiKey;

    await assert.rejects(
      resolveProviderApiKey(userWithCorruptKey, "gemini", { required: true }),
      (err) => err instanceof KeyRingError && err.code === "KEY_DECRYPTION_FAILED"
    );
  });

  await test("getConfiguredModels orders user BYOK strictly ahead of process.env and throws MissingApiKeyError when empty", async () => {
    clearProviderEnv();
    process.env.GROQ_API_KEY = envGroqKey;
    process.env.GEMINI_API_KEY = envGeminiKey;

    // User has Gemini BYOK -> Gemini user model must be first ahead of env Groq/Gemini
    const configured = await getConfiguredModels(userWithKeys, "free");
    assert.equal(configured[0].provider, "gemini");
    assert.equal(configured[0].keySource, "user");
    assert.equal(configured[0].model.apiKey, userGeminiKey);

    // Corrupt user key fails closed even when env keys are configured
    await assert.rejects(
      getConfiguredModels(userWithCorruptKey, "free"),
      (err) => err instanceof KeyRingError && err.code === "KEY_DECRYPTION_FAILED"
    );

    // Zero keys throws MissingApiKeyError
    clearProviderEnv();
    await assert.rejects(
      getConfiguredModels(userWithoutKeys, "free"),
      (err) =>
        err instanceof MissingApiKeyError &&
        err.status === 400 &&
        err.code === "NO_API_KEY_CONFIGURED" &&
        err.message === MISSING_API_KEY_MESSAGE
    );
  });

  await test("RAG getGoogleEmbeddings strictly prioritizes KeyRing key (including google_api_key alias) over process.env", async () => {
    clearProviderEnv();
    process.env.GEMINI_API_KEY = envGeminiKey;

    const userEmb = await getGoogleEmbeddings(userWithKeys, "RETRIEVAL_DOCUMENT");
    assert.equal(userEmb.apiKey, userGeminiKey);

    const aliasEmb = await getGoogleEmbeddings(userWithAliasKey, "RETRIEVAL_QUERY");
    assert.equal(aliasEmb.apiKey, userGoogleAliasKey);

    const fallbackEmb = await getGoogleEmbeddings(userWithoutKeys, "RETRIEVAL_DOCUMENT");
    assert.equal(fallbackEmb.apiKey, envGeminiKey);

    // Corrupt user key fails closed for embeddings too
    await assert.rejects(
      getGoogleEmbeddings(userWithCorruptKey, "RETRIEVAL_DOCUMENT"),
      (err) => err instanceof KeyRingError && err.code === "KEY_DECRYPTION_FAILED"
    );

    // Missing both user and env throws MissingApiKeyError
    clearProviderEnv();
    await assert.rejects(
      getGoogleEmbeddings(userWithoutKeys, "RETRIEVAL_DOCUMENT"),
      (err) =>
        err instanceof MissingApiKeyError &&
        err.status === 400 &&
        err.code === "NO_API_KEY_CONFIGURED" &&
        err.message === MISSING_API_KEY_MESSAGE
    );
  });

  // =========================================================================
  // 2. Chat / Stream & Express Error Parity
  // =========================================================================

  await test("formatStreamError and mapUserFacingError surface clean 400 messages for missing and corrupt API keys", () => {
    const missingStream = formatStreamError(new MissingApiKeyError());
    assert.equal(missingStream.code, "NO_API_KEY_CONFIGURED");
    assert.equal(missingStream.status, 400);
    assert.equal(missingStream.message, MISSING_API_KEY_MESSAGE);
    assert.equal(missingStream.retryable, false);

    const legacyStream = formatStreamError(new Error("NO_AI_PROVIDER_CONFIGURED"));
    assert.equal(legacyStream.code, "NO_AI_PROVIDER_CONFIGURED");
    assert.equal(legacyStream.status, 400);
    assert.equal(legacyStream.message, MISSING_API_KEY_MESSAGE);

    const corruptStream = formatStreamError(new KeyRingError("KEY_DECRYPTION_FAILED"));
    assert.equal(corruptStream.code, "KEY_DECRYPTION_FAILED");
    assert.equal(corruptStream.status, 400);
    assert.equal(corruptStream.message, CORRUPT_API_KEY_MESSAGE);
    assert.equal(corruptStream.retryable, false);

    const mappedMissing = mapUserFacingError(new MissingApiKeyError());
    assert.deepEqual(mappedMissing, {
      status: 400,
      body: { error: MISSING_API_KEY_MESSAGE, code: "NO_API_KEY_CONFIGURED" }
    });

    const mappedCorrupt = mapUserFacingError(new KeyRingError("KEY_DECRYPTION_FAILED"));
    assert.deepEqual(mappedCorrupt, {
      status: 400,
      body: { error: CORRUPT_API_KEY_MESSAGE, code: "KEY_DECRYPTION_FAILED" }
    });

    const indexSrc = fs.readFileSync(path.join(serverRoot, "index.js"), "utf8");
    assert.match(indexSrc, /mapUserFacingError/);
  });

  // =========================================================================
  // 3. WCM-100: File Upload 500 Hardening (vault.js + ingestionPipeline.js)
  // =========================================================================

  let activeTestUserId = userWithoutKeys;
  const vaultApp = express();
  vaultApp.use((req, _res, next) => {
    req.user = { sub: activeTestUserId };
    next();
  });
  vaultApp.use("/api/vault", createVaultRouter());
  vaultApp.use((err, _req, res, _next) => {
    return res.status(500).json({ error: "Internal server error" });
  });
  vaultServer = vaultApp.listen(0, "127.0.0.1");
  await once(vaultServer, "listening");
  const vaultBase = `http://127.0.0.1:${vaultServer.address().port}`;

  async function postUpload(fileName, contentType, contentBuffer) {
    const { boundary, body } = buildMultipartUpload({ fileName, contentType, contentBuffer });
    const res = await fetch(`${vaultBase}/api/vault/upload`, {
      method: "POST",
      headers: {
        "Content-Type": `multipart/form-data; boundary=${boundary}`
      },
      body
    });
    return { status: res.status, body: await res.json() };
  }

  await test("POST /api/vault/upload returns 400 with clean message when no embedding API key is configured", async () => {
    clearProviderEnv();
    process.env.MOCK_AGENTS = "false";
    process.env.STORAGE_MODE = "local";
    activeTestUserId = userWithoutKeys;

    const { status, body } = await postUpload(
      "architecture.txt",
      "text/plain",
      Buffer.from("AWS VPC architecture guide")
    );
    assert.equal(status, 400);
    assert.equal(body.code, "NO_API_KEY_CONFIGURED");
    assert.equal(body.error, MISSING_API_KEY_MESSAGE);
  });

  await test("POST /api/vault/upload fails closed with 400 when user's saved KeyRing key is corrupt", async () => {
    clearProviderEnv();
    process.env.MOCK_AGENTS = "false";
    process.env.GEMINI_API_KEY = envGeminiKey;
    process.env.STORAGE_MODE = "local";
    activeTestUserId = userWithCorruptKey;

    const { status, body } = await postUpload(
      "architecture.txt",
      "text/plain",
      Buffer.from("AWS VPC architecture guide")
    );
    assert.equal(status, 400);
    assert.equal(body.code, "KEY_DECRYPTION_FAILED");
    assert.equal(body.error, CORRUPT_API_KEY_MESSAGE);
  });

  await test("POST /api/vault/upload returns 422 for whitespace-only text and unparseable corrupted PDFs", async () => {
    process.env.MOCK_AGENTS = "true";
    process.env.STORAGE_MODE = "local";
    activeTestUserId = userWithoutKeys;

    const blankTxt = await postUpload("blank.txt", "text/plain", Buffer.from("   \r\n\t  "));
    assert.equal(blankTxt.status, 422);
    assert.equal(blankTxt.body.code, "EMPTY_DOCUMENT");

    const corruptPdf = await postUpload(
      "corrupt.pdf",
      "application/pdf",
      Buffer.from("%PDF-1.4\nthis-is-corrupted-and-not-a-valid-pdf-stream")
    );
    assert.equal(corruptPdf.status, 422);
    assert.equal(corruptPdf.body.code, "UNPARSEABLE_DOCUMENT");
  });

  await test("POST /api/vault/upload returns 503 (never unhandled 500) for invalid STORAGE_MODE or unwritable local storage dir", async () => {
    process.env.MOCK_AGENTS = "true";
    activeTestUserId = userWithoutKeys;

    // 1. Invalid STORAGE_MODE
    process.env.STORAGE_MODE = "invalid_disk_mode";
    const badMode = await postUpload(
      "notes.txt",
      "text/plain",
      Buffer.from("Valid content with invalid storage mode")
    );
    assert.equal(badMode.status, 503);
    assert.equal(badMode.body.code, "STORAGE_NOT_CONFIGURED");

    // 2. Unwritable / invalid LOCAL_STORAGE_DIR (points at a regular file)
    process.env.STORAGE_MODE = "local";
    process.env.LOCAL_STORAGE_DIR = regularFileAsStorageDir;
    const badDir = await postUpload(
      "notes.txt",
      "text/plain",
      Buffer.from("Valid content with unwritable storage directory")
    );
    assert.equal(badDir.status, 503);
    assert.equal(badDir.body.code, "STORAGE_NOT_CONFIGURED");

    process.env.LOCAL_STORAGE_DIR = path.join(testRoot, "vault-storage");
  });

  await test("POST /api/vault/upload maps DB unavailability to 503 and leaves unknown errors as 500 without leaking details", async () => {
    const unknownApp = express();
    unknownApp.use((req, _res, next) => {
      req.user = { sub: userWithoutKeys };
      next();
    });
    unknownApp.use(
      "/api/vault-unknown",
      createVaultRouter({
        ingest: async () => {
          throw new Error("secret internal crash trace");
        }
      })
    );
    unknownApp.use(
      "/api/vault-dbdown",
      createVaultRouter({
        ingest: async () => {
          throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), {
            code: "ECONNREFUSED"
          });
        }
      })
    );
    unknownApp.use((err, _req, res, _next) => {
      return res.status(500).json({ error: "Internal server error" });
    });

    unknownErrServer = unknownApp.listen(0, "127.0.0.1");
    await once(unknownErrServer, "listening");
    const base = `http://127.0.0.1:${unknownErrServer.address().port}`;

    const { boundary, body } = buildMultipartUpload({
      fileName: "ok.txt",
      contentType: "text/plain",
      contentBuffer: Buffer.from("Hello world")
    });

    const resUnknown = await fetch(`${base}/api/vault-unknown/upload`, {
      method: "POST",
      headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
      body
    });
    const jsonUnknown = await resUnknown.json();
    assert.equal(resUnknown.status, 500);
    assert.equal(jsonUnknown.error, "Internal server error");
    assert.equal(JSON.stringify(jsonUnknown).includes("secret internal crash"), false);

    const resDbDown = await fetch(`${base}/api/vault-dbdown/upload`, {
      method: "POST",
      headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
      body
    });
    const jsonDbDown = await resDbDown.json();
    assert.equal(resDbDown.status, 503);
    assert.equal(jsonDbDown.error, DB_UNAVAILABLE_USER_MESSAGE);
  });

  // =========================================================================
  // 4. WCM-100: Transient DB Outage Resilience (non-fatal pool.on('error'))
  // =========================================================================

  await test("db.js pool.on('error') logs cleanly and never calls process.exit", () => {
    const dbSrc = fs.readFileSync(path.join(serverRoot, "src/config/db.js"), "utf8");
    assert.equal(
      /\bprocess\.exit\s*\(/.test(dbSrc),
      false,
      "server/src/config/db.js must not call process.exit"
    );

    const origExit = process.exit;
    const origConsoleError = console.error;
    let exitCalled = false;
    const logged = [];

    process.exit = () => {
      exitCalled = true;
    };
    console.error = (...args) => {
      logged.push(args.join(" "));
    };

    try {
      pool.emit(
        "error",
        Object.assign(new Error("terminating connection due to administrator command"), {
          code: "57P01"
        })
      );
      assert.equal(exitCalled, false, "pool.on('error') must not terminate the Node process");
      assert.ok(
        logged.some((line) => line.includes("57P01") && line.includes("non-fatal")),
        "pool.on('error') should log a clean non-fatal diagnostic message"
      );
    } finally {
      process.exit = origExit;
      console.error = origConsoleError;
    }
  });

  // =========================================================================
  // 5. WCM-100: Local Docker OAuth Env Parity & Empty-String Unset Semantics
  // =========================================================================

  await test("docker-compose.yml forwards OAuth env vars to api without placeholders and auth.js treats empty strings as unset", () => {
    const composeSrc = fs.readFileSync(path.join(repoRoot, "docker-compose.yml"), "utf8");
    const apiStart = composeSrc.indexOf("  api:");
    const webStart = composeSrc.indexOf("  web:");
    assert.ok(apiStart !== -1 && webStart > apiStart, "Expected api service block before web service");
    const apiBlock = composeSrc.slice(apiStart, webStart);

    for (const varName of [
      "GOOGLE_CLIENT_ID",
      "GOOGLE_CLIENT_SECRET",
      "GITHUB_CLIENT_ID",
      "GITHUB_CLIENT_SECRET"
    ]) {
      const expectedPattern = new RegExp(`${varName}:\\s*\\$\\{${varName}:-\\}`);
      assert.match(
        apiBlock,
        expectedPattern,
        `api.environment must forward ${varName} using \${${varName}:-} without fake placeholders`
      );
    }

    assert.deepEqual(
      getOAuthProviders({
        GOOGLE_CLIENT_ID: "",
        GOOGLE_CLIENT_SECRET: "",
        GITHUB_CLIENT_ID: "   ",
        GITHUB_CLIENT_SECRET: ""
      }),
      { google: false, github: false }
    );

    assert.deepEqual(
      getOAuthProviders({
        GOOGLE_CLIENT_ID: "real-google-id",
        GOOGLE_CLIENT_SECRET: "real-google-secret",
        GITHUB_CLIENT_ID: "",
        GITHUB_CLIENT_SECRET: ""
      }),
      { google: true, github: false }
    );
  });

  console.log(`\nSUCCESS: ${passed}/${total} WCM-100/WCM-102 stability & BYOK tests passed`);
} catch (error) {
  console.error("FAIL:", error);
  process.exitCode = 1;
} finally {
  if (vaultServer) {
    vaultServer.closeAllConnections?.();
    await new Promise((resolve) => vaultServer.close(resolve));
  }
  if (unknownErrServer) {
    unknownErrServer.closeAllConnections?.();
    await new Promise((resolve) => unknownErrServer.close(resolve));
  }
  pool.query = originalPoolQuery;
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(testRoot, { recursive: true, force: true });
}
