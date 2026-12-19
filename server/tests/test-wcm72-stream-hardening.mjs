import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import express from "express";
import { MemorySaver } from "@langchain/langgraph";

import { pool } from "../src/config/db.js";
import {
  LIVE_PROVIDER_MODELS,
  PREMIUM_PROVIDER_MODELS,
  collectModelStream,
  withAbortSignal
} from "../src/config/models.js";
import {
  executeWithProviderFailover,
  getProviderError,
  isRecoverableStreamRejection,
  withFailoverEventHandler
} from "../src/services/modelExecutionGuard.js";
import {
  formatStreamError,
  isAbortError
} from "../src/streaming/streamErrorFormatter.js";
import { runGraphStream } from "../src/streaming/streamService.js";
import { createStreamRouter } from "../src/api/routes/stream.js";
import { createProjectGraph } from "../src/agents/graph.js";

let passed = 0;

async function test(name, fn) {
  await fn();
  passed++;
  console.log(`PASS ${passed}: ${name}`);
}

class FakeGoogleGenerativeAIError extends Error {
  constructor(message) {
    super(`[GoogleGenerativeAI Error]: ${message}`);
  }
}

class FakeGoogleGenerativeAIAbortError extends FakeGoogleGenerativeAIError {}

// ---------------------------------------------------------------------------
// 1. Model constants integrity check
// ---------------------------------------------------------------------------
await test("LIVE_PROVIDER_MODELS and PREMIUM_PROVIDER_MODELS remain untouched", () => {
  assert.deepEqual(LIVE_PROVIDER_MODELS, {
    groq: "openai/gpt-oss-20b",
    openrouter: "google/gemma-4-31b-it:free",
    gemini: "gemini-3.5-flash-lite"
  });
  assert.deepEqual(PREMIUM_PROVIDER_MODELS, {
    groq: "openai/gpt-oss-120b",
    openrouter: "google/gemini-2.5-flash",
    gemini: "gemini-3-flash-preview"
  });
});

// ---------------------------------------------------------------------------
// 2. AbortSignal propagation through collectModelStream
// ---------------------------------------------------------------------------
await test("collectModelStream forwards AbortSignal and halts immediately mid-stream", async () => {
  const controller = new AbortController();
  let receivedSignal = null;
  let yieldedCount = 0;
  let closed = false;

  const model = {
    async stream(_messages, options) {
      receivedSignal = options?.signal ?? null;
      return {
        async *[Symbol.asyncIterator]() {
          try {
            yieldedCount++;
            yield { content: "chunk-1 " };
            controller.abort(new Error("STREAM_CANCELLED"));
            // Wait long enough that without immediate abort handling this would stall or leak chunk-2
            await sleep(500);
            yieldedCount++;
            yield { content: "chunk-2-must-not-leak" };
          } finally {
            closed = true;
          }
        }
      };
    }
  };

  const startedAt = Date.now();
  await assert.rejects(
    collectModelStream(model, [], { signal: controller.signal }),
    (err) => isAbortError(err, controller.signal)
  );
  const elapsedMs = Date.now() - startedAt;

  assert.equal(receivedSignal, controller.signal);
  assert.equal(yieldedCount, 1);
  assert.ok(elapsedMs < 350, `Expected immediate abort, took ${elapsedMs}ms`);
  // Allow finally block in async generator cleanup if scheduled
  await sleep(10);
  assert.equal(closed || controller.signal.aborted, true);
});

await test("collectModelStream rejects before invoking model.stream on pre-aborted signal", async () => {
  const controller = new AbortController();
  controller.abort(new Error("PRE_ABORTED"));
  let called = false;

  await assert.rejects(
    collectModelStream(
      {
        async stream() {
          called = true;
          return (async function* () {})();
        }
      },
      [],
      { signal: controller.signal }
    ),
    /PRE_ABORTED/
  );
  assert.equal(called, false);
});

await test("collectModelStream inherits request-scoped AbortSignal via withAbortSignal", async () => {
  const controller = new AbortController();
  let observedSignal = null;

  const result = await withAbortSignal(controller.signal, () =>
    collectModelStream(
      {
        async *stream(_messages, options) {
          observedSignal = options?.signal ?? null;
          yield { content: "ok" };
        }
      },
      []
    )
  );

  assert.equal(observedSignal, controller.signal);
  assert.equal(result.content, "ok");
});

