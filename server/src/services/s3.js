import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  DeleteObjectCommand,
  PutObjectCommand,
  S3Client
} from "@aws-sdk/client-s3";

const STORAGE_MODES = new Set(["local", "s3"]);
const DOCUMENT_KEY_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:pdf|txt|md)$/i;

let s3Client;

export function getStorageMode(value = process.env.STORAGE_MODE) {
  if (
    process.env.NODE_ENV === "production" &&
    (typeof value !== "string" || !value.trim())
  ) {
    throw new Error("STORAGE_MODE must be explicitly configured in production");
  }
  const mode = value?.trim().toLowerCase() || "local";
  if (!STORAGE_MODES.has(mode)) {
    throw new Error("STORAGE_MODE must be either local or s3");
  }
  return mode;
}

function validateStorageKey(key) {
  if (typeof key !== "string" || !DOCUMENT_KEY_PATTERN.test(key)) {
    throw new Error("INVALID_VAULT_STORAGE_KEY");
  }
}

function getS3Client() {
  if (!s3Client) {
    const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION;
    if (!region) {
      throw new Error("AWS_REGION is required when STORAGE_MODE=s3");
    }
    s3Client = new S3Client({ region });
  }
  return s3Client;
}

export function createStorageService({
  mode = getStorageMode(),
  bucket = process.env.S3_BUCKET,
  client,
  localRoot = process.env.LOCAL_STORAGE_DIR ||
    path.resolve(process.cwd(), "storage")
} = {}) {
  if (!STORAGE_MODES.has(mode)) {
    throw new Error("STORAGE_MODE must be either local or s3");
  }
  if (mode === "s3" && (!bucket || !bucket.trim())) {
    throw new Error("S3_BUCKET is required when STORAGE_MODE=s3");
  }

  const root = path.resolve(localRoot);
  const objectClient = mode === "s3" ? client || getS3Client() : null;

  function resolveLocalPath(key) {
    validateStorageKey(key);
    const target = path.resolve(root, ...key.split("/"));
    if (!target.startsWith(`${root}${path.sep}`)) {
      throw new Error("INVALID_VAULT_STORAGE_KEY");
    }
    return target;
  }

  return {
    async uploadOriginalFile({ key, buffer, contentType }) {
      validateStorageKey(key);
      if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw new Error("INVALID_VAULT_FILE_BUFFER");
      }

      if (mode === "s3") {
        await objectClient.send(new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: buffer,
          ContentType: contentType || "application/octet-stream"
        }));
      } else {
        const target = resolveLocalPath(key);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, buffer, { flag: "wx" });
      }

      return { mode, key };
    },

    async deleteOriginalFile(key) {
      validateStorageKey(key);
      if (mode === "s3") {
        await objectClient.send(new DeleteObjectCommand({
          Bucket: bucket,
          Key: key
        }));
      } else {
        await rm(resolveLocalPath(key), { force: true });
      }
    }
  };
}

export async function uploadOriginalFile(options) {
  return createStorageService().uploadOriginalFile(options);
}

export async function deleteOriginalFile(key, mode = getStorageMode()) {
  return createStorageService({ mode }).deleteOriginalFile(key);
}