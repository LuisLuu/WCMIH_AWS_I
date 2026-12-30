import {
  ALLOWED_PREFERRED_PROVIDERS,
  normalizeModelTier,
  resolveProviderModelName,
  withPreferredProvider
} from "../../config/models.js";
import { isBillablePremiumSpan } from "./actions.js";
import {
  reconcileQuota,
  releaseQuota,
  reserveQuota
} from "../../services/quotaGuard.js";
import { recordProviderThrottle } from "../../services/providerLimitsService.js";
import { withTraceSpanHandler } from "../../streaming/traceSpanBus.js";
import {
  getStreamErrorDiagnostics,
  formatStreamError,
  isAbortError
} from "../../streaming/streamErrorFormatter.js";
import { withFailoverEventHandler } from "../../services/modelExecutionGuard.js";
import { getGraphRuntime } from "../../agents/graphRuntime.js";
import {
  normalizeRoutingPreference,
  withRoutingPreference
} from "../../agents/routingPreference.js";
import { withUserDocumentContext } from "../../agents/supervisor.js";
import {
  runGraphStream,
  runMockStream,
  sendSSE
} from "../../streaming/streamService.js";
import { pool } from "../../config/db.js";
import { logger } from "../../config/logger.js";
import express from "express";
import { randomUUID } from "node:crypto";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ROUTING_DOCUMENT_NAMES = 10;

export async function loadUserDocumentNames(
  userId,
  { db = pool, limit = MAX_ROUTING_DOCUMENT_NAMES } = {}
) {
  if (!userId || typeof userId !== "string") {
    return [];
  }
  try {
    const { rows } = await db.query(
      `SELECT file_name
       FROM document_memories
       WHERE user_id = $1
         AND file_name IS NOT NULL
         AND TRIM(file_name) <> ''
       GROUP BY file_name
       ORDER BY MAX(created_at) DESC
       LIMIT $2`,
      [userId, limit]
    );
    return rows
      .map((row) => (typeof row?.file_name === "string" ? row.file_name.trim() : ""))
      .filter(Boolean)
      .slice(0, limit);
  } catch (err) {
    logger.warn({ component: "stream", err }, "Failed to load user document names for routing");
    return [];
  }
}
const MAX_SELECTED_DOCUMENTS = 10;

async function resolveSelectedUserDocuments(userId, rawDocumentIds, { db = pool } = {}) {
  if (rawDocumentIds === undefined || rawDocumentIds === null) {
    return { ids: [], names: [], documents: [] };
  }

  if (
    !Array.isArray(rawDocumentIds) ||
    rawDocumentIds.length > MAX_SELECTED_DOCUMENTS ||
    rawDocumentIds.some((id) => typeof id !== "string" || !UUID_REGEX.test(id))
  ) {
    const err = new Error("INVALID_DOCUMENT_IDS");
    err.status = 400;
    err.code = "INVALID_DOCUMENT_IDS";
    throw err;
  }

  const uniqueIds = [...new Set(rawDocumentIds)];
  if (uniqueIds.length === 0) {
    return { ids: [], names: [], documents: [] };
  }

  const { rows } = await db.query(
    `SELECT
       COALESCE(
         document_id,
         (ARRAY_AGG(id ORDER BY created_at ASC))[1]
       ) AS id,
       file_name
     FROM document_memories
     WHERE user_id = $1
       AND (document_id = ANY($2::uuid[]) OR id = ANY($2::uuid[]))
     GROUP BY file_name, document_id
     ORDER BY MAX(created_at) DESC`,
    [userId, uniqueIds]
  );

  if (rows.length === 0) {
    const err = new Error("Selected document(s) were not found in your Documents vault.");
    err.status = 404;
    err.code = "DOCUMENT_NOT_FOUND";
    throw err;
  }

  const documents = rows.map((row) => ({
    id: row.id,
    fileName: row.file_name
  }));

  return {
    ids: documents.map((d) => d.id),
    names: documents.map((d) => d.fileName).filter(Boolean),
    documents
  };
}
// Active streams exist only in this Node process.
const activeStreams = new Map();
// Synchronous reservation set preventing TOCTOU concurrent stream setup on the same sessionId.
const pendingSessionLocks = new Set();

