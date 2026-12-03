import express from "express";
import verifyToken from "../middlewares/auth.js";
import {
  saveApiKey,
  listApiKeys,
  deleteApiKey
} from "../../services/keyRingService.js";

const router = express.Router();

const PROVIDER_PARAM_REGEX = /^[a-z0-9_-]{2,32}$/i;
const MAX_API_KEY_LENGTH = 512;

// All Key Ring APIs require authentication
router.use(verifyToken);

function normalizeProviderParam(rawProvider) {
  if (typeof rawProvider !== "string") return null;
  const normalized = rawProvider.trim().toLowerCase();
  if (!PROVIDER_PARAM_REGEX.test(normalized)) return null;
  return normalized;
}

function handleError(error, res) {
  if (error.message === "INVALID_USER_ID") {
    return res.status(401).json({
      error: "Invalid user identity"
    });
  }

  if (
    error.message === "INVALID_PROVIDER" ||
    error.message === "INVALID_API_KEY"
  ) {
    return res.status(400).json({
      error: "Invalid request data"
    });
  }

  // Do not expose database or secret details
  return res.status(500).json({
    error: "Internal server error"
  });
}

// GET /api/keys
router.get("/", async (req, res) => {
  try {
    const providers = await listApiKeys(req.user.sub);

    if (providers === null) {
      return res.status(404).json({
        error: "User not found"
      });
    }

    return res.json({ providers });
  } catch (error) {
    return handleError(error, res);
  }
});

// PUT /api/keys/:provider
router.put("/:provider", async (req, res) => {
  try {
    const provider = normalizeProviderParam(req.params.provider);
    const { apiKey } = req.body || {};

    if (
      !provider ||
      typeof apiKey !== "string" ||
      !apiKey.trim() ||
      apiKey.length > MAX_API_KEY_LENGTH
    ) {
      return res.status(400).json({
        error: "Invalid request data"
      });
    }

    const saved = await saveApiKey(req.user.sub, provider, apiKey.trim());

    if (!saved) {
      return res.status(404).json({
        error: "User not found"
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

// DELETE /api/keys/:provider
router.delete("/:provider", async (req, res) => {
  try {
    const provider = normalizeProviderParam(req.params.provider);

    if (!provider) {
      return res.status(400).json({
        error: "Invalid request data"
      });
    }

    const deleted = await deleteApiKey(req.user.sub, provider);

    if (!deleted) {
      return res.status(404).json({
        error: "User not found"
      });
    }

    return res.json({ success: true });
  } catch (error) {
    return handleError(error, res);
  }
});

export default router;
