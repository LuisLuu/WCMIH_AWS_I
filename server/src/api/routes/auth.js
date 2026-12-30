import express from 'express';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import jwt from 'jsonwebtoken';

const scryptAsync = promisify(crypto.scrypt);
export const MAX_PASSWORD_LENGTH = 256;
import { pool } from '../../config/db.js';
import { logger } from '../../config/logger.js';
import verifyToken, { AUTH_COOKIE_NAME, getJwtSecret } from '../middlewares/auth.js';
import { createRateLimiter } from '../middlewares/rateLimit.js';

const OAUTH_STATE_COOKIE_NAME = 'oauth_state';
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const GITHUB_USER_AGENT = 'Project-V';

export const DB_UNAVAILABLE_USER_MESSAGE =
  "We can't reach our servers right now. Please try again in a moment.";

const DB_UNAVAILABLE_CODES = new Set([
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'ECONNRESET',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  '57P01',
  '57P02',
  '57P03',
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '08007',
  '08P01',
  '53300',
]);

const DB_UNAVAILABLE_MESSAGE_RE =
  /econnrefused|etimedout|timeout exceeded when trying to connect|connection terminated|cannot connect now|the database system is starting up|terminating connection due to administrator command|sorry, too many clients/i;

export function isDbUnavailableError(err) {
  if (!err || typeof err !== 'object') return false;
  const queue = [err];
  const visited = new Set();

  while (queue.length > 0 && visited.size < 10) {
    const current = queue.shift();
    if (!current || typeof current !== 'object' || visited.has(current)) continue;
    visited.add(current);

    const code = String(current.code ?? '').trim().toUpperCase();
    if (code && DB_UNAVAILABLE_CODES.has(code)) {
      return true;
    }

    const message = String(current.message ?? '');
    if (message && DB_UNAVAILABLE_MESSAGE_RE.test(message)) {
      return true;
    }

    if (current.cause) queue.push(current.cause);
    if (Array.isArray(current.errors)) {
      for (const nested of current.errors) {
        queue.push(nested);
      }
    }
  }

  return false;
}

const authRateLimit = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.AUTH_RATE_LIMIT_MAX || 30),
  message: 'Too many authentication attempts. Please try again later.',
});

const JWT_OPTIONS = {
  algorithm: 'HS256',
  issuer: 'project-v',
  audience: 'project-v-api',
  expiresIn: '24h',
};

export function resolveCookieSecure(env = process.env, { sameSite = null } = {}) {
  const explicit = String(env?.COOKIE_SECURE ?? '').trim().toLowerCase();
  if (explicit === 'true') return true;
  if (explicit === 'false') return false;

  if (typeof sameSite === 'string' && sameSite.trim().toLowerCase() === 'none') {
    return true;
  }

  const appUrl = String(env?.APP_URL || env?.CLIENT_URL || '').trim().toLowerCase();
  if (appUrl) {
    if (appUrl.startsWith('https://')) {
      return true;
    }
    if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(appUrl)) {
      return false;
    }
    if (appUrl.startsWith('http://')) {
      return false;
    }
  }

  return env?.NODE_ENV === 'production';
}

export function getAuthCookieOptions(env = process.env) {
  const sameSite = String(env?.COOKIE_SAMESITE || 'lax').trim().toLowerCase() || 'lax';
  const secure = resolveCookieSecure(env, { sameSite });

  return {
    httpOnly: true,
    secure,
    sameSite,
    path: '/',
    maxAge: 24 * 60 * 60 * 1000,
  };
}

export function getOAuthStateCookieOptions(env = process.env) {
  const secure = resolveCookieSecure(env);

  return {
    httpOnly: true,
    secure,
    sameSite: 'lax',
    path: '/',
    maxAge: OAUTH_STATE_TTL_MS,
  };
}

function clearOAuthStateCookie(res, env = process.env) {
  const { maxAge, ...clearOpts } = getOAuthStateCookieOptions(env);
  res.clearCookie(OAUTH_STATE_COOKIE_NAME, clearOpts);
}

