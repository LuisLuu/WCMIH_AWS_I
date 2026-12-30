import assert from "node:assert/strict";
import { getTelemetrySummary } from "../src/services/telemetrySummaryService.js";
import {
  resolveProviderModelName,
  resolveUsageTier,
} from "../src/config/models.js";

const userId = "123e4567-e89b-42d3-a456-426614174000";

let passed = 0;

function check(name, actual, expected) {
  assert.deepEqual(actual, expected);
  console.log(`PASS ${++passed}: ${name}`);
}

function createMockDb({ dailyLimit = 100000, usageRows = [], quotaUsed = "0" }) {
  return {
    async query(sql, params) {
      assert.deepEqual(params, [userId]);

      if (sql.includes("FROM users")) {
        return {
          rowCount: 1,
          rows: [{ daily_token_limit: dailyLimit }],
        };
      }

      if (sql.includes("FROM telemetry_logs")) {
        return { rows: usageRows };
      }

      if (sql.includes("FROM user_daily_token_usage")) {
        return { rows: [{ used: String(quotaUsed) }] };
      }

      throw new Error(`Unexpected SQL query: ${sql}`);
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Empty-state zero-token summary (no NaN, clean empty arrays)
// ---------------------------------------------------------------------------
const emptySummary = await getTelemetrySummary(
  userId,
  createMockDb({ dailyLimit: 50000, usageRows: [], quotaUsed: "0" })
);

check("Empty state returns empty byModel array", emptySummary.byModel, []);
check("Empty state returns zeroed tierSplit with freeSharePercent === 0", emptySummary.tierSplit, {
  freeTokens: 0,
  premiumTokens: 0,
  premiumTokensSaved: 0,
  totalTokens: 0,
  freeRequests: 0,
  premiumRequests: 0,
  freeSharePercent: 0,
});
check(
  "Empty state premiumTokensSaved equals freeTokens (0)",
  emptySummary.tierSplit.premiumTokensSaved,
  emptySummary.tierSplit.freeTokens
);
check(
  "Empty state freeSharePercent is finite (not NaN)",
  Number.isFinite(emptySummary.tierSplit.freeSharePercent),
  true
);
check("Empty state legacy totalTokens === 0", emptySummary.totalTokens, 0);
check("Empty state legacy models is []", emptySummary.models, []);

// ---------------------------------------------------------------------------
// 2. Mixed Free + Premium usage, sorting, resolveUsageTier, null latency
// ---------------------------------------------------------------------------
const groqFreeModel = resolveProviderModelName("groq", "free");
const groqPremiumModel = resolveProviderModelName("groq", "premium");
const geminiPremiumModel = resolveProviderModelName("gemini", "premium");
const unknownLegacyModel = "legacy/unrecognized-model";

check("resolveUsageTier classifies free model as free", resolveUsageTier({ modelName: groqFreeModel }), "free");
check("resolveUsageTier classifies premium model as premium", resolveUsageTier({ modelName: groqPremiumModel }), "premium");
check("resolveUsageTier returns null for unrecognized model", resolveUsageTier({ modelName: unknownLegacyModel }), null);

const mixedSummary = await getTelemetrySummary(
  userId,
  createMockDb({
    dailyLimit: 100000,
    quotaUsed: "3000",
    usageRows: [
      {
        provider: "gemini",
        model_name: geminiPremiumModel,
        prompt_tokens: "700",
        completion_tokens: "300",
        total_tokens: "1000",
        request_count: 2,
        rpm_count: 1,
        tpm_tokens: "500",
        latency_count: 2,
        sum_latency_ms: "1850",
        ttft_count: 2,
        sum_ttft_ms: "300",
        timed_completion_tokens: "300",
        timed_gen_ms: "1550",
      },
      {
        provider: "groq",
        model_name: groqFreeModel,
        prompt_tokens: "600",
        completion_tokens: "400",
        total_tokens: "1000",
        request_count: 5,
        rpm_count: 2,
        tpm_tokens: "400",
        latency_count: 5,
        sum_latency_ms: "2500",
        ttft_count: 5,
        sum_ttft_ms: "500",
        timed_completion_tokens: "400",
        timed_gen_ms: "2000",
      },
      {
        provider: "groq",
        model_name: groqPremiumModel,
        prompt_tokens: "1500",
        completion_tokens: "500",
        total_tokens: "2000",
        request_count: 4,
        rpm_count: 1,
        tpm_tokens: "500",
        latency_count: 4,
        sum_latency_ms: "4400",
        ttft_count: 4,
        sum_ttft_ms: "600",
        timed_completion_tokens: "500",
        timed_gen_ms: "3800",
      },
      {
        provider: "openrouter",
        model_name: unknownLegacyModel,
        prompt_tokens: "400",
        completion_tokens: "100",
        total_tokens: "500",
        request_count: 3,
        rpm_count: 0,
        tpm_tokens: "0",
        latency_count: 0,
        sum_latency_ms: "0",
        ttft_count: 0,
        sum_ttft_ms: "0",
        timed_completion_tokens: "0",
        timed_gen_ms: "0",
      },
    ],
  })
);

check(
  "byModel sorts by tokensToday desc, then requests desc, with accurate tier and avgLatencyMs",
  mixedSummary.byModel,
  [
    {
      modelName: groqPremiumModel,
      provider: "groq",
      tier: "premium",
      requests: 4,
      tokensToday: 2000,
      avgLatencyMs: 1100,
    },
    {
      modelName: groqFreeModel,
      provider: "groq",
      tier: "free",
      requests: 5,
      tokensToday: 1000,
      avgLatencyMs: 500,
    },
    {
      modelName: geminiPremiumModel,
      provider: "gemini",
      tier: "premium",
      requests: 2,
      tokensToday: 1000,
      avgLatencyMs: 925,
    },
    {
      modelName: unknownLegacyModel,
      provider: "openrouter",
      tier: "free",
      requests: 3,
      tokensToday: 500,
      avgLatencyMs: null,
    },
  ]
);

check(
  "Unsampled model keeps avgLatencyMs strictly null (not 0 or NaN)",
  mixedSummary.byModel[3].avgLatencyMs,
  null
);

check("tierSplit aggregates free vs. premium tokens, requests, and freeSharePercent", mixedSummary.tierSplit, {
  freeTokens: 1500,
  premiumTokens: 3000,
  premiumTokensSaved: 1500,
  totalTokens: 4500,
  freeRequests: 8,
  premiumRequests: 6,
  freeSharePercent: 33.3,
});
check(
  "Mixed state premiumTokensSaved equals freeTokens (1500)",
  mixedSummary.tierSplit.premiumTokensSaved,
  mixedSummary.tierSplit.freeTokens
);

// ---------------------------------------------------------------------------
// 3. Legacy GET /api/telemetry/summary backward compatibility
// ---------------------------------------------------------------------------
check("Legacy dailyLimit preserved", mixedSummary.dailyLimit, 100000);
check("Legacy quotaUsed preserved", mixedSummary.quotaUsed, 3000);
check("Legacy quotaUtilizationPercent preserved", mixedSummary.quotaUtilizationPercent, 3);
check("Legacy totalTokens preserved", mixedSummary.totalTokens, 4500);
check("Legacy timezone preserved", mixedSummary.timezone, "UTC");
check("Legacy date format preserved", /^\d{4}-\d{2}-\d{2}$/.test(mixedSummary.date), true);
check("Legacy models array length preserved", mixedSummary.models.length, 4);
check("Legacy providers array present", Array.isArray(mixedSummary.providers), true);
check("Legacy alertProvider field present", "alertProvider" in mixedSummary, true);
check("Legacy failoverCount preserved", mixedSummary.failoverCount, null);
check("Legacy failoverCountAvailable preserved", mixedSummary.failoverCountAvailable, false);

console.log(`SUCCESS: ${passed}/24 WCM-81/WCM-85 tier governance & savings tests passed`);
