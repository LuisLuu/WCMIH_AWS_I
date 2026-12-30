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
import { AIMessage, HumanMessage, SystemMessage } from '@langchain/core/messages';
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
const MAX_EXCERPTS_PER_SOURCE = 2;
const MAX_EXCERPT_CHARS = 180;

export const RETRIEVAL_SYSTEM_PROMPT = `You are an Enterprise Knowledge Retrieval Specialist. \
You have access to a Vector Knowledge Vault containing SAP architecture docs, \
AWS runbooks, and company policies. Answer questions using ONLY the provided \
context. If the context doesn't contain enough information, say so clearly. \
Always cite your sources using their exact filename in brackets (for example, [README.md]) \
and never use generic labels like [Document 1] or chunk numbers. A document whose filename \
was explicitly requested is relevant context; inspect its contents before saying that no \
relevant document was found.`;

const SYSTEM_PROMPT = RETRIEVAL_SYSTEM_PROMPT;

function normalizeFileName(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n\t]+/g, ' ').trim();
}

export function normalizeExcerpt(text, maxChars = MAX_EXCERPT_CHARS) {
  if (typeof text !== 'string') return '';
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * Builds deduplicated, structured RAG source metadata from raw vector chunks.
 *
 * @param {Array<object>} rawChunks
 * @returns {Array<{ filename: string, chunkCount: number, excerpts: string[] }>}
 */
export function buildRagSources(rawChunks = []) {
  if (!Array.isArray(rawChunks) || rawChunks.length === 0) {
    return [];
  }

  const byKey = new Map();
  for (const row of rawChunks) {
    if (!row || typeof row !== 'object') continue;
    const filename =
      normalizeFileName(row.file_name ?? row.filename) || 'Untitled document';
    const key = filename.toLowerCase();

    let entry = byKey.get(key);
    if (!entry) {
      entry = {
        filename,
        chunkCount: 0,
        excerpts: []
      };
      byKey.set(key, entry);
    }

    entry.chunkCount += 1;
    const excerpt = normalizeExcerpt(row.content_chunk ?? row.content ?? '');
    if (
      excerpt &&
      entry.excerpts.length < MAX_EXCERPTS_PER_SOURCE &&
      !entry.excerpts.includes(excerpt)
    ) {
      entry.excerpts.push(excerpt);
    }
  }

  return Array.from(byKey.values());
}

/**
 * Merges multiple structured RAG source arrays (e.g., across subtasks),
 * deduplicating by filename and capping excerpts per source.
 *
 * @param {Array<Array<object>>} sourceLists
 * @returns {Array<{ filename: string, chunkCount: number, excerpts: string[] }>}
 */
export function mergeRagSources(sourceLists = []) {
  if (!Array.isArray(sourceLists) || sourceLists.length === 0) {
    return [];
  }

  const byKey = new Map();
  for (const list of sourceLists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item) continue;
      const filename =
        typeof item === 'string'
          ? normalizeFileName(item)
          : normalizeFileName(item.filename ?? item.file_name);
      if (!filename) continue;

      const key = filename.toLowerCase();
      let entry = byKey.get(key);
      if (!entry) {
        entry = {
          filename,
          chunkCount: 0,
          excerpts: []
        };
        byKey.set(key, entry);
      }

      const count =
        typeof item === 'object' && Number.isSafeInteger(item.chunkCount) && item.chunkCount > 0
          ? item.chunkCount
          : 1;
      entry.chunkCount += count;

      const rawExcerpts =
        typeof item === 'object' && Array.isArray(item.excerpts) ? item.excerpts : [];
      for (const rawSnippet of rawExcerpts) {
        if (entry.excerpts.length >= MAX_EXCERPTS_PER_SOURCE) break;
        const snippet = normalizeExcerpt(rawSnippet);
        if (snippet && !entry.excerpts.includes(snippet)) {
          entry.excerpts.push(snippet);
        }
      }
    }
  }

  return Array.from(byKey.values());
}

/**
 * Formats retrieved chunks into a grounded LLM context string labeled by real
 * filenames (never generic [Document N] placeholders).
 *
 * @param {Array<object>} rawChunks
 * @returns {string}
 */
