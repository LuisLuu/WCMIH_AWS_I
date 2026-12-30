
import {
  CORRUPT_API_KEY_MESSAGE,
  MISSING_API_KEY_MESSAGE,
  isCorruptApiKeyError,
  isMissingApiKeyError
} from "../services/userFacingErrors.js";

/**
 * WCM-40: Convert provider failures into safe SSE payloads.
 * Never expose API keys, raw provider responses or stack traces.
 */

function findRateLimit(error) {
  const visited = new Set();
  let current = error;

  for (let i = 0; i < 5 && current; i++) {
    if (typeof current !== "object" || visited.has(current)) {
      break;
    }

    visited.add(current);

    const status = Number(
      current.status ?? current.statusCode ??
      current.response?.status
    );

    const code = String(current.code ?? "").toUpperCase();

    if (
      status === 429 ||
      code === "RATE_LIMIT_EXCEEDED" ||
      code === "RATE_LIMIT_ERROR" ||
      code === "TOO_MANY_REQUESTS"
    ) {
      return current;
    }

    current = current.cause;
  }

  return null;
}

const PROVIDER_UNAVAILABLE_CODE_RE =
  /^(?:PROVIDER_UNAVAILABLE|SERVICE_UNAVAILABLE|UNAVAILABLE|OVERLOADED)$/;

const PROVIDER_UNAVAILABLE_MESSAGE_RE =
  /\b503\b|service unavailable|provider_unavailable|high demand|overloaded|temporarily unavailable/i;

function findProviderError(error) {
  const visited = new Set();
  let current = error;

  for (let depth = 0; depth < 5 && current; depth++) {
    if (typeof current !== "object" || visited.has(current)) break;
    visited.add(current);

    const status = Number(
      current.status ?? current.statusCode ??
      current.response?.status
    );
    if (Number.isInteger(status) && status >= 400 && status <= 599) {
      return { status, code: current.code };
    }

    const upperCode = String(current.code ?? "").trim().toUpperCase();
    if (upperCode && PROVIDER_UNAVAILABLE_CODE_RE.test(upperCode)) {
      return { status: 503, code: upperCode };
    }

    if (current.message === "NO_AI_PROVIDER_CONFIGURED") {
      return { code: "NO_AI_PROVIDER_CONFIGURED" };
    }

    if (
      typeof current.message === "string" &&
      PROVIDER_UNAVAILABLE_MESSAGE_RE.test(current.message)
    ) {
      return { status: 503, code: "PROVIDER_UNAVAILABLE" };
    }

    current = current.cause;
  }

  return null;
}

function sanitizeDiagnosticMessage(message) {
  return String(message || "")
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED]")
    .replace(/\b(?:gsk_|sk-or-v1-|sk-)[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]")
    .replace(/([?&](?:key|api_key|token)=)[^&\s]+/gi, "$1[REDACTED]")
    .slice(0, 240);
}

export function getStreamErrorDiagnostics(error) {
  const diagnostics = [];
  const visited = new Set();
  let current = error;

  for (let depth = 0; depth < 5 && current; depth++) {
    if (typeof current !== "object" || visited.has(current)) break;
    visited.add(current);

    const status = Number(
      current.status ?? current.statusCode ??
      current.response?.status
    );
    const entry = {
      name: typeof current.name === "string" ? current.name : "Error"
    };

    if (Number.isInteger(status) && status >= 100 && status <= 599) {
      entry.status = status;
    }
    if (typeof current.code === "string") {
      entry.code = current.code.slice(0, 80);
    }
    if (typeof current.message === "string") {
      entry.message = sanitizeDiagnosticMessage(current.message);
    }

    diagnostics.push(entry);
    current = current.cause;
  }

  return diagnostics;
}

export function formatFailoverEvent(
  error,
  fromProvider,
  toProvider,
  { fromModel = null, toModel = null } = {}
) {
  const rateLimit = findRateLimit(error);
  const providerError = findProviderError(error);
  const status = rateLimit
    ? 429
    : providerError?.status;

  return {
    fromProvider,
    toProvider,
    ...(fromModel ? { fromModel } : {}),
    ...(toModel ? { toModel } : {}),
    reason: status === 429 ? "rate_limit" : "provider_unavailable",
    status: Number.isInteger(status) ? status : null,
    retrying: true
  };
}

const TRANSIENT_STREAM_CODE_RE =
  /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ECONNABORTED|EPIPE|ERR_STREAM_PREMATURE_CLOSE|UND_ERR_SOCKET|UND_ERR_BODY_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_CONNECT_TIMEOUT/;

