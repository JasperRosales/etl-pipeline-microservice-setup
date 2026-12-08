// End-to-end smoke test: extract -> transform -> load against fixture data,
// through the real running services. Requires the stack to be running
// (.\start-etl.ps1 or npm run tui, a).
//
//   npm run smoke
//
// How it works:
//   1. Writes 21 fixture sales to logs\smoke\fixture.csv and starts a
//      throwaway extractor on port 3099 with CSV_PATH pointing at it and
//      LOG_DIR=logs\smoke, so the real .env, CSV, ports, and service logs
//      stay untouched.
//   2. Drives the REAL transformer (3002) and loader (3003) over HTTP.
//   3. Asserts: Stage 1 hands over a batch id and window; Stage 2 turns 21
//      rows into 20 + 1 rejected (C-02 invalid_amount, 4.8% bad: still
//      APPROVED) and shapes the star schema tables; Stage 3 loads the batch
//      (or skips it when an earlier smoke run already did), skips it again
//      under a new run_id, and a forced reload changes nothing.
//   4. Asserts the warehouse holds exactly 20 SMOKE- sales however often you
//      rerun, the batch is SUCCESS, load_log has one row per table, and the
//      structured event logs (logs\*.jsonl) received the run.
//
// The fixture is fixed (dates, ids, amounts), so its batch id never changes:
// rerunning the test is what proves "loaded only once". Its sales are in
// January 2026 at STORE-SMOKE, apart from the demo data.

"use strict";

const fs = require("fs");
const http = require("http");
const path = require("path");
const { spawn } = require("child_process");
const { once } = require("events");

const Database = require("better-sqlite3");

const projectRoot = path.resolve(__dirname, "..");

const { runId } = require(path.join(projectRoot, "services", "shared", "ids"));

let config;
try {
  config = require(path.join(projectRoot, "services", "shared", "config"));
} catch (err) {
  console.error(`Smoke test cannot load configuration: ${err.message}`);
  process.exit(1);
}

const SMOKE_SALES = 20;
const FIXTURE_CSV = [
  "id,timestamp,amount,currency,store_id,cashier_id,payment_method,discount,items",
  ...Array.from({ length: SMOKE_SALES }, (_, i) => {
    const n = String(i + 1).padStart(3, "0");
    const qty = 1 + (i % 3);
    return `SMOKE-${n},2026-01-01T${String(1 + i).padStart(2, "0")}:00:00.000Z,${(qty * 149).toFixed(2)},PHP,STORE-SMOKE,C-900,${["cash", "gcash", "maya", "card"][i % 4]},0.00,` +
      `"[{""sku"":""SMK-001"",""name"":""Smoke Test Salsa"",""qty"":${qty},""unit_price"":""149.00""}]"`;
  }),
  `SMOKE-BAD,2026-01-01T23:00:00.000Z,not-a-number,PHP,STORE-SMOKE,C-900,cash,0.00,"[]"`,
  "",
].join("\n");
const TEMP_EXTRACTOR_PORT = 3099;
const SMOKE_LOG_DIR = path.join(projectRoot, "logs", "smoke");

let failures = 0;
let extractor = null;

