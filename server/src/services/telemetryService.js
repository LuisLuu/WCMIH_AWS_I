
import { pool } from "../config/db.js";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requiredText(value, field, maxLength) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > maxLength
  ) {
    throw new Error(`Invalid ${field}`);
  }

  return value.trim();
}

function tokenCount(value, field) {
  if (
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > 2147483647
  ) {
    throw new Error(`Invalid ${field}`);
  }

  return value;
}

/**
 * WCM-30: Record actual AI model usage.
 *
 * No API keys, prompts or model responses
 * should be stored in telemetry.
 */
export async function logModelUsage(data, db = pool) {
  const {
    userId,
    sessionId = null,
    provider,
    agentId,
    modelName,
    promptTokens,
    completionTokens,
    latencyMs = null
  } = data;

  if (
    typeof userId !== "string" ||
    !UUID_PATTERN.test(userId)
  ) {
    throw new Error("Invalid userId");
  }

  if (
    sessionId !== null &&
    (typeof sessionId !== "string" ||
      !UUID_PATTERN.test(sessionId))
  ) {
    throw new Error("Invalid sessionId");
  }

  const safeProvider = requiredText(
    provider, "provider", 50
  );

  const safeAgentId = requiredText(
    agentId, "agentId", 50
  );

  const safeModelName = requiredText(
    modelName, "modelName", 100
  );

  const input = tokenCount(
    promptTokens, "promptTokens"
  );

  const output = tokenCount(
    completionTokens, "completionTokens"
  );

  const total = input + output;

  if (total > 2147483647) {
    throw new Error("Token total exceeds limit");
  }

  if (
    latencyMs !== null &&
    (!Number.isSafeInteger(latencyMs) ||
      latencyMs < 0 ||
      latencyMs > 2147483647)
  ) {
    throw new Error("Invalid latencyMs");
  }

  const result = await db.query(
    `INSERT INTO telemetry_logs (
      user_id,
      session_id,
      provider,
      agent_id,
      model_name,
      prompt_tokens,
      completion_tokens,
      total_tokens,
      latency_ms
    )
    VALUES (
      $1, $2, $3, $4, $5,
      $6, $7, $8, $9
    )
    RETURNING id, user_id, provider,
      model_name, total_tokens, created_at`,
    [
      userId,
      sessionId,
      safeProvider,
      safeAgentId,
      safeModelName,
      input,
      output,
      total,
      latencyMs
    ]
  );

  return result.rows[0];
}

function requireUserId(userId) {
  if (
    typeof userId !== "string" ||
    !UUID_PATTERN.test(userId)
  ) {
    throw new Error("Invalid userId");
  }
}

function safeAggregate(value, field) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid ${field}`);
  }

  return parsed;
}

const UTC_DAY_FILTER = `
  created_at >= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date
    AT TIME ZONE 'UTC'
  AND created_at < ((CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date + 1)
    AT TIME ZONE 'UTC'`;

export async function getDailyModelUsage(userId, db = pool) {
  requireUserId(userId);

  const { rows } = await db.query(
    `SELECT provider, model_name,
       COALESCE(SUM(prompt_tokens), 0)::text AS prompt_tokens,
       COALESCE(SUM(completion_tokens), 0)::text AS completion_tokens,
       COALESCE(SUM(total_tokens), 0)::text AS total_tokens
     FROM telemetry_logs
     WHERE user_id = $1 AND ${UTC_DAY_FILTER}
     GROUP BY provider, model_name
     ORDER BY provider, model_name`,
    [userId]
  );

  return rows.map(row => ({
    provider: row.provider,
    modelName: row.model_name,
    promptTokens: safeAggregate(row.prompt_tokens, "prompt tokens"),
    completionTokens: safeAggregate(
      row.completion_tokens,
      "completion tokens"
    ),
    totalTokens: safeAggregate(row.total_tokens, "total tokens")
  }));
}

export async function recordModelFailover({
  userId,
  streamId,
  fromModel,
  toModel
}, db = pool) {
  requireUserId(userId);

  if (
    typeof streamId !== "string" ||
    !UUID_PATTERN.test(streamId) ||
    typeof fromModel !== "string" ||
    !fromModel.trim() ||
    fromModel.length > 100 ||
    typeof toModel !== "string" ||
    !toModel.trim() ||
    toModel.length > 100 ||
    fromModel === toModel
  ) {
    throw new Error("Invalid failover event");
  }

  await db.query(
    `INSERT INTO model_failover_events
       (user_id, stream_id, from_model, to_model)
     VALUES ($1, $2, $3, $4)`,
    [userId, streamId, fromModel.trim(), toModel.trim()]
  );
}

export async function getDailyFailoverCount(userId, db = pool) {
  requireUserId(userId);

  const { rows } = await db.query(
    `SELECT COUNT(*)::text AS count
     FROM model_failover_events
     WHERE user_id = $1 AND ${UTC_DAY_FILTER}`,
    [userId]
  );

  return safeAggregate(rows[0]?.count, "failover count");
}
