import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import express from "express";
import { MemorySaver } from "@langchain/langgraph";

import { pool } from "../src/config/db.js";
import {
  LIVE_PROVIDER_MODELS,
  PREMIUM_PROVIDER_MODELS
} from "../src/config/models.js";
import {
  classifyQuotaPolicy,
  reconcileQuota,
  releaseQuota,
  reserveQuota
} from "../src/services/quotaGuard.js";
import { emitTraceSpan } from "../src/streaming/traceSpanBus.js";
import { createStreamRouter } from "../src/api/routes/stream.js";
import { createActionsRouter } from "../src/api/routes/actions.js";
import { createProjectGraph } from "../src/agents/graph.js";

// ---------------------------------------------------------------------------
// Stateful in-memory PostgreSQL emulator (supports transactions, FOR UPDATE
// serialization on user rows, rollback snapshots, and all WCM-69 SQL queries).
// ---------------------------------------------------------------------------
function createInMemoryDb() {
  let state = {
    users: new Map(), // userId -> { id, daily_token_limit }
    usage: new Map(), // `${userId}:${modelName}` -> number
    sessions: new Map(), // sessionId -> { id, user_id, title }
    messages: [],
    pendingActions: new Map() // actionId -> row
  };

  let userLockTail = Promise.resolve();

  function cloneState(src) {
    return {
      users: new Map(Array.from(src.users.entries(), ([k, v]) => [k, { ...v }])),
      usage: new Map(src.usage),
      sessions: new Map(Array.from(src.sessions.entries(), ([k, v]) => [k, { ...v }])),
      messages: src.messages.map((m) => ({ ...m })),
      pendingActions: new Map(
        Array.from(src.pendingActions.entries(), ([k, v]) => [k, { ...v }])
      )
    };
  }

  async function executeSql(dbState, sql, params = [], holdLock, dirtyTables = null) {
    const normalized = sql.replace(/\s+/g, " ").trim();

    if (normalized.startsWith("SELECT daily_token_limit FROM users WHERE id = $1")) {
      if (normalized.includes("FOR UPDATE") && holdLock) {
        await holdLock();
      }
      const user = dbState.users.get(params[0]);
      if (!user) return { rowCount: 0, rows: [] };
      return { rowCount: 1, rows: [{ daily_token_limit: user.daily_token_limit }] };
    }

    if (normalized.includes("FROM user_daily_token_usage") && normalized.startsWith("SELECT")) {
      const targetUserId = params[0];
      let sum = 0;
      for (const [key, tokens] of dbState.usage.entries()) {
        if (key.startsWith(`${targetUserId}:`)) sum += tokens;
      }
      return { rowCount: 1, rows: [{ used: String(sum) }] };
    }

    if (normalized.startsWith("INSERT INTO user_daily_token_usage")) {
      const [uid, modelName, tokens] = params;
      const key = `${uid}:${modelName}`;
      const current = dbState.usage.get(key) || 0;
      dbState.usage.set(key, current + Number(tokens));
      dirtyTables?.add("usage");
      return { rowCount: 1, rows: [] };
    }

    if (normalized.startsWith("UPDATE user_daily_token_usage")) {
      const [uid, modelName, tokens] = params;
      const key = `${uid}:${modelName}`;
      const current = dbState.usage.get(key);
      if (current === undefined || current < Number(tokens)) {
        return { rowCount: 0, rows: [] };
      }
      const next = current - Number(tokens);
      dbState.usage.set(key, next);
      dirtyTables?.add("usage");
      return { rowCount: 1, rows: [{ total_tokens_used: next }] };
    }

    if (normalized.startsWith("INSERT INTO sessions")) {
      const [id, uid, title] = params;
      dbState.sessions.set(id, { id, user_id: uid, title });
      dirtyTables?.add("sessions");
      return { rowCount: 1, rows: [{ id }] };
    }

    if (normalized.startsWith("SELECT id, title FROM sessions")) {
      const [id, uid] = params;
      const session = dbState.sessions.get(id);
      if (!session || session.user_id !== uid) return { rowCount: 0, rows: [] };
      return { rowCount: 1, rows: [session] };
    }

    if (normalized.startsWith("UPDATE sessions")) {
      dirtyTables?.add("sessions");
      return { rowCount: 1, rows: [] };
    }

    if (normalized.startsWith("INSERT INTO session_messages")) {
      dbState.messages.push({
        session_id: params[0],
        role: params[1],
        content: params[2],
        agent: params[3]
      });
      dirtyTables?.add("messages");
      return { rowCount: 1, rows: [] };
    }

    if (normalized.includes("FROM pending_actions pa JOIN sessions s")) {
      const [actionId, uid] = params;
      const action = dbState.pendingActions.get(actionId);
      if (!action || action.user_id !== uid) return { rowCount: 0, rows: [] };
      const session = dbState.sessions.get(action.session_id);
      if (!session || session.user_id !== uid) return { rowCount: 0, rows: [] };
      return { rowCount: 1, rows: [{ ...action }] };
    }

    if (normalized.startsWith("SELECT id FROM pending_actions")) {
      const [sessionId, uid] = params;
      const found = Array.from(dbState.pendingActions.values()).filter(
        (a) =>
          a.session_id === sessionId &&
          a.user_id === uid &&
          a.status === "PENDING" &&
          new Date(a.expires_at).getTime() > Date.now()
      );
      return { rowCount: found.length, rows: found.slice(0, 1).map((a) => ({ id: a.id })) };
    }

    if (normalized.startsWith("UPDATE pending_actions SET status = $1")) {
      const [status, actionId] = params;
      const action = dbState.pendingActions.get(actionId);
      if (!action) return { rowCount: 0, rows: [] };
      action.status = status;
      action.resolved_at = new Date().toISOString();
      dirtyTables?.add("pendingActions");
      return { rowCount: 1, rows: [] };
    }

    throw new Error(`Unhandled SQL in mock DB: ${normalized}`);
  }

  return {
    get state() {
      return state;
    },
    getTotalUsage(uid) {
      let sum = 0;
      for (const [k, v] of state.usage.entries()) {
        if (k.startsWith(`${uid}:`)) sum += v;
      }
      return sum;
    },
    async query(sql, params) {
      return executeSql(state, sql, params);
    },
    async connect() {
      let inTx = false;
      let txState = null;
      let dirtyTables = null;
      let releaseUserLock = null;

      const acquireUserLock = async () => {
        if (releaseUserLock) return;
        const previous = userLockTail;
        let release;
        userLockTail = new Promise((resolve) => {
          release = resolve;
        });
        await previous;
        releaseUserLock = release;
        // Refresh tx snapshot once lock is acquired (matches PostgreSQL Read Committed FOR UPDATE).
        if (inTx) {
          txState = cloneState(state);
        }
      };

      const unlock = () => {
        if (releaseUserLock) {
          const fn = releaseUserLock;
          releaseUserLock = null;
          fn();
        }
      };

      return {
        async query(sql, params) {
          const normalized = sql.trim().toUpperCase();
          if (normalized === "BEGIN") {
            inTx = true;
            txState = cloneState(state);
            dirtyTables = new Set();
            return { rowCount: 0, rows: [] };
          }
          if (normalized === "COMMIT") {
            if (inTx && txState && dirtyTables) {
              for (const table of dirtyTables) {
                state[table] = txState[table];
              }
            }
            inTx = false;
            txState = null;
            dirtyTables = null;
            unlock();
            return { rowCount: 0, rows: [] };
          }
          if (normalized === "ROLLBACK") {
            inTx = false;
            txState = null;
            dirtyTables = null;
            unlock();
            return { rowCount: 0, rows: [] };
          }
          const target = inTx ? txState : state;
          return executeSql(target, sql, params, acquireUserLock, dirtyTables);
        },
        release() {
          unlock();
        }
      };
    }
  };
}

