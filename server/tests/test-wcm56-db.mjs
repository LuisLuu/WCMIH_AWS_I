
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pool } from "../src/config/db.js";
import { getTelemetrySummary } from "../src/services/telemetrySummaryService.js";

const target = new URL(process.env.DATABASE_URL || "");

if (
  !["127.0.0.1", "localhost"].includes(target.hostname) ||
  target.port !== "5434"
) {
  throw new Error("SAFETY: This test requires local PostgreSQL port 5434");
}

const userId = randomUUID();
const client = await pool.connect();

try {
  await client.query("BEGIN");

  // User tạm dành riêng cho WCM-56.
 
await client.query(
  `INSERT INTO users (id, email, daily_token_limit)
   VALUES ($1, $2, $3)`,
  [
    userId,
    `wcm56-test-${userId}@example.com`,
    10000
  ]
);

  // Dữ liệu telemetry mẫu.
  await client.query(
    `INSERT INTO telemetry_logs
       (user_id, provider, model_name, agent_id,
        prompt_tokens, completion_tokens, total_tokens)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [userId, "groq", "wcm56-test-model", "general", 100, 50, 150]
  );

  // Quota sử dụng hôm nay.
  await client.query(
    `INSERT INTO user_daily_token_usage
       (user_id, model_name, usage_date, total_tokens_used)
     VALUES ($1, $2, (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date, $3)`,
    [userId, "wcm56-test-model", 200]
  );

  const summary = await getTelemetrySummary(userId, client);

  assert.equal(summary.dailyLimit, 10000);
  assert.equal(summary.quotaUsed, 200);
  assert.equal(summary.quotaUtilizationPercent, 2);
  assert.equal(summary.totalTokens, 150);
  assert.equal(summary.models.length, 1);
  assert.equal(summary.models[0].provider, "groq");
  assert.equal(summary.models[0].modelName, "wcm56-test-model");
  assert.equal(summary.failoverCount, null);
  assert.equal(summary.failoverCountAvailable, false);

  console.log("PASS 9/9 WCM-56 PostgreSQL integration checks");
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await client.query("ROLLBACK").catch(() => {});
  client.release();
  await pool.end();
}
