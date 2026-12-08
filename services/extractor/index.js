// Extractor service (port 3001) - POST /extract, GET /health.
// Contract: docs/http-contract.md section 5.
//
// Reads the POS transactions CSV at CSV_PATH (default ./data/transactions.csv),
// normalizes the rows into the raw Transaction shape, and returns them with
// the extraction metadata (batch.js): extraction run ID (EXT_...), batch ID
// and window, counts, timings and validation results.
//
// Bad data stops here (gate.js): a file that cannot be used, a file with no
// rows, or one where MAX_REJECT_RATIO or more of the rows are bad comes back
// as status REJECTED with no transactions and a `blocked` reason. The
// scheduler stops on it, so the transformer, loader and notifier never see
// the batch; only this service logs it (extract_blocked).
//
// The file is read fresh on every request, so rows appended between runs are
// picked up by the next run. An unchanged file keeps its batch ID, so the
// loader skips it as a duplicate batch. CSV format: services/extractor/csv.js.
// In a batch that passes the gate, rows that do not normalize cleanly are
// passed through and the transformer rejects them with a reason. The one
// exception is a row with the wrong number of cells: its values cannot be
// trusted to be in the right columns, so it is returned in `rejected`.

"use strict";

const path = require("path");
const { start, sendError } = require("../shared/app");
const { runId } = require("../shared/ids");
const { extractGated } = require("./gate");

// 2026-10-01T02:54:09.000Z -> 2026-10-01T02:54:09Z (whole seconds only).
const isoShort = (iso) => iso.replace(/\.000Z$/, "Z");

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
      const batch = extractGated(config.csvPath, { since, now, id, maxRejectRatio: config.maxRejectRatio });
      const window = batch.batch_window.start ? `${isoShort(batch.batch_window.start)}/${isoShort(batch.batch_window.end)}` : undefined;
      if (batch.status === "REJECTED") {
        const b = batch.blocked;
        log.warn("extract_blocked", { run_id: id, file: batch.source_file, code: b.code, reason: b.reason, reasons: b.reasons });
      } else {
        log.info("extract", {
          run_id: id,
          batch_id: batch.batch_id,
          file: batch.source_file,
          rows: batch.rows,
          rejected: batch.rows_rejected,
          rejected_rows: batch.rejected.slice(0, 20).map((r) => r.row),
          filtered: batch.rows_filtered || undefined,
          window,
          duration_ms: batch.duration_ms,
        });
      }
      res.json(batch);
    } catch (err) {
      log.error("extract_failed", { run_id: id, file: path.basename(config.csvPath), message: err.message });
      sendError(res, 500, "internal_error", `CSV extract failed: ${err.message}`);
    }
  });
});
