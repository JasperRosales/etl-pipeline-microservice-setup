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
const { tempDir, startService } = require("./helpers");

const HEADER = "id,timestamp,amount,currency";
const ok = (n) => `G-${n},2026-10-0${(n % 9) + 1}T00:00:00Z,${n}.00,PHP`;
const bad = (n) => `G-${n},2026-10-01T00:00:00Z,abc,PHP`;

function csvFile(lines) {
  const file = path.join(tempDir("etl-test-gate-"), "t.csv");
  fs.writeFileSync(file, [HEADER, ...lines].join("\n") + "\n");
  return file;
}

test("a batch below the limit passes with a bad_row_limit check", () => {
  const b = extractGated(csvFile([ok(1), ok(2), bad(3)]), { maxRejectRatio: 0.6 });
  assert.equal(b.status, "APPROVED");
  assert.equal(b.rows, 3);
  assert.equal(b.blocked, undefined);
  assert.deepEqual(b.validation.at(-1), { check: "bad_row_limit", target: "CSV rows", result: "PASS", detail: "1 of 3 rows bad (33%, limit 60%)" });
});

test("a batch at the limit is blocked and hands nothing on", () => {
  const b = extractGated(csvFile([ok(1), ok(2), bad(3), bad(4), bad(5)]), { maxRejectRatio: 0.6 });
  assert.equal(b.status, "REJECTED");
  assert.equal(b.rows_read, 5);
  assert.equal(b.rows, 0);
  assert.deepEqual(b.transactions, []);
  assert.match(b.batch_id, /^BATCH_/, "the blocked batch is still identified");
  assert.deepEqual(b.blocked, {
    code: "too_many_bad_rows",
    reason: "3 of 5 rows are bad (60%; the limit is 60%)",
    bad: 3,
    total: 5,
    percent: 60,
    reasons: { invalid_amount: 3 },
  });
  assert.equal(b.validation.at(-1).result, "FAIL");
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

  await new Promise((r) => setTimeout(r, 2500));
  assert.deepEqual(down.calls, [], "the transformer, loader and notifier were never called");
  const blocked = events(path.join(logDir, "extractor.jsonl")).filter((e) => e.event === "extract_blocked");
  assert.ok(blocked.length >= 1, "the extractor logged the block");
  assert.equal(blocked[0].code, "too_many_bad_rows");
  assert.equal(blocked[0].file, "t.csv");
  const schedulerEvents = events(path.join(logDir, "scheduler.jsonl")).map((e) => e.event);
  assert.deepEqual([...new Set(schedulerEvents)].sort(), ["cron_scheduled", "startup"], "the scheduler logged nothing about the batch");
  const out = fs.readFileSync(path.join(logDir, "extractor.jsonl"), "utf8");
  assert.ok(!out.includes('"transactions"'), "the log carries counts, not rows");
});
