
import { pool } from "../config/db.js";
import {
  LIVE_PROVIDER_MODELS,
  PREMIUM_PROVIDER_MODELS,
  normalizeModelTier,
  resolveProviderModelName
} from "../config/models.js";

// Local MVP: trusted mock model monitored under the daily token cap.
const MONITORED_MOCK_MODELS = new Set([
  "mock:mock-model"
]);

const MAX_TOKENS = 2147483647;

function validTokens(value) {
  return Number.isSafeInteger(value) &&
    value > 0 &&
    value <= MAX_TOKENS;
}

/**
 * WCM-69: Classify a provider/model/tier tuple for quota enforcement.
 * - Free-tier live models (e.g. gemini-3.5-flash-lite) are exempt from hard daily spend blocks.
 * - Premium live models (e.g. gemini-3-flash-preview) and monitored mock execution enforce daily caps.
 * - Unrecognized / unauthorized paid models fail closed with ZERO_DOLLAR_POLICY.
 */
export function classifyQuotaPolicy({ provider, modelName, tier } = {}) {
  const normalizedProvider = typeof provider === "string"
    ? provider.trim().toLowerCase()
    : "";
  const normalizedModel = typeof modelName === "string"
    ? modelName.trim()
    : "";

  if (!normalizedProvider || !normalizedModel) {
    return {
      allowed: false,
      exempt: false,
      reason: "ZERO_DOLLAR_POLICY"
    };
  }

  if (MONITORED_MOCK_MODELS.has(`${normalizedProvider}:${normalizedModel}`)) {
    return {
      allowed: true,
      exempt: false,
      tier: "monitored"
    };
  }

  const freeModel = Object.hasOwn(LIVE_PROVIDER_MODELS, normalizedProvider)
    ? LIVE_PROVIDER_MODELS[normalizedProvider]
    : null;
  const premiumDefaultModel = Object.hasOwn(PREMIUM_PROVIDER_MODELS, normalizedProvider)
    ? PREMIUM_PROVIDER_MODELS[normalizedProvider]
    : null;
  const premiumResolvedModel = premiumDefaultModel
    ? resolveProviderModelName(normalizedProvider, "premium")
    : null;

  const isFreeModel = Boolean(freeModel && normalizedModel === freeModel);
  const isPremiumModel = Boolean(
    (premiumDefaultModel && normalizedModel === premiumDefaultModel) ||
    (premiumResolvedModel && normalizedModel === premiumResolvedModel)
  );
  const requestedTier =
    tier !== undefined && tier !== null && String(tier).trim() !== ""
      ? normalizeModelTier(tier)
      : null;

  // Fail-safe: premium models are always subject to daily quota enforcement
  // even if a caller passes tier="free".
  if (isPremiumModel && (!isFreeModel || requestedTier === "premium")) {
    return {
      allowed: true,
      exempt: false,
      tier: "premium"
    };
  }

  if (isFreeModel) {
    if (requestedTier === "premium") {
      return {
        allowed: true,
        exempt: false,
        tier: "premium"
      };
    }

    return {
      allowed: true,
      exempt: true,
      tier: "free"
    };
  }

  // Fail closed: paid or unknown models are blocked.
  return {
    allowed: false,
    exempt: false,
    reason: "ZERO_DOLLAR_POLICY"
  };
}

/**
 * Reserve tokens before a model call.
 * Exempts configured free-tier live models from hard daily spend blocks,
 * while locking the user row on premium / monitored paths to prevent
 * concurrent requests from exceeding the daily quota.
 */
