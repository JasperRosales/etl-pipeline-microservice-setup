// Seeds the warehouse from the extractor's current source (the file picked
// with TUI key v / npm run source, else CSV_PATH) without the services running.
//
//   npm run db:seed                          load the CSV (nothing to do if this exact batch is already loaded)
//   npm run db:seed -- --force               reload the batch anyway (idempotent: rows come back unchanged)
//   npm run db:seed -- --csv <file>          seed another file (.csv or .json) this once
//   npm run db:reset                         empty the warehouse first, then load the CSV
//   npm run db:clear                         only empty it (scripts/clear-db.js)
//
// Every row goes through the same code as a pipeline run:
//   extraction   services/extractor/gate.js       (CSV reading, batch ID, bad data gate)
//   transform    services/transformer/handover.js (rules, star-schema tables, decision)
//   load         services/loader/store.js         (pre-load checks, one transaction, post-load checks)
// so seeded data, load_log rows and batch records look exactly like a real run.
//
// A bad seed is blocked before the database is opened, so nothing is written
// and --reset clears nothing (exit code 1):
//   - the extractor blocks the file (bad_file, no_rows, too_many_bad_rows)
//   - Stage 2 REJECTS the batch
//   - --reset with a batch that would only be HELD for review (it would empty
//     the warehouse and load nothing)

"use strict";

const fs = require("fs");
const path = require("path");

const config = require("../services/shared/config");
const { runId } = require("../services/shared/ids");
const { extractGated } = require("../services/extractor/gate");
const { openLookup } = require("../services/extractor/warehouse");
const { currentSource } = require("../services/extractor/source");
const { transformHandover } = require("../services/transformer/handover");
const { ensureSchema, openWarehouse } = require("../services/loader/schema");
const { runLoad } = require("../services/loader/store");
const { clearWarehouse } = require("../services/loader/clear");

// data/pos.db for a file inside the project, the full path otherwise.
const rel = (p) => {
  const r = path.relative(process.cwd(), p);
  return !r || r.startsWith("..") || path.isAbsolute(r) ? p : r;
};
const list = (obj) => Object.entries(obj || {}).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(", ");
const day = (iso) => (iso ? iso.slice(0, 10) : "-");

class Blocked extends Error {}
class NothingToDo extends Error {}

function parseArgs(argv) {
  const opts = { reset: false, force: false, csv: currentSource(config).file };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--reset") opts.reset = true;
    else if (a === "--force") opts.force = true;
    else if (a === "--csv") {
      if (!argv[i + 1]) throw new Error("--csv needs a file path");
      opts.csv = path.resolve(process.cwd(), argv[++i]);
    } else throw new Error(`unknown option ${a} (use --reset, --force or --csv <file>)`);
  }
  return opts;
}

// Stage 1 and 2 in memory. Throws Blocked when the seed must not touch the database.
function prepare(opts) {
  // --reset empties the warehouse first, so nothing in it counts as loaded.
  const lookup = opts.reset ? null : openLookup(config.dbPath);
  let extracted;
  try {
    extracted = extractGated(opts.csv, { maxRejectRatio: config.maxRejectRatio, lookup, force: opts.force });
  } finally {
    if (lookup) lookup.close();
  }
  const n = extracted.counts;
  const tally = `${n.loaded} loaded, ${n.rejected} rejected, ${n.duplicate} duplicate`;
  if (extracted.status === "DUPLICATE") {
    throw new NothingToDo(`Nothing to seed: ${rel(opts.csv)} is batch ${extracted.batch_id}, already ${extracted.duplicate_of.status} (${tally}).\n  --force loads it again.`);
  }
  if (extracted.status === "REJECTED") {
    const b = extracted.blocked;
    throw new Blocked(
      [`Seed blocked by the extractor: ${b.reason}`, `  file:    ${rel(opts.csv)} (${tally})`, ...(b.bad ? [`  reasons: ${list(b.reasons)}`] : [])].join("\n")
    );
  }
  const transformed = transformHandover(extracted.transactions, {
    extraction: { run_id: extracted.run_id, batch_id: extracted.batch_id, batch_window: extracted.batch_window, rows_rejected: extracted.rows_rejected },
    config,
  });
  const issues = (transformed.handover.issues || []).map((i) => `${i.check}: ${i.detail}`).join("; ");
  if (transformed.status === "REJECTED") {
    throw new Blocked(`Seed blocked by the transformer: Stage 2 REJECTED the batch (${issues})\n  file:    ${rel(opts.csv)}`);
  }
  if (opts.reset && transformed.status !== "APPROVED") {
    throw new Blocked(
      `Seed blocked: --reset needs a batch that loads straight away, but Stage 2 says ${transformed.status} (${issues}).\n` +
        "  Nothing was cleared. To hold it for review instead: npm run db:clear, then npm run db:seed."
    );
  }
  return { extracted, transformed };
}

