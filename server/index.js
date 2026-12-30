import 'dotenv/config';
import sessionsRouter from './src/api/routes/sessions.js';
import telemetryRouter from "./src/api/routes/telemetry.js";
import express from 'express';
import authRouter from './src/api/routes/auth.js';
import actionsRouter from './src/api/routes/actions.js';
import streamRouter from './src/api/routes/stream.js';
import cors from 'cors';
import verifyToken from './src/api/middlewares/auth.js';
import wcm30Router from './src/api/routes/wcm30.js';
import keyRingRouter from './src/api/routes/keyRing.js';
import vaultRouter from './src/api/routes/vault.js';
import { isRecoverableStreamRejection } from './src/services/modelExecutionGuard.js';
import { getStreamErrorDiagnostics } from './src/streaming/streamErrorFormatter.js';
import { createCorsOptions } from './src/config/proxyCors.js';
import { mapUserFacingError } from './src/services/userFacingErrors.js';
import { createHttpLogger, logger } from './src/config/logger.js';
const app = express();
// WCM-92: Trust single reverse-proxy hop (Caddy) so req.ip and req.protocol work accurately behind TLS termination
app.set('trust proxy', 1);
const PORT = Number(process.env.PORT || 3001);
const CLIENT_URL = process.env.CLIENT_URL || process.env.APP_URL;

if (!CLIENT_URL || !process.env.JWT_SECRET) {
  throw new Error('Missing CLIENT_URL (or APP_URL) or JWT_SECRET');
}

app.use(createHttpLogger(logger));
app.use(cors(createCorsOptions(process.env)));

app.use(express.json({ limit: '100kb' }));

// WCM-30: authenticated local mock execution
app.use('/api/wcm30', verifyToken, wcm30Router);

// WCM-43: Auth & 1-Click Demo Login API
app.use('/api/auth', authRouter);

// Health check
app.get('/api/health', (req, res) => {
  res.json({
    status: 'OK',
    message: 'Project V API is running',
  });
});

// Protected test endpoint
app.get('/api/protected', verifyToken, (req, res) => {
  res.json({
    message: 'Authorized',
    userId: req.user.sub,
  });
});

// WCM-28 / WCM-35: Single JWT-protected actions mount (duplicate removed)
app.use('/api/chat/actions', verifyToken, actionsRouter);

// WCM-31: JWT-protected SSE streaming and cancellation
app.use('/api/sessions', verifyToken, sessionsRouter);
app.use('/api/chat', verifyToken, streamRouter);

// WCM-56: Authenticated telemetry summary
app.use('/api/telemetry', verifyToken, telemetryRouter);


// WCM-29 / WCM-73: JWT-protected Key Ring API (defense-in-depth with router-level auth)
app.use('/api/keys', verifyToken, keyRingRouter);

// WCM-45: Live Knowledge Vault Ingestion Pipeline
app.use('/api/vault', verifyToken, vaultRouter);

// Global JSON error handler (Express 5)
app.use((err, req, res, next) => {
  if (res.headersSent) {
    if (!res.destroyed && !res.writableEnded) {
      res.end();
    }
    return;
  }
  if (err?.message === 'CORS_NOT_ALLOWED') {
    return res.status(403).json({ error: 'Origin not allowed' });
  }
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON payload' });
  }
  const mappedUserError = mapUserFacingError(err);
  if (mappedUserError) {
    return res.status(mappedUserError.status).json(mappedUserError.body);
  }
  (req.log || logger).error({ component: 'server', reqId: req.id, err }, 'Unhandled Express error');
  const status = Number(err?.status || err?.statusCode || 500);
  return res.status(status).json({
    error: status >= 500 ? 'Internal server error' : err.message,
  });
});

// WCM-72: Prevent transient upstream SSE stream / abort rejections (e.g.
// @google/generative-ai orphaned teed stream promises) from crashing node --watch,
// without swallowing genuine programming bugs.
process.on('unhandledRejection', (reason) => {
  if (isRecoverableStreamRejection(reason)) {
    logger.warn(
      {
        component: 'server/stream-rejection',
        cause: getStreamErrorDiagnostics(reason),
      },
      'Ignored transient stream/abort rejection'
    );
    return;
  }

  logger.fatal({ component: 'server/fatal', err: reason }, 'Unhandled promise rejection');
  setImmediate(() => {
    throw reason instanceof Error ? reason : new Error(String(reason));
  });
});

app.listen(PORT, () => {
  logger.info({ component: 'server', port: PORT }, `Server running on http://localhost:${PORT}`);
});