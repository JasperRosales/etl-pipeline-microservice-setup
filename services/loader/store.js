// Stage 3 orchestration: one call loads one batch.
//
//   1. pre-load checks (checks.js). SKIP -> nothing written (duplicate batch).
//      FAIL -> batch FAILED or REJECTED, nothing written.
//   2. stage the handover rows in stg_load_rows (delete by batch_id + insert).
//      HOLD (Stage 2 asked for review) -> batch HELD, stop here.
//   3. one IMMEDIATE transaction: dimensions, then facts (merge.js), then the
//      post-load checks. A critical FAIL, or a WARNING nobody approved, throws
//      and SQLite rolls the whole batch back: no partial data remains.
//   4. COMMIT -> batch SUCCESS (published), staged rows removed.
//   5. audit rows (audit.js) in every case.
//
// Acceptance (section 8): all checks PASS (or warnings approved) -> APPROVED;
// a non-critical WARNING -> MANUAL_REVIEW, batch HELD for a reviewer; a
// critical FAIL -> REJECTED, rolled back, retried on the next tick until
// LOAD_MAX_ATTEMPTS, then left REJECTED.
//
// Used by the loader service and by scripts/seed-db.js. Tested in
// test/load.test.js.

"use strict";

const { CODE_VERSION } = require("../shared/ids");
const { TARGET_TABLES } = require("./schema");
const { createWriter } = require("./merge");
const { preLoadChecks, postLoadChecks, overall } = require("./checks");
const audit = require("./audit");

class LoadAbort extends Error {
  constructor(outcome, stats, post, message) {
    super(message);
    this.outcome = outcome; // "HOLD" or "FAIL"
    this.stats = stats;
    this.post = post;
  }
}

const failing = (checks, result = "FAIL") => checks.filter((c) => c.result === result).map((c) => `${c.check}: ${c.detail}`).join("; ");

function summarize(stats) {
  const t = { received: 0, inserted: 0, updated: 0, unchanged: 0, deleted: 0, rejected: 0 };
  for (const s of Object.values(stats || {})) for (const k of Object.keys(t)) t[k] += s[k];
  return t;
}

function tableCounts(stats) {
  return Object.fromEntries(
    Object.entries(stats || {}).map(([t, s]) => [t, { received: s.received, inserted: s.inserted, updated: s.updated, unchanged: s.unchanged, deleted: s.deleted, rejected: s.rejected }])
  );
}