export function formatRetrievalContext(rawChunks = []) {
  if (!Array.isArray(rawChunks) || rawChunks.length === 0) {
    return 'No relevant documents were found in the Knowledge Vault.';
  }

  const totalByFile = new Map();
  for (const row of rawChunks) {
    const fileName =
      normalizeFileName(row?.file_name ?? row?.filename) || 'Untitled document';
    const key = fileName.toLowerCase();
    totalByFile.set(key, (totalByFile.get(key) || 0) + 1);
  }

  const seenByFile = new Map();
  return rawChunks
    .map((row) => {
      const fileName =
        normalizeFileName(row?.file_name ?? row?.filename) || 'Untitled document';
      const key = fileName.toLowerCase();
      const total = totalByFile.get(key) || 1;
      const occurrence = (seenByFile.get(key) || 0) + 1;
      seenByFile.set(key, occurrence);

      const header =
        total > 1
          ? `[Source: ${fileName} (excerpt ${occurrence} of ${total})]`
          : `[Source: ${fileName}]`;
      const sim =
        typeof row?.similarity === 'number' ? row.similarity.toFixed(4) : 'n/a';
      const sourceType = row?.source_type ?? 'DOCUMENT';
      const content = row?.content_chunk ?? row?.content ?? '';

      return (
        `${header}\n` +
        `File: ${fileName}\n` +
        `Type: ${sourceType}\n` +
        `Similarity: ${sim}\n` +
        `Content:\n${content}`
      );
    })
    .join('\n\n---\n\n');
}

function normalizeSteps(steps) {
  if (!Array.isArray(steps)) return [];
  return steps
    .map((step) => (typeof step === 'string' ? step.trim() : ''))
    .filter(Boolean);
}

export function buildRetrievalMessages(
  userQuery,
  contextString,
  steps = [],
  history = []
) {
  const cleanedSteps = normalizeSteps(steps);
  const stepsBlock =
    cleanedSteps.length > 0
      ? `Planned execution steps:\n${cleanedSteps.map((s, idx) => `${idx + 1}. ${s}`).join('\n')}\n\n`
      : '';

  const priorTurns = Array.isArray(history)
    ? history
        .filter(
          (msg) =>
            msg &&
            (msg.role === 'user' || msg.role === 'assistant') &&
            typeof msg.content === 'string' &&
            msg.content.trim()
        )
        .slice(-12)
        .map((msg) =>
          msg.role === 'assistant'
            ? new AIMessage(msg.content)
            : new HumanMessage(msg.content)
        )
    : [];

  return [
    new SystemMessage(SYSTEM_PROMPT),
    ...priorTurns,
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
  async ({ query, source_type, limit, user_id }, config) => {
    const resolvedUserId =
      user_id ||
      config?.configurable?.userId ||
      config?.metadata?.userId ||
      null;
    if (!resolvedUserId) {
      throw new Error('Knowledge Vault search requires an authenticated user');
    }
    const queryEmbedding = await embedQuery(query, { userId: resolvedUserId });
    const rows = await searchKnowledgeVault(queryEmbedding, {
      userId: resolvedUserId,
      limit,
      sourceType: source_type ?? null,
    });

    if (rows.length === 0) {
      return 'No relevant documents found in the Knowledge Vault for this query.';
    }

    // 3. Format results as a readable string for the LLM context window
    return formatRetrievalContext(rows);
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
      user_id: z
        .string()
        .optional()
        .describe('Authenticated user UUID for tenant-scoped search'),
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
    history = [],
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

  let fileName = null;
  let rawChunks;
  if (hasSelectedDocs) {
    rawChunks = await searchKnowledgeVault(queryEmbedding, {
      limit: topK,
      userId,
      sourceType,
      documentIds: selectedDocIds
    });
  } else {
    fileName = extractFileNameReference(userQuery);
    rawChunks = await searchKnowledgeVault(queryEmbedding, {
      limit: topK,
      userId,
      sourceType,
      fileName
    });
  }
  effectiveSignal?.throwIfAborted();

  // ── Step 3: Build context string & structured source metadata ─────────────
  const ragSources = buildRagSources(rawChunks);
  const sources = ragSources.map((source) => source.filename);
  const contextString =
    rawChunks.length === 0 && hasSelectedDocs
      ? 'No relevant excerpts were found in the selected document(s) in the Knowledge Vault.'
      : rawChunks.length === 0 && fileName
        ? `No document named "${fileName}" was found in the Knowledge Vault for this user.`
        : formatRetrievalContext(rawChunks);

  // ── Step 4: Call the LLM ──────────────────────────────────────────────────
  const messages = buildRetrievalMessages(userQuery, contextString, steps, history);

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
    ragSources,
    rawChunks,
  };
}

// ---------------------------------------------------------------------------
// Named exports
// ---------------------------------------------------------------------------
export { vectorVaultSearchTool };
