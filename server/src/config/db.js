import pg from 'pg';
import dotenv from 'dotenv';
import { buildPoolConfig } from './dbSsl.js';

dotenv.config();
const { Pool } = pg;

export const pool = new Pool(
  buildPoolConfig(process.env, {
    max: 20,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
  })
);

pool.on('error', (err) => {
  console.error('Unexpected error on the PostgreSQL client:', err);
  process.exit(-1);
});

export const query = (text, params) => pool.query(text, params);