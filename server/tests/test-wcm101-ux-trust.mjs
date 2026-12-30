import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { MemorySaver } from "@langchain/langgraph";

import { pool } from "../src/config/db.js";
import {
  RETRIEVAL_SYSTEM_PROMPT,
  buildRagSources,
  buildRetrievalMessages,
  formatRetrievalContext,
  mergeRagSources,
  normalizeExcerpt
} from "../src/agents/specialists/retrievalAgent.js";
import {
  ARCHITECT_SYSTEM_PROMPT,
  TRUTHFUL_PLANNING_NOTE,
  buildArchitectMessages
} from "../src/agents/specialists/architectAgent.js";
import {
  buildSpecialistSystemPrompt,
  createProjectGraph,
  isPlanLikePrompt
} from "../src/agents/graph.js";
import { createStreamRouter } from "../src/api/routes/stream.js";
import { createActionsRouter } from "../src/api/routes/actions.js";
import { createSessionsRouter } from "../src/api/routes/sessions.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(serverRoot, "..");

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

    if (normalized.startsWith("SELECT file_name FROM document_memories")) {
      return { rowCount: 0, rows: [] };
    }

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

    if (
      normalized.startsWith("SELECT id, title FROM sessions") ||
      normalized.startsWith("SELECT id, title, workspace_type")
    ) {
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
        metadata:
          typeof metadataJson === "string"
            ? JSON.parse(metadataJson)
            : metadataJson || {},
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
      const [
        userId,
        sessionId,
        actionType,
        targetAgent,
        payloadJson,
        supervisorStateJson,
        estimatedTokens
      ] = params;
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
        action_payload:
          typeof payloadJson === "string" ? JSON.parse(payloadJson) : payloadJson,
        supervisor_state:
          typeof supervisorStateJson === "string"
            ? JSON.parse(supervisorStateJson)
            : supervisorStateJson,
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

    throw new Error(`Unhandled SQL in WCM-101 mock DB: ${normalized}`);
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
let total = 0;

async function test(name, fn) {
  total += 1;
  await fn();
  passed += 1;
  console.log(`PASS ${passed}: ${name}`);
}

let server;

try {
  // =========================================================================
  // 1. Real-Filename RAG Context Formatting & Citation System Prompt
  // =========================================================================

  await test("formatRetrievalContext labels chunks by real filename and never emits [Document N]", () => {
    const chunks = [
      {
        file_name: "README.md",
        source_type: "MARKDOWN",
        similarity: 0.9123,
        content_chunk: "Project V runs on Express, React, and PostgreSQL with pgvector."
      },
      {
        file_name: "README.md",
        source_type: "MARKDOWN",
        similarity: 0.8712,
        content_chunk: "Default local dev port is 3001 for the API and 5173 for Vite."
      },
      {
        file_name: "aws-runbook.pdf",
        source_type: "AWS_RUNBOOK",
        similarity: 0.8045,
        content_chunk: "Rotate KMS keys every 90 days and audit IAM policies."
      }
    ];

    const formatted = formatRetrievalContext(chunks);

    assert.equal(/\[Document\s+\d+\]/i.test(formatted), false);
    assert.ok(formatted.includes("[Source: README.md (excerpt 1 of 2)]"));
    assert.ok(formatted.includes("[Source: README.md (excerpt 2 of 2)]"));
    assert.ok(formatted.includes("[Source: aws-runbook.pdf]"));
    assert.ok(formatted.includes("File: README.md"));
    assert.ok(formatted.includes("File: aws-runbook.pdf"));

    assert.equal(
      formatRetrievalContext([]),
      "No relevant documents were found in the Knowledge Vault."
    );
  });

  await test("RETRIEVAL_SYSTEM_PROMPT instructs citing exact filenames and prohibits [Document 1]", () => {
    const msgs = buildRetrievalMessages("What port does Project V use?", "[Source: README.md]\nPort 3001");
    assert.equal(msgs[0].content, RETRIEVAL_SYSTEM_PROMPT);
    assert.match(RETRIEVAL_SYSTEM_PROMPT, /exact filename/i);
    assert.match(RETRIEVAL_SYSTEM_PROMPT, /\[README\.md\]/);
    assert.match(RETRIEVAL_SYSTEM_PROMPT, /never use generic labels like \[Document 1\]/i);
  });

  await test("buildRagSources deduplicates filenames, counts chunks, and caps/truncates excerpts cleanly", () => {
    const longParagraph = `   ${"Alpha beta gamma ".repeat(25)}\n\n   delta epsilon   `;
    const chunks = [
      { file_name: "README.md", content_chunk: "First   section\nwith   extra   spaces." },
      { file_name: "readme.md", content_chunk: longParagraph },
      { file_name: "README.md", content_chunk: "Third chunk should not exceed excerpt cap." },
      { file_name: "ops-policy.txt", content_chunk: "All production deploys require peer review." }
    ];

    const sources = buildRagSources(chunks);
    assert.equal(sources.length, 2);

    const readme = sources[0];
    assert.equal(readme.filename, "README.md");
    assert.equal(readme.chunkCount, 3);
    assert.equal(Array.isArray(readme.excerpts), true);
    assert.equal(readme.excerpts.length, 2);
    assert.equal(readme.excerpts[0], "First section with extra spaces.");
    assert.ok(readme.excerpts[1].length <= 180);
    assert.ok(readme.excerpts[1].endsWith("…"));

    const ops = sources[1];
    assert.equal(ops.filename, "ops-policy.txt");
    assert.equal(ops.chunkCount, 1);
    assert.deepEqual(ops.excerpts, ["All production deploys require peer review."]);

    // Round-trip through JSON (mirrors session_messages.metadata JSONB)
    const roundTripped = JSON.parse(JSON.stringify(sources));
    assert.deepEqual(roundTripped, sources);

    // Empty / invalid inputs
    assert.deepEqual(buildRagSources([]), []);
    assert.deepEqual(buildRagSources(null), []);
    assert.equal(normalizeExcerpt("   "), "");

    // Merging across multiple subtasks deduplicates cleanly
    const merged = mergeRagSources([
      [{ filename: "README.md", chunkCount: 2, excerpts: ["Excerpt A"] }],
      [{ filename: "readme.md", chunkCount: 1, excerpts: ["Excerpt A", "Excerpt B"] }],
      [{ filename: "runbook.md", chunkCount: 1, excerpts: ["Runbook step 1"] }]
    ]);
    assert.equal(merged.length, 2);
    assert.equal(merged[0].filename, "README.md");
    assert.equal(merged[0].chunkCount, 3);
    assert.deepEqual(merged[0].excerpts, ["Excerpt A", "Excerpt B"]);
    assert.equal(merged[1].filename, "runbook.md");
    assert.equal(merged[1].chunkCount, 1);
  });

  // =========================================================================
  // 2. End-to-End Streaming, HITL Resume, and F5 Session Hydration of Sources
  // =========================================================================

  const userId = randomUUID();
  mockDb.state.users.set(userId, { id: userId, daily_token_limit: 5000 });

  const sampleRagChunks = [
    {
      file_name: "README.md",
      source_type: "MARKDOWN",
      similarity: 0.94,
      content_chunk: "Project V routes routine prompts to free models and escalates risky work."
    },
    {
      file_name: "README.md",
      source_type: "MARKDOWN",
      similarity: 0.89,
      content_chunk: "API server listens on port 3001 and serves /api/health."
    }
  ];

  const ragTestGraph = createProjectGraph(new MemorySaver(), {
    router: async (prompt, taskId) => {
      if (/escalate/i.test(prompt)) {
        return {
          taskId,
          mode: "ESCALATE",
          targetModel: "premium",
          specialist: "retrieval",
          steps: ["Search README.md", "Summarize architecture"],
          rationale: "Escalated retrieval test.",
          subtasks: []
        };
      }
      if (/readme/i.test(prompt)) {
        return {
          taskId,
          mode: "DIRECT",
          targetModel: "free",
          specialist: "retrieval",
          steps: ["Search README.md"],
          rationale: "Direct retrieval test.",
          subtasks: []
        };
      }
      return {
        taskId,
        mode: "DIRECT",
        targetModel: "free",
        specialist: "general",
        steps: [],
        rationale: "General chat.",
        subtasks: []
      };
    },
    retrievalAgent: async () => ({
      answer: "Project V routes routine prompts to free models [README.md].",
      sources: ["README.md"],
      ragSources: buildRagSources(sampleRagChunks),
      rawChunks: sampleRagChunks
    })
  });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { sub: userId };
    next();
  });
  app.use(
    "/api/chat",
    createStreamRouter({
      getGraphRuntime: async () => ({ graph: ragTestGraph })
    })
  );
  app.use(
    "/api/chat/actions",
    createActionsRouter({
      getGraph: async () => ragTestGraph
    })
  );
  app.use(
    "/api/sessions",
    createSessionsRouter({
      db: pool,
      loadGraphRuntime: async () => ({
        graph: ragTestGraph,
        checkpointer: { async deleteThread() {} }
      })
    })
  );

  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;

  await test("Direct RAG stream emits structured sources SSE event, persists metadata.sources across F5, and resets on non-RAG follow-up", async () => {
    const resp = await fetch(`${base}/api/chat/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "What does README.md say about routing?" })
    });
    assert.equal(resp.status, 200);

    const events = parseSSEEvents(await resp.text());
    const readyEvt = events.find((e) => e.event === "ready");
    const sourcesEvt = events.find((e) => e.event === "sources");
    const doneEvt = events.find((e) => e.event === "done");

    assert.ok(readyEvt?.data?.sessionId);
    assert.ok(sourcesEvt, "Expected live SSE sources event for RAG reply");
    assert.equal(sourcesEvt.data.sources.length, 1);
    assert.equal(sourcesEvt.data.sources[0].filename, "README.md");
    assert.equal(sourcesEvt.data.sources[0].chunkCount, 2);
    assert.equal(sourcesEvt.data.sources[0].excerpts.length, 2);
    assert.deepEqual(doneEvt?.data?.sources, sourcesEvt.data.sources);

    // Hydrate session (simulates F5 refresh)
    const reload = await (await fetch(`${base}/api/sessions/${readyEvt.data.sessionId}`)).json();
    const assistantMsg = reload.messages.at(-1);
    assert.equal(assistantMsg.role, "assistant");
    assert.deepEqual(assistantMsg.metadata.sources, sourcesEvt.data.sources);

    // Follow-up non-RAG turn in same session must NOT inherit stale RAG sources
    const followUp = await fetch(`${base}/api/chat/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: readyEvt.data.sessionId,
        prompt: "Tell me a quick joke"
      })
    });
    assert.equal(followUp.status, 200);
    const followEvents = parseSSEEvents(await followUp.text());
    assert.equal(followEvents.some((e) => e.event === "sources"), false);
    assert.equal(followEvents.find((e) => e.event === "done")?.data?.sources, undefined);

    const reloadAfter = await (await fetch(`${base}/api/sessions/${readyEvt.data.sessionId}`)).json();
    const followMsg = reloadAfter.messages.at(-1);
    assert.equal(followMsg.metadata.sources, undefined);
  });

  await test("HITL APPROVE and DOWNGRADE forward ragSources in response payload and persist metadata.sources for F5 reload", async () => {
    for (const decision of ["APPROVE", "DOWNGRADE"]) {
      const streamResp = await fetch(`${base}/api/chat/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: `Escalate README.md lookup (${decision})` })
      });
      assert.equal(streamResp.status, 200);
      const events = parseSSEEvents(await streamResp.text());
      const sessionId = events.find((e) => e.event === "ready").data.sessionId;
      const actionId = events.find((e) => e.event === "approval_required").data.actionId;

      const decideResp = await fetch(`${base}/api/chat/actions/${actionId}/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision })
      });
      assert.equal(decideResp.status, 200);
      const decided = await decideResp.json();

      assert.equal(decided.status, "completed");
      assert.equal(Array.isArray(decided.sources), true);
      assert.equal(decided.sources.length, 1);
      assert.equal(decided.sources[0].filename, "README.md");
      assert.equal(decided.sources[0].chunkCount, 2);

      const hydrated = await (await fetch(`${base}/api/sessions/${sessionId}`)).json();
      const persistedMsg = hydrated.messages.at(-1);
      assert.equal(persistedMsg.role, "assistant");
      assert.deepEqual(persistedMsg.metadata.sources, decided.sources);
    }
  });

  // =========================================================================
  // 3. Truthful Planning Guardrail (Architect + Free/Downgraded Plan Path)
  // =========================================================================

  await test("TRUTHFUL_PLANNING_NOTE is concise (2-3 sentences), prevents false execution claims, and is wired into architectAgent", () => {
    const sentences = TRUTHFUL_PLANNING_NOTE
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    assert.ok(sentences.length >= 2 && sentences.length <= 3, `Expected 2-3 sentences, got ${sentences.length}`);
    assert.match(TRUTHFUL_PLANNING_NOTE, /plan|blueprint|copy-paste/i);
    assert.match(TRUTHFUL_PLANNING_NOTE, /cannot directly provision, deploy/i);
    assert.equal(/I will provision/i.test(TRUTHFUL_PLANNING_NOTE), false);

    assert.ok(ARCHITECT_SYSTEM_PROMPT.includes(TRUTHFUL_PLANNING_NOTE));
    const archMsgs = buildArchitectMessages("Deploy our Node.js backend to AWS EC2", ["Step 1"]);
    assert.ok(archMsgs[0].content.includes(TRUTHFUL_PLANNING_NOTE));
  });

  await test("buildSpecialistSystemPrompt applies truthful planning guardrail to architect/infrastructure/plan-like free prompts while keeping legacy general/coding prompts unchanged", () => {
    // Legacy signatures remain untouched
    const legacyGeneral = buildSpecialistSystemPrompt("general");
    const legacyCoding = buildSpecialistSystemPrompt("coding", []);
    const casualGeneral = buildSpecialistSystemPrompt("general", [], {
      prompt: "Tell me a funny pun in English"
    });
    assert.equal(legacyGeneral.includes(TRUTHFUL_PLANNING_NOTE), false);
    assert.equal(legacyCoding.includes(TRUTHFUL_PLANNING_NOTE), false);
    assert.equal(casualGeneral.includes(TRUTHFUL_PLANNING_NOTE), false);
    assert.equal(isPlanLikePrompt("Tell me a funny pun in English"), false);

    // Planning specialists & free/downgraded plan-like prompts include guardrail
    assert.ok(buildSpecialistSystemPrompt("architect").includes(TRUTHFUL_PLANNING_NOTE));
    assert.ok(buildSpecialistSystemPrompt("infrastructure").includes(TRUTHFUL_PLANNING_NOTE));
    assert.equal(isPlanLikePrompt("Deploy our Node.js backend to AWS EC2"), true);
    assert.equal(isPlanLikePrompt("Plan a cloud deployment"), true);
    assert.ok(
      buildSpecialistSystemPrompt("general", [], {
        prompt: "Deploy our Node.js backend to AWS EC2"
      }).includes(TRUTHFUL_PLANNING_NOTE)
    );
    assert.ok(
      buildSpecialistSystemPrompt("general", [], {
        prompt: "Plan a cloud deployment"
      }).includes(TRUTHFUL_PLANNING_NOTE)
    );
  });

  // =========================================================================
  // 4. Frontend Persistence, SourcesFooter & Transparent Savings Copy Checks
  // =========================================================================

  await test("Frontend persists progressionStyle via projectv.progressionStyle, wires SourcesFooter, and labels token savings as estimates", () => {
    const appSrc = fs.readFileSync(path.join(repoRoot, "client/src/App.jsx"), "utf8");
    const progressionSrc = fs.readFileSync(
      path.join(repoRoot, "client/src/components/ProgressionPane.jsx"),
      "utf8"
    );
    const chatArenaSrc = fs.readFileSync(
      path.join(repoRoot, "client/src/pages/ChatArena.jsx"),
      "utf8"
    );
    const sourcesFooterSrc = fs.readFileSync(
      path.join(repoRoot, "client/src/components/SourcesFooter.jsx"),
      "utf8"
    );
    const monitoringSrc = fs.readFileSync(
      path.join(repoRoot, "client/src/components/MonitoringDashboard.jsx"),
      "utf8"
    );
    const usageBarSrc = fs.readFileSync(
      path.join(repoRoot, "client/src/components/ProviderUsageBar.jsx"),
      "utf8"
    );

    // Persistence matches existing projectv.* key convention
    assert.match(appSrc, /PROGRESSION_STYLE_STORAGE_KEY\s*=\s*['"]projectv\.progressionStyle['"]/);
    assert.match(appSrc, /readInitialProgressionStyle/);
    assert.match(appSrc, /onChangeProgressionStyle=\{setProgressionStyle\}/);
    assert.match(progressionSrc, /aria-label="Progression view style"/);

    // SourcesFooter exists and is wired into ChatArena for live + HITL + hydrated messages
    assert.match(sourcesFooterSrc, /Sources \(/);
    assert.match(chatArenaSrc, /import SourcesFooter from/);
    assert.match(chatArenaSrc, /event === ['"]sources['"]/);
    assert.match(chatArenaSrc, /<SourcesFooter sources=\{msgSources\} \/>/);

    // Transparent "Estimated Savings" copy in MonitoringDashboard + ProviderUsageBar
    assert.match(monitoringSrc, /Est\.\s*\{formatTokens\(premiumTokensSaved\)\}/);
    assert.match(monitoringSrc, /premium-equivalent tokens saved today/);
    assert.match(monitoringSrc, /not cash cost|distinct from cash cost/i);
    assert.match(usageBarSrc, /Est\.\s*\$?\{formatCompact\(tierPremiumTokensSaved\)\}/);
    assert.match(usageBarSrc, /premium-equivalent tokens saved/);
    assert.match(usageBarSrc, /not cash cost|distinct from cash cost/i);
  });

  console.log(`\nSUCCESS: ${passed}/${total} WCM-101 UX & trust polish tests passed`);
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
