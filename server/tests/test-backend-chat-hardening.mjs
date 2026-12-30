import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import express from "express";
import jwt from "jsonwebtoken";
import { MemorySaver } from "@langchain/langgraph";

import { pool } from "../src/config/db.js";
import {
  LIVE_PROVIDER_MODELS,
  PREMIUM_PROVIDER_MODELS,
  getActiveAbortSignal,
  recordProviderUsage,
  withPreferredProvider
} from "../src/config/models.js";
import {
  createProjectGraph,
  extractConversationHistory
} from "../src/agents/graph.js";
import { routeIntent } from "../src/agents/supervisor.js";
import {
  buildRetrievalMessages,
  invokeRetrievalAgent,
  vectorVaultSearchTool
} from "../src/agents/specialists/retrievalAgent.js";
import {
  buildArchitectMessages
} from "../src/agents/specialists/architectAgent.js";
import {
  extractFileNameReference,
  searchKnowledgeVault
} from "../src/db/queries/vectorSearch.js";
import { createStreamRouter } from "../src/api/routes/stream.js";
import { createActionsRouter } from "../src/api/routes/actions.js";
import { createVaultRouter } from "../src/api/routes/vault.js";
import { createKeyRingRouter } from "../src/api/routes/keyRing.js";
import { createAuthRouter, MAX_PASSWORD_LENGTH } from "../src/api/routes/auth.js";
import { createRateLimiter } from "../src/api/middlewares/rateLimit.js";
import { computeEmbeddingKeyReadiness } from "../src/services/keyRingService.js";
import { emitTraceSpan } from "../src/streaming/traceSpanBus.js";
import { withFailoverEventHandler } from "../src/services/modelExecutionGuard.js";

let passed = 0;
let total = 0;

async function test(name, fn) {
  total += 1;
  await fn();
  passed += 1;
  console.log(`PASS ${passed}: ${name}`);
}

function parseSSEEvents(rawText) {
  return rawText
    .split(/\n\n+/)
    .filter((b) => b.trim() && !b.trim().startsWith(":"))
    .map((block) => {
      let event = null;
      const dataLines = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
      }
      return event
        ? { event, data: dataLines.length ? JSON.parse(dataLines.join("\n")) : null }
        : null;
    })
    .filter(Boolean);
}

