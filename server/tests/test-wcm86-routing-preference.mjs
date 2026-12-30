import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import express from "express";

import { pool } from "../src/config/db.js";
import { LIVE_PROVIDER_MODELS } from "../src/config/models.js";
import {
  DEFAULT_ROUTING_PREFERENCE,
  ROUTING_PREFERENCES,
  getActiveRoutingPreference,
  normalizeRoutingPreference,
  withRoutingPreference
} from "../src/agents/routingPreference.js";
import {
  buildSystemPrompt,
  escalationSchema,
  routeIntent
} from "../src/agents/supervisor.js";
import { createStreamRouter } from "../src/api/routes/stream.js";
import { executeWithProviderFailover } from "../src/services/modelExecutionGuard.js";

let passed = 0;

async function test(name, fn) {
  await fn();
  console.log(`PASS ${++passed}: ${name}`);
}

function createCapturingModel({ structured, repaired }) {
  const capturedCalls = [];
  const model = {
    withStructuredOutput() {
      return {
        async invoke(messages) {
          capturedCalls.push(messages);
          return structured;
        }
      };
    },
    async invoke(messages) {
      capturedCalls.push(messages);
      return {
        content: typeof repaired === "string" ? repaired : JSON.stringify(repaired)
      };
    }
  };
  return { model, capturedCalls };
}

// ---------------------------------------------------------------------------
// 1. Normalization & Context Propagation
// ---------------------------------------------------------------------------
await test("normalizeRoutingPreference accepts valid values and defaults invalid/omitted to balanced", () => {
  assert.deepEqual(ROUTING_PREFERENCES, ["balanced", "cost-saver", "quality-first"]);
  assert.equal(DEFAULT_ROUTING_PREFERENCE, "balanced");

  assert.equal(normalizeRoutingPreference("balanced"), "balanced");
  assert.equal(normalizeRoutingPreference("cost-saver"), "cost-saver");
  assert.equal(normalizeRoutingPreference("quality-first"), "quality-first");

  assert.equal(normalizeRoutingPreference(undefined), "balanced");
  assert.equal(normalizeRoutingPreference(null), "balanced");
  assert.equal(normalizeRoutingPreference(""), "balanced");
  assert.equal(normalizeRoutingPreference("FAST"), "balanced");
  assert.equal(normalizeRoutingPreference("ultra-premium"), "balanced");
  assert.equal(normalizeRoutingPreference(42), "balanced");
  assert.equal(normalizeRoutingPreference({}), "balanced");
});

await test("buildSystemPrompt keeps balanced unchanged and injects distinct guidance for cost-saver and quality-first", () => {
  const balancedPrompt = buildSystemPrompt("balanced");
  const defaultPrompt = buildSystemPrompt();
  const invalidPrompt = buildSystemPrompt("not-a-mode");
  const costSaverPrompt = buildSystemPrompt("cost-saver");
  const qualityFirstPrompt = buildSystemPrompt("quality-first");

  assert.equal(balancedPrompt, defaultPrompt);
  assert.equal(balancedPrompt, invalidPrompt);
  assert.equal(balancedPrompt.includes("Routing preference:"), false);

  assert.notEqual(costSaverPrompt, balancedPrompt);
  assert.notEqual(qualityFirstPrompt, balancedPrompt);
  assert.notEqual(costSaverPrompt, qualityFirstPrompt);

  assert.ok(costSaverPrompt.includes("Routing preference: cost-saver"));
  assert.ok(costSaverPrompt.includes('targetModel "free"'));
  assert.ok(qualityFirstPrompt.includes("Routing preference: quality-first"));
  assert.ok(qualityFirstPrompt.includes('targetModel "premium"'));
});

