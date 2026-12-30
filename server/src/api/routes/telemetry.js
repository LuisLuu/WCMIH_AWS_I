import { pool } from "../../config/db.js";
import { logger } from "../../config/logger.js";
import express from "express";
import { getTelemetrySummary } from "../../services/telemetrySummaryService.js";

const router = express.Router();

// WCM-56: Live telemetry summary
// Authentication is enforced by the parent route.

router.get("/summary", async (req, res) => {
  try {
    const userId = req.user?.sub;

    if (!userId) {
      return res.status(401).json({
        error: "UNAUTHORIZED"
      });
    }

   const summary = await getTelemetrySummary(userId, pool);

    return res.status(200).json(summary);
  } catch (error) {
    (req.log || logger).error(
      { component: "telemetry", code: "TELEMETRY_SUMMARY_FAILED" },
      "Telemetry summary failed"
    );

    return res.status(500).json({
      error: "TELEMETRY_SUMMARY_FAILED"
    });
  }
});

export default router;
