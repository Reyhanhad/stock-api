const { logger, requestLogger } = require("./logger");
const { metricsMiddleware, metricsHandler } = require("./metrics");
const express = require("express");
const { Pool } = require("pg");
const { timingSafeEqual } = require("node:crypto");

const app = express();
const appVersion = process.env.APP_VERSION || require("../package.json").version;
app.use(requestLogger);
app.use(metricsMiddleware);
app.get("/metrics", metricsHandler);

const pool = new Pool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
  database: process.env.POSTGRES_DB,
  connectionTimeoutMillis: 3000,
});

pool.on("error", (error) => {
  logger.error({ err: error }, "Koneksi database bermasalah");
});

app.use(express.json());

// API key melindungi endpoint yang mengubah data. Simpan nilainya di secret,
// jangan hardcode atau commit ke repository.
function requireWriteKey(req, res, next) {
  const expectedKey = process.env.API_WRITE_KEY;

  if (!expectedKey) {
    return res.status(503).json({ error: "Akses tulis belum dikonfigurasi" });
  }

  const authorization = req.get("authorization") || "";
  const match = authorization.match(/^Bearer (.+)$/);
  const providedKey = match?.[1] || "";
  const expected = Buffer.from(expectedKey);
  const provided = Buffer.from(providedKey);

  if (
    expected.length !== provided.length ||
    !timingSafeEqual(expected, provided)
  ) {
    return res.status(401).json({ error: "Kredensial tidak valid" });
  }

  next();
}

app.get("/", (req, res) => {
  res.json({ message: "Stock API" });
});

app.get("/health", (req, res) => {
  res.status(200).json({ status: "ok" });
});

app.get("/version", (req, res) => {
  res.status(200).json({
    name: "stock-api",
    version: appVersion,
  });
});

app.get("/ready", async (req, res) => {
  try {
    await pool.query("SELECT 1");

    res.status(200).json({
      status: "ready",
      database: "connected",
    });
  } catch (error) {
    req.log.error({ err: error }, "Operasi database gagal");
    
    res.status(503).json({
      status: "not_ready",
      database: "disconnected",
    });
  }
});

app.get("/products", async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT * FROM products ORDER BY id"
    );

    res.json(result.rows);
  } catch (error) {
    console.error(error.message);
    res.status(500).json({ error: "Gagal mengambil barang" });
  }
});

