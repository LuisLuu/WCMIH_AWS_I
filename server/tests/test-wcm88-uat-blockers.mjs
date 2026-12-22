import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { createActionsRouter } from "../src/api/routes/actions.js";
import { createSessionsRouter } from "../src/api/routes/sessions.js";
import { createAuthRouter, DB_UNAVAILABLE_USER_MESSAGE } from "../src/api/routes/auth.js";
import { loadUserDocumentNames } from "../src/api/routes/stream.js";
import {
  FREE_FALLBACK_MODELS,
  LIVE_PROVIDER_MODELS,
  executeModelWithFailover,
  getConfiguredModels,
  resolveUsageTier
} from "../src/config/models.js";
import {
  executeWithProviderFailover,
  getProviderError,
  withFailoverEventHandler
} from "../src/services/modelExecutionGuard.js";
import { formatStreamError } from "../src/streaming/streamErrorFormatter.js";
import {
  buildSystemPrompt,
  routeIntent,
  withUserDocumentContext
} from "../src/agents/supervisor.js";

let passed = 0;

async function test(name, fn) {
  await fn();
  console.log(`PASS ${++passed}: ${name}`);
}

const USER_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "22222222-2222-4222-8222-222222222222";
const ACTION_ID = "33333333-3333-4333-8333-333333333333";

function createInMemoryHitlDb({ initialStatus = "PENDING", messages = [] } = {}) {
  const now = new Date().toISOString();
  const futureExpiry = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  const actions = new Map([
    [
      ACTION_ID,
      {
        id: ACTION_ID,
        user_id: USER_ID,
        session_id: SESSION_ID,
        action_type: "ESCALATED_EXECUTION",
        target_agent: "infrastructure",
        status: initialStatus,
        action_payload: {
          prompt: "Deploy our Node.js backend to AWS EC2",
          targetModel: "premium",
          steps: ["Provision EC2", "Deploy backend"]
        },
        supervisor_state: { mode: "ESCALATE", specialist: "infrastructure" },
        estimated_tokens: 500,
        expires_at: futureExpiry,
        resolved_at: null,
        created_at: now
      }
    ]
  ]);

  const session = {
    id: SESSION_ID,
    user_id: USER_ID,
    title: "Deploy backend",
    workspace_type: "CHAT",
    created_at: now,
    updated_at: now
  };

  async function runQuery(sql, params = []) {
    const trimmed = sql.trim();
    if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(trimmed)) {
      return { rows: [], rowCount: 0 };
    }

    if (sql.includes("FROM pending_actions pa") && sql.includes("FOR UPDATE")) {
      const action = actions.get(params[0]);
      if (!action || action.user_id !== params[1]) {
        return { rows: [], rowCount: 0 };
      }
      return { rows: [{ ...action }], rowCount: 1 };
    }

    if (sql.includes("UPDATE pending_actions") && sql.includes("WHERE id = ANY")) {
      const [nextStatus, ids, uid] = params;
      let count = 0;
      for (const id of ids) {
        const row = actions.get(id);
        if (row && row.user_id === uid && row.status === "PENDING") {
          row.status = nextStatus;
          row.resolved_at = new Date().toISOString();
          count++;
        }
      }
      return { rows: [], rowCount: count };
    }

    if (sql.includes("UPDATE pending_actions")) {
      const [nextStatus, id] = params;
      const row = actions.get(id);
      if (row && (!sql.includes("status = 'PENDING'") || row.status === "PENDING")) {
        row.status = nextStatus;
        row.resolved_at = new Date().toISOString();
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    if (sql.includes("FROM sessions") && sql.includes("WHERE id = $1")) {
      return {
        rows: params[0] === session.id && params[1] === session.user_id ? [session] : [],
        rowCount: params[0] === session.id && params[1] === session.user_id ? 1 : 0
      };
    }

    if (sql.includes("FROM pending_actions") && sql.includes("session_id = $1")) {
      const matching = [...actions.values()].filter(
        (a) =>
          a.session_id === params[0] &&
          a.user_id === params[1] &&
          a.status === "PENDING" &&
          new Date(a.expires_at).getTime() > Date.now()
      );
      return { rows: matching.map((a) => ({ ...a })), rowCount: matching.length };
    }

    if (sql.includes("FROM session_messages")) {
      return { rows: messages.map((m) => ({ ...m })), rowCount: messages.length };
    }

    throw new Error(`Unexpected SQL in WCM-88 test: ${sql}`);
  }

  return {
    actions,
    query: runQuery,
    async connect() {
      return {
        query: runQuery,
        release() {}
      };
    }
  };
}

async function startTestApp(mountFn) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { sub: USER_ID };
    next();
  });
  mountFn(app);
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

