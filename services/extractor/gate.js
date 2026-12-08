// Stage 1 gate: the extractor stops a bad dataset itself, so it is never sent
// to the transformer, never reaches the loader or the notifier, and never
// touches the database (npm run db:seed uses the same gate).
//
// extractGated(file, options) returns the normal extraction (batch.js) with
// one more validation check, bad_row_limit, or a blocked batch:
//
//   status "REJECTED", rows 0, transactions [], blocked { code, reason, ... }
//
//   code               when
//   bad_file           the file cannot be used: a required column is missing,
//                      a quote is never closed, it is not UTF-8, or it is over
//                      the size or row limit (csv.js)
//   no_rows            the file has a header but no data rows
//   too_many_bad_rows  MAX_REJECT_RATIO (default 60%) or more rows are bad
//
// A row is bad by the same rules Stage 2 applies (transformer/validate.js,
// plus the extractor's own wrong_field_count), so the extractor blocks exactly
// the batches the transformer's reject-rate limit would reject. A batch below
// the limit goes on as before: the transformer rejects its bad rows one by
// one and may hold the batch for review.
//
// A missing or unreadable file is an outage, not bad data: extractGated
// throws, and the service answers 500 so the scheduler retries.

"use strict";

const path = require("path");
const { extractBatch } = require("./batch");
const { transformBatch } = require("../transformer/validate");
const { assessBatch } = require("../shared/quality");
const { runId, CODE_VERSION } = require("../shared/ids");

const pct = (ratio) => Math.round(ratio * 100);

// -> { ok, check, blocked? } for an extracted batch.
function judge(batch, maxRejectRatio, now) {
  const limit = `limit ${pct(maxRejectRatio)}%`;
  if (batch.rows_read === 0) {
    const blocked = { code: "no_rows", reason: "the file has no data rows", bad: 0, total: 0, percent: 0, reasons: {} };
    return { blocked, check: { check: "bad_row_limit", target: "CSV rows", result: "FAIL", detail: `no data rows (${limit})` } };
  }
  const checked = transformBatch(batch.transactions, now.getTime());
  const q = assessBatch(batch, checked, maxRejectRatio);
  const counts = `${q.bad} of ${q.total} rows bad (${q.percent}%, ${limit})`;
  const check = { check: "bad_row_limit", target: "CSV rows", result: q.ok ? "PASS" : "FAIL", detail: counts };
  if (q.ok) return { check };
  const blocked = {
    code: "too_many_bad_rows",
    reason: `${q.bad} of ${q.total} rows are bad (${q.percent}%; the limit is ${pct(maxRejectRatio)}%)`,
    bad: q.bad,
    total: q.total,
    percent: q.percent,
    reasons: q.reasons,
  };
  return { check, blocked };
}

// The response for a file that cannot be used at all.
function badFileBatch(file, err, { id, now, since }) {
  const finishedAt = new Date();
  return {
    run_id: id,
    extraction_run_id: id,
    source_file: path.basename(file),
    source_checksum: null,
    batch_id: null,
    batch_window: { start: null, end: null, since: since || null },
    started_at: now.toISOString(),
    finished_at: finishedAt.toISOString(),
    duration_ms: Math.max(0, finishedAt - now),
    status: "REJECTED",
    code_version: CODE_VERSION,
    rows_read: 0,
    rows: 0,
    rows_rejected: 0,
    rows_filtered: 0,
    validation: [{ check: "source_file_usable", target: path.basename(file), result: "FAIL", detail: err.message }],
    transactions: [],
    rejected: [],
    blocked: { code: "bad_file", reason: err.message, bad: 0, total: 0, percent: 0, reasons: {} },
  };
}

function extractGated(file, { since, now = new Date(), id = runId("EXT", now), maxRejectRatio } = {}) {
  if (!(maxRejectRatio > 0 && maxRejectRatio <= 1)) throw new Error("extractGated needs maxRejectRatio (0 < ratio <= 1)");
  let batch;
  try {
    batch = extractBatch(file, { since, now, id });
  } catch (err) {
    if (err.code === "bad_file") return badFileBatch(file, err, { id, now, since });
    throw err;
  }
  const { check, blocked } = judge(batch, maxRejectRatio, now);
  const validation = [...batch.validation, check];
  if (!blocked) return { ...batch, validation };
  // Nothing is handed over: the rows stay in the CSV, the counts say why.
  return { ...batch, status: "REJECTED", rows: 0, validation, transactions: [], blocked };
}

module.exports = { extractGated };
