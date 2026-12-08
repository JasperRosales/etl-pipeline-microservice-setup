// Batch quality gate: a dataset where too many rows are bad is not loaded as
// a whole instead of loading the few rows that happened to pass.
//
// The ratio counts both the extractor's rejects (CSV rows it could not map)
// and the transformer's rejects (rows that failed validation) against every
// row the extractor read. The verdict is the Stage 2 acceptance decision
// (docs/transformer.md section 10):
//
//   ratio <  REVIEW_REJECT_RATIO (default 5%)       APPROVED       load automatically
//   ratio >= REVIEW_REJECT_RATIO, < MAX_REJECT_RATIO MANUAL_REVIEW  hold until a reviewer approves
//   ratio >= MAX_REJECT_RATIO (default 60%)          REJECTED       nothing is loaded
//
// An empty batch is never rejected. `ok` keeps its old meaning: below the
// MAX_REJECT_RATIO limit.

"use strict";

function assessBatch(extracted, transformed, maxRatio, reviewRatio = maxRatio) {
  const extractRejected = (extracted && extracted.rejected) || [];
  const transformRejected = (transformed && transformed.rejected) || [];
  const total = ((extracted && extracted.transactions) || []).length + extractRejected.length;
  const bad = extractRejected.length + transformRejected.length;
  const ratio = total === 0 ? 0 : bad / total;
  const reasons = {};
  for (const r of [...extractRejected, ...transformRejected]) reasons[r.reason] = (reasons[r.reason] || 0) + 1;
  const ok = total === 0 || ratio < maxRatio;
  const verdict = !ok ? "REJECTED" : total > 0 && ratio >= reviewRatio ? "MANUAL_REVIEW" : "APPROVED";
  return { total, bad, ratio, percent: Math.round(ratio * 100), maxRatio, reviewRatio, reasons, ok, verdict };
}

module.exports = { assessBatch };
