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

export const FREE_FALLBACK_MODELS = Object.freeze({
  groq: Object.freeze(["llama-3.1-8b-instant"]),
  openrouter: Object.freeze(["google/gemma-3-27b-it:free", "openrouter/free"]),
  gemini: Object.freeze(["gemini-2.5-flash-lite", "gemini-2.5-flash"])
});

export const PREMIUM_FALLBACK_MODELS = Object.freeze({
  groq: Object.freeze(["llama-3.3-70b-versatile"]),
  openrouter: Object.freeze([]),
  gemini: Object.freeze(["gemini-2.5-pro"])
});

const PREMIUM_MODEL_ENV = Object.freeze({
  groq: "GROQ_PREMIUM_MODEL",
  openrouter: "OPENROUTER_PREMIUM_MODEL",
  gemini: "GEMINI_PREMIUM_MODEL"
});

export function resolveFallbackModelNames(providerName, tier = "free") {
  const key = String(providerName || "").trim().toLowerCase();
  const primary = String(resolveProviderModelName(key, tier) || "").trim().toLowerCase();
  const candidates =
    normalizeModelTier(tier) === "premium"
      ? PREMIUM_FALLBACK_MODELS[key] || []
      : FREE_FALLBACK_MODELS[key] || [];
  return candidates.filter((name) => {
    const trimmed = String(name || "").trim();
    return Boolean(trimmed) && trimmed.toLowerCase() !== primary;
  });
}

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

export function resolveUsageTier({ tier = null, modelName = null } = {}) {
  const candidateModel =
    typeof modelName === "string" && modelName.trim()
      ? modelName.trim().toLowerCase()
      : null;

  if (candidateModel) {
    const premiumNames = new Set(
      [
        ...Object.keys(PREMIUM_PROVIDER_MODELS).map((providerKey) => {
          const envOverride = process.env[PREMIUM_MODEL_ENV[providerKey]]?.trim();
          return (envOverride || PREMIUM_PROVIDER_MODELS[providerKey] || "").toLowerCase();
        }),
        ...Object.values(PREMIUM_FALLBACK_MODELS)
          .flat()
          .map((name) => String(name || "").trim().toLowerCase())
      ].filter(Boolean)
    );
    if (premiumNames.has(candidateModel)) {
      return "premium";
    }
  }

  if (typeof tier === "string" && tier.trim()) {
    const normalized = tier.trim().toLowerCase();
    if (normalized === "premium") return "premium";
    if (normalized === "free") return "free";
  }

  if (candidateModel) {
    const freeNames = new Set(
      [
        ...Object.values(LIVE_PROVIDER_MODELS),
        ...Object.values(FREE_FALLBACK_MODELS).flat()
      ]
        .map((name) => String(name || "").trim().toLowerCase())
        .filter(Boolean)
    );
    if (freeNames.has(candidateModel)) {
      return "free";
    }
  }

  if (typeof tier === "string" && tier.trim()) {
    return normalizeModelTier(tier);
  }

  return null;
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
    create: (apiKey, modelName) => {
      const instance = new ChatGoogleGenerativeAI({
        model: modelName,
        apiKey,
        maxRetries: 0
      });
      if (
        instance?.client &&
        typeof instance.client.generateContentStream === "function"
      ) {
        const originalGenerateContentStream =
          instance.client.generateContentStream.bind(instance.client);
        instance.client.generateContentStream = async (...args) => {
          const result = await originalGenerateContentStream(...args);
          // Neutralize the orphaned teed response promise in @google/generative-ai
          // so dropped SSE chunks or aborts never cause unhandledRejection crashes.
          result?.response?.catch(() => {});
          return result;
        };
      }
      return instance;
    }
  }
];

// WCM-62: Request-scoped manual provider preference.
const providerPreferenceContext = new AsyncLocalStorage();

// WCM-72: Request-scoped AbortSignal fallback for deep model calls.
const abortSignalContext = new AsyncLocalStorage();

export function withAbortSignal(signal, operation) {
  if (typeof operation !== "function") {
    throw new TypeError("INVALID_ABORT_SIGNAL_OPERATION");
  }

  return abortSignalContext.run(signal ?? null, operation);
}

export function getActiveAbortSignal() {
  return abortSignalContext.getStore() ?? undefined;
}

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

