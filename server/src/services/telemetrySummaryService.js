
/**
 * WCM-56: Live telemetry summary.
 * Aggregates persisted token usage for the current user.
 *
 * Failover counters will be connected to the
 * real provider failover event source separately.
 */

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
         AS total_tokens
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

  const models = usageResult.rows.map(row => ({
    provider: row.provider,
    modelName: row.model_name,
    promptTokens: Number(row.prompt_tokens),
    completionTokens: Number(row.completion_tokens),
    totalTokens: Number(row.total_tokens)
  }));

  const totalTokens = models.reduce(
    (sum, model) => sum + model.totalTokens,
    0
  );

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
    failoverCount: null,
    failoverCountAvailable: false
  };
}
