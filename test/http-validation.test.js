// Request validation on the real services over HTTP: each service is spawned
// on a throwaway port with a temp DB and log dir (see helpers.js).

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { tempDir, isolatedEnv, runNode, request, startService } = require("./helpers");

test("transformer rejects bad requests and validates records", async (t) => {
  const svc = await startService("transformer");
  t.after(svc.stop);

  let r = await request("POST", `${svc.base}/transform`, { transactions: "nope" });
  assert.equal(r.status, 400);
  assert.equal(r.data.error.code, "invalid_request");

  r = await request("POST", `${svc.base}/transform`, "{not json");
  assert.equal(r.status, 400);
  assert.equal(r.data.error.code, "invalid_request");

  r = await request("POST", `${svc.base}/transform`, {
    transactions: [
      { external_id: "A", source: "s", amount_minor: 100, currency: "PHP", transaction_ts: "2026-10-01T00:00:00Z" },
      { external_id: "B", source: "s", amount_minor: 1.5, currency: "PHP", transaction_ts: "2026-10-01T00:00:00Z" },
    ],
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.rows_out, 1);
  assert.equal(r.data.rejected[0].reason, "invalid_amount");

  r = await request("POST", `${svc.base}/transform`, { transactions: [], extra: true });
  assert.equal(r.status, 400);
  assert.match(r.data.error.message, /unknown field\(s\): extra/);

  r = await request("POST", `${svc.base}/transform`, { transactions: new Array(5001).fill(null) });
  assert.equal(r.status, 400);
  assert.match(r.data.error.message, /at most 5000/);

  for (const body of ["[]", "\"text\"", "42", "null"]) {
    r = await request("POST", `${svc.base}/transform`, body);
    assert.equal(r.status, 400, body);
    assert.equal(r.data.error.code, "invalid_request");
  }

  r = await request("GET", `${svc.base}/nope`);
  assert.equal(r.status, 404);
  assert.equal(r.data.error.code, "not_found");
});

test("loader validates the load request, loads a handover, and skips a rerun", async (t) => {
  const dbPath = path.join(tempDir("etl-test-db-"), "pos.db");
  const init = runNode(`require("./scripts/init-db.js")`, isolatedEnv({ DB_PATH: dbPath, LOG_DIR: tempDir("etl-test-logs-") }));
  assert.equal(init.status, 0, init.stderr);

  const svc = await startService("loader", { DB_PATH: dbPath });
  t.after(svc.stop);
  const url = `${svc.base}/load`;

  for (const body of [{}, { run_id: "", handover: {}, tables: {} }, { run_id: 5 }]) {
    const r = await request("POST", url, body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(r.data.error.message, /run_id/);
  }
  let r = await request("POST", url, { run_id: "RUN_1", transactions: [] });
  assert.equal(r.status, 400);
  assert.match(r.data.error.message, /unknown field\(s\): transactions/);

  // A real handover: two CSV sales through Stage 1 and Stage 2.
  const fs = require("fs");
  const { extractBatch } = require("../services/extractor/batch");
  const { transformHandover } = require("../services/transformer/handover");
  const csv = path.join(tempDir("etl-test-csv-"), "t.csv");
  fs.writeFileSync(
    csv,
    "id,timestamp,amount,currency,store_id,cashier_id,payment_method,discount,items\n" +
      'H-1,2026-11-01T02:00:00.000Z,149.00,PHP,STORE-LIPA,C-101,cash,0.00,"[{""sku"":""SAL-001"",""name"":""Salsa"",""qty"":1,""unit_price"":""149.00""}]"\n' +
      'H-2,2026-11-01T03:00:00.000Z,298.00,PHP,STORE-LIPA,C-101,gcash,0.00,"[{""sku"":""SAL-001"",""name"":""Salsa"",""qty"":2,""unit_price"":""149.00""}]"\n'
  );
  const extraction = extractBatch(csv);
  const out = transformHandover(extraction.transactions, { extraction, config: { businessTz: "+08:00", maxRejectRatio: 0.6, reviewRejectRatio: 0.05 } });

  r = await request("POST", url, { run_id: "RUN_1", handover: { ...out.handover, status: "DONE" }, tables: out.tables });
  assert.equal(r.status, 400);
  assert.match(r.data.error.message, /handover.status/);

  r = await request("POST", url, { run_id: "RUN_1", handover: out.handover, tables: out.tables });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.status, "SUCCESS");
  assert.equal(r.data.tables.fact_sales.inserted, 2);
  assert.equal(r.data.post_load.result, "PASS");

  r = await request("POST", url, { run_id: "RUN_2", handover: out.handover, tables: out.tables });
  assert.equal(r.data.status, "SKIPPED");

  r = await request("POST", `${svc.base}/load/approve`, { batch_id: out.handover.batch_id, reviewer: "Ana" });
  assert.equal(r.status, 409, "only HELD batches can be approved");
  r = await request("POST", `${svc.base}/load/reject`, { batch_id: out.handover.batch_id, reviewer: "Ana" });
  assert.equal(r.status, 400);
  assert.match(r.data.error.message, /reason/);
});

test("extractor rejects a bad since and maps CSV rows", async (t) => {
  const fs = require("fs");
  const dir = tempDir("etl-test-csv-");
  const csvPath = path.join(dir, "transactions.csv");
  fs.writeFileSync(
    csvPath,
    "id,timestamp,amount,currency\nX-0,2026-09-01T00:00:00Z,1.00,PHP\nX-1,2026-10-01T00:00:00Z,12.50,PHP\n"
  );

  const svc = await startService("extractor", { CSV_PATH: csvPath });
  t.after(svc.stop);

  let r = await request("POST", `${svc.base}/extract`, { since: "yesterday-ish" });
  assert.equal(r.status, 400);
  assert.match(r.data.error.message, /since must be an ISO 8601 timestamp/);

  r = await request("POST", `${svc.base}/extract`, { since: 12345 });
  assert.equal(r.status, 400);

  r = await request("POST", `${svc.base}/extract`, { sinse: "2026-09-30T00:00:00Z" });
  assert.equal(r.status, 400);
  assert.match(r.data.error.message, /unknown field\(s\): sinse/);

  r = await request("POST", `${svc.base}/extract`, {});
  assert.equal(r.status, 200);
  assert.equal(r.data.rows, 2);

  r = await request("POST", `${svc.base}/extract`, { since: "2026-09-30T00:00:00Z" });
  assert.equal(r.status, 200);
  assert.equal(r.data.rows, 1);
  assert.equal(r.data.transactions[0].external_id, "X-1");
  assert.equal(r.data.transactions[0].amount_minor, 1250);
  assert.match(r.data.run_id, /^EXT_\d{8}_\d{6}_[0-9a-f]{4}$/);
  assert.equal(r.data.extraction_run_id, r.data.run_id);
  assert.equal(r.data.status, "APPROVED");
  assert.equal(r.data.rows_read, 2);
  assert.equal(r.data.rows_filtered, 1);
  assert.deepEqual(r.data.batch_window, { start: "2026-10-01T00:00:00.000Z", end: "2026-10-01T00:00:00.000Z", since: "2026-09-30T00:00:00.000Z" });

  // The batch ID depends only on the content: same file, same ID.
  const first = (await request("POST", `${svc.base}/extract`, {})).data;
  const again = (await request("POST", `${svc.base}/extract`, {})).data;
  assert.match(first.batch_id, /^BATCH_20261001_[0-9a-f]{10}$/);
  assert.equal(again.batch_id, first.batch_id);
  assert.notEqual(again.run_id, first.run_id);

  // Rows appended between runs are picked up on the next request; a row with
  // the wrong cell count is returned in `rejected` instead of being mapped.
  fs.appendFileSync(csvPath, "X-2,2026-10-02T00:00:00Z,3.00,PHP\nX-3,2026-10-02T00:00:00Z,1,000.00,PHP\n");
  r = await request("POST", `${svc.base}/extract`, {});
  assert.equal(r.data.rows, 3);
  assert.notEqual(r.data.batch_id, first.batch_id);
  assert.equal(r.data.rows_rejected, 1);
  assert.deepEqual(r.data.rejected, [{ row: 5, external_id: "X-3", reason: "wrong_field_count", detail: "5 cells, header has 4" }]);

  // A header without a required column is bad data, not an outage: the
  // extractor blocks the file (200, REJECTED) and hands nothing on.
  fs.writeFileSync(csvPath, "id,amount\nX-1,1.00\n");
  r = await request("POST", `${svc.base}/extract`, {});
  assert.equal(r.status, 200);
  assert.equal(r.data.status, "REJECTED");
  assert.equal(r.data.blocked.code, "bad_file");
  assert.match(r.data.blocked.reason, /missing required column\(s\): timestamp, currency/);
  assert.deepEqual(r.data.transactions, []);
});

test("extractor answers 500 when the CSV file is missing", async (t) => {
  const svc = await startService("extractor");
  t.after(svc.stop);
  const r = await request("POST", `${svc.base}/extract`, {});
  assert.equal(r.status, 500);
  assert.equal(r.data.error.code, "internal_error");
  assert.match(r.data.error.message, /CSV file not found/);
});
