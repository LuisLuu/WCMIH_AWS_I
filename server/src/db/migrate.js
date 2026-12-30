import fs from 'fs';
import path from 'path';
import { pool } from '../config/db.js';
import { logger } from '../config/logger.js';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MIGRATION_LOCK_NAMESPACE = 0x57434d;
const MIGRATION_LOCK_ID = 60;
const migrateLogger = logger.child({ component: 'db/migrate' });

async function runMigrations() {
  const client = await pool.connect();
  try {
    migrateLogger.info('Checking database connection');
    const testRes = await client.query('SELECT NOW() AS current_time');
    migrateLogger.info(
      { serverTime: testRes.rows[0].current_time },
      'Connected to PostgreSQL successfully'
    );

    migrateLogger.info('Running migration files');
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        migration_name TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);

    const migrationsDir = path.join(__dirname, 'migrations');
    const files = fs.readdirSync(migrationsDir).sort();

    for (const file of files) {
      if (!file.endsWith('.sql')) continue;

      await client.query('BEGIN');
      try {
        await client.query(
          'SELECT pg_advisory_xact_lock($1, $2)',
          [MIGRATION_LOCK_NAMESPACE, MIGRATION_LOCK_ID]
        );
        const applied = await client.query(
          'SELECT 1 FROM schema_migrations WHERE migration_name = $1',
          [file]
        );
        if (applied.rowCount > 0) {
          await client.query('COMMIT');
          migrateLogger.info({ migration: file }, 'Skipping already applied migration');
          continue;
        }

        if (file === '006_resize_embedding_to_768.sql') {
          const existingSchema = await client.query(`
            SELECT 1
            FROM pg_attribute a
            JOIN pg_class t ON t.oid = a.attrelid
            JOIN pg_namespace n ON n.oid = t.relnamespace
            WHERE n.nspname = current_schema()
              AND t.relname = 'document_memories'
              AND a.attname = 'embedding'
              AND format_type(a.atttypid, a.atttypmod) = 'vector(768)'
              AND to_regclass('idx_document_memories_embedding') IS NOT NULL
          `);
          if (existingSchema.rowCount > 0) {
            await client.query(
              'INSERT INTO schema_migrations (migration_name) VALUES ($1)',
              [file]
            );
            await client.query('COMMIT');
            migrateLogger.info({ migration: file }, 'Recorded existing schema for migration');
            continue;
          }
        }

        const sql = fs
          .readFileSync(path.join(migrationsDir, file), 'utf8')
          .replace(/^\uFEFF/, '');
        migrateLogger.info({ migration: file }, 'Applying migration');
        await client.query(sql);
        await client.query(
          'INSERT INTO schema_migrations (migration_name) VALUES ($1)',
          [file]
        );
        await client.query('COMMIT');
        migrateLogger.info({ migration: file }, 'Completed migration');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }

    migrateLogger.info('Checking pgvector extension');
    const extRes = await client.query("SELECT extname FROM pg_extension WHERE extname = 'vector'");
    if (extRes.rows.length > 0) {
      migrateLogger.info({ extension: 'vector' }, 'The pgvector extension is enabled');
    } else {
      migrateLogger.warn({ extension: 'vector' }, 'The vector extension was not found');
    }

    migrateLogger.info('All migrations completed successfully');
  } catch (err) {
    migrateLogger.error({ err }, 'Database migration failed');
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

runMigrations();