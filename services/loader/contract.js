// The load contract: what POST /load accepts (request shape, a 400 when it is
// wrong) and what every row of every handover table must look like (a row
// that breaks it is rejected by the load, not written). It mirrors the
// transformed data contract in docs/transformer.md section 6.
// Unit-tested in test/loader.test.js.

"use strict";

const { RUN_ID_RE } = require("../shared/ids");
const { TARGET_TABLES } = require("./schema");

const HANDOVER_STATUSES = ["APPROVED", "MANUAL_REVIEW", "REJECTED"];
const HANDOVER_FIELDS = new Set([
  "status", "batch_id", "batch_window", "transformation_run_id", "parent_run_id",
  "records_output", "control_totals", "code_version", "issues",
]);
const REQUEST_FIELDS = new Set(["run_id", "handover", "tables", "force"]);

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const TYPES = {
  text: (v) => typeof v === "string" && v.trim() !== "" && v.length <= 200,
  optText: (v) => v === null || v === undefined || TYPES.text(v),
  int: (v) => Number.isSafeInteger(v),
  count: (v) => Number.isSafeInteger(v) && v >= 0,
  flag: (v) => v === 0 || v === 1,
  hour: (v) => Number.isInteger(v) && v >= 0 && v <= 23,
  date: (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v),
  dateKey: (v) => Number.isInteger(v) && v >= 19000101 && v <= 29991231,
  ts: (v) => typeof v === "string" && ISO_UTC.test(v) && !Number.isNaN(Date.parse(v)),
  currency: (v) => typeof v === "string" && /^[A-Z]{3}$/.test(v),
  hex64: (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v),
};

// table -> { key: natural key columns, columns: { column: type } }
const CONTRACT = {
  dim_date: {
    key: ["date_key"],
    columns: { date_key: "dateKey", full_date: "date", year: "int", quarter: "int", month: "int", month_name: "text", day: "int", day_of_week: "int", day_name: "text", is_weekend: "flag" },
  },
  dim_store: { key: ["store_id"], columns: { store_id: "text", store_name: "text" } },
  dim_cashier: { key: ["cashier_id"], columns: { cashier_id: "text" } },
  dim_payment_method: { key: ["payment_method"], columns: { payment_method: "text", payment_method_name: "text" } },
  dim_product: { key: ["product_id"], columns: { product_id: "text", product_name: "text", effective_from: "ts" } },
  fact_sales: {
    key: ["source", "transaction_id"],
    columns: {
      source: "text", transaction_id: "text", date_key: "dateKey", sale_hour: "hour", store_id: "optText", cashier_id: "optText",
      payment_method: "optText", transaction_ts: "ts", currency: "currency", gross_amount_minor: "int", discount_minor: "int",
      net_amount_minor: "int", item_count: "count", dedupe_hash: "hex64",
    },
  },
  fact_sales_item: {
    key: ["source", "transaction_id", "line_no"],
    columns: { source: "text", transaction_id: "text", line_no: "int", product_id: "text", date_key: "dateKey", qty: "int", unit_price_minor: "int", line_total_minor: "int" },
  },
};

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// null when the request can be processed, otherwise the first problem (400).
function loadRequestProblem(body) {
  if (!isObject(body)) return "body must be a JSON object";
  const extra = Object.keys(body).filter((k) => !REQUEST_FIELDS.has(k));
  if (extra.length) return `unknown field(s): ${extra.join(", ")}`;
  if (typeof body.run_id !== "string" || !RUN_ID_RE.test(body.run_id)) return "run_id must be 1-100 letters, digits, '-' or '_'";
  if (body.force !== undefined && typeof body.force !== "boolean") return "force must be true or false";

  const h = body.handover;
  if (!isObject(h)) return "handover must be an object (the transformer's handover)";
  const unknown = Object.keys(h).filter((k) => !HANDOVER_FIELDS.has(k));
  if (unknown.length) return `handover has unknown field(s): ${unknown.join(", ")}`;
  if (!HANDOVER_STATUSES.includes(h.status)) return `handover.status must be one of: ${HANDOVER_STATUSES.join(", ")}`;
  if (typeof h.batch_id !== "string" || !RUN_ID_RE.test(h.batch_id)) return "handover.batch_id must be 1-100 letters, digits, '-' or '_'";
  if (typeof h.transformation_run_id !== "string" || !RUN_ID_RE.test(h.transformation_run_id)) return "handover.transformation_run_id must be 1-100 letters, digits, '-' or '_'";
  if (!Number.isInteger(h.records_output) || h.records_output < 0) return "handover.records_output must be a non-negative integer";
  if (!isObject(h.control_totals)) return "handover.control_totals must be an object";
  if (h.batch_window !== undefined && !isObject(h.batch_window)) return "handover.batch_window must be an object";

  if (!isObject(body.tables)) return "tables must be an object of arrays, one per target table";
  const missing = TARGET_TABLES.filter((t) => !Array.isArray(body.tables[t]));
  if (missing.length) return `tables is missing array(s): ${missing.join(", ")}`;
  const extraTables = Object.keys(body.tables).filter((t) => !TARGET_TABLES.includes(t));
  if (extraTables.length) return `tables has unknown table(s): ${extraTables.join(", ")}`;
  for (const t of TARGET_TABLES) {
    const bad = body.tables[t].findIndex((row) => !isObject(row));
    if (bad >= 0) return `tables.${t}[${bad}] must be an object`;
  }
  return null;
}

// null when the row matches the contract, otherwise a readable problem.
function rowProblem(table, row) {
  const spec = CONTRACT[table];
  for (const [col, type] of Object.entries(spec.columns)) {
    if (!TYPES[type](row[col])) return `${col} ${row[col] === undefined ? "is missing" : `has the wrong type or format (${JSON.stringify(row[col]).slice(0, 40)})`}`;
  }
  return null;
}

// Columns present in the handover that the contract does not know: they are
// ignored and the pre-load check flags them (schema drift).
function unknownColumns(tables) {
  const out = {};
  for (const t of TARGET_TABLES) {
    const cols = new Set();
    for (const row of tables[t]) for (const k of Object.keys(row)) if (!(k in CONTRACT[t].columns)) cols.add(k);
    if (cols.size) out[t] = [...cols];
  }
  return out;
}

function naturalKey(table, row) {
  return CONTRACT[table].key.map((k) => (row[k] === undefined ? "" : String(row[k]))).join("|");
}

module.exports = { CONTRACT, HANDOVER_STATUSES, loadRequestProblem, rowProblem, unknownColumns, naturalKey };
