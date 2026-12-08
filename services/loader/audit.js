// Load metadata: etl_batches (one row per batch), etl_runs (one row per
// pipeline run that reached the load), load_log (one row per target table
// per load attempt) and load_rejects (every row the load did not write).
// Also the staging helpers.
//
// These writes happen after the load transaction has committed or rolled
// back, so a failed batch still leaves its audit trail.

"use strict";

const { CODE_VERSION } = require("../shared/ids");
const { TARGET_TABLES } = require("./schema");

function getBatch(db, batchId) {
  return db.prepare("SELECT * FROM etl_batches WHERE batch_id = ?").get(batchId) || null;
}

// Upserts the batch row. attempts grows only when the load was tried.
function saveBatch(db, b) {
  db.prepare(`
    INSERT INTO etl_batches (batch_id, window_start, window_end, extraction_run_id, transformation_run_id, last_run_id,
      handover_status, handover_json, status, decision, reason, attempts, records_received, records_loaded, records_rejected,
      reviewed_by, reviewed_at, first_seen_at, updated_at, published_at)
    VALUES (@batch_id, @window_start, @window_end, @extraction_run_id, @transformation_run_id, @last_run_id,
      @handover_status, @handover_json, @status, @decision, @reason, @attempts, @records_received, @records_loaded, @records_rejected,
      @reviewed_by, @reviewed_at, @ts, @ts, @published_at)
    ON CONFLICT (batch_id) DO UPDATE SET
      window_start = excluded.window_start, window_end = excluded.window_end,
      extraction_run_id = excluded.extraction_run_id, transformation_run_id = excluded.transformation_run_id,
      last_run_id = excluded.last_run_id, handover_status = excluded.handover_status, handover_json = excluded.handover_json,
      status = excluded.status, decision = excluded.decision, reason = excluded.reason,
      attempts = etl_batches.attempts + excluded.attempts,
      records_received = excluded.records_received, records_loaded = excluded.records_loaded, records_rejected = excluded.records_rejected,
      reviewed_by = COALESCE(excluded.reviewed_by, etl_batches.reviewed_by), reviewed_at = COALESCE(excluded.reviewed_at, etl_batches.reviewed_at),
      updated_at = excluded.updated_at, published_at = COALESCE(excluded.published_at, etl_batches.published_at)
  `).run({ reviewed_by: null, reviewed_at: null, published_at: null, ...b });
}

function saveRun(db, r) {
  db.prepare(`
    INSERT INTO etl_runs (run_id, started_at, finished_at, status, rows_in, rows_out, error, batch_id, extraction_run_id,
      transformation_run_id, decision, records_inserted, records_updated, records_unchanged, records_rejected, checks_json)
    VALUES (@run_id, @started_at, @finished_at, @status, @rows_in, @rows_out, @error, @batch_id, @extraction_run_id,
      @transformation_run_id, @decision, @records_inserted, @records_updated, @records_unchanged, @records_rejected, @checks_json)
    ON CONFLICT (run_id) DO UPDATE SET
      finished_at = excluded.finished_at, status = excluded.status, rows_in = excluded.rows_in, rows_out = excluded.rows_out,
      error = excluded.error, batch_id = excluded.batch_id, extraction_run_id = excluded.extraction_run_id,
      transformation_run_id = excluded.transformation_run_id, decision = excluded.decision,
      records_inserted = excluded.records_inserted, records_updated = excluded.records_updated,
      records_unchanged = excluded.records_unchanged, records_rejected = excluded.records_rejected, checks_json = excluded.checks_json
  `).run(r);
}

// One load_log row per table. `written` is false when the batch was rolled
// back or held: the counts of rows written are then 0, rejects still count.
function saveLoadLog(db, { runId, handover, stats, tables, status, preResult, postResult, errorCode, errorMessage, start, end, written }) {
  const ins = db.prepare(`
    INSERT INTO load_log (run_id, transformation_run_id, batch_id, batch_window_start, batch_window_end, table_name, load_type,
      load_start_ts, load_end_ts, load_duration_ms, records_received, records_inserted, records_updated, records_unchanged,
      records_deleted, records_rejected, status, pre_load_result, post_load_result, error_code, error_message, load_code_version)
    VALUES (@run_id, @transformation_run_id, @batch_id, @window_start, @window_end, @table_name, 'INCREMENTAL',
      @start, @end, @duration, @received, @inserted, @updated, @unchanged, @deleted, @rejected, @status, @pre, @post, @code, @message, @version)
  `);
  const window = handover.batch_window || {};
  for (const table of TARGET_TABLES) {
    const s = (stats && stats[table]) || { received: tables[table].length, inserted: 0, updated: 0, unchanged: 0, deleted: 0, rejected: 0 };
    ins.run({
      run_id: runId,
      transformation_run_id: handover.transformation_run_id,
      batch_id: handover.batch_id,
      window_start: window.start || null,
      window_end: window.end || null,
      table_name: table,
      start: start.toISOString(),
      end: end.toISOString(),
      duration: s.duration_ms ?? Math.max(0, end - start),
      received: s.received,
      inserted: written ? s.inserted : 0,
      updated: written ? s.updated : 0,
      unchanged: written ? s.unchanged : 0,
      deleted: written ? s.deleted : 0,
      rejected: s.rejected,
      status,
      pre: preResult,
      post: postResult,
      code: errorCode || null,
      message: errorMessage || null,
      version: CODE_VERSION,
    });
  }
}

function saveRejects(db, runId, batchId, stats, ts) {
  const ins = db.prepare(`INSERT INTO load_rejects (run_id, batch_id, table_name, row_no, natural_key, error_code, error_message, row_json, rejected_at)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const s of Object.values(stats || {})) {
    for (const r of s.rejects) ins.run(runId, batchId, r.table, r.row_no, r.natural_key, r.error_code, r.error_message, JSON.stringify(r.row), ts);
  }
}

// Staging: the handover rows of a batch, replaced as a whole (delete by
// batch_id, then insert), so restaging the same batch never duplicates rows.
function stageBatch(db, batchId, tables, ts) {
  db.transaction(() => {
    db.prepare("DELETE FROM stg_load_rows WHERE batch_id = ?").run(batchId);
    const ins = db.prepare("INSERT INTO stg_load_rows (batch_id, table_name, row_no, row_json, staged_at) VALUES (?, ?, ?, ?, ?)");
    for (const t of TARGET_TABLES) tables[t].forEach((row, i) => ins.run(batchId, t, i + 1, JSON.stringify(row), ts));
  }).immediate();
}

function readStaged(db, batchId) {
  const tables = Object.fromEntries(TARGET_TABLES.map((t) => [t, []]));
  const rows = db.prepare("SELECT table_name, row_json FROM stg_load_rows WHERE batch_id = ? ORDER BY table_name, row_no").all(batchId);
  for (const r of rows) if (tables[r.table_name]) tables[r.table_name].push(JSON.parse(r.row_json));
  return tables;
}

function unstage(db, batchId) {
  db.prepare("DELETE FROM stg_load_rows WHERE batch_id = ?").run(batchId);
}

module.exports = { getBatch, saveBatch, saveRun, saveLoadLog, saveRejects, stageBatch, readStaged, unstage };
