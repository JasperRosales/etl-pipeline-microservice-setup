// Walks the whole pipeline once, calling each service in order and printing
// what every stage decided. Requires the stack to be running (npm run tui, a,
// or .\start-etl.ps1).
//
//   npm run pipeline                         one run, short output
//   npm run pipeline -- --full               print complete responses
//   npm run pipeline -- --force              reload a batch that is already loaded (proves reruns are idempotent)
//   npm run pipeline -- --since 2026-10-12T00:00:00Z
//   npm run pipeline -- --date 2026-10-01 --tz +08:00
//   npm run pipeline -- --input data/samples/bad-transactions.json
//   npm run pipeline -- --input <file.json> --no-load   transform only
//   npm run pipeline -- --csv data/samples/csv/edge-60pct-bad.csv
//
// Every source goes through the extractor service, so it is the extractor
// that stops bad or already loaded data (and its log and TUI row show it):
// --csv and --input pass the file to POST /extract (it must be under data/).
// --input reads a JSON file of raw transactions: an array, or
// { "cases": [ { "case", "expect", "transaction" } ] } where expect is the
// rejection reason the row should get (null for a valid row); with cases the
// run prints an expected-vs-actual table and exits 1 on a mismatch.
// --force asks the extractor and the loader to take an already loaded batch.
//
// Steps: 1 health, 2 extract, 3 transform (Stage 2 decision), 4 load (pre-load
// checks, per-table counts, post-load checks, Stage 3 decision), 5 notify,
// 6 daily report, 7 activity. A batch the extractor stops (REJECTED bad data,
// DUPLICATE already loaded) ends after step 2. Exit code 1 when the extractor
// rejected the batch, it FAILED or was REJECTED later, or a case did not match.

"use strict";

const fs = require("fs");
const http = require("http");
const path = require("path");
const { runId } = require("../services/shared/ids");
const { localDate, parseTz } = require("../services/shared/time");
const { outcome } = require("../services/scheduler/pipeline");

let config;
try {
  config = require("../services/shared/config");
} catch (err) {
  console.error(`[pipeline] ${err.message}`);
  process.exit(1);
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const FULL = process.argv.includes("--full");
const FORCE = process.argv.includes("--force");
const NO_LOAD = process.argv.includes("--no-load");
const SINCE = arg("--since");
const DATE = arg("--date");
const TZ = arg("--tz");
const INPUT = arg("--input");
const CSV = arg("--csv");
const RULE = "=".repeat(70);

const url = (service, route) => `http://${config.host}:${config.services[service].port}${route}`;

// node:http with agent:false: keep-alive sockets racing process exit can trip
// a libuv assertion on Windows (see scripts/health-check.js).
function request(method, target, payload) {
  return new Promise((resolve, reject) => {
    const req = http.request(target, { method, headers: payload === undefined ? {} : { "Content-Type": "application/json" }, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => {
        let data = null;
        try {
          data = JSON.parse(body);
        } catch {
          /* reported by the caller */
        }
        resolve({ status: res.statusCode, data, raw: body });
      });
    });
    req.setTimeout(30000, () => req.destroy(new Error("timed out after 30s")));
    req.on("error", reject);
    req.end(payload === undefined ? undefined : JSON.stringify(payload));
  });
}

const header = (n, title) => console.log(`\n${RULE}\n ${n}. ${title}\n${RULE}`);

async function call(method, service, route, payload) {
  const res = await request(method, url(service, route), payload);
  if (res.status < 200 || res.status >= 300 || res.data === null) {
    const msg = res.data && res.data.error ? `${res.data.error.code}: ${res.data.error.message}` : `HTTP ${res.status}`;
    throw new Error(`${service}${route} failed (${msg})`);
  }
  if (FULL) console.log(JSON.stringify(res.data, null, 2));
  return res.data;
}

function printChecks(title, checks) {
  if (!checks || !checks.length) return;
  console.log(`  ${title}`);
  for (const c of checks) console.log(`    ${c.result.padEnd(7)} ${c.check.padEnd(22)} ${c.severity.padEnd(12)} ${c.detail}`);
}

