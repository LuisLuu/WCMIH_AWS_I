import { AsyncLocalStorage } from "node:async_hooks";
import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { ChatOpenAI } from "@langchain/openai";
import { SimpleChatModel } from "@langchain/core/language_models/chat_models";
import { getDecryptedApiKey } from "../services/keyRingService.js";
import { logModelUsage } from "../services/telemetryService.js";
import { executeWithProviderFailover } from "../services/modelExecutionGuard.js";
import { createRateLimitFetch } from "../services/providerLimitsService.js";
import { emitTraceSpan } from "../streaming/traceSpanBus.js";

export const LIVE_PROVIDER_MODELS = Object.freeze({
  groq: "openai/gpt-oss-20b",
  openrouter: "google/gemma-4-31b-it:free",
  gemini: "gemini-3.5-flash-lite"
});

export const PREMIUM_PROVIDER_MODELS = Object.freeze({
  groq: "openai/gpt-oss-120b",
  openrouter: "google/gemini-2.5-flash",
  gemini: "gemini-3-flash-preview"
});

const PREMIUM_MODEL_ENV = Object.freeze({
  groq: "GROQ_PREMIUM_MODEL",
  openrouter: "OPENROUTER_PREMIUM_MODEL",
  gemini: "GEMINI_PREMIUM_MODEL"
});

export function normalizeModelTier(targetModel) {
  return String(targetModel || "").trim().toLowerCase() === "premium"
    ? "premium"
    : "free";
}

export function resolveProviderModelName(providerName, tier = "free") {
  const key = String(providerName || "").trim().toLowerCase();
  if (normalizeModelTier(tier) === "premium") {
    const envOverride = process.env[PREMIUM_MODEL_ENV[key]]?.trim();
    return envOverride || PREMIUM_PROVIDER_MODELS[key] || LIVE_PROVIDER_MODELS[key];
  }
  return LIVE_PROVIDER_MODELS[key];
}

const PROVIDER_ENV_ALIASES = Object.freeze({
  gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GEMINI"],
  groq: ["GROQ_API_KEY", "GROQ"],
  openrouter: ["OPENROUTER_API_KEY", "OPENROUTER"]
});

const PROVIDER_KEY_ALIASES = Object.freeze({
  gemini: ["google", "gemini_api_key", "google_api_key"],
  groq: ["groq_api_key"],
  openrouter: ["openrouter_api_key"]
});

const PROVIDERS = [
  {
    name: "groq",
    create: (apiKey, modelName) => new ChatOpenAI({
      model: modelName,
      apiKey,
      streamUsage: true,
      configuration: {
        baseURL: "https://api.groq.com/openai/v1",
        fetch: createRateLimitFetch("groq")
      },
      timeout: 30000,
      maxRetries: 0
    })
  },
  {
    name: "openrouter",
    create: (apiKey, modelName) => new ChatOpenAI({
      model: modelName,
      apiKey,
      streamUsage: true,
      configuration: {
        baseURL: "https://openrouter.ai/api/v1",
        fetch: createRateLimitFetch("openrouter")
      },
      timeout: 30000,
      maxRetries: 0
    })
  },
  {
    name: "gemini",
    create: (apiKey, modelName) => new ChatGoogleGenerativeAI({
      model: modelName,
      apiKey,
      maxRetries: 0
    })
  }
];

// WCM-62: Request-scoped manual provider preference.
const providerPreferenceContext = new AsyncLocalStorage();

export const ALLOWED_PREFERRED_PROVIDERS = Object.freeze([
  "gemini",
  "groq",
  "openrouter"
]);

export function withPreferredProvider(preferredProvider, operation) {
  if (typeof operation !== "function") {
    throw new TypeError("INVALID_PROVIDER_OPERATION");
  }

  return providerPreferenceContext.run(
    preferredProvider ?? null,
    operation
  );
}

export function prioritizeProviders(providers, preferredProvider) {
  if (!preferredProvider) return providers;

  return [
    ...providers.filter((item) => item.provider === preferredProvider),
    ...providers.filter((item) => item.provider !== preferredProvider)
  ];
}

export function getProviderAliases(provider) {
  const key = String(provider || "").trim().toLowerCase();
  return PROVIDER_KEY_ALIASES[key] || [];
}

