// Extractor service (port 3001) - POST /extract, GET /health.
// Contract: docs/http-contract.md section 5.
//
//   POST /extract {}                                       the POS CSV at CSV_PATH
//   POST /extract { "since": "2026-10-12T00:00:00Z" }      only rows at or after it
//   POST /extract { "file": "data/samples/csv/clean.csv" } another source under data/
//                                                          (.csv, or .json raw transactions)
//   POST /extract { "force": true }                        send an already loaded batch again
//
// The extractor decides what goes on (gate.js). It counts every row as
// loaded (new, handed on), rejected (bad) or duplicate (repeated, or already
// in the warehouse), and answers with status:
//   APPROVED   the batch and its counts; the scheduler sends it on
//   REJECTED   bad data (`blocked` says why), no transactions
//   DUPLICATE  this exact batch was already loaded / held / rejected
//              (`duplicate_of`), no transactions
// The scheduler stops on REJECTED and DUPLICATE, so the transformer, loader
// and notifier never see those batches; only this service logs them
// (extract_blocked, extract_duplicate).
//
// The file is read fresh on every request, so rows appended between runs are
// picked up by the next run. CSV format: csv.js; JSON: json-source.js.

"use strict";

const path = require("path");
const { start, sendError } = require("../shared/app");
const { runId } = require("../shared/ids");
const { extractGated } = require("./gate");
const { openLookup } = require("./warehouse");

// 2026-10-01T02:54:09.000Z -> 2026-10-01T02:54:09Z (whole seconds only).
const isoShort = (iso) => iso.replace(/\.000Z$/, "Z");

start("extractor", (app, ctx) => {
  const { config, log } = ctx;

  const dataDir = path.join(config.projectRoot, "data");

  // A source other than CSV_PATH: a .csv or .json file inside data/ only.
  function sourceFile(value) {
    if (value === undefined) return { file: config.csvPath };
    if (typeof value !== "string" || !value.trim()) return { error: "file must be a path under data/" };
    const file = path.resolve(config.projectRoot, value);
    const rel = path.relative(dataDir, file);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return { error: "file must be inside the project's data/ folder" };
    if (![".csv", ".json"].includes(path.extname(file).toLowerCase())) return { error: "file must be a .csv or .json file" };
    return { file };
  }

  app.post("/extract", async (req, res) => {
    const body = req.body || {};
    const unknown = Object.keys(body).filter((k) => !["since", "file", "force"].includes(k));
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
    if (body.force !== undefined && typeof body.force !== "boolean") return sendError(res, 400, "invalid_request", "force must be true or false");
    const { file, error } = sourceFile(body.file);
    if (error) return sendError(res, 400, "invalid_request", error);

    const now = new Date();
    const id = runId("EXT", now);
    const lookup = openLookup(config.dbPath);
    try {
      const batch = extractGated(file, { since, now, id, maxRejectRatio: config.maxRejectRatio, lookup, force: body.force === true });
      const base = { run_id: id, batch_id: batch.batch_id, file: batch.source_file, ...batch.counts };
      if (batch.status === "REJECTED") {
        const b = batch.blocked;
        log.warn("extract_blocked", { ...base, code: b.code, reason: b.reason, reasons: b.reasons });
      } else if (batch.status === "DUPLICATE") {
        log.info("extract_duplicate", { ...base, earlier: batch.duplicate_of.status });
      } else {
        const w = batch.batch_window;
        log.info("extract", {
          ...base,
          filtered: batch.rows_filtered || undefined,
          forced: body.force === true || undefined,
          window: w.start ? `${isoShort(w.start)}/${isoShort(w.end)}` : undefined,
          duration_ms: batch.duration_ms,
        });
      }
      res.json(batch);
    } catch (err) {
      log.error("extract_failed", { run_id: id, file: path.basename(file), message: err.message });
      sendError(res, 500, "internal_error", `extract failed: ${err.message}`);
    } finally {
      if (lookup) lookup.close();
    }
  });
});
