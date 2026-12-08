// Stage 1 gate: the extractor decides what goes on to the transformer. Bad
// data and data that is already in the warehouse stop here, so the
// transformer, loader and notifier only ever see a batch with something to
// load. npm run db:seed uses the same gate before it opens the database.
//
// Every row read is counted once (`counts`):
//   loaded     new or changed sales: handed on to be loaded
//   rejected   bad rows: the Stage 2 rules (transformer/validate.js) plus the
//              extractor's own wrong_field_count
//   duplicate  repeated in the file (duplicate_in_batch,
//              conflicting_duplicate) or already in the warehouse unchanged
//
// status:
//   APPROVED   the batch goes on. Its rejected rows go with it: the
//              transformer rejects them one by one (quarantine) and may hold
//              the batch for review. The duplicate rows go too; the loader
//              leaves them unchanged.
//   REJECTED   `blocked`, nothing goes on:
//                bad_file           a required column is missing, a quote is
//                                   never closed, not UTF-8 / valid JSON, or
//                                   over the size or row limit
//                no_rows            no data rows
//                too_many_bad_rows  MAX_REJECT_RATIO (default 60%) or more
//                                   bad rows, the transformer's own limit
//   DUPLICATE  `duplicate_of`, nothing goes on: this exact batch was already
//              loaded, is held for review, or was rejected (the same cases the
//              loader would skip). force: true sends it anyway (reloads).
//              A FAILED batch is not a duplicate: it goes on to be retried.
//
// A missing or unreadable file is an outage, not bad data: extractGated
// throws, and the service answers 500 so the scheduler retries.

"use strict";

const path = require("path");
const { extractBatch } = require("./batch");
const { transformBatch } = require("../transformer/validate");
const { assessBatch } = require("../shared/quality");
const { runId, CODE_VERSION } = require("../shared/ids");

const DUPLICATE_REASONS = new Set(["duplicate_in_batch", "conflicting_duplicate"]);
const DONE = new Set(["SUCCESS", "HELD", "REJECTED"]);
const pct = (ratio) => Math.round(ratio * 100);

// Per-row verdicts and the three counts for an extracted batch.
function classify(batch, now, lookup) {
  const checked = transformBatch(batch.transactions, now.getTime());
  const bad = [
    ...batch.rejected.map((r) => ({ index: null, row: r.row, external_id: r.external_id, reason: r.reason })),
    ...checked.rejected.map((r) => ({ index: r.index, row: r.source_row, external_id: r.external_id, reason: r.reason })),
  ];
  let inWarehouse = 0;
  if (lookup) {
    for (const tx of checked.transactions) if (lookup.loadedHash(tx.source, tx.external_id) === tx.dedupe_hash) inWarehouse++;
  }
  const dupRows = bad.filter((r) => DUPLICATE_REASONS.has(r.reason)).length;
  const counts = { loaded: checked.transactions.length - inWarehouse, rejected: bad.length - dupRows, duplicate: dupRows + inWarehouse };
  return { checked, bad, counts };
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
    counts: { loaded: 0, rejected: 0, duplicate: 0 },
    validation: [{ check: "source_file_usable", target: path.basename(file), result: "FAIL", detail: err.message }],
    transactions: [],
    rejected: [],
    blocked: { code: "bad_file", reason: err.message, bad: 0, total: 0, percent: 0, reasons: {}, rows: [] },
  };
}

// options: { since, now, id, maxRejectRatio (required), lookup (warehouse.js, optional), force }
function extractGated(file, { since, now = new Date(), id = runId("EXT", now), maxRejectRatio, lookup = null, force = false } = {}) {
  if (!(maxRejectRatio > 0 && maxRejectRatio <= 1)) throw new Error("extractGated needs maxRejectRatio (0 < ratio <= 1)");
  let batch;
  try {
    batch = extractBatch(file, { since, now, id });
  } catch (err) {
    if (err.code === "bad_file") return badFileBatch(file, err, { id, now, since });
    throw err;
  }
  const limit = `limit ${pct(maxRejectRatio)}%`;
  const { checked, bad, counts } = classify(batch, now, lookup);
  const q = assessBatch(batch, checked, maxRejectRatio);
  const empty = batch.rows_read === 0;
  const check = {
    check: "bad_row_limit",
    target: "source rows",
    result: !empty && q.ok ? "PASS" : "FAIL",
    detail: empty ? `no data rows (${limit})` : `${q.bad} of ${q.total} rows bad (${q.percent}%, ${limit})`,
  };
  const validation = [...batch.validation, check];
  const stop = (fields) => ({ ...batch, rows: 0, validation, transactions: [], ...fields });

  if (empty || !q.ok) {
    const blocked = empty
      ? { code: "no_rows", reason: "the file has no data rows", bad: 0, total: 0, percent: 0, reasons: {}, rows: [] }
      : {
          code: "too_many_bad_rows",
          reason: `${q.bad} of ${q.total} rows are bad (${q.percent}%; the limit is ${pct(maxRejectRatio)}%)`,
          bad: q.bad,
          total: q.total,
          percent: q.percent,
          reasons: q.reasons,
          rows: bad,
        };
    return stop({ status: "REJECTED", counts: { ...counts, loaded: 0 }, blocked });
  }

  const earlier = lookup && !force ? lookup.batch(batch.batch_id) : null;
  if (earlier && DONE.has(earlier.status)) {
    // Nothing new: everything that is not a bad row is a duplicate.
    const duplicate = counts.loaded + counts.duplicate;
    return stop({ status: "DUPLICATE", counts: { loaded: 0, rejected: counts.rejected, duplicate }, duplicate_of: { batch_id: batch.batch_id, ...earlier } });
  }
  return { ...batch, validation, counts };
}

module.exports = { extractGated, classify };
