// Transformer service (port 3002) - POST /transform, GET /health.
// Contract: docs/http-contract.md sections 4 and 5; rules: docs/transformer.md.
//
// One request = one transformation run (TRN_...):
//   1. validate every raw transaction (validate.js, rules C-01 to C-13) and
//      compute its dedupe_hash; rejected rows keep their reason and rule ID
//   2. clean, standardize and shape the accepted rows into the dimensional
//      tables the loader writes (shape.js, rules C-14, S-06 to S-08, B-01 to B-06)
//   3. run the data quality checks and decide APPROVED / MANUAL_REVIEW /
//      REJECTED (handover.js)
//   4. write rejected rows to the quarantine file (quarantine.js)
//
// Invariants: rows_in === rows_out + rejected.length, input is never mutated.
// Duplicates against the database are the loader's job.

"use strict";

const path = require("path");
const { start } = require("../shared/app");
const { RUN_ID_RE } = require("../shared/ids");
const { transformHandover } = require("./handover");
const { writeQuarantine } = require("./quarantine");

// Project-relative when the file is inside the project (logs/quarantine/...).
function shortPath(root, file) {
  const rel = path.relative(root, file);
  return rel.startsWith("..") || path.isAbsolute(rel) ? file : rel;
}

// Matches the extractor's CSV row limit; a bigger batch is a client bug.
const MAX_BATCH = 5_000;
const EXTRACTION_FIELDS = new Set(["run_id", "batch_id", "batch_window", "rows_rejected"]);

// The optional Stage 1 metadata the scheduler forwards with the rows.
function extractionProblem(e) {
  if (e === undefined) return null;
  if (!e || typeof e !== "object" || Array.isArray(e)) return "extraction must be an object";
  const unknown = Object.keys(e).filter((k) => !EXTRACTION_FIELDS.has(k));
  if (unknown.length) return `extraction has unknown field(s): ${unknown.join(", ")}`;
  if (e.run_id !== undefined && (typeof e.run_id !== "string" || !RUN_ID_RE.test(e.run_id))) return "extraction.run_id must be 1-100 letters, digits, '-' or '_'";
  if (e.batch_id !== undefined && (typeof e.batch_id !== "string" || !RUN_ID_RE.test(e.batch_id))) return "extraction.batch_id must be 1-100 letters, digits, '-' or '_'";
  if (e.rows_rejected !== undefined && (!Number.isInteger(e.rows_rejected) || e.rows_rejected < 0)) return "extraction.rows_rejected must be a non-negative integer";
  if (e.batch_window !== undefined && (!e.batch_window || typeof e.batch_window !== "object" || Array.isArray(e.batch_window))) return "extraction.batch_window must be an object";
  return null;
}

start("transformer", (app, ctx) => {
  const { config, sendError, log } = ctx;

  app.post("/transform", (req, res) => {
    const body = req.body || {};
    if (!Array.isArray(body.transactions)) {
      return sendError(res, 400, "invalid_request", "transactions must be an array");
    }
    const unknown = Object.keys(body).filter((k) => k !== "transactions" && k !== "extraction");
    if (unknown.length) {
      return sendError(res, 400, "invalid_request", `unknown field(s): ${unknown.join(", ")}`);
    }
    if (body.transactions.length > MAX_BATCH) {
      return sendError(res, 400, "invalid_request", `transactions must have at most ${MAX_BATCH} entries`);
    }
    const problem = extractionProblem(body.extraction);
    if (problem) return sendError(res, 400, "invalid_request", problem);

    const run = transformHandover(body.transactions, { extraction: body.extraction, config });
    let quarantine = null;
    try {
      quarantine = writeQuarantine(config.logDir, run);
    } catch (err) {
      log.error("quarantine_failed", { batch_id: run.batch_id, message: err.message });
    }

    // Rejected rows are counted by reason; the rows themselves are in the
    // quarantine file. failed_checks lists only checks that did not pass.
    const reasons = {};
    for (const r of run.rejected) reasons[r.reason] = (reasons[r.reason] || 0) + 1;
    log.info("transform", {
      run_id: run.transformation_run_id,
      parent_run_id: run.parent_run_id,
      batch_id: run.batch_id,
      status: run.status,
      rows_in: run.rows_in,
      rows_out: run.rows_out,
      rejected: run.rejected.length,
      reasons,
      failed_checks: run.validation.filter((c) => c.result !== "PASS").map((c) => `${c.check} ${c.result}`),
      quarantine: quarantine ? shortPath(config.projectRoot, quarantine) : undefined,
      duration_ms: run.duration_ms,
    });

    res.json(run);
  });
});
