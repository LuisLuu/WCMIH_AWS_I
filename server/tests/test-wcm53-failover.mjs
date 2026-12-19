import assert from "node:assert/strict";
import {
  executeWithProviderFailover,
  withFailoverEventHandler
} from "../src/services/modelExecutionGuard.js";
import {
  formatFailoverEvent,
  formatStreamError
} from "../src/streaming/streamErrorFormatter.js";
import { routeIntent } from "../src/agents/supervisor.js";
import { buildKnowledgeVaultSearchQuery } from "../src/db/queries/vectorSearch.js";

let passed = 0;

async function test(name, fn) {
  await fn();
  console.log(`PASS ${++passed}: ${name}`);
}

await test("OpenRouter 429 retries on Gemini and emits structured failover", async () => {
  const events = [];
  let attempts = 0;
  const result = await withFailoverEventHandler(
    async (event) => events.push(event),
    () => executeWithProviderFailover({
      providers: [
        { provider: "openrouter" },
        { provider: "gemini" }
      ],
      execute: async ({ provider }) => {
        attempts++;
        if (provider === "openrouter") {
          throw {
            response: {
              status: 429,
              data: { error: { code: "rate_limit_exceeded" } }
            }
          };
        }
        return "fallback response";
      }
    })
  );

  assert.equal(attempts, 2);
  assert.equal(result.provider.provider, "gemini");
  assert.equal(result.value, "fallback response");
  assert.deepEqual(events, [{
    fromProvider: "openrouter",
    toProvider: "gemini",
    reason: "rate_limit",
    status: 429,
    retrying: true
  }]);
});

await test("Groq TPM rate limits are retryable", async () => {
  let attempts = 0;
  const result = await executeWithProviderFailover({
    providers: [
      { provider: "groq" },
      { provider: "gemini" }
    ],
    execute: async ({ provider }) => {
      attempts++;
      if (provider === "groq") {
        throw Object.assign(new Error("TPM limit exceeded"), {
          status: 429,
          code: "rate_limit_exceeded"
        });
      }
      return "gemini result";
    }
  });

  assert.equal(attempts, 2);
  assert.equal(result.provider.provider, "gemini");
});

await test("Non-transient validation errors do not trigger failover", async () => {
  let attempts = 0;
  await assert.rejects(
    executeWithProviderFailover({
      providers: [
        { provider: "openrouter" },
        { provider: "gemini" }
      ],
      execute: async () => {
        attempts++;
        throw new Error("SUPERVISOR_OUTPUT_INVALID_AFTER_REPAIR");
      }
    }),
    /SUPERVISOR_OUTPUT_INVALID_AFTER_REPAIR/
  );
  assert.equal(attempts, 1);
});

await test("Failover payload never includes provider error secrets", () => {
  const event = formatFailoverEvent(
    Object.assign(new Error("secret token gsk_123456789012345678901234567890"), {
      status: 429
    }),
    "openrouter",
    "gemini"
  );
  assert.equal(JSON.stringify(event).includes("gsk_"), false);
  assert.equal(formatStreamError({ status: 429 }).code, "RATE_LIMIT_EXCEEDED");
});

await test("Supervisor repairs malformed structured output once", async () => {
  let structuredCalls = 0;
  let repairCalls = 0;
  const model = {
    withStructuredOutput() {
      return {
        async invoke() {
          structuredCalls++;
          return {
            parsed: {
              mode: "ESCALATE",
              targetModel: "premium",
              specialist: "coding",
              steps: ["Review code"],
              unexpected: true
            }
          };
        }
      };
    },
    async invoke() {
      repairCalls++;
      return {
        content: JSON.stringify({
          mode: "ESCALATE",
          targetModel: "premium",
          specialist: "coding",
          steps: ["Review code"]
        })
      };
    }
  };

  const result = await routeIntent("Review code", "task-wcm53", { model });
  assert.equal(result.specialist, "coding");
  assert.equal(structuredCalls, 1);
  assert.equal(repairCalls, 1);
});

await test("Supervisor escalates when output remains invalid after repair", async () => {
  const model = {
    withStructuredOutput() {
      return {
        async invoke() {
          return { parsed: { mode: "INVALID" } };
        }
      };
    },
    async invoke() {
      return { content: '{"mode":"INVALID"}' };
    }
  };

  const result = await routeIntent(
    "Review code",
    "task-wcm53-invalid",
    { model }
  );
  assert.equal(result.mode, "ESCALATE");
  assert.equal(result.targetModel, "premium");
  assert.equal(result.specialist, "general");
  assert.deepEqual(result.steps, [
    "Review the request and determine a safe response"
  ]);
});

await test("Knowledge retrieval clamps topK to four", () => {
  const { params } = buildKnowledgeVaultSearchQuery(
    Array(768).fill(0.1),
    {
      userId: "11111111-1111-4111-8111-111111111111",
      limit: 100
    }
  );
  assert.equal(params.at(-1), 4);
});

console.log(`SUCCESS: ${passed}/7 WCM-53 failover tests passed`);
