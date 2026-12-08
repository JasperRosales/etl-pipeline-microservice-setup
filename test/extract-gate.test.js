// The extractor's bad data gate (services/extractor/gate.js): a bad dataset
// stops at the extractor, so the transformer, loader and notifier never see
// it, and npm run db:seed never opens the database for it.

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { extractGated } = require("../services/extractor/gate");
const { spawnSync } = require("child_process");
const { projectRoot, tempDir, isolatedEnv, runNode, request, startService } = require("./helpers");

const HEADER = "id,timestamp,amount,currency";
const ok = (n) => `G-${n},2026-10-0${(n % 9) + 1}T00:00:00Z,${n}.00,PHP`;
const bad = (n) => `G-${n},2026-10-01T00:00:00Z,abc,PHP`;

function csvFile(lines) {
  const file = path.join(tempDir("etl-test-gate-"), "t.csv");
  fs.writeFileSync(file, [HEADER, ...lines].join("\n") + "\n");
  return file;
}

test("a batch below the limit passes with its counts and a bad_row_limit check", () => {
  const b = extractGated(csvFile([ok(1), ok(2), bad(3)]), { maxRejectRatio: 0.6 });
  assert.equal(b.status, "APPROVED");
  assert.equal(b.rows, 3, "the bad row goes on for the transformer to reject");
  assert.deepEqual(b.counts, { loaded: 2, rejected: 1, duplicate: 0 });
  assert.equal(b.blocked, undefined);
  assert.deepEqual(b.validation.at(-1), { check: "bad_row_limit", target: "source rows", result: "PASS", detail: "1 of 3 rows bad (33%, limit 60%)" });
});

test("a batch at the limit is REJECTED and hands nothing on", () => {
  const b = extractGated(csvFile([ok(1), ok(2), bad(3), bad(4), bad(5)]), { maxRejectRatio: 0.6 });
  assert.equal(b.status, "REJECTED");
  assert.equal(b.rows_read, 5);
  assert.equal(b.rows, 0);
  assert.deepEqual(b.transactions, []);
  assert.deepEqual(b.counts, { loaded: 0, rejected: 3, duplicate: 0 });
  assert.match(b.batch_id, /^BATCH_/, "the blocked batch is still identified");
  const { rows, ...blocked } = b.blocked;
  assert.deepEqual(blocked, {
    code: "too_many_bad_rows",
    reason: "3 of 5 rows are bad (60%; the limit is 60%)",
    bad: 3,
    total: 5,
    percent: 60,
    reasons: { invalid_amount: 3 },
  });
  assert.deepEqual(rows.map((r) => [r.index, r.external_id, r.reason]), [[2, "G-3", "invalid_amount"], [3, "G-4", "invalid_amount"], [4, "G-5", "invalid_amount"]]);
  assert.equal(b.validation.at(-1).result, "FAIL");
});

// A stand-in for services/extractor/warehouse.js.
function fakeWarehouse({ batches = {}, sales = {} } = {}) {
  return { batch: (id) => batches[id] || null, loadedHash: (source, id) => sales[`${source}|${id}`] || null, close() {} };
}

test("rows repeated in the file or already in the warehouse count as duplicate", () => {
  const { dedupeHash } = require("../services/transformer/validate");
  const file = csvFile([ok(1), ok(2), ok(3), ok(3), ok(4)]);
  const first = extractGated(file, { maxRejectRatio: 0.6 });
  assert.deepEqual(first.counts, { loaded: 4, rejected: 0, duplicate: 1 });
  // G-1 is in the warehouse unchanged, G-2 with another amount (a change).
  const [g1] = first.transactions;
  const lookup = fakeWarehouse({ sales: { [`csv|G-1`]: dedupeHash(g1), [`csv|G-2`]: "other-hash" } });
  const b = extractGated(file, { maxRejectRatio: 0.6, lookup });
  assert.equal(b.status, "APPROVED");
  assert.deepEqual(b.counts, { loaded: 3, rejected: 0, duplicate: 2 });
  assert.equal(b.rows, 5, "a changed file still goes on whole; the loader leaves duplicates unchanged");
});

