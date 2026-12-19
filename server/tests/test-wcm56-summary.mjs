
import assert from "node:assert/strict";
import { getTelemetrySummary } from "../src/services/telemetrySummaryService.js";

const userId = "123e4567-e89b-42d3-a456-426614174000";

let passed = 0;

function check(name, actual, expected) {
  assert.deepEqual(actual, expected);
  console.log(`PASS ${++passed}: ${name}`);
}

const mockDb = {
  async query(sql, params) {
    assert.deepEqual(params, [userId]);

    if (sql.includes("FROM users")) {
      return {
        rowCount: 1,
        rows: [{ daily_token_limit: 100000 }]
      };
    }

    if (sql.includes("FROM telemetry_logs")) {
      return {
        rows: [
          {
            provider: "gemini",
            model_name: "gemini-flash",
            prompt_tokens: "120",
            completion_tokens: "80",
            total_tokens: "200"
          },
          {
            provider: "groq",
            model_name: "llama",
            prompt_tokens: "300",
            completion_tokens: "100",
            total_tokens: "400"
          }
        ]
      };
    }

    if (sql.includes("FROM user_daily_token_usage")) {
      return {
        rows: [{ used: "1000" }]
      };
    }

    throw new Error("Unexpected SQL query");
  }
};

const result = await getTelemetrySummary(userId, mockDb);

check("Daily limit", result.dailyLimit, 100000);
check("Quota used", result.quotaUsed, 1000);
check("Quota percentage", result.quotaUtilizationPercent, 1);
check("Total tokens", result.totalTokens, 600);
check("Two models returned", result.models.length, 2);
check("UTC timezone", result.timezone, "UTC");
check("Failover availability", result.failoverCountAvailable, false);
check("Failover count unknown", result.failoverCount, null);

console.log(`SUCCESS: ${passed}/8 WCM-56 summary tests passed`);