async function ensureSessionForStream({ userId, requestedSessionId, prompt }) {
  const autoTitle = prompt.trim().slice(0, 80);

  if (requestedSessionId) {
    if (typeof requestedSessionId !== "string" || !UUID_REGEX.test(requestedSessionId)) {
      const err = new Error("INVALID_SESSION_ID");
      err.status = 400;
      throw err;
    }

    const { rows } = await pool.query(
      `SELECT id, title FROM sessions WHERE id = $1 AND user_id = $2`,
      [requestedSessionId, userId]
    );

    if (rows.length === 0) {
      const err = new Error("SESSION_NOT_FOUND");
      err.status = 404;
      throw err;
    }

    const pendingCheck = await pool.query(
      `SELECT id FROM pending_actions
       WHERE session_id = $1
         AND user_id = $2
         AND status = 'PENDING'
         AND expires_at > CURRENT_TIMESTAMP
       LIMIT 1`,
      [requestedSessionId, userId]
    );

    if (pendingCheck.rows.length > 0) {
      const err = new Error("Resolve the pending approval checkpoint before sending a new message.");
      err.status = 409;
      err.code = "PENDING_APPROVAL_EXISTS";
      throw err;
    }

    if (rows[0].title === "New Chat") {
      await pool.query(
        `UPDATE sessions SET title = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
        [autoTitle, requestedSessionId]
      );
    } else {
      await pool.query(
        `UPDATE sessions SET updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [requestedSessionId]
      );
    }

    return requestedSessionId;
  }

  const newSessionId = randomUUID();
  await pool.query(
    `INSERT INTO sessions (id, user_id, title, workspace_type)
     VALUES ($1, $2, $3, 'CHAT')`,
    [newSessionId, userId, autoTitle]
  );

  return newSessionId;
}

async function saveSessionMessage({ sessionId, role, content, agent = null, metadata = {} }) {
  if (!content || !content.trim()) return;
  const safeMetadata = metadata && typeof metadata === "object" ? metadata : {};
  await pool.query(
    `INSERT INTO session_messages (session_id, role, content, agent, metadata)
     VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [sessionId, role, content, agent, JSON.stringify(safeMetadata)]
  );
  await pool.query(
    `UPDATE sessions SET updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
    [sessionId]
  );
}

async function createPendingActionRecord({
  userId,
  threadId,
  prompt,
  specialist,
  targetModel,
  steps,
  rationale = null,
  subtasks = [],
  stateValues
}) {
  const safeSteps = Array.isArray(steps) ? steps : [];
  const safeRationale =
    typeof rationale === "string"
      ? rationale
      : (typeof stateValues?.rationale === "string" ? stateValues.rationale : null);
  const safeSubtasks = Array.isArray(subtasks)
    ? subtasks
    : (Array.isArray(stateValues?.subtasks) ? stateValues.subtasks : []);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    await client.query(
      `INSERT INTO sessions (id, user_id, title, workspace_type)
       VALUES ($1, $2, $3, 'CHAT')
       ON CONFLICT (id) DO UPDATE SET updated_at = CURRENT_TIMESTAMP`,
      [threadId, userId, prompt.slice(0, 120)]
    );

    const { rows } = await client.query(
      `INSERT INTO pending_actions (
         user_id,
         session_id,
         action_type,
         target_agent,
         status,
         action_payload,
         supervisor_state,
         estimated_tokens
       )
       VALUES ($1, $2, $3, $4, 'PENDING', $5::jsonb, $6::jsonb, $7)
       RETURNING id, session_id, expires_at`,
      [
        userId,
        threadId,
        "ESCALATED_EXECUTION",
        specialist || "general",
        JSON.stringify({
          prompt,
          targetModel,
          steps: safeSteps,
          rationale: safeRationale,
          subtasks: safeSubtasks
        }),
        JSON.stringify(stateValues || {}),
        500
      ]
    );

    await client.query("COMMIT");

    return {
      actionId: rows[0].id,
      sessionId: rows[0].session_id,
      expiresAt: rows[0].expires_at,
      specialist,
      targetModel,
      steps: safeSteps,
      rationale: safeRationale,
      subtasks: safeSubtasks
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    logger.error({ component: "stream/hitl", err }, "Failed to persist pending action");
    return {
      specialist,
      targetModel,
      steps: safeSteps,
      rationale: safeRationale,
      subtasks: safeSubtasks
    };
  } finally {
    client.release();
  }
}

