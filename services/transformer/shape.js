// Stage 2 cleaning, standardization and business rules: turns the accepted
// transactions (validate.js) into the dimensional tables the loader writes.
// Pure logic, unit-tested in test/transformer.test.js. Rule IDs match
// docs/transformer.md sections 3 to 5.
//
//   C-14  trim whitespace in text attributes          (modify)
//   S-06  payment method -> standard code (GCASH ...)  (modify)
//   S-07  store_id, cashier_id, sku -> uppercase       (modify)
//   S-08  transaction_ts -> business date + hour       (derive)
//   B-01  line_total_minor = qty x unit_price_minor    (derive)
//   B-02  gross, discount and net amounts per sale     (derive)
//   B-03  item_count = sum of qty                      (derive)
//   B-04  display names for stores and payment methods (derive)
//   B-05  calendar attributes for dim_date             (derive)
//   B-06  latest product name per SKU for dim_product  (derive, SCD 2 input)
//
// Output tables use natural keys only (store_id, product_id, ...). Surrogate
// keys are assigned by the loader, which owns the target database.

"use strict";

const { moneyToMinor } = require("./validate");
const { parseTz, localParts, localDate, dateAttributes } = require("../shared/time");

const PAYMENT_CODES = {
  cash: "CASH",
  gcash: "GCASH",
  maya: "MAYA",
  paymaya: "MAYA",
  card: "CARD",
  creditcard: "CARD",
  debitcard: "CARD",
  credit: "CARD",
  debit: "CARD",
};
const PAYMENT_NAMES = { CASH: "Cash", GCASH: "GCash", MAYA: "Maya", CARD: "Card" };

// Order of the tables in the handover and in the load (dimensions first).
const TABLES = ["dim_date", "dim_store", "dim_cashier", "dim_payment_method", "dim_product", "fact_sales", "fact_sales_item"];

function text(value) {
  return typeof value === "string" || typeof value === "number" ? String(value) : null;
}

// Counts how many rows each rule changed or produced.
function counter() {
  const counts = {};
  return {
    counts,
    add(rule, n = 1) {
      counts[rule] = (counts[rule] || 0) + n;
    },
  };
}

// C-14 + S-07: trimmed, optionally uppercased text; null when blank.
function cleanCode(value, rules, upper = true) {
  const raw = text(value);
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed !== raw) rules.add("C-14");
  if (trimmed === "") return null;
  const out = upper ? trimmed.toUpperCase() : trimmed;
  if (upper && out !== trimmed) rules.add("S-07");
  return out;
}

// S-06: "gcash", "G-Cash", "PayMaya", "credit card" -> GCASH, GCASH, MAYA, CARD.
function paymentCode(value, rules) {
  const raw = text(value);
  if (raw === null || raw.trim() === "") return null;
  if (raw.trim() !== raw) rules.add("C-14");
  const squashed = raw.toLowerCase().replace(/[^a-z0-9]/g, "");
  const code = PAYMENT_CODES[squashed] || raw.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  if (code !== raw) rules.add("S-06");
  return code;
}