function readInput(file) {
  const full = path.resolve(process.cwd(), file);
  let data;
  try {
    data = JSON.parse(fs.readFileSync(full, "utf8"));
  } catch (err) {
    throw new Error(`cannot read --input ${full}: ${err.message}`);
  }
  if (Array.isArray(data)) return { transactions: data, cases: null };
  if (data && Array.isArray(data.cases)) {
    data.cases.forEach((c, i) => {
      if (!c || typeof c !== "object" || !("transaction" in c)) throw new Error(`--input case ${i} has no "transaction"`);
    });
    return { transactions: data.cases.map((c) => c.transaction), cases: data.cases };
  }
  throw new Error(`--input ${full} must be an array of transactions or { "cases": [...] }`);
}

function checkCases(cases, transformed) {
  const actual = new Map(transformed.rejected.map((r) => [r.index, r.reason]));
  header("3b", "Expected vs actual (from --input cases)");
  let mismatches = 0;
  cases.forEach((c, i) => {
    const want = c.expect ?? null;
    const got = actual.get(i) ?? null;
    if (want !== got) mismatches++;
    const label = (v) => (v === null ? "accepted" : v);
    console.log(`  ${want === got ? "PASS" : "FAIL"}  #${String(i).padStart(2)} ${label(got).padEnd(22)} ${c.case || ""}${want === got ? "" : `  (expected ${label(want)})`}`);
  });
  console.log(`\n  ${cases.length - mismatches}/${cases.length} cases behaved as expected`);
  return mismatches;
}

async function extractStep() {
  const source = INPUT || CSV;
  const body = { ...(SINCE ? { since: SINCE } : {}), ...(FORCE ? { force: true } : {}) };
  if (source) body.file = path.relative(config.projectRoot, path.resolve(process.cwd(), source));
  header(2, `Extractor: read ${source || "its current source (TUI key v / npm run source)"} (Stage 1)`);
  const extracted = await call("POST", "extractor", "/extract", body);
  return { cases: INPUT ? readInput(INPUT).cases : null, extracted };
}

