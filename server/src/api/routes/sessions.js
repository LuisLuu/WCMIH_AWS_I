import express from "express";
import { pool } from "../../config/db.js";

const router = express.Router();

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// GET /api/sessions — List user's threads (newest first) + pending approval indicator
router.get("/", async (req, res) => {
  const userId = req.user?.sub;
  if (!userId) return res.status(401).json({ error: "UNAUTHORIZED" });

  try {
    const { rows } = await pool.query(
      `SELECT
         s.id,
         s.title,
         s.workspace_type,
         s.created_at,
         s.updated_at,
         EXISTS (
           SELECT 1
           FROM pending_actions pa
           WHERE pa.session_id = s.id
             AND pa.user_id = $1
             AND pa.status = 'PENDING'
             AND pa.expires_at > CURRENT_TIMESTAMP
         ) AS has_pending_action,
         (
           SELECT COUNT(*)::int
           FROM session_messages sm
           WHERE sm.session_id = s.id
         ) AS message_count
       FROM sessions s
       WHERE s.user_id = $1
       ORDER BY s.updated_at DESC, s.created_at DESC
       LIMIT 50`,
      [userId]
    );

    return res.json({ sessions: rows });
  } catch (err) {
    console.error("[sessions] list failed:", err);
    return res.status(500).json({ error: "Failed to load sessions" });
  }
});

// POST /api/sessions — Create a new chat thread
router.post("/", async (req, res) => {
  const userId = req.user?.sub;
  if (!userId) return res.status(401).json({ error: "UNAUTHORIZED" });

  const rawTitle = typeof req.body?.title === "string" ? req.body.title.trim() : "";
  const title = rawTitle ? rawTitle.slice(0, 120) : "New Chat";

  try {
    const { rows } = await pool.query(
      `INSERT INTO sessions (user_id, title, workspace_type)
       VALUES ($1, $2, 'CHAT')
       RETURNING id, title, workspace_type, created_at, updated_at`,
      [userId, title]
    );

    return res.status(201).json({
      session: {
        ...rows[0],
        has_pending_action: false,
        message_count: 0,
      },
    });
  } catch (err) {
    console.error("[sessions] create failed:", err);
    return res.status(500).json({ error: "Failed to create session" });
  }
});

// GET /api/sessions/:sessionId — Hydrate thread metadata, messages, and any paused Approval Card
router.get("/:sessionId", async (req, res) => {
  const userId = req.user?.sub;
  const { sessionId } = req.params;

  if (!userId) return res.status(401).json({ error: "UNAUTHORIZED" });
  if (!UUID_REGEX.test(sessionId)) {
    return res.status(400).json({ error: "INVALID_SESSION_ID" });
  }

  try {
    const sessionRes = await pool.query(
      `SELECT id, title, workspace_type, created_at, updated_at
       FROM sessions
       WHERE id = $1 AND user_id = $2`,
      [sessionId, userId]
    );

    if (sessionRes.rows.length === 0) {
      return res.status(404).json({ error: "SESSION_NOT_FOUND" });
    }

    const [messagesRes, pendingRes] = await Promise.all([
      pool.query(
        `SELECT id, role, content, agent, metadata, created_at
         FROM session_messages
         WHERE session_id = $1
         ORDER BY created_at ASC, id ASC`,
        [sessionId]
      ),
      pool.query(
        `SELECT id, session_id, action_type, target_agent, status, action_payload, estimated_tokens, expires_at, created_at
         FROM pending_actions
         WHERE session_id = $1
           AND user_id = $2
           AND status = 'PENDING'
           AND expires_at > CURRENT_TIMESTAMP
         ORDER BY created_at DESC
         LIMIT 1`,
        [sessionId, userId]
      ),
    ]);

    const rawPending = pendingRes.rows[0] || null;
    const pendingApproval = rawPending
      ? {
          actionId: rawPending.id,
          sessionId: rawPending.session_id,
          threadId: rawPending.session_id,
          actionType: rawPending.action_type,
          specialist: rawPending.target_agent,
          targetModel: rawPending.action_payload?.targetModel || "premium",
          steps: Array.isArray(rawPending.action_payload?.steps)
            ? rawPending.action_payload.steps
            : [],
          prompt: rawPending.action_payload?.prompt || "",
          expiresAt: rawPending.expires_at,
          status: "awaiting_approval",
        }
      : null;

    return res.json({
      session: sessionRes.rows[0],
      messages: messagesRes.rows,
      pendingApproval,
    });
  } catch (err) {
    console.error("[sessions] hydrate failed:", err);
    return res.status(500).json({ error: "Failed to hydrate session" });
  }
});

// PATCH /api/sessions/:sessionId — Rename a thread
router.patch("/:sessionId", async (req, res) => {
  const userId = req.user?.sub;
  const { sessionId } = req.params;
  const title = typeof req.body?.title === "string" ? req.body.title.trim() : "";

  if (!userId) return res.status(401).json({ error: "UNAUTHORIZED" });
  if (!UUID_REGEX.test(sessionId)) {
    return res.status(400).json({ error: "INVALID_SESSION_ID" });
  }
  if (!title) {
    return res.status(400).json({ error: "Title is required" });
  }

  try {
    const { rows } = await pool.query(
      `UPDATE sessions
       SET title = $1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2 AND user_id = $3
       RETURNING id, title, workspace_type, created_at, updated_at`,
      [title.slice(0, 120), sessionId, userId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: "SESSION_NOT_FOUND" });
    }

    return res.json({ session: rows[0] });
  } catch (err) {
    console.error("[sessions] rename failed:", err);
    return res.status(500).json({ error: "Failed to rename session" });
  }
});

// DELETE /api/sessions/:sessionId — Delete thread (cascades messages & pending actions)
router.delete("/:sessionId", async (req, res) => {
  const userId = req.user?.sub;
  const { sessionId } = req.params;

  if (!userId) return res.status(401).json({ error: "UNAUTHORIZED" });
  if (!UUID_REGEX.test(sessionId)) {
    return res.status(400).json({ error: "INVALID_SESSION_ID" });
  }

  try {
    const { rowCount } = await pool.query(
      `DELETE FROM sessions
       WHERE id = $1 AND user_id = $2`,
      [sessionId, userId]
    );

    if (rowCount === 0) {
      return res.status(404).json({ error: "SESSION_NOT_FOUND" });
    }

    return res.json({ deleted: true, sessionId });
  } catch (err) {
    console.error("[sessions] delete failed:", err);
    return res.status(500).json({ error: "Failed to delete session" });
  }
});

export default router;
