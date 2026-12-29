import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";

import {
  EMBEDDING_DIMENSIONS,
  embedDocuments,
  parseRetryAfterMs
} from "../src/config/embeddings.js";
import {
  classifyEmbeddingError,
  sanitizeEmbeddingLogMessage
} from "../src/db/vector/ingestionPipeline.js";
import {
  createVaultRouter,
  resolveMaxUploadMb
} from "../src/api/routes/vault.js";
import {
  PREMIUM_PROVIDER_MODELS,
  resolveProviderModelName
} from "../src/config/models.js";
import { DocumentIngestionError } from "../src/services/userFacingErrors.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(serverRoot, "..");

const MANAGED_ENV = [
  "MOCK_AGENTS",
  "EMBEDDING_BATCH_SIZE",
  "EMBEDDING_BATCH_DELAY_MS",
  "MAX_UPLOAD_MB",
  "GEMINI_PREMIUM_MODEL"
];
const originalEnv = Object.fromEntries(MANAGED_ENV.map((k) => [k, process.env[k]]));

function makeVector(seed) {
  return Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => (seed + i) / 1000);
}

function buildMultipartUpload({ fileName, contentType, contentBuffer }) {
  const boundary = "----Wcm103Boundary123456";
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

let passed = 0;
let total = 0;

async function test(name, fn) {
  total += 1;
  await fn();
  passed += 1;
  console.log(`PASS ${passed}: ${name}`);
}

let server;

try {
  // 1. Batching + inter-batch delay
  await test("embedDocuments batches chunks using EMBEDDING_BATCH_SIZE and delays between batches only", async () => {
    process.env.MOCK_AGENTS = "false";
    process.env.EMBEDDING_BATCH_SIZE = "3";
    process.env.EMBEDDING_BATCH_DELAY_MS = "250";

    const calls = [];
    const delays = [];
    const texts = ["c1", "c2", "c3", "c4", "c5", "c6", "c7"];

    const vectors = await embedDocuments(texts, {
      embeddingsClient: {
        async embedDocuments(batch) {
          calls.push([...batch]);
          return batch.map((_, idx) => makeVector(calls.length * 10 + idx));
        }
      },
      sleep: async (ms) => {
        delays.push(ms);
      }
    });

    assert.deepEqual(calls, [
      ["c1", "c2", "c3"],
      ["c4", "c5", "c6"],
      ["c7"]
    ]);
    assert.deepEqual(delays, [250, 250]);
    assert.equal(vectors.length, 7);
    assert.equal(vectors[0].length, EMBEDDING_DIMENSIONS);
  });

  // 2. Exponential backoff with jitter up to 3 retries for 429 / RESOURCE_EXHAUSTED
  await test("embedDocuments retries 429 / RESOURCE_EXHAUSTED up to 3 times with exponential backoff and jitter", async () => {
    process.env.MOCK_AGENTS = "false";
    delete process.env.EMBEDDING_BATCH_SIZE;
    delete process.env.EMBEDDING_BATCH_DELAY_MS;

    let attempts = 0;
    const delays = [];

    const vectors = await embedDocuments(["chunk-a"], {
      baseDelayMs: 100,
      random: () => 0.5, // +25% jitter
      sleep: async (ms) => {
        delays.push(ms);
      },
      embeddingsClient: {
        async embedDocuments(batch) {
          attempts += 1;
          if (attempts === 1) {
            throw Object.assign(new Error("Too Many Requests"), { status: 429 });
          }
          if (attempts === 2) {
            throw Object.assign(new Error("RESOURCE_EXHAUSTED: quota limit"), {
              code: "RESOURCE_EXHAUSTED"
            });
          }
          if (attempts === 3) {
            throw new Error("Rate limit exceeded by upstream");
          }
          return batch.map(() => makeVector(1));
        }
      }
    });

    assert.equal(attempts, 4);
    assert.equal(vectors.length, 1);
    assert.deepEqual(delays, [125, 250, 500]);

    // Exhausting all 3 retries rethrows the 429 error on attempt 4
    let exhaustAttempts = 0;
    const exhaustDelays = [];
    await assert.rejects(
      embedDocuments(["chunk-b"], {
        baseDelayMs: 50,
        random: () => 0,
        sleep: async (ms) => {
          exhaustDelays.push(ms);
        },
        embeddingsClient: {
          async embedDocuments() {
            exhaustAttempts += 1;
            throw Object.assign(new Error("429 RESOURCE_EXHAUSTED"), { status: 429 });
          }
        }
      }),
      /RESOURCE_EXHAUSTED/
    );
    assert.equal(exhaustAttempts, 4);
    assert.deepEqual(exhaustDelays, [50, 100, 200]);
  });

  // 3. Respects Retry-After (seconds and HTTP-date)
  await test("embedDocuments respects Retry-After header in numeric seconds and HTTP-date formats", async () => {
    process.env.MOCK_AGENTS = "false";

    const fixedNow = Date.parse("2026-12-29T12:00:00.000Z");
    assert.equal(
      parseRetryAfterMs({ response: { headers: { "Retry-After": "3" } } }, fixedNow),
      3000
    );
    assert.equal(
      parseRetryAfterMs(
        { headers: new Headers({ "retry-after": "Tue, 29 Dec 2026 12:00:05 GMT" }) },
        fixedNow
      ),
      5000
    );

    let attempts = 0;
    const delays = [];
    const vectors = await embedDocuments(["retry-after-chunk"], {
      now: () => fixedNow,
      sleep: async (ms) => {
        delays.push(ms);
      },
      embeddingsClient: {
        async embedDocuments(batch) {
          attempts += 1;
          if (attempts === 1) {
            throw Object.assign(new Error("Rate limited"), {
              status: 429,
              response: { headers: { "Retry-After": "2.5" } }
            });
          }
          return batch.map(() => makeVector(2));
        }
      }
    });

    assert.equal(attempts, 2);
    assert.deepEqual(delays, [2500]);
    assert.equal(vectors.length, 1);
  });

  // 4. Does NOT retry 401/403 auth errors or dimension mismatches
  await test("embedDocuments does NOT retry 401/403 auth errors or dimension mismatches", async () => {
    process.env.MOCK_AGENTS = "false";

    for (const status of [401, 403]) {
      let attempts = 0;
      const delays = [];
      await assert.rejects(
        embedDocuments(["auth-fail"], {
          sleep: async (ms) => delays.push(ms),
          embeddingsClient: {
            async embedDocuments() {
              attempts += 1;
              throw Object.assign(new Error("API_KEY_INVALID"), { status });
            }
          }
        }),
        /API_KEY_INVALID/
      );
      assert.equal(attempts, 1, `status ${status} must fail immediately without retry`);
      assert.deepEqual(delays, []);
    }

    let dimAttempts = 0;
    const dimDelays = [];
    await assert.rejects(
      embedDocuments(["bad-dim"], {
        sleep: async (ms) => dimDelays.push(ms),
        embeddingsClient: {
          async embedDocuments() {
            dimAttempts += 1;
            return [[0.1, 0.2, 0.3]];
          }
        }
      }),
      /INVALID_EMBEDDING_DIMENSION:3/
    );
    assert.equal(dimAttempts, 1, "dimension mismatch must fail immediately without retry");
    assert.deepEqual(dimDelays, []);
  });

  // 5. Bypasses delays when MOCK_AGENTS === "true"
  await test("embedDocuments bypasses retry and batch delays when MOCK_AGENTS=true", async () => {
    process.env.MOCK_AGENTS = "true";
    const delays = [];
    let attempts = 0;

    const vectors = await embedDocuments(["a", "b", "c"], {
      batchSize: 1,
      batchDelayMs: 5000,
      baseDelayMs: 5000,
      sleep: async (ms) => {
        delays.push(ms);
      },
      embeddingsClient: {
        async embedDocuments(batch) {
          attempts += 1;
          if (attempts === 1) {
            throw Object.assign(new Error("429 Too Many Requests"), { status: 429 });
          }
          return batch.map(() => makeVector(5));
        }
      }
    });

    assert.equal(vectors.length, 3);
    assert.equal(attempts, 4);
    assert.deepEqual(delays, [], "No delays should execute when MOCK_AGENTS=true");
  });

  // 6. ingestionPipeline logs underlying status, code, sanitized message/cause & redacts API keys
  await test("classifyEmbeddingError logs status, code, and sanitized message/cause while redacting API keys", () => {
    const rawKey = "AIzaSySecretProdKey_1234567890abcdef";
    const rawGroq = "gsk_SecretGroqKey_9876543210";
    const rawBearer = "Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload";

    const sanitized = sanitizeEmbeddingLogMessage(
      `Upstream failed for https://api.example.com?key=${rawKey} with ${rawGroq} and ${rawBearer}`
    );
    assert.equal(sanitized.includes(rawKey), false);
    assert.equal(sanitized.includes(rawGroq), false);
    assert.equal(sanitized.includes("secretpayload"), false);
    assert.match(sanitized, /\[REDACTED_API_KEY\]/);
    assert.match(sanitized, /Bearer \[REDACTED\]/);

    const logged = [];
    const underlying = Object.assign(
      new Error(`429 RESOURCE_EXHAUSTED for key ${rawKey}`),
      {
        status: 429,
        code: "RESOURCE_EXHAUSTED",
        cause: new Error(`inner failure https://generativelanguage.googleapis.com?key=${rawKey}`)
      }
    );

    assert.throws(
      () =>
        classifyEmbeddingError(underlying, {
          logError: (...args) => logged.push(args)
        }),
      (err) =>
        err instanceof DocumentIngestionError &&
        err.code === "EMBEDDING_PROVIDER_UNAVAILABLE" &&
        err.status === 503
    );

    assert.equal(logged.length, 1);
    const [prefix, details] = logged[0];
    assert.match(prefix, /Embedding provider unavailable/i);
    assert.equal(details.status, 429);
    assert.equal(details.code, "RESOURCE_EXHAUSTED");
    assert.equal(details.message.includes(rawKey), false);
    assert.equal(details.cause.includes(rawKey), false);
    assert.match(details.message, /\[REDACTED_API_KEY\]/);
    assert.match(details.cause, /\[REDACTED\]|\[REDACTED_API_KEY\]/);
  });

  // 7. vault.js MAX_UPLOAD_MB config parsing and Multer limit enforcement
  await test("vault.js enforces MAX_UPLOAD_MB env var with positive-number validation and 10MB default", async () => {
    assert.equal(resolveMaxUploadMb({}), 10);
    assert.equal(resolveMaxUploadMb({ MAX_UPLOAD_MB: "" }), 10);
    assert.equal(resolveMaxUploadMb({ MAX_UPLOAD_MB: "0" }), 10);
    assert.equal(resolveMaxUploadMb({ MAX_UPLOAD_MB: "-5" }), 10);
    assert.equal(resolveMaxUploadMb({ MAX_UPLOAD_MB: "not-a-number" }), 10);
    assert.equal(resolveMaxUploadMb({ MAX_UPLOAD_MB: "25" }), 25);
    assert.equal(resolveMaxUploadMb({ MAX_UPLOAD_MB: "0.001" }), 0.001);

    const app = express();
    app.use((req, _res, next) => {
      req.user = { sub: "11111111-1111-4111-8111-111111111111" };
      next();
    });
    app.use(
      "/api/vault",
      createVaultRouter({
        env: { MAX_UPLOAD_MB: "0.001" }, // ~1048 bytes
        ingest: async ({ fileName }) => ({
          documentId: "22222222-2222-4222-8222-222222222222",
          fileName,
          totalChunks: 1
        })
      })
    );

    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${server.address().port}`;

    // Oversized upload (> 1048 bytes) rejected with 400 FILE_TOO_LARGE
    const large = buildMultipartUpload({
      fileName: "large.txt",
      contentType: "text/plain",
      contentBuffer: Buffer.alloc(2048, "a")
    });
    const largeRes = await fetch(`${base}/api/vault/upload`, {
      method: "POST",
      headers: { "Content-Type": `multipart/form-data; boundary=${large.boundary}` },
      body: large.body
    });
    const largeJson = await largeRes.json();
    assert.equal(largeRes.status, 400);
    assert.equal(largeJson.code, "FILE_TOO_LARGE");
    assert.match(largeJson.error, /0\.001MB/);

    // Small upload (<= 1048 bytes) succeeds with 201
    const small = buildMultipartUpload({
      fileName: "small.txt",
      contentType: "text/plain",
      contentBuffer: Buffer.from("Hello small vault file")
    });
    const smallRes = await fetch(`${base}/api/vault/upload`, {
      method: "POST",
      headers: { "Content-Type": `multipart/form-data; boundary=${small.boundary}` },
      body: small.body
    });
    assert.equal(smallRes.status, 201);
  });

  // 8. Default GEMINI_PREMIUM_MODEL fallback and env documentation
  await test("GEMINI_PREMIUM_MODEL defaults to gemini-3.8-flash and env examples document MAX_UPLOAD_MB", () => {
    delete process.env.GEMINI_PREMIUM_MODEL;
    assert.equal(PREMIUM_PROVIDER_MODELS.gemini, "gemini-3.8-flash");
    assert.equal(resolveProviderModelName("gemini", "premium"), "gemini-3.8-flash");

    process.env.GEMINI_PREMIUM_MODEL = "gemini-custom-override";
    assert.equal(resolveProviderModelName("gemini", "premium"), "gemini-custom-override");

    const serverEnvExample = fs.readFileSync(path.join(serverRoot, ".env.example"), "utf8");
    const prodEnvExample = fs.readFileSync(path.join(repoRoot, ".env.prod.example"), "utf8");
    assert.match(serverEnvExample, /MAX_UPLOAD_MB=10/);
    assert.match(serverEnvExample, /GEMINI_PREMIUM_MODEL=gemini-3\.8-flash/);
    assert.match(prodEnvExample, /MAX_UPLOAD_MB=10/);
    assert.match(prodEnvExample, /GEMINI_PREMIUM_MODEL=gemini-3\.8-flash/);
  });

  console.log(`\nSUCCESS: ${passed}/${total} WCM-103 hardening tests passed`);
} finally {
  if (server) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
  for (const [k, v] of Object.entries(originalEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}
