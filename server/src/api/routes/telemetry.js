
import express from "express";
import { executeGuardedMock } from
  "../../services/modelExecutionGuard.js";
import {
  getDailyFailoverCount,
  getDailyModelUsage
} from "../../services/telemetryService.js";
import { getDailyQuotaSummary } from
  "../../services/quotaGuard.js";

export function createTelemetryRouter({
  loadDailyFailoverCount = getDailyFailoverCount,
  loadDailyModelUsage = getDailyModelUsage,
  loadDailyQuotaSummary = getDailyQuotaSummary
} = {}) {
  const router = express.Router();

  const trustedMock = async (prompt) => ({
    output: `MOCK RESPONSE: ${prompt}`,
    usage: {
      promptTokens: 120,
      completionTokens: 80,
      totalTokens: 200
    }
  });

  router.post("/mock", async (req, res) => {
    try {
      const userId = req.user?.sub;
      const { prompt } = req.body ?? {};

      if (
        typeof prompt !== "string" ||
        !prompt.trim() ||
        prompt.length > 5000
      ) {
        return res.status(400).json({
          error: "INVALID_PROMPT"
        });
      }

      const result = await executeGuardedMock({
        userId,
        prompt,
        estimatedTokens: 500,
        execute: trustedMock
      });

      if (result.status === "blocked") {
        return res.status(429).json({
          status: "blocked",
          reason: result.reason
        });
      }

      return res.status(200).json(result);
    } catch (error) {
      console.error("WCM-30 execution failed:", error.message);

      return res.status(500).json({
        error: "WCM30_EXECUTION_FAILED"
      });
    }
  });

  router.get("/summary", async (req, res, next) => {
    try {
      const userId = req.user?.sub;
      if (!userId) {
        return res.status(401).json({ error: "UNAUTHORIZED" });
      }

      const [models, dailyQuota, failoverCount] = await Promise.all([
        loadDailyModelUsage(userId),
        loadDailyQuotaSummary(userId),
        loadDailyFailoverCount(userId)
      ]);

      return res.json({
        date: new Date().toISOString().slice(0, 10),
        models,
        dailyQuota,
        failovers: { count: failoverCount }
      });
    } catch (error) {
      if (error.message === "USER_NOT_FOUND") {
        return res.status(404).json({ error: "USER_NOT_FOUND" });
      }
      return next(error);
    }
  });

  return router;
}

export default createTelemetryRouter();
