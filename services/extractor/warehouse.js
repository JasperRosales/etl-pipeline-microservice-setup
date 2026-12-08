// A read-only look at the warehouse for the extractor (gate.js), so it can
// tell what is already there before sending anything on:
//
//   batch(batch_id)        -> { status, published_at, reason } of an earlier
//                             load of this exact batch, or null
//   loadedHash(source, id) -> the dedupe_hash of that sale in fact_sales, or null
//
// openLookup returns null when the database or its tables do not exist yet:
// then nothing counts as loaded. The extractor never writes here.

"use strict";

const fs = require("fs");
const { openWarehouse } = require("../loader/schema");

function openLookup(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  let db;
  try {
    db = openWarehouse(dbPath, { readonly: true, fileMustExist: true });
    const batchStmt = db.prepare("SELECT status, published_at, reason FROM etl_batches WHERE batch_id = ?");
    const hashStmt = db.prepare("SELECT dedupe_hash FROM fact_sales WHERE source = ? AND transaction_id = ?");
    return {
      batch: (batchId) => batchStmt.get(batchId) || null,
      loadedHash: (source, id) => {
        const row = hashStmt.get(source, id);
        return row ? row.dedupe_hash : null;
      },
      close: () => db.close(),
    };
  } catch {
    if (db) db.close(); // no schema yet (npm run db:init has not run)
    return null;
  }
}

module.exports = { openLookup };
