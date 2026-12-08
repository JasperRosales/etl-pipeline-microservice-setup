// Read-only view of the warehouse for the TUI: batches, one batch's audit
// trail and the sales summary the dashboard shows. One read-only SQLite
// handle, reopened after an error (for example the file was reset).

"use strict";

const fs = require("fs");
const { openWarehouse } = require("../../services/loader/schema");
const { SUMMARY } = require("../../services/reporter/queries");
const { buildSummary, addDays } = require("../../services/reporter/summary");
const { listBatches, batchDetail } = require("../lib/review");

const RANGES = [
  { key: "7", label: "last 7 days", days: 7 },
  { key: "30", label: "last 30 days", days: 30 },
  { key: "90", label: "last 90 days", days: 90 },
  { key: "all", label: "all data", days: null },
];

function createData(config) {
  let db = null;
  const snap = { batches: [], detail: null, summary: null, error: null, at: 0 };

  function handle() {
    if (db) return db;
    if (!fs.existsSync(config.dbPath)) return null;
    db = openWarehouse(config.dbPath, { readonly: true });
    return db;
  }

  function close() {
    try {
      if (db) db.close();
    } catch {}
    db = null;
  }

  function summaryFor(h, range) {
    const span = h.prepare(SUMMARY.dataRange).get();
    if (!span.last) return null;
    const key = (k) => `${String(k).slice(0, 4)}-${String(k).slice(4, 6)}-${String(k).slice(6, 8)}`;
    const to = key(span.last);
    const from = range.days ? addDays(to, -(range.days - 1)) : key(span.first);
    const s = buildSummary(h, { from, to }, config.businessTz);
    return s.error ? null : s;
  }

  // view decides what is worth reading: the batch list always (header and
  // batches tab), one batch's detail on the checks tab, the summary on sales.
  function refresh({ view, batchId, range }) {
    try {
      const h = handle();
      if (!h) {
        Object.assign(snap, { batches: [], detail: null, summary: null, error: "no warehouse yet (press i to create it)" });
        return snap;
      }
      snap.batches = listBatches(h, 50);
      snap.detail = view === "checks" && batchId ? batchDetail(h, batchId) : null;
      snap.summary = view === "sales" ? summaryFor(h, range) : null;
      snap.error = null;
    } catch (err) {
      close();
      snap.error = /no such table/.test(err.message) ? "warehouse not initialised (press i)" : err.message;
    }
    snap.at = Date.now();
    return snap;
  }

  return { refresh, close, snap };
}

module.exports = { createData, RANGES };
