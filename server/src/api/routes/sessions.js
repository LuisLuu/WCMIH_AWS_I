import express from "express";
import { randomUUID } from "node:crypto";
import { pool } from "../../config/db.js";
import { getGraphRuntime } from "../../agents/graphRuntime.js";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value) {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function getMessages(values) {
  if (Array.isArray(values?.messages)) {
    return values.messages.filter(message =>
      message &&
      ["user", "assistant"].includes(message.role) &&
      typeof message.content === "string"
    );
  }

  if (typeof values?.prompt === "string" && values.prompt) {
    const messages = [{
      role: "user",
      content: values.prompt
    }];

    if (
      typeof values.output === "string" &&
      values.output &&
      values.status !== "rejected"
    ) {
      messages.push({
        role: "assistant",
        content: values.output
      });
    }

    return messages;
  }

  return [];
}

export function createSessionsRouter({
  db = pool,
  loadGraphRuntime = getGraphRuntime,
  createId = randomUUID
} = {}) {
  const router = express.Router();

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

      return res.json({ sessions: rows });
    } catch (error) {
      return next(error);
    }
  });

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

      return res.status(201).json({ session: rows[0] });
    } catch (error) {
      return next(error);
    }
  });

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

      const { graph } = await loadGraphRuntime();
      const snapshot = await graph.getState({
        configurable: { thread_id: sessionId }
      });
      const pendingActions = await db.query(
        `SELECT id, action_type, target_agent, status,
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

      return res.json({
        session: rows[0],
        messages: getMessages(snapshot?.values),
        pendingActions: pendingActions.rows
      });
    } catch (error) {
      return next(error);
    }
  });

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
