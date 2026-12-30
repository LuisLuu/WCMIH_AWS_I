import express from "express";
import { Command } from "@langchain/langgraph";
import { pool } from "../../config/db.js";
import { logger } from "../../config/logger.js";
import { getGraph } from "../../agents/graphRuntime.js";
import {
  ALLOWED_PREFERRED_PROVIDERS,
  normalizeModelTier,
  resolveProviderModelName,
  resolveUsageTier,
  withPreferredProvider
} from "../../config/models.js";
import {
  reconcileQuota,
  releaseQuota,
  reserveQuota
} from "../../services/quotaGuard.js";
import { withFailoverEventHandler } from "../../services/modelExecutionGuard.js";
import { recordProviderThrottle } from "../../services/providerLimitsService.js";
import { withTraceSpanHandler } from "../../streaming/traceSpanBus.js";
import { formatStreamError } from "../../streaming/streamErrorFormatter.js";

const DEFAULT_PREMIUM_ESTIMATED_TOKENS = 500;
const inFlightActionIds = new Set();
// pending_action_status enum in 005_pending_actions_and_quota.sql allows:
// 'PENDING', 'APPROVED', 'REJECTED', 'EXPIRED'.
export const TERMINAL_FAILURE_ACTION_STATUS = "EXPIRED";

export function isSnapshotAwaitingApproval(snapshot) {
  return Boolean(
    snapshot?.tasks?.some(
      (task) =>
        task.name === "human_approval_node" &&
        (task.interrupts?.length ?? 0) > 0
    )
  );
}

const validDecisions = new Set([
  "APPROVE",
  "DOWNGRADE",
  "REJECT"
]);

export function isBillablePremiumSpan(
  span,
  { decision, effectiveTier = "free" } = {}
) {
  if (decision === "DOWNGRADE" || decision === "REJECT") {
    return false;
  }
  const spanTier = resolveUsageTier({
    tier: span?.tier,
    modelName: span?.modelName
  });
  if (spanTier === "free") {
    return false;
  }
  if (spanTier === "premium") {
    return true;
  }
  return normalizeModelTier(effectiveTier) === "premium";
}

