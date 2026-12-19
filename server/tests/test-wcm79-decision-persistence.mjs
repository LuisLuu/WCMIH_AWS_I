import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import express from "express";
import { MemorySaver } from "@langchain/langgraph";

import { pool } from "../src/config/db.js";
import { createProjectGraph } from "../src/agents/graph.js";
import { runGraphStream } from "../src/streaming/streamService.js";
import { createStreamRouter } from "../src/api/routes/stream.js";
import { createActionsRouter } from "../src/api/routes/actions.js";
import { createSessionsRouter } from "../src/api/routes/sessions.js";
import { emitTraceSpan } from "../src/streaming/traceSpanBus.js";

function parseSSEEvents(rawText) {
  const blocks = rawText.split(/\n\n+/).filter((b) => b.trim());
  const parsed = [];
  for (const block of blocks) {
    let event = null;
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) {
        event = line.slice("event:".length).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trim());
      }
    }
    if (event) {
      const dataStr = dataLines.join("\n");
      parsed.push({
        event,
        data: dataStr ? JSON.parse(dataStr) : null
      });
    }
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Stateful in-memory DB supporting stream.js, actions.js, sessions.js, quota
// ---------------------------------------------------------------------------
function createInMemoryDb() {
  let state = {
    users: new Map(),
    usage: new Map(),
    sessions: new Map(),
    messages: [],
    pendingActions: new Map()
  };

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

  async function executeSql(dbState, sql, params = [], dirtyTables = null) {
    const normalized = sql.replace(/\s+/g, " ").trim();

    if (normalized.startsWith("SELECT daily_token_limit FROM users WHERE id = $1")) {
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
      dbState.usage.set(key, (dbState.usage.get(key) || 0) + Number(tokens));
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
      const now = new Date().toISOString();
      const existing = dbState.sessions.get(id);
      if (!existing) {
        dbState.sessions.set(id, {
          id,
          user_id: uid,
          title,
          workspace_type: "CHAT",
          created_at: now,
          updated_at: now
        });
      } else {
        existing.updated_at = now;
      }
      dirtyTables?.add("sessions");
      return { rowCount: 1, rows: [dbState.sessions.get(id)] };
    }

    if (normalized.startsWith("SELECT id, title FROM sessions") || normalized.startsWith("SELECT id, title, workspace_type")) {
      const [id, uid] = params;
      const session = dbState.sessions.get(id);
      if (!session || session.user_id !== uid) return { rowCount: 0, rows: [] };
      return { rowCount: 1, rows: [{ ...session }] };
    }

    if (normalized.startsWith("UPDATE sessions")) {
      dirtyTables?.add("sessions");
      return { rowCount: 1, rows: [] };
    }

    if (normalized.startsWith("INSERT INTO session_messages")) {
      const [sessionId, role, content, agent, metadataJson] = params;
      const row = {
        id: randomUUID(),
        session_id: sessionId,
        role,
        content,
        agent,
        metadata: typeof metadataJson === "string" ? JSON.parse(metadataJson) : (metadataJson || {}),
        created_at: new Date().toISOString()
      };
      dbState.messages.push(row);
      dirtyTables?.add("messages");
      return { rowCount: 1, rows: [row] };
    }

    if (normalized.includes("FROM session_messages")) {
      const [sessionId] = params;
      const rows = dbState.messages
        .filter((m) => m.session_id === sessionId)
        .map((m) => ({ ...m }));
      return { rowCount: rows.length, rows };
    }

    if (normalized.startsWith("INSERT INTO pending_actions")) {
      const [userId, sessionId, actionType, targetAgent, payloadJson, supervisorStateJson, estimatedTokens] = params;
      const id = randomUUID();
      const now = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 600000).toISOString();
      const record = {
        id,
        user_id: userId,
        session_id: sessionId,
        action_type: actionType,
        target_agent: targetAgent,
        status: "PENDING",
        action_payload: typeof payloadJson === "string" ? JSON.parse(payloadJson) : payloadJson,
        supervisor_state: typeof supervisorStateJson === "string" ? JSON.parse(supervisorStateJson) : supervisorStateJson,
        estimated_tokens: estimatedTokens,
        expires_at: expiresAt,
        created_at: now
      };
      dbState.pendingActions.set(id, record);
      dirtyTables?.add("pendingActions");
      return {
        rowCount: 1,
        rows: [{ id, session_id: sessionId, expires_at: expiresAt }]
      };
    }

    if (normalized.includes("FROM pending_actions pa JOIN sessions s")) {
      const [actionId, uid] = params;
      const action = dbState.pendingActions.get(actionId);
      if (!action || action.user_id !== uid) return { rowCount: 0, rows: [] };
      const session = dbState.sessions.get(action.session_id);
      if (!session || session.user_id !== uid) return { rowCount: 0, rows: [] };
      return { rowCount: 1, rows: [{ ...action }] };
    }

    if (normalized.includes("FROM pending_actions")) {
      const [sessionId, uid] = params;
      const rows = Array.from(dbState.pendingActions.values())
        .filter(
          (a) =>
            a.session_id === sessionId &&
            a.user_id === uid &&
            a.status === "PENDING" &&
            new Date(a.expires_at).getTime() > Date.now()
        )
        .map((a) => ({ ...a }));
      return { rowCount: rows.length, rows };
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

    throw new Error(`Unhandled SQL in WCM-79 mock DB: ${normalized}`);
  }

  return {
    get state() {
      return state;
    },
    async query(sql, params) {
      return executeSql(state, sql, params);
    },
    async connect() {
      let inTx = false;
      let txState = null;
      let dirtyTables = null;
      return {
        async query(sql, params) {
          const upper = sql.trim().toUpperCase();
          if (upper === "BEGIN") {
            inTx = true;
            txState = cloneState(state);
            dirtyTables = new Set();
            return { rowCount: 0, rows: [] };
          }
          if (upper === "COMMIT") {
            if (inTx && txState && dirtyTables) {
              for (const table of dirtyTables) {
                state[table] = txState[table];
              }
            }
            inTx = false;
            txState = null;
            dirtyTables = null;
            return { rowCount: 0, rows: [] };
          }
          if (upper === "ROLLBACK") {
            inTx = false;
            txState = null;
            dirtyTables = null;
            return { rowCount: 0, rows: [] };
          }
          return executeSql(inTx ? txState : state, sql, params, dirtyTables);
        },
        release() {}
      };
    }
  };
}

