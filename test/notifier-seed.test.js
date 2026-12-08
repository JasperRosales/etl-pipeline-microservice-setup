// Notifier request validation (HTTP) and the seed script (scripts/seed-db.js).

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawnSync } = require("child_process");
const Database = require("better-sqlite3");
const { readCsvRows } = require("../services/extractor/csv");
const { projectRoot, tempDir, isolatedEnv, runNode, request, startService } = require("./helpers");

function freshDb() {
  const dbPath = path.join(tempDir("etl-test-db-"), "pos.db");
  // The seed reads the real demo CSV; nothing writes to it.
  const env = isolatedEnv({ DB_PATH: dbPath, LOG_DIR: tempDir("etl-test-logs-"), CSV_PATH: path.join(projectRoot, "data", "transactions.csv") });
  const init = runNode(`require("./scripts/init-db.js")`, env);
  assert.equal(init.status, 0, init.stderr);
  return { dbPath, env };
}

test("notifier validates channel, subject and body", async (t) => {
  const { dbPath } = freshDb();
  const svc = await startService("notifier", { DB_PATH: dbPath });
  t.after(svc.stop);
  const url = `${svc.base}/notify`;

  const bad = [
    [{ channel: "sms", subject: "s", body: "b" }, /channel must be one of: log, email, webhook/],
    [{ subject: "s", body: "b" }, /channel/],
    [{ channel: "log", subject: "  ", body: "b" }, /subject/],
    [{ channel: "log", subject: 5, body: "b" }, /subject/],
    [{ channel: "log", subject: "s" }, /body must be a string/],
    [{ channel: "log", subject: "s", body: 1 }, /body must be a string/],
    [{ channel: "log", subject: "x".repeat(201), body: "b" }, /subject must be at most 200/],
    [{ channel: "log", subject: "s", body: "x".repeat(10_001) }, /body must be at most 10000/],
    [[{ channel: "log", subject: "s", body: "b" }], /request body must be a JSON object/],
    [{ channel: "log", subject: "s", body: "b", to: "x" }, /unknown field\(s\): to/],
    [{ channel: "log", subject: "two\nlines", body: "b" }, /subject must be a single line/],
    [{ channel: "log", subject: "s", body: "bell\u0007" }, /body must not contain control characters/],
  ];
  for (const [body, pattern] of bad) {
    const r = await request("POST", url, body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(r.data.error.message, pattern);
  }

  let r = await request("POST", url, { channel: "log", subject: "ETL run completed", body: "ok" });
  assert.equal(r.status, 200);
  assert.equal(r.data.delivered, true);
  r = await request("POST", url, { channel: "log", subject: "multi-line body is fine", body: "a\n\tb\r\nc" });
  assert.equal(r.status, 200);
  r = await request("POST", url, { channel: "email", subject: "x", body: "" });
  assert.equal(r.data.delivered, false); // stub channel: recorded, not delivered

  const db = new Database(dbPath, { readonly: true });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM notifications").get().n, 3);
  db.close();
});

function seed(env, ...args) {
  return spawnSync(process.execPath, [path.join(projectRoot, "scripts", "seed-db.js"), ...args], { cwd: projectRoot, env, encoding: "utf8" });
}

test("seed script loads the demo CSV into the star schema, reruns safely, and --reset empties first", () => {
  const { dbPath, env } = freshDb();
  const { rows: seedRows } = readCsvRows(path.join(projectRoot, "data", "transactions.csv"));
  const n = seedRows.length;

  let r = seed(env);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /stage 2:\s+APPROVED/);
  assert.match(r.stdout, new RegExp(`extract:\\s+${n} rows read: ${n} loaded, 0 rejected, 0 duplicate`));
  assert.match(r.stdout, /load:\s+SUCCESS/);
  assert.match(r.stdout, new RegExp(`fact_sales\\s+received\\s+${n}\\s+inserted\\s+${n}`));
  assert.match(r.stdout, new RegExp(`warehouse: ${n} sales`));

  const db = new Database(dbPath, { readonly: true });
  const types = db
    .prepare(`SELECT DISTINCT typeof(transaction_id) AS id, source, typeof(net_amount_minor) AS amount, currency,
                     typeof(date_key) AS date_key, typeof(transaction_ts) AS ts, length(dedupe_hash) AS hash
              FROM fact_sales`)
    .all();
  assert.deepEqual(types, [{ id: "text", source: "csv", amount: "integer", currency: "PHP", date_key: "integer", ts: "text", hash: 64 }]);
  const bad = db.prepare(`SELECT COUNT(*) AS n FROM fact_sales
                          WHERE transaction_ts NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
                             OR net_amount_minor != gross_amount_minor - discount_minor`).get().n;
  assert.equal(bad, 0);
  const first = db
    .prepare(`SELECT f.transaction_id, f.net_amount_minor, s.store_id, p.payment_method, d.full_date
              FROM fact_sales f JOIN dim_store s USING (store_key) JOIN dim_payment_method p USING (payment_method_key) JOIN dim_date d USING (date_key)
              WHERE f.transaction_id = 'SALSA-TX-00001'`)
    .get();
  assert.deepEqual(first, { transaction_id: "SALSA-TX-00001", net_amount_minor: 47700, store_id: "STORE-LIPA", payment_method: "MAYA", full_date: "2026-10-01" });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM etl_runs WHERE run_id LIKE 'SEED_%'").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM load_log").get().n, 7, "one load_log row per target table");
  db.close();

  r = seed(env);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`Nothing to seed: .* already SUCCESS \\(0 loaded, 0 rejected, ${n} duplicate\\)`), "the same batch is not loaded twice");

  r = seed(env, "--force");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`fact_sales\\s+received\\s+${n}\\s+inserted\\s+0\\s+updated\\s+0\\s+unchanged\\s+${n}`));

  r = seed(env, "--reset");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`fact_sales\\s+received\\s+${n}\\s+inserted\\s+${n}`));
  const db2 = new Database(dbPath, { readonly: true });
  assert.equal(db2.prepare("SELECT COUNT(*) AS n FROM etl_runs").get().n, 1);
  assert.equal(db2.prepare("SELECT COUNT(*) AS n FROM fact_sales").get().n, n);
  assert.equal(db2.prepare("SELECT COUNT(*) AS n FROM dim_store WHERE store_key = 0").get().n, 1, "the Unknown member survives a reset");
  assert.equal(db2.prepare("SELECT COUNT(*) AS n FROM notifications").get().n, 1);
  db2.close();
});

test("seed script rejects unknown options and a missing database", () => {
  const { env } = freshDb();
  let r = seed(env, "--from-api");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown option --from-api/);
  r = seed(env, "--nope");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown option --nope/);

  r = seed({ ...env, DB_PATH: path.join(tempDir("etl-test-empty-"), "missing.db") });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /run "npm run db:init" first/);
});
