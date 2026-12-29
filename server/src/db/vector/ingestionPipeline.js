import { pool } from '../../config/db.js';
import { embedDocuments } from '../../config/embeddings.js';
import { createRequire } from 'module';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  deleteOriginalFile,
  getStorageMode,
  uploadOriginalFile
} from '../../services/s3.js';
import {
  DocumentIngestionError,
  isCorruptApiKeyError,
  isMissingApiKeyError
} from '../../services/userFacingErrors.js';

const require = createRequire(import.meta.url);

const STORAGE_FS_ERROR_CODES = new Set([
  'EACCES',
  'EPERM',
  'EROFS',
  'ENOENT',
  'ENOTDIR',
  'EEXIST',
  'ENOSPC'
]);

const STORAGE_CONFIG_MESSAGE_RE =
  /STORAGE_MODE must be|S3_BUCKET is required|AWS_REGION is required|INVALID_VAULT_STORAGE_KEY/i;

function classifyStorageError(err) {
  if (err instanceof DocumentIngestionError) {
    throw err;
  }
  const code = String(err?.code ?? '').trim().toUpperCase();
  const message = String(err?.message ?? '');
  if (STORAGE_FS_ERROR_CODES.has(code) || STORAGE_CONFIG_MESSAGE_RE.test(message)) {
    throw new DocumentIngestionError(
      'STORAGE_NOT_CONFIGURED',
      503,
      'Document storage is unavailable or misconfigured. Please check storage settings and try again.',
      { cause: err }
    );
  }
  throw err;
}

const API_KEY_PATTERNS = [
  /AIza[0-9A-Za-z_-]{8,}/g,
  /gsk_[0-9A-Za-z_-]{8,}/g,
  /sk-(?:or-v1-|proj-)?[0-9A-Za-z_-]{8,}/g
];

