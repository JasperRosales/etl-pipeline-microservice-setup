// Builds one transformation run (Stage 2): validation (validate.js), shaping
// (shape.js), the data quality checks of docs/transformer.md section 7, the
// acceptance decision of section 10, and the handover the loader receives.
// Pure logic; the service adds only logging and the quarantine file.
//
// Decision: any Critical check FAILS -> REJECTED; otherwise any WARNING ->
// MANUAL_REVIEW; otherwise APPROVED.

"use strict";

const { transformBatch } = require("./validate");
const { shapeBatch, TABLES } = require("./shape");
const { assessBatch } = require("../shared/quality");
const { runId, sha256, batchId, windowOf, CODE_VERSION } = require("../shared/ids");

const NULL_RATE_LIMIT = 0.02; // optional attributes may be missing on at most 2% of sales

function check(name, target, severity, criteria, ok, detail, failAs = "FAIL") {
  return { check: name, target, severity, criteria, result: ok ? "PASS" : failAs, detail };
}

function duplicates(rows, keyOf) {
  const seen = new Set();
  let n = 0;
  for (const r of rows) {
    const k = keyOf(r);
    if (seen.has(k)) n++;
    seen.add(k);
  }
  return n;
}

function validationChecks(result, tables, quality) {
  const sales = tables.fact_sales;
  const items = tables.fact_sales_item;
  const has = (t, col) => new Set(tables[t].map((r) => r[col]));
  const stores = has("dim_store", "store_id");
  const cashiers = has("dim_cashier", "cashier_id");
  const payments = has("dim_payment_method", "payment_method");
  const dates = has("dim_date", "date_key");
  const products = has("dim_product", "product_id");
  const saleKeys = new Set(sales.map((s) => `${s.source}|${s.transaction_id}`));

  const dupes =
    duplicates(sales, (s) => `${s.source}|${s.transaction_id}`) +
    duplicates(items, (i) => `${i.source}|${i.transaction_id}|${i.line_no}`) +
    duplicates(tables.dim_product, (p) => p.product_id) +
    duplicates(tables.dim_store, (p) => p.store_id);
  const orphans =
    sales.filter((s) => !dates.has(s.date_key) || (s.store_id && !stores.has(s.store_id)) || (s.cashier_id && !cashiers.has(s.cashier_id)) || (s.payment_method && !payments.has(s.payment_method))).length +
    items.filter((i) => !saleKeys.has(`${i.source}|${i.transaction_id}`) || !products.has(i.product_id)).length;
  const REQUIRED = ["source", "transaction_id", "date_key", "transaction_ts", "currency", "gross_amount_minor", "discount_minor", "net_amount_minor", "item_count"];
  const nulls = sales.filter((s) => REQUIRED.some((c) => s[c] === null || s[c] === undefined)).length +
    items.filter((i) => [i.product_id, i.qty, i.unit_price_minor, i.line_total_minor].some((v) => v === null || v === undefined)).length;
  const rate = (col) => (sales.length ? sales.filter((s) => !s[col]).length / sales.length : 0);
  const worstNull = ["store_id", "cashier_id", "payment_method"].map((c) => [c, rate(c)]).sort((a, b) => b[1] - a[1])[0];
  const brokenMath = sales.filter((s) => s.net_amount_minor !== s.gross_amount_minor - s.discount_minor || s.discount_minor < 0).length;
  const inAmount = result.transactions.reduce((s, tx) => s + tx.amount_minor, 0);
  const outAmount = sales.reduce((s, f) => s + f.net_amount_minor, 0);
  const itemTotal = items.reduce((s, i) => s + i.line_total_minor, 0);
  const grossWithItems = sales.filter((s) => s.item_count > 0).reduce((s, f) => s + f.gross_amount_minor, 0);
  const currencies = [...new Set(sales.map((s) => s.currency))];
  const pct = (x) => `${Math.round(x * 1000) / 10}%`;

  return [
    check("record_reconciliation", "all output tables", "Critical", "records_read = records_output + records_rejected",
      result.rows_in === result.rows_out + result.rejected.length && sales.length === result.rows_out,
      `${result.rows_in} = ${result.rows_out} + ${result.rejected.length}`),
    check("key_uniqueness", "fact_sales, fact_sales_item, dim_product, dim_store", "Critical", "duplicate natural keys = 0", dupes === 0, `${dupes} duplicate key(s)`),
    check("referential_integrity", "facts -> dimensions in the handover", "Critical", "every fact key exists in its dimension", orphans === 0, `${orphans} orphan row(s)`),
    check("required_not_null", "fact_sales, fact_sales_item", "Critical", "required columns are never null", nulls === 0, `${nulls} row(s) with a null required column`),
    check("business_rules", "fact_sales amounts", "Critical", "net = gross - discount and discount >= 0", brokenMath === 0, `${brokenMath} sale(s) break the rule`),
    check("amount_reconciliation", "fact_sales.net_amount_minor, fact_sales_item.line_total_minor", "Critical",
      "sum(net) = sum(accepted amount_minor); sum(line totals) = sum(gross of sales with items)",
      inAmount === outAmount && itemTotal === grossWithItems, `net ${outAmount} vs input ${inAmount}; items ${itemTotal} vs gross ${grossWithItems}`),
    check("optional_null_rate", "fact_sales.store_id, cashier_id, payment_method", "Non-critical", `null rate <= ${pct(NULL_RATE_LIMIT)} per column`,
      worstNull[1] <= NULL_RATE_LIMIT, `${worstNull[0]} null on ${pct(worstNull[1])} of sales`, "WARNING"),
    check("single_currency", "fact_sales.currency", "Non-critical", "one currency per batch", currencies.length <= 1, currencies.join(", ") || "no sales", "WARNING"),
    check("reject_rate_review", "extracted + transformed rows", "Non-critical", `bad rows < ${pct(quality.reviewRatio)}`,
      quality.total === 0 || quality.ratio < quality.reviewRatio, `${quality.bad}/${quality.total} bad (${pct(quality.ratio)})`, "WARNING"),
    check("reject_rate_limit", "extracted + transformed rows", "Critical", `bad rows < ${pct(quality.maxRatio)}`,
      quality.ok, `${quality.bad}/${quality.total} bad (${pct(quality.ratio)})`),
  ];
}

