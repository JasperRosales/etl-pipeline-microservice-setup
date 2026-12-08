// Empties the warehouse without dropping it: every loaded sale, dimension
// member, staged row, batch, run, audit row and notification goes; the schema
// and the Unknown members (key 0) of each dimension stay, so the next load
// works straight away. One transaction: a failure leaves everything as it was.
//
// Used by npm run db:clear (scripts/clear-db.js) and npm run db:reset
// (scripts/seed-db.js --reset). Tested in test/clear-seed.test.js.

"use strict";

// Children before parents, so foreign keys never point at a deleted row.
const CLEARED = [
  ["fact_sales_item", ""],
  ["fact_sales", ""],
  ["dim_date", ""],
  ["dim_store", "store_key <> 0"],
  ["dim_cashier", "cashier_key <> 0"],
  ["dim_payment_method", "payment_method_key <> 0"],
  ["dim_product", "product_key <> 0"],
  ["stg_load_rows", ""],
  ["load_rejects", ""],
  ["load_log", ""],
  ["etl_runs", ""],
  ["etl_batches", ""],
  ["notifications", ""],
];

// -> { table: rows removed } for every table that had rows.
function clearWarehouse(db) {
  return db.transaction(() => {
    const removed = {};
    for (const [table, keep] of CLEARED) {
      const n = db.prepare(`DELETE FROM ${table}${keep ? ` WHERE ${keep}` : ""}`).run().changes;
      if (n) removed[table] = n;
    }
    // The pre-star-schema table, if an old database still has it.
    db.exec("DROP TABLE IF EXISTS transactions");
    return removed;
  })();
}

module.exports = { CLEARED, clearWarehouse };