test("a batch already loaded, held or rejected is a DUPLICATE; FAILED and force go on", () => {
  const file = csvFile([ok(1), ok(2), bad(3)]);
  const id = extractGated(file, { maxRejectRatio: 0.6 }).batch_id;
  for (const status of ["SUCCESS", "HELD", "REJECTED"]) {
    const b = extractGated(file, { maxRejectRatio: 0.6, lookup: fakeWarehouse({ batches: { [id]: { status } } }) });
    assert.equal(b.status, "DUPLICATE", status);
    assert.deepEqual(b.transactions, []);
    assert.deepEqual(b.counts, { loaded: 0, rejected: 1, duplicate: 2 });
    assert.equal(b.duplicate_of.status, status);
  }
  const failed = extractGated(file, { maxRejectRatio: 0.6, lookup: fakeWarehouse({ batches: { [id]: { status: "FAILED" } } }) });
  assert.equal(failed.status, "APPROVED", "a failed load is retried");
  const forced = extractGated(file, { maxRejectRatio: 0.6, force: true, lookup: fakeWarehouse({ batches: { [id]: { status: "SUCCESS" } } }) });
  assert.equal(forced.status, "APPROVED");
  assert.equal(forced.rows, 3);
});

test("a JSON file of raw transactions goes through the same gate", () => {
  const json = path.join(__dirname, "..", "data", "samples", "bad-transactions.json");
  const b = extractGated(json, { maxRejectRatio: 0.6 });
  assert.equal(b.status, "REJECTED");
  assert.equal(b.rows_read, 23);
  assert.deepEqual(b.counts, { loaded: 0, rejected: 20, duplicate: 1 });
  const file = path.join(tempDir("etl-test-gate-"), "t.json");
  fs.writeFileSync(file, JSON.stringify([{ external_id: "J-1", source: "csv", amount_minor: 100, currency: "PHP", transaction_ts: "2026-10-01T00:00:00.000Z" }]));
  const okJson = extractGated(file, { maxRejectRatio: 0.6 });
  assert.equal(okJson.status, "APPROVED");
  assert.deepEqual(okJson.counts, { loaded: 1, rejected: 0, duplicate: 0 });
  fs.writeFileSync(file, "{ not json");
  assert.equal(extractGated(file, { maxRejectRatio: 0.6 }).blocked.code, "bad_file");
});

test("wrong_field_count rows count as bad; the limit follows MAX_REJECT_RATIO", () => {
  const file = csvFile([ok(1), "G-2,2026-10-01T00:00:00Z", "G-3,2026-10-01T00:00:00Z"]);
  assert.equal(extractGated(file, { maxRejectRatio: 0.6 }).blocked.reasons.wrong_field_count, 2);
  assert.equal(extractGated(file, { maxRejectRatio: 0.7 }).status, "APPROVED");
});

test("an empty file and an unusable file are blocked; a missing file throws", () => {
  const empty = extractGated(csvFile([]), { maxRejectRatio: 0.6 });
  assert.equal(empty.blocked.code, "no_rows");

  const file = path.join(tempDir("etl-test-gate-"), "t.csv");
  fs.writeFileSync(file, 'id,timestamp,amount,currency\nX,2026-10-01T00:00:00Z,"1.00,PHP\n');
  const broken = extractGated(file, { maxRejectRatio: 0.6 });
  assert.equal(broken.status, "REJECTED");
  assert.equal(broken.blocked.code, "bad_file");
  assert.equal(broken.batch_id, null);
  assert.match(broken.blocked.reason, /unterminated quoted field/);

  assert.throws(() => extractGated(path.join(tempDir("etl-test-gate-"), "nope.csv"), { maxRejectRatio: 0.6 }), /CSV file not found/);
  assert.throws(() => extractGated(file, {}), /needs maxRejectRatio/);
});

// A stand-in for the transformer, loader and notifier that counts calls.
function fakeDownstream() {
  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push(req.url);
    res.writeHead(500).end();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ calls, port: server.address().port, close: () => server.close() })));
}

const events = (file) =>
  fs.existsSync(file)
    ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];