// ---------------------------------------------------------------------------
// 3. Upstream SSE stream crash classification & failover
// ---------------------------------------------------------------------------
await test("getProviderError classifies Gemini 'Failed to parse stream' (no status/code) as retryable", () => {
  const err = new FakeGoogleGenerativeAIError("Failed to parse stream");
  assert.equal(err.status, undefined);
  assert.equal(err.code, undefined);

  const classified = getProviderError(err);
  assert.ok(classified, "Expected Failed to parse stream to be classified as retryable");
  assert.equal(classified.status, null);
  assert.equal(classified.code, "STREAM_PARSE_ERROR");
});

await test("Gemini 'Failed to parse stream' triggers provider failover and emits safe failover event", async () => {
  const attempts = [];
  const events = [];

  const result = await withFailoverEventHandler(
    async (event) => events.push(event),
    () =>
      executeWithProviderFailover({
        providers: [{ provider: "gemini" }, { provider: "groq" }],
        execute: async ({ provider }) => {
          attempts.push(provider);
          if (provider === "gemini") {
            throw new FakeGoogleGenerativeAIError("Failed to parse stream");
          }
          return { content: "recovered via groq" };
        }
      })
  );

  assert.deepEqual(attempts, ["gemini", "groq"]);
  assert.equal(result.provider.provider, "groq");
  assert.equal(result.value.content, "recovered via groq");
  assert.deepEqual(events, [
    {
      fromProvider: "gemini",
      toProvider: "groq",
      reason: "provider_unavailable",
      status: null,
      retrying: true
    }
  ]);
});

await test("Other transient SSE stream errors also trigger failover", async () => {
  const transientErrors = [
    new FakeGoogleGenerativeAIError("Error reading from the stream"),
    new FakeGoogleGenerativeAIError('Error parsing JSON response: "{"candidates":['),
    Object.assign(new Error("Premature close"), { code: "ERR_STREAM_PREMATURE_CLOSE" })
  ];

  for (const err of transientErrors) {
    const attempts = [];
    const result = await executeWithProviderFailover({
      providers: [{ provider: "gemini" }, { provider: "openrouter" }],
      execute: async ({ provider }) => {
        attempts.push(provider);
        if (provider === "gemini") throw err;
        return "ok";
      }
    });
    assert.deepEqual(attempts, ["gemini", "openrouter"]);
    assert.equal(result.value, "ok");
  }
});

await test("Abort errors (including GoogleGenerativeAIAbortError) NEVER trigger failover", async () => {
  const controller = new AbortController();
  const attempts = [];

  await assert.rejects(
    executeWithProviderFailover({
      providers: [{ provider: "gemini" }, { provider: "groq" }],
      signal: controller.signal,
      execute: async ({ provider }) => {
        attempts.push(provider);
        controller.abort(new Error("USER_CANCELLED"));
        throw new FakeGoogleGenerativeAIAbortError("Request aborted when reading from the stream");
      }
    }),
    (err) => isAbortError(err, controller.signal)
  );

  assert.deepEqual(attempts, ["gemini"]);
});

await test("Pre-aborted signal prevents any provider attempt in executeWithProviderFailover", async () => {
  const controller = new AbortController();
  controller.abort(new Error("ALREADY_CANCELLED"));
  const attempts = [];

  await assert.rejects(
    executeWithProviderFailover({
      providers: [{ provider: "gemini" }, { provider: "groq" }],
      signal: controller.signal,
      execute: async ({ provider }) => {
        attempts.push(provider);
        return "unreachable";
      }
    }),
    /ALREADY_CANCELLED/
  );

  assert.deepEqual(attempts, []);
});

