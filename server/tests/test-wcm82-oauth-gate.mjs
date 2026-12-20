import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import { createAuthRouter, verifyPassword } from '../src/api/routes/auth.js';
import { AUTH_COOKIE_NAME } from '../src/api/middlewares/auth.js';

const TEST_JWT_SECRET = 'test-wcm82-oauth-jwt-secret-key-32-chars-min';
process.env.JWT_SECRET = TEST_JWT_SECRET;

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

function extractCookiePair(cookieHeader) {
  assert.ok(cookieHeader, 'Expected Set-Cookie header to be present');
  return cookieHeader.split(';')[0];
}

function createMockJsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
  };
}

async function withServer(router, fn) {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', router);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

const noopRateLimit = (_req, _res, next) => next();

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test('GET /api/auth/providers reflects configured vs missing env vars', async () => {
  // 1. None configured
  await withServer(
    createAuthRouter({ env: {}, rateLimiter: noopRateLimit }),
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/auth/providers`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { google: false, github: false });
    }
  );

  // 2. Partial Google (missing secret) + full GitHub
  await withServer(
    createAuthRouter({
      env: {
        GOOGLE_CLIENT_ID: 'google-id-only',
        GITHUB_CLIENT_ID: 'gh-id',
        GITHUB_CLIENT_SECRET: 'gh-secret',
      },
      rateLimiter: noopRateLimit,
    }),
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/auth/providers`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { google: false, github: true });
    }
  );

  // 3. Both configured
  await withServer(
    createAuthRouter({
      env: {
        GOOGLE_CLIENT_ID: 'g-id',
        GOOGLE_CLIENT_SECRET: 'g-secret',
        GITHUB_CLIENT_ID: 'gh-id',
        GITHUB_CLIENT_SECRET: 'gh-secret',
      },
      rateLimiter: noopRateLimit,
    }),
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/auth/providers`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { google: true, github: true });
    }
  );
});

test('Unconfigured OAuth start routes return 503', async () => {
  await withServer(
    createAuthRouter({ env: {}, rateLimiter: noopRateLimit }),
    async (baseUrl) => {
      const googleRes = await fetch(`${baseUrl}/api/auth/google`, {
        redirect: 'manual',
      });
      assert.equal(googleRes.status, 503);
      const googleBody = await googleRes.json();
      assert.match(googleBody.error, /not configured/i);

      const githubRes = await fetch(`${baseUrl}/api/auth/github`, {
        redirect: 'manual',
      });
      assert.equal(githubRes.status, 503);
      const githubBody = await githubRes.json();
      assert.match(githubBody.error, /not configured/i);
    }
  );
});

test('Configured /api/auth/google and /api/auth/github set HttpOnly SameSite=Lax state cookie and redirect', async () => {
  const env = {
    GOOGLE_CLIENT_ID: 'google-client-123',
    GOOGLE_CLIENT_SECRET: 'google-secret-456',
    GITHUB_CLIENT_ID: 'github-client-789',
    GITHUB_CLIENT_SECRET: 'github-secret-012',
    OAUTH_CALLBACK_BASE_URL: 'https://api.projectv.test',
  };

  await withServer(
    createAuthRouter({ env, rateLimiter: noopRateLimit }),
    async (baseUrl) => {
      // Google start
      const googleRes = await fetch(`${baseUrl}/api/auth/google`, {
        redirect: 'manual',
      });
      assert.equal(googleRes.status, 302);
      const googleLocation = new URL(googleRes.headers.get('location'));
      assert.equal(
        `${googleLocation.origin}${googleLocation.pathname}`,
        'https://accounts.google.com/o/oauth2/v2/auth'
      );
      assert.equal(googleLocation.searchParams.get('client_id'), 'google-client-123');
      assert.equal(
        googleLocation.searchParams.get('redirect_uri'),
        'https://api.projectv.test/api/auth/google/callback'
      );
      assert.equal(googleLocation.searchParams.get('response_type'), 'code');
      assert.equal(googleLocation.searchParams.get('code_challenge_method'), 'S256');
      assert.ok(googleLocation.searchParams.get('code_challenge'));
      assert.ok(googleLocation.searchParams.get('state'));

      const googleStateCookie = findCookie(getSetCookies(googleRes), 'oauth_state');
      assert.ok(googleStateCookie, 'Google start must set oauth_state cookie');
      assert.match(googleStateCookie, /HttpOnly/i);
      assert.match(googleStateCookie, /SameSite=Lax/i);

      // GitHub start
      const githubRes = await fetch(`${baseUrl}/api/auth/github`, {
        redirect: 'manual',
      });
      assert.equal(githubRes.status, 302);
      const githubLocation = new URL(githubRes.headers.get('location'));
      assert.equal(
        `${githubLocation.origin}${githubLocation.pathname}`,
        'https://github.com/login/oauth/authorize'
      );
      assert.equal(githubLocation.searchParams.get('client_id'), 'github-client-789');
      assert.equal(
        githubLocation.searchParams.get('redirect_uri'),
        'https://api.projectv.test/api/auth/github/callback'
      );
      assert.ok(githubLocation.searchParams.get('state'));

      const githubStateCookie = findCookie(getSetCookies(githubRes), 'oauth_state');
      assert.ok(githubStateCookie, 'GitHub start must set oauth_state cookie');
      assert.match(githubStateCookie, /HttpOnly/i);
      assert.match(githubStateCookie, /SameSite=Lax/i);
    }
  );
});

test('OAuth callbacks reject missing/mismatched CSRF state and handle cancellation', async () => {
  const env = {
    GOOGLE_CLIENT_ID: 'g-id',
    GOOGLE_CLIENT_SECRET: 'g-secret',
    GITHUB_CLIENT_ID: 'gh-id',
    GITHUB_CLIENT_SECRET: 'gh-secret',
    CLIENT_URL: 'http://localhost:5174',
  };

  await withServer(
    createAuthRouter({ env, rateLimiter: noopRateLimit }),
    async (baseUrl) => {
      // Missing cookie on Google callback
      const missingRes = await fetch(
        `${baseUrl}/api/auth/google/callback?code=abc&state=xyz`,
        { redirect: 'manual' }
      );
      assert.equal(missingRes.status, 302);
      assert.equal(
        missingRes.headers.get('location'),
        'http://localhost:5174/?authError=oauth_state_mismatch'
      );
      const clearedCookie = findCookie(getSetCookies(missingRes), 'oauth_state');
      assert.ok(clearedCookie, 'oauth_state should be cleared on callback');
      assert.match(clearedCookie, /SameSite=Lax/i);
      assert.match(clearedCookie, /HttpOnly/i);
      assert.equal(findCookie(getSetCookies(missingRes), AUTH_COOKIE_NAME), null);

      // Mismatched state on GitHub callback
      const startRes = await fetch(`${baseUrl}/api/auth/github`, {
        redirect: 'manual',
      });
      const cookiePair = extractCookiePair(
        findCookie(getSetCookies(startRes), 'oauth_state')
      );

      const mismatchRes = await fetch(
        `${baseUrl}/api/auth/github/callback?code=abc&state=wrong-state`,
        {
          redirect: 'manual',
          headers: { Cookie: cookiePair },
        }
      );
      assert.equal(mismatchRes.status, 302);
      assert.equal(
        mismatchRes.headers.get('location'),
        'http://localhost:5174/?authError=oauth_state_mismatch'
      );
      assert.equal(findCookie(getSetCookies(mismatchRes), AUTH_COOKIE_NAME), null);

      // User cancelled at provider
      const cancelRes = await fetch(
        `${baseUrl}/api/auth/google/callback?error=access_denied`,
        { redirect: 'manual' }
      );
      assert.equal(cancelRes.status, 302);
      assert.equal(
        cancelRes.headers.get('location'),
        'http://localhost:5174/?authError=oauth_cancelled'
      );
    }
  );
});

test('Google callback with valid state + PKCE upserts normalized email and sets HttpOnly session cookie', async () => {
  const env = {
    GOOGLE_CLIENT_ID: 'g-id',
    GOOGLE_CLIENT_SECRET: 'g-secret',
    CLIENT_URL: 'http://localhost:5174',
  };

  const dbCalls = [];
  const mockDb = {
    async query(sql, params) {
      dbCalls.push({ sql, params });
      return {
        rows: [
          {
            id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
            email: params[0],
            daily_token_limit: 50000,
            created_at: '2026-01-01T00:00:00.000Z',
          },
        ],
      };
    },
  };

  let capturedCodeVerifier = null;
  const mockFetch = async (url, options = {}) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      const form = new URLSearchParams(options.body);
      assert.equal(form.get('code'), 'google-auth-code');
      assert.equal(form.get('client_id'), 'g-id');
      assert.equal(form.get('client_secret'), 'g-secret');
      assert.equal(form.get('grant_type'), 'authorization_code');
      capturedCodeVerifier = form.get('code_verifier');
      assert.ok(capturedCodeVerifier, 'PKCE code_verifier must be sent to Google token endpoint');
      return createMockJsonResponse({ access_token: 'google-access-token-1' });
    }
    if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
      assert.equal(options.headers.Authorization, 'Bearer google-access-token-1');
      return createMockJsonResponse({
        email: '  Alice.OAuth@Example.COM ',
        email_verified: true,
      });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  await withServer(
    createAuthRouter({
      db: mockDb,
      fetchImpl: mockFetch,
      env,
      rateLimiter: noopRateLimit,
    }),
    async (baseUrl) => {
      const startRes = await fetch(`${baseUrl}/api/auth/google`, {
        redirect: 'manual',
      });
      const authUrl = new URL(startRes.headers.get('location'));
      const state = authUrl.searchParams.get('state');
      const codeChallenge = authUrl.searchParams.get('code_challenge');
      const stateCookiePair = extractCookiePair(
        findCookie(getSetCookies(startRes), 'oauth_state')
      );

      const cbRes = await fetch(
        `${baseUrl}/api/auth/google/callback?code=google-auth-code&state=${encodeURIComponent(state)}`,
        {
          redirect: 'manual',
          headers: { Cookie: stateCookiePair },
        }
      );

      assert.equal(cbRes.status, 302);
      assert.equal(cbRes.headers.get('location'), 'http://localhost:5174/');

      // Verify PKCE S256 match
      const expectedChallenge = crypto
        .createHash('sha256')
        .update(capturedCodeVerifier)
        .digest('base64url');
      assert.equal(expectedChallenge, codeChallenge);

      // Verify normalized email & oauth: sentinel hash upsert
      assert.equal(dbCalls.length, 1);
      assert.equal(dbCalls[0].params[0], 'alice.oauth@example.com');
      assert.match(dbCalls[0].params[1], /^oauth:[0-9a-f]{64}$/);

      // Verify HttpOnly JWT session cookie
      const sessionCookie = findCookie(getSetCookies(cbRes), AUTH_COOKIE_NAME);
      assert.ok(sessionCookie, 'Session cookie must be set');
      assert.match(sessionCookie, /HttpOnly/i);
      const tokenValue = sessionCookie.split(';')[0].slice(`${AUTH_COOKIE_NAME}=`.length);
      const decoded = jwt.verify(tokenValue, TEST_JWT_SECRET, {
        algorithms: ['HS256'],
        issuer: 'project-v',
        audience: 'project-v-api',
      });
      assert.equal(decoded.sub, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
      assert.equal(decoded.email, 'alice.oauth@example.com');
    }
  );
});

test('GitHub callback sends User-Agent, picks verified email, normalizes it, and sets HttpOnly session cookie', async () => {
  const env = {
    GITHUB_CLIENT_ID: 'gh-id',
    GITHUB_CLIENT_SECRET: 'gh-secret',
    CLIENT_URL: 'http://localhost:5174',
  };

  const dbCalls = [];
  const mockDb = {
    async query(sql, params) {
      dbCalls.push({ sql, params });
      return {
        rows: [
          {
            id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
            email: params[0],
            daily_token_limit: 50000,
            created_at: '2026-01-01T00:00:00.000Z',
          },
        ],
      };
    },
  };

  const mockFetch = async (url, options = {}) => {
    if (url === 'https://github.com/login/oauth/access_token') {
      assert.equal(options.headers['User-Agent'], 'Project-V');
      return createMockJsonResponse({ access_token: 'gh-access-token-1' });
    }
    if (url === 'https://api.github.com/user/emails') {
      assert.equal(options.headers['User-Agent'], 'Project-V');
      assert.equal(options.headers.Authorization, 'Bearer gh-access-token-1');
      return createMockJsonResponse([
        { email: 'unverified@example.com', primary: false, verified: false },
        { email: '  Dev.Octocat@GitHub.Example  ', primary: true, verified: true },
      ]);
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  await withServer(
    createAuthRouter({
      db: mockDb,
      fetchImpl: mockFetch,
      env,
      rateLimiter: noopRateLimit,
    }),
    async (baseUrl) => {
      const startRes = await fetch(`${baseUrl}/api/auth/github`, {
        redirect: 'manual',
      });
      const authUrl = new URL(startRes.headers.get('location'));
      const state = authUrl.searchParams.get('state');
      const stateCookiePair = extractCookiePair(
        findCookie(getSetCookies(startRes), 'oauth_state')
      );

      const cbRes = await fetch(
        `${baseUrl}/api/auth/github/callback?code=gh-code-1&state=${encodeURIComponent(state)}`,
        {
          redirect: 'manual',
          headers: { Cookie: stateCookiePair },
        }
      );

      assert.equal(cbRes.status, 302);
      assert.equal(cbRes.headers.get('location'), 'http://localhost:5174/');

      assert.equal(dbCalls.length, 1);
      assert.equal(dbCalls[0].params[0], 'dev.octocat@github.example');
      assert.match(dbCalls[0].params[1], /^oauth:[0-9a-f]{64}$/);

      const sessionCookie = findCookie(getSetCookies(cbRes), AUTH_COOKIE_NAME);
      assert.ok(sessionCookie, 'Session cookie must be set');
      assert.match(sessionCookie, /HttpOnly/i);
      const tokenValue = sessionCookie.split(';')[0].slice(`${AUTH_COOKIE_NAME}=`.length);
      const decoded = jwt.verify(tokenValue, TEST_JWT_SECRET, {
        algorithms: ['HS256'],
        issuer: 'project-v',
        audience: 'project-v-api',
      });
      assert.equal(decoded.sub, 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');
      assert.equal(decoded.email, 'dev.octocat@github.example');
    }
  );
});

test('OAuth callback rejects unverified email without upserting or issuing cookie', async () => {
  const env = {
    GOOGLE_CLIENT_ID: 'g-id',
    GOOGLE_CLIENT_SECRET: 'g-secret',
    CLIENT_URL: 'http://localhost:5174',
  };

  let dbCalled = false;
  const mockDb = {
    async query() {
      dbCalled = true;
      return { rows: [] };
    },
  };

  const mockFetch = async (url) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      return createMockJsonResponse({ access_token: 'tok' });
    }
    if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
      return createMockJsonResponse({
        email: 'unverified@example.com',
        email_verified: false,
      });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  await withServer(
    createAuthRouter({
      db: mockDb,
      fetchImpl: mockFetch,
      env,
      rateLimiter: noopRateLimit,
    }),
    async (baseUrl) => {
      const startRes = await fetch(`${baseUrl}/api/auth/google`, {
        redirect: 'manual',
      });
      const state = new URL(startRes.headers.get('location')).searchParams.get('state');
      const stateCookiePair = extractCookiePair(
        findCookie(getSetCookies(startRes), 'oauth_state')
      );

      const cbRes = await fetch(
        `${baseUrl}/api/auth/google/callback?code=code&state=${encodeURIComponent(state)}`,
        {
          redirect: 'manual',
          headers: { Cookie: stateCookiePair },
        }
      );

      assert.equal(cbRes.status, 302);
      assert.equal(
        cbRes.headers.get('location'),
        'http://localhost:5174/?authError=oauth_email_unverified'
      );
      assert.equal(dbCalled, false);
      assert.equal(findCookie(getSetCookies(cbRes), AUTH_COOKIE_NAME), null);
    }
  );
});

test('Password login against OAuth sentinel hash returns 401 (never timingSafeEqual 500)', async () => {
  const oauthHash = `oauth:${crypto.randomBytes(32).toString('hex')}`;
  assert.equal(verifyPassword('some-password', oauthHash), false);
  assert.equal(verifyPassword('some-password', 'salt:shorthex'), false);
  assert.equal(verifyPassword('some-password', 'salt:not-hex!!'), false);

  const mockDb = {
    async query() {
      return {
        rows: [
          {
            id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
            email: 'oauth.only@example.com',
            password_hash: oauthHash,
            daily_token_limit: 50000,
            created_at: '2026-01-01T00:00:00.000Z',
          },
        ],
      };
    },
  };

  await withServer(
    createAuthRouter({ db: mockDb, env: {}, rateLimiter: noopRateLimit }),
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'oauth.only@example.com',
          password: 'any-password',
        }),
      });
      assert.equal(res.status, 401);
      assert.deepEqual(await res.json(), { error: 'Invalid email or password' });
    }
  );
});

let passed = 0;
let failed = 0;

for (const { name, fn } of tests) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL: ${name}`);
    console.error(err);
  }
}

console.log(`\nWCM-82 OAuth Gate Tests: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
}