async function main() {
  console.log("ETL pipeline run: calling each service in order");
  const id = runId("RUN");

  header(1, "GET /health on every service");
  const down = [];
  for (const svc of Object.values(config.services)) {
    try {
      const res = await request("GET", url(svc.name, "/health"));
      console.log(`  ${res.status === 200 ? "UP  " : "DOWN"} ${svc.name.padEnd(12)} ${res.raw}`);
      if (res.status !== 200) down.push(svc.name);
    } catch (err) {
      console.log(`  DOWN ${svc.name.padEnd(12)} ${err.code || err.message}`);
      down.push(svc.name);
    }
  }
  const required = NO_LOAD ? ["extractor", "transformer"] : ["extractor", "transformer", "loader", "notifier", "reporter"];
  const missing = required.filter((s) => down.includes(s));
  if (missing.length) throw new Error(`not running: ${missing.join(", ")}. Start the stack with npm run tui (a) or .\\start-etl.ps1`);

  const { cases, extracted } = await extractStep();
  const n = extracted.counts || {};
  console.log(`  extraction run ${extracted.run_id}  status ${extracted.status}`);
  if (extracted.batch_id) console.log(`  batch ${extracted.batch_id}  window ${extracted.batch_window.start} .. ${extracted.batch_window.end}`);
  console.log(`  ${extracted.rows_read} rows read: ${n.loaded} loaded, ${n.rejected} rejected, ${n.duplicate} duplicate`);
  printChecks("checks:", (extracted.validation || []).map((c) => ({ severity: "", ...c })));
  // The extractor stopped the batch (services/extractor/gate.js): the
  // transformer, loader and notifier are not called.
  if (extracted.status === "REJECTED" || extracted.status === "DUPLICATE") {
    if (cases && extracted.blocked && checkCases(cases, { rejected: extracted.blocked.rows })) process.exitCode = 1;
    let text;
    if (extracted.status === "REJECTED") {
      const b = extracted.blocked;
      const reasons = Object.entries(b.reasons || {}).map(([k, v]) => `${k} ${v}`).join(", ");
      text = ` REJECTED by the extractor: ${b.reason}${reasons ? `\n          ${reasons}` : ""}`;
      process.exitCode = 1;
    } else {
      text = ` UNCHANGED  batch ${extracted.batch_id} is already ${extracted.duplicate_of.status} (use --force to load it again)`;
    }
    console.log(`\n${RULE}\n${text}\n          Nothing was sent to the transformer, loader or notifier.\n${RULE}`);
    return;
  }

  header(3, "Transformer: validate, clean, shape into the star schema (Stage 2)");
  const extraction = { run_id: extracted.run_id, rows_rejected: extracted.rows_rejected };
  if (extracted.batch_id) Object.assign(extraction, { batch_id: extracted.batch_id, batch_window: extracted.batch_window });
  const transformed = await call("POST", "transformer", "/transform", { transactions: extracted.transactions, extraction });
  console.log(`  transformation run ${transformed.transformation_run_id} (parent ${transformed.parent_run_id})  batch ${transformed.batch_id}`);
  console.log(`  read ${transformed.records_read} = output ${transformed.records_output} + rejected ${transformed.records_rejected}`);
  console.log(`  rules applied: ${Object.entries(transformed.rules_applied).map(([k, v]) => `${k}: ${v}`).join(", ") || "none"}`);
  console.log(`  tables: ${Object.entries(transformed.handover.control_totals).map(([t, c]) => `${t} ${c.rows}`).join(", ")}`);
  printChecks("validation:", transformed.validation);
  console.log(`  handover status: ${transformed.status}`);
  const mismatches = cases ? checkCases(cases, transformed) : 0;
  if (mismatches) process.exitCode = 1;

  if (NO_LOAD) {
    console.log("\n--no-load: stopped after the transformer, nothing written to the database.");
    return;
  }

  header(4, `Loader: pre-load checks, one transaction, post-load checks (Stage 3)${FORCE ? " --force" : ""}`);
  const loaded = await call("POST", "loader", "/load", { run_id: id, handover: transformed.handover, tables: transformed.tables, ...(FORCE ? { force: true } : {}) });
  printChecks(`pre-load: ${loaded.pre_load.result}`, loaded.pre_load.checks);
  for (const [table, s] of Object.entries(loaded.tables)) {
    console.log(`    ${table.padEnd(19)} received ${String(s.received).padStart(4)}  inserted ${String(s.inserted).padStart(4)}  updated ${String(s.updated).padStart(3)}  unchanged ${String(s.unchanged).padStart(4)}  rejected ${s.rejected}`);
  }
  if (loaded.post_load) printChecks(`post-load: ${loaded.post_load.result}`, loaded.post_load.checks);
  for (const r of loaded.rejects || []) console.log(`    reject ${r.table} row ${r.row_no} (${r.natural_key}): ${r.error_code} ${r.error_message}`);
  console.log(`  load status: ${loaded.status}  decision: ${loaded.decision ?? "-"}${loaded.reason ? `\n  reason: ${loaded.reason}` : ""}`);

  const result = outcome(id, extracted, transformed, loaded, 0);
  if (result.subject) {
    header(5, "Notifier: record the outcome");
    const manual = INPUT || CSV ? " (manual sample)" : " (manual)";
    const sent = await call("POST", "notifier", "/notify", { channel: "log", subject: `${result.subject}${manual}`, body: result.body });
    console.log(`  notification ${sent.notification_id}: ${result.subject}`);
  }

  const newest = transformed.transactions.reduce((max, tx) => (tx.transaction_ts > max ? tx.transaction_ts : max), "");
  const date = DATE || localDate(newest || new Date().toISOString(), parseTz(TZ || config.businessTz) ?? 480);
  const query = new URLSearchParams({ date, tz: TZ || config.businessTz });
  header(6, `Reporter: daily report for ${date}`);
  const daily = await call("GET", "reporter", `/report/daily?${query}`);
  console.log(`  ${daily.transactions_count} sales, ${(daily.sales_total_minor / 100).toFixed(2)} ${daily.currency || ""}${daily.warnings.length ? `  warnings: ${daily.warnings.join("; ")}` : ""}`);
  header(7, "Reporter: recent activity");
  const activity = await call("GET", "reporter", "/report/activity?limit=3");
  console.log(`  ${activity.loaded_transactions} sales in the warehouse, last loaded ${activity.last_loaded_at || "never"}`);
  for (const b of activity.batches || []) console.log(`  batch ${b.batch_id} ${b.status} ${b.decision || ""}`);

  const verdict = { SUCCESS: "DONE", HELD: "HELD FOR REVIEW", SKIPPED: "UNCHANGED", FAILED: "FAILED", REJECTED: "REJECTED" }[loaded.status];
  console.log(`\n${RULE}\n ${verdict}  ${result.body || `batch ${loaded.batch_id} already loaded (use --force to reload it)`}\n${RULE}`);
  if (loaded.status === "FAILED" || loaded.status === "REJECTED") process.exitCode = 1;
}

main().catch((err) => {
  console.error(`\nPipeline run FAILED: ${err.message}`);
  process.exitCode = 1;
});