const originalPoolQuery = pool.query.bind(pool);
const originalPoolConnect = pool.connect.bind(pool);
const mockDb = createInMemoryDb();
pool.query = mockDb.query.bind(mockDb);
pool.connect = mockDb.connect.bind(mockDb);

const userId = randomUUID();
mockDb.state.users.set(userId, { id: userId, daily_token_limit: 1000 });

let passed = 0;
async function check(name, fn) {
  await fn();
  passed++;
  console.log(`PASS ${passed}: ${name}`);
}

let server;

try {
  // ---------------------------------------------------------------------------
  // 1. Model constants & pure policy classification
  // ---------------------------------------------------------------------------
  await check("Model constants remain unchanged in models.js", () => {
    assert.equal(LIVE_PROVIDER_MODELS.gemini, "gemini-3.5-flash-lite");
    assert.equal(PREMIUM_PROVIDER_MODELS.gemini, "gemini-3-flash-preview");
  });

  await check("All configured free-tier live models are exempt from daily spend blocks", () => {
    for (const [provider, modelName] of Object.entries(LIVE_PROVIDER_MODELS)) {
      assert.deepEqual(
        classifyQuotaPolicy({ provider, modelName, tier: "free" }),
        { allowed: true, exempt: true, tier: "free" }
      );
      assert.deepEqual(
        classifyQuotaPolicy({ provider, modelName }),
        { allowed: true, exempt: true, tier: "free" }
      );
    }
  });

  await check("All configured premium models enforce daily quota even if tier='free' is passed", () => {
    for (const [provider, modelName] of Object.entries(PREMIUM_PROVIDER_MODELS)) {
      assert.deepEqual(
        classifyQuotaPolicy({ provider, modelName, tier: "premium" }),
        { allowed: true, exempt: false, tier: "premium" }
      );
      assert.deepEqual(
        classifyQuotaPolicy({ provider, modelName, tier: "free" }),
        { allowed: true, exempt: false, tier: "premium" }
      );
    }
  });

  await check("Monitored mock model enforces daily quota (WCM-30 compatibility)", () => {
    assert.deepEqual(
      classifyQuotaPolicy({ provider: "mock", modelName: "mock-model" }),
      { allowed: true, exempt: false, tier: "monitored" }
    );
  });

  await check("Unknown paid models fail closed with ZERO_DOLLAR_POLICY", () => {
    assert.deepEqual(
      classifyQuotaPolicy({ provider: "openai", modelName: "paid-model", tier: "free" }),
      { allowed: false, exempt: false, reason: "ZERO_DOLLAR_POLICY" }
    );
  });

  // ---------------------------------------------------------------------------
  // 2. Seed cleanup verification
  // ---------------------------------------------------------------------------
  await check("seed.js removes fake 46.5K / 42.5K / 18.2K inserts and cleans legacy rows", () => {
    const seedSource = fs.readFileSync(
      new URL("../src/db/seed.js", import.meta.url),
      "utf8"
    );
    assert.ok(!seedSource.includes("46500"), "seed.js must not seed 46500");
    assert.ok(!seedSource.includes("42500"), "seed.js must not seed 42500");
    assert.ok(!seedSource.includes("18200"), "seed.js must not seed 18200");
    assert.ok(
      !seedSource.includes("INSERT INTO user_daily_token_usage"),
      "seed.js must not insert fake daily usage rows"
    );
    assert.ok(
      seedSource.includes("DELETE FROM user_daily_token_usage"),
      "seed.js should clean legacy fake quota rows"
    );
  });

  // ---------------------------------------------------------------------------
  // 3. reserveQuota / releaseQuota / reconcileQuota behavior
  // ---------------------------------------------------------------------------
  await check("Premium model reserves quota under daily limit", async () => {
    const res = await reserveQuota({
      userId,
      provider: "gemini",
      modelName: PREMIUM_PROVIDER_MODELS.gemini,
      tier: "premium",
      estimatedTokens: 1000
    });
    assert.equal(res.allowed, true);
    assert.equal(res.exempt, false);
    assert.equal(res.tier, "premium");
    assert.equal(res.reservedTokens, 1000);
    assert.equal(res.remainingTokens, 0);
    assert.equal(mockDb.getTotalUsage(userId), 1000);
  });

  await check("Premium model is blocked with DAILY_QUOTA_EXCEEDED once cap is reached", async () => {
    const res = await reserveQuota({
      userId,
      provider: "gemini",
      modelName: PREMIUM_PROVIDER_MODELS.gemini,
      tier: "premium",
      estimatedTokens: 100
    });
    assert.equal(res.allowed, false);
    assert.equal(res.reason, "DAILY_QUOTA_EXCEEDED");
    assert.equal(res.remainingTokens, 0);
  });

  await check("Free-tier gemini-3.5-flash-lite is exempt even at 100% quota utilization", async () => {
    const res = await reserveQuota({
      userId,
      provider: "gemini",
      modelName: LIVE_PROVIDER_MODELS.gemini,
      tier: "free",
      estimatedTokens: 500
    });
    assert.equal(res.allowed, true);
    assert.equal(res.exempt, true);
    assert.equal(res.tier, "free");
    assert.equal(res.reservedTokens, 0);
    assert.equal(mockDb.getTotalUsage(userId), 1000);
  });

  await check("releaseQuota and reconcileQuota refund unused tokens and record overage", async () => {
    const released = await releaseQuota({
      userId,
      modelName: PREMIUM_PROVIDER_MODELS.gemini,
      tokens: 400
    });
    assert.equal(released.released, true);
    assert.equal(mockDb.getTotalUsage(userId), 600);

    const zeroRelease = await releaseQuota({
      userId,
      modelName: PREMIUM_PROVIDER_MODELS.gemini,
      tokens: 0
    });
    assert.equal(zeroRelease.released, true);

    const refunded = await reconcileQuota({
      userId,
      modelName: PREMIUM_PROVIDER_MODELS.gemini,
      reservedTokens: 600,
      actualTokens: 350
    });
    assert.equal(refunded.releasedTokens, 250);
    assert.equal(mockDb.getTotalUsage(userId), 350);

    const overage = await reconcileQuota({
      userId,
      modelName: PREMIUM_PROVIDER_MODELS.gemini,
      reservedTokens: 350,
      actualTokens: 500
    });
    assert.equal(overage.addedTokens, 150);
    assert.equal(mockDb.getTotalUsage(userId), 500);
  });

  await check("Concurrent premium reservations prevent oversubscription", async () => {
    const results = await Promise.all([
      reserveQuota({
        userId,
        provider: "gemini",
        modelName: PREMIUM_PROVIDER_MODELS.gemini,
        tier: "premium",
        estimatedTokens: 400
      }),
      reserveQuota({
        userId,
        provider: "gemini",
        modelName: PREMIUM_PROVIDER_MODELS.gemini,
        tier: "premium",
        estimatedTokens: 400
      })
    ]);
    assert.equal(results.filter((r) => r.allowed).length, 1);
    assert.equal(results.filter((r) => r.reason === "DAILY_QUOTA_EXCEEDED").length, 1);
    assert.equal(mockDb.getTotalUsage(userId), 900);
  });

  // ---------------------------------------------------------------------------
  // 4. Route-level integration tests for stream.js & actions.js
  // ---------------------------------------------------------------------------
  const prevMockAgents = process.env.MOCK_AGENTS;
  const prevMockGraph = process.env.WCM39_MOCK_GRAPH;
  process.env.MOCK_AGENTS = "true";
  delete process.env.WCM39_MOCK_GRAPH;

  try {
    let customStreamBehavior = "normal";
    let customApprovalBehavior = "normal";

    const realMemoryGraph = createProjectGraph(new MemorySaver());
    const wrappedGraph = {
      async *streamEvents(input, config) {
        if (customStreamBehavior === "throw") {
          throw new Error("SIMULATED_STREAM_FAILURE");
        }
        if (customStreamBehavior === "emit_span") {
          emitTraceSpan({ totalTokens: 180 });
        }
        yield* realMemoryGraph.streamEvents(input, config);
      },
      async getState(config) {
        return realMemoryGraph.getState(config);
      },
      async invoke(input, config) {
        if (customApprovalBehavior === "throw") {
          throw new Error("SIMULATED_APPROVAL_EXECUTION_FAILURE");
        }
        if (customApprovalBehavior === "emit_span") {
          emitTraceSpan({ totalTokens: 220 });
        }
        return realMemoryGraph.invoke(input, config);
      }
    };

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.user = { sub: userId };
      next();
    });
    app.use(
      "/api/chat",
      createStreamRouter({
        getGraphRuntime: async () => ({ graph: wrappedGraph })
      })
    );
    app.use(
      "/api/chat/actions",
      createActionsRouter({
        getGraph: async () => wrappedGraph
      })
    );

    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    // Exhaust remaining 100 tokens -> 1000 / 1000 used
    const exhaust = await reserveQuota({
      userId,
      provider: "gemini",
      modelName: PREMIUM_PROVIDER_MODELS.gemini,
      tier: "premium",
      estimatedTokens: 100
    });
    assert.equal(exhaust.allowed, true);
    assert.equal(mockDb.getTotalUsage(userId), 1000);

    await check("POST /api/chat/stream blocks explicit premium tier with 429 when exhausted", async () => {
      const resp = await fetch(`${base}/api/chat/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Analyze architecture", tier: "premium" })
      });
      const body = await resp.json();
      assert.equal(resp.status, 429);
      assert.equal(body.error, "DAILY_QUOTA_EXCEEDED");
    });

    await check("POST /api/chat/stream allows default free-tier routing even when exhausted", async () => {
      const resp = await fetch(`${base}/api/chat/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Hello free tier" })
      });
      assert.equal(resp.status, 200);
      assert.ok(resp.headers.get("content-type")?.includes("text/event-stream"));
      const text = await resp.text();
      assert.ok(text.includes("event: done"));
      assert.equal(mockDb.getTotalUsage(userId), 1000);
    });

    // Helper to create an interrupted pending action in memory graph + mock DB
    async function seedPendingAction(estimatedTokens = 500) {
      const sessionId = randomUUID();
      const actionId = randomUUID();
      mockDb.state.sessions.set(sessionId, {
        id: sessionId,
        user_id: userId,
        title: "Escalation Test"
      });
      await realMemoryGraph.invoke(
        { taskId: sessionId, userId, prompt: "Deploy AWS infrastructure" },
        { configurable: { thread_id: sessionId } }
      );
      mockDb.state.pendingActions.set(actionId, {
        id: actionId,
        user_id: userId,
        session_id: sessionId,
        status: "PENDING",
        expires_at: new Date(Date.now() + 600000).toISOString(),
        action_payload: {
          prompt: "Deploy AWS infrastructure",
          targetModel: "premium",
          steps: ["Deploy"]
        },
        estimated_tokens: estimatedTokens
      });
      return { sessionId, actionId };
    }

    const firstAction = await seedPendingAction(500);

    await check("POST /api/chat/actions/:id/decide blocks APPROVE with 429 when exhausted and keeps PENDING", async () => {
      const resp = await fetch(`${base}/api/chat/actions/${firstAction.actionId}/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "APPROVE" })
      });
      const body = await resp.json();
      assert.equal(resp.status, 429);
      assert.equal(body.error, "DAILY_QUOTA_EXCEEDED");
      assert.equal(mockDb.state.pendingActions.get(firstAction.actionId).status, "PENDING");
    });

    await check("POST /api/chat/actions/:id/decide allows DOWNGRADE to free tier even when exhausted", async () => {
      const resp = await fetch(`${base}/api/chat/actions/${firstAction.actionId}/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "DOWNGRADE" })
      });
      const body = await resp.json();
      assert.equal(resp.status, 200);
      assert.equal(body.status, "completed");
      assert.equal(body.targetModel, "free");
      assert.equal(mockDb.getTotalUsage(userId), 1000);
    });

    // Reset usage to 0 to test premium reservation + reconciliation + release-on-failure
    mockDb.state.usage.clear();

    await check("POST /api/chat/actions/:id/decide reserves on APPROVE and refunds unused tokens via releaseQuota", async () => {
      const action = await seedPendingAction(500);
      customApprovalBehavior = "emit_span"; // emits 220 actual tokens
      const resp = await fetch(`${base}/api/chat/actions/${action.actionId}/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "APPROVE" })
      });
      customApprovalBehavior = "normal";
      const body = await resp.json();
      assert.equal(resp.status, 200);
      assert.equal(body.status, "completed");
      assert.equal(mockDb.getTotalUsage(userId), 220);
    });

    await check("POST /api/chat/actions/:id/decide releases full reservation if execution fails", async () => {
      const before = mockDb.getTotalUsage(userId);
      const action = await seedPendingAction(500);
      customApprovalBehavior = "throw";
      const resp = await fetch(`${base}/api/chat/actions/${action.actionId}/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "APPROVE" })
      });
      customApprovalBehavior = "normal";
      assert.equal(resp.status, 500);
      assert.equal(mockDb.getTotalUsage(userId), before);
      assert.equal(mockDb.state.pendingActions.get(action.actionId).status, "PENDING");
    });

    await check("POST /api/chat/stream releases reserved premium tokens on execution failure", async () => {
      const before = mockDb.getTotalUsage(userId);
      customStreamBehavior = "throw";
      const resp = await fetch(`${base}/api/chat/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Trigger premium failure", tier: "premium" })
      });
      await resp.text();
      customStreamBehavior = "normal";
      assert.equal(mockDb.getTotalUsage(userId), before);
    });

    await check("POST /api/chat/stream reconciles reserved premium tokens to actual span usage", async () => {
      const before = mockDb.getTotalUsage(userId);
      customStreamBehavior = "emit_span"; // emits 180 actual tokens
      const resp = await fetch(`${base}/api/chat/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Simple premium stream", tier: "premium" })
      });
      const text = await resp.text();
      customStreamBehavior = "normal";
      assert.equal(resp.status, 200);
      assert.ok(text.includes("event: done"));
      assert.equal(mockDb.getTotalUsage(userId), before + 180);
    });
  } finally {
    if (prevMockAgents === undefined) delete process.env.MOCK_AGENTS;
    else process.env.MOCK_AGENTS = prevMockAgents;
    if (prevMockGraph === undefined) delete process.env.WCM39_MOCK_GRAPH;
    else process.env.WCM39_MOCK_GRAPH = prevMockGraph;
  }

  console.log(`\nSUCCESS: ${passed}/19 WCM-69 quota gating tests PASSED`);
} catch (error) {
  console.error("FAIL:", error);
  process.exitCode = 1;
} finally {
  if (server) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
  pool.query = originalPoolQuery;
  pool.connect = originalPoolConnect;
}
