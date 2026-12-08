// Writes the test CSVs in data/samples/csv/, one scenario per file. Each one
// shows where a dataset stops (test/sample-csvs.test.js checks every file):
//
//   extractor gate (services/extractor/gate.js), nothing reaches Stage 2:
//     bad_file           missing-header-column, semicolon-delimited,
//                        unterminated-quote, not-utf8
//     no_rows            header-only, empty-file
//     too_many_bad_rows  edge-60pct-bad, mostly-bad-80pct, all-bad,
//                        broken-columns-70pct, duplicates-70pct,
//                        conflicting-duplicates-70pct, future-dates-75pct,
//                        amount-mismatch-65pct
//   Stage 2 MANUAL_REVIEW (loaded only after a reviewer approves):
//     few-bad-20pct, edge-59pct-bad, review-edge-5pct-bad,
//     review-mixed-currency, review-missing-store-cashier
//   Stage 2 APPROVED (loaded straight away):
//     clean, clean-excel-export, clean-reordered-extra-columns,
//     clean-with-discounts, few-bad-4pct (its one bad row is rejected)
//
//   npm run samples
//   npm run pipeline -- --csv data/samples/csv/edge-60pct-bad.csv
//   npm run db:seed -- --csv data/samples/csv/review-mixed-currency.csv
//
// Output is deterministic, so rerunning only changes files when this script does.

"use strict";

const fs = require("fs");
const path = require("path");

const OUT = path.join(__dirname, "..", "data", "samples", "csv");
const COLUMNS = ["id", "timestamp", "amount", "currency", "store_id", "cashier_id", "payment_method", "discount", "items"];
const HEADER = COLUMNS.join(",");

const PRODUCTS = [
  ["SAL-001", "Classic Salsa Roja 250g", "149.00"],
  ["SAL-002", "Salsa Verde 250g", "159.00"],
  ["CHP-001", "Tortilla Chips 200g", "89.00"],
  ["BEV-002", "Calamansi Soda 330ml", "65.00"],
];
const STORES = ["STORE-LIPA", "STORE-NASUGBU", "STORE-BATANGAS"];
const PAYMENTS = ["cash", "gcash", "maya", "card"];

const q = (s) => `"${String(s).replace(/"/g, '""')}"`;

// A valid row: amount equals the sum of its items minus the discount, past
// timestamp, PHP.
function good(prefix, n, { qty = (n % 3) + 1, discount = 0 } = {}) {
  const [sku, name, price] = PRODUCTS[n % PRODUCTS.length];
  const amount = (qty * Number(price) - discount).toFixed(2);
  const ts = new Date(Date.UTC(2026, 9, 1 + (n % 28), 1 + (n % 10), (n * 7) % 60, 0)).toISOString();
  const items = JSON.stringify([{ sku, name, qty, unit_price: price }]);
  return {
    id: `${prefix}-${String(n).padStart(4, "0")}`,
    timestamp: ts,
    amount,
    currency: "PHP",
    store_id: STORES[n % STORES.length],
    cashier_id: `C-${101 + (n % 5)}`,
    payment_method: PAYMENTS[n % PAYMENTS.length],
    discount: discount.toFixed(2),
    items,
  };
}

const line = (r, columns = COLUMNS) => columns.map((c) => (c === "items" ? q(r.items) : r[c] ?? "")).join(",");
const csv = (lines, eol = "\n") => lines.join(eol) + eol;

// Bad row kinds, each with the reason the pipeline should give.
const BAD = {
  missing_external_id: (r) => line({ ...r, id: "" }),
  invalid_amount: (r) => line({ ...r, amount: "abc" }),
  invalid_currency: (r) => line({ ...r, currency: "PESOS" }),
  invalid_timestamp: (r) => line({ ...r, timestamp: "yesterday" }),
  future_timestamp: (r) => line({ ...r, timestamp: "2099-01-01T00:00:00.000Z" }),
  invalid_items: (r) => line({ ...r, items: "not json" }),
  invalid_discount: (r) => line({ ...r, discount: "-5.00" }),
  amount_mismatch: (r) => line({ ...r, amount: (Number(r.amount) + 10).toFixed(2) }),
  wrong_field_count: (r) => `${r.id},${r.timestamp},${r.amount}`,
};
const MIXED = Object.keys(BAD);

// rows: total data rows; bad: how many are bad; kinds: which bad kinds to cycle.
function build(prefix, rows, bad, kinds = MIXED) {
  const out = [HEADER];
  // Spread the bad rows through the file instead of bunching them at the end.
  const badAt = new Set(Array.from({ length: bad }, (_, i) => Math.floor((i * rows) / bad)));
  let k = 0;
  for (let n = 0; n < rows; n++) {
    const r = good(prefix, n);
    out.push(badAt.has(n) ? BAD[kinds[k++ % kinds.length]](r) : line(r));
  }
  return csv(out);
}

