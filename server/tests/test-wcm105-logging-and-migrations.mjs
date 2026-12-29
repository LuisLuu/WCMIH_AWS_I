import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";

import {
  createHttpLogger,
  createLogger,
  redactSensitiveText
} from "../src/config/logger.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(serverRoot, "..");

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
  await test("createLogger emits structured JSON with ISO timestamp, string level, and redacts API keys and secrets", () => {
    const lines = [];
    const testLogger = createLogger(
      { level: "debug" },
      { write: (chunk) => lines.push(String(chunk).trim()) }
    );

    const fakeGemini = "AIzaSySecretKeyShouldNotAppear123456";
    const fakeGroq = "gsk_SecretGroqKeyShouldNotAppear1234";
    const fakeOpenRouter = "sk-or-v1-SecretOpenRouterKey123456";
    const fakeBearer = "Bearer eyJhbGciOiJIUzI1NiJ9.verysecretjwt";

    testLogger.info({ component: "test", apiKey: fakeGemini }, `Called with ${fakeGroq}`);
    testLogger.error(
      {
        component: "test",
        err: new Error(`Failed request https://example.com?key=${fakeGemini} ${fakeOpenRouter} ${fakeBearer}`)
      },
      "Upstream error"
    );

    assert.equal(lines.length, 2);

    const infoEntry = JSON.parse(lines[0]);
    assert.equal(infoEntry.level, "info");
    assert.equal(infoEntry.service, "project-v-api");
    assert.ok(typeof infoEntry.time === "string" && infoEntry.time.includes("T"));
    assert.equal(infoEntry.apiKey, "[REDACTED]");
    assert.equal(lines[0].includes(fakeGemini), false);
    assert.equal(lines[0].includes(fakeGroq), false);

    const errEntry = JSON.parse(lines[1]);
    assert.equal(errEntry.level, "error");
    assert.equal(lines[1].includes(fakeGemini), false);
    assert.equal(lines[1].includes(fakeOpenRouter), false);
    assert.equal(lines[1].includes("verysecretjwt"), false);
    assert.match(errEntry.err.message, /\[REDACTED/);
  });

  await test("createHttpLogger attaches X-Request-Id and redacts Authorization, Cookie, and x-api-key headers", async () => {
    const lines = [];
    const testLogger = createLogger(
      { level: "info" },
      { write: (chunk) => lines.push(String(chunk).trim()) }
    );

    const app = express();
    app.use(createHttpLogger(testLogger));
    app.get("/api/ping", (req, res) => {
      req.log.info({ route: "ping" }, "Handling ping");
      res.json({ ok: true, reqId: req.id });
    });

    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${server.address().port}`;

    const secretBearer = "Bearer super-secret-jwt-token-999999";
    const secretCookie = "pv_token=super-secret-cookie-value";
    const secretApiKey = "AIzaSyHeaderApiKeyMustBeRedacted999";

    const res = await fetch(`${base}/api/ping`, {
      headers: {
        "X-Request-Id": "req-wcm105-trace-001",
        Authorization: secretBearer,
        Cookie: secretCookie,
        "x-api-key": secretApiKey
      }
    });
    const body = await res.json();

    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-request-id"), "req-wcm105-trace-001");
    assert.equal(body.reqId, "req-wcm105-trace-001");

    // Verify auto-generated request ID when header omitted
    const resAuto = await fetch(`${base}/api/ping`);
    const autoReqId = resAuto.headers.get("x-request-id");
    assert.ok(autoReqId && autoReqId.length >= 16);

    const joined = lines.join("\n");
    assert.equal(joined.includes("super-secret-jwt-token-999999"), false);
    assert.equal(joined.includes("super-secret-cookie-value"), false);
    assert.equal(joined.includes(secretApiKey), false);

    const parsedLogs = lines.map((line) => JSON.parse(line));
    const reqLog = parsedLogs.find((entry) => entry.req?.id === "req-wcm105-trace-001");
    assert.ok(reqLog, "Expected pino-http log entry with preserved request ID");
    assert.equal(reqLog.req.headers.authorization, "[REDACTED]");
    assert.equal(reqLog.req.headers.cookie, "[REDACTED]");
    assert.equal(reqLog.req.headers["x-api-key"], "[REDACTED]");
  });

  await test("Core server routes, DB init, and ingestionPipeline use structured pino logger instead of raw console calls", () => {
    const targetFiles = [
      "index.js",
      "src/config/db.js",
      "src/config/dbSsl.js",
      "src/db/migrate.js",
      "src/db/vector/ingestionPipeline.js",
      "src/agents/postgresCheckpointer.js",
      "src/api/middlewares/auth.js",
      "src/api/routes/auth.js",
      "src/api/routes/stream.js",
      "src/api/routes/actions.js",
      "src/api/routes/sessions.js",
      "src/api/routes/keyRing.js",
      "src/api/routes/telemetry.js",
      "src/api/routes/wcm30.js"
    ];

    for (const relPath of targetFiles) {
      const content = fs.readFileSync(path.join(serverRoot, relPath), "utf8");
      assert.equal(
        /\bconsole\.(log|error|warn|info|debug)\b/.test(content),
        false,
        `${relPath} should not contain raw console.* calls`
      );
      assert.match(
        content,
        /logger/,
        `${relPath} should use the structured pino logger`
      );
    }
  });

  await test("docker-compose.prod.yml decouples one-off migrate service from api startup (node index.js)", () => {
    const prodCompose = fs.readFileSync(
      path.join(repoRoot, "docker-compose.prod.yml"),
      "utf8"
    );
    assert.match(prodCompose, /^\s*migrate:\s*$/m);
    assert.match(prodCompose, /restart:\s*["']no["']/);
    assert.match(prodCompose, /command:\s*\["npm",\s*"run",\s*"db:migrate"\]/);
    assert.match(prodCompose, /command:\s*\["node",\s*"index\.js"\]/);
    assert.match(prodCompose, /migrate:\s*\r?\n\s*condition:\s*service_completed_successfully/);

    const dockerfile = fs.readFileSync(path.join(serverRoot, "Dockerfile"), "utf8");
    assert.match(dockerfile, /CMD \["node", "index\.js"\]/);
    assert.equal(/npm run db:migrate/.test(dockerfile), false);
  });

  await test("redactSensitiveText handles query-string keys and multi-provider key formats", () => {
    assert.equal(
      redactSensitiveText("Upstream key AIzaSyTest12345678 rejected"),
      "Upstream key [REDACTED_API_KEY] rejected"
    );
    assert.equal(
      redactSensitiveText("https://generativelanguage.googleapis.com/v1?key=AIzaSyTest12345678"),
      "https://generativelanguage.googleapis.com/v1?key=[REDACTED]"
    );
    assert.equal(
      redactSensitiveText("https://api.example.com?api_key=plainSecretValue123&foo=bar"),
      "https://api.example.com?api_key=[REDACTED]&foo=bar"
    );
  });

  console.log(`\nSUCCESS: ${passed}/${total} WCM-105 structured logging and decoupled migrations tests passed`);
} finally {
  if (server) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}
