import {
  formatStreamError,
  isAbortError
} from "../../streaming/streamErrorFormatter.js";
import { runGraphRuntimeStream } from "../../agents/graphRuntime.js";
import {
  runMockStream,
  sendSSE
} from "../../streaming/streamService.js";
import { pool } from "../../config/db.js";
import {
  logModelUsage,
  recordModelFailover
} from "../../services/telemetryService.js";
import express from "express";
import { randomUUID } from "node:crypto";

const router = express.Router();

// Active streams exist only in this Node process.
const activeStreams = new Map();

async function createPendingActionRecord({
  userId,
  threadId,
  prompt,
  specialist,
  targetModel,
  steps,
  stateValues
}) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    await client.query(
      `INSERT INTO sessions (id, user_id, title, workspace_type)
       VALUES ($1, $2, $3, 'CHAT')
       ON CONFLICT (id) DO NOTHING`,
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
        JSON.stringify({ prompt, targetModel, steps }),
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
      steps
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("[stream/hitl] Failed to persist pending action:", err.message);
    return {
      specialist,
      targetModel,
      steps
    };
  } finally {
    client.release();
  }
}

router.post("/stream", async (req, res) => {
  const userId = req.user?.sub;
  const prompt = req.body?.prompt;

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

  const streamId = randomUUID();
  const controller = new AbortController();

  activeStreams.set(streamId, {
    userId,
    controller
  });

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

  res.once("close", onClose);

  const heartbeat = setInterval(() => {
    if (!res.destroyed && !res.writableEnded) {
      res.write(": heartbeat\n\n");
    }
  }, 15000);

  try {
    sendSSE(res, "ready", {
      streamId,
      status: "streaming"
    });

    const send = async (event, data) => {
      if (controller.signal.aborted) return;
      if (!sendSSE(res, event, data)) {
        controller.abort();
      }
    };

    const useMock = process.env.WCM39_MOCK_GRAPH === "true";

    const result = useMock
      ? await runMockStream({
          signal: controller.signal,
          delayMs: 500,
          send
        })
      : await runGraphRuntimeStream({
            prompt,
            threadId: streamId,
            signal: controller.signal,
            send,
            onFailover: ({ fromModel, toModel }) =>
              recordModelFailover({
                userId,
                streamId,
                fromModel,
                toModel
              }),
            onModelUsage: usage =>
              logModelUsage({
                userId,
                ...usage
              }),
            onApprovalRequired: (details) =>
              createPendingActionRecord({
                userId,
                ...details
              })
          });

    if (
      result.status === "cancelled" &&
      !res.destroyed &&
      !res.writableEnded
    ) {
      sendSSE(res, "cancelled", {
        streamId,
        status: "cancelled"
      });
    }
  } catch (error) {
    if (isAbortError(error, controller.signal)) {
      return;
    }

    console.error("[WCM-40] Stream execution failed:", {
      code: formatStreamError(error).code
    });

    if (!res.destroyed && !res.writableEnded) {
      sendSSE(res, "error", formatStreamError(error));
    }
  } finally {
    clearInterval(heartbeat);
    res.removeListener("close", onClose);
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

  stream.controller.abort();

  return res.status(200).json({
    status: "cancellation_requested",
    streamId
  });
});

export default router;