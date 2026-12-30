import { GoogleGenerativeAIEmbeddings } from "@langchain/google-genai";
import { resolveProviderApiKey } from "../services/keyRingService.js";

export const EMBEDDING_DIMENSIONS = 768;
export const DEFAULT_EMBEDDING_BATCH_SIZE = 8;
export const DEFAULT_EMBEDDING_BATCH_DELAY_MS = 1000;
export const DEFAULT_EMBEDDING_MAX_RETRIES = 3;
export const DEFAULT_EMBEDDING_RETRY_BASE_MS = 1000;

export function parsePositiveInt(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return fallback;
  }
  const parsed = Number.parseInt(String(value).trim(), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function parseNonNegativeInt(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return fallback;
  }
  const parsed = Number.parseInt(String(value).trim(), 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function getHeaderValue(headers, name) {
  if (!headers) return null;
  const target = name.toLowerCase();
  if (typeof headers.get === "function") {
    return headers.get(name) ?? headers.get(target) ?? null;
  }
  if (typeof headers === "object") {
    for (const [key, val] of Object.entries(headers)) {
      if (key.toLowerCase() === target) {
        return Array.isArray(val) ? val[0] : val;
      }
    }
  }
  return null;
}

export function parseRetryAfterMs(err, nowMs = Date.now()) {
  const raw =
    err?.retryAfter ??
    err?.retryAfterMs ??
    getHeaderValue(err?.headers, "retry-after") ??
    getHeaderValue(err?.response?.headers, "retry-after") ??
    getHeaderValue(err?.cause?.headers, "retry-after") ??
    getHeaderValue(err?.cause?.response?.headers, "retry-after");

  if (raw === undefined || raw === null) return null;

  if (typeof err?.retryAfterMs === "number" && Number.isFinite(err.retryAfterMs) && err.retryAfterMs >= 0) {
    return Math.round(err.retryAfterMs);
  }

  const trimmed = String(raw).trim();
  if (!trimmed) return null;

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }

  return null;
}

export function isNonRetryableEmbeddingError(err) {
  const status = Number(
    err?.status ?? err?.statusCode ?? err?.response?.status ?? err?.cause?.status
  );
  const message = String(err?.message ?? "");

  if (status === 401 || status === 403) {
    return true;
  }
  if (message.startsWith("INVALID_EMBEDDING_DIMENSION")) {
    return true;
  }
  if (
    /api[_ ]key[_ ]invalid|api key not valid|invalid api key|permission_denied|unauthenticated/i.test(
      message
    )
  ) {
    return true;
  }
  return false;
}

export function isRetryableRateLimitError(err) {
  if (!err || isNonRetryableEmbeddingError(err)) {
    return false;
  }

  const status = Number(
    err?.status ?? err?.statusCode ?? err?.response?.status ?? err?.cause?.status
  );
  if (status === 429) {
    return true;
  }

  const code = String(err?.code ?? err?.cause?.code ?? "").trim().toUpperCase();
  const message = `${String(err?.message ?? "")} ${String(err?.cause?.message ?? "")}`;

  if (code === "RESOURCE_EXHAUSTED" || code === "RATE_LIMIT_EXCEEDED") {
    return true;
  }

  return /\b429\b|resource_exhausted|rate[ _-]?limit|too many requests|quota exceeded/i.test(
    message
  );
}

function defaultSleep(ms) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runWithRateLimitRetry(
  operation,
  {
    maxRetries = DEFAULT_EMBEDDING_MAX_RETRIES,
    baseDelayMs = DEFAULT_EMBEDDING_RETRY_BASE_MS,
    bypassDelays = false,
    sleep = defaultSleep,
    random = Math.random,
    now = Date.now
  } = {}
) {
  let attempt = 0;

  while (true) {
    try {
      return await operation();
    } catch (err) {
      if (attempt >= maxRetries || !isRetryableRateLimitError(err)) {
        throw err;
      }

      const retryAfterMs = parseRetryAfterMs(err, now());
      const expDelayMs = baseDelayMs * Math.pow(2, attempt);
      const jitterMs = Math.round(random() * expDelayMs * 0.5);
      const delayMs = retryAfterMs !== null ? retryAfterMs : expDelayMs + jitterMs;

      attempt += 1;
      if (!bypassDelays && delayMs > 0) {
        await sleep(delayMs);
      }
    }
  }
}

export async function getGoogleEmbeddings(userId, taskType, options = {}) {
  const { apiKey } = await resolveProviderApiKey(userId, "gemini", {
    ...options,
    required: true,
    legacyCode: "NO_GOOGLE_EMBEDDING_PROVIDER_CONFIGURED"
  });

  return new GoogleGenerativeAIEmbeddings({
    model: "gemini-embedding-001",
    apiKey,
    outputDimensionality: EMBEDDING_DIMENSIONS,
    taskType
  });
}

export async function embedQuery(
  text,
  {
    userId,
    embeddingsClient = null,
    maxRetries = DEFAULT_EMBEDDING_MAX_RETRIES,
    baseDelayMs = DEFAULT_EMBEDDING_RETRY_BASE_MS,
    sleep = defaultSleep,
    random = Math.random,
    now = Date.now
  } = {}
) {
  const isMockMode = process.env.MOCK_AGENTS === "true";
  if (isMockMode && !embeddingsClient) {
    const { generateMockEmbedding } = await import("../db/queries/vectorSearch.js");
    return generateMockEmbedding(text);
  }

  const embeddings =
    embeddingsClient || (await getGoogleEmbeddings(userId, "RETRIEVAL_QUERY"));

  const vector = await runWithRateLimitRetry(
    async () => {
      const result = await embeddings.embedQuery(text);
      if (!Array.isArray(result) || result.length !== EMBEDDING_DIMENSIONS) {
        throw new Error(`INVALID_EMBEDDING_DIMENSION:${result?.length ?? "invalid"}`);
      }
      return result;
    },
    {
      maxRetries,
      baseDelayMs,
      bypassDelays: isMockMode,
      sleep,
      random,
      now
    }
  );

  return vector;
}

export async function embedDocuments(
  texts,
  {
    userId,
    embeddingsClient = null,
    batchSize = parsePositiveInt(
      process.env.EMBEDDING_BATCH_SIZE,
      DEFAULT_EMBEDDING_BATCH_SIZE
    ),
    batchDelayMs = parseNonNegativeInt(
      process.env.EMBEDDING_BATCH_DELAY_MS,
      DEFAULT_EMBEDDING_BATCH_DELAY_MS
    ),
    maxRetries = DEFAULT_EMBEDDING_MAX_RETRIES,
    baseDelayMs = DEFAULT_EMBEDDING_RETRY_BASE_MS,
    sleep = defaultSleep,
    random = Math.random,
    now = Date.now
  } = {}
) {
  if (!Array.isArray(texts) || texts.length === 0) {
    return [];
  }

  const isMockMode = process.env.MOCK_AGENTS === "true";
  if (isMockMode && !embeddingsClient) {
    const { generateMockEmbedding } = await import("../db/queries/vectorSearch.js");
    return Promise.all(texts.map((text) => generateMockEmbedding(text)));
  }

  const effectiveBatchSize = parsePositiveInt(batchSize, DEFAULT_EMBEDDING_BATCH_SIZE);
  const effectiveBatchDelayMs = parseNonNegativeInt(
    batchDelayMs,
    DEFAULT_EMBEDDING_BATCH_DELAY_MS
  );
  const embeddings =
    embeddingsClient || (await getGoogleEmbeddings(userId, "RETRIEVAL_DOCUMENT"));

  const batches = [];
  for (let i = 0; i < texts.length; i += effectiveBatchSize) {
    batches.push(texts.slice(i, i + effectiveBatchSize));
  }

  const allVectors = [];
  for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
    const batch = batches[batchIndex];
    const batchVectors = await runWithRateLimitRetry(
      async () => {
        const vectors = await embeddings.embedDocuments(batch);
        if (!Array.isArray(vectors) || vectors.length !== batch.length) {
          throw new Error(
            `INVALID_EMBEDDING_DIMENSION:batch_count_${vectors?.length ?? "invalid"}_expected_${batch.length}`
          );
        }
        for (const vector of vectors) {
          if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
            throw new Error(`INVALID_EMBEDDING_DIMENSION:${vector?.length ?? "invalid"}`);
          }
        }
        return vectors;
      },
      {
        maxRetries,
        baseDelayMs,
        bypassDelays: isMockMode,
        sleep,
        random,
        now
      }
    );

    allVectors.push(...batchVectors);

    if (batchIndex < batches.length - 1 && !isMockMode && effectiveBatchDelayMs > 0) {
      await sleep(effectiveBatchDelayMs);
    }
  }

  return allVectors;
}