await test("routeIntent forwards routing preference into system prompt and AsyncLocalStorage context", async () => {
  const captured = {};
  for (const pref of ["balanced", "cost-saver", "quality-first", "invalid-mode"]) {
    const { model, capturedCalls } = createCapturingModel({
      structured: {
        mode: "DIRECT",
        targetModel: "free",
        specialist: "general",
        steps: []
      }
    });

    await routeIntent("Explain DNS caching", `wcm86-capture-${pref}`, {
      model,
      routingPreference: pref
    });

    assert.equal(capturedCalls.length, 1);
    captured[pref] = capturedCalls[0][0].content;
  }

  assert.equal(captured["invalid-mode"], captured.balanced);
  assert.notEqual(captured["cost-saver"], captured.balanced);
  assert.notEqual(captured["quality-first"], captured.balanced);
  assert.ok(captured["cost-saver"].includes("Routing preference: cost-saver"));
  assert.ok(captured["quality-first"].includes("Routing preference: quality-first"));

  // AsyncLocalStorage propagation without explicit routingPreference arg
  const { model: alsModel, capturedCalls: alsCalls } = createCapturingModel({
    structured: {
      mode: "ESCALATE",
      targetModel: "premium",
      specialist: "architect",
      steps: ["Analyze trade-offs"]
    }
  });

  await withRoutingPreference("quality-first", async () => {
    await Promise.resolve();
    assert.equal(getActiveRoutingPreference(), "quality-first");
    await routeIntent("Evaluate caching architectures", "wcm86-als-1", { model: alsModel });
  });

  assert.equal(getActiveRoutingPreference(), "balanced");
  assert.equal(alsCalls.length, 1);
  assert.ok(alsCalls[0][0].content.includes("Routing preference: quality-first"));
});

// ---------------------------------------------------------------------------
// 2. Deterministic MOCK_AGENTS Routing Heuristics
// ---------------------------------------------------------------------------
await test("MOCK_AGENTS heuristics measurably respond to cost-saver and quality-first while preserving balanced & high-stakes guardrails", async () => {
  const prevMockAgents = process.env.MOCK_AGENTS;
  process.env.MOCK_AGENTS = "true";
  try {
    // Soft doc lookup / long general explanation:
    // balanced -> ESCALATE (legacy), cost-saver -> DIRECT (free)
    const softLongPrompt =
      "Please give me a friendly, clear overview of how browser HTTP caching headers work so I can explain it to a teammate.";
    const balancedLong = await routeIntent(softLongPrompt, "wcm86-mock-1", {
      routingPreference: "balanced"
    });
    const costSaverLong = await routeIntent(softLongPrompt, "wcm86-mock-2", {
      routingPreference: "cost-saver"
    });
    const invalidLong = await routeIntent(softLongPrompt, "wcm86-mock-3", {
      routingPreference: "bogus"
    });

    assert.equal(balancedLong.mode, "ESCALATE");
    assert.equal(invalidLong.mode, "ESCALATE");
    assert.equal(costSaverLong.mode, "DIRECT");
    assert.equal(costSaverLong.targetModel, LIVE_PROVIDER_MODELS.gemini);
    assert.deepEqual(costSaverLong.steps, []);
    assert.deepEqual(costSaverLong.subtasks, []);
    assert.ok(costSaverLong.rationale.includes("cost-saver"));

    const softDocLookup = "Summarize our onboarding notes.md file";
    const balancedDoc = await routeIntent(softDocLookup, "wcm86-mock-4", {
      routingPreference: "balanced"
    });
    const costSaverDoc = await routeIntent(softDocLookup, "wcm86-mock-5", {
      routingPreference: "cost-saver"
    });
    assert.equal(balancedDoc.mode, "ESCALATE");
    assert.equal(costSaverDoc.mode, "DIRECT");

    // High-stakes single-domain & compound prompts MUST still escalate under cost-saver
    const costSaverDocker = await routeIntent("Create a Docker deployment", "wcm86-mock-6", {
      routingPreference: "cost-saver"
    });
    assert.equal(costSaverDocker.mode, "ESCALATE");
    assert.equal(costSaverDocker.specialist, "infrastructure");

    const costSaverAudit = await routeIntent("Perform an architecture audit", "wcm86-mock-7", {
      routingPreference: "cost-saver"
    });
    assert.equal(costSaverAudit.mode, "ESCALATE");
    assert.equal(costSaverAudit.specialist, "architect");

    const costSaverCompound = await routeIntent("SQL schema and Docker deploy", "wcm86-mock-8", {
      routingPreference: "cost-saver"
    });
    assert.equal(costSaverCompound.mode, "ESCALATE");
    assert.equal(costSaverCompound.subtasks.length, 2);

    // Analytical / comparative prompt:
    // balanced & cost-saver -> DIRECT, quality-first -> ESCALATE (premium)
    const analyticalPrompt = "Compare trade-offs of REST vs GraphQL";
    const balancedAnalytical = await routeIntent(analyticalPrompt, "wcm86-mock-9", {
      routingPreference: "balanced"
    });
    const costSaverAnalytical = await routeIntent(analyticalPrompt, "wcm86-mock-10", {
      routingPreference: "cost-saver"
    });
    const qualityAnalytical = await routeIntent(analyticalPrompt, "wcm86-mock-11", {
      routingPreference: "quality-first"
    });

    assert.equal(balancedAnalytical.mode, "DIRECT");
    assert.equal(costSaverAnalytical.mode, "DIRECT");
    assert.equal(qualityAnalytical.mode, "ESCALATE");
    assert.equal(qualityAnalytical.targetModel, "premium");
    assert.ok(qualityAnalytical.steps.length >= 1);
    assert.ok(qualityAnalytical.rationale.includes("quality-first"));

    // Trivial greeting remains DIRECT even under quality-first
    const qualityGreeting = await routeIntent("Hi there", "wcm86-mock-12", {
      routingPreference: "quality-first"
    });
    assert.equal(qualityGreeting.mode, "DIRECT");
    assert.equal(qualityGreeting.targetModel, LIVE_PROVIDER_MODELS.gemini);
  } finally {
    if (prevMockAgents === undefined) delete process.env.MOCK_AGENTS;
    else process.env.MOCK_AGENTS = prevMockAgents;
  }
});

