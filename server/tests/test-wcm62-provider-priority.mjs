import assert from "node:assert/strict";
import {
  ALLOWED_PREFERRED_PROVIDERS,
  prioritizeProviders,
  withPreferredProvider,
  getModelAdapter,
  executeModelWithFailover
} from "../src/config/models.js";
import {
  executeWithProviderFailover
} from "../src/services/modelExecutionGuard.js";

const providers = [
  { provider: "groq" },
  { provider: "openrouter" },
  { provider: "gemini" }
];

const names = (items) => items.map((item) => item.provider);

let passed = 0;

async function test(name, fn) {
  await fn();
  passed++;
  console.log(`PASS ${passed}: ${name}`);
}

await test("Only three providers are allowed", () => {
  assert.deepEqual(
    [...ALLOWED_PREFERRED_PROVIDERS],
    ["gemini", "groq", "openrouter"]
  );
});

await test("Auto retains original order", () => {
  assert.deepEqual(
    names(prioritizeProviders(providers, null)),
    ["groq", "openrouter", "gemini"]
  );
});

await test("Gemini becomes first", () => {
  assert.deepEqual(
    names(prioritizeProviders(providers, "gemini")),
    ["gemini", "groq", "openrouter"]
  );
});

await test("Groq becomes first", () => {
  assert.deepEqual(
    names(prioritizeProviders(providers, "groq")),
    ["groq", "openrouter", "gemini"]
  );
});

await test("OpenRouter becomes first", () => {
  assert.deepEqual(
    names(prioritizeProviders(providers, "openrouter")),
    ["openrouter", "groq", "gemini"]
  );
});

await test("Preferred BYOK and system entries stay first", () => {
  const entries = [
    { provider: "groq", source: "byok" },
    { provider: "gemini", source: "byok" },
    { provider: "groq", source: "system" },
    { provider: "gemini", source: "system" }
  ];

  assert.deepEqual(
    prioritizeProviders(entries, "gemini").map(
      (item) => `${item.provider}:${item.source}`
    ),
    [
      "gemini:byok",
      "gemini:system",
      "groq:byok",
      "groq:system"
    ]
  );
});

await test("HTTP 429 triggers fallback", async () => {
  const attempts = [];

  const result = await executeWithProviderFailover({
    providers: prioritizeProviders(providers, "gemini"),
    execute: async ({ provider }) => {
      attempts.push(provider);

      if (provider === "gemini") {
        const error = new Error("Rate limit");
        error.status = 429;
        throw error;
      }

      return "success";
    }
  });

  assert.deepEqual(attempts, ["gemini", "groq"]);
  assert.equal(result.value, "success");
});

await test("Non-retryable error does not fallback", async () => {
  const attempts = [];

  await assert.rejects(
    executeWithProviderFailover({
      providers,
      execute: async ({ provider }) => {
        attempts.push(provider);
        const error = new Error("Invalid request");
        error.status = 400;
        throw error;
      }
    }),
    /Invalid request/
  );

  assert.deepEqual(attempts, ["groq"]);
});


await test("Request context changes the actual selected provider", async () => {
  const envKeys = [
    "GROQ_API_KEY",
    "OPENROUTER_API_KEY",
    "GEMINI_API_KEY",
    "MOCK_AGENTS"
  ];

  const original = Object.fromEntries(
    envKeys.map((key) => [key, process.env[key]])
  );

  try {
    // Dummy keys: no external API calls.
    process.env.GROQ_API_KEY = "wcm62-test-key";
    process.env.OPENROUTER_API_KEY = "wcm62-test-key";
    process.env.GEMINI_API_KEY = "wcm62-test-key";
    process.env.MOCK_AGENTS = "false";

    const selected = await Promise.all([
      withPreferredProvider("gemini", async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return (await getModelAdapter()).provider;
      }),
      withPreferredProvider("groq", async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return (await getModelAdapter()).provider;
      }),
      withPreferredProvider("openrouter", async () => {
        return (await getModelAdapter()).provider;
      })
    ]);

    assert.deepEqual(selected, [
      "gemini",
      "groq",
      "openrouter"
    ]);

    // Outside request context, original ordering remains.
    const automatic = await getModelAdapter();
    assert.equal(automatic.provider, "groq");
  } finally {
    for (const key of envKeys) {
      if (original[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = original[key];
      }
    }
  }
});


await test("Manual priority reaches real failover execution", async () => {
  const keys = [
    "GROQ_API_KEY",
    "OPENROUTER_API_KEY",
    "GEMINI_API_KEY",
    "MOCK_AGENTS"
  ];

  const original = Object.fromEntries(
    keys.map((key) => [key, process.env[key]])
  );

  try {
    process.env.GROQ_API_KEY = "wcm62-test-key";
    process.env.OPENROUTER_API_KEY = "wcm62-test-key";
    process.env.GEMINI_API_KEY = "wcm62-test-key";
    process.env.MOCK_AGENTS = "false";

    const attempts = [];

    const result = await withPreferredProvider("gemini", () =>
      executeModelWithFailover({
        execute: async ({ provider }) => {
          attempts.push(provider);

          if (provider === "gemini") {
            const error = new Error("Simulated rate limit");
            error.status = 429;
            throw error;
          }

          return { content: "Mock success" };
        }
      })
    );

    assert.deepEqual(attempts, ["gemini", "groq"]);
    assert.equal(result.provider, "groq");
    assert.equal(result.content, "Mock success");
  } finally {
    for (const key of keys) {
      if (original[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = original[key];
      }
    }
  }
});


console.log(`\nWCM-62: ${passed}/10 tests PASSED`);
