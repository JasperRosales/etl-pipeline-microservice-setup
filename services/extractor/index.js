// Extractor service (port 3001) - POST /extract, GET /health.
// Contract: docs/http-contract.md section 5.
//
// Reads the POS transactions CSV at CSV_PATH (default ./data/transactions.csv),
// normalizes the rows into the raw Transaction shape, and returns them with
// the extraction metadata (batch.js): extraction run ID (EXT_...), batch ID
// and window, counts, timings and validation results.
//
// The file is read fresh on every request, so rows appended between runs are
// picked up by the next run. An unchanged file keeps its batch ID, so the
// loader skips it as a duplicate batch. CSV format: services/extractor/csv.js.
// Rows that do not normalize cleanly are passed through; the transformer rejects
// them with a reason (that is the contract's division of labor). The one
// exception is a row with the wrong number of cells: its values cannot be
// trusted to be in the right columns, so it is returned in `rejected`.

"use strict";

const { start, sendError } = require("../shared/app");
const { runId } = require("../shared/ids");
const { extractBatch } = require("./batch");

start("extractor", (app, ctx) => {
  const { config, log } = ctx;

  app.post("/extract", async (req, res) => {
    const body = req.body || {};
    const unknown = Object.keys(body).filter((k) => k !== "since");
    if (unknown.length) {
      return sendError(res, 400, "invalid_request", `unknown field(s): ${unknown.join(", ")}`);
    }
    let since;
    if (body.since !== undefined) {
      if (typeof body.since !== "string" || Number.isNaN(Date.parse(body.since))) {
        return sendError(res, 400, "invalid_request", "since must be an ISO 8601 timestamp");
      }
      since = new Date(body.since).toISOString();
    }

    const now = new Date();
    const id = runId("EXT", now);
    try {
      const batch = extractBatch(config.csvPath, { since, now, id });
      if (batch.rejected.length) log.warn("extract_rejected", { run_id: id, batch_id: batch.batch_id, rejected: batch.rejected });
      log.info("extract", {
        run_id: id,
        batch_id: batch.batch_id,
        status: batch.status,
        rows_read: batch.rows_read,
        rows: batch.rows,
        rejected: batch.rows_rejected,
        window_start: batch.batch_window.start,
        window_end: batch.batch_window.end,
        duration_ms: batch.duration_ms,
        file: config.csvPath,
      });
      res.json(batch);
    } catch (err) {
      log.error("extract_failed", { run_id: id, status: "REJECTED", error_code: "source_unreadable", message: err.message });
      sendError(res, 500, "internal_error", `CSV extract failed: ${err.message}`);
    }
  });
});