function report(opts, { extracted, transformed }, loaded, total) {
  const t = transformed;
  const bad = extracted.rows_rejected + t.records_rejected;
  console.log(`Seeded ${rel(config.dbPath)} from ${rel(opts.csv)}${opts.reset ? " (cleared first)" : ""}`);
  const n = extracted.counts;
  console.log(`  extract:   ${extracted.rows_read} rows read: ${n.loaded} loaded, ${n.rejected} rejected, ${n.duplicate} duplicate -> ${loaded.batch_id} (${day(extracted.batch_window.start)} .. ${day(extracted.batch_window.end)})`);
  console.log(`  stage 2:   ${t.status}, ${t.records_output} accepted, ${bad} rejected${bad ? ` [${list(t.quality.reasons)}]` : ""}`);
  const hint = loaded.status === "SKIPPED" ? " (already loaded; --force reloads it)" : loaded.status === "HELD" ? " (approve or reject it: npm run tui, tab 2, or npm run batch)" : "";
  console.log(`  load:      ${loaded.status}${hint}${loaded.reason && loaded.status !== "SKIPPED" ? `\n             ${loaded.reason}` : ""}`);
  for (const [table, s] of Object.entries(loaded.tables)) {
    console.log(`    ${table.padEnd(19)} received ${String(s.received).padStart(4)}  inserted ${String(s.inserted).padStart(4)}  updated ${String(s.updated).padStart(3)}  unchanged ${String(s.unchanged).padStart(4)}  rejected ${s.rejected}`);
  }
  const rows = [
    ...extracted.rejected.map((r) => `CSV row ${r.row} ${r.external_id ?? "(no id)"}: ${r.reason}`),
    ...t.rejected.map((r) => `CSV row ${r.source_row ?? r.index} ${r.external_id ?? "(no id)"}: ${r.reason} (${r.rule_id})`),
  ];
  for (const line of rows.slice(0, 10)) console.log(`    - ${line}`);
  if (rows.length > 10) console.log(`    - ... and ${rows.length - 10} more`);
  console.log(`  warehouse: ${total} sales`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(config.dbPath)) {
    throw new Error(`database ${config.dbPath} does not exist - run "npm run db:init" first`);
  }
  const prepared = prepare(opts);

  const db = openWarehouse(config.dbPath);
  try {
    ensureSchema(db);
    if (opts.reset) clearWarehouse(db);
    const id = runId("SEED");
    const { handover, tables } = prepared.transformed;
    const loaded = runLoad(db, { run_id: id, handover, tables, force: opts.force }, { dbPath: config.dbPath, config });
    const sales = loaded.tables.fact_sales || {};
    const summary = `run ${id}, batch ${loaded.batch_id}: ${loaded.status}; sales +${sales.inserted || 0} new, ${sales.updated || 0} updated, ${sales.unchanged || 0} unchanged`;
    db.prepare("INSERT INTO notifications (channel, subject, body, sent_at) VALUES ('log', ?, ?, ?)").run(`ETL seed ${loaded.status.toLowerCase()}`, summary, new Date().toISOString());
    report(opts, prepared, loaded, db.prepare("SELECT COUNT(*) AS n FROM fact_sales").get().n);
    if (loaded.status === "FAILED" || loaded.status === "REJECTED") process.exitCode = 1;
  } finally {
    db.close();
  }
}

try {
  main();
} catch (err) {
  if (err instanceof NothingToDo) {
    console.log(err.message);
    process.exit(0);
  }
  if (err instanceof Blocked) {
    console.error(err.message);
    if (!/Nothing was cleared/.test(err.message)) console.error(`  Nothing was written to ${rel(config.dbPath)}.`);
  } else console.error(`Seed failed: ${err.message}`);
  process.exit(1);
}
