// Reporter: day-range validation (unit) and /report/daily + /report/activity
// against a temp database (HTTP).

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const Database = require("better-sqlite3");
const { dayRange, parseTz } = require("../services/reporter/day-range");
const { tempDir, isolatedEnv, runNode, request, startService } = require("./helpers");

test("dayRange maps a local date to the UTC instants of that day", () => {
  assert.deepEqual(dayRange("2026-11-04", "+08:00"), {
    start: "2026-11-03T16:00:00.000Z",
    end: "2026-11-04T16:00:00.000Z",
    tz: "+08:00",
  });
  assert.equal(dayRange("2026-11-04", "Z").start, "2026-11-04T00:00:00.000Z");
  assert.equal(dayRange("2026-11-04", "-05:30").start, "2026-11-04T05:30:00.000Z");
});

test("dayRange defaults to this machine's offset", () => {
  const r = dayRange("2026-11-04");
  const local = new Date(2026, 10, 4, 0, 0, 0).toISOString();
  assert.equal(r.start, local);
});

test("dayRange rejects bad dates and offsets", () => {
  for (const date of [undefined, "", "2026-1-4", "2026-02-30", "2026-13-01", "yesterday", "2026-11-04T00:00"]) {
    assert.match(dayRange(date, "Z").error, /date/, String(date));
  }
  for (const tz of ["8", "+8:00", "+15:00", "+08:60", "UTC", "+0800"]) {
    assert.equal(parseTz(tz), null, tz);
    assert.match(dayRange("2026-11-04", tz).error, /tz/, tz);
  }
});

// Loads CSV lines into a fresh warehouse through Stage 1 -> 2 -> 3.
function seedWarehouse(dbPath, lines) {
  const fs = require("fs");
  const { extractBatch } = require("../services/extractor/batch");
  const { transformHandover } = require("../services/transformer/handover");
  const { openWarehouse, ensureSchema } = require("../services/loader/schema");
  const { runLoad } = require("../services/loader/store");
  const csv = path.join(tempDir("etl-test-csv-"), "t.csv");
  fs.writeFileSync(csv, ["id,timestamp,amount,currency,store_id,cashier_id,payment_method,discount,items", ...lines].join("\n") + "\n");
  const extraction = extractBatch(csv);
  const out = transformHandover(extraction.transactions, { extraction, config: { businessTz: "+08:00", maxRejectRatio: 0.6, reviewRejectRatio: 0.05 } });
  const db = openWarehouse(dbPath);
  ensureSchema(db);
  const config = { dbPath, loadRejectTolerance: 0.01, loadMaxAttempts: 3, minFreeDiskMb: 0 };
  const loaded = runLoad(db, { run_id: "RUN_TEST_1", handover: out.handover, tables: out.tables }, { dbPath, config });
  db.close();
  return loaded;
}

const item = (sku, name, qty, price) => `"[{""sku"":""${sku}"",""name"":""${name}"",""qty"":${qty},""unit_price"":""${price}""}]"`;

