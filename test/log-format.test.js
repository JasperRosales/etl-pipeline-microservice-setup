// The readable log line (services/shared/log-format.js) and the logger's
// compact JSONL (services/shared/logger.js).

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { formatEvent } = require("../services/shared/log-format");
const { createLogger, compact } = require("../services/shared/logger");
const { tempDir } = require("./helpers");

const at = (h, m, s) => new Date(2026, 11, 8, h, m, s).toISOString(); // local time
const line = (e) => formatEvent({ ts: at(12, 21, 30), level: "info", ...e }, { withDate: false });

test("pipeline events read as one sentence with the ids and counts that matter", () => {
  assert.equal(
    line({ event: "extract", file: "transactions.csv", loaded: 410, rejected: 0, duplicate: 0, batch_id: "BATCH_20261207_c65d539105", duration_ms: 18 }),
    "12:21:30 INFO  extract          transactions.csv: 410 loaded, 0 rejected, 0 duplicate -> BATCH_20261207_c65d539105 (18 ms)"
  );
  assert.equal(
    line({ level: "warn", event: "extract_blocked", file: "bad.csv", reason: "16 of 20 rows are bad (80%; the limit is 60%)", reasons: { invalid_amount: 2, missing_external_id: 3 } }),
    "12:21:30 WARN  extract_blocked  bad.csv: REJECTED, 16 of 20 rows are bad (80%; the limit is 60%) [missing_external_id 3, invalid_amount 2]; nothing sent on"
  );
  assert.equal(
    line({ event: "extract_duplicate", file: "transactions.csv", loaded: 0, rejected: 0, duplicate: 410, batch_id: "B", earlier: "SUCCESS" }),
    "12:21:30 INFO  extract_duplicate transactions.csv: 0 loaded, 0 rejected, 410 duplicate; B is already SUCCESS, nothing sent on"
  );
  assert.equal(
    line({ event: "transform", batch_id: "B", status: "MANUAL_REVIEW", rows_in: 20, rows_out: 16, rejected: 4, reasons: { invalid_amount: 4 }, failed_checks: ["reject_rate_review WARNING"], duration_ms: 3 }),
    "12:21:30 INFO  transform        B MANUAL_REVIEW: 20 in, 16 out, 4 rejected [invalid_amount 4]; checks: reject_rate_review WARNING (3 ms)"
  );
  assert.equal(line({ event: "load", batch_id: "B", status: "SKIPPED", reason: "duplicate_batch: already loaded" }), "12:21:30 INFO  load             B SKIPPED: duplicate_batch: already loaded");
  assert.equal(
    line({ event: "load", batch_id: "B", status: "SUCCESS", received: 30, inserted: 10, updated: 2, unchanged: 18, rejected: 0, duration_ms: 40 }),
    "12:21:30 INFO  load             B SUCCESS: +10 new, 2 updated, 18 unchanged rows (40 ms)"
  );
  assert.equal(line({ event: "batch_unchanged", batch_id: "B", duration_ms: 60 }), "12:21:30 INFO  batch_unchanged  B unchanged, already loaded (60 ms)");
  assert.equal(
    line({ event: "pipeline_ok", batch_id: "B", sales_inserted: 24, sales_updated: 0, sales_unchanged: 0, bad_rows: 1, reasons: { a: 1 }, duration_ms: 73 }),
    "12:21:30 INFO  pipeline_ok      B loaded: +24 new, 0 updated, 0 unchanged sales; 1 bad row [a 1] (73 ms)"
  );
  const many = { a: 5, b: 4, c: 3, d: 2, e: 1, f: 1 };
  assert.match(line({ event: "extract_blocked", file: "x.csv", reason: "r", reasons: many }), /\[a 5, b 4, c 3, d 2, \+2 more\]; nothing sent on$/);
});

test("unknown events fall back to the message and key=value pairs; the date is optional", () => {
  assert.equal(line({ level: "error", event: "schema_failed", message: "disk full", port: 3003 }), "12:21:30 ERROR schema_failed    disk full port=3003");
  assert.match(formatEvent({ ts: at(9, 5, 7), level: "info", event: "x" }), /^2026-12-08 09:05:07 INFO  x/);
});

test("the logger leaves empty fields out of the JSONL and prints the readable line", (t) => {
  assert.deepEqual(compact({ a: 0, b: null, c: undefined, d: [], e: {}, f: "", g: [1], h: { x: 1 }, i: false }), { a: 0, f: "", g: [1], h: { x: 1 }, i: false });

  const dir = tempDir("etl-test-logger-");
  const printed = [];
  const original = console.log;
  console.log = (s) => printed.push(s);
  t.after(() => (console.log = original));
  createLogger("loader", dir).info("load", { batch_id: "B", status: "SKIPPED", decision: null, reason: "duplicate_batch: x", failed_checks: [] });
  console.log = original;

  const entry = JSON.parse(fs.readFileSync(path.join(dir, "loader.jsonl"), "utf8"));
  assert.deepEqual(Object.keys(entry), ["ts", "service", "level", "event", "batch_id", "status", "reason"]);
  assert.match(printed[0], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} INFO  load {13}B SKIPPED: duplicate_batch: x$/);
});
