import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { runGraphStream } from "../src/streaming/streamService.js";
import { createTelemetryRouter } from "../src/api/routes/telemetry.js";
import {
  getDailyFailoverCount,
  getDailyModelUsage,
  recordModelFailover
} from "../src/services/telemetryService.js";
import { getDailyQuotaSummary } from
  "../src/services/quotaGuard.js";

const userId = "9a13ec52-51d0-41bd-b523-126b736ebce4";
const streamId = "0088ec52-51d0-41bd-b523-126b736ebce4";
let passed = 0;

function check(name, condition) {
  assert.ok(condition, name);
  console.log(`PASS ${++passed}: ${name}`);
}

const graph = {
  async *streamEvents() {
    yield { event: "on_chain_start", name: "supervisor_node" };
    yield { event: "on_chain_end", name: "supervisor_node" };
    yield { event: "on_chain_start", name: "architect_specialist_node" };
    yield {
      event: "on_chat_model_start",
      metadata: { ls_model_name: "provider/model-primary" }
    };
    yield {
      event: "on_chat_model_error",
      metadata: { ls_model_name: "provider/model-primary" }
    };
    yield {
      event: "on_chat_model_start",
      metadata: { ls_model_name: "provider/model-fallback" }
    };
    yield {
      event: "on_chat_model_stream",
      data: { chunk: { content: "done" } }
    };
    yield {
      event: "on_chat_model_end",
      metadata: {
        ls_model_name: "provider/model-fallback",
        ls_provider: "provider"
      },
      data: {
        output: {
          usage_metadata: {
            input_tokens: 7,
            output_tokens: 3
          }
        }
      }
    };
    yield {
      event: "on_chain_end",
      name: "architect_specialist_node"
    };
  },
  async getState() {
    return { next: [], values: { output: "done" } };
  }
};

const traceEvents = [];
const failovers = [];
const modelUsageEvents = [];
const graphResult = await runGraphStream({
  graph,
  prompt: "Check failover trace",
  threadId: streamId,
  send: async (event, data) => traceEvents.push({ event, data }),
  onFailover: async failover => failovers.push(failover),
  onModelUsage: async usage => modelUsageEvents.push(usage)
});

const traces = traceEvents
  .filter(item => item.event === "trace")
  .map(item => item.data);
check("Graph stream completes", graphResult.status === "completed");
check(
  "All required trace stages emitted",
  ["routing", "specialist_active", "failover", "completed"].every(stage =>
    traces.some(trace => trace.stage === stage)
  )
);
check(
  "Trace timestamps are ISO dates",
  traces.every(trace => !Number.isNaN(Date.parse(trace.timestamp)))
);
check(
  "Failover carries actual model names",
  traces.some(trace =>
    trace.stage === "failover" &&
    trace.fromModel === "provider/model-primary" &&
    trace.model === "provider/model-fallback"
  )
);
check(
  "Failover callback is awaited with source and destination",
  failovers.length === 1 &&
    failovers[0].fromModel === "provider/model-primary" &&
    failovers[0].toModel === "provider/model-fallback"
);
check(
  "Provider token usage is reported by model and specialist",
  modelUsageEvents.length === 1 &&
    modelUsageEvents[0].modelName === "provider/model-fallback" &&
    modelUsageEvents[0].agentId === "architect_specialist_node" &&
    modelUsageEvents[0].promptTokens === 7 &&
    modelUsageEvents[0].completionTokens === 3
);

let query;
const db = {
  async query(sql, params) {
    query = { sql, params };
    if (sql.includes("FROM telemetry_logs")) {
      return {
        rows: [{
          provider: "openrouter",
          model_name: "model-primary",
          prompt_tokens: "30",
          completion_tokens: "70",
          total_tokens: "100"
        }]
      };
    }
    if (sql.includes("FROM model_failover_events")) {
      return { rows: [{ count: "2" }] };
    }
    if (sql.includes("FROM users u")) {
      return { rows: [{ daily_token_limit: 1000, used: "250" }] };
    }
    return { rows: [] };
  }
};

const modelUsage = await getDailyModelUsage(userId, db);
check(
  "Daily model usage is grouped and normalized",
  modelUsage.length === 1 &&
    modelUsage[0].modelName === "model-primary" &&
    modelUsage[0].totalTokens === 100
);
check("Model usage is scoped to the current user", query.params[0] === userId);
check("Model usage uses UTC-day boundaries", query.sql.includes("'UTC'"));

await recordModelFailover({
  userId,
  streamId,
  fromModel: "model-primary",
  toModel: "model-fallback"
}, db);
check(
  "Failover events are persisted with user and model identities",
  query.params.join("|") ===
    `${userId}|${streamId}|model-primary|model-fallback`
);

check(
  "Daily failover count is returned as a number",
  await getDailyFailoverCount(userId, db) === 2
);

const quota = await getDailyQuotaSummary(userId, db);
check(
  "Daily quota includes remaining tokens and percentage",
  quota.limit === 1000 &&
    quota.used === 250 &&
    quota.remaining === 750 &&
    quota.remainingPercent === 75
);

const app = express();
app.use((req, res, next) => {
  req.user = { sub: userId };
  next();
});
app.use("/api/telemetry", createTelemetryRouter({
  loadDailyFailoverCount: async () => 2,
  loadDailyModelUsage: async () => modelUsage,
  loadDailyQuotaSummary: async () => quota
}));
const server = createServer(app);
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));

try {
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/api/telemetry/summary`
  );
  const payload = await response.json();

  check("Telemetry summary API returns success", response.status === 200);
  check(
    "Telemetry summary API combines all three data sources",
    Array.isArray(payload.models) &&
      payload.dailyQuota.remainingPercent === 75 &&
      payload.failovers.count === 2
  );
} finally {
  await new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
}

console.log(`SUCCESS: ${passed}/14 WCM-47 tests passed`);
