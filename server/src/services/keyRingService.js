
import { pool } from "../config/db.js";
import keyRingCrypto from "./keyRingCrypto.cjs";
import { decrypt, encrypt, getKmsMode } from "./kms.js";

const { decryptApiKey } = keyRingCrypto;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const CANONICAL_PROVIDERS = Object.freeze([
  "gemini",
  "groq",
  "openrouter"
]);

export const PROVIDER_ALIASES = Object.freeze([
  "google",
  "gemini_api_key",
  "google_api_key",
  "groq_api_key",
  "openrouter_api_key"
]);

export const ALLOWED_PROVIDERS = Object.freeze(
  new Set([...CANONICAL_PROVIDERS, ...PROVIDER_ALIASES])
);

export const MIN_API_KEY_LENGTH = 8;
export const MAX_API_KEY_LENGTH = 512;

// Printable non-whitespace ASCII only (rejects control chars, newlines, null bytes, spaces)
const API_KEY_CHAR_PATTERN = /^[!-~]+$/;

export class KeyRingError extends Error {
  constructor(code) {
    super(code);
    this.name = "KeyRingError";
    this.code = code;
  }
}

export function isValidUserId(userId) {
  return typeof userId === "string" && UUID_PATTERN.test(userId);
}

function validateUserId(userId) {
  if (!isValidUserId(userId)) {
    throw new KeyRingError("INVALID_USER_ID");
  }
}

export function normalizeProvider(provider) {
  if (typeof provider !== "string") {
    throw new KeyRingError("INVALID_PROVIDER");
  }

  const value = provider.trim().toLowerCase();

  if (!value || !ALLOWED_PROVIDERS.has(value)) {
    throw new KeyRingError("INVALID_PROVIDER");
  }

  return value;
}

export function validateApiKey(apiKey) {
  if (typeof apiKey !== "string") {
    throw new KeyRingError("INVALID_API_KEY");
  }

  const trimmed = apiKey.trim();

  if (
    trimmed.length < MIN_API_KEY_LENGTH ||
    trimmed.length > MAX_API_KEY_LENGTH ||
    !API_KEY_CHAR_PATTERN.test(trimmed)
  ) {
    throw new KeyRingError("INVALID_API_KEY");
  }

  return trimmed;
}

async function encryptApiKeyForStorage(plaintext, userId, provider) {
  try {
    return await encrypt(plaintext, { userId, provider });
  } catch {
    throw new KeyRingError("KEY_ENCRYPTION_FAILED");
  }
}

// Save an encrypted API key for a user (create or overwrite)
export async function saveApiKey(userId, provider, apiKey) {
  validateUserId(userId);
  const name = normalizeProvider(provider);
  const cleanKey = validateApiKey(apiKey);

  const encrypted = await encryptApiKeyForStorage(cleanKey, userId, name);

  const result = await pool.query(
    `UPDATE users
     SET kms_encrypted_keys = jsonb_set(
       CASE
         WHEN jsonb_typeof(kms_encrypted_keys) = 'object' THEN kms_encrypted_keys
         ELSE '{}'::jsonb
       END,
       ARRAY[$2]::text[],
       $3::jsonb,
       true
     ),
     updated_at = NOW()
     WHERE id = $1
     RETURNING id`,
    [userId, name, JSON.stringify(encrypted)]
  );

  return result.rowCount > 0;
}

// Rotate an existing encrypted API key for a user (fails closed if key does not exist)
export async function rotateApiKey(userId, provider, apiKey) {
  validateUserId(userId);
  const name = normalizeProvider(provider);
  const cleanKey = validateApiKey(apiKey);

  const encrypted = await encryptApiKeyForStorage(cleanKey, userId, name);

  const result = await pool.query(
    `UPDATE users
     SET kms_encrypted_keys = jsonb_set(
       kms_encrypted_keys,
       ARRAY[$2]::text[],
       $3::jsonb,
       false
     ),
     updated_at = NOW()
     WHERE id = $1
       AND jsonb_typeof(kms_encrypted_keys) = 'object'
       AND kms_encrypted_keys ? $2
     RETURNING id`,
    [userId, name, JSON.stringify(encrypted)]
  );

  return result.rowCount > 0;
}

// List provider names only - never return secret values
export async function listApiKeys(userId) {
  validateUserId(userId);

  const result = await pool.query(
    `SELECT kms_encrypted_keys
     FROM users
     WHERE id = $1`,
    [userId]
  );

  if (result.rowCount === 0) {
    return null;
  }

  const stored = result.rows[0].kms_encrypted_keys;
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
    return [];
  }

  return Object.keys(stored)
    .filter((key) => ALLOWED_PROVIDERS.has(key))
    .sort();
}

// Delete/revoke the encrypted key for one provider
export async function deleteApiKey(userId, provider) {
  validateUserId(userId);
  const name = normalizeProvider(provider);

  const result = await pool.query(
    `UPDATE users
     SET kms_encrypted_keys =
       (CASE
         WHEN jsonb_typeof(kms_encrypted_keys) = 'object' THEN kms_encrypted_keys
         ELSE '{}'::jsonb
       END) - $2,
       updated_at = NOW()
     WHERE id = $1
     RETURNING id`,
    [userId, name]
  );

  return result.rowCount > 0;
}

// Internal backend function only.
// Never expose the decrypted key through a public API.
export async function getDecryptedApiKey(userId, provider) {
  validateUserId(userId);
  const name = normalizeProvider(provider);

  const result = await pool.query(
    `SELECT kms_encrypted_keys -> $2 AS encrypted
     FROM users
     WHERE id = $1`,
    [userId, name]
  );

  if (result.rowCount === 0) {
    return null;
  }

  const encrypted = result.rows[0].encrypted;

  if (encrypted === null || encrypted === undefined) {
    return null;
  }

  if (typeof encrypted !== "object" || Array.isArray(encrypted)) {
    throw new KeyRingError("KEY_DECRYPTION_FAILED");
  }

  const context = { userId, provider: name };
  let plaintext;
  try {
    plaintext = encrypted.version === 1
      ? decryptApiKey(encrypted, userId, name)
      : await decrypt(encrypted, context);
  } catch {
    throw new KeyRingError("KEY_DECRYPTION_FAILED");
  }

  if (typeof plaintext !== "string" || !plaintext) {
    throw new KeyRingError("KEY_DECRYPTION_FAILED");
  }

  let kmsMode = null;
  try {
    kmsMode = getKmsMode();
  } catch {
    kmsMode = null;
  }

  if (
    kmsMode === "aws" &&
    (encrypted.version === 1 || encrypted.mode === "local")
  ) {
    const rewrapped = await encryptApiKeyForStorage(plaintext, userId, name);
    await pool.query(
      `UPDATE users
       SET kms_encrypted_keys = jsonb_set(
         CASE
           WHEN jsonb_typeof(kms_encrypted_keys) = 'object' THEN kms_encrypted_keys
           ELSE '{}'::jsonb
         END,
         ARRAY[$2]::text[],
         $3::jsonb,
         true
       ),
       updated_at = NOW()
       WHERE id = $1 AND kms_encrypted_keys -> $2 = $4::jsonb`,
      [userId, name, JSON.stringify(rewrapped), JSON.stringify(encrypted)]
    );
  }

  return plaintext;
}

export async function resolveApiKey(
  userId,
  provider,
  systemApiKey,
  aliases = []
) {
  let userApiKey = null;
  if (userId) {
    for (const name of [provider, ...aliases]) {
      userApiKey = await getDecryptedApiKey(userId, name);
      if (userApiKey) break;
    }
  }

  return userApiKey || systemApiKey?.trim() || null;
}
