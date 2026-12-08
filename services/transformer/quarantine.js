// Transformation quarantine (docs/transformer.md section 9): every row the
// transformer rejects is written to LOG_DIR/quarantine/<batch_id>.jsonl with
// its rejection reason, rule ID and batch, so no record is dropped silently.
//
// One file per batch, written once: the scheduler re-sends an unchanged CSV
// every tick, and the same batch must not fill the quarantine with copies.
// Only identifiers are stored (external_id and the CSV row number), not the
// sale's payload, to keep customer data out of the logs.

"use strict";

const fs = require("fs");
const path = require("path");

function writeQuarantine(logDir, run) {
  if (!run.rejected.length) return null;
  const dir = path.join(logDir, "quarantine");
  const file = path.join(dir, `${run.batch_id}.jsonl`);
  if (fs.existsSync(file)) return file;
  fs.mkdirSync(dir, { recursive: true });
  const at = new Date().toISOString();
  const lines = run.rejected.map((r) =>
    JSON.stringify({
      batch_id: run.batch_id,
      transformation_run_id: run.transformation_run_id,
      parent_run_id: run.parent_run_id,
      index: r.index,
      source_row: r.source_row,
      external_id: r.external_id,
      reason: r.reason,
      rule_id: r.rule_id,
      rejected_at: at,
    })
  );
  fs.writeFileSync(file, lines.join("\n") + "\n");
  return file;
}

module.exports = { writeQuarantine };
