// Run IDs, batch IDs and the code version recorded in every stage's metadata.
//
//   RUN_20261208_063015_a1b2   one pipeline run (scheduler or npm run pipeline)
//   EXT_20261208_063015_c3d4   one extraction run   (Stage 1, extractor)
//   TRN_20261208_063015_e5f6   one transformation run (Stage 2, transformer)
//   BATCH_20261031_3fa2c1d9e0  one batch: the rows of one source snapshot
//
// Run IDs carry the UTC start time (like every timestamp in the logs) plus 4
// random hex characters, so two runs in the same second stay distinct.
//
// A batch ID is deterministic: the same source content always gets the same
// ID. That is what lets the loader's duplicate-batch check skip a CSV that has
// not changed since its last successful load, and makes reruns of a batch
// target the same rows. The date part is the last day the batch's data
// covers (its window end), so the ID also says roughly what it holds.

"use strict";

const crypto = require("crypto");
const pkg = require("../../package.json");

const CODE_VERSION = `v${pkg.version}`;
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const BATCH_ID_RE = /^BATCH_\d{8}_[0-9a-f]{10}$/;

function stamp(date = new Date()) {
  const iso = date.toISOString();
  return `${iso.slice(0, 10).replace(/-/g, "")}_${iso.slice(11, 19).replace(/:/g, "")}`;
}

function runId(prefix, date = new Date()) {
  return `${prefix}_${stamp(date)}_${crypto.randomBytes(2).toString("hex")}`;
}

function sha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

// windowEnd: ISO timestamp of the newest row (or null); contentHash: hex.
function batchId(windowEnd, contentHash) {
  const day = typeof windowEnd === "string" && /^\d{4}-\d{2}-\d{2}/.test(windowEnd) ? windowEnd.slice(0, 10).replace(/-/g, "") : "00000000";
  return `BATCH_${day}_${contentHash.slice(0, 10)}`;
}

// Oldest and newest valid ISO timestamps in a list of values ({ start, end },
// both null when there are none). Used for the batch window.
function windowOf(timestamps) {
  let start = null;
  let end = null;
  for (const ts of timestamps) {
    if (typeof ts !== "string" || Number.isNaN(Date.parse(ts))) continue;
    if (start === null || ts < start) start = ts;
    if (end === null || ts > end) end = ts;
  }
  return { start, end };
}

module.exports = { CODE_VERSION, RUN_ID_RE, BATCH_ID_RE, runId, sha256, batchId, windowOf };
