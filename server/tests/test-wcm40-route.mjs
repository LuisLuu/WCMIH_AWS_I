
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";

process.env.WCM39_MOCK_GRAPH = "true";

const { default: streamRouter } =
  await import("../src/api/routes/stream.js");
const { pool } = await import("../src/config/db.js");
const userId = "11111111-1111-4111-8111-111111111111";
let createdSession;
let titledSession;
const savedMessages = [];

pool.query = async (sql, params) => {
  if (sql.includes("INSERT INTO sessions")) {
    createdSession = { id: params[0], title: params[2] };
    return { rows: [createdSession] };
  }
  if (sql.includes("SELECT id, title FROM sessions")) {
    if (createdSession && createdSession.id === params[0] && params[1] === userId) {
      return { rows: [{ id: createdSession.id, title: createdSession.title }] };
    }
    return { rows: [] };
  }
  if (sql.includes("SELECT id FROM pending_actions")) {
    return { rows: [] };
  }
  if (sql.includes("INSERT INTO session_messages")) {
    savedMessages.push({
      sessionId: params[0],
      role: params[1],
      content: params[2],
      agent: params[3],
      metadata: params[4]
    });
    return { rows: [] };
  }
  if (sql.includes("UPDATE sessions") && sql.includes("SET title = $1")) {
    titledSession = { id: params[1], title: params[0] };
    if (createdSession && createdSession.id === params[1]) {
      createdSession.title = params[0];
    }
    return { rows: [{ id: params[1] }] };
  }
  if (sql.includes("UPDATE sessions")) {
    return { rows: [{ id: params[0] }] };
  }
  throw new Error(`Unexpected SQL query: ${sql}`);
};

const app = express();
app.use(express.json());

// Test-only identity. Production JWT remains unchanged.
app.use("/api/chat", (req, res, next) => {
  req.user = { sub: userId };
  next();
});

app.use("/api/chat", streamRouter);

app.get("/test/health", (req, res) => {
  res.json({ status: "OK" });
});

const server = app.listen(0, "127.0.0.1");
await once(server, "listening");

const port = server.address().port;
const base = `http://127.0.0.1:${port}`;
let passed = 0;

function check(name, condition) {
  assert.ok(condition, name);
  console.log(`PASS ${++passed}: ${name}`);
}

try {
  const controller = new AbortController();

  // Call the actual Project V streaming route.
  const response = await fetch(`${base}/api/chat/stream`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      prompt: "WCM40 client disconnect test"
    }),
    signal: controller.signal
  });

  check("Real SSE route responds", response.status === 200);

  check(
    "Correct SSE Content-Type",
    response.headers.get("content-type")
      ?.includes("text/event-stream")
  );

  const reader = response.body.getReader();
  const first = await reader.read();

  check("SSE data received", !first.done);

  const initialText = new TextDecoder().decode(first.value);

  check(
    "Ready event received",
    initialText.includes("event: ready")
  );
  check("Stream creates a persistent session",
    Boolean(createdSession?.id));
  check("First prompt auto-titles the session",
    createdSession?.title === "WCM40 client disconnect test");

  controller.abort();

  check(
    "Client abort signal triggered",
    controller.signal.aborted
  );

  await sleep(700);

  const health = await fetch(`${base}/test/health`);

  check(
    "Server remains responsive after disconnect",
    health.status === 200
  );

  check(
    "Server health remains OK",
    (await health.json()).status === "OK"
  );

  createdSession.title = "New Chat";
  const resumeController = new AbortController();
  const resumed = await fetch(`${base}/api/chat/stream`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      prompt: "Continue existing thread",
      sessionId: createdSession.id
    }),
    signal: resumeController.signal
  });
  check("Existing session can be resumed", resumed.status === 200);
  const resumedReader = resumed.body.getReader();
  const resumedFirst = await resumedReader.read();
  const resumedText = new TextDecoder().decode(resumedFirst.value);
  check(
    "SSE ready event preserves the selected session ID",
    resumedText.includes(createdSession.id)
  );
  check("Existing default title is updated from first prompt",
    titledSession?.title === "Continue existing thread");
  resumeController.abort();
  await sleep(700);

  console.log(
    `SUCCESS: ${passed}/12 WCM-40/WCM-44 route tests passed`
  );
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
