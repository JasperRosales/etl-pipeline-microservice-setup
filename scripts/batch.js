// Review ETL batches from the command line.
//
//   npm run batch                          recent batches, newest first
//   npm run batch -- show [batch_id]       checks, per-table load log, rejected rows
//   npm run batch -- approve [batch_id]    load a HELD batch (warnings accepted)
//   npm run batch -- reject [batch_id] "reason"
//
// Without a batch_id, show uses the newest batch and approve/reject use the
// only HELD batch (if there is exactly one). Any unique part of a batch id
// also works (for example the hash after the date). The reviewer recorded is ETL_REVIEWER or the OS user.

"use strict";

let config;
try {
  config = require("../services/shared/config");
} catch (err) {
  console.error(`[batch] ${err.message}`);
  process.exit(1);
}

const fs = require("fs");
const { openWarehouse } = require("../services/loader/schema");
const { listBatches, batchDetail, reviewerName, review } = require("./lib/review");

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (s) => (color ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const green = paint(32);
const yellow = paint(33);
const red = paint(31);
const dim = paint(2);
const bold = paint(1);

const tone = (s) =>
  ({ PASS: green, SUCCESS: green, APPROVED: green, WARNING: yellow, HOLD: yellow, HELD: yellow, MANUAL_REVIEW: yellow, SKIP: dim })[s] || (s ? red : dim);

function openDb() {
  if (!fs.existsSync(config.dbPath)) {
    console.error(`[batch] no warehouse at ${config.dbPath}; run npm run db:init`);
    process.exit(1);
  }
  return openWarehouse(config.dbPath, { readonly: true });
}

function resolveId(db, wanted, { heldOnly }) {
  const all = listBatches(db, 500);
  if (!wanted) {
    if (!heldOnly) return all[0] ? all[0].batch_id : null;
    const held = all.filter((b) => b.status === "HELD");
    if (held.length === 1) return held[0].batch_id;
    throw new Error(held.length ? `${held.length} batches are HELD; name one` : "no batch is HELD");
  }
  const exact = all.find((b) => b.batch_id === wanted);
  if (exact) return exact.batch_id;
  const hits = all.filter((b) => b.batch_id.toLowerCase().includes(wanted.toLowerCase()));
  if (hits.length === 1) return hits[0].batch_id;
  throw new Error(hits.length ? `"${wanted}" matches ${hits.length} batches` : `no batch matches "${wanted}"`);
}

function list(db) {
  const rows = listBatches(db, 20);
  if (!rows.length) return console.log("No batches yet. Run the pipeline: npm run pipeline");
  console.log(dim("STATUS    DECISION       BATCH                        SALES COVERED               RECV / LOADED / REJ   TRIES  UPDATED"));
  for (const b of rows) {
    const win = b.window_start ? `${b.window_start.slice(0, 10)} .. ${(b.window_end || "").slice(0, 10)}` : "-";
    const counts = `${b.records_received} / ${b.records_loaded} / ${b.records_rejected}`;
    console.log(
      `${tone(b.status)(b.status.padEnd(9))} ${tone(b.decision)(String(b.decision || "-").padEnd(14))} ${b.batch_id.padEnd(28)} ${win.padEnd(27)} ${counts.padEnd(21)} ${String(b.attempts).padEnd(6)} ${b.updated_at.replace("T", " ").slice(0, 19)}`
    );
  }
  const held = rows.filter((b) => b.status === "HELD").length;
  if (held) console.log(yellow(`\n${held} batch(es) waiting for review: npm run batch -- show <id>, then approve or reject`));
}

function checkLines(title, checks) {
  if (!checks) return;
  console.log(`\n${bold(title)}`);
  for (const c of checks) console.log(`  ${tone(c.result)(c.result.padEnd(7))} ${c.check.padEnd(22)} ${dim(c.severity.padEnd(12))} ${c.detail}`);
}

function show(db, id) {
  const d = batchDetail(db, id);
  const b = d.batch;
  console.log(`${bold(b.batch_id)}  ${tone(b.status)(b.status)} · ${tone(b.decision)(b.decision || "-")}`);
  console.log(`  sales covered   ${b.window_start || "-"} .. ${b.window_end || "-"}`);
  console.log(`  handover        ${tone(b.handover_status)(b.handover_status)} from ${b.transformation_run_id || "-"} (extraction ${b.extraction_run_id || "-"})`);
  console.log(`  last run        ${b.last_run_id || "-"}  attempts ${b.attempts}`);
  console.log(`  rows            received ${b.records_received}, loaded ${b.records_loaded}, rejected ${b.records_rejected}`);
  if (b.reviewed_by) console.log(`  reviewed        by ${b.reviewed_by} at ${b.reviewed_at}`);
  if (b.published_at) console.log(`  published       ${b.published_at}`);
  if (b.reason) console.log(`  reason          ${b.reason}`);
  const issues = d.handover.issues || [];
  if (issues.length) {
    console.log(`\n${bold("Stage 2 handover issues")}`);
    for (const i of issues) console.log(`  ${tone(i.result)(i.result.padEnd(7))} ${i.check.padEnd(22)} ${i.detail}`);
  }
  checkLines("Pre-load checks", d.checks.pre_load);
  checkLines("Post-load checks", d.checks.post_load);
  if (d.loadLog.length) {
    console.log(`\n${bold("Load log")}  ${dim(`run ${d.run.run_id}`)}`);
    console.log(dim("  table                recv    ins    upd   same    del    rej  status       pre / post"));
    for (const l of d.loadLog) {
      const n = (v) => String(v).padStart(6);
      console.log(
        `  ${l.table_name.padEnd(18)} ${n(l.records_received)} ${n(l.records_inserted)} ${n(l.records_updated)} ${n(l.records_unchanged)} ${n(l.records_deleted)} ${n(l.records_rejected)}  ${tone(l.status)(l.status.padEnd(12))} ${l.pre_load_result} / ${l.post_load_result || "-"}`
      );
    }
  }
  if (d.rejects.length) {
    console.log(`\n${bold("Rejected rows")} ${dim(`(${d.rejects.length} of ${d.rejectCount})`)}`);
    for (const r of d.rejects) console.log(`  ${r.table_name} #${r.row_no} ${r.natural_key || ""}  ${red(r.error_code)}  ${r.error_message}`);
  }
  if (b.status === "HELD") console.log(yellow(`\nApprove: npm run batch -- approve ${b.batch_id}\nReject:  npm run batch -- reject ${b.batch_id} "reason"`));
}

async function main() {
  const [cmd = "list", ...rest] = process.argv.slice(2);
  if (!["list", "show", "approve", "reject"].includes(cmd)) {
    console.error(`[batch] unknown command "${cmd}". Use list, show, approve or reject.`);
    process.exit(2);
  }
  const db = openDb();
  let id;
  try {
    if (cmd === "list") return list(db);
    if (cmd === "reject" && rest.length === 1 && /\s/.test(rest[0])) rest.unshift(""); // only a reason was given
    id = resolveId(db, rest[0], { heldOnly: cmd !== "show" });
    if (!id) return console.log("No batches yet.");
    if (cmd === "show") return show(db, id);
  } catch (err) {
    console.error(`[batch] ${err.message}`);
    process.exit(1);
  } finally {
    db.close();
  }

  const reviewer = reviewerName();
  const reason = rest.slice(1).join(" ").trim();
  if (cmd === "reject" && !reason) {
    console.error('[batch] give a reason: npm run batch -- reject <batch_id> "reason"');
    process.exit(2);
  }
  try {
    const { via, result } = await review(config, cmd, cmd === "approve" ? { batch_id: id, reviewer } : { batch_id: id, reviewer, reason });
    console.log(`${cmd === "approve" ? "Approved" : "Rejected"} ${id} as ${reviewer} ${dim(`(${via === "loader" ? "through the loader service" : "loader not running: ran locally"})`)}`);
    console.log(`status ${tone(result.status)(result.status)}${result.decision ? ` · ${tone(result.decision)(result.decision)}` : ""}${result.reason ? `  ${result.reason}` : ""}`);
    if (cmd === "approve" && result.totals) console.log(`rows inserted ${result.totals.inserted}, updated ${result.totals.updated}, unchanged ${result.totals.unchanged}, rejected ${result.totals.rejected}`);
    process.exitCode = result.status === "SUCCESS" || result.status === "REJECTED" ? 0 : 1;
  } catch (err) {
    console.error(`[batch] ${cmd} failed: ${err.message}`);
    process.exit(1);
  }
}

main();
