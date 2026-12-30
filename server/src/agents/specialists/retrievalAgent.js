/**
 * retrievalAgent.js
 * -----------------
 * WCM-38 — Enterprise Retrieval Specialist Agent
 *
 * Implements a simple RAG (Retrieval-Augmented Generation) pattern:
 *   1. Embed the user query (mock or real)
 *   2. Search the Vector Knowledge Vault via pgvector
 *   3. Build a grounded context string
 *   4. Ask the LLM to synthesise an answer citing sources
 *
 * Compatible with MOCK_AGENTS=true (no API keys required).
 */

import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import {
  collectModelStream,
  executeModelWithFailover,
  getActiveAbortSignal,
  recordProviderUsage
} from '../../config/models.js';
import { embedQuery } from '../../config/embeddings.js';
import {
  extractFileNameReference,
  searchKnowledgeVault
} from '../../db/queries/vectorSearch.js';

// ---------------------------------------------------------------------------
// System prompt
// ---------------------------------------------------------------------------
const MAX_RETRIEVAL_CHUNKS = 4;

const SYSTEM_PROMPT = `You are an Enterprise Knowledge Retrieval Specialist. \
You have access to a Vector Knowledge Vault containing SAP architecture docs, \
AWS runbooks, and company policies. Answer questions using ONLY the provided \
context. If the context doesn't contain enough information, say so clearly. \
Always cite your sources by file_name. A document whose filename was explicitly \
requested is relevant context; inspect its contents before saying that no relevant \
document was found.`;

function normalizeSteps(steps) {
  if (!Array.isArray(steps)) return [];
  return steps
    .map((step) => (typeof step === 'string' ? step.trim() : ''))
    .filter(Boolean);
}

export function buildRetrievalMessages(userQuery, contextString, steps = []) {
  const cleanedSteps = normalizeSteps(steps);
  const stepsBlock =
    cleanedSteps.length > 0
      ? `Planned execution steps:\n${cleanedSteps.map((s, idx) => `${idx + 1}. ${s}`).join('\n')}\n\n`
      : '';

  return [
    new SystemMessage(SYSTEM_PROMPT),
    new HumanMessage(
      `Context from the Knowledge Vault:\n\n${contextString}\n\n` +
      stepsBlock +
      `User question: ${userQuery}`
    ),
  ];
}

// ---------------------------------------------------------------------------
// LangChain Tool: vector_vault_search
// ---------------------------------------------------------------------------

/**
 * LangChain tool that embeds a query and returns ranked document chunks from
 * the Vector Knowledge Vault.
 *
 * Schema:
 *   - query       {string}           Natural-language question or keyword string
 *   - source_type {string?}          Optional filter (e.g. 'SAP_ARCHITECTURE')
 *   - limit       {number, default=4} Max results to retrieve
 */
const vectorVaultSearchTool = tool(
  async ({ query, source_type, limit }) => {
    const queryEmbedding = await embedQuery(query);
    const rows = await searchKnowledgeVault(queryEmbedding, {
      limit,
      sourceType: source_type ?? null,
    });

    if (rows.length === 0) {
      return 'No relevant documents found in the Knowledge Vault for this query.';
    }

    // 3. Format results as a readable string for the LLM context window
    const formatted = rows
      .map((row, idx) => {
        const sim = typeof row.similarity === 'number'
          ? row.similarity.toFixed(4)
          : 'n/a';
        return [
          `[${idx + 1}] File: ${row.file_name} | Type: ${row.source_type} | Similarity: ${sim}`,
          row.content_chunk,
        ].join('\n');
      })
      .join('\n\n---\n\n');

    return formatted;
  },
  {
    name: 'vector_vault_search',
    description:
      'Search the Enterprise Vector Knowledge Vault for documents similar to the query. ' +
      'Returns ranked document chunks with similarity scores. ' +
      'Optionally filter by source_type (SAP_ARCHITECTURE | AWS_RUNBOOK | COMPANY_POLICY | AI_ML_GOVERNANCE).',
    schema: z.object({
      query: z.string().describe('Natural-language question or keyword string to search for'),
      source_type: z
        .string()
        .optional()
        .describe('Optional source category filter (e.g. SAP_ARCHITECTURE, AWS_RUNBOOK)'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_RETRIEVAL_CHUNKS)
        .default(MAX_RETRIEVAL_CHUNKS)
        .describe('Maximum number of document chunks to return (default: 4)'),
    }),
  }
);