function buildMultipartUpload({ fileName, contentType, contentBuffer, fields = {} }) {
  const boundary = "----HardeningBoundary987654";
  const parts = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
        "utf8"
      )
    );
  }
  const typeHeader = contentType !== null ? `Content-Type: ${contentType}\r\n` : "";
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\n${typeHeader}\r\n`,
      "utf8"
    )
  );
  parts.push(contentBuffer);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"));
  return {
    boundary,
    body: Buffer.concat(parts)
  };
}

// 1. Multi-turn history forwarded across supervisor, retrieval, architect, and state reset
await test("Multi-turn history is forwarded to supervisor, retrieval, and architect nodes and stale approval/output reset", async () => {
  const seen = {
    supervisorHistory: null,
    retrievalHistory: null,
    architectHistory: null
  };

  const graph = createProjectGraph(new MemorySaver(), {
    router: async (prompt, taskId, opts) => {
      seen.supervisorHistory = opts.history;
      if (prompt.includes("architect")) {
        return {
          taskId,
          mode: "DIRECT",
          targetModel: "free",
          specialist: "architect",
          steps: [],
          subtasks: []
        };
      }
      return {
        taskId,
        mode: "DIRECT",
        targetModel: "free",
        specialist: "retrieval",
        steps: [],
        subtasks: []
      };
    },
    retrievalAgent: async (_prompt, opts) => {
      seen.retrievalHistory = opts.history;
      return { answer: "First turn RAG answer", ragSources: [] };
    },
    architectAgent: async (_prompt, opts) => {
      seen.architectHistory = opts.history;
      return { answer: "Second turn Architect answer" };
    }
  });

  const threadId = randomUUID();
  await graph.invoke(
    {
      taskId: threadId,
      userId: randomUUID(),
      prompt: "Summarize runbook",
      human_approval: "DOWNGRADE",
      messages: [{ role: "user", content: "Summarize runbook" }]
    },
    { configurable: { thread_id: threadId } }
  );

  assert.deepEqual(seen.supervisorHistory, []);
  assert.deepEqual(seen.retrievalHistory, []);
  const afterTurn1 = await graph.getState({ configurable: { thread_id: threadId } });
  assert.equal(afterTurn1.values.human_approval, null);

  await graph.invoke(
    {
      taskId: threadId,
      userId: randomUUID(),
      prompt: "Now review architect trade-offs for it",
      messages: [{ role: "user", content: "Now review architect trade-offs for it" }]
    },
    { configurable: { thread_id: threadId } }
  );

  assert.equal(seen.supervisorHistory.length, 2);
  assert.equal(seen.supervisorHistory[0].content, "Summarize runbook");
  assert.equal(seen.supervisorHistory[1].content, "First turn RAG answer");
  assert.equal(seen.architectHistory.length, 2);

  // Verify message builders inject prior turns cleanly
  const retrievalMsgs = buildRetrievalMessages("follow-up?", "ctx", [], seen.supervisorHistory);
  assert.equal(retrievalMsgs.length, 4);
  const architectMsgs = buildArchitectMessages("follow-up?", [], seen.supervisorHistory);
  assert.equal(architectMsgs.length, 4);

  // Verify routeIntent passes prior turns to structured model
  let modelMessagesCount = 0;
  await routeIntent("What about HA?", "task-1", {
    history: seen.supervisorHistory,
    model: {
      withStructuredOutput() {
        return {
          async invoke(msgs) {
            modelMessagesCount = msgs.length;
            return {
              parsed: { mode: "DIRECT", targetModel: "free", specialist: "general", steps: [] }
            };
          }
        };
      }
    }
  });
  assert.equal(modelMessagesCount, 4);
  assert.equal(
    extractConversationHistory(
      {
        prompt: "hello",
        messages: [
          { role: "user", content: "prev" },
          { role: "assistant", content: "ans" },
          { role: "user", content: "hello" }
        ]
      },
      { excludeCurrentPrompt: true }
    ).length,
    2
  );
});

// 2. RAG filename parsing, no silent cross-doc fallback on missing named file, and shared DB pool
await test("extractFileNameReference handles multi-dot filenames, missing named file does not leak other docs, and vectorVaultSearchTool enforces userId", async () => {
  assert.equal(extractFileNameReference("Check report.v2.final.pdf please"), "report.v2.final.pdf");
  assert.equal(extractFileNameReference("Read (notes_2026.md)."), "notes_2026.md");

  const prevMock = process.env.MOCK_AGENTS;
  process.env.MOCK_AGENTS = "true";
  const origConnect = pool.connect.bind(pool);
  const queries = [];
  pool.connect = async () => ({
    async query(sql, params) {
      queries.push({ sql, params });
      return { rows: [] };
    },
    release() {}
  });

  try {
    const uid = randomUUID();
    const res = await invokeRetrievalAgent("What is inside missing.v2.pdf?", {
      userId: uid
    });
    // Must only query ONCE with LOWER(file_name) = LOWER(...) and NOT fall back to unfiltered search
    assert.equal(queries.length, 1);
    assert.ok(queries[0].sql.includes("LOWER(file_name)"));
    assert.deepEqual(res.sources, []);

    // vectorVaultSearchTool rejects missing userId and succeeds when userId is supplied
    await assert.rejects(
      vectorVaultSearchTool.invoke({ query: "runbook" }),
      /requires an authenticated user/
    );
    const toolOut = await vectorVaultSearchTool.invoke(
      { query: "runbook", user_id: uid },
      { configurable: { userId: uid } }
    );
    assert.match(toolOut, /No relevant documents found/);

    // searchKnowledgeVault supports explicit db injection as well as shared pool
    let customDbCalled = false;
    await searchKnowledgeVault(Array(768).fill(0.01), {
      userId: uid,
      db: {
        async connect() {
          customDbCalled = true;
          return {
            async query() {
              return { rows: [] };
            },
            release() {}
          };
        }
      }
    });
    assert.equal(customDbCalled, true);
  } finally {
    pool.connect = origConnect;
    if (prevMock === undefined) delete process.env.MOCK_AGENTS;
    else process.env.MOCK_AGENTS = prevMock;
  }
});

// 3. recordProviderUsage gracefully handles omitted usage metadata without throwing 500
await test("recordProviderUsage returns null instead of throwing when provider omits token usage metadata", async () => {
  const result = await recordProviderUsage({
    response: { content: "Valid answer without token usage object" },
    provider: "openrouter",
    modelName: LIVE_PROVIDER_MODELS.openrouter,
    userId: randomUUID(),
    sessionId: randomUUID(),
    agentId: "general"
  });
  assert.equal(result, null);
});

// 4. Stream TOCTOU lock, quota non-leak & free-span exclusion, and multi-subtask failover preservation
await test("Stream router blocks concurrent TOCTOU requests on same sessionId, reconciles only billable spans, releases unused reservations, and preserves subtask 1 on subtask 2 failover", async () => {
  const origQuery = pool.query.bind(pool);
  const origConnect = pool.connect.bind(pool);
  const prevMockAgents = process.env.MOCK_AGENTS;
  process.env.MOCK_AGENTS = "true";

  const userId = randomUUID();
  const sessionId = randomUUID();
  const savedMessages = [];
  let reservedBalance = 0;

  const handleSql = async (sql, params = []) => {
    const norm = sql.replace(/\s+/g, " ").trim();
    if (norm.startsWith("SELECT daily_token_limit FROM users")) {
      return { rowCount: 1, rows: [{ daily_token_limit: 5000 }] };
    }
    if (norm.includes("FROM user_daily_token_usage") && norm.startsWith("SELECT")) {
      return { rowCount: 1, rows: [{ used: String(reservedBalance) }] };
    }
    if (norm.startsWith("INSERT INTO user_daily_token_usage")) {
      reservedBalance += Number(params[2]);
      return { rowCount: 1, rows: [] };
    }
    if (norm.startsWith("UPDATE user_daily_token_usage")) {
      reservedBalance = Math.max(0, reservedBalance - Number(params[2]));
      return { rowCount: 1, rows: [{ total_tokens_used: reservedBalance }] };
    }
    if (norm.startsWith("SELECT id, title FROM sessions")) {
      // Delay session lookup slightly to widen the pre-stream async window for TOCTOU testing
      await sleep(40);
      return { rowCount: 1, rows: [{ id: sessionId, title: "Existing Chat" }] };
    }
    if (norm.startsWith("SELECT id FROM pending_actions")) {
      return { rowCount: 0, rows: [] };
    }
    if (norm.startsWith("UPDATE sessions") || norm.startsWith("INSERT INTO sessions")) {
      return { rowCount: 1, rows: [{ id: params[0] }] };
    }
    if (norm.startsWith("INSERT INTO session_messages")) {
      savedMessages.push({
        sessionId: params[0],
        role: params[1],
        content: params[2],
        metadata: JSON.parse(params[4])
      });
      return { rowCount: 1, rows: [] };
    }
    if (norm.includes("FROM document_memories")) {
      return { rowCount: 0, rows: [] };
    }
    throw new Error(`Unexpected SQL in stream hardening test: ${norm}`);
  };

  pool.query = handleSql;
  pool.connect = async () => ({
    async query(sql, params) {
      if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(sql.trim())) return { rowCount: 0, rows: [] };
      return handleSql(sql, params);
    },
    release() {}
  });

  let mode = "slow_direct_no_span";
  const fakeGraph = {
    async *streamEvents(_input, _config) {
      if (mode === "slow_direct_no_span") {
        await sleep(60);
        yield {
          event: "on_chat_model_stream",
          metadata: { langgraph_node: "specialist_node" },
          data: { chunk: { content: "Direct reply" } }
        };
      } else if (mode === "free_and_premium_spans") {
        // Free supervisor span (must NOT be billed to premium quota!)
        emitTraceSpan({
          agent: "supervisor",
          provider: "gemini",
          modelName: LIVE_PROVIDER_MODELS.gemini,
          tier: "free",
          totalTokens: 150
        });
        // Premium specialist span (MUST be billed: 210 tokens)
        emitTraceSpan({
          agent: "architect",
          provider: "gemini",
          modelName: PREMIUM_PROVIDER_MODELS.gemini,
          tier: "premium",
          totalTokens: 210
        });
        yield {
          event: "on_chat_model_stream",
          metadata: { langgraph_node: "architect_specialist_node" },
          data: { chunk: { content: "Premium reply" } }
        };
      } else if (mode === "subtask_failover") {
        // Subtask 1 completes and emits its span
        yield {
          event: "on_chat_model_stream",
          metadata: { langgraph_node: "subtask_orchestrator_node" },
          data: { chunk: { content: "Subtask 1 clean output. " } }
        };
        emitTraceSpan({
          agent: "retrieval",
          provider: "gemini",
          modelName: LIVE_PROVIDER_MODELS.gemini,
          tier: "free",
          totalTokens: 50
        });
        // Subtask 2 streams partial garbage, then fails over and streams clean output
        yield {
          event: "on_chat_model_stream",
          metadata: { langgraph_node: "subtask_orchestrator_node" },
          data: { chunk: { content: "BROKEN_PARTIAL_ATTEMPT" } }
        };
        await withFailoverEventHandler(
          async () => {},
          async () => {}
        );
        // Trigger the active failover handler registered by stream.js
        const { executeWithProviderFailover } = await import("../src/services/modelExecutionGuard.js");
        await executeWithProviderFailover({
          providers: [
            { provider: "gemini", modelName: PREMIUM_PROVIDER_MODELS.gemini },
            { provider: "groq", modelName: PREMIUM_PROVIDER_MODELS.groq }
          ],
          execute: async ({ provider }) => {
            if (provider === "gemini") {
              throw Object.assign(new Error("503 overloaded"), { status: 503 });
            }
            return "ok";
          }
        });
        yield {
          event: "on_chat_model_stream",
          metadata: { langgraph_node: "subtask_orchestrator_node" },
          data: { chunk: { content: "Subtask 2 recovered output." } }
        };
      }
    },
    async getState() {
      if (mode === "subtask_failover") {
        return {
          next: [],
          values: {
            status: "completed",
            subtaskResults: [
              { index: 0, task: "Retrieve docs", specialist: "retrieval", targetModel: "free", output: "Subtask 1 clean output." },
              { index: 1, task: "Deploy", specialist: "infrastructure", targetModel: "premium", output: "Subtask 2 recovered output." }
            ]
          }
        };
      }
      return { next: [], values: { status: "completed" } };
    }
  };

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { sub: userId };
    next();
  });
  app.use("/api/chat", createStreamRouter({ getGraphRuntime: async () => ({ graph: fakeGraph }) }));
  const srv = app.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const base = `http://127.0.0.1:${srv.address().port}`;

  try {
    // (A) Concurrent TOCTOU + Quota release when completed with sawBillableSpan === false
    const [r1, r2] = await Promise.all([
      fetch(`${base}/api/chat/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Turn 1", sessionId, tier: "premium" })
      }),
      fetch(`${base}/api/chat/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Turn 1 duplicate", sessionId })
      })
    ]);

    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, [200, 409], "One stream must succeed (200) and concurrent duplicate must be rejected (409)");
    await r1.text();
    await r2.text();
    assert.equal(reservedBalance, 0, "Reserved premium tokens must be released when no billable span occurred");

    // (B) Free-tier span excluded from premium quota reconciliation
    mode = "free_and_premium_spans";
    const rBill = await fetch(`${base}/api/chat/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Premium turn", sessionId, tier: "premium" })
    });
    assert.equal(rBill.status, 200);
    await rBill.text();
    assert.equal(reservedBalance, 210, "Only the 210-token premium span (not the 150-token free span) must be billed");

    // (C) Subtask 1 preserved when Subtask 2 fails over + done event includes subtaskResults
    mode = "subtask_failover";
    const rSub = await fetch(`${base}/api/chat/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Compound task", sessionId })
    });
    assert.equal(rSub.status, 200);
    const sseEvents = parseSSEEvents(await rSub.text());
    const doneEvt = sseEvents.find((e) => e.event === "done");
    assert.equal(doneEvt?.data?.subtaskResults?.length, 2);

    const lastAssistant = [...savedMessages].reverse().find((m) => m.role === "assistant");
    assert.ok(lastAssistant.content.includes("Subtask 1 clean output."));
    assert.ok(lastAssistant.content.includes("Subtask 2 recovered output."));
    assert.ok(!lastAssistant.content.includes("BROKEN_PARTIAL_ATTEMPT"));
  } finally {
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
    pool.query = origQuery;
    pool.connect = origConnect;
    if (prevMockAgents === undefined) delete process.env.MOCK_AGENTS;
    else process.env.MOCK_AGENTS = prevMockAgents;
  }
});