export function getSystemApiKey(provider) {
  const key = String(provider || "").trim().toLowerCase();
  const envNames = PROVIDER_ENV_ALIASES[key] || [];
  for (const envName of envNames) {
    const value = process.env[envName];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

async function getConfiguredModels(userId, tier = "free") {
  const resolvedTier = normalizeModelTier(tier);
  const byokModels = [];
  const systemModels = [];

  for (const provider of PROVIDERS) {
    const modelName = resolveProviderModelName(provider.name, resolvedTier);
    const aliases = getProviderAliases(provider.name);
    let userApiKey = null;
    if (userId) {
      for (const name of [provider.name, ...aliases]) {
        userApiKey = await getDecryptedApiKey(userId, name);
        if (userApiKey) break;
      }
    }

    if (userApiKey) {
      byokModels.push({
        provider: provider.name,
        modelName,
        tier: resolvedTier,
        model: provider.create(userApiKey, modelName)
      });
    }

    const systemApiKey = getSystemApiKey(provider.name);
    if (systemApiKey) {
      systemModels.push({
        provider: provider.name,
        modelName,
        tier: resolvedTier,
        model: provider.create(systemApiKey, modelName)
      });
    }
  }

  const configured = [...byokModels, ...systemModels];
  if (configured.length === 0) {
    throw new Error("NO_AI_PROVIDER_CONFIGURED");
  }

  return prioritizeProviders(
    configured,
    providerPreferenceContext.getStore()
  );
}

export function extractProviderUsage(response) {
  const usage = response?.usage_metadata ??
    response?.response_metadata?.tokenUsage ??
    response?.response_metadata?.usage ??
    response?.usage;
  const promptTokens = usage?.input_tokens ??
    usage?.promptTokens ??
    usage?.prompt_tokens;
  const completionTokens = usage?.output_tokens ??
    usage?.completionTokens ??
    usage?.completion_tokens;

  if (
    !Number.isSafeInteger(promptTokens) ||
    !Number.isSafeInteger(completionTokens) ||
    promptTokens < 0 ||
    completionTokens < 0
  ) {
    return null;
  }

  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens
  };
}

export async function collectModelStream(model, messages) {
  const startedAt = performance.now();
  let content = "";
  let usageResponse = null;
  let ttftMs = null;

  for await (const chunk of await model.stream(messages)) {
    if (chunk && typeof chunk === "object") {
      if (
        usageResponse &&
        typeof usageResponse.concat === "function" &&
        typeof chunk.concat === "function"
      ) {
        usageResponse = usageResponse.concat(chunk);
      } else if (!usageResponse || extractProviderUsage(chunk)) {
        usageResponse = chunk;
      }
    } else if (!usageResponse) {
      usageResponse = chunk;
    }

    let piece = "";
    if (typeof chunk === "string") {
      piece = chunk;
    } else if (typeof chunk?.content === "string") {
      piece = chunk.content;
    } else if (Array.isArray(chunk?.content)) {
      piece = chunk.content
        .filter((part) => typeof part?.text === "string")
        .map((part) => part.text)
        .join("");
    }

    if (piece) {
      if (ttftMs === null) {
        ttftMs = Math.max(0, Math.round(performance.now() - startedAt));
      }
      content += piece;
    }
  }

  const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));

  return { content, usageResponse, latencyMs, ttftMs };
}

export async function executeModelWithFailover({
  userId,
  tier = "free",
  execute
}) {
  if (typeof execute !== "function") {
    throw new Error("INVALID_MODEL_EXECUTION");
  }

  const resolvedTier = normalizeModelTier(tier);
  const configured = process.env.MOCK_AGENTS === "true"
    ? [{
        provider: "mock",
        modelName: "mock-model",
        tier: resolvedTier,
        model: new MockDriver({})
      }]
    : await getConfiguredModels(userId, resolvedTier);

  const { provider, value } = await executeWithProviderFailover({
    providers: configured,
    execute: async (ctx) => {
      const attemptStartedAt = performance.now();
      const result = await execute(ctx);
      const elapsedMs = Math.max(0, Math.round(performance.now() - attemptStartedAt));
      if (result && typeof result === "object") {
        return {
          ...result,
          latencyMs: Number.isSafeInteger(result.latencyMs) ? result.latencyMs : elapsedMs,
          ttftMs: Number.isSafeInteger(result.ttftMs) ? result.ttftMs : null
        };
      }
      return result;
    }
  });

  return {
    ...value,
    provider: provider.provider,
    modelName: provider.modelName,
    tier: provider.tier ?? resolvedTier
  };
}

