'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createPool, withTransaction } = require('./pool');

async function runMigrations(pool, migrationsDir = path.join(__dirname, 'migrations')) {
  const files = fs.readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const applied = [];
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  for (const file of files) {
    const existing = await pool.query(
      'SELECT 1 FROM schema_migrations WHERE version = $1',
      [file]
    );
    if (existing.rowCount > 0) {
      continue;
    }
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    await withTransaction(pool, async (client) => {
      await client.query(sql);
      await client.query(
        'INSERT INTO schema_migrations (version) VALUES ($1) ON CONFLICT (version) DO NOTHING',
        [file]
      );
    });
    applied.push(file);
  }
  return applied;
}

if (require.main === module) {
  require('dotenv').config({ quiet: true });
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('Missing DATABASE_URL');
    process.exit(1);
  }
  const pool = createPool(databaseUrl);
  runMigrations(pool)
    .then((applied) => {
      console.log('Migrations completed:', applied.length ? applied.join(', ') : 'already up to date');
      return pool.end();
    })
    .catch((err) => {
      console.error('Migration failed:', err.message);
      pool.end().catch(() => {});
      process.exit(1);
    });
}

module.exports = {
  runMigrations,
};