await test("Strict escalationSchema validation and safe fallback remain intact under cost-saver and quality-first", async () => {
  for (const pref of ["cost-saver", "quality-first"]) {
    const { model } = createCapturingModel({
      structured: {
        mode: "DIRECT",
        targetModel: "free",
        specialist: "general",
        steps: [],
        unexpectedExtraKey: "must-fail-strict"
      },
      repaired: "not valid json"
    });

    const fallback = await routeIntent("Do something ambiguous", `wcm86-strict-${pref}`, {
      model,
      routingPreference: pref
    });

    assert.equal(fallback.mode, "ESCALATE");
    assert.equal(fallback.targetModel, "premium");
    assert.equal(fallback.specialist, "general");
    assert.ok(fallback.steps.length >= 1);
    assert.deepEqual(fallback.subtasks, []);
  }

  // Verify mock outputs conform to strict escalationSchema contract
  const prevMockAgents = process.env.MOCK_AGENTS;
  process.env.MOCK_AGENTS = "true";
  try {
    for (const [pref, prompt] of [
      ["balanced", "Hi there"],
      ["cost-saver", "Summarize our onboarding notes.md file"],
      ["quality-first", "Compare trade-offs of REST vs GraphQL"]
    ]) {
      const decision = await routeIntent(prompt, `wcm86-schema-${pref}`, {
        routingPreference: pref
      });
      const schemaCandidate = {
        mode: decision.mode,
        targetModel: decision.targetModel === "premium" ? "premium" : "free",
        specialist: decision.specialist,
        steps: decision.steps,
        rationale: decision.rationale,
        subtasks: decision.subtasks
      };
      const parsed = escalationSchema.safeParse(schemaCandidate);
      assert.equal(parsed.success, true, `Schema validation failed for ${pref}`);
    }
  } finally {
    if (prevMockAgents === undefined) delete process.env.MOCK_AGENTS;
    else process.env.MOCK_AGENTS = prevMockAgents;
  }
});

// ---------------------------------------------------------------------------
// 3. Stream Route Integration (HTTP -> AsyncLocalStorage -> Metadata)
// ---------------------------------------------------------------------------
const originalPoolQuery = pool.query.bind(pool);
const prevMockGraph = process.env.WCM39_MOCK_GRAPH;
const prevMockAgents = process.env.MOCK_AGENTS;
delete process.env.WCM39_MOCK_GRAPH;
process.env.MOCK_AGENTS = "true";

