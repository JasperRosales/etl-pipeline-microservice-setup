// Batch review shared by the TUI and `npm run batch`: list batches, read one
// batch's audit trail (checks, per-table load log, rejected rows), and
// approve or reject a HELD batch.
//
// Approve and reject go through the loader service when it is running, so
// its log records the decision; when it is not, the same loader code runs
// in this process (SQLite's write lock and busy timeout keep that safe).

"use strict";

const http = require("http");
const os = require("os");
const { openWarehouse, ensureSchema } = require("../../services/loader/schema");
const { approveBatch, rejectBatch } = require("../../services/loader/store");
const { runId } = require("../../services/shared/ids");

const LIST = `
  SELECT batch_id, window_start, window_end, status, decision, reason, attempts, handover_status,
         records_received, records_loaded, records_rejected, reviewed_by, reviewed_at,
         first_seen_at, updated_at, published_at, last_run_id
  FROM etl_batches ORDER BY updated_at DESC LIMIT ?`;

function listBatches(db, limit = 50) {
  return db.prepare(LIST).all(limit);
}

const parse = (text, fallback) => {
  try {
    return text ? JSON.parse(text) : fallback;
  } catch {
    return fallback;
  }
};

// Everything recorded about one batch's latest load attempt.
function batchDetail(db, batchId) {
  const batch = db.prepare("SELECT * FROM etl_batches WHERE batch_id = ?").get(batchId);
  if (!batch) return null;
  const run = batch.last_run_id ? db.prepare("SELECT * FROM etl_runs WHERE run_id = ?").get(batch.last_run_id) : null;
  const checks = parse(run && run.checks_json, { pre_load: [], post_load: null });
  const loadLog = run ? db.prepare("SELECT * FROM load_log WHERE run_id = ? ORDER BY load_log_id").all(run.run_id) : [];
  const rejects = run
    ? db.prepare("SELECT table_name, row_no, natural_key, error_code, error_message FROM load_rejects WHERE run_id = ? ORDER BY reject_id LIMIT 20").all(run.run_id)
    : [];
  const rejectCount = run ? db.prepare("SELECT COUNT(*) AS n FROM load_rejects WHERE run_id = ?").get(run.run_id).n : 0;
  return { batch, run, checks, loadLog, rejects, rejectCount, handover: parse(batch.handover_json, {}) };
}

// Name recorded as reviewer: ETL_REVIEWER, else the OS user.
function reviewerName() {
  const raw = process.env.ETL_REVIEWER || (() => {
    try {
      return os.userInfo().username;
    } catch {
      return "";
    }
  })();
  const clean = String(raw).replace(/[^\w .@-]/g, "").trim().slice(0, 60);
  return clean || "reviewer";
}

function post(config, route, body) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        host: config.host,
        port: config.services.loader.port,
        path: route,
        method: "POST",
        agent: false,
        timeout: 60_000,
        headers: { "content-type": "application/json", "content-length": data.length },
      },
      (res) => {
        let raw = "";
        res.on("data", (d) => (raw += d));
        res.on("end", () => {
          const parsed = parse(raw, null);
          if (res.statusCode >= 200 && res.statusCode < 300 && parsed) resolve(parsed);
          else {
            const err = new Error((parsed && parsed.error && parsed.error.message) || `loader answered HTTP ${res.statusCode}`);
            err.status = res.statusCode;
            reject(err);
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("loader did not answer in 60 s")));
    req.on("error", reject);
    req.end(data);
  });
}

// action: "approve" | "reject". Returns { via: "loader" | "local", result }.
async function review(config, action, body) {
  const route = action === "approve" ? "/load/approve" : "/load/reject";
  try {
    return { via: "loader", result: await post(config, route, body) };
  } catch (err) {
    // Only fall back when the loader is not there; a real answer (409, 404,
    // 400) is the decision and is passed on.
    if (err.status || !["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH"].includes(err.code)) throw err;
  }
  const db = openWarehouse(config.dbPath);
  try {
    ensureSchema(db);
    const result =
      action === "approve"
        ? approveBatch(db, { ...body, run_id: body.run_id || runId("RUN") }, { dbPath: config.dbPath, config })
        : rejectBatch(db, body);
    if (result.error) {
      const err = new Error(result.error.message || String(result.error));
      err.status = result.error.status;
      throw err;
    }
    return { via: "local", result };
  } finally {
    db.close();
  }
}

module.exports = { listBatches, batchDetail, reviewerName, review };
