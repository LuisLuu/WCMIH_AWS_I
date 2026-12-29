import pg from 'pg';
import dotenv from 'dotenv';
import { buildPoolConfig } from './dbSsl.js';
import { logger } from './logger.js';

dotenv.config();
const { Pool } = pg;

export const pool = new Pool(
  buildPoolConfig(process.env, {
    max: 20,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
  })
);

export function handlePoolError(err) {
  const code = err?.code ? String(err.code) : null;
  const message = err?.message || 'Unknown PostgreSQL client error';
  logger.error(
    { component: 'db', code, err },
    `Idle PostgreSQL client error (non-fatal):${code ? ` ${code}` : ''} ${message}`
  );
}

pool.on('error', handlePoolError);

export const query = (text, params) => pool.query(text, params);