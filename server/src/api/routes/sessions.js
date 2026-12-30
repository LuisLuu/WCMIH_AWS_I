import express from "express";
import { randomUUID } from "node:crypto";
import { pool } from "../../config/db.js";
import { logger } from "../../config/logger.js";
import { getGraphRuntime } from "../../agents/graphRuntime.js";
import {
  isSnapshotAwaitingApproval,
  TERMINAL_FAILURE_ACTION_STATUS
} from "./actions.js";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value) {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function getMessages(values) {
  if (Array.isArray(values?.messages)) {
    return values.messages
      .filter(
        (message) =>
          message &&
          ["user", "assistant"].includes(message.role) &&
          typeof message.content === "string"
      )
      .map((message, idx) => ({
        ...message,
        id: message.id || `checkpoint-${idx}`,
      }));
  }

  if (typeof values?.prompt === "string" && values.prompt) {
    const messages = [
      {
        id: "checkpoint-prompt",
        role: "user",
        content: values.prompt,
      },
    ];

    if (
      typeof values.output === "string" &&
      values.output &&
      values.status !== "rejected"
    ) {
      messages.push({
        id: "checkpoint-output",
        role: "assistant",
        content: values.output,
      });
    }

    return messages;
  }

  return [];
}

function normalizeSessionMessageRow(row) {
  let metadata = {};
  if (typeof row?.metadata === "string") {
    try {
      const parsed = JSON.parse(row.metadata);
      if (parsed && typeof parsed === "object") {
        metadata = parsed;
      }
    } catch {
      metadata = {};
    }
  } else if (row?.metadata && typeof row.metadata === "object") {
    metadata = row.metadata;
  }

  const createdAt = row?.createdAt ?? row?.created_at ?? null;
  return {
    ...row,
    role: row.role,
    content: row.content,
    ...(createdAt !== null ? { createdAt } : {}),
    metadata
  };
}

function formatPendingApproval(rawPending, fallbackSessionId, snapshotValues = null) {
  if (!rawPending) return null;
  const sid = rawPending.session_id || fallbackSessionId;
  const payload =
    rawPending.action_payload && typeof rawPending.action_payload === "object"
      ? rawPending.action_payload
      : {};
  const supervisorState =
    rawPending.supervisor_state && typeof rawPending.supervisor_state === "object"
      ? rawPending.supervisor_state
      : {};
  const snap =
    snapshotValues && typeof snapshotValues === "object"
      ? snapshotValues
      : {};

  const rationale =
    typeof payload.rationale === "string"
      ? payload.rationale
      : typeof supervisorState.rationale === "string"
        ? supervisorState.rationale
        : typeof snap.rationale === "string"
          ? snap.rationale
          : null;

  const subtasks = Array.isArray(payload.subtasks)
    ? payload.subtasks
    : Array.isArray(supervisorState.subtasks)
      ? supervisorState.subtasks
      : Array.isArray(snap.subtasks)
        ? snap.subtasks
        : [];

  return {
    actionId: rawPending.id,
    sessionId: sid,
    threadId: sid,
    actionType: rawPending.action_type,
    specialist: rawPending.target_agent,
    targetModel: payload.targetModel || "premium",
    steps: Array.isArray(payload.steps) ? payload.steps : [],
    rationale,
    subtasks,
    prompt: payload.prompt || "",
    expiresAt: rawPending.expires_at,
    status: "awaiting_approval",
  };
}

export function createSessionsRouter({
  db = pool,
  loadGraphRuntime = getGraphRuntime,
  createId = randomUUID,
} = {}) {
  const router = express.Router();

  // GET /api/sessions
  router.get("/", async (req, res, next) => {
    const userId = req.user?.sub;
    if (!isUuid(userId)) {
      return res.status(401).json({ error: "UNAUTHORIZED" });
    }

    try {
      const { rows } = await db.query(
        `SELECT s.id, s.title, s.workspace_type,
           s.created_at, s.updated_at,
           COUNT(pa.id) FILTER (
             WHERE pa.status = 'PENDING'
               AND pa.expires_at > CURRENT_TIMESTAMP
           )::int AS pending_action_count
         FROM sessions s
         LEFT JOIN pending_actions pa ON pa.session_id = s.id
         WHERE s.user_id = $1
         GROUP BY s.id
         ORDER BY s.updated_at DESC, s.created_at DESC`,
        [userId]
      );

      const sessions = rows.map((row) => ({
        ...row,
        pending_action_count: Number(row.pending_action_count || 0),
        has_pending_action: Number(row.pending_action_count || 0) > 0,
      }));

      return res.json({ sessions });
    } catch (error) {
      return next(error);
    }
  });

  // POST /api/sessions
  router.post("/", async (req, res, next) => {
    const userId = req.user?.sub;
    if (!isUuid(userId)) {
      return res.status(401).json({ error: "UNAUTHORIZED" });
    }

    const title = req.body?.title;
    if (
      title !== undefined &&
      (typeof title !== "string" || title.length > 255)
    ) {
      return res.status(400).json({ error: "INVALID_TITLE" });
    }

    try {
      const id = createId();
      const { rows } = await db.query(
        `INSERT INTO sessions (id, user_id, title, workspace_type)
         VALUES ($1, $2, $3, 'CHAT')
         RETURNING id, title, workspace_type, created_at, updated_at`,
        [id, userId, title?.trim() || "New Chat"]
      );

      return res.status(201).json({
        session: {
          ...rows[0],
          pending_action_count: 0,
          has_pending_action: false,
        },
      });
    } catch (error) {
      return next(error);
    }
  });

  // GET /api/sessions/:sessionId
  router.get("/:sessionId", async (req, res, next) => {
    const userId = req.user?.sub;
    const { sessionId } = req.params;
    if (!isUuid(userId)) {
      return res.status(401).json({ error: "UNAUTHORIZED" });
    }
    if (!isUuid(sessionId)) {
      return res.status(400).json({ error: "INVALID_SESSION_ID" });
    }

    try {
      const { rows } = await db.query(
        `SELECT id, title, workspace_type, created_at, updated_at
         FROM sessions
         WHERE id = $1 AND user_id = $2`,
        [sessionId, userId]
      );

      if (rows.length === 0) {
        return res.status(404).json({ error: "SESSION_NOT_FOUND" });
      }

      const pendingActions = await db.query(
        `SELECT id, session_id, action_type, target_agent, status,
           action_payload, supervisor_state, estimated_tokens,
           expires_at, created_at
         FROM pending_actions
         WHERE session_id = $1
           AND user_id = $2
           AND status = 'PENDING'
           AND expires_at > CURRENT_TIMESTAMP
         ORDER BY created_at ASC`,
        [sessionId, userId]
      );

      let messages = [];
      try {
        const msgRes = await db.query(
          `SELECT id, role, content, agent, metadata, created_at
           FROM session_messages
           WHERE session_id = $1
           ORDER BY created_at ASC, id ASC`,
          [sessionId]
        );
        messages = Array.isArray(msgRes?.rows)
          ? msgRes.rows.map(normalizeSessionMessageRow)
          : [];
      } catch (err) {
        if (db === pool) {
          (req.log || logger).warn(
            { component: "sessions", err },
            "Falling back to graph snapshot messages"
          );
        }
      }

      let snapshot = null;
      const needsSnapshot = pendingActions.rows.length > 0 || messages.length === 0;
      if (needsSnapshot) {
        try {
          const { graph } = await loadGraphRuntime();
          snapshot = await graph.getState({
            configurable: { thread_id: sessionId },
          });
        } catch (err) {
          if (db === pool) {
            (req.log || logger).warn(
              { component: "sessions", err },
              "Graph state lookup failed during hydration"
            );
          }
        }
      }

      if (messages.length === 0 && snapshot) {
        messages = getMessages(snapshot?.values);
      }

      let activePendingRows = pendingActions.rows;
      if (
        activePendingRows.length > 0 &&
        snapshot &&
        Array.isArray(snapshot.tasks) &&
        !isSnapshotAwaitingApproval(snapshot)
      ) {
        const staleIds = activePendingRows
          .map((row) => row.id)
          .filter(Boolean);
        if (staleIds.length > 0) {
          try {
            await db.query(
              `UPDATE pending_actions
               SET status = $1, resolved_at = CURRENT_TIMESTAMP
               WHERE id = ANY($2::uuid[]) AND user_id = $3 AND status = 'PENDING'`,
              [TERMINAL_FAILURE_ACTION_STATUS, staleIds, userId]
            );
          } catch (reconcileErr) {
            if (db === pool) {
              (req.log || logger).warn(
                { component: "sessions", err: reconcileErr },
                "Failed to reconcile stale pending actions"
              );
            }
          }
        }
        activePendingRows = [];
      }

      const latestPending =
        activePendingRows.length > 0
          ? activePendingRows[activePendingRows.length - 1]
          : null;

      return res.json({
        session: rows[0],
        messages,
        pendingActions: activePendingRows,
        pendingApproval: formatPendingApproval(
          latestPending,
          sessionId,
          snapshot?.values
        ),
      });
    } catch (error) {
      return next(error);
    }
  });

  // PATCH /api/sessions/:sessionId
  router.patch("/:sessionId", async (req, res, next) => {
    const userId = req.user?.sub;
    const { sessionId } = req.params;
    const title =
      typeof req.body?.title === "string" ? req.body.title.trim() : "";

    if (!isUuid(userId)) {
      return res.status(401).json({ error: "UNAUTHORIZED" });
    }
    if (!isUuid(sessionId)) {
      return res.status(400).json({ error: "INVALID_SESSION_ID" });
    }
    if (!title || title.length > 255) {
      return res.status(400).json({ error: "INVALID_TITLE" });
    }

    try {
      const { rows } = await db.query(
        `UPDATE sessions
         SET title = $1, updated_at = CURRENT_TIMESTAMP
         WHERE id = $2 AND user_id = $3
         RETURNING id, title, workspace_type, created_at, updated_at`,
        [title, sessionId, userId]
      );

      if (rows.length === 0) {
        return res.status(404).json({ error: "SESSION_NOT_FOUND" });
      }

      return res.json({ session: rows[0] });
    } catch (error) {
      return next(error);
    }
  });

  // DELETE /api/sessions/:sessionId
  router.delete("/:sessionId", async (req, res, next) => {
    const userId = req.user?.sub;
    const { sessionId } = req.params;
    if (!isUuid(userId)) {
      return res.status(401).json({ error: "UNAUTHORIZED" });
    }
    if (!isUuid(sessionId)) {
      return res.status(400).json({ error: "INVALID_SESSION_ID" });
    }

    let client;
    try {
      client = await db.connect();
      await client.query("BEGIN");

      const { rowCount } = await client.query(
        `SELECT id FROM sessions
         WHERE id = $1 AND user_id = $2
         FOR UPDATE`,
        [sessionId, userId]
      );
      if (rowCount === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "SESSION_NOT_FOUND" });
      }

      const { checkpointer } = await loadGraphRuntime();
      await checkpointer.deleteThread(sessionId);
      await client.query(
        "DELETE FROM sessions WHERE id = $1 AND user_id = $2",
        [sessionId, userId]
      );
      await client.query("COMMIT");

      return res.status(204).end();
    } catch (error) {
      if (client) {
        await client.query("ROLLBACK").catch(() => {});
      }
      return next(error);
    } finally {
      client?.release();
    }
  });

  return router;
}

export default createSessionsRouter();