app.post("/products", requireWriteKey, async (req, res) => {
  const { name, stock } = req.body ?? {};

  if (
    typeof name !== "string" ||
    name.trim().length === 0 ||
    name.trim().length > 100 ||
    !Number.isInteger(stock) ||
    stock < 0 ||
    stock > 2147483647
  ) {
    return res.status(400).json({
      error: "Nama wajib 1–100 karakter dan stok harus bilangan bulat 0–2147483647",
    });
  }

  try {
    const client = await pool.connect();
    let result;
    try {
      await client.query("BEGIN");
      result = await client.query(
        "INSERT INTO products (name, stock) VALUES ($1, $2) RETURNING *",
        [name.trim(), stock]
      );
      if (stock > 0) {
        await client.query(
          `INSERT INTO stock_movements
            (product_id, movement_type, quantity, previous_stock, new_stock, reason)
           VALUES ($1, 'IN', $2, 0, $2, 'Stok awal saat barang dibuat')`,
          [result.rows[0].id, stock]
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error(error.message);
    res.status(500).json({ error: "Gagal menambahkan barang" });
  }
});

app.post("/products/:id/movements", requireWriteKey, async (req, res) => {
  const id = Number(req.params.id);
  const { type, quantity, reason } = req.body ?? {};

  if (!Number.isInteger(id) || id < 1 || id > 2147483647) {
    return res.status(400).json({ error: "ID tidak valid" });
  }
  if (!['IN', 'OUT'].includes(type)) {
    return res.status(400).json({ error: "Tipe mutasi harus IN atau OUT" });
  }
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 2147483647) {
    return res.status(400).json({ error: "Jumlah mutasi harus bilangan bulat positif" });
  }
  if (typeof reason !== "string" || reason.trim().length < 1 || reason.trim().length > 200) {
    return res.status(400).json({ error: "Alasan wajib 1–200 karakter" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const productResult = await client.query(
      "SELECT id, stock FROM products WHERE id = $1 FOR UPDATE",
      [id]
    );
    if (productResult.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Barang tidak ditemukan" });
    }

    const previousStock = productResult.rows[0].stock;
    if (type === "OUT" && quantity > previousStock) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Stok tidak mencukupi" });
    }
    const newStock = type === "IN" ? previousStock + quantity : previousStock - quantity;
    if (newStock > 2147483647) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Jumlah stok melewati batas" });
    }

    await client.query("UPDATE products SET stock = $1 WHERE id = $2", [newStock, id]);
    const movementResult = await client.query(
      `INSERT INTO stock_movements
        (product_id, movement_type, quantity, previous_stock, new_stock, reason)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [id, type, quantity, previousStock, newStock, reason.trim()]
    );
    await client.query("COMMIT");
    return res.status(201).json({
      movement: movementResult.rows[0],
      stock: newStock,
    });
  } catch (error) {
    await client.query("ROLLBACK");
    req.log.error({ err: error }, "Gagal mencatat mutasi stok");
    return res.status(500).json({ error: "Gagal mencatat mutasi stok" });
  } finally {
    client.release();
  }
});

app.get("/products/:id/movements", async (req, res) => {
  const id = Number(req.params.id);
  const limit = Number(req.query.limit ?? 50);
  const offset = Number(req.query.offset ?? 0);

  if (!Number.isInteger(id) || id < 1 || id > 2147483647) {
    return res.status(400).json({ error: "ID tidak valid" });
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0) {
    return res.status(400).json({ error: "Limit harus 1–100 dan offset tidak boleh negatif" });
  }

  try {
    const product = await pool.query("SELECT id FROM products WHERE id = $1", [id]);
    if (product.rowCount === 0) {
      return res.status(404).json({ error: "Barang tidak ditemukan" });
    }
    const result = await pool.query(
      `SELECT id, product_id, movement_type, quantity, previous_stock, new_stock, reason, created_at
       FROM stock_movements WHERE product_id = $1
       ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`,
      [id, limit, offset]
    );
    return res.json({ items: result.rows, limit, offset });
  } catch (error) {
    req.log.error({ err: error }, "Gagal mengambil riwayat mutasi stok");
    return res.status(500).json({ error: "Gagal mengambil riwayat mutasi stok" });
  }
});

app.patch("/products/:id/stock", requireWriteKey, async (req, res) => {
  const id = Number(req.params.id);
  const { stock, reason } = req.body ?? {};

  if (!Number.isInteger(id) || id < 1 || id > 2147483647) {
    return res.status(400).json({ error: "ID tidak valid" });
  }

  if (
    !Number.isInteger(stock) ||
    stock < 0 ||
    stock > 2147483647
  ) {
    return res.status(400).json({
      error: "Stok harus bilangan bulat 0–2147483647",
    });
  }
  if (typeof reason !== "string" || reason.trim().length < 1 || reason.trim().length > 200) {
    return res.status(400).json({ error: "Alasan penyesuaian wajib 1–200 karakter" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const current = await client.query("SELECT id, stock FROM products WHERE id = $1 FOR UPDATE", [id]);

    if (current.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Barang tidak ditemukan" });
    }

    const previousStock = current.rows[0].stock;
    const delta = Math.abs(stock - previousStock);
    const result = await client.query(
      "UPDATE products SET stock = $1 WHERE id = $2 RETURNING *",
      [stock, id]
    );
    if (delta > 0) {
      await client.query(
        `INSERT INTO stock_movements
          (product_id, movement_type, quantity, previous_stock, new_stock, reason)
         VALUES ($1, 'ADJUSTMENT', $2, $3, $4, $5)`,
        [id, delta, previousStock, stock, reason.trim()]
      );
    }
    await client.query("COMMIT");

    res.json(result.rows[0]);
  } catch (error) {
    await client.query("ROLLBACK");
    req.log.error({ err: error }, "Gagal memperbarui stok");
    res.status(500).json({ error: "Gagal memperbarui stok" });
  } finally {
    client.release();
  }
});

module.exports = { app, pool };