let server;
try {
  const userId = randomUUID();
  const sessions = new Map();
  const savedMessages = [];
  let observedGraphRoutingPreference = null;
  let emitTestFailover = false;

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
    if (sql.includes("INSERT INTO session_messages")) {
      savedMessages.push({
        sessionId: params[0],
        role: params[1],
        content: params[2],
        agent: params[3],
        metadata: params[4] ? JSON.parse(params[4]) : {}
      });
      return { rows: [] };
    }
    if (sql.includes("UPDATE sessions")) {
      return { rows: [] };
    }
    throw new Error(`Unexpected SQL in WCM-86 route test: ${sql}`);
  };

  const fakeGraph = {
    async *streamEvents() {
      observedGraphRoutingPreference = getActiveRoutingPreference();
      if (emitTestFailover) {
        await executeWithProviderFailover({
          providers: [{ provider: "groq" }, { provider: "gemini" }],
          execute: async ({ provider }) => {
            if (provider === "groq") {
              throw Object.assign(new Error("Rate limit exceeded"), { status: 429 });
            }
            return "recovered";
          }
        });
      }
      yield {
        event: "on_chat_model_stream",
        metadata: { langgraph_node: "specialist_node" },
        data: { chunk: { content: `Reply under ${observedGraphRoutingPreference}` } }
      };
    },
    async getState() {
      return {
        next: [],
        values: {
          output: `Reply under ${observedGraphRoutingPreference}`,
          specialist: "general"
        }
      };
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
      getGraphRuntime: async () => ({ graph: fakeGraph })
    })
  );

  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  async function postStream(body) {
    const resp = await fetch(`${base}/api/chat/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const text = await resp.text();
    const readyMatch = text.match(/event: ready\ndata: (\{[^\n]+\})/);
    const readyEvent = readyMatch ? JSON.parse(readyMatch[1]) : null;
    return { status: resp.status, text, readyEvent };
  }

  await test("POST /api/chat/stream normalizes omitted and invalid routingPreference to balanced without rejecting legacy payloads", async () => {
    for (const payload of [
      { prompt: "Legacy request without routingPreference" },
      { prompt: "Invalid string preference", routingPreference: "warp-speed" },
      { prompt: "Invalid numeric preference", routingPreference: 999 }
    ]) {
      observedGraphRoutingPreference = null;
      const { status, readyEvent } = await postStream(payload);
      assert.equal(status, 200);
      assert.equal(readyEvent?.routingPreference, "balanced");
      assert.equal(observedGraphRoutingPreference, "balanced");
    }

    const lastAssistant = savedMessages.filter((m) => m.role === "assistant").pop();
    assert.equal(lastAssistant?.metadata?.routingPreference, undefined);
  });

  await test("POST /api/chat/stream forwards cost-saver and quality-first into graph execution and persists metadata + failovers", async () => {
    for (const pref of ["cost-saver", "quality-first"]) {
      observedGraphRoutingPreference = null;
      emitTestFailover = pref === "cost-saver";
      const { status, text, readyEvent } = await postStream({
        prompt: `Test stream under ${pref}`,
        routingPreference: pref
      });
      assert.equal(status, 200);
      assert.equal(readyEvent?.routingPreference, pref);
      assert.equal(observedGraphRoutingPreference, pref);
      assert.ok(text.includes(`Reply under ${pref}`));

      const lastAssistant = savedMessages.filter((m) => m.role === "assistant").pop();
      assert.equal(lastAssistant?.metadata?.routingPreference, pref);
      if (pref === "cost-saver") {
        assert.ok(text.includes("event: failover"));
        assert.equal(Array.isArray(lastAssistant?.metadata?.failovers), true);
        assert.equal(lastAssistant.metadata.failovers.length, 1);
        assert.equal(lastAssistant.metadata.failovers[0].fromProvider, "groq");
        assert.equal(lastAssistant.metadata.failovers[0].toProvider, "gemini");
      }
    }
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

console.log(`\nSUCCESS: ${passed}/7 WCM-86 routing preference tests passed`);