export function sanitizeEmbeddingLogMessage(raw) {
  if (raw === undefined || raw === null) return '';
  let text = String(raw);
  for (const pattern of API_KEY_PATTERNS) {
    text = text.replace(pattern, '[REDACTED_API_KEY]');
  }
  text = text.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]');
  text = text.replace(/([?&](?:key|api_key|apikey|token)=)[^&\s'"]+/gi, '$1[REDACTED]');
  return text;
}

export function classifyEmbeddingError(err, { logError = console.error } = {}) {
  if (
    err instanceof DocumentIngestionError ||
    isMissingApiKeyError(err) ||
    isCorruptApiKeyError(err)
  ) {
    throw err;
  }

  const status = Number(
    err?.status ?? err?.statusCode ?? err?.response?.status ?? err?.cause?.status
  );
  const code = String(err?.code ?? err?.cause?.code ?? '').trim().toUpperCase();
  const message = String(err?.message ?? '');

  if (
    status === 401 ||
    status === 403 ||
    /api[_ ]key[_ ]invalid|api key not valid|invalid api key|permission_denied/i.test(message)
  ) {
    throw new DocumentIngestionError(
      'EMBEDDING_KEY_REJECTED',
      400,
      'Your Gemini API key was rejected by Google — please check or update it in API Keys.',
      { cause: err }
    );
  }

  if (
    status === 429 ||
    (Number.isInteger(status) && status >= 500) ||
    message.startsWith('INVALID_EMBEDDING_DIMENSION') ||
    /resource_exhausted|quota|rate limit|overloaded|unavailable|econnrefused|etimedout|econnreset|enotfound|fetch failed/i.test(message) ||
    /ECONNREFUSED|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN/.test(code)
  ) {
    const sanitizedMessage = sanitizeEmbeddingLogMessage(message);
    const causeRaw = err?.cause
      ? (typeof err.cause === 'object' ? err.cause.message ?? String(err.cause) : String(err.cause))
      : null;
    const sanitizedCause = causeRaw ? sanitizeEmbeddingLogMessage(causeRaw) : undefined;

    logError('[ingestion] Embedding provider unavailable:', {
      status: Number.isFinite(status) ? status : null,
      code: code || null,
      message: sanitizedMessage,
      ...(sanitizedCause ? { cause: sanitizedCause } : {})
    });

    throw new DocumentIngestionError(
      'EMBEDDING_PROVIDER_UNAVAILABLE',
      503,
      'Embedding service is temporarily unavailable. Please try again in a moment.',
      { cause: err }
    );
  }

  throw err;
}

/**
 * Extract plain text from supported document buffers.
 * Supported mime types / extensions: .txt, .md, .pdf
 *
 * @param {Buffer} buffer - File buffer
 * @param {string} originalname - Original file name with extension
 * @param {string} mimetype - MIME type reported by multipart/form-data
 * @returns {Promise<string>} Extracted plain text content
 */
export async function extractTextFromBuffer(buffer, originalname = '', mimetype = '') {
  const lowerName = originalname.toLowerCase();

  if (mimetype === 'application/pdf' || lowerName.endsWith('.pdf')) {
    try {
      const pdfModule = require('pdf-parse');
      // Support various export formats of pdf-parse
      if (typeof pdfModule === 'function') {
        const data = await pdfModule(buffer);
        return typeof data?.text === 'string' ? data.text : '';
      } else if (pdfModule?.PDFParse) {
        const parser = new pdfModule.PDFParse({ data: buffer });
        try {
          const textResult = await parser.getText();
          return typeof textResult === 'string' ? textResult : (textResult?.text || '');
        } finally {
          if (typeof parser.destroy === 'function') {
            await parser.destroy();
          }
        }
      } else if (typeof pdfModule?.default === 'function') {
        const data = await pdfModule.default(buffer);
        return typeof data?.text === 'string' ? data.text : '';
      }
      throw new DocumentIngestionError(
        'UNPARSEABLE_DOCUMENT',
        422,
        'Could not extract readable text from this PDF. Please upload a valid, text-based PDF, .txt, or .md file.'
      );
    } catch (err) {
      if (err instanceof DocumentIngestionError) {
        throw err;
      }
      console.warn(`[ingestion] Failed to parse PDF with pdf-parse (${err.message}).`);
      throw new DocumentIngestionError(
        'UNPARSEABLE_DOCUMENT',
        422,
        'Could not extract readable text from this PDF. Please upload a valid, unencrypted text-based PDF, .txt, or .md file.',
        { cause: err }
      );
    }
  }

  // .txt, .md, and other text-based uploads
  return buffer.toString('utf-8');
}

/**
 * Split text into overlapping chunks of fixed size.
 *
 * @param {string} text - Raw input document text
 * @param {number} chunkSize - Max characters per chunk (default: 800)
 * @param {number} overlap - Overlapping character count (default: 150)
 * @returns {string[]} Array of non-empty text chunks
 */
export function chunkDocumentText(text, chunkSize = 800, overlap = 150) {
  if (!text || typeof text !== 'string') return [];

  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];

  if (normalized.length <= chunkSize) {
    return [normalized];
  }

  const chunks = [];
  let startIndex = 0;

  while (startIndex < normalized.length) {
    let endIndex = startIndex + chunkSize;

    if (endIndex < normalized.length) {
      // Prefer breaking at paragraph or line break if nearby
      const lastLineBreak = normalized.lastIndexOf('\n', endIndex);
      if (lastLineBreak > startIndex + (chunkSize / 2)) {
        endIndex = lastLineBreak;
      } else {
        const lastSpace = normalized.lastIndexOf(' ', endIndex);
        if (lastSpace > startIndex + (chunkSize / 2)) {
          endIndex = lastSpace;
        }
      }
    } else {
      endIndex = normalized.length;
    }

    const chunk = normalized.slice(startIndex, endIndex).trim();
    if (chunk.length > 0) {
      chunks.push(chunk);
    }

    if (endIndex >= normalized.length) {
      break;
    }

    startIndex = Math.max(startIndex + 1, endIndex - overlap);
  }

  return chunks;
}

/**
 * Ingests a file buffer into the Vector Knowledge Vault (document_memories table).
 *
 * @param {object} params
 * @param {Buffer} params.buffer - Uploaded file buffer
 * @param {string} params.fileName - Original file name
 * @param {string} params.sourceType - Document category (e.g. 'SAP_ARCHITECTURE', 'AWS_RUNBOOK', 'LIVE_UPLOAD')
 * @param {string} params.userId - Owner user UUID
 * @param {string|null} [params.sessionId] - Optional associated session UUID
 * @param {string} [params.mimetype] - MIME type
 * @param {object} [params.metadata] - Optional additional metadata
 * @param {pg.Pool|pg.Client} [params.dbClient] - Optional injected db pool/client for transactions or mocking
 * @returns {Promise<{ documentId: string, fileName: string, totalChunks: number, chunks: object[] }>}
 */