// ============================================================================
// 1. HITL DOWNGRADE / APPROVE failure recovery & no split-brain 409 vs PENDING
// ============================================================================

await test("DOWNGRADE 503 failure marks pending_actions terminal so Cancel/reload never split-brain", async () => {
  const db = createInMemoryHitlDb({
    messages: [{ id: "m-1", role: "user", content: "Deploy backend", metadata: {} }]
  });

  let interruptActive = true;
  const fakeGraph = {
    async getState() {
      return {
        values: { targetModel: "premium" },
        tasks: interruptActive
          ? [{ name: "human_approval_node", interrupts: [{ value: { type: "approval" } }] }]
          : []
      };
    },
    async invoke() {
      // Simulate LangGraph consuming the interrupt before the free model throws 503 overloaded
      interruptActive = false;
      throw Object.assign(new Error("503 Service Unavailable: model is overloaded"), {
        status: 503,
        code: "PROVIDER_UNAVAILABLE"
      });
    }
  };

  const server = await startTestApp((app) => {
    app.use("/api/chat/actions", createActionsRouter({ getGraph: async () => fakeGraph, db }));
    app.use(
      "/api/sessions",
      createSessionsRouter({
        db,
        loadGraphRuntime: async () => ({ graph: fakeGraph })
      })
    );
  });

  try {
    // 1. User clicks "Use Free Model Instead" (DOWNGRADE) -> fails with 503
    const downgradeRes = await fetch(`${server.baseUrl}/api/chat/actions/${ACTION_ID}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "DOWNGRADE" })
    });
    const downgradeBody = await downgradeRes.json();

    assert.equal(downgradeRes.status, 503);
    assert.equal(downgradeBody.code, "PROVIDER_UNAVAILABLE");
    assert.equal(downgradeBody.actionResolved, true);
    assert.equal(downgradeBody.retryable, true);
    assert.equal(db.actions.get(ACTION_ID).status, "EXPIRED");

    // 2. Subsequent F5 reload (GET /api/sessions/:id) does NOT hydrate a stuck pending approval card
    const sessionRes = await fetch(`${server.baseUrl}/api/sessions/${SESSION_ID}`);
    const sessionBody = await sessionRes.json();
    assert.equal(sessionRes.status, 200);
    assert.equal(sessionBody.pendingApproval, null);
    assert.deepEqual(sessionBody.pendingActions, []);

    // 3. Subsequent Cancel (REJECT) returns clean 409 with actionResolved: true
    const cancelRes = await fetch(`${server.baseUrl}/api/chat/actions/${ACTION_ID}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "REJECT" })
    });
    const cancelBody = await cancelRes.json();
    assert.equal(cancelRes.status, 409);
    assert.equal(cancelBody.actionResolved, true);
  } finally {
    await server.close();
  }
});

