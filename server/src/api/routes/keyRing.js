import express from "express";
import { logger } from "../../config/logger.js";
import verifyToken from "../middlewares/auth.js";
import { createRateLimiter } from "../middlewares/rateLimit.js";
import {
  KeyRingError,
  computeEmbeddingKeyReadiness,
  computeKeyReadiness,
  deleteApiKey,
  deleteProviderAndAliases,
  isValidUserId,
  listApiKeys,
  normalizeProvider,
  rotateApiKey,
  saveApiKey,
  validateApiKey
} from "../../services/keyRingService.js";

function requireAuthenticatedUserId(req) {
  const userId = req.user?.sub;
  if (!isValidUserId(userId)) {
    throw new KeyRingError("INVALID_USER_ID");
  }
  return userId;
}

function extractValidatedApiKeyPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new KeyRingError("INVALID_REQUEST_BODY");
  }

  const proto = Object.getPrototypeOf(body);
  if (proto !== Object.prototype && proto !== null) {
    throw new KeyRingError("INVALID_REQUEST_BODY");
  }

  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== "apiKey") {
    throw new KeyRingError("INVALID_REQUEST_BODY");
  }

  return validateApiKey(body.apiKey);
}

function handleError(error, res) {
  const code =
    (error instanceof KeyRingError ? error.code : null) ||
    (typeof error?.code === "string" ? error.code : null) ||
    (typeof error?.message === "string" ? error.message : null);

  switch (code) {
    case "INVALID_USER_ID":
      return res.status(401).json({
        error: "Invalid user identity",
        code: "INVALID_USER_IDENTITY"
      });
    case "INVALID_PROVIDER":
      return res.status(400).json({
        error: "Unsupported or invalid provider",
        code: "INVALID_PROVIDER"
      });
    case "INVALID_API_KEY":
      return res.status(400).json({
        error: "Invalid API key format",
        code: "INVALID_API_KEY"
      });
    case "INVALID_REQUEST_BODY":
      return res.status(400).json({
        error: "Invalid request payload",
        code: "INVALID_REQUEST_BODY"
      });
    case "KEY_ENCRYPTION_FAILED":
      logger.error(
        { component: "keyRing", code: "KEY_ENCRYPTION_FAILED" },
        "Key operation failed"
      );
      return res.status(503).json({
        error: "Key encryption service unavailable",
        code: "KEY_ENCRYPTION_FAILED"
      });
    case "KEY_DECRYPTION_FAILED":
      logger.error(
        { component: "keyRing", code: "KEY_DECRYPTION_FAILED" },
        "Key operation failed"
      );
      return res.status(500).json({
        error: "Key operation failed",
        code: "KEY_DECRYPTION_FAILED"
      });
    default:
      // Never log or expose database details, plaintext secrets, or stack traces
      logger.error(
        { component: "keyRing", code: "KEYRING_INTERNAL_ERROR" },
        "Key operation failed"
      );
      return res.status(500).json({
        error: "Internal server error",
        code: "KEYRING_INTERNAL_ERROR"
      });
  }
}

export function createKeyRingRouter({
  authMiddleware = verifyToken,
  mutationRateLimiter,
  service,
  env = process.env
} = {}) {
  const router = express.Router();
  const svc = service || {
    saveApiKey,
    rotateApiKey,
    listApiKeys,
    deleteApiKey,
    deleteProviderAndAliases
  };
  const limitMutations =
    mutationRateLimiter ||
    createRateLimiter({
      windowMs: 15 * 60 * 1000,
      max: Number(process.env.KEYRING_RATE_LIMIT_MAX || 60),
      message: "Too many key management requests. Please try again later."
    });

  // Never allow proxies or browsers to cache key-ring responses
  router.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");
    next();
  });

  // Defense-in-depth: all Key Ring APIs require JWT authentication
  router.use(authMiddleware);

  // GET /api/keys/status
  router.get("/status", async (req, res) => {
    try {
      const userId = requireAuthenticatedUserId(req);
      const providers = await svc.listApiKeys(userId);

      if (providers === null) {
        return res.status(404).json({
          error: "User not found",
          code: "USER_NOT_FOUND"
        });
      }

      return res.json(computeKeyReadiness(providers, env));
    } catch (error) {
      return handleError(error, res);
    }
  });

  // GET /api/keys/embedding-status
  router.get("/embedding-status", async (req, res) => {
    try {
      const userId = requireAuthenticatedUserId(req);
      const providers = await svc.listApiKeys(userId);

      if (providers === null) {
        return res.status(404).json({
          error: "User not found",
          code: "USER_NOT_FOUND"
        });
      }

      return res.json(computeEmbeddingKeyReadiness(providers, env));
    } catch (error) {
      return handleError(error, res);
    }
  });

  // GET /api/keys
  router.get("/", async (req, res) => {
    try {
      const userId = requireAuthenticatedUserId(req);
      const providers = await svc.listApiKeys(userId);

      if (providers === null) {
        return res.status(404).json({
          error: "User not found",
          code: "USER_NOT_FOUND"
        });
      }

      return res.json({ providers });
    } catch (error) {
      return handleError(error, res);
    }
  });

  // PUT /api/keys/:provider
  router.put("/:provider", limitMutations, async (req, res) => {
    try {
      const userId = requireAuthenticatedUserId(req);
      const provider = normalizeProvider(req.params.provider);
      const apiKey = extractValidatedApiKeyPayload(req.body);

      const saved = await svc.saveApiKey(userId, provider, apiKey);

      if (!saved) {
        return res.status(404).json({
          error: "User not found",
          code: "USER_NOT_FOUND"
        });
      }

      return res.json({
        success: true,
        provider
      });
    } catch (error) {
      return handleError(error, res);
    }
  });

  // POST /api/keys/:provider/rotate
  router.post("/:provider/rotate", limitMutations, async (req, res) => {
    try {
      const userId = requireAuthenticatedUserId(req);
      const provider = normalizeProvider(req.params.provider);
      const apiKey = extractValidatedApiKeyPayload(req.body);

      const rotated = await svc.rotateApiKey(userId, provider, apiKey);

      if (!rotated) {
        return res.status(404).json({
          error: "Key not found",
          code: "KEY_NOT_FOUND"
        });
      }

      return res.json({
        success: true,
        provider,
        rotated: true
      });
    } catch (error) {
      return handleError(error, res);
    }
  });

  // DELETE /api/keys/:provider
  router.delete("/:provider", limitMutations, async (req, res) => {
    try {
      const userId = requireAuthenticatedUserId(req);
      const provider = normalizeProvider(req.params.provider);
      const includeAliases =
        String(req.query?.includeAliases || "").trim().toLowerCase() === "true";

      const deleted =
        includeAliases && typeof svc.deleteProviderAndAliases === "function"
          ? await svc.deleteProviderAndAliases(userId, provider)
          : await svc.deleteApiKey(userId, provider);

      if (!deleted) {
        return res.status(404).json({
          error: "User not found",
          code: "USER_NOT_FOUND"
        });
      }

      return res.json({
        success: true,
        provider
      });
    } catch (error) {
      return handleError(error, res);
    }
  });

  return router;
}

export default createKeyRingRouter();
