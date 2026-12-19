
const crypto = require("node:crypto");

const ALGORITHM = "aes-256-gcm";
const VERSION = 1;
const GCM_IV_BYTES = 12;
const GCM_AUTH_TAG_BYTES = 16;
const STRICT_BASE64_PATTERN =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function decodeStrictBase64(value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    !STRICT_BASE64_PATTERN.test(value)
  ) {
    throw new Error("Invalid encrypted payload");
  }
  return Buffer.from(value, "base64");
}

function getMasterKey() {
  const value = process.env.LOCAL_KMS_KEY;

  if (!value || value.length < 32) {
    throw new Error("Invalid LOCAL_KMS_KEY");
  }

  // Standard 32-byte key encoded as hexadecimal
  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    return Buffer.from(value, "hex");
  }

  // Local development fallback
  if (process.env.NODE_ENV === "production") {
    throw new Error("Production requires a 64-character hex key");
  }

  return crypto.scryptSync(
    value,
    "project-v-local-keyring-v1",
    32
  );
}

function getContext(userId, provider) {
  if (
    typeof userId !== "string" ||
    !userId.trim() ||
    typeof provider !== "string" ||
    !provider.trim()
  ) {
    throw new Error("Invalid user or provider");
  }

  return Buffer.from(
    JSON.stringify([userId, provider]),
    "utf8"
  );
}


// Encrypt a user's API key
function encryptApiKey(apiKey, userId, provider) {
  if (typeof apiKey !== "string" || !apiKey.trim()) {
    throw new Error("Invalid API key");
  }

  const iv = crypto.randomBytes(12);

  const cipher = crypto.createCipheriv(
    ALGORITHM,
    getMasterKey(),
    iv
  );

  cipher.setAAD(getContext(userId, provider));

  const encrypted = Buffer.concat([
    cipher.update(apiKey, "utf8"),
    cipher.final()
  ]);

  return {
    version: VERSION,
    iv: iv.toString("base64"),
    data: encrypted.toString("base64"),
    tag: cipher.getAuthTag().toString("base64")
  };
}

// Decrypt only with the matching user/provider
function decryptApiKey(payload, userId, provider) {
  if (
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload) ||
    payload.version !== VERSION
  ) {
    throw new Error("Unsupported encrypted payload");
  }

  const iv = decodeStrictBase64(payload.iv);
  const tag = decodeStrictBase64(payload.tag);
  const data = decodeStrictBase64(payload.data);

  if (
    iv.length !== GCM_IV_BYTES ||
    tag.length !== GCM_AUTH_TAG_BYTES ||
    data.length === 0
  ) {
    throw new Error("Invalid encrypted payload");
  }

  const decipher = crypto.createDecipheriv(
    ALGORITHM,
    getMasterKey(),
    iv,
    { authTagLength: GCM_AUTH_TAG_BYTES }
  );

  decipher.setAAD(getContext(userId, provider));

  decipher.setAuthTag(tag);

  const decrypted = Buffer.concat([
    decipher.update(data),
    decipher.final()
  ]);

  return decrypted.toString("utf8");
}

module.exports = {
  encryptApiKey,
  decryptApiKey
};
