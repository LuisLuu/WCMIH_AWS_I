import fs from 'node:fs';
import { logger } from './logger.js';

export const DEFAULT_RDS_CA_PATH = '/etc/ssl/certs/rds-global-bundle.pem';

function isTruthy(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  return normalized === 'true' || normalized === '1';
}

function isExplicitlyFalse(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  return normalized === 'false' || normalized === '0';
}

const defaultSslWarn = (msg) => logger.warn({ component: 'db/ssl' }, msg);

export function buildDbSslConfig(
  env = process.env,
  { readFileSync = fs.readFileSync, warn = defaultSslWarn } = {}
) {
  if (!isTruthy(env.DATABASE_SSL)) {
    return undefined;
  }

  const caPath = String(env.DATABASE_SSL_CA || '').trim();
  const rejectUnauthorized = !isExplicitlyFalse(env.DATABASE_SSL_REJECT_UNAUTHORIZED);

  if (caPath) {
    let ca;
    try {
      ca = readFileSync(caPath, 'utf8');
    } catch (err) {
      throw new Error(
        `[db/ssl] Failed to read DATABASE_SSL_CA file at "${caPath}": ${err.message}`,
        { cause: err }
      );
    }
    if (!ca || !String(ca).includes('BEGIN CERTIFICATE')) {
      throw new Error(
        `[db/ssl] DATABASE_SSL_CA file at "${caPath}" does not contain a valid PEM certificate.`
      );
    }
    if (!rejectUnauthorized) {
      warn(
        '[db/ssl] DATABASE_SSL_CA is set but DATABASE_SSL_REJECT_UNAUTHORIZED=false disables certificate verification. Unset DATABASE_SSL_REJECT_UNAUTHORIZED for strict TLS.'
      );
    }
    return {
      rejectUnauthorized,
      ca,
    };
  }

  if (!rejectUnauthorized) {
    warn(
      '[db/ssl] DATABASE_SSL=true with DATABASE_SSL_REJECT_UNAUTHORIZED=false; TLS certificate verification is disabled. Provide DATABASE_SSL_CA with the AWS RDS CA bundle for strict verification.'
    );
    return { rejectUnauthorized: false };
  }

  return { rejectUnauthorized: true };
}

export function buildPoolConfig(env = process.env, overrides = {}) {
  const ssl = buildDbSslConfig(env);
  return {
    connectionString: env.DATABASE_URL,
    ...(ssl ? { ssl } : {}),
    ...overrides,
  };
}