// request: { run_id, handover, tables, force }; options: { dbPath, config, approvedBy, now }
function runLoad(db, request, { dbPath, config, approvedBy = null, now = new Date() }) {
  const { run_id: runId, handover, tables } = request;
  const start = now;
  const ts = start.toISOString();
  const batch = audit.getBatch(db, handover.batch_id);
  // A forced reload of a batch a reviewer already approved keeps that
  // approval: the batch id is a content hash, so it is the data they saw.
  if (!approvedBy && request.force && batch && batch.status === "SUCCESS" && batch.reviewed_by) approvedBy = batch.reviewed_by;
  const pre = preLoadChecks({ db, dbPath, request, batch, approvedBy, config });
  const preResult = overall(pre);
  const received = tables.fact_sales.length;
  const receivedAll = TARGET_TABLES.reduce((n, t) => n + tables[t].length, 0);
  const base = { run_id: runId, batch_id: handover.batch_id, transformation_run_id: handover.transformation_run_id, load_code_version: CODE_VERSION };

  if (preResult === "SKIP") {
    return { ...base, status: "SKIPPED", decision: null, reason: failing(pre, "SKIP"), pre_load: { result: "SKIP", checks: pre }, post_load: null, tables: {}, totals: summarize() };
  }

  let stats = null;
  let post = null;
  let status;
  let decision;
  let reason = null;
  let errorCode = null;
  let written = false;

  if (preResult === "FAIL") {
    status = handover.status === "REJECTED" ? "REJECTED" : "FAILED";
    decision = "REJECTED";
    reason = `pre-load: ${failing(pre)}`;
    errorCode = `PRELOAD_${pre.find((c) => c.result === "FAIL").check.toUpperCase()}`;
  } else {
    audit.stageBatch(db, handover.batch_id, tables, ts);
    if (preResult === "HOLD") {
      status = "HELD";
      decision = "MANUAL_REVIEW";
      reason = `Stage 2 handover needs review: ${(handover.issues || []).map((i) => `${i.check}: ${i.detail}`).join("; ") || "status MANUAL_REVIEW"}`;
    } else {
      try {
        const load = db.transaction(() => {
          const writer = createWriter(db, { batchId: handover.batch_id, runId, now: start });
          const s = {};
          for (const t of TARGET_TABLES) s[t] = writer.writeTable(t, tables[t]);
          const p = postLoadChecks(db, { stats: s, writer, handover, config });
          const result = overall([...pre, ...p]);
          if (result === "FAIL") throw new LoadAbort("FAIL", s, p, `post-load: ${failing(p)}`);
          if (result === "WARNING" && !approvedBy) throw new LoadAbort("HOLD", s, p, `warnings: ${failing([...pre, ...p], "WARNING")}`);
          audit.unstage(db, handover.batch_id);
          return { s, p };
        });
        const out = load.immediate();
        stats = out.s;
        post = out.p;
        status = "SUCCESS";
        decision = "APPROVED";
        written = true;
        reason = approvedBy ? `approved by ${approvedBy}` : null;
      } catch (err) {
        if (err instanceof LoadAbort) {
          stats = err.stats;
          post = err.post;
          status = err.outcome === "HOLD" ? "HELD" : "FAILED";
          decision = err.outcome === "HOLD" ? "MANUAL_REVIEW" : "REJECTED";
          errorCode = err.outcome === "HOLD" ? "POSTLOAD_WARNING" : `POSTLOAD_${post.find((c) => c.result === "FAIL").check.toUpperCase()}`;
        } else {
          status = "FAILED";
          decision = "REJECTED";
          errorCode = typeof err.code === "string" ? err.code : "LOAD_ERROR";
        }
        reason = err.message;
      }
    }
  }

  // Every try counts except a Stage 2 hold, so a failing batch cannot retry forever.
  const attempted = preResult === "HOLD" ? 0 : 1;
  const attempts = ((batch && batch.attempts) || 0) + attempted;
  if (status === "FAILED" && attempts >= config.loadMaxAttempts) {
    status = "REJECTED";
    reason = `gave up after ${attempts} attempt(s): ${reason}`;
  }
  const end = new Date();
  const totals = summarize(stats);
  const window = handover.batch_window || {};
  const postResult = post ? overall(post) : null;
  const loadLogStatus = status === "SUCCESS" ? "SUCCESS" : status === "HELD" ? "HELD" : stats ? "ROLLED_BACK" : "FAILED";

  db.transaction(() => {
    audit.saveBatch(db, {
      batch_id: handover.batch_id,
      window_start: window.start || null,
      window_end: window.end || null,
      extraction_run_id: handover.parent_run_id || null,
      transformation_run_id: handover.transformation_run_id,
      last_run_id: runId,
      handover_status: handover.status,
      handover_json: JSON.stringify(handover),
      status,
      decision,
      reason,
      attempts: attempted,
      records_received: receivedAll,
      records_loaded: written ? totals.inserted + totals.updated + totals.unchanged : 0,
      records_rejected: totals.rejected,
      reviewed_by: approvedBy,
      reviewed_at: approvedBy ? end.toISOString() : null,
      published_at: status === "SUCCESS" ? end.toISOString() : null,
      ts: end.toISOString(),
    });
    audit.saveRun(db, {
      run_id: runId,
      started_at: ts,
      finished_at: end.toISOString(),
      status,
      rows_in: received,
      rows_out: written ? stats.fact_sales.inserted + stats.fact_sales.updated : 0,
      error: status === "SUCCESS" ? null : reason,
      batch_id: handover.batch_id,
      extraction_run_id: handover.parent_run_id || null,
      transformation_run_id: handover.transformation_run_id,
      decision,
      records_inserted: written ? totals.inserted : 0,
      records_updated: written ? totals.updated : 0,
      records_unchanged: written ? totals.unchanged : 0,
      records_rejected: totals.rejected,
      checks_json: JSON.stringify({ pre_load: pre, post_load: post }),
    });
    audit.saveLoadLog(db, { runId, handover, stats, tables, status: loadLogStatus, preResult, postResult, errorCode, errorMessage: reason, start, end, written });
    audit.saveRejects(db, runId, handover.batch_id, stats, end.toISOString());
  })();

  const rejects = Object.values(stats || {}).flatMap((s) => s.rejects.map(({ row, ...r }) => r)).slice(0, 50);
  return {
    ...base,
    status,
    decision,
    reason,
    attempts,
    pre_load: { result: preResult, checks: pre },
    post_load: post ? { result: postResult, checks: post } : null,
    tables: tableCounts(stats),
    totals,
    rejects,
    load_start_ts: ts,
    load_end_ts: end.toISOString(),
    duration_ms: end - start,
  };
}

// Loads a HELD batch from staging after a reviewer approved it.
function approveBatch(db, { batch_id: batchId, reviewer, run_id: runId }, options) {
  const batch = audit.getBatch(db, batchId);
  if (!batch) return { error: { status: 404, code: "not_found", message: `no batch ${batchId}` } };
  if (batch.status !== "HELD") return { error: { status: 409, code: "conflict", message: `batch ${batchId} is ${batch.status}, not HELD` } };
  const handover = JSON.parse(batch.handover_json);
  const tables = audit.readStaged(db, batchId);
  return runLoad(db, { run_id: runId, handover, tables }, { ...options, approvedBy: reviewer });
}

// Marks a HELD or FAILED batch REJECTED; its staged rows stay for the audit.
function rejectBatch(db, { batch_id: batchId, reviewer, reason }, now = new Date()) {
  const batch = audit.getBatch(db, batchId);
  if (!batch) return { error: { status: 404, code: "not_found", message: `no batch ${batchId}` } };
  if (!["HELD", "FAILED"].includes(batch.status)) return { error: { status: 409, code: "conflict", message: `batch ${batchId} is ${batch.status}; only HELD or FAILED batches can be rejected` } };
  db.prepare(`UPDATE etl_batches SET status = 'REJECTED', decision = 'REJECTED', reason = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ?
              WHERE batch_id = ?`).run(`rejected by ${reviewer}: ${reason}`, reviewer, now.toISOString(), now.toISOString(), batchId);
  return { batch_id: batchId, status: "REJECTED", decision: "REJECTED", reviewed_by: reviewer, reason };
}

module.exports = { runLoad, approveBatch, rejectBatch };
