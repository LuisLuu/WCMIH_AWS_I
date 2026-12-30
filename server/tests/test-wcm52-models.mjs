import "dotenv/config";
import assert from "node:assert/strict";

process.env.MOCK_AGENTS = "true";
const { embedDocuments, embedQuery, getGoogleEmbeddings } =
  await import("../src/config/embeddings.js");
const {
  collectModelStream,
  extractProviderUsage,
  getModelAdapter,
  LIVE_PROVIDER_MODELS
} = await import("../src/config/models.js");
const {
  buildKnowledgeVaultSearchQuery,
  extractFileNameReference
} = await import("../src/db/queries/vectorSearch.js");

let passed = 0;

async function test(name, fn) {
  await fn();
  console.log(`PASS ${++passed}: ${name}`);
}

await test("Extracts OpenAI-compatible token usage", () => {
  assert.deepEqual(
    extractProviderUsage({
      response_metadata: {
        tokenUsage: { promptTokens: 17, completionTokens: 9 }
      }
    }),
    { promptTokens: 17, completionTokens: 9, totalTokens: 26 }
  );
});

await test("Extracts Gemini token usage", () => {
  assert.deepEqual(
    extractProviderUsage({
      usage_metadata: { input_tokens: 31, output_tokens: 12 }
    }),
    { promptTokens: 31, completionTokens: 12, totalTokens: 43 }
  );
});

await test("Rejects missing provider usage", () => {
  assert.equal(extractProviderUsage({}), null);
});

await test("Collects live-model stream chunks", async () => {
  const { content, usageResponse } = await collectModelStream({
    async *stream() {
      yield { content: "real " };
      yield { content: [{ type: "text", text: "stream" }] };
    }
  }, []);

  assert.equal(content, "real stream");
  assert.ok(usageResponse);
});

await test("Mock embeddings remain 768-dimensional", async () => {
  const query = await embedQuery("query");
  const [document] = await embedDocuments(["document"]);
  assert.equal(query.length, 768);
  assert.equal(document.length, 768);
});

await test("Google embeddings request exactly 768 dimensions", async () => {
  process.env.GEMINI_API_KEY = "test-google-api-key";
  const { outputDimensionality, taskType } =
    await getGoogleEmbeddings(undefined, "RETRIEVAL_QUERY");
  assert.equal(outputDimensionality, 768);
  assert.equal(taskType, "RETRIEVAL_QUERY");
});

await test("Mock adapter is explicitly identified", async () => {
  const adapter = await getModelAdapter();
  assert.equal(adapter.provider, "mock");
  assert.equal(adapter.modelName, "mock-model");
});

await test("Gemini adapter uses the current supported model", () => {
  assert.equal(LIVE_PROVIDER_MODELS.gemini, "gemini-3.5-flash-lite");
});

await test("System keys loaded after module import configure the provider", async () => {
  const previousMockMode = process.env.MOCK_AGENTS;
  const previousGeminiKey = process.env.GEMINI_API_KEY;
  process.env.MOCK_AGENTS = "false";
  process.env.GEMINI_API_KEY = "test-key-not-used-for-network";
  try {
    const adapter = await getModelAdapter();
    assert.equal(adapter.provider, "gemini");
    assert.equal(adapter.modelName, LIVE_PROVIDER_MODELS.gemini);
  } finally {
    if (previousMockMode === undefined) delete process.env.MOCK_AGENTS;
    else process.env.MOCK_AGENTS = previousMockMode;
    if (previousGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousGeminiKey;
  }
});

await test("Extracts a referenced text filename", () => {
  assert.equal(
    extractFileNameReference("What does ChatGPT.txt say?"),
    "ChatGPT.txt"
  );
});

await test("Filename lookup remains scoped to the current user", () => {
  const { sql, params } = buildKnowledgeVaultSearchQuery(
    Array(768).fill(0.1),
    {
      userId: "11111111-1111-4111-8111-111111111111",
      fileName: "ChatGPT.txt",
      limit: 3
    }
  );
  assert.match(sql, /user_id = \$2/);
  assert.match(sql, /LOWER\(file_name\) = LOWER\(\$3\)/);
  assert.deepEqual(params.slice(1), [
    "11111111-1111-4111-8111-111111111111",
    "ChatGPT.txt",
    3
  ]);
});

await test("Vault search rejects unscoped access", () => {
  assert.throws(
    () => buildKnowledgeVaultSearchQuery(Array(768).fill(0), {}),
    /requires an authenticated user/
  );
});

console.log(`SUCCESS: ${passed}/12 WCM-52 model tests passed`);
