import jwt from 'jsonwebtoken';
import { logger } from '../../config/logger.js';

export const AUTH_COOKIE_NAME = 'pv_token';

const WEAK_SECRETS = new Set([
  'secret',
  'changeme',
  'jwt_secret',
  'your-secret-key',
  'dev-secret',
  'supersecret',
  'password',
  'local-dev-jwt-secret-key-change-in-prod',
]);

let warnedWeakDevSecret = false;

export function getJwtSecret() {
  const raw = process.env.JWT_SECRET;
  const secret = typeof raw === 'string' ? raw.trim() : '';

  if (!secret) {
    throw new Error('JWT_SECRET environment variable is required');
  }

  const isProd = process.env.NODE_ENV === 'production';
  const normalizedSecret = secret.toLowerCase();

const isWeak =
  secret.length < 32 ||
  WEAK_SECRETS.has(normalizedSecret) ||
  normalizedSecret.startsWith('local-dev-');

  if (isProd && isWeak) {
    throw new Error(
      'JWT_SECRET must be a non-default secret of at least 32 characters in production'
    );
  }

  if (!isProd && isWeak && !warnedWeakDevSecret) {
    warnedWeakDevSecret = true;
    logger.warn(
      { component: 'auth' },
      'JWT_SECRET is shorter than 32 characters or uses a common placeholder. Rotate it before production.'
    );
  }

  return secret;
}

function getCookieValue(cookieHeader, targetName) {
  if (!cookieHeader) return null;
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    const name = pair.slice(0, idx).trim();
    if (name === targetName) {
      const rawValue = pair.slice(idx + 1).trim();
      try {
        return decodeURIComponent(rawValue);
      } catch {
        return rawValue;
      }
    }
  }
  return null;
}

function verifyToken(req, res, next) {
  let secret;
  try {
    secret = getJwtSecret();
  } catch (err) {
    (req.log || logger).error({ component: 'auth', err }, 'Authentication configuration error');
    return res.status(500).json({ error: 'Authentication service misconfigured' });
  }

  const cookieToken = getCookieValue(req.headers.cookie, AUTH_COOKIE_NAME);
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader?.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : null;

  const token = cookieToken || bearerToken;

  if (!token) {
    return res.status(401).json({ error: 'Token required' });
  }

  try {
    const decoded = jwt.verify(token, secret, {
      algorithms: ['HS256'],
      issuer: 'project-v',
      audience: 'project-v-api',
    });

    if (!decoded.sub) {
      return res.status(401).json({ error: 'Invalid token' });
    }

    req.user = { sub: decoded.sub };
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

export default verifyToken;
