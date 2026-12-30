import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

import {
  createAuthRouter,
  getAuthCookieOptions,
  getOAuthStateCookieOptions,
  resolveCookieSecure,
} from '../src/api/routes/auth.js';
import { AUTH_COOKIE_NAME } from '../src/api/middlewares/auth.js';
import {
  buildAllowedOrigins,
  createCorsOptions,
  isOriginAllowed,
  normalizeOrigin,
} from '../src/config/proxyCors.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(serverRoot, '..');

const originalJwtSecret = process.env.JWT_SECRET;
process.env.JWT_SECRET = 'Wcm110SuperStrongJwtSecretKey_0123456789abcdef';

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const key = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${key}`;
}

function getSetCookies(res) {
  if (typeof res.headers.getSetCookie === 'function') {
    return res.headers.getSetCookie();
  }
  const single = res.headers.get('set-cookie');
  return single ? [single] : [];
}

function findCookie(setCookies, name) {
  return setCookies.find((header) => header.startsWith(`${name}=`)) || null;
}

async function withAuthServer(env, fn) {
  const passwordHash = hashPassword('LocalPass123!');
  const mockDb = {
    async query() {
      return {
        rows: [
          {
            id: '11111111-2222-3333-4444-555555555555',
            email: 'local.tester@example.com',
            password_hash: passwordHash,
            daily_token_limit: 50000,
            created_at: '2026-01-01T00:00:00.000Z',
          },
        ],
      };
    },
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api/auth',
    createAuthRouter({
      db: mockDb,
      env,
      rateLimiter: (_req, _res, next) => next(),
    })
  );

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

let passed = 0;
let total = 0;

async function test(name, fn) {
  total += 1;
  await fn();
  passed += 1;
  console.log(`PASS ${passed}: ${name}`);
}

try {
  // -------------------------------------------------------------------------
  // 1. COOKIE_SECURE derivation unit tests
  // -------------------------------------------------------------------------
  await test('resolveCookieSecure defaults to true for https:// APP_URL or CLIENT_URL', () => {
    assert.equal(
      resolveCookieSecure({ NODE_ENV: 'production', APP_URL: 'https://18-142-106-122.sslip.io' }),
      true
    );
    assert.equal(
      resolveCookieSecure({ NODE_ENV: 'development', APP_URL: 'https://app.example.com' }),
      true
    );
    assert.equal(
      resolveCookieSecure({ NODE_ENV: 'production', CLIENT_URL: 'https://app.example.com' }),
      true
    );
    assert.equal(
      resolveCookieSecure({ NODE_ENV: 'production', APP_URL: '  HTTPS://App.Example.com  ' }),
      true
    );
  });

  await test('resolveCookieSecure defaults to false for http://localhost and http://127.0.0.1 even in NODE_ENV=production', () => {
    for (const localUrl of [
      'http://localhost',
      'http://localhost:80',
      'http://localhost:8080',
      'http://localhost:5174/',
      'http://127.0.0.1',
      'http://127.0.0.1:8080',
    ]) {
      assert.equal(
        resolveCookieSecure({ NODE_ENV: 'production', APP_URL: localUrl }),
        false,
        `Expected secure=false for APP_URL=${localUrl}`
      );
      assert.equal(
        resolveCookieSecure({ NODE_ENV: 'production', CLIENT_URL: localUrl }),
        false,
        `Expected secure=false for CLIENT_URL=${localUrl}`
      );
    }
  });

  await test('resolveCookieSecure honors explicit COOKIE_SECURE=true|false overrides over APP_URL', () => {
    assert.equal(
      resolveCookieSecure({
        NODE_ENV: 'production',
        APP_URL: 'http://localhost',
        COOKIE_SECURE: 'true',
      }),
      true
    );
    assert.equal(
      resolveCookieSecure({
        NODE_ENV: 'production',
        APP_URL: 'https://18-142-106-122.sslip.io',
        COOKIE_SECURE: 'false',
      }),
      false
    );
    // Blank/whitespace COOKIE_SECURE falls through to URL derivation
    assert.equal(
      resolveCookieSecure({
        NODE_ENV: 'production',
        APP_URL: 'http://localhost',
        COOKIE_SECURE: '   ',
      }),
      false
    );
    assert.equal(
      resolveCookieSecure({
        NODE_ENV: 'production',
        APP_URL: 'https://app.example.com',
        COOKIE_SECURE: '',
      }),
      true
    );
  });

  await test('getAuthCookieOptions & getOAuthStateCookieOptions preserve httpOnly, sameSite, and fallback rules', () => {
    const localOpts = getAuthCookieOptions({
      NODE_ENV: 'production',
      APP_URL: 'http://localhost',
    });
    assert.equal(localOpts.httpOnly, true);
    assert.equal(localOpts.sameSite, 'lax');
    assert.equal(localOpts.secure, false);

    const prodOpts = getAuthCookieOptions({
      NODE_ENV: 'production',
      APP_URL: 'https://18-142-106-122.sslip.io',
    });
    assert.equal(prodOpts.httpOnly, true);
    assert.equal(prodOpts.sameSite, 'lax');
    assert.equal(prodOpts.secure, true);

    // SameSite=None requires Secure unless explicitly overridden
    const noneOpts = getAuthCookieOptions({
      NODE_ENV: 'development',
      APP_URL: 'http://localhost',
      COOKIE_SAMESITE: 'none',
    });
    assert.equal(noneOpts.sameSite, 'none');
    assert.equal(noneOpts.secure, true);

    // No URL set falls back to NODE_ENV === 'production'
    assert.equal(getAuthCookieOptions({ NODE_ENV: 'production' }).secure, true);
    assert.equal(getAuthCookieOptions({ NODE_ENV: 'development' }).secure, false);

    // OAuth state cookie follows the same derivation
    assert.equal(
      getOAuthStateCookieOptions({ NODE_ENV: 'production', APP_URL: 'http://localhost' }).secure,
      false
    );
    assert.equal(
      getOAuthStateCookieOptions({
        NODE_ENV: 'production',
        APP_URL: 'https://18-142-106-122.sslip.io',
      }).secure,
      true
    );
  });

  // -------------------------------------------------------------------------
  // 2. End-to-end Set-Cookie header checks on POST /api/auth/login
  // -------------------------------------------------------------------------
  await test('POST /api/auth/login emits HttpOnly non-Secure cookie for http://localhost and Secure cookie for https://', async () => {
    // Local standalone HTTP bundle (NODE_ENV=production + APP_URL=http://localhost)
    await withAuthServer(
      { NODE_ENV: 'production', APP_URL: 'http://localhost' },
      async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'local.tester@example.com',
            password: 'LocalPass123!',
          }),
        });
        assert.equal(res.status, 200);
        const cookie = findCookie(getSetCookies(res), AUTH_COOKIE_NAME);
        assert.ok(cookie, 'Auth cookie must be set');
        assert.match(cookie, /HttpOnly/i);
        assert.match(cookie, /SameSite=Lax/i);
        assert.equal(/;\s*Secure\b/i.test(cookie), false);
      }
    );

    // Production HTTPS (NODE_ENV=production + APP_URL=https://18-142-106-122.sslip.io)
    await withAuthServer(
      { NODE_ENV: 'production', APP_URL: 'https://18-142-106-122.sslip.io' },
      async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'local.tester@example.com',
            password: 'LocalPass123!',
          }),
        });
        assert.equal(res.status, 200);
        const cookie = findCookie(getSetCookies(res), AUTH_COOKIE_NAME);
        assert.ok(cookie, 'Auth cookie must be set');
        assert.match(cookie, /HttpOnly/i);
        assert.match(cookie, /SameSite=Lax/i);
        assert.match(cookie, /;\s*Secure\b/i);
      }
    );
  });

  // -------------------------------------------------------------------------
  // 3. CORS origin checks for APP_URL=http://localhost in production mode
  // -------------------------------------------------------------------------
  await test('CORS allows http://localhost configured via APP_URL in NODE_ENV=production and strips default :80/:443 ports', () => {
    assert.equal(normalizeOrigin('http://localhost:80/'), 'http://localhost');
    assert.equal(normalizeOrigin('https://18-142-106-122.sslip.io:443/'), 'https://18-142-106-122.sslip.io');
    assert.equal(normalizeOrigin('http://localhost:8080/'), 'http://localhost:8080');

    const origins = buildAllowedOrigins({
      NODE_ENV: 'production',
      APP_URL: 'http://localhost',
    });
    assert.deepEqual(origins, ['http://localhost']);
    assert.equal(isOriginAllowed('http://localhost', origins), true);
    assert.equal(isOriginAllowed('http://localhost:80', origins), true);
    assert.equal(isOriginAllowed('http://localhost:5174', origins), false);
    assert.equal(isOriginAllowed('https://evil.example.com', origins), false);

    const corsOptions = createCorsOptions({
      NODE_ENV: 'production',
      APP_URL: 'http://localhost',
    });
    let allowedResult = null;
    corsOptions.origin('http://localhost', (err, ok) => {
      allowedResult = { err, ok };
    });
    assert.equal(allowedResult.err, null);
    assert.equal(allowedResult.ok, true);

    let blockedResult = null;
    corsOptions.origin('https://evil.example.com', (err, ok) => {
      blockedResult = { err, ok };
    });
    assert.equal(blockedResult.err?.message, 'CORS_NOT_ALLOWED');
  });

  // -------------------------------------------------------------------------
  // 4. Release bundle config & docs audit
  // -------------------------------------------------------------------------
  await test('Caddyfile, .env.prod.example, docker-compose.release.yml, and README document local HTTP vs production HTTPS cleanly', () => {
    const caddyfile = fs.readFileSync(path.join(repoRoot, 'Caddyfile'), 'utf8');
    assert.match(caddyfile, /^\{\$APP_DOMAIN::80\}\s*\{/);

    const envExample = fs.readFileSync(path.join(repoRoot, '.env.prod.example'), 'utf8');
    assert.match(envExample, /^APP_URL=/m);
    assert.match(envExample, /^COOKIE_SECURE=\s*$/m);
    assert.match(envExample, /APP_DOMAIN=:80/);
    assert.match(envExample, /http:\/\/localhost/);

    const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
    assert.match(readme, /APP_DOMAIN=:80/);
    assert.match(readme, /APP_URL=http:\/\/localhost/);
    assert.match(readme, /sslip\.io/);
    assert.match(readme, /docker-compose\.release\.yml/);
  });

  console.log(`\nSUCCESS: ${passed}/${total} WCM-110 localhost compatibility tests passed`);
} catch (error) {
  console.error('FAIL:', error);
  process.exitCode = 1;
} finally {
  if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalJwtSecret;
}
