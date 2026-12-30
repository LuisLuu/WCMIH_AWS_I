import pg from 'pg';
import { Pool } from 'pg';

const pool = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/37_38_WCM',
});

export async function generateMockEmbedding(queryInput) {
  let queryText = "";
  if (typeof queryInput === 'string') {
    queryText = queryInput;
  } else if (queryInput && typeof queryInput === 'object') {
    queryText = queryInput.query || queryInput.text || JSON.stringify(queryInput);
  } else {
    queryText = String(queryInput || '');
  }

  const dim = 768;
  const vector = new Array(dim);
  let seed = queryText.split('').reduce((acc, char) => acc + char.charCodeAt(0), 0);
  for (let i = 0; i < dim; i++) {
    seed = (seed * 9301 + 49297) % 233280;
    vector[i] = (seed / 233280) * 2 - 1;
  }
  const norm = Math.sqrt(vector.reduce((sum, val) => sum + val * val, 0));
  return vector.map(val => val / (norm || 1));
}

export function extractFileNameReference(queryText) {
  if (typeof queryText !== 'string') return null;
  return queryText.match(/\b[\p{L}\p{N}_-]+\.(?:txt|md|pdf)\b/iu)?.[0] ?? null;
}
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function buildKnowledgeVaultSearchQuery(queryEmbedding, options = {}) {
  if (
    !Array.isArray(queryEmbedding) ||
    queryEmbedding.length !== 768 ||
    queryEmbedding.some(value => !Number.isFinite(value))
  ) {
    throw new Error('Invalid 768-dimensional query embedding');
  }
  if (typeof options.userId !== 'string' || !options.userId) {
    throw new Error('Knowledge Vault search requires an authenticated user');
  }

  const vectorString = '[' + queryEmbedding.join(',') + ']';
  const params = [vectorString, options.userId];
  const filters = ['user_id = $2'];

  if (options.sourceType) {
    params.push(options.sourceType);
    filters.push(`source_type = $${params.length}`);
  }

  const validDocumentIds = Array.isArray(options.documentIds)
    ? [...new Set(
        options.documentIds.filter(
          (id) => typeof id === 'string' && UUID_PATTERN.test(id)
        )
      )]
    : [];

  if (validDocumentIds.length > 0) {
    params.push(validDocumentIds);
    filters.push(
      `(document_id = ANY($${params.length}::uuid[]) OR id = ANY($${params.length}::uuid[]))`
    );
  } else if (options.fileName) {
    params.push(options.fileName);
    filters.push(`LOWER(file_name) = LOWER($${params.length})`);
  }

  const requestedLimit = Number.isSafeInteger(options.limit)
    ? options.limit
    : 4;
  params.push(Math.min(4, Math.max(1, requestedLimit)));

  return {
    sql: `
      SELECT *, 1 - (embedding <=> $1::vector) AS similarity
      FROM document_memories
      WHERE ${filters.join(' AND ')}
      ORDER BY embedding <=> $1::vector
      LIMIT $${params.length};
    `,
    params
  };
}

export async function searchKnowledgeVault(queryEmbedding, options = {}) {
  const { sql, params } = buildKnowledgeVaultSearchQuery(
    queryEmbedding,
    options
  );

  const client = await pool.connect();
  try {
    const result = await client.query(sql, params);
    return result.rows;
  } finally {
    client.release();
  }
}
