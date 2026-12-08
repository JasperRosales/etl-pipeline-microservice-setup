// Loader service (port 3003) - Stage 3 load.
//
//   POST /load          load one transformation handover { run_id, handover, tables, force? }
//   POST /load/approve  load a HELD batch from staging    { batch_id, reviewer, run_id? }
//   POST /load/reject   reject a HELD or FAILED batch     { batch_id, reviewer, reason }
//   GET  /health
//
// Business outcomes (SUCCESS, HELD, SKIPPED, FAILED, REJECTED) are HTTP 200
// with the decision and every check in the body. A malformed request is a
// 400; a database that cannot be opened is a 503.

"use strict";

const { start, sendError } = require("../shared/app");
const { runId, RUN_ID_RE } = require("../shared/ids");
const { ensureSchema, openWarehouse } = require("./schema");
const { loadRequestProblem } = require("./contract");
const { runLoad, approveBatch, rejectBatch } = require("./store");

const REVIEW_FIELDS = { approve: ["batch_id", "reviewer", "run_id"], reject: ["batch_id", "reviewer", "reason"] };

function reviewProblem(body, kind) {
  const unknown = Object.keys(body).filter((k) => !REVIEW_FIELDS[kind].includes(k));
  if (unknown.length) return `unknown field(s): ${unknown.join(", ")}`;
  if (typeof body.batch_id !== "string" || !RUN_ID_RE.test(body.batch_id)) return "batch_id must be 1-100 letters, digits, '-' or '_'";
  if (typeof body.reviewer !== "string" || !/^[\w .@-]{1,60}$/.test(body.reviewer.trim()) || !body.reviewer.trim()) return "reviewer must be a name of 1-60 letters, digits, spaces or . @ _ -";
  if (body.run_id !== undefined && (typeof body.run_id !== "string" || !RUN_ID_RE.test(body.run_id))) return "run_id must be 1-100 letters, digits, '-' or '_'";
  if (kind === "reject" && (typeof body.reason !== "string" || !body.reason.trim() || body.reason.length > 500)) return "reason must be a non-empty string of at most 500 characters";
  return null;
}

start(
  "loader",
  (app, ctx) => {
    const { config, log } = ctx;

    try {
      const db = openWarehouse(config.dbPath);
      ensureSchema(db);
      db.close();
    } catch (err) {
      log.error("schema_failed", { message: err.message }); // /load answers 503 until it can open the database
    }

    function withDb(res, fn) {
      let db;
      try {
        db = openWarehouse(config.dbPath, { fileMustExist: true });
      } catch (err) {
        return sendError(res, 503, "not_ready", `database unavailable: ${err.message}`);
      }
      try {
        fn(db);
      } catch (err) {
        log.error("load_failed", { message: err.message });
        sendError(res, 500, "internal_error", `load failed: ${err.message}`);
      } finally {
        db.close();
      }
    }

    // One line per load: the ids, the status, the per-row counts (not for a
    // skipped batch, where they are all 0), a check result only when it did
    // not pass, and the reason. The decision follows from the status
    // (SUCCESS = APPROVED, HELD = MANUAL_REVIEW, else REJECTED).
    function logResult(event, r) {
      const notPass = (c) => (c && c.result !== "PASS" ? c.result : undefined);
      const fields = {
        run_id: r.run_id,
        batch_id: r.batch_id,
        status: r.status,
        ...(r.status === "SKIPPED" ? {} : r.totals),
        pre_load: notPass(r.pre_load),
        post_load: notPass(r.post_load),
        duration_ms: r.duration_ms,
        reason: r.reason || undefined,
      };
      if (r.status === "FAILED" || r.status === "REJECTED") log.warn(event, fields);
      else log.info(event, fields);
    }

    app.post("/load", (req, res) => {
      const body = req.body || {};
      const problem = loadRequestProblem(body);
      if (problem) return sendError(res, 400, "invalid_request", problem);
      withDb(res, (db) => {
        const result = runLoad(db, body, { dbPath: config.dbPath, config });
        logResult("load", result);
        res.json(result);
      });
    });

    app.post("/load/approve", (req, res) => {
      const body = req.body || {};
      const problem = reviewProblem(body, "approve");
      if (problem) return sendError(res, 400, "invalid_request", problem);
      withDb(res, (db) => {
        const result = approveBatch(db, { ...body, reviewer: body.reviewer.trim(), run_id: body.run_id || runId("RUN") }, { dbPath: config.dbPath, config });
        if (result.error) return sendError(res, result.error.status, result.error.code, result.error.message);
        logResult("load_approved", result);
        res.json(result);
      });
    });

    app.post("/load/reject", (req, res) => {
      const body = req.body || {};
      const problem = reviewProblem(body, "reject");
      if (problem) return sendError(res, 400, "invalid_request", problem);
      withDb(res, (db) => {
        const result = rejectBatch(db, { ...body, reviewer: body.reviewer.trim() });
        if (result.error) return sendError(res, result.error.status, result.error.code, result.error.message);
        log.warn("batch_rejected_by_reviewer", result);
        res.json(result);
      });
    });
  },
  { bodyLimit: "20mb" }
);