export async function ingestDocument({
  buffer,
  fileName,
  sourceType = 'LIVE_UPLOAD',
  userId,
  sessionId = null,
  mimetype = '',
  metadata = {},
  dbClient = pool
}) {
  if (!buffer || buffer.length === 0) {
    throw new DocumentIngestionError(
      'EMPTY_DOCUMENT',
      400,
      'Uploaded file is empty.'
    );
  }
  if (!fileName) {
    throw new DocumentIngestionError(
      'INVALID_FILE_TYPE',
      400,
      'INVALID_FILE_TYPE: File name is required.'
    );
  }
  if (!userId) {
    throw new DocumentIngestionError(
      'UNAUTHORIZED',
      401,
      'userId is required for document ingestion.'
    );
  }

  const extension = path.extname(fileName).toLowerCase();
  if (!['.pdf', '.txt', '.md'].includes(extension)) {
    throw new DocumentIngestionError(
      'INVALID_FILE_TYPE',
      400,
      'INVALID_FILE_TYPE: Only .pdf, .txt, and .md files are supported.'
    );
  }

  // 1. Extract plain text
  const rawText = await extractTextFromBuffer(buffer, fileName, mimetype);
  if (!rawText || !rawText.trim()) {
    throw new DocumentIngestionError(
      'EMPTY_DOCUMENT',
      422,
      'Uploaded document contains no extractable text. Scanned image-only PDFs or blank files cannot be indexed.'
    );
  }

  // 2. Split into overlapping chunks
  const chunks = chunkDocumentText(rawText);
  if (chunks.length === 0) {
    throw new DocumentIngestionError(
      'EMPTY_DOCUMENT',
      422,
      'Uploaded document contains no extractable text.'
    );
  }

  // 3. Validate storage configuration before calling paid/external embeddings
  let storageMode;
  try {
    storageMode = getStorageMode();
  } catch (err) {
    classifyStorageError(err);
  }

  // 4. Generate embeddings (uses strict BYOK precedence: User KeyRing -> process.env -> 400)
  let embeddings;
  try {
    embeddings = await embedDocuments(chunks, { userId });
  } catch (err) {
    classifyEmbeddingError(err);
  }

  const documentId = randomUUID();
  const storageKey = `${userId}/${documentId}${extension}`;
  try {
    await uploadOriginalFile({
      key: storageKey,
      buffer,
      contentType: mimetype
    });
  } catch (err) {
    classifyStorageError(err);
  }

  let client;
  const isDedicatedClient = typeof dbClient.connect === 'function';

  try {
    client = isDedicatedClient ? await dbClient.connect() : dbClient;
    if (isDedicatedClient) {
      await client.query('BEGIN');
    }

    const insertedChunks = [];
    const baseMetadata = {
      ...metadata,
      uploadedAt: new Date().toISOString(),
      fileName,
      mimetype
    };

    for (let i = 0; i < chunks.length; i++) {
      const chunkText = chunks[i];
      const embeddingArray = embeddings[i];
      const vectorLiteral = '[' + embeddingArray.join(',') + ']';

      const chunkMetadata = {
        ...baseMetadata,
        chunkIndex: i,
        totalChunks: chunks.length
      };

      const insertSql = `
        INSERT INTO document_memories (
          user_id,
          session_id,
          source_type,
          file_name,
          content_chunk,
          embedding,
          metadata,
          document_id,
          storage_mode,
          storage_key,
          s3_key
        )
        VALUES ($1, $2, $3, $4, $5, $6::vector, $7::jsonb, $8, $9, $10, $11)
        RETURNING id, file_name, source_type, created_at;
      `;

      const result = await client.query(insertSql, [
        userId,
        sessionId,
        sourceType,
        fileName,
        chunkText,
        vectorLiteral,
        JSON.stringify({
          ...chunkMetadata,
          documentId,
          storageMode,
          storageKey
        }),
        documentId,
        storageMode,
        storageKey,
        storageMode === 's3' ? storageKey : null
      ]);

      insertedChunks.push(result.rows[0]);
    }

    if (isDedicatedClient) {
      await client.query('COMMIT');
    }

    return {
      documentId,
      fileName,
      totalChunks: insertedChunks.length,
      storageMode,
      chunks: insertedChunks
    };
  } catch (err) {
    let rollbackError;
    if (isDedicatedClient && client) {
      try {
        await client.query('ROLLBACK');
      } catch (error) {
        rollbackError = error;
      }
    }
    let cleanupError;
    try {
      await deleteOriginalFile(storageKey, storageMode);
    } catch (error) {
      cleanupError = error;
    }
    if (rollbackError || cleanupError) {
      throw new AggregateError(
        [err, ...[rollbackError, cleanupError].filter(Boolean)],
        'DOCUMENT_INGESTION_FAILED_WITH_CLEANUP_ERRORS'
      );
    }
    throw err;
  } finally {
    if (isDedicatedClient && client) {
      client.release();
    }
  }
}
