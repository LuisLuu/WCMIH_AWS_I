import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { ChatOpenAI } from "@langchain/openai";
import { SimpleChatModel } from "@langchain/core/language_models/chat_models";
import { getDecryptedApiKey } from "../services/keyRingService.js";
import { logModelUsage } from "../services/telemetryService.js";
import { executeWithProviderFailover } from "../services/modelExecutionGuard.js";

export const LIVE_PROVIDER_MODELS = Object.freeze({
  groq: "openai/gpt-oss-20b",
  openrouter: "google/gemma-4-31b-it:free",
  gemini: "gemini-3.5-flash-lite"
});

const PROVIDERS = [
  {
    name: "groq",
    model: LIVE_PROVIDER_MODELS.groq,
    create: (apiKey) => new ChatOpenAI({
      model: LIVE_PROVIDER_MODELS.groq,
      apiKey,
      streamUsage: true,
      configuration: { baseURL: "https://api.groq.com/openai/v1" },
      timeout: 30000,
      maxRetries: 0
    })
  },
  {
    name: "openrouter",
    model: LIVE_PROVIDER_MODELS.openrouter,
    create: (apiKey) => new ChatOpenAI({
      model: LIVE_PROVIDER_MODELS.openrouter,
      apiKey,
      streamUsage: true,
      configuration: { baseURL: "https://openrouter.ai/api/v1" },
      timeout: 30000,
      maxRetries: 0
    })
  },
  {
    name: "gemini",
    model: LIVE_PROVIDER_MODELS.gemini,
    create: (apiKey) => new ChatGoogleGenerativeAI({
      model: LIVE_PROVIDER_MODELS.gemini,
      apiKey,
      maxRetries: 0
    })
  }
];

function getSystemApiKey(provider) {
  if (provider === "gemini") {
    return process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  }
  if (provider === "groq") return process.env.GROQ_API_KEY;
  if (provider === "openrouter") return process.env.OPENROUTER_API_KEY;
  return undefined;
}

async function getConfiguredModels(userId) {
  const byokModels = [];
  const systemModels = [];

  for (const provider of PROVIDERS) {
    const aliases = provider.name === "gemini" ? ["google"] : [];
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
        modelName: provider.model,
        model: provider.create(userApiKey)
      });
    }

    const systemApiKey = getSystemApiKey(provider.name);
    if (systemApiKey) {
      systemModels.push({
        provider: provider.name,
        modelName: provider.model,
        model: provider.create(systemApiKey)
      });
    }
  }

  const configured = [...byokModels, ...systemModels];
  if (configured.length === 0) {
    throw new Error("NO_AI_PROVIDER_CONFIGURED");
  }

  return configured;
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
  let content = "";
  let usageResponse = null;
  for await (const chunk of await model.stream(messages)) {
    usageResponse = chunk;
    if (typeof chunk === "string") {
      content += chunk;
    } else if (typeof chunk.content === "string") {
      content += chunk.content;
    } else if (Array.isArray(chunk.content)) {
      content += chunk.content
        .filter((part) => typeof part?.text === "string")
        .map((part) => part.text)
        .join("");
    }
  }
  return { content, usageResponse };
}

export async function executeModelWithFailover({
  userId,
  execute
}) {
  if (typeof execute !== "function") {
    throw new Error("INVALID_MODEL_EXECUTION");
  }

  const configured = process.env.MOCK_AGENTS === "true"
    ? [{
        provider: "mock",
        modelName: "mock-model",
        model: new MockDriver({})
      }]
    : await getConfiguredModels(userId);

  const { provider, value } = await executeWithProviderFailover({
    providers: configured,
    execute
  });

  return {
    ...value,
    provider: provider.provider,
    modelName: provider.modelName
  };
}

export async function recordProviderUsage({
  response,
  provider,
  modelName,
  userId,
  sessionId,
  agentId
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
  if (typeof providerHint === "string" &&
      ["groq", "openrouter", "gemini"].includes(providerHint.toLowerCase())) {
    actualProvider = providerHint.toLowerCase();
  } else if (typeof responseModel === "string") {
    if (/^openai\/gpt-oss-20b$/i.test(responseModel)) {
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

  await logModelUsage({
    userId,
    sessionId: sessionId || null,
    provider: actualProvider,
    modelName: responseModel || modelName,
    agentId,
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens
  });

  return usage;
}

// The fully implemented mock class
class MockDriver extends SimpleChatModel {
  // LangChain requires this to identify the model type
  _llmType() {
    return "mock_driver";
  }

  // Handles standard text completions (WCM-26)
  async _call(messages, options, runManager) {
    return "MOCK_RESPONSE: AI providers are currently throttled. Simulating success.";
  }

  // Handles strict JSON outputs (WCM-27)
  withStructuredOutput(schema, kwargs) {
    return {
      invoke: async (input) => {
        const promptContent = JSON.stringify(input);
        // Look for our specific WCM-27 test cases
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

export async function getModelAdapter({ userId } = {}) {
  if (process.env.MOCK_AGENTS === "true") {
    return {
      model: new MockDriver({}),
      provider: "mock",
      modelName: "mock-model"
    };
  }

  return (await getConfiguredModels(userId))[0];
}

export async function getSupervisorModel({ userId } = {}) {
  if (process.env.MOCK_AGENTS === "true") {
    return null;
  }

  const configured = await getConfiguredModels(userId);
  return configured[0];
}