const originalPoolQuery = pool.query.bind(pool);
const originalPoolConnect = pool.connect.bind(pool);
const prevMockAgents = process.env.MOCK_AGENTS;
const prevMockGraph = process.env.WCM39_MOCK_GRAPH;

process.env.MOCK_AGENTS = "true";
delete process.env.WCM39_MOCK_GRAPH;

const mockDb = createInMemoryDb();
pool.query = mockDb.query.bind(mockDb);
pool.connect = mockDb.connect.bind(mockDb);

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS ${passed}: ${name}`);
}

let server;

try {
  // ---------------------------------------------------------------------------
  // 1. Direct unit check of runGraphStream: orchestrator_decision + approval fallback
  // ---------------------------------------------------------------------------
  await check("runGraphStream emits orchestrator_decision right after supervisor_node on DIRECT turns", async () => {
    const graph = createProjectGraph(new MemorySaver());
    const emitted = [];

    const result = await runGraphStream({
      graph,
      prompt: "Hello Project V",
      userId: randomUUID(),
      threadId: randomUUID(),
      send: async (event, data) => {
        emitted.push({ event, data });
      }
    });

    assert.equal(result.status, "completed");
    const decisionIdx = emitted.findIndex((e) => e.event === "orchestrator_decision");
    const tokenIdx = emitted.findIndex((e) => e.event === "token");
    assert.ok(decisionIdx >= 0, "Expected orchestrator_decision SSE event on DIRECT turn");
    assert.ok(tokenIdx > decisionIdx, "Expected orchestrator_decision before specialist token");

    const decision = emitted[decisionIdx].data;
    assert.equal(decision.mode, "DIRECT");
    assert.equal(decision.specialist, "general");
    assert.equal(typeof decision.targetModel, "string");
    assert.equal(typeof decision.rationale, "string");
    assert.ok(decision.rationale.length > 0);
    assert.deepEqual(decision.steps, []);
    assert.deepEqual(decision.subtasks, []);
    assert.deepEqual(result.orchestratorDecision, decision);
  });

  await check("runGraphStream approval_required falls back to graph rationale & subtasks if onApprovalRequired omits them", async () => {
    const graph = createProjectGraph(new MemorySaver());
    const emitted = [];
    const threadId = randomUUID();

    const result = await runGraphStream({
      graph,
      prompt: "Search knowledge runbook.md and deploy Docker infrastructure",
      userId: randomUUID(),
      threadId,
      send: async (event, data) => {
        emitted.push({ event, data });
      },
      // Mocked callback intentionally omits rationale & subtasks
      onApprovalRequired: async ({ specialist, targetModel, steps }) => ({
        actionId: "mock-action-id",
        specialist,
        targetModel,
        steps
      })
    });

    assert.equal(result.status, "awaiting_approval");
    const decisionEvent = emitted.find((e) => e.event === "orchestrator_decision");
    const approvalEvent = emitted.find((e) => e.event === "approval_required");

    assert.ok(decisionEvent, "Expected orchestrator_decision on ESCALATE turn");
    assert.ok(approvalEvent, "Expected approval_required on ESCALATE turn");
    assert.equal(decisionEvent.data.mode, "ESCALATE");
    assert.equal(decisionEvent.data.subtasks.length, 2);

    assert.equal(approvalEvent.data.threadId, threadId);
    assert.equal(approvalEvent.data.status, "awaiting_approval");
    assert.equal(approvalEvent.data.actionId, "mock-action-id");
    assert.equal(approvalEvent.data.rationale, decisionEvent.data.rationale);
    assert.deepEqual(approvalEvent.data.subtasks, decisionEvent.data.subtasks);
  });

  // ---------------------------------------------------------------------------
  // 2. Full HTTP integration across /api/chat/stream, /api/chat/actions, /api/sessions
  // ---------------------------------------------------------------------------
  const userId = randomUUID();
  mockDb.state.users.set(userId, { id: userId, daily_token_limit: 5000 });

  const realGraph = createProjectGraph(new MemorySaver());
  let emitSyntheticSpanOnDirect = false;

  const wrappedGraph = {
    async *streamEvents(input, config) {
      if (emitSyntheticSpanOnDirect) {
        emitTraceSpan({
          agent: "general",
          provider: "gemini",
          modelName: "gemini-3.5-flash-lite",
          tier: "free",
          promptTokens: 25,
          completionTokens: 35,
          totalTokens: 60
        });
      }
      yield* realGraph.streamEvents(input, config);
    },
    async getState(config) {
      return realGraph.getState(config);
    },
    async invoke(input, config) {
      return realGraph.invoke(input, config);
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
      getGraphRuntime: async () => ({ graph: wrappedGraph })
    })
  );
  app.use(
    "/api/chat/actions",
    createActionsRouter({
      getGraph: async () => wrappedGraph
    })
  );
  app.use(
    "/api/sessions",
    createSessionsRouter({
      db: pool,
      loadGraphRuntime: async () => ({
        graph: wrappedGraph,
        checkpointer: { async deleteThread() {} }
      })
    })
  );

  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  await check("DIRECT stream emits orchestrator_decision and persists it in session_messages.metadata with existing fields", async () => {
    emitSyntheticSpanOnDirect = true;
    const resp = await fetch(`${base}/api/chat/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Hello Project V" })
    });
    emitSyntheticSpanOnDirect = false;

    assert.equal(resp.status, 200);
    const rawSse = await resp.text();
    const events = parseSSEEvents(rawSse);

    const ready = events.find((e) => e.event === "ready");
    const decisionEvt = events.find((e) => e.event === "orchestrator_decision");
    const doneEvt = events.find((e) => e.event === "done");

    assert.ok(ready?.data?.sessionId);
    assert.ok(decisionEvt, "Expected orchestrator_decision SSE event in HTTP stream");
    assert.equal(decisionEvt.data.mode, "DIRECT");
    assert.equal(decisionEvt.data.specialist, "general");
    assert.ok(typeof decisionEvt.data.rationale === "string" && decisionEvt.data.rationale.length > 0);
    assert.deepEqual(decisionEvt.data.steps, []);
    assert.deepEqual(decisionEvt.data.subtasks, []);
    assert.equal(doneEvt?.data?.status, "completed");

    // Reload via GET /api/sessions/:id
    const reloadResp = await fetch(`${base}/api/sessions/${ready.data.sessionId}`);
    assert.equal(reloadResp.status, 200);
    const reloaded = await reloadResp.json();

    assert.equal(reloaded.messages.length, 2);
    const assistantMsg = reloaded.messages[1];
    assert.equal(assistantMsg.role, "assistant");
    assert.ok(assistantMsg.content.includes("Hello Project V"));
    assert.ok(typeof assistantMsg.createdAt === "string");
    assert.deepEqual(assistantMsg.metadata.orchestratorDecision, decisionEvt.data);
    assert.equal(assistantMsg.metadata.modelSpan?.totalTokens, 60);
    assert.equal(assistantMsg.metadata.modelSpans?.length, 1);
    assert.equal(typeof assistantMsg.metadata.latencyMs, "number");
  });

  await check("ESCALATE stream emits orchestrator_decision & enriched approval_required and hydrates pendingApproval on reload", async () => {
    const resp = await fetch(`${base}/api/chat/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Search knowledge runbook.md and deploy Docker infrastructure"
      })
    });
    assert.equal(resp.status, 200);
    const events = parseSSEEvents(await resp.text());

    const ready = events.find((e) => e.event === "ready");
    const decisionEvt = events.find((e) => e.event === "orchestrator_decision");
    const approvalEvt = events.find((e) => e.event === "approval_required");

    assert.ok(decisionEvt, "Expected orchestrator_decision SSE on ESCALATE");
    assert.ok(approvalEvt, "Expected approval_required SSE on ESCALATE");
    assert.equal(decisionEvt.data.mode, "ESCALATE");
    assert.equal(decisionEvt.data.subtasks.length, 2);

    // Existing approval_required keys + new rationale & subtasks
    assert.ok(approvalEvt.data.actionId);
    assert.equal(approvalEvt.data.sessionId, ready.data.sessionId);
    assert.equal(approvalEvt.data.threadId, ready.data.sessionId);
    assert.equal(approvalEvt.data.status, "awaiting_approval");
    assert.equal(approvalEvt.data.targetModel, "premium");
    assert.ok(Array.isArray(approvalEvt.data.steps) && approvalEvt.data.steps.length === 2);
    assert.equal(approvalEvt.data.rationale, decisionEvt.data.rationale);
    assert.deepEqual(approvalEvt.data.subtasks, decisionEvt.data.subtasks);

    // Reload session BEFORE /decide -> pendingApproval hydration (WCM-75 + WCM-79)
    const reloadResp = await fetch(`${base}/api/sessions/${ready.data.sessionId}`);
    assert.equal(reloadResp.status, 200);
    const reloaded = await reloadResp.json();

    assert.ok(reloaded.pendingApproval);
    assert.equal(reloaded.pendingApproval.actionId, approvalEvt.data.actionId);
    assert.equal(reloaded.pendingApproval.sessionId, ready.data.sessionId);
    assert.equal(reloaded.pendingApproval.threadId, ready.data.sessionId);
    assert.equal(reloaded.pendingApproval.actionType, "ESCALATED_EXECUTION");
    assert.equal(reloaded.pendingApproval.specialist, approvalEvt.data.specialist);
    assert.equal(reloaded.pendingApproval.targetModel, "premium");
    assert.deepEqual(reloaded.pendingApproval.steps, approvalEvt.data.steps);
    assert.equal(reloaded.pendingApproval.status, "awaiting_approval");
    assert.equal(reloaded.pendingApproval.rationale, decisionEvt.data.rationale);
    assert.deepEqual(reloaded.pendingApproval.subtasks, decisionEvt.data.subtasks);

    // Now APPROVE via /decide and verify persisted metadata + session reload
    const decideResp = await fetch(`${base}/api/chat/actions/${approvalEvt.data.actionId}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "APPROVE" })
    });
    assert.equal(decideResp.status, 200);
    const decided = await decideResp.json();

    assert.equal(decided.status, "completed");
    assert.equal(decided.orchestratorDecision?.mode, "ESCALATE");
    assert.equal(decided.orchestratorDecision?.decision, "APPROVE");
    assert.equal(decided.orchestratorDecision?.rationale, decisionEvt.data.rationale);
    assert.deepEqual(decided.orchestratorDecision?.steps, decisionEvt.data.steps);
    assert.deepEqual(decided.orchestratorDecision?.subtasks, decisionEvt.data.subtasks);
    assert.equal(decided.subtaskResults?.length, 2);

    const afterReloadResp = await fetch(`${base}/api/sessions/${ready.data.sessionId}`);
    assert.equal(afterReloadResp.status, 200);
    const afterReload = await afterReloadResp.json();

    assert.equal(afterReload.pendingApproval, null);
    const resolvedMsg = afterReload.messages.at(-1);
    assert.equal(resolvedMsg.role, "assistant");
    assert.ok(typeof resolvedMsg.createdAt === "string");
    assert.equal(resolvedMsg.metadata.actionId, approvalEvt.data.actionId);
    assert.equal(resolvedMsg.metadata.decision, "APPROVE");
    assert.deepEqual(resolvedMsg.metadata.orchestratorDecision, decided.orchestratorDecision);
    assert.deepEqual(resolvedMsg.metadata.subtaskResults, decided.subtaskResults);
  });

  await check("/decide DOWNGRADE records effective targetModel 'free' inside orchestratorDecision and persists subtaskResults", async () => {
    const streamResp = await fetch(`${base}/api/chat/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Search knowledge runbook.md and deploy Docker infrastructure"
      })
    });
    const events = parseSSEEvents(await streamResp.text());
    const sessionId = events.find((e) => e.event === "ready").data.sessionId;
    const actionId = events.find((e) => e.event === "approval_required").data.actionId;

    const decideResp = await fetch(`${base}/api/chat/actions/${actionId}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "DOWNGRADE" })
    });
    assert.equal(decideResp.status, 200);
    const decided = await decideResp.json();

    assert.equal(decided.status, "completed");
    assert.equal(decided.targetModel, "free");
    assert.equal(decided.orchestratorDecision.mode, "ESCALATE");
    assert.equal(decided.orchestratorDecision.decision, "DOWNGRADE");
    assert.equal(decided.orchestratorDecision.targetModel, "free");
    assert.equal(decided.subtaskResults?.length, 2);
    assert.ok(decided.subtaskResults.every((r) => r.targetModel === "free"));

    const reload = await (await fetch(`${base}/api/sessions/${sessionId}`)).json();
    const msg = reload.messages.at(-1);
    assert.equal(msg.role, "assistant");
    assert.equal(msg.metadata.orchestratorDecision.mode, "ESCALATE");
    assert.equal(msg.metadata.orchestratorDecision.decision, "DOWNGRADE");
    assert.equal(msg.metadata.orchestratorDecision.targetModel, "free");
    assert.equal(msg.metadata.subtaskResults.length, 2);
  });

  await check("/decide REJECT guards optional mock-DB columns and persists orchestratorDecision cleanly", async () => {
    const streamResp = await fetch(`${base}/api/chat/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Search knowledge runbook.md and deploy Docker infrastructure"
      })
    });
    const events = parseSSEEvents(await streamResp.text());
    const sessionId = events.find((e) => e.event === "ready").data.sessionId;
    const actionId = events.find((e) => e.event === "approval_required").data.actionId;

    // Simulate legacy/minimal mock DB row omitting target_agent & supervisor_state
    const storedAction = mockDb.state.pendingActions.get(actionId);
    delete storedAction.target_agent;
    delete storedAction.supervisor_state;

    const decideResp = await fetch(`${base}/api/chat/actions/${actionId}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "REJECT" })
    });
    assert.equal(decideResp.status, 200);
    const decided = await decideResp.json();

    assert.equal(decided.status, "rejected");
    assert.equal(decided.orchestratorDecision.mode, "ESCALATE");
    assert.equal(decided.orchestratorDecision.decision, "REJECT");
    assert.equal(typeof decided.orchestratorDecision.rationale, "string");
    assert.equal(decided.orchestratorDecision.subtasks.length, 2);
    assert.equal(decided.subtaskResults, undefined);

    const reload = await (await fetch(`${base}/api/sessions/${sessionId}`)).json();
    const msg = reload.messages.at(-1);
    assert.equal(msg.role, "system");
    assert.equal(msg.metadata.orchestratorDecision.decision, "REJECT");
    assert.equal(msg.metadata.subtaskResults, undefined);
  });

  console.log(`\nSUCCESS: ${passed}/${passed} WCM-79 orchestrator decision SSE & persistence tests PASSED`);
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
  if (prevMockAgents === undefined) delete process.env.MOCK_AGENTS;
  else process.env.MOCK_AGENTS = prevMockAgents;
  if (prevMockGraph === undefined) delete process.env.WCM39_MOCK_GRAPH;
  else process.env.WCM39_MOCK_GRAPH = prevMockGraph;
}
