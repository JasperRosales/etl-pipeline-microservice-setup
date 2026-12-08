// Stage 3 pre-load and post-load validation.
//
// Every check returns { check, target, severity, criteria, result, detail }.
// result: PASS, WARNING (non-critical), FAIL (critical), and for the two
// checks that do not mean "broken": HOLD (handover waits for a reviewer) and
// SKIP (batch already loaded). Post-load checks run inside the load
// transaction, before COMMIT, so a critical failure rolls the batch back.

"use strict";

const fs = require("fs");
const path = require("path");
const { TARGET_TABLES, CONTROL_TABLES, expectedColumns } = require("./schema");
const { unknownColumns } = require("./contract");
const { splitKey } = require("./merge");

const MB = 1024 * 1024;

function make(check, target, severity, criteria) {
  return (result, detail) => ({ check, target, severity, criteria, result, detail });
}

function safely(fn, fail) {
  try {
    return fn();
  } catch (err) {
    return fail(err.message);
  }
}

function preLoadChecks({ db, dbPath, request, batch, approvedBy, config }) {
  const { handover, tables, force } = request;
  const checks = [];

  const conn = make("target_connection", "SQLite warehouse", "Critical", "SELECT 1 succeeds within the 5 s busy timeout");
  checks.push(safely(() => (db.prepare("SELECT 1 AS ok").get().ok === 1 ? conn("PASS", dbPath) : conn("FAIL", "unexpected answer")), (m) => conn("FAIL", m)));

  const write = make("write_permission", "SQLite warehouse", "Critical", "database file writable and the write lock can be taken");
  checks.push(safely(() => {
    fs.accessSync(dbPath, fs.constants.W_OK);
    db.exec("BEGIN IMMEDIATE");
    db.exec("ROLLBACK");
    return write("PASS", "write lock acquired and released");
  }, (m) => write("FAIL", m)));

  const schema = make("schema_match", "all target and control tables", "Critical", "every table and column of the contract exists with its type");
  checks.push(safely(() => {
    const problems = [];
    for (const [table, cols] of Object.entries(expectedColumns())) {
      const have = Object.fromEntries(db.prepare(`SELECT name, type FROM pragma_table_info('${table}')`).all().map((c) => [c.name, c.type]));
      if (!Object.keys(have).length) problems.push(`${table} missing`);
      else for (const [c, t] of Object.entries(cols)) if (have[c] !== t) problems.push(`${table}.${c} ${have[c] ? `is ${have[c]}, expected ${t}` : "missing"}`);
    }
    return problems.length ? schema("FAIL", problems.slice(0, 5).join("; ")) : schema("PASS", `${TARGET_TABLES.length + CONTROL_TABLES.length} tables match`);
  }, (m) => schema("FAIL", m)));

  const status = make("handover_status", "transformation handover", "Critical", "status = APPROVED (or MANUAL_REVIEW approved by a reviewer)");
  if (handover.status === "APPROVED") checks.push(status("PASS", `APPROVED by ${handover.transformation_run_id}`));
  else if (handover.status === "MANUAL_REVIEW" && approvedBy) checks.push(status("PASS", `MANUAL_REVIEW approved by ${approvedBy}`));
  else if (handover.status === "MANUAL_REVIEW") checks.push(status("HOLD", "Stage 2 asked for a manual review"));
  else checks.push(status("FAIL", "Stage 2 REJECTED this batch"));

  const counts = make("record_counts", "handover tables vs control totals", "Critical", "rows per table = handover control_totals; fact_sales rows = records_output");
  const wrong = TARGET_TABLES.filter((t) => !handover.control_totals[t] || handover.control_totals[t].rows !== tables[t].length);
  if (tables.fact_sales.length !== handover.records_output) wrong.push(`fact_sales != records_output ${handover.records_output}`);
  checks.push(wrong.length ? counts("FAIL", `mismatch: ${wrong.join(", ")}`) : counts("PASS", `${tables.fact_sales.length} sales, ${tables.fact_sales_item.length} lines`));

  const space = make("storage_space", "disk holding the database", "Critical", `free space >= ${config.minFreeDiskMb} MB + 3x the batch size`);
  checks.push(safely(() => {
    if (typeof fs.statfsSync !== "function") return space("WARNING", "free space unknown on this Node.js version");
    const st = fs.statfsSync(path.dirname(dbPath));
    const free = Number(st.bavail) * Number(st.bsize);
    const need = config.minFreeDiskMb * MB + 3 * Buffer.byteLength(JSON.stringify(tables));
    return free >= need ? space("PASS", `${Math.round(free / MB)} MB free`) : space("FAIL", `${Math.round(free / MB)} MB free, need ${Math.ceil(need / MB)} MB`);
  }, (m) => space("WARNING", m)));

  const dup = make("duplicate_batch", "etl_batches.batch_id", "Critical", "batch not already loaded with SUCCESS, held, or finally rejected");
  if (!batch) checks.push(dup("PASS", "new batch"));
  else if (batch.status === "SUCCESS") checks.push(force ? dup("PASS", "already loaded; force reload (idempotent rerun)") : dup("SKIP", `already loaded with SUCCESS at ${batch.published_at}`));
  else if (batch.status === "HELD") checks.push(approvedBy ? dup("PASS", `held batch approved by ${approvedBy}`) : dup("SKIP", "held for manual review"));
  else if (batch.status === "REJECTED") checks.push(force ? dup("PASS", "rejected before; force reload") : dup("SKIP", `rejected: ${batch.reason}`));
  else checks.push(dup("PASS", `retry after FAILED (attempt ${batch.attempts + 1} of ${config.loadMaxAttempts})`));

  const drift = make("handover_schema", "handover columns", "Non-critical", "no columns outside the data contract (extra columns are ignored)");
  const extra = unknownColumns(tables);
  checks.push(Object.keys(extra).length ? drift("WARNING", Object.entries(extra).map(([t, c]) => `${t}: ${c.join(", ")}`).join("; ")) : drift("PASS", "columns match the contract"));

  return checks;
}

