import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  DeleteObjectCommand,
  PutObjectCommand
} from "@aws-sdk/client-s3";
import { createStorageService, getStorageMode } from "../src/services/s3.js";
import { decrypt, encrypt, getKmsMode } from "../src/services/kms.js";
import { ingestDocument } from "../src/db/vector/ingestionPipeline.js";

const originalEnv = {
  STORAGE_MODE: process.env.STORAGE_MODE,
  LOCAL_STORAGE_DIR: process.env.LOCAL_STORAGE_DIR,
  LOCAL_KMS_KEY: process.env.LOCAL_KMS_KEY,
  AWS_KMS_KEY_ID: process.env.AWS_KMS_KEY_ID,
  AWS_REGION: process.env.AWS_REGION,
  NODE_ENV: process.env.NODE_ENV,
  MOCK_AGENTS: process.env.MOCK_AGENTS
};
const testRoot = await mkdtemp(path.join(os.tmpdir(), "wcm54-storage-"));
let passed = 0;

function check(name, condition) {
  assert.ok(condition, name);
  console.log(`PASS ${++passed}: ${name}`);
}

function restoreEnv() {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

try {
  process.env.STORAGE_MODE = "local";
  process.env.LOCAL_STORAGE_DIR = testRoot;
  process.env.LOCAL_KMS_KEY = "0123456789abcdef".repeat(4);
  process.env.AWS_KMS_KEY_ID = "";
  process.env.NODE_ENV = "test";
  process.env.MOCK_AGENTS = "true";

  check("Local storage mode is the default", getStorageMode(undefined) === "local");
  assert.throws(() => getStorageMode("disk"), /STORAGE_MODE must be either local or s3/);
  assert.throws(
    () => createStorageService({ mode: "s3", bucket: "" }),
    /S3_BUCKET is required/
  );
  check("Invalid storage settings are rejected", true);

  const userId = randomUUID();
  const documentId = randomUUID();
  const key = `${userId}/${documentId}.txt`;
  const content = Buffer.from("Original document content");
  const localStorage = createStorageService({
    mode: "local",
    localRoot: testRoot
  });
  await localStorage.uploadOriginalFile({
    key,
    buffer: content,
    contentType: "text/plain"
  });
  assert.deepEqual(await readFile(path.join(testRoot, userId, `${documentId}.txt`)), content);
  await localStorage.deleteOriginalFile(key);
  await localStorage.deleteOriginalFile(key);
  check("Local originals persist and delete idempotently", true);
  const seededUserId = "22222222-2222-2222-2222-222222222222";
  const seededUserKey = `${seededUserId}/${documentId}.txt`;
  await localStorage.uploadOriginalFile({
    key: seededUserKey,
    buffer: content,
    contentType: "text/plain"
  });
  assert.deepEqual(
    await readFile(path.join(testRoot, seededUserId, `${documentId}.txt`)),
    content
  );
  await localStorage.deleteOriginalFile(seededUserKey);
  check("Storage accepts structurally valid seeded user UUIDs", true);
  await assert.rejects(
    localStorage.uploadOriginalFile({
      key: "../outside.txt",
      buffer: content,
      contentType: "text/plain"
    }),
    /INVALID_VAULT_STORAGE_KEY/
  );
  check("Storage keys reject traversal paths", true);

  const sentCommands = [];
  const s3Storage = createStorageService({
    mode: "s3",
    bucket: "project-v-test",
    client: {
      async send(command) {
        sentCommands.push(command);
        return {};
      }
    }
  });
  await s3Storage.uploadOriginalFile({
    key,
    buffer: content,
    contentType: "text/plain"
  });
  await s3Storage.deleteOriginalFile(key);
  check(
    "S3 upload and delete send scoped AWS commands",
    sentCommands[0] instanceof PutObjectCommand &&
      sentCommands[0].input.Bucket === "project-v-test" &&
      sentCommands[0].input.Key === key &&
      sentCommands[0].input.Body.equals(content) &&
      sentCommands[1] instanceof DeleteObjectCommand &&
      sentCommands[1].input.Bucket === "project-v-test" &&
      sentCommands[1].input.Key === key
  );

  const encrypted = await encrypt("provider-secret", {
    userId,
    provider: "gemini"
  });
  assert.equal(encrypted.mode, "local");
  assert.equal(
    await decrypt(encrypted, { userId, provider: "gemini" }),
    "provider-secret"
  );
  await assert.rejects(
    decrypt(encrypted, { userId, provider: "groq" })
  );
  check("Local KMS encrypts with authenticated provider context", true);

  process.env.NODE_ENV = "production";
  process.env.AWS_KMS_KEY_ID = "arn:aws:kms:us-east-1:123456789012:key/test";
  process.env.AWS_REGION = "us-east-1";
  assert.equal(
    await decrypt(encrypted, { userId, provider: "gemini" }),
    "provider-secret"
  );
  check("Existing local ciphertext remains readable during KMS migration", true);
  process.env.LOCAL_KMS_KEY = "not-a-production-key";
  process.env.AWS_KMS_KEY_ID = "";
  assert.throws(() => getKmsMode(), /64-character LOCAL_KMS_KEY/);
  process.env.AWS_KMS_KEY_ID = "arn:aws:kms:us-east-1:123456789012:key/test";
  check("Production KMS requires a strict local key or AWS KMS key ID", getKmsMode() === "aws");
  process.env.STORAGE_MODE = "";
  assert.throws(
    () => getStorageMode(),
    /STORAGE_MODE must be explicitly configured in production/
  );
  check("Production storage mode must be explicit", true);

  process.env.NODE_ENV = "test";
  process.env.AWS_KMS_KEY_ID = "";
  process.env.STORAGE_MODE = "local";
  process.env.LOCAL_STORAGE_DIR = testRoot;
  const inserted = [];
  const mockDb = {
    async query(sql, params) {
      if (sql.includes("INSERT INTO document_memories")) {
        inserted.push({ sql, params });
        return {
          rows: [{
            id: randomUUID(),
            file_name: params[3],
            source_type: params[2],
            created_at: new Date()
          }]
        };
      }
      return { rows: [] };
    }
  };
  const ingested = await ingestDocument({
    buffer: Buffer.from("WCM-54 original-file parity"),
    fileName: "runbook.txt",
    userId,
    dbClient: mockDb
  });
  const insertedRow = inserted[0];
  assert.equal(ingested.storageMode, "local");
  assert.equal(insertedRow.params[7], ingested.documentId);
  assert.equal(insertedRow.params[8], "local");
  assert.equal(insertedRow.params[9], `${userId}/${ingested.documentId}.txt`);
  assert.equal(insertedRow.params[10], null);
  assert.deepEqual(
    await readFile(path.join(testRoot, userId, `${ingested.documentId}.txt`)),
    Buffer.from("WCM-54 original-file parity")
  );
  check("Ingestion stores the original alongside its vector chunks", true);

  const failingDb = {
    async query(sql) {
      if (sql.includes("INSERT INTO document_memories")) {
        throw new Error("mock database failure");
      }
      return { rows: [] };
    }
  };
  await assert.rejects(
    ingestDocument({
      buffer: Buffer.from("cleanup after database error"),
      fileName: "failure.txt",
      userId,
      dbClient: failingDb
    }),
    /mock database failure/
  );
  const remainingFiles = await readdir(path.join(testRoot, userId));
  check(
    "Database failure is propagated after upload compensation",
    remainingFiles.length === 1 &&
      remainingFiles[0] === `${ingested.documentId}.txt`
  );

  console.log(`SUCCESS: ${passed} WCM-54 storage tests passed`);
} finally {
  restoreEnv();
  await rm(testRoot, { recursive: true, force: true });
}