// B-04: "STORE-NASUGBU" -> "Nasugbu"; "MAIN_BRANCH" -> "Main Branch".
function storeName(storeId) {
  const base = storeId.replace(/^STORE[-_ ]*/, "") || storeId;
  return base
    .toLowerCase()
    .split(/[-_ ]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(" ");
}

function paymentName(code) {
  return PAYMENT_NAMES[code] || storeName(code);
}

// Shapes accepted transactions into { tables, rules_applied, control_totals }.
function shapeBatch(transactions, businessTz = "+08:00") {
  const offset = parseTz(businessTz) ?? 480;
  const rules = counter();
  const dims = { dim_date: new Map(), dim_store: new Map(), dim_cashier: new Map(), dim_payment_method: new Map(), dim_product: new Map() };
  const factSales = [];
  const factItems = [];

  // Oldest first, so B-06 keeps the newest product name and SCD 2 dates line up.
  const ordered = [...transactions].sort((a, b) => (a.transaction_ts < b.transaction_ts ? -1 : a.transaction_ts > b.transaction_ts ? 1 : 0));

  for (const tx of ordered) {
    const p = tx.payload || {};
    const saleDate = localDate(tx.transaction_ts, offset); // S-08
    const date = dateAttributes(saleDate); // B-05
    const hour = localParts(tx.transaction_ts, offset).h;
    rules.add("S-08");
    if (!dims.dim_date.has(date.date_key)) dims.dim_date.set(date.date_key, date);

    const storeId = cleanCode(p.store_id, rules);
    const cashierId = cleanCode(p.cashier_id, rules);
    const payment = paymentCode(p.payment_method, rules);
    if (storeId && !dims.dim_store.has(storeId)) {
      dims.dim_store.set(storeId, { store_id: storeId, store_name: storeName(storeId) });
      rules.add("B-04");
    }
    if (cashierId && !dims.dim_cashier.has(cashierId)) dims.dim_cashier.set(cashierId, { cashier_id: cashierId });
    if (payment && !dims.dim_payment_method.has(payment)) {
      dims.dim_payment_method.set(payment, { payment_method: payment, payment_method_name: paymentName(payment) });
      rules.add("B-04");
    }

    const discount = p.discount === undefined ? 0 : moneyToMinor(p.discount);
    const items = Array.isArray(p.items) ? p.items : [];
    let gross = 0;
    let itemCount = 0;
    items.forEach((item, i) => {
      const productId = cleanCode(item.sku, rules) || cleanCode(item.name, rules);
      const productName = cleanCode(item.name, rules, false) || productId;
      const unit = moneyToMinor(item.unit_price);
      const lineTotal = item.qty * unit; // B-01
      rules.add("B-01");
      gross += lineTotal;
      itemCount += item.qty;
      const known = dims.dim_product.get(productId);
      if (!known || known.product_name !== productName) {
        // B-06: the newest name wins; effective_from is when it was first seen.
        dims.dim_product.set(productId, { product_id: productId, product_name: productName, effective_from: tx.transaction_ts });
      }
      factItems.push({
        source: tx.source,
        transaction_id: tx.external_id,
        line_no: i + 1,
        product_id: productId,
        date_key: date.date_key,
        qty: item.qty,
        unit_price_minor: unit,
        line_total_minor: lineTotal,
      });
    });
    if (!items.length) gross = tx.amount_minor + discount; // a sale recorded without line items
    rules.add("B-02");
    if (items.length) rules.add("B-03");

    factSales.push({
      source: tx.source,
      transaction_id: tx.external_id,
      date_key: date.date_key,
      sale_hour: hour,
      store_id: storeId,
      cashier_id: cashierId,
      payment_method: payment,
      transaction_ts: tx.transaction_ts,
      currency: tx.currency,
      gross_amount_minor: gross,
      discount_minor: discount,
      net_amount_minor: tx.amount_minor,
      item_count: itemCount,
      dedupe_hash: tx.dedupe_hash,
    });
  }

  const tables = {
    dim_date: [...dims.dim_date.values()].sort((a, b) => a.date_key - b.date_key),
    dim_store: [...dims.dim_store.values()],
    dim_cashier: [...dims.dim_cashier.values()],
    dim_payment_method: [...dims.dim_payment_method.values()],
    dim_product: [...dims.dim_product.values()],
    fact_sales: factSales,
    fact_sales_item: factItems,
  };
  return { tables, rules_applied: rules.counts, control_totals: controlTotals(tables) };
}

// Row counts per table and the money totals the loader reconciles against.
function controlTotals(tables) {
  const sum = (rows, col) => rows.reduce((s, r) => s + (Number.isFinite(r[col]) ? r[col] : 0), 0);
  const totals = {};
  for (const t of TABLES) totals[t] = { rows: (tables[t] || []).length };
  const sales = tables.fact_sales || [];
  const items = tables.fact_sales_item || [];
  Object.assign(totals.fact_sales, {
    net_amount_minor: sum(sales, "net_amount_minor"),
    gross_amount_minor: sum(sales, "gross_amount_minor"),
    discount_minor: sum(sales, "discount_minor"),
  });
  Object.assign(totals.fact_sales_item, { qty: sum(items, "qty"), line_total_minor: sum(items, "line_total_minor") });
  return totals;
}

module.exports = { TABLES, PAYMENT_CODES, shapeBatch, controlTotals, storeName, paymentName };