function postLoadChecks(db, { stats, writer, handover, config }) {
  const checks = [];
  const all = Object.values(stats);
  db.exec("CREATE TEMP TABLE IF NOT EXISTS tmp_batch_sales (source TEXT NOT NULL, transaction_id TEXT NOT NULL, PRIMARY KEY (source, transaction_id))");
  db.exec("DELETE FROM tmp_batch_sales");
  const ins = db.prepare("INSERT OR IGNORE INTO tmp_batch_sales VALUES (?, ?)");
  for (const key of writer.acceptedSales.keys()) ins.run(...splitKey(key));
  const one = (sql) => db.prepare(sql).get().n;

  const recon = make("record_reconciliation", "all target tables", "Critical", "received = inserted + updated + unchanged + rejected");
  const off = all.filter((s) => s.received !== s.inserted + s.updated + s.unchanged + s.rejected).map((s) => s.table);
  const totals = all.reduce((t, s) => ({ received: t.received + s.received, loaded: t.loaded + s.inserted + s.updated + s.unchanged, rejected: t.rejected + s.rejected }), { received: 0, loaded: 0, rejected: 0 });
  checks.push(recon(off.length ? "FAIL" : "PASS", off.length ? `off in ${off.join(", ")}` : `${totals.received} = ${totals.loaded} loaded + ${totals.rejected} rejected`));

  const rows = make("row_count", "fact_sales, fact_sales_item for this batch", "Critical", "target rows for the batch = accepted handover rows");
  const sales = one("SELECT COUNT(*) AS n FROM fact_sales JOIN tmp_batch_sales USING (source, transaction_id)");
  const items = one("SELECT COUNT(*) AS n FROM fact_sales_item i JOIN fact_sales f USING (sales_key) JOIN tmp_batch_sales t ON t.source = f.source AND t.transaction_id = f.transaction_id");
  const wantSales = stats.fact_sales.received - stats.fact_sales.rejected;
  const wantItems = stats.fact_sales_item.received - stats.fact_sales_item.rejected;
  checks.push(rows(sales === wantSales && items === wantItems ? "PASS" : "FAIL", `sales ${sales}/${wantSales}, lines ${items}/${wantItems}`));

  const uniq = make("key_uniqueness", "fact_sales, fact_sales_item, dim_product", "Critical", "duplicate keys = 0; one current version per product");
  const dupes = one("SELECT COUNT(*) AS n FROM (SELECT 1 FROM fact_sales GROUP BY source, transaction_id HAVING COUNT(*) > 1)") +
    one("SELECT COUNT(*) AS n FROM (SELECT 1 FROM fact_sales_item GROUP BY sales_key, line_no HAVING COUNT(*) > 1)") +
    one("SELECT COUNT(*) AS n FROM (SELECT 1 FROM dim_product WHERE is_current = 1 GROUP BY product_id HAVING COUNT(*) > 1)");
  checks.push(uniq(dupes ? "FAIL" : "PASS", `${dupes} duplicate key(s)`));

  const ri = make("referential_integrity", "facts -> dimensions", "Critical", "PRAGMA foreign_key_check returns no rows");
  const orphans = db.prepare("PRAGMA foreign_key_check").all().length;
  checks.push(ri(orphans ? "FAIL" : "PASS", `${orphans} orphan row(s)`));

  const nn = make("not_null", "fact_sales required columns for this batch", "Critical", "no NULL in keys, timestamp, currency or amounts");
  const nulls = one(`SELECT COUNT(*) AS n FROM fact_sales JOIN tmp_batch_sales USING (source, transaction_id)
                     WHERE date_key IS NULL OR store_key IS NULL OR cashier_key IS NULL OR payment_method_key IS NULL
                        OR transaction_ts IS NULL OR currency IS NULL OR net_amount_minor IS NULL OR gross_amount_minor IS NULL`);
  checks.push(nn(nulls ? "FAIL" : "PASS", `${nulls} row(s) with a NULL`));

  const unknown = make("unknown_members", "dimension lookups", "Non-critical", "every non-empty natural key found its dimension row");
  const onUnknown = one("SELECT COUNT(*) AS n FROM fact_sales JOIN tmp_batch_sales USING (source, transaction_id) WHERE store_key = 0");
  const missText = Object.entries(writer.misses).filter(([, n]) => n).map(([k, n]) => `${k}: ${n}`).join(", ");
  checks.push(unknown(missText ? "WARNING" : "PASS", missText ? `lookup misses -> Unknown member (${missText})` : `0 misses; ${onUnknown} sale(s) have no store in the source`));

  const amount = make("amount_reconciliation", "fact_sales.net_amount_minor, fact_sales_item.line_total_minor", "Critical", "target sums for the batch = handover control totals - rejected rows");
  const sumRejected = (table, col) => stats[table].rejects.reduce((s, r) => s + (Number.isFinite(r.row[col]) ? r.row[col] : 0), 0);
  const net = one("SELECT COALESCE(SUM(net_amount_minor), 0) AS n FROM fact_sales JOIN tmp_batch_sales USING (source, transaction_id)");
  const lines = one("SELECT COALESCE(SUM(i.line_total_minor), 0) AS n FROM fact_sales_item i JOIN fact_sales f USING (sales_key) JOIN tmp_batch_sales t ON t.source = f.source AND t.transaction_id = f.transaction_id");
  const ct = handover.control_totals;
  const wantNet = (ct.fact_sales.net_amount_minor || 0) - sumRejected("fact_sales", "net_amount_minor");
  const wantLines = (ct.fact_sales_item.line_total_minor || 0) - sumRejected("fact_sales_item", "line_total_minor");
  checks.push(amount(net === wantNet && lines === wantLines ? "PASS" : "FAIL", `net ${net}/${wantNet}, lines ${lines}/${wantLines} centavos`));

  const rate = make("load_reject_rate", "all target tables", "Critical", `rejected = 0 passes; <= ${config.loadRejectTolerance * 100}% is a warning; more fails`);
  const ratio = totals.received ? totals.rejected / totals.received : 0;
  const pct = `${totals.rejected}/${totals.received} (${Math.round(ratio * 1000) / 10}%)`;
  checks.push(rate(ratio === 0 ? "PASS" : ratio <= config.loadRejectTolerance ? "WARNING" : "FAIL", pct));

  return checks;
}

// Overall result of a list of checks, worst first.
function overall(checks) {
  for (const r of ["FAIL", "SKIP", "HOLD", "WARNING"]) if (checks.some((c) => c.result === r)) return r;
  return "PASS";
}

module.exports = { preLoadChecks, postLoadChecks, overall };
