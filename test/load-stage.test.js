// Stage 3 load, end to end in-process: a real CSV goes through the extractor
// and the transformer, and the loader writes it into a temp warehouse.
// Covers load order and the Unknown member, idempotent reruns, rollback on a
// failed post-load check, retries, HELD -> approve / reject, row rejects
// within the tolerance and SCD2 on dim_product.

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { tempDir } = require("./helpers");
const { extractBatch } = require("../services/extractor/batch");
const { transformHandover } = require("../services/transformer/handover");
const { openWarehouse, ensureSchema, TARGET_TABLES } = require("../services/loader/schema");
const { runLoad, approveBatch, rejectBatch } = require("../services/loader/store");

const STAGE2 = { businessTz: "+08:00", maxRejectRatio: 0.6, reviewRejectRatio: 0.05 };
const HEADER = "id,timestamp,amount,currency,store_id,cashier_id,payment_method,discount,items";

// One CSV line; items as [sku, name, qty, unit price].
function line(id, ts, items, { store = "STORE-LIPA", cashier = "C-101", pay = "gcash", discount = "0.00" } = {}) {
  const list = items.map(([sku, name, qty, price]) => ({ sku, name, qty, unit_price: price }));
  const total = list.reduce((s, i) => s + i.qty * Math.round(Number(i.unit_price) * 100), 0) - Math.round(Number(discount) * 100);
  const json = JSON.stringify(list).replace(/"/g, '""');
  return `${id},${ts},${(total / 100).toFixed(2)},PHP,${store},${cashier},${pay},${discount},"${json}"`;
}

const SALES = [
  line("T-1", "2026-11-01T02:00:00.000Z", [["SAL-001", "Classic Salsa Roja 250g", 2, "149.00"]]),
  line("T-2", "2026-11-01T05:30:00.000Z", [["SAL-002", "Salsa Verde 250g", 1, "159.00"], ["CHP-001", "Tortilla Chips 200g", 1, "99.00"]], { pay: "cash", discount: "10.00" }),
  line("T-3", "2026-11-02T09:15:00.000Z", [["SAL-001", "Classic Salsa Roja 250g", 1, "149.00"]], { store: "STORE-NASUGBU", cashier: "C-102", pay: "maya" }),
  line("T-4", "2026-11-02T11:00:00.000Z", [["CHP-001", "Tortilla Chips 200g", 3, "99.00"]], { store: "STORE-BATANGAS", pay: "card" }),
];

// CSV -> Stage 1 -> Stage 2 -> load request.
function batchFrom(lines, dir = tempDir("etl-test-load-")) {
  const file = path.join(dir, "transactions.csv");
  fs.writeFileSync(file, [HEADER, ...lines].join("\n") + "\n");
  const extraction = extractBatch(file);
  const out = transformHandover(extraction.transactions, { extraction, config: STAGE2 });
  return { run_id: `RUN_TEST_${Math.random().toString(16).slice(2, 8)}`, handover: out.handover, tables: out.tables };
}

function warehouse(overrides = {}) {
  const dbPath = path.join(tempDir("etl-test-wh-"), "pos.db");
  const db = openWarehouse(dbPath);
  ensureSchema(db);
  const config = { dbPath, loadRejectTolerance: 0.01, loadMaxAttempts: 3, minFreeDiskMb: 0, ...overrides };
  const load = (request, extra = {}) => runLoad(db, request, { dbPath, config, ...extra });
  const count = (sql, ...args) => db.prepare(sql).get(...args).n;
  return { db, dbPath, config, load, count };
}

const results = (checks) => Object.fromEntries(checks.map((c) => [c.check, c.result]));

test("loads a batch: dims before facts, every check passes, the log reconciles", (t) => {
  const w = warehouse();
  t.after(() => w.db.close());
  const r = w.load(batchFrom(SALES));

  assert.equal(r.status, "SUCCESS", r.reason);
  assert.equal(r.decision, "APPROVED");
  assert.equal(r.pre_load.result, "PASS");
  assert.ok(r.post_load.checks.every((c) => c.result === "PASS"), JSON.stringify(r.post_load.checks));
  assert.deepEqual(Object.keys(r.tables), TARGET_TABLES, "tables are loaded in dependency order");
  assert.equal(r.tables.fact_sales.inserted, 4);
  assert.equal(r.tables.fact_sales_item.inserted, 5);

  assert.equal(w.count("SELECT COUNT(*) AS n FROM fact_sales"), 4);
  assert.equal(w.count("SELECT COUNT(*) AS n FROM dim_store WHERE store_key > 0"), 3);
  assert.equal(w.count("SELECT SUM(net_amount_minor) AS n FROM fact_sales"), 29800 + 24800 + 14900 + 29700);
  assert.deepEqual(w.db.prepare("PRAGMA foreign_key_check").all(), []);

  const log = w.db.prepare("SELECT table_name, status, records_received, pre_load_result, post_load_result FROM load_log WHERE run_id = ?").all(r.run_id);
  assert.equal(log.length, TARGET_TABLES.length);
  assert.ok(log.every((l) => l.status === "SUCCESS" && l.pre_load_result === "PASS" && l.post_load_result === "PASS"));
  const batch = w.db.prepare("SELECT * FROM etl_batches WHERE batch_id = ?").get(r.batch_id);
  assert.equal(batch.status, "SUCCESS");
  assert.ok(batch.published_at);
  assert.equal(batch.records_received, batch.records_loaded + batch.records_rejected);
});

test("a sale with no store loads against the Unknown member (key 0)", (t) => {
  const w = warehouse();
  t.after(() => w.db.close());
  // 1 of 60 sales without a store stays under Stage 2's 2% optional-null limit.
  const many = Array.from({ length: 59 }, (_, i) =>
    line(`U-${i}`, `2026-11-03T${String(1 + (i % 12)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000Z`, [["SAL-001", "Classic Salsa Roja 250g", 1, "149.00"]])
  );
  many.push(line("U-none", "2026-11-03T13:00:00.000Z", [["SAL-001", "Classic Salsa Roja 250g", 1, "149.00"]], { store: "" }));
  const r = w.load(batchFrom(many));
  assert.equal(r.status, "SUCCESS", r.reason);
  assert.equal(w.count("SELECT store_key AS n FROM fact_sales WHERE transaction_id = 'U-none'"), 0);
  assert.equal(w.db.prepare("SELECT store_name FROM dim_store WHERE store_key = 0").get().store_name, "Unknown store");
  assert.match(r.post_load.checks.find((c) => c.check === "unknown_members").detail, /1 sale\(s\) have no store/);
});

test("a rerun of the same batch is skipped; a forced reload changes nothing", (t) => {
  const w = warehouse();
  t.after(() => w.db.close());
  const request = batchFrom(SALES);
  w.load(request);

  const again = w.load({ ...request, run_id: "RUN_TEST_again" });
  assert.equal(again.status, "SKIPPED");
  assert.equal(results(again.pre_load.checks).duplicate_batch, "SKIP");

  const forced = w.load({ ...request, run_id: "RUN_TEST_force", force: true });
  assert.equal(forced.status, "SUCCESS", forced.reason);
  assert.equal(forced.tables.fact_sales.inserted, 0);
  assert.equal(forced.tables.fact_sales.unchanged, 4);
  assert.equal(forced.tables.fact_sales_item.unchanged, 5);
  assert.equal(w.count("SELECT COUNT(*) AS n FROM fact_sales"), 4);
});

test("a corrected sale is updated in place and its removed line is deleted", (t) => {
  const w = warehouse();
  t.after(() => w.db.close());
  w.load(batchFrom(SALES));
  const fixed = [...SALES];
  fixed[1] = line("T-2", "2026-11-01T05:30:00.000Z", [["SAL-002", "Salsa Verde 250g", 1, "159.00"]], { pay: "cash" });
  const r = w.load(batchFrom(fixed));
  assert.equal(r.status, "SUCCESS", r.reason);
  assert.equal(r.tables.fact_sales.updated, 1);
  assert.equal(r.tables.fact_sales_item.deleted, 1);
  assert.equal(w.count("SELECT net_amount_minor AS n FROM fact_sales WHERE transaction_id = 'T-2'"), 15900);
  assert.equal(w.count("SELECT COUNT(*) AS n FROM fact_sales_item"), 4);
});

test("a failed post-load check rolls the whole load back; retries end in REJECTED", (t) => {
  const w = warehouse({ loadMaxAttempts: 2 });
  t.after(() => w.db.close());
  const request = batchFrom(SALES);
  request.handover.control_totals.fact_sales.net_amount_minor += 1; // tampered after Stage 2

  const first = w.load(request);
  assert.equal(first.status, "FAILED");
  assert.equal(results(first.post_load.checks).amount_reconciliation, "FAIL");
  assert.equal(w.count("SELECT COUNT(*) AS n FROM fact_sales"), 0, "nothing is kept");
  assert.equal(w.count("SELECT COUNT(*) AS n FROM dim_store WHERE store_key > 0"), 0, "dimensions roll back too");
  assert.ok(w.db.prepare("SELECT status FROM load_log WHERE run_id = ?").all(first.run_id).every((l) => l.status === "ROLLED_BACK"));

  const second = w.load({ ...request, run_id: "RUN_TEST_retry" });
  assert.equal(second.status, "REJECTED", "the last allowed attempt failing rejects the batch");
  assert.equal(second.attempts, 2);
  assert.equal(w.load({ ...request, run_id: "RUN_TEST_third" }).status, "SKIPPED");
});

test("MANUAL_REVIEW is HELD with nothing written; approve loads it from staging", (t) => {
  const w = warehouse();
  t.after(() => w.db.close());
  const request = batchFrom(SALES);
  request.handover.status = "MANUAL_REVIEW";
  request.handover.issues = [{ check: "reject_rate_review", severity: "Non-critical", result: "WARNING", detail: "1/20 bad (5%)" }];

  const held = w.load(request);
  assert.equal(held.status, "HELD");
  assert.equal(held.decision, "MANUAL_REVIEW");
  assert.match(held.reason, /reject_rate_review/);
  assert.equal(w.count("SELECT COUNT(*) AS n FROM fact_sales"), 0);
  assert.ok(w.count("SELECT COUNT(*) AS n FROM stg_load_rows WHERE batch_id = ?", held.batch_id) > 0, "rows are staged for the reviewer");
  assert.equal(w.load({ ...request, run_id: "RUN_TEST_tick" }).status, "SKIPPED", "the scheduler does not reload a HELD batch");

  const ok = approveBatch(w.db, { batch_id: held.batch_id, reviewer: "Ana", run_id: "RUN_TEST_approve" }, { dbPath: w.dbPath, config: w.config });
  assert.equal(ok.status, "SUCCESS", ok.reason);
  assert.equal(ok.reason, "approved by Ana");
  assert.equal(w.count("SELECT COUNT(*) AS n FROM fact_sales"), 4);
  assert.equal(w.count("SELECT COUNT(*) AS n FROM stg_load_rows"), 0, "staging is cleared after the load");
  assert.equal(w.db.prepare("SELECT reviewed_by FROM etl_batches WHERE batch_id = ?").get(held.batch_id).reviewed_by, "Ana");

  // A forced reload of the approved batch keeps the approval instead of holding it again.
  const forced = w.load({ ...request, run_id: "RUN_TEST_force", force: true });
  assert.equal(forced.status, "SUCCESS", forced.reason);
  assert.equal(forced.tables.fact_sales.unchanged, 4);
  assert.equal(w.db.prepare("SELECT status, reviewed_by FROM etl_batches WHERE batch_id = ?").get(held.batch_id).reviewed_by, "Ana");

  assert.equal(approveBatch(w.db, { batch_id: held.batch_id, reviewer: "Ana", run_id: "RUN_TEST_x" }, { dbPath: w.dbPath, config: w.config }).error.status, 409);
  assert.equal(approveBatch(w.db, { batch_id: "BATCH_nope", reviewer: "Ana", run_id: "RUN_TEST_y" }, { dbPath: w.dbPath, config: w.config }).error.status, 404);
});

test("a reviewer can reject a HELD batch; a REJECTED handover loads nothing", (t) => {
  const w = warehouse();
  t.after(() => w.db.close());
  const request = batchFrom(SALES);
  request.handover.status = "MANUAL_REVIEW";
  const held = w.load(request);
  const no = rejectBatch(w.db, { batch_id: held.batch_id, reviewer: "Ana", reason: "export ran twice" });
  assert.equal(no.status, "REJECTED");
  assert.match(w.db.prepare("SELECT reason FROM etl_batches WHERE batch_id = ?").get(held.batch_id).reason, /export ran twice/);
  assert.equal(rejectBatch(w.db, { batch_id: held.batch_id, reviewer: "Ana", reason: "again" }).error.status, 409);

  const bad = batchFrom(SALES.slice(0, 3));
  bad.handover.status = "REJECTED";
  const r = w.load(bad);
  assert.equal(r.status, "REJECTED");
  assert.equal(results(r.pre_load.checks).handover_status, "FAIL");
  assert.equal(w.count("SELECT COUNT(*) AS n FROM fact_sales"), 0);
});

test("a row that breaks a constraint is rejected alone, with its lines; within tolerance the batch is HELD", (t) => {
  const w = warehouse({ loadRejectTolerance: 0.5 });
  t.after(() => w.db.close());
  const request = batchFrom(SALES);
  const sale = request.tables.fact_sales.find((s) => s.transaction_id === "T-2");
  sale.net_amount_minor += 100; // breaks CHECK (net = gross - discount)
  request.handover.control_totals.fact_sales.net_amount_minor += 100;

  const held = w.load(request);
  assert.equal(held.status, "HELD", held.reason);
  assert.equal(results(held.post_load.checks).load_reject_rate, "WARNING");
  assert.equal(w.count("SELECT COUNT(*) AS n FROM fact_sales"), 0, "a warning rolls back until someone approves");

  const ok = approveBatch(w.db, { batch_id: held.batch_id, reviewer: "Ana", run_id: "RUN_TEST_ok" }, { dbPath: w.dbPath, config: w.config });
  assert.equal(ok.status, "SUCCESS", ok.reason);
  assert.equal(ok.tables.fact_sales.rejected, 1);
  assert.equal(ok.tables.fact_sales_item.rejected, 2, "both lines of the rejected sale");
  const codes = w.db.prepare("SELECT error_code FROM load_rejects WHERE run_id = ? ORDER BY reject_id").all(ok.run_id).map((r) => r.error_code);
  assert.deepEqual(codes, ["constraint_violation", "parent_rejected", "parent_rejected"]);
  assert.equal(w.count("SELECT COUNT(*) AS n FROM fact_sales"), 3);
  const b = w.db.prepare("SELECT records_received, records_loaded, records_rejected FROM etl_batches WHERE batch_id = ?").get(held.batch_id);
  assert.equal(b.records_received, b.records_loaded + b.records_rejected);
});

test("SCD2: a renamed product closes the old row and opens a new current one", (t) => {
  const w = warehouse();
  t.after(() => w.db.close());
  w.load(batchFrom(SALES));
  const later = line("T-5", "2026-11-20T03:00:00.000Z", [["SAL-001", "Classic Salsa Roja 300g", 1, "169.00"]]);
  const r = w.load(batchFrom([later]));
  assert.equal(r.status, "SUCCESS", r.reason);

  const rows = w.db.prepare("SELECT product_name, effective_to, is_current FROM dim_product WHERE product_id = 'SAL-001' ORDER BY effective_from").all();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].is_current, 0);
  assert.ok(rows[0].effective_to, "the old version is closed");
  assert.deepEqual([rows[1].product_name, rows[1].is_current], ["Classic Salsa Roja 300g", 1]);
  // Older sales keep pointing at the version that was current when they happened.
  const names = w.db.prepare(
    "SELECT f.transaction_id AS id, p.product_name AS name FROM fact_sales_item i JOIN fact_sales f USING (sales_key) JOIN dim_product p USING (product_key) WHERE p.product_id = 'SAL-001' ORDER BY f.transaction_id"
  ).all();
  assert.deepEqual(names.map((n) => n.name), ["Classic Salsa Roja 250g", "Classic Salsa Roja 250g", "Classic Salsa Roja 300g"]);
});
