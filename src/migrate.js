const { readdir, readFile } = require("node:fs/promises");
const { join } = require("node:path");
const { logger } = require("./logger");

const migrationsDirectory = join(__dirname, "../db/migrations");
const migrationLockId = 83910427;

async function migrate(pool) {
  const client = await pool.connect();

  try {
    await client.query("SELECT pg_advisory_lock($1)", [migrationLockId]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const appliedResult = await client.query("SELECT version FROM schema_migrations");
    const applied = new Set(appliedResult.rows.map((row) => row.version));
    const files = (await readdir(migrationsDirectory))
      .filter((file) => /^\d+-.+\.sql$/.test(file))
      .sort();

    for (const file of files) {
      if (applied.has(file)) continue;

      const sql = await readFile(join(migrationsDirectory, file), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [file]);
        await client.query("COMMIT");
        logger.info({ migration: file }, "Database migration applied");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock($1)", [migrationLockId]);
    } finally {
      client.release();
    }
  }
}

module.exports = { migrate };