export async function getConfiguredModels(userId, tier = "free") {
  const resolvedTier = normalizeModelTier(tier);
  const byokModels = [];
  const systemModels = [];
  const byokFallbacks = [];
  const systemFallbacks = [];

  for (const provider of PROVIDERS) {
    const modelName = resolveProviderModelName(provider.name, resolvedTier);
    const fallbackModelNames = resolveFallbackModelNames(provider.name, resolvedTier);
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
      for (const fallbackModelName of fallbackModelNames) {
        byokFallbacks.push({
          provider: provider.name,
          modelName: fallbackModelName,
          tier: resolvedTier,
          isFallbackModel: true,
          model: provider.create(userApiKey, fallbackModelName)
        });
      }
    }

    const systemApiKey = getSystemApiKey(provider.name);
    if (systemApiKey) {
      systemModels.push({
        provider: provider.name,
        modelName,
        tier: resolvedTier,
        model: provider.create(systemApiKey, modelName)
      });
      for (const fallbackModelName of fallbackModelNames) {
        systemFallbacks.push({
          provider: provider.name,
          modelName: fallbackModelName,
          tier: resolvedTier,
          isFallbackModel: true,
          model: provider.create(systemApiKey, fallbackModelName)
        });
      }
    }
  }

  const primaryConfigured = [...byokModels, ...systemModels];
  const fallbackConfigured = [...byokFallbacks, ...systemFallbacks];
  if (primaryConfigured.length === 0) {
    throw new Error("NO_AI_PROVIDER_CONFIGURED");
  }

  const preferred = providerPreferenceContext.getStore();
  return [
    ...prioritizeProviders(primaryConfigured, preferred),
    ...prioritizeProviders(fallbackConfigured, preferred)
  ];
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

export async function collectModelStream(model, messages, { signal } = {}) {
  const effectiveSignal = signal ?? abortSignalContext.getStore() ?? undefined;
  effectiveSignal?.throwIfAborted();

  const startedAt = performance.now();
  let content = "";
  let usageResponse = null;
  let ttftMs = null;

  const stream = await (
    effectiveSignal
      ? model.stream(messages, { signal: effectiveSignal })
      : model.stream(messages)
  );
  const iterator = stream[Symbol.asyncIterator]();

  const closeStream = () => {
    try {
      if (typeof stream?.cancel === "function") {
        Promise.resolve(stream.cancel()).catch(() => {});
      } else if (typeof iterator?.return === "function") {
        Promise.resolve(iterator.return()).catch(() => {});
      }
    } catch {
      // Ignore cleanup errors during abort
    }
  };

  let onAbort = null;
  let abortPromise = null;
  if (effectiveSignal) {
    abortPromise = new Promise((_, reject) => {
      onAbort = () => {
        closeStream();
        reject(
          effectiveSignal.reason instanceof Error
            ? effectiveSignal.reason
            : Object.assign(new Error("STREAM_ABORTED"), { name: "AbortError" })
        );
      };
      if (effectiveSignal.aborted) {
        onAbort();
      } else {
        effectiveSignal.addEventListener("abort", onAbort, { once: true });
      }
    });
    abortPromise.catch(() => {});
  }

  try {
    while (true) {
      effectiveSignal?.throwIfAborted();
      const nextPromise = iterator.next();
      if (effectiveSignal) {
        nextPromise.catch(() => {});
      }
      const step = abortPromise
        ? await Promise.race([nextPromise, abortPromise])
        : await nextPromise;
      if (step.done) break;

      effectiveSignal?.throwIfAborted();
      const chunk = step.value;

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
  } finally {
    if (effectiveSignal && onAbort) {
      effectiveSignal.removeEventListener("abort", onAbort);
    }
  }

  effectiveSignal?.throwIfAborted();
  const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));

  return { content, usageResponse, latencyMs, ttftMs };
}

export async function executeModelWithFailover({
  userId,
  tier = "free",
  signal,
  execute
}) {
  if (typeof execute !== "function") {
    throw new Error("INVALID_MODEL_EXECUTION");
  }

  const effectiveSignal = signal ?? abortSignalContext.getStore() ?? undefined;
  effectiveSignal?.throwIfAborted();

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
    signal: effectiveSignal,
    execute: async (ctx) => {
      effectiveSignal?.throwIfAborted();
      const attemptStartedAt = performance.now();
      const result = await execute({
        ...ctx,
        signal: effectiveSignal
      });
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
  tier = null,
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
      resolveProviderModelName("groq", "premium").toLowerCase(),
      ...FREE_FALLBACK_MODELS.groq.map((m) => m.toLowerCase()),
      ...PREMIUM_FALLBACK_MODELS.groq.map((m) => m.toLowerCase())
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
  const effectiveModelName = responseModel || modelName;
  const resolvedTier = resolveUsageTier({
    tier,
    modelName: effectiveModelName
  });

  await logModelUsage({
    userId,
    sessionId: sessionId || null,
    provider: actualProvider,
    modelName: effectiveModelName,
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
    modelName: effectiveModelName,
    tier: resolvedTier,
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    totalTokens: usage.totalTokens,
    latencyMs: safeLatencyMs,
    ttftMs: safeTtftMs,
    tokensPerSec
  });

  return {
    ...usage,
    tier: resolvedTier,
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