await test("Genuine programming bugs do not trigger failover and are NOT swallowed by rejection guard", async () => {
  const bug = new TypeError("Cannot read properties of undefined (reading 'foo')");
  assert.equal(getProviderError(bug), null);
  assert.equal(isRecoverableStreamRejection(bug), false);
  assert.equal(isRecoverableStreamRejection(new ReferenceError("x is not defined")), false);
  assert.equal(isRecoverableStreamRejection(new Error("UNEXPECTED_APP_BUG")), false);

  const attempts = [];
  await assert.rejects(
    executeWithProviderFailover({
      providers: [{ provider: "gemini" }, { provider: "groq" }],
      execute: async ({ provider }) => {
        attempts.push(provider);
        throw bug;
      }
    }),
    TypeError
  );
  assert.deepEqual(attempts, ["gemini"]);
});

await test("isRecoverableStreamRejection recognizes transient stream/abort errors only", () => {
  assert.equal(
    isRecoverableStreamRejection(new FakeGoogleGenerativeAIError("Failed to parse stream")),
    true
  );
  assert.equal(
    isRecoverableStreamRejection(
      new FakeGoogleGenerativeAIAbortError("Request aborted when reading from the stream")
    ),
    true
  );
  assert.equal(
    isRecoverableStreamRejection(Object.assign(new Error("aborted"), { name: "AbortError" })),
    true
  );
  assert.equal(
    isRecoverableStreamRejection(Object.assign(new Error("reset"), { code: "ECONNRESET" })),
    true
  );
});

await test("formatStreamError formats unrecovered 'Failed to parse stream' safely as retryable 502", () => {
  const formatted = formatStreamError(
    new FakeGoogleGenerativeAIError("Failed to parse stream AIzaSySecretKey12345678901234567890")
  );
  assert.equal(formatted.code, "PROVIDER_UNAVAILABLE");
  assert.equal(formatted.status, 502);
  assert.equal(formatted.retryable, true);
  assert.equal(JSON.stringify(formatted).includes("AIzaSy"), false);
});

// ---------------------------------------------------------------------------
// 4. End-to-end AbortSignal propagation through LangGraph + Stream Router
// ---------------------------------------------------------------------------
await test("runGraphStream propagates AbortSignal into LangGraph nodes and halts cleanly", async () => {
  let routerReceivedSignal = null;
  const controller = new AbortController();
  const sentEvents = [];

  const graph = createProjectGraph(new MemorySaver(), {
    router: async (_prompt, _taskId, opts) => {
      routerReceivedSignal = opts?.signal ?? null;
      controller.abort(new Error("CANCEL_IN_SUPERVISOR"));
      opts?.signal?.throwIfAborted();
      return { mode: "DIRECT", targetModel: "free", specialist: "general", steps: [] };
    }
  });

  const result = await runGraphStream({
    graph,
    prompt: "Test abort propagation into graph",
    userId: randomUUID(),
    threadId: randomUUID(),
    signal: controller.signal,
    send: async (event, data) => {
      sentEvents.push({ event, data });
    }
  });

  assert.equal(result.status, "cancelled");
  assert.ok(routerReceivedSignal, "Expected supervisor router to receive AbortSignal");
  assert.equal(routerReceivedSignal.aborted, true);
  assert.equal(
    sentEvents.some((e) => e.event === "done"),
    false,
    "Must not emit done after abort"
  );
});

// Route-level integration test for /api/chat/stream/:streamId/cancel and client disconnect
const originalPoolQuery = pool.query.bind(pool);
const prevMockGraph = process.env.WCM39_MOCK_GRAPH;
const prevMockAgents = process.env.MOCK_AGENTS;
delete process.env.WCM39_MOCK_GRAPH;
process.env.MOCK_AGENTS = "true";

