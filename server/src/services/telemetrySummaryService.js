import { buildProvidersTelemetry } from "./providerLimitsService.js";
import { resolveUsageTier } from "../config/models.js";

/**
 * WCM-56: Live telemetry summary.
 * Aggregates persisted token usage, efficiency benchmarks (latency, TTFT, tok/s),
 * and normalized free-tier pressure for the current user.
 */

function computeAvg(sum, count) {
  if (!Number.isFinite(count) || count <= 0) return null;
  const avg = sum / count;
  return Number.isFinite(avg) ? Math.round(avg) : null;
}

function computeTokensPerSec(completionTokens, genMs) {
  if (!Number.isFinite(genMs) || genMs <= 0) return null;
  return Math.round((completionTokens / (genMs / 1000)) * 10) / 10;
}

export async function getTelemetrySummary(userId, db) {
  if (
    typeof userId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)
  ) {
    throw new Error("INVALID_USER_ID");
  }

  if (!db || typeof db.query !== "function") {
    throw new Error("DATABASE_NOT_AVAILABLE");
  }

  const userResult = await db.query(
    `SELECT daily_token_limit
     FROM users
     WHERE id = $1`,
    [userId]
  );

  if (userResult.rowCount !== 1) {
    throw new Error("USER_NOT_FOUND");
  }

  const dailyLimit = Number(
    userResult.rows[0].daily_token_limit
  );

  const usageResult = await db.query(
    `SELECT
       provider,
       model_name,
       COALESCE(SUM(prompt_tokens), 0)::text
         AS prompt_tokens,
       COALESCE(SUM(completion_tokens), 0)::text
         AS completion_tokens,
       COALESCE(SUM(total_tokens), 0)::text
         AS total_tokens,
       COUNT(*)::int
         AS request_count,
       COUNT(*) FILTER (
         WHERE created_at >= CURRENT_TIMESTAMP - INTERVAL '1 minute'
       )::int
         AS rpm_count,
       COALESCE(SUM(total_tokens) FILTER (
         WHERE created_at >= CURRENT_TIMESTAMP - INTERVAL '1 minute'
       ), 0)::text
         AS tpm_tokens,
       COUNT(latency_ms)::int
         AS latency_count,
       COALESCE(SUM(latency_ms), 0)::text
         AS sum_latency_ms,
       COUNT(ttft_ms)::int
         AS ttft_count,
       COALESCE(SUM(ttft_ms), 0)::text
         AS sum_ttft_ms,
       COALESCE(SUM(completion_tokens) FILTER (
         WHERE latency_ms > 0
       ), 0)::text
         AS timed_completion_tokens,
       COALESCE(SUM(
         GREATEST(
           CASE
             WHEN ttft_ms IS NOT NULL AND ttft_ms < latency_ms
               THEN latency_ms - ttft_ms
             ELSE latency_ms
           END,
           1
         )
       ) FILTER (
         WHERE latency_ms > 0
       ), 0)::text
         AS timed_gen_ms
     FROM telemetry_logs
     WHERE user_id = $1
       AND created_at >=
         (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date
           AT TIME ZONE 'UTC'
       AND created_at <
         ((CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date + 1)
           AT TIME ZONE 'UTC'
     GROUP BY provider, model_name
     ORDER BY provider, model_name`,
    [userId]
  );

  const enrichedModels = usageResult.rows.map((row) => {
    const latencyCount = Number(row.latency_count || 0);
    const sumLatencyMs = Number(row.sum_latency_ms || 0);
    const ttftCount = Number(row.ttft_count || 0);
    const sumTtftMs = Number(row.sum_ttft_ms || 0);
    const timedCompletionTokens = Number(row.timed_completion_tokens || 0);
    const timedGenMs = Number(row.timed_gen_ms || 0);

    return {
      provider: row.provider,
      modelName: row.model_name,
      promptTokens: Number(row.prompt_tokens || 0),
      completionTokens: Number(row.completion_tokens || 0),
      totalTokens: Number(row.total_tokens || 0),
      requestsToday: Number(row.request_count || 0),
      rpmUsed: Number(row.rpm_count || 0),
      tpmUsed: Number(row.tpm_tokens || 0),
      latencyCount,
      sumLatencyMs,
      ttftCount,
      sumTtftMs,
      timedCompletionTokens,
      timedGenMs,
      avgLatencyMs: computeAvg(sumLatencyMs, latencyCount),
      avgTtftMs: computeAvg(sumTtftMs, ttftCount),
      avgTokensPerSec: computeTokensPerSec(timedCompletionTokens, timedGenMs),
    };
  });

  const models = enrichedModels.map((m) => ({
    provider: m.provider,
    modelName: m.modelName,
    promptTokens: m.promptTokens,
    completionTokens: m.completionTokens,
    totalTokens: m.totalTokens,
    requestsToday: m.requestsToday,
    avgLatencyMs: m.avgLatencyMs,
    avgTtftMs: m.avgTtftMs,
    avgTokensPerSec: m.avgTokensPerSec,
  }));

  const totalTokens = models.reduce(
    (sum, model) => sum + model.totalTokens,
    0
  );

  // WCM-81: Additive per-model and Free-vs-Premium tier governance breakdown
  const byModel = enrichedModels
    .map((m) => ({
      modelName: m.modelName,
      provider: m.provider,
      tier: resolveUsageTier({ modelName: m.modelName }) || "free",
      requests: m.requestsToday,
      tokensToday: m.totalTokens,
      avgLatencyMs: m.avgLatencyMs,
    }))
    .sort((a, b) => {
      if (b.tokensToday !== a.tokensToday) return b.tokensToday - a.tokensToday;
      if (b.requests !== a.requests) return b.requests - a.requests;
      const providerCmp = String(a.provider || "").localeCompare(String(b.provider || ""));
      if (providerCmp !== 0) return providerCmp;
      return String(a.modelName || "").localeCompare(String(b.modelName || ""));
    });

  let freeTokens = 0;
  let premiumTokens = 0;
  let freeRequests = 0;
  let premiumRequests = 0;

  for (const row of byModel) {
    if (row.tier === "premium") {
      premiumTokens += row.tokensToday;
      premiumRequests += row.requests;
    } else {
      freeTokens += row.tokensToday;
      freeRequests += row.requests;
    }
  }

  const tierTotalTokens = freeTokens + premiumTokens;
  const tierSplit = {
    freeTokens,
    premiumTokens,
    premiumTokensSaved: freeTokens,
    totalTokens: tierTotalTokens,
    freeRequests,
    premiumRequests,
    freeSharePercent:
      tierTotalTokens > 0
        ? Math.round((freeTokens / tierTotalTokens) * 1000) / 10
        : 0,
  };

  // Roll up weighted timing stats per provider
  const timingByProvider = new Map();
  for (const m of enrichedModels) {
    const key = String(m.provider || "").trim().toLowerCase();
    const cur = timingByProvider.get(key) || {
      latencyCount: 0,
      sumLatencyMs: 0,
      ttftCount: 0,
      sumTtftMs: 0,
      timedCompletionTokens: 0,
      timedGenMs: 0,
    };
    cur.latencyCount += m.latencyCount;
    cur.sumLatencyMs += m.sumLatencyMs;
    cur.ttftCount += m.ttftCount;
    cur.sumTtftMs += m.sumTtftMs;
    cur.timedCompletionTokens += m.timedCompletionTokens;
    cur.timedGenMs += m.timedGenMs;
    timingByProvider.set(key, cur);
  }

  const { providers: baseProviders, alertProvider } = buildProvidersTelemetry(enrichedModels);
  const providers = baseProviders.map((item) => {
    const stats = timingByProvider.get(item.provider);
    return {
      ...item,
      avgLatencyMs: stats ? computeAvg(stats.sumLatencyMs, stats.latencyCount) : null,
      avgTtftMs: stats ? computeAvg(stats.sumTtftMs, stats.ttftCount) : null,
      avgTokensPerSec: stats
        ? computeTokensPerSec(stats.timedCompletionTokens, stats.timedGenMs)
        : null,
    };
  });

  // Reserved tokens can differ from completed usage.
  // Read quota reservations from the quota table.
  const quotaResult = await db.query(
    `SELECT
       COALESCE(SUM(total_tokens_used), 0)::text AS used
     FROM user_daily_token_usage
     WHERE user_id = $1
       AND usage_date =
         (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date`,
    [userId]
  );

  const quotaUsed = Number(quotaResult.rows[0].used);

  return {
    date: new Date().toISOString().slice(0, 10),
    timezone: "UTC",
    dailyLimit,
    quotaUsed,
    quotaUtilizationPercent:
      dailyLimit > 0
        ? Math.round((quotaUsed / dailyLimit) * 10000) / 100
        : null,
    totalTokens,
    models,
    byModel,
    tierSplit,
    providers,
    alertProvider,
    failoverCount: null,
    failoverCountAvailable: false
  };
}
