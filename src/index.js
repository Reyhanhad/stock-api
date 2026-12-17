const { app, pool } = require("./app");
const { logger } = require("./logger");
const { migrate } = require("./migrate");

const PORT = process.env.PORT || 3000;

async function start() {
  try {
    await migrate(pool);
    app.listen(PORT, "0.0.0.0", () => {
      logger.info({ port: Number(PORT) }, "Stock API berjalan");
    });
  } catch (error) {
    logger.fatal({ err: error }, "Database migration gagal; aplikasi tidak dijalankan");
    await pool.end();
    process.exitCode = 1;
  }
}

start();