export function createStreamRouter({
  getGraphRuntime: resolveGraphRuntime = getGraphRuntime
} = {}) {
  const router = express.Router();

  router.post("/stream", async (req, res) => {
  const userId = req.user?.sub;
  const prompt = req.body?.prompt;
  const preferredProvider = req.body?.preferredProvider;
  const routingPreference = normalizeRoutingPreference(req.body?.routingPreference);
  const hasSessionId =
    req.body?.sessionId !== undefined &&
    req.body?.sessionId !== null &&
    req.body?.sessionId !== "";
  const requestedSessionId = hasSessionId ? req.body.sessionId : null;

  if (!userId) {
    return res.status(401).json({
      error: "UNAUTHORIZED"
    });
  }

  if (
    typeof prompt !== "string" ||
    !prompt.trim() ||
    prompt.length > 5000
  ) {
    return res.status(400).json({
      error: "INVALID_PROMPT"
    });
  }
  // WCM-62: Validate manually selected AI provider.
  if (
    preferredProvider !== undefined &&
    (
      typeof preferredProvider !== "string" ||
      !ALLOWED_PREFERRED_PROVIDERS.includes(preferredProvider)
    )
  ) {
    return res.status(400).json({
      error: "INVALID_PREFERRED_PROVIDER",
      allowedProviders: ALLOWED_PREFERRED_PROVIDERS
    });
  }
  if (requestedSessionId !== null) {
    if (typeof requestedSessionId !== "string" || !UUID_REGEX.test(requestedSessionId)) {
      return res.status(400).json({
        error: "INVALID_SESSION_ID"
      });
    }

    const alreadyActive =
      pendingSessionLocks.has(requestedSessionId) ||
      Array.from(activeStreams.values()).some(
        (stream) => stream.sessionId === requestedSessionId
      );
    if (alreadyActive) {
      return res.status(409).json({
        error: "SESSION_STREAM_ALREADY_ACTIVE"
      });
    }
    pendingSessionLocks.add(requestedSessionId);
  }

  let pendingLockHeld = requestedSessionId !== null;
  const releasePendingSessionLock = () => {
    if (pendingLockHeld && requestedSessionId !== null) {
      pendingSessionLocks.delete(requestedSessionId);
      pendingLockHeld = false;
    }
  };

  let selectedDocs = { ids: [], names: [], documents: [] };
  try {
    selectedDocs = await resolveSelectedUserDocuments(userId, req.body?.documentIds);
  } catch (err) {
    releasePendingSessionLock();
    return res.status(err.status || 400).json({
      error: err.code || "INVALID_DOCUMENT_IDS",
      message: err.message
    });
  }
  const useMock = process.env.WCM39_MOCK_GRAPH === "true";

  // WCM-69: Tier-aware quota gating.
  // Free-tier routing (e.g. gemini-3.5-flash-lite) is exempt from hard daily spend blocks;
  // premium / monitored paths reserve quota up front and reconcile/release after execution.
  let quotaReservation = { allowed: true, exempt: true, reservedTokens: 0 };
  let quotaModelName = null;
  let quotaTier = "free";
  let quotaSettled = false;

  if (!useMock) {
    quotaTier = normalizeModelTier(req.body?.tier);
    const quotaProvider =
      process.env.MOCK_AGENTS === "true" && quotaTier === "premium"
        ? "mock"
        : (preferredProvider || "gemini");
    quotaModelName =
      quotaProvider === "mock"
        ? "mock-model"
        : resolveProviderModelName(quotaProvider, quotaTier);
    const estimatedTokens = Math.max(
      500,
      Math.min(4000, Math.ceil(prompt.trim().length / 4) + 500)
    );

    try {
      quotaReservation = await reserveQuota({
        userId,
        provider: quotaProvider,
        modelName: quotaModelName,
        tier: quotaTier,
        estimatedTokens
      });
    } catch (err) {
      releasePendingSessionLock();
      (req.log || logger).error({ component: "stream/quota", err }, "Stream quota reservation failed");
      return res.status(500).json({
        error: "QUOTA_CHECK_FAILED",
        message: "Failed to verify daily token quota."
      });
    }

    if (!quotaReservation.allowed) {
      releasePendingSessionLock();
      const status =
        quotaReservation.reason === "DAILY_QUOTA_EXCEEDED" ? 429 : 403;
      return res.status(status).json({
        error: quotaReservation.reason,
        message:
          quotaReservation.reason === "DAILY_QUOTA_EXCEEDED"
            ? "Daily token quota exceeded. Use the free tier or wait for the daily UTC reset."
            : "Requested model is not permitted under the active quota policy.",
        remainingTokens: quotaReservation.remainingTokens ?? 0
      });
    }
  }

  let sessionId;
  try {
    sessionId = await ensureSessionForStream({
      userId,
      requestedSessionId,
      prompt
    });
   await saveSessionMessage({
      sessionId,
      role: "user",
      content: prompt.trim(),
      metadata: selectedDocs.documents.length > 0
        ? { selectedDocuments: selectedDocs.documents }
        : {}
    });
  } catch (err) {
    releasePendingSessionLock();
    if (quotaReservation.reservedTokens > 0 && quotaModelName && !quotaSettled) {
      quotaSettled = true;
      await releaseQuota({
        userId,
        modelName: quotaModelName,
        tokens: quotaReservation.reservedTokens
      }).catch((releaseErr) =>
        (req.log || logger).error(
          { component: "stream/quota", err: releaseErr },
          "Failed to release stream quota after session error"
        )
      );
    }
    return res.status(err.status || 500).json({
      error: err.code || err.message || "SESSION_ERROR",
      message: err.message
    });
  }

  const streamId = randomUUID();
  const controller = new AbortController();

  activeStreams.set(streamId, {
    userId,
    sessionId,
    controller
  });
  releasePendingSessionLock();

  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");

  res.flushHeaders();

  const onClose = () => {
    if (!res.writableEnded && !controller.signal.aborted) {
      controller.abort(new Error("CLIENT_DISCONNECTED"));
    }
  };

  const onSocketError = () => {
    if (!controller.signal.aborted) {
      controller.abort(new Error("CLIENT_DISCONNECTED"));
    }
  };

  res.once("close", onClose);
  res.once("error", onSocketError);

  const heartbeat = setInterval(() => {
    if (!res.destroyed && !res.writableEnded && !res.socket?.destroyed) {
      try {
        res.write(": heartbeat\n\n");
      } catch {
        if (!controller.signal.aborted) {
          controller.abort(new Error("CLIENT_DISCONNECTED"));
        }
      }
    }
  }, 15000);

  let committedAssistantBuffer = "";
  let currentAttemptBuffer = "";
  let assistantAgent = "specialist";
  let lastOrchestratorDecision = null;
  let capturedSources = [];
  let actualTokensUsed = 0;
  let sawBillableSpan = false;
  const capturedSpans = [];
  const capturedFailovers = [];
  const streamStartedAt = performance.now();

  const settleStreamQuota = async () => {
    if (quotaSettled || quotaReservation.reservedTokens <= 0 || !quotaModelName) {
      return;
    }
    quotaSettled = true;

    try {
      if (sawBillableSpan) {
        await reconcileQuota({
          userId,
          modelName: quotaModelName,
          reservedTokens: quotaReservation.reservedTokens,
          actualTokens: actualTokensUsed
        });
      } else {
        await releaseQuota({
          userId,
          modelName: quotaModelName,
          tokens: quotaReservation.reservedTokens
        });
      }
    } catch (releaseErr) {
      (req.log || logger).error({ component: "stream/quota", err: releaseErr }, "Failed to reconcile stream quota");
    }
  };

  try {
    sendSSE(res, "ready", {
      streamId,
      sessionId,
      status: "streaming",
      routingPreference
    });

    const send = async (event, data) => {
      if (controller.signal.aborted) return;
      if (event === "orchestrator_decision" && data && typeof data === "object") {
        lastOrchestratorDecision = data;
      } else if (event === "sources" && Array.isArray(data?.sources)) {
        capturedSources = data.sources;
      } else if (event === "token" && typeof data?.content === "string") {
        currentAttemptBuffer += data.content;
        if (data.agent) assistantAgent = data.agent;
      } else if (event === "model_span") {
        if (currentAttemptBuffer) {
          committedAssistantBuffer += currentAttemptBuffer;
          currentAttemptBuffer = "";
        }
      } else if (event === "failover") {
        // Only discard partial tokens from the currently retrying model attempt,
        // preserving already-completed subtask output in committedAssistantBuffer.
        currentAttemptBuffer = "";
        if (data && typeof data === "object") {
          capturedFailovers.push({
            fromProvider: data.fromProvider || data.failedProvider || data.provider || null,
            toProvider: data.toProvider || null,
            ...(data.fromModel ? { fromModel: data.fromModel } : {}),
            ...(data.toModel ? { toModel: data.toModel } : {}),
            reason: data.reason || data.code || null,
            timestamp: data.timestamp || new Date().toISOString()
          });
        }
      }
      if (!sendSSE(res, event, data)) {
        if (!controller.signal.aborted) {
          controller.abort(new Error("CLIENT_DISCONNECTED"));
        }
      }
    };

    const result = useMock
      ? await runMockStream({
          signal: controller.signal,
          delayMs: 500,
          send
        })
      : await (async () => {
          const { graph } = await resolveGraphRuntime();
          if (controller.signal.aborted) {
            return { status: "cancelled" };
          }

          const userDocumentNames =
  selectedDocs.names.length > 0
    ? selectedDocs.names
    : await loadUserDocumentNames(userId);
          if (controller.signal.aborted) {
            return { status: "cancelled" };
          }

          return withTraceSpanHandler(
            (span) => {
              if (
                Number.isSafeInteger(span?.totalTokens) &&
                span.totalTokens >= 0 &&
                isBillablePremiumSpan(span, { effectiveTier: quotaTier })
              ) {
                actualTokensUsed += span.totalTokens;
                sawBillableSpan = true;
              }
              if (span && typeof span === "object") {
                capturedSpans.push(span);
              }
              return send("model_span", span);
            },
            () => withFailoverEventHandler(
              (event) => {
                const reasonText = String(event?.reason || event?.error || event?.code || "");
                const failedProvider = event?.fromProvider || event?.failedProvider || event?.provider;
                if (failedProvider && /429|rate|quota|exhausted|limit/i.test(reasonText)) {
                  recordProviderThrottle(failedProvider, event?.retryAfterSeconds || 60, "FAILOVER_429");
                }
                return send("failover", event);
              },
              () => withPreferredProvider(
                preferredProvider,
                () => withRoutingPreference(
                  routingPreference,
                  () => withUserDocumentContext(
                    userDocumentNames,
                    () => runGraphStream({
                      graph,
                      prompt,
                      userId,
                      threadId: sessionId,
                      selectedDocumentIds: selectedDocs.ids,
                      selectedDocumentNames: selectedDocs.names,
                      signal: controller.signal,
                      send,
                      onApprovalRequired: (details) =>
                        createPendingActionRecord({
                          userId,
                          ...details
                        })
                    })
                  )
                )
              )
            )
          );
        })();

    await settleStreamQuota();

    const finalSubtaskResults = Array.isArray(result.subtaskResults)
      ? result.subtaskResults
      : [];
    const streamedBuffer = committedAssistantBuffer + currentAttemptBuffer;
    const persistedAssistantText =
      finalSubtaskResults.length > 0 &&
      typeof result.output === "string" &&
      result.output.trim()
        ? result.output
        : streamedBuffer;

    if (result.status === "completed" && !controller.signal.aborted && persistedAssistantText.trim()) {
      const finalDecision = result.orchestratorDecision ?? lastOrchestratorDecision ?? null;
      const finalSources =
        Array.isArray(result.sources) && result.sources.length > 0
          ? result.sources
          : capturedSources;
      const modelSpan =
        capturedSpans.length > 0
          ? capturedSpans[capturedSpans.length - 1]
          : null;
      const assistantMetadata = {
        ...(finalDecision ? { orchestratorDecision: finalDecision } : {}),
        ...(finalSubtaskResults.length > 0 ? { subtaskResults: finalSubtaskResults } : {}),
        ...(finalSources.length > 0 ? { sources: finalSources } : {}),
        ...(modelSpan ? { modelSpan } : {}),
        ...(capturedSpans.length > 0 ? { modelSpans: capturedSpans } : {}),
        ...(capturedFailovers.length > 0 ? { failovers: capturedFailovers } : {}),
        ...(routingPreference !== "balanced" ? { routingPreference } : {}),
        latencyMs: Math.max(0, Math.round(performance.now() - streamStartedAt))
      };

      await saveSessionMessage({
        sessionId,
        role: "assistant",
        content: persistedAssistantText,
        agent: assistantAgent,
        metadata: assistantMetadata
      }).catch((err) =>
        (req.log || logger).error({ component: "stream", err }, "Failed to persist assistant message")
      );
    }

    if (
      result.status === "cancelled" &&
      !res.destroyed &&
      !res.writableEnded
    ) {
      sendSSE(res, "cancelled", {
        streamId,
        sessionId,
        status: "cancelled"
      });
    }
  } catch (error) {
    await settleStreamQuota();

    if (isAbortError(error, controller.signal)) {
      if (!res.destroyed && !res.writableEnded) {
        sendSSE(res, "cancelled", {
          streamId,
          sessionId,
          status: "cancelled"
        });
      }
      return;
    }

    (req.log || logger).error(
      {
        component: "stream",
        code: formatStreamError(error).code,
        cause: getStreamErrorDiagnostics(error)
      },
      "Stream execution failed"
    );

    if (!res.destroyed && !res.writableEnded) {
      sendSSE(res, "error", formatStreamError(error));
    }
  } finally {
    releasePendingSessionLock();
    await settleStreamQuota();
    clearInterval(heartbeat);
    res.removeListener("close", onClose);
    res.removeListener("error", onSocketError);
    activeStreams.delete(streamId);

    if (!res.destroyed && !res.writableEnded) {
      res.end();
    }
  }
});

// Cancel an active stream owned by the same user.
router.post("/stream/:streamId/cancel", (req, res) => {
  const { streamId } = req.params;
  const stream = activeStreams.get(streamId);

  if (!stream || stream.userId !== req.user?.sub) {
    return res.status(404).json({
      error: "STREAM_NOT_FOUND"
    });
  }

  if (!stream.controller.signal.aborted) {
    stream.controller.abort(new Error("STREAM_CANCELLED"));
  }

  return res.status(200).json({
    status: "cancellation_requested",
    streamId
  });
});

  return router;
}

export default createStreamRouter();