// rows valid rows; change(r, n) edits row n (returning it, or undefined to keep it).
function variant(prefix, rows, change) {
  return csv([HEADER, ...Array.from({ length: rows }, (_, n) => line(change(good(prefix, n), n) || good(prefix, n)))]);
}

function duplicates() {
  // 3 distinct sales, the first one repeated 7 more times: 7/10 bad.
  const first = line(good("SMP-DUP", 0));
  return csv([HEADER, first, line(good("SMP-DUP", 1)), line(good("SMP-DUP", 2)), ...Array(7).fill(first)]);
}

function conflictingDuplicates() {
  // 3 distinct sales, then sale 0's id 7 more times with a different quantity
  // (and the matching amount): the same receipt with other values, 7/10 bad.
  const rows = [0, 1, 2].map((n) => line(good("SMP-CNF", n)));
  for (let i = 0; i < 7; i++) rows.push(line({ ...good("SMP-CNF", 0, { qty: 2 + i }), id: "SMP-CNF-0000" }));
  return csv([HEADER, ...rows]);
}

// Same sales, columns in another order plus a column the pipeline ignores.
function reorderedExtraColumns() {
  const cols = ["store_id", "id", "items", "amount", "currency", "timestamp", "cashier_id", "payment_method", "discount", "notes"];
  const notes = ["walk-in", "loyalty card", "", "senior citizen"];
  return csv([cols.join(","), ...Array.from({ length: 12 }, (_, n) => line({ ...good("SMP-ORD", n), notes: notes[n % 4] }, cols))]);
}

// What Excel's "CSV UTF-8" save gives: a byte order mark, CRLF line ends, and
// here blank lines between blocks of rows. Every row is valid.
function excelExport() {
  const rows = Array.from({ length: 15 }, (_, n) => line(good("SMP-XLS", n)));
  return "﻿" + csv([HEADER, ...rows.slice(0, 5), "", ...rows.slice(5, 10), "", "", ...rows.slice(10)], "\r\n");
}

const FILES = {
  // Stage 2 APPROVED
  "clean.csv": build("SMP-CLEAN", 20, 0),
  "clean-excel-export.csv": excelExport(),
  "clean-reordered-extra-columns.csv": reorderedExtraColumns(),
  "clean-with-discounts.csv": variant("SMP-DSC", 16, (r, n) => (n % 2 ? good("SMP-DSC", n, { discount: 10 * ((n % 3) + 1) }) : r)),
  "few-bad-4pct.csv": build("SMP-F4", 25, 1),
  // Stage 2 MANUAL_REVIEW
  "review-edge-5pct-bad.csv": build("SMP-R5", 20, 1, ["invalid_currency"]),
  "few-bad-20pct.csv": build("SMP-FEW", 20, 4),
  "edge-59pct-bad.csv": build("SMP-E59", 22, 13),
  "review-mixed-currency.csv": variant("SMP-CUR", 20, (r, n) => (n % 4 === 3 ? { ...r, currency: "USD" } : r)),
  "review-missing-store-cashier.csv": variant("SMP-OPT", 20, (r, n) => (n % 6 === 5 ? { ...r, store_id: "", cashier_id: "" } : r)),
  // Blocked by the extractor: too many bad rows
  "edge-60pct-bad.csv": build("SMP-E60", 20, 12),
  "amount-mismatch-65pct.csv": build("SMP-AMT", 20, 13, ["amount_mismatch", "invalid_discount"]),
  "duplicates-70pct.csv": duplicates(),
  "conflicting-duplicates-70pct.csv": conflictingDuplicates(),
  "broken-columns-70pct.csv": build("SMP-COL", 20, 14, ["wrong_field_count"]),
  "future-dates-75pct.csv": build("SMP-FUT", 20, 15, ["future_timestamp"]),
  "mostly-bad-80pct.csv": build("SMP-M80", 20, 16),
  "all-bad.csv": build("SMP-ALL", 9, 9),
  // Blocked by the extractor: no rows
  "header-only.csv": HEADER + "\n",
  "empty-file.csv": "",
  // Blocked by the extractor: the file itself is unusable
  "missing-header-column.csv": build("SMP-HDR", 5, 0).replace(HEADER, HEADER.replace(",currency", "")),
  "semicolon-delimited.csv": build("SMP-SEMI", 5, 0).replace(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/gm, ";"),
  "unterminated-quote.csv": csv([HEADER, line(good("SMP-QUO", 0)), line(good("SMP-QUO", 1)).replace(/"$/, "")]),
  // Saved as ANSI (Latin-1) instead of UTF-8: "é" becomes one invalid byte.
  "not-utf8.csv": Buffer.from(build("SMP-ANSI", 5, 0).replace("Classic Salsa Roja", "Salsa Típica"), "latin1"),
};

fs.mkdirSync(OUT, { recursive: true });
for (const [name, text] of Object.entries(FILES)) fs.writeFileSync(path.join(OUT, name), text);
console.log(`wrote ${Object.keys(FILES).length} files to ${OUT}`);
