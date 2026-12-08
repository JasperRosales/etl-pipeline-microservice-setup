// Builds one extraction handover (Stage 1 output) from a CSV file (or a JSON
// file of raw transactions, json-source.js). Used by the
// extractor service (POST /extract) and by scripts that read a CSV locally
// (npm run pipeline -- --csv, npm run db:seed), so every path produces the
// same metadata, batch ID and rows. Unit-tested in test/extractor.test.js.
//
// The handover carries the metadata of docs/extractor.md section 4:
//   run_id / extraction_run_id, source_file, source_checksum, batch_id,
//   batch_window, started_at, finished_at, duration_ms, status, rows_read,
//   rows (extracted), rows_rejected, validation, transactions, rejected.
//
// status is APPROVED when the file passes the file-level checks. Row-level
// problems do not stop extraction: wrong_field_count rows are returned in
// `rejected`, other bad values pass through for the transformer, and Stage 2
// decides with the combined reject ratio. A file that fails a file-level
// check throws (the service turns it into HTTP 500, status REJECTED).

"use strict";

const path = require("path");
const { readCsvRows, filterSince } = require("./csv");
const { readJsonTransactions, filterTxSince } = require("./json-source");
const { toTransaction } = require("./normalize");
const { runId, sha256, batchId, windowOf, CODE_VERSION } = require("../shared/ids");

// -> { transactions, rejected, rowsRead, filtered, checksum, checks } for a
// .csv (normalized POS rows) or a .json file (raw transactions, json-source.js).
function readSource(file, since) {
  if (path.extname(file).toLowerCase() === ".json") {
    const { transactions, checksum } = readJsonTransactions(file);
    const kept = filterTxSince(transactions, since);
    return {
      transactions: kept,
      rejected: [],
      rowsRead: transactions.length,
      filtered: transactions.length - kept.length,
      checksum,
      checks: [{ check: "source_file_readable", target: path.basename(file), result: "PASS", detail: "valid JSON list of transactions, within size and row limits" }],
    };
  }
  const { rows, rejected, checksum } = readCsvRows(file);
  const kept = filterSince(rows, since);
  return {
    transactions: kept.map(toTransaction),
    rejected,
    rowsRead: rows.length + rejected.length,
    filtered: rows.length - kept.length,
    checksum,
    checks: [
      { check: "source_file_readable", target: path.basename(file), result: "PASS", detail: "file exists, UTF-8, within size and row limits" },
      { check: "required_columns", target: "CSV header", result: "PASS", detail: "id, timestamp, amount, currency present" },
      {
        check: "row_shape",
        target: "CSV rows",
        result: rejected.length ? "WARNING" : "PASS",
        detail: rejected.length ? `${rejected.length} row(s) with the wrong number of cells` : "every row has the header's cell count",
      },
    ],
  };
}

function extractBatch(file, { since, now = new Date(), id = runId("EXT", now) } = {}) {
  const startedAt = now;
  const src = readSource(file, since);
  const { transactions, rejected } = src;
  const window = windowOf(transactions.map((tx) => tx.transaction_ts));
  // Same file + same since filter -> same batch ID.
  const batch = batchId(window.end, sha256(`${src.checksum}|${since || ""}`));
  const finishedAt = new Date();

  const validation = [
    ...src.checks,
    {
      check: "record_count",
      target: "extraction result",
      result: "PASS",
      detail: `read ${src.rowsRead} = extracted ${transactions.length} + rejected ${rejected.length} + filtered by since ${src.filtered}`,
    },
  ];

  return {
    run_id: id,
    extraction_run_id: id,
    source_file: path.basename(file),
    source_checksum: src.checksum,
    batch_id: batch,
    batch_window: { ...window, since: since || null },
    started_at: startedAt.toISOString(),
    finished_at: finishedAt.toISOString(),
    duration_ms: Math.max(0, finishedAt - startedAt),
    status: "APPROVED",
    code_version: CODE_VERSION,
    rows_read: src.rowsRead,
    rows: transactions.length,
    rows_rejected: rejected.length,
    rows_filtered: src.filtered,
    validation,
    transactions,
    rejected,
  };
}

module.exports = { extractBatch };