await test("APPROVE failure rolls back reserved quota and marks pending action terminal", async () => {
  const db = createInMemoryHitlDb();
  const releasedCalls = [];
  const fakeQuota = {
    async reserveQuota({ estimatedTokens }) {
      return { allowed: true, reservedTokens: estimatedTokens };
    },
    async reconcileQuota() {},
    async releaseQuota(payload) {
      releasedCalls.push(payload);
    }
  };

  const fakeGraph = {
    async getState() {
      return {
        values: { targetModel: "premium" },
        tasks: [{ name: "human_approval_node", interrupts: [{ value: { type: "approval" } }] }]
      };
    },
    async invoke() {
      throw new Error("Simulated specialist crash");
    }
  };

  const server = await startTestApp((app) => {
    app.use(
      "/api/chat/actions",
      createActionsRouter({ getGraph: async () => fakeGraph, db, quota: fakeQuota })
    );
  });

  try {
    const res = await fetch(`${server.baseUrl}/api/chat/actions/${ACTION_ID}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "APPROVE" })
    });
    const body = await res.json();
    assert.equal(res.status, 500);
    assert.equal(body.actionResolved, true);
    assert.equal(db.actions.get(ACTION_ID).status, "EXPIRED");
    assert.equal(releasedCalls.length, 1);
    assert.equal(releasedCalls[0].tokens, 500);
  } finally {
    await server.close();
  }
});

await test("Session hydration skips graph.getState() when no PENDING row exists and messages are loaded", async () => {
  const db = createInMemoryHitlDb({
    initialStatus: "APPROVED",
    messages: [{ id: "m-1", role: "user", content: "Hello", metadata: {} }]
  });
  let getStateCalls = 0;

  const server = await startTestApp((app) => {
    app.use(
      "/api/sessions",
      createSessionsRouter({
        db,
        loadGraphRuntime: async () => ({
          graph: {
            async getState() {
              getStateCalls++;
              return { tasks: [] };
            }
          }
        })
      })
    );
  });

  try {
    const res = await fetch(`${server.baseUrl}/api/sessions/${SESSION_ID}`);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(getStateCalls, 0);
    assert.equal(body.messages.length, 1);
    assert.equal(body.pendingApproval, null);
  } finally {
    await server.close();
  }
});

await test("Session hydration heals stale PENDING row when LangGraph checkpoint has no interrupt", async () => {
  const db = createInMemoryHitlDb({
    initialStatus: "PENDING",
    messages: [{ id: "m-1", role: "user", content: "Deploy backend", metadata: {} }]
  });

  const server = await startTestApp((app) => {
    app.use(
      "/api/sessions",
      createSessionsRouter({
        db,
        loadGraphRuntime: async () => ({
          graph: {
            async getState() {
              return { values: {}, tasks: [] };
            }
          }
        })
      })
    );
  });

  try {
    const res = await fetch(`${server.baseUrl}/api/sessions/${SESSION_ID}`);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.pendingApproval, null);
    assert.deepEqual(body.pendingActions, []);
    assert.equal(db.actions.get(ACTION_ID).status, "EXPIRED");
  } finally {
    await server.close();
  }
});

await test("Session hydration survives checkpointer hiccup gracefully when PENDING row exists", async () => {
  const db = createInMemoryHitlDb({
    initialStatus: "PENDING",
    messages: [{ id: "m-1", role: "user", content: "Deploy backend", metadata: {} }]
  });

  const server = await startTestApp((app) => {
    app.use(
      "/api/sessions",
      createSessionsRouter({
        db,
        loadGraphRuntime: async () => {
          throw new Error("Checkpointer temporarily unreachable");
        }
      })
    );
  });

  try {
    const res = await fetch(`${server.baseUrl}/api/sessions/${SESSION_ID}`);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.messages.length, 1);
    assert.equal(body.pendingApproval?.actionId, ACTION_ID);
  } finally {
    await server.close();
  }
});

// ============================================================================
// 2. 503 / Overloaded failover & intra-provider fallback models
// ============================================================================

await test("503 / overloaded / high demand / PROVIDER_UNAVAILABLE errors are classified as retryable", () => {
  assert.ok(getProviderError({ status: 503 }));
  assert.ok(getProviderError({ code: "PROVIDER_UNAVAILABLE" }));
  assert.ok(getProviderError(new Error("The model is overloaded. Please try again.")));
  assert.ok(getProviderError(new Error("This model is currently experiencing high demand.")));
  assert.equal(getProviderError(new Error("SUPERVISOR_OUTPUT_INVALID_AFTER_REPAIR")), null);

  const formatted = formatStreamError(
    new Error("503 Service Unavailable: high demand on model")
  );
  assert.equal(formatted.code, "PROVIDER_UNAVAILABLE");
  assert.equal(formatted.status, 503);
  assert.equal(formatted.retryable, true);
});

await test("Single-provider configuration automatically fails over to intra-provider fallback model on 503 overloaded", async () => {
  const prevEnv = {
    MOCK_AGENTS: process.env.MOCK_AGENTS,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
    GEMINI: process.env.GEMINI,
    GROQ_API_KEY: process.env.GROQ_API_KEY,
    GROQ: process.env.GROQ,
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
    OPENROUTER: process.env.OPENROUTER
  };

  process.env.MOCK_AGENTS = "false";
  process.env.GEMINI_API_KEY = "test-gemini-only-key";
  delete process.env.GOOGLE_API_KEY;
  delete process.env.GEMINI;
  delete process.env.GROQ_API_KEY;
  delete process.env.GROQ;
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER;

  try {
    const candidates = await getConfiguredModels(null, "free");
    assert.ok(candidates.length >= 2, "Expected primary + intra-provider fallback models");
    assert.equal(candidates[0].provider, "gemini");
    assert.equal(candidates[0].modelName, LIVE_PROVIDER_MODELS.gemini);
    assert.equal(candidates[1].provider, "gemini");
    assert.equal(candidates[1].modelName, FREE_FALLBACK_MODELS.gemini[0]);
    assert.equal(resolveUsageTier({ tier: "free", modelName: candidates[1].modelName }), "free");

    const attemptedModels = [];
    const failoverEvents = [];
    const result = await withFailoverEventHandler(
      async (evt) => failoverEvents.push(evt),
      () =>
        executeModelWithFailover({
          userId: null,
          tier: "free",
          execute: async ({ modelName }) => {
            attemptedModels.push(modelName);
            if (modelName === LIVE_PROVIDER_MODELS.gemini) {
              throw new Error("503 Service Unavailable: model is overloaded");
            }
            return { output: `Recovered on ${modelName}` };
          }
        })
    );

    assert.deepEqual(attemptedModels, [
      LIVE_PROVIDER_MODELS.gemini,
      FREE_FALLBACK_MODELS.gemini[0]
    ]);
    assert.equal(result.modelName, FREE_FALLBACK_MODELS.gemini[0]);
    assert.equal(result.output, `Recovered on ${FREE_FALLBACK_MODELS.gemini[0]}`);
    assert.equal(failoverEvents.length, 1);
    assert.equal(failoverEvents[0].fromModel, LIVE_PROVIDER_MODELS.gemini);
    assert.equal(failoverEvents[0].toModel, FREE_FALLBACK_MODELS.gemini[0]);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

await test("When all providers and fallback models are overloaded, failover exhausts and throws", async () => {
  let attempts = 0;
  await assert.rejects(
    executeWithProviderFailover({
      providers: [
        { provider: "gemini", modelName: LIVE_PROVIDER_MODELS.gemini },
        { provider: "gemini", modelName: FREE_FALLBACK_MODELS.gemini[0] }
      ],
      execute: async () => {
        attempts++;
        throw Object.assign(new Error("Currently experiencing high demand"), {
          status: 503
        });
      }
    }),
    /high demand/i
  );
  assert.equal(attempts, 2);
});

// ============================================================================
// 3. Document-aware supervisor routing (and legacy preservation when empty)
// ============================================================================

await test("loadUserDocumentNames queries lightweight filenames only and caps at 10", async () => {
  let capturedSql = "";
  let capturedParams = null;
  const fakeDb = {
    async query(sql, params) {
      capturedSql = sql;
      capturedParams = params;
      return {
        rows: [
          { file_name: "README.md" },
          { file_name: "architecture.pdf" }
        ]
      };
    }
  };

  const names = await loadUserDocumentNames(USER_ID, { db: fakeDb, limit: 10 });
  assert.deepEqual(names, ["README.md", "architecture.pdf"]);
  assert.ok(!capturedSql.includes("content_chunk"), "Must not select chunk contents");
  assert.deepEqual(capturedParams, [USER_ID, 10]);
});

await test("Supervisor routes document-referencing prompt to retrieval when user has uploaded filenames", async () => {
  let seenSystemPrompt = "";
  const stubGeneralModel = {
    withStructuredOutput() {
      return {
        async invoke(messages) {
          seenSystemPrompt = String(messages[0]?.content || "");
          return {
            parsed: {
              mode: "DIRECT",
              targetModel: "free",
              specialist: "general",
              steps: []
            }
          };
        }
      };
    }
  };

  const docResult = await withUserDocumentContext(
    ["README.md", "runbook-prod.pdf"],
    () =>
      routeIntent("Summarize my README please", "wcm88-doc-task-1", {
        model: stubGeneralModel
      })
  );

  assert.ok(seenSystemPrompt.includes("README.md"));
  assert.ok(seenSystemPrompt.includes("runbook-prod.pdf"));
  assert.equal(docResult.mode, "ESCALATE");
  assert.equal(docResult.specialist, "retrieval");
  assert.ok(docResult.steps.length >= 1);

  // Unrelated prompt stays DIRECT/general even when documents exist
  const unrelatedResult = await withUserDocumentContext(
    ["README.md"],
    () =>
      routeIntent("What is 2 + 2?", "wcm88-doc-task-2", {
        model: stubGeneralModel
      })
  );
  assert.equal(unrelatedResult.mode, "DIRECT");
  assert.equal(unrelatedResult.specialist, "general");
});

await test("Supervisor preserves 100% legacy behavior when user has zero uploaded documents", async () => {
  assert.equal(buildSystemPrompt("balanced", []), buildSystemPrompt("balanced"));

  const stubDirectModel = {
    withStructuredOutput() {
      return {
        async invoke() {
          return {
            parsed: {
              mode: "DIRECT",
              targetModel: "free",
              specialist: "general",
              steps: []
            }
          };
        }
      };
    }
  };

  const result = await withUserDocumentContext([], () =>
    routeIntent("Summarize my README please", "wcm88-empty-vault", {
      model: stubDirectModel
    })
  );

  assert.equal(result.mode, "DIRECT");
  assert.equal(result.specialist, "general");
  assert.equal(result.targetModel, LIVE_PROVIDER_MODELS.gemini);
});

// ============================================================================
// 4. Plain-English 503 on Auth DB-unavailable errors
// ============================================================================

await test("Auth /register and /login return 503 with plain-English copy on DB connectivity errors", async () => {
  const connectivityErrors = [
    Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" }),
    Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" }),
    Object.assign(new Error("timeout exceeded when trying to connect"), { code: "ETIMEDOUT" }),
    new AggregateError(
      [Object.assign(new Error("connect ECONNREFUSED ::1:5432"), { code: "ECONNREFUSED" })],
      "Aggregate connection failure"
    )
  ];

  for (const dbErr of connectivityErrors) {
    const failingDb = {
      async query() {
        throw dbErr;
      }
    };

    const server = await startTestApp((app) => {
      app.use(
        "/api/auth",
        createAuthRouter({
          db: failingDb,
          rateLimiter: (_req, _res, next) => next()
        })
      );
    });

    try {
      const regRes = await fetch(`${server.baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "uat@example.com", password: "password123" })
      });
      const regBody = await regRes.json();
      assert.equal(regRes.status, 503);
      assert.equal(regBody.error, DB_UNAVAILABLE_USER_MESSAGE);

      const loginRes = await fetch(`${server.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "uat@example.com", password: "password123" })
      });
      const loginBody = await loginRes.json();
      assert.equal(loginRes.status, 503);
      assert.equal(loginBody.error, DB_UNAVAILABLE_USER_MESSAGE);
    } finally {
      await server.close();
    }
  }

  // Non-connectivity DB error still returns 500
  const genericErrorServer = await startTestApp((app) => {
    app.use(
      "/api/auth",
      createAuthRouter({
        db: {
          async query() {
            throw new Error("syntax error at or near SELECT");
          }
        },
        rateLimiter: (_req, _res, next) => next()
      })
    );
  });

  try {
    const regRes = await fetch(`${genericErrorServer.baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "uat@example.com", password: "password123" })
    });
    const regBody = await regRes.json();
    assert.equal(regRes.status, 500);
    assert.equal(regBody.error, "Failed to register user");
  } finally {
    await genericErrorServer.close();
  }
});

console.log(`SUCCESS: ${passed}/12 WCM-88 UAT blocker tests passed`);