let server;
try {
  const userId = randomUUID();
  const sessions = new Map();

  pool.query = async (sql, params) => {
    if (sql.includes("INSERT INTO sessions")) {
      sessions.set(params[0], { id: params[0], user_id: params[1], title: params[2] });
      return { rows: [{ id: params[0] }] };
    }
    if (sql.includes("SELECT id, title FROM sessions")) {
      const s = sessions.get(params[0]);
      return s && s.user_id === params[1] ? { rows: [s] } : { rows: [] };
    }
    if (sql.includes("SELECT id FROM pending_actions")) {
      return { rows: [] };
    }
    if (sql.includes("INSERT INTO session_messages") || sql.includes("UPDATE sessions")) {
      return { rows: [] };
    }
    throw new Error(`Unexpected SQL in WCM-72 route test: ${sql}`);
  };

  let lastDownstreamSignal = null;
  let tokensProduced = 0;

  const streamingGraph = {
    async *streamEvents(_input, config) {
      lastDownstreamSignal = config?.signal ?? null;
      yield {
        event: "on_chain_start",
        name: "specialist_node"
      };
      yield {
        event: "on_chat_model_stream",
        metadata: { langgraph_node: "specialist_node" },
        data: { chunk: { content: "first-token " } }
      };
      tokensProduced++;

      // Wait until cancelled or timeout; simulates an active upstream LLM stream
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 2000);
        config?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true }
        );
      });

      if (config?.signal?.aborted) {
        return;
      }

      tokensProduced++;
      yield {
        event: "on_chat_model_stream",
        metadata: { langgraph_node: "specialist_node" },
        data: { chunk: { content: "leaked-token" } }
      };
    },
    async getState() {
      return { next: [], values: { output: "done", specialist: "general" } };
    }
  };

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { sub: userId };
    next();
  });
  app.use(
    "/api/chat",
    createStreamRouter({
      getGraphRuntime: async () => ({ graph: streamingGraph })
    })
  );
  app.get("/health", (_req, res) => res.json({ status: "OK" }));

  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  await test("POST /api/chat/stream/:streamId/cancel aborts downstream stream without leaking tokens", async () => {
    tokensProduced = 0;
    lastDownstreamSignal = null;

    const resp = await fetch(`${base}/api/chat/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Cancel me mid-stream" })
    });
    assert.equal(resp.status, 200);

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = "";
    let streamId = null;

    while (!streamId || !sseBuffer.includes("first-token")) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });
      const match = sseBuffer.match(/event: ready\ndata: (\{[^\n]+\})/);
      if (match) {
        streamId = JSON.parse(match[1]).streamId;
      }
    }

    assert.ok(streamId, "Expected streamId from ready event");

    const cancelResp = await fetch(`${base}/api/chat/stream/${streamId}/cancel`, {
      method: "POST"
    });
    assert.equal(cancelResp.status, 200);
    const cancelBody = await cancelResp.json();
    assert.equal(cancelBody.status, "cancellation_requested");

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });
    }

    assert.ok(lastDownstreamSignal?.aborted, "Downstream graph signal must be aborted");
    assert.equal(tokensProduced, 1, "No additional tokens should be produced after cancel");
    assert.ok(sseBuffer.includes("event: cancelled"), "SSE stream should emit cancelled event");
    assert.equal(sseBuffer.includes("leaked-token"), false, "No tokens may leak after cancel");
    assert.equal(sseBuffer.includes("event: done"), false, "Must not emit done after cancel");
  });

  await test("Client disconnect immediately aborts downstream stream and keeps server healthy", async () => {
    tokensProduced = 0;
    lastDownstreamSignal = null;

    const clientController = new AbortController();
    const resp = await fetch(`${base}/api/chat/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Disconnect me mid-stream" }),
      signal: clientController.signal
    });
    assert.equal(resp.status, 200);

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let chunkText = "";
    while (!chunkText.includes("first-token")) {
      const { value, done } = await reader.read();
      if (done) break;
      chunkText += decoder.decode(value, { stream: true });
    }

    clientController.abort();
    await sleep(150);

    assert.ok(lastDownstreamSignal?.aborted, "Downstream signal must abort on client disconnect");
    assert.equal(tokensProduced, 1, "No additional tokens should be produced after disconnect");

    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, "OK");
  });
} finally {
  if (server) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
  pool.query = originalPoolQuery;
  if (prevMockGraph === undefined) delete process.env.WCM39_MOCK_GRAPH;
  else process.env.WCM39_MOCK_GRAPH = prevMockGraph;
  if (prevMockAgents === undefined) delete process.env.MOCK_AGENTS;
  else process.env.MOCK_AGENTS = prevMockAgents;
}

console.log(`\nSUCCESS: ${passed}/15 WCM-72 stream hardening tests PASSED`);
