// Creates or upgrades the local SQLite warehouse (schema: services/loader/schema.js).
//
// Run by start-etl.ps1 and the TUI before any service starts, or directly:
//   npm run db:init
//
// Idempotent: every statement uses IF NOT EXISTS (or adds a missing column),
// so reruns change nothing. WAL mode lets the reporter read while the loader
// writes. The Unknown members (key 0) of every dimension are created here.

"use strict";

const fs = require("fs");
const path = require("path");
const config = require("../services/shared/config");
const { ensureSchema, openWarehouse } = require("../services/loader/schema");

function main() {
  const dbPath = config.dbPath;
  const existed = fs.existsSync(dbPath);

  // better-sqlite3 does not create missing parent directories.
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const db = openWarehouse(dbPath);
  try {
    ensureSchema(db);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => row.name);
    console.log(`[init-db] database ${existed ? "opened" : "created"}: ${dbPath}`);
    console.log(`[init-db] journal_mode: ${db.pragma("journal_mode", { simple: true })}`);
    console.log(`[init-db] tables: ${tables.join(", ")}`);
    if (tables.includes("transactions")) {
      console.log("[init-db] note: the old 'transactions' table is no longer used; npm run db:reset removes it");
    }
    console.log("[init-db] schema ready (idempotent - safe to rerun)");
  } finally {
    db.close();
  }
}

try {
  main();
} catch (err) {
  console.error(`[init-db] FAILED: ${err.message}`);
  process.exit(1);
}