function setAuthSessionCookie(res, user, env = process.env) {
  const token = signUserToken(user);
  res.cookie(AUTH_COOKIE_NAME, token, getAuthCookieOptions(env));
  return token;
}

function issueAuthSession(res, user, statusCode = 200, env = process.env) {
  const token = setAuthSessionCookie(res, user, env);

  const includeBodyToken =
    env.NODE_ENV !== 'production' ||
    env.ALLOW_BEARER_TOKEN_RESPONSE === 'true';

  return res.status(statusCode).json(
    includeBodyToken ? { token, user } : { user }
  );
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derivedKey}`;
}

async function hashPasswordAsync(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = (await scryptAsync(password, salt, 64)).toString('hex');
  return `${salt}:${derivedKey}`;
}

function parseStoredPasswordHash(storedHash) {
  if (
    !storedHash ||
    typeof storedHash !== 'string' ||
    storedHash.startsWith('oauth:') ||
    !storedHash.includes(':')
  ) {
    return null;
  }
  const parts = storedHash.split(':');
  if (parts.length !== 2) return null;
  const [salt, keyHex] = parts;
  if (!salt || !keyHex || keyHex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(keyHex)) {
    return null;
  }
  return { salt, keyBuffer: Buffer.from(keyHex, 'hex') };
}

export function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || password.length > MAX_PASSWORD_LENGTH) {
    return false;
  }
  const parsed = parseStoredPasswordHash(storedHash);
  if (!parsed) return false;
  const derivedBuffer = crypto.scryptSync(password, parsed.salt, 64);
  if (parsed.keyBuffer.length !== derivedBuffer.length) return false;
  return crypto.timingSafeEqual(parsed.keyBuffer, derivedBuffer);
}

async function verifyPasswordAsync(password, storedHash) {
  if (typeof password !== 'string' || password.length > MAX_PASSWORD_LENGTH) {
    return false;
  }
  const parsed = parseStoredPasswordHash(storedHash);
  if (!parsed) return false;
  const derivedBuffer = await scryptAsync(password, parsed.salt, 64);
  if (parsed.keyBuffer.length !== derivedBuffer.length) return false;
  return crypto.timingSafeEqual(parsed.keyBuffer, derivedBuffer);
}

function signUserToken(user) {
  return jwt.sign(
    {
      sub: user.id,
      email: user.email,
    },
    getJwtSecret(),
    JWT_OPTIONS
  );
}

function sanitizeUser(row) {
  return {
    id: row.id,
    email: row.email,
    daily_token_limit: row.daily_token_limit,
    created_at: row.created_at,
  };
}

function getCookieValue(cookieHeader, targetName) {
  if (!cookieHeader || typeof cookieHeader !== 'string') return null;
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

function timingSafeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function encodeOAuthStatePayload(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeOAuthStatePayload(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const json = Buffer.from(raw, 'base64url').toString('utf8');
    const parsed = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function getOAuthProviders(env = process.env) {
  const googleClientId = String(env.GOOGLE_CLIENT_ID || '').trim();
  const googleClientSecret = String(env.GOOGLE_CLIENT_SECRET || '').trim();
  const githubClientId = String(env.GITHUB_CLIENT_ID || '').trim();
  const githubClientSecret = String(env.GITHUB_CLIENT_SECRET || '').trim();

  return {
    google: Boolean(googleClientId && googleClientSecret),
    github: Boolean(githubClientId && githubClientSecret),
  };
}

function getClientUrl(env = process.env) {
  return String(env.CLIENT_URL || env.APP_URL || 'http://localhost:5174')
    .trim()
    .replace(/\/+$/, '');
}

function getOAuthCallbackBaseUrl(req, env = process.env) {
  const configured = String(env.OAUTH_CALLBACK_BASE_URL || '').trim();
  if (configured) {
    return configured.replace(/\/+$/, '');
  }
  const forwardedProto = req.headers['x-forwarded-proto'];
  const proto =
    (typeof forwardedProto === 'string' && forwardedProto.split(',')[0].trim()) ||
    req.protocol ||
    'http';
  const host = req.get('host');
  return `${proto}://${host}`;
}

