// Load contract (services/loader/contract.js): what POST /load accepts and
// what every handover row must look like.

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadRequestProblem, rowProblem, unknownColumns, naturalKey } = require("../services/loader/contract");
const { TARGET_TABLES } = require("../services/loader/schema");

function request(overrides = {}) {
  const tables = Object.fromEntries(TARGET_TABLES.map((t) => [t, []]));
  return {
    run_id: "RUN_20261201_000000_abcd",
    handover: {
      status: "APPROVED",
      batch_id: "BATCH_20261201_0123456789",
      batch_window: { start: "2026-12-01T00:00:00.000Z", end: "2026-12-01T10:00:00.000Z" },
      transformation_run_id: "TRN_20261201_000000_abcd",
      parent_run_id: "EXT_20261201_000000_abcd",
      records_output: 0,
      control_totals: {},
      code_version: "v0.2.0",
      issues: [],
    },
    tables,
    ...overrides,
  };
}

const sale = (overrides = {}) => ({
  source: "csv",
  transaction_id: "T-1",
  date_key: 20261201,
  sale_hour: 10,
  store_id: "STORE-LIPA",
  cashier_id: "C-101",
  payment_method: "GCASH",
  transaction_ts: "2026-12-01T02:00:00.000Z",
  currency: "PHP",
  gross_amount_minor: 29800,
  discount_minor: 0,
  net_amount_minor: 29800,
  item_count: 2,
  dedupe_hash: "a".repeat(64),
  ...overrides,
});

test("accepts a well-formed request, including an empty batch", () => {
  assert.equal(loadRequestProblem(request()), null);
  assert.equal(loadRequestProblem(request({ force: true })), null);
});

test("the request is an object with known fields and a valid run_id", () => {
  assert.match(loadRequestProblem(null), /JSON object/);
  assert.match(loadRequestProblem([]), /JSON object/);
  assert.match(loadRequestProblem(request({ transactions: [] })), /unknown field\(s\): transactions/);
  for (const run_id of ["-lead", "has space", "semi;colon", "x".repeat(101), 7]) {
    assert.match(loadRequestProblem(request({ run_id })), /run_id must be 1-100/, String(run_id));
  }
  assert.match(loadRequestProblem(request({ force: "yes" })), /force must be true or false/);
});

test("the handover carries status, ids, counts and control totals", () => {
  const h = request().handover;
  const withHandover = (patch) => request({ handover: { ...h, ...patch } });
  assert.match(loadRequestProblem(request({ handover: undefined })), /handover must be an object/);
  assert.match(loadRequestProblem(withHandover({ status: "OK" })), /handover.status must be one of: APPROVED, MANUAL_REVIEW, REJECTED/);
  assert.match(loadRequestProblem(withHandover({ batch_id: "" })), /handover.batch_id/);
  assert.match(loadRequestProblem(withHandover({ transformation_run_id: "a b" })), /handover.transformation_run_id/);
  assert.match(loadRequestProblem(withHandover({ records_output: -1 })), /records_output/);
  assert.match(loadRequestProblem(withHandover({ control_totals: null })), /control_totals/);
  assert.match(loadRequestProblem(withHandover({ batch_window: "today" })), /batch_window/);
  assert.match(loadRequestProblem(withHandover({ extra: 1 })), /handover has unknown field\(s\): extra/);
  for (const status of ["APPROVED", "MANUAL_REVIEW", "REJECTED"]) assert.equal(loadRequestProblem(withHandover({ status })), null, status);
});

test("tables has exactly one array per target table, of objects", () => {
  const { tables } = request();
  assert.match(loadRequestProblem(request({ tables: [] })), /tables must be an object/);
  const { dim_store, ...missing } = tables;
  assert.match(loadRequestProblem(request({ tables: missing })), /missing array\(s\): dim_store/);
  assert.match(loadRequestProblem(request({ tables: { ...tables, transactions: [] } })), /unknown table\(s\): transactions/);
  assert.match(loadRequestProblem(request({ tables: { ...tables, fact_sales: [null] } })), /tables.fact_sales\[0\] must be an object/);
});

test("rowProblem type-checks every column a table writes", () => {
  assert.equal(rowProblem("fact_sales", sale()), null);
  assert.equal(rowProblem("fact_sales", sale({ store_id: null, cashier_id: undefined })), null, "optional lookups may be empty");
  assert.match(rowProblem("fact_sales", sale({ transaction_ts: "2026-12-01" })), /transaction_ts has the wrong type/);
  assert.match(rowProblem("fact_sales", sale({ sale_hour: 24 })), /sale_hour/);
  assert.match(rowProblem("fact_sales", sale({ currency: "php" })), /currency/);
  assert.match(rowProblem("fact_sales", sale({ net_amount_minor: 1.5 })), /net_amount_minor/);
  assert.match(rowProblem("fact_sales", sale({ dedupe_hash: "h1" })), /dedupe_hash/);
  assert.match(rowProblem("fact_sales", sale({ transaction_id: undefined })), /transaction_id is missing/);
  assert.match(rowProblem("dim_date", { date_key: 20261301 }), /full_date|date_key/);
  assert.match(rowProblem("dim_product", { product_id: "SAL-001", product_name: "Salsa", effective_from: "yesterday" }), /effective_from/);
  assert.equal(rowProblem("dim_store", { store_id: "STORE-LIPA", store_name: "Lipa" }), null);
});

test("unknownColumns reports schema drift; naturalKey joins the match key", () => {
  const { tables } = request();
  assert.deepEqual(unknownColumns(tables), {});
  tables.fact_sales.push({ ...sale(), loyalty_id: "L-1" });
  assert.deepEqual(unknownColumns(tables), { fact_sales: ["loyalty_id"] });
  assert.equal(naturalKey("fact_sales", sale()), "csv|T-1");
  assert.equal(naturalKey("fact_sales_item", { source: "csv", transaction_id: "T-1", line_no: 2 }), "csv|T-1|2");
});