function decide(checks) {
  if (checks.some((c) => c.result === "FAIL")) return "REJECTED";
  if (checks.some((c) => c.result === "WARNING")) return "MANUAL_REVIEW";
  return "APPROVED";
}

// input: raw transactions; extraction: Stage 1 metadata from the scheduler
// ({ run_id, batch_id, batch_window, rows_rejected }) or undefined.
function transformHandover(input, { extraction, config, now = Date.now(), id = runId("TRN", new Date(now)) }) {
  const startedAt = new Date(now);
  const result = transformBatch(input, now);
  const shaped = shapeBatch(result.transactions, config.businessTz);

  const extractRejected = Array.from({ length: (extraction && extraction.rows_rejected) || 0 }, () => ({ reason: "wrong_field_count" }));
  const quality = assessBatch({ transactions: input, rejected: extractRejected }, result, config.maxRejectRatio, config.reviewRejectRatio);
  const validation = validationChecks(result, shaped.tables, quality);
  const status = decide(validation);

  const rules = {};
  for (const r of result.rejected) rules[r.rule_id] = (rules[r.rule_id] || 0) + 1;
  for (const [rule, n] of Object.entries(shaped.rules_applied)) rules[rule] = (rules[rule] || 0) + n;

  const window = (extraction && extraction.batch_window) || windowOf(result.transactions.map((tx) => tx.transaction_ts));
  const batch = (extraction && extraction.batch_id) || batchId(window.end, sha256(JSON.stringify(input)));
  const finishedAt = new Date();

  const handover = {
    status,
    batch_id: batch,
    batch_window: window,
    transformation_run_id: id,
    parent_run_id: (extraction && extraction.run_id) || null,
    records_output: result.rows_out,
    control_totals: shaped.control_totals,
    code_version: CODE_VERSION,
    // Checks that did not pass, so the loader can say why a batch is held.
    issues: validation.filter((c) => c.result !== "PASS").map(({ check, severity, result, detail }) => ({ check, severity, result, detail })),
  };

  return {
    transformation_run_id: id,
    parent_run_id: handover.parent_run_id,
    batch_id: batch,
    batch_window: window,
    status,
    started_at: startedAt.toISOString(),
    finished_at: finishedAt.toISOString(),
    duration_ms: Math.max(0, finishedAt - startedAt),
    code_version: CODE_VERSION,
    records_read: result.rows_in,
    records_output: result.rows_out,
    records_rejected: result.rejected.length,
    rules_applied: rules,
    quality: { total: quality.total, bad: quality.bad, percent: quality.percent, reasons: quality.reasons },
    validation,
    handover,
    rows_in: result.rows_in,
    rows_out: result.rows_out,
    transactions: result.transactions,
    rejected: result.rejected,
    tables: shaped.tables,
  };
}

module.exports = { TABLES, transformHandover, validationChecks, decide };