// 5. HITL actions.js does NOT hold DB connection/transaction open during graph.invoke + blocks concurrent duplicate /decide
await test("actions.js releases DB client before graph.invoke, blocks concurrent /decide with 409, and releases unused quota when no billable span occurs", async () => {
  const userId = randomUUID();
  const sessionId = randomUUID();
  const actionId = randomUUID();

  let activeClients = 0;
  let activeClientsDuringInvoke = -1;
  let actionStatus = "PENDING";
  const releasedQuota = [];

  const mockDb = {
    async query(sql) {
      if (sql.includes("UPDATE pending_actions")) actionStatus = "EXPIRED";
      return { rowCount: 1, rows: [] };
    },
    async connect() {
      activeClients += 1;
      let released = false;
      return {
        async query(sql) {
          const trimmed = sql.trim();
          if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(trimmed)) return { rowCount: 0, rows: [] };
          if (sql.includes("FROM pending_actions pa")) {
            return {
              rowCount: 1,
              rows: [{
                id: actionId,
                user_id: userId,
                session_id: sessionId,
                status: actionStatus,
                expires_at: new Date(Date.now() + 60000).toISOString(),
                target_agent: "architect",
                action_payload: { prompt: "Deploy", targetModel: "premium", preferredProvider: "groq", steps: ["Step 1"] },
                supervisor_state: { mode: "ESCALATE", specialist: "architect" },
                estimated_tokens: 500
              }]
            };
          }
          if (sql.includes("UPDATE pending_actions")) {
            actionStatus = "APPROVED";
            return { rowCount: 1, rows: [] };
          }
          if (sql.includes("INSERT INTO session_messages") || sql.includes("UPDATE sessions")) {
            return { rowCount: 1, rows: [] };
          }
          throw new Error(`Unexpected SQL: ${sql}`);
        },
        release() {
          if (!released) {
            released = true;
            activeClients -= 1;
          }
        }
      };
    }
  };

  const fakeGraph = {
    async getState() {
      return {
        values: { targetModel: "premium", specialist: "architect" },
        tasks: [{ name: "human_approval_node", interrupts: [{ value: {} }] }]
      };
    },
    async invoke() {
      activeClientsDuringInvoke = activeClients;
      await sleep(50);
      return { status: "completed", specialist: "architect", targetModel: "premium", output: "Done" };
    }
  };

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { sub: userId };
    next();
  });
  app.use(
    "/api/chat/actions",
    createActionsRouter({
      getGraph: async () => fakeGraph,
      db: mockDb,
      quota: {
        async reserveQuota({ estimatedTokens }) {
          // Verify no DB transaction client is held during reserveQuota either!
          assert.equal(activeClients, 0, "No DB client should be held open during reserveQuota");
          return { allowed: true, reservedTokens: estimatedTokens };
        },
        async reconcileQuota() {},
        async releaseQuota(info) {
          releasedQuota.push(info);
        }
      }
    })
  );

  const srv = app.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const base = `http://127.0.0.1:${srv.address().port}`;

  try {
    const [d1, d2] = await Promise.all([
      fetch(`${base}/api/chat/actions/${actionId}/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "APPROVE" })
      }),
      fetch(`${base}/api/chat/actions/${actionId}/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "APPROVE" })
      })
    ]);
    const codes = [d1.status, d2.status].sort();
    assert.deepEqual(codes, [200, 409]);
    assert.equal(activeClientsDuringInvoke, 0, "Zero DB clients may be held open during graph.invoke");
    assert.equal(activeClients, 0);
    assert.equal(releasedQuota.length, 1, "Unused reserved quota must be released when no billable span was emitted");
    assert.equal(releasedQuota[0].tokens, 500);
  } finally {
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
  }
});

