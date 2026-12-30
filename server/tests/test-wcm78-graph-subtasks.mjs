import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import express from "express";
import { Command, MemorySaver } from "@langchain/langgraph";

import { pool } from "../src/config/db.js";
import {
  LIVE_PROVIDER_MODELS,
  PREMIUM_PROVIDER_MODELS,
  recordProviderUsage,
  resolveUsageTier
} from "../src/config/models.js";
import {
  buildSpecialistSystemPrompt,
  createProjectGraph
} from "../src/agents/graph.js";
import { buildRetrievalMessages } from "../src/agents/specialists/retrievalAgent.js";
import {
  buildArchitectMessages,
  invokeArchitectAgent
} from "../src/agents/specialists/architectAgent.js";
import {
  createActionsRouter,
  isBillablePremiumSpan
} from "../src/api/routes/actions.js";
import {
  emitTraceSpan,
  withTraceSpanHandler
} from "../src/streaming/traceSpanBus.js";

// ---------------------------------------------------------------------------
// Minimal in-memory DB emulator for telemetry_logs + WCM-69/78 approval quota
// ---------------------------------------------------------------------------
function createInMemoryDb() {
  let state = {
    users: new Map(),
    usage: new Map(),
    sessions: new Map(),
    messages: [],
    pendingActions: new Map(),
    telemetry: []
  };

  function cloneState(src) {
    return {
      users: new Map(Array.from(src.users.entries(), ([k, v]) => [k, { ...v }])),
      usage: new Map(src.usage),
      sessions: new Map(Array.from(src.sessions.entries(), ([k, v]) => [k, { ...v }])),
      messages: src.messages.map((m) => ({ ...m })),
      pendingActions: new Map(
        Array.from(src.pendingActions.entries(), ([k, v]) => [k, { ...v }])
      ),
      telemetry: src.telemetry.map((t) => ({ ...t }))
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

    if (normalized.startsWith("INSERT INTO telemetry_logs")) {
      const entry = {
        id: randomUUID(),
        user_id: params[0],
        session_id: params[1],
        provider: params[2],
        agent_id: params[3],
        model_name: params[4],
        prompt_tokens: params[5],
        completion_tokens: params[6],
        total_tokens: params[7],
        latency_ms: params[8],
        ttft_ms: params[9],
        created_at: new Date().toISOString()
      };
      dbState.telemetry.push(entry);
      dirtyTables?.add("telemetry");
      return { rowCount: 1, rows: [entry] };
    }

    if (normalized.includes("FROM pending_actions pa JOIN sessions s")) {
      const [actionId, uid] = params;
      const action = dbState.pendingActions.get(actionId);
      if (!action || action.user_id !== uid) return { rowCount: 0, rows: [] };
      const session = dbState.sessions.get(action.session_id);
      if (!session || session.user_id !== uid) return { rowCount: 0, rows: [] };
      return { rowCount: 1, rows: [{ ...action }] };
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

    if (normalized.startsWith("INSERT INTO session_messages")) {
      dbState.messages.push({
        session_id: params[0],
        role: params[1],
        content: params[2],
        agent: params[3],
        metadata: JSON.parse(params[4])
      });
      dirtyTables?.add("messages");
      return { rowCount: 1, rows: [] };
    }

    if (normalized.startsWith("UPDATE sessions")) {
      dirtyTables?.add("sessions");
      return { rowCount: 1, rows: [] };
    }

    throw new Error(`Unhandled SQL in WCM-78 mock DB: ${normalized}`);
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

// Helper fake streaming model that invokes collectModelStream cleanly
function createFakeStreamingModel(replyText, promptTokens = 40, completionTokens = 60) {
  return {
    async *stream(messages) {
      yield {
        content: replyText,
        usage_metadata: {
          input_tokens: promptTokens,
          output_tokens: completionTokens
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

const prevMockAgents = process.env.MOCK_AGENTS;
process.env.MOCK_AGENTS = "true";

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS ${passed}: ${name}`);
}

let server;

try {
  // ---------------------------------------------------------------------------
  // 1. GraphState carries rationale and subtasks through supervisorNode & interrupt
  // ---------------------------------------------------------------------------
  await check("GraphState forwards rationale and subtasks into humanApprovalNode interrupt payload", async () => {
    const testGraph = createProjectGraph(new MemorySaver());
    const taskId = randomUUID();
    const config = { configurable: { thread_id: randomUUID() } };

    await testGraph.invoke(
      {
        taskId,
        prompt: "Search knowledge runbook.md and deploy Docker infrastructure"
      },
      config
    );

    const snapshot = await testGraph.getState(config);
    assert.equal(typeof snapshot.values.rationale, "string");
    assert.ok(snapshot.values.rationale.length > 10);
    assert.ok(Array.isArray(snapshot.values.subtasks));
    assert.equal(snapshot.values.subtasks.length, 2);

    const approvalTask = snapshot.tasks.find(
      (t) => t.name === "human_approval_node" && (t.interrupts?.length ?? 0) > 0
    );
    assert.ok(approvalTask, "Expected human_approval_node interrupt");

    const payload = approvalTask.interrupts[0].value;
    assert.equal(payload.taskId, taskId);
    assert.equal(payload.targetModel, "premium");
    assert.ok(Array.isArray(payload.steps) && payload.steps.length > 0);
    assert.equal(payload.message, "Approval required");
    assert.equal(payload.rationale, snapshot.values.rationale);
    assert.deepEqual(payload.subtasks, snapshot.values.subtasks);
  });

  // ---------------------------------------------------------------------------
  // 2. Single-domain path (subtasks: []) injects state.steps without altering routing
  // ---------------------------------------------------------------------------
  await check("Single-domain specialistNode injects numbered state.steps into SystemMessage", async () => {
    let capturedMessages = null;
    const singleGraph = createProjectGraph(new MemorySaver(), {
      router: async (prompt, taskId) => ({
        taskId,
        mode: "ESCALATE",
        targetModel: "premium",
        specialist: "database",
        steps: ["Inspect database indexes", "Generate safe migration SQL"],
        rationale: "Single-domain database task.",
        subtasks: []
      }),
      executeModel: async ({ tier, execute }) => {
        const fakeModel = {
          async *stream(messages) {
            capturedMessages = messages;
            yield { content: `DB_PLAN_OK (${tier})` };
          }
        };
        const res = await execute({ model: fakeModel });
        return {
          ...res,
          provider: "mock",
          modelName: "mock-model",
          tier
        };
      }
    });

    const config = { configurable: { thread_id: randomUUID() } };
    await singleGraph.invoke(
      { taskId: randomUUID(), prompt: "Optimize Postgres order queries" },
      config
    );
    const resumed = await singleGraph.invoke(
      new Command({ resume: { decision: "APPROVE" } }),
      config
    );

    assert.equal(resumed.status, "completed");
    assert.equal(resumed.specialist, "database");
    assert.deepEqual(resumed.subtaskResults, []);
    assert.equal(resumed.output, "DB_PLAN_OK (premium)");
    assert.ok(Array.isArray(capturedMessages) && capturedMessages.length >= 2);
    assert.ok(capturedMessages[0].content.includes("Planned execution steps:"));
    assert.ok(capturedMessages[0].content.includes("1. Inspect database indexes"));
    assert.ok(capturedMessages[0].content.includes("2. Generate safe migration SQL"));
  });

  await check("Single-domain retrieval & architect paths receive state.steps and keep backward-compatible signatures", async () => {
    let retrievalOpts = null;
    let architectOpts = null;

    const retGraph = createProjectGraph(new MemorySaver(), {
      router: async (_p, taskId) => ({
        taskId,
        mode: "DIRECT",
        targetModel: "free",
        specialist: "retrieval",
        steps: ["Locate KMS policy", "Summarize rotation interval"],
        rationale: "Single retrieval lookup.",
        subtasks: [{ task: "Only one item stays single-specialist", specialist: "retrieval", targetModel: "free" }]
      }),
      retrievalAgent: async (query, opts) => {
        retrievalOpts = { query, ...opts };
        return { answer: "KMS rotates every 90 days", sources: ["kms.txt"], rawChunks: [] };
      }
    });

    const retRes = await retGraph.invoke(
      { taskId: randomUUID(), prompt: "Check KMS policy" },
      { configurable: { thread_id: randomUUID() } }
    );
    assert.equal(retRes.specialist, "retrieval");
    assert.deepEqual(retRes.subtaskResults, []);
    assert.deepEqual(retrievalOpts.steps, ["Locate KMS policy", "Summarize rotation interval"]);

    const archGraph = createProjectGraph(new MemorySaver(), {
      router: async (_p, taskId) => ({
        taskId,
        mode: "DIRECT",
        targetModel: "premium",
        specialist: "architect",
        steps: ["Audit Multi-AZ", "Verify RTO/RPO"],
        rationale: "Single architect task.",
        subtasks: []
      }),
      architectAgent: async (prompt, opts) => {
        architectOpts = { prompt, ...opts };
        return { specialist: "architect", answer: "Multi-AZ verified", riskLevel: "HIGH", steps: opts.steps };
      }
    });

    const archRes = await archGraph.invoke(
      { taskId: randomUUID(), prompt: "Audit Aurora failover" },
      { configurable: { thread_id: randomUUID() } }
    );
    assert.equal(archRes.specialist, "architect");
    assert.deepEqual(architectOpts.steps, ["Audit Multi-AZ", "Verify RTO/RPO"]);

    // Verify actual message builders & backward-compatible default calls
    const retMsgs = buildRetrievalMessages("What is RTO?", "[Doc 1] RTO is 5m", ["Check runbook", "Cite file"]);
    assert.ok(retMsgs[1].content.includes("1. Check runbook\n2. Cite file"));
    const retMsgsNoSteps = buildRetrievalMessages("What is RTO?", "[Doc 1] RTO is 5m");
    assert.ok(!retMsgsNoSteps[1].content.includes("Planned execution steps:"));

    const archMsgs = buildArchitectMessages("Design VPC", ["Isolate subnets", "Add NAT failover"]);
    assert.ok(archMsgs[1].content.includes("1. Isolate subnets\n2. Add NAT failover"));
    const backwardArch = await invokeArchitectAgent("Legacy call with no options");
    assert.equal(backwardArch.specialist, "architect");
    assert.ok(Array.isArray(backwardArch.steps) && backwardArch.steps.length === 4);

    const sysNoSteps = buildSpecialistSystemPrompt("coding", []);
    assert.ok(!sysNoSteps.includes("Planned execution steps:"));
  });

  // ---------------------------------------------------------------------------
  // 3. Multi-subtask path (2-3 subtasks, capped at 3) sequential execution & Markdown merge
  // ---------------------------------------------------------------------------
  await check("Mock mode multi-subtask execution produces deterministic subtaskResults and merged Markdown", async () => {
    const mockCompoundGraph = createProjectGraph(new MemorySaver());
    const config = { configurable: { thread_id: randomUUID() } };

    await mockCompoundGraph.invoke(
      {
        taskId: randomUUID(),
        prompt: "Search knowledge runbook.md and deploy Docker infrastructure"
      },
      config
    );

    const resumed = await mockCompoundGraph.invoke(
      new Command({ resume: { decision: "APPROVE" } }),
      config
    );

    assert.equal(resumed.status, "completed");
    assert.equal(resumed.subtaskResults.length, 2);
    assert.ok(resumed.output.includes("### Subtask 1:"));
    assert.ok(resumed.output.includes("### Subtask 2:"));
    assert.ok(resumed.output.includes("MOCK SUBTASK 1"));
    assert.ok(resumed.output.includes("MOCK SUBTASK 2"));
    assert.equal(resumed.messages.at(-1)?.role, "assistant");
    assert.equal(resumed.messages.at(-1)?.content, resumed.output);
  });

  await check("Multi-subtask orchestrator executes sequentially across distinct specialists/tiers and caps at 3", async () => {
    const callOrder = [];

    const compoundGraph = createProjectGraph(new MemorySaver(), {
      router: async (_prompt, taskId) => ({
        taskId,
        mode: "ESCALATE",
        targetModel: "premium",
        specialist: "architect",
        steps: [
          "Fetch security policy",
          "Design service topology",
          "Implement auth middleware"
        ],
        rationale: "Spans retrieval, architecture, and coding domains.",
        subtasks: [
          { task: "Fetch security policy", specialist: "retrieval", targetModel: "free" },
          { task: "Design service topology", specialist: "architect", targetModel: "premium" },
          { task: "Implement auth middleware", specialist: "coding", targetModel: "premium" },
          { task: "Fourth overflow subtask must be dropped", specialist: "database", targetModel: "free" }
        ]
      }),
      retrievalAgent: async (_query, opts) => {
        callOrder.push(`retrieval:${opts.targetModel}`);
        return { answer: "Vault policy: mTLS required.", sources: ["sec.md"], rawChunks: [] };
      },
      architectAgent: async (_prompt, opts) => {
        callOrder.push(`architect:${opts.targetModel}`);
        return { specialist: "architect", answer: "Topology: Envoy + mTLS mesh.", riskLevel: "HIGH", steps: [] };
      },
      executeModel: async ({ tier, execute }) => {
        callOrder.push(`coding:${tier}`);
        const res = await execute({
          model: createFakeStreamingModel("Middleware: JWT + mTLS cert check.")
        });
        return {
          ...res,
          provider: "mock",
          modelName: "mock-model",
          tier
        };
      }
    });

    const config = { configurable: { thread_id: randomUUID() } };
    await compoundGraph.invoke(
      { taskId: randomUUID(), prompt: "Build mTLS architecture with policy lookup and middleware" },
      config
    );
    const completed = await compoundGraph.invoke(
      new Command({ resume: { decision: "APPROVE" } }),
      config
    );

    assert.equal(completed.status, "completed");
    assert.deepEqual(callOrder, [
      "retrieval:free",
      "architect:premium",
      "coding:premium"
    ]);
    assert.equal(completed.subtaskResults.length, 3);
    assert.deepEqual(
      completed.subtaskResults.map(({ index, specialist, targetModel }) => ({
        index,
        specialist,
        targetModel
      })),
      [
        { index: 0, specialist: "retrieval", targetModel: "free" },
        { index: 1, specialist: "architect", targetModel: "premium" },
        { index: 2, specialist: "coding", targetModel: "premium" }
      ]
    );
    assert.ok(completed.output.includes("### Subtask 1: Fetch security policy (`retrieval` · `free`)"));
    assert.ok(completed.output.includes("Vault policy: mTLS required."));
    assert.ok(completed.output.includes("### Subtask 2: Design service topology (`architect` · `premium`)"));
    assert.ok(completed.output.includes("Topology: Envoy + mTLS mesh."));
    assert.ok(completed.output.includes("### Subtask 3: Implement auth middleware (`coding` · `premium`)"));
    assert.ok(!completed.output.includes("Fourth overflow subtask"));
  });

  // ---------------------------------------------------------------------------
  // 4. DOWNGRADE forces all subtasks to "free"
  // ---------------------------------------------------------------------------
  await check("DOWNGRADE overrides every subtask targetModel to free", async () => {
    const observedTiers = [];

    const downgradeGraph = createProjectGraph(new MemorySaver(), {
      router: async (_prompt, taskId) => ({
        taskId,
        mode: "ESCALATE",
        targetModel: "premium",
        specialist: "architect",
        steps: ["Design HA topology", "Implement failover script"],
        rationale: "Multi-domain premium request.",
        subtasks: [
          { task: "Design HA topology", specialist: "architect", targetModel: "premium" },
          { task: "Implement failover script", specialist: "infrastructure", targetModel: "premium" }
        ]
      }),
      architectAgent: async (_prompt, opts) => {
        observedTiers.push(`architect:${opts.targetModel}`);
        return { specialist: "architect", answer: "Free-tier HA summary", riskLevel: "HIGH", steps: [] };
      },
      executeModel: async ({ tier, execute }) => {
        observedTiers.push(`infrastructure:${tier}`);
        const res = await execute({
          model: createFakeStreamingModel("Free-tier failover script")
        });
        return { ...res, provider: "mock", modelName: "mock-model", tier };
      }
    });

    const config = { configurable: { thread_id: randomUUID() } };
    await downgradeGraph.invoke(
      { taskId: randomUUID(), prompt: "Design HA topology and failover script" },
      config
    );
    const downgraded = await downgradeGraph.invoke(
      new Command({ resume: { decision: "DOWNGRADE" } }),
      config
    );

    assert.equal(downgraded.status, "completed");
    assert.equal(downgraded.targetModel, "free");
    assert.deepEqual(observedTiers, ["architect:free", "infrastructure:free"]);
    assert.ok(downgraded.subtaskResults.every((item) => item.targetModel === "free"));
    assert.ok(downgraded.output.includes("(`architect` · `free`)"));
    assert.ok(downgraded.output.includes("(`infrastructure` · `free`)"));
  });

  // ---------------------------------------------------------------------------
  // 5. AbortSignal aborts cleanly before and between subtasks
  // ---------------------------------------------------------------------------
  await check("AbortSignal aborts cleanly before first subtask and between subtasks", async () => {
    let executedSubtasks = 0;
    const midAbortController = new AbortController();
    let forwardedSignal = null;

    const abortableGraph = createProjectGraph(new MemorySaver(), {
      router: async (_prompt, taskId) => ({
        taskId,
        mode: "DIRECT",
        targetModel: "free",
        specialist: "retrieval",
        steps: ["Step 1", "Step 2"],
        rationale: "Abort test",
        subtasks: [
          { task: "Subtask 1", specialist: "retrieval", targetModel: "free" },
          { task: "Subtask 2", specialist: "architect", targetModel: "free" }
        ]
      }),
      retrievalAgent: async (_query, opts) => {
        executedSubtasks += 1;
        forwardedSignal = opts.signal;
        midAbortController.abort(new Error("USER_CANCELLED_BETWEEN_SUBTASKS"));
        return { answer: "First finished right as abort fired", sources: [], rawChunks: [] };
      },
      architectAgent: async () => {
        executedSubtasks += 1;
        return { specialist: "architect", answer: "Should never run", riskLevel: "HIGH", steps: [] };
      }
    });

    // 5a. Pre-aborted signal prevents any node/subtask execution
    const preAborted = new AbortController();
    preAborted.abort(new Error("PRE_ABORTED"));
    await assert.rejects(
      () =>
        abortableGraph.invoke(
          { taskId: randomUUID(), prompt: "Pre-aborted compound prompt" },
          { configurable: { thread_id: randomUUID() }, signal: preAborted.signal }
        ),
      /PRE_ABORTED/
    );
    assert.equal(executedSubtasks, 0);

    // 5b. Abort during subtask 1 halts immediately before subtask 2 starts
    await assert.rejects(
      () =>
        abortableGraph.invoke(
          { taskId: randomUUID(), prompt: "Abort between subtasks" },
          { configurable: { thread_id: randomUUID() }, signal: midAbortController.signal }
        ),
      /USER_CANCELLED_BETWEEN_SUBTASKS/
    );
    assert.equal(executedSubtasks, 1);
    assert.ok(forwardedSignal instanceof AbortSignal);
    assert.equal(forwardedSignal.aborted, true);
    assert.equal(forwardedSignal.reason, midAbortController.signal.reason);
  });

  // ---------------------------------------------------------------------------
  // 6. Mixed-tier quota reconciliation counts only premium spans (0 on DOWNGRADE)
  // ---------------------------------------------------------------------------
  await check("recordProviderUsage tags emitted trace spans with resolved free/premium tier", async () => {
    const uid = randomUUID();
    const sid = randomUUID();
    const spans = [];

    await withTraceSpanHandler(
      (span) => spans.push(span),
      async () => {
        await recordProviderUsage({
          response: { usage_metadata: { input_tokens: 50, output_tokens: 30 } },
          provider: "gemini",
          modelName: LIVE_PROVIDER_MODELS.gemini,
          tier: "free",
          userId: uid,
          sessionId: sid,
          agentId: "retrieval",
          latencyMs: 120,
          ttftMs: 40
        });
        await recordProviderUsage({
          response: { usage_metadata: { input_tokens: 100, output_tokens: 90 } },
          provider: "gemini",
          modelName: PREMIUM_PROVIDER_MODELS.gemini,
          tier: "premium",
          userId: uid,
          sessionId: sid,
          agentId: "architect",
          latencyMs: 250,
          ttftMs: 70
        });
      }
    );

    assert.equal(spans.length, 2);
    assert.equal(spans[0].tier, "free");
    assert.equal(spans[0].totalTokens, 80);
    assert.equal(spans[1].tier, "premium");
    assert.equal(spans[1].totalTokens, 190);

    assert.equal(resolveUsageTier({ modelName: LIVE_PROVIDER_MODELS.groq }), "free");
    assert.equal(resolveUsageTier({ modelName: PREMIUM_PROVIDER_MODELS.groq }), "premium");
    assert.equal(
      isBillablePremiumSpan({ totalTokens: 150, tier: "free" }, { decision: "APPROVE", effectiveTier: "premium" }),
      false
    );
    assert.equal(
      isBillablePremiumSpan({ totalTokens: 210, tier: "premium" }, { decision: "APPROVE", effectiveTier: "premium" }),
      true
    );
    assert.equal(
      isBillablePremiumSpan({ totalTokens: 210, tier: "premium" }, { decision: "DOWNGRADE", effectiveTier: "free" }),
      false
    );
  });

  await check("Actions router reconciles ONLY premium subtask spans on APPROVE and 0 tokens on DOWNGRADE", async () => {
    const userId = randomUUID();
    mockDb.state.users.set(userId, { id: userId, daily_token_limit: 5000 });

    let spanMode = "mixed_live_usage";

    const mixedGraph = createProjectGraph(new MemorySaver(), {
      router: async (_prompt, taskId) => ({
        taskId,
        mode: "ESCALATE",
        targetModel: "premium",
        specialist: "architect",
        steps: ["Retrieve runbook context", "Synthesize production failover plan"],
        rationale: "Compound retrieval (free) + architecture (premium) workflow.",
        subtasks: [
          { task: "Retrieve runbook context", specialist: "retrieval", targetModel: "free" },
          { task: "Synthesize production failover plan", specialist: "architect", targetModel: "premium" }
        ]
      }),
      retrievalAgent: async (_query, opts) => {
        if (spanMode === "mixed_live_usage" || spanMode === "all_free_spans") {
          await recordProviderUsage({
            response: { usage_metadata: { input_tokens: 100, output_tokens: 60 } },
            provider: "gemini",
            modelName: resolveUsageTier({ tier: opts.targetModel }) === "premium"
              ? PREMIUM_PROVIDER_MODELS.gemini
              : LIVE_PROVIDER_MODELS.gemini,
            tier: opts.targetModel,
            userId: opts.userId,
            sessionId: opts.sessionId,
            agentId: "retrieval",
            latencyMs: 90,
            ttftMs: 25
          });
        } else if (spanMode === "model_inferred_only") {
          emitTraceSpan({
            agent: "retrieval",
            provider: "groq",
            modelName: LIVE_PROVIDER_MODELS.groq,
            totalTokens: 140
          });
        }
        return { answer: "Runbook R-12 loaded.", sources: ["r12.md"], rawChunks: [] };
      },
      architectAgent: async (_prompt, opts) => {
        if (spanMode === "mixed_live_usage") {
          const isPrem = opts.targetModel === "premium";
          await recordProviderUsage({
            response: { usage_metadata: { input_tokens: 130, output_tokens: 80 } },
            provider: "gemini",
            modelName: isPrem
              ? PREMIUM_PROVIDER_MODELS.gemini
              : LIVE_PROVIDER_MODELS.gemini,
            tier: opts.targetModel,
            userId: opts.userId,
            sessionId: opts.taskId,
            agentId: "architect",
            latencyMs: 200,
            ttftMs: 60
          });
        } else if (spanMode === "model_inferred_only") {
          emitTraceSpan({
            agent: "architect",
            provider: "groq",
            modelName: PREMIUM_PROVIDER_MODELS.groq,
            totalTokens: 190
          });
        } else if (spanMode === "all_free_spans") {
          emitTraceSpan({
            agent: "architect",
            provider: "gemini",
            modelName: LIVE_PROVIDER_MODELS.gemini,
            tier: "free",
            totalTokens: 95
          });
        }
        return { specialist: "architect", answer: "Zero-downtime cutover approved.", riskLevel: "HIGH", steps: [] };
      }
    });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { sub: userId };
      next();
    });
    app.use(
      "/api/chat/actions",
      createActionsRouter({ getGraph: async () => mixedGraph })
    );

    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    async function seedCompoundAction(estimatedTokens = 500) {
      const sessionId = randomUUID();
      const actionId = randomUUID();
      mockDb.state.sessions.set(sessionId, {
        id: sessionId,
        user_id: userId,
        title: "WCM-78 Mixed Quota Session"
      });
      await mixedGraph.invoke(
        {
          taskId: sessionId,
          userId,
          prompt: "Search runbook and design failover architecture"
        },
        { configurable: { thread_id: sessionId } }
      );
      mockDb.state.pendingActions.set(actionId, {
        id: actionId,
        user_id: userId,
        session_id: sessionId,
        status: "PENDING",
        expires_at: new Date(Date.now() + 600000).toISOString(),
        action_payload: {
          prompt: "Search runbook and design failover architecture",
          targetModel: "premium"
        },
        estimated_tokens: estimatedTokens
      });
      return { sessionId, actionId };
    }

    // 6a. Mixed-tier APPROVE: 160 free tokens + 210 premium tokens => reconciles to 210 (not 370)
    spanMode = "mixed_live_usage";
    const mixedApprove = await seedCompoundAction(500);
    const resp1 = await fetch(`${base}/api/chat/actions/${mixedApprove.actionId}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "APPROVE" })
    });
    const body1 = await resp1.json();
    assert.equal(resp1.status, 200);
    assert.equal(body1.status, "completed");
    assert.equal(body1.subtaskResults?.length, 2);
    assert.equal(body1.modelSpans?.length, 2);
    assert.equal(body1.modelSpans[0].tier, "free");
    assert.equal(body1.modelSpans[1].tier, "premium");
    assert.equal(mockDb.getTotalUsage(userId), 210);

    // 6b. Mixed-tier APPROVE inferred purely from modelName (140 free + 190 premium => +190 = 400)
    spanMode = "model_inferred_only";
    const inferredApprove = await seedCompoundAction(500);
    const resp2 = await fetch(`${base}/api/chat/actions/${inferredApprove.actionId}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "APPROVE" })
    });
    assert.equal(resp2.status, 200);
    assert.equal(mockDb.getTotalUsage(userId), 210 + 190);

    // 6c. DOWNGRADE on mixed-tier turn: forces all subtasks to free and reconciles 0 premium tokens
    spanMode = "mixed_live_usage";
    const downgradedAction = await seedCompoundAction(500);
    const resp3 = await fetch(`${base}/api/chat/actions/${downgradedAction.actionId}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "DOWNGRADE" })
    });
    const body3 = await resp3.json();
    assert.equal(resp3.status, 200);
    assert.equal(body3.targetModel, "free");
    assert.ok(body3.subtaskResults.every((s) => s.targetModel === "free"));
    assert.equal(mockDb.getTotalUsage(userId), 400);

    // 6d. APPROVE where all emitted spans are free-tier refunds full reservation (+0 = 400)
    spanMode = "all_free_spans";
    const allFreeApprove = await seedCompoundAction(500);
    const resp4 = await fetch(`${base}/api/chat/actions/${allFreeApprove.actionId}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "APPROVE" })
    });
    assert.equal(resp4.status, 200);
    assert.equal(mockDb.getTotalUsage(userId), 400);
  });

  console.log(`\nSUCCESS: ${passed}/${passed} WCM-78 graph subtask & quota reconciliation tests PASSED`);
} catch (error) {
  console.error("FAIL:", error);
  process.exitCode = 1;
} finally {
  if (server) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
  if (prevMockAgents === undefined) delete process.env.MOCK_AGENTS;
  else process.env.MOCK_AGENTS = prevMockAgents;
  pool.query = originalPoolQuery;
  pool.connect = originalPoolConnect;
}
