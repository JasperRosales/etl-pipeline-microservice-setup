// Turns one structured log event into one readable line. The logger prints it
// to the console (so logs/<service>.out.log reads like a story), and the TUI
// uses it for the log pane. The .jsonl file keeps the fields for tools.
//
//   2026-12-08 12:21:30 INFO  extract          transactions.csv: 410 loaded, 0 rejected, 0 duplicate -> BATCH_20261207_c65d539105 (18 ms)
//   2026-12-08 12:21:31 WARN  extract_blocked  mostly-bad-80pct.csv: REJECTED, 16 of 20 rows are bad (80%; the limit is 60%) [...]
//   2026-12-08 12:21:31 INFO  load             BATCH_20261207_c65d539105 SKIPPED: duplicate_batch: already loaded ...
//
// Unknown events fall back to "message" or key=value pairs, so a new log call
// never needs a formatter to be readable.

"use strict";

const ms = (e) => (e.duration_ms === undefined ? "" : ` (${e.duration_ms} ms)`);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
// { reason: n } -> " [biggest 4, +N more]"; the .jsonl line keeps them all.
const counts = (obj, max = 4) => {
  const entries = Object.entries(obj || {}).sort((a, b) => b[1] - a[1]);
  if (!entries.length) return "";
  const shown = entries.slice(0, max).map(([k, v]) => `${k} ${v}`);
  if (entries.length > max) shown.push(`+${entries.length - max} more`);
  return ` [${shown.join(", ")}]`;
};
const why = (e) => (e.reason ? `: ${e.reason}` : "");
// The extractor's three counts (services/extractor/gate.js).
const tally = (e) => `${e.loaded ?? e.rows ?? 0} loaded, ${e.rejected ?? 0} rejected, ${e.duplicate ?? 0} duplicate`;

const FORMATS = {
  startup: (e) => `listening on ${e.host}:${e.port} (v${e.version})`,
  shutdown: (e) => `stopping (${e.reason})`,
  startup_failed: (e) => `cannot listen on port ${e.port}: ${e.error}`,

  extract: (e) => `${e.file}: ${tally(e)} -> ${e.batch_id}${e.filtered ? ` (${e.filtered} before --since skipped)` : ""}${e.forced ? " (forced)" : ""}${ms(e)}`,
  extract_blocked: (e) => `${e.file}: REJECTED, ${e.reason}${counts(e.reasons)}; nothing sent on`,
  extract_duplicate: (e) => `${e.file}: ${tally(e)}; ${e.batch_id} is already ${e.earlier}, nothing sent on`,
  extract_failed: (e) => `cannot read ${e.file}: ${e.message}`,

  transform: (e) =>
    `${e.batch_id} ${e.status}: ${e.rows_in} in, ${e.rows_out} out` +
    (e.rejected ? `, ${e.rejected} rejected${counts(e.reasons)}` : "") +
    (e.failed_checks ? `; checks: ${e.failed_checks.join(", ")}` : "") +
    (e.quarantine ? `; rejects in ${e.quarantine}` : "") +
    ms(e),

  load: (e) => loadLine(e),
  load_approved: (e) => loadLine(e),
  batch_rejected_by_reviewer: (e) => `${e.batch_id} REJECTED by ${e.reviewed_by}: ${e.reason}`,

  pipeline_ok: (e) =>
    `${e.batch_id} loaded: +${e.sales_inserted} new, ${e.sales_updated} updated, ${e.sales_unchanged} unchanged sales` +
    (e.bad_rows ? `; ${plural(e.bad_rows, "bad row")}${counts(e.reasons)}` : "") +
    (e.load_rejected ? `; ${e.load_rejected} rows rejected by the loader` : "") +
    ms(e),
  batch_unchanged: (e) => `${e.batch_id} unchanged, already loaded${ms(e)}`,
  batch_held: (e) => `${e.batch_id} held for review${why(e)}`,
  batch_rejected: (e) => `${e.batch_id} rejected, nothing loaded${why(e)}`,
  batch_failed: (e) => `${e.batch_id} failed on attempt ${e.attempts}, rolled back${why(e)}`,
  pipeline_failed: (e) => `run ${e.run_id} failed: ${e.message}${ms(e)}`,
  cron_scheduled: (e) => `running the pipeline on cron "${e.cron}"`,
  invalid_cron: (e) => `ETL_CRON "${e.cron}" is not a valid cron expression; not starting`,
  tick_skipped: (e) => `tick skipped: ${e.reason}`,
  retry: (e) => `retry ${e.attempt} of ${e.target || e.label || "call"} in ${e.delay_ms} ms: ${e.message}`,

  notify: (e) => `${e.delivered === false ? "NOT delivered" : "sent"} [${e.channel}] ${e.subject}`,
  report: (e) => `daily report ${e.date} (${e.tz}): ${plural(e.transactions_count, "sale")}`,
};

function loadLine(e) {
  if (e.status === "SKIPPED") return `${e.batch_id} SKIPPED${why(e)}`;
  // Row counts (every table) only mean something once the batch committed.
  const rows = e.status !== "SUCCESS" || e.received === undefined ? "" : `: +${e.inserted} new, ${e.updated} updated, ${e.unchanged} unchanged rows${e.rejected ? `, ${e.rejected} rejected` : ""}`;
  const checks = [e.pre_load && `pre-load ${e.pre_load}`, e.post_load && `post-load ${e.post_load}`].filter(Boolean).join(", ");
  return `${e.batch_id} ${e.status}${rows}${checks ? `; ${checks}` : ""}${ms(e)}${why(e)}`;
}

const HIDDEN = new Set(["ts", "service", "level", "event"]);

function fallback(e) {
  const rest = Object.entries(e)
    .filter(([k]) => !HIDDEN.has(k) && k !== "message")
    .map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : v}`);
  return [e.message, ...rest].filter(Boolean).join(" ");
}

const two = (n) => String(n).padStart(2, "0");
function localStamp(ts, withDate) {
  const d = ts ? new Date(ts) : new Date();
  const time = `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
  return withDate ? `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${time}` : time;
}

const LEVELS = { info: "INFO ", warn: "WARN ", error: "ERROR" };

// entry: { ts, level, event, ...fields } -> one line. withDate adds the local
// date in front of the time (the log files keep it; the TUI pane drops it).
function formatEvent(entry, { withDate = true } = {}) {
  const format = FORMATS[entry.event];
  let text;
  try {
    text = format ? format(entry) : fallback(entry);
  } catch {
    text = fallback(entry);
  }
  return `${localStamp(entry.ts, withDate)} ${LEVELS[entry.level] || entry.level} ${String(entry.event).padEnd(16)} ${text}`;
}

module.exports = { formatEvent };
