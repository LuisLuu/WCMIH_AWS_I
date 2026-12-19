
import assert from "node:assert/strict";
import { getJwtSecret } from "../src/api/middlewares/auth.js";
import { createRateLimiter } from "../src/api/middlewares/rateLimit.js";

const originalEnv = {
  NODE_ENV: process.env.NODE_ENV,
  JWT_SECRET: process.env.JWT_SECRET,
  DISABLE_RATE_LIMIT: process.env.DISABLE_RATE_LIMIT,
};

let passed = 0;

async function test(name, fn) {
  await fn();
  passed++;
  console.log(`PASS ${passed}: ${name}`);
}

function mockResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: null,

    setHeader(name, value) {
      this.headers[name] = value;
      return this;
    },

    status(code) {
      this.statusCode = code;
      return this;
    },

    json(body) {
      this.body = body;
      return this;
    },
  };
}

function executeLimiter(limiter) {
  const req = {
    ip: "127.0.0.1",
    baseUrl: "/api/auth",
    path: "/login",
  };

  const res = mockResponse();
  let nextCalled = false;

  limiter(req, res, () => {
    nextCalled = true;
  });

  return { res, nextCalled };
}

try {
  process.env.NODE_ENV = "production";

  await test("Production rejects default JWT secret", () => {
    process.env.JWT_SECRET =
      "local-dev-jwt-secret-key-change-in-prod";

    assert.throws(getJwtSecret, /JWT_SECRET must be/);
  });

  await test("Production rejects local-dev prefix", () => {
    process.env.JWT_SECRET =
      "local-dev-this-is-a-long-test-secret-123456789";

    assert.throws(getJwtSecret, /JWT_SECRET must be/);
  });

  await test("Production rejects case-insensitive local-dev prefix", () => {
    process.env.JWT_SECRET =
      "LOCAL-DEV-another-long-test-secret-123456789";

    assert.throws(getJwtSecret, /JWT_SECRET must be/);
  });

  await test("Production rejects short JWT secret", () => {
    process.env.JWT_SECRET = "short-secret";

    assert.throws(getJwtSecret, /JWT_SECRET must be/);
  });

  await test("Production accepts a sufficiently long non-default secret", () => {
    const strongSecret = "aB9x" + "r7Q2".repeat(12);
    process.env.JWT_SECRET = strongSecret;

    assert.equal(getJwtSecret(), strongSecret);
  });

  await test("Production cannot bypass rate limit", () => {
    process.env.NODE_ENV = "production";
    process.env.DISABLE_RATE_LIMIT = "true";

    const limiter = createRateLimiter({
      windowMs: 60_000,
      max: 1,
    });

    const first = executeLimiter(limiter);
    const second = executeLimiter(limiter);

    assert.equal(first.nextCalled, true);
    assert.equal(second.nextCalled, false);
    assert.equal(second.res.statusCode, 429);
    assert.ok(second.res.headers["Retry-After"]);
  });

  await test("Production rate limit works when bypass is false", () => {
    process.env.NODE_ENV = "production";
    process.env.DISABLE_RATE_LIMIT = "false";

    const limiter = createRateLimiter({
      windowMs: 60_000,
      max: 1,
    });

    assert.equal(executeLimiter(limiter).nextCalled, true);
    assert.equal(executeLimiter(limiter).res.statusCode, 429);
  });

  await test("Development can bypass rate limit", () => {
    process.env.NODE_ENV = "development";
    process.env.DISABLE_RATE_LIMIT = "true";

    const limiter = createRateLimiter({
      windowMs: 60_000,
      max: 1,
    });

    assert.equal(executeLimiter(limiter).nextCalled, true);
    assert.equal(executeLimiter(limiter).nextCalled, true);
  });

  await test("Development still enforces rate limit when enabled", () => {
    process.env.NODE_ENV = "development";
    process.env.DISABLE_RATE_LIMIT = "false";

    const limiter = createRateLimiter({
      windowMs: 60_000,
      max: 1,
    });

    assert.equal(executeLimiter(limiter).nextCalled, true);
    assert.equal(executeLimiter(limiter).res.statusCode, 429);
  });

  console.log(`\nWCM-63: ${passed}/9 security tests PASSED`);
} finally {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}
