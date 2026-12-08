// Seeds the warehouse from CSV_PATH without the services running.
//
//   npm run db:seed                 # load the CSV (skipped if this exact batch is already loaded)
//   npm run db:seed -- --force      # reload the batch anyway (idempotent: rows come back unchanged)
//   npm run db:reset                # empty the warehouse first, then load the CSV
//
// Every row goes through the same code as a pipeline run:
//   extraction   services/extractor/batch.js     (CSV reading, batch ID, metadata)
//   transform    services/transformer/handover.js (rules, star-schema tables, decision)
//   load         services/loader/store.js        (pre-load checks, one transaction, post-load checks)
// so seeded data, load_log rows and batch records look exactly like a real run.

"use strict";

const fs = require("fs");
const path = require("path");

const config = require("../services/shared/config");
const { runId } = require("../services/shared/ids");
const { extractBatch } = require("../services/extractor/batch");
const { transformHandover } = require("../services/transformer/handover");
const { ensureSchema, openWarehouse } = require("../services/loader/schema");
const { runLoad } = require("../services/loader/store");

const RESET_SQL = `
DELETE FROM fact_sales_item;
DELETE FROM fact_sales;
DELETE FROM dim_date;
DELETE FROM dim_store WHERE store_key <> 0;
DELETE FROM dim_cashier WHERE cashier_key <> 0;
DELETE FROM dim_payment_method WHERE payment_method_key <> 0;
DELETE FROM dim_product WHERE product_key <> 0;
DELETE FROM stg_load_rows;
DELETE FROM etl_batches;
DELETE FROM etl_runs;
DELETE FROM load_log;
DELETE FROM load_rejects;
DELETE FROM notifications;
DROP TABLE IF EXISTS transactions;
`;

function main() {
  const args = new Set(process.argv.slice(2));
  for (const a of args) {
    if (!["--reset", "--force"].includes(a)) throw new Error(`unknown option ${a} (use --reset or --force)`);
  }
  if (!fs.existsSync(config.dbPath)) {
    throw new Error(`database ${config.dbPath} does not exist - run "npm run db:init" first`);
  }

  const extracted = extractBatch(config.csvPath);
  const transformed = transformHandover(extracted.transactions, {
    extraction: { run_id: extracted.run_id, batch_id: extracted.batch_id, batch_window: extracted.batch_window, rows_rejected: extracted.rows_rejected },
    config,
  });

  const db = openWarehouse(config.dbPath);
  try {
    ensureSchema(db);
    if (args.has("--reset")) db.exec(RESET_SQL);
    const id = runId("SEED");
    const loaded = runLoad(db, { run_id: id, handover: transformed.handover, tables: transformed.tables, force: args.has("--force") }, { dbPath: config.dbPath, config });
    const sales = loaded.tables.fact_sales || {};
    const summary = `run ${id}, batch ${loaded.batch_id}: ${loaded.status}; sales +${sales.inserted || 0} new, ${sales.updated || 0} updated, ${sales.unchanged || 0} unchanged`;
    db.prepare("INSERT INTO notifications (channel, subject, body, sent_at) VALUES ('log', ?, ?, ?)").run(`ETL seed ${loaded.status.toLowerCase()}`, summary, new Date().toISOString());

    const total = db.prepare("SELECT COUNT(*) AS n FROM fact_sales").get().n;
    console.log(`Seeded ${config.dbPath}${args.has("--reset") ? " (reset first)" : ""}`);
    console.log(`  source:      ${path.relative(process.cwd(), config.csvPath)} (${extracted.rows_read} rows read)`);
    console.log(`  batch:       ${loaded.batch_id}  window ${extracted.batch_window.start} .. ${extracted.batch_window.end}`);
    console.log(`  stage 2:     ${transformed.status} (${transformed.records_output} accepted, ${transformed.records_rejected + extracted.rows_rejected} rejected)`);
    console.log(`  load:        ${loaded.status} / ${loaded.decision ?? "-"}${loaded.reason ? `  (${loaded.reason})` : ""}`);
    for (const [table, s] of Object.entries(loaded.tables)) {
      console.log(`    ${table.padEnd(19)} received ${String(s.received).padStart(4)}  inserted ${String(s.inserted).padStart(4)}  updated ${String(s.updated).padStart(3)}  unchanged ${String(s.unchanged).padStart(4)}  rejected ${s.rejected}`);
    }
    for (const r of extracted.rejected) console.log(`    - CSV row ${r.row} ${r.external_id ?? "(no id)"}: ${r.reason} (${r.detail})`);
    for (const r of transformed.rejected) console.log(`    - row ${r.source_row ?? r.index} ${r.external_id ?? "(no id)"}: ${r.reason} (${r.rule_id})`);
    console.log(`  sales in warehouse: ${total}`);
    if (loaded.status === "FAILED" || loaded.status === "REJECTED") process.exitCode = 1;
  } finally {
    db.close();
  }
}

try {
  main();
} catch (err) {
  console.error(`Seed failed: ${err.message}`);
  process.exit(1);
}