// Waits until the log has `event` (the scheduler ticks every second, but a
// busy machine running the other test files can delay the first tick), then
// one more tick so a downstream call would have happened too.
async function waitForEvent(file, event, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const found = events(file).filter((e) => e.event === event);
    if (found.length) {
      await new Promise((r) => setTimeout(r, 1500));
      return events(file).filter((e) => e.event === event);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return [];
}

test("the scheduler stops at a blocked extract: nothing downstream is called or logged", async (t) => {
  const logDir = tempDir("etl-test-gate-logs-");
  const extractor = await startService("extractor", { CSV_PATH: csvFile([ok(1), bad(2), bad(3)]), LOG_DIR: logDir });
  t.after(extractor.stop);
  const down = await fakeDownstream();
  t.after(down.close);
  const port = String(down.port);
  const scheduler = await startService("scheduler", {
    LOG_DIR: logDir,
    ETL_CRON: "* * * * * *",
    PORT_EXTRACTOR: new URL(extractor.base).port,
    PORT_TRANSFORMER: port,
    PORT_LOADER: port,
    PORT_NOTIFIER: port,
  });
  t.after(scheduler.stop);

  const blocked = await waitForEvent(path.join(logDir, "extractor.jsonl"), "extract_blocked");
  assert.deepEqual(down.calls, [], "the transformer, loader and notifier were never called");
  assert.ok(blocked.length >= 1, "the extractor logged the block");
  assert.equal(blocked[0].code, "too_many_bad_rows");
  assert.equal(blocked[0].file, "t.csv");
  const schedulerEvents = events(path.join(logDir, "scheduler.jsonl")).map((e) => e.event);
  assert.deepEqual([...new Set(schedulerEvents)].sort(), ["cron_scheduled", "startup"], "the scheduler logged nothing about the batch");
  const out = fs.readFileSync(path.join(logDir, "extractor.jsonl"), "utf8");
  assert.ok(!out.includes('"transactions"'), "the log carries counts, not rows");
});

test("an already loaded CSV stops at the extractor as DUPLICATE: nothing downstream is called", async (t) => {
  const logDir = tempDir("etl-test-gate-logs-");
  const dbPath = path.join(tempDir("etl-test-gate-db-"), "pos.db");
  const csv = path.join(projectRoot, "data", "samples", "csv", "clean.csv");
  const env = isolatedEnv({ DB_PATH: dbPath, LOG_DIR: logDir, CSV_PATH: csv });
  assert.equal(runNode(`require("./scripts/init-db.js")`, env).status, 0);
  const seeded = spawnSync(process.execPath, ["scripts/seed-db.js"], { cwd: projectRoot, env, encoding: "utf8" });
  assert.equal(seeded.status, 0, seeded.stderr);

  const extractor = await startService("extractor", { CSV_PATH: csv, DB_PATH: dbPath, LOG_DIR: logDir });
  t.after(extractor.stop);
  const down = await fakeDownstream();
  t.after(down.close);
  const port = String(down.port);
  const scheduler = await startService("scheduler", {
    LOG_DIR: logDir,
    ETL_CRON: "* * * * * *",
    PORT_EXTRACTOR: new URL(extractor.base).port,
    PORT_TRANSFORMER: port,
    PORT_LOADER: port,
    PORT_NOTIFIER: port,
  });
  t.after(scheduler.stop);

  const dup = await waitForEvent(path.join(logDir, "extractor.jsonl"), "extract_duplicate");
  assert.deepEqual(down.calls, []);
  assert.ok(dup.length >= 1);
  assert.deepEqual([dup[0].loaded, dup[0].rejected, dup[0].duplicate, dup[0].earlier], [0, 0, 20, "SUCCESS"]);

  // force sends it anyway; a file outside data/ or of another type is refused.
  let r = await request("POST", `${extractor.base}/extract`, { force: true });
  assert.equal(r.data.status, "APPROVED");
  assert.deepEqual(r.data.counts, { loaded: 0, rejected: 0, duplicate: 20 });
  r = await request("POST", `${extractor.base}/extract`, { file: "data/samples/csv/few-bad-4pct.csv" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.counts, { loaded: 24, rejected: 1, duplicate: 0 });
  for (const [file, msg] of [["package.json", /inside the project's data\/ folder/], ["../x.csv", /inside the project's data\/ folder/], ["data/pos.db", /\.csv or \.json/], [5, /path under data/]]) {
    r = await request("POST", `${extractor.base}/extract`, { file });
    assert.equal(r.status, 400, String(file));
    assert.match(r.data.error.message, msg);
  }
  r = await request("POST", `${extractor.base}/extract`, { force: "yes" });
  assert.equal(r.status, 400);
});
