// Pipeline helpers for the scheduler and scripts/run-pipeline.js: each hop's
// response must match the contract before the next hop uses it (a mismatch
// fails the run instead of loading bad data), and the run's outcome becomes
// one log event plus, when something changed, one notification.

"use strict";

const LOAD_STATUSES = ["SUCCESS", "HELD", "SKIPPED", "FAILED", "REJECTED"];

function contractError(route, message) {
  const error = new Error(`${route} broke the contract: ${message}`);
  error.noRetry = true;
  return error;
}

function checkExtract(d) {
  const route = "extractor/extract";
  if (!d || typeof d.run_id !== "string" || d.run_id === "") throw contractError(route, "run_id missing");
  if (typeof d.batch_id !== "string" || d.batch_id === "") throw contractError(route, "batch_id missing");
  if (!Array.isArray(d.transactions)) throw contractError(route, "transactions is not an array");
  if (d.rows !== d.transactions.length) throw contractError(route, `rows ${d.rows} != transactions.length ${d.transactions.length}`);
  if (!Array.isArray(d.rejected)) throw contractError(route, "rejected is not an array");
}

function checkTransform(d, sent) {
  const route = "transformer/transform";
  if (!d || !Array.isArray(d.transactions) || !Array.isArray(d.rejected)) throw contractError(route, "transactions or rejected is not an array");
  if (d.rows_in !== sent) throw contractError(route, `rows_in ${d.rows_in} != ${sent} sent`);
  if (d.rows_out !== d.transactions.length || d.rows_in !== d.rows_out + d.rejected.length) {
    throw contractError(route, "rows_in != rows_out + rejected.length");
  }
  if (!d.handover || typeof d.handover.status !== "string" || !d.tables || typeof d.tables !== "object") {
    throw contractError(route, "handover or tables missing");
  }
}

function checkLoad(d) {
  const route = "loader/load";
  if (!d || !LOAD_STATUSES.includes(d.status)) throw contractError(route, `status must be one of ${LOAD_STATUSES.join(", ")}`);
  if (!d.totals || !Number.isInteger(d.totals.received)) throw contractError(route, "totals missing");
  const t = d.totals;
  if (d.status === "SUCCESS" && t.received !== t.inserted + t.updated + t.unchanged + t.rejected) {
    throw contractError(route, "received != inserted + updated + unchanged + rejected");
  }
}

function reasonText(reasons) {
  const entries = Object.entries(reasons || {});
  return entries.length ? ` [${entries.map(([k, v]) => `${k}: ${v}`).join(", ")}]` : "";
}

// -> { level, event, fields, subject, body }. subject is null for a skipped
// batch: an unchanged CSV every 30 seconds is not news. fields are the log
// line: the ids that trace the run, then only the counts that matter for this
// outcome (the logger drops empty values).
function outcome(runId, extracted, transformed, loaded, durationMs) {
  const t = loaded.totals;
  const sales = (loaded.tables && loaded.tables.fact_sales) || {};
  const bad = transformed.quality || { bad: 0, total: 0, percent: 0, reasons: {} };
  const ids = { run_id: runId, batch_id: loaded.batch_id };
  const trace = { extraction_run_id: extracted.run_id, transformation_run_id: transformed.transformation_run_id };
  const badRows = { bad_rows: bad.bad || undefined, reasons: bad.reasons };
  const head = `run ${runId}, batch ${loaded.batch_id}`;
  const counts = `extracted ${extracted.rows}, ${bad.bad}/${bad.total} bad${reasonText(bad.reasons)}`;

  switch (loaded.status) {
    case "SKIPPED":
      return { level: "info", event: "batch_unchanged", fields: { ...ids, duration_ms: durationMs }, subject: null };
    case "SUCCESS":
      return {
        level: "info",
        event: "pipeline_ok",
        fields: {
          ...ids,
          ...trace,
          sales_inserted: sales.inserted || 0,
          sales_updated: sales.updated || 0,
          sales_unchanged: sales.unchanged || 0,
          ...badRows,
          load_rejected: t.rejected || undefined,
          duration_ms: durationMs,
        },
        subject: "ETL batch loaded: new data available",
        body: `${head}: ${counts}; sales +${sales.inserted || 0} new, ${sales.updated || 0} updated, ${sales.unchanged || 0} unchanged; load rejected ${t.rejected} (${durationMs}ms)`,
      };
    case "HELD":
      return {
        level: "warn",
        event: "batch_held",
        fields: { ...ids, ...trace, ...badRows, reason: loaded.reason, duration_ms: durationMs },
        subject: "ETL batch held for manual review",
        body: `${head}: ${counts}; nothing published. ${loaded.reason}. Approve or reject it in the TUI or with npm run batch.`,
      };
    case "REJECTED":
      return {
        level: "warn",
        event: "batch_rejected",
        fields: { ...ids, ...trace, ...badRows, reason: loaded.reason, duration_ms: durationMs },
        subject: "ETL batch rejected: nothing loaded",
        body: `${head}: ${counts}; ${loaded.reason}`,
      };
    default:
      return {
        level: "error",
        event: "batch_failed",
        fields: { ...ids, ...trace, attempts: loaded.attempts, reason: loaded.reason, duration_ms: durationMs },
        subject: "ETL batch failed and was rolled back",
        body: `${head}: attempt ${loaded.attempts}; ${loaded.reason}. It is retried on the next run.`,
      };
  }
}

module.exports = { LOAD_STATUSES, checkExtract, checkTransform, checkLoad, outcome };
