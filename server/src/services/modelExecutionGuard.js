
import { AsyncLocalStorage } from "node:async_hooks";
import {
  reserveQuota,
  releaseQuota
} from "./quotaGuard.js";

import { logModelUsage } from "./telemetryService.js";
import { formatFailoverEvent } from "../streaming/streamErrorFormatter.js";

const failoverEventContext = new AsyncLocalStorage();

export function withFailoverEventHandler(handler, operation) {
  if (typeof handler !== "function" || typeof operation !== "function") {
    throw new Error("INVALID_FAILOVER_EVENT_CONTEXT");
  }
  return failoverEventContext.run(handler, operation);
}

function getProviderError(error) {
  const visited = new Set();
  let current = error;

  for (let depth = 0; depth < 5 && current; depth++) {
    if (typeof current !== "object" || visited.has(current)) break;
    visited.add(current);

    const status = Number(
      current.status ?? current.statusCode ?? current.response?.status
    );
    const code = String(current.code ?? "").toUpperCase();
    if (
      (Number.isInteger(status) && [408, 425, 429].includes(status)) ||
      (Number.isInteger(status) && status >= 500 && status <= 599) ||
      /RATE_LIMIT|RESOURCE_EXHAUSTED|TOO_MANY_REQUESTS|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN/.test(code)
    ) {
      return { status: Number.isInteger(status) ? status : null, code };
    }

    current = current.cause;
  }

  return null;
}

export async function executeWithProviderFailover({
  providers,
  execute
}) {
  if (!Array.isArray(providers) || providers.length === 0 ||
      typeof execute !== "function") {
    throw new Error("INVALID_PROVIDER_FAILOVER_REQUEST");
  }

  for (let index = 0; index < providers.length; index++) {
    const provider = providers[index];
    try {
      return {
        provider,
        value: await execute(provider)
      };
    } catch (error) {
      const failure = getProviderError(error);
      const nextProvider = providers[index + 1];
      if (!failure || !nextProvider) throw error;

      const handler = failoverEventContext.getStore();
      if (handler) {
        await handler(formatFailoverEvent(
          error,
          provider.provider,
          nextProvider.provider
        ));
      }
    }
  }

  throw new Error("PROVIDER_FAILOVER_EXHAUSTED");
}

export async function executeGuardedMock({
  userId,
  prompt,
  estimatedTokens = 500,
  execute
}) {
  if (
    typeof prompt !== "string" ||
    !prompt.trim() ||
    typeof execute !== "function" ||
    !Number.isSafeInteger(estimatedTokens) ||
    estimatedTokens <= 0
  ) {
    throw new Error("INVALID_EXECUTION_REQUEST");
  }

  const provider = "mock";
  const modelName = "mock-model";

  const reservation = await reserveQuota({
    userId,
    provider,
    modelName,
    estimatedTokens
  });

  if (!reservation.allowed) {
    return {
      status: "blocked",
      reason: reservation.reason
    };
  }

  let result;
  const startedAt = Date.now();

  // The caller must supply a trusted, local-only mock.
  // Never pass a paid-provider callback here.
  try {
    result = await execute(prompt);
  } catch (error) {
    // The trusted local mock has no billable usage.
    await releaseQuota({
      userId,
      modelName,
      tokens: estimatedTokens
    });
    throw error;
  }

  const usage = result?.usage;

  if (
    !Number.isSafeInteger(usage?.promptTokens) ||
    !Number.isSafeInteger(usage?.completionTokens) ||
    !Number.isSafeInteger(usage?.totalTokens) ||
    usage.promptTokens < 0 ||
    usage.completionTokens < 0 ||
    usage.totalTokens < 0 ||
    usage.totalTokens > estimatedTokens ||
    usage.promptTokens + usage.completionTokens !==
      usage.totalTokens
  ) {
    // Fail closed: keep the reservation because
    // usage cannot be reconciled reliably.
    throw new Error("INVALID_MOCK_USAGE");
  }

  // Do not release the reservation if telemetry fails.
  // This prevents accidentally undercounting usage.
  const telemetry = await logModelUsage({
    userId,
    provider,
    agentId: "mock-agent",
    modelName,
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    latencyMs: Date.now() - startedAt
  });

  const unused = estimatedTokens - usage.totalTokens;

  if (unused > 0) {
    await releaseQuota({
      userId,
      modelName,
      tokens: unused
    });
  }

  return {
    status: "completed",
    output: result.output,
    usage,
    telemetryId: telemetry.id
  };
}