function redirectWithAuthError(res, errorCode, env = process.env) {
  const clientUrl = getClientUrl(env);
  return res.redirect(302, `${clientUrl}/?authError=${encodeURIComponent(errorCode)}`);
}

async function upsertOAuthUser(db, verifiedEmail) {
  const normalizedEmail = String(verifiedEmail || '').trim().toLowerCase();
  if (!normalizedEmail || !normalizedEmail.includes('@')) {
    throw new Error('Invalid verified email');
  }

  const sentinelHash = `oauth:${crypto.randomBytes(32).toString('hex')}`;
  const result = await db.query(
    `INSERT INTO users (email, password_hash)
     VALUES ($1, $2)
     ON CONFLICT (email) DO UPDATE
       SET email = users.email
     RETURNING id, email, daily_token_limit, created_at`,
    [normalizedEmail, sentinelHash]
  );

  return sanitizeUser(result.rows[0]);
}

export function createAuthRouter({
  db = pool,
  fetchImpl = (...args) => globalThis.fetch(...args),
  env = process.env,
  rateLimiter = authRateLimit,
} = {}) {
  const router = express.Router();

  // GET /api/auth/providers
  router.get('/providers', (req, res) => {
    return res.json(getOAuthProviders(env));
  });

  // GET /api/auth/google
  router.get('/google', rateLimiter, (req, res) => {
    const providers = getOAuthProviders(env);
    if (!providers.google) {
      return res.status(503).json({ error: 'Google OAuth is not configured' });
    }

    const state = crypto.randomBytes(24).toString('base64url');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto
      .createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');

    const redirectUri = `${getOAuthCallbackBaseUrl(req, env)}/api/auth/google/callback`;
    const stateCookieValue = encodeOAuthStatePayload({
      provider: 'google',
      state,
      codeVerifier,
    });

    res.cookie(OAUTH_STATE_COOKIE_NAME, stateCookieValue, getOAuthStateCookieOptions(env));

    const params = new URLSearchParams({
      client_id: String(env.GOOGLE_CLIENT_ID).trim(),
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });

    return res.redirect(302, `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
  });

  // GET /api/auth/google/callback
  router.get('/google/callback', rateLimiter, async (req, res) => {
    const providers = getOAuthProviders(env);
    if (!providers.google) {
      return res.status(503).json({ error: 'Google OAuth is not configured' });
    }

    const rawCookie = getCookieValue(req.headers.cookie, OAUTH_STATE_COOKIE_NAME);
    clearOAuthStateCookie(res, env);

    const oauthError = typeof req.query.error === 'string' ? req.query.error : '';
    if (oauthError) {
      return redirectWithAuthError(
        res,
        oauthError === 'access_denied' ? 'oauth_cancelled' : 'oauth_failed',
        env
      );
    }

    const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
    const returnedState = typeof req.query.state === 'string' ? req.query.state : '';
    const cookiePayload = decodeOAuthStatePayload(rawCookie);

    if (
      !code ||
      !cookiePayload ||
      cookiePayload.provider !== 'google' ||
      !cookiePayload.codeVerifier ||
      !timingSafeStringEqual(cookiePayload.state, returnedState)
    ) {
      return redirectWithAuthError(res, 'oauth_state_mismatch', env);
    }

    try {
      const redirectUri = `${getOAuthCallbackBaseUrl(req, env)}/api/auth/google/callback`;
      const tokenBody = new URLSearchParams({
        code,
        client_id: String(env.GOOGLE_CLIENT_ID).trim(),
        client_secret: String(env.GOOGLE_CLIENT_SECRET).trim(),
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
        code_verifier: cookiePayload.codeVerifier,
      });

      const tokenRes = await fetchImpl('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: tokenBody.toString(),
      });

      const tokenData = await tokenRes.json().catch(() => null);
      if (!tokenRes.ok || !tokenData?.access_token) {
        (req.log || logger).error(
          { component: 'auth/google/callback', upstreamStatus: tokenRes.status },
          'Google OAuth token exchange failed'
        );
        return redirectWithAuthError(res, 'oauth_failed', env);
      }

      const profileRes = await fetchImpl('https://openidconnect.googleapis.com/v1/userinfo', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${tokenData.access_token}`,
          Accept: 'application/json',
        },
      });

      const profile = await profileRes.json().catch(() => null);
      if (!profileRes.ok || !profile) {
        (req.log || logger).error(
          { component: 'auth/google/callback', upstreamStatus: profileRes.status },
          'Google OAuth userinfo fetch failed'
        );
        return redirectWithAuthError(res, 'oauth_failed', env);
      }

      if (!profile.email || profile.email_verified !== true) {
        return redirectWithAuthError(res, 'oauth_email_unverified', env);
      }

      const normalizedEmail = String(profile.email).trim().toLowerCase();
      const user = await upsertOAuthUser(db, normalizedEmail);
      setAuthSessionCookie(res, user, env);
      return res.redirect(302, `${getClientUrl(env)}/`);
    } catch (err) {
      (req.log || logger).error({ component: 'auth/google/callback', err }, 'Google OAuth callback error');
      return redirectWithAuthError(res, 'oauth_failed', env);
    }
  });

  // GET /api/auth/github
  router.get('/github', rateLimiter, (req, res) => {
    const providers = getOAuthProviders(env);
    if (!providers.github) {
      return res.status(503).json({ error: 'GitHub OAuth is not configured' });
    }

    const state = crypto.randomBytes(24).toString('base64url');
    const redirectUri = `${getOAuthCallbackBaseUrl(req, env)}/api/auth/github/callback`;
    const stateCookieValue = encodeOAuthStatePayload({
      provider: 'github',
      state,
    });

    res.cookie(OAUTH_STATE_COOKIE_NAME, stateCookieValue, getOAuthStateCookieOptions(env));

    const params = new URLSearchParams({
      client_id: String(env.GITHUB_CLIENT_ID).trim(),
      redirect_uri: redirectUri,
      scope: 'read:user user:email',
      state,
    });

    return res.redirect(302, `https://github.com/login/oauth/authorize?${params.toString()}`);
  });

  // GET /api/auth/github/callback
  router.get('/github/callback', rateLimiter, async (req, res) => {
    const providers = getOAuthProviders(env);
    if (!providers.github) {
      return res.status(503).json({ error: 'GitHub OAuth is not configured' });
    }

    const rawCookie = getCookieValue(req.headers.cookie, OAUTH_STATE_COOKIE_NAME);
    clearOAuthStateCookie(res, env);

    const oauthError = typeof req.query.error === 'string' ? req.query.error : '';
    if (oauthError) {
      return redirectWithAuthError(
        res,
        oauthError === 'access_denied' ? 'oauth_cancelled' : 'oauth_failed',
        env
      );
    }

    const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
    const returnedState = typeof req.query.state === 'string' ? req.query.state : '';
    const cookiePayload = decodeOAuthStatePayload(rawCookie);

    if (
      !code ||
      !cookiePayload ||
      cookiePayload.provider !== 'github' ||
      !timingSafeStringEqual(cookiePayload.state, returnedState)
    ) {
      return redirectWithAuthError(res, 'oauth_state_mismatch', env);
    }

    try {
      const redirectUri = `${getOAuthCallbackBaseUrl(req, env)}/api/auth/github/callback`;
      const tokenRes = await fetchImpl('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': GITHUB_USER_AGENT,
        },
        body: JSON.stringify({
          client_id: String(env.GITHUB_CLIENT_ID).trim(),
          client_secret: String(env.GITHUB_CLIENT_SECRET).trim(),
          code,
          redirect_uri: redirectUri,
        }),
      });

      const tokenData = await tokenRes.json().catch(() => null);
      if (!tokenRes.ok || tokenData?.error || !tokenData?.access_token) {
        (req.log || logger).error(
          { component: 'auth/github/callback', upstreamStatus: tokenRes.status },
          'GitHub OAuth token exchange failed'
        );
        return redirectWithAuthError(res, 'oauth_failed', env);
      }

      const emailsRes = await fetchImpl('https://api.github.com/user/emails', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${tokenData.access_token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': GITHUB_USER_AGENT,
        },
      });

      const emails = await emailsRes.json().catch(() => null);
      if (!emailsRes.ok || !Array.isArray(emails)) {
        (req.log || logger).error(
          { component: 'auth/github/callback', upstreamStatus: emailsRes.status },
          'GitHub OAuth emails fetch failed'
        );
        return redirectWithAuthError(res, 'oauth_failed', env);
      }

      const verifiedEntry =
        emails.find((entry) => entry && entry.primary === true && entry.verified === true && entry.email) ||
        emails.find((entry) => entry && entry.verified === true && entry.email);

      if (!verifiedEntry) {
        return redirectWithAuthError(res, 'oauth_email_unverified', env);
      }

      const normalizedEmail = String(verifiedEntry.email).trim().toLowerCase();
      const user = await upsertOAuthUser(db, normalizedEmail);
      setAuthSessionCookie(res, user, env);
      return res.redirect(302, `${getClientUrl(env)}/`);
    } catch (err) {
      (req.log || logger).error({ component: 'auth/github/callback', err }, 'GitHub OAuth callback error');
      return redirectWithAuthError(res, 'oauth_failed', env);
    }
  });

  // POST /api/auth/register
  router.post('/register', rateLimiter, async (req, res) => {
    try {
      const email = String(req.body?.email || '').trim().toLowerCase();
      const password = String(req.body?.password || '');

      if (!email || !email.includes('@')) {
        return res.status(400).json({ error: 'Valid email is required' });
      }
      if (password.length < 6) {
        return res.status(400).json({ error: 'Password must be at least 6 characters' });
      }
      if (password.length > MAX_PASSWORD_LENGTH) {
        return res.status(400).json({
          error: `Password must not exceed ${MAX_PASSWORD_LENGTH} characters`,
        });
      }

      const existing = await db.query('SELECT id FROM users WHERE email = $1', [email]);
      if (existing.rows.length > 0) {
        return res.status(409).json({ error: 'Email is already registered' });
      }

      const passwordHash = await hashPasswordAsync(password);
      const result = await db.query(
        `INSERT INTO users (email, password_hash)
         VALUES ($1, $2)
         RETURNING id, email, daily_token_limit, created_at`,
        [email, passwordHash]
      );

      const user = sanitizeUser(result.rows[0]);
      return issueAuthSession(res, user, 201, env);
    } catch (err) {
      if (String(err?.code || '') === '23505') {
        return res.status(409).json({ error: 'Email is already registered' });
      }
      (req.log || logger).error({ component: 'auth/register', err }, 'User registration failed');
      if (isDbUnavailableError(err)) {
        return res.status(503).json({
          error: DB_UNAVAILABLE_USER_MESSAGE,
          code: 'SERVICE_UNAVAILABLE',
        });
      }
      return res.status(500).json({ error: 'Failed to register user' });
    }
  });

  // POST /api/auth/login
  router.post('/login', rateLimiter, async (req, res) => {
    try {
      const email = String(req.body?.email || '').trim().toLowerCase();
      const password = String(req.body?.password || '');

      if (!email || !password) {
        return res.status(400).json({ error: 'Email and password are required' });
      }
      if (password.length > MAX_PASSWORD_LENGTH) {
        return res.status(401).json({ error: 'Invalid email or password' });
      }

      const result = await db.query(
        `SELECT id, email, password_hash, daily_token_limit, created_at
         FROM users
         WHERE email = $1`,
        [email]
      );

      const row = result.rows[0];
      if (!row || !(await verifyPasswordAsync(password, row.password_hash))) {
        return res.status(401).json({ error: 'Invalid email or password' });
      }

      const user = sanitizeUser(row);
      return issueAuthSession(res, user, 200, env);
    } catch (err) {
      (req.log || logger).error({ component: 'auth/login', err }, 'User login failed');
      if (isDbUnavailableError(err)) {
        return res.status(503).json({
          error: DB_UNAVAILABLE_USER_MESSAGE,
          code: 'SERVICE_UNAVAILABLE',
        });
      }
      return res.status(500).json({ error: 'Failed to authenticate user' });
    }
  });

  // POST /api/auth/logout
  router.post('/logout', (req, res) => {
    const { maxAge, ...clearOpts } = getAuthCookieOptions(env);
    res.clearCookie(AUTH_COOKIE_NAME, clearOpts);
    return res.json({ message: 'Logged out' });
  });

  // GET /api/auth/me
  router.get('/me', verifyToken, async (req, res) => {
    try {
      const result = await db.query(
        `SELECT id, email, daily_token_limit, created_at
         FROM users
         WHERE id = $1`,
        [req.user.sub]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({ error: 'User not found' });
      }

      return res.json({ user: sanitizeUser(result.rows[0]) });
    } catch (err) {
      (req.log || logger).error({ component: 'auth/me', err }, 'Failed to load user profile');
      if (isDbUnavailableError(err)) {
        return res.status(503).json({
          error: DB_UNAVAILABLE_USER_MESSAGE,
          code: 'SERVICE_UNAVAILABLE',
        });
      }
      return res.status(500).json({ error: 'Failed to load user profile' });
    }
  });

  // POST /api/auth/demo-token (strictly disabled in production unless explicitly opted in)
  router.post('/demo-token', rateLimiter, async (req, res) => {
    const isDemoEnabled =
      env.NODE_ENV !== 'production' || env.ENABLE_DEMO_AUTH === 'true';

    if (!isDemoEnabled) {
      return res.status(403).json({ error: 'Demo login is disabled in production' });
    }

    try {
      const requestedEmail = String(req.body?.email || 'demo.user@wcmih.local')
        .trim()
        .toLowerCase();

      const allowedDemoAccounts = {
        'demo.user@wcmih.local': {
          id: '22222222-2222-2222-2222-222222222222',
          daily_token_limit: 50000,
        },
        'dev.lead@wcmih.local': {
          id: '11111111-1111-1111-1111-111111111111',
          daily_token_limit: 200000,
        },
      };

      const demoSpec = allowedDemoAccounts[requestedEmail];
      if (!demoSpec) {
        return res.status(400).json({ error: 'Unsupported demo account' });
      }

      const existingDemo = await db.query(
        `SELECT id, email, daily_token_limit, created_at
         FROM users
         WHERE email = $1`,
        [requestedEmail]
      );
      if (existingDemo.rows.length > 0) {
        const user = sanitizeUser(existingDemo.rows[0]);
        return issueAuthSession(res, user, 200, env);
      }

      // Generate a random non-guessable password hash instead of a hardcoded credential
      const randomDemoHash = await hashPasswordAsync(crypto.randomBytes(32).toString('hex'));
      const result = await db.query(
        `INSERT INTO users (id, email, password_hash, daily_token_limit)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (email) DO UPDATE
           SET password_hash = COALESCE(users.password_hash, EXCLUDED.password_hash)
         RETURNING id, email, daily_token_limit, created_at`,
        [demoSpec.id, requestedEmail, randomDemoHash, demoSpec.daily_token_limit]
      );

      const user = sanitizeUser(result.rows[0]);
      return issueAuthSession(res, user, 200, env);
    } catch (err) {
      (req.log || logger).error({ component: 'auth/demo-token', err }, 'Failed to issue demo token');
      if (isDbUnavailableError(err)) {
        return res.status(503).json({
          error: DB_UNAVAILABLE_USER_MESSAGE,
          code: 'SERVICE_UNAVAILABLE',
        });
      }
      return res.status(500).json({ error: 'Failed to issue demo token' });
    }
  });

  return router;
}

const router = createAuthRouter();

export default router;
