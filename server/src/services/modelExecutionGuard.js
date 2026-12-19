
import { AsyncLocalStorage } from "node:async_hooks";
import {
  reserveQuota,
  releaseQuota
} from "./quotaGuard.js";

import { logModelUsage } from "./telemetryService.js";
import {
  formatFailoverEvent,
  isAbortError,
  isTransientStreamError
} from "../streaming/streamErrorFormatter.js";

const failoverEventContext = new AsyncLocalStorage();

export function withFailoverEventHandler(handler, operation) {
  if (typeof handler !== "function" || typeof operation !== "function") {
    throw new Error("INVALID_FAILOVER_EVENT_CONTEXT");
  }
  return failoverEventContext.run(handler, operation);
}

export function getProviderError(error) {
  if (!error || typeof error !== "object" || isAbortError(error)) {
    return null;
  }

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
      /RATE_LIMIT|RESOURCE_EXHAUSTED|TOO_MANY_REQUESTS|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ECONNABORTED|EPIPE|ERR_STREAM_PREMATURE_CLOSE|UND_ERR_SOCKET|UND_ERR_BODY_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_CONNECT_TIMEOUT/.test(code)
    ) {
      return { status: Number.isInteger(status) ? status : null, code };
    }

    if (isTransientStreamError(current)) {
      return {
        status: Number.isInteger(status) ? status : null,
        code: code || "STREAM_PARSE_ERROR"
      };
    }

    current = current.cause;
  }

  return null;
}

export function isRecoverableStreamRejection(reason) {
  return isAbortError(reason) || isTransientStreamError(reason);
}

export async function executeWithProviderFailover({
  providers,
  execute,
  signal
}) {
  if (!Array.isArray(providers) || providers.length === 0 ||
      typeof execute !== "function") {
    throw new Error("INVALID_PROVIDER_FAILOVER_REQUEST");
  }

  signal?.throwIfAborted();

  for (let index = 0; index < providers.length; index++) {
    signal?.throwIfAborted();
    const provider = providers[index];
    try {
      return {
        provider,
        value: await execute(provider)
      };
    } catch (error) {
      if (isAbortError(error, signal)) {
        throw error;
      }

      const failure = getProviderError(error);
      const nextProvider = providers[index + 1];
      if (!failure || !nextProvider) throw error;

      signal?.throwIfAborted();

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
