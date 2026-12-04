import crypto from "node:crypto";
import {
  DecryptCommand,
  GenerateDataKeyCommand,
  KMSClient
} from "@aws-sdk/client-kms";

const ALGORITHM = "aes-256-gcm";
const VERSION = 2;
let kmsClient;

function getLocalKey(value = process.env.LOCAL_KMS_KEY) {
  if (/^[a-fA-F0-9]{64}$/.test(value || "")) {
    return Buffer.from(value, "hex");
  }

  if (process.env.NODE_ENV === "production") {
    throw new Error("Production requires AWS_KMS_KEY_ID or a 64-character LOCAL_KMS_KEY");
  }
  if (!value || value.length < 32) {
    throw new Error("LOCAL_KMS_KEY must be 64-character hex or at least 32 characters outside production");
  }

  return crypto.scryptSync(value, "project-v-local-keyring-v1", 32);
}

export function getKmsMode() {
  if (process.env.AWS_KMS_KEY_ID?.trim()) return "aws";
  getLocalKey();
  return "local";
}

function getKmsClient() {
  if (!kmsClient) {
    const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION;
    if (!region) {
      throw new Error("AWS_REGION is required when AWS_KMS_KEY_ID is configured");
    }
    kmsClient = new KMSClient({ region });
  }
  return kmsClient;
}

function normalizeEncryptionContext(context = {}) {
  if (!context || typeof context !== "object" || Array.isArray(context)) {
    throw new Error("INVALID_KMS_ENCRYPTION_CONTEXT");
  }
  const entries = Object.entries(context);
  if (entries.some(([key, value]) =>
    typeof key !== "string" || !key || typeof value !== "string" || !value
  )) {
    throw new Error("INVALID_KMS_ENCRYPTION_CONTEXT");
  }
  return Object.fromEntries(entries);
}

function encryptWithDataKey(plaintext, dataKey, encryptionContext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, dataKey, iv);
  if (Object.keys(encryptionContext).length) {
    cipher.setAAD(Buffer.from(JSON.stringify(encryptionContext)));
  }
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final()
  ]);
  return {
    version: VERSION,
    mode: "local",
    iv: iv.toString("base64"),
    data: encrypted.toString("base64"),
    tag: cipher.getAuthTag().toString("base64")
  };
}

function decryptWithDataKey(payload, dataKey, encryptionContext) {
  const decipher = crypto.createDecipheriv(
    ALGORITHM,
    dataKey,
    Buffer.from(payload.iv, "base64")
  );
  if (Object.keys(encryptionContext).length) {
    decipher.setAAD(Buffer.from(JSON.stringify(encryptionContext)));
  }
  decipher.setAuthTag(Buffer.from(payload.tag, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(payload.data, "base64")),
    decipher.final()
  ]).toString("utf8");
}

export async function encrypt(plaintext, context = {}) {
  if (typeof plaintext !== "string" || !plaintext) {
    throw new Error("INVALID_KMS_PLAINTEXT");
  }
  const encryptionContext = normalizeEncryptionContext(context);

  if (getKmsMode() === "local") {
    return encryptWithDataKey(plaintext, getLocalKey(), encryptionContext);
  }

  const keyId = process.env.AWS_KMS_KEY_ID.trim();
  const generated = await getKmsClient().send(new GenerateDataKeyCommand({
    KeyId: keyId,
    KeySpec: "AES_256",
    EncryptionContext: encryptionContext
  }));
  if (!generated.Plaintext || !generated.CiphertextBlob) {
    throw new Error("AWS_KMS_DATA_KEY_UNAVAILABLE");
  }

  try {
    const payload = encryptWithDataKey(
      plaintext,
      Buffer.from(generated.Plaintext),
      encryptionContext
    );
    return {
      ...payload,
      mode: "aws",
      keyId,
      encryptedDataKey: Buffer.from(generated.CiphertextBlob).toString("base64")
    };
  } finally {
    generated.Plaintext.fill(0);
  }
}

export async function decrypt(payload, context = {}) {
  if (!payload || payload.version !== VERSION ||
      !["local", "aws"].includes(payload.mode)) {
    throw new Error("UNSUPPORTED_KMS_PAYLOAD");
  }
  const encryptionContext = normalizeEncryptionContext(context);

  if (payload.mode === "local") {
    return decryptWithDataKey(payload, getLocalKey(), encryptionContext);
  }

  if (getKmsMode() !== "aws" || !payload.encryptedDataKey) {
    throw new Error("AWS_KMS_KEY_ID_REQUIRED_TO_DECRYPT_PAYLOAD");
  }
  const decrypted = await getKmsClient().send(new DecryptCommand({
    KeyId: payload.keyId || process.env.AWS_KMS_KEY_ID.trim(),
    CiphertextBlob: Buffer.from(payload.encryptedDataKey, "base64"),
    EncryptionContext: encryptionContext
  }));
  if (!decrypted.Plaintext) {
    throw new Error("AWS_KMS_DATA_KEY_UNAVAILABLE");
  }

  const dataKey = Buffer.from(decrypted.Plaintext);
  try {
    return decryptWithDataKey(payload, dataKey, encryptionContext);
  } finally {
    dataKey.fill(0);
    decrypted.Plaintext.fill(0);
  }
}
