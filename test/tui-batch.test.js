// TUI drawing helpers (scripts/tui/term.js) and the batch review CLI
// (scripts/batch.js) against a temp warehouse with the loader stopped, so
// approve and reject take the in-process fallback.

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const t = require("../scripts/tui/term");
const { projectRoot, tempDir, isolatedEnv } = require("./helpers");

test("fit cuts to visible width and keeps colour codes", () => {
  const s = t.c.red("hello world");
  assert.equal(t.visible(t.fit(s, 5)), 5);
  assert.match(t.fit(s, 5), /\x1b\[31mhello/);
  assert.equal(t.visible(t.fit("ab", 6)), 6, "short text is padded");
});

test("words wraps on spaces, keeps the lead indent and indents follow-on lines", () => {
  assert.deepEqual(t.words("  one two three four", 10, "    "), ["  one two", "    three", "    four"]);
  assert.deepEqual(t.words("", 10), []);
});

test("sparkline and bar scale to their width", () => {
  assert.equal(t.sparkline([0, 1, 2, 3, 4, 5, 6, 7], 8), "▁▂▃▄▅▆▇█");
  assert.equal(t.sparkline(Array(40).fill(1), 10).length, 10);
  assert.equal(t.visible(t.bar(5, 10, 20)), 20);
  assert.equal(t.bar(10, 10, 4).replace(t.ANSI, ""), "████");
});

test("status words carry an icon, never colour alone", () => {
  for (const [word, icon] of [["SUCCESS", "✓"], ["HELD", "⏸"], ["FAILED", "✗"], ["WARNING", "!"]]) {
    assert.equal(t.status(word).replace(t.ANSI, ""), `${icon} ${word}`);
  }
});

// ---------- npm run batch ----------
const HEADER = "id,timestamp,amount,currency,store_id,cashier_id,payment_method,discount,items";
const item = `"[{""sku"":""SAL-001"",""name"":""Salsa"",""qty"":1,""unit_price"":""149.00""}]"`;

function heldWarehouse() {
  const { extractBatch } = require("../services/extractor/batch");
  const { transformHandover } = require("../services/transformer/handover");
  const { openWarehouse, ensureSchema } = require("../services/loader/schema");
  const { runLoad } = require("../services/loader/store");
  const dir = tempDir("etl-test-batch-");
  const csv = path.join(dir, "t.csv");
  fs.writeFileSync(csv, [HEADER, `B-1,2026-11-01T02:00:00.000Z,149.00,PHP,STORE-LIPA,C-101,cash,0.00,${item}`].join("\n") + "\n");
  const extraction = extractBatch(csv);
  const out = transformHandover(extraction.transactions, { extraction, config: { businessTz: "+08:00", maxRejectRatio: 0.6, reviewRejectRatio: 0.05 } });
  out.handover.status = "MANUAL_REVIEW";
  const dbPath = path.join(dir, "pos.db");
  const db = openWarehouse(dbPath);
  ensureSchema(db);
  const r = runLoad(db, { run_id: "RUN_TEST_1", handover: out.handover, tables: out.tables }, { dbPath, config: { dbPath, loadRejectTolerance: 0.01, loadMaxAttempts: 3, minFreeDiskMb: 0 } });
  db.close();
  assert.equal(r.status, "HELD");
  // A port nothing listens on, so review() falls back to the local loader code.
  const env = isolatedEnv({ DB_PATH: dbPath, LOG_DIR: tempDir("etl-test-logs-"), PORT_LOADER: "3398", ETL_REVIEWER: "Ana", NO_COLOR: "1" });
  return { batchId: r.batch_id, env };
}

const batch = (env, ...args) => spawnSync(process.execPath, [path.join(projectRoot, "scripts", "batch.js"), ...args], { cwd: projectRoot, env, encoding: "utf8" });

test("npm run batch lists, shows and approves a HELD batch without the loader running", () => {
  const { batchId, env } = heldWarehouse();
  let r = batch(env);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`HELD\\s+MANUAL_REVIEW\\s+${batchId}`));
  assert.match(r.stdout, /1 batch\(es\) waiting for review/);

  r = batch(env, "show", batchId.slice(-10));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Pre-load checks/);
  assert.match(r.stdout, /HOLD\s+handover_status/);

  r = batch(env, "approve");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`Approved ${batchId} as Ana \\(loader not running: ran locally\\)`));
  assert.match(r.stdout, /status SUCCESS · APPROVED/);

  r = batch(env, "reject", batchId, "too late");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /only HELD or FAILED batches can be rejected/);
  r = batch(env, "approve");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no batch is HELD/);
});

test("npm run batch rejects a HELD batch with a reason, and refuses bad input", () => {
  const { batchId, env } = heldWarehouse();
  let r = batch(env, "reject", batchId);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /give a reason/);
  r = batch(env, "reject", "duplicate export from the POS");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Rejected .* as Ana/);
  assert.match(batch(env).stdout, new RegExp(`REJECTED\\s+REJECTED\\s+${batchId}`));
  r = batch(env, "show", "nope");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no batch matches "nope"/);
  assert.equal(batch(env, "frobnicate").status, 2);
});