export async function reserveQuota({
  userId,
  provider,
  modelName,
  estimatedTokens,
  tier
}) {
  if (
    typeof userId !== "string" ||
    !/^[0-9a-f-]{36}$/i.test(userId) ||
    typeof provider !== "string" ||
    typeof modelName !== "string" ||
    !modelName.trim() ||
    modelName.length > 100 ||
    !validTokens(estimatedTokens)
  ) {
    throw new Error("INVALID_QUOTA_REQUEST");
  }

  const policy = classifyQuotaPolicy({ provider, modelName, tier });

  if (!policy.allowed) {
    return {
      allowed: false,
      reason: policy.reason
    };
  }

  if (policy.exempt) {
    return {
      allowed: true,
      exempt: true,
      tier: policy.tier,
      reservedTokens: 0,
      remainingTokens: null
    };
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const userResult = await client.query(
      `SELECT daily_token_limit
       FROM users
       WHERE id = $1
       FOR UPDATE`,
      [userId]
    );

    if (userResult.rowCount === 0) {
      await client.query("ROLLBACK");
      return {
        allowed: false,
        reason: "USER_NOT_FOUND"
      };
    }

    const limit = userResult.rows[0].daily_token_limit;

    if (!Number.isSafeInteger(limit) || limit < 0) {
      throw new Error("INVALID_DAILY_LIMIT");
    }

    const usageResult = await client.query(
      `SELECT
         COALESCE(SUM(total_tokens_used), 0)::text
         AS used
       FROM user_daily_token_usage
       WHERE user_id = $1
         AND usage_date =
           (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date`,
      [userId]
    );

    const used = Number(usageResult.rows[0].used);
    const remaining = limit - used;

    if (!Number.isSafeInteger(used) || used < 0) {
      throw new Error("INVALID_USAGE");
    }

    if (estimatedTokens > remaining) {
      await client.query("ROLLBACK");

      return {
        allowed: false,
        reason: "DAILY_QUOTA_EXCEEDED",
        remainingTokens: Math.max(0, remaining)
      };
    }

    await client.query(
      `INSERT INTO user_daily_token_usage
         (user_id, model_name, usage_date,
          total_tokens_used)
       VALUES (
         $1, $2,
         (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date,
         $3
       )
       ON CONFLICT (user_id, model_name, usage_date)
       DO UPDATE SET
         total_tokens_used =
           user_daily_token_usage.total_tokens_used
           + EXCLUDED.total_tokens_used`,
      [userId, modelName, estimatedTokens]
    );

    await client.query("COMMIT");

    return {
      allowed: true,
      exempt: false,
      tier: policy.tier,
      reservedTokens: estimatedTokens,
      remainingTokens: remaining - estimatedTokens
    };

  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Release unused reserved tokens.
 *
 * For a failed request, release all reserved tokens.
 * For a successful request, release the difference
 * between reserved and actual usage.
 */
export async function releaseQuota({
  userId,
  modelName,
  tokens
}) {
  if (
    typeof userId !== "string" ||
    !/^[0-9a-f-]{36}$/i.test(userId) ||
    typeof modelName !== "string" ||
    !modelName ||
    modelName.length > 100 ||
    !Number.isSafeInteger(tokens) ||
    tokens < 0
  ) {
    throw new Error("INVALID_RELEASE_REQUEST");
  }

  if (tokens === 0) {
    return {
      released: true,
      remainingReservedTokens: null
    };
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const result = await client.query(
      `UPDATE user_daily_token_usage
       SET total_tokens_used =
         total_tokens_used - $3
       WHERE user_id = $1
         AND model_name = $2
         AND usage_date =
           (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date
         AND total_tokens_used >= $3
       RETURNING total_tokens_used`,
      [userId, modelName, tokens]
    );

    if (result.rowCount !== 1) {
      throw new Error("QUOTA_RELEASE_FAILED");
    }

    await client.query("COMMIT");

    return {
      released: true,
      remainingReservedTokens:
        result.rows[0].total_tokens_used
    };

  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Reconcile a prior quota reservation against actual token usage.
 * Refunds unused tokens via releaseQuota(), or records positive overage
 * if actual consumption exceeded the initial estimate.
 */
export async function reconcileQuota({
  userId,
  modelName,
  reservedTokens,
  actualTokens
}) {
  if (
    typeof userId !== "string" ||
    !/^[0-9a-f-]{36}$/i.test(userId) ||
    typeof modelName !== "string" ||
    !modelName ||
    modelName.length > 100 ||
    !Number.isSafeInteger(reservedTokens) ||
    reservedTokens < 0 ||
    !Number.isSafeInteger(actualTokens) ||
    actualTokens < 0
  ) {
    throw new Error("INVALID_RECONCILE_REQUEST");
  }

  if (reservedTokens === 0) {
    return {
      reconciled: true,
      releasedTokens: 0,
      addedTokens: 0
    };
  }

  if (actualTokens < reservedTokens) {
    const unused = reservedTokens - actualTokens;
    await releaseQuota({ userId, modelName, tokens: unused });
    return {
      reconciled: true,
      releasedTokens: unused,
      addedTokens: 0
    };
  }

  if (actualTokens === reservedTokens) {
    return {
      reconciled: true,
      releasedTokens: 0,
      addedTokens: 0
    };
  }

  const overage = actualTokens - reservedTokens;
  if (overage > MAX_TOKENS) {
    throw new Error("INVALID_RECONCILE_REQUEST");
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    await client.query(
      `INSERT INTO user_daily_token_usage
         (user_id, model_name, usage_date, total_tokens_used)
       VALUES (
         $1, $2,
         (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date,
         $3
       )
       ON CONFLICT (user_id, model_name, usage_date)
       DO UPDATE SET
         total_tokens_used =
           user_daily_token_usage.total_tokens_used
           + EXCLUDED.total_tokens_used`,
      [userId, modelName, overage]
    );

    await client.query("COMMIT");

    return {
      reconciled: true,
      releasedTokens: 0,
      addedTokens: overage
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