test("/report/daily, /report/activity and /report/summary read the warehouse", async (t) => {
  const dbPath = path.join(tempDir("etl-test-db-"), "pos.db");
  // 2026-11-04 in Manila (+08:00) runs from 2026-11-03T16:00Z to 2026-11-04T16:00Z.
  const loaded = seedWarehouse(dbPath, [
    `A,2026-11-03T23:30:00.000Z,298.00,PHP,STORE-LIPA,C-101,gcash,0.00,${item("SAL-001", "Salsa", 2, "149.00")}`,
    `B,2026-11-04T15:59:59.000Z,99.00,PHP,STORE-LIPA,C-101,cash,0.00,${item("CHP-001", "Chips", 1, "99.00")}`,
    `C,2026-11-03T10:00:00.000Z,149.00,PHP,STORE-NASUGBU,C-102,cash,0.00,${item("SAL-001", "Salsa", 1, "149.00")}`, // previous local day
  ]);
  assert.equal(loaded.status, "SUCCESS", loaded.reason);
  const db = new Database(dbPath);
  db.prepare(`INSERT INTO notifications (channel, subject, body, sent_at) VALUES ('log', 'ETL batch loaded: new data available', 'x', '2026-11-04T01:00:00Z')`).run();
  db.prepare(`INSERT INTO notifications (channel, subject, body, sent_at) VALUES ('log', 'ETL batch failed and was rolled back', 'y', '2026-11-04T01:00:30Z')`).run();
  db.close();

  const svc = await startService("reporter", { DB_PATH: dbPath });
  t.after(svc.stop);

  let r = await request("GET", `${svc.base}/report/daily?date=2026-11-04&tz=%2B08:00`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.transactions_count, 2);
  assert.equal(r.data.sales_total_minor, 39700);
  assert.equal(r.data.currency, "PHP");
  assert.deepEqual(r.data.by_store, [{ store_id: "STORE-LIPA", transactions_count: 2, sales_total_minor: 39700 }]);
  assert.deepEqual(r.data.by_payment.map((p) => p.payment_method), ["GCASH", "CASH"]);
  assert.deepEqual(r.data.top_items[0], { sku: "SAL-001", name: "Salsa", qty: 2, sales_total_minor: 29800 });
  assert.deepEqual(r.data.warnings, []);

  r = await request("GET", `${svc.base}/report/daily?date=2026-11-04&tz=Z`);
  assert.equal(r.data.transactions_count, 1); // only B falls on the UTC day

  r = await request("GET", `${svc.base}/report/daily?date=2026-10-01&tz=Z`);
  assert.equal(r.data.transactions_count, 0);
  assert.equal(r.data.currency, null);
  assert.deepEqual(r.data.warnings, ["no transactions for this date"]);

  r = await request("GET", `${svc.base}/report/daily?date=2026-02-30`);
  assert.equal(r.status, 400);

  r = await request("GET", `${svc.base}/report/activity?limit=5`);
  assert.equal(r.status, 200);
  assert.equal(r.data.loaded_transactions, 3);
  assert.match(r.data.last_loaded_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(r.data.runs[0].run_id, "RUN_TEST_1");
  assert.equal(r.data.batches[0].status, "SUCCESS");
  assert.deepEqual(r.data.notifications.map((n) => n.subject), ["ETL batch failed and was rolled back", "ETL batch loaded: new data available"]);

  // The dashboard's data: business dates, the previous period, every day filled.
  r = await request("GET", `${svc.base}/report/summary?from=2026-11-03&to=2026-11-04`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.range, { from: "2026-11-03", to: "2026-11-04", days: 2 });
  assert.deepEqual(r.data.previous, { from: "2026-11-01", to: "2026-11-02", complete: false });
  assert.equal(r.data.kpis.sales, 3);
  assert.equal(r.data.kpis.revenue_minor, 54600);
  assert.deepEqual(r.data.daily.map((d) => [d.date, d.sales, d.revenue_minor]), [["2026-11-03", 1, 14900], ["2026-11-04", 2, 39700]]);
  assert.deepEqual(r.data.by_store.map((s) => [s.store_name, s.sales]), [["Lipa", 2], ["Nasugbu", 1]]);
  assert.equal(r.data.by_hour.length, 24);
  assert.equal(r.data.by_hour[7].sales, 1, "A was at 07:30 in Manila");
  assert.equal(r.data.pipeline.loaded, 1);
  assert.equal(r.data.pipeline.last_batch.status, "SUCCESS");
  assert.ok(r.data.insights.length > 0);
  assert.ok(!r.data.insights.some((i) => /Revenue (up|down)/.test(i.title)), "no trend claim without a full previous period");

  r = await request("GET", `${svc.base}/report/summary`);
  assert.equal(r.data.range.to, "2026-11-04", "defaults to 30 days ending at the latest sale");
  for (const query of ["from=2026-02-30", "from=2026-11-05&to=2026-11-04", "since=2026-11-01"]) {
    assert.equal((await request("GET", `${svc.base}/report/summary?${query}`)).status, 400, query);
  }

  const page = await fetch(`${svc.base}/dashboard/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<title>S\.A\.L\.S\.A\. Sales Dashboard<\/title>/);
  const bare = await fetch(`${svc.base}/dashboard`, { redirect: "manual" });
  assert.equal(bare.status, 301);
  assert.equal(bare.headers.get("location"), "/dashboard/");

  for (const limit of ["0", "101", "abc", "0x10", "1e1", "%205", "5.0"]) {
    assert.equal((await request("GET", `${svc.base}/report/activity?limit=${limit}`)).status, 400, limit);
  }

  // Unknown or repeated query parameters are rejected, not ignored.
  for (const [query, pattern] of [
    ["/report/daily?date=2026-11-04&timezone=Z", /unknown query parameter "timezone"/],
    ["/report/daily?date=2026-11-04&date=2026-11-05", /"date" must be given once/],
    ["/report/activity?limit=5&limit=6", /"limit" must be given once/],
    ["/report/activity?lmit=5", /unknown query parameter "lmit"/],
  ]) {
    r = await request("GET", `${svc.base}${query}`);
    assert.equal(r.status, 400, query);
    assert.match(r.data.error.message, pattern);
  }
});