export function createActionsRouter({
  getGraph: resolveGraph = getGraph,
  db = pool,
  quota = {
    reserveQuota,
    reconcileQuota,
    releaseQuota
  }
} = {}) {
  const router = express.Router();
  const reserveUserQuota = quota?.reserveQuota ?? reserveQuota;
  const reconcileUserQuota = quota?.reconcileQuota ?? reconcileQuota;
  const releaseUserQuota = quota?.releaseQuota ?? releaseQuota;

  router.post("/:actionId/decide", async (req, res) => {
  const { actionId } = req.params;
  const { decision } = req.body ?? {};
  const userId = req.user?.sub;

  if (!userId) {
    return res.status(401).json({
      error: "Authentication required"
    });
  }

  if (!validDecisions.has(decision)) {
    return res.status(400).json({
      error: "Invalid decision"
    });
  }

  const uuidRegex =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  if (!uuidRegex.test(actionId) || !uuidRegex.test(userId)) {
    return res.status(400).json({
      error: "Invalid identifier"
    });
  }

  if (inFlightActionIds.has(actionId)) {
    return res.status(409).json({
      error: "Action is already being processed",
      actionResolved: false
    });
  }
  inFlightActionIds.add(actionId);

  let client = null;
  let effectiveTier = "free";
  let reservedQuotaTokens = 0;
  let reservedQuotaModel = null;
  let quotaSettled = false;
  let graphInvokeAttempted = false;
  let lockedActionId = null;

  const releaseClient = () => {
    if (client) {
      const active = client;
      client = null;
      active.release();
    }
  };

  try {
    // Phase 1: Short transaction to verify ownership, PENDING status, and expiry
    // without holding a row lock or DB pool connection across external LLM execution.
    client = await db.connect();
    await client.query("BEGIN");

    const { rows } = await client.query(
      `SELECT pa.id, pa.session_id, pa.status, pa.expires_at,
              pa.target_agent, pa.action_payload, pa.supervisor_state,
              pa.estimated_tokens
       FROM pending_actions pa
       JOIN sessions s ON s.id = pa.session_id
       WHERE pa.id = $1
         AND pa.user_id = $2
         AND s.user_id = $2
       FOR UPDATE OF pa`,
      [actionId, userId]
    );

    if (rows.length === 0) {
      await client.query("ROLLBACK");
      releaseClient();
      return res.status(404).json({
        error: "Action not found"
      });
    }

    const action = rows[0];
    lockedActionId = action.id;

    if (action.status !== "PENDING") {
      await client.query("ROLLBACK");
      releaseClient();
      return res.status(409).json({
        error: "Action already resolved",
        actionResolved: true
      });
    }

    if (new Date(action.expires_at).getTime() <= Date.now()) {
      await client.query(
        `UPDATE pending_actions
         SET status = $1, resolved_at = CURRENT_TIMESTAMP
         WHERE id = $2 AND status = 'PENDING'`,
        [TERMINAL_FAILURE_ACTION_STATUS, actionId]
      );
      await client.query("COMMIT");
      releaseClient();
      return res.status(409).json({
        error: "Action expired",
        actionResolved: true
      });
    }

    await client.query("COMMIT");
    releaseClient();

    // Phase 2: Inspect checkpoint, reserve quota, and invoke LangGraph with ZERO DB locks held.
    const graph = await resolveGraph();

    const config = {
      configurable: {
        thread_id: String(action.session_id)
      }
    };

    const snapshot = await graph.getState(config);

    const awaitingApproval = isSnapshotAwaitingApproval(snapshot);

    if (!awaitingApproval) {
      await db.query(
        `UPDATE pending_actions
         SET status = $1, resolved_at = CURRENT_TIMESTAMP
         WHERE id = $2 AND status = 'PENDING'`,
        [TERMINAL_FAILURE_ACTION_STATUS, actionId]
      );
      return res.status(409).json({
        error: "Workflow is not awaiting approval",
        actionResolved: true
      });
    }

    const actionPayload = action?.action_payload && typeof action.action_payload === "object"
      ? action.action_payload
      : {};
    const requestedProvider = req.body?.preferredProvider ?? actionPayload.preferredProvider;
    const preferredProvider =
      typeof requestedProvider === "string" &&
      ALLOWED_PREFERRED_PROVIDERS.includes(requestedProvider)
        ? requestedProvider
        : undefined;

    // WCM-69: Tier-aware quota gating on approval execution.
    // REJECT runs no LLM; DOWNGRADE routes to free tier (exempt);
    // APPROVE enforces the daily token cap on premium / monitored execution.
    if (decision !== "REJECT") {
      effectiveTier =
        decision === "DOWNGRADE"
          ? "free"
          : normalizeModelTier(
              snapshot.values?.targetModel ??
                actionPayload.targetModel ??
                "premium"
            );
      const quotaProvider =
        process.env.MOCK_AGENTS === "true" && effectiveTier === "premium"
          ? "mock"
          : (preferredProvider || "gemini");
      const quotaModelName =
        quotaProvider === "mock"
          ? "mock-model"
          : resolveProviderModelName(quotaProvider, effectiveTier);
      const estimatedTokens =
        Number.isSafeInteger(action.estimated_tokens) && action.estimated_tokens > 0
          ? action.estimated_tokens
          : DEFAULT_PREMIUM_ESTIMATED_TOKENS;

      const reservation = await reserveUserQuota({
        userId,
        provider: quotaProvider,
        modelName: quotaModelName,
        tier: effectiveTier,
        estimatedTokens
      });

      if (!reservation.allowed) {
        const status =
          reservation.reason === "DAILY_QUOTA_EXCEEDED" ? 429 : 403;
        return res.status(status).json({
          error: reservation.reason,
          message:
            reservation.reason === "DAILY_QUOTA_EXCEEDED"
              ? "Daily token quota exceeded for premium execution. Downgrade to the free tier or wait for the daily UTC reset."
              : "Requested model is not permitted under the active quota policy.",
          remainingTokens: reservation.remainingTokens ?? 0
        });
      }

      reservedQuotaTokens = reservation.reservedTokens || 0;
      reservedQuotaModel = quotaModelName;
    }

    let actualTokensUsed = 0;
    let sawBillableSpan = false;
    const capturedSpans = [];
    const capturedFailovers = [];
    const invokeStartedAt = performance.now();

    graphInvokeAttempted = true;
    const result = await withTraceSpanHandler(
      (span) => {
        if (Number.isSafeInteger(span?.totalTokens) && span.totalTokens >= 0) {
          if (isBillablePremiumSpan(span, { decision, effectiveTier })) {
            sawBillableSpan = true;
            actualTokensUsed += span.totalTokens;
          }
        }
        if (span && typeof span === "object") {
          const spanTier =
            decision === "DOWNGRADE"
              ? "free"
              : resolveUsageTier({
                  tier: span.tier,
                  modelName: span.modelName
                });
          capturedSpans.push({
            timestamp: span.timestamp || new Date().toISOString(),
            agent: span.agent || null,
            provider: span.provider || null,
            modelName: span.modelName || null,
            tier: spanTier,
            promptTokens: Number.isSafeInteger(span.promptTokens) ? span.promptTokens : null,
            completionTokens: Number.isSafeInteger(span.completionTokens) ? span.completionTokens : null,
            totalTokens: Number.isSafeInteger(span.totalTokens) ? span.totalTokens : null,
            latencyMs: Number.isSafeInteger(span.latencyMs) ? span.latencyMs : null,
            ttftMs: Number.isSafeInteger(span.ttftMs) ? span.ttftMs : null,
            tokensPerSec: Number.isFinite(span.tokensPerSec) ? span.tokensPerSec : null
          });
        }
      },
      () =>
        withFailoverEventHandler(
          (event) => {
            const reasonText = String(event?.reason || event?.error || event?.code || "");
            const failedProvider = event?.fromProvider || event?.failedProvider || event?.provider;
            if (failedProvider && /429|rate|quota|exhausted|limit/i.test(reasonText)) {
              recordProviderThrottle(failedProvider, event?.retryAfterSeconds || 60, "FAILOVER_429");
            }
            if (event && typeof event === "object") {
              capturedFailovers.push({
                fromProvider: failedProvider || null,
                toProvider: event.toProvider || null,
                ...(event.fromModel ? { fromModel: event.fromModel } : {}),
                ...(event.toModel ? { toModel: event.toModel } : {}),
                reason: event.reason || event.code || null,
                timestamp: event.timestamp || new Date().toISOString()
              });
            }
          },
          () =>
            withPreferredProvider(preferredProvider, () =>
              graph.invoke(
                new Command({
                  resume: { decision }
                }),
                config
              )
            )
        )
    );

    const executionLatencyMs = Math.max(
      0,
      Math.round(performance.now() - invokeStartedAt)
    );

    const expectedStatus =
      decision === "REJECT" ? "rejected" : "completed";

    if (result.status !== expectedStatus) {
      throw new Error("Unexpected workflow result");
    }

    const normalizedSpans =
      decision === "REJECT"
        ? []
        : capturedSpans.map((span) => ({
            ...span,
            agent: span.agent || result.specialist || "specialist"
          }));
    const modelSpan =
      normalizedSpans.length > 0
        ? normalizedSpans[normalizedSpans.length - 1]
        : null;

    const databaseStatus =
      decision === "REJECT" ? "REJECTED" : "APPROVED";

    const persistedContent =
      decision === "REJECT"
        ? "Execution rejected by operator. Specialist agent remained dormant."
        : (result.output || "Approved action completed.");

    const supervisorState = action?.supervisor_state && typeof action.supervisor_state === "object"
      ? action.supervisor_state
      : {};
    const snapshotValues = snapshot?.values && typeof snapshot.values === "object"
      ? snapshot.values
      : {};

    const resolvedRationale =
      typeof result?.rationale === "string"
        ? result.rationale
        : typeof snapshotValues.rationale === "string"
          ? snapshotValues.rationale
          : typeof actionPayload.rationale === "string"
            ? actionPayload.rationale
            : typeof supervisorState.rationale === "string"
              ? supervisorState.rationale
              : null;

    const resolvedSteps =
      Array.isArray(result?.steps) && result.steps.length > 0
        ? result.steps
        : Array.isArray(snapshotValues.steps) && snapshotValues.steps.length > 0
          ? snapshotValues.steps
          : Array.isArray(actionPayload.steps)
            ? actionPayload.steps
            : Array.isArray(supervisorState.steps)
              ? supervisorState.steps
              : [];

    const resolvedSubtasks =
      Array.isArray(result?.subtasks) && result.subtasks.length > 0
        ? result.subtasks
        : Array.isArray(snapshotValues.subtasks) && snapshotValues.subtasks.length > 0
          ? snapshotValues.subtasks
          : Array.isArray(actionPayload.subtasks)
            ? actionPayload.subtasks
            : Array.isArray(supervisorState.subtasks)
              ? supervisorState.subtasks
              : [];

    const orchestratorDecision = {
      mode:
        result?.mode ??
        snapshotValues.mode ??
        supervisorState.mode ??
        "ESCALATE",
      specialist:
        result?.specialist ??
        snapshotValues.specialist ??
        action?.target_agent ??
        supervisorState.specialist ??
        "general",
      targetModel:
        decision === "DOWNGRADE"
          ? "free"
          : (result?.targetModel ??
              snapshotValues.targetModel ??
              actionPayload.targetModel ??
              supervisorState.targetModel ??
              "premium"),
      decision,
      rationale: resolvedRationale,
      steps: resolvedSteps,
      subtasks: resolvedSubtasks
    };

    const subtaskResults =
      decision === "REJECT"
        ? []
        : Array.isArray(result?.subtaskResults)
          ? result.subtaskResults
          : [];

    const ragSources =
      decision === "REJECT"
        ? []
        : Array.isArray(result?.ragSources)
          ? result.ragSources
          : [];

    const persistedMetadata = {
      actionId,
      decision,
      targetModel:
        decision === "DOWNGRADE"
          ? "free"
          : (result.targetModel ?? null),
      orchestratorDecision,
      ...(subtaskResults.length > 0 ? { subtaskResults } : {}),
      ...(ragSources.length > 0 ? { sources: ragSources } : {}),
      ...(modelSpan ? { modelSpan } : {}),
      ...(normalizedSpans.length > 0 ? { modelSpans: normalizedSpans } : {}),
      ...(capturedFailovers.length > 0 ? { failovers: capturedFailovers } : {}),
      ...(decision === "REJECT" ? {} : { latencyMs: executionLatencyMs })
    };

    // Phase 3: Short transaction to persist resolution & assistant/system message atomically.
    client = await db.connect();
    await client.query("BEGIN");

    await client.query(
      `UPDATE pending_actions
       SET status = $1, resolved_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [databaseStatus, actionId]
    );

    await client.query(
      `INSERT INTO session_messages (session_id, role, content, agent, metadata)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [
        action.session_id,
        decision === "REJECT" ? "system" : "assistant",
        persistedContent,
        result.specialist ?? "specialist",
        JSON.stringify(persistedMetadata)
      ]
    );

    await client.query(
      `UPDATE sessions
       SET updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [action.session_id]
    );

    await client.query("COMMIT");
    releaseClient();

    if (reservedQuotaTokens > 0 && reservedQuotaModel && !quotaSettled) {
      quotaSettled = true;
      if (sawBillableSpan) {
        await reconcileUserQuota({
          userId,
          modelName: reservedQuotaModel,
          reservedTokens: reservedQuotaTokens,
          actualTokens: actualTokensUsed
        }).catch((reconcileErr) =>
          (req.log || logger).error(
            { component: "actions/quota", err: reconcileErr },
            "Failed to reconcile approval quota"
          )
        );
      } else {
        await releaseUserQuota({
          userId,
          modelName: reservedQuotaModel,
          tokens: reservedQuotaTokens
        }).catch((releaseErr) =>
          (req.log || logger).error(
            { component: "actions/quota", err: releaseErr },
            "Failed to release unused approval quota"
          )
        );
      }
    }

    return res.json({
      status: result.status,
      threadId: String(action.session_id),
      decision,
      specialist: result.specialist ?? null,
      targetModel:
        decision === "DOWNGRADE"
          ? "free"
          : (result.targetModel ?? null),
      output: result.output ?? null,
      orchestratorDecision,
      ...(subtaskResults.length > 0 ? { subtaskResults } : {}),
      ...(ragSources.length > 0 ? { sources: ragSources } : {}),
      modelSpan,
      modelSpans: normalizedSpans,
      latencyMs: decision === "REJECT" ? null : executionLatencyMs
    });
  } catch (error) {
    if (client) {
      await client.query("ROLLBACK").catch(() => {});
      releaseClient();
    }

    if (reservedQuotaTokens > 0 && reservedQuotaModel && !quotaSettled) {
      quotaSettled = true;
      await releaseUserQuota({
        userId,
        modelName: reservedQuotaModel,
        tokens: reservedQuotaTokens
      }).catch((releaseErr) =>
        (req.log || logger).error(
          { component: "actions/quota", err: releaseErr },
          "Failed to release approval quota after error"
        )
      );
    }

    let actionResolved = false;
    if (graphInvokeAttempted && lockedActionId) {
      try {
        await db.query(
          `UPDATE pending_actions
           SET status = $1, resolved_at = CURRENT_TIMESTAMP
           WHERE id = $2 AND status = 'PENDING'`,
          [TERMINAL_FAILURE_ACTION_STATUS, lockedActionId]
        );
        actionResolved = true;
      } catch (reconcileErr) {
        (req.log || logger).error(
          { component: "actions", err: reconcileErr },
          "Failed to mark pending action terminal after invoke failure"
        );
      }
    }

    (req.log || logger).error({ component: "actions", err: error }, "Approval workflow failed");

    const formatted = formatStreamError(error);
    if (
      formatted.code === "NO_API_KEY_CONFIGURED" ||
      formatted.code === "NO_AI_PROVIDER_CONFIGURED" ||
      formatted.code === "KEY_DECRYPTION_FAILED"
    ) {
      return res.status(400).json({
        error: formatted.message,
        code: formatted.code,
        message: formatted.message,
        retryable: false,
        actionResolved
      });
    }
    if (
      formatted.code === "PROVIDER_UNAVAILABLE" ||
      formatted.code === "RATE_LIMIT_EXCEEDED"
    ) {
      return res.status(503).json({
        error: "PROVIDER_UNAVAILABLE",
        code: formatted.code,
        message:
          "Our AI providers are very busy right now. Please try again in a moment.",
        retryable: true,
        actionResolved
      });
    }

    return res.status(500).json({
      error: "Approval processing failed",
      code: "APPROVAL_EXECUTION_FAILED",
      message: actionResolved
        ? "Could not complete this request because execution failed. Please try sending your message again."
        : "Approval processing failed.",
      retryable: actionResolved,
      actionResolved
    });
  } finally {
    inFlightActionIds.delete(actionId);
    releaseClient();
  }
});

  return router;
}

export default createActionsRouter();