const TRANSIENT_STREAM_MESSAGE_RE =
  /failed to parse stream|error reading from the stream|error parsing json response|unexpected end of (?:json|stream)|premature close|socket hang up|other side closed/i;

export function isAbortError(error, signal) {
  if (signal?.aborted) {
    return true;
  }

  const visited = new Set();
  let current = error;

  for (let depth = 0; depth < 5 && current; depth++) {
    if (typeof current !== "object" || visited.has(current)) break;
    visited.add(current);

    const name = String(current.name ?? "");
    const ctorName = String(current.constructor?.name ?? "");
    const code = String(current.code ?? "").toUpperCase();
    const message = String(current.message ?? "");

    if (
      name === "AbortError" ||
      name === "ModelAbortError" ||
      name === "APIUserAbortError" ||
      name === "GoogleGenerativeAIAbortError" ||
      ctorName === "AbortError" ||
      ctorName === "ModelAbortError" ||
      ctorName === "APIUserAbortError" ||
      ctorName === "GoogleGenerativeAIAbortError" ||
      code === "ABORT_ERR" ||
      /\[GoogleGenerativeAI Error\]:\s*Request aborted/i.test(message) ||
      /\brequest was aborted\b/i.test(message)
    ) {
      return true;
    }

    current = current.cause;
  }

  return false;
}

export function isTransientStreamError(error) {
  if (!error || typeof error !== "object" || isAbortError(error)) {
    return false;
  }

  const visited = new Set();
  let current = error;

  for (let depth = 0; depth < 5 && current; depth++) {
    if (typeof current !== "object" || visited.has(current)) break;
    visited.add(current);

    const code = String(current.code ?? "").toUpperCase();
    const message = String(current.message ?? "");

    if (
      TRANSIENT_STREAM_CODE_RE.test(code) ||
      TRANSIENT_STREAM_MESSAGE_RE.test(message)
    ) {
      return true;
    }

    current = current.cause;
  }

  return false;
}

export function formatStreamError(error) {
  if (isCorruptApiKeyError(error)) {
    return {
      code: "KEY_DECRYPTION_FAILED",
      status: 400,
      message: CORRUPT_API_KEY_MESSAGE,
      retryable: false
    };
  }

  if (isMissingApiKeyError(error)) {
    const code =
      error?.message === "NO_AI_PROVIDER_CONFIGURED" && !error?.code
        ? "NO_AI_PROVIDER_CONFIGURED"
        : "NO_API_KEY_CONFIGURED";
    return {
      code,
      status: 400,
      message: MISSING_API_KEY_MESSAGE,
      retryable: false
    };
  }

  const rateLimit = findRateLimit(error);

  if (rateLimit) {
    return {
      code: "RATE_LIMIT_EXCEEDED",
      status: 429,
      message: "AI provider rate limit reached. Please try again later.",
      retryable: true
    };
  }

  const providerError = findProviderError(error);
  if (
    providerError?.code === "NO_AI_PROVIDER_CONFIGURED" ||
    providerError?.code === "NO_API_KEY_CONFIGURED"
  ) {
    return {
      code: providerError.code,
      status: 400,
      message: MISSING_API_KEY_MESSAGE,
      retryable: false
    };
  }
  if (providerError?.status === 401 || providerError?.status === 403) {
    return {
      code: "PROVIDER_AUTH_FAILED",
      status: providerError.status,
      message: "The AI provider rejected this key or account access. Check the key and provider access.",
      retryable: false
    };
  }
  if (providerError?.status === 404) {
    return {
      code: "PROVIDER_MODEL_UNAVAILABLE",
      status: 502,
      message: "The configured AI model is unavailable. Update the provider model configuration.",
      retryable: false
    };
  }
  if (providerError?.status >= 500) {
    return {
      code: "PROVIDER_UNAVAILABLE",
      status: providerError.status === 503 ? 503 : 502,
      message:
        providerError.status === 503
          ? "Our AI providers are very busy right now. Please try again in a moment."
          : "The AI provider is temporarily unavailable. Please try again.",
      retryable: true
    };
  }

  if (isTransientStreamError(error)) {
    return {
      code: "PROVIDER_UNAVAILABLE",
      status: 502,
      message: "The AI provider stream was interrupted. Please try again.",
      retryable: true
    };
  }

  return {
    code: "STREAM_EXECUTION_FAILED",
    status: 500,
    message: "The AI request failed. Please try again.",
    retryable: false
  };
}
