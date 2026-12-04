import { GoogleGenerativeAIEmbeddings } from "@langchain/google-genai";
import { resolveApiKey } from "../services/keyRingService.js";

export const EMBEDDING_DIMENSIONS = 768;

export async function getGoogleEmbeddings(userId, taskType) {
  const apiKey = await resolveApiKey(
    userId,
    "gemini",
    process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY,
    ["google", "gemini_api_key"]
  );

  if (!apiKey) {
    throw new Error("NO_GOOGLE_EMBEDDING_PROVIDER_CONFIGURED");
  }

  return new GoogleGenerativeAIEmbeddings({
    model: "gemini-embedding-001",
    apiKey,
    outputDimensionality: EMBEDDING_DIMENSIONS,
    taskType
  });
}

export async function embedQuery(text, { userId } = {}) {
  if (process.env.MOCK_AGENTS === "true") {
    const { generateMockEmbedding } = await import("../db/queries/vectorSearch.js");
    return generateMockEmbedding(text);
  }

  const embeddings = await getGoogleEmbeddings(userId, "RETRIEVAL_QUERY");
  const vector = await embeddings.embedQuery(text);
  if (vector.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(`INVALID_EMBEDDING_DIMENSION:${vector.length}`);
  }
  return vector;
}

export async function embedDocuments(texts, { userId } = {}) {
  if (process.env.MOCK_AGENTS === "true") {
    const { generateMockEmbedding } = await import("../db/queries/vectorSearch.js");
    return Promise.all(texts.map((text) => generateMockEmbedding(text)));
  }

  const embeddings = await getGoogleEmbeddings(userId, "RETRIEVAL_DOCUMENT");
  const vectors = await embeddings.embedDocuments(texts);
  for (const vector of vectors) {
    if (vector.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(`INVALID_EMBEDDING_DIMENSION:${vector.length}`);
    }
  }
  return vectors;
}