// 6. Key Ring embedding readiness, Vault .md MIME/delete-order/validation, Rate limiter & Auth 23505/max-password
await test("Embedding key readiness, Vault .md MIME & DB-first delete, parameterized rate-limit bucket, and Auth 23505/password cap all hold", async () => {
  // (A) Embedding key readiness distinguishes Groq-only vs Gemini
  assert.deepEqual(computeEmbeddingKeyReadiness(["groq"], {}), {
    requiredProvider: "gemini",
    hasUserEmbeddingKey: false,
    hasSystemEmbeddingKey: false,
    hasEmbeddingKey: false
  });
  assert.equal(computeEmbeddingKeyReadiness(["google"], {}).hasEmbeddingKey, true);
  assert.equal(computeEmbeddingKeyReadiness([], { GEMINI_API_KEY: "AIzaTest" }).hasEmbeddingKey, true);

  const userId = randomUUID();
  const docId = randomUUID();
  const ownedSessionId = randomUUID();
  let deleteOrder = [];
  let failDbDelete = false;

  const vaultDb = {
    async query(sql, params) {
      if (sql.includes("FROM sessions WHERE id = $1")) {
        return params[0] === ownedSessionId && params[1] === userId
          ? { rows: [{ id: ownedSessionId }], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }
      if (sql.includes("SELECT document_id")) {
        return {
          rows: [{
            document_id: docId,
            file_name: "notes.md",
            source_type: "LIVE_UPLOAD",
            storage_mode: "local",
            storage_key: `${userId}/${docId}.md`
          }],
          rowCount: 1
        };
      }
      if (sql.includes("DELETE FROM document_memories")) {
        deleteOrder.push("db");
        if (failDbDelete) throw new Error("DB_DELETE_FAILED");
        return { rowCount: 2, rows: [] };
      }
      throw new Error(`Unexpected vault SQL: ${sql}`);
    }
  };

  const prevDisableRl = process.env.DISABLE_RATE_LIMIT;
  process.env.DISABLE_RATE_LIMIT = "false";

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { sub: userId };
    next();
  });
  app.use(
    "/api/vault",
    createVaultRouter({
      db: vaultDb,
      ingest: async ({ fileName, mimetype, sourceType, sessionId }) => ({
        documentId: docId,
        fileName,
        mimetype,
        totalChunks: 1,
        sourceType,
        sessionId
      }),
      deleteFile: async () => {
        deleteOrder.push("storage");
      }
    })
  );

  const removedProviders = [];
  app.use(
    "/api/keys",
    createKeyRingRouter({
      authMiddleware: (_req, _res, next) => next(),
      env: {},
      mutationRateLimiter: createRateLimiter({ windowMs: 60_000, max: 2 }),
      service: {
        saveApiKey: async () => true,
        rotateApiKey: async () => true,
        listApiKeys: async () => ["groq"],
        deleteApiKey: async (_uid, p) => {
          removedProviders.push(["single", p]);
          return true;
        },
        deleteProviderAndAliases: async (_uid, p) => {
          removedProviders.push(["aliases", p]);
          return true;
        }
      }
    })
  );

  app.use(
    "/api/auth",
    createAuthRouter({
      rateLimiter: (_req, _res, next) => next(),
      db: {
        async query(sql) {
          if (sql.startsWith("SELECT id FROM users")) return { rows: [], rowCount: 0 };
          if (sql.startsWith("INSERT INTO users")) {
            throw Object.assign(new Error("duplicate key value violates unique constraint"), {
              code: "23505"
            });
          }
          return { rows: [], rowCount: 0 };
        }
      }
    })
  );

  const srv = app.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const base = `http://127.0.0.1:${srv.address().port}`;

  try {
    // 1) .md uploaded as application/octet-stream (Windows browser behavior) succeeds!
    const mdOctet = buildMultipartUpload({
      fileName: "README.md",
      contentType: "application/octet-stream",
      contentBuffer: Buffer.from("# Title\n\nClean markdown text", "utf8"),
      fields: { session_id: ownedSessionId, source_type: "aws_runbook" }
    });
    const mdRes = await fetch(`${base}/api/vault/upload`, {
      method: "POST",
      headers: { "Content-Type": `multipart/form-data; boundary=${mdOctet.boundary}` },
      body: mdOctet.body
    });
    assert.equal(mdRes.status, 201);
    assert.equal((await mdRes.json()).document.sourceType, "AWS_RUNBOOK");

    // 2) Binary null-byte payload disguised as .md with application/octet-stream still rejected (400)
    const mdBin = buildMultipartUpload({
      fileName: "evil.md",
      contentType: "application/octet-stream",
      contentBuffer: Buffer.from([0x4d, 0x5a, 0x00, 0x01])
    });
    const mdBinRes = await fetch(`${base}/api/vault/upload`, {
      method: "POST",
      headers: { "Content-Type": `multipart/form-data; boundary=${mdBin.boundary}` },
      body: mdBin.body
    });
    assert.equal(mdBinRes.status, 400);

    // 3) Unowned session_id rejected with 404; invalid source_type rejected with 400
    const badSess = buildMultipartUpload({
      fileName: "notes.txt",
      contentType: "text/plain; charset=utf-8",
      contentBuffer: Buffer.from("hello"),
      fields: { session_id: randomUUID() }
    });
    const badSessRes = await fetch(`${base}/api/vault/upload`, {
      method: "POST",
      headers: { "Content-Type": `multipart/form-data; boundary=${badSess.boundary}` },
      body: badSess.body
    });
    assert.equal(badSessRes.status, 404);

    const badSrc = buildMultipartUpload({
      fileName: "notes.txt",
      contentType: "text/plain",
      contentBuffer: Buffer.from("hello"),
      fields: { source_type: "DROP TABLE;--" }
    });
    const badSrcRes = await fetch(`${base}/api/vault/upload`, {
      method: "POST",
      headers: { "Content-Type": `multipart/form-data; boundary=${badSrc.boundary}` },
      body: badSrc.body
    });
    assert.equal(badSrcRes.status, 400);

    // 4) DB delete runs BEFORE storage file delete (and failed DB delete preserves storage file!)
    failDbDelete = true;
    deleteOrder = [];
    const failDelRes = await fetch(`${base}/api/vault/documents/${docId}`, { method: "DELETE" });
    assert.equal(failDelRes.status, 500);
    assert.deepEqual(deleteOrder, ["db"], "Storage file must NOT be deleted when DB delete fails");

    failDbDelete = false;
    deleteOrder = [];
    const okDelRes = await fetch(`${base}/api/vault/documents/${docId}`, { method: "DELETE" });
    assert.equal(okDelRes.status, 200);
    assert.deepEqual(deleteOrder, ["db", "storage"]);

    // 5) GET /api/keys/embedding-status & parameterized rate-limit bucket across different :provider values
    const embRes = await fetch(`${base}/api/keys/embedding-status`);
    assert.equal(embRes.status, 200);
    assert.equal((await embRes.json()).hasEmbeddingKey, false);

    const p1 = await fetch(`${base}/api/keys/gemini?includeAliases=true`, { method: "DELETE" });
    const p2 = await fetch(`${base}/api/keys/groq`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey: "gsk_ValidKey123456" })
    });
    // Note: DELETE /:provider and PUT /:provider have route.path "/:provider", sharing the 2-req limit!
    const p3 = await fetch(`${base}/api/keys/openrouter`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey: "sk-or-ValidKey123456" })
    });
    assert.equal(p1.status, 200);
    assert.deepEqual(removedProviders[0], ["aliases", "gemini"]);
    assert.equal(p2.status, 200);
    assert.equal(p3.status, 429, "Rotating :provider param must share the same rate-limit bucket");

    // 6) Auth /register maps concurrent 23505 unique constraint to 409 and blocks >256 char passwords
    const tooLongRes = await fetch(`${base}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "race@example.com", password: "a".repeat(MAX_PASSWORD_LENGTH + 1) })
    });
    assert.equal(tooLongRes.status, 400);

    const raceRes = await fetch(`${base}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "race@example.com", password: "validPassword123" })
    });
    assert.equal(raceRes.status, 409);
  } finally {
    process.env.DISABLE_RATE_LIMIT = prevDisableRl;
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
  }
});

console.log(`\nSUCCESS: ${passed}/${total} backend chat hardening tests passed`);
