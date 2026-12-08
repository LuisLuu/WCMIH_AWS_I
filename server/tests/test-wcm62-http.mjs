
import assert from "node:assert/strict";
import { once } from "node:events";
import express from "express";
import streamRouter from "../src/api/routes/stream.js";

const app = express();

app.use(express.json());

// Mock authenticated user for route-only tests.
// This does not test or bypass the real production JWT middleware.
app.use("/api/chat", (req, res, next) => {
  req.user = { sub: "wcm62-http-test-user" };
  next();
});

app.use("/api/chat", streamRouter);

const server = app.listen(0, "127.0.0.1");
await once(server, "listening");

const { port } = server.address();
const url = `http://127.0.0.1:${port}/api/chat/stream`;

let passed = 0;

async function request(body) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });

  return {
    status: response.status,
    data: await response.json()
  };
}

async function test(name, body, expectedError) {
  const result = await request(body);

  assert.equal(result.status, 400);
  assert.equal(result.data.error, expectedError);

  passed++;
  console.log(`PASS ${passed}: ${name}`);
}

try {
  await test(
    "Unknown provider is rejected",
    { prompt: "Hello", preferredProvider: "unknown" },
    "INVALID_PREFERRED_PROVIDER"
  );

  await test(
    "Uppercase provider is rejected",
    { prompt: "Hello", preferredProvider: "GROQ" },
    "INVALID_PREFERRED_PROVIDER"
  );

  await test(
    "Numeric provider is rejected",
    { prompt: "Hello", preferredProvider: 123 },
    "INVALID_PREFERRED_PROVIDER"
  );

  await test(
    "Null provider is rejected",
    { prompt: "Hello", preferredProvider: null },
    "INVALID_PREFERRED_PROVIDER"
  );

  // Invalid session ID deliberately stops valid requests
  // before any database access or SSE execution.

  for (const provider of ["gemini", "groq", "openrouter"]) {
    await test(
      `${provider} passes provider validation`,
      {
        prompt: "Hello",
        preferredProvider: provider,
        sessionId: "invalid-session-id"
      },
      "INVALID_SESSION_ID"
    );
  }

  await test(
    "Auto mode remains supported",
    {
      prompt: "Hello",
      sessionId: "invalid-session-id"
    },
    "INVALID_SESSION_ID"
  );

  console.log(`\nWCM-62 HTTP: ${passed}/8 tests PASSED`);
} finally {
  await new Promise((resolve) => server.close(resolve));
}