export async function recordProviderUsage({
  response,
  provider,
  modelName,
  userId,
  sessionId,
  agentId,
  latencyMs = null,
  ttftMs = null
}) {
  if (!userId) return null;

  const usage = extractProviderUsage(response);
  if (!usage) {
    throw new Error(`PROVIDER_USAGE_UNAVAILABLE:${provider}`);
  }

  const responseModel = response?.response_metadata?.model_name ??
    response?.response_metadata?.model;
  const providerHint = response?.response_metadata?.provider ??
    response?.response_metadata?.model_provider;
  let actualProvider = provider;
  if (
    typeof providerHint === "string" &&
    ["groq", "openrouter", "gemini"].includes(providerHint.toLowerCase())
  ) {
    actualProvider = providerHint.toLowerCase();
  } else if (typeof responseModel === "string") {
    const groqModels = new Set([
      resolveProviderModelName("groq", "free").toLowerCase(),
      resolveProviderModelName("groq", "premium").toLowerCase()
    ]);
    if (groqModels.has(responseModel.toLowerCase())) {
      actualProvider = "groq";
    } else if (
      responseModel.includes("/") ||
      responseModel.includes(":free")
    ) {
      actualProvider = "openrouter";
    } else if (/gemini/i.test(responseModel)) {
      actualProvider = "gemini";
    }
  }

  const safeLatencyMs = Number.isSafeInteger(latencyMs) && latencyMs >= 0 ? latencyMs : null;
  const safeTtftMs = Number.isSafeInteger(ttftMs) && ttftMs >= 0 ? ttftMs : null;

  await logModelUsage({
    userId,
    sessionId: sessionId || null,
    provider: actualProvider,
    modelName: responseModel || modelName,
    agentId,
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    latencyMs: safeLatencyMs,
    ttftMs: safeTtftMs
  });

  const genMs =
    safeLatencyMs && safeLatencyMs > 0
      ? Math.max(
          safeTtftMs !== null && safeTtftMs < safeLatencyMs
            ? safeLatencyMs - safeTtftMs
            : safeLatencyMs,
          1
        )
      : null;

  const tokensPerSec =
    genMs !== null ? Math.round((usage.completionTokens / (genMs / 1000)) * 10) / 10 : null;

  emitTraceSpan({
    timestamp: new Date().toISOString(),
    agent: agentId || "specialist",
    provider: actualProvider,
    modelName: responseModel || modelName,
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    totalTokens: usage.totalTokens,
    latencyMs: safeLatencyMs,
    ttftMs: safeTtftMs,
    tokensPerSec
  });

  return {
    ...usage,
    latencyMs: safeLatencyMs,
    ttftMs: safeTtftMs,
    tokensPerSec
  };
}

class MockDriver extends SimpleChatModel {
  _llmType() {
    return "mock_driver";
  }

  async _call(messages, options, runManager) {
    return "MOCK_RESPONSE: AI providers are currently throttled. Simulating success.";
  }

  withStructuredOutput(schema, kwargs) {
    return {
      invoke: async (input) => {
        const promptContent = JSON.stringify(input);
        if (promptContent.includes("2+2")) {
          return { taskId: "mock-task-id", mode: "PASS", targetModel: "free", steps: [] };
        }
        return {
          taskId: "mock-task-id",
          mode: "ESCALATE",
          targetModel: "premium",
          steps: ["Simulated AWS KMS Deployment", "Simulated Vector DB write"]
        };
      }
    };
  }
}

export async function getModelAdapter({ userId, tier = "free" } = {}) {
  if (process.env.MOCK_AGENTS === "true") {
    return {
      model: new MockDriver({}),
      provider: "mock",
      modelName: "mock-model",
      tier: normalizeModelTier(tier)
    };
  }

  return (await getConfiguredModels(userId, tier))[0];
}

export async function getSupervisorModel({ userId } = {}) {
  if (process.env.MOCK_AGENTS === "true") {
    return null;
  }

  const configured = await getConfiguredModels(userId);
  return configured[0];
}
