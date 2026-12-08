// Reads raw transactions from a JSON file: the second source format the
// extractor accepts (the first is the POS CSV, csv.js). Used for test data
// such as data/samples/bad-transactions.json (TUI key b).
//
//   [ { "external_id": "TX-1", "source": "csv", "amount_minor": 15900,
//       "currency": "PHP", "transaction_ts": "2026-01-15T02:00:00.000Z" }, ... ]
//
// or { "cases": [ { "case", "expect", "transaction" } ] }, where each case's
// transaction is used. The objects are already in the raw Transaction shape,
// so they are not normalized; bad values pass through to the gate.
//
// Same file-level rules as the CSV: a file that is not valid JSON, has the
// wrong shape, or is over the size or row limit is "bad_file"; a missing file
// is an outage (plain error).

"use strict";

const crypto = require("crypto");
const fs = require("fs");
const { MAX_ROWS, MAX_FILE_BYTES, badFile } = require("./csv");

function readJsonTransactions(file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (err) {
    throw new Error(err.code === "ENOENT" ? `JSON file not found: ${file}` : `cannot read JSON file ${file}: ${err.message}`);
  }
  if (!stat.isFile()) throw new Error(`JSON path is not a file: ${file}`);
  if (stat.size > MAX_FILE_BYTES) throw badFile(`JSON file is ${stat.size} bytes; the limit is ${MAX_FILE_BYTES}`);
  const text = fs.readFileSync(file, "utf8");
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw badFile(`JSON file is not valid JSON: ${err.message}`);
  }
  const list = Array.isArray(data) ? data : data && Array.isArray(data.cases) ? data.cases.map((c) => c && c.transaction) : null;
  if (!list) throw badFile('JSON file must be an array of transactions or { "cases": [ { "transaction": ... } ] }');
  if (list.length > MAX_ROWS) throw badFile(`JSON file has ${list.length} transactions; the limit is ${MAX_ROWS}`);
  return { transactions: list, checksum: crypto.createHash("sha256").update(text).digest("hex") };
}

// Keeps transactions at or after `since`; ones without a parseable timestamp
// are kept so the gate can count them as bad.
function filterTxSince(transactions, since) {
  if (!since) return transactions;
  const cutoff = Date.parse(since);
  return transactions.filter((tx) => {
    const ts = Date.parse(tx && tx.transaction_ts);
    return Number.isNaN(ts) || ts >= cutoff;
  });
}

module.exports = { readJsonTransactions, filterTxSince };
