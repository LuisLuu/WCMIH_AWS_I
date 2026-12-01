import express from 'express';
import path from 'node:path';
import multer from 'multer';
import { pool } from '../../config/db.js';
import { ingestDocument } from '../../db/vector/ingestionPipeline.js';

const router = express.Router();

const ALLOWED_MIME_BY_EXT = {
  '.pdf': ['application/pdf'],
  '.txt': ['text/plain'],
  '.md': ['text/markdown', 'text/plain', 'text/x-markdown'],
};

function validateFileBuffer(file) {
  const ext = path.extname(file.originalname || '').toLowerCase();
  const buf = file.buffer;

  if (!buf || buf.length === 0) {
    return 'INVALID_FILE_TYPE: Uploaded file is empty.';
  }

  if (ext === '.pdf') {
    const header = buf.subarray(0, 5).toString('ascii');
    if (header !== '%PDF-') {
      return 'INVALID_FILE_TYPE: File does not have a valid PDF signature.';
    }
  } else if (ext === '.txt' || ext === '.md') {
    if (buf.includes(0x00)) {
      return 'INVALID_FILE_TYPE: Binary content is not allowed in text/markdown uploads.';
    }
  }

  return null;
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB limit
  },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const allowedMimes = ALLOWED_MIME_BY_EXT[ext];

    if (!allowedMimes || !allowedMimes.includes(file.mimetype)) {
      return cb(
        new Error('INVALID_FILE_TYPE: Only valid .txt, .md, or .pdf files are supported.')
      );
    }

    return cb(null, true);
  },
});

/**
 * POST /api/vault/upload
 */
router.post('/upload', (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err) {
      if (err.message?.startsWith('INVALID_FILE_TYPE') || err instanceof multer.MulterError) {
        return res.status(400).json({ error: err.message });
      }
      return next(err);
    }
    next();
  });
}, async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded. Expected multipart field "file".' });
    }

    const bufferError = validateFileBuffer(req.file);
    if (bufferError) {
      return res.status(400).json({ error: bufferError });
    }

    const userId = req.user?.sub;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
    }

    const sourceType = req.body?.source_type || 'LIVE_UPLOAD';
    const sessionId = req.body?.session_id || null;

    const result = await ingestDocument({
      buffer: req.file.buffer,
      fileName: req.file.originalname,
      sourceType,
      userId,
      sessionId,
      mimetype: req.file.mimetype,
      metadata: {
        fileSize: req.file.size,
      },
    });

    return res.status(201).json({
      message: 'Document successfully ingested into Vector Knowledge Vault',
      document: {
        id: result.documentId,
        fileName: result.fileName,
        totalChunks: result.totalChunks,
        sourceType,
      },
    });
  } catch (error) {
    if (error.message?.startsWith('INVALID_FILE_TYPE')) {
      return res.status(400).json({ error: error.message });
    }
    return next(error);
  }
});

/**
 * GET /api/vault/documents
 */
router.get('/documents', async (req, res, next) => {
  try {
    const userId = req.user?.sub;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { rows } = await pool.query(
      `SELECT 
         file_name,
         source_type,
         (ARRAY_AGG(id ORDER BY created_at ASC))[1] AS id,
         COUNT(*)::int AS chunk_count,
         MIN(created_at) AS created_at
       FROM document_memories
       WHERE user_id = $1
       GROUP BY file_name, source_type
       ORDER BY created_at DESC;`,
      [userId]
    );

    return res.json({
      total: rows.length,
      documents: rows,
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * DELETE /api/vault/documents/:id
 */
router.delete('/documents/:id', async (req, res, next) => {
  try {
    const userId = req.user?.sub;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { id } = req.params;
    let deleteResult;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

    if (isUuid) {
      const targetQuery = await pool.query(
        `SELECT file_name FROM document_memories WHERE id = $1 AND user_id = $2 LIMIT 1;`,
        [id, userId]
      );

      if (targetQuery.rows.length > 0) {
        const targetFileName = targetQuery.rows[0].file_name;
        deleteResult = await pool.query(
          `DELETE FROM document_memories WHERE file_name = $1 AND user_id = $2;`,
          [targetFileName, userId]
        );
      } else {
        deleteResult = await pool.query(
          `DELETE FROM document_memories WHERE id = $1 AND user_id = $2;`,
          [id, userId]
        );
      }
    } else {
      deleteResult = await pool.query(
        `DELETE FROM document_memories WHERE file_name = $1 AND user_id = $2;`,
        [id, userId]
      );
    }

    if (deleteResult.rowCount === 0) {
      return res.status(404).json({ error: 'Document not found or unauthorized' });
    }

    return res.json({
      message: 'Document deleted successfully',
      deletedChunks: deleteResult.rowCount,
    });
  } catch (error) {
    return next(error);
  }
});

export default router;