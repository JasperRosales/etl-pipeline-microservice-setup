// Runs every test CSV in data/samples/csv/ through the extractor's gate and,
// when the gate lets it through, Stage 2, and checks each file stops where it
// was built to (scripts/make-sample-csvs.js).

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { extractGated } = require("../services/extractor/gate");
const { transformHandover } = require("../services/transformer/handover");

const DIR = path.join(__dirname, "..", "data", "samples", "csv");
const NOW = new Date("2026-11-01T00:00:00Z");
const STAGE2 = { businessTz: "+08:00", maxRejectRatio: 0.6, reviewRejectRatio: 0.05 };

// file -> where it stops: an extractor block code, or the Stage 2 status;
// then [bad, total] rows where that is known.
const EXPECTED = {
  "clean.csv": ["APPROVED", 0, 20],
  "clean-excel-export.csv": ["APPROVED", 0, 15],
  "clean-reordered-extra-columns.csv": ["APPROVED", 0, 12],
  "clean-with-discounts.csv": ["APPROVED", 0, 16],
  "few-bad-4pct.csv": ["APPROVED", 1, 25],
  "review-edge-5pct-bad.csv": ["MANUAL_REVIEW", 1, 20],
  "few-bad-20pct.csv": ["MANUAL_REVIEW", 4, 20],
  "edge-59pct-bad.csv": ["MANUAL_REVIEW", 13, 22],
  "review-mixed-currency.csv": ["MANUAL_REVIEW", 0, 20],
  "review-missing-store-cashier.csv": ["MANUAL_REVIEW", 0, 20],
  "edge-60pct-bad.csv": ["too_many_bad_rows", 12, 20],
  "amount-mismatch-65pct.csv": ["too_many_bad_rows", 13, 20],
  "duplicates-70pct.csv": ["too_many_bad_rows", 7, 10],
  "conflicting-duplicates-70pct.csv": ["too_many_bad_rows", 7, 10],
  "broken-columns-70pct.csv": ["too_many_bad_rows", 14, 20],
  "future-dates-75pct.csv": ["too_many_bad_rows", 15, 20],
  "mostly-bad-80pct.csv": ["too_many_bad_rows", 16, 20],
  "all-bad.csv": ["too_many_bad_rows", 9, 9],
  "header-only.csv": ["no_rows", 0, 0],
  "empty-file.csv": ["no_rows", 0, 0],
  "missing-header-column.csv": ["bad_file"],
  "semicolon-delimited.csv": ["bad_file"],
  "unterminated-quote.csv": ["bad_file"],
  "not-utf8.csv": ["bad_file"],
};

function run(file) {
  const extracted = extractGated(path.join(DIR, file), { now: NOW, maxRejectRatio: 0.6 });
  if (extracted.status === "REJECTED") return { extracted, stop: extracted.blocked.code, bad: extracted.blocked.bad, total: extracted.blocked.total };
  const t = transformHandover(extracted.transactions, { extraction: extracted, config: STAGE2, now: NOW.getTime() });
  return { extracted, transformed: t, stop: t.status, bad: t.quality.bad, total: t.quality.total };
}

for (const [file, [stop, bad, total]] of Object.entries(EXPECTED)) {
  test(`${file} stops at ${stop}`, () => {
    const r = run(file);
    assert.equal(r.stop, stop);
    if (bad !== undefined) assert.deepEqual([r.bad, r.total], [bad, total]);
    if (r.extracted.status === "REJECTED") {
      // A blocked batch hands nothing on.
      assert.equal(r.extracted.rows, 0);
      assert.deepEqual(r.extracted.transactions, []);
    }
  });
}

test("the mixed files hit every bad row reason", () => {
  const reasons = Object.keys(run("all-bad.csv").extracted.blocked.reasons).sort();
  assert.deepEqual(reasons, [
    "amount_mismatch",
    "future_timestamp",
    "invalid_amount",
    "invalid_currency",
    "invalid_discount",
    "invalid_items",
    "invalid_timestamp",
    "missing_external_id",
    "wrong_field_count",
  ]);
});

test("the review scenarios are held for the reason they were built for", () => {
  const issues = (file) => run(file).transformed.handover.issues.map((i) => i.check);
  assert.deepEqual(issues("review-mixed-currency.csv"), ["single_currency"]);
  assert.deepEqual(issues("review-missing-store-cashier.csv"), ["optional_null_rate"]);
  assert.deepEqual(issues("review-edge-5pct-bad.csv"), ["reject_rate_review"]);
});

test("every sample CSV has an expectation", () => {
  const files = fs.readdirSync(DIR).filter((f) => f.endsWith(".csv"));
  for (const f of files) assert.ok(f in EXPECTED, `no expectation for ${f}`);
  assert.equal(files.length, Object.keys(EXPECTED).length);
});