// ---------------------------------------------------------------------------
// invokeRetrievalAgent — the main entry point
// ---------------------------------------------------------------------------

/**
 * Invokes the RAG retrieval agent for a given user query.
 *
 * Simple RAG pattern (no ReAct loop):
 *   embed → retrieve → build context → LLM synthesise → return structured result
 *
 * @param {string} userQuery - The question or retrieval request.
 * @param {object} options
 * @param {string|null} [options.sourceType=null]  - Optional source_type filter.
 * @param {string|null} [options.userId=null]       - Optional user_id filter.
 * @param {number}      [options.limit=5]           - Max chunks to retrieve.
 *
 * @returns {Promise<{ answer: string, sources: string[], rawChunks: object[] }>}
 */
export async function invokeRetrievalAgent(userQuery, options = {}) {
  const {
    sourceType = null,
    userId = null,
    sessionId = null,
    limit = MAX_RETRIEVAL_CHUNKS,
    steps = [],
    signal = null,
    documentIds = []
  } = options;
  const effectiveSignal = signal ?? getActiveAbortSignal();
  effectiveSignal?.throwIfAborted();

  const topK = Math.min(
    MAX_RETRIEVAL_CHUNKS,
    Math.max(1, Number.isSafeInteger(limit) ? limit : MAX_RETRIEVAL_CHUNKS)
  );

  const queryEmbedding = await embedQuery(userQuery, { userId });
  effectiveSignal?.throwIfAborted();

  const selectedDocIds = Array.isArray(documentIds)
    ? documentIds.filter((id) => typeof id === 'string' && id.trim())
    : [];
  const hasSelectedDocs = selectedDocIds.length > 0;

  let rawChunks;
  if (hasSelectedDocs) {
    rawChunks = await searchKnowledgeVault(queryEmbedding, {
      limit: topK,
      userId,
      sourceType,
      documentIds: selectedDocIds
    });
    console.log('[retrieval] STRICT documentIds filter:', {
      selectedDocIds,
      matchedFiles: [...new Set(rawChunks.map((r) => r.file_name))]
    });
  } else {
    const fileName = extractFileNameReference(userQuery);
    rawChunks = await searchKnowledgeVault(queryEmbedding, {
      limit: topK,
      userId,
      sourceType,
      fileName
    });
    if (rawChunks.length === 0 && fileName) {
      rawChunks = await searchKnowledgeVault(queryEmbedding, {
        limit: topK,
        userId,
        sourceType
      });
    }
  }
  effectiveSignal?.throwIfAborted();

  // ── Step 3: Build context string ──────────────────────────────────────────
  let contextString;
  let sources = [];

  if (rawChunks.length === 0) {
    contextString = hasSelectedDocs
      ? 'No relevant excerpts were found in the selected document(s) in the Knowledge Vault.'
      : 'No relevant documents were found in the Knowledge Vault.';
  } else {
    sources = [...new Set(rawChunks.map((r) => r.file_name))];

    contextString = rawChunks
      .map((row, idx) => {
        const sim = typeof row.similarity === 'number'
          ? row.similarity.toFixed(4)
          : 'n/a';
        return (
          `[Document ${idx + 1}]\n` +
          `File: ${row.file_name}\n` +
          `Type: ${row.source_type}\n` +
          `Similarity: ${sim}\n` +
          `Content:\n${row.content_chunk}`
        );
      })
      .join('\n\n---\n\n');
  }
  // ── Step 4: Call the LLM ──────────────────────────────────────────────────
  const messages = buildRetrievalMessages(userQuery, contextString, steps);

  const {
    content: answer,
    usageResponse,
    provider,
    modelName,
    tier,
    latencyMs,
    ttftMs
  } = await executeModelWithFailover({
    userId,
    tier: options.targetModel,
    signal: effectiveSignal,
    execute: async ({ model, signal: attemptSignal }) =>
      collectModelStream(model, messages, { signal: attemptSignal })
  });
  effectiveSignal?.throwIfAborted();
  if (userId && provider !== "mock") {
    await recordProviderUsage({
      response: usageResponse,
      provider,
      modelName,
      tier,
      userId,
      sessionId,
      agentId: "retrieval",
      latencyMs,
      ttftMs
    });
  }

  // ── Step 5: Return structured result ──────────────────────────────────────
  return {
    answer,
    sources,
    rawChunks,
  };
}

// ---------------------------------------------------------------------------
// Named exports
// ---------------------------------------------------------------------------
export { vectorVaultSearchTool };
