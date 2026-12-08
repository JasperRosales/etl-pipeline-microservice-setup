// Target schema of the S.A.L.S.A. sales warehouse (SQLite): a star schema
// with one row per sale and one per sale line, plus the control tables the
// loader keeps for auditing.
//
//   Dimensions: dim_date, dim_store, dim_cashier, dim_payment_method,
//               dim_product (SCD Type 2)
//   Facts:      fact_sales (one row per sale), fact_sales_item (one row per line)
//   Staging:    stg_load_rows (handover rows of batches in flight or held)
//   Control:    etl_batches, etl_runs, load_log, load_rejects, notifications
//
// Every statement is idempotent (IF NOT EXISTS / INSERT OR IGNORE), so
// ensureSchema() is safe on every start. Money is INTEGER centavos.
// Surrogate key 0 in each dimension is the "Unknown" member: a fact whose
// store, cashier, payment method or product is missing points there instead
// of being rejected.

"use strict";

const Database = require("better-sqlite3");

const SYSTEM_BATCH = "SYSTEM";
const EPOCH = "1900-01-01T00:00:00.000Z";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS dim_date (
  date_key    INTEGER PRIMARY KEY CHECK (date_key BETWEEN 19000101 AND 29991231),
  full_date   TEXT    NOT NULL UNIQUE,
  year        INTEGER NOT NULL,
  quarter     INTEGER NOT NULL CHECK (quarter BETWEEN 1 AND 4),
  month       INTEGER NOT NULL CHECK (month BETWEEN 1 AND 12),
  month_name  TEXT    NOT NULL,
  day         INTEGER NOT NULL CHECK (day BETWEEN 1 AND 31),
  day_of_week INTEGER NOT NULL CHECK (day_of_week BETWEEN 1 AND 7),
  day_name    TEXT    NOT NULL,
  is_weekend  INTEGER NOT NULL CHECK (is_weekend IN (0, 1)),
  batch_id    TEXT    NOT NULL,
  inserted_at TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS dim_store (
  store_key   INTEGER PRIMARY KEY,
  store_id    TEXT    NOT NULL UNIQUE,
  store_name  TEXT    NOT NULL,
  batch_id    TEXT    NOT NULL,
  inserted_at TEXT    NOT NULL,
  updated_at  TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS dim_cashier (
  cashier_key INTEGER PRIMARY KEY,
  cashier_id  TEXT    NOT NULL UNIQUE,
  batch_id    TEXT    NOT NULL,
  inserted_at TEXT    NOT NULL,
  updated_at  TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS dim_payment_method (
  payment_method_key  INTEGER PRIMARY KEY,
  payment_method      TEXT    NOT NULL UNIQUE,
  payment_method_name TEXT    NOT NULL,
  batch_id            TEXT    NOT NULL,
  inserted_at         TEXT    NOT NULL,
  updated_at          TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS dim_product (
  product_key    INTEGER PRIMARY KEY,
  product_id     TEXT    NOT NULL,
  product_name   TEXT    NOT NULL,
  effective_from TEXT    NOT NULL,
  effective_to   TEXT,
  is_current     INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1)),
  batch_id       TEXT    NOT NULL,
  inserted_at    TEXT    NOT NULL,
  updated_at     TEXT    NOT NULL,
  CHECK (effective_to IS NULL OR effective_to >= effective_from),
  CHECK ((is_current = 1) = (effective_to IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_dim_product_current ON dim_product (product_id) WHERE is_current = 1;

CREATE TABLE IF NOT EXISTS fact_sales (
  sales_key          INTEGER PRIMARY KEY,
  source             TEXT    NOT NULL,
  transaction_id     TEXT    NOT NULL,
  date_key           INTEGER NOT NULL REFERENCES dim_date (date_key),
  store_key          INTEGER NOT NULL DEFAULT 0 REFERENCES dim_store (store_key),
  cashier_key        INTEGER NOT NULL DEFAULT 0 REFERENCES dim_cashier (cashier_key),
  payment_method_key INTEGER NOT NULL DEFAULT 0 REFERENCES dim_payment_method (payment_method_key),
  sale_hour          INTEGER NOT NULL CHECK (sale_hour BETWEEN 0 AND 23),
  transaction_ts     TEXT    NOT NULL,
  currency           TEXT    NOT NULL CHECK (length(currency) = 3),
  gross_amount_minor INTEGER NOT NULL,
  discount_minor     INTEGER NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
  net_amount_minor   INTEGER NOT NULL CHECK (net_amount_minor = gross_amount_minor - discount_minor),
  item_count         INTEGER NOT NULL DEFAULT 0 CHECK (item_count >= 0),
  dedupe_hash        TEXT    NOT NULL,
  batch_id           TEXT    NOT NULL,
  load_run_id        TEXT    NOT NULL,
  inserted_at        TEXT    NOT NULL,
  updated_at         TEXT    NOT NULL,
  UNIQUE (source, transaction_id)
);
CREATE INDEX IF NOT EXISTS idx_fact_sales_date  ON fact_sales (date_key);
CREATE INDEX IF NOT EXISTS idx_fact_sales_batch ON fact_sales (batch_id);

CREATE TABLE IF NOT EXISTS fact_sales_item (
  sales_item_key   INTEGER PRIMARY KEY,
  sales_key        INTEGER NOT NULL REFERENCES fact_sales (sales_key) ON DELETE CASCADE,
  line_no          INTEGER NOT NULL CHECK (line_no >= 1),
  product_key      INTEGER NOT NULL DEFAULT 0 REFERENCES dim_product (product_key),
  date_key         INTEGER NOT NULL REFERENCES dim_date (date_key),
  qty              INTEGER NOT NULL CHECK (qty > 0),
  unit_price_minor INTEGER NOT NULL CHECK (unit_price_minor >= 0),
  line_total_minor INTEGER NOT NULL CHECK (line_total_minor = qty * unit_price_minor),
  batch_id         TEXT    NOT NULL,
  UNIQUE (sales_key, line_no)
);
CREATE INDEX IF NOT EXISTS idx_fact_sales_item_product ON fact_sales_item (product_key);

CREATE TABLE IF NOT EXISTS stg_load_rows (
  batch_id   TEXT    NOT NULL,
  table_name TEXT    NOT NULL,
  row_no     INTEGER NOT NULL,
  row_json   TEXT    NOT NULL,
  staged_at  TEXT    NOT NULL,
  PRIMARY KEY (batch_id, table_name, row_no)
);

CREATE TABLE IF NOT EXISTS etl_batches (
  batch_id              TEXT PRIMARY KEY,
  window_start          TEXT,
  window_end            TEXT,
  extraction_run_id     TEXT,
  transformation_run_id TEXT,
  last_run_id           TEXT,
  handover_status       TEXT    NOT NULL,
  handover_json         TEXT    NOT NULL,
  status                TEXT    NOT NULL CHECK (status IN ('HELD', 'SUCCESS', 'FAILED', 'REJECTED')),
  decision              TEXT    CHECK (decision IN ('APPROVED', 'MANUAL_REVIEW', 'REJECTED')),
  reason                TEXT,
  attempts              INTEGER NOT NULL DEFAULT 0,
  records_received      INTEGER NOT NULL DEFAULT 0,
  records_loaded        INTEGER NOT NULL DEFAULT 0,
  records_rejected      INTEGER NOT NULL DEFAULT 0,
  reviewed_by           TEXT,
  reviewed_at           TEXT,
  first_seen_at         TEXT    NOT NULL,
  updated_at            TEXT    NOT NULL,
  published_at          TEXT
);
CREATE INDEX IF NOT EXISTS idx_etl_batches_status ON etl_batches (status, updated_at);

CREATE TABLE IF NOT EXISTS etl_runs (
  run_id      TEXT PRIMARY KEY,
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  status      TEXT NOT NULL DEFAULT 'running',
  rows_in     INTEGER NOT NULL DEFAULT 0,
  rows_out    INTEGER NOT NULL DEFAULT 0,
  error       TEXT
);
CREATE INDEX IF NOT EXISTS idx_etl_runs_started_at ON etl_runs (started_at);

CREATE TABLE IF NOT EXISTS load_log (
  load_log_id           INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id                TEXT    NOT NULL,
  transformation_run_id TEXT,
  batch_id              TEXT    NOT NULL,
  batch_window_start    TEXT,
  batch_window_end      TEXT,
  table_name            TEXT    NOT NULL,
  load_type             TEXT    NOT NULL CHECK (load_type IN ('INCREMENTAL', 'FULL')),
  load_start_ts         TEXT    NOT NULL,
  load_end_ts           TEXT    NOT NULL,
  load_duration_ms      INTEGER NOT NULL,
  records_received      INTEGER NOT NULL,
  records_inserted      INTEGER NOT NULL,
  records_updated       INTEGER NOT NULL,
  records_unchanged     INTEGER NOT NULL,
  records_deleted       INTEGER NOT NULL DEFAULT 0,
  records_rejected      INTEGER NOT NULL,
  status                TEXT    NOT NULL CHECK (status IN ('SUCCESS', 'HELD', 'ROLLED_BACK', 'FAILED')),
  pre_load_result       TEXT    NOT NULL,
  post_load_result      TEXT,
  error_code            TEXT,
  error_message         TEXT,
  load_code_version     TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_load_log_batch ON load_log (batch_id);
CREATE INDEX IF NOT EXISTS idx_load_log_run   ON load_log (run_id);

CREATE TABLE IF NOT EXISTS load_rejects (
  reject_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id        TEXT    NOT NULL,
  batch_id      TEXT    NOT NULL,
  table_name    TEXT    NOT NULL,
  row_no        INTEGER NOT NULL,
  natural_key   TEXT,
  error_code    TEXT    NOT NULL,
  error_message TEXT    NOT NULL,
  row_json      TEXT    NOT NULL,
  rejected_at   TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_load_rejects_batch ON load_rejects (batch_id);

CREATE TABLE IF NOT EXISTS notifications (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,
  subject TEXT NOT NULL,
  body    TEXT,
  sent_at TEXT
);
`;

// Columns added to etl_runs after the first release; ALTER TABLE adds them
// to databases created before this version.
const ETL_RUN_COLUMNS = {
  batch_id: "TEXT",
  extraction_run_id: "TEXT",
  transformation_run_id: "TEXT",
  decision: "TEXT",
  records_inserted: "INTEGER NOT NULL DEFAULT 0",
  records_updated: "INTEGER NOT NULL DEFAULT 0",
  records_unchanged: "INTEGER NOT NULL DEFAULT 0",
  records_rejected: "INTEGER NOT NULL DEFAULT 0",
  checks_json: "TEXT",
};

const UNKNOWN_MEMBERS = `
INSERT OR IGNORE INTO dim_store (store_key, store_id, store_name, batch_id, inserted_at, updated_at)
  VALUES (0, 'UNKNOWN', 'Unknown store', '${SYSTEM_BATCH}', '${EPOCH}', '${EPOCH}');
INSERT OR IGNORE INTO dim_cashier (cashier_key, cashier_id, batch_id, inserted_at, updated_at)
  VALUES (0, 'UNKNOWN', '${SYSTEM_BATCH}', '${EPOCH}', '${EPOCH}');
INSERT OR IGNORE INTO dim_payment_method (payment_method_key, payment_method, payment_method_name, batch_id, inserted_at, updated_at)
  VALUES (0, 'UNKNOWN', 'Unknown', '${SYSTEM_BATCH}', '${EPOCH}', '${EPOCH}');
INSERT OR IGNORE INTO dim_product (product_key, product_id, product_name, effective_from, effective_to, is_current, batch_id, inserted_at, updated_at)
  VALUES (0, 'UNKNOWN', 'Unknown product', '${EPOCH}', NULL, 1, '${SYSTEM_BATCH}', '${EPOCH}', '${EPOCH}');
`;

// Tables the load writes, in load order (dimensions before facts).
const TARGET_TABLES = ["dim_date", "dim_store", "dim_cashier", "dim_payment_method", "dim_product", "fact_sales", "fact_sales_item"];
const CONTROL_TABLES = ["stg_load_rows", "etl_batches", "etl_runs", "load_log", "load_rejects", "notifications"];

function ensureSchema(db) {
  db.pragma("journal_mode = WAL");
  db.exec(SCHEMA);
  const have = new Set(db.prepare("SELECT name FROM pragma_table_info('etl_runs')").all().map((c) => c.name));
  for (const [col, type] of Object.entries(ETL_RUN_COLUMNS)) {
    if (!have.has(col)) db.exec(`ALTER TABLE etl_runs ADD COLUMN ${col} ${type}`);
  }
  db.exec(UNKNOWN_MEMBERS);
}

// Expected { table: { column: declared type } } built from SCHEMA itself, so
// the pre-load schema check always compares against this code's contract.
let expected = null;
function expectedColumns() {
  if (expected) return expected;
  const mem = new Database(":memory:");
  try {
    mem.exec(SCHEMA);
    for (const [col, type] of Object.entries(ETL_RUN_COLUMNS)) mem.exec(`ALTER TABLE etl_runs ADD COLUMN ${col} ${type}`);
    expected = {};
    for (const t of [...TARGET_TABLES, ...CONTROL_TABLES]) {
      expected[t] = Object.fromEntries(mem.prepare(`SELECT name, type FROM pragma_table_info('${t}')`).all().map((c) => [c.name, c.type]));
    }
  } finally {
    mem.close();
  }
  return expected;
}

// Opens the warehouse with the settings every writer needs.
function openWarehouse(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  db.pragma("busy_timeout = 5000");
  if (!options.readonly) db.pragma("foreign_keys = ON");
  return db;
}

module.exports = { SCHEMA, SYSTEM_BATCH, TARGET_TABLES, CONTROL_TABLES, ensureSchema, expectedColumns, openWarehouse };