function check(name, ok, detail) {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail === undefined ? "" : ` (${detail})`}`);
  if (!ok) failures++;
}

function tailFile(file, maxChars = 2000) {
  try {
    const raw = fs.readFileSync(file, "utf8");
    return raw.slice(-maxChars).trim() || "(empty)";
  } catch {
    return "(no file)";
  }
}

// node:http with agent:false, like scripts/health-check.js: keep-alive sockets
// racing a forced process exit can trip a libuv assertion on Windows.
function request(method, url, payload) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      { method, headers: payload === undefined ? {} : { "Content-Type": "application/json" }, agent: false },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => {
          let data = null;
          try {
            data = JSON.parse(body);
          } catch {
            /* callers validate status + shape */
          }
          resolve({ status: res.statusCode, data, raw: body });
        });
      }
    );
    req.setTimeout(15000, () => req.destroy(new Error("request timed out after 15s")));
    req.on("error", reject);
    req.end(payload === undefined ? undefined : JSON.stringify(payload));
  });
}

async function isHealthy(url, expectService) {
  try {
    const res = await request("GET", url);
    return res.status === 200 && res.data && res.data.status === "ok" && res.data.service === expectService;
  } catch {
    return false;
  }
}

async function waitFor(url, service, tries = 50, delayMs = 100) {
  for (let i = 0; i < tries; i++) {
    if (await isHealthy(url, service)) return true;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return false;
}

function startTempExtractor() {
  fs.mkdirSync(SMOKE_LOG_DIR, { recursive: true });
  const csvPath = path.join(SMOKE_LOG_DIR, "fixture.csv");
  fs.writeFileSync(csvPath, FIXTURE_CSV);
  const outFd = fs.openSync(path.join(SMOKE_LOG_DIR, "extractor.out.log"), "w");
  const errFd = fs.openSync(path.join(SMOKE_LOG_DIR, "extractor.err.log"), "w");
  const child = spawn(process.execPath, [path.join(projectRoot, "services", "extractor", "index.js")], {
    cwd: projectRoot,
    env: {
      ...process.env, // explicit values below win; dotenv never overrides existing vars
      PORT_EXTRACTOR: String(TEMP_EXTRACTOR_PORT),
      CSV_PATH: csvPath,
      LOG_DIR: "./logs/smoke",
    },
    stdio: ["ignore", outFd, errFd],
  });
  fs.closeSync(outFd);
  fs.closeSync(errFd);
  child.on("error", (err) => console.error(`fixture extractor spawn error: ${err.message}`));
  return child;
}

async function stopTempExtractor(child) {
  if (!child || child.exitCode !== null) return;
  try {
    fs.writeFileSync(path.join(SMOKE_LOG_DIR, "extractor.stop"), "smoke");
  } catch {
    /* fall through to the kill path */
  }
  const outcome = await Promise.race([
    once(child, "exit").then(() => "exited"),
    new Promise((resolve) => setTimeout(() => resolve("timeout"), 5000)),
  ]);
  if (outcome === "timeout") {
    child.kill();
    await Promise.race([once(child, "exit"), new Promise((resolve) => setTimeout(resolve, 2000))]);
  }
}

async function cleanup() {
  const child = extractor;
  extractor = null;
  await stopTempExtractor(child);
}

function query(sql, ...args) {
  const db = new Database(config.dbPath, { readonly: true });
  try {
    return db.prepare(sql).get(...args);
  } finally {
    db.close();
  }
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return { lines: [], allParse: false };
  const lines = fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "");
  let allParse = lines.length > 0;
  for (const line of lines) {
    try {
      JSON.parse(line);
    } catch {
      allParse = false;
    }
  }
  return { lines, allParse };
}

async function main() {
  const transformerUrl = `http://${config.host}:${config.services.transformer.port}`;
  const loaderUrl = `http://${config.host}:${config.services.loader.port}`;
  const extractorUrl = `http://${config.host}:${TEMP_EXTRACTOR_PORT}`;

  console.log("Smoke test: extract -> transform -> load (fixture data)\n");

  // 0. The real transformer and loader must be running.
  const [transformerUp, loaderUp] = await Promise.all([
    isHealthy(`${transformerUrl}/health`, "transformer"),
    isHealthy(`${loaderUrl}/health`, "loader"),
  ]);
  check("stack is running (transformer + loader)", transformerUp && loaderUp,
    transformerUp && loaderUp ? "both healthy" : "run .\\start-etl.ps1 first");
  if (!transformerUp || !loaderUp) return;

  try {
    // 1. Fixture CSV + throwaway extractor.
    extractor = startTempExtractor();
    const extractorUp = await waitFor(`${extractorUrl}/health`, "extractor");
    check(`fixture extractor is up on port ${TEMP_EXTRACTOR_PORT}`, extractorUp,
      extractorUp ? "healthy" : tailFile(path.join(SMOKE_LOG_DIR, "extractor.err.log")));
    if (!extractorUp) return;

    // 2. Stage 1: extract
    // force: an earlier smoke run loaded this fixed batch, and the extractor
    // would otherwise stop it as DUPLICATE; the loader's own skip is tested below.
    const extract = await request("POST", `${extractorUrl}/extract`, { force: true });
    const e = extract.data || {};
    check(`extract: ${SMOKE_SALES + 1} rows with a batch id and window`,
      extract.status === 200 && e.rows === SMOKE_SALES + 1 && /^BATCH_\d{8}_[0-9a-f]{10}$/.test(e.batch_id || "") && Boolean(e.batch_window),
      `status=${extract.status} rows=${e.rows} batch=${e.batch_id}`);
    if (extract.status !== 200 || !Array.isArray(e.transactions)) return;

    // 3. Stage 2: transform, validate, shape, hand over
    const extraction = { run_id: e.run_id, batch_id: e.batch_id, batch_window: e.batch_window, rows_rejected: e.rows_rejected };
    const transform = await request("POST", `${transformerUrl}/transform`, { transactions: e.transactions, extraction });
    const t = transform.data || {};
    check(`transform: ${SMOKE_SALES + 1} in -> ${SMOKE_SALES} out + 1 rejected (C-02 invalid_amount)`,
      t.rows_in === SMOKE_SALES + 1 && t.rows_out === SMOKE_SALES && Array.isArray(t.rejected) &&
        t.rejected.length === 1 && t.rejected[0].reason === "invalid_amount" && t.rejected[0].rule_id === "C-02",
      `rows_in=${t.rows_in} rows_out=${t.rows_out} rejected=${Array.isArray(t.rejected) ? t.rejected.map((r) => r.rule_id).join(",") : "n/a"}`);
    check("transform: handover APPROVED for the same batch, star schema tables shaped",
      t.status === "APPROVED" && t.handover && t.handover.batch_id === e.batch_id && t.tables &&
        t.tables.fact_sales.length === SMOKE_SALES && t.tables.dim_store.length === 1,
      `status=${t.status} batch=${t.handover && t.handover.batch_id}`);
    if (!t.handover || !t.tables) return;

    // 4. Stage 3: load A - a new batch loads, one an earlier smoke run loaded is skipped.
    const known = query("SELECT status FROM etl_batches WHERE batch_id = ?", e.batch_id);
    const loadA = await request("POST", `${loaderUrl}/load`, { run_id: runId("SMOKE"), handover: t.handover, tables: t.tables });
    const a = loadA.data || {};
    const wantA = known ? "SKIPPED" : "SUCCESS";
    check(`load A: ${known ? "batch already loaded by an earlier run -> SKIPPED" : "new batch -> SUCCESS, every check passes"}`,
      loadA.status === 200 && a.status === wantA && (known || (a.post_load && a.post_load.result === "PASS")),
      `status=${a.status} pre=${a.pre_load && a.pre_load.result} post=${a.post_load ? a.post_load.result : "-"}`);

    // 5. load B: the same batch under a fresh run_id -> duplicate, nothing written.
    const loadB = await request("POST", `${loaderUrl}/load`, { run_id: runId("SMOKE"), handover: t.handover, tables: t.tables });
    const b = loadB.data || {};
    const dup = b.pre_load && b.pre_load.checks.find((c) => c.check === "duplicate_batch");
    check("load B: same batch again -> SKIPPED by the duplicate_batch check",
      loadB.status === 200 && b.status === "SKIPPED" && dup && dup.result === "SKIP", `status=${b.status}`);

    // 6. load C: forced reload -> every row unchanged (reruns are idempotent).
    const runC = runId("SMOKE");
    const loadC = await request("POST", `${loaderUrl}/load`, { run_id: runC, handover: t.handover, tables: t.tables, force: true });
    const c = loadC.data || {};
    const sales = (c.tables && c.tables.fact_sales) || {};
    check(`load C: forced reload -> ${SMOKE_SALES} sales unchanged, 0 inserted`,
      loadC.status === 200 && c.status === "SUCCESS" && sales.inserted === 0 && sales.unchanged === SMOKE_SALES,
      `status=${c.status} inserted=${sales.inserted} unchanged=${sales.unchanged}`);

    // 7. warehouse state
    const count = query("SELECT COUNT(*) AS n FROM fact_sales WHERE transaction_id LIKE 'SMOKE-%'").n;
    check(`warehouse holds exactly ${SMOKE_SALES} SMOKE- sales`, count === SMOKE_SALES, `count=${count}`);
    const batch = query("SELECT status, records_received, records_loaded, records_rejected FROM etl_batches WHERE batch_id = ?", e.batch_id);
    check("etl_batches: batch SUCCESS and received = loaded + rejected",
      Boolean(batch) && batch.status === "SUCCESS" && batch.records_received === batch.records_loaded + batch.records_rejected,
      batch ? `${batch.status} ${batch.records_received} = ${batch.records_loaded} + ${batch.records_rejected}` : "missing");
    const logRows = query("SELECT COUNT(*) AS n FROM load_log WHERE run_id = ?", runC).n;
    check("load_log: one row per target table for the forced run", logRows === 7, `rows=${logRows}`);

    // 8. structured event logs
    const loaderLog = readJsonl(path.join(config.logDir, "loader.jsonl"));
    check("loader.jsonl: every line is one JSON event",
      loaderLog.lines.length > 0 && loaderLog.allParse, `${loaderLog.lines.length} lines`);
    const loadLines = loaderLog.lines.filter((line) => line.includes('"event":"load"') && line.includes(`"run_id":"${runC}"`));
    check("loader.jsonl: exactly one load line for the forced run", loadLines.length === 1, `lines=${loadLines.length}`);
    const smokeExtractorLog = readJsonl(path.join(SMOKE_LOG_DIR, "extractor.jsonl"));
    check("fixture extractor logged the extract (logs\\smoke\\extractor.jsonl)",
      smokeExtractorLog.allParse && smokeExtractorLog.lines.some((line) => line.includes(`"run_id":"${e.run_id}"`)),
      `${smokeExtractorLog.lines.length} lines`);
  } finally {
    await cleanup();
  }
}

main()
  .then(() => {
    if (failures === 0) {
      console.log("\nSmoke test PASSED (all checks green).");
    } else {
      console.log(`\nSmoke test FAILED: ${failures} check(s) failed.`);
    }
    process.exitCode = failures === 0 ? 0 : 1;
  })
  .catch(async (err) => {
    await cleanup();
    console.error(`\nSmoke test FAILED with an unexpected error: ${err.stack || err.message}`);
    process.exitCode = 1;
  });
