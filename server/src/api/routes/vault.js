import express from 'express';
import path from 'node:path';
import multer from 'multer';
import { pool } from '../../config/db.js';
import { ingestDocument } from '../../db/vector/ingestionPipeline.js';
import { deleteOriginalFile } from '../../services/s3.js';
import { mapIngestionError } from '../../services/userFacingErrors.js';
import { DB_UNAVAILABLE_USER_MESSAGE, isDbUnavailableError } from './auth.js';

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

export const DEFAULT_MAX_UPLOAD_MB = 10;

export function resolveMaxUploadMb(env = process.env) {
  const raw = env?.MAX_UPLOAD_MB;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_MAX_UPLOAD_MB;
  }
  const parsed = Number(String(raw).trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_UPLOAD_MB;
}

function createUploadMiddleware(maxUploadMb) {
  const maxBytes = Math.max(1, Math.floor(maxUploadMb * 1024 * 1024));
  return multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: maxBytes,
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
}

export function createVaultRouter({
  ingest = ingestDocument,
  db = pool,
  deleteFile = deleteOriginalFile,
  env = process.env,
  maxUploadMb = resolveMaxUploadMb(env),
} = {}) {
  const router = express.Router();
  const effectiveMaxUploadMb =
    Number.isFinite(Number(maxUploadMb)) && Number(maxUploadMb) > 0
      ? Number(maxUploadMb)
      : DEFAULT_MAX_UPLOAD_MB;
  const upload = createUploadMiddleware(effectiveMaxUploadMb);

  /**
   * POST /api/vault/upload
   */
  router.post('/upload', (req, res, next) => {
    upload.single('file')(req, res, (err) => {
      if (err) {
        if (err instanceof multer.MulterError) {
          const message =
            err.code === 'LIMIT_FILE_SIZE'
              ? `File exceeds the ${effectiveMaxUploadMb}MB upload limit.`
              : err.message;
          return res.status(400).json({
            error: message,
            code: err.code === 'LIMIT_FILE_SIZE' ? 'FILE_TOO_LARGE' : 'INVALID_UPLOAD',
          });
        }
        if (err.message?.startsWith('INVALID_FILE_TYPE')) {
          return res.status(400).json({
            error: err.message,
            code: 'INVALID_FILE_TYPE',
          });
        }
        return next(err);
      }
      next();
    });
  }, async (req, res, next) => {
    try {
      if (!req.file) {
        return res.status(400).json({
          error: 'No file uploaded. Expected multipart field "file".',
          code: 'MISSING_FILE',
        });
      }

      const bufferError = validateFileBuffer(req.file);
      if (bufferError) {
        return res.status(400).json({
          error: bufferError,
          code: 'INVALID_FILE_TYPE',
        });
      }

      const userId = req.user?.sub;
      if (!userId) {
        return res.status(401).json({ error: 'Unauthorized: Missing user identity' });
      }

      const sourceType = req.body?.source_type || 'LIVE_UPLOAD';
      const sessionId = req.body?.session_id || null;

      const result = await ingest({
        buffer: req.file.buffer,
        fileName: req.file.originalname,
        sourceType,
        userId,
        sessionId,
        mimetype: req.file.mimetype,
        metadata: {
          fileSize: req.file.size,
        },
        dbClient: db,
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
      const mapped = mapIngestionError(error);
      if (mapped) {
        return res.status(mapped.status).json(mapped.body);
      }
      if (isDbUnavailableError(error)) {
        return res.status(503).json({
          error: DB_UNAVAILABLE_USER_MESSAGE,
          code: 'SERVICE_UNAVAILABLE',
        });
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

      const { rows } = await db.query(
        `SELECT 
           file_name,
           source_type,
           COALESCE(
             document_id,
             (ARRAY_AGG(id ORDER BY created_at ASC))[1]
           ) AS id,
           (ARRAY_AGG(storage_mode) FILTER (
             WHERE storage_key IS NOT NULL
           ))[1] AS storage_mode,
           (ARRAY_AGG(storage_key) FILTER (
             WHERE storage_key IS NOT NULL
           ))[1] AS storage_key,
           COUNT(*)::int AS chunk_count,
           MIN(created_at) AS created_at
         FROM document_memories
         WHERE user_id = $1
         GROUP BY file_name, source_type, document_id
         ORDER BY created_at DESC;`,
        [userId]
      );

      return res.json({
        total: rows.length,
        documents: rows,
      });
    } catch (error) {
      if (isDbUnavailableError(error)) {
        return res.status(503).json({
          error: DB_UNAVAILABLE_USER_MESSAGE,
          code: 'SERVICE_UNAVAILABLE',
        });
      }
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
      let deleteSql;
      let deleteParams;
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
      let targetRows = [];

      if (isUuid) {
        const targetQuery = await db.query(
          `SELECT document_id, file_name, source_type, storage_mode, storage_key
           FROM document_memories
           WHERE user_id = $1 AND (document_id = $2 OR id = $2)
           ORDER BY created_at ASC;`,
          [userId, id]
        );

        targetRows = targetQuery.rows;
        if (targetRows.length === 0) {
          return res.status(404).json({ error: 'Document not found or unauthorized' });
        }

        const target = targetRows[0];
        deleteSql = target.document_id
          ? `DELETE FROM document_memories
             WHERE document_id = $1 AND user_id = $2;`
          : `DELETE FROM document_memories
             WHERE file_name = $1 AND source_type = $2
               AND document_id IS NULL AND user_id = $3;`;
        deleteParams = target.document_id
          ? [target.document_id, userId]
          : [target.file_name, target.source_type, userId];
      } else {
        const targetQuery = await db.query(
          `SELECT DISTINCT storage_mode, storage_key
           FROM document_memories
           WHERE file_name = $1 AND user_id = $2 AND storage_key IS NOT NULL;`,
          [id, userId]
        );
        targetRows = targetQuery.rows;
        deleteSql = `DELETE FROM document_memories
                     WHERE file_name = $1 AND user_id = $2;`;
        deleteParams = [id, userId];
      }

      const storedFiles = new Map(
        targetRows
          .filter((row) => row.storage_key && row.storage_mode)
          .map((row) => [row.storage_key, row.storage_mode])
      );
      for (const [storageKey, storageMode] of storedFiles) {
        await deleteFile(storageKey, storageMode);
      }

      deleteResult = await db.query(deleteSql, deleteParams);
      if (deleteResult.rowCount === 0) {
        return res.status(404).json({ error: 'Document not found or unauthorized' });
      }

      return res.json({
        message: 'Document deleted successfully',
        deletedChunks: deleteResult.rowCount,
      });
    } catch (error) {
      if (isDbUnavailableError(error)) {
        return res.status(503).json({
          error: DB_UNAVAILABLE_USER_MESSAGE,
          code: 'SERVICE_UNAVAILABLE',
        });
      }
      return next(error);
    }
  });

  return router;
}

const router = createVaultRouter();

export default router;