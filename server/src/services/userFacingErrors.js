export const MISSING_API_KEY_MESSAGE =
  "No API key configured — add your key in API Keys";

export const CORRUPT_API_KEY_MESSAGE =
  "Your saved API key could not be read — please re-save it in API Keys";

export class MissingApiKeyError extends Error {
  constructor({
    provider = null,
    code = "NO_API_KEY_CONFIGURED",
    legacyCode = null,
    message = MISSING_API_KEY_MESSAGE
  } = {}) {
    super(message);
    this.name = "MissingApiKeyError";
    this.status = 400;
    this.statusCode = 400;
    this.code = code;
    this.legacyCode = legacyCode;
    this.provider = provider;
    this.isUserFacing = true;
  }
}

export class DocumentIngestionError extends Error {
  constructor(code, status, message, { cause } = {}) {
    super(message);
    this.name = "DocumentIngestionError";
    this.code = code;
    this.status = status;
    this.statusCode = status;
    this.isUserFacing = true;
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

function walkErrorChain(error, predicate) {
  if (!error || typeof error !== "object") return false;
  const visited = new Set();
  let current = error;

  for (let depth = 0; depth < 6 && current; depth++) {
    if (typeof current !== "object" || visited.has(current)) break;
    visited.add(current);
    if (predicate(current)) return true;
    current = current.cause;
  }

  return false;
}

export function isMissingApiKeyError(error) {
  return walkErrorChain(error, (current) => {
    const code = String(current.code ?? "").trim().toUpperCase();
    const message = String(current.message ?? "").trim();
    return (
      current instanceof MissingApiKeyError ||
      current.name === "MissingApiKeyError" ||
      code === "NO_API_KEY_CONFIGURED" ||
      code === "NO_AI_PROVIDER_CONFIGURED" ||
      code === "NO_GOOGLE_EMBEDDING_PROVIDER_CONFIGURED" ||
      message === "NO_AI_PROVIDER_CONFIGURED" ||
      message === "NO_GOOGLE_EMBEDDING_PROVIDER_CONFIGURED"
    );
  });
}

export function isCorruptApiKeyError(error) {
  return walkErrorChain(error, (current) => {
    const code = String(current.code ?? "").trim().toUpperCase();
    const message = String(current.message ?? "").trim();
    return code === "KEY_DECRYPTION_FAILED" || message === "KEY_DECRYPTION_FAILED";
  });
}

export function mapUserFacingError(error) {
  if (!error || typeof error !== "object") {
    return null;
  }

  if (isCorruptApiKeyError(error)) {
    return {
      status: 400,
      body: {
        error: CORRUPT_API_KEY_MESSAGE,
        code: "KEY_DECRYPTION_FAILED"
      }
    };
  }

  if (isMissingApiKeyError(error)) {
    return {
      status: 400,
      body: {
        error: MISSING_API_KEY_MESSAGE,
        code: "NO_API_KEY_CONFIGURED"
      }
    };
  }

  if (
    error instanceof DocumentIngestionError ||
    (error.name === "DocumentIngestionError" && Number.isInteger(error.status))
  ) {
    return {
      status: error.status,
      body: {
        error: error.message,
        code: error.code || "DOCUMENT_INGESTION_FAILED"
      }
    };
  }

  return null;
}

const STORAGE_CONFIG_ERROR_RE =
  /STORAGE_MODE must be|S3_BUCKET is required|AWS_REGION is required|INVALID_VAULT_STORAGE_KEY/i;

export function mapIngestionError(error) {
  const userFacing = mapUserFacingError(error);
  if (userFacing) {
    return userFacing;
  }

  const message = typeof error?.message === "string" ? error.message : "";
  if (message.startsWith("INVALID_FILE_TYPE")) {
    return {
      status: 400,
      body: {
        error: message,
        code: "INVALID_FILE_TYPE"
      }
    };
  }

  if (STORAGE_CONFIG_ERROR_RE.test(message)) {
    return {
      status: 503,
      body: {
        error: "Document storage is unavailable or misconfigured. Please check storage settings and try again.",
        code: "STORAGE_NOT_CONFIGURED"
      }
    };
  }

  return null;
}
